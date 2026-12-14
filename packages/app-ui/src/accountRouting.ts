import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { AccountView, ControlPlaneErrorCode } from "@lurkloot/shared/controlPlane";
import type { AccountKeys, RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { PLATFORMS, type Platform, type SchedulerState } from "@lurkloot/shared/models";
import { mergePlatformStates } from "@lurkloot/shared/platformState";
import { DEFAULT_SETTINGS, type SettingsPatch } from "@lurkloot/shared/settings";
import {
  accountSettingOwner,
  accountOwnSettings,
  type AccountSettingKey,
  splitSettingsPatch,
} from "@lurkloot/shared/settingScopes";
import { ControlPlaneError, isControlPlaneError } from "./api";
import { shownAccountOf } from "./auth";

// `lurkloot serve` farms each account in its own engine, and each engine
// answers for its platform alone: it shows the other one off and empty. The
// popup's views expect one snapshot of both platforms, so this sends every
// message to the accounts it is about and joins what they answer. The app shows
// one account per platform, the first in serve's list that farms.

type SaveSettings = Extract<RuntimeMessage, { type: "saveSettings" }>;

// Where each message goes. An answer that is a snapshot is joined with the
// other account's; any other answer passes through unchanged.
// - "platform": to the account of the platform it names.
// - "twitch": to the Twitch account, as Twitch Extensions are Twitch's.
// - "every": to every account. One that is not running shows as unavailable.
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

// The messages that change settings or state a snapshot shows. `tickNow` is not
// one: a tick takes nothing back that the user did.
const CHANGES: ReadonlySet<RuntimeMessage["type"]> = new Set([
  "saveSettings",
  "setTwitchExtensionEnabled",
  "setPlatformEnabled",
  "setAutomation",
  "updateIdleWatchlist",
  "claimReward",
  "removeCompletedCampaigns",
  "selectRewardLane",
  "dismissCriticalFailure",
  "resumeAfterManualClose",
]);

// The messages that change or delete what one account has. They go to the
// account the user saw when they acted, or to none: the platform may have
// another one by now, whose settings and history are not what the user changed.
// A save of shared settings alone has no such account.
const FOR_SHOWN_ACCOUNT: ReadonlySet<RuntimeMessage["type"]> = new Set([
  ...CHANGES,
  "clearActivity",
]);

export interface AccountRouter {
  // `shown` are the accounts on screen when the user acted: the `accountKeys` of
  // the snapshot then shown.
  send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T>;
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

// Whether one account's failure leaves the other's answer worth showing. An
// account that fails to read its own snapshot has none to show, but a refresh
// that fails is reported. Any other failure, such as a lost connection or a
// refused token, is about serve.
const isTolerated = (error: unknown, { type }: RuntimeMessage) =>
  isNotRunning(error) || (type === "getSnapshot" && hasCode(error, "internal_error"));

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

// The account a message has to reach, or undefined when it may go to whichever
// the platform has.
function shownAccount(
  platform: Platform,
  { type }: RuntimeMessage,
  shown: AccountKeys | undefined,
): string | undefined {
  if (!FOR_SHOWN_ACCOUNT.has(type)) return undefined;
  const id = shown?.[platform];
  if (id === undefined)
    throw new ControlPlaneError(503, "account_unavailable", `No ${platform} account was shown`);
  return id;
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
  // The settings of the newest snapshot, whichever account sent it. Only the
  // shared ones are read from it.
  let newestSettings: RuntimeSnapshot["settings"] | undefined;
  // The platforms whose account could not answer when last asked for a snapshot.
  const silent = new Set<Platform>();

  // Requests overlap: the popup polls while the user changes things. A snapshot
  // shows its account at some moment between the request and the answer, so only
  // a request sent after a change was answered is sure to show that change.
  // `clock` orders these moments.
  let clock = 0;
  // When a change was last answered, by any account, since most settings are
  // shared. One to an account's own settings counts for both too: it costs the
  // other account a late poll or one more request, never a wrong value.
  let changedAt = 0;
  // When one last failed. It may have been saved all the same.
  let failedAt = 0;
  // When the newest request was sent whose outcome, a snapshot or a failure,
  // counts for the platform.
  const newest: Record<Platform, number> = { twitch: 0, kick: 0 };
  // The accounts in the order they were first asked something. Only a platform's
  // first one is asked, and an id is never given out twice, so of two on one
  // platform the later one replaced the other.
  const met = new Set<string>();

  // A replaced account's answer can arrive after the new one's. It no longer
  // says anything about the platform.
  function isReplaced(platform: Platform, accountId: string): boolean {
    const current = last[platform]?.accountId;
    if (current === undefined || current === accountId) return false;
    const order = [...met];
    return order.indexOf(accountId) < order.indexOf(current);
  }

  function apply(platform: Platform, accountId: string, sent: number, snapshot: RuntimeSnapshot) {
    if (isReplaced(platform, accountId)) return;
    last[platform] = { accountId, snapshot };
    newestSettings = snapshot.settings;
    newest[platform] = Math.max(newest[platform], sent);
    silent.delete(platform);
  }

  // The account could not answer a request made at `sent`.
  function markSilent(platform: Platform, sent: number) {
    if (sent < newest[platform]) return;
    newest[platform] = sent;
    silent.add(platform);
  }

  async function accountOf(platform: Platform, reread?: boolean) {
    return shownAccountOf(await options.accounts(reread), platform);
  }

  // With `only`, to that account, even when the list has another one by now.
  // serve answers `unknown_account` when it is gone, and that is the result.
  async function sendTo<T>(platform: Platform, message: RuntimeMessage, only?: string): Promise<T> {
    const post = async (id: string): Promise<T> => {
      const isChange = CHANGES.has(message.type);
      met.add(id);
      const sent = ++clock;
      let overtaken: boolean;
      let result: T;
      try {
        result = await options.post<T>(id, message);
      } catch (error) {
        if (isChange) failedAt = changedAt = ++clock;
        throw error;
      }
      overtaken = sent < changedAt || (!isChange && sent < newest[platform]);
      if (isChange) changedAt = ++clock;
      if (!isSnapshot(result)) return result;
      // A poll that came late only repeats what is known, unless a change
      // failed since: no snapshot says yet whether it was saved. Any other
      // answer has news, but may lack the change that overtook it.
      const repeats =
        message.type === "getSnapshot"
        && last[platform]?.accountId === id
        && newest[platform] > failedAt;
      if (!overtaken) apply(platform, id, sent, result);
      else if (!repeats) await askAgain(platform, id, sent, result, message.type);
      return result;
    };
    if (only !== undefined) return post(only);
    const known = await accountOf(platform);
    if (known) {
      try {
        return await post(known.id);
      } catch (error) {
        if (!hasCode(error, "unknown_account")) throw error;
      }
    }
    const current = await accountOf(platform, true);
    if (!current)
      throw new ControlPlaneError(503, "account_unavailable", `There is no ${platform} account`);
    return post(current.id);
  }

  // Reads the account's snapshot until no change was answered meanwhile. Falls
  // back on the answer that came late, since its message did succeed, unless a
  // snapshot that is newer came meanwhile.
  async function askAgain(
    platform: Platform,
    id: string,
    late: number,
    answer: RuntimeSnapshot,
    type: RuntimeMessage["type"],
  ) {
    for (;;) {
      const sent = ++clock;
      let snapshot: RuntimeSnapshot;
      try {
        snapshot = await options.post<RuntimeSnapshot>(id, { type: "getSnapshot" });
      } catch {
        // The answer to a change shows that change, however early it was sent.
        // A poll's is no newer than its request.
        const newer = type === "getSnapshot" ? late : changedAt;
        if (last[platform]?.accountId !== id || newest[platform] < newer)
          apply(platform, id, late, answer);
        return;
      }
      if (sent < changedAt) continue;
      if (sent > newest[platform]) apply(platform, id, sent, snapshot);
      return;
    }
  }

  // One snapshot of both platforms. `answered` are the platforms whose accounts
  // just sent theirs, at least one.
  async function joined(answered: readonly Platform[]): Promise<RuntimeSnapshot> {
    const current = {} as Record<Platform, AccountView | undefined>;
    for (const platform of PLATFORMS) {
      // What was sent has been answered already, so a failure here must not
      // turn it into one.
      current[platform] = await accountOf(platform).catch(() => undefined);
      if (answered.includes(platform) || silent.has(platform)) continue;
      if (last[platform] && last[platform].accountId === current[platform]?.id) continue;
      const asked = ++clock;
      await sendTo(platform, { type: "getSnapshot" }).catch(() => markSilent(platform, asked));
      current[platform] = await accountOf(platform).catch(() => undefined);
    }

    const lastOf = (platform: Platform): RuntimeSnapshot | undefined => {
      const known = last[platform];
      // A replaced account's data would pass for the new one's.
      if (silent.has(platform) && known?.accountId !== current[platform]?.id) return undefined;
      return known?.snapshot;
    };
    // An account that never answered shows the defaults. The other one's values
    // say nothing about it.
    const blockOf = <P extends Platform>(platform: P) =>
      lastOf(platform)?.settings.platform[platform] ?? {
        ...DEFAULT_SETTINGS.platform[platform],
        enabled: current[platform]?.enabled ?? false,
      };
    const ownOf = (platform: Platform) =>
      accountOwnSettings(lastOf(platform)?.settings ?? DEFAULT_SETTINGS);
    const stateOf = (platform: Platform): SchedulerState => {
      const state = lastOf(platform)?.state;
      return state && !silent.has(platform) ? state : unansweredState(state);
    };
    return {
      // The type needs a value for the per-account keys too. It is that of
      // whichever account answered last, so readers take `accountSettings`.
      settings: {
        ...newestSettings!,
        platform: { twitch: blockOf("twitch"), kick: blockOf("kick") },
      },
      accountSettings: { twitch: ownOf("twitch"), kick: ownOf("kick") },
      accountKeys: Object.fromEntries(
        PLATFORMS.flatMap((platform) =>
          lastOf(platform) ? [[platform, last[platform]!.accountId]] : [],
        ),
      ),
      state: mergePlatformStates(
        { twitch: stateOf("twitch"), kick: stateOf("kick") },
        DEFAULT_STATE,
      ),
    };
  }

  async function sendToOne<T>(
    platform: Platform,
    message: RuntimeMessage,
    shown: AccountKeys | undefined,
  ): Promise<T> {
    const result = await sendTo<T>(platform, message, shownAccount(platform, message, shown));
    return isSnapshot(result) ? ((await joined([platform])) as T) : result;
  }

  async function sendToEvery<T>(message: RuntimeMessage): Promise<T> {
    const asked = ++clock;
    const results = await Promise.allSettled(
      PLATFORMS.map((platform) => sendTo<T>(platform, message)),
    );
    const answered = PLATFORMS.filter((_, index) => results[index]!.status === "fulfilled");
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    const reported = failures.find((failure) => !isTolerated(failure, message));
    if (reported !== undefined || answered.length === 0) throw reported ?? failures[0];
    for (const platform of PLATFORMS) if (!answered.includes(platform)) markSilent(platform, asked);
    return (await joined(answered)) as T;
  }

  async function sendToEveryOrFail<T>(
    message: RuntimeMessage,
    shown: AccountKeys | undefined,
  ): Promise<T> {
    const results = await Promise.allSettled(
      PLATFORMS.map(async (platform) =>
        sendTo<T>(platform, message, shownAccount(platform, message, shown)),
      ),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return (results[0] as PromiseFulfilledResult<T>).value;
  }

  // Sends to the first account that is running, and says which it was.
  async function sendToAny<T>(
    messageFor: (platform: Platform) => RuntimeMessage,
    platforms: readonly Platform[] = PLATFORMS,
  ): Promise<{ platform: Platform; result: T }> {
    let failure: unknown;
    for (const platform of platforms) {
      try {
        return { platform, result: await sendTo<T>(platform, messageFor(platform)) };
      } catch (error) {
        if (!isNotRunning(error)) throw error;
        failure ??= error;
      }
    }
    throw failure;
  }

  // What a patch holds for each account: its platform's block and the keys each
  // account has its own value of.
  function accountPatches({
    settingsPatch,
    accountPlatform,
  }: SaveSettings): Partial<Record<Platform, SettingsPatch>> {
    const { platform: blocks, account } = splitSettingsPatch(settingsPatch);
    const patches: Partial<Record<Platform, SettingsPatch>> = {};
    for (const [key, value] of Object.entries(account)) {
      const owner = accountSettingOwner(key as AccountSettingKey, accountPlatform);
      if (!owner)
        throw new ControlPlaneError(
          400,
          "invalid_message",
          `saveSettings needs an accountPlatform for ${key}`,
        );
      patches[owner] = { ...patches[owner], [key]: value };
    }
    for (const platform of PLATFORMS) {
      const block = blocks?.[platform];
      if (block !== undefined)
        patches[platform] = { ...patches[platform], platform: { [platform]: block } };
    }
    return patches;
  }

  // serve refuses a patch with another account's settings, so each account's
  // go to it alone. The shared settings go with the first of these requests,
  // or through any account when there is none. The requests run in order, and
  // the first that fails ends the save: what came before it stays saved.
  //
  // No value is sent twice: the second request could undo what another client
  // saved in between. It is not needed either. serve has the other engine adopt
  // shared settings, and tick for the same reason as the first unless the
  // request names the platforms that are to tick.
  async function saveSettings<T>(
    message: SaveSettings,
    shown: AccountKeys | undefined,
  ): Promise<T> {
    const patches = accountPatches(message);
    const { account, all: shared } = splitSettingsPatch(message.settingsPatch);
    const hasShared = Object.keys(shared).length > 0;
    const ordered = PLATFORMS.filter((platform) => patches[platform] !== undefined);
    // Throws before anything is sent.
    const owners = ordered.map((platform) => shownAccount(platform, message, shown));
    // Other accounts have nothing to react to when only some accounts' own
    // settings change. A save of `platform` blocks alone keeps its older rule
    // and ticks both. A tick named only for an account that the save sends
    // nothing to is lost; no caller does that.
    const asked =
      message.tickAfterSavePlatforms
      ?? (Object.keys(account).length > 0 && !hasShared ? ordered : PLATFORMS);
    const ticks = (platform: Platform) =>
      Boolean(message.tickAfterSave) && asked.includes(platform);
    const withShared = (platform: Platform) => hasShared && (ordered[0] ?? platform) === platform;
    const saveTo = (platform: Platform, settingsPatch: SettingsPatch): SaveSettings => {
      const other = PLATFORMS.find((each) => each !== platform)!;
      // The other account ticks with this request, unless it has a request of
      // its own to tick with. When the shared keys go here, it is asked by both:
      // it must react to them even if its own request fails.
      const ticksBoth = ticks(other) && (withShared(platform) || !ordered.includes(other));
      return {
        type: "saveSettings",
        settingsPatch,
        ...(ticks(platform) ? { tickAfterSave: true } : {}),
        ...(ticks(platform) && !ticksBoth ? { tickAfterSavePlatforms: [platform] } : {}),
      };
    };

    const saved: Platform[] = [];
    let result: T | undefined;
    for (const [index, platform] of ordered.entries()) {
      const own = patches[platform]!;
      const patch = withShared(platform) ? { ...shared, ...own } : own;
      result = await sendTo<T>(platform, saveTo(platform, patch), owners[index]);
      saved.push(platform);
    }
    if (saved.length === 0) {
      // First the account that is to tick, as only it can be asked to.
      const order = [...PLATFORMS].sort((a, b) => Number(ticks(b)) - Number(ticks(a)));
      const answer = await sendToAny<T>((platform) => saveTo(platform, shared), order);
      saved.push(answer.platform);
      result = answer.result;
    }
    return isSnapshot(result) ? ((await joined(saved)) as T) : (result as T);
  }

  return {
    async send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T> {
      const route = ROUTES[message.type];
      switch (route) {
        case "every":
          return sendToEvery<T>(message);
        case "everyOrFail":
          return sendToEveryOrFail<T>(message, shown);
        case "settings":
          return saveSettings<T>(message as SaveSettings, shown);
        case "twitch":
          return sendToOne<T>("twitch", message, shown);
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
          return sendToOne<T>(platform, message, shown);
        }
      }
    },
  };
}
