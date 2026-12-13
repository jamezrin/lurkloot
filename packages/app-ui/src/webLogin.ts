import type { WebLoginMethod, WebLoginStatus } from "@lurkloot/shared/controlPlane";
import { errorFrom } from "./api";

// The app's own sign-in (serve's webLogin.ts): a password, then a session
// cookie the browser keeps. These calls run before the app is let in, so they
// do not go through the control plane client, whose 401 would ask to sign in
// again. Nothing here stores the password or the token.

export type WebLoginResult = { ok: true } | { ok: false; code: string; retryAfterSeconds?: number };

export interface WebLoginApi {
  status(): Promise<WebLoginStatus>;
  signIn(password: string): Promise<WebLoginResult>;
  // The first password, which the access token sets.
  setUp(token: string, password: string): Promise<WebLoginResult>;
  // The first visit's choice of the access token alone, for every browser.
  // Refused (password_already_set) where another browser set a password.
  chooseToken(token: string): Promise<WebLoginResult>;
  signOut(): Promise<WebLoginResult>;
}

const UNAVAILABLE: WebLoginStatus = { available: false, method: null, signedIn: false };
const METHODS: readonly WebLoginMethod[] = ["password", "token"];

export function createWebLoginApi(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  baseUrl = "",
): WebLoginApi {
  const post = async (path: string, body: unknown, token?: string): Promise<WebLoginResult> => {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        cache: "no-store",
        credentials: "same-origin",
      });
    } catch {
      return { ok: false, code: "network_error" };
    }
    if (response.ok) return { ok: true };
    const error = await errorFrom(response);
    const retryAfter = Number(response.headers.get("retry-after"));
    return {
      ok: false,
      code: error.code,
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    };
  };

  return {
    async status() {
      try {
        const response = await fetchImpl(`${baseUrl}/v1/login`, {
          headers: { accept: "application/json" },
          cache: "no-store",
          credentials: "same-origin",
        });
        // A serve from before the sign-in has no such route: the token it is.
        if (!response.ok) return UNAVAILABLE;
        const body = (await response.json()) as Partial<WebLoginStatus>;
        return {
          available: body.available === true,
          method: METHODS.find((method) => method === body.method) ?? null,
          signedIn: body.signedIn === true,
        };
      } catch {
        return UNAVAILABLE;
      }
    },
    signIn: (password) => post("/v1/login", { password }),
    setUp: (token, password) => post("/v1/login/setup", { password }, token),
    chooseToken: (token) => post("/v1/login/method", { method: "token", firstChoice: true }, token),
    signOut: () => post("/v1/logout", {}),
  };
}
