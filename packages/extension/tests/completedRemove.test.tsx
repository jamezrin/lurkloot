import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { mergeSettings } from "@lurkloot/shared/settings";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { CompletedPanel } from "../../ui/src/completed";
import type { CampaignView, PopupAdapter } from "../../ui/src/types";
import { campaignViewFromCampaign } from "../../ui/src/viewModels";

const idleSession: WatchSession = { platform: "twitch", offlineChecks: 0, status: "idle" };

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function campaign(id: string, status: "claimed" | "expired"): DropCampaign {
  const claimed = status === "claimed";
  return {
    id,
    platform: "twitch",
    name: `Campaign ${id}`,
    status: claimed ? "active" : "expired",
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

function view(source: DropCampaign): CampaignView {
  const settings = mergeSettings(undefined);
  return campaignViewFromCampaign(source, idleSession, false, {
    skipUnfinishableRewards: settings.skipUnfinishableRewards,
    deadlineSafetyMarginMinutes: settings.deadlineSafetyMarginMinutes,
    settings,
  });
}

function mount(onRemove?: (ids: string[]) => void) {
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
  });
  const render = (campaigns: CampaignView[], accountId?: string) =>
    act(() =>
      root!.render(
        <I18nContext.Provider value={{ t: (key) => key, dir: "ltr", locale: "en" }}>
          <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
            <CompletedPanel
              accountId={accountId}
              campaigns={campaigns}
              gameMap={{}}
              refreshing={false}
              onRefreshCampaign={() => undefined}
              onRemove={onRemove}
            />
          </PopupRuntimeContext.Provider>
        </I18nContext.Provider>,
      ),
    );
  return { container, render };
}

const click = (element: Element | null | undefined) =>
  act(() => {
    element!.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
  });
const removeAll = (container: HTMLElement) =>
  container.querySelector("[data-completed-remove-all]");

describe("removing campaigns in Completed", () => {
  const done = view(campaign("done", "claimed"));
  const other = view(campaign("other", "claimed"));
  const ended = view(campaign("ended", "expired"));

  it("removes one campaign with its own button", () => {
    const onRemove = vi.fn();
    const { container, render } = mount(onRemove);
    render([done, other, ended]);

    const button = container.querySelector('[data-campaign-id="other"] [data-completed-remove]');
    expect(button?.getAttribute("aria-label")).toBe("completedRemove");
    click(button);

    expect(onRemove).toHaveBeenCalledExactlyOnceWith(["other"]);
  });

  it("removes every campaign on the open tab, and only after a second click", () => {
    const onRemove = vi.fn();
    const { container, render } = mount(onRemove);
    render([done, other, ended]);

    click(removeAll(container));
    expect(onRemove).not.toHaveBeenCalled();
    expect(removeAll(container)?.textContent).toBe("completedRemoveAllConfirm");

    click(removeAll(container));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(["done", "other"]);
    expect(removeAll(container)?.textContent).toBe("completedRemoveAll");
  });

  it("disarms Remove all when the account changes with identical rows", () => {
    const onRemove = vi.fn();
    const { container, render } = mount(onRemove);
    render([done, other], "A");
    click(removeAll(container));
    render([done, other], "B");
    expect(removeAll(container)?.textContent).toBe("completedRemoveAll");
    render([done, other], "A");
    click(removeAll(container));
    expect(onRemove).not.toHaveBeenCalled();
    click(removeAll(container));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(["done", "other"]);
  });

  it("asks again when the rows changed since the first click", () => {
    const onRemove = vi.fn();
    const { container, render } = mount(onRemove);
    render([done, ended]);
    click(removeAll(container));
    render([done, other, ended]);

    expect(removeAll(container)?.textContent).toBe("completedRemoveAll");
    click(removeAll(container));
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("offers no bulk removal on an empty tab, and none at all without a host for it", () => {
    const empty = mount(vi.fn());
    empty.render([ended]);
    expect(removeAll(empty.container)).toBeNull();

    const readOnly = mount();
    readOnly.render([done]);
    expect(removeAll(readOnly.container)).toBeNull();
    expect(readOnly.container.querySelector("[data-completed-remove]")).toBeNull();
  });
});
