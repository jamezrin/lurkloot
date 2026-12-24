import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { rankCampaigns } from "@lurkloot/shared/ranking";
import { I18nContext } from "../../ui/src/context";
import type { CampaignView, TFunction } from "../../ui/src/types";
import { campaignViewFromCampaign } from "../../ui/src/viewModels";
import { FIRST_PAINT_ROWS, QueuePanel } from "../../ui/src/queue";

const t: TFunction = (key) => key;
const i18n = { t, dir: "ltr" as const, locale: "en" };
const idle: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };
const settings = mergeSettings(undefined);
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function views(count: number): CampaignView[] {
  const sources = Array.from(
    { length: count },
    (_, index) =>
      ({
        id: `c${index}`,
        platform: "twitch",
        name: index % 2 ? `Arena ${index}` : `Marathon ${index}`,
        status: "active",
        gameName: `Game ${index}`,
        rewards: [
          {
            id: `c${index}-r`,
            name: "Reward",
            requiredMinutes: 30,
            requirement: "watch",
            isWatchBased: true,
            watchedMinutes: 5,
            status: "locked",
          },
        ],
      }) as DropCampaign,
  );
  return rankCampaigns(sources, settings).map((campaign) =>
    campaignViewFromCampaign(campaign, idle, false, {
      skipUnfinishableRewards: settings.skipUnfinishableRewards,
      deadlineSafetyMarginMinutes: settings.deadlineSafetyMarginMinutes,
      settings,
    }),
  );
}

// Mounts the queue and records how many campaign rows each commit left on the page.
function mount(campaigns: CampaignView[], focus?: { id: string; seq: number }) {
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
  const rows = () => container.querySelectorAll("[data-campaign-id]").length;
  const commits: number[] = [];
  act(() => {
    root = createRoot(container);
    root.render(
      <I18nContext.Provider value={i18n}>
        <Profiler id="queue" onRender={() => commits.push(rows())}>
          <QueuePanel
            campaigns={campaigns}
            gameMap={{}}
            focus={focus}
            refreshing={false}
            strategy="ending_soonest"
            pinnedCount={0}
            unlinkedCampaigns="include"
            platform="twitch"
            rewardFilter={defaultRewardFilter("twitch")}
            showSubscriptionChoice={false}
            onRewardFilterChange={() => undefined}
            onStrategyChange={() => undefined}
            onUnpinAll={() => undefined}
            onUnlinkedCampaignsChange={() => undefined}
            onRefreshCampaign={() => undefined}
            onPinChange={() => undefined}
            campaignMode="picked"
            onCampaignModeChange={() => undefined}
            onTogglePick={() => undefined}
            onToggleExclude={() => undefined}
            onOpenGames={() => undefined}
            onOpenSettings={() => undefined}
          />
        </Profiler>
      </I18nContext.Provider>,
    );
  });
  return { container, commits, rows };
}

describe("queue mount budget", () => {
  const count = FIRST_PAINT_ROWS + 18;

  it("paints the first screenful, then mounts every row", () => {
    const { commits, rows } = mount(views(count));
    expect(commits[0]).toBe(FIRST_PAINT_ROWS);
    expect(rows()).toBe(count);
  });

  it("counts the open Not picked group against the first screenful", () => {
    const campaigns = views(count).map((view, index) =>
      index < 2
        ? view
        : ({
            ...view,
            section: "skipped",
            farmingRejection: { farmable: false, code: "not_picked" },
          } as typeof view),
    );
    const { commits, rows } = mount(campaigns);
    expect(commits[0]).toBe(FIRST_PAINT_ROWS);
    expect(rows()).toBe(count);
  });

  it("mounts every row at once when a campaign is to be scrolled to", () => {
    const campaigns = views(count);
    const { commits } = mount(campaigns, { id: campaigns.at(-1)!.id, seq: 1 });
    expect(commits[0]).toBe(count);
  });

  it("still shows every search match", () => {
    const { container, rows } = mount(views(count));
    // Typed the way the queue view's own tests type: through React's handler.
    const input = container.querySelector<HTMLInputElement>("input[type='search']")!;
    input.value = "arena";
    const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
    const props = (
      input as unknown as Record<string, { onChange(event: { target: HTMLInputElement }): void }>
    )[propsKey]!;
    act(() => props.onChange({ target: input }));
    expect(container.querySelector('[data-queue-group="search"]')).not.toBeNull();
    expect(rows()).toBe(Math.floor(count / 2));
  });
});
