import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { isIP, isIPv4, isIPv6, type AddressInfo } from "node:net";
import { twitchExtensionProvider } from "@lurkloot/core/extensions/registry";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { InvalidActivityCursorError } from "@lurkloot/shared/activityHistory";
import { PLATFORMS, type EngineSettings, type Platform } from "@lurkloot/shared/models";
import type {
  ControlPlaneErrorBody,
  ControlPlaneErrorCode,
  MessageAnswer,
  SessionPlatformView,
  SessionView,
} from "@lurkloot/shared/controlPlane";
import { errorMessage } from "@lurkloot/shared/errors";
import {
  isNotificationChannelId,
  NOTIFICATION_CHANNEL_IDS,
  type NotificationChannelId,
} from "@lurkloot/shared/notificationChannels";
import type { LocalCredentialHealth } from "../authStore";
import type { Logger } from "../logger";
import { CliSettingsStoreError } from "../settingsStore";
import { serveAppAsset } from "./appAssets";
import { type WebLogin, WebLoginError } from "./webLogin";
import {
  normalizeAddress,
  NO_TRUSTED_NETWORKS,
  parseTrustedNetworks,
  type TrustedNetworks,
} from "./trustedNetworks";

// `lurkloot serve`'s local HTTP control plane (#975). It carries the popup's
// own RuntimeMessage contract to the farming controller, behind a loopback
// bind, an optional bearer token and a Host check. It never reads credentials:
// the session view is built from safe health fields only.

export const SERVE_TOKEN_ENV = "LURKLOOT_SERVE_TOKEN";
export const SERVE_TRUSTED_NETWORKS_ENV = "LURKLOOT_SERVE_TRUSTED_NETWORKS";
export const SERVE_INSECURE_ENV = "LURKLOOT_SERVE_INSECURE";
export const DEFAULT_SERVE_HOST = "127.0.0.1";
export const DEFAULT_SERVE_PORT = 8420;
// A token guarding a non-loopback bind must not be guessable.
const MIN_SERVE_TOKEN_LENGTH = 16;
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
// One process serves one account; the id lets a later multi-account host add
// sessions without changing the protocol.
const DEFAULT_SESSION_ID = "default";

interface MessageTraits {
  // Names a platform, which must be twitch or kick.
  platform: boolean;
  writesSettings: boolean;
  // Answered from the activity history (#1088), not the controller.
  activityHistory?: true;
}

// The messages the CLI host supports: whether each names a platform, whether
// it writes settings, and whether the activity history answers it. Anything
// else, extension-only messages included (getTabId, playbackTelemetry,
// getPlaybackControl, exportCliCredentials, resumeAfterManualClose,
// resetExtension), is refused before it reaches the controller.
const SUPPORTED_MESSAGES = {
  setTwitchExtensionEnabled: { platform: false, writesSettings: true },
  getSnapshot: { platform: false, writesSettings: false },
  exportDiagnostics: { platform: true, writesSettings: false },
  setPlatformEnabled: { platform: true, writesSettings: true },
  setAutomation: { platform: true, writesSettings: true },
  saveSettings: { platform: false, writesSettings: true },
  updateIdleWatchlist: { platform: true, writesSettings: true },
  claimReward: { platform: true, writesSettings: false },
  removeCompletedCampaigns: { platform: true, writesSettings: false },
  selectRewardLane: { platform: true, writesSettings: false },
  searchCategories: { platform: true, writesSettings: false },
  tickNow: { platform: false, writesSettings: false },
  // Sends a test message through a notification channel's saved setup (#1214).
  testNotificationChannel: { platform: false, writesSettings: false },
  dismissCriticalFailure: { platform: true, writesSettings: false },
  getActivity: { platform: false, writesSettings: false, activityHistory: true },
  getActivitySessions: { platform: true, writesSettings: false, activityHistory: true },
  clearActivity: { platform: false, writesSettings: false, activityHistory: true },
} as const satisfies Partial<Record<RuntimeMessage["type"], MessageTraits>>;

export type ControlPlaneMessageType = keyof typeof SUPPORTED_MESSAGES;
export type ControlPlaneMessage = Extract<RuntimeMessage, { type: ControlPlaneMessageType }>;
type ActivityHistoryMessageType = {
  [Type in ControlPlaneMessageType]: (typeof SUPPORTED_MESSAGES)[Type] extends {
    activityHistory: true;
  }
    ? Type
    : never;
}[ControlPlaneMessageType];
export type ControlPlaneActivityMessage = Extract<
  ControlPlaneMessage,
  { type: ActivityHistoryMessageType }
>;
export function isActivityHistoryMessage(
  message: ControlPlaneMessage,
): message is ControlPlaneActivityMessage {
  return "activityHistory" in SUPPORTED_MESSAGES[message.type];
}
export const SUPPORTED_MESSAGE_TYPES = Object.keys(
  SUPPORTED_MESSAGES,
) as readonly ControlPlaneMessageType[];

function isSupportedMessageType(type: string): type is ControlPlaneMessageType {
  return Object.hasOwn(SUPPORTED_MESSAGES, type);
}

export class ServeConfigError extends Error {}

// True for a name that can only reach this machine: localhost, 127.0.0.0/8 and
// ::1 (bracketed or not, IPv4-mapped included).
export function isLoopbackHost(name: string): boolean {
  const host = name
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost" || host === "localhost.") return true;
  if (isIPv4(host)) return host.startsWith("127.");
  if (isIPv6(host)) {
    if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    return mapped ? mapped[1]!.startsWith("127.") : false;
  }
  return false;
}

// The host name of a Host header value, without its port.
function hostHeaderName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  const colon = trimmed.indexOf(":");
  // More than one colon is a bare IPv6 address, which a Host header may not
  // carry; leave it whole so it fails every comparison.
  if (colon === -1 || trimmed.indexOf(":", colon + 1) !== -1) return trimmed;
  return trimmed.slice(0, colon);
}

export interface ServeBinding {
  host: string;
  port: number;
  token?: string;
  // Devices that need no token. Only ever widens access: what a request may do
  // without this, it may do with it.
  trustedNetworks?: TrustedNetworks;
  // The user turned the access check off: nobody needs a token. The Origin
  // check, and the Host check of a loopback bind, stay.
  insecure?: true;
}

// Reads an on/off variable. Anything else is refused, so a typo neither opens
// the server nor leaves the user guessing why it is closed.
function readSwitch(name: string, value: string | undefined): boolean {
  switch (value?.trim().toLowerCase() ?? "") {
    case "1":
    case "true":
      return true;
    case "":
    case "0":
    case "false":
      return false;
    default:
      throw new ServeConfigError(`${name} must be 1 or 0`);
  }
}

// Validates the bind before anything starts: a non-loopback host needs an
// access token, trusted networks or the insecure switch, and a token must be
// long enough to be one.
export function resolveServeBinding(input: {
  host?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
}): ServeBinding {
  const host = (input.host ?? DEFAULT_SERVE_HOST).trim();
  if (!host) throw new ServeConfigError("--host must not be empty");
  const port = input.port ?? DEFAULT_SERVE_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new ServeConfigError(`--port must be an integer from 0 to 65535, got ${port}`);
  const env = input.env ?? process.env;
  const rawToken = env[SERVE_TOKEN_ENV]?.trim();
  const token = rawToken ? rawToken : undefined;
  if (token && token.length < MIN_SERVE_TOKEN_LENGTH)
    throw new ServeConfigError(
      `${SERVE_TOKEN_ENV} must be at least ${MIN_SERVE_TOKEN_LENGTH} characters long`,
    );
  let trustedNetworks: TrustedNetworks;
  try {
    trustedNetworks = parseTrustedNetworks(env[SERVE_TRUSTED_NETWORKS_ENV] ?? "");
  } catch (error) {
    throw new ServeConfigError(`${SERVE_TRUSTED_NETWORKS_ENV}: ${errorMessage(error)}`);
  }
  // Wins over both, so it works beside the token compose.yaml requires.
  if (readSwitch(SERVE_INSECURE_ENV, env[SERVE_INSECURE_ENV]))
    return { host, port, insecure: true };
  const trusted = trustedNetworks.ranges.length > 0;
  if (!isLoopbackHost(host) && !token && !trusted)
    throw new ServeConfigError(
      `Refusing to bind ${host} without an access token: set ${SERVE_TOKEN_ENV}, list the networks that need none in ${SERVE_TRUSTED_NETWORKS_ENV}, or bind a loopback address`,
    );
  return { host, port, ...(token ? { token } : {}), ...(trusted ? { trustedNetworks } : {}) };
}

export type NotificationEnvironmentFields = Partial<
  Record<NotificationChannelId, readonly string[]>
>;

// Picks named safe fields only, so nothing added to the snapshot or the
// credential reading later can leak through the session view.
export function buildSessionView(input: {
  id?: string;
  version: string;
  snapshot: RuntimeSnapshot<EngineSettings>;
  credentials: Record<Platform, LocalCredentialHealth>;
  notificationEnvironmentFields?: NotificationEnvironmentFields;
}): SessionView {
  const view = (platform: Platform): SessionPlatformView => {
    const live = input.snapshot.state.authHealth[platform];
    const local = input.credentials[platform];
    return {
      enabled: input.snapshot.settings.platform[platform].enabled,
      auth: {
        status: live.status,
        ...(live.reasonCode ? { reasonCode: live.reasonCode } : {}),
        ...(live.checkedAt ? { checkedAt: live.checkedAt } : {}),
        credential: { present: local.present, source: local.source, status: local.status },
      },
    };
  };
  return {
    id: input.id ?? DEFAULT_SESSION_ID,
    version: input.version,
    platforms: { twitch: view("twitch"), kick: view("kick") },
    notificationChannels: Object.fromEntries(
      NOTIFICATION_CHANNEL_IDS.map((id) => [
        id,
        { environmentFields: [...(input.notificationEnvironmentFields?.[id] ?? [])] },
      ]),
    ) as SessionView["notificationChannels"],
  };
}

// A route a feature module adds beside the built-in ones, such as the sign-in
// routes. It runs behind the same Host, Origin and token guard; a POST body is
// read with the same content-type requirement and size limit before the
// handler runs (an empty body reads as {}).
export interface ControlPlaneRoute {
  method: "GET" | "POST" | "DELETE";
  path: string;
  handle(body: unknown): Promise<{ status?: number; body: unknown }>;
}

export interface ControlPlaneOptions extends ServeBinding {
  // True when handleMessage answers the activity messages from a history. A
  // host without one refuses them as unsupported.
  activityHistory?: boolean;
  // True when the settings store applies and saves a patch (serve's config-file
  // store, #1000). A host without one refuses the settings messages with
  // settings_read_only.
  settingsWritable?: boolean;
  handleMessage(message: ControlPlaneMessage): Promise<unknown>;
  describeSession(): Promise<SessionView>;
  logger: Logger;
  maxBodyBytes?: number;
  routes?: readonly ControlPlaneRoute[];
  // The app UI's built bundle (appAssets.ts), served at every path outside
  // /v1. Without one, those paths are 404s, as before.
  appRoot?: string;
  // The app's own sign-in (webLogin.ts): a password, then a session cookie
  // that passes the access check as the token does. Used only when a token is
  // set, since without one there is nothing to sign in to.
  webLogin?: WebLogin;
}

export interface ControlPlane {
  host: string;
  port: number;
  // An address that reaches the server from this machine: the bound one, or
  // 127.0.0.1 for a wildcard bind. What `serve --ready-json` prints.
  localUrl: string;
  close(): Promise<void>;
}

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: ControlPlaneErrorCode,
    message: string,
    readonly headers: Record<string, string> = {},
    // The settings paths a rejected change is about.
    readonly paths?: string[],
  ) {
    super(message);
  }
}

// A settings change the config-file store refused. A change it cannot hold or
// accept is the caller's (400, with the offending paths); a config file it
// cannot read or would not write back is the host's (5xx). Either way nothing
// was saved, and the controller kept its settings.
function settingsStoreRequestError(error: CliSettingsStoreError): RequestError {
  switch (error.code) {
    case "unrepresentable":
      return new RequestError(400, "settings_unrepresentable", error.message, {}, error.paths);
    case "invalid":
      return new RequestError(400, "settings_invalid", error.message, {}, error.paths);
    case "config_unreadable":
      return new RequestError(
        503,
        "settings_unavailable",
        "The config file could not be read; settings were not changed",
        {},
        error.paths,
      );
    case "verification_failed":
      return new RequestError(
        500,
        "settings_not_saved",
        "The config file could not be updated; settings were not changed",
        {},
        error.paths,
      );
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

// Constant-time: both sides are hashed to equal-length digests first.
function tokenMatches(header: string | undefined, expected: Buffer): boolean {
  const match = header ? /^Bearer[ \t]+(\S+)\s*$/i.exec(header) : null;
  const matches = timingSafeEqual(digest(match?.[1] ?? ""), expected);
  return matches && match !== null;
}

// What proxies add to a request: any X-Forwarded-* and these. A proxy that adds
// none cannot be told from a device, which the README warns about.
const FORWARDING_HEADERS = ["forwarded", "via", "x-real-ip", "cf-connecting-ip", "true-client-ip"];

function isForwarded(headers: IncomingHttpHeaders): boolean {
  return Object.keys(headers).some(
    (name) => name.startsWith("x-forwarded-") || FORWARDING_HEADERS.includes(name),
  );
}

// Why a request may not go without the token, or undefined when it may: it
// comes straight from a trusted device, to a Host that a hostile page cannot
// make its own.
export function tokenlessRefusal(
  request: { remoteAddress: string | undefined; headers: IncomingHttpHeaders },
  trusts: (address: string) => boolean,
): { code: "forbidden_client" | "forbidden_host"; message: string } | undefined {
  const address = request.remoteAddress && normalizeAddress(request.remoteAddress);
  if (!address || !trusts(address))
    return {
      code: "forbidden_client",
      message: `${address || "This address"} is not in ${SERVE_TRUSTED_NETWORKS_ENV}`,
    };
  // The peer is a proxy, so its address says nothing about the client's.
  if (isForwarded(request.headers))
    return {
      code: "forbidden_client",
      message: `Requests through a proxy need ${SERVE_TOKEN_ENV}`,
    };
  // DNS rebinding: with no token to stop it, a page on a name that resolves to
  // this server would pass the Origin check. An address cannot be rebound.
  const name = hostHeaderName(request.headers.host ?? "").replace(/^\[(.*)\]$/, "$1");
  if (!isIP(name) && !isLoopbackHost(name))
    return {
      code: "forbidden_host",
      message: `Open the server by its IP address; a host name needs ${SERVE_TOKEN_ENV}`,
    };
  return undefined;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(text)),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(text);
}

function sendError(response: ServerResponse, error: RequestError): void {
  const body: ControlPlaneErrorBody = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.paths ? { paths: error.paths } : {}),
    },
  };
  sendJson(response, error.status, body, error.headers);
}

const ROUTES: Record<string, "GET" | "POST"> = {
  "/v1/health": "GET",
  "/v1/session": "GET",
  "/v1/session/messages": "POST",
};

function requestPath(request: IncomingMessage): string {
  try {
    return new URL(request.url ?? "/", "http://control-plane").pathname;
  } catch {
    return "/";
  }
}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit)
    return Promise.reject(
      new RequestError(413, "payload_too_large", "Request body too large", {
        connection: "close",
      }),
    );
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    request.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        request.pause();
        rejectBody(
          new RequestError(413, "payload_too_large", "Request body too large", {
            connection: "close",
          }),
        );
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (done) return;
      done = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", (error) => {
      if (done) return;
      done = true;
      rejectBody(error);
    });
  });
}

// A JSON content type forces a CORS preflight, which fails with no CORS
// headers, so a cross-site form or text/plain POST never gets here.
async function readJsonBody(
  request: IncomingMessage,
  limit: number,
  allowEmpty = false,
): Promise<unknown> {
  const contentType = request.headers["content-type"] ?? "";
  if (!/^application\/json\s*(;|$)/i.test(contentType))
    throw new RequestError(415, "unsupported_media_type", "Send application/json");
  const text = await readBody(request, limit);
  if (allowEmpty && !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestError(400, "invalid_json", "The body is not valid JSON");
  }
}

// Shape checks before the controller sees a message: a supported type, and a
// known platform on the messages that name one. Field-level validation of a
// settings patch is the settings store's job (#976); only the fields the
// controller reads before the store sees the change are checked here. An
// activity query is checked whole, since the history reads every field.
function messageFieldError(
  type: ControlPlaneMessageType,
  value: Record<string, unknown>,
): string | undefined {
  switch (type) {
    case "saveSettings": {
      const patch = value.settingsPatch;
      return patch === null || typeof patch !== "object" || Array.isArray(patch)
        ? "saveSettings needs a settingsPatch object"
        : undefined;
    }
    case "setTwitchExtensionEnabled":
      return typeof value.provider === "string"
        && twitchExtensionProvider(value.provider)
        && typeof value.enabled === "boolean"
        ? undefined
        : "setTwitchExtensionEnabled needs provider nopixel, fortnite or alienware and a boolean enabled";
    case "testNotificationChannel":
      return isNotificationChannelId(value.channel)
        ? undefined
        : `testNotificationChannel needs channel ${NOTIFICATION_CHANNEL_IDS.join(" or ")}`;
    case "setPlatformEnabled":
    case "setAutomation":
      return typeof value.enabled === "boolean" ? undefined : `${type} needs a boolean enabled`;
    case "updateIdleWatchlist":
      return typeof value.channel === "string"
        && (value.action === "add" || value.action === "remove")
        ? undefined
        : "updateIdleWatchlist needs a string channel and action add or remove";
    case "removeCompletedCampaigns":
      return Array.isArray(value.campaignIds)
        && value.campaignIds.every((id) => typeof id === "string")
        ? undefined
        : "removeCompletedCampaigns needs campaignIds, a list of strings";
    case "getActivity": {
      if (value.category !== "activity" && value.category !== "diagnostic")
        return "getActivity needs category activity or diagnostic";
      if (value.platform !== undefined && !PLATFORMS.includes(value.platform as Platform))
        return "getActivity platform must be twitch or kick";
      if (
        value.limit !== undefined
        && (typeof value.limit !== "number" || !Number.isFinite(value.limit))
      )
        return "getActivity limit must be a number";
      if (value.cursor !== undefined && typeof value.cursor !== "string")
        return "getActivity cursor must be a string";
      if (value.query !== undefined && typeof value.query !== "string")
        return "getActivity query must be a string";
      return undefined;
    }
    default:
      return undefined;
  }
}

function parseControlPlaneMessage(
  value: unknown,
  settingsWritable = false,
  activityHistory = false,
): ControlPlaneMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new RequestError(400, "invalid_message", "The body must be a JSON object");
  const type = (value as { type?: unknown }).type;
  if (typeof type !== "string")
    throw new RequestError(400, "invalid_message", "The message needs a string type");
  if (!isSupportedMessageType(type))
    throw new RequestError(
      422,
      "unsupported_message",
      `Message type ${JSON.stringify(type.slice(0, 64))} is not supported by the CLI host`,
    );
  if (SUPPORTED_MESSAGES[type].platform) {
    const platform = (value as { platform?: unknown }).platform;
    if (typeof platform !== "string" || !PLATFORMS.includes(platform as Platform))
      throw new RequestError(400, "invalid_message", `${type} needs platform twitch or kick`);
  }
  if ("activityHistory" in SUPPORTED_MESSAGES[type] && !activityHistory)
    throw new RequestError(
      422,
      "unsupported_message",
      `Message type ${JSON.stringify(type)} needs an activity history, which this host does not keep`,
    );
  const fieldError = messageFieldError(type, value as Record<string, unknown>);
  if (fieldError) throw new RequestError(400, "invalid_message", fieldError);
  if (SUPPORTED_MESSAGES[type].writesSettings && !settingsWritable)
    throw new RequestError(
      409,
      "settings_read_only",
      `${type} changes settings, which this host reads from its config file only`,
    );
  return value as ControlPlaneMessage;
}

export async function startControlPlane(options: ControlPlaneOptions): Promise<ControlPlane> {
  const { logger } = options;
  const loopbackBind = isLoopbackHost(options.host);
  const expectedToken = options.token ? digest(options.token) : undefined;
  const trustedNetworks = options.trustedNetworks ?? NO_TRUSTED_NETWORKS;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;
  let closing = false;

  // The app's files are what a browser loads before it can ask for the
  // token, so they need no token; the Host check still applies.
  const guardHost = (request: IncomingMessage): void => {
    const hostHeader = request.headers.host;
    // DNS rebinding: a page on a hostile name that resolves to 127.0.0.1
    // still sends its own name as Host.
    if (loopbackBind && (!hostHeader || !isLoopbackHost(hostHeaderName(hostHeader))))
      throw new RequestError(403, "forbidden_host", "Host header is not a loopback name");
  };

  const webLogin = expectedToken ? options.webLogin : undefined;
  const bearerMatches = (request: IncomingMessage): boolean =>
    expectedToken !== undefined && tokenMatches(request.headers.authorization, expectedToken);

  // A session cookie due for renewal gets a fresh one on the response.
  const guardAccess = async (
    request: IncomingMessage,
    response?: ServerResponse,
  ): Promise<void> => {
    if (bearerMatches(request)) return;
    if (webLogin) {
      const session = await webLogin.session(request.headers.cookie);
      if (session.renew) response?.setHeader("set-cookie", session.renew);
      if (session.valid) return;
    }
    if (options.insecure || (!expectedToken && loopbackBind)) return;
    const refusal = tokenlessRefusal(
      { remoteAddress: request.socket.remoteAddress, headers: request.headers },
      // Without a token this machine is let in, as on a loopback bind.
      (address) => trustedNetworks.includes(address) || (!expectedToken && isLoopbackHost(address)),
    );
    if (!refusal) return;
    if (trustedNetworks.ranges.length > 0)
      logger.debug(`Access without a token refused: ${refusal.message}`, "serve");
    // A 401 makes the app ask for a token, which only helps if there is one.
    if (!expectedToken) throw new RequestError(403, refusal.code, refusal.message);
    throw new RequestError(401, "unauthorized", "A valid bearer token is required", {
      "www-authenticate": "Bearer",
    });
  };

  const guardOrigin = (request: IncomingMessage): void => {
    const hostHeader = request.headers.host;
    guardHost(request);
    // Cross-site requests from a browser: only a same-origin page may call.
    const origin = request.headers.origin;
    if (origin !== undefined) {
      let originHost: string | undefined;
      try {
        const parsed = new URL(origin);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") originHost = parsed.host;
      } catch {
        originHost = undefined;
      }
      if (!originHost || !hostHeader || originHost.toLowerCase() !== hostHeader.toLowerCase())
        throw new RequestError(403, "forbidden_origin", "Cross-origin requests are not allowed");
    }
  };

  const guard = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    guardOrigin(request);
    await guardAccess(request, response);
  };

  // The sign-in routes answer before the access check: they are how a
  // browser gets past it. Each still needs the Host and Origin checks.
  const webLoginRefusal = (error: WebLoginError): RequestError => {
    const { refusal } = error;
    switch (refusal.kind) {
      case "wrong_password":
        return new RequestError(401, "wrong_password", "That password is not right");
      case "too_many_attempts":
        return new RequestError(
          429,
          "too_many_attempts",
          `Too many wrong passwords; try again in ${refusal.retryAfterSeconds} s`,
          { "retry-after": String(refusal.retryAfterSeconds) },
        );
      case "password_not_set":
        return new RequestError(409, "password_not_set", "No password is set yet");
      case "password_already_set":
        return new RequestError(409, "password_already_set", "A password is already set");
      case "invalid_password":
        return new RequestError(400, "invalid_password", refusal.message);
    }
  };

  const signInRoute = async (
    path: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> => {
    if (path !== "/v1/login" && !path.startsWith("/v1/login/") && path !== "/v1/logout")
      return false;
    guardOrigin(request);
    const allowed = path === "/v1/login" ? ["GET", "POST"] : ["POST"];
    if (!allowed.includes(request.method ?? ""))
      throw new RequestError(
        405,
        "method_not_allowed",
        `This endpoint allows ${allowed.join(", ")}`,
        {
          allow: allowed.join(", "),
        },
      );
    if (path === "/v1/login" && request.method === "GET") {
      const signedIn =
        bearerMatches(request)
        || (webLogin !== undefined && (await webLogin.session(request.headers.cookie)).valid);
      sendJson(response, 200, {
        available: webLogin !== undefined,
        method: webLogin ? await webLogin.method() : null,
        signedIn,
      });
      return true;
    }
    if (!webLogin) throw new RequestError(404, "not_found", "This server has no sign-in");
    if (path === "/v1/logout") {
      const cleared = await webLogin.signOutCookie();
      sendJson(response, 200, { signedIn: false }, cleared ? { "set-cookie": cleared } : {});
      return true;
    }
    const body = await readJsonBody(request, maxBodyBytes);
    const fields = typeof body === "object" && body !== null && !Array.isArray(body) ? body : {};
    const { password, current, method, firstChoice } = fields as {
      password?: unknown;
      current?: unknown;
      method?: unknown;
      firstChoice?: unknown;
    };
    const address = request.socket.remoteAddress;
    if (path === "/v1/login/method") {
      // Only the access token is chosen here: a password is chosen by setting
      // one (/v1/login/setup).
      if (method !== "token")
        throw new RequestError(400, "invalid_request", 'Send { method: "token" }');
      await guardAccess(request);
      try {
        const cleared = await webLogin.useToken({ firstChoice: firstChoice === true });
        logger.info("Web sign-in set to the access token alone", "serve");
        sendJson(response, 200, { method: "token" }, cleared ? { "set-cookie": cleared } : {});
      } catch (error) {
        if (error instanceof WebLoginError) throw webLoginRefusal(error);
        throw error;
      }
      return true;
    }
    try {
      let cookie: string;
      if (path === "/v1/login") {
        try {
          cookie = await webLogin.signIn(password, address);
        } catch (error) {
          if (error instanceof WebLoginError && error.refusal.kind !== "password_not_set")
            logger.warn(`Web sign-in refused from ${address ?? "an unknown address"}`, "serve");
          throw error;
        }
        logger.info(`Web sign-in from ${address ?? "an unknown address"}`, "serve");
      } else if (path === "/v1/login/setup") {
        // The first password is for whoever is let in without one to choose:
        // the token holder, or a trusted network. No session exists yet.
        await guardAccess(request);
        cookie = await webLogin.setUp(password);
        logger.info("Web sign-in password set", "serve");
      } else if (path === "/v1/login/password") {
        await guardAccess(request);
        // The token is the key to everything; a session must know the password.
        cookie = await webLogin.changePassword(
          password,
          bearerMatches(request) ? { tokenHolder: true } : { tokenHolder: false, current, address },
        );
        logger.info("Web sign-in password changed; other browsers signed out", "serve");
      } else {
        throw new RequestError(404, "not_found", "No such endpoint");
      }
      sendJson(response, 200, { signedIn: true }, { "set-cookie": cookie });
    } catch (error) {
      if (error instanceof WebLoginError) throw webLoginRefusal(error);
      throw error;
    }
    return true;
  };

  const route = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (closing) throw new RequestError(503, "shutting_down", "The server is shutting down");
    const path = requestPath(request);
    if (options.appRoot && path !== "/v1" && !path.startsWith("/v1/")) {
      guardHost(request);
      // With no token to ask for, the app could only fail: say why instead.
      if (!expectedToken) await guardAccess(request);
      await serveAppAsset(options.appRoot, request, response, path);
      return;
    }
    if (await signInRoute(path, request, response)) return;
    await guard(request, response);
    const extra = options.routes?.filter((candidate) => candidate.path === path) ?? [];
    if (extra.length > 0) {
      const match = extra.find((candidate) => candidate.method === request.method);
      if (!match) {
        const allowed = extra.map((candidate) => candidate.method).join(", ");
        throw new RequestError(405, "method_not_allowed", `This endpoint allows ${allowed}`, {
          allow: allowed,
        });
      }
      const body =
        match.method === "POST" ? await readJsonBody(request, maxBodyBytes, true) : undefined;
      const result = await match.handle(body);
      sendJson(response, result.status ?? 200, result.body);
      return;
    }
    const method = ROUTES[path];
    if (!method) throw new RequestError(404, "not_found", "No such endpoint");
    if (request.method !== method)
      throw new RequestError(405, "method_not_allowed", `This endpoint requires ${method}`, {
        allow: method,
      });
    if (path === "/v1/health") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (path === "/v1/session") {
      sendJson(response, 200, await options.describeSession());
      return;
    }
    const body = await readJsonBody(request, maxBodyBytes);
    const message = parseControlPlaneMessage(
      body,
      options.settingsWritable ?? false,
      options.activityHistory ?? false,
    );
    const result = await options.handleMessage(message);
    const answer: MessageAnswer<unknown> = { result: result ?? null };
    sendJson(response, 200, answer);
  };

  const server = createServer((request, response) => {
    route(request, response)
      .catch((error: unknown) => {
        // A file that failed mid-stream: its status is already out.
        if (response.headersSent) {
          logger.error(errorMessage(error), "serve");
          response.destroy();
          return;
        }
        if (error instanceof RequestError) {
          sendError(response, error);
          return;
        }
        // A page cursor this history did not issue is the caller's mistake.
        if (error instanceof InvalidActivityCursorError) {
          sendError(response, new RequestError(400, "invalid_message", error.message));
          return;
        }
        if (error instanceof CliSettingsStoreError) {
          const mapped = settingsStoreRequestError(error);
          if (mapped.status >= 500) logger.error(errorMessage(error), "serve");
          sendError(response, mapped);
          return;
        }
        // Engine errors are English diagnostics with no credential values,
        // but the body still carries only a generic message.
        logger.error(errorMessage(error), "serve");
        sendError(response, new RequestError(500, "internal_error", "The request failed"));
      })
      .finally(() => {
        // The path only: a query string is the client's and could carry anything.
        logger.debug(`${request.method} ${requestPath(request)} ${response.statusCode}`, "serve");
        // An unread body (refused or over the limit) must not keep the socket.
        if (!request.complete) response.once("finish", () => request.destroy());
      });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port, options.host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  server.on("error", (error) => logger.error(errorMessage(error), "serve"));
  const address = server.address() as AddressInfo;
  const shownHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
  const url = `http://${shownHost}:${address.port}/`;
  // A wildcard bind is no address to open: name the one that works here.
  const wildcard = address.address === "0.0.0.0" || address.address === "::";
  const localUrl = wildcard ? `http://127.0.0.1:${address.port}/` : url;
  const localNote = wildcard ? `, on this machine ${localUrl}` : "";
  const trustedNote = trustedNetworks.ranges.join(", ");
  const tokenNote = options.insecure
    ? " (no token; open to anyone)"
    : expectedToken
      ? ` (bearer token required${trustedNote ? `, except from ${trustedNote}` : ""})`
      : trustedNote && !loopbackBind
        ? ` (no token; open to ${trustedNote})`
        : "";
  if (options.insecure)
    logger.warn(
      `${SERVE_INSECURE_ENV} is on: anyone who can reach this address can change settings and sign in or out; ${SERVE_TOKEN_ENV} and ${SERVE_TRUSTED_NETWORKS_ENV} are ignored`,
      "serve",
    );
  logger.info(
    options.appRoot
      ? `App and control plane at ${url}${tokenNote}${localNote}`
      : `Control plane listening on ${url.slice(0, -1)}${tokenNote}`,
    "serve",
  );

  return {
    host: address.address,
    port: address.port,
    localUrl,
    close: () =>
      new Promise<void>((resolveClose) => {
        if (closing) {
          resolveClose();
          return;
        }
        closing = true;
        server.close(() => resolveClose());
        // Keep-alive sockets would hold close() open indefinitely.
        server.closeAllConnections();
      }),
  };
}
