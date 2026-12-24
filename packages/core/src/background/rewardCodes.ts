import { errorMessage } from "@lurkloot/shared/errors";
import type {
  CoreRuntimeMessage,
  RewardCodeReveal,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type RewardCodeList,
  type RewardCodeRecord,
  type SchedulerState,
} from "@lurkloot/shared/models";
import {
  isRewardCodeReminderDue,
  isRewardCodeUsable,
  rewardCodeKey,
  signedInRewardCodes,
} from "@lurkloot/shared/rewardCodes";
import {
  freshCodeCampaigns,
  recordAfterCheck,
  recordsAfterListing,
  rewardCodeReadInterval,
  rewardsToCheck,
  withRewardCodeRecord,
} from "../core/rewardCodes";
import type { RewardCodeSource } from "../platforms/adapter";
import { REWARD_CODES_ALARM_NAME } from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import { olderThan, signedInAccount } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import type { BackgroundJob } from "./jobs";
import type { ControllerCalls } from "./types";

// The reward-code service (#1454): finds the codes the account's rewards came
// with, reminds the user once before one expires, and asks the platform for a
// code when the user wants to see it. It is the only writer of
// `state.rewardCodes`.
//
// A code is a bearer value. The background reads learn only that a reward has
// one and when it expires (RewardCodeSource.check); `revealRewardCode` answers
// the popup with it and keeps nothing. No diagnostic here quotes an error: a
// failed request that answers with a code could carry it.
//
// It runs on its own job, never inside a tick, one request at a time per
// platform. A failure is never an auth status, a platform error or a backoff,
// and nothing here opens a tab.

// The job only compares stamps until something is due, so a reminder is raised
// within a minute of its time while the platform is read every few hours.
const REWARD_CODES_JOB_PERIOD_MINUTES = 1;
const REWARD_CODES_REQUEST_TIMEOUT_MS = 20 * 1000;
// So several codes that expire together do not fill a channel's queue.
const REMINDERS_PER_RUN = 5;

export const REWARD_CODES_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [REWARD_CODES_ALARM_NAME]: { run: (runner) => runner.runRewardCodes() },
};

// A code expires whether or not the platform answers, so a sign-in that cannot
// be checked right now does not hold its reminder back. One that is gone, or is
// another account's, does.
function mayRemind(state: SchedulerState, platform: Platform, list: RewardCodeList): boolean {
  const { status, accountId } = state.authHealth[platform];
  if (status === "healthy") return accountId === list.accountId;
  return status === "checking" || status === "unavailable" || status === "blocked";
}

export function createRewardCodes<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "commitState"
    | "createAdapter"
    | "diagnosticEvent"
    | "flushNotifications"
    | "notify"
    | "readSettingsAndState"
    | "snapshot"
    | "tr"
    | "withStateLock"
  >,
): Pick<
  ControllerCalls<S>,
  | "abortRewardCodes"
  | "ensureRewardCodesJob"
  | "markRewardCodeRedeemed"
  | "revealRewardCode"
  | "runRewardCodes"
> {
  const {
    commitState,
    createAdapter,
    diagnosticEvent,
    flushNotifications,
    notify,
    readSettingsAndState,
    snapshot,
    tr,
    withStateLock,
  } = lateBound(calls);
  const reading = new Set<Platform>();
  // Platforms whose adapter has no reward codes.
  const unsupported = new Set<Platform>();
  // The last request of each platform, so the next one waits for it.
  const lanes = new Map<Platform, Promise<unknown>>();
  // Reveals on their way, so asking twice for one code is one request.
  const revealing = new Map<string, Promise<RewardCodeReveal>>();
  let abort = new AbortController();

  const isCurrent = (signal: AbortSignal) =>
    !signal.aborted
    && !lifecycleSlice.controllerShutdown
    // Closed for the length of a host reset, as for claim commits.
    && lifecycleSlice.observersOpen;

  async function ensureRewardCodesJob(): Promise<void> {
    await ports.jobs.ensure(REWARD_CODES_ALARM_NAME, {
      periodInMinutes: REWARD_CODES_JOB_PERIOD_MINUTES,
    });
  }

  function abortRewardCodes(reason: string): void {
    abort.abort(new Error(reason));
    abort = new AbortController();
  }

  // One request at a time per platform. A request that waited past an abort is
  // not sent.
  function request<T>(
    platform: Platform,
    signal: AbortSignal,
    send: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    const run = (lanes.get(platform) ?? Promise.resolve()).then(() =>
      isCurrent(signal)
        ? send(AbortSignal.any([signal, AbortSignal.timeout(REWARD_CODES_REQUEST_TIMEOUT_MS)]))
        : undefined,
    );
    lanes.set(
      platform,
      run.catch(() => undefined),
    );
    return run;
  }

  // Applies `change` to the latest list of `accountId`, if that is still the
  // account signed in. False when nothing was written.
  async function commitList(
    platform: Platform,
    accountId: string,
    signal: AbortSignal,
    change: (
      list: RewardCodeList | undefined,
      latest: SchedulerState,
    ) => RewardCodeList | undefined,
  ): Promise<boolean> {
    const result = await withStateLock(
      () =>
        commitState(
          [platform],
          () => isCurrent(signal),
          (latest) => {
            if (signedInAccount(latest, platform) !== accountId) return undefined;
            const list = latest.rewardCodes?.[platform];
            const next = change(list?.accountId === accountId ? list : undefined, latest);
            return next && { ...latest, rewardCodes: { ...latest.rewardCodes, [platform]: next } };
          },
        ),
      [platform],
    );
    return result.status === "accepted";
  }

  async function runRewardCodes(): Promise<void> {
    const { signal } = abort;
    if (!isCurrent(signal)) return;
    const [settings, state] = await readSettingsAndState();
    if (!isCurrent(signal)) return;
    await Promise.all(
      PLATFORMS.map(async (platform) => {
        try {
          await remind(platform, settings, state, signal);
        } catch (error) {
          if (isCurrent(signal))
            debug(platform, `Reward code reminder failed: ${errorMessage(error)}`);
        }
        await readPlatform(platform, settings, state, signal);
      }),
    );
  }

  const debug = (platform: Platform, message: string) =>
    diagnosticEvent("debug", message, platform);

  // The reminder is recorded before it is raised: a restart in between loses it
  // rather than raising it twice, and state that cannot be saved raises none.
  async function remind(
    platform: Platform,
    settings: S,
    state: SchedulerState,
    signal: AbortSignal,
  ): Promise<void> {
    const list = state.rewardCodes?.[platform];
    if (!settings.notifyRewardEarned || !list || !mayRemind(state, platform, list)) return;
    const due = list.records
      .filter((record) => isRewardCodeReminderDue(record, Date.now()))
      .slice(0, REMINDERS_PER_RUN);
    for (const record of due) {
      const result = await withStateLock(
        () =>
          commitState(
            [platform],
            () => isCurrent(signal),
            (latest) => {
              const stored = latest.rewardCodes?.[platform];
              if (stored?.accountId !== list.accountId || !mayRemind(latest, platform, stored))
                return undefined;
              const next = withRewardCodeRecord(stored, record, (current) =>
                isRewardCodeReminderDue(current, Date.now())
                  ? { ...current, remindedAt: new Date().toISOString() }
                  : current,
              );
              return (
                next && { ...latest, rewardCodes: { ...latest.rewardCodes, [platform]: next } }
              );
            },
          ),
        [platform],
      );
      if (result.status === "accepted") await notifyExpiring(platform, settings, record);
    }
    if (due.length > 0) flushNotifications();
  }

  async function notifyExpiring(
    platform: Platform,
    settings: S,
    record: RewardCodeRecord,
  ): Promise<void> {
    await notify(settings, {
      type: "code_expiring",
      key: `code-expiring:${platform}:${record.campaignId}:${record.rewardId}`,
      platform,
      title: await tr("notificationCodeExpiring"),
      message: await tr("notificationCodeExpiringMessage", [record.rewardName]),
      rewardName: record.rewardName,
      ...(record.gameName ? { gameName: record.gameName } : {}),
      ...(record.expiresAt
        ? { ends: { at: record.expiresAt, label: await tr("notificationCodeExpires", "$1") } }
        : {}),
    });
  }

  async function readPlatform(
    platform: Platform,
    settings: S,
    state: SchedulerState,
    signal: AbortSignal,
  ): Promise<void> {
    if (unsupported.has(platform) || reading.has(platform)) return;
    if (!settings.platform[platform].enabled) return;
    const accountId = signedInAccount(state, platform);
    if (accountId === undefined) return;
    const stored = signedInRewardCodes(state, platform);
    const now = Date.now();
    // The stored campaigns are another account's until its first refresh.
    const campaigns =
      (state.campaignAccounts?.[platform] ?? accountId) === accountId
        ? state.campaigns[platform]
        : [];
    const fresh = freshCodeCampaigns(campaigns, stored?.records ?? [], now);
    if (stored && !olderThan(stored.checkedAt, rewardCodeReadInterval(stored, fresh.size > 0), now))
      return;
    const freshOnly =
      stored !== undefined
      && !olderThan(stored.checkedAt, rewardCodeReadInterval(stored, false), now);

    reading.add(platform);
    try {
      const source = createAdapter(platform, settings, () => undefined).rewardCodes;
      if (!source) {
        unsupported.add(platform);
        return;
      }
      // Stamped first. What cannot be saved is not read either, so a host whose
      // storage fails does not ask the platform every minute.
      const stamped = await commitList(platform, accountId, signal, (list) => ({
        records: [],
        ...list,
        accountId,
        checkedAt: new Date(now).toISOString(),
      }));
      if (!stamped) return;
      const answered = await readRewards(platform, accountId, source, fresh, freshOnly, signal);
      if (!isCurrent(signal)) return;
      await commitList(platform, accountId, signal, (list) => {
        if (!list) return undefined;
        const { failures = 0, ...rest } = list;
        return answered ? rest : { ...rest, failures: failures + 1 };
      });
      if (!answered)
        debug(platform, "The platform did not show the reward codes to this sign-in; trying later");
    } catch (error) {
      // Only a commit can throw here; a request's failure is an answer.
      if (isCurrent(signal)) debug(platform, `Reward code read failed: ${errorMessage(error)}`);
    } finally {
      reading.delete(platform);
    }
  }

  // Whether the platform answered every request.
  async function readRewards(
    platform: Platform,
    accountId: string,
    source: RewardCodeSource,
    fresh: ReadonlySet<string>,
    freshOnly: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    const listed = await request(platform, signal, (each) => source.list({ signal: each }));
    // Somebody else's rewards: the sign-in changed and the next auth check says so.
    if (!listed || (listed.accountId && listed.accountId !== accountId)) return false;
    let records: readonly RewardCodeRecord[] = [];
    await commitList(platform, accountId, signal, (list) => {
      if (!list) return undefined;
      const next = {
        ...list,
        records: recordsAfterListing(list.records, listed.rewards, Date.now()),
      };
      records = next.records;
      return next;
    });
    for (const reward of rewardsToCheck(records, listed.rewards, fresh, freshOnly)) {
      const check = await request(platform, signal, (each) =>
        source.check(reward, { signal: each }),
      );
      if (!check || check.kind === "unavailable") return false;
      await commitList(
        platform,
        accountId,
        signal,
        (list) =>
          list
          && withRewardCodeRecord(list, reward, (record) =>
            // It may have been found, or its marks changed, since the listing.
            record.status === "unknown" ? recordAfterCheck(record, check, Date.now()) : record,
          ),
      );
    }
    return true;
  }

  function revealRewardCode({
    platform,
    campaignId,
    rewardId,
  }: Extract<CoreRuntimeMessage, { type: "revealRewardCode" }>): Promise<RewardCodeReveal> {
    const target = { campaignId, rewardId };
    const key = `${platform}\n${rewardCodeKey(target)}`;
    const pending = revealing.get(key);
    if (pending) return pending;
    const run = reveal(platform, target).finally(() => revealing.delete(key));
    revealing.set(key, run);
    return run;
  }

  async function reveal(
    platform: Platform,
    target: Pick<RewardCodeRecord, "campaignId" | "rewardId">,
  ): Promise<RewardCodeReveal> {
    const { signal } = abort;
    try {
      const [settings, state] = await readSettingsAndState();
      const list = signedInRewardCodes(state, platform);
      // Only a code already found for this account: a caller cannot use this to
      // ask the platform about anything else.
      const record = list?.records.find((entry) => rewardCodeKey(entry) === rewardCodeKey(target));
      if (!list || !record || !isRewardCodeUsable(record, Date.now())) return { ok: false };
      const source = createAdapter(platform, settings, () => undefined).rewardCodes;
      if (!source) return { ok: false };
      const code = await request(platform, signal, (each) =>
        source.reveal(target, { signal: each }),
      );
      // Nobody else may see it: the account can change while the platform answers.
      const [, latest] = await readSettingsAndState();
      if (!code || signedInRewardCodes(latest, platform)?.accountId !== list.accountId)
        return { ok: false };
      return { ok: true, code };
    } catch {
      return { ok: false };
    }
  }

  async function markRewardCodeRedeemed({
    platform,
    campaignId,
    rewardId,
    redeemed,
  }: Extract<CoreRuntimeMessage, { type: "markRewardCodeRedeemed" }>): Promise<RuntimeSnapshot<S>> {
    const state = await ports.storage.loadState();
    const list = signedInRewardCodes(state, platform);
    if (list)
      await commitList(
        platform,
        list.accountId,
        abort.signal,
        (latest) =>
          latest
          && withRewardCodeRecord(latest, { campaignId, rewardId }, (record) => {
            const { redeemedAt, ...rest } = record;
            return redeemed
              ? { ...rest, redeemedAt: redeemedAt ?? new Date().toISOString() }
              : rest;
          }),
      );
    return snapshot();
  }

  return {
    abortRewardCodes,
    ensureRewardCodesJob,
    markRewardCodeRedeemed,
    revealRewardCode,
    runRewardCodes,
  };
}
