import type { CriticalHealthState } from "./criticalHealth";
import type { ActivityHistoryRecord } from "./events";
import type { EngineSettings, Platform, RewardFilter, SchedulerState } from "./models";
import { isFarmingActive } from "./settings";

export interface FailureReportInput {
  platform: Platform;
  version: string;
  userAgent: string;
  locale: string;
  at: string;
  settings: EngineSettings;
  state: SchedulerState;
  events: readonly ActivityHistoryRecord[];
}

// The report is pasted into a public GitHub issue, so it carries codes, counts
// and timings only — never cookies, tokens, response bodies or anything the user
// would not knowingly publish.
const EVENT_LIMIT = 40;

function section(title: string, body: string): string {
  return `## ${title}\n\n${body}\n`;
}

function bullets(entries: readonly (readonly [string, unknown])[]): string {
  return entries.map(([label, value]) => `- **${label}:** ${value ?? "—"}`).join("\n");
}

function detector(health: CriticalHealthState | undefined): string {
  if (!health) return "_no detector state_";
  return bullets([
    ["status", health.status],
    ["reason", health.reason],
    ["flagged at", health.flaggedAt],
    ["failing time (ms)", health.failingMs],
    ["failing ticks", health.failingTicks],
    ["last observed at", health.lastObservedAt],
    ["last watched minutes", health.lastWatchedMinutes],
    ["managed tab opens in window", health.managedTabOpens.length],
    ["breaker open", health.breakerOpen],
    ["cooldown until", health.cooldownUntil],
    ["page unreachable since", health.unreachablePage?.since],
  ]);
}

function records(health: CriticalHealthState | undefined): string {
  if (!health || health.records.length === 0) return "_none recorded_";
  return health.records
    .map((record) => {
      const code = record.code ? ` ${record.code}` : "";
      const status = record.status === undefined ? "" : ` (${record.status})`;
      const detail = record.detail ? ` — ${record.detail}` : "";
      return `- \`${record.at}\` ${record.platform} ${record.kind}${code}${status}${detail}`;
    })
    .join("\n");
}

// Status and reason codes only, which tell an outage from a block or a sign-out.
function authChange(entry: ActivityHistoryRecord): string {
  if ("legacy" in entry || entry.category === "diagnostic" || entry.code !== "auth_health_changed")
    return "";
  const { from, to, reason } = entry.data;
  return ` — ${from} → ${to}${reason ? ` (${reason})` : ""}`;
}

function recentEvents(entries: readonly ActivityHistoryRecord[]): string {
  if (entries.length === 0) return "_none recorded_";
  return entries
    .slice(-EVENT_LIMIT)
    .map((entry) => {
      const label =
        "legacy" in entry || entry.category === "diagnostic" ? entry.message : entry.code;
      return `- \`${entry.at}\` [${entry.level}] ${label}${authChange(entry)}`;
    })
    .join("\n");
}

// Farming-relevant settings only, all booleans and enums. Channel lists and
// anything free-form are deliberately excluded. tablessMode is here because the
// motivating user report could not be diagnosed without knowing it.
export function farmingSettingsEntries(settings: EngineSettings, platform: Platform) {
  return [
    ["farming active", isFarmingActive(settings)],
    ["tablessMode", settings.tablessMode],
    ["autoClaim", settings.autoClaim],
    ["pauseOnManualWatch", settings.pauseOnManualWatch],
    ["priorityMode", settings.priorityMode],
    ["rewardFilter", rewardFilterSummary(settings.platform[platform].rewardFilter)],
    ["platform enabled", settings.platform[platform].enabled],
    ["campaignMode", settings.platform[platform].campaignMode],
    ["categoryMode", settings.platform[platform].categoryMode],
    ["compatibility profile", settings.compatibility[platform].profile],
    ["criticalFailurePromptEnabled", settings.criticalFailurePromptEnabled],
  ] as const;
}

function rewardFilterSummary(filter: RewardFilter): string {
  return [
    `pinned ${filter.pinnedKinds.join(", ")}`,
    `favourite ${filter.favouriteKinds.join(", ")}`,
    `other ${filter.kinds.join(", ")}`,
    filter.subscriptions,
  ].join(" · ");
}

// Watch and auth health only. Raw channel, account, message and heartbeat context
// objects can carry private or transport data.
export function watchSessionEntries(state: SchedulerState, platform: Platform) {
  const session = state.sessions[platform];
  const auth = state.authHealth[platform];
  return [
    ["status", session.status],
    ["reason code", session.reasonCode],
    ["watch mode", session.watchMode],
    ["tabless fallback", session.tablessFallback],
    ["tabless fallback at", session.tablessFallbackAt],
    ["tabless fallback attempts", session.tablessFallbackAttempts],
    ["last heartbeat ok", session.lastHeartbeatOk],
    ["heartbeat checks", session.heartbeatChecks],
    ["offline checks", session.offlineChecks],
    ["error checks", session.errorChecks],
    ["retry after", session.retryAfter],
    ["auth status", auth.status],
    ["auth reason", auth.reasonCode],
  ] as const;
}

export function buildFailureReport(input: FailureReportInput): string {
  const health = input.state.criticalHealth?.[input.platform];

  return [
    "# Lurkloot critical failure report",
    "",
    section(
      "Environment",
      bullets([
        ["version", input.version],
        ["platform", input.platform],
        ["locale", input.locale],
        ["reported at", input.at],
        ["user agent", input.userAgent],
      ]),
    ),
    section("Detector", detector(health)),
    section("Session", bullets(watchSessionEntries(input.state, input.platform))),
    section("Settings", bullets(farmingSettingsEntries(input.settings, input.platform))),
    section("Failure records", records(health)),
    section("Recent events", recentEvents(input.events)),
  ].join("\n");
}
