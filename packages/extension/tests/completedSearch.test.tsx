// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { DropCampaign } from "@lurkloot/shared/models";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";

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
    name: "Winter " + id,
    gameName: "Spellforge",
    status: claimed ? "completed" : "expired",
    rewards: [
      {
        id: "mount",
        name: claimed ? "Emberwing" : "Icewing",
        requiredMinutes: 30,
        watchedMinutes: claimed ? 30 : 0,
        status: claimed ? "claimed" : "locked",
      },
    ],
  };
}

async function mount(owner = "1") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = "<div id=app></div>";
  const container = document.getElementById("app")!;
  const demo = createDemoPopupAdapter();
  const send = vi.fn(async (message: RuntimeMessage) => {
    if (message.type !== "getSnapshot") return demo.send(message);
    const snapshot = await demo.send<RuntimeSnapshot>(message);
    snapshot.state.campaignAccounts = { twitch: owner };
    snapshot.state.campaigns.twitch = [
      campaign("solstice", true),
      campaign("frost", false),
      { ...campaign("summer", true), name: "Summer", gameName: "Arena" },
    ];
    snapshot.state.rewardCodes = {
      twitch: {
        accountId: "1",
        checkedAt: new Date().toISOString(),
        records: [
          {
            campaignId: "solstice",
            rewardId: "mount",
            rewardName: "Emberwing",
            gameName: "Spellforge",
          },
          { campaignId: "removed", rewardId: "other", rewardName: "Other reward" },
        ],
      },
    };
    return snapshot;
  });
  const writeClipboard = vi.fn(async () => true);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <Popup adapter={{ ...demo, send: send as PopupAdapter["send"], writeClipboard }} />,
    );
  });
  const click = async (selector: string) => {
    const button = container.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    await act(async () => button!.click());
  };
  await click('[data-view="completed"]');
  const search = (value: string) => {
    const input = container.querySelector<HTMLInputElement>(
      '[data-tour="completed-list"] input[type=search]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const ids = () =>
    [...container.querySelectorAll<HTMLElement>("[data-campaign-id]")].map(
      (el) => el.dataset.campaignId,
    );
  return { container, click, search, ids, send, writeClipboard };
}

it("shares search across all Completed tabs and keeps bulk removal out of filtered lists", async () => {
  const { container, click, search, ids } = await mount();
  expect(ids()).toContain("summer");
  search("  sPeLLForGe  ");
  expect(ids()).toEqual(["solstice"]);
  expect(container.querySelector("[data-completed-remove-all]")).toBeNull();
  await click('[data-completed-tab="expired"]');
  expect(ids()).toEqual(["frost"]);
  search("emberwing");
  expect(ids()).toEqual([]);
  search("icewing");
  expect(ids()).toEqual(["frost"]);
  await click('[data-completed-tab="loot"]');
  expect(container.querySelectorAll("[data-loot-reward]")).toHaveLength(0);
  expect(container.querySelector("[data-completed-no-results]")).not.toBeNull();
  expect(container.querySelectorAll("[data-reward-code]")).toHaveLength(1);
  search("solstice");
  expect(container.querySelectorAll("[data-loot-reward]")).toHaveLength(1);
  search("");
  expect(container.querySelectorAll("[data-loot-reward]")).toHaveLength(2);
});

it("reveals only the matching Loot code on request and keeps orphan codes accessible", async () => {
  const { container, click, send, writeClipboard } = await mount();
  await click('[data-completed-tab="loot"]');
  expect(container.querySelectorAll("[data-reward-code]")).toHaveLength(2);
  expect(container.querySelectorAll("[data-loot-reward] [data-reward-code]")).toHaveLength(1);
  expect(send.mock.calls.some(([m]) => m.type === "revealRewardCode")).toBe(false);
  const press = async (label: string) => {
    const button = [
      ...container.querySelectorAll<HTMLButtonElement>("[data-loot-reward] button"),
    ].find((b) => b.textContent === label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  await press("Show code");
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "revealRewardCode",
      accountId: "1",
      campaignId: "solstice",
      rewardId: "mount",
    }),
  );
  await press("Copy code");
  expect(writeClipboard).toHaveBeenCalledWith("SAMPLE-NOT-A-REAL-CODE");
  await click('[data-completed-tab="finished"]');
  expect(container.querySelector("[data-reward-code-value]")).toBeNull();
});

it("never attaches a signed-in account's code to an older account's campaign", async () => {
  const { container, click } = await mount("old");
  await click('[data-completed-tab="loot"]');
  expect(container.querySelector("[data-loot-reward] [data-reward-code]")).toBeNull();
});
