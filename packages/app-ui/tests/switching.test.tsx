import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@lurkloot/locales/messages/en.json";
import type { AccountKeys, RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import { resetFixture, stopFixtureAccount } from "../fixture/controlPlane";
import { ControlPlaneError } from "../src/api";
import { CLI_HOST_CAPABILITIES } from "../src/adapter";
import type { ViewedAccounts } from "../src/viewedAccount";
import { click, mountApp, showPlatformSwitch, unmountApp, viewPlatform } from "./appHarness";
import { fixtureClient } from "./helpers";

// The app while the user chooses another account. Nothing of one account may show
// under another, and nothing may be saved to another.

// The app's own choice, made without the account switcher (switcher.test.tsx).
const app = vi.hoisted(() => ({ viewed: undefined as unknown }));
vi.mock("../src/viewedAccount", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/viewedAccount")>();
  return {
    ...original,
    loadViewedAccounts: async (...args: Parameters<typeof original.loadViewedAccounts>) =>
      (app.viewed = await original.loadViewedAccounts(...args)),
  };
});

const text = (key: string) => (en as Record<string, { message: string }>)[key]!.message;

const rejected = vi.fn();

beforeEach(() => {
  // A refused save rejects for a switch too, which has nobody to tell.
  process.on("unhandledRejection", rejected);
  resetFixture("several");
  localStorage.clear();
  sessionStorage.clear();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", rejected);
  unmountApp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Client = ReturnType<typeof fixtureClient>;
type Body = { type?: string; [key: string]: unknown } | undefined;

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const choose = async (id: string, platform: Platform = "twitch") => {
  await act(async () => (app.viewed as ViewedAccounts).choose({ id, platform }));
};
const poll = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });

/** The app, over a serve whose answers a test can hold back or replace. */
async function openApp(view?: string) {
  const client = fixtureClient();
  const { request } = client;
  const holds: Array<{ id: string; type: string; at: "before" | "after"; until: Promise<void> }> =
    [];
  const answers: Array<(id: string, body: Body) => unknown> = [];
  const refused: string[] = [];
  client.request = (async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
    const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(path)?.[1];
    if (!id) return request(method, path, body);
    const index = holds.findIndex((hold) => hold.id === id && hold.type === (body as Body)?.type);
    const [hold] = index < 0 ? [] : holds.splice(index, 1);
    if (hold?.at === "before") await hold.until;
    const result = await request(method, path, body);
    if (hold?.at === "after") await hold.until;
    if (refused.includes(`${id} ${(body as Body)?.type}`))
      throw new ControlPlaneError(500, "internal_error", "refused by the test");
    const changed = answers.map((each) => each(id, body as Body)).find((each) => each);
    return changed ? { result: changed } : result;
  }) as Client["request"];
  const { container } = await mountApp(client);
  if (view) await click(container.querySelector(`button[data-view="${view}"]`));
  return {
    container,
    client,
    /** Holds the account's next message of this type, until the returned call. */
    hold(id: string, type: string, at: "before" | "after" = "after") {
      let release!: () => void;
      holds.push({ id, type, at, until: new Promise<void>((resolve) => (release = resolve)) });
      return async () => {
        await act(async () => release());
        await settle();
      };
    },
    answer: (change: (id: string, body: Body) => unknown) => answers.push(change),
    /** Fails the account's messages of this type, once they are held no more. */
    refuse: (id: string, type: string) => refused.push(`${id} ${type}`),
  };
}

/** The accounts whose activity was read since `from`. */
const activityRead = (client: Client, from = 0) =>
  client.calls.slice(from).flatMap(({ path, body }) => {
    const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(path)?.[1];
    return id && (body as Body)?.type === "getActivity" ? [id] : [];
  });

/** A change made in another window. */
const elsewhere = (id: string, message: RuntimeMessage) =>
  fixtureClient().request("POST", `/v1/accounts/${id}/messages`, message);

/** What was sent to each account since `from`, snapshots and activity reads
 * left out. */
const changesSent = (client: Client, from = 0) =>
  client.calls.slice(from).flatMap(({ path, body }) => {
    const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(path)?.[1];
    const type = (body as Body)?.type;
    return id && type && !["getSnapshot", "getActivity", "getActivitySessions"].includes(type)
      ? [`${id} ${type}`]
      : [];
  });

const loading = (container: Element) => container.querySelector("[data-account-loading]");
const toggle = (container: Element, key: string) =>
  container.querySelector<HTMLElement>(`[role="switch"][aria-label="${text(key)}"]`);
const checked = (container: Element, key: string) =>
  toggle(container, key)?.getAttribute("aria-checked");
const runSwitch = (container: Element) => container.querySelector<HTMLElement>("[data-run-switch]");
const button = (container: Element, key: string) =>
  [...container.querySelectorAll("button")].find(({ textContent }) => textContent === text(key));
const sessions = (container: Element) => container.querySelectorAll("[data-activity-session]");

describe("choosing another account of the same platform", () => {
  it("only asks what it has, and shows a loading line instead of the last one's data", async () => {
    const { container, client, hold } = await openApp("settings");
    await click(toggle(container, "autoClaimTitle"));
    await vi.waitFor(() => expect(changesSent(client)).toEqual(["twitch saveSettings"]));
    expect(checked(container, "autoClaimTitle")).toBe("false");
    const sidebar = container.querySelector("[data-account-switcher]");

    const from = client.calls.length;
    const answer = hold("twitch-2", "getSnapshot");
    await choose("twitch-2");
    expect(loading(container)?.textContent).toBe(text("loading"));
    expect(toggle(container, "autoClaimTitle")).toBeNull();
    // Not pressed for an account whose state is not known yet.
    expect(runSwitch(container)?.hasAttribute("data-disabled")).toBe(true);
    // The frame around the view stays.
    expect(container.querySelector("[data-account-switcher]")).toBe(sidebar);

    await answer();
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    expect(checked(container, "autoClaimTitle")).toBe("true");
    expect(runSwitch(container)?.hasAttribute("data-disabled")).toBe(false);
    expect(
      client.calls.slice(from).map(({ path, body }) => `${path} ${(body as Body)?.type}`),
    ).toEqual(expect.arrayContaining(["/v1/accounts/twitch-2/messages getSnapshot"]));
    expect(changesSent(client, from)).toEqual([]);
    expect(client.calls.slice(from).some(({ path }) => path.includes("/twitch/"))).toBe(false);
  });

  it("shows an account seen before at once, and then what changed meanwhile", async () => {
    const { container, hold, client } = await openApp("settings");
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    // Another window changes the first account.
    await client.request("POST", "/v1/accounts/twitch/messages", {
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
    });
    const answer = hold("twitch", "getSnapshot");
    await choose("twitch");
    expect(loading(container)).toBeNull();
    expect(checked(container, "autoClaimTitle")).toBe("true");
    await answer();
    await vi.waitFor(() => expect(checked(container, "autoClaimTitle")).toBe("false"));
  });

  it("sends a save made before to the account it was made for, which still has it later", async () => {
    const { container, client, hold } = await openApp("settings");
    const reaches = hold("twitch", "saveSettings", "before");
    await click(toggle(container, "autoClaimTitle"));
    // This one waits behind it, and has not been sent when the other is chosen.
    await click(toggle(container, "preferKnownChannelsTitle"));
    const before = checked(container, "preferKnownChannelsTitle");
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    expect(checked(container, "autoClaimTitle")).toBe("true");
    expect(checked(container, "preferKnownChannelsTitle")).not.toBe(before);

    // Back while it is still on its way: the edits show again.
    await choose("twitch");
    expect(checked(container, "autoClaimTitle")).toBe("false");
    expect(checked(container, "preferKnownChannelsTitle")).toBe(before);
    await choose("twitch-2");

    await reaches();
    await vi.waitFor(() =>
      expect(changesSent(client)).toEqual(["twitch saveSettings", "twitch saveSettings"]),
    );
    await settle();
    expect(checked(container, "autoClaimTitle")).toBe("true");
    expect(checked(container, "preferKnownChannelsTitle")).not.toBe(before);
    await choose("twitch");
    expect(checked(container, "autoClaimTitle")).toBe("false");
    await poll();
    expect(checked(container, "autoClaimTitle")).toBe("false");
    expect(checked(container, "preferKnownChannelsTitle")).toBe(before);
  });

  it("shows a shared setting saved before on both, with one request", async () => {
    const { container, client, hold } = await openApp("settings");
    await click(container.querySelector('[data-settings-scope="all"]'));
    await vi.waitFor(() => expect(toggle(container, "rewardEarnedTitle")).not.toBeNull());
    const before = checked(container, "rewardEarnedTitle");
    const saved = hold("twitch", "saveSettings");
    await click(toggle(container, "rewardEarnedTitle"));
    await choose("twitch-2");
    await saved();
    await click(container.querySelector('[data-settings-scope="all"]'));
    await vi.waitFor(() => expect(toggle(container, "rewardEarnedTitle")).not.toBeNull());
    expect(checked(container, "rewardEarnedTitle")).not.toBe(before);
    expect(changesSent(client)).toEqual(["twitch saveSettings"]);
  });

  it("keeps a start or stop, and its late answer, with the account it was for", async () => {
    const { container, client, hold } = await openApp();
    expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("true");
    const answer = hold("twitch", "setAutomation");
    await click(runSwitch(container));
    expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("false");
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("true");
    expect(runSwitch(container)?.hasAttribute("data-disabled")).toBe(false);

    // A press of its own is still under way when the first one's answer comes.
    const second = hold("twitch-2", "setAutomation");
    await click(runSwitch(container));
    await answer();
    expect(runSwitch(container)?.hasAttribute("data-disabled")).toBe(true);
    expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("false");
    await second();
    await vi.waitFor(() => expect(runSwitch(container)?.hasAttribute("data-disabled")).toBe(false));
    expect(changesSent(client)).toEqual(["twitch setAutomation", "twitch-2 setAutomation"]);
  });

  it("empties the activity list, and drops a late page and an armed Clear", async () => {
    const { container, client, hold, answer } = await openApp();
    answer((id, body) =>
      id !== "twitch-2"
        ? undefined
        : body?.type === "getActivity"
          ? { events: [] }
          : body?.type === "getActivitySessions"
            ? { sessions: [] }
            : undefined,
    );
    await click(container.querySelector('button[data-view="activity"]'));
    await vi.waitFor(() => expect(sessions(container).length).toBeGreaterThan(0));
    await click(button(container, "clearActivityHistory"));
    expect(button(container, "confirmClearActivityHistory")).toBeDefined();

    const page = hold("twitch", "getActivity");
    const summaries = hold("twitch", "getActivitySessions");
    await poll();
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    expect(sessions(container)).toHaveLength(0);
    expect(button(container, "confirmClearActivityHistory")).toBeUndefined();
    await page();
    await summaries();
    await settle();
    expect(sessions(container)).toHaveLength(0);

    // Two presses, and only this account's history goes.
    await click(button(container, "clearActivityHistory"));
    await click(button(container, "confirmClearActivityHistory"));
    await settle();
    expect(changesSent(client)).toEqual(["twitch-2 clearActivity"]);
    expect(client.calls.find(({ body }) => (body as Body)?.type === "clearActivity")?.body).toEqual(
      { type: "clearActivity", platform: "twitch" },
    );
    await choose("twitch");
    await vi.waitFor(() => expect(sessions(container).length).toBeGreaterThan(0));
  });

  it("shows the new one's activity while a Clear of the last one is still running", async () => {
    const { container, hold } = await openApp("activity");
    await vi.waitFor(() => expect(sessions(container).length).toBeGreaterThan(0));
    const cleared = hold("twitch", "clearActivity");
    await click(button(container, "clearActivityHistory"));
    await click(button(container, "confirmClearActivityHistory"));
    await choose("twitch-2");
    await vi.waitFor(() => expect(sessions(container).length).toBeGreaterThan(0));
    await click(button(container, "clearActivityHistory"));
    await cleared();
    expect(sessions(container).length).toBeGreaterThan(0);
    // Its own question is still open.
    expect(button(container, "confirmClearActivityHistory")).toBeDefined();
  });

  // The other platform's account is in the snapshot already, so nothing is asked
  // again for it. The Clear is still the last one's.
  describe("with a Clear still running, to the other platform's account", () => {
    async function clearThenKick(fails: boolean) {
      const app = await openApp("activity");
      const { container, client, hold, refuse } = app;
      await vi.waitFor(() => expect(sessions(container).length).toBeGreaterThan(0));
      if (fails) refuse("twitch", "clearActivity");
      const finish = hold("twitch", "clearActivity");
      await click(button(container, "clearActivityHistory"));
      await click(button(container, "confirmClearActivityHistory"));
      const from = client.calls.length;
      await choose("kick", "kick");
      await settle();
      return { ...app, finish, from };
    }

    it("shows its activity meanwhile", async () => {
      const { container, client, finish, from } = await clearThenKick(false);
      expect(activityRead(client, from)).toContain("kick");
      expect(sessions(container).length).toBeGreaterThan(0);
      const clear = button(container, "clearActivityHistory") as HTMLButtonElement | undefined;
      expect(clear?.disabled).toBe(false);
      await finish();
    });

    it.each([false, true])("leaves its page alone when it ends (fails: %s)", async (fails) => {
      const { container, client, finish } = await clearThenKick(fails);
      // Its own question is open.
      await click(button(container, "clearActivityHistory"));
      const ended = client.calls.length;
      await finish();
      expect(sessions(container).length).toBeGreaterThan(0);
      expect(button(container, "confirmClearActivityHistory")).toBeDefined();
      expect(container.textContent).not.toContain(text("clearActivityFailed"));
      await poll();
      expect(new Set(activityRead(client, ended))).toEqual(new Set(["kick"]));
    });

    it("says that it failed when its own account is back on screen", async () => {
      const { container, finish } = await clearThenKick(true);
      await choose("twitch");
      await finish();
      expect(container.textContent).toContain(text("clearActivityFailed"));
    });

    it("does not end a later one of the same account", async () => {
      const { container, hold, finish } = await clearThenKick(false);
      await choose("twitch");
      const second = hold("twitch", "clearActivity");
      await click(button(container, "clearActivityHistory"));
      await click(button(container, "confirmClearActivityHistory"));
      await finish();
      const clear = () =>
        button(container, "confirmClearActivityHistory")
        ?? button(container, "clearActivityHistory");
      expect(clear()?.disabled).toBe(true);
      await second();
      expect(clear()?.disabled).toBe(false);
    });
  });

  it("takes what another window changed while the last one's save is answered", async () => {
    const { container, hold } = await openApp("settings");
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    await choose("twitch");
    await elsewhere("twitch-2", {
      type: "saveSettings",
      settingsPatch: { autoClaim: false, platform: { twitch: { enabled: false } } },
    });
    const saved = hold("twitch", "saveSettings");
    await click(toggle(container, "preferKnownChannelsTitle"));
    const look = hold("twitch-2", "getSnapshot");
    await choose("twitch-2");
    await saved();
    await look();
    for (let polls = 0; polls < 2; polls++) {
      expect(checked(container, "autoClaimTitle")).toBe("false");
      expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("false");
      await poll();
    }
  });

  it("takes what another window changed once an engine that was down is back", async () => {
    const { container, answer } = await openApp("settings");
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    await choose("twitch");
    await elsewhere("twitch-2", { type: "saveSettings", settingsPatch: { autoClaim: false } });
    let down = true;
    answer((id) => {
      if (id === "twitch-2" && down) throw new ControlPlaneError(503, "account_unavailable", "");
      return undefined;
    });
    await choose("twitch-2");
    await settle();
    await poll();
    expect(checked(container, "autoClaimTitle")).toBe("true");
    down = false;
    await poll();
    await settle();
    expect(checked(container, "autoClaimTitle")).toBe("false");
  });

  it.each(["twitch", "kick"])(
    "keeps the toggle of a Twitch Extension through a first look that %s answers late",
    async (slow) => {
      const { container, hold } = await openApp("settings");
      await choose("twitch-2");
      await vi.waitFor(() => expect(loading(container)).toBeNull());
      await elsewhere("twitch", { type: "saveSettings", settingsPatch: { autoClaim: false } });
      const extension = () => container.querySelector('[role="switch"][aria-label="NoPixelV"]');
      const look = hold(slow, "getSnapshot");
      // The check that follows the toggle takes longer than anything here.
      const check = hold("twitch", "tickNow");
      await choose("twitch");
      const before = extension()?.getAttribute("aria-checked");
      const after = String(before !== "true");
      await click(extension());
      await vi.waitFor(() => expect(extension()?.getAttribute("aria-checked")).toBe(after));
      await look();
      expect(extension()?.getAttribute("aria-checked")).toBe(after);
      await poll();
      expect(extension()?.getAttribute("aria-checked")).toBe(after);
      // The look the toggle overtook is not the last one that counts.
      expect(checked(container, "autoClaimTitle")).toBe("false");
      await check();
      expect(extension()?.getAttribute("aria-checked")).toBe(after);
    },
  );

  it("does not wait for the next poll when a late toggle takes the first look of the new one", async () => {
    const { container, hold } = await openApp("settings");
    const extension = () =>
      container.querySelector<HTMLElement>('[role="switch"][aria-label="NoPixelV"]');
    await vi.waitFor(() => expect(extension()).not.toBeNull());
    const toggled = hold("twitch", "setTwitchExtensionEnabled");
    await click(extension());
    const look = hold("twitch-2", "getSnapshot");
    await choose("twitch-2");
    await toggled();
    await look();
    expect(loading(container)).toBeNull();
  });

  it("still shows a refresh under way after a change of platform, until it ends", async () => {
    const { container, hold } = await openApp("queue");
    const refresh = () =>
      container.querySelector<HTMLButtonElement>(`[aria-label="${text("refreshSchedule")}"]`);
    const refreshed = hold("twitch", "tickNow");
    await click(refresh());
    await choose("kick", "kick");
    expect(refresh()?.disabled).toBe(true);
    await refreshed();
    expect(refresh()?.disabled).toBe(false);
  });

  it("shows no press of an account that went while the other platform was on screen", async () => {
    const { container, hold } = await openApp();
    const answer = hold("twitch", "setAutomation");
    await click(runSwitch(container));
    await choose("kick", "kick");
    await elsewhere("twitch-2", {
      type: "setAutomation",
      platform: "twitch",
      enabled: true,
    });
    await fixtureClient().request("DELETE", "/v1/accounts/twitch");
    await poll();
    await settle();
    await choose("twitch-2");
    expect(loading(container)).toBeNull();
    expect(runSwitch(container)?.hasAttribute("data-disabled")).toBe(false);
    expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("true");
    await answer();
    expect(runSwitch(container)?.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the toggle of a Twitch Extension, and its check, with the account it was for", async () => {
    const { container, client, hold } = await openApp("settings");
    const extension = () =>
      container.querySelector<HTMLElement>('[role="switch"][aria-label="NoPixelV"]');
    await vi.waitFor(() => expect(extension()).not.toBeNull());
    const done = hold("twitch", "setTwitchExtensionEnabled");
    await click(extension());
    await choose("twitch-2");
    await vi.waitFor(() => expect(extension()).not.toBeNull());
    await done();
    expect(extension()?.getAttribute("aria-checked")).toBe("false");
    expect(changesSent(client)).toEqual(["twitch setTwitchExtensionEnabled"]);
    await choose("twitch");
    await vi.waitFor(() => expect(extension()?.getAttribute("aria-checked")).toBe("true"));

    // The extension's own page has a switch that waits too.
    await click(container.querySelector('button[data-view="nopixel"]'));
    const first = hold("twitch", "setTwitchExtensionEnabled");
    await click(extension());
    expect(extension()?.hasAttribute("data-disabled")).toBe(true);
    await choose("twitch-2");
    await vi.waitFor(() => expect(extension()?.hasAttribute("data-disabled")).toBe(false));
    const second = hold("twitch-2", "setTwitchExtensionEnabled");
    await click(extension());
    await first();
    expect(extension()?.hasAttribute("data-disabled")).toBe(true);
    await second();
    await vi.waitFor(() => expect(extension()?.hasAttribute("data-disabled")).toBe(false));
  });

  it.each([[["twitch-2"]], [["twitch-2", "kick"]]])(
    "does not stay on the loading line for an account with no engine (stopped: %s)",
    async (stopped) => {
      stopped.forEach(stopFixtureAccount);
      const { container, client } = await openApp();
      await choose("twitch-2");
      await vi.waitFor(() => expect(loading(container)).toBeNull());
      expect(
        container.querySelector("[data-account-switcher]")?.getAttribute("data-account-status"),
      ).toBe("appAccountUnavailable");
      // Whatever is pressed there changes no other account.
      await click(runSwitch(container));
      await settle();
      expect(changesSent(client)).not.toContain("twitch setAutomation");
      await choose("twitch");
      expect(loading(container)).toBeNull();
      expect(
        container.querySelector("[data-account-switcher]")?.getAttribute("data-account-status"),
      ).toBe("accountFarming");
    },
  );

  it("drops a look at the last one that comes late", async () => {
    const { container, hold } = await openApp("settings");
    const late = hold("twitch", "getSnapshot");
    await poll();
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    await click(toggle(container, "autoClaimTitle"));
    expect(checked(container, "autoClaimTitle")).toBe("false");
    await late();
    expect(checked(container, "autoClaimTitle")).toBe("false");
    await poll();
    expect(checked(container, "autoClaimTitle")).toBe("false");
  });

  it("shows the platform's other account once the chosen one is gone, without choosing it", async () => {
    localStorage.setItem("lurkloot.app.popup:selectedAccount", '"twitch-2"');
    const { container, client } = await openApp("settings");
    await click(toggle(container, "autoClaimTitle"));
    await vi.waitFor(() => expect(changesSent(client)).toEqual(["twitch-2 saveSettings"]));
    // Removed in another window.
    await fixtureClient().request("DELETE", "/v1/accounts/twitch-2");
    const from = client.calls.length;
    // A change that comes before the app knows is not made to the other one.
    await click(toggle(container, "preferKnownChannelsTitle"));
    await poll();
    await vi.waitFor(() => expect(checked(container, "autoClaimTitle")).toBe("true"));
    expect(changesSent(client, from).filter((sent) => sent.startsWith("twitch "))).toEqual([]);
    expect(localStorage.getItem("lurkloot.app.popup:selectedAccount")).toBe('"twitch-2"');
    await click(toggle(container, "autoClaimTitle"));
    await vi.waitFor(() => expect(changesSent(client, from).at(-1)).toBe("twitch saveSettings"));
  });

  it("does not complain every few seconds about the activity of one with no engine", async () => {
    stopFixtureAccount("twitch-2");
    const { container, client } = await openApp("activity");
    await choose("twitch-2");
    await poll();
    await settle();
    expect(
      client.calls.some(
        ({ path, body }) => path.includes("/twitch-2/") && (body as Body)?.type === "getActivity",
      ),
    ).toBe(true);
    expect(container.querySelector("[data-app-notice]")).toBeNull();
  });

  it("keeps the Accounts page open, with the row that was open", async () => {
    const { container } = await openApp();
    await click(container.querySelector("[data-account-switcher]"));
    await click(document.querySelector("[data-account-manage]"));
    const page = container.querySelector("[data-accounts]");
    const row = container.querySelector('[data-account-row="kick"]');
    await click(row?.querySelector("[data-account-open]"));
    await choose("twitch-2");
    expect(container.querySelector("[data-accounts]")).toBe(page);
    expect(container.querySelector('[data-account-row="kick"]')).toBe(row);
    expect(row?.querySelector("[data-account-open]")?.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("the poll while an answer is awaited", () => {
  const snapshotsAsked = (client: Client, from: number) =>
    client.calls.slice(from).flatMap(({ path, body }) => {
      const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(path)?.[1];
      return id && (body as Body)?.type === "getSnapshot" ? [id] : [];
    });

  it("asks another account at once, and goes on polling that one", async () => {
    const { container, client, hold } = await openApp("settings");
    const answer = hold("twitch", "getSnapshot", "before");
    await poll();
    let from = client.calls.length;
    // The first account's answer is still awaited, so nobody is asked again.
    await poll();
    expect(snapshotsAsked(client, from)).toEqual([]);

    from = client.calls.length;
    await choose("twitch-2");
    await vi.waitFor(() => expect(loading(container)).toBeNull());
    expect(snapshotsAsked(client, from)).toContain("twitch-2");

    // The one left behind holds back nothing, and shows nowhere when it comes.
    from = client.calls.length;
    await poll();
    expect(snapshotsAsked(client, from)).toEqual(["twitch-2", "kick"]);
    await answer();
    expect(loading(container)).toBeNull();
  });

  it("saves a setting at once", async () => {
    const { container, client, hold } = await openApp("settings");
    const answer = hold("twitch", "getSnapshot", "before");
    await poll();
    const from = client.calls.length;
    await click(toggle(container, "autoClaimTitle"));
    await vi.waitFor(() => expect(changesSent(client, from)).toEqual(["twitch saveSettings"]));
    await answer();
    expect(checked(container, "autoClaimTitle")).toBe("false");
  });
});

describe("the account of each platform", () => {
  const stored = () => localStorage.getItem("lurkloot.app.popup:selectedAccount");

  it("is the one chosen there, also after a look at the other platform", async () => {
    showPlatformSwitch();
    const { container, client } = await openApp("settings");
    await choose("twitch-2");
    const from = client.calls.length;
    await viewPlatform(container, "kick");
    expect(stored()).toBe('"kick"');
    // Both are in the snapshot already, so there is nothing to wait for.
    expect(loading(container)).toBeNull();
    expect(
      container.querySelector("[data-account-switcher]")?.getAttribute("data-account-switcher"),
    ).toBe("kick");
    await viewPlatform(container, "twitch");
    expect(stored()).toBe('"twitch-2"');
    expect(changesSent(client, from)).toEqual([]);
  });

  it("opens on the account viewed last", async () => {
    localStorage.setItem("lurkloot.app.popup:selectedAccount", '"twitch-2"');
    const { client } = await openApp();
    expect(client.calls.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([
      "/v1/accounts/twitch-2/messages",
      "/v1/accounts/kick/messages",
    ]);
  });
});

// A host of the popup that has nothing to show before its accounts answer.
describe("the popup of a host that chooses the account", () => {
  let root: Root | undefined;
  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
  });

  /** A host whose answers are about the account shown when it was asked, so
   * that only the popup keeps them apart. */
  async function mountHost(view?: string, remembers = false) {
    let nopixel = false;
    document.body.innerHTML = '<div id="root"></div>';
    const container = document.getElementById("root")!;
    const demo = createDemoPopupAdapter();
    let selected = "twitch";
    let count = 0;
    // Accounts whose answers come without their key.
    const silent = new Set<string>();
    const holds: Array<[type: string, until: Promise<void>]> = [];
    const heard = new Map<string, RuntimeSnapshot>();
    const adapter: PopupAdapter = {
      ...demo,
      getStorage: async () => ({}),
      hostCapabilities: CLI_HOST_CAPABILITIES,
      requestTwitchExtensionPermission: async () => true,
      ...(remembers ? { knownSnapshot: () => heard.get(selected)! } : {}),
      async send<T>(message: RuntimeMessage): Promise<T> {
        const key = selected;
        const answered = `${key} #${++count}`;
        const index = holds.findIndex(([type]) => type === message.type);
        const [hold] = index < 0 ? [] : holds.splice(index, 1);
        if (message.type === "setTwitchExtensionEnabled") {
          nopixel = message.enabled;
          return { enabled: nopixel } as T;
        }
        const answer = await demo.send<RuntimeSnapshot>(message);
        const { twitchExtensions } = answer.settings ?? {};
        if (twitchExtensions)
          answer.settings = {
            ...answer.settings,
            twitchExtensions: {
              ...twitchExtensions,
              nopixel: { ...twitchExtensions.nopixel, enabled: nopixel },
            },
          };
        await hold?.[1];
        if (!answer?.state) return answer as T;
        const { authHealth, sessions } = answer.state;
        const shown = {
          ...answer,
          accountKeys: { ...(silent.has(key) ? {} : { twitch: key }), kick: "kick" },
          state: {
            ...answer.state,
            authHealth: { ...authHealth, twitch: { status: "healthy" } },
            // In the header whatever the view is, so it tells which answer shows.
            sessions: {
              ...sessions,
              twitch: {
                ...sessions.twitch,
                channel: { ...sessions.twitch.channel!, displayName: answered },
              },
            },
          },
        } as RuntimeSnapshot;
        if (!heard.has(key)) heard.set(key, shown);
        return shown as T;
      },
    };
    const select = async (key: string) => {
      await act(async () => {
        selected = key;
        root ??= createRoot(container);
        root.render(
          <Popup adapter={adapter} windowFrame={{ selection: { key, platform: "twitch" } }} />,
        );
      });
      await settle();
    };
    await select("twitch");
    const shown = () => container.querySelector("[data-window-header]")?.textContent;
    await vi.waitFor(() => expect(shown()).toContain("twitch #"));
    if (view) await click(container.querySelector(`button[data-view="${view}"]`));
    return {
      container,
      select,
      silent,
      shown,
      hold(type: string) {
        let release!: () => void;
        holds.push([type, new Promise<void>((resolve) => (release = resolve))]);
        return async () => {
          await act(async () => release());
          await settle();
        };
      },
    };
  }
  const refresh = (container: Element) =>
    container.querySelector<HTMLButtonElement>(`[aria-label="${text("refreshSchedule")}"]`);

  it.each([
    ["getSnapshot", undefined, poll],
    ["tickNow", "queue", (container: Element) => click(refresh(container))],
    ["setAutomation", "queue", (container: Element) => click(runSwitch(container))],
    [
      "saveSettings",
      "settings",
      (container: Element) => click(toggle(container, "autoClaimTitle")),
    ],
  ] as const)("leaves a late answer to %s about the last one", async (type, view, send) => {
    const { container, select, shown, hold } = await mountHost(view);
    const late = hold(type);
    await send(container);
    await select("twitch-2");
    expect(shown()).toContain("twitch-2 #");
    await late();
    expect(shown()).toContain("twitch-2 #");
  });

  it("leaves a first look that a Twitch Extension's toggle overtook, and takes the next", async () => {
    const { container, select, shown, hold } = await mountHost("settings", true);
    await select("twitch-2");
    const look = hold("getSnapshot");
    await select("twitch");
    const extension = () => container.querySelector('[role="switch"][aria-label="NoPixelV"]');
    await vi.waitFor(() => expect(extension()).not.toBeNull());
    const after = String(extension()?.getAttribute("aria-checked") !== "true");
    const known = shown();
    await click(extension());
    await settle();
    expect(shown()).not.toBe(known);
    const next = shown();
    await look();
    expect(shown()).toBe(next);
    expect(extension()?.getAttribute("aria-checked")).toBe(after);
  });

  it("leaves one that does not say whose it is", async () => {
    const { container, select, silent, shown, hold } = await mountHost();
    silent.add("twitch");
    silent.add("twitch-2");
    const late = hold("tickNow");
    await click(refresh(container));
    const answer = hold("getSnapshot");
    await select("twitch-2");
    expect(container.querySelector("[data-window-loading]")).not.toBeNull();
    await late();
    expect(container.querySelector("[data-window-loading]")).not.toBeNull();
    // Its own comes without a key too, and says what there is to know.
    await answer();
    expect(shown()).toContain("twitch-2 #");
    expect(loading(container)).toBeNull();
  });

  it("leaves one from an earlier look at the same account", async () => {
    const { select, shown, hold } = await mountHost();
    const late = hold("getSnapshot");
    await poll();
    await select("twitch-2");
    await select("twitch");
    const latest = shown();
    await late();
    expect(shown()).toBe(latest);
  });

  it("keeps waiting for the new one's check when the last one's ends", async () => {
    const { container, select, hold } = await mountHost();
    const first = hold("tickNow");
    await click(refresh(container));
    await select("twitch-2");
    expect(refresh(container)?.disabled).toBe(false);
    const second = hold("tickNow");
    await click(refresh(container));
    await first();
    expect(refresh(container)?.disabled).toBe(true);
    await second();
    expect(refresh(container)?.disabled).toBe(false);
  });

  it("drops a diagnostics export of the last one, and waits for the new one", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const container = document.getElementById("root")!;
    const demo = createDemoPopupAdapter();
    const sent: Array<[RuntimeMessage, AccountKeys | undefined]> = [];
    const downloadFile = vi.fn();
    let selected = "twitch";
    let finishExport: (() => void) | undefined;
    let finishSnapshot: (() => void) | undefined;
    const adapter: PopupAdapter = {
      ...demo,
      downloadFile,
      getStorage: async () => ({ "popup:selectedPlatform": "kick" }),
      async send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T> {
        sent.push([message, shown]);
        if (message.type === "exportDiagnostics") {
          await new Promise<void>((resolve) => (finishExport = resolve));
          return { events: [] } as T;
        }
        if (message.type !== "getSnapshot") return demo.send<T>(message);
        const key = selected;
        if (key !== "twitch") await new Promise<void>((resolve) => (finishSnapshot = resolve));
        const snapshot = await demo.send<RuntimeSnapshot>(message);
        return { ...snapshot, accountKeys: { twitch: key, kick: "kick" } } as T;
      },
    };
    const render = (key: string) =>
      act(async () => {
        selected = key;
        root ??= createRoot(container);
        root.render(
          <Popup adapter={adapter} windowFrame={{ selection: { key, platform: "twitch" } }} />,
        );
      });
    await render("twitch");
    const activity = () => container.querySelector('button[data-view="activity"]');
    await vi.waitFor(() => expect(activity()).not.toBeNull());
    await click(activity());
    await click(container.querySelector('[data-activity-view-tab="diagnostics"]'));
    await vi.waitFor(() => expect(button(container, "exportAllDiagnostics")).toBeDefined());
    await click(button(container, "exportAllDiagnostics"));
    // A read of an account's history names the account. The stored platform does
    // not decide.
    expect(sent.at(-1)).toEqual([
      { type: "exportDiagnostics", platform: "twitch" },
      { twitch: "twitch" },
    ]);

    await render("twitch-2");
    expect(container.querySelector("[data-window-loading]")).not.toBeNull();
    await act(async () => finishExport!());
    expect(downloadFile).not.toHaveBeenCalled();
    await act(async () => finishSnapshot!());
    await vi.waitFor(() => expect(activity()).not.toBeNull());
    expect(container.querySelector('[data-activity-view-tab="diagnostics"]')).not.toBeNull();
    expect(
      sent.filter(([{ type }]) => type === "getActivity").map(([, shown]) => shown),
    ).toContainEqual({ twitch: "twitch-2" });
  });
});
