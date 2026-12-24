import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import {
  CHANNEL_SWITCH_LIMIT,
  CHANNEL_SWITCH_WINDOW_MS,
  channelSwitchLimited,
  heldLogins,
  noProgressEntries,
} from "@lurkloot/core/noProgressHold";
import { TAB_CHURN_LIMIT, TAB_CHURN_WINDOW_MS } from "@lurkloot/core/criticalHealth";

const record = {
  campaignId: "campaign",
  rewardId: "reward",
  channels: [
    { login: "held", until: "2026-12-01T12:30:00.000Z", stalls: 1 },
    { login: "expired", until: "2026-12-01T11:30:00.000Z", stalls: 2 },
  ],
};

describe("no-progress hold", () => {
  it("reads entries only for the reward the record is scoped to", () => {
    expect(noProgressEntries(record, { campaignId: "campaign", rewardId: "reward" })).toHaveLength(
      2,
    );
    expect(noProgressEntries(record, { campaignId: "campaign", rewardId: "other" })).toEqual([]);
    expect(noProgressEntries(record, { campaignId: "other", rewardId: "reward" })).toEqual([]);
    expect(noProgressEntries(undefined, { campaignId: "campaign", rewardId: "reward" })).toEqual(
      [],
    );
  });

  it("treats a malformed stored record as empty", () => {
    const malformed = { ...record, channels: "held" } as unknown as typeof record;
    expect(noProgressEntries(malformed, malformed)).toEqual([]);
  });

  it("holds only the entries that have not expired", () => {
    expect(heldLogins(record.channels, Date.parse("2026-12-01T12:00:00.000Z"))).toEqual(["held"]);
    expect(heldLogins(record.channels, Date.parse("2026-12-01T12:30:00.000Z"))).toEqual([]);
  });

  it("limits how often the user can switch one reward's channel (#1456)", () => {
    const now = Date.parse("2026-12-01T12:00:00.000Z");
    const switched = (count: number, at: number) => ({
      ...record,
      channels: Array.from({ length: count }, (_, index) => ({
        login: `channel-${index}`,
        until: "2026-12-01T12:30:00.000Z",
        stalls: 0,
        switchedAt: new Date(at).toISOString(),
      })),
    });
    expect(channelSwitchLimited(undefined, record, now)).toBe(false);
    // Stalls are not switches.
    expect(channelSwitchLimited(record, record, now)).toBe(false);
    expect(channelSwitchLimited(switched(CHANNEL_SWITCH_LIMIT - 1, now), record, now)).toBe(false);
    const full = switched(CHANNEL_SWITCH_LIMIT, now);
    expect(channelSwitchLimited(full, record, now)).toBe(true);
    expect(channelSwitchLimited(full, { ...record, rewardId: "other" }, now)).toBe(false);
    expect(channelSwitchLimited(full, record, now + CHANNEL_SWITCH_WINDOW_MS)).toBe(false);
  });

  // Every switch can open a tab, so pressing the button as often as it allows
  // must not read as a tab that keeps reopening.
  it("keeps the switch limit below the tab churn limit", () => {
    expect(CHANNEL_SWITCH_LIMIT).toBeLessThan(TAB_CHURN_LIMIT);
    expect(CHANNEL_SWITCH_WINDOW_MS).toBeGreaterThanOrEqual(TAB_CHURN_WINDOW_MS);
  });

  // The scheduler owns the record (docs/architecture.md, "no-progress hold").
  // Discovery and anything else may read it, through noProgressHold.ts, but a
  // second writer would let two modules disagree about who is held.
  it("is written only by the scheduler", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const packages = resolve(here, "../..");
    const sources = ["core/src", "cli/src", "extension/src", "extension/entrypoints", "shared/src"];
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) return files(full);
        return /\.tsx?$/.test(full) ? [full] : [];
      });
    const write = /noProgressChannels\s*(?:=(?!=)|:(?!\s*\{))/;
    // Names the record in its table of shapes to check, and writes nothing.
    const checker = "cli/src/oldState.ts";
    const writers = sources
      .flatMap((source) => files(join(packages, source)))
      .filter((file) => write.test(readFileSync(file, "utf8")))
      .map((file) => relative(packages, file))
      .filter((file) => file !== checker);
    expect(writers).toEqual(["core/src/core/scheduler.ts"]);
  });
});
