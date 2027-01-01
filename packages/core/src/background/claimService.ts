import { campaignAccountId } from "@lurkloot/shared/campaignFilters";
import type { CoreRuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import {
  PLATFORMS,
  type DropCampaign,
  type DropReward,
  type EngineSettings,
  type Platform,
  type SchedulerState,
  type WatchReasonCode,
  type WatchSession,
} from "@lurkloot/shared/models";
import { errorMessage } from "@lurkloot/shared/errors";
import type { EngineEvent, EventEmitter } from "@lurkloot/shared/events";
import { isWatchReward, reconcileCampaignAfterClaims } from "@lurkloot/shared/rewards";
import {
  claimReadyRewards,
  preserveClaimedRewards,
  reconcileRefreshedCampaigns,
} from "../core/scheduler";
import {
  campaignRewardData,
  createRewardClaimGuard,
  type RewardClaimGuard,
} from "../core/rewardClaims";
import { campaignsForAccount, rememberedClaims } from "../core/removedCampaigns";
import type { PlatformAdapter } from "../platforms/adapter";
import {
  KICK_DROP_CLAIMS_ALARM_NAME,
  KICK_REWARD_DUE_ALARM_NAME,
  TWITCH_DROP_CLAIMS_ALARM_NAME,
  TWITCH_REWARD_DUE_ALARM_NAME,
} from "./constants";
import { type ControllerSlices, lateBound } from "./context";
import type { BackgroundJob } from "./jobs";
import type { StateTransaction } from "./stateTransaction";
import type { TickEffectExecutor } from "./tickEffects";
import { abortableDelay } from "../core/abort";
import { pausedForManualWatch } from "../core/manualWatch";
import type { BackgroundHostPorts, TestingPorts } from "./hostPorts";
import type { ControllerCalls } from "./types";

// Reasons a refreshed platform has nothing left to farm. Reaching one of these
// means further refreshes would return the same answer, so the post-claim
// handoff stops instead of spending the rest of its budget.
const NOTHING_LEFT_REASON_CODES: WatchReasonCode[] = ["campaign_ineligible", "no_eligible_channel"];
function isNothingLeftToFarm(reasonCode: WatchReasonCode | undefined): boolean {
  return reasonCode != null && NOTHING_LEFT_REASON_CODES.includes(reasonCode);
}

function canClaimReward(reward: DropReward): boolean {
  if (reward.status !== "claimable") return false;
  if (!reward.claimUntil) return true;
  const claimUntil = Date.parse(reward.claimUntil);
  return Number.isNaN(claimUntil) || Date.now() < claimUntil;
}

// The drop-claim jobs claim for a manually watched tab, which needs browser
// tabs; elsewhere the tick claims.
export const DROP_CLAIM_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [TWITCH_DROP_CLAIMS_ALARM_NAME]: {
    run: (runner) => runner.runDropClaims("twitch"),
    requires: "browserTabs",
  },
  [KICK_DROP_CLAIMS_ALARM_NAME]: {
    run: (runner) => runner.runDropClaims("kick"),
    requires: "browserTabs",
  },
};

const DROP_CLAIM_JOB_NAMES: Record<Platform, string> = {
  twitch: TWITCH_DROP_CLAIMS_ALARM_NAME,
  kick: KICK_DROP_CLAIMS_ALARM_NAME,
};

const MINUTE_MS = 60_000;

const REWARD_DUE_JOB_NAMES: Record<Platform, string> = {
  twitch: TWITCH_REWARD_DUE_ALARM_NAME,
  kick: KICK_REWARD_DUE_ALARM_NAME,
};

export const REWARD_DUE_JOBS: Readonly<Record<string, BackgroundJob>> = {
  [TWITCH_REWARD_DUE_ALARM_NAME]: { run: (runner) => runner.runRewardDue("twitch") },
  [KICK_REWARD_DUE_ALARM_NAME]: { run: (runner) => runner.runRewardDue("kick") },
};

// The reward the platform's watch earns minutes for, when the fast handoff may
// claim it as soon as it has them.
function rewardToAwait(
  settings: EngineSettings,
  state: SchedulerState,
  platform: Platform,
): { campaign: DropCampaign; reward: DropReward; session: WatchSession } | undefined {
  const session = state.sessions[platform];
  if (!settings.postClaimHandoff || !settings.autoClaim || !settings.platform[platform].enabled)
    return undefined;
  if (session.status !== "watching") return undefined;
  const campaign = state.campaigns[platform].find(({ id }) => id === session.campaignId);
  const reward = campaign?.rewards.find(({ id }) => id === session.rewardId);
  return campaign
    && reward
    && isWatchReward(reward)
    && reward.status !== "claimed"
    && reward.watchedMinutes < reward.requiredMinutes
    ? { campaign, reward, session }
    : undefined;
}

// When the reads of that reward end: the handoff's time limit, counted from when
// the reward should be full at the latest. The tick that stored its minutes says
// when that is, so a job that runs late, after a sleep, gets no more time.
function rewardReadsEnd(
  settings: EngineSettings,
  { reward, session }: { reward: DropReward; session: WatchSession },
): number {
  const fullAt =
    Date.parse(session.lastCheckedAt ?? "")
    + (reward.requiredMinutes - reward.watchedMinutes) * MINUTE_MS;
  return fullAt + settings.postClaimHandoffMaxSeconds * 1000;
}

// The reward-claim effect a scheduler tick plans (#599). This is its only
// handler, and it shares `guards` with the drop-claim job and manual claims.
export function registerRewardClaimEffect(
  executor: TickEffectExecutor,
  guards: Partial<Record<Platform, RewardClaimGuard>>,
): TickEffectExecutor {
  return executor.register(
    "claimRewards",
    async ({ platform, campaigns, waitingRewardIds }, context) => {
      const adapter = context.adapters[platform];
      if (!adapter) throw new Error(`No ${platform} adapter for the scheduler effect`);
      return await claimReadyRewards(
        adapter,
        campaigns,
        waitingRewardIds,
        context.signal,
        guards[platform],
        context.heldRewardClaims?.[platform],
      );
    },
  );
}

// Marks one claimed reward in `state`, if its campaign is still there.
function withManualClaim(
  state: SchedulerState,
  platform: Platform,
  campaignId: string,
  rewardId: string,
): SchedulerState {
  return {
    ...state,
    campaigns: {
      ...state.campaigns,
      [platform]: state.campaigns[platform].map((item) => {
        if (item.id !== campaignId) return item;
        const rewards = item.rewards.map((candidate) =>
          candidate.id === rewardId
            ? {
                ...candidate,
                status: "claimed" as const,
                watchedMinutes: candidate.requiredMinutes,
              }
            : candidate,
        );
        return reconcileCampaignAfterClaims(item, rewards);
      }),
    },
  };
}

// Marks the rewards in `rewardIds` claimed in `state`, wherever they still are.
function withClaimedRewards(
  state: SchedulerState,
  platform: Platform,
  rewardIds: ReadonlySet<string>,
): SchedulerState {
  return {
    ...state,
    campaigns: {
      ...state.campaigns,
      [platform]: state.campaigns[platform].map((item) => {
        if (!item.rewards.some((candidate) => rewardIds.has(candidate.id))) return item;
        const rewards = item.rewards.map((candidate) =>
          rewardIds.has(candidate.id)
            ? {
                ...candidate,
                status: "claimed" as const,
                watchedMinutes: candidate.requiredMinutes,
              }
            : candidate,
        );
        return reconcileCampaignAfterClaims(item, rewards);
      }),
    },
  };
}

// The claim service (#597): the reward-claim effect, the drop-claim jobs, the
// post-claim handoff and manual claims, with the in-flight state they share.
// Every claim request runs with no lock held; only its result is committed,
// onto the latest state.
export function createClaimService<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  transaction: Pick<StateTransaction<S>, "onCommit" | "onTickConcluded">,
  { lifecycleSlice }: Pick<ControllerSlices<S>, "lifecycleSlice">,
  calls: Pick<
    ControllerCalls<S>,
    | "clearOperationalEvents"
    | "createAdapter"
    | "createAdapters"
    | "diagnosticEvent"
    | "emitNotifications"
    | "flushNotifications"
    | "notifyManualClaim"
    | "persistPlatformAndReport"
    | "persistPlatformState"
    | "platformTickAdmitted"
    | "reportBestEffort"
    | "requestPlatformHeartbeat"
    | "snapshot"
    | "tick"
    | "tickInBackground"
    | "withEventCollector"
    | "withStateLock"
  >,
): Pick<
  ControllerCalls<S>,
  | "clearDropClaimJobsBestEffort"
  | "reconcileDropClaimJobs"
  | "rescheduleDropClaimJobs"
  | "registerRewardClaimEffects"
  | "waitingClaimRewardIds"
  | "recordWaitingClaimRewardIds"
  | "releaseRewardClaims"
  | "abortClaimOnlyOperations"
  | "abortClaimHandoffs"
  | "runClaimHandoff"
  | "runRewardDue"
  | "claimRewardNow"
  | "runDropClaims"
> {
  const {
    clearOperationalEvents,
    createAdapter,
    createAdapters,
    diagnosticEvent,
    emitNotifications,
    flushNotifications,
    notifyManualClaim,
    persistPlatformAndReport,
    persistPlatformState,
    platformTickAdmitted,
    reportBestEffort,
    requestPlatformHeartbeat,
    snapshot,
    tick,
    tickInBackground,
    withEventCollector,
    withStateLock,
  } = lateBound(calls);
  // In-flight post-claim handoffs, one per platform. A claim arriving while a
  // handoff is already running for that platform is absorbed by the running
  // loop rather than starting a second one, which is what keeps the work
  // bounded. These loops coordinate only with each other.
  const claimHandoffs = new Map<Platform, AbortController>();
  // The reads of a watched reward that is about to be full, one loop per
  // platform, and the rewards that had theirs.
  const rewardReads = new Map<Platform, AbortController>();
  const awaitedRewardIds = new Set<string>();
  // Rewards watched to completion whose claim the platform has not released
  // yet, as of the last committed tick.
  const waitingRewardIds: Record<Platform, Set<string>> = { twitch: new Set(), kick: new Set() };
  // The drop-claim job's runs in flight. Disable, reset and shutdown abort them.
  const dropClaimOperations: Record<Platform, Set<AbortController>> = {
    twitch: new Set(),
    kick: new Set(),
  };
  // One claim request per reward at a time, across the tick, the drop-claim
  // job and manual claims.
  const rewardClaimGuards: Record<Platform, RewardClaimGuard> = {
    twitch: createRewardClaimGuard(),
    kick: createRewardClaimGuard(),
  };
  let jobReschedule: Promise<void> = Promise.resolve();

  // A commit that leaves a platform's authentication unhealthy ends its claim
  // work (#597): the drop-claim job's run and the post-claim handoff, whose
  // requests could only fail now. The tick's own claims follow its signal.
  transaction.onCommit((change) => {
    if (change.kind !== "state") return;
    for (const platform of change.platforms) {
      if (change.state.authHealth[platform].status === "healthy") continue;
      for (const operation of dropClaimOperations[platform])
        operation.abort(new Error("Authentication lost"));
      abortClaimHandoffs(platform);
    }
  });

  // A settings save ends the claim work it made ineligible, once it is saved.
  // Switching a platform off also stops its post-claim handoff, which would
  // otherwise keep refreshing in the background.
  transaction.onCommit((change) => {
    if (change.kind !== "settings" || change.startup) return;
    abortIneligibleClaimOnlyOperations(change.settings, "Claim automation disabled");
    for (const platform of PLATFORMS) {
      if (change.patch.platform?.[platform]?.enabled === false) abortClaimHandoffs(platform);
    }
  });

  const wait: NonNullable<TestingPorts["wait"]> = ports.testing?.wait ?? abortableDelay;

  async function clearDropClaimJobsBestEffort(): Promise<void> {
    await Promise.all(
      PLATFORMS.flatMap((platform) => [
        DROP_CLAIM_JOB_NAMES[platform],
        REWARD_DUE_JOB_NAMES[platform],
      ]).map(async (name) => {
        try {
          await ports.jobs.cancel(name);
        } catch {
          await reportBestEffort([
            {
              category: "diagnostic",
              level: "warn",
              message: `Could not clear the ${name} alarm`,
            },
          ]);
        }
      }),
    );
  }

  async function reconcileDropClaimJobs(settings: EngineSettings): Promise<void> {
    await Promise.all(
      PLATFORMS.map((platform) =>
        settings.platform[platform].enabled && settings.autoClaim
          ? ports.jobs.ensure(DROP_CLAIM_JOB_NAMES[platform], {
              periodInMinutes: settings.pollIntervalMinutes,
            })
          : ports.jobs.cancel(DROP_CLAIM_JOB_NAMES[platform]),
      ),
    );
  }

  // After a settings commit, with the settings lock released. Runs are
  // serialized and each reads the latest stored settings, so commits that
  // finish out of order still leave the jobs matching the last one.
  function rescheduleDropClaimJobs(): Promise<void> {
    const run = jobReschedule.then(async () => {
      if (lifecycleSlice.controllerShutdown) return;
      await reconcileDropClaimJobs(await ports.storage.loadSettings());
    });
    jobReschedule = run.catch(() => undefined);
    return run;
  }

  function registerRewardClaimEffects(executor: TickEffectExecutor): TickEffectExecutor {
    return registerRewardClaimEffect(executor, rewardClaimGuards);
  }

  // The tick claims from a copy and records it back only when it commits.
  function waitingClaimRewardIds(): Record<Platform, Set<string>> {
    return { twitch: new Set(waitingRewardIds.twitch), kick: new Set(waitingRewardIds.kick) };
  }

  // Ends the reservations a claimer held until its commit (#597).
  function releaseRewardClaims(platform: Platform, rewardIds: Iterable<string>): void {
    for (const rewardId of rewardIds) rewardClaimGuards[platform].release(rewardId);
  }

  function recordWaitingClaimRewardIds(platform: Platform, rewardIds: ReadonlySet<string>): void {
    waitingRewardIds[platform].clear();
    for (const rewardId of rewardIds) waitingRewardIds[platform].add(rewardId);
  }

  function abortIneligibleClaimOnlyOperations(settings: EngineSettings, reason: string): void {
    for (const platform of PLATFORMS) {
      if (settings.platform[platform].enabled && settings.autoClaim) continue;
      for (const controller of dropClaimOperations[platform]) controller.abort(new Error(reason));
    }
  }

  function abortClaimOnlyOperations(reason: string): void {
    for (const platform of PLATFORMS) {
      for (const controller of dropClaimOperations[platform]) controller.abort(new Error(reason));
    }
  }

  // Aborts every in-flight handoff. Called when farming stops, when a settings
  // session begins, and on runtime restart.
  // Scoped when a single platform is switched off: with per-platform toggles,
  // cancelling every handoff would abort work the other platform still needs.
  function abortClaimHandoffs(platform?: Platform): void {
    for (const loops of [claimHandoffs, rewardReads]) {
      for (const [loopPlatform, controller] of loops) {
        if (platform && loopPlatform !== platform) continue;
        controller.abort();
        loops.delete(loopPlatform);
      }
    }
  }

  // The cadence of both handoff loops: runs `check` once per interval until it
  // returns true, the deadline passes or the loop is aborted.
  async function checkUntil(
    deadline: number,
    settings: EngineSettings,
    signal: AbortSignal,
    check: () => Promise<boolean>,
  ): Promise<void> {
    const intervalMs = settings.postClaimHandoffIntervalSeconds * 1000;
    while (!signal.aborted && Date.now() < deadline) {
      // Capped at the remaining budget, so an interval longer than what is
      // left cannot push a check past the deadline.
      await wait(Math.min(intervalMs, deadline - Date.now()), signal);
      if (signal.aborted || Date.now() >= deadline) return;
      if (await check()) return;
    }
  }

  // The next reward of a campaign only starts once this one is claimed, and a
  // poll right after the last minute is luck: watches start just after a poll
  // and rewards last whole minutes, so most fill up just after one too. So each
  // tick works out when its reward can be full at the earliest. That is a
  // minute before its remaining minutes are over, because minutes are reported
  // whole. A moment past the next poll is left to that poll, which reads the
  // minutes again.
  // A reward gets its reads once per process. One the platform never fills gets
  // no more from a worker that keeps restarting either: watched time that
  // credits nothing leaves a stored record of the campaign until a minute does
  // (campaignHolds).
  transaction.onTickConcluded(async ({ platforms, settings, state, signal }) => {
    for (const platform of platforms) {
      if (signal.aborted || lifecycleSlice.controllerShutdown) return;
      const reward = rewardToAwait(settings, state, platform)?.reward;
      const uncredited = state.campaignHolds?.[platform]?.some(
        ({ campaignId }) => campaignId === state.sessions[platform].campaignId,
      );
      const dueInMs =
        reward && !uncredited && !awaitedRewardIds.has(reward.id)
          ? Math.max(0, reward.requiredMinutes - reward.watchedMinutes - 1) * MINUTE_MS
          : Number.POSITIVE_INFINITY;
      if (dueInMs > 0 && dueInMs < settings.pollIntervalMinutes * MINUTE_MS) {
        await ports.jobs.ensure(REWARD_DUE_JOB_NAMES[platform], { when: Date.now() + dueInMs });
        continue;
      }
      await ports.jobs.cancel(REWARD_DUE_JOB_NAMES[platform]);
      if (dueInMs === 0) void runRewardDue(platform);
    }
  });

  // Reads the minutes of a reward that can be full any moment, on the cadence
  // and within the limits of the post-claim handoff, and asks for one tick once
  // the platform says it is. Claiming stays the tick's. The time limit starts
  // when the reward should be full at the latest, a minute after the first
  // moment it can be. Each read starts from what is stored, so a pause, a
  // manual watch, a claim, a switch or a changed setting ends the reads. A
  // failed one, or one still open at the limit, leaves the reward to the next
  // poll.
  async function runRewardDue(platform: Platform): Promise<void> {
    if (lifecycleSlice.controllerShutdown || rewardReads.has(platform)) return;
    const abort = new AbortController();
    rewardReads.set(platform, abort);
    const load = async () => {
      const [settings, state] = await Promise.all([
        ports.storage.loadSettings(),
        ports.storage.loadState(),
      ]);
      const awaited = rewardToAwait(settings, state, platform);
      return awaited && { ...awaited, settings };
    };
    let full = false;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    try {
      const first = await load();
      if (!first || awaitedRewardIds.has(first.reward.id)) return;
      const adapter = createAdapter(platform, first.settings, () => undefined);
      const deadline = rewardReadsEnd(first.settings, first);
      if (!adapter.readWatchedMinutes || !(Date.now() < deadline)) return;
      awaitedRewardIds.add(first.reward.id);
      expiry = setTimeout(() => abort.abort(), deadline - Date.now());
      await checkUntil(deadline, first.settings, abort.signal, async () => {
        // A tick on its way reads the minutes itself.
        if (platformTickAdmitted(platform)) return false;
        const latest = await load();
        if (latest?.reward.id !== first.reward.id) return true;
        const minutes = await adapter.readWatchedMinutes!(latest.session, latest.campaign, {
          signal: abort.signal,
        });
        full = minutes !== undefined && minutes >= latest.reward.requiredMinutes;
        return full || minutes === undefined;
      });
    } catch (error) {
      if (!abort.signal.aborted)
        diagnosticEvent(
          "debug",
          `Could not read whether the watched reward is complete; the next check will tell: ${errorMessage(error)}`,
          platform,
        );
    } finally {
      clearTimeout(expiry);
      if (rewardReads.get(platform) === abort) rewardReads.delete(platform);
    }
    if (full && !abort.signal.aborted) tickInBackground([platform], "reward_due");
  }

  // Bounded post-claim handoff (see docs/superpowers/specs/2026-07-19-twitch-claim-handoff-design.md).
  // Re-runs a scoped tick on the configured cadence until the platform lands on
  // a reward other than the ones just claimed, then hands off to the immediate
  // heartbeat. Runs OUTSIDE the state lock: each inner tick() acquires the lock
  // on its own, so a long handoff never blocks telemetry or user actions.
  async function runClaimHandoff(
    platform: Platform,
    justClaimedRewardIds: readonly string[] = [],
    onPersisted?: (state: SchedulerState) => void,
  ): Promise<void> {
    if (claimHandoffs.has(platform)) return;
    // Reserved synchronously, before the first await. Registering after the
    // async setup would let two triggers past the guard into concurrent loops,
    // and would let an abortClaimHandoffs() landing mid-setup miss this handoff
    // entirely.
    const abort = new AbortController();
    claimHandoffs.set(platform, abort);

    try {
      const settings = await ports.storage.loadSettings();
      if (abort.signal.aborted) return;
      if (!settings.postClaimHandoff) return;
      if (!settings.platform[platform].enabled) return;

      // Deliberately bypasses the createAdapters() wrapper: that records every
      // compatibility diagnostic it emits into the dedup caches, so probing
      // through it with a no-op emit would mark a diagnostic as "already
      // reported" without it ever reaching a sink, permanently suppressing it on
      // the next genuine tick. This is a capability lookup, not a reporting
      // context; the handoff's own tick() reports normally.
      const { adapters } = ports.adapters.createAdapters(() => undefined, settings);
      if (!adapters[platform].supportsPostClaimHandoff) return;

      const claimed = new Set(justClaimedRewardIds);
      // A session is a successful handoff target when it is watching a reward
      // other than the ones just claimed.
      const isSuccessor = (session: WatchSession): boolean =>
        session.status === "watching" && session.rewardId != null && !claimed.has(session.rewardId);

      // The triggering tick may already have found the successor, in which case
      // there is nothing to poll for — only a heartbeat to bring forward.
      const before = await ports.storage.loadState();
      if (abort.signal.aborted) return;
      if (isSuccessor(before.sessions[platform])) {
        await requestPlatformHeartbeat(platform, settings, "immediate", before.sessions[platform]);
        return;
      }

      // The deadline is computed once. A claim occurring inside the loop never
      // extends it, so the worst case stays fixed at maxSeconds.
      const deadline = Date.now() + settings.postClaimHandoffMaxSeconds * 1000;
      await checkUntil(deadline, settings, abort.signal, async () => {
        await tick([platform], "claim_handoff", onPersisted);
        if (abort.signal.aborted) return true;

        const session = (await ports.storage.loadState()).sessions[platform];
        // Re-checked after the load: a cancellation during it must not still
        // transmit.
        if (abort.signal.aborted) return true;
        if (isSuccessor(session)) {
          await requestPlatformHeartbeat(platform, settings, "immediate", session);
          return true;
        }
        // Nothing eligible left on this platform: the chain is finished, so stop
        // rather than burning the rest of the budget on identical refreshes.
        return session.status !== "watching" && isNothingLeftToFarm(session.reasonCode);
      });
    } finally {
      if (claimHandoffs.get(platform) === abort) claimHandoffs.delete(platform);
    }
  }

  async function claimRewardNow(
    message: Extract<CoreRuntimeMessage, { type: "claimReward" }>,
  ): Promise<RuntimeSnapshot<S>> {
    // The claim request runs with no lock held (#597). Only the claimed reward
    // is committed, under the platform lock, onto the latest state.
    let claimedManually = false;
    await withEventCollector(async (emit, events) => {
      // Read under the lock, so a tick still committing a claim of this reward
      // is waited for rather than read as claimable. The lock is released
      // before the request is sent.
      const [settings, state] = await withStateLock(
        () => Promise.all([ports.storage.loadSettings(), ports.storage.loadState()]),
        [message.platform],
      );
      const campaign = state.campaigns[message.platform].find(
        (item) => item.id === message.campaignId,
      );
      const reward = campaign?.rewards.find((item) => item.id === message.rewardId);

      if (!campaign || !reward) {
        emit({
          category: "diagnostic",
          platform: message.platform,
          level: "warn",
          message: "Reward claim skipped because the campaign or reward is no longer available",
        });
        await reportBestEffort(events);
        return;
      }

      if (!canClaimReward(reward)) {
        emit({
          category: "diagnostic",
          platform: message.platform,
          level: "warn",
          message: `${reward.name} is not ready to claim`,
        });
        await reportBestEffort(events);
        return;
      }

      // The tick and the drop-claim job claim with no lock held too: the same
      // reward may be in flight there.
      const guard = rewardClaimGuards[message.platform];
      if (!guard.reserve(reward.id)) {
        emit({
          category: "diagnostic",
          platform: message.platform,
          level: "warn",
          message: `${reward.name} is already being claimed`,
        });
        await reportBestEffort(events);
        return;
      }
      try {
        const adapter = createAdapters(settings, emit)[message.platform];
        let claimed = false;
        try {
          // The platform holds some claims back (an unlinked Twitch campaign
          // reports success but grants nothing): not claimed, and said so below.
          if (!adapter.isClaimReady || adapter.isClaimReady(reward, campaign))
            claimed = await adapter.claimReward(campaign, reward);
        } finally {
          adapter.flushRouteDiagnostics?.(emit);
        }
        claimedManually = claimed;
        const claimEvent: EngineEvent = claimed
          ? {
              category: "activity",
              platform: message.platform,
              level: "info",
              code: "reward_claimed",
              data: { ...campaignRewardData(campaign, reward), method: "manual" },
            }
          : {
              category: "diagnostic",
              platform: message.platform,
              level: "warn",
              message: `Could not claim ${reward.name} from ${campaign.name}`,
            };
        emit(claimEvent);
        if (claimed) {
          await notifyManualClaim(settings, message.platform, campaign, reward);
          flushNotifications();
        }
      } catch (error) {
        clearOperationalEvents(events);
        emit({
          category: "diagnostic",
          platform: message.platform,
          level: "error",
          message: error instanceof Error ? error.message : `Claim failed for ${reward.name}`,
        });
        await reportBestEffort(events);
        return;
      } finally {
        // A claim that went through stays reserved until it is committed.
        if (!claimedManually) guard.release(reward.id);
      }
      if (!claimedManually) {
        await reportBestEffort(events);
        return;
      }
      try {
        await withStateLock(async () => {
          const latest = await ports.storage.loadState();
          await persistPlatformAndReport(
            message.platform,
            withManualClaim(latest, message.platform, campaign.id, reward.id),
            events,
          );
        }, [message.platform]);
      } finally {
        guard.release(reward.id);
      }
    });
    if (claimedManually) await runClaimHandoff(message.platform, [message.rewardId]);
    return snapshot();
  }

  // Commits and publishes the claims a cancelled drop-claim run had already
  // sent and seen accepted.
  async function recordAcceptedClaims(
    platform: Platform,
    campaigns: readonly DropCampaign[],
    rewardIds: ReadonlySet<string>,
    emit: EventEmitter,
    events: EngineEvent[],
  ): Promise<void> {
    for (const item of campaigns) {
      for (const candidate of item.rewards) {
        if (!rewardIds.has(candidate.id)) continue;
        emit({
          category: "activity",
          platform,
          level: "info",
          code: "reward_claimed",
          data: { ...campaignRewardData(item, candidate), method: "automatic" },
        });
      }
    }
    await withStateLock(async () => {
      const latest = await ports.storage.loadState();
      await persistPlatformAndReport(
        platform,
        withClaimedRewards(latest, platform, rewardIds),
        events,
      );
    }, [platform]);
  }

  // The drop-claim job claims while the user watches by hand, which pauses the
  // tick. It refreshes and claims with no lock held (#597), then commits the
  // refreshed campaigns onto the latest state, keeping any claim committed
  // meanwhile.
  async function runDropClaims(platform: Platform): Promise<void> {
    if (lifecycleSlice.controllerShutdown) return;
    // A fire while this platform's job still runs adds nothing to it.
    if (dropClaimOperations[platform].size > 0) return;
    const operation = new AbortController();
    dropClaimOperations[platform].add(operation);
    // The rewards this run claimed, reserved until its commit has landed.
    const held = new Set<string>();
    try {
      await withEventCollector(async (emit, events) => {
        let adapter: PlatformAdapter | undefined;
        // The campaigns the run claims from, to name what it claimed.
        let claimCampaigns: DropCampaign[] | undefined;
        try {
          operation.signal.throwIfAborted();
          // Read under the lock, like a manual claim, so a claim being
          // committed is waited for; the requests run once it is released.
          const [settings, state] = await withStateLock(
            () => Promise.all([ports.storage.loadSettings(), ports.storage.loadState()]),
            [platform],
          );
          operation.signal.throwIfAborted();
          if (
            lifecycleSlice.controllerShutdown
            || !settings.platform[platform].enabled
            || !settings.autoClaim
            || state.authHealth[platform].status !== "healthy"
            || !pausedForManualWatch(settings, state, platform)
          )
            return;

          adapter = createAdapter(platform, settings, emit, true);
          const refreshed = await adapter.refreshCampaigns(state.sessions[platform], {
            signal: operation.signal,
            requireComplete: true,
          });
          operation.signal.throwIfAborted();
          const campaigns = (claimCampaigns = reconcileRefreshedCampaigns(
            refreshed,
            rememberedClaims(state, platform, settings),
            settings.platform[platform].subscribedRewardMarks ?? [],
          ));
          const claimResult = await claimReadyRewards(
            adapter,
            campaigns,
            waitingRewardIds[platform],
            operation.signal,
            rewardClaimGuards[platform],
            held,
          );
          operation.signal.throwIfAborted();
          for (const event of claimResult.events) {
            if (event.claimed) {
              const { level: _level, message: _message, claimed: _claimed, ...data } = event;
              emit({
                category: "activity",
                platform,
                level: "info",
                code: "reward_claimed",
                data: { ...data, method: "automatic" },
              });
            } else {
              emit({
                category: "diagnostic",
                platform,
                level: event.level,
                message: event.message,
              });
            }
          }
          operation.signal.throwIfAborted();
          adapter.flushRouteDiagnostics?.(emit);
          const committed = await withStateLock(async () => {
            const latest = await ports.storage.loadState();
            const accountId = campaignAccountId(state.authHealth[platform]);
            const next: SchedulerState = {
              ...latest,
              campaignAccounts: accountId
                ? { ...latest.campaignAccounts, [platform]: accountId }
                : latest.campaignAccounts,
              campaigns: {
                ...latest.campaigns,
                [platform]: preserveClaimedRewards(
                  claimResult.campaigns,
                  campaignsForAccount(latest, platform, accountId),
                ),
              },
            };
            const persisted = await persistPlatformState(
              platform,
              next,
              () => !operation.signal.aborted,
            );
            return persisted ? { latest, next } : undefined;
          }, [platform]);
          operation.signal.throwIfAborted();
          if (!committed) return;
          await emitNotifications(settings, committed.latest, committed.next, events);
          flushNotifications();
          await reportBestEffort(events);
        } catch (error) {
          adapter?.flushRouteDiagnostics?.(emit);
          clearOperationalEvents(events);
          if (operation.signal.aborted) {
            // A claim the provider accepted before the abort still happened, so
            // it is recorded and published once. Shutdown and reset are the
            // exceptions: nothing is written past them.
            if (
              held.size > 0
              && claimCampaigns
              && !lifecycleSlice.controllerShutdown
              && lifecycleSlice.observersOpen
            ) {
              await recordAcceptedClaims(platform, claimCampaigns, held, emit, events);
            }
            return;
          }
          emit({
            category: "diagnostic",
            platform,
            level: "warn",
            message: error instanceof Error ? error.message : "Drop claim refresh failed",
          });
          await reportBestEffort(events);
        }
      });
    } finally {
      releaseRewardClaims(platform, held);
      dropClaimOperations[platform].delete(operation);
    }
  }

  return {
    clearDropClaimJobsBestEffort,
    reconcileDropClaimJobs,
    rescheduleDropClaimJobs,
    registerRewardClaimEffects,
    waitingClaimRewardIds,
    recordWaitingClaimRewardIds,
    releaseRewardClaims,
    abortClaimOnlyOperations,
    abortClaimHandoffs,
    runClaimHandoff,
    runRewardDue,
    claimRewardNow,
    runDropClaims,
  };
}
