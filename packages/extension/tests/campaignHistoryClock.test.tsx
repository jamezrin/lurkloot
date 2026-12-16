// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { campaignsWithHistory } from "@lurkloot/shared/campaignFilters";
import type { CampaignHistoryEntry, DropCampaign } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { nextCampaignHistoryEnd, useCampaignHistoryClock } from "../../ui/src/campaignHistoryClock";

// A kept campaign that ends while farming is paused moves to Completed with the
// snapshot unchanged, so nothing else re-renders the popup.

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const kept = (id: string, endsAt: string): CampaignHistoryEntry => ({
  campaign: {
    id,
    platform: "twitch",
    name: id,
    status: "active",
    endsAt,
    rewards: [
      {
        id: `${id}-reward`,
        name: "Reward",
        requiredMinutes: 60,
        watchedMinutes: 10,
        status: "in_progress",
      },
    ],
  },
});

describe("useCampaignHistoryClock", () => {
  it("shows a kept campaign in Completed once it ends, with the same history", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-05T12:00:00.000Z") });
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const history = [kept("running", "2026-12-05T13:00:00.000Z")];
    const live: DropCampaign[] = [];
    const renders: string[] = [];
    function List() {
      useCampaignHistoryClock(history);
      const shown = campaignsWithHistory(live, history, undefined, DEFAULT_SETTINGS);
      const ids = shown.map(({ id }) => id).join(",");
      renders.push(ids);
      return <span>{ids}</span>;
    }
    const container = document.getElementById("app")!;
    act(() => {
      root = createRoot(container);
      root.render(<List />);
    });
    expect(container.textContent).toBe("");

    act(() => vi.advanceTimersByTime(59 * 60_000));
    expect(renders).toEqual([""]);
    act(() => vi.advanceTimersByTime(60_000));
    expect(container.textContent).toBe("");
    act(() => vi.advanceTimersByTime(1));
    expect(container.textContent).toBe("running");
    // Nothing left to end, so no timer keeps re-rendering it.
    act(() => vi.advanceTimersByTime(24 * 60 * 60_000));
    expect(renders).toEqual(["", "running"]);
  });

  it("waits for the earliest end still to come", () => {
    const now = Date.parse("2026-12-05T12:00:00.000Z");
    expect(
      nextCampaignHistoryEnd(
        [
          kept("over", "2026-12-01T00:00:00.000Z"),
          kept("later", "2026-12-07T00:00:00.000Z"),
          kept("sooner", "2026-12-06T00:00:00.000Z"),
          { campaign: { ...kept("open", "").campaign, endsAt: undefined } },
        ],
        now,
      ),
    ).toBe(Date.parse("2026-12-06T00:00:00.000Z") + 1);
    expect(nextCampaignHistoryEnd(undefined, now)).toBeUndefined();
  });
});
