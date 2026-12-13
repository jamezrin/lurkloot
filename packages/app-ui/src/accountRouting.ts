import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { AccountView, ControlPlaneErrorCode } from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { PLATFORMS, type Platform, type SchedulerState } from "@lurkloot/shared/models";
import { mergePlatformStates } from "@lurkloot/shared/platformState";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { ControlPlaneError, isControlPlaneError } from "./api";

// `lurkloot serve` farms each account in its own engine, and each engine
// answers for its platform alone: it shows the other one off and empty. The
// popup's views expect one snapshot of both platforms, so this sends every
// message to the accounts it is about and joins what they answer. It relies on
// serve having at most one account per platform.

type SaveSettings = Extract<RuntimeMessage, { type: "saveSettings" }>;

// Where each message goes. An answer that is a snapshot is joined with the
// other account's; any other answer passes through unchanged.
// - "platform": to the account of the platform it names.
// - "twitch": to the Twitch account, as Twitch Extensions are Twitch's.
// - "every": to every account. One that cannot answer shows as unavailable.
// - "everyOrFail": to every account, and it fails if one of them does.
// - "any": to one account, the first that is running. This includes what serve
//   supports on no account, so that serve refuses it.
// - "settings": split by the settings it changes (see saveSettings).
const ROUTES: Record<
  RuntimeMessage["type"],
  "platform" | "twitch" | "every" | "everyOrFail" | "any" | "settings"
> = {
  getSnapshot: "every",
  tickNow: "every",
  clearActivity: "everyOrFail",
  saveSettings: "settings",
  testNotificationChannel: "any",
  setTwitchExtensionEnabled: "twitch",
  setPlatformEnabled: "platform",
  setAutomation: "platform",
  updateIdleWatchlist: "platform",
  claimReward: "platform",
  removeCompletedCampaigns: "platform",
  selectRewardLane: "platform",
  searchCategories: "platform",
  dismissCriticalFailure: "platform",
  getActivity: "platform",
  getActivitySessions: "platform",
  exportDiagnostics: "platform",
  getPlaybackControl: "platform",
  playbackTelemetry: "platform",
  resumeAfterManualClose: "platform",
  resetExtension: "any",
  exportCliCredentials: "any",
  getTabId: "any",
};

export interface AccountRouter {
  send<T>(message: RuntimeMessage): Promise<T>;
}

export function isSnapshot(value: unknown): value is RuntimeSnapshot {
  return (
    typeof value === "object"
    && value !== null
    && "settings" in value
    && "state" in value
    && typeof (value as { settings: unknown }).settings === "object"
  );
}

function hasCode(error: unknown, ...codes: ControlPlaneErrorCode[]): boolean {
  return isControlPlaneError(error) && (codes as string[]).includes(error.code);
}

// The account has no running engine, so nothing happened to the message.
const isNotRunning = (error: unknown) => hasCode(error, "account_unavailable", "unknown_account");

// The failure is about one account. Any other one, such as a lost connection or
// a refused token, is about serve.
const isOfOneAccount = (error: unknown) => isNotRunning(error) || hasCode(error, "internal_error");

// The state to show for an account that cannot answer: what it last had, except
// for what only a running engine can say.
function unansweredState(last: SchedulerState = DEFAULT_STATE): SchedulerState {
  return {
    ...last,
    sessions: DEFAULT_STATE.sessions,
    authHealth: { twitch: { status: "unavailable" }, kick: { status: "unavailable" } },
    chatPresence: undefined,
    twitchExtensions: undefined,
  };
}

export function createAccountRouter(options: {
  // The accounts as last read, or as they are now with `reread`. Messages are
  // sent often, so the router asks for a new reading only when the one it has
  // turns out to be wrong.
  accounts(reread?: boolean): Promise<readonly AccountView[]>;
  post<T>(accountId: string, message: RuntimeMessage): Promise<T>;
}): AccountRouter {
  // Each platform's last snapshot, and the account that answered it.
  const last: Partial<Record<Platform, { accountId: string; snapshot: RuntimeSnapshot }>> = {};
  // The platforms whose account could not answer when last asked for a snapshot.
  const silent = new Set<Platform>();

  async function accountOf(platform: Platform, reread?: boolean) {
    return (await options.accounts(reread)).find((account) => account.platform === platform);
  }

  async function sendTo<T>(platform: Platform, message: RuntimeMessage): Promise<T> {
    const post = async ({ id }: AccountView): Promise<T> => {
      const result = await options.post<T>(id, message);
      if (isSnapshot(result)) {
        last[platform] = { accountId: id, snapshot: result };
        silent.delete(platform);
      }
      return result;
    };
    const known = await accountOf(platform);
    if (known) {
      try {
        return await post(known);
      } catch (error) {
        if (!hasCode(error, "unknown_account")) throw error;
      }
    }
    const current = await accountOf(platform, true);
    if (!current)
      throw new ControlPlaneError(503, "account_unavailable", `There is no ${platform} account`);
    return post(current);
  }

  // One snapshot of both platforms. `answered` are the platforms whose accounts
  // just sent theirs, at least one. The first has the current shared settings.
  async function joined(answered: readonly Platform[]): Promise<RuntimeSnapshot> {
    const current = {} as Record<Platform, AccountView | undefined>;
    for (const platform of PLATFORMS) {
      // What was sent has been answered already, so a failure here must not
      // turn it into one.
      current[platform] = await accountOf(platform).catch(() => undefined);
      if (answered.includes(platform) || silent.has(platform)) continue;
      if (last[platform] && last[platform].accountId === current[platform]?.id) continue;
      await sendTo(platform, { type: "getSnapshot" }).catch(() => silent.add(platform));
      current[platform] = await accountOf(platform).catch(() => undefined);
    }
    const shared = last[answered[0]!]!.snapshot.settings;

    const settingsOf = <P extends Platform>(platform: P) =>
      last[platform]?.snapshot.settings.platform[platform] ?? {
        // Its account never answered. The other one has the same settings,
        // except that it shows this platform off.
        ...shared.platform[platform],
        enabled: current[platform]?.enabled ?? false,
      };
    const stateOf = (platform: Platform): SchedulerState => {
      const known = last[platform];
      if (known && !silent.has(platform)) return known.snapshot.state;
      // Another account's data would pass for this one's.
      return unansweredState(
        known?.accountId === current[platform]?.id ? known?.snapshot.state : undefined,
      );
    };
    return {
      settings: {
        ...shared,
        platform: { twitch: settingsOf("twitch"), kick: settingsOf("kick") },
      },
      state: mergePlatformStates(
        { twitch: stateOf("twitch"), kick: stateOf("kick") },
        DEFAULT_STATE,
      ),
    };
  }

  async function sendToOne<T>(platform: Platform, message: RuntimeMessage): Promise<T> {
    const result = await sendTo<T>(platform, message);
    return isSnapshot(result) ? ((await joined([platform])) as T) : result;
  }

  async function sendToEvery<T>(message: RuntimeMessage): Promise<T> {
    const results = await Promise.allSettled(
      PLATFORMS.map((platform) => sendTo<T>(platform, message)),
    );
    const answered = PLATFORMS.filter((_, index) => results[index]!.status === "fulfilled");
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (answered.length === 0 || !failures.every(isOfOneAccount))
      throw failures.find((failure) => !isOfOneAccount(failure)) ?? failures[0];
    for (const platform of PLATFORMS) if (!answered.includes(platform)) silent.add(platform);
    return (await joined(answered)) as T;
  }

  async function sendToEveryOrFail<T>(message: RuntimeMessage): Promise<T> {
    const results = await Promise.allSettled(
      PLATFORMS.map((platform) => sendTo<T>(platform, message)),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return (results[0] as PromiseFulfilledResult<T>).value;
  }

  // Sends to the first account that is running, and says which it was.
  async function sendToAny<T>(
    messageFor: (platform: Platform) => RuntimeMessage,
  ): Promise<{ platform: Platform; result: T }> {
    let failure: unknown;
    for (const platform of PLATFORMS) {
      try {
        return { platform, result: await sendTo<T>(platform, messageFor(platform)) };
      } catch (error) {
        if (!isNotRunning(error)) throw error;
        failure ??= error;
      }
    }
    throw failure;
  }

  // serve refuses a patch with another platform's settings, so each platform's
  // block goes to its own account. The shared settings go with the first block,
  // or through any account when there is none. The requests run in order, and
  // the first that fails ends the save: what came before it stays saved.
  async function saveSettings<T>(message: SaveSettings): Promise<T> {
    const { platform: blocks, ...shared } = message.settingsPatch;
    const asked = message.tickAfterSavePlatforms;
    const ticks = (platform: Platform) =>
      Boolean(message.tickAfterSave) && (asked?.includes(platform) ?? true);
    const saveTo = (platform: Platform, settingsPatch: SettingsPatch): SaveSettings => ({
      type: "saveSettings",
      settingsPatch,
      ...(ticks(platform) ? { tickAfterSave: true } : {}),
      ...(ticks(platform) && asked ? { tickAfterSavePlatforms: [platform] } : {}),
    });

    const saved: Platform[] = [];
    let result: T | undefined;
    for (const platform of PLATFORMS) {
      const block = blocks?.[platform];
      if (block === undefined) continue;
      const patch = { ...(saved.length === 0 ? shared : {}), platform: { [platform]: block } };
      result = await sendTo<T>(platform, saveTo(platform, patch));
      saved.push(platform);
    }
    if (saved.length === 0) {
      const answer = await sendToAny<T>((platform) => saveTo(platform, shared));
      saved.push(answer.platform);
      result = answer.result;
    }
    // An account that got nothing to save still ticks when that was asked for.
    // Everything is saved by now, and it ticks on its own later anyway.
    for (const platform of PLATFORMS) {
      if (saved.includes(platform) || !ticks(platform)) continue;
      await sendTo(platform, saveTo(platform, {})).catch(() => undefined);
    }
    return isSnapshot(result) ? ((await joined(saved)) as T) : (result as T);
  }

  return {
    async send<T>(message: RuntimeMessage): Promise<T> {
      const route = ROUTES[message.type];
      switch (route) {
        case "every":
          return sendToEvery<T>(message);
        case "everyOrFail":
          return sendToEveryOrFail<T>(message);
        case "settings":
          return saveSettings<T>(message as SaveSettings);
        case "twitch":
          return sendToOne<T>("twitch", message);
        case "any": {
          const { platform, result } = await sendToAny<T>(() => message);
          return isSnapshot(result) ? ((await joined([platform])) as T) : result;
        }
        case "platform": {
          const platform = "platform" in message ? message.platform : undefined;
          // Only an activity query may leave it out. Its cursor belongs to one
          // history, so there is no page of two.
          if (!platform)
            throw new ControlPlaneError(400, "invalid_message", `${message.type} needs a platform`);
          return sendToOne<T>(platform, message);
        }
      }
    },
  };
}
