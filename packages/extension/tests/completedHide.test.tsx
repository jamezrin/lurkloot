import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS, applySettingsPatch, mergeSettings } from "@lurkloot/shared/settings";
import { I18nContext, PopupRuntimeContext } from "../../popup-ui/src/context";
import { CompletedPanel } from "../../popup-ui/src/completed";
import { setCompletedHidden } from "../../popup-ui/src/completed.logic";
import type { CampaignView, PopupAdapter } from "../../popup-ui/src/types";
import { campaignViewFromCampaign } from "../../popup-ui/src/viewModels";

const idleSession: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function campaign(id: string, claimed: boolean): DropCampaign {
  return {
    id,
    platform: "twitch",
    name: `Campaign ${id}`,
    status: "active",
    rewards: [
      {
        id: `${id}-reward`,
        name: "Reward",
        requiredMinutes: 60,
        watchedMinutes: claimed ? 60 : 10,
        status: claimed ? "claimed" : "locked",
      },
    ],
  };
}

function view(source: DropCampaign, hiddenIds: string[] = []): CampaignView {
  const settings = mergeSettings(undefined);
  settings.platform.twitch.hiddenCompletedCampaignIds = hiddenIds;
  return campaignViewFromCampaign(source, idleSession, false, {
    skipUnfinishableRewards: settings.skipUnfinishableRewards,
    deadlineSafetyMarginMinutes: settings.deadlineSafetyMarginMinutes,
    settings,
  });
}

describe("setCompletedHidden", () => {
  const finished = new Set(["a", "b", "c"]);

  it("adds hidden campaigns once, in the order they were hidden", () => {
    expect(setCompletedHidden(["a"], finished, ["b", "a", "b"], true)).toEqual(["a", "b"]);
  });

  it("removes campaigns shown again", () => {
    expect(setCompletedHidden(["a", "b", "c"], finished, ["b", "c"], false)).toEqual(["a"]);
  });

  it("drops ids that are no longer finished, and never hides an unfinished campaign", () => {
    // "gone" left the platform's list; "x" is not finished (it came back to Drops).
    expect(setCompletedHidden(["gone", "a"], finished, ["x", "c"], true)).toEqual(["a", "c"]);
    expect(setCompletedHidden(["gone", "a"], finished, ["a"], false)).toEqual([]);
  });
});

describe("hidden Completed campaigns in settings", () => {
  it("defaults to none and normalizes the stored list", () => {
    expect(DEFAULT_SETTINGS.platform.twitch.hiddenCompletedCampaignIds).toEqual([]);
    expect(DEFAULT_SETTINGS.platform.kick.hiddenCompletedCampaignIds).toEqual([]);
    const settings = applySettingsPatch(DEFAULT_SETTINGS, {
      platform: { kick: { hiddenCompletedCampaignIds: [" Kick-1 ", "Kick-1", ""] } },
    });
    expect(settings.platform.kick.hiddenCompletedCampaignIds).toEqual(["Kick-1"]);
    expect(settings.platform.twitch.hiddenCompletedCampaignIds).toEqual([]);
  });

  it("is cleared by a settings reset", () => {
    const stored = applySettingsPatch(DEFAULT_SETTINGS, {
      platform: { twitch: { hiddenCompletedCampaignIds: ["a"] } },
    });
    expect(stored.platform.twitch.hiddenCompletedCampaignIds).toEqual(["a"]);
    expect(mergeSettings(undefined).platform.twitch.hiddenCompletedCampaignIds).toEqual([]);
  });
});

describe("hidden flag on campaign views", () => {
  it("marks only a finished campaign the user hid", () => {
    expect(view(campaign("done", true), ["done"]).hidden).toBe(true);
    expect(view(campaign("done", true)).hidden).toBeUndefined();
  });

  it("does not hide a listed campaign that is no longer finished", () => {
    const again = view(campaign("again", false), ["again"]);
    expect(again.section).not.toBe("completed");
    expect(again.hidden).toBeUndefined();
  });
});

function mount(campaigns: CampaignView[], onSetHidden?: (ids: string[], hidden: boolean) => void) {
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
  const adapter = { openLink: vi.fn() } as unknown as PopupAdapter;
  const container = document.getElementById("app")!;
  act(() => {
    root = createRoot(container);
    root.render(
      <I18nContext.Provider value={{ t: (key) => key, dir: "ltr", locale: "en" }}>
        <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
          <CompletedPanel
            campaigns={campaigns}
            gameMap={{}}
            refreshing={false}
            onRefreshCampaign={() => undefined}
            onSetHidden={onSetHidden}
          />
        </PopupRuntimeContext.Provider>
      </I18nContext.Provider>,
    );
  });
  return container;
}

const rowIds = (container: HTMLElement, group: string) =>
  [...container.querySelectorAll(`[data-queue-group="${group}"] [data-campaign-id]`)].map((row) =>
    row.getAttribute("data-campaign-id"),
  );

describe("hiding finished campaigns in Completed", () => {
  const hiddenIds = ["hidden"];
  const campaigns = [
    view(campaign("shown", true), hiddenIds),
    view(campaign("other", true), hiddenIds),
    view(campaign("hidden", true), hiddenIds),
  ];

  it("lists hidden campaigns only in their own collapsed group, out of the tab count", () => {
    const container = mount(campaigns, vi.fn());

    expect(rowIds(container, "finished")).toEqual(["shown", "other"]);
    expect(container.querySelector('[data-completed-tab="finished"]')?.textContent).toContain("2");
    const toggle = container.querySelector<HTMLButtonElement>("[data-completed-hidden-toggle]");
    expect(toggle?.textContent).toContain("completedHidden");
    expect(toggle?.textContent).toContain("1");
    expect(rowIds(container, "hidden")).toEqual([]);

    act(() => toggle?.click());
    expect(rowIds(container, "hidden")).toEqual(["hidden"]);
  });

  it("hides one row, every row, or shows hidden ones again", () => {
    const onSetHidden = vi.fn();
    const container = mount(campaigns, onSetHidden);

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-campaign-id="other"] [data-completed-hide]')
        ?.click(),
    );
    expect(onSetHidden).toHaveBeenLastCalledWith(["other"], true);

    act(() => container.querySelector<HTMLButtonElement>("[data-completed-hide-all]")?.click());
    expect(onSetHidden).toHaveBeenLastCalledWith(["shown", "other"], true);

    act(() =>
      container.querySelector<HTMLButtonElement>("[data-completed-hidden-toggle]")?.click(),
    );
    const unhide = container.querySelector<HTMLButtonElement>(
      '[data-campaign-id="hidden"] [data-completed-hide]',
    );
    expect(unhide?.getAttribute("aria-label")).toBe("completedUnhide");
    act(() => unhide?.click());
    expect(onSetHidden).toHaveBeenLastCalledWith(["hidden"], false);

    act(() => container.querySelector<HTMLButtonElement>("[data-completed-unhide-all]")?.click());
    expect(onSetHidden).toHaveBeenLastCalledWith(["hidden"], false);
  });

  it("offers no hide controls on Expired, and lists every row without a host that saves them", () => {
    const expired = view({ ...campaign("ended", false), status: "expired" });
    const container = mount([...campaigns, expired], vi.fn());
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-completed-tab="expired"]')?.click(),
    );
    expect(rowIds(container, "expired")).toEqual(["ended"]);
    expect(container.querySelector("[data-completed-hide]")).toBeNull();
    expect(container.querySelector("[data-completed-hide-all]")).toBeNull();
    expect(container.querySelector("[data-completed-hidden-toggle]")).toBeNull();

    act(() => root?.unmount());
    root = undefined;
    const readOnly = mount(campaigns);
    expect(rowIds(readOnly, "finished")).toEqual(["shown", "other", "hidden"]);
    expect(readOnly.querySelector("[data-completed-hide]")).toBeNull();
    expect(readOnly.querySelector("[data-completed-hidden-toggle]")).toBeNull();
  });
});
