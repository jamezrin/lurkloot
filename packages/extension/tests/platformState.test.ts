import { describe, expect, it } from "vitest";
import type { Platform, SchedulerState } from "@lurkloot/shared/models";
import {
  mergePlatformState,
  SCHEDULER_STATE_MERGE,
  schedulerStateEquivalent,
} from "@lurkloot/core/background/platformState";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { mergePlatformStates, pickPlatformState } from "@lurkloot/shared/platformState";

function state(label: string, lastTickAt: string): SchedulerState {
  const session = (platform: Platform) => ({
    platform,
    status: "idle" as const,
    offlineChecks: 0,
    message: `${label}-${platform}`,
  });
  return {
    sessions: {
      twitch: session("twitch"),
      kick: session("kick"),
    },
    authHealth: {
      twitch: { status: "healthy" },
      kick: { status: "healthy" },
    },
    campaigns: {
      twitch: [],
      kick: [],
    },
    managedWatchTabs: {
      twitch: {
        platform: "twitch",
        tabId: label === "source" ? 11 : 10,
        channelUrl: `https://www.twitch.tv/${label}`,
        ownedByExtension: true,
      },
      kick: {
        platform: "kick",
        tabId: label === "source" ? 21 : 20,
        channelUrl: `https://kick.com/${label}`,
        ownedByExtension: true,
      },
    },
    deadlineInfeasibleRewardIds: {
      twitch: [`${label}-twitch`],
      kick: [`${label}-kick`],
    },
    campaignSearchBackoffs: {
      twitch: {
        campaignId: `${label}-twitch`,
        retryAt: "2099-01-01T00:00:00.000Z",
        fingerprint: label,
      },
      kick: {
        campaignId: `${label}-kick`,
        retryAt: "2099-01-01T00:00:00.000Z",
        fingerprint: label,
      },
    },
    installedAt: `${label}-installed`,
    lastTickAt,
  };
}

// A state where every per-platform entry is a distinct marker, so a merge that
// touches the wrong platform (or skips a key) shows up as a wrong marker.
function markedState(label: string): SchedulerState {
  const entries: Record<string, unknown> = {};
  for (const [key, kind] of Object.entries(SCHEDULER_STATE_MERGE)) {
    if (kind === "platform" || kind === "optionalPlatform") {
      entries[key] = { twitch: `${label}-${key}-twitch`, kick: `${label}-${key}-kick` };
    } else if (kind === "global") {
      entries[key] = `${label}-${key}`;
    }
  }
  return entries as unknown as SchedulerState;
}

describe("mergePlatformState", () => {
  it.each(
    Object.entries(SCHEDULER_STATE_MERGE).filter(
      ([, kind]) => kind === "platform" || kind === "optionalPlatform",
    ),
  )("merges %s for the committing platform only", (key) => {
    const destination = markedState("destination");
    const source = markedState("source");
    for (const [platform, other] of [
      ["twitch", "kick"],
      ["kick", "twitch"],
    ] as const) {
      const merged = mergePlatformState(destination, source, platform) as unknown as Record<
        string,
        Record<Platform, unknown>
      >;
      expect(merged[key]?.[platform]).toBe(`source-${key}-${platform}`);
      expect(merged[key]?.[other]).toBe(`destination-${key}-${other}`);
    }
  });

  it("keeps global keys and deletes a committing platform's missing optional entries", () => {
    const destination = markedState("destination");
    const source = markedState("source");
    const optionalKeys = Object.entries(SCHEDULER_STATE_MERGE)
      .filter(([, kind]) => kind === "optionalPlatform")
      .map(([key]) => key);
    const sourceRecord = source as unknown as Record<string, Partial<Record<Platform, unknown>>>;
    for (const key of optionalKeys) delete sourceRecord[key]?.twitch;

    const merged = mergePlatformState(destination, source, "twitch") as unknown as Record<
      string,
      unknown
    >;

    for (const [key, kind] of Object.entries(SCHEDULER_STATE_MERGE)) {
      if (kind === "global") expect(merged[key]).toBe(`destination-${key}`);
    }
    for (const key of optionalKeys) {
      expect(merged[key]).toEqual({ kick: `destination-${key}-kick` });
    }
  });

  it("replaces only the owned platform slice and preserves the newest tick time", () => {
    const destination = state("destination", "2026-07-29T12:00:00.000Z");
    const source = state("source", "2026-07-29T11:00:00.000Z");

    const merged = mergePlatformState(destination, source, "twitch");

    expect(merged.sessions.twitch).toEqual(source.sessions.twitch);
    expect(merged.sessions.kick).toEqual(destination.sessions.kick);
    expect(merged.managedWatchTabs?.twitch).toEqual(source.managedWatchTabs?.twitch);
    expect(merged.managedWatchTabs?.kick).toEqual(destination.managedWatchTabs?.kick);
    expect(merged.deadlineInfeasibleRewardIds?.twitch).toEqual(
      source.deadlineInfeasibleRewardIds?.twitch,
    );
    expect(merged.deadlineInfeasibleRewardIds?.kick).toEqual(
      destination.deadlineInfeasibleRewardIds?.kick,
    );
    expect(merged.campaignSearchBackoffs?.twitch).toEqual(source.campaignSearchBackoffs?.twitch);
    expect(merged.campaignSearchBackoffs?.kick).toEqual(destination.campaignSearchBackoffs?.kick);
    expect(merged.installedAt).toBe(destination.installedAt);
    expect(merged.lastTickAt).toBe("2026-07-29T12:00:00.000Z");
  });

  it("deletes absent optional entries only for the owned platform", () => {
    const destination = state("destination", "2026-07-29T11:00:00.000Z");
    const source = state("source", "2026-07-29T12:00:00.000Z");
    delete source.managedWatchTabs?.twitch;
    delete source.deadlineInfeasibleRewardIds?.twitch;

    const merged = mergePlatformState(destination, source, "twitch");

    expect(merged.managedWatchTabs?.twitch).toBeUndefined();
    expect(merged.managedWatchTabs?.kick).toEqual(destination.managedWatchTabs?.kick);
    expect(merged.deadlineInfeasibleRewardIds?.twitch).toBeUndefined();
    expect(merged.deadlineInfeasibleRewardIds?.kick).toEqual(
      destination.deadlineInfeasibleRewardIds?.kick,
    );
    expect(merged.lastTickAt).toBe("2026-07-29T12:00:00.000Z");
  });
});

describe("schedulerStateEquivalent", () => {
  it("ignores lastTickAt, which every tick restamps regardless of what it decided", () => {
    expect(
      schedulerStateEquivalent(
        state("same", "2026-07-29T12:00:00.000Z"),
        state("same", "2026-07-29T12:30:00.000Z"),
      ),
    ).toBe(true);
  });

  it("reports a difference in any field that is not lastTickAt", () => {
    expect(
      schedulerStateEquivalent(
        state("before", "2026-07-29T12:00:00.000Z"),
        state("after", "2026-07-29T12:00:00.000Z"),
      ),
    ).toBe(false);
  });

  it("treats an explicit undefined as equal to an absent key", () => {
    // The scheduler's disabled branch sets channel/campaignId/rewardId to
    // undefined explicitly, while a state round-tripped through storage simply
    // lacks those keys. Without this the guard would never fire.
    const stored = state("idle", "2026-07-29T12:00:00.000Z");
    const rebuilt = state("idle", "2026-07-29T12:00:00.000Z");
    rebuilt.sessions.twitch = {
      ...rebuilt.sessions.twitch,
      channel: undefined,
      campaignId: undefined,
      rewardId: undefined,
    };
    expect(schedulerStateEquivalent(stored, rebuilt)).toBe(true);
  });

  it("does not treat a present value as equal to an absent key", () => {
    const stored = state("idle", "2026-07-29T12:00:00.000Z");
    const rebuilt = state("idle", "2026-07-29T12:00:00.000Z");
    rebuilt.sessions.twitch = { ...rebuilt.sessions.twitch, campaignId: "campaign-1" };
    expect(schedulerStateEquivalent(stored, rebuilt)).toBe(false);
  });

  it("compares nested arrays by position rather than by reference", () => {
    const left = state("idle", "2026-07-29T12:00:00.000Z");
    const right = state("idle", "2026-07-29T12:00:00.000Z");
    left.campaigns = { twitch: [], kick: [] };
    right.campaigns = { twitch: [], kick: [] };
    expect(schedulerStateEquivalent(left, right)).toBe(true);
    right.deadlineInfeasibleRewardIds = { twitch: ["reward-1"] };
    expect(schedulerStateEquivalent(left, right)).toBe(false);
  });
});

// Every key that is stored per platform, filled for both, plus the shared ones.
function filledState(label = "stored"): SchedulerState {
  const filled: Record<string, unknown> = {};
  for (const key of Object.keys(SCHEDULER_STATE_MERGE)) {
    filled[key] = {
      twitch: { marker: `${label}-${key}-twitch` },
      kick: { marker: `${label}-${key}-kick` },
    };
  }
  filled.twitchExtensions = { nopixel: { marker: `${label}-nopixel` } };
  filled.lastTickAt = "2026-12-13T10:00:00.000Z";
  filled.installedAt = "2026-01-01T00:00:00.000Z";
  return filled as unknown as SchedulerState;
}

const PLATFORM_KEYS = Object.keys(SCHEDULER_STATE_MERGE).filter(
  (key) => !["twitchExtensions", "lastTickAt", "installedAt"].includes(key),
) as (keyof SchedulerState)[];

function entry(state: SchedulerState, key: keyof SchedulerState, platform: Platform): unknown {
  return (state[key] as Partial<Record<Platform, unknown>> | undefined)?.[platform];
}

describe("pickPlatformState", () => {
  it.each(PLATFORM_KEYS)("keeps only the picked platform's %s", (key) => {
    const stored = filledState();
    for (const [platform, other] of [
      ["twitch", "kick"],
      ["kick", "twitch"],
    ] as const) {
      const picked = pickPlatformState(stored, platform, DEFAULT_STATE);
      expect(entry(picked, key, platform)).toEqual(entry(stored, key, platform));
      expect(entry(picked, key, other)).toEqual(entry(DEFAULT_STATE, key, other));
    }
  });

  it("gives the Twitch Extension summaries to Twitch only", () => {
    const stored = filledState();
    expect(pickPlatformState(stored, "twitch", DEFAULT_STATE).twitchExtensions).toEqual(
      stored.twitchExtensions,
    );
    expect(pickPlatformState(stored, "kick", DEFAULT_STATE).twitchExtensions).toBeUndefined();
  });

  it("shares no object with the state, the empty state or another pick", () => {
    const stored = filledState();
    const before = structuredClone(stored);
    const empty = structuredClone(DEFAULT_STATE);
    const first = pickPlatformState(stored, "twitch", empty);
    const second = pickPlatformState(stored, "twitch", empty);

    first.sessions.twitch.status = "watching";
    first.sessions.kick.status = "watching";
    first.campaigns.kick.push({} as SchedulerState["campaigns"]["kick"][number]);

    expect(stored).toEqual(before);
    expect(empty).toEqual(DEFAULT_STATE);
    expect(second.sessions.kick).toEqual(DEFAULT_STATE.sessions.kick);
    expect(second.campaigns.kick).toEqual([]);
  });
});

describe("mergePlatformStates", () => {
  const picks = (stored: SchedulerState) => ({
    twitch: pickPlatformState(stored, "twitch", DEFAULT_STATE),
    kick: pickPlatformState(stored, "kick", DEFAULT_STATE),
  });

  it("gives back the state its two picks came from", () => {
    const stored = filledState();
    expect(mergePlatformStates(picks(stored), DEFAULT_STATE)).toEqual(stored);

    // A state that was never ticked has few of the optional keys.
    const sparse: SchedulerState = { ...structuredClone(DEFAULT_STATE), manualWatch: {} };
    expect(mergePlatformStates(picks(sparse), DEFAULT_STATE)).toEqual(sparse);
  });

  it("takes a platform with no state from the base", () => {
    const base = filledState("base");
    const { twitch } = picks(filledState());
    const merged = mergePlatformStates({ twitch }, base);
    expect(merged.sessions).toEqual({ twitch: twitch.sessions.twitch, kick: base.sessions.kick });
    expect(merged.twitchExtensions).toEqual(twitch.twitchExtensions);
    expect(mergePlatformStates({}, base)).toEqual(base);
  });

  it("takes the later tick time, whichever platform has it", () => {
    const early = { ...DEFAULT_STATE, lastTickAt: "2026-12-13T10:00:00.000Z" };
    const late = { ...DEFAULT_STATE, lastTickAt: "2026-12-13T10:05:00.000Z" };
    for (const states of [
      { twitch: early, kick: late },
      { twitch: late, kick: early },
      { twitch: DEFAULT_STATE, kick: late },
    ]) {
      expect(mergePlatformStates(states, DEFAULT_STATE).lastTickAt).toBe(late.lastTickAt);
    }
  });

  it("shares no object with the states it merged", () => {
    const states = picks(filledState());
    const before = structuredClone(states);
    const merged = mergePlatformStates(states, DEFAULT_STATE);
    merged.sessions.twitch.status = "watching";
    merged.sessions.kick.status = "watching";
    expect(states).toEqual(before);
  });
});
