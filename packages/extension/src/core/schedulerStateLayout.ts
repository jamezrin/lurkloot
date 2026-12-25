import type { SchedulerState } from "@lurkloot/shared/models";
import type { LegacyEventLogEntry } from "@lurkloot/shared/events";
import { isRecord } from "@lurkloot/shared/records";

// How the scheduler state is split over storage.local keys. Pure: storage.ts is
// the only module that reads and writes them.
//
// A steady farm saves six times a minute to change about fifty bytes (an auth
// check, a heartbeat, a viewer count), while the campaigns make the state
// hundreds of kilobytes to megabytes. So each campaign, the kept finished
// campaigns and the reward times have a key of their own, and a save writes only
// the keys whose value changed.
//
// `schedulerState` holds everything else, and `storedLayout`, the authority on
// the rest: a key it does not name is a leftover to ignore, whatever it holds.
// A new SchedulerState field lands in this small document by default, which is
// always correct but costs its size on every save: give one that is large and
// rarely changes its own key in OWN_KEY_FIELDS.
//
// A document that holds `campaigns` is a whole state, from before the split or
// from an older version run since. An older version carries `storedLayout` along
// without knowing it, so `campaigns` decides, not the layout.

export const STATE_KEY = "schedulerState";
const PART_PREFIX = `${STATE_KEY}:`;
const OWN_KEY_FIELDS = [
  "campaignHistory",
  "obtainedRewardTimes",
] as const satisfies readonly (keyof SchedulerState)[];

// Stored values by storage key.
export type StateParts = Record<string, unknown>;
export type StoredSchedulerState = Partial<SchedulerState> & { events?: LegacyEventLogEntry[] };

interface StoredLayout {
  // The campaigns of each platform in list order, by id. A repeated id gets a
  // suffix, so each campaign has a key.
  campaigns: Record<string, string[]>;
  // The OWN_KEY_FIELDS this state has.
  fields: string[];
}

export function isStateKey(key: string): boolean {
  return key === STATE_KEY || key.startsWith(PART_PREFIX);
}

function campaignKey(platform: string, slot: string): string {
  return `${PART_PREFIX}campaign:${platform}:${slot}`;
}

// The values are those of `state`, not copies.
export function splitSchedulerState(state: SchedulerState): StateParts {
  const { campaigns, ...rest } = state;
  const parts: StateParts = {};
  const layout: StoredLayout = { campaigns: {}, fields: [] };
  for (const [platform, list] of Object.entries(campaigns)) {
    const slots = new Set<string>();
    for (const campaign of list) {
      let slot = campaign.id;
      for (let copy = 2; slots.has(slot); copy += 1) slot = `${campaign.id}#${copy}`;
      slots.add(slot);
      parts[campaignKey(platform, slot)] = campaign;
    }
    layout.campaigns[platform] = [...slots];
  }
  for (const field of OWN_KEY_FIELDS) {
    const value = rest[field];
    delete rest[field];
    if (value === undefined) continue;
    layout.fields.push(field);
    parts[PART_PREFIX + field] = value;
  }
  parts[STATE_KEY] = { ...rest, storedLayout: layout };
  return parts;
}

// The state those parts make, sharing their values, or undefined when nothing is
// stored. A part the layout names and storage lacks is left out: the next
// discovery brings a campaign back, and the rest of the state stands. It never
// throws on a layout it does not understand, which would stop every load.
export function joinSchedulerState(parts: StateParts): StoredSchedulerState | undefined {
  const document = parts[STATE_KEY];
  if (!isRecord(document)) return undefined;
  const { storedLayout, ...state } = document;
  if ("campaigns" in document || !isRecord(storedLayout)) return state;
  const layout: Partial<StoredLayout> = storedLayout;
  for (const field of OWN_KEY_FIELDS) {
    if (Array.isArray(layout.fields) && layout.fields.includes(field))
      state[field] = parts[PART_PREFIX + field];
  }
  state.campaigns = Object.fromEntries(
    Object.entries(layout.campaigns ?? {}).map(([platform, slots]) => [
      platform,
      Array.isArray(slots)
        ? slots.flatMap((slot) =>
            typeof slot === "string" ? (parts[campaignKey(platform, slot)] ?? []) : [],
          )
        : [],
    ]),
  );
  return state;
}
