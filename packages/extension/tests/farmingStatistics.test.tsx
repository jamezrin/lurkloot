import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { farmingStatistics, type FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import { ActivityStatistics } from "../../ui/src/activityStatistics";

describe("saved farming statistics", () => {
  const session: FarmingSessionSummary = {
    id: "one",
    platform: "twitch",
    startedAt: "2026-01-01T10:00:00Z",
    tallies: { a: { kind: "channel_points", total: 45, subject: { id: "a" }, breakdown: {} } },
    rewardCounts: { drop: 2, extension_pack: 1 },
  };
  it("counts a running and ended session once each", () => {
    const ended = {
      ...session,
      id: "two",
      startedAt: "2026-01-01T09:00:00Z",
      endedAt: session.startedAt,
    };
    expect(
      farmingStatistics([ended, session, session], Date.parse("2026-01-01T10:30:00Z")),
    ).toEqual({
      sessionCount: 2,
      durationMs: 5400000,
      rewards: 6,
      points: 90,
      pointsPerHour: 60,
    });
    expect(renderToStaticMarkup(<ActivityStatistics sessions={[ended]} />)).toContain(
      "activityStatsCoverage",
    );
  });
  it("has no rate when clocks go backwards", () => {
    expect(farmingStatistics([session], 0).pointsPerHour).toBeUndefined();
  });
});
