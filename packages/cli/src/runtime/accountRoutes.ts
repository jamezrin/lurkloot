import { withTimeout } from "@lurkloot/core/abort";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import { createActivityMessageHandler } from "@lurkloot/shared/activityHistory";
import type {
  AccountFarmingView,
  AccountsAnswer,
  AccountView,
  AvailableUpdate,
  DeviceLoginView,
  MessageAnswer,
  PauseAllAnswer,
} from "@lurkloot/shared/controlPlane";
import type { DiagnosticSecrets } from "@lurkloot/shared/diagnostics";
import type { EngineSettings, Platform } from "@lurkloot/shared/models";
import {
  NOTIFICATION_CHANNEL_IDS,
  type NotificationChannelId,
} from "@lurkloot/shared/notificationChannels";
import type { Account, LocalCredentialHealth } from "../accountRegistry";
import type { AccountRef } from "../settingsDocument";
import { CLI_VERSION } from "../version";
import {
  type ControlPlaneMessage,
  type ControlPlaneRoute,
  isActivityHistoryMessage,
  parseControlPlaneMessage,
  RequestError,
} from "./controlPlane";
import { exportCliDiagnostics, knownNames } from "./diagnostics";
import type { AccountEngine } from "./accountEngine";
import type { PauseAll } from "./pauseAll";
import {
  AccountUnavailableError,
  type SupervisedAccount,
  type Supervisor,
  UnknownAccountError,
} from "./supervisor";

// `serve`'s routes for the accounts it farms: the list of them, pausing and
// resuming them all, and the messages each account's engine answers.

// How long the list waits for an account's snapshot. They are asked at the same
// time, so one that hangs costs the whole list no more.
const SNAPSHOT_WAIT_MS = 2_000;

type NotificationEnvironmentFields = Partial<Record<NotificationChannelId, readonly string[]>>;

export interface AccountRoutesOptions {
  supervisor: Pick<Supervisor, "accounts" | "send">;
  // Answers the pause-all routes. Without it there are none.
  pauseAll?: Pick<PauseAll, "pause" | "resume" | "switchPending">;
  // The newer version the update check found (updateCheck.ts), if any.
  availableUpdate?: () => AvailableUpdate | undefined;
  loadSettings(account: AccountRef): Promise<EngineSettings>;
  // The network-free credential reading `auth status` reports.
  describeCredentials(account: Account): LocalCredentialHealth;
  // The device login that signs in to the account, or adds one to the platform.
  deviceLogin(target: { id: string } | { add: Platform }): DeviceLoginView | null;
  // Whether the settings store applies and saves a patch (serve's config-file
  // store, #1000). Without one, settings messages get settings_read_only.
  settingsWritable: boolean;
  serverPreferences: boolean;
  // The notification channel fields the environment sets, by channel.
  notificationEnvironmentFields: NotificationEnvironmentFields;
  diagnosticSecrets?: () => DiagnosticSecrets;
  // The accounts as the registry holds them, names included. The supervisor's
  // accounts have the name of one an SA_* variable signs in blanked, but the
  // file still holds it, and an export must not print it.
  registryAccounts?: () => readonly Account[];
}

// Its answers for an id the supervisor does not have, and for one with no
// engine to ask.
export const unknownAccount = () =>
  new RequestError(404, "unknown_account", "There is no such account");
const unavailable = () =>
  new RequestError(503, "account_unavailable", "The account is not running; the log says why");

export function requireAccount(
  supervisor: Pick<Supervisor, "accounts">,
  id: string | undefined,
): SupervisedAccount {
  const found = supervisor.accounts().find(({ account }) => account.id === id);
  if (!found) throw unknownAccount();
  return found;
}

// An account's engine farms its own platform only, so a message about the other
// one is a mistake, not something to ignore. The settings store refuses a patch
// with the other platform's settings itself.
function refuseOtherPlatform(message: ControlPlaneMessage, { platform }: Account): void {
  const named = [
    ...("platform" in message && message.platform !== undefined ? [message.platform] : []),
    ...(message.type === "saveSettings" ? (message.tickAfterSavePlatforms ?? []) : []),
    ...(message.type === "setTwitchExtensionEnabled" ? ["twitch"] : []),
  ];
  if (named.some((name) => name !== platform))
    throw new RequestError(
      400,
      "invalid_message",
      `${message.type} is not about ${platform}, the platform of this account`,
    );
}

function describeFarming(
  { state, settings }: RuntimeSnapshot<EngineSettings>,
  platform: Platform,
): AccountFarmingView {
  const { status, reasonCode, channel, campaignId, rewardId, supplementalWatch } =
    state.sessions[platform];
  const campaign = supplementalWatch
    ? undefined
    : state.campaigns[platform].find((item) => item.id === campaignId);
  const title = supplementalWatch?.id ?? campaign?.name;
  const reward = campaign?.rewards.find((item) => item.id === rewardId);
  return {
    session: { status, ...(reasonCode ? { reasonCode } : {}) },
    ...(state.manualClosePause?.[platform] ? { manualClosePaused: true } : {}),
    // With the check off nothing clears a failure found before, and the views
    // show none either.
    ...(settings.criticalFailurePromptEnabled
    && state.criticalHealth?.[platform]?.status === "flagged"
      ? { failing: true }
      : {}),
    ...(status === "watching" && channel
      ? {
          watching: {
            channel: channel.displayName ?? channel.username,
            ...(title ? { title } : {}),
            ...(reward && reward.requiredMinutes > 0
              ? {
                  reward: {
                    name: reward.name,
                    watchedMinutes: reward.watchedMinutes,
                    requiredMinutes: reward.requiredMinutes,
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

export function accountRoutes(options: AccountRoutesOptions): ControlPlaneRoute[] {
  const { supervisor, pauseAll } = options;

  const send = async (id: string, message: ControlPlaneMessage): Promise<unknown> => {
    try {
      return await supervisor.send(id, message);
    } catch (error) {
      if (error instanceof UnknownAccountError) throw unknownAccount();
      if (error instanceof AccountUnavailableError) throw unavailable();
      throw error;
    }
  };
  const readSnapshot = async (id: string) =>
    (await send(id, { type: "getSnapshot" })) as RuntimeSnapshot<EngineSettings>;

  // The names of every account, not only the one shown: the registry's, read
  // now and never failing the export, and each running engine's authHealth.
  const namesOfAccounts = async (
    shownId: string,
    shown: RuntimeSnapshot<EngineSettings>,
  ): Promise<Account[]> => {
    const entries = supervisor.accounts();
    const states = await Promise.all(
      entries.map(async ({ account, engine }) => {
        if (account.id === shownId) return { account, state: shown.state };
        if (!engine) return undefined;
        try {
          return { account, state: (await readSnapshot(account.id)).state };
        } catch {
          return undefined;
        }
      }),
    );
    let registry: readonly Account[] = [];
    try {
      registry = options.registryAccounts?.() ?? [];
    } catch {
      // Nothing more is known of the names then.
    }
    return knownNames(
      [...entries.map(({ account }) => account), ...registry],
      states.flatMap((entry) => entry ?? []),
    );
  };

  const answer = async (
    { account, engine }: SupervisedAccount,
    message: ControlPlaneMessage,
  ): Promise<unknown> => {
    if (!engine) throw unavailable();
    if (message.type === "exportDiagnostics") {
      const snapshot = await readSnapshot(account.id);
      return exportCliDiagnostics({
        snapshot,
        names: await namesOfAccounts(account.id, snapshot),
        events: engine.recentDiagnostics(),
        platform: message.platform,
        secrets: options.diagnosticSecrets?.(),
        history: { source: "live buffer" },
      });
    }
    if (isActivityHistoryMessage(message))
      return createActivityMessageHandler(engine.activityHistory)(message);
    return send(account.id, message);
  };

  // The snapshot each engine still owes the list. An engine that hangs is asked
  // once, not again with every poll. By engine, so the next one of the account
  // never gets its answer.
  const owed = new WeakMap<AccountEngine, Promise<RuntimeSnapshot<EngineSettings>>>();
  const isCurrent = (id: string, engine: AccountEngine) =>
    supervisor.accounts().some((entry) => entry.account.id === id && entry.engine === engine);

  // Only while the engine is the account's, because it is asked by id.
  const snapshotForList = (id: string, engine: AccountEngine) => {
    const pending = owed.get(engine);
    if (pending) return pending;
    const asked = readSnapshot(id);
    owed.set(engine, asked);
    const answered = () => void owed.delete(engine);
    asked.then(answered, answered);
    return asked;
  };

  // What the list says of an account besides its settings, from one snapshot.
  // Picks named safe fields only, so nothing added to the account, the snapshot
  // or the credential reading later can leak through the list.
  const describeAccount = async ({
    account,
    engine,
    failed,
  }: SupervisedAccount): Promise<Pick<AccountView, "auth" | "farming">> => {
    const { present, source, status } = options.describeCredentials(account);
    const credential = { present, source, status };
    const withoutAnswer = (status: "checking" | "unavailable") => ({
      auth: { status, credential },
    });
    if (!engine) return withoutAnswer(failed ? "unavailable" : "checking");
    const { id } = account;
    // The account was removed or got another engine since the list was begun.
    if (!isCurrent(id, engine)) return withoutAnswer("checking");
    // One account that does not answer must not hide the others.
    const snapshot = await withTimeout(snapshotForList(id, engine), SNAPSHOT_WAIT_MS).catch(
      () => undefined,
    );
    if (!isCurrent(id, engine)) return withoutAnswer("checking");
    if (!snapshot) return withoutAnswer("unavailable");
    const { state } = snapshot;
    const live = state.authHealth[account.platform];
    return {
      auth: {
        status: live.status,
        ...(live.reasonCode ? { reasonCode: live.reasonCode } : {}),
        ...(live.checkedAt ? { checkedAt: live.checkedAt } : {}),
        credential,
      },
      farming: describeFarming(snapshot, account.platform),
    };
  };

  const switchAllRoute = (
    path: string,
    switchAll: () => Promise<PauseAllAnswer>,
  ): ControlPlaneRoute => ({
    method: "POST",
    path,
    handle: async () => {
      if (!options.settingsWritable)
        throw new RequestError(
          409,
          "settings_read_only",
          "This changes settings, which this host reads from its config file only",
        );
      return { body: await switchAll() };
    },
  });

  return [
    ...(pauseAll
      ? [
          switchAllRoute("/v1/accounts/pause-all", pauseAll.pause),
          switchAllRoute("/v1/accounts/resume-all", pauseAll.resume),
        ]
      : []),
    {
      method: "GET",
      path: "/v1/accounts",
      compressed: true,
      handle: async () => {
        const accounts = await Promise.all(
          supervisor.accounts().map(async (entry): Promise<AccountView> => {
            const { id, platform, login, placeholder } = entry.account;
            // Sample before reading settings. A switch that finishes during
            // the read may have saved after the value we are about to return.
            const switchPending = pauseAll?.switchPending(id);
            const settings = await options.loadSettings({ id, platform });
            return {
              id,
              platform,
              ...(login ? { login } : {}),
              enabled: settings.platform[platform].enabled,
              ...(switchPending ? { switchPending: true } : {}),
              running: entry.engine !== undefined,
              ...(await describeAccount(entry)),
              ...(placeholder ? { placeholder } : {}),
              ...(entry.repeats === undefined ? {} : { repeats: entry.repeats }),
              deviceLogin: options.deviceLogin({ id }),
            };
          }),
        );
        const update = options.availableUpdate?.();
        const body: AccountsAnswer = {
          version: CLI_VERSION,
          ...(update ? { update } : {}),
          ...(options.serverPreferences ? { serverPreferences: true } : {}),
          notificationChannels: Object.fromEntries(
            NOTIFICATION_CHANNEL_IDS.map((id) => [
              id,
              { environmentFields: [...(options.notificationEnvironmentFields[id] ?? [])] },
            ]),
          ) as AccountsAnswer["notificationChannels"],
          accounts,
          deviceLogins: {
            twitch: options.deviceLogin({ add: "twitch" }),
            kick: options.deviceLogin({ add: "kick" }),
          },
        };
        return { body };
      },
    },
    {
      method: "POST",
      path: "/v1/accounts/:id/messages",
      compressed: true,
      handle: async (body, { id }) => {
        const found = requireAccount(supervisor, id);
        const message = parseControlPlaneMessage(body, options.settingsWritable);
        refuseOtherPlatform(message, found.account);
        const result = await answer(found, message);
        return {
          body: { result: result ?? null } satisfies MessageAnswer<unknown>,
          ...(message.type === "getSnapshot" ? { tagged: true } : {}),
        };
      },
    },
  ];
}
