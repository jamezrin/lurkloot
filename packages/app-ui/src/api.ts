// The one HTTP client the app UI talks to `lurkloot serve` through. The popup
// adapter and the Accounts view both use it, so the access token is asked for,
// kept and sent in one place.
//
// Requests are relative (`/v1/...`): the app is served from the same origin as
// the control plane (by `serve` itself in #980, by the Vite dev proxy before
// that), which is what serve's Host and Origin checks expect.

import type { SnapshotTagHeader } from "@lurkloot/shared/controlPlane";
import { fetchPatiently, type Patience } from "./patientFetch";

// A failure the UI can describe: serve's typed error body, or a request that
// never got an answer (`network_error`, status 0).
export class ControlPlaneError extends Error {
  readonly status: number;
  readonly code: string;
  readonly paths?: readonly string[];
  // Who signed in, for "other_user" only.
  readonly login?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    paths?: readonly string[],
    login?: string,
  ) {
    super(message);
    this.name = "ControlPlaneError";
    this.status = status;
    this.code = code;
    if (paths) this.paths = paths;
    if (login) this.login = login;
  }
}

export function isControlPlaneError(error: unknown): error is ControlPlaneError {
  return error instanceof ControlPlaneError;
}

// Where the access token lives between requests: sessionStorage in the app,
// so it is gone when the tab closes and never reaches localStorage.
export interface TokenStore {
  get(): string | undefined;
  set(token: string): void;
  clear(): void;
}

export const TOKEN_STORAGE_KEY = "lurkloot.app.serveToken";

export function sessionTokenStore(storage: Storage = sessionStorage): TokenStore {
  // The token in memory as well: if storage refuses it (quota, a locked-down
  // browser), the tab still works with it until it closes. Once a write or a
  // clear fails, storage may still hold an older token, so memory answers
  // until a later write or clear goes through.
  let memory: string | undefined;
  let storageCurrent = true;
  return {
    get: () => {
      if (!storageCurrent) return memory;
      try {
        return storage.getItem(TOKEN_STORAGE_KEY) ?? memory;
      } catch {
        return memory;
      }
    },
    set: (token) => {
      memory = token;
      try {
        storage.setItem(TOKEN_STORAGE_KEY, token);
        storageCurrent = true;
      } catch {
        storageCurrent = false;
      }
    },
    clear: () => {
      memory = undefined;
      try {
        storage.removeItem(TOKEN_STORAGE_KEY);
        storageCurrent = true;
      } catch {
        storageCurrent = false;
      }
    },
  };
}

// Asks the user to sign in. "required" the first time serve answers 401,
// "rejected" when the token it was sent was refused. Resolves with the token
// to send, with no token once serve set a session cookie (the password
// sign-in), or null when the user gives up.
export type TokenPrompt = (reason: "required" | "rejected") => Promise<{ token?: string } | null>;

export const SNAPSHOT_TAG_HEADER: SnapshotTagHeader = "x-lurkloot-snapshot-tag";

/** A read that is asked again and again, kept from one time to the next. A request
 * that gets no answer is cancelled and sent again (patientFetch.ts). */
export interface RepeatedRead<T> {
  patience: Patience;
  // It always asks for the same thing, so there is one answer to hold and no use
  // for two open requests: a new one takes the place of the one before, whose
  // caller is given the newer answer too.
  single?: true;
  // The last answer, and the tag serve gave it.
  held?: { tag: string; answer: T };
  open?: OpenRead<T>;
}

interface OpenRead<T> {
  answer: Promise<T>;
  cancel(): void;
  // The one that took its place.
  next?: OpenRead<T>;
}

export interface ControlPlaneClient {
  // With a `read`, serve is told which answer it holds. When that is still the
  // answer, serve sends nothing and the one held then is returned, the same object.
  request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    read?: RepeatedRead<T>,
  ): Promise<T>;
}

export function createControlPlaneClient(options: {
  tokenStore: TokenStore;
  promptToken: TokenPrompt;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}): ControlPlaneClient {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const baseUrl = options.baseUrl ?? "";
  const { tokenStore } = options;
  // Every request that meets a 401 while the prompt is open waits on this one
  // prompt, so a poll, a save and a sign-in never stack dialogs.
  let signInRevision = 0;
  let pendingPrompt: Promise<{ token?: string } | null> | undefined;

  const askForToken = (reason: "required" | "rejected"): Promise<{ token?: string } | null> => {
    pendingPrompt ??= options
      .promptToken(reason)
      .then((result) => {
        if (result) {
          if (result.token) tokenStore.set(result.token);
          signInRevision++;
        }
        return result;
      })
      .finally(() => {
        pendingPrompt = undefined;
      });
    return pendingPrompt;
  };

  const send = async (
    method: string,
    path: string,
    body: unknown,
    token: string | undefined,
    tag: string | undefined,
    patience: Patience | undefined,
    stop: AbortSignal | undefined,
  ): Promise<Response> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    if (tag) headers[SNAPSHOT_TAG_HEADER] = tag;
    const fetchOnce = (signal?: AbortSignal) =>
      fetchImpl(`${baseUrl}${path}`, {
        ...(signal ? { signal } : {}),
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        cache: "no-store",
        // The session cookie of the password sign-in. Same origin only, which
        // is the only origin serve answers.
        credentials: "same-origin",
      });
    try {
      return await (patience ? fetchPatiently(fetchOnce, patience, stop) : fetchOnce());
    } catch (error) {
      throw new ControlPlaneError(
        0,
        "network_error",
        error instanceof Error ? error.message : "The request failed",
      );
    }
  };

  const exchange = async <T>(
    method: string,
    path: string,
    body: unknown,
    read?: RepeatedRead<T>,
    stop?: AbortSignal,
  ): Promise<T> => {
    for (;;) {
      const revision = signInRevision;
      const token = tokenStore.get();
      // Another answer can take its place before this one comes. "Unchanged" is
      // about what was held when this request was sent.
      const held = read?.held;
      const response = await send(method, path, body, token, held?.tag, read?.patience, stop);
      // Only "not let in" asks: a wrong password is the caller's to show.
      const error = response.status === 401 ? await errorFrom(response) : undefined;
      if (error && error.code === "unauthorized") {
        // A password sign-in changes only the cookie. Retry a stale 401
        // even when there is no new bearer token to compare.
        if (revision !== signInRevision) continue;
        const current = tokenStore.get();
        // Another request already replaced the token this one was sent
        // with: try again with the new one before asking anybody.
        if (current && current !== token) continue;
        if (token) tokenStore.clear();
        const next = await askForToken(token ? "rejected" : "required");
        if (next === null) throw error;
        continue;
      }
      if (error) throw error;
      if (!response.ok) throw await errorFrom(response);
      if (held && response.status === 204) return held.answer;
      const answer = (await response.json()) as T;
      const tag = response.headers.get(SNAPSHOT_TAG_HEADER);
      // An older serve sends none, and then always the whole answer.
      if (read?.single) read.held = tag ? { tag, answer } : undefined;
      return answer;
    }
  };

  const readSingle = <T>(
    read: RepeatedRead<T>,
    send: (stop: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const before = read.open;
    before?.cancel();
    const stop = new AbortController();
    const current: OpenRead<T> = {
      cancel: () => stop.abort(),
      answer: send(stop.signal)
        .catch((error: unknown) => {
          if (current.next) return current.next.answer;
          throw error;
        })
        .finally(() => {
          if (read.open === current) read.open = undefined;
        }),
    };
    read.open = current;
    if (before) before.next = current;
    return current.answer;
  };

  return {
    request: (method, path, body, read) =>
      read?.single
        ? readSingle(read, (stop) => exchange(method, path, body, read, stop))
        : exchange(method, path, body, read),
  };
}

export async function errorFrom(response: Response): Promise<ControlPlaneError> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = undefined;
  }
  const error =
    parsed && typeof parsed === "object" && "error" in parsed
      ? (
          parsed as {
            error?: { code?: unknown; message?: unknown; paths?: unknown; login?: unknown };
          }
        ).error
      : undefined;
  const code = typeof error?.code === "string" ? error.code : `http_${response.status}`;
  const message =
    typeof error?.message === "string" ? error.message : response.statusText || "Request failed";
  const paths = Array.isArray(error?.paths)
    ? error.paths.filter((path): path is string => typeof path === "string")
    : undefined;
  const login = typeof error?.login === "string" ? error.login : undefined;
  return new ControlPlaneError(response.status, code, message, paths, login);
}
