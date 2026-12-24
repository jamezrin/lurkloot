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
import type { ViewedAccounts } from "./viewedAccount";

// `lurkloot serve` farms each account in its own engine, and each engine
// answers for its platform alone: it shows the other one off and empty. The
// popup's views expect one snapshot of both platforms, so this sends every
// message to the accounts it is about and joins what they answer. The app shows
// the selected account for each platform (viewedAccount.ts). "The platform's
// account" below is that one.

type SaveSettings = Extract<RuntimeMessage, { type: "saveSettings" }>;

// Where each message goes. After an answer that is a snapshot, the sender gets
// the joined one; any other answer passes through unchanged.
// - "platform": to the account of the platform it names.
// - "twitch": to the Twitch account, as Twitch Extensions are Twitch's.
// - "every": to the account of each platform. One that is not running shows as
//   unavailable.
// - "everyOrFail": to the account of the platform it names. Without one, to
//   that of each platform, and it fails if one of them does.
// - "any": to one account, the first that is running, those shown before the
//   rest. This includes what serve supports on no account, so that serve
//   refuses it.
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
  switchChannel: "platform",
  revealRewardCode: "platform",
  markRewardCodeRedeemed: "platform",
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
  "switchChannel",
  "markRewardCodeRedeemed",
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

// The messages that read one account's history, or one of its reward codes. The
// popup shows the answer under the account it asked about, and a cursor is of
// one history, so these go to that account or fail. Without one they go to the
// platform's account.
const READS_OF_SHOWN_ACCOUNT: ReadonlySet<RuntimeMessage["type"]> = new Set([
  "getActivity",
  "getActivitySessions",
  "exportDiagnostics",
  "revealRewardCode",
]);

export interface AccountRouter {
  // `shown` are the accounts on screen when the user acted: the `accountKeys` of
  // the snapshot then shown.
  send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T>;
  // What the accounts now shown, of these, last answered, without asking them.
  // One that never did has the defaults and no key.
  known(accounts: readonly AccountView[]): RuntimeSnapshot;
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

// The state to show for an account that cannot answer, or has not yet: what it
// last had, except for what only a running engine can say.
function unansweredState(
  status: "unavailable" | "checking",
  last: SchedulerState = DEFAULT_STATE,
): SchedulerState {
  return {
    ...last,
    sessions: DEFAULT_STATE.sessions,
    authHealth: { twitch: { status }, kick: { status } },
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
  if (READS_OF_SHOWN_ACCOUNT.has(type)) return shown?.[platform];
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
  // Which account is shown for each platform.
  viewed: Pick<ViewedAccounts, "current">;
}): AccountRouter {
  const { viewed } = options;
  // What each account last answered, by its id, whether it is shown or not. Only
  // `compose` decides what is shown: it takes the accounts shown at that
  // moment. So an answer that comes after another account was chosen, or after
  // its own is gone, is kept under its own id and shows nowhere.
  const last = new Map<string, RuntimeSnapshot>();
  // The settings of the newest snapshot, whichever account sent it, and when
  // they were read. Only the shared ones are used, with the notification
  // secrets serve holds for them (shared too).
  let newestSettings:
    | (Pick<RuntimeSnapshot, "settings" | "storedNotificationSecrets"> & { at: number })
    | undefined;
  // The accounts that could not answer when last asked for a snapshot.
  const silent = new Set<string>();

  // Requests overlap: the popup polls while the user changes things. A snapshot
  // shows its account at some moment between the request and the answer, so only
  // a request sent after a change was answered is sure to show that change.
  // `clock` orders these moments.
  let clock = 0;
  // When a change was last answered, by any account, since most settings are
  // shared. One to an account's own settings counts for all too: it costs the
  // others a late poll or one more request, never a wrong value.
  let changedAt = 0;
  // When one last failed. It may have been saved all the same.
  let failedAt = 0;
  // When the newest request to each account was sent whose outcome, a snapshot or
  // a failure, counts.
  const newest = new Map<string, number>();
  const newestOf = (id: string) => newest.get(id) ?? 0;
  // The account last shown for each platform.
  const onScreen: Partial<Record<Platform, string>> = {};
  // Since when an account's last snapshot may lack something, although nothing
  // overtook it. Off screen nobody asks the account, so what it had when it left
  // can be hours old when it comes back. And a change can be answered without a
  // snapshot: a Twitch Extension's switch is.
  const outdatedSince = new Map<string, number>();
  const isOutdated = (id: string) => !last.has(id) || newestOf(id) < (outdatedSince.get(id) ?? 0);

  function currentOf(accounts: readonly AccountView[]) {
    const current = viewed.current(accounts);
    for (const platform of PLATFORMS) {
      const id = current[platform]?.id;
      const before = onScreen[platform];
      if (id === undefined || id === before) continue;
      onScreen[platform] = id;
      // The first one shown has nothing from an earlier time on screen.
      if (before !== undefined) outdatedSince.set(id, ++clock);
    }
    return current;
  }

  // The answer to a request made at `sent`. It shows the settings as they were
  // at `at`. They are shared, and another account may have shown newer ones.
  function apply(id: string, sent: number, snapshot: RuntimeSnapshot, at = sent) {
    last.set(id, snapshot);
    if (!newestSettings || at >= newestSettings.at)
      newestSettings = {
        at,
        settings: snapshot.settings,
        storedNotificationSecrets: snapshot.storedNotificationSecrets,
      };
    newest.set(id, Math.max(newestOf(id), sent));
    silent.delete(id);
  }

  // The account could not answer a request made at `sent`.
  function markSilent(id: string, sent: number) {
    if (sent < newestOf(id)) return;
    newest.set(id, sent);
    silent.add(id);
  }

  async function accountOf(platform: Platform, reread?: boolean) {
    return currentOf(await options.accounts(reread))[platform];
  }

  async function postTo<T>(id: string, message: RuntimeMessage): Promise<T> {
    const isChange = CHANGES.has(message.type);
    const sent = ++clock;
    let result: T;
    try {
      result = await options.post<T>(id, message);
    } catch (error) {
      if (isChange) failedAt = changedAt = ++clock;
      if (ROUTES[message.type] === "every" && isTolerated(error, message)) markSilent(id, sent);
      throw error;
    }
    const overtaken = sent < changedAt || (!isChange && sent < newestOf(id));
    if (isChange) changedAt = ++clock;
    if (!isSnapshot(result)) {
      if (isChange) outdatedSince.set(id, changedAt);
      return result;
    }
    // A poll that came late only repeats what is known, unless that is outdated,
    // or a change failed since: no snapshot says yet whether it was saved. Any
    // other answer has news, but may lack the change that overtook it.
    const repeats = message.type === "getSnapshot" && !isOutdated(id) && newestOf(id) > failedAt;
    if (!overtaken) apply(id, sent, result, isChange ? changedAt : sent);
    else if (!repeats) await askAgain(id, sent, result, message.type);
    return result;
  }

  // With `only`, to that account, even when another one is shown by now. serve
  // answers `unknown_account` when it is gone, and that is the result.
  async function sendTo<T>(platform: Platform, message: RuntimeMessage, only?: string): Promise<T> {
    if (only !== undefined) return postTo(only, message);
    const known = await accountOf(platform);
    let failure: unknown;
    if (known) {
      try {
        return await postTo(known.id, message);
      } catch (error) {
        if (!isNotRunning(error)) throw error;
        failure = error;
      }
    }
    const current = await accountOf(platform, true);
    if (!current)
      throw new ControlPlaneError(503, "account_unavailable", `There is no ${platform} account`);
    // It is still the one to ask, and has no engine. It can have lost that for
    // repeating another account, which is then the one shown.
    if (current.id === known?.id && hasCode(failure, "account_unavailable")) throw failure;
    return postTo(current.id, message);
  }

  // Reads the account's snapshot until no change was answered meanwhile. Falls
  // back on the answer that came late, since its message did succeed, unless a
  // snapshot that is newer came meanwhile.
  async function askAgain(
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
        if (!last.has(id) || newestOf(id) < newer) apply(id, late, answer, newer);
        return;
      }
      if (sent < changedAt) continue;
      if (sent > newestOf(id)) apply(id, sent, snapshot);
      return;
    }
  }

  // One snapshot of the accounts shown, now that one of them answered. The
  // sender takes all of it as current, so an account whose own is outdated is
  // asked first.
  async function joined(): Promise<RuntimeSnapshot> {
    for (const platform of PLATFORMS) {
      // What was sent has been answered already, so a failure here must not
      // turn it into one.
      const account = await accountOf(platform).catch(() => undefined);
      if (!account || !isOutdated(account.id) || silent.has(account.id)) continue;
      await sendTo(platform, { type: "getSnapshot" }).catch(() => undefined);
    }
    return compose(currentOf(await options.accounts()));
  }

  function compose(accounts: Partial<Record<Platform, AccountView>>): RuntimeSnapshot {
    const lastOf = (platform: Platform): RuntimeSnapshot | undefined => {
      const account = accounts[platform];
      return account && last.get(account.id);
    };
    // An account that never answered shows the defaults. The other ones' values
    // say nothing about it.
    const blockOf = <P extends Platform>(platform: P) =>
      lastOf(platform)?.settings.platform[platform] ?? {
        ...DEFAULT_SETTINGS.platform[platform],
        enabled: accounts[platform]?.enabled ?? false,
      };
    const ownOf = (platform: Platform) =>
      accountOwnSettings(lastOf(platform)?.settings ?? DEFAULT_SETTINGS);
    const stateOf = (platform: Platform): SchedulerState => {
      const account = accounts[platform];
      const state = lastOf(platform)?.state;
      if (!account || silent.has(account.id)) return unansweredState("unavailable", state);
      return state ?? unansweredState("checking");
    };
    return {
      // The type needs a value for the per-account keys too. It is that of
      // whichever account answered last, so readers take `accountSettings`.
      settings: {
        ...(newestSettings?.settings ?? DEFAULT_SETTINGS),
        platform: { twitch: blockOf("twitch"), kick: blockOf("kick") },
      },
      ...(newestSettings?.storedNotificationSecrets
        ? { storedNotificationSecrets: newestSettings.storedNotificationSecrets }
        : {}),
      accountSettings: { twitch: ownOf("twitch"), kick: ownOf("kick") },
      accountKeys: Object.fromEntries(
        PLATFORMS.flatMap((platform) =>
          lastOf(platform) ? [[platform, accounts[platform]!.id]] : [],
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
    return isSnapshot(result) ? ((await joined()) as T) : result;
  }

  async function sendToEvery<T>(message: RuntimeMessage): Promise<T> {
    const results = await Promise.allSettled(
      PLATFORMS.map(async (platform) => {
        // Nobody to ask is not a failure: with no accounts there is still the
        // app to show.
        if (!((await accountOf(platform)) ?? (await accountOf(platform, true)))) return false;
        await sendTo<T>(platform, message);
        return true;
      }),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    const answered = results.some((result) => result.status === "fulfilled" && result.value);
    const reported = failures.find((failure) => !isTolerated(failure, message));
    if (reported !== undefined) throw reported;
    // A snapshot can say that nobody runs. A check that nobody ran is a failure.
    if (message.type !== "getSnapshot" && failures.length > 0 && !answered) throw failures[0];
    return (await joined()) as T;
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

  // Sends to the first account that is running: those shown, in the order of
  // `platforms`, then the rest.
  async function sendToAny<T>(
    messageFor: (platform: Platform) => RuntimeMessage,
    platforms: readonly Platform[] = PLATFORMS,
  ): Promise<T> {
    let failure: unknown;
    const tryTo = async (platform: Platform, only?: string): Promise<{ result: T } | undefined> => {
      try {
        return { result: await sendTo<T>(platform, messageFor(platform), only) };
      } catch (error) {
        if (!isNotRunning(error)) throw error;
        failure ??= error;
        return undefined;
      }
    };
    for (const platform of platforms) {
      const answer = await tryTo(platform);
      if (answer) return answer.result;
    }
    const accounts = await options.accounts();
    const shown = Object.values(currentOf(accounts)).map(({ id }) => id);
    for (const { id, platform, repeats } of accounts) {
      if (repeats !== undefined || shown.includes(id)) continue;
      const answer = await tryTo(platform, id);
      if (answer) return answer.result;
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

    let result: T;
    if (ordered.length === 0) {
      // First the account that is to tick, as only it can be asked to.
      const order = [...PLATFORMS].sort((a, b) => Number(ticks(b)) - Number(ticks(a)));
      result = await sendToAny<T>((platform) => saveTo(platform, shared), order);
    }
    for (const [index, platform] of ordered.entries()) {
      const own = patches[platform]!;
      const patch = withShared(platform) ? { ...shared, ...own } : own;
      result = await sendTo<T>(platform, saveTo(platform, patch), owners[index]);
    }
    return isSnapshot(result!) ? ((await joined()) as T) : result!;
  }

  return {
    known: (accounts) => compose(currentOf(accounts)),
    async send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T> {
      const route = ROUTES[message.type];
      switch (route) {
        case "every":
          return sendToEvery<T>(message);
        case "everyOrFail":
          return "platform" in message && message.platform
            ? sendToOne<T>(message.platform, message, shown)
            : sendToEveryOrFail<T>(message, shown);
        case "settings":
          return saveSettings<T>(message as SaveSettings, shown);
        case "twitch":
          return sendToOne<T>("twitch", message, shown);
        case "any": {
          const result = await sendToAny<T>(() => message);
          return isSnapshot(result) ? ((await joined()) as T) : result;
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
