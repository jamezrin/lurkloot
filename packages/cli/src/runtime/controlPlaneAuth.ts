import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import type {
  AddAccountOptions,
  BrowserLoginLink,
  ControlPlaneErrorCode,
  DeviceLoginAnswer,
  DeviceLoginStatus,
  DeviceLoginView,
  LogoutAnswer,
  RemoveAccountAnswer,
  SignInAnswer,
} from "@lurkloot/shared/controlPlane";
import { errorMessage } from "@lurkloot/shared/errors";
import { isRecord } from "@lurkloot/shared/records";
import {
  type Account,
  accountCredentialHealth,
  type PlatformCredentials,
  readAccounts,
  retryWhileLocked,
  signOutAccount,
} from "../accountRegistry";
import {
  AccountNotRemovableError,
  type RemovalNote,
  removeAccountEverywhere,
} from "../accountRemoval";
import {
  DeviceLoginExpiredError,
  waitForDeviceApproval,
  type DeviceLoginFlow,
  type Sleep,
} from "../auth/deviceLogin";
import {
  parseCredentialBlob,
  platformImport,
  TwitchExportIncompleteError,
} from "../auth/importCredentials";
import { startKickDeviceLogin } from "../auth/kickDeviceFlow";
import type { ImpersonationBackend } from "../transport/impersonation";
import {
  completeTwitchBrowserLogin,
  SignInNotSavedError,
  TWITCH_BROWSER_LOGIN_REDIRECT_URI,
  TwitchRedirectError,
  TwitchTokenRejectedError,
  twitchAndroidAuthorizeUrl,
} from "../auth/twitchBrowserLogin";
import {
  type IdentifyUser,
  saveSignIn,
  type SignInRefusal,
  SignInRefusedError,
  type SignInResult,
} from "../auth/signIn";
import { startTwitchDeviceLogin } from "../auth/twitchDeviceFlow";
import type { Logger } from "../logger";
import { newAccountSettings } from "../newAccountSettings";
import type { AccountsSettingsStore } from "../settingsDocument";
import { requireAccount, unknownAccount } from "./accountRoutes";
import { RequestError, type ControlPlaneRoute } from "./controlPlane";
import type { Supervisor } from "./supervisor";

// `serve`'s sign-in routes (#978), and the one that removes an account. They run
// the CLI's own login flows (the modules in src/auth/), never a new credential
// path, and write the same private auth store the `auth` commands write. No
// response and no log line carries a token, the pasted address, an imported
// credential, or a Twitch device code; the Kick link (whose uuid and code let
// anyone collect the token once approved) goes to the caller only, never to the
// log.

const PLATFORM_LABEL: Record<Platform, string> = { twitch: "Twitch", kick: "Kick" };
// The redirect address is a URL; anything longer is not one.
const MAX_ADDRESS_LENGTH = 8 * 1024;
const SIGN_IN_NOT_SAVED = "The sign-in could not be saved; the log says why";
const SETTINGS_NOT_SAVED =
  "The settings of the new account could not be saved, so it was not added; the log says why";

const REFUSALS: Record<SignInRefusal, { status: number; code: ControlPlaneErrorCode }> = {
  rejected: { status: 422, code: "login_rejected" },
  other_user: { status: 409, code: "other_user" },
  unknown_user: { status: 409, code: "unknown_user" },
  unknown_account: { status: 404, code: "unknown_account" },
};

export interface AuthFlowsOptions {
  authDir: string;
  logger: Logger;
  // Asks the platform who signed in.
  identify: IdentifyUser;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  // The impersonating library the Kick TV-link sign-in sends through, picked
  // from the running transport (default impit).
  kickSignInBackend?: ImpersonationBackend;
  startDeviceLogin?: Partial<Record<Platform, (signal: AbortSignal) => Promise<DeviceLoginFlow>>>;
  sleep?: Sleep;
  now?: () => number;
  // Called after the store changed (sign-in or logout), with the account it
  // changed for, e.g. to have that account ticked. `switchedOn` says that the
  // sign-in added the account and switched it on in the settings.
  onCredentialsChanged?: (accountId: string, switchedOn: boolean) => void;
  // Writes the settings of an account that is added. Without it they are left
  // as they are, and none can be copied.
  updateSettings?: NonNullable<AccountsSettingsStore["update"]>;
  // What else goes with an account that was removed from the store.
  // close() aborts the signal, so a deletion that takes long does not hold it up.
  deleteData: (accountId: string, signal: AbortSignal) => Promise<RemovalNote[]>;
  deleteSettings: (accountId: string) => Promise<RemovalNote[]>;
}

// What a sign-in is for: one account, or a new one.
type FlowTarget =
  | { kind: "account"; id: string; platform: Platform }
  | ({ kind: "add"; platform: Platform } & AddAccountOptions);

// No account id has a colon.
const keyOf = (target: FlowTarget) =>
  target.kind === "add" ? `add:${target.platform}` : target.id;

interface FlowRecord {
  abort: AbortController;
  view: DeviceLoginView;
  done: Promise<void>;
}

export interface AuthFlows {
  deviceLogin(target: FlowTarget): DeviceLoginView | null;
  startDeviceLogin(target: FlowTarget): Promise<DeviceLoginView>;
  cancelDeviceLogin(target: FlowTarget): Promise<DeviceLoginView | null>;
  // The target's platform is twitch.
  completeTwitchBrowserLogin(target: FlowTarget, address: string): Promise<SignInAnswer>;
  importCredentials(target: FlowTarget, blob: unknown): Promise<SignInAnswer>;
  logout(account: Pick<Account, "id" | "platform">): Promise<LogoutAnswer>;
  remove(account: Pick<Account, "id" | "platform">): Promise<RemoveAccountAnswer>;
  close(): Promise<void>;
}

// Per target, one in-flight device login and one direct sign-in: Twitch's
// browser sign-in, or an import of the extension's credentials file. Those of
// other targets go on beside them. A logout, a removal, a cancel, close() or
// starting another of either kind ends what is in flight: its signal aborts the
// sleep and the request, and a late approval is dropped before anything is
// saved. Only a direct sign-in waits with that until it is saved, because what it
// was given may be refused and the device login still works.
export function createAuthFlows(options: AuthFlowsOptions): AuthFlows {
  const { authDir, logger, identify, updateSettings } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const records = new Map<string, FlowRecord>();
  const direct = new Map<string, { abort: AbortController; done: Promise<unknown> }>();
  // The direct sign-ins and removals that run, for close() to wait for. Aborting
  // a sign-in ends it soon, once it has undone what it prepared.
  const running = new Set<Promise<unknown>>();
  // Accounts being removed. A sign-in to one could outlive it.
  const removing = new Set<string>();
  // Accounts a sign-in switched on, until it is followed or taken back.
  const switchedOn = new Set<string>();
  const closing = new AbortController();

  const starters: Record<Platform, (signal: AbortSignal) => Promise<DeviceLoginFlow>> = {
    twitch:
      options.startDeviceLogin?.twitch
      ?? (() => startTwitchDeviceLogin(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})),
    kick:
      options.startDeviceLogin?.kick
      ?? (() => startKickDeviceLogin({ backend: options.kickSignInBackend })),
  };

  const environmentOverride = (accountId: string) =>
    accountCredentialHealth(authDir, accountId, env).source === "environment";

  // The cause names a file on the host, so it goes to the log only.
  const storeError = (message: string, error: unknown): RequestError => {
    logger.error(errorMessage(error), "serve");
    return new RequestError(500, "internal_error", message);
  };

  // Why a sign-in was not saved, as the routes answer it.
  const notSaved = (error: unknown): RequestError => {
    const cause = error instanceof SignInNotSavedError ? error.cause : error;
    if (cause instanceof RequestError) return cause;
    if (!(cause instanceof SignInRefusedError)) return storeError(SIGN_IN_NOT_SAVED, error);
    const { status, code } = REFUSALS[cause.reason];
    return new RequestError(status, code, cause.message, {}, undefined, cause.login);
  };

  const refuseWhenClosed = () => {
    if (closing.signal.aborted)
      throw new RequestError(503, "shutting_down", "The server is shutting down");
  };

  const isAccountOf = (platform: Platform, id: string): boolean => {
    const { accounts, failure } = readAccounts(authDir, env);
    if (failure !== undefined) throw new Error(failure);
    return accounts.some((account) => account.id === id && account.platform === platform);
  };

  // Before anything starts, so nobody signs in for nothing.
  const refuseUnusable = (target: FlowTarget) => {
    refuseWhenClosed();
    if (target.kind === "account" && removing.has(target.id)) throw unknownAccount();
    if (target.kind !== "add" || target.copySettingsFrom === undefined) return;
    let usable: boolean;
    try {
      usable = isAccountOf(target.platform, target.copySettingsFrom);
    } catch (error) {
      throw storeError(SIGN_IN_NOT_SAVED, error);
    }
    if (!usable)
      throw new RequestError(
        400,
        "invalid_request",
        `copySettingsFrom must be the id of a ${PLATFORM_LABEL[target.platform]} account`,
      );
    if (!updateSettings)
      throw new RequestError(
        409,
        "settings_read_only",
        "This host only reads its config file, so it cannot copy settings",
      );
  };

  // What every sign-in is saved with.
  const savingOptions = (target: FlowTarget, signal: AbortSignal) => {
    const common = { authDir, target, identify, env, signal };
    if (target.kind !== "add" || !updateSettings) return common;
    const { platform, copySettingsFrom: copyFrom } = target;
    const settings = newAccountSettings(updateSettings, { platform, copyFrom }, (id) =>
      isAccountOf(platform, id),
    );
    return {
      ...common,
      prepare: async (id: string) => {
        try {
          await settings.prepare(id);
          if (settings.switchedOn(id)) switchedOn.add(id);
        } catch (error) {
          logger.error(errorMessage(error), "serve");
          throw new RequestError(500, "settings_not_saved", SETTINGS_NOT_SAVED);
        }
      },
      discard: async (id: string) => {
        switchedOn.delete(id);
        try {
          await settings.discard(id);
        } catch (error) {
          logger.warn(
            `The settings written for ${id}, which was not added, could not be taken back: ${errorMessage(error)}`,
            "serve",
          );
        }
      },
    };
  };

  const answerOf = (platform: Platform, saved: SignInResult): SignInAnswer => ({
    platform,
    ...saved,
    environmentOverride: environmentOverride(saved.accountId),
  });

  const changed = (accountId: string) => {
    const wasSwitchedOn = switchedOn.delete(accountId);
    try {
      options.onCredentialsChanged?.(accountId, wasSwitchedOn);
    } catch (error) {
      logger.warn(errorMessage(error), "serve");
    }
  };

  const cancelledError = () =>
    closing.signal.aborted
      ? new RequestError(503, "shutting_down", "The server is shutting down")
      : new RequestError(409, "login_cancelled", "The sign-in was cancelled");

  const cancel = async (key: string): Promise<DeviceLoginView | null> => {
    const signIn = direct.get(key);
    signIn?.abort.abort();
    const record = records.get(key);
    record?.abort.abort();
    await Promise.all([signIn?.done, record?.done]);
    return record ? { ...record.view } : null;
  };

  const track = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    running.add(settled);
    void settled.then(() => running.delete(settled));
    return work;
  };

  // A sign-in whose request carries all it needs. `refusal` says why it failed.
  const signInDirectly = async (
    target: FlowTarget,
    what: string,
    signIn: (signal: AbortSignal) => Promise<SignInResult>,
    refusal: (error: unknown) => RequestError,
  ): Promise<SignInAnswer> => {
    const key = keyOf(target);
    direct.get(key)?.abort.abort();
    const abort = new AbortController();
    const work = track(signIn(abort.signal));
    const own = { abort, done: work.catch(() => undefined) };
    direct.set(key, own);
    let saved: SignInResult;
    try {
      saved = await work;
    } catch (error) {
      throw abort.signal.aborted ? cancelledError() : refusal(error);
    } finally {
      if (direct.get(key) === own) direct.delete(key);
    }
    // A device login still pending must not overwrite it when it is approved
    // later.
    await cancel(key);
    logger.info(`${what}; token saved for ${saved.accountId}`, "serve");
    changed(saved.accountId);
    return answerOf(target.platform, saved);
  };

  const finish = (
    record: FlowRecord,
    status: DeviceLoginStatus,
    outcome: Pick<DeviceLoginView, "error" | "errorCode" | "result"> = {},
  ) => {
    record.view = { ...record.view, status, finishedAt: iso(), ...outcome };
  };

  const fail = (record: FlowRecord, error: unknown) => {
    const { code, login } =
      error instanceof RequestError
        ? error
        : { code: "upstream_unavailable" as const, login: undefined };
    finish(record, "failed", {
      error: { message: errorMessage(error), ...(login ? { login } : {}) },
      errorCode: code,
    });
  };

  const drive = async (target: FlowTarget, record: FlowRecord, flow: DeviceLoginFlow) => {
    const { signal } = record.abort;
    const { platform } = target;
    const label = PLATFORM_LABEL[platform];
    try {
      const token = await waitForDeviceApproval(flow, {
        signal,
        ...(options.sleep ? { sleep: options.sleep } : {}),
        now,
      });
      // A cancelled or replaced flow saves nothing, even if it was approved.
      if (signal.aborted) {
        finish(record, "cancelled");
        return;
      }
      let saved: SignInResult;
      try {
        const credentials = flow.credentials(token);
        saved = await saveSignIn({ ...savingOptions(target, signal), platform, credentials });
      } catch (error) {
        signal.throwIfAborted();
        throw notSaved(error);
      }
      finish(record, "approved", { result: answerOf(platform, saved) });
      logger.info(`${label} device login complete; token saved for ${saved.accountId}`, "serve");
      changed(saved.accountId);
    } catch (error) {
      if (signal.aborted) finish(record, "cancelled");
      else if (error instanceof DeviceLoginExpiredError) {
        finish(record, "expired", { error: { message: error.message } });
        logger.info(`${label} device login expired`, "serve");
      } else {
        fail(record, error);
        // The message of this one names who signed in, which is for the caller only.
        const stranger = error instanceof RequestError && error.code === "other_user";
        logger.warn(
          stranger
            ? `${label} device login failed for ${keyOf(target)}: ${error.code}`
            : `${label} device login failed: ${errorMessage(error)}`,
          "serve",
        );
      }
    } finally {
      // Disposing (Kick's impersonating client) can reject a poll still in flight;
      // that is the cancel, not a failure.
      await flow.dispose().catch((error: unknown) => logger.debug(errorMessage(error), "serve"));
    }
  };

  return {
    deviceLogin: (target) => {
      const record = records.get(keyOf(target));
      return record ? { ...record.view } : null;
    },

    async startDeviceLogin(target) {
      refuseUnusable(target);
      const { platform } = target;
      const key = keyOf(target);
      const abort = new AbortController();
      let settle: () => void = () => {};
      const record: FlowRecord = {
        abort,
        view: { platform, status: "starting", startedAt: iso() },
        done: new Promise<void>((resolveDone) => {
          settle = resolveDone;
        }),
      };
      // Claim the slot before any await, so two starts racing each other (or
      // a start racing close()) can never leave a flow nobody can cancel.
      const previous = records.get(key);
      records.set(key, record);
      direct.get(key)?.abort.abort();
      if (previous) {
        previous.abort.abort();
        await previous.done;
      }
      if (abort.signal.aborted) {
        finish(record, "cancelled");
        settle();
        throw cancelledError();
      }
      let flow: DeviceLoginFlow | undefined;
      let pending: DeviceLoginView;
      try {
        flow = await starters[platform](abort.signal);
        pending = {
          ...record.view,
          status: "pending",
          verificationUrl: flow.verificationUrl,
          userCode: flow.userCode,
          expiresAt: new Date(now() + flow.expiresInMs).toISOString(),
        };
      } catch (error) {
        await flow?.dispose().catch(() => undefined);
        settle();
        if (abort.signal.aborted) {
          finish(record, "cancelled");
          throw cancelledError();
        }
        fail(record, error);
        logger.warn(
          `${PLATFORM_LABEL[platform]} device login could not start: ${errorMessage(error)}`,
          "serve",
        );
        throw new RequestError(
          502,
          "upstream_unavailable",
          `Could not start the ${PLATFORM_LABEL[platform]} sign-in: ${errorMessage(error)}`,
        );
      }
      if (abort.signal.aborted) {
        finish(record, "cancelled");
        await flow.dispose().catch(() => undefined);
        settle();
        throw cancelledError();
      }
      record.view = pending;
      logger.info(`${PLATFORM_LABEL[platform]} device login started`, "serve");
      void drive(target, record, flow).finally(settle);
      return { ...record.view };
    },

    cancelDeviceLogin: (target) => cancel(keyOf(target)),

    async completeTwitchBrowserLogin(target, address) {
      refuseUnusable(target);
      if (address.length > MAX_ADDRESS_LENGTH)
        throw new RequestError(400, "invalid_redirect", "That is not a Twitch redirect address");
      return signInDirectly(
        target,
        "Twitch browser login complete",
        (signal) =>
          completeTwitchBrowserLogin({
            ...savingOptions(target, signal),
            address,
            fetchImpl: options.fetchImpl,
          }),
        (error) => {
          if (error instanceof TwitchRedirectError)
            return new RequestError(400, "invalid_redirect", error.message);
          if (error instanceof TwitchTokenRejectedError)
            return new RequestError(422, "login_rejected", error.message);
          if (error instanceof SignInNotSavedError || error instanceof SignInRefusedError)
            return notSaved(error);
          logger.warn(`Twitch browser login: ${errorMessage(error)}`, "serve");
          return new RequestError(
            502,
            "upstream_unavailable",
            "Could not reach Twitch to check the token",
          );
        },
      );
    },

    async importCredentials(target, blob) {
      refuseUnusable(target);
      const { platform } = target;
      const credentials = importedCredentials(platform, blob);
      return signInDirectly(
        target,
        `${PLATFORM_LABEL[platform]} sign-in imported`,
        (signal) => saveSignIn({ ...savingOptions(target, signal), platform, credentials }),
        notSaved,
      );
    },

    async logout({ id, platform }) {
      await cancel(id);
      let forgotten: boolean;
      try {
        forgotten = await retryWhileLocked(() => signOutAccount(authDir, id));
      } catch (error) {
        throw storeError("The stored sign-in could not be removed; the log says why", error);
      }
      logger.info(
        forgotten ? `Forgot stored ${id} credentials` : `No stored ${id} credentials to forget`,
        "serve",
      );
      if (forgotten) changed(id);
      return { platform, forgotten, environmentOverride: environmentOverride(id) };
    },

    async remove({ id, platform }) {
      refuseWhenClosed();
      if (removing.has(id)) throw unknownAccount();
      removing.add(id);
      let notes: RemovalNote[];
      try {
        notes = await track(
          removeAccountEverywhere({
            authDir,
            id,
            env,
            // The account is off the list by now, so a sign-in to it that still
            // runs cannot save anything.
            deleteData: async () => {
              const record = records.get(id);
              await cancel(id);
              if (records.get(id) === record) records.delete(id);
              return options.deleteData(id, closing.signal);
            },
            deleteSettings: options.deleteSettings,
          }),
        );
      } catch (error) {
        if (!(error instanceof AccountNotRemovableError))
          throw storeError("The account could not be removed; the log says why", error);
        throw error.reason === "unknown"
          ? unknownAccount()
          : new RequestError(409, "account_supplied_by_environment", error.message);
      } finally {
        removing.delete(id);
      }
      // The device login that added the account, or signed in to it, has no more
      // to say.
      const adding = keyOf({ kind: "add", platform });
      if (records.get(adding)?.view.result?.accountId === id) records.delete(adding);
      for (const { level, message } of notes) logger[level](message, "serve");
      return { platform, accountId: id, incomplete: notes.some(({ level }) => level === "warn") };
    },

    async close() {
      closing.abort(new Error("Lurkloot is shutting down"));
      await Promise.all([...new Set([...records.keys(), ...direct.keys()])].map(cancel));
      await Promise.all(running);
    },
  };
}

// One platform's sign-in out of the extension's credentials file. The answers
// quote nothing of the file.
function importedCredentials(platform: Platform, blob: unknown): PlatformCredentials {
  let parsed: PlatformCredentials;
  try {
    parsed = parseCredentialBlob(blob);
  } catch (error) {
    throw new RequestError(400, "invalid_credentials_file", errorMessage(error));
  }
  try {
    const credentials = platformImport(parsed, platform);
    if (credentials) return credentials;
  } catch (error) {
    if (!(error instanceof TwitchExportIncompleteError)) throw error;
    throw new RequestError(422, "credentials_file_incomplete", error.message);
  }
  throw new RequestError(
    422,
    "credentials_file_lacks_platform",
    `The file has no ${PLATFORM_LABEL[platform]} sign-in`,
  );
}

function parseObjectBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body))
    throw new RequestError(400, "invalid_request", "The body must be a JSON object");
  return body;
}

// What the body of a route that adds an account asks for besides the sign-in.
// The body of an import is the file itself, which may turn out to be anything.
function addTarget(platform: Platform, body: unknown): FlowTarget {
  const target: FlowTarget = { kind: "add", platform };
  const options = isRecord(body) ? body.options : undefined;
  if (options === undefined) return target;
  const copySettingsFrom = isRecord(options) ? options.copySettingsFrom : null;
  if (copySettingsFrom === undefined) return target;
  if (typeof copySettingsFrom !== "string")
    throw new RequestError(400, "invalid_request", "options takes { copySettingsFrom }, an id");
  return { ...target, copySettingsFrom };
}

// The sign-in routes, once to add an account and once for each account:
//   /v1/accounts/sign-in/:platform   goes to a new account, unless its user is
//                                    here already. POST bodies take `options`.
//   /v1/accounts/:id/sign-in         accepts only that account's user
// and below either:
//   GET    …/browser-login    the sign-in link to open (Twitch only)
//   POST   …/browser-login    { address } the page Twitch ended on
//   POST   …/import           the extension's credentials file
//   POST   …/device-login     start (replaces one in flight)
//   GET    …/device-login     its status
//   DELETE …/device-login     cancel it
// Also:
//   POST   /v1/accounts/:id/logout    forget the stored credential
//   DELETE /v1/accounts/:id           remove the account and all it has
// `sign-in` can never be an account id, but its routes go first, as `:id` takes
// anything.
export function createAuthRoutes(
  flows: AuthFlows,
  supervisor: Pick<Supervisor, "accounts">,
): ControlPlaneRoute[] {
  const deviceLoginAnswer = <Login extends DeviceLoginView | null>(deviceLogin: Login) => ({
    body: { deviceLogin } satisfies DeviceLoginAnswer<Login>,
  });
  const twitchOnly = (target: FlowTarget): FlowTarget => {
    if (target.platform !== "twitch")
      throw new RequestError(404, "not_found", "Kick has no browser sign-in");
    return target;
  };
  type TargetOf = (body: unknown, params: Readonly<Record<string, string>>) => FlowTarget;
  const browserLogin = (base: string, targetOf: TargetOf): ControlPlaneRoute[] => [
    {
      method: "GET",
      path: `${base}/browser-login`,
      handle: async (body, params) => {
        twitchOnly(targetOf(body, params));
        return {
          body: {
            platform: "twitch",
            authorizeUrl: twitchAndroidAuthorizeUrl(),
            redirectUri: TWITCH_BROWSER_LOGIN_REDIRECT_URI,
          } satisfies BrowserLoginLink,
        };
      },
    },
    {
      method: "POST",
      path: `${base}/browser-login`,
      handle: async (body, params) => {
        const address = parseObjectBody(body).address;
        const target = twitchOnly(targetOf(body, params));
        if (typeof address !== "string")
          throw new RequestError(
            400,
            "invalid_request",
            "Send { address }: the https://www.twitch.tv/#access_token=… address Twitch ended on",
          );
        return { body: await flows.completeTwitchBrowserLogin(target, address) };
      },
    },
  ];
  const otherSignIns = (base: string, targetOf: TargetOf): ControlPlaneRoute[] => [
    {
      method: "POST",
      path: `${base}/import`,
      handle: async (body, params) => ({
        body: await flows.importCredentials(targetOf(body, params), body),
      }),
    },
    {
      method: "POST",
      path: `${base}/device-login`,
      handle: async (body, params) =>
        deviceLoginAnswer(await flows.startDeviceLogin(targetOf(body, params))),
    },
    {
      method: "GET",
      path: `${base}/device-login`,
      handle: async (body, params) => deviceLoginAnswer(flows.deviceLogin(targetOf(body, params))),
    },
    {
      method: "DELETE",
      path: `${base}/device-login`,
      handle: async (body, params) =>
        deviceLoginAnswer(await flows.cancelDeviceLogin(targetOf(body, params))),
    },
  ];
  const toAccount: TargetOf = (_body, { id: asked }) => {
    const { id, platform, placeholder } = requireAccount(supervisor, asked).account;
    if (placeholder) throw unknownAccount();
    return { kind: "account", id, platform };
  };
  const adding = "/v1/accounts/sign-in";
  const existing = "/v1/accounts/:id/sign-in";
  return [
    ...browserLogin(`${adding}/twitch`, (body) => addTarget("twitch", body)),
    ...PLATFORMS.flatMap((platform) =>
      otherSignIns(`${adding}/${platform}`, (body) => addTarget(platform, body)),
    ),
    ...browserLogin(existing, toAccount),
    ...otherSignIns(existing, toAccount),
    {
      method: "POST",
      path: "/v1/accounts/:id/logout",
      handle: async (_body, { id }) => ({
        body: await flows.logout(requireAccount(supervisor, id).account),
      }),
    },
    {
      method: "DELETE",
      path: "/v1/accounts/:id",
      handle: async (_body, { id }) => ({
        body: await flows.remove(requireAccount(supervisor, id).account),
      }),
    },
  ];
}
