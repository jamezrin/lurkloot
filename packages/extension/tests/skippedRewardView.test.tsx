// @vitest-environment happy-dom
// Undo keeps the keyboard's place, which needs real focus.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type {
  DropCampaign,
  DropReward,
  ExtensionSettings,
  PlatformSettings,
  WatchSession,
} from "@lurkloot/shared/models";
import { applySettingsPatch, mergeSettings, type SettingsPatch } from "@lurkloot/shared/settings";
import { campaignStats, campaignTimeline, campaignViewFromCampaign } from "../../ui/src/viewModels";
import { resetCatalogTracking, waitForCatalog } from "./helpers/popupCatalog";

vi.mock("@lurkloot/locales", async (importOriginal) =>
  (await import("./helpers/popupCatalog")).delayedLocales(importOriginal),
);

const ENDS = "2999-01-01T00:00:00.000Z";

const reward = (id: string, patch: Partial<DropReward> = {}): DropReward => ({
  id,
  name: `Reward ${id}`,
  requiredMinutes: 60,
  watchedMinutes: 0,
  status: "locked",
  requirement: "watch",
  isWatchBased: true,
  ...patch,
});
const campaign = (rewards: DropReward[], patch: Partial<DropCampaign> = {}): DropCampaign => ({
  id: "campaign",
  platform: "twitch",
  name: "Campaign",
  status: "active",
  endsAt: ENDS,
  rewards,
  ...patch,
});
const skips = (...rewardIds: string[]) =>
  rewardIds.map((rewardId) => ({ campaignId: "campaign", rewardId }));

describe("a skipped reward on the campaign card", () => {
  const session: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };
  const view = (source: DropCampaign, twitch: Partial<PlatformSettings> = {}) => {
    const settings: ExtensionSettings = applySettingsPatch(mergeSettings(undefined), {
      platform: { twitch },
    });
    return campaignViewFromCampaign(source, session, false, {
      skipUnfinishableRewards: true,
      deadlineSafetyMarginMinutes: 0,
      settings,
    });
  };

  it("leaves the counts, the watch time and the next reward", () => {
    const source = campaign([
      reward("short", { watchedMinutes: 30, status: "in_progress" }),
      reward("long", { requiredMinutes: 600, watchedMinutes: 30, status: "in_progress" }),
    ]);
    expect(campaignStats(view(source))).toMatchObject({ totalRewards: 2 });
    expect(campaignTimeline(view(source))).toMatchObject({ totalMinutes: 600 });

    const skipped = view(source, { skippedRewards: skips("long") });
    expect(campaignStats(skipped)).toMatchObject({
      completed: 0,
      totalRewards: 1,
      remaining: 30,
      nextReward: { id: "short" },
      complete: false,
    });
    expect(campaignTimeline(skipped)).toMatchObject({
      totalMinutes: 60,
      remainingMinutes: 30,
      markers: [{ id: "short" }],
    });
  });

  it("is done once the wanted rewards are earned, and counts one earned anyway", () => {
    const wanted = reward("wanted", { status: "claimed", watchedMinutes: 60 });
    const left = view(campaign([wanted, reward("unwanted")]), {
      skippedRewards: skips("unwanted"),
    });
    expect(campaignStats(left)).toMatchObject({ completed: 1, totalRewards: 1, complete: true });

    const earnedAnyway = view(
      campaign([wanted, reward("unwanted", { status: "claimed", watchedMinutes: 60 })]),
      { skippedRewards: skips("unwanted") },
    );
    expect(earnedAnyway.rewards[1]).toMatchObject({ canSkip: false });
    expect(earnedAnyway.rewards[1]!.skipped).toBeUndefined();
    expect(campaignStats(earnedAnyway)).toMatchObject({ completed: 2, totalRewards: 2 });
  });

  it("still counts while a wanted reward needs it first", () => {
    const source = campaign([
      reward("first"),
      reward("second", { preconditionRewardIds: ["first"], preconditionsMet: false }),
    ]);
    const needed = view(source, { skippedRewards: skips("first") });
    expect(needed.rewards[0]).toMatchObject({ skipped: true, skippedButNeeded: true });
    expect(campaignStats(needed)).toMatchObject({ totalRewards: 2, nextReward: { id: "first" } });
    expect(campaignTimeline(needed)).toMatchObject({ totalMinutes: 120 });
  });

  it.each([
    { watched: 30, remainingMinutes: 90 },
    { watched: 60, remainingMinutes: 60 },
  ])(
    "keeps the $watched min of a skipped reward that a counted one sits after",
    ({ watched, remainingMinutes }) => {
      const source = campaign([
        reward("a", { watchedMinutes: watched, status: "in_progress" }),
        reward("b", {
          benefits: [{ type: "badge" }],
          preconditionRewardIds: ["a"],
          preconditionsMet: false,
        }),
      ]);
      const rewardFilter = { kinds: ["item"], subscriptions: "include" } as never;
      const skipped = view(source, { rewardFilter, skippedRewards: skips("a") });
      expect(skipped.rewards[0]).toMatchObject({ skipped: true, skippedButNeeded: false });
      expect(campaignTimeline(skipped)).toMatchObject({
        totalMinutes: 120,
        remainingMinutes,
        markers: [{ id: "b" }],
      });
    },
  );

  it("counts them all again when every reward is skipped", () => {
    const all = view(campaign([reward("a"), reward("b")]), { skippedRewards: skips("a", "b") });
    expect(campaignStats(all)).toMatchObject({ totalRewards: 2, complete: false });
  });

  it("offers Skip only where it changes something", () => {
    const [ready, badge, open] = view(
      campaign([
        reward("ready", { status: "claimable", watchedMinutes: 60 }),
        reward("badge", { benefits: [{ type: "badge" }] }),
        reward("open"),
      ]),
      { rewardFilter: { kinds: ["item"], subscriptions: "include" } as never },
    ).rewards;
    expect([ready, badge, open].map((tile) => tile!.canSkip)).toEqual([false, false, true]);
    const over = view(campaign([reward("open")], { status: "expired" }), {
      skippedRewards: skips("open"),
    });
    expect(over.rewards[0]).toMatchObject({ canSkip: false, skipped: true });
  });
});

describe("skipping in the popup", () => {
  let root: Root | undefined;
  afterEach(() => {
    resetCatalogTracking();
    if (root) act(() => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  const settle = () =>
    act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

  async function openPopup(campaigns: DropCampaign[], twitch: Partial<PlatformSettings> = {}) {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const demo = createDemoPopupAdapter();
    const initial = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
    let settings = applySettingsPatch(initial.settings, {
      completedByRewardFilter: false,
      platform: { twitch: { campaignPins: [], categoryMode: "all", ...twitch } },
    });
    const saves: Array<Extract<RuntimeMessage, { type: "saveSettings" }>> = [];
    const adapter: PopupAdapter = {
      ...demo,
      send: async <T,>(message: RuntimeMessage): Promise<T> => {
        const reply = await demo.send<RuntimeSnapshot | undefined>(message);
        if (message.type === "saveSettings") {
          saves.push(message);
          settings = applySettingsPatch(settings, message.settingsPatch as SettingsPatch);
        }
        if (!reply || !("settings" in reply)) return reply as T;
        const state = {
          ...reply.state,
          campaigns: { ...reply.state.campaigns, twitch: campaigns },
        };
        return { ...reply, settings, state } as T;
      },
    };
    const container = document.getElementById("app")!;
    await act(async () => {
      root = createRoot(container);
      root.render(<Popup adapter={adapter} />);
    });
    await waitForCatalog();
    const find = (selector: string) => {
      const found = container.querySelector<HTMLButtonElement>(selector);
      if (!found) throw new Error(`No ${selector}`);
      return found;
    };
    const open = () => {
      const toggle = find('article button[aria-label="Campaign"]');
      if (toggle.getAttribute("aria-expanded") !== "true") act(() => toggle.click());
    };
    return { container, find, open, saves, skipped: () => settings.platform.twitch.skippedRewards };
  }

  it("skips one reward and undoes it with the same button", async () => {
    const { container, find, open, saves, skipped } = await openPopup([
      campaign([reward("a"), reward("b")]),
    ]);
    open();
    const button = find('[data-reward-skip][aria-label="Skip Reward a"]');
    expect(button.textContent).toBe("Skip");
    button.focus();
    act(() => button.click());
    await settle();

    expect(saves.at(-1)).toMatchObject({
      settingsPatch: {
        platform: {
          twitch: { skippedRewards: [{ campaignId: "campaign", rewardId: "a", endsAt: ENDS }] },
        },
      },
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch"],
    });
    expect(container.querySelector("[data-reward-skipped]")?.textContent).toBe("Skipped");
    const undo = find('[aria-label="Undo skipping Reward a"]');
    expect(undo).toBe(button);
    expect(document.activeElement).toBe(undo);
    // Neither earned nor missed.
    expect(container.querySelector('[data-ui="earned"], [data-reward-missed]')).toBeNull();

    act(() => undo.click());
    await settle();
    expect(skipped()).toEqual([]);
    expect(container.querySelector("[data-reward-skipped]")).toBeNull();
  });

  it("keeps both skips when two rewards are skipped before either is saved", async () => {
    const { find, open, skipped } = await openPopup([
      campaign([reward("a"), reward("b"), reward("c")]),
    ]);
    open();
    act(() => {
      find('[aria-label="Skip Reward a"]').click();
      find('[aria-label="Skip Reward b"]').click();
    });
    await settle();
    expect(skipped()?.map(({ rewardId }) => rewardId)).toEqual(["a", "b"]);
  });

  it("says why the campaign left the Queue, and puts it back with one button", async () => {
    const other = campaign([reward("z")], { id: "other", name: "Other" });
    const { container, find, skipped } = await openPopup(
      [campaign([reward("a"), reward("b")]), other],
      { skippedRewards: [...skips("a", "b"), { campaignId: "other", rewardId: "gone" }] },
    );
    act(() => find('[data-queue-disclosure="skipped"]').click());
    const group = () => container.querySelector('[data-queue-group="skipped"]');
    expect(
      group()?.querySelector("[data-farming-rejection-indicator]")?.getAttribute("aria-label"),
    ).toBe("Only rewards you skipped are left.");
    const fix = group()!.querySelector<HTMLButtonElement>("[data-queue-fix]")!;
    expect(fix.textContent).toBe("Undo skips");
    act(() => fix.click());
    await settle();
    expect(skipped()).toEqual([{ campaignId: "other", rewardId: "gone" }]);
    expect(group()).toBeNull();
  });

  it("only says a reward was skipped once its campaign is over", async () => {
    const { container, find } = await openPopup(
      [
        campaign([reward("a"), reward("b", { preconditionRewardIds: ["a"] })], {
          status: "expired",
          endsAt: "2020-01-01T00:00:00.000Z",
        }),
      ],
      { skippedRewards: skips("a") },
    );
    act(() => find('button[data-view="completed"]').click());
    await settle();
    act(() => find('[data-completed-tab="expired"]').click());
    act(() => find('article button[aria-label="Campaign"]').click());
    expect(container.querySelector("[data-reward-skipped]")?.textContent).toBe("Skipped");
    expect(container.querySelectorAll("[data-reward-missed]")).toHaveLength(1);
    expect(container.querySelector("[data-reward-skip], [data-reward-skip-needed]")).toBeNull();
  });

  it("does not warn that a skipped reward runs out of time", async () => {
    const { container, open } = await openPopup(
      [
        campaign([
          reward("a", { availableUntil: new Date(Date.now() + 60_000).toISOString() }),
          reward("b"),
        ]),
      ],
      { skippedRewards: [] },
    );
    open();
    const tile = () => container.querySelector('[data-ui="reward"]')?.textContent;
    expect(tile()).toContain("Insufficient time remaining");
    act(() => container.querySelector<HTMLButtonElement>("[data-reward-skip]")!.click());
    await settle();
    expect(container.querySelector("[data-reward-skipped]")).not.toBeNull();
    expect(tile()).not.toContain("Insufficient time remaining");
  });

  it("says a skipped reward is still farmed when another one needs it", async () => {
    const { container, open } = await openPopup(
      [
        campaign([
          reward("a"),
          reward("b", { preconditionRewardIds: ["a"], preconditionsMet: false }),
        ]),
      ],
      { skippedRewards: skips("a") },
    );
    open();
    expect(container.querySelector("[data-reward-skip-needed]")?.textContent).toBe(
      "Still farmed: another reward needs it first",
    );
  });
});
