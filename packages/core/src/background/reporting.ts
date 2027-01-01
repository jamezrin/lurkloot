import {
  PLATFORMS,
  type DropCampaign,
  type DropReward,
  type EngineSettings,
  type Platform,
  type PlaybackTelemetry,
  type SchedulerState,
} from "@lurkloot/shared/models";
import type { DiagnosticEvent, EngineEvent, EventEmitter } from "@lurkloot/shared/events";
import type {
  CompatibilityResolution,
  ResolvedCompatibility,
} from "@lurkloot/shared/compatibility";
import { removalsOf, shownAccountId } from "@lurkloot/shared/campaignFilters";
import { farmedRewards } from "@lurkloot/shared/campaignFarming";
import { awaitsPick } from "@lurkloot/shared/campaignPicks";
import { isCodeReward, isWatchReward } from "@lurkloot/shared/rewards";
import type { PlatformAdapter } from "../platforms/adapter";
import { withActivityDiagnostics } from "../core/activityDiagnostics";
import {
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
} from "@lurkloot/shared/notificationChannels";
import type { RewardNotificationDetails } from "../notifications/types";
import { inertAdapterSettings } from "./adapterSettings";
import { type ControllerSlices, lateBound } from "./context";
import { platformLabel, wantsRewardAlert } from "./helpers";
import type { BackgroundHostPorts } from "./hostPorts";
import type {
  ControllerCalls,
  TickAdapterHandle,
  TickDiagnosticContext,
  TickTrigger,
} from "./types";

const EN_RUNTIME_MESSAGES: Record<string, string> = {
  notificationRewardClaimed: "Reward claimed",
  notificationRewardEarned: "Reward earned",
  notificationChannelPointGoalTitle: "Channel points goal reached",
  notificationChannelPointGoalMessage: "You reached your goal of $1 points on $2 ($3).",
  notificationNoDropsLeft: "No drops left",
  notificationRewardFromCampaign: "$1 from $2",
  notificationCodeReady: "Code ready to redeem",
  notificationCodeReadyMessage: "Find the code for $1 in your $2 drops inventory.",
  notificationCodeExpiring: "Code expires soon",
  notificationCodeExpiringMessage:
    "Your code for $1 expires in less than a day. Redeem it before then.",
  notificationCodeExpires: "Expires $1",
  notificationNoDropsLeftMessage: "$1 has no eligible drops to farm.",
  notificationChallengeClaimed: "Challenge reward claimed",
  notificationChallengeReward: "You won a $1 card from your $2 challenge.",
  notificationTestTitle: "Lurkloot test message",
  notificationSignInNeeded: "Sign-in needed",
  notificationSignInNeededMessage:
    "Your $1 account is signed out. Sign in to $1 again to keep farming.",
  notificationFarmingStopped: "Farming stopped working",
  notificationFarmingStoppedMessage:
    "Farming on $1 keeps failing. Open Lurkloot to see what went wrong.",
  notificationTestMessage: "Lurkloot will post its alerts here.",
  notificationCampaignEnds: "Ends $1",
  notificationCampaignEnded: "Ended $1",
};

// Whether the platform farms only picked campaigns and has just run out of
// them. Unpicked campaigns are not drops the user is waiting for, and the pick
// list alone proves nothing, since it keeps ids of campaigns long gone. So a
// pick must be stored with nothing left to earn, or have had something to earn
// in `previous` and no longer be listed for the same account. A pick yet to
// start proves nothing either: its drops are still to come.
function pickedDropsExhausted(
  state: SchedulerState,
  previous: SchedulerState | undefined,
  platform: Platform,
  settings: EngineSettings,
): boolean {
  const { excludedCampaignIds } = settings.platform[platform];
  const picksOf = (source: SchedulerState): DropCampaign[] =>
    source.campaigns[platform].filter(
      ({ id, status, eligibility }) =>
        status !== "upcoming"
        && eligibility !== "upcoming"
        && !awaitsPick(id, settings.platform[platform])
        && !excludedCampaignIds.includes(id),
    );
  const earnable = (campaign: DropCampaign) => hasEarnableReward(campaign, settings);
  const picks = picksOf(state);
  if (picks.length > 0) return !picks.some(earnable);
  return (
    previous !== undefined
    && shownAccountId(previous, platform) === shownAccountId(state, platform)
    && picksOf(previous).some(earnable)
  );
}

function newlyEarnedRewards(
  previous: SchedulerState,
  next: SchedulerState,
): Array<{ platform: Platform; campaign: DropCampaign; reward: DropReward }> {
  const previousStatuses = new Map<string, DropReward["status"]>();
  for (const platform of PLATFORMS) {
    for (const campaign of previous.campaigns[platform]) {
      for (const reward of campaign.rewards) {
        previousStatuses.set(`${platform}:${campaign.id}:${reward.id}`, reward.status);
      }
    }
  }

  const earned: Array<{ platform: Platform; campaign: DropCampaign; reward: DropReward }> = [];
  for (const platform of PLATFORMS) {
    for (const campaign of next.campaigns[platform]) {
      for (const reward of campaign.rewards) {
        const before = previousStatuses.get(`${platform}:${campaign.id}:${reward.id}`);
        const wasKnownAndUnearned =
          before !== undefined && before !== "claimable" && before !== "claimed";
        if ((reward.status === "claimable" || reward.status === "claimed") && wasKnownAndUnearned) {
          earned.push({ platform, campaign, reward });
        }
      }
    }
  }
  return earned;
}

// Judged by the rewards the Queue farms: one the user skipped, or of a type they
// leave out, is no drop they wait for.
function hasEarnableReward(campaign: DropCampaign, settings: EngineSettings): boolean {
  return (
    campaign.status === "active"
    && !hasCampaignEnded(campaign)
    && campaign.accountLinked !== false
    && (!campaign.eligibility || campaign.eligibility === "eligible")
    && farmedRewards(campaign, settings).some(
      (reward) =>
        isWatchReward(reward)
        && reward.status !== "claimed"
        && reward.status !== "claimable"
        && reward.preconditionsMet !== false,
    )
  );
}

function hasCampaignEnded(campaign: DropCampaign): boolean {
  if (!campaign.endsAt) return false;
  const endsAt = Date.parse(campaign.endsAt);
  return !Number.isNaN(endsAt) && endsAt < Date.now();
}

// What a reward alert shows beside its text: the reward's image, else the
// game's, the reward and game names, and when the campaign ends (with its
// label, `endsLabel`).
function rewardNotificationDetails(
  platform: Platform,
  campaign: DropCampaign,
  reward: DropReward,
  endsLabel: (ended: boolean) => string,
): RewardNotificationDetails & { platform: Platform } {
  const imageUrl = reward.imageUrl ?? campaign.gameImageUrl;
  const endsAt = campaign.endsAt ? Date.parse(campaign.endsAt) : Number.NaN;
  return {
    platform,
    ...(campaign.gameName ? { gameName: campaign.gameName } : {}),
    ...(reward.name ? { rewardName: reward.name } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(campaign.endsAt && !Number.isNaN(endsAt)
      ? { ends: { at: campaign.endsAt, label: endsLabel(endsAt <= Date.now()) } }
      : {}),
  };
}

// Compatibility reporting, adapter handles, event reporting and notifications.
// Every alert the engine raises is emitted here, through notify
// (notifications.ts), which shows the host's OS notification and queues it for
// the notification channels.
export function createReporting<S extends EngineSettings>(
  ports: BackgroundHostPorts<S>,
  { reportingSlice }: Pick<ControllerSlices<S>, "reportingSlice">,
  calls: Pick<ControllerCalls<S>, "selectionFingerprint" | "stampFarmingSessions" | "notify">,
): Pick<
  ControllerCalls<S>,
  | "createAdapters"
  | "createAdapter"
  | "createSelectedAdapters"
  | "createTickAdapterHandle"
  | "withEventCollector"
  | "clearOperationalEvents"
  | "diagnosticEvent"
  | "reportBestEffort"
  | "playbackEvents"
  | "notifyManualClaim"
  | "tr"
  | "reportUnsupportedSettings"
  | "emitNotifications"
  | "settleRouteReports"
> {
  const { selectionFingerprint, stampFarmingSessions, notify } = lateBound(calls);

  const warningFieldLabel = (platform: Platform, field: string): string => {
    if (platform === "twitch") {
      if (field === "profile") return "Twitch profile";
      if (field === "heartbeatTransport") return "Twitch heartbeat";
      return "Twitch inventory";
    }
    return field === "profile" ? "Kick profile" : "Kick claim";
  };

  function reportAdapterCompatibility(
    construction: {
      compatibility: ResolvedCompatibility;
      warnings: CompatibilityResolution["warnings"];
    },
    settings: S,
    emit: EventEmitter,
    platforms: readonly Platform[],
  ): void {
    for (const warning of construction.warnings) {
      if (!platforms.includes(warning.platform) || !settings.platform[warning.platform].enabled)
        continue;
      const key = `${warning.code}:${warning.platform}:${warning.field}:${warning.resolved}:${selectionFingerprint(warning.requested)}`;
      if (reportingSlice.reportedCompatibilityWarnings.has(key)) continue;
      const reason = warning.code === "unknown_selection" ? "Unknown" : "Host-incompatible";
      emit({
        category: "diagnostic",
        platform: warning.platform,
        level: "warn",
        message: `${reason} ${warningFieldLabel(warning.platform, warning.field)} compatibility selection; using ${warning.resolved}`,
        ...(warning.field === "profile"
          ? { compatibilityProfile: warning.resolved }
          : { compatibilityCapability: warning.resolved, compatibilityVersion: warning.resolved }),
      });
      reportingSlice.reportedCompatibilityWarnings.add(key);
    }
    for (const platform of platforms) {
      if (!settings.platform[platform].enabled) continue;
      const profile = construction.compatibility[platform].profile;
      const capabilities =
        platform === "twitch"
          ? [
              construction.compatibility.twitch.heartbeat,
              construction.compatibility.twitch.inventory,
            ]
          : [construction.compatibility.kick.claim];
      const capability = capabilities[0];
      const key = [profile, ...capabilities].join(":");
      if (reportingSlice.reportedCompatibility.get(platform) === key) continue;
      emit({
        category: "diagnostic",
        platform,
        level: "info",
        message: `Using compatibility profile ${profile} (${capabilities.join(", ")})`,
        compatibilityProfile: profile,
        compatibilityCapability: capability,
        compatibilityCapabilities: capabilities,
        compatibilityVersion: capability,
      });
      reportingSlice.reportedCompatibility.set(platform, key);
    }
  }

  function createAdapters(settings: S, emit: EventEmitter): Record<Platform, PlatformAdapter> {
    const construction = ports.adapters.createAdapters(emit, settings);
    reportAdapterCompatibility(construction, settings, emit, PLATFORMS);
    return construction.adapters;
  }

  function createAdapter(
    platform: Platform,
    settings: S,
    emit: EventEmitter,
    reportCompatibility = false,
  ): PlatformAdapter {
    const construction = ports.adapters.createAdapter(platform, emit, settings);
    if (reportCompatibility) {
      reportAdapterCompatibility(construction, settings, emit, [platform]);
    }
    return construction.adapter;
  }

  function createSelectedAdapters(
    settings: S,
    emit: EventEmitter,
    platforms: readonly Platform[],
  ): Record<Platform, PlatformAdapter> {
    if (platforms.length === PLATFORMS.length) return createAdapters(settings, emit);
    const adapters: Partial<Record<Platform, PlatformAdapter>> = {};
    for (const platform of platforms) {
      adapters[platform] = createAdapter(platform, settings, emit, true);
    }
    return adapters as Record<Platform, PlatformAdapter>;
  }

  function createTickAdapterHandle(
    platform: Platform,
    trigger: TickTrigger,
    tickContext: TickDiagnosticContext,
  ): TickAdapterHandle<S> {
    let pendingEvents: EngineEvent[] | undefined = [];
    // Stamped as they are buffered: a drain can come at the end of a whole
    // discovery, and stamping there gave every line in it the same time.
    const buffer: EventEmitter = (event) => {
      pendingEvents?.push({ ...event, emittedAt: event.emittedAt ?? new Date().toISOString() });
    };
    const routeReports = new Set<Promise<void>>();
    let adapter: PlatformAdapter | undefined;
    let construction: ReturnType<BackgroundHostPorts<S>["adapters"]["createAdapter"]> | undefined;
    let compatibilityReported = false;
    let settingsFingerprint: string | undefined;
    return {
      platform,
      routine: trigger === "alarm",
      adapter(settings, emit, reportCompatibility = false) {
        const nextFingerprint = JSON.stringify(settings);
        if (!adapter || settingsFingerprint !== nextFingerprint) {
          this.drain(emit);
          construction = ports.adapters.createAdapter(
            platform,
            routeDiagnosticEmitter(buffer, routeReports, tickContext),
            settings,
          );
          adapter = construction.adapter;
          settingsFingerprint = nextFingerprint;
          compatibilityReported = false;
        }
        if (reportCompatibility && !compatibilityReported && construction) {
          reportAdapterCompatibility(construction, settings, buffer, [platform]);
          compatibilityReported = true;
        }
        this.drain(emit);
        return adapter;
      },
      built(settings) {
        return adapter && settingsFingerprint === JSON.stringify(settings) ? adapter : undefined;
      },
      drain(emit) {
        for (const event of pendingEvents?.splice(0) ?? []) emit(event);
        adapter?.flushRouteDiagnostics?.(routeDiagnosticEmitter(emit, routeReports, tickContext));
      },
      close() {
        pendingEvents = undefined;
      },
      async settleRouteReports() {
        await Promise.allSettled([...routeReports]);
      },
    };
  }

  async function withEventCollector<T>(
    operation: (emit: EventEmitter, events: EngineEvent[]) => Promise<T>,
    tickContext?: TickDiagnosticContext,
  ): Promise<T> {
    const events: EngineEvent[] = [];
    const routeReports = new Set<Promise<void>>();
    let collect: EventEmitter | undefined = (event) => events.push(event);
    const emit = withActivityDiagnostics(
      routeDiagnosticEmitter((event) => collect?.(event), routeReports, tickContext),
    );
    try {
      return await operation(emit, events);
    } finally {
      // A timed-out auth request can finish later. Only its safe transport
      // diagnostics still have a destination; discard late operational events.
      collect = undefined;
      await Promise.allSettled([...routeReports]);
    }
  }

  function routeDiagnosticEmitter(
    emit: EventEmitter,
    routeReports: Set<Promise<void>>,
    tickContext?: TickDiagnosticContext,
  ): EventEmitter {
    return (event) => {
      if (
        event.category !== "diagnostic"
        || event.platform !== "kick"
        || (event.code !== "kick_fetch_route"
          && event.code !== "kick_fetch_summary"
          && event.code !== "kick_fetch_lifecycle_failed")
      ) {
        emit(event);
        return;
      }
      // These describe transport work, not accepted auth/scheduler state. Report
      // them once even if their operation is aborted, superseded, or times out.
      const report = reportBestEffort([
        {
          ...event,
          emittedAt: event.emittedAt ?? new Date().toISOString(),
          ...tickContext,
        },
      ]);
      routeReports.add(report);
      reportingSlice.pendingRouteReports.add(report);
      const settled = () => {
        routeReports.delete(report);
        reportingSlice.pendingRouteReports.delete(report);
      };
      void report.then(settled, settled);
    };
  }

  function clearOperationalEvents(events: EngineEvent[]): void {
    // Route diagnostics bypass the operational collector in
    // routeDiagnosticEmitter, so only compatibility evidence can remain here.
    const retainedEvents = events.filter(
      (event) =>
        event.category === "diagnostic"
        && (event.compatibilityProfile !== undefined
          || event.compatibilityCapability !== undefined),
    );
    events.splice(0, events.length, ...retainedEvents);
  }

  // Reports a single diagnostic immediately rather than collecting it into a
  // tick's event batch. Tick lifecycle lines must land as they happen: batching
  // them would defeat the point of timing a tick that is still running.
  function diagnosticEvent(
    level: "debug" | "info" | "warn",
    message: string,
    platform?: Platform,
    tickContext?: TickDiagnosticContext,
    data?: DiagnosticEvent["data"],
  ): void {
    void reportBestEffort([
      {
        category: "diagnostic",
        level,
        message,
        platform,
        ...tickContext,
        ...(data === undefined ? {} : { data }),
      },
    ]);
  }

  async function reportBestEffort(reportedEvents: readonly EngineEvent[]): Promise<void> {
    if (reportedEvents.length === 0) return;
    // The one choke point every reported event passes, so each activity event
    // is filed under its farming session here rather than at each emit site.
    const events = await stampFarmingSessions(reportedEvents);
    const correlateControllerRun = (events: readonly EngineEvent[]): EngineEvent[] =>
      events.map((event) =>
        event.category === "diagnostic"
          ? { ...event, controllerRunId: reportingSlice.controllerRunId }
          : event,
      );
    const correlatedEvents = correlateControllerRun(events);
    if (correlatedEvents.some((event) => event.category === "diagnostic")) {
      reportingSlice.controllerRunAnnouncement ??= (async () => {
        try {
          await ports.events.report([
            {
              category: "diagnostic",
              level: "debug",
              message: `Background controller run ${reportingSlice.controllerRunLabel} started`,
              controllerRunId: reportingSlice.controllerRunId,
            },
          ]);
        } catch {
          // Host event persistence/output is best-effort.
        }
      })();
      await reportingSlice.controllerRunAnnouncement;
    }
    try {
      await ports.events.report(correlatedEvents);
    } catch {
      // Host event persistence/output is best-effort.
    }
  }

  function playbackEvents(
    platform: Platform,
    previous: PlaybackTelemetry | undefined,
    telemetry: Omit<PlaybackTelemetry, "platform" | "checkedAt">,
  ): DiagnosticEvent[] {
    const events: DiagnosticEvent[] = [];
    const log = (level: DiagnosticEvent["level"], message: string) => {
      events.push({ category: "diagnostic", platform, level, message });
    };

    if (telemetry.adActive && !previous?.adActive) {
      log("info", "Ad started; keeping the watch tab counting down");
    } else if (!telemetry.adActive && previous?.adActive) {
      log("debug", "Ad finished");
    }
    if (telemetry.blockedPlaybackCount > 0 && (previous?.blockedPlaybackCount ?? 0) === 0) {
      log(
        "warn",
        `Playback was blocked for ${telemetry.blockedPlaybackCount} video(s); re-muted to keep farming`,
      );
    }
    if (telemetry.videoCount === 0 && (previous?.videoCount ?? -1) !== 0) {
      log("warn", "No video element found in the watch tab");
    }
    if (
      telemetry.playingVideoCount !== (previous?.playingVideoCount ?? -1)
      || telemetry.videoCount !== (previous?.videoCount ?? -1)
    ) {
      log(
        "debug",
        `Playback telemetry: ${telemetry.playingVideoCount}/${telemetry.videoCount} videos playing${telemetry.documentHidden ? " (tab hidden)" : ""}`,
      );
    }
    return events;
  }

  async function notifyManualClaim(
    settings: EngineSettings,
    platform: Platform,
    campaign: DropCampaign,
    reward: DropReward,
  ): Promise<void> {
    if (!wantsRewardAlert(settings, platform, campaign)) return;
    await notify(settings, {
      type: "reward_claimed",
      key: `claimed:${platform}:${campaign.id}:${reward.id}`,
      title: await tr("notificationRewardClaimed"),
      message: await tr("notificationRewardFromCampaign", [reward.name, campaign.name]),
      ...rewardNotificationDetails(platform, campaign, reward, await campaignEndsLabels()),
    });
  }

  // Settings that need a capability this host does not declare (#593), or a
  // feature the platform's built adapter does not offer (#1090). Each key is
  // reported once per controller and changes nothing else. Host-wide gaps carry
  // no platform; adapter gaps carry theirs.
  const reportedUnsupportedSettings = new Set<string>();
  async function reportUnsupportedSettings(
    settings: EngineSettings,
    tickContext?: TickDiagnosticContext,
    adapterFor?: (platform: Platform) => PlatformAdapter | undefined,
  ): Promise<void> {
    const unsupported: Array<readonly [string, string, Platform?]> = [];
    if (!ports.capabilities.browserTabs) {
      if (!settings.tablessMode) {
        unsupported.push([
          "tablessMode",
          "This host has no browser tabs, so tablessMode=false has no effect: every watch is tabless",
        ]);
      }
      if (settings.pauseOnManualWatch) {
        unsupported.push([
          "pauseOnManualWatch",
          "This host has no browser tabs, so pauseOnManualWatch has no effect",
        ]);
      }
    }
    if (!ports.capabilities.notificationChannels) {
      for (const id of NOTIFICATION_CHANNEL_IDS) {
        const spec = NOTIFICATION_CHANNELS[id];
        if (!spec.isConfigured(settings.notifications[id] as never)) continue;
        unsupported.push([
          `notifications.${id}`,
          `This host cannot send ${spec.label} notifications, so notifications.${id} has no effect`,
        ]);
      }
    }
    if (!ports.capabilities.chatPresence) {
      for (const platform of PLATFORMS) {
        if (settings.platform[platform].alwaysEnterChat !== true) continue;
        const key = `platform.${platform}.alwaysEnterChat`;
        unsupported.push([key, `This host cannot join channel chat, so ${key} has no effect`]);
      }
    }
    for (const platform of PLATFORMS) {
      if (!adapterFor || !settings.platform[platform].enabled) continue;
      const adapter = adapterFor(platform);
      if (!adapter) continue;
      for (const inert of inertAdapterSettings(platform, settings, adapter, ports.capabilities)) {
        unsupported.push([inert.key, inert.message, inert.platform]);
      }
    }
    const events = unsupported
      .filter(([key]) => !reportedUnsupportedSettings.has(key))
      .map(([key, message, platform]): EngineEvent => {
        reportedUnsupportedSettings.add(key);
        return {
          category: "diagnostic",
          level: "warn",
          message,
          ...(platform ? { platform } : {}),
          ...tickContext,
        };
      });
    await reportBestEffort(events);
  }

  // The localized "Ends $1" and "Ended $1", with $1 kept for the timestamp.
  async function campaignEndsLabels(): Promise<(ended: boolean) => string> {
    const [ends, ended] = await Promise.all([
      tr("notificationCampaignEnds", "$1"),
      tr("notificationCampaignEnded", "$1"),
    ]);
    return (isEnded) => (isEnded ? ended : ends);
  }

  async function tr(key: string, substitutions?: string | string[]): Promise<string> {
    const translated = await ports.events.translate?.(key, substitutions);
    if (translated) return translated;
    const template = EN_RUNTIME_MESSAGES[key] ?? key;
    const values = Array.isArray(substitutions)
      ? substitutions
      : substitutions == null
        ? []
        : [substitutions];
    return values.reduce((text, value, index) => text.replaceAll(`$${index + 1}`, value), template);
  }

  async function emitNotifications(
    settings: EngineSettings,
    previous: SchedulerState,
    next: SchedulerState,
    tickEvents: readonly EngineEvent[] = [],
  ): Promise<void> {
    if (settings.notifyRewardEarned) {
      for (const { platform, campaign, reward } of newlyEarnedRewards(previous, next)) {
        if (!wantsRewardAlert(settings, platform, campaign)) continue;
        // A code waits in the platform's inventory until the user redeems it,
        // so the alert says where to find it (#1073).
        const code = isCodeReward(reward);
        await notify(settings, {
          type: "reward_earned",
          key: `earned:${platform}:${campaign.id}:${reward.id}`,
          title: await tr(code ? "notificationCodeReady" : "notificationRewardEarned"),
          message: code
            ? await tr("notificationCodeReadyMessage", [reward.name, platformLabel(platform)])
            : await tr("notificationRewardFromCampaign", [reward.name, campaign.name]),
          ...rewardNotificationDetails(platform, campaign, reward, await campaignEndsLabels()),
        });
      }
      // Challenge claims never enter SchedulerState, so they come from the tick's
      // events instead of a state diff. They ride notifyRewardEarned deliberately:
      // one more toggle for a single event type is not worth the settings surface.
      for (const event of tickEvents) {
        if (
          event.category !== "activity"
          || event.code !== "reward_obtained"
          || event.data.kind !== "challenge_card"
        )
          continue;
        const { platform } = event;
        if (!wantsRewardAlert(settings, platform, undefined)) continue;
        const recurrence = event.data.details?.find((detail) => detail.key === "recurrence");
        // No key: a claim happens once, so no tick raises it again, and the
        // event names the card won, which two challenges can share.
        await notify(settings, {
          type: "challenge_reward",
          title: await tr("notificationChallengeClaimed"),
          message: await tr("notificationChallengeReward", [
            event.data.rarity ?? "unknown",
            String(recurrence?.value ?? "unknown"),
          ]),
          platform,
          ...(event.data.imageUrl ? { imageUrl: event.data.imageUrl } : {}),
        });
      }
    }

    if (settings.notifyNoDropsLeft) {
      const isDropsExhausted = (
        state: SchedulerState,
        platform: Platform,
        before?: SchedulerState,
      ): boolean => {
        if (state.sessions[platform].status !== "idle") return false;
        if (settings.platform[platform].campaignMode === "picked")
          return pickedDropsExhausted(state, before, platform, settings);
        return (
          // Removing every campaign from Completed leaves none stored; that is
          // still a platform whose drops ran out, not one that was never read.
          (state.campaigns[platform].length > 0
            || Boolean(
              removalsOf(state.removedCampaigns?.[platform], shownAccountId(state, platform))
                ?.length,
            ))
          && state.campaigns[platform].every((campaign) => !hasEarnableReward(campaign, settings))
        );
      };

      for (const platform of PLATFORMS) {
        if (
          settings.platform[platform].enabled
          // Only on the transition into the exhausted state, so the
          // notification fires once instead of re-firing every tick (~1/min)
          // for as long as the platform stays out of earnable drops.
          && isDropsExhausted(next, platform, previous)
          && !isDropsExhausted(previous, platform)
        ) {
          await notify(settings, {
            type: "no_drops_left",
            key: `nodrops:${platform}`,
            title: await tr("notificationNoDropsLeft"),
            message: await tr("notificationNoDropsLeftMessage", platformLabel(platform)),
            platform,
          });
        }
      }
    }
  }

  // Waits for the route reports in flight; true when none remain.
  async function settleRouteReports(): Promise<boolean> {
    await Promise.allSettled([...reportingSlice.pendingRouteReports]);
    return reportingSlice.pendingRouteReports.size === 0;
  }

  return {
    settleRouteReports,
    createAdapters,
    createAdapter,
    createSelectedAdapters,
    createTickAdapterHandle,
    withEventCollector,
    clearOperationalEvents,
    diagnosticEvent,
    reportBestEffort,
    playbackEvents,
    notifyManualClaim,
    tr,
    reportUnsupportedSettings,
    emitNotifications,
  };
}
