import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { I18nContext } from "../../ui/src/context";
import type { CampaignView, TFunction } from "../../ui/src/types";
import { CAMPAIGN_TINTS } from "../../ui/src/constants";
import {
  campaignTint,
  campaignViewFromCampaign,
  reuseUnchangedViews,
} from "../../ui/src/viewModels";

// Count how often each campaign's card renders. Both entry points are wrapped:
// queued rows render through SortableCampaign, the rest through CampaignCard.
const renders = new Map<string, number>();
vi.mock("../../ui/src/drops", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../ui/src/drops")>();
  const count = (id: string) => renders.set(id, (renders.get(id) ?? 0) + 1);
  return {
    ...original,
    CampaignCard: (props: Parameters<typeof original.CampaignCard>[0]) => {
      count(props.campaign.id);
      return original.CampaignCard(props);
    },
    SortableCampaign: (props: Parameters<typeof original.SortableCampaign>[0]) => {
      count(props.campaign.id);
      return original.SortableCampaign(props);
    },
  };
});
const { QueuePanel } = await import("../../ui/src/queue");

const t: TFunction = (key) => key;
// One value for the life of the test, as the popup memoises its own.
const i18n = { t, dir: "ltr" as const, locale: "en" };
const idle: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  renders.clear();
  vi.unstubAllGlobals();
});

function source(id: string): DropCampaign {
  return {
    id,
    platform: "twitch",
    name: id,
    status: "active",
    gameName: id,
    rewards: [
      {
        id: `${id}-r`,
        name: "Reward",
        requiredMinutes: 30,
        requirement: "watch",
        isWatchBased: true,
        watchedMinutes: 5,
        status: "locked",
      },
    ],
  } as DropCampaign;
}

const settings = mergeSettings(undefined);
// A fresh set of view objects, as every snapshot poll produces, ranked as the
// popup ranks them.
function freshViews(ids = ["a", "b", "c"], pins: string[] = []): CampaignView[] {
  const ranked = mergeSettings({
    ...settings,
    platform: {
      ...settings.platform,
      twitch: { ...settings.platform.twitch, campaignPins: pins },
    },
  });
  return rankCampaigns(ids.map(source), ranked).map((campaign) =>
    campaignViewFromCampaign(campaign, idle, false, {
      skipUnfinishableRewards: ranked.skipUnfinishableRewards,
      deadlineSafetyMarginMinutes: ranked.deadlineSafetyMarginMinutes,
      settings: ranked,
    }),
  );
}

function mount(campaigns: CampaignView[]): {
  container: HTMLElement;
  render(next: CampaignView[], pinnedCount?: number): void;
} {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  const handlers = {
    onStrategyChange: () => undefined,
    onUnpinAll: () => undefined,
    onFarmPinnedOnlyChange: () => undefined,
    onUnlinkedCampaignsChange: () => undefined,
    onRefreshCampaign: () => undefined,
    onPinChange: () => undefined,
    campaignMode: "all" as const,
    onCampaignModeChange: () => undefined,
    onTogglePick: () => undefined,
    onToggleExclude: () => undefined,
    onOpenGames: () => undefined,
    onOpenSettings: () => undefined,
  };
  const render = (next: CampaignView[], pinnedCount = 0) =>
    root!.render(
      <I18nContext.Provider value={i18n}>
        {/* A new handlers object on every render, as the popup passes inline arrows. */}
        <QueuePanel
          campaigns={next}
          gameMap={{}}
          refreshing={false}
          strategy="ending_soonest"
          pinnedCount={pinnedCount}
          unlinkedCampaigns="include"
          platform="twitch"
          rewardFilter={defaultRewardFilter("twitch")}
          showSubscriptionChoice={false}
          onRewardFilterChange={() => undefined}
          {...{ ...handlers }}
        />
      </I18nContext.Provider>,
    );
  act(() => {
    root = createRoot(container);
    render(campaigns);
  });
  return { container, render: (next, pinnedCount) => act(() => render(next, pinnedCount)) };
}

describe("campaign tint", () => {
  it("follows the campaign's game, not its place in the list", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const tints = (views: CampaignView[]) =>
      Object.fromEntries(views.map((view) => [view.id, view.tint]));
    const unpinned = tints(freshViews(ids));
    expect(tints(freshViews(ids, ["f", "c"]))).toEqual(unpinned);
    expect(tints(freshViews([...ids].reverse()))).toEqual(unpinned);
    for (const tint of Object.values(unpinned)) expect(CAMPAIGN_TINTS).toContain(tint);
  });

  it("gives a game's campaigns one tint, and spreads games over the palette", () => {
    const campaign = (id: string, gameName: string) => ({ ...source(id), gameName });
    expect(campaignTint(campaign("one", "Spellforge"))).toBe(
      campaignTint(campaign("two", "spellforge ")),
    );
    const games = Array.from({ length: 120 }, (_, index) => campaign(`c${index}`, `Game ${index}`));
    const used = new Map<string, number>();
    for (const game of games) used.set(campaignTint(game), (used.get(campaignTint(game)) ?? 0) + 1);
    expect(used.size).toBe(CAMPAIGN_TINTS.length);
    // Roughly even: no colour takes more than twice its share.
    for (const count of used.values())
      expect(count).toBeLessThan((2 * 120) / CAMPAIGN_TINTS.length);
  });
});

describe("queue rendering", () => {
  it("keeps the previous view object for a campaign whose view did not change", () => {
    const previous = freshViews();
    const next = freshViews();
    next[1] = { ...next[1]!, title: "changed" };

    const shared = reuseUnchangedViews(previous, next);

    expect(shared[0]).toBe(previous[0]);
    expect(shared[1]).toBe(next[1]);
    expect(shared[2]).toBe(previous[2]);
    expect(reuseUnchangedViews(previous, freshViews())).toBe(previous);
  });

  it("re-renders no card when a poll brings the same campaigns", () => {
    const first = freshViews();
    const { render } = mount(first);
    renders.clear();

    render(reuseUnchangedViews(first, freshViews()));

    expect(Object.fromEntries(renders)).toEqual({});
  });

  it("re-renders only the card that was opened", () => {
    const { container } = mount(freshViews());
    renders.clear();

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-campaign-id="b"] button[aria-expanded]')!
        .click(),
    );

    expect([...renders.keys()]).toEqual(["b"]);
  });

  it("re-renders on a pin only the cards whose place or rank changed", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const before = freshViews(ids);
    expect(before.map((view) => view.id)).toEqual(ids);
    const { container, render } = mount(before);
    const ranks = () =>
      Object.fromEntries(
        [...container.querySelectorAll<HTMLElement>("[data-campaign-rank]")].map((row) => [
          row.dataset.campaignId,
          row.dataset.campaignRank,
        ]),
      );
    renders.clear();

    // Pinning d moves it to the top: a, b and c each move down one, and e and
    // f keep their rank, their colours and their view.
    const after = reuseUnchangedViews(before, freshViews(ids, ["d"]));
    expect(after.map((view) => view.id)).toEqual(["d", "a", "b", "c", "e", "f"]);
    expect(after.find((view) => view.id === "e")).toBe(before.find((view) => view.id === "e"));
    render(after, 1);

    expect(ranks()).toEqual({ d: "1", a: "2", b: "3", c: "4", e: "5", f: "6" });
    expect([...renders.keys()].sort()).toEqual(["a", "b", "c", "d"]);
  });
});
