import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { withAbortSignal } from "@lurkloot/core/abort";
import { errorMessage } from "@lurkloot/shared/errors";
import { isRecord } from "@lurkloot/shared/records";
import type { Logger } from "../logger";
import { TWITCH_ANDROID_CLIENT_ID } from "../twitch";
import {
  describeSignIn,
  type IdentifyUser,
  saveSignIn,
  SignInRefusedError,
  type SignInResult,
  type SignInTarget,
} from "./signIn";

// Twitch no longer issues device codes to its Android client, but it still
// completes a normal browser sign-in for it when the redirect is twitch.tv's
// home page: Twitch's OAuth implicit grant puts the token in the redirect's
// URL fragment. An Android token sees the whole drops dashboard without a
// Client-Integrity token, which a Smart TV device-login token does not.
//
// Twitch accepts only `https://www.twitch.tv/` as the redirect for this
// client, so the CLI cannot receive the redirect itself. The user signs in,
// copies the address Twitch sends them to, and pastes it back. The token is
// read from that address, checked with Twitch, and saved; it is never logged.
const AUTHORIZE_ENDPOINT = "https://id.twitch.tv/oauth2/authorize";
const VALIDATE_ENDPOINT = "https://id.twitch.tv/oauth2/validate";
export const TWITCH_BROWSER_LOGIN_REDIRECT_URI = "https://www.twitch.tv/";

export function twitchAndroidAuthorizeUrl(): string {
  const params = new URLSearchParams({
    client_id: TWITCH_ANDROID_CLIENT_ID,
    response_type: "token",
    redirect_uri: TWITCH_BROWSER_LOGIN_REDIRECT_URI,
  });
  return `${AUTHORIZE_ENDPOINT}?${params.toString()}`;
}

// The pasted address carries no usable token, or reports a refused sign-in.
export class TwitchRedirectError extends Error {}

// Twitch answered the validation and refused the token.
export class TwitchTokenRejectedError extends Error {}

// Twitch accepted the token, but it could not be stored.
export class SignInNotSavedError extends Error {}

// Reads the access token from the pasted redirect address. Accepts the whole
// address (`https://www.twitch.tv/#access_token=…&scope=…`) or just its
// fragment. Twitch reports a refused sign-in as `error` in the fragment.
export function parseTwitchRedirect(input: string): string {
  const text = input.trim();
  if (!text)
    throw new TwitchRedirectError("Nothing was pasted; paste the address Twitch sent you to");
  const hashIndex = text.indexOf("#");
  const fragment = hashIndex >= 0 ? text.slice(hashIndex + 1) : text;
  const params = new URLSearchParams(fragment);
  const error = params.get("error");
  if (error) {
    const description = params.get("error_description");
    throw new TwitchRedirectError(`Twitch refused the sign-in: ${description ?? error}`);
  }
  const token = params.get("access_token");
  if (!token || !/^[a-z0-9]+$/i.test(token)) {
    throw new TwitchRedirectError(
      "The pasted address has no access_token; copy the full https://www.twitch.tv/#access_token=… address",
    );
  }
  return token;
}

interface ValidatedTwitchToken {
  clientId: string;
  userId?: string;
  login?: string;
}

// Confirms the token is live and was issued to the Android client: the GQL
// Client-ID must match the token's client, or Twitch counts no watch time. A
// user id or name that is not text counts as none.
export async function validateTwitchAndroidToken(
  token: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ValidatedTwitchToken> {
  const response = await fetchImpl(VALIDATE_ENDPOINT, {
    headers: { authorization: `OAuth ${token}` },
    ...(signal ? { signal } : {}),
  });
  const answer: unknown = await response.json().catch(() => undefined);
  const data = isRecord(answer) ? answer : {};
  const textOf = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  if (!response.ok) {
    const message = textOf(data.message);
    throw new TwitchTokenRejectedError(
      `Twitch rejected the token: HTTP ${response.status}${message ? ` ${message}` : ""}`,
    );
  }
  if (data.client_id !== TWITCH_ANDROID_CLIENT_ID) {
    throw new TwitchTokenRejectedError(
      "That token was not issued by the sign-in link this command printed; open that link and paste the address it ends on",
    );
  }
  return {
    clientId: TWITCH_ANDROID_CLIENT_ID,
    userId: textOf(data.user_id),
    login: textOf(data.login),
  };
}

// Reads one line from an interactive terminal, or everything piped in.
async function readRedirectInput(): Promise<string> {
  if (!process.stdin.isTTY) return readFileSync(0, "utf8");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await prompt.question("Paste the address here: ");
  } finally {
    prompt.close();
  }
}

// Reads, validates and saves the token from a pasted redirect address: the one
// path both `auth twitch browser-login` and `serve` take. Nothing is written
// unless Twitch confirms the token, and the return value carries no token. It
// names the account the sign-in went to. Twitch's confirmation says who signed
// in, so `identify` is asked only when it does not. Once `signal` aborts it
// stores nothing and rejects, without waiting for an answer.
export async function completeTwitchBrowserLogin(options: {
  authDir: string;
  address: string;
  target: SignInTarget;
  identify: IdentifyUser;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  // See saveSignIn.
  prepare?: (id: string) => Promise<void>;
  discard?: (id: string) => Promise<void>;
}): Promise<SignInResult> {
  const { authDir, address, target, identify, fetchImpl, env, signal, prepare, discard } = options;
  const token = parseTwitchRedirect(address);
  signal?.throwIfAborted();
  const { clientId, userId, login } = await withAbortSignal(
    validateTwitchAndroidToken(token, fetchImpl, signal),
    signal,
  );
  try {
    return await saveSignIn({
      authDir,
      platform: "twitch",
      credentials: { twitch: { authToken: token, clientId } },
      target,
      ...(userId === undefined ? {} : { user: { userId, login } }),
      identify,
      env,
      signal,
      prepare,
      discard,
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SignInRefusedError) throw error;
    throw new SignInNotSavedError(errorMessage(error), { cause: error });
  }
}

export async function twitchBrowserLogin(
  authDir: string,
  logger: Logger,
  identify: IdentifyUser,
  target: SignInTarget,
  readInput: () => Promise<string> = readRedirectInput,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  logger.info(
    `Open this link in a browser and sign in to Twitch: ${twitchAndroidAuthorizeUrl()}`,
    "login",
  );
  logger.info(
    "Twitch then sends you to https://www.twitch.tv/#access_token=…. Copy that whole address. If twitch.tv removes the #access_token part before you can copy it, open the browser's developer tools on the Network tab with Preserve log on before signing in, and copy the location header of the id.twitch.tv redirect.",
    "login",
  );
  const result = await completeTwitchBrowserLogin({
    authDir,
    address: await readInput(),
    target,
    identify,
    fetchImpl,
  });
  logger.info(`Twitch browser login complete. ${describeSignIn(result)}`, "login");
}
