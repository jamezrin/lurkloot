import { MAX_CAMPAIGN_HISTORY, recordCampaignHistory } from "@lurkloot/core/campaignHistory";
import { jsonEquivalent } from "@lurkloot/core/background/platformState";
import { PLATFORMS, type SchedulerState } from "@lurkloot/shared/models";
import type { LegacyEventLogEntry } from "@lurkloot/shared/events";
import { isRecord } from "@lurkloot/shared/records";

// How the scheduler state is split over storage.local keys. Pure: storage.ts is
// the only module that reads and writes them.
//
// A steady farm saves six times a minute to change about fifty bytes (an auth
// check, a heartbeat, a viewer count), while the campaigns and the history make
// the state hundreds of kilobytes to megabytes. So a save writes only the keys
// whose value changed, of these:
//
// - `schedulerState`, the kept document: what nothing can fetch again. It is
//   rewritten a few times a day.
// - `schedulerState:live`: what farming writes all the time, and the list of
//   campaigns, which is the authority on them: a campaign key it does not name
//   is a leftover to ignore, whatever it holds.
// - `schedulerState:campaign:<platform>:<slot>`: one campaign each.
//
// An older version reads only `schedulerState`, so after a rollback it has the
// kept document and nothing else. Hence its rule: whatever is lost for good when
// it is missing belongs there, always current, and nothing stale does. The older
// version finds the rest unset, as on a new install, and fetches it again.
//
// An older version always writes a whole state, `campaigns` included, and the
// kept document never has them. So a document with `campaigns` is a whole state,
// from before the split or from an older version run since, and the other keys
// are leftovers.

export const STATE_KEY = "schedulerState";
// The in-page panel reads this one too, for the managed tabs.
export const LIVE_STATE_KEY = `${STATE_KEY}:live`;
const CAMPAIGN_PREFIX = `${STATE_KEY}:campaign:`;

// Which document holds each field. The map is exhaustive, so a new
// SchedulerState key fails to compile until it is placed:
// - "kept": the safe choice. Every change rewrites the kept document, with the
//   whole history in it.
// - "live": changes all the time, and farming restores it by itself when it is
//   gone. An older version starts without it.
// - "both": kept, and small enough to repeat in the live document, which is all
//   that the in-page panel reads.
const FIELD_HOMES: Record<Exclude<keyof SchedulerState, "campaigns">, "kept" | "live" | "both"> = {
  sessions: "live",
  authHealth: "live",
  criticalHealth: "live",
  manualWatch: "live",
  manualWatchTabs: "live",
  gamification: "live",
  accountProgress: "live",
  watchlistStatus: "live",
  channelPointsBalances: "live",
  campaignSearchBackoffs: "live",
  deadlineInfeasibleRewardIds: "live",
  // Its evidence grows with every tick that credits nothing. Without it a
  // campaign that credits nothing is tried again before it is set aside.
  campaignHolds: "live",
  watchStreakLists: "live",
  secondChannels: "live",
  lastTickAt: "live",
  // Never stored.
  twitchExtensions: "live",
  chatPresence: "live",
  // An older version closes or reuses the tabs it finds here, and would open
  // others beside them if it did not.
  managedWatchTabs: "both",
  managedPageContextTabs: "both",
  problemAlerts: "kept",
  manualClosePause: "kept",
  farmingSessions: "kept",
  removedCampaigns: "kept",
  obtainedRewardTimes: "kept",
  campaignHistory: "kept",
  campaignAccounts: "kept",
  watchStreaks: "kept",
  raidJoins: "kept",
  rewardCodes: "kept",
  installedAt: "kept",
};

// Stored values by storage key.
export type StateParts = Record<string, unknown>;
export type StoredSchedulerState = Partial<SchedulerState> & { events?: LegacyEventLogEntry[] };

export function isStateKey(key: string): boolean {
  return key === STATE_KEY || key === LIVE_STATE_KEY || key.startsWith(CAMPAIGN_PREFIX);
}

function campaignKey(platform: string, slot: string): string {
  return `${CAMPAIGN_PREFIX}${platform}:${slot}`;
}

// Whether the stored document is a whole state (see above).
function holdsWholeState(parts: StateParts): boolean {
  const document = parts[STATE_KEY];
  return isRecord(document) && "campaigns" in document;
}

// The largest state that is split, in characters of JSON: several times that of a
// large account.
const MAX_SPLIT_LENGTH = 4_500_000;

// Whether a state that is stored whole is to stay so, as every version before
// the split stored it. After a rollback the older version writes a whole state
// and never removes the campaign keys, and Chrome gives both together 10 MB: over
// that, it would refuse every save the older version makes.
export function staysWhole(stored: StateParts, state: SchedulerState): boolean {
  return holdsWholeState(stored) && JSON.stringify(state).length > MAX_SPLIT_LENGTH;
}

// The kept document. A campaign the account earned from is lost for good once
// the platform stops listing it, unless some version sees it leave the list. It
// may leave while nothing runs and an older version is what starts next, and
// that one cannot see the campaign keys. So the document's history
// also has, last, the campaigns that would enter it if the lists were emptied,
// as they are on a pause, and an older version takes them out again as the
// platform lists them. `listed` counts them for withoutListed. They are as of
// the last write of the document, which every newly obtained reward causes, and
// never push a kept campaign over the cap.
function keptDocument(
  kept: Record<string, unknown>,
  state: SchedulerState,
): Record<string, unknown> {
  const emptied = { ...state, campaigns: { twitch: [], kick: [] } };
  const recorded = recordCampaignHistory(state, emptied, true).campaignHistory;
  const campaignHistory = { ...state.campaignHistory };
  const listed: Record<string, number> = {};
  for (const platform of PLATFORMS) {
    const history = state.campaignHistory?.[platform] ?? [];
    const own = new Set(history);
    const added = (recorded?.[platform] ?? [])
      .filter((entry) => !own.has(entry))
      .slice(0, Math.max(0, MAX_CAMPAIGN_HISTORY - history.length));
    if (added.length === 0) continue;
    campaignHistory[platform] = [...history, ...added];
    listed[platform] = added.length;
  }
  if (Object.keys(listed).length === 0) return kept;
  return { ...kept, campaignHistory, storedLayout: { listed } };
}

// The fields of a kept document, without the campaigns keptDocument added.
function withoutListed(document: Record<string, unknown>): Record<string, unknown> {
  const { storedLayout, ...kept } = document;
  const listed = isRecord(storedLayout) ? storedLayout.listed : undefined;
  if (!isRecord(listed) || !isRecord(kept.campaignHistory)) return kept;
  const own = Object.entries(kept.campaignHistory).flatMap(([platform, entries]) => {
    if (!Array.isArray(entries)) return [];
    const count = Number(listed[platform] ?? 0);
    const rest = count > 0 ? entries.slice(0, -count) : entries;
    return rest.length > 0 ? [[platform, rest] as const] : [];
  });
  if (own.length > 0) kept.campaignHistory = Object.fromEntries(own);
  else delete kept.campaignHistory;
  return kept;
}

// Whether storing `value` under `key` would change nothing that matters: the
// campaigns keptDocument adds do not count, or the watched campaign's minutes
// would rewrite the document every minute.
export function isSamePart(key: string, stored: unknown, value: unknown): boolean {
  if (key !== STATE_KEY || !isRecord(stored) || !isRecord(value))
    return jsonEquivalent(stored, value);
  return !("campaigns" in stored) && jsonEquivalent(withoutListed(stored), withoutListed(value));
}

// The values are those of `state`, not copies.
export function splitSchedulerState(state: SchedulerState): StateParts {
  const { campaigns, ...fields } = state;
  const kept: Record<string, unknown> = {};
  const live: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(fields)) {
    // A field of a later version, carried along, is kept.
    const home = FIELD_HOMES[field as keyof typeof FIELD_HOMES] ?? "kept";
    if (home !== "live") kept[field] = value;
    if (home !== "kept") live[field] = value;
  }
  const parts: StateParts = {};
  // The campaigns of each platform in list order, by id. A repeated id gets a
  // suffix, so each campaign has a key.
  const campaignSlots: Record<string, string[]> = {};
  for (const [platform, list] of Object.entries(campaigns)) {
    const slots = new Set<string>();
    for (const campaign of list) {
      let slot = campaign.id;
      for (let copy = 2; slots.has(slot); copy += 1) slot = `${campaign.id}#${copy}`;
      slots.add(slot);
      parts[campaignKey(platform, slot)] = campaign;
    }
    campaignSlots[platform] = [...slots];
  }
  parts[LIVE_STATE_KEY] = { ...live, campaignSlots };
  parts[STATE_KEY] = keptDocument(kept, state);
  return parts;
}

// The state those parts make, sharing their values, or undefined when nothing is
// stored. A campaign that is listed and not stored is left out: the next
// discovery brings it back, and the rest of the state stands. It never throws on
// a layout it does not understand, which would stop every load.
export function joinSchedulerState(parts: StateParts): StoredSchedulerState | undefined {
  const document = parts[STATE_KEY];
  if (!isRecord(document)) return undefined;
  if (holdsWholeState(parts)) {
    const { storedLayout: _carriedAlong, ...state } = document;
    return state;
  }
  const stored = parts[LIVE_STATE_KEY];
  const { campaignSlots, ...live } = isRecord(stored) ? stored : {};
  const campaigns = Object.entries(isRecord(campaignSlots) ? campaignSlots : {}).map(
    ([platform, slots]) => [
      platform,
      Array.isArray(slots)
        ? slots.flatMap((slot) =>
            typeof slot === "string" ? (parts[campaignKey(platform, slot)] ?? []) : [],
          )
        : [],
    ],
  );
  return { ...withoutListed(document), ...live, campaigns: Object.fromEntries(campaigns) };
}
