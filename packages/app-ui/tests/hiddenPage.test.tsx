import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetFixture } from "../fixture/controlPlane";
import { ControlPlaneError } from "../src/api";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";

// The window of the desktop app in the tray, or the app in a background tab
// (popupHiddenPolls.test.tsx has the popup's own polls).

const HOUR = 3_600_000;

let visibility: DocumentVisibilityState;

beforeEach(() => {
  resetFixture("several");
  localStorage.clear();
  sessionStorage.clear();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  unmountApp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function turn(state: DocumentVisibilityState) {
  visibility = state;
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  await pass(0);
}

async function openApp() {
  const client = fixtureClient();
  const { container } = await mountApp(client);
  /** The requests sent since the last call. */
  const asked = () =>
    client.calls
      .splice(0)
      .map(({ method, path, body }) =>
        [method, path, (body as { type?: string } | undefined)?.type].filter(Boolean).join(" "),
      )
      .sort();
  return { client, container, asked };
}

const views = (container: Element) =>
  [...container.querySelectorAll<HTMLElement>("button[data-view]")].map(
    (button) => button.dataset.view!,
  );

/** The page a view of the menu leads to, or the Accounts page from its own menu. */
async function openView(container: Element, view: string) {
  if (view !== "accounts") return click(container.querySelector(`button[data-view="${view}"]`));
  await act(async () => {
    const menu = container.querySelector<HTMLElement>("[data-account-switcher]")!;
    menu.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    menu.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    menu.click();
  });
  await click(document.querySelector("[data-account-manage]"));
  expect(container.querySelector("[data-accounts]")).not.toBeNull();
}

const EVERY_POLL = [
  "GET /v1/accounts",
  "POST /v1/accounts/kick/messages getSnapshot",
  "POST /v1/accounts/twitch/messages getSnapshot",
];

// Any request of a hidden app fails this, whatever it is for: a new poll goes
// through `pollWhileVisible` too, unless somebody waits for it elsewhere, as for a
// sign-in.
it("asks serve for nothing on any view while hidden, and for all of it once when shown", async () => {
  const { container, asked } = await openApp();
  expect(views(container)).toContain("activity");
  for (const view of [...views(container), "accounts"]) {
    await openView(container, view);
    await pass(5000);
    asked();
    await turn("hidden");
    await pass(HOUR);
    expect([view, asked()]).toEqual([view, []]);
    await turn("visible");
    const shown = asked();
    const activity = shown.filter((each) => each.includes("getActivity"));
    expect([view, activity.length]).toEqual([view, view === "activity" ? 2 : 0]);
    expect([view, shown.filter((each) => !activity.includes(each))]).toEqual([view, EVERY_POLL]);
  }
}, 30_000);

it("starts hidden with one load, and is up to date once it is shown", async () => {
  visibility = "hidden";
  const { container, asked } = await openApp();
  await pass(0);
  asked();
  await pass(HOUR);
  expect(asked()).toEqual([]);
  // A change made elsewhere meanwhile, as in another tab.
  await fixtureClient().request("POST", "/v1/accounts/twitch/messages", {
    type: "setAutomation",
    platform: "twitch",
    enabled: false,
  });
  const farms = () =>
    container.querySelector("[data-automation-state]")?.getAttribute("data-automation-state");
  expect(farms()).not.toBe("paused");
  await turn("visible");
  expect(asked()).toEqual(EVERY_POLL);
  expect(farms()).toBe("paused");
});

// The user approves it in another tab or on the phone.
it("goes on reading a sign-in that waits while hidden", async () => {
  const path = "/v1/accounts/twitch-2/sign-in/device-login";
  await fixtureClient().request("POST", path, {});
  const { container, asked } = await openApp();
  await openView(container, "accounts");
  expect(container.querySelector("[data-device-login-code]")).not.toBeNull();
  await turn("hidden");
  asked();
  await pass(2000);
  expect(asked()).toEqual([`GET ${path}`]);
});

it("says that serve is gone as soon as it is shown", async () => {
  const { client, container } = await openApp();
  await turn("hidden");
  client.request = async () => {
    throw new ControlPlaneError(0, "network_error", "refused");
  };
  await pass(HOUR);
  const notice = () => container.querySelector("[data-connection-lost]");
  expect(notice()).toBeNull();
  await turn("visible");
  expect(notice()).not.toBeNull();
});
