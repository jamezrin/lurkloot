import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { applySettingsPatch, type SettingsPatch } from "@lurkloot/shared/settings";
import type { PlatformSettings } from "@lurkloot/shared/models";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

async function openPopup(twitch: Partial<PlatformSettings>) {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(Date.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr" }));

  // The demo host keeps nothing, so hold the settings here.
  const demo = createDemoPopupAdapter();
  const initial = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
  let settings = applySettingsPatch(initial.settings, { platform: { twitch } });
  const patches: SettingsPatch[] = [];
  const adapter: PopupAdapter = {
    ...demo,
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      const reply = await demo.send<RuntimeSnapshot | undefined>(message);
      if (message.type === "saveSettings" && message.settingsPatch) {
        patches.push(message.settingsPatch);
        settings = applySettingsPatch(settings, message.settingsPatch);
      }
      return (reply && "settings" in reply ? { ...reply, settings } : reply) as T;
    },
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  await settle();
  const button = (id: string, attribute: string) => {
    const found = container.querySelector<HTMLButtonElement>(
      `[data-campaign-id="${id}"] [${attribute}]`,
    );
    if (!found) throw new Error(`No ${attribute} on ${id}`);
    return found;
  };
  return { button, container, patches };
}

describe("picking campaigns in the popup", () => {
  it("keeps both picks when two campaigns are picked before either is saved", async () => {
    const { button, container, patches } = await openPopup({ campaignMode: "picked" });
    const ids = [
      ...container.querySelectorAll('[data-queue-group="not-picked"] [data-campaign-id]'),
    ]
      .slice(0, 2)
      .map((row) => row.getAttribute("data-campaign-id")!);
    expect(ids).toHaveLength(2);
    // One act, so the second click runs before the first has re-rendered.
    act(() => {
      button(ids[0]!, "data-campaign-farm").click();
      button(ids[1]!, "data-campaign-farm").click();
    });
    await settle();
    expect(patches.at(-1)?.platform?.twitch).toEqual({
      pickedCampaignIds: ids,
      excludedCampaignIds: [],
    });
  });

  it("drops the pick when a picked campaign is excluded", async () => {
    const { button, patches } = await openPopup({
      campaignMode: "picked",
      pickedCampaignIds: ["tw-marathon", "gone"],
    });
    act(() => button("tw-marathon", "data-campaign-exclude-quick").click());
    await settle();
    expect(patches).toEqual([
      {
        platform: {
          twitch: { pickedCampaignIds: ["gone"], excludedCampaignIds: ["tw-marathon"] },
        },
      },
    ]);
  });
});
