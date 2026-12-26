// @vitest-environment happy-dom
// The mode control is a Base UI radio group, which needs real events.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { applySettingsPatch, type SettingsPatch } from "@lurkloot/shared/settings";
import type { DropCampaign, Platform, PlatformSettings } from "@lurkloot/shared/models";
import { resetCatalogTracking, waitForCatalog } from "./helpers/popupCatalog";

vi.mock("@lurkloot/locales", async (importOriginal) =>
  (await import("./helpers/popupCatalog")).delayedLocales(importOriginal),
);

let root: Root | undefined;

afterEach(() => {
  resetCatalogTracking();
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

async function openPopup(
  twitch: Partial<PlatformSettings>,
  options: {
    kick?: Partial<PlatformSettings>;
    campaigns?: Partial<Record<Platform, DropCampaign[]>>;
  } = {},
) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  // The demo host keeps nothing, so hold the settings here.
  const demo = createDemoPopupAdapter();
  const initial = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
  let settings = applySettingsPatch(initial.settings, {
    platform: { twitch, ...(options.kick ? { kick: options.kick } : {}) },
  });
  const patches: SettingsPatch[] = [];
  const adapter: PopupAdapter = {
    ...demo,
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      const reply = await demo.send<RuntimeSnapshot | undefined>(message);
      if (message.type === "saveSettings" && message.settingsPatch) {
        patches.push(message.settingsPatch);
        settings = applySettingsPatch(settings, message.settingsPatch);
      }
      if (!reply || !("settings" in reply)) return reply as T;
      const campaigns = { ...reply.state.campaigns, ...options.campaigns };
      return { ...reply, settings, state: { ...reply.state, campaigns } } as T;
    },
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  await waitForCatalog();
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

  it("switches the mode from the Queue's title row", async () => {
    const { container, patches } = await openPopup({ campaignMode: "all", campaignPins: [] });
    const toolbar = container.querySelector("[data-view-toolbar]")!;
    const option = (mode: string) =>
      toolbar.querySelector<HTMLElement>(`[data-queue-campaigns="${mode}"]`)!;
    expect(option("all").getAttribute("aria-pressed")).toBe("true");
    expect(option("picked").getAttribute("aria-description")).toContain(
      "Only the campaigns you pick",
    );
    act(() => option("picked").click());
    await settle();
    expect(patches.at(-1)?.platform?.twitch?.campaignMode).toBe("picked");
    expect(option("picked").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-queue-group="not-picked"]')).not.toBeNull();
  });

  it("does not say nothing was picked when the pick is blocked", async () => {
    const { container } = await openPopup({
      campaignMode: "picked",
      pickedCampaignIds: ["tw-marathon"],
      blockedCategories: [{ id: "marathon legends", name: "Marathon Legends" }],
    });
    expect(container.querySelector('[data-queue-group="not-picked"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Nothing picked yet");
    expect(container.textContent).toContain("No picked campaigns to farm.");
  });

  const dated = (id: string, patch: Partial<DropCampaign> = {}, watchedMinutes = 0): DropCampaign =>
    ({
      id,
      platform: "kick",
      name: id,
      status: "active",
      endsAt: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      connectionUrls: [],
      rewards: [
        {
          id: `${id}-r`,
          name: id,
          requiredMinutes: 60,
          watchedMinutes,
          status: "locked",
          requirement: "watch",
          isWatchBased: true,
        },
      ],
      ...patch,
    }) as DropCampaign;

  it("starts from the edited platform's pinned and started campaigns, not the shown one's", async () => {
    const finished = dated("finished", {}, 60);
    finished.rewards[0]!.status = "claimed";
    const { container, patches } = await openPopup(
      { enabled: true },
      {
        kick: { campaignPins: ["pinned"], excludedCampaignIds: ["excluded"] },
        campaigns: {
          kick: [
            dated("pinned"),
            dated("started", {}, 10),
            dated("untouched"),
            dated("excluded", {}, 10),
            dated("expired", { status: "expired" }, 10),
            finished,
          ],
        },
      },
    );
    act(() => container.querySelector<HTMLButtonElement>('[data-view="settings"]')!.click());
    await settle();
    const field = container.querySelector(
      '[id="settings-group-kick.rewards"] [data-campaign-mode]',
    );
    act(() => field!.querySelector<HTMLElement>('[data-campaign-option="picked"]')!.click());
    await settle();
    expect(patches).toEqual([
      {
        platform: {
          kick: { campaignMode: "picked", pickedCampaignIds: ["pinned", "started"] },
        },
      },
    ]);
    act(() => field!.querySelector<HTMLElement>('[data-campaign-option="all"]')!.click());
    await settle();
    expect(patches.at(-1)).toEqual({ platform: { kick: { campaignMode: "all" } } });
  });
});
