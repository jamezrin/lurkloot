import { withAbortSignal } from "../core/abort";
import type { NotificationDeliveryOutcome, NotificationFetch } from "./types";

// The one request a notification channel makes: a JSON POST, read into a typed
// outcome (#1214, #1450). Every adapter sends through this, so the rules that
// keep a secret where it belongs hold for all of them:
// - a redirect is never followed. The alert, and a token in a header or in the
//   address, would go wherever the first server says. It is reported as a
//   setup to correct instead;
// - nothing here logs or reads an error's message, which can quote the URL, so
//   no outcome can carry one;
// - an answer is read only when the adapter asks for it, and only so far: the
//   server may be anything the user typed.

const REQUEST_TIMEOUT_MS = 8_000;
const ANSWER_LIMIT_BYTES = 64 * 1024;
const DEFAULT_RETRY_AFTER_MS = 60_000;

export interface NotificationRequest {
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  // What an answer means, except for a redirect or a 429. `json` is the
  // answer's body, undefined when it is not JSON or is too long.
  read(
    status: number,
    json: () => Promise<unknown>,
  ): NotificationDeliveryOutcome | Promise<NotificationDeliveryOutcome>;
  // For a service that sends a 429's wait, in seconds, in its body.
  retryAfterSeconds?(json: unknown): unknown;
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > ANSWER_LIMIT_BYTES) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return undefined;
  }
}

// How long a 429 asks to wait: Retry-After's seconds, else what the service puts
// in the body. A date instead of seconds depends on both clocks, so it can only
// lengthen the minute that stands for an unknown wait.
async function retryAfterMs(
  response: Response,
  { retryAfterSeconds }: NotificationRequest,
): Promise<number> {
  const header = response.headers.get("retry-after")?.trim();
  const seconds = header ? Number(header) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  // An answer that breaks off is still a rate limit. An abort and the timeout
  // end the wait in postNotification, whatever becomes of the body.
  const inBody = retryAfterSeconds?.(await readJson(response).catch(() => undefined));
  if (typeof inBody === "number" && inBody >= 0) return Math.ceil(inBody * 1000);
  // Date.parse reads a bare number such as "-1" as a year.
  const date = header && Number.isNaN(seconds) ? Date.parse(header) : Number.NaN;
  return Number.isNaN(date)
    ? DEFAULT_RETRY_AFTER_MS
    : Math.max(date - Date.now(), DEFAULT_RETRY_AFTER_MS);
}

async function readOutcome(
  response: Response,
  request: NotificationRequest,
): Promise<NotificationDeliveryOutcome> {
  const { status } = response;
  // Browsers hide what a redirect answered; Node gives its status.
  if (response.type === "opaqueredirect") return { kind: "unavailable", problem: "redirect" };
  if (status >= 300 && status < 400) return { kind: "unavailable", status, problem: "redirect" };
  if (status === 429)
    return { kind: "rate_limited", status, retryAfterMs: await retryAfterMs(response, request) };
  return request.read(status, () => readJson(response));
}

// One attempt. Never throws.
export async function postNotification(
  fetch: NotificationFetch,
  request: NotificationRequest,
  signal: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<NotificationDeliveryOutcome> {
  if (signal.aborted) return { kind: "aborted" };
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new DOMException("Notification request timed out", "TimeoutError")),
    timeoutMs,
  );
  try {
    const requestSignal = AbortSignal.any([signal, timeout.signal]);
    // Raced as well as passed, so the timeout and an abort end the wait even
    // where a host's fetch does not honour its signal.
    const response = await withAbortSignal(
      fetch(request.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...request.headers },
        body: JSON.stringify(request.body),
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: requestSignal,
      }),
      requestSignal,
    );
    // Raced too: a body that never ends must not outlast the timeout.
    const outcome = await withAbortSignal(readOutcome(response, request), requestSignal);
    discardBody(response);
    return outcome;
  } catch (error) {
    if (signal.aborted) return { kind: "aborted" };
    if (timeout.signal.aborted) return { kind: "timeout" };
    // Classified by name only: a fetch error's message can quote the URL.
    const name = error instanceof Error || error instanceof DOMException ? error.name : "";
    return name === "TimeoutError" ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
  }
}
