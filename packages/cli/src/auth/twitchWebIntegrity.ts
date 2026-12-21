import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  integrityExpiry,
  type TwitchIntegrity,
  type TwitchIntegrityRequest,
} from "@lurkloot/core/twitchIntegrity";
import { TWITCH_DASHBOARD_QUERY } from "@lurkloot/core/twitch";

export interface KasadaProof {
  workTime: number;
  id: string;
  answers: number[];
  duration: number;
  d: number;
  st: number;
  rst: number;
}

export interface KasadaProofInput {
  clearanceToken: string;
  salt: string;
  workTime: number;
  id: string;
  st: number;
  rst: number;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// Twitch packs p.js as a small integer stream and one string pool. Variable
// names and the string-tag property change between SDK builds; the integer
// codec, the 6-tag table, and the string opcode do not. Decode just that pool:
// evaluating the remote script would run the whole SDK. If the packer changes,
// fail closed and report the drift to the CLI caller.
export interface KasadaScript {
  salts: string[];
  sdkVersion: string;
}

interface PackedLayout {
  packed: string;
  alphabet: string;
  radix: number;
  tags: number[];
  stringTagIndex: number;
}

// Index by UTF-16 code unit, as the SDK's `a[i]` does. Code points would
// disagree once the alphabet contains a character outside the BMP.
function codeUnitIndexes(text: string): Map<string, number> {
  const codes = new Map<string, number>();
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character !== undefined) codes.set(character, index);
  }
  return codes;
}

function readPackedLayout(source: string): PackedLayout | undefined {
  const encoded =
    /var [\w$]+="([^"]+)";var [\w$]+="length";var [\w$]+=[\w$]+\([\w$]+,"([^"]+)",(\d+)\)/.exec(
      source,
    );
  const stringTag = /if\([\w$]+===[\w$]+\[(\d+)\]\)\{if\(([\w$]+)!=null&&\2\.[\w$]+\)/.exec(source);
  if (!encoded || stringTag?.index === undefined) return undefined;
  let tags: number[] | undefined;
  let nearest = Number.POSITIVE_INFINITY;
  for (const match of source.matchAll(/var [\w$]+=\[(\d+(?:,\d+){5})\];\{/g)) {
    if (match.index === undefined) continue;
    const distance = Math.abs(match.index - stringTag.index);
    if (distance < nearest) {
      nearest = distance;
      tags = match[1]?.split(",").map(Number);
    }
  }
  const packed = encoded[1];
  const alphabet = encoded[2];
  const radix = Number(encoded[3]);
  const stringTagIndex = Number(stringTag[1]);
  if (
    packed === undefined
    || alphabet === undefined
    || !tags
    || tags.length !== 6
    || tags.some((tag) => !Number.isInteger(tag))
    || !Number.isInteger(radix)
    || !Number.isInteger(stringTagIndex)
    || stringTagIndex < 0
    || stringTagIndex >= tags.length
  ) {
    return undefined;
  }
  return { packed, alphabet, radix, tags, stringTagIndex };
}

export function decodeKasadaScript(source: string): KasadaScript {
  if (source.length > 1_000_000)
    throw new Error("Twitch SDK packed layout changed (oversized script)");
  const layout = readPackedLayout(source);
  if (!layout) throw new Error("Twitch SDK packed layout changed");
  const { packed, alphabet, radix, tags, stringTagIndex } = layout;
  const base = alphabet.length - radix;
  if (radix <= 0 || base <= 0 || packed.length > 500_000)
    throw new Error("Twitch SDK packed layout changed");
  const codes = codeUnitIndexes(alphabet);
  const values: number[] = [];
  for (let offset = 0; offset < packed.length; ) {
    let value = 0;
    let multiplier = 1;
    while (true) {
      if (offset >= packed.length)
        throw new Error("Twitch SDK packed layout changed (truncated stream)");
      const digit = codes.get(packed[offset] ?? "");
      offset += 1;
      if (digit === undefined) throw new Error("Twitch SDK packed layout changed (unknown digit)");
      if (digit < radix) {
        value += multiplier * digit;
        values.push(value | 0);
        break;
      }
      value += multiplier * ((digit % radix) + radix);
      multiplier *= base;
      if (!Number.isSafeInteger(value) || !Number.isSafeInteger(multiplier)) {
        throw new Error("Twitch SDK packed layout changed (invalid integer)");
      }
    }
  }

  // The packer places its string pool in a final splice. The key is
  // `length + 4` because the prefix string is still empty when
  // `(prefix + true).length` is computed by the SDK.
  const size = values.length;
  const start = (values[size - 1] ?? 0) ^ (size + 4);
  const length = values[start + 1];
  if (
    start < 0
    || length === undefined
    || length <= 0
    || length > 200_000
    || start + length + 2 > size
    || values[start] !== tags[stringTagIndex]
  ) {
    throw new Error("Twitch SDK packed layout changed (invalid string pool)");
  }
  let pool = "";
  for (let i = 0; i < length; i++) {
    const encodedCharacter = values[start + 2 + i] ?? 0;
    pool += String.fromCharCode((encodedCharacter & 0xffffffc0) | ((encodedCharacter * 41) & 63));
  }
  if (!pool.includes("tp-v2-input")) throw new Error("Twitch SDK proof scheme changed");

  const candidates = [
    ...new Set(
      [...pool.matchAll(/[0-9a-f]{64,}/g)].flatMap((match) =>
        Array.from({ length: match[0].length - 63 }, (_, index) =>
          match[0].slice(index, index + 64),
        ),
      ),
    ),
  ];
  if (candidates.length === 0 || candidates.length > 12)
    throw new Error("Twitch SDK salt layout changed");
  return { salts: candidates, sdkVersion: readSdkVersion(values, pool, tags[stringTagIndex]) };
}

// The pool runs its strings together with no separator, so a string that starts
// with a digit would extend a version matched in the pool text. The bytecode
// refers to each string as `tag, length, start`, which gives the exact bounds.
function readSdkVersion(values: number[], pool: string, stringTag: number | undefined): string {
  const versions = new Set<string>();
  for (let index = 0; index + 2 < values.length; index++) {
    if (values[index] !== stringTag) continue;
    const length = values[index + 1] ?? 0;
    const start = values[index + 2] ?? -1;
    if (length <= 0 || start < 0 || start + length > pool.length) continue;
    const text = pool.slice(start, start + length);
    if (/^j-\d+\.\d+\.\d+$/.test(text)) versions.add(text);
  }
  const [sdkVersion] = versions;
  if (versions.size !== 1 || sdkVersion === undefined)
    throw new Error("Twitch SDK version changed");
  return sdkVersion;
}

export function decodeKasadaSaltCandidates(source: string): string[] {
  return decodeKasadaScript(source).salts;
}

export function buildKasadaProof(input: KasadaProofInput): KasadaProof {
  const started = performance.now();
  const { clearanceToken, salt, workTime, id, st, rst } = input;
  if (!clearanceToken || !/^[0-9a-f]{64}$/.test(salt) || !/^[0-9a-f]{32}$/.test(id)) {
    throw new Error("Cannot build Twitch SDK proof from invalid clearance, salt, or id");
  }
  let chain = sha256(`tp-v2-input${clearanceToken.slice(0, 16)}, ${workTime}, ${id}, ${salt}`);
  const answers: number[] = [];
  for (let round = 0; round < 2; round++) {
    let matched = false;
    for (let candidate = 1; candidate <= 100_000; candidate++) {
      const digest = sha256(`${candidate}, ${chain}`);
      const score = 16 ** 13 / (Number.parseInt(digest.slice(0, 13), 16) + 1);
      if (score < 5) continue;
      answers.push(candidate);
      chain = digest;
      matched = true;
      break;
    }
    if (!matched) throw new Error("Twitch SDK proof search exhausted");
  }
  return {
    workTime,
    id,
    answers,
    duration: Math.round((performance.now() - started) * 1000) / 1000,
    d: rst - st,
    st,
    rst,
  };
}

const WEB_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const SDK_BASE =
  "https://k.twitchcdn.net/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39-8ed7-437e-a3be-862e0f06eea3";
// The page publishes the build id the web client sends as Client-Version.
const TWITCH_BUILD_ID =
  /window\.__twilightBuildID="([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/;
// One ordinary desktop Chrome identity for every request in a mint: a headless
// marker, or a different agent between clearance and mint, is an easy flag.
const WEB_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
const EXPIRY_SKEW_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
// A failed mint repeats the whole SDK exchange, so retries wait 1, 2, 4… up to
// 30 minutes rather than hitting Twitch's anti-bot endpoints on every call.
const FAILURE_BACKOFF_MS = 60_000;
const MAX_FAILURE_BACKOFF_MS = 30 * 60_000;
// After this many failed mints in a row, the warning names the sign-in that
// needs no integrity token. Once per run of failures: a success starts over.
const FAILED_MINTS_BEFORE_SIGN_IN_HINT = 3;

export interface TwitchWebIntegrityOptions {
  authToken: string;
  deviceId: string;
  kasadaSessionCookie?: string;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  onSessionCookie?: (value: string) => void;
  now?: () => number;
}

function jsonResponse<T>(response: Response, label: string): Promise<T> {
  if (!response.ok) throw new Error(`${label} failed: HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

function expirationOf(response: { expiration?: number | string }, token: string): number {
  const raw = response.expiration;
  if (typeof raw === "number" && Number.isFinite(raw))
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return integrityExpiry(token);
}

export class TwitchWebIntegrityManager {
  private readonly fetcher: NonNullable<TwitchWebIntegrityOptions["fetcher"]>;
  private readonly sessionId = randomBytes(8).toString("hex");
  private sessionCookie?: string;
  private clientVersion?: string;
  private bundle?: TwitchIntegrity;
  private inFlight?: { promise: Promise<boolean>; controller: AbortController; waiters: number };
  private failures = 0;
  private retryAt = 0;
  private readonly now: () => number;

  constructor(private readonly options: TwitchWebIntegrityOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.sessionCookie = options.kasadaSessionCookie;
    this.now = options.now ?? Date.now;
  }

  current(): TwitchIntegrity | undefined {
    return this.bundle && this.bundle.expiresAt - Date.now() > EXPIRY_SKEW_MS
      ? this.bundle
      : undefined;
  }

  // onWarning hears problems a mint got past. Callers share one mint, so only
  // the caller that started it is told.
  async ensure(
    request: TwitchIntegrityRequest = {},
    onWarning?: (message: string) => void,
  ): Promise<boolean> {
    request.signal?.throwIfAborted();
    const current = this.current();
    if (
      current
      && (!request.forceRefresh
        || (request.rejectedToken && request.rejectedToken !== current.integrity))
    ) {
      request.onIntegrityCaptured?.(current);
      return true;
    }
    if (!this.inFlight) {
      // Inside the backoff window the caller proceeds without a token, as it
      // would when the extension cannot capture one. The failure itself was
      // already raised to the caller whose mint failed.
      if (this.now() < this.retryAt) return false;
      const flight = {
        controller: new AbortController(),
        waiters: 0,
        promise: undefined as unknown as Promise<boolean>,
      };
      flight.promise = this.mint(flight.controller.signal, onWarning)
        .then(
          (minted) => {
            this.failures = 0;
            this.retryAt = 0;
            return minted;
          },
          (error: unknown) => {
            // Cancellation by the last waiter says nothing about Twitch.
            if (!flight.controller.signal.aborted) {
              this.retryAt =
                this.now()
                + Math.min(FAILURE_BACKOFF_MS * 2 ** this.failures, MAX_FAILURE_BACKOFF_MS);
              this.failures++;
              if (this.failures === FAILED_MINTS_BEFORE_SIGN_IN_HINT) {
                onWarning?.(
                  `Could not get a Twitch integrity token ${this.failures} times in a row, so `
                    + 'requests that need one will keep failing with "failed integrity check". '
                    + "Sign in to Twitch with your browser instead, with `lurkloot auth twitch "
                    + "browser-login` or on the app's Accounts page: that sign-in needs no "
                    + "integrity token.",
                );
              }
            }
            throw error;
          },
        )
        .finally(() => {
          if (this.inFlight === flight) this.inFlight = undefined;
        });
      this.inFlight = flight;
    }
    const flight = this.inFlight;
    flight.waiters++;
    let onAbort: (() => void) | undefined;
    try {
      const aborted =
        request.signal
        && new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(
              request.signal?.reason
                ?? new DOMException("This operation was aborted", "AbortError"),
            );
          request.signal?.addEventListener("abort", onAbort, { once: true });
          if (request.signal?.aborted) onAbort();
        });
      const minted = await (aborted ? Promise.race([flight.promise, aborted]) : flight.promise);
      const updated = this.current();
      if (minted && updated) request.onIntegrityCaptured?.(updated);
      return Boolean(minted && updated);
    } finally {
      if (onAbort) request.signal?.removeEventListener("abort", onAbort);
      if (--flight.waiters === 0 && this.inFlight === flight) {
        flight.controller.abort();
        this.inFlight = undefined;
      }
    }
  }

  private fetchBounded(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    return this.fetcher(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  }

  // A problem with the page alone must not stop the mint. It falls back to the
  // last build id read, or to no Client-Version at all; the dashboard check at
  // the end of the mint still decides whether the token is usable.
  private async fetchClientVersion(
    signal: AbortSignal,
    onWarning?: (message: string) => void,
  ): Promise<string | undefined> {
    try {
      const page = await this.fetchBounded(
        "https://www.twitch.tv/",
        { headers: { "User-Agent": WEB_USER_AGENT, Accept: "text/html" } },
        signal,
      );
      if (!page.ok) throw new Error(`HTTP ${page.status}`);
      const buildId = (await page.text()).match(TWITCH_BUILD_ID)?.[1];
      if (!buildId) throw new Error("the page has no build id");
      this.clientVersion = buildId;
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      onWarning?.(
        `Could not read the Twitch web client version (${reason}); ${
          this.clientVersion ? "reusing the last one read" : "minting integrity without it"
        }`,
      );
    }
    return this.clientVersion;
  }

  // The script failing abandons the page request. Aborting here, rather than
  // the mint's own signal, keeps the original error and leaves the retry backoff
  // in place: that backoff is skipped only when the caller cancelled the mint.
  private async fetchMintVersions(
    signal: AbortSignal,
    onWarning?: (message: string) => void,
  ): Promise<{ clientVersion: string | undefined; sdkSource: string }> {
    const cancelSibling = new AbortController();
    const either = AbortSignal.any([signal, cancelSibling.signal]);
    try {
      const [clientVersion, sdkSource] = await Promise.all([
        this.fetchClientVersion(either, onWarning),
        this.fetchSdkScript(either),
      ]);
      return { clientVersion, sdkSource };
    } catch (error) {
      cancelSibling.abort(error);
      throw error;
    }
  }

  // The script names its own SDK version, so the request does not carry one.
  private async fetchSdkScript(signal: AbortSignal): Promise<string> {
    const sdk = await this.fetchBounded(
      `${SDK_BASE}/p.js`,
      { headers: { "User-Agent": WEB_USER_AGENT, Referer: "https://www.twitch.tv/" } },
      signal,
    );
    if (!sdk.ok) throw new Error(`Twitch SDK script failed: HTTP ${sdk.status}`);
    return sdk.text();
  }

  private async mint(signal: AbortSignal, onWarning?: (message: string) => void): Promise<boolean> {
    const { authToken, deviceId } = this.options;
    if (!this.sessionCookie) {
      throw new Error(
        "Twitch web integrity needs a Kasada session cookie from a new extension export",
      );
    }
    if (!authToken || !deviceId)
      throw new Error("Twitch web integrity needs an OAuth token and device ID");

    const authorization = `OAuth ${authToken}`;
    const validation = await this.fetchBounded(
      "https://id.twitch.tv/oauth2/validate",
      { headers: { Authorization: authorization } },
      signal,
    );
    const identity = await jsonResponse<{ client_id?: string }>(
      validation,
      "Twitch OAuth validation",
    );
    if (identity.client_id !== WEB_CLIENT_ID)
      throw new Error("Twitch OAuth token does not belong to the web client");

    const { clientVersion, sdkSource } = await this.fetchMintVersions(signal, onWarning);
    const { salts, sdkVersion } = decodeKasadaScript(sdkSource);

    const fpStart = Date.now();
    const fp = await this.fetchBounded(
      `${SDK_BASE}/fp?x-kpsdk-v=${sdkVersion}`,
      {
        headers: {
          Cookie: `KP_UIDz-ssn=${this.sessionCookie}`,
          "User-Agent": WEB_USER_AGENT,
          Referer: "https://www.twitch.tv/",
          Origin: "https://www.twitch.tv",
        },
      },
      signal,
    );
    const fpEnd = Date.now();
    const clearanceToken = fp.headers.get("x-kpsdk-ct");
    if (!fp.ok || !clearanceToken)
      throw new Error(`Twitch SDK clearance failed: HTTP ${fp.status}`);
    const rotated = fp.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";", 1)[0])
      .find((pair) => pair.startsWith("KP_UIDz-ssn="))
      ?.slice("KP_UIDz-ssn=".length);
    if (rotated && rotated !== this.sessionCookie) {
      this.sessionCookie = rotated;
      this.options.onSessionCookie?.(rotated);
    }

    const requestBase = {
      "Client-ID": WEB_CLIENT_ID,
      Authorization: authorization,
      "X-Device-Id": deviceId,
      "Client-Session-Id": this.sessionId,
      ...(clientVersion ? { "Client-Version": clientVersion } : {}),
      "User-Agent": WEB_USER_AGENT,
      Origin: "https://www.twitch.tv",
      Referer: "https://www.twitch.tv/",
    };
    const dashboardQuery = {
      operationName: TWITCH_DASHBOARD_QUERY.operationName,
      variables: TWITCH_DASHBOARD_QUERY.variables,
      extensions: { persistedQuery: { version: 1, sha256Hash: TWITCH_DASHBOARD_QUERY.sha256Hash } },
    };

    for (const salt of salts) {
      signal.throwIfAborted();
      const workTime = Date.now();
      const proof = buildKasadaProof({
        clearanceToken,
        salt,
        workTime,
        id: randomBytes(16).toString("hex"),
        st: fpStart,
        rst: fpEnd,
      });
      const mint = await this.fetchBounded(
        "https://gql.twitch.tv/integrity",
        {
          method: "POST",
          headers: {
            ...requestBase,
            "Client-Request-Id": randomBytes(16).toString("hex"),
            "x-kpsdk-ct": clearanceToken,
            "x-kpsdk-cd": JSON.stringify(proof),
            "x-kpsdk-v": sdkVersion,
          },
        },
        signal,
      );
      const issued = await jsonResponse<{ token?: string; expiration?: number | string }>(
        mint,
        "Twitch integrity mint",
      );
      if (!issued.token) continue;
      const token = issued.token;
      const checkDashboard = async (
        query:
          | typeof dashboardQuery
          | {
              operationName: string;
              variables: typeof TWITCH_DASHBOARD_QUERY.variables;
              query: string;
            },
      ) => {
        const response = await this.fetchBounded(
          "https://gql.twitch.tv/gql",
          {
            method: "POST",
            headers: {
              ...requestBase,
              "Client-Request-Id": randomBytes(16).toString("hex"),
              "Client-Integrity": token,
              "Content-Type": "text/plain;charset=UTF-8",
            },
            body: JSON.stringify(query),
          },
          signal,
        );
        if (!response.ok)
          throw new Error(`Twitch integrity validation failed: HTTP ${response.status}`);
        return response.json() as Promise<{
          data?: { currentUser?: { dropCampaigns?: unknown[] } };
          errors?: { message?: string }[];
        }>;
      };
      let checked = await checkDashboard(dashboardQuery);
      if (checked.errors?.some((error) => error.message === "PersistedQueryNotFound")) {
        checked = await checkDashboard({
          operationName: TWITCH_DASHBOARD_QUERY.operationName,
          variables: TWITCH_DASHBOARD_QUERY.variables,
          query: TWITCH_DASHBOARD_QUERY.inlineQuery,
        });
      }
      if (!Array.isArray(checked.data?.currentUser?.dropCampaigns) || checked.errors?.length)
        continue;
      this.bundle = {
        integrity: token,
        deviceId,
        clientSessionId: this.sessionId,
        ...(clientVersion ? { clientVersion } : {}),
        userAgent: WEB_USER_AGENT,
        expiresAt: expirationOf(issued, token),
      };
      return true;
    }
    throw new Error("Twitch rejected every browserless integrity proof from its current SDK");
  }
}
