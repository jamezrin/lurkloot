import { afterEach, describe, expect, it, vi } from "vitest";
import { postNotification } from "@lurkloot/core/notifications/request";
import type {
  NotificationDeliveryOutcome,
  NotificationFetch,
} from "@lurkloot/core/notifications/types";

// The one POST every notification channel makes (#1450): what it sends, that
// it never follows a redirect, and how it bounds an answer it cannot trust.

const URL_WITH_SECRET = "https://example.com/hook/s3cret-t0ken";
const signal = () => new AbortController().signal;
const delivered = (status: number): NotificationDeliveryOutcome => ({ kind: "delivered", status });

const respond = (status: number, body: BodyInit | null = null, headers?: Record<string, string>) =>
  vi.fn<NotificationFetch>(async () => new Response(body, { status, headers }));

describe("postNotification", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("posts JSON with the channel's own headers, no credentials, referrer or cache", async () => {
    const fetch = respond(200);
    await postNotification(
      fetch,
      {
        url: URL_WITH_SECRET,
        headers: { authorization: "Bearer x" },
        body: { a: "ä" },
        read: delivered,
      },
      signal(),
    );
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(URL_WITH_SECRET);
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x" },
      body: '{"a":"ä"}',
      credentials: "omit",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
  });

  it.each([301, 302, 303, 307, 308])(
    "never follows a %i, and says it is a redirect",
    async (status) => {
      const read = vi.fn(delivered);
      const fetch = respond(status, null, { location: "https://elsewhere.example/" });
      await expect(
        postNotification(fetch, { url: URL_WITH_SECRET, body: {}, read }, signal()),
      ).resolves.toEqual({ kind: "unavailable", status, problem: "redirect" });
      expect(fetch).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("recognizes a redirect a browser's fetch hides", async () => {
    const opaque = { type: "opaqueredirect", status: 0, headers: new Headers(), body: null };
    const fetch = vi.fn<NotificationFetch>(async () => opaque as unknown as Response);
    await expect(
      postNotification(fetch, { url: URL_WITH_SECRET, body: {}, read: delivered }, signal()),
    ).resolves.toEqual({ kind: "unavailable", problem: "redirect" });
  });

  it.each([
    ["a number of seconds", "2.5", undefined, 2500],
    ["the body, when the header says nothing", "soon", { wait: 4 }, 4000],
    ["the body, when the header is negative", "-1", { wait: 4 }, 4000],
    ["the body before a date", "Thu, 24 Dec 2026 10:05:00 GMT", { wait: 4 }, 4000],
    ["a date", "Thu, 24 Dec 2026 10:05:00 GMT", undefined, 300_000],
    // A clock that is off must not make it retry sooner than without one.
    ["a minute, when the date is sooner", "Thu, 24 Dec 2026 10:00:30 GMT", undefined, 60_000],
    ["a minute, when the date is gone by", new Date(0).toUTCString(), undefined, 60_000],
    ["a minute, when the header is no wait", "-1", undefined, 60_000],
    ["a minute, when the header never ends", "Infinity", undefined, 60_000],
    ["a minute, when neither does", undefined, { wait: "x" }, 60_000],
  ])("reads a rate limit's wait from %s", async (_, header, body, retryAfterMs) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-24T10:00:00Z");
    const fetch = respond(
      429,
      body ? JSON.stringify(body) : null,
      header ? { "retry-after": header } : undefined,
    );
    await expect(
      postNotification(
        fetch,
        {
          url: URL_WITH_SECRET,
          body: {},
          read: delivered,
          retryAfterSeconds: (json) => (json as { wait?: unknown } | undefined)?.wait,
        },
        signal(),
      ),
    ).resolves.toEqual({ kind: "rate_limited", status: 429, retryAfterMs });
  });

  const readJson = async (body: BodyInit | null) => {
    let seen: unknown = "unread";
    await postNotification(
      respond(200, body),
      {
        url: URL_WITH_SECRET,
        body: {},
        read: async (status, json) => {
          seen = await json();
          return delivered(status);
        },
      },
      signal(),
    );
    return seen;
  };

  it("reads a JSON answer, and nothing from one that is empty, broken or too long", async () => {
    await expect(readJson('{"id":"é"}')).resolves.toEqual({ id: "é" });
    await expect(readJson(null)).resolves.toBeUndefined();
    await expect(readJson("<html>")).resolves.toBeUndefined();
    await expect(readJson(JSON.stringify("x".repeat(100_000)))).resolves.toBeUndefined();
  });

  it("stops reading an answer that never ends", async () => {
    let pulled = 0;
    const cancel = vi.fn();
    const endless = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(8192));
      },
      cancel,
    });
    await expect(readJson(endless)).resolves.toBeUndefined();
    expect(pulled).toBeLessThan(20);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("leaves an answer it does not need unread, and lets it go", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn<NotificationFetch>(
      async () => new Response(new ReadableStream({ cancel }), { status: 200 }),
    );
    await expect(
      postNotification(fetch, { url: URL_WITH_SECRET, body: {}, read: delivered }, signal()),
    ).resolves.toEqual({ kind: "delivered", status: 200 });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("ends a stalled answer at the timeout", async () => {
    vi.useFakeTimers();
    const stalled = vi.fn<NotificationFetch>(
      async () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    );
    const outcome = postNotification(
      stalled,
      {
        url: URL_WITH_SECRET,
        body: {},
        read: async (status, json) => {
          await json();
          return delivered(status);
        },
      },
      signal(),
    );
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(outcome).resolves.toEqual({ kind: "timeout" });
  });

  // As a host's fetch does it: the body fails, and also when the signal aborts.
  const limited = (fails: boolean, headers?: Record<string, string>) =>
    vi.fn<NotificationFetch>(async (_url, { signal }) => {
      const body = new ReadableStream({
        start(controller) {
          signal!.addEventListener("abort", () => controller.error(signal!.reason));
          if (fails) controller.error(new TypeError("terminated"));
        },
      });
      return new Response(body, { status: 429, headers });
    });
  const waitInBody = {
    url: URL_WITH_SECRET,
    body: {},
    read: delivered,
    retryAfterSeconds: (json: unknown) => json,
  };

  it("keeps a rate limit whose answer cannot be read", async () => {
    await expect(postNotification(limited(true), waitInBody, signal())).resolves.toEqual({
      kind: "rate_limited",
      status: 429,
      retryAfterMs: 60_000,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-24T10:00:00Z");
    const date = { "retry-after": "Thu, 24 Dec 2026 10:05:00 GMT" };
    await expect(postNotification(limited(true, date), waitInBody, signal())).resolves.toEqual({
      kind: "rate_limited",
      status: 429,
      retryAfterMs: 300_000,
    });
  });

  it("still ends a rate limit's stalled answer at the timeout and on an abort", async () => {
    await expect(postNotification(limited(false), waitInBody, signal(), 10)).resolves.toEqual({
      kind: "timeout",
    });
    const stop = new AbortController();
    const outcome = postNotification(limited(false), waitInBody, stop.signal);
    setTimeout(() => stop.abort(), 5);
    await expect(outcome).resolves.toEqual({ kind: "aborted" });
  });

  it("carries nothing of an error that quotes the address", async () => {
    const fetch = vi.fn<NotificationFetch>(async () => {
      throw new TypeError(`Failed to parse URL from ${URL_WITH_SECRET}`, {
        cause: new Error(URL_WITH_SECRET),
      });
    });
    await expect(
      postNotification(fetch, { url: URL_WITH_SECRET, body: {}, read: delivered }, signal()),
    ).resolves.toEqual({ kind: "network" });
  });
});
