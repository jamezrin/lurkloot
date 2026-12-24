import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { heldLoginGroups, heldLogins, noProgressEntries } from "@lurkloot/core/noProgressHold";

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

  // The user leaving a channel is no evidence that it does not pay (#1456).
  it("puts the channels the user left before those that stalled", () => {
    const now = Date.parse("2026-12-01T12:00:00.000Z");
    const entries = [
      ...record.channels,
      { login: "left", until: "2026-12-01T12:10:00.000Z", stalls: 0 },
      { login: "left-long-ago", until: "2026-12-01T11:10:00.000Z", stalls: 0 },
    ];
    expect(heldLoginGroups(entries, now)).toEqual([new Set(["left"]), new Set(["held"])]);
    expect(heldLoginGroups(entries, now, "current")).toEqual([
      new Set(["left"]),
      new Set(["held", "current"]),
    ]);
    // Watched again since, and it stalls now.
    expect(heldLoginGroups(entries, now, "left")).toEqual([new Set(), new Set(["held", "left"])]);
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
