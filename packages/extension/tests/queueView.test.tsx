// @vitest-environment happy-dom
// The card's Exclude menu is a Base UI menu, which needs real mouse and
// keyboard events; linkedom has none.
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DropCampaign,
  DropReward,
  ExtensionSettings,
  RewardFilter,
  WatchSession,
} from "@lurkloot/shared/models";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import { mergeSettings } from "@lurkloot/shared/settings";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { COLLAPSED_SETTINGS_SECTIONS_KEY } from "@lurkloot/shared/preferences";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { NOT_IN_QUEUE_FOLD_ID, QueuePanel } from "../../ui/src/queue";
import { CompletedPanel } from "../../ui/src/completed";
import {
  campaignViewFromCampaign,
  queueRankRules,
  showsSubscriptionChoice,
} from "../../ui/src/viewModels";
import { formatClockTime, formatDateTime } from "../../ui/src/format";
import type { CampaignView, TFunction } from "../../ui/src/types";

const t: TFunction = (key, substitutions) => {
  const value = Array.isArray(substitutions) ? substitutions.join(", ") : substitutions;
  return value === undefined ? key : `${key}:${value}`;
};

const idleSession: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function campaign(id: string, patch: Partial<DropCampaign> = {}): DropCampaign {
  return {
    id,
    platform: "twitch",
    name: id,
    status: "active",
    gameName: id,
    rewards: [
      {
        id: `${id}-reward`,
        name: `${id} reward`,
        requiredMinutes: 30,
        requirement: "watch",
        isWatchBased: true,
        watchedMinutes: 0,
        status: "locked",
      },
    ],
    ...patch,
  } as DropCampaign;
}

// As the popup builds them: in rank order, each with the rule that placed it.
function views(sources: DropCampaign[], settings: ExtensionSettings): CampaignView[] {
  const now = Date.now();
  const ranked = rankCampaigns(sources, settings, now);
  const rules = queueRankRules(ranked, settings, now);
  return ranked.map((source) =>
    campaignViewFromCampaign(
      source,
      idleSession,
      settings.platform.twitch.excludedCampaignIds.includes(source.id),
      {
        skipUnfinishableRewards: settings.skipUnfinishableRewards,
        deadlineSafetyMarginMinutes: settings.deadlineSafetyMarginMinutes,
        now,
        rankRules: rules,
        settings,
      },
    ),
  );
}

function mount(node: React.ReactElement): {
  container: HTMLElement;
  window: Window & typeof globalThis;
} {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  act(() => {
    root = createRoot(container);
    root.render(
      <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>{node}</I18nContext.Provider>,
    );
  });
  return { container, window: window as unknown as Window & typeof globalThis };
}

function queue(
  campaigns: CampaignView[],
  settings: ExtensionSettings,
  overrides: Partial<React.ComponentProps<typeof QueuePanel>> = {},
) {
  return mount(queuePanel(campaigns, settings, overrides));
}

// Renders the queue again into the mounted root, so the cards keep their state.
function rerenderQueue(campaigns: CampaignView[], settings: ExtensionSettings): void {
  act(() => {
    root!.render(
      <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
        {queuePanel(campaigns, settings)}
      </I18nContext.Provider>,
    );
  });
}

function queuePanel(
  campaigns: CampaignView[],
  settings: ExtensionSettings,
  overrides: Partial<React.ComponentProps<typeof QueuePanel>> = {},
): React.ReactElement {
  return (
    <QueuePanel
      campaigns={campaigns}
      gameMap={{}}
      refreshing={false}
      strategy={settings.priorityMode}
      pinnedCount={settings.platform.twitch.campaignPins.length}
      unlinkedCampaigns={settings.platform.twitch.unlinkedCampaigns}
      platform="twitch"
      rewardFilter={settings.platform.twitch.rewardFilter}
      showSubscriptionChoice
      onRewardFilterChange={() => undefined}
      onStrategyChange={() => undefined}
      onUnpinAll={() => undefined}
      onUnlinkedCampaignsChange={() => undefined}
      onRefreshCampaign={() => undefined}
      onPinChange={() => undefined}
      campaignMode={settings.platform.twitch.campaignMode}
      onCampaignModeChange={() => undefined}
      onTogglePick={() => undefined}
      onToggleExclude={() => undefined}
      onOpenGames={() => undefined}
      onOpenSettings={() => undefined}
      {...overrides}
    />
  );
}

const groups = (container: Element): string[] =>
  [...container.querySelectorAll("[data-queue-group]")].map(
    (node) => node.getAttribute("data-queue-group") ?? "",
  );

function expand(container: Element, group: string): void {
  const disclosure = container.querySelector<HTMLButtonElement>(
    `[data-queue-disclosure="${group}"]`,
  );
  if (!disclosure) throw new Error(`Missing disclosure: ${group}`);
  if (disclosure.getAttribute("aria-expanded") !== "true") act(() => disclosure.click());
}

function openCard(container: Element, id: string): Element {
  const card = container.querySelector(`[data-campaign-id="${id}"]`);
  const toggle = card?.querySelector<HTMLButtonElement>(
    `button[aria-expanded][aria-label="${id}"]`,
  );
  if (!card || !toggle) throw new Error(`Missing card: ${id}`);
  if (toggle.getAttribute("aria-expanded") !== "true") act(() => toggle.click());
  return card;
}

const rows = (container: Element, group: string): string[] =>
  [...container.querySelectorAll(`[data-queue-group="${group}"] [data-campaign-id]`)].map(
    (node) => node.getAttribute("data-campaign-id") ?? "",
  );

describe("queue view", () => {
  it("labels one group per ranking tier, and only the populated ones", () => {
    const settings = mergeSettings({
      platform: {
        twitch: {
          campaignPins: ["pinned"],
          favouriteCategories: [{ id: "starred", name: "starred" }],
        },
      },
    } as never);
    const { container } = queue(
      views([campaign("pinned"), campaign("starred"), campaign("ordinary")], settings),
      settings,
    );

    expect(groups(container)).toEqual(["pinned", "favourite", "strategy"]);
    expect(rows(container, "pinned")).toEqual(["pinned"]);
    expect(rows(container, "favourite")).toEqual(["starred"]);
    expect(rows(container, "strategy")).toEqual(["ordinary"]);
  });

  it("drops a tier's divider when nothing is in it", () => {
    const settings = mergeSettings(undefined);
    const { container } = queue(views([campaign("one"), campaign("two")], settings), settings);

    expect(groups(container)).toEqual(["strategy"]);
  });

  it("numbers the rows with the rank the scheduler uses", () => {
    const settings = mergeSettings({ platform: { twitch: { campaignPins: ["second"] } } } as never);
    const { container } = queue(views([campaign("first"), campaign("second")], settings), settings);

    const ranks = [...container.querySelectorAll("[data-campaign-rank]")].map((node) => [
      node.getAttribute("data-campaign-id"),
      node.getAttribute("data-campaign-rank"),
    ]);
    expect(ranks).toEqual([
      ["second", "1"],
      ["first", "2"],
    ]);
  });

  it("groups skipped campaigns under the queue with their reason", () => {
    const settings = mergeSettings({
      platform: { twitch: { excludedCampaignIds: ["hidden"] } },
    } as never);
    const { container } = queue(
      views([campaign("farmed"), campaign("hidden")], settings),
      settings,
    );

    expect(groups(container)).toContain("skipped");
    expand(container, "skipped");
    expect(rows(container, "skipped")).toEqual(["hidden"]);
    expect(container.querySelector('[data-queue-group="skipped"]')?.textContent).toContain(
      "campaignRejectionExcluded",
    );
  });

  it("offers the one-click fix a skipped campaign needs", () => {
    const settings = mergeSettings({
      platform: { twitch: { excludedCampaignIds: ["hidden"] } },
    } as never);
    const onToggleExclude = vi.fn();
    const { container } = queue(views([campaign("hidden")], settings), settings, {
      onToggleExclude,
    });

    expand(container, "skipped");
    const fix = container.querySelector<HTMLButtonElement>(
      '[data-campaign-id="hidden"] [data-queue-fix]',
    );
    expect(fix).not.toBeNull();
    act(() => fix!.click());
    expect(onToggleExclude).toHaveBeenCalledWith("hidden");
  });

  it("keeps upcoming campaigns in their own group", () => {
    const settings = mergeSettings(undefined);
    const upcoming = campaign("later", { status: "upcoming" });
    const { container } = queue(views([campaign("now"), upcoming], settings), settings);

    expand(container, "upcoming");
    expect(rows(container, "upcoming")).toEqual(["later"]);
    expect(rows(container, "strategy")).toEqual(["now"]);
  });

  describe("Not in the queue fold", () => {
    const settings = mergeSettings({
      platform: { twitch: { excludedCampaignIds: ["hidden"] } },
    } as never);
    const outside = () =>
      views(
        [campaign("now"), campaign("hidden"), campaign("later", { status: "upcoming" })],
        settings,
      );
    const fold = (container: Element) =>
      container.querySelector<HTMLButtonElement>("[data-queue-fold]")!;

    function withStore(stored: Record<string, boolean>) {
      const adapter = {
        getStorage: vi.fn(async () => ({ [COLLAPSED_SETTINGS_SECTIONS_KEY]: stored })),
        patchStorage: vi.fn(async () => undefined),
      };
      const wrap = (node: React.ReactElement) => (
        <PopupRuntimeContext.Provider value={{ adapter: adapter as never, preview: false }}>
          {node}
        </PopupRuntimeContext.Provider>
      );
      return { adapter, wrap };
    }

    it("folds the groups outside the queue under their divider, which counts them", () => {
      const { container } = queue(outside(), settings);

      expect(fold(container).getAttribute("aria-expanded")).toBe("true");
      expect(fold(container).textContent).toContain("2");
      expect(groups(container)).toEqual(expect.arrayContaining(["skipped", "upcoming"]));

      act(() => fold(container).click());
      expect(fold(container).getAttribute("aria-expanded")).toBe("false");
      expect(groups(container)).not.toContain("skipped");
      expect(groups(container)).not.toContain("upcoming");
      expect(rows(container, "strategy")).toEqual(["now"]);

      act(() => fold(container).click());
      expect(groups(container)).toEqual(expect.arrayContaining(["skipped", "upcoming"]));
    });

    it("has no fold when every campaign is in the queue", () => {
      const { container } = queue(views([campaign("now")], mergeSettings(undefined)), settings);
      expect(container.querySelector("[data-queue-fold]")).toBeNull();
    });

    it("keeps the fold the way the user left it", async () => {
      const { adapter, wrap } = withStore({ [NOT_IN_QUEUE_FOLD_ID]: true });
      const { container } = mount(wrap(queuePanel(outside(), settings)));
      await act(async () => undefined);

      expect(adapter.getStorage).toHaveBeenCalledWith(COLLAPSED_SETTINGS_SECTIONS_KEY);
      expect(fold(container).getAttribute("aria-expanded")).toBe("false");
      expect(groups(container)).not.toContain("skipped");

      act(() => fold(container).click());
      expect(adapter.patchStorage).toHaveBeenCalledWith(COLLAPSED_SETTINGS_SECTIONS_KEY, {
        [NOT_IN_QUEUE_FOLD_ID]: false,
      });
      expect(groups(container)).toContain("skipped");
    });

    it("unfolds for a link to a campaign inside it, without changing what is stored", async () => {
      const { adapter, wrap } = withStore({ [NOT_IN_QUEUE_FOLD_ID]: true });
      const { container } = mount(wrap(queuePanel(outside(), settings)));
      await act(async () => undefined);
      expect(groups(container)).not.toContain("skipped");

      act(() => {
        root!.render(
          <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
            {wrap(queuePanel(outside(), settings, { focus: { id: "hidden", seq: 1 } }))}
          </I18nContext.Provider>,
        );
      });
      expect(fold(container).getAttribute("aria-expanded")).toBe("true");
      expect(rows(container, "skipped")).toEqual(["hidden"]);
      expect(adapter.patchStorage).not.toHaveBeenCalled();
    });
  });

  it("skips a campaign with no reward the filter allows, with a fix that farms every reward", () => {
    const settings = mergeSettings({
      platform: { twitch: { rewardFilter: { kinds: ["badge"], subscriptions: "include" } } },
    } as never);
    const badge = campaign("badge", {
      rewards: [
        {
          id: "badge-reward",
          name: "Badge",
          benefits: [{ id: "b", type: "badge" }],
          requiredMinutes: 30,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    });
    const onRewardFilterChange = vi.fn();
    const { container } = queue(views([campaign("drop"), badge], settings), settings, {
      onRewardFilterChange,
    });

    expect(rows(container, "strategy")).toEqual(["badge"]);
    expand(container, "skipped");
    expect(rows(container, "skipped")).toEqual(["drop"]);
    const fix = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-campaign-id="drop"] button'),
    ].find((button) => button.textContent === "queueFixFarmAll");
    expect(fix).toBeDefined();
    act(() => fix!.click());
    expect(onRewardFilterChange).toHaveBeenCalledWith(defaultRewardFilter("twitch"));
  });

  const subBadge = (id: string, platform: "twitch" | "kick" = "twitch") =>
    campaign(id, {
      platform,
      rewards: [
        {
          id: `${id}-reward`,
          name: "Sub badge",
          benefits: [{ id: "b", type: "badge" }],
          requiredSubs: 1,
          requiredMinutes: 0,
          requirement: "subscription",
          isWatchBased: false,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    } as Partial<DropCampaign>);
  const badgeOnly = (id: string) =>
    campaign(id, {
      rewards: [
        {
          id: `${id}-reward`,
          name: "Badge",
          benefits: [{ id: "b", type: "badge" }],
          requiredMinutes: 30,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    });
  const farmAllOffered = (container: Element, id: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(`[data-campaign-id="${id}"] button`)].some(
      (button) => button.textContent === "queueFixFarmAll",
    );

  it("says which part of the reward filter skipped a campaign", () => {
    const settings = mergeSettings({
      platform: { twitch: { rewardFilter: { kinds: ["badge"], subscriptions: "skip" } } },
    } as never);
    const { container } = queue(
      views([campaign("item-only"), subBadge("sub-badge")], settings),
      settings,
    );

    expand(container, "skipped");
    const reason = (id: string) => openCard(container, id).textContent ?? "";
    expect(reason("item-only")).toContain("campaignRejectionRewardKind:rewardKindBadge");
    expect(reason("sub-badge")).toContain("campaignRejectionSubscriptionSkipped");
    expect(farmAllOffered(container, "item-only")).toBe(true);
    expect(farmAllOffered(container, "sub-badge")).toBe(true);
  });

  it("explains a Kick campaign skipped by a leftover only", () => {
    const settings = mergeSettings({
      platform: { kick: { rewardFilter: { kinds: ["item"], subscriptions: "only" } } },
    } as never);
    const { container } = queue(views([campaign("k", { platform: "kick" })], settings), settings, {
      platform: "kick",
      rewardFilter: settings.platform.kick.rewardFilter,
    });

    expand(container, "skipped");
    expect(openCard(container, "k").textContent).toContain("campaignRejectionSubscriptionOnly");
  });

  it("counts the campaigns the reward filter skipped on the Skipped divider", () => {
    const settings = mergeSettings({
      platform: {
        twitch: {
          excludedCampaignIds: ["hidden"],
          rewardFilter: { kinds: ["badge"], subscriptions: "include" },
        },
      },
    } as never);
    const { container } = queue(
      views([badgeOnly("keep"), campaign("a"), campaign("b"), campaign("hidden")], settings),
      settings,
    );
    const hint = (c: Element) =>
      c.querySelector('[data-queue-disclosure="skipped"] [data-queue-disclosure-hint]')
        ?.textContent;
    expect(hint(container)).toBe("queueSkippedByFilter:2");

    const plain = mergeSettings({
      platform: { twitch: { excludedCampaignIds: ["hidden"] } },
    } as never);
    act(() => root?.unmount());
    root = undefined;
    const unfiltered = queue(views([campaign("hidden")], plain), plain);
    expect(
      unfiltered.container.querySelector('[data-queue-disclosure="skipped"]')?.textContent,
    ).not.toContain("queueSkippedByFilter");
  });

  // The menu is portalled out of the panel, so its parts are looked up on the
  // document.
  const settle = (action: () => void) =>
    act(async () => {
      action();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const openFilter = (container: Element) =>
    settle(() => container.querySelector<HTMLButtonElement>("[data-reward-filter]")!.click());

  // Holds the filter the way the popup does: each change is saved and comes
  // back as the new prop.
  function FilterHarness({
    sources,
    initial,
    onRewardFilterChange,
  }: {
    sources: DropCampaign[];
    initial: RewardFilter;
    onRewardFilterChange(filter: RewardFilter): void;
  }): React.ReactElement {
    const [filter, setFilter] = React.useState(initial);
    const settings = mergeSettings({ platform: { twitch: { rewardFilter: filter } } } as never);
    return (
      <QueuePanel
        campaigns={views(sources, settings)}
        gameMap={{}}
        refreshing={false}
        strategy={settings.priorityMode}
        pinnedCount={0}
        unlinkedCampaigns="include"
        platform="twitch"
        rewardFilter={filter}
        showSubscriptionChoice={showsSubscriptionChoice(sources, filter)}
        onRewardFilterChange={(next) => {
          onRewardFilterChange(next);
          setFilter(next);
        }}
        onStrategyChange={() => undefined}
        onUnpinAll={() => undefined}
        onUnlinkedCampaignsChange={() => undefined}
        onRefreshCampaign={() => undefined}
        onPinChange={() => undefined}
        campaignMode="all"
        onCampaignModeChange={() => undefined}
        onTogglePick={() => undefined}
        onToggleExclude={() => undefined}
        onOpenGames={() => undefined}
        onOpenSettings={() => undefined}
      />
    );
  }

  it("opens the reward filter from the toolbar and saves both questions", async () => {
    const subscription = campaign("sub", {
      rewards: [
        {
          id: "sub-reward",
          name: "Sub reward",
          requiredSubs: 1,
          requiredMinutes: 0,
          requirement: "subscription",
          isWatchBased: false,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    } as Partial<DropCampaign>);
    const onRewardFilterChange = vi.fn();
    const { container } = mount(
      <FilterHarness
        sources={[campaign("drop"), subscription]}
        initial={defaultRewardFilter("twitch")}
        onRewardFilterChange={onRewardFilterChange}
      />,
    );

    const trigger = container.querySelector<HTMLButtonElement>("[data-reward-filter]")!;
    expect(trigger.textContent).toBe("rewardFilterTitle");
    expect(trigger.getAttribute("aria-label")).toBe("rewardFilterTitle");
    expect(trigger.hasAttribute("data-narrowed")).toBe(false);
    await openFilter(container);

    await settle(() =>
      document
        .querySelector<HTMLElement>('[data-reward-group="other"][data-reward-kind="item"]')!
        .click(),
    );
    expect(onRewardFilterChange).toHaveBeenLastCalledWith({
      kinds: ["badge", "emote"],
      subscriptions: "include",
      pinnedKinds: ["item", "badge", "emote"],
      favouriteKinds: ["item", "badge", "emote"],
    });

    await settle(() =>
      document.querySelector<HTMLElement>('[data-subscription-option="skip"]')!.click(),
    );
    expect(onRewardFilterChange).toHaveBeenLastCalledWith({
      kinds: ["badge", "emote"],
      subscriptions: "skip",
      pinnedKinds: ["item", "badge", "emote"],
      favouriteKinds: ["item", "badge", "emote"],
    });
    expect(trigger.hasAttribute("data-narrowed")).toBe(true);
    expect(trigger.getAttribute("aria-label")).toBe("rewardFilterTitleCustomized");

    // Reset appears once narrowed, and restores every reward.
    await settle(() => document.querySelector<HTMLElement>("[data-reward-filter-reset]")!.click());
    expect(onRewardFilterChange).toHaveBeenLastCalledWith(defaultRewardFilter("twitch"));
  });

  it("closes the reward filter on Escape", async () => {
    const { container } = mount(
      <FilterHarness
        sources={[campaign("drop")]}
        initial={defaultRewardFilter("twitch")}
        onRewardFilterChange={() => undefined}
      />,
    );
    const trigger = container.querySelector<HTMLButtonElement>("[data-reward-filter]")!;
    await openFilter(container);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    await settle(() =>
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows the subscription choice on a platform without subscription rewards only while it is narrowed", async () => {
    const kick = [campaign("k", { platform: "kick" })];
    const kickQueue = (filter: RewardFilter) => {
      const settings = mergeSettings({ platform: { kick: { rewardFilter: filter } } } as never);
      return queue(views(kick, settings), settings, {
        platform: "kick",
        rewardFilter: filter,
        showSubscriptionChoice: showsSubscriptionChoice(kick, filter),
      });
    };

    const plain = kickQueue({
      kinds: ["item"],
      subscriptions: "include",
      pinnedKinds: ["item"],
      favouriteKinds: ["item"],
    });
    await openFilter(plain.container);
    // Kick's one kind still gets its row of groups (#932).
    expect(document.querySelectorAll('[role="checkbox"][data-reward-kind="item"]')).toHaveLength(3);
    expect(document.querySelector("[data-subscription-mode]")).toBeNull();
    act(() => root?.unmount());
    root = undefined;

    const narrowed = kickQueue({
      kinds: ["item"],
      subscriptions: "only",
      pinnedKinds: ["item"],
      favouriteKinds: ["item"],
    });
    await openFilter(narrowed.container);
    expect(document.querySelectorAll("[data-subscription-mode]")).toHaveLength(1);
  });

  it("farms a skipped unlinked campaign last from its fix", () => {
    const settings = mergeSettings({
      platform: { twitch: { unlinkedCampaigns: "skip" } },
    } as never);
    const unlinked = campaign("unlinked", { accountLinked: false } as Partial<DropCampaign>);
    const onUnlinkedCampaignsChange = vi.fn();
    const { container } = queue(views([campaign("drop"), unlinked], settings), settings, {
      onUnlinkedCampaignsChange,
    });

    expand(container, "skipped");
    const fix = container.querySelector<HTMLButtonElement>(
      '[data-campaign-id="unlinked"] [data-queue-fix]',
    );
    expect(fix?.textContent).toBe("queueFixFarmLast");
    act(() => fix!.click());
    expect(onUnlinkedCampaignsChange).toHaveBeenCalledWith("last");
  });

  it("lists a campaign only an outside action can unblock under Action required, apart from Skipped (#677)", () => {
    const settings = mergeSettings({
      platform: { twitch: { excludedCampaignIds: ["excluded"] } },
    } as never);
    const subscriptionReward = {
      id: "sub",
      name: "Sub badge",
      requiredMinutes: 0,
      requirement: "subscription" as const,
      requiredSubs: 1,
      watchedMinutes: 0,
      status: "locked" as const,
    };
    const { container } = queue(
      views(
        [campaign("excluded"), campaign("needs-sub", { rewards: [subscriptionReward] })],
        settings,
      ),
      settings,
    );

    expand(container, "skipped");
    expand(container, "action-required");
    expect(rows(container, "skipped")).toEqual(["excluded"]);
    expect(rows(container, "action-required")).toEqual(["needs-sub"]);
  });

  it("says what will still block a skipped campaign once its fix is applied (#677)", () => {
    const settings = mergeSettings({
      platform: { twitch: { excludedCampaignIds: ["both"] } },
    } as never);
    const subscriptionReward = {
      id: "sub",
      name: "Sub badge",
      requiredMinutes: 0,
      requirement: "subscription" as const,
      requiredSubs: 1,
      watchedMinutes: 0,
      status: "locked" as const,
    };
    const { container } = queue(
      views([campaign("both", { rewards: [subscriptionReward] })], settings),
      settings,
    );

    // Excluded by the user's own choice, so it stays in Skipped, and says the
    // subscription is what comes after including it.
    expand(container, "skipped");
    const card = openCard(container, "both");
    expect(card.querySelector("[data-campaign-next-blocker]")?.textContent).toContain(
      "campaignRejectionThen",
    );
  });

  it("clears every pin from one control", () => {
    const settings = mergeSettings({
      platform: { twitch: { campaignPins: ["one", "two"] } },
    } as never);
    const onUnpinAll = vi.fn();
    const { container } = queue(views([campaign("one"), campaign("two")], settings), settings, {
      onUnpinAll,
    });

    const unpin = container.querySelector<HTMLButtonElement>("[data-queue-unpin-all]");
    expect(unpin?.textContent).toContain("2");
    act(() => unpin!.click());
    expect(onUnpinAll).toHaveBeenCalledOnce();
  });

  it("hides the unpin control when nothing is pinned", () => {
    const settings = mergeSettings(undefined);
    const { container } = queue(views([campaign("one")], settings), settings);

    expect(container.querySelector("[data-queue-unpin-all]")).toBeNull();
  });

  it("names the live strategy the unpinned rows follow", () => {
    const settings = mergeSettings({ priorityMode: "lowest_availability" } as never);
    const onStrategyChange = vi.fn();
    const { container } = queue(views([campaign("one")], settings), settings, { onStrategyChange });

    const strategy = container.querySelector<HTMLButtonElement>("[data-queue-strategy]");
    expect(strategy?.dataset.value).toBe("lowest_availability");
  });

  it("lists a campaign's reward types after its watch time, marking the one the order ranked it by", () => {
    const settings = mergeSettings({
      platform: { twitch: { rewardFilter: { kindOrder: ["badge", "emote", "item"] } } },
    } as never);
    const badge = campaign("badge", {
      rewards: [
        {
          id: "loot-reward-2",
          name: "loot reward 2",
          benefits: [{ id: "loot-2", name: "loot 2", type: "item" }],
          requiredMinutes: 60,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 0,
          status: "locked",
        },
        {
          id: "loot-reward",
          name: "loot reward",
          benefits: [{ id: "loot", name: "loot", type: "item" }],
          requiredMinutes: 30,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 0,
          status: "locked",
        },
        {
          id: "badge-reward",
          name: "badge reward",
          benefits: [{ id: "badge", name: "badge", type: "badge" }],
          requiredMinutes: 30,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    });
    const { container } = queue(views([campaign("loot"), badge], settings), settings);

    expect(rows(container, "strategy")).toEqual(["badge", "loot"]);
    const card = openCard(container, "badge");
    // Its badge put it above the item-only campaign: the reason says so, and
    // the Reward types fact marks which type it was.
    expect(card.textContent).toContain("campaignFactWhyRankrankReasonRewardType");
    expect(card.textContent).not.toContain("rankReasonEnding");
    expect(
      [...card.querySelectorAll("[data-campaign-reward-kind-prioritized]")].map((mark) =>
        mark.closest("[data-campaign-reward-kind]")?.getAttribute("data-campaign-reward-kind"),
      ),
    ).toEqual(["badge"]);
    // Nothing below it of another type: the strategy placed it.
    expect(openCard(container, "loot").textContent).toContain(
      "campaignFactWhyRankrankReasonEnding",
    );
    // The last of the top row, after the watch time.
    const columns = [...card.querySelectorAll("[data-campaign-times] > div")];
    expect(columns.at(-2)?.textContent).toMatch(/^campaignFactWatchTime/);
    // One type per line, in the reward type order: one badge reward is a
    // "Badge", two item rewards are "In-game items".
    const [label, value] = [...(columns.at(-1)?.children ?? [])];
    expect(label?.textContent).toBe("campaignFactRewardTypes");
    expect(
      [...(value?.querySelectorAll(":scope > span > span") ?? [])].map((line) => line.textContent),
    ).toEqual(["rewardKindBadgeOne", "rewardKindItem"]);
  });

  // A reward earned once a day (#1118) goes ahead of the reward type order and
  // the strategy while today's can be earned, so that is the reason it shows.
  it("names today's reward as the reason when a once-a-day reward put it first", () => {
    const settings = mergeSettings({
      platform: { twitch: { rewardFilter: { kindOrder: ["badge", "emote", "item"] } } },
    } as never);
    const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const reward = (id: string, type: "badge" | "item", patch: Partial<DropReward> = {}) =>
      ({
        id: `${id}-reward`,
        name: `${id} reward`,
        benefits: [{ id, name: id, type }],
        requiredMinutes: 15,
        requirement: "watch",
        isWatchBased: true,
        watchedMinutes: 0,
        status: "locked",
        ...patch,
      }) as DropReward;
    const daily = campaign("daily", {
      endsAt: inHours(15 * 24),
      rewards: [reward("daily", "badge", { repeat: { grantCount: 0, times: 3 } })],
    });
    const soon = campaign("soon", { endsAt: inHours(2), rewards: [reward("soon", "badge")] });
    const loot = campaign("loot", { endsAt: inHours(1), rewards: [reward("loot", "item")] });
    const { container } = queue(views([loot, soon, daily], settings), settings);

    expect(rows(container, "strategy")).toEqual(["daily", "soon", "loot"]);
    expect(openCard(container, "daily").textContent).toContain(
      "campaignFactWhyRankrankReasonRepeatWindow",
    );
    // Below the daily one, the badge still goes ahead of the item that ends sooner.
    expect(openCard(container, "soon").textContent).toContain(
      "campaignFactWhyRankrankReasonRewardType",
    );
    expect(openCard(container, "loot").textContent).toContain(
      "campaignFactWhyRankrankReasonEnding",
    );
  });

  it("names the end date under Low availability first when the channel counts are equal", () => {
    const settings = mergeSettings({ priorityMode: "lowest_availability" } as never);
    const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const scarce = campaign("scarce", { endsAt: inHours(9), allowedChannels: ["one"] });
    const sooner = campaign("sooner", { endsAt: inHours(2), allowedChannels: ["two", "three"] });
    const later = campaign("later", { endsAt: inHours(5), allowedChannels: ["four", "five"] });
    const { container } = queue(views([later, sooner, scarce], settings), settings);

    expect(rows(container, "strategy")).toEqual(["scarce", "sooner", "later"]);
    expect(openCard(container, "scarce").textContent).toContain(
      "campaignFactWhyRankrankReasonAvailability",
    );
    // As many channels as the one below it: the end date placed it.
    expect(openCard(container, "sooner").textContent).toContain(
      "campaignFactWhyRankrankReasonEnding",
    );
  });

  it("says waiting for today's daily rewards would leave too little time when that placed it", () => {
    // Low availability first, as reported on the PR: two channels against the
    // daily's one, so the channel count is not why it went first.
    const settings = mergeSettings({
      priorityMode: "lowest_availability",
      platform: { twitch: { endingBeforeDailyRewards: true } },
    } as never);
    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const badge = (id: string, requiredMinutes: number, patch: Partial<DropReward> = {}) =>
      ({
        id: `${id}-reward`,
        name: `${id} reward`,
        benefits: [{ id, name: id, type: "badge" }],
        requiredMinutes,
        requirement: "watch",
        isWatchBased: true,
        watchedMinutes: 0,
        status: "locked",
        ...patch,
      }) as DropReward;
    const daily = campaign("daily", {
      endsAt: inMinutes(7 * 24 * 60),
      allowedChannels: ["only"],
      rewards: [badge("daily", 60, { repeat: { grantCount: 0, times: 3 } })],
    });
    // 76 minutes left; after the daily's hour, 16 are short of 15 + the margin.
    const ending = campaign("ending", {
      endsAt: inMinutes(76),
      allowedChannels: ["first", "second"],
      rewards: [badge("ending", 15)],
    });
    const { container } = queue(views([daily, ending], settings), settings);

    expect(rows(container, "strategy")).toEqual(["ending", "daily"]);
    expect(openCard(container, "ending").textContent).toContain(
      "campaignFactWhyRankrankReasonEndingBeforeDaily",
    );
  });

  it("keeps the strategy's reason when the campaigns below share its reward type", () => {
    const settings = mergeSettings({
      platform: { twitch: { rewardFilter: { kindOrder: ["badge", "emote", "item"] } } },
    } as never);
    const { container } = queue(views([campaign("first"), campaign("second")], settings), settings);
    const card = openCard(container, rows(container, "strategy")[0]!);
    expect(card.textContent).toContain("campaignFactWhyRankrankReasonEnding");
    // Still marks the type the order ranks it by.
    expect(
      card.querySelector(
        '[data-campaign-reward-kind="item"] [data-campaign-reward-kind-prioritized]',
      ),
    ).not.toBeNull();
  });

  it("marks no type without a reward type order, or on a pinned campaign", () => {
    const ordered = mergeSettings({
      platform: {
        twitch: {
          rewardFilter: { kindOrder: ["badge", "emote", "item"] },
          campaignPins: ["pinned"],
        },
      },
    } as never);
    const pinned = queue(views([campaign("pinned"), campaign("free")], ordered), ordered);
    expect(
      openCard(pinned.container, "pinned").querySelector("[data-campaign-reward-kind-prioritized]"),
    ).toBeNull();
    act(() => root?.unmount());

    const settings = mergeSettings(undefined);
    const { container } = queue(views([campaign("one")], settings), settings);
    expect(
      openCard(container, "one").querySelector("[data-campaign-reward-kind-prioritized]"),
    ).toBeNull();
  });

  it("names a single reward type, and a single reward of it, in the singular", () => {
    const settings = mergeSettings(undefined);
    const { container } = queue(views([campaign("one")], settings), settings);

    const text = openCard(container, "one").textContent ?? "";
    expect(text).toContain("campaignFactRewardTyperewardKindItemOne");
    expect(text).not.toContain("campaignFactRewardTypes");
  });

  it("lists unlinked campaigns in their own group after the strategy when farmed last", () => {
    const settings = mergeSettings({
      platform: { twitch: { campaignPins: ["pinned-unlinked"], unlinkedCampaigns: "last" } },
    } as never);
    const unlinked = (id: string) =>
      campaign(id, { accountLinked: false } as Partial<DropCampaign>);
    const { container } = queue(
      views([unlinked("unlinked"), campaign("linked"), unlinked("pinned-unlinked")], settings),
      settings,
    );

    expect(rows(container, "pinned")).toEqual(["pinned-unlinked"]);
    expect(rows(container, "strategy")).toEqual(["linked"]);
    expect(rows(container, "unlinked")).toEqual(["unlinked"]);
    const unlinkedGroup = container.querySelector('[data-queue-group="unlinked"]')!;
    expect(unlinkedGroup.textContent).toContain("queueGroupUnlinked");
    expect(openCard(container, "unlinked").textContent).toContain(
      "rankReasonUnlinked · rankReasonEnding",
    );
    // The picker stays on "Then by", which still has rows.
    expect(
      container.querySelector('[data-queue-group="strategy"] [data-queue-strategy]'),
    ).not.toBeNull();
    expect(unlinkedGroup.querySelector("[data-queue-strategy]")).toBeNull();
  });

  it("moves the strategy picker to the unlinked group when no linked campaign is queued", () => {
    const settings = mergeSettings({
      platform: { twitch: { unlinkedCampaigns: "last" } },
    } as never);
    const { container } = queue(
      views([campaign("unlinked", { accountLinked: false } as Partial<DropCampaign>)], settings),
      settings,
    );

    expect(container.querySelector('[data-queue-group="strategy"]')).toBeNull();
    expect(
      container.querySelector('[data-queue-group="unlinked"] [data-queue-strategy]'),
    ).not.toBeNull();
  });
});

function search(container: Element, value: string): void {
  const input = container.querySelector<HTMLInputElement>("input[type='search']")!;
  input.value = value;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  const props = propsKey
    ? (
        input as unknown as Record<string, { onChange?(event: { target: HTMLInputElement }): void }>
      )[propsKey]
    : undefined;
  act(() => props?.onChange?.({ target: input }));
}

describe("campaign status pill", () => {
  const status = (container: Element, id: string) =>
    container.querySelector(`[data-campaign-id="${id}"] [data-campaign-status]`)?.textContent
    ?? null;

  it("shows the time left only when the campaign has an end", () => {
    const settings = mergeSettings(undefined);
    const inTwoDays = new Date(Date.now() + 50 * 3_600_000).toISOString();
    const { container } = queue(
      views([campaign("dated", { endsAt: inTwoDays }), campaign("undated")], settings),
      settings,
    );

    expect(status(container, "dated")).toMatch(/^endsIn:2d/);
    // No end date is not "later left": the row simply carries no deadline.
    expect(status(container, "undated")).toBeNull();
    expect(container.querySelector('[data-campaign-id="undated"]')?.textContent).not.toContain(
      "later",
    );
  });

  it("says a campaign has ended once its end has passed, before it is marked expired", () => {
    const settings = mergeSettings(undefined);
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const passed = campaignViewFromCampaign(
      campaign("passed", { endsAt: anHourAgo }),
      idleSession,
      false,
    );
    const { container } = queue([{ ...passed, section: "queue", lifecycle: undefined }], settings);

    expect(status(container, "passed")).toBe("ended");
  });

  it("shows the watching left next to the end, and marks what the end cuts off", () => {
    const settings = mergeSettings(undefined);
    const inAnHour = new Date(Date.now() + 60 * 60_000 + 30_000).toISOString();
    const rewards = [
      {
        id: "short",
        name: "short",
        requiredMinutes: 30,
        requirement: "watch" as const,
        isWatchBased: true,
        watchedMinutes: 30,
        status: "claimed" as const,
      },
      {
        id: "long",
        name: "long",
        requiredMinutes: 180,
        requirement: "watch" as const,
        isWatchBased: true,
        watchedMinutes: 30,
        status: "in_progress" as const,
      },
    ];
    const tight = campaignViewFromCampaign(
      campaign("tight", { endsAt: inAnHour, rewards }),
      idleSession,
      false,
    );
    const roomy = campaignViewFromCampaign(
      campaign("roomy", { endsAt: new Date(Date.now() + 50 * 3_600_000).toISOString(), rewards }),
      idleSession,
      false,
    );
    const { container } = queue(
      [
        { ...tight, section: "queue" },
        { ...roomy, section: "queue" },
      ],
      settings,
    );
    const row = (id: string) => container.querySelector(`[data-campaign-id="${id}"]`)!;

    // 150 of 180 minutes still to watch, whatever the end.
    expect(row("tight").querySelector("[data-campaign-watch-left]")?.textContent).toBe(
      "watchToGo:2h 30m",
    );
    expect(row("roomy").querySelector("[data-campaign-watch-left]")?.textContent).toBe(
      "watchToGo:2h 30m",
    );
    // An hour left reaches minute 90 of 180: the long reward is cut off.
    const cut = row("tight").querySelector<HTMLElement>("[data-campaign-out-of-time]");
    expect(cut?.style.insetInlineStart).toMatch(/^50\./);
    expect(row("tight").querySelector('[data-reward-marker="out-of-time"]')).not.toBeNull();
    expect(row("roomy").querySelector("[data-campaign-out-of-time]")).toBeNull();
  });

  it("labels an expired campaign found by search as expired, with nothing to act on", () => {
    const settings = mergeSettings(undefined);
    const { container } = queue(
      views([campaign("live"), campaign("gone", { status: "expired" })], settings),
      settings,
    );

    search(container, "gone");
    const row = container.querySelector('[data-campaign-id="gone"]')!;
    expect(status(container, "gone")).toBe("expiredPill");
    expect(row.querySelector("[data-queue-pin]")).toBeNull();
    expect(row.querySelector("button[aria-label^='Set rank']")).toBeNull();
  });
});

describe("campaign card actions", () => {
  it("opens and closes a campaign from its chevron, which says what it does", () => {
    const settings = mergeSettings(undefined);
    const { container } = queue(views([campaign("one")], settings), settings);
    const toggle = () =>
      container.querySelector('[data-campaign-id="one"] button[aria-expanded][aria-label="one"]');
    const chevron = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-campaign-id="one"] [data-campaign-chevron]',
      )!;

    expect(chevron().getAttribute("title")).toBe("campaignShowDetails");
    act(() => chevron().click());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(chevron().getAttribute("title")).toBe("campaignHideDetails");
    act(() => chevron().click());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("lets only the pins be dragged or given a rank", () => {
    const settings = mergeSettings({ platform: { twitch: { campaignPins: ["pinned"] } } } as never);
    const { container } = queue(
      views([campaign("pinned"), campaign("ordinary")], settings),
      settings,
    );
    const row = (id: string) => container.querySelector(`[data-campaign-id="${id}"]`)!;

    // The pins are one sortable list; everything below orders itself.
    expect(row("pinned").querySelector('[aria-label^="reorderItem"]')).not.toBeNull();
    expect(row("pinned").querySelector('button[aria-label^="Set rank of"]')).not.toBeNull();
    expect(row("ordinary").querySelector('[aria-label^="reorderItem"]')).toBeNull();
    expect(row("ordinary").querySelector('button[aria-label^="Set rank of"]')).toBeNull();
    expect(row("ordinary").getAttribute("data-campaign-rank")).toBe("2");
  });

  it("places a searched pin by its real rank while the reward filter skips other pins", () => {
    const settings = mergeSettings({
      platform: {
        twitch: {
          campaignPins: ["badge", "d1", "d2"],
          rewardFilter: { kinds: ["item"], subscriptions: "skip" },
        },
      },
    } as never);
    const badge = campaign("badge", {
      rewards: [
        {
          id: "sub",
          name: "Sub badge",
          requiredMinutes: 0,
          requirement: "subscription",
          requiredSubs: 1,
          watchedMinutes: 0,
          status: "locked",
        },
      ],
    });
    const onPinChange = vi.fn();
    const { container } = queue(
      views([badge, campaign("d1"), campaign("d2")], settings),
      settings,
      { onPinChange },
    );
    search(container, "d2");

    const rank = container.querySelector<HTMLButtonElement>(
      '[data-campaign-id="d2"] button[aria-label="Set rank of d2"]',
    )!;
    // Its real place among all three pins, not its place among the two shown.
    expect(rank.textContent).toBe("3");
    act(() => rank.click());
    const input = container.querySelector<HTMLInputElement>('[data-campaign-id="d2"] input')!;
    const props = (element: Element) =>
      (
        element as unknown as Record<
          string,
          {
            onChange?(event: { target: HTMLInputElement; currentTarget: HTMLInputElement }): void;
            onBlur?(): void;
          }
        >
      )[Object.keys(element).find((key) => key.startsWith("__reactProps$"))!]!;
    act(() => {
      input.value = "1";
      props(input).onChange?.({ target: input, currentTarget: input });
    });
    act(() => props(input).onBlur?.());

    expect(onPinChange).toHaveBeenCalledWith("d2", 0);
  });

  it("keeps a skipped campaign's fix when search finds it", () => {
    // While only pins farm (#932), an unpinned campaign is skipped and its fix
    // is pinning it; search used to show it with no way to do that.
    const settings = mergeSettings({
      platform: {
        twitch: {
          campaignPins: ["pinned"],
          rewardFilter: { kinds: [], favouriteKinds: [], pinnedKinds: ["item"] },
        },
      },
    } as never);
    const { container } = queue(views([campaign("pinned"), campaign("loose")], settings), settings);

    search(container, "loose");

    expect(container.querySelector('[data-campaign-id="loose"] [data-queue-fix]')).not.toBeNull();
  });

  it("pins a queued campaign from its own row", () => {
    const settings = mergeSettings({ platform: { twitch: { campaignPins: ["pinned"] } } } as never);
    const onPinChange = vi.fn();
    const { container } = queue(
      views([campaign("pinned"), campaign("ordinary")], settings),
      settings,
      { onPinChange },
    );

    const pin = container.querySelector<HTMLButtonElement>(
      '[data-campaign-id="ordinary"] [data-queue-pin]',
    );
    expect(pin?.getAttribute("aria-pressed")).toBe("false");
    act(() => pin!.click());
    // A new pin goes after the existing ones, so pinning never reorders them.
    expect(onPinChange).toHaveBeenCalledWith("ordinary", 1);
  });

  it("says which layer of the ranking placed each row", () => {
    const settings = mergeSettings({
      platform: {
        twitch: {
          campaignPins: ["pinned"],
          favouriteCategories: [{ id: "starred", name: "Starred" }],
        },
      },
    } as never);
    const { container } = queue(
      views([campaign("pinned"), campaign("starred"), campaign("ordinary")], settings),
      settings,
    );

    expect(openCard(container, "pinned").textContent).toContain("rankReasonPinned:1");
    expect(openCard(container, "starred").textContent).toContain("rankReasonFavourite:starred, 1");
    expect(openCard(container, "ordinary").textContent).toContain("rankReasonEnding");
  });

  it("asks whether Exclude means this campaign or its whole game", async () => {
    const settings = mergeSettings(undefined);
    const onToggleExclude = vi.fn();
    const onToggleBlockedCategory = vi.fn();
    const { container } = queue(
      views([campaign("rust", { categoryId: "263490", gameName: "Rust" })], settings),
      settings,
      { onToggleExclude, onToggleBlockedCategory },
    );
    // The menu is portalled out of the card, so it is looked up on the document.
    const menu = () => document.querySelector("[data-campaign-exclude-menu]");
    const choices = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemcheckbox]")];
    const settle = (action: () => void) =>
      act(async () => {
        action();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    const card = openCard(container, "rust");
    const exclude = card.querySelector<HTMLButtonElement>("[data-campaign-exclude]")!;
    expect(exclude.getAttribute("aria-haspopup")).toBe("menu");
    expect(menu()).toBeNull();

    await settle(() => exclude.click());
    expect(choices().map((choice) => choice.textContent)).toEqual([
      expect.stringContaining("campaignExcludeThis"),
      expect.stringContaining("campaignExcludeCategory:Rust"),
    ]);

    await settle(() => choices()[0]!.click());
    expect(onToggleExclude).toHaveBeenCalledWith("rust");
    // Choosing closes the menu rather than leaving a stale choice open.
    expect(exclude.getAttribute("aria-expanded")).toBe("false");

    await settle(() => exclude.click());
    await settle(() => choices()[1]!.click());
    expect(onToggleBlockedCategory).toHaveBeenCalledWith({ id: "263490", name: "Rust" });
  });

  it("falls back to a plain Exclude toggle when there is no game to block", () => {
    const settings = mergeSettings(undefined);
    const onToggleExclude = vi.fn();
    const uncategorized = campaign("event", { gameName: undefined, categoryId: undefined });
    const { container } = queue(views([uncategorized], settings), settings, {
      onToggleExclude,
      onToggleBlockedCategory: vi.fn(),
    });

    const exclude = openCard(container, "event").querySelector<HTMLButtonElement>(
      "[data-campaign-exclude]",
    )!;
    expect(exclude.getAttribute("aria-haspopup")).toBeNull();
    act(() => exclude.click());
    expect(onToggleExclude).toHaveBeenCalledWith("event");
  });

  it("stars the campaign's game from the card", () => {
    const settings = mergeSettings(undefined);
    const onToggleFavouriteCategory = vi.fn();
    const { container } = queue(
      views([campaign("rust", { categoryId: "263490", gameName: "Rust" })], settings),
      settings,
      { onToggleFavouriteCategory },
    );

    const favourite = [
      ...openCard(container, "rust").querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.includes("campaignFavourite:Rust"));
    expect(favourite?.getAttribute("aria-pressed")).toBe("false");
    act(() => favourite!.click());
    expect(onToggleFavouriteCategory).toHaveBeenCalledWith({ id: "263490", name: "Rust" });
  });
});

describe("completed view", () => {
  function completed(
    campaigns: CampaignView[],
    overrides: Partial<React.ComponentProps<typeof CompletedPanel>> = {},
  ) {
    return mount(
      <CompletedPanel
        campaigns={campaigns}
        gameMap={{}}
        refreshing={false}
        onRefreshCampaign={() => undefined}
        {...overrides}
      />,
    );
  }

  const finishedCampaign = campaign("done", {
    rewards: [
      {
        id: "done-reward",
        name: "Done reward",
        requiredMinutes: 30,
        requirement: "watch",
        isWatchBased: true,
        watchedMinutes: 30,
        status: "claimed",
      },
    ],
  });
  const expiredCampaign = campaign("gone", { status: "expired" });

  it("separates finished campaigns from expired ones", () => {
    const settings = mergeSettings(undefined);
    const { container } = completed(views([finishedCampaign, expiredCampaign], settings));

    expect(rows(container, "finished")).toEqual(["done"]);
    expect(container.querySelector('[data-queue-group="expired"]')).toBeNull();

    const expiredTab = container.querySelector<HTMLButtonElement>('[data-completed-tab="expired"]');
    act(() => expiredTab!.click());
    expect(rows(container, "expired")).toEqual(["gone"]);
  });

  it("shows one terminal state per row, with no rank, drag handle or progress", () => {
    const settings = mergeSettings(undefined);
    const { container } = completed(views([finishedCampaign], settings));

    const row = container.querySelector('[data-campaign-id="done"]')!;
    expect(row.textContent).toContain("finished");
    expect(row.textContent).not.toContain("later");
    expect(row.querySelector("[data-campaign-rank]")).toBeNull();
    expect(row.querySelector("button[aria-label^='reorderItem']")).toBeNull();
    expect(row.querySelector("[data-farming-rejection-indicator]")).toBeNull();
  });
  it("marks the rewards an expired campaign never earned", () => {
    const settings = mergeSettings(undefined);
    const partlyEarned = campaign("gone", {
      status: "expired",
      rewards: [
        {
          id: "got",
          name: "Got",
          requiredMinutes: 30,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 30,
          status: "claimed",
        },
        {
          id: "lost",
          name: "Lost",
          requiredMinutes: 60,
          requirement: "watch",
          isWatchBased: true,
          watchedMinutes: 10,
          status: "locked",
        },
      ],
    } as never);
    const { container } = completed(views([partlyEarned], settings));
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-completed-tab="expired"]')!.click(),
    );

    const card = openCard(container, "gone");
    const missed = [...card.querySelectorAll("[data-reward-missed]")].map((tile) =>
      tile.querySelector("[title]")?.getAttribute("title"),
    );
    expect(missed).toEqual(["Lost"]);
    // An ended campaign offers nothing to change about its farming.
    expect(card.querySelector("[data-campaign-exclude]")).toBeNull();
  });
});

describe("campaign boundaries", () => {
  const card = (container: Element, id: string) =>
    container.querySelector(`[data-campaign-id="${id}"]`)!;
  // Each column of the expanded card's times group, as its lines of text.
  const times = (element: Element): string[][] =>
    [...element.querySelectorAll("[data-campaign-times] > div")].map((column) =>
      [...column.children].map((line) => line.textContent ?? ""),
    );

  afterEach(() => {
    vi.useRealTimers();
  });

  function at(offsetMinutes: number): string {
    return new Date(Date.now() + offsetMinutes * 60_000).toISOString();
  }

  it("shows an upcoming campaign's start and end, each with its own distance from now", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
    const settings = mergeSettings(undefined);
    const { container } = queue(
      views(
        [
          campaign("now"),
          campaign("later", {
            status: "upcoming",
            eligibility: "upcoming",
            startsAt: at(50 * 60),
            endsAt: at(14 * 24 * 60),
          }),
        ],
        settings,
      ),
      settings,
    );
    expand(container, "upcoming");
    const row = card(container, "later");

    expect(row.querySelector("[data-campaign-status]")?.textContent).toBe("startsIn:2d 2h");
    // The row's tooltip names both boundaries and how long the campaign runs.
    const hint = row.querySelector("[data-campaign-status]")?.getAttribute("data-tooltip") ?? "";
    expect(hint.split("\n")).toEqual([
      expect.stringMatching(/^campaignFactStarts: .+ \(relativeIn:2d 2h\)$/),
      expect.stringMatching(/^campaignFactEnds: .+ \(relativeIn:14d\)$/),
      "campaignLasts:11d 22h",
    ]);

    openCard(container, "later");
    const [starts, ends, watch] = times(row);
    expect(starts?.[0]).toBe("campaignFactStarts");
    expect(starts?.[2]).toBe("relativeIn:2d 2h");
    expect(ends?.[0]).toBe("campaignFactEnds");
    expect(ends?.[2]).toBe("relativeIn:14d");
    // Nothing watched yet: the whole requirement, not "30m of 30m".
    expect(watch).toEqual(["campaignFactWatchTime", "watchTimeNeeded:30m"]);
  });

  it("shows when a running campaign started and how much watching is left of the whole", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
    const settings = mergeSettings(undefined);
    const running = campaign("running", { startsAt: at(-3 * 60), endsAt: at(2 * 24 * 60) });
    running.rewards[0] = { ...running.rewards[0]!, watchedMinutes: 10, status: "in_progress" };
    const { container } = queue(views([running], settings), settings);
    const row = card(container, "running");

    expect(row.querySelector("[data-campaign-status]")?.textContent).toBe("endsIn:2d");
    expect(row.querySelector("[data-campaign-watch-left]")?.textContent).toBe("watchToGo:20m");

    openCard(container, "running");
    const [started, ends, watch, kinds] = times(row);
    expect(started?.[0]).toBe("campaignFactStarted");
    expect(started?.[2]).toBe("relativeAgo:3h");
    expect(ends?.[2]).toBe("relativeIn:2d");
    expect(watch).toEqual([
      "campaignFactWatchTime",
      "watchTimeLeftValue:20m",
      "watchTimeOfTotal:30m",
    ]);
    // The reward types close the row.
    expect(kinds).toEqual(["campaignFactRewardType", "rewardKindItemOne"]);
  });

  describe("estimated completion", () => {
    const estimate = (row: Element) => row.querySelector("[data-campaign-estimated-completion]");
    // The campaign being farmed: 10 of 30 minutes watched, two days to go.
    function farming(watchedMinutes = 10, endsAt = at(2 * 24 * 60)): CampaignView[] {
      const settings = mergeSettings(undefined);
      const running = campaign("running", { startsAt: at(-3 * 60), endsAt });
      running.rewards[0] = { ...running.rewards[0]!, watchedMinutes, status: "in_progress" };
      return views([running], settings).map((view) => ({
        ...view,
        farmingChannel: { name: "streamer" },
      }));
    }

    it("shows when the campaign being farmed should be done: now plus the watch time left", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
      const settings = mergeSettings(undefined);
      const { container } = queue(farming(), settings);
      const done = Date.parse("2026-10-16T12:20:00Z");

      const fact = estimate(card(container, "running"));
      expect(fact?.textContent).toBe(`estimatedCompletion:${formatClockTime(done, "en")}`);
      expect(fact?.getAttribute("data-tooltip")?.split("\n")).toEqual([
        formatDateTime(new Date(done).toISOString(), "en"),
        "estimatedCompletionHint",
      ]);
    });

    it("stays put while the watch time left does, and moves once it changes", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
      const settings = mergeSettings(undefined);
      const { container } = queue(farming(), settings);
      const label = () => estimate(card(container, "running"))?.textContent;
      const first = label();

      // Five minutes on, the platform has credited nothing: still 20 minutes
      // to watch, and the estimate has not moved with the clock.
      vi.setSystemTime(new Date("2026-10-16T12:05:00Z"));
      rerenderQueue(farming(), settings);
      expect(label()).toBe(first);

      // The credit catches up to 25 minutes: 5 left from 12:05.
      rerenderQueue(farming(25), settings);
      expect(label()).toBe(
        `estimatedCompletion:${formatClockTime(Date.parse("2026-10-16T12:10:00Z"), "en")}`,
      );
    });

    it("is left out for a campaign that is not being farmed", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
      const settings = mergeSettings(undefined);
      const idle = farming().map(({ farmingChannel: _channel, ...view }) => view);
      const { container } = queue(idle, settings);

      expect(card(container, "running").querySelector("[data-campaign-watch-left]")).not.toBeNull();
      expect(estimate(card(container, "running"))).toBeNull();
    });

    it("starts the estimate when farming starts, even without a progress change", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
      const settings = mergeSettings(undefined);
      const idle = farming().map(({ farmingChannel: _channel, ...view }) => view);
      const { container } = queue(idle, settings);
      vi.setSystemTime(new Date("2026-10-16T13:00:00Z"));
      rerenderQueue(farming(), settings);
      expect(estimate(card(container, "running"))?.textContent).toBe(
        `estimatedCompletion:${formatClockTime(Date.parse("2026-10-16T13:20:00Z"), "en")}`,
      );
    });

    it("is left out when the watching cannot fit before the end", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
      const settings = mergeSettings(undefined);
      // Shown in the queue whatever the skip setting would do with it.
      const tight = farming(10, at(10)).map((view) => ({ ...view, section: "queue" as const }));
      const { container } = queue(tight, settings);

      expect(card(container, "running").querySelector("[data-campaign-watch-left]")).not.toBeNull();

      expect(estimate(card(container, "running"))).toBeNull();
    });
  });

  it("warns in the card when the watching left cannot fit before the end", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
    const settings = mergeSettings(undefined);
    // Shown in the queue whatever the skip setting would do with it.
    const [tight] = views([campaign("tight", { startsAt: at(-60), endsAt: at(10) })], settings);
    const { container } = queue([{ ...tight!, section: "queue" }], settings);
    const row = openCard(container, "tight");

    expect(times(row)[2]).toEqual([
      "campaignFactWatchTime",
      "watchTimeNeeded:30m",
      "insufficientTimeRemaining",
    ]);
  });
});

describe("formatClockTime", () => {
  it("uses the local date across the spring clock change", () => {
    const start = new Date(2026, 2, 29, 12).getTime();
    const tomorrow = new Date(2026, 2, 30, 0, 15);
    expect(formatClockTime(tomorrow.getTime(), "en", start)).toBe(
      new Intl.DateTimeFormat("en", {
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
      }).format(tomorrow),
    );
  });

  // Local times, as the popup shows them.
  const now = new Date(2026, 9, 16, 12, 0).getTime();
  const later = (days: number, hours: number) => new Date(2026, 9, 16 + days, hours, 30).getTime();

  it("gives the time alone today", () => {
    expect(formatClockTime(later(0, 16), "en", now)).toBe(
      new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(later(0, 16)),
    );
  });

  it("adds the weekday later this week", () => {
    expect(formatClockTime(later(1, 9), "en", now)).toBe(
      new Intl.DateTimeFormat("en", {
        hour: "numeric",
        minute: "2-digit",
        weekday: "short",
      }).format(later(1, 9)),
    );
  });

  it("gives the date from six days on", () => {
    expect(formatClockTime(later(7, 9), "en", now)).toBe(
      formatDateTime(new Date(later(7, 9)).toISOString(), "en"),
    );
  });
});

describe("picking and excluding from the card", () => {
  const withTwitch = (twitch: Record<string, unknown>) =>
    mergeSettings({ platform: { twitch } } as never);
  const farmOf = (container: Element, id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-campaign-id="${id}"] [data-campaign-farm]`);
  const excludeOf = (container: Element, id: string) =>
    container.querySelector<HTMLButtonElement>(
      `[data-campaign-id="${id}"] [data-campaign-exclude-quick]`,
    );
  const expandedCard = (container: Element, id: string) =>
    container
      .querySelector(`[data-campaign-id="${id}"] button[aria-expanded][aria-label="${id}"]`)
      ?.getAttribute("aria-expanded");
  const subscription: DropReward = {
    id: "sub",
    name: "sub",
    requiredMinutes: 0,
    requiredSubs: 1,
    watchedMinutes: 0,
    status: "locked",
    requirement: "subscription",
  };
  const picked = withTwitch({
    campaignMode: "picked",
    pickedCampaignIds: ["mine"],
    excludedCampaignIds: ["hidden"],
  });
  const sources = [
    campaign("mine"),
    campaign("new"),
    campaign("hidden"),
    campaign("needs-sub", { rewards: [subscription] }),
  ];

  it("lists undecided campaigns under Not picked, open and before the other groups", () => {
    const { container } = queue(views(sources, picked), picked);
    expect(rows(container, "strategy")).toEqual(["mine"]);
    expect(rows(container, "not-picked")).toEqual(["new"]);
    expect(groups(container).indexOf("not-picked")).toBeLessThan(
      groups(container).indexOf("action-required"),
    );
    const disclosure = container.querySelector('[data-queue-disclosure="not-picked"]');
    expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
    expect(disclosure?.textContent).toContain("1");
    expand(container, "skipped");
    expect(rows(container, "skipped")).toEqual(["hidden"]);
  });

  it("folds Not picked away with the other groups outside the queue, and counts it", () => {
    const { container } = queue(views(sources, picked), picked);
    const fold = container.querySelector<HTMLButtonElement>("[data-queue-fold]")!;
    expect(fold.textContent).toContain("3");
    act(() => fold.click());
    expect(groups(container)).not.toContain("not-picked");
    expect(rows(container, "strategy")).toEqual(["mine"]);
    act(() => fold.click());
    expect(rows(container, "not-picked")).toEqual(["new"]);
  });

  it("shows each campaign's choice on its buttons, and changes it without opening the card", () => {
    const onTogglePick = vi.fn();
    const onToggleExclude = vi.fn();
    const { container } = queue(views(sources, picked), picked, { onTogglePick, onToggleExclude });
    expand(container, "skipped");
    const states = ["mine", "new", "hidden"].map((id) => [
      farmOf(container, id)?.getAttribute("aria-pressed"),
      excludeOf(container, id)?.getAttribute("aria-pressed"),
    ]);
    expect(states).toEqual([
      ["true", "false"],
      ["false", "false"],
      ["false", "true"],
    ]);
    expect(container.querySelector('[data-campaign-id="hidden"] [data-queue-fix]')).toBeNull();

    const before = expandedCard(container, "new");
    act(() => farmOf(container, "new")!.click());
    act(() => excludeOf(container, "new")!.click());
    expect(onTogglePick.mock.calls).toEqual([["new"]]);
    expect(onToggleExclude.mock.calls).toEqual([["new"]]);
    expect(expandedCard(container, "new")).toBe(before);
  });

  it("only offers Exclude while every campaign is farmed", () => {
    const settings = withTwitch({ excludedCampaignIds: ["hidden"] });
    const { container } = queue(views(sources, settings), settings);
    expand(container, "skipped");
    expect(container.querySelector("[data-campaign-farm]")).toBeNull();
    expect(excludeOf(container, "mine")?.getAttribute("aria-pressed")).toBe("false");
    expect(excludeOf(container, "hidden")).toBeNull();
    expect(
      container.querySelector('[data-campaign-id="hidden"] [data-queue-fix]')?.textContent,
    ).toBe("queueFixInclude");
    expect(groups(container)).not.toContain("not-picked");
  });

  it("lets an upcoming campaign be picked, but not one with nothing to watch", () => {
    const list = [
      campaign("soon", { status: "upcoming" }),
      campaign("needs-sub", { rewards: [subscription] }),
    ];
    const { container } = queue(views(list, picked), picked);
    expand(container, "upcoming");
    expand(container, "action-required");
    expect(farmOf(container, "soon")).not.toBeNull();
    expect(excludeOf(container, "soon")).not.toBeNull();
    expect(farmOf(container, "needs-sub")).toBeNull();
    expect(excludeOf(container, "needs-sub")).toBeNull();
  });

  it("updates the buttons of an unchanged campaign when the mode changes", () => {
    const all = withTwitch({});
    const list = views([campaign("soon", { status: "upcoming" })], all);
    const { container } = queue(list, all);
    expand(container, "upcoming");
    expect(farmOf(container, "soon")).toBeNull();
    rerenderQueue(list, picked);
    expect(farmOf(container, "soon")).not.toBeNull();
  });

  it("keeps a picked campaign of a blocked game skipped, with the game's fix", () => {
    const settings = withTwitch({
      campaignMode: "picked",
      pickedCampaignIds: ["mine"],
      blockedCategories: [{ id: "mine", name: "mine" }],
    });
    const { container } = queue(views([campaign("mine")], settings), settings);
    expand(container, "skipped");
    expect(rows(container, "skipped")).toEqual(["mine"]);
    expect(container.querySelector('[data-campaign-id="mine"] [data-queue-fix]')?.textContent).toBe(
      "queueFixGames",
    );
    expect(farmOf(container, "mine")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("lets a campaign with only a reward to claim be picked and un-picked", () => {
    const claimable = { ...subscription, status: "claimable" } as typeof subscription;
    const list = [campaign("claim-only", { rewards: [claimable] })];
    const waiting = withTwitch({ campaignMode: "picked" });
    const first = queue(views(list, waiting), waiting);
    expect(rows(first.container, "not-picked")).toEqual(["claim-only"]);
    expect(farmOf(first.container, "claim-only")?.getAttribute("aria-pressed")).toBe("false");

    const done = withTwitch({ campaignMode: "picked", pickedCampaignIds: ["claim-only"] });
    const second = queue(views(list, done), done);
    expect(farmOf(second.container, "claim-only")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("says how to start when nothing is picked", () => {
    const settings = withTwitch({ campaignMode: "picked", pickedCampaignIds: ["last-season"] });
    const { container } = queue(views([campaign("new")], settings), settings);
    expect(container.textContent).toContain("queueEmptyNotPicked");
  });

  it("keeps the usual empty text when every campaign is excluded", () => {
    const settings = withTwitch({ campaignMode: "picked", excludedCampaignIds: ["new"] });
    const { container } = queue(views([campaign("new")], settings), settings);
    expect(container.textContent).not.toContain("queueEmptyNotPicked");
    expect(container.textContent).toContain("queueEmpty");
  });

  it("opens Not picked for a campaign asked for from elsewhere", () => {
    const list = views([campaign("new")], picked);
    const { container } = queue(list, picked);
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-queue-disclosure="not-picked"]')!.click(),
    );
    expect(rows(container, "not-picked")).toEqual([]);
    act(() => {
      root!.render(
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          {queuePanel(list, picked, { focus: { id: "new", seq: 1 } })}
        </I18nContext.Provider>,
      );
    });
    expect(rows(container, "not-picked")).toEqual(["new"]);
  });

  it("keeps the keyboard on a campaign's button when picking moves its card", () => {
    const { container } = queue(views(sources, picked), picked);
    farmOf(container, "new")!.focus();
    act(() => farmOf(container, "new")!.click());
    const next = withTwitch({ campaignMode: "picked", pickedCampaignIds: ["mine", "new"] });
    rerenderQueue(views(sources, next), next);
    expect(rows(container, "strategy")).toContain("new");
    expect(document.activeElement).toBe(farmOf(container, "new"));
  });
});
