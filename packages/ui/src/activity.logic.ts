import {
  type ActivityCursor,
  compareActivityRecords,
  decodeActivityCursor,
  encodeActivityCursor,
} from "@lurkloot/shared/activityHistory";
import { buildDiagnosticsExport } from "@lurkloot/shared/diagnostics";
import type {
  ActivityHistoryRecord,
  PageContextCloseReason,
  PageContextOpenReason,
  FarmingStopReason,
  StoredEngineEvent,
} from "@lurkloot/shared/events";
import { currentReasonCode } from "@lurkloot/shared/events";
import type { ActivityPage } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import type { CriticalFailureReason } from "@lurkloot/shared/criticalHealth";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import { formatClockTime } from "./format";
import { isRewardEvent, PROVIDER_LABELS, rewardTitle } from "./activityRewards";
import { structuralShareById } from "./structuralShare";
import type { TFunction } from "./types";

export type ActivityStream = {
  events: ActivityHistoryRecord[];
  initialized: boolean;
  // Every row the history has and this list lacks is older than this.
  nextCursor?: string;
  // The most rows refreshes may leave above `heldFrom`. Unset keeps them all.
  polledRowLimit?: number;
  // The newest row when the list was last held for its reader. That row and
  // everything below it stay.
  heldFrom?: ActivityCursor;
};

// Whether the reader is at any of these rows, which are about to leave the list.
export type ActivityRowsInUse = (rows: readonly ActivityHistoryRecord[]) => boolean;

// Diagnostics gain thousands of rows an hour, so a list left open keeps only
// its newest ones: about 40 minutes at the usual rate, and as many rows as the
// history's own daily trim leaves. "Load more" reads older ones back.
export const DIAGNOSTIC_POLLED_ROW_LIMIT = 2_000;

export type ActivityRequestScope = {
  generation: number;
  platform: Platform;
  query: string;
};

export type DiagnosticsExportRequest = { generation: number; platform: Platform };

export type ActivityCardIcon =
  | "gift"
  | "play"
  | "pause"
  | "trophy"
  | "triangle"
  | "monitor-up"
  | "monitor-down"
  | "shield"
  | "octagon-alert"
  | "refresh";

export type ActivityCardTone = "success" | "accent" | "danger" | "warning" | "muted";

export type ActivityCard = {
  icon: ActivityCardIcon;
  tone: ActivityCardTone;
  summary: string;
  detail?: string;
  chips: string[];
  reward?: {
    name: string;
    imageUrl?: string;
  };
  campaignName?: string;
  campaignUrl?: string;
};

export type ActivityMutationSequence = { latest: number };

export function createActivityMutationSequence(): ActivityMutationSequence {
  return { latest: 0 };
}

export function beginActivityMutation(sequence: ActivityMutationSequence): number {
  sequence.latest += 1;
  return sequence.latest;
}

export function isLatestActivityMutation(
  sequence: ActivityMutationSequence,
  request: number,
): boolean {
  return sequence.latest === request;
}

export function createActivityStream(): ActivityStream {
  return { events: [], initialized: false };
}

export function createDiagnosticStream(): ActivityStream {
  return { ...createActivityStream(), polledRowLimit: DIAGNOSTIC_POLLED_ROW_LIMIT };
}

function atOrBelow(event: ActivityHistoryRecord, [at, id]: ActivityCursor): boolean {
  return compareActivityRecords(event, { at, id }) <= 0;
}

// Holds every row now on the list. Call it when "Load more" is clicked, not when
// its page arrives: a refresh in between would drop rows, and that page is then
// ignored.
export function holdActivityRows(stream: ActivityStream): ActivityStream {
  const newest = stream.events[0];
  if (stream.polledRowLimit === undefined || !newest) return stream;
  return { ...stream, heldFrom: [newest.at, newest.id] };
}

const gapRowId = (below: ActivityHistoryRecord) => `${below.id}~gap`;

// Stands above held rows where rows were dropped, on the list and in what
// "Copy loaded" copies. Its id sorts it there. English, as every diagnostic is.
function gapRow(below: ActivityHistoryRecord): ActivityHistoryRecord {
  return {
    id: gapRowId(below),
    at: below.at,
    category: "diagnostic",
    level: "info",
    message: `[list] Entries are missing here: this list was open too long to keep them all. "Load more" and "Export all" read them from the history, as long as it still has them.`,
  };
}

// Drops the oldest rows that refreshes added past the stream's limit. The rows
// held for the user stay below them. The cursor moves up to the last row above
// the dropped ones, unless it already waits at a gap above that. If the reader
// is at the rows to drop, the whole list is held instead.
function dropPolledRows(stream: ActivityStream, rowsInUse?: ActivityRowsInUse): ActivityStream {
  const { events, heldFrom, nextCursor, polledRowLimit } = stream;
  if (polledRowLimit === undefined || events.length <= polledRowLimit) return stream;
  const firstHeld = heldFrom ? events.findIndex((event) => atOrBelow(event, heldFrom)) : -1;
  const polledRows = firstHeld === -1 ? events.length : firstHeld;
  const last = events[polledRowLimit - 1];
  const held = events.slice(polledRows);
  const gap = held[0] && gapRow(held[0]);
  const leaving = events.slice(polledRowLimit, polledRows).filter((row) => row.id !== gap?.id);
  if (!last || leaving.length === 0) return stream;
  if (rowsInUse?.(leaving)) return holdActivityRows(stream);
  return {
    ...stream,
    events: [...events.slice(0, polledRowLimit), ...(gap ? [gap] : []), ...held],
    nextCursor:
      nextCursor && atOrBelow(last, decodeActivityCursor(nextCursor))
        ? nextCursor
        : encodeActivityCursor([last.at, last.id]),
  };
}

export function applyActivityPage(
  current: ActivityStream,
  page: ActivityPage,
  kind: "refresh" | "page",
  rowsInUse?: ActivityRowsInUse,
): ActivityStream {
  const currentIds = new Set(current.events.map((event) => event.id));
  const refreshOverlapsCoverage = page.events.some((event) => currentIds.has(event.id));
  const adoptRefreshCursor =
    !current.initialized || Boolean(page.nextCursor && !refreshOverlapsCoverage);

  // A page has no gaps, so one that reaches the row below a gap fills it.
  const filledGaps = new Set(page.events.map(gapRowId));
  const next = dropPolledRows(
    {
      ...current,
      events: mergeActivityPages(current.events, page.events).filter(
        (event) => !filledGaps.has(event.id),
      ),
      initialized: true,
      nextCursor: kind === "page" || adoptRefreshCursor ? page.nextCursor : current.nextCursor,
    },
    rowsInUse,
  );
  // Every poll's page is a fresh object graph from message passing. Rows that
  // did not change keep their objects, so memoised rows skip them, and an
  // unchanged poll returns `current` itself, so its state update is a no-op.
  const events = structuralShareById(current.events, next.events);
  if (current.initialized && events === current.events && next.nextCursor === current.nextCursor)
    return current;
  return { ...next, events };
}

export function createActivityRequestScope(platform: Platform, query = ""): ActivityRequestScope {
  return { generation: 0, platform, query };
}

export function advanceActivityRequestScope(
  current: ActivityRequestScope,
  platform: Platform = current.platform,
  query: string = current.query,
): ActivityRequestScope {
  return { generation: current.generation + 1, platform, query };
}

export function isActivityRequestCurrent(
  request: ActivityRequestScope,
  current: ActivityRequestScope,
): boolean {
  return (
    request.generation === current.generation
    && request.platform === current.platform
    && request.query === current.query
  );
}

export function createDiagnosticsExportRequest(platform: Platform): DiagnosticsExportRequest {
  return { generation: 0, platform };
}

export function beginDiagnosticsExport(
  current: DiagnosticsExportRequest,
  platform: Platform,
): DiagnosticsExportRequest {
  return { generation: current.generation + 1, platform };
}

export function isDiagnosticsExportCurrent(
  request: DiagnosticsExportRequest,
  current: DiagnosticsExportRequest,
): boolean {
  return request.generation === current.generation && request.platform === current.platform;
}

export function applyActivityPageForRequest(
  current: ActivityStream,
  page: ActivityPage,
  kind: "refresh" | "page",
  request: ActivityRequestScope,
  active: ActivityRequestScope,
  rowsInUse?: ActivityRowsInUse,
): ActivityStream {
  return isActivityRequestCurrent(request, active)
    ? applyActivityPage(current, page, kind, rowsInUse)
    : current;
}

export function applyActivityMutationForRequest(
  current: ActivityStream,
  page: ActivityPage,
  kind: "refresh" | "page",
  request: ActivityRequestScope,
  active: ActivityRequestScope,
  sequence: ActivityMutationSequence,
  mutationRequest: number,
  rowsInUse?: ActivityRowsInUse,
): ActivityStream {
  return isLatestActivityMutation(sequence, mutationRequest)
    ? applyActivityPageForRequest(current, page, kind, request, active, rowsInUse)
    : current;
}

function formatStopReason(stored: FarmingStopReason, t: TFunction): string {
  const reason = currentReasonCode(stored);
  switch (reason) {
    case "automation_disabled":
      return t("activityReasonAutomationDisabled");
    case "platform_disabled":
      return t("activityReasonPlatformDisabled");
    case "authentication_unhealthy":
      return t("activityReasonAuthenticationUnhealthy");
    case "platform_backoff":
      return t("activityReasonPlatformBackoff");
    case "platform_error":
      return t("activityReasonPlatformError");
    case "campaign_ineligible":
      return t("activityReasonCampaignIneligible");
    case "channel_excluded":
      return t("activityReasonChannelExcluded");
    case "channel_offline":
      return t("activityReasonChannelOffline");
    case "channel_mismatch":
      return t("activityReasonChannelMismatch");
    case "watch_unhealthy":
      return t("activityReasonWatchUnhealthy");
    case "no_progress":
      return t("activityReasonNoProgress");
    case "higher_priority_reward":
      return t("activityReasonHigherPriorityReward");
    case "higher_priority_watchlist":
      return t("activityReasonHigherPriorityWatchlist");
    case "watch_requirement_completed":
      return t("activityReasonWatchRequirementCompleted");
    case "runtime_restart":
      return t("activityReasonRuntimeRestart");
    case "target_changed":
      return t("activityReasonTargetChanged");
    case "critical_failure":
      return t("activityReasonCriticalFailure");
    case "manual_watch":
      return t("activityReasonManualWatch");
    case "manual_tab_close":
      return t("activityReasonManualTabClose");
    case "scheduled_pause":
      return t("activityReasonScheduledPause");
    case "permission_missing":
      return t("activityReasonPermissionMissing");
    case "authentication_unhealthy":
      return t("activityReasonAuthenticationUnhealthy");
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function formatPageContextOpenReason(reason: PageContextOpenReason, t: TFunction): string {
  switch (reason) {
    case "background_rejected":
      return t("activityPageContextOpenReasonBackgroundRejected");
    case "managed_context_unusable":
      return t("activityPageContextReasonManagedContextUnusable");
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function formatPageContextCloseReason(reason: PageContextCloseReason, t: TFunction): string {
  switch (reason) {
    case "background_recovered":
      return t("activityPageContextCloseReasonBackgroundRecovered");
    case "user_tab_available":
      return t("activityPageContextCloseReasonUserTabAvailable");
    case "platform_disabled":
      return t("activityReasonPlatformDisabled");
    case "automation_disabled":
      return t("activityReasonAutomationDisabled");
    case "manual_watch":
      return t("activityReasonManualWatch");
    case "manual_tab_close":
      return t("activityReasonManualTabClose");
    case "authentication_unhealthy":
      return t("activityReasonAuthenticationUnhealthy");
    case "runtime_restart":
      return t("activityReasonRuntimeRestart");
    case "managed_context_unusable":
      return t("activityPageContextReasonManagedContextUnusable");
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function formatCriticalFailureReason(reason: CriticalFailureReason, t: TFunction): string {
  switch (reason) {
    case "page_context_churn":
      return t("criticalFailureReasonPageContextChurn");
    case "no_progress":
      return t("criticalFailureReasonNoProgress");
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function formatDisplayValue(value: string): string {
  return value
    .split("_")
    .map((word) => `${word.charAt(0).toLocaleUpperCase()}${word.slice(1)}`)
    .join(" ");
}

// A run of an activity sentence; `emphasis` marks a game or campaign name,
// which the Activity view sets apart from the rest of the sentence.
export type ActivityTextSegment = { text: string; emphasis?: true };

// Wrap a name while the localized sentence is built around it, then split the
// sentence on them, so a translation can put the name anywhere.
const NAME_START = "\u0001";
const NAME_END = "\u0002";

function markName(value: string): string {
  return `${NAME_START}${value.replaceAll(NAME_START, "").replaceAll(NAME_END, "")}${NAME_END}`;
}

function formatCurrentActivity(
  event: StoredEngineEvent & { category: "activity" },
  t: TFunction,
  name: (value: string) => string = (value) => value,
): string {
  switch (event.code) {
    case "twitch_extension_action":
      return t(
        {
          pack_opened: "activityExtensionPackOpened",
          giveaway_joined: "activityExtensionGiveawayJoined",
          sprite_captured: "activityExtensionSpriteCaptured",
          takeover_started: "activityExtensionTakeoverStarted",
        }[event.data.action],
        [name(PROVIDER_LABELS[event.data.provider]), event.data.channel],
      );
    case "farming_started":
      return t("activityFarmingStarted", [event.data.rewardName, name(event.data.campaignName)]);
    case "farming_stopped":
      return t("activityFarmingStopped", [
        event.data.rewardName,
        name(event.data.campaignName),
        formatStopReason(event.data.reason, t),
      ]);
    case "campaign_set_aside":
      return t("activityCampaignSetAside", [
        name(event.data.campaignName),
        formatClockTime(Date.parse(event.data.until), undefined, Date.parse(event.at)),
      ]);
    case "reward_claimed":
      return t("activityRewardClaimed", [event.data.rewardName, name(event.data.campaignName)]);
    case "interruption": {
      const reason = formatStopReason(event.data.reason, t);
      return event.data.detail
        ? t("activityInterruptionWithDetail", [reason, event.data.detail])
        : t("activityInterruption", reason);
    }
    case "challenge_claimed":
      return t("activityChallengeClaimed", [event.data.rarity, event.data.recurrence]);
    case "watch_streak_ended":
      if (event.data.outcome === "credited")
        return t("activityWatchStreakCredited", event.data.channel);
      return event.data.outcome === "playback_failed"
        ? t("activityWatchStreakPlaybackFailed", event.data.channel)
        : t("activityWatchStreakNotConfirmed", event.data.channel);
    case "page_context_opened":
      return t("activityPageContextOpened", [
        event.data.host,
        formatPageContextOpenReason(event.data.reason, t),
      ]);
    case "page_context_closed":
      return t("activityPageContextClosed", [
        event.data.host,
        formatPageContextCloseReason(event.data.reason, t),
      ]);
    case "auth_health_changed":
      return t("activityAuthHealthChanged", [
        formatDisplayValue(event.platform),
        formatDisplayValue(event.data.from),
        formatDisplayValue(event.data.to),
      ]);
    case "critical_failure_detected":
      return t("activityCriticalFailureDetected", [
        event.platform,
        formatCriticalFailureReason(event.data.reason, t),
      ]);
    case "critical_failure_cleared":
      return t("activityCriticalFailureCleared", event.platform);
    case "reward_obtained":
      return t("activityRewardObtained", rewardTitle(event, t));
    case "points_earned":
      return t("activityPointsEarned", [
        String(event.data.amount),
        event.data.channelDisplayName
          ?? event.data.channelLogin
          ?? t("activityChannelId", event.data.channelId),
      ]);
    case "session_started":
      return t("activitySessionStarted");
    case "session_ended":
      return t("activitySessionEnded");
    default: {
      // Exhaustive at compile time; a stored row from another build whose code
      // this one does not know renders as nothing instead of reaching React as
      // an object.
      const exhaustive: never = event;
      void exhaustive;
      return "";
    }
  }
}

export function formatActivityEvent(event: ActivityHistoryRecord, t: TFunction): string {
  if ("legacy" in event || event.category === "diagnostic") return event.message;
  return formatCurrentActivity(event, t);
}

// formatActivityEvent's sentence, split so the names in it can be styled.
export function formatActivityEventSegments(
  event: ActivityHistoryRecord,
  t: TFunction,
): ActivityTextSegment[] {
  if ("legacy" in event || event.category === "diagnostic") return [{ text: event.message }];
  const [lead = "", ...named] = formatCurrentActivity(event, t, markName).split(NAME_START);
  const segments: ActivityTextSegment[] = lead ? [{ text: lead }] : [];
  for (const part of named) {
    const end = part.indexOf(NAME_END);
    const text = end === -1 ? part : part.slice(0, end);
    const rest = end === -1 ? "" : part.slice(end + NAME_END.length);
    if (text) segments.push({ text, emphasis: true });
    if (rest) segments.push({ text: rest });
  }
  return segments;
}

export function buildActivityCard(
  event: ActivityHistoryRecord,
  t: TFunction,
): ActivityCard | undefined {
  if ("legacy" in event || event.category === "diagnostic") return undefined;

  const summary = formatCurrentActivity(event, t);
  switch (event.code) {
    case "twitch_extension_action":
      return { icon: "trophy", tone: "success", summary, chips: [event.data.channel] };
    case "reward_claimed":
      return {
        icon: "gift",
        tone: "success",
        summary,
        chips: [event.data.method],
        reward: { name: event.data.rewardName, imageUrl: event.data.rewardImageUrl },
        campaignName: event.data.campaignName,
        campaignUrl: event.data.campaignUrl,
      };
    case "farming_started":
      return {
        icon: "play",
        tone: "accent",
        summary,
        chips: event.data.channel ? [event.data.channel] : [],
        reward: { name: event.data.rewardName, imageUrl: event.data.rewardImageUrl },
        campaignName: event.data.campaignName,
        campaignUrl: event.data.campaignUrl,
      };
    case "farming_stopped":
      return {
        icon: "pause",
        tone: event.level === "error" ? "danger" : "warning",
        summary,
        chips: [formatStopReason(event.data.reason, t)],
        reward: { name: event.data.rewardName, imageUrl: event.data.rewardImageUrl },
        campaignName: event.data.campaignName,
        campaignUrl: event.data.campaignUrl,
      };
    case "campaign_set_aside":
      return {
        icon: "triangle",
        tone: "warning",
        summary,
        chips: [],
        reward: { name: event.data.rewardName, imageUrl: event.data.rewardImageUrl },
        campaignName: event.data.campaignName,
        campaignUrl: event.data.campaignUrl,
      };
    case "challenge_claimed":
      return {
        icon: "trophy",
        tone: "success",
        summary,
        chips: [event.data.rarity, event.data.recurrence],
      };
    case "interruption":
      return {
        icon: "triangle",
        tone: event.level === "error" ? "danger" : "warning",
        summary,
        detail: event.data.detail,
        chips: [formatStopReason(event.data.reason, t)],
      };
    case "watch_streak_ended":
      return event.data.outcome === "credited"
        ? { icon: "trophy", tone: "success", summary, chips: [event.data.channel] }
        : { icon: "triangle", tone: "muted", summary, chips: [event.data.channel] };
    case "page_context_opened":
      return {
        icon: "monitor-up",
        tone: "accent",
        summary,
        chips: [event.data.host, formatPageContextOpenReason(event.data.reason, t)],
      };
    case "page_context_closed":
      return {
        icon: "monitor-down",
        tone: "muted",
        summary,
        chips: [event.data.host, formatPageContextCloseReason(event.data.reason, t)],
      };
    case "auth_health_changed":
      return {
        icon: "shield",
        tone: event.level === "error" ? "danger" : "warning",
        summary,
        detail: `${formatDisplayValue(event.data.from)} → ${formatDisplayValue(event.data.to)}`,
        chips: event.data.reason ? [event.data.reason] : [],
      };
    case "critical_failure_detected":
      return {
        icon: "octagon-alert",
        tone: "danger",
        summary,
        chips: [formatCriticalFailureReason(event.data.reason, t)],
      };
    case "critical_failure_cleared":
      return {
        icon: "refresh",
        tone: "success",
        summary,
        chips: [formatCriticalFailureReason(event.data.reason, t)],
      };
    case "reward_obtained":
    case "points_earned":
    case "session_started":
    case "session_ended":
      return undefined;
    default: {
      const exhaustive: never = event;
      void exhaustive;
      return undefined;
    }
  }
}

export interface ActivityExportInput {
  // The full loaded list for the visible view, newest first (as held in state).
  events: readonly ActivityHistoryRecord[];
  platform: Platform;
  diagnostics: boolean;
  version: string;
  userAgent: string;
  locale: string;
  at: string;
  coverage?: "full" | "recent";
}

// Plain text, not markup: this is pasted into email, Discord and issue bodies,
// and it has to read as-is in all of them. The header carries the environment
// facts a bug report is usually missing (version first) and nothing else — the
// event bodies already decide what user data leaves the machine, and this adds
// no identity, account or channel information of its own.
export function buildActivityExport(input: ActivityExportInput, t: TFunction): string {
  if (input.diagnostics) {
    return buildDiagnosticsExport({
      ...input,
      environment: { label: "browser", value: input.userAgent },
    }).report;
  }
  const header = [
    "Lurkloot activity log",
    `version: ${input.version}`,
    `platform: ${input.platform}`,
    `locale: ${input.locale}`,
    `exported: ${input.at}`,
    `browser: ${input.userAgent}`,
    `events: ${input.events.length}`,
    ...(input.coverage === "full" ? ["coverage: full"] : []),
  ].join("\n");

  // Oldest first: a log is read top-down when you are reconstructing what
  // happened, even though the popup lists newest first.
  const body =
    input.events.length === 0
      ? "(no events)"
      : [...input.events]
          .reverse()
          .map((event) => `${event.at} [${event.level}] ${formatActivityEvent(event, t)}`)
          .join("\n");

  return `${header}\n\n${body}\n`;
}

export function buildDiagnosticsExportFilename(platform: Platform, at: Date): string {
  const stamp = at
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z");
  return `lurkloot-diagnostics-${platform}-${stamp}.log`;
}

export function mergeActivityPages(
  current: readonly ActivityHistoryRecord[],
  incoming: readonly ActivityHistoryRecord[],
): ActivityHistoryRecord[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  // The order the history pages in, so a cursor can be made from any row.
  return [...byId.values()].sort((left, right) => compareActivityRecords(right, left));
}

export type TimelineBlock =
  | {
      type: "session";
      summary: FarmingSessionSummary;
      open: boolean;
      rewards: ActivityHistoryRecord[];
      status: ActivityHistoryRecord[];
    }
  | {
      type: "outside";
      // Local calendar day, YYYY-MM-DD.
      day: string;
      rewards: ActivityHistoryRecord[];
      status: ActivityHistoryRecord[];
    }
  | {
      type: "earlier";
      // Rows stored before sessions existed, one block per local day.
      day: string;
      rewards: ActivityHistoryRecord[];
      status: ActivityHistoryRecord[];
    };

function localDay(at: string): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Groups a platform's activity rows into what the Activity view shows: one
// block per farming session (by the session stamped on each row), one
// "outside a session" block per day for rows stamped null, and one "earlier"
// block for rows stored before sessions existed. Rows arrive newest first.
export function buildActivityTimeline(
  sessions: readonly FarmingSessionSummary[],
  events: readonly ActivityHistoryRecord[],
  platform: Platform,
  now: number = Date.now(),
): TimelineBlock[] {
  const sessionBlocks = new Map<string, Extract<TimelineBlock, { type: "session" }>>();
  for (const summary of sessions) {
    if (summary.platform !== platform) continue;
    sessionBlocks.set(summary.id, {
      type: "session",
      summary,
      open: summary.endedAt === undefined,
      rewards: [],
      status: [],
    });
  }
  const outsideBlocks = new Map<string, Extract<TimelineBlock, { type: "outside" }>>();
  const earlierBlocks = new Map<string, Extract<TimelineBlock, { type: "earlier" }>>();

  function earlier(at: string) {
    const day = localDay(at);
    let block = earlierBlocks.get(day);
    if (!block) {
      block = { type: "earlier", day, rewards: [], status: [] };
      earlierBlocks.set(day, block);
    }
    return block;
  }
  const earliestStart = Math.min(
    ...[...sessionBlocks.values()].map((block) => Date.parse(block.summary.startedAt)),
  );

  function outside(at: string) {
    const day = localDay(at);
    let block = outsideBlocks.get(day);
    if (!block) {
      block = { type: "outside", day, rewards: [], status: [] };
      outsideBlocks.set(day, block);
    }
    return block;
  }

  function sessionContaining(at: string) {
    const time = Date.parse(at);
    return [...sessionBlocks.values()].find((block) => {
      const start = Date.parse(block.summary.startedAt);
      const end = block.summary.endedAt ? Date.parse(block.summary.endedAt) : now;
      return time >= start && time <= end;
    });
  }

  for (const event of events) {
    if (
      !("legacy" in event)
      && event.category === "activity"
      && (event.code === "session_started" || event.code === "session_ended")
    )
      continue;
    const stamp = "legacy" in event || event.category !== "activity" ? undefined : event;
    let block: { rewards: ActivityHistoryRecord[]; status: ActivityHistoryRecord[] };
    if (typeof stamp?.sessionId === "string") {
      let session = sessionBlocks.get(stamp.sessionId);
      if (!session) {
        // A row whose summary is no longer stored (pruned, cleared) still
        // gets its session's block.
        session = {
          type: "session",
          summary: {
            id: stamp.sessionId,
            platform,
            startedAt: event.at,
            endedAt: event.at,
            tallies: {},
            rewardCounts: {},
          },
          open: false,
          rewards: [],
          status: [],
        };
        sessionBlocks.set(stamp.sessionId, session);
      }
      block = session;
    } else if (stamp?.sessionId === null) {
      block = outside(event.at);
    } else if (!event.platform) {
      block =
        sessionContaining(event.at)
        ?? (Date.parse(event.at) < earliestStart ? earlier(event.at) : outside(event.at));
    } else {
      block = earlier(event.at);
    }
    (isRewardEvent(event) ? block.rewards : block.status).push(event);
  }

  const latest = (rows: ActivityHistoryRecord[]) =>
    Math.max(...rows.map((row) => Date.parse(row.at)));
  const ordered: Array<{ at: number; block: TimelineBlock }> = [
    ...[...sessionBlocks.values()]
      .filter(
        (block) =>
          block.open
          || block.rewards.length > 0
          || block.status.length > 0
          || Object.keys(block.summary.tallies).length > 0
          || Object.values(block.summary.rewardCounts).some((count) => (count ?? 0) > 0),
      )
      .map((block) => ({
        at: block.summary.endedAt ? Date.parse(block.summary.endedAt) : now,
        block,
      })),
    ...[...outsideBlocks.values(), ...earlierBlocks.values()].map((block) => ({
      at: latest([...block.rewards, ...block.status]),
      block,
    })),
  ];
  ordered.sort((left, right) => right.at - left.at);
  return ordered.map((entry) => entry.block);
}

// The local day a block is listed under: a session under the day it started,
// so its header can show just the times.
function timelineBlockDay(block: TimelineBlock): string {
  return block.type === "session" ? localDay(block.summary.startedAt) : block.day;
}

// The Activity view's day sections, newest day first, each keeping the
// timeline's newest-first block order.
export function groupTimelineByDay(
  blocks: readonly TimelineBlock[],
): Array<{ day: string; blocks: TimelineBlock[] }> {
  const days = new Map<string, TimelineBlock[]>();
  for (const block of blocks) {
    const day = timelineBlockDay(block);
    days.set(day, [...(days.get(day) ?? []), block]);
  }
  return [...days.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([day, dayBlocks]) => ({ day, blocks: dayBlocks }));
}
