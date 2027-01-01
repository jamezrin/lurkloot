import { ControlPlaneError } from "../src/api";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import en from "@lurkloot/locales/messages/en.json";
import { CLI_UPDATE_GUIDE_URL, COMBINED_DROPS_MEDIA_QUERY } from "@lurkloot/ui";
import { CLI_HOST_CAPABILITIES, createHttpPopupAdapter } from "../src/adapter";
import { createAuthApi } from "../src/auth";
import { loadViewedAccounts } from "../src/viewedAccount";
import { appPreferences, LANGUAGE_STORAGE_KEY, STORAGE_PREFIX } from "../src/preferences";
import {
  DESKTOP_UPDATE_EVENT,
  DESKTOP_UPDATE_PROPERTY,
  INSTALL_UPDATE_FRAGMENT,
} from "../src/desktopHost";
import { PHONE_LAYOUT_QUERY } from "../src/phoneLayout";
import { createTokenPromptBridge } from "../src/tokenPrompt";
import type { WebLoginApi } from "../src/webLogin";
import { replaceFixtureAccount, resetFixture, stopFixtureAccount } from "../fixture/controlPlane";
import { click, mountApp, showPlatformSwitch, unmountApp, viewPlatform } from "./appHarness";
import { fixtureClient } from "./helpers";

const english = en as Record<string, { message: string }>;
const text = (key: string) => english[key]!.message;

beforeEach(() => {
  resetFixture("onePerPlatform");
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  unmountApp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function adapterFor(client = fixtureClient(), onError = vi.fn()) {
  return {
    client,
    onError,
    adapter: createHttpPopupAdapter({
      client,
      accounts: createAuthApi(client),
      viewed: await loadViewedAccounts(appPreferences(localStorage), []),
      version: "2.0.0",
      preferences: appPreferences(localStorage),
      getMessage: () => "",
      uiLanguage: "en-US",
      openLink: vi.fn(),
      onError,
    }),
  };
}

describe("HTTP popup adapter", () => {
  it("declares the CLI host's capabilities", async () => {
    const { adapter } = await adapterFor();
    expect(adapter.hostCapabilities).toBe(CLI_HOST_CAPABILITIES);
    expect(CLI_HOST_CAPABILITIES).toEqual({
      tabs: false,
      twitchExtensions: true,
      credentialExport: false,
      extensionPreferences: false,
      language: true,
      activityHistory: true,
      notificationChannels: true,
      accountSettings: true,
    });
    // Nothing that only the extension can do.
    expect(adapter.exportCredentials).toBeUndefined();
    await expect(adapter.requestTwitchExtensionPermission?.("nopixel")).resolves.toBe(true);
    expect(adapter.resetExtension).toBeUndefined();
    expect(adapter.getPendingOnboarding).toBeUndefined();
    expect(adapter.reviewStore).toBeNull();
  });

  it("posts the message to each account and returns one snapshot", async () => {
    const { adapter, client } = await adapterFor();
    const snapshot = await adapter.send<RuntimeSnapshot>({ type: "getSnapshot" });
    const posts = () => client.calls.filter(({ method }) => method === "POST");
    expect(posts()).toEqual([
      { method: "POST", path: "/v1/accounts/twitch/messages", body: { type: "getSnapshot" } },
      { method: "POST", path: "/v1/accounts/kick/messages", body: { type: "getSnapshot" } },
    ]);
    expect(snapshot.state.campaigns.twitch.length).toBeGreaterThan(0);
    expect(snapshot.state.campaigns.kick.length).toBeGreaterThan(0);
    expect(snapshot.settings.platform.twitch.enabled).toBe(true);
    expect(snapshot.settings.platform.kick.enabled).toBe(true);
    // The list is read once, not before every message.
    client.calls.length = 0;
    await adapter.send({ type: "getSnapshot" });
    expect(client.calls).toHaveLength(2);
  });

  it("reports success once per message, and none of its parts", async () => {
    const client = fixtureClient();
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const adapter = createHttpPopupAdapter({
      client,
      accounts: createAuthApi(client),
      viewed: await loadViewedAccounts(appPreferences(localStorage), []),
      version: "2.0.0",
      preferences: appPreferences(localStorage),
      getMessage: () => "",
      uiLanguage: "en-US",
      openLink: vi.fn(),
      onSuccess,
      onError,
    });
    stopFixtureAccount("kick");
    const snapshot = await adapter.send<RuntimeSnapshot>({ type: "getSnapshot" });
    expect(snapshot.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("splits a save of both platforms, and never sends it to an account that came since", async () => {
    const { adapter, client } = await adapterFor();
    const message = {
      type: "saveSettings",
      settingsPatch: {
        notifyRewardEarned: false,
        platform: { twitch: { alwaysEnterChat: true }, kick: { enabled: false } },
      },
    } as const;
    const requests = () => client.calls.map(({ method, path }) => `${method} ${path}`);
    const before = await adapter.send<RuntimeSnapshot>({ type: "getSnapshot" });
    replaceFixtureAccount("twitch", "twitch-2");
    client.calls.length = 0;
    await expect(adapter.send(message, before.accountKeys)).rejects.toMatchObject({
      code: "unknown_account",
    });
    expect(requests()).toEqual(["POST /v1/accounts/twitch/messages"]);

    const after = await adapter.send<RuntimeSnapshot>({ type: "getSnapshot" });
    expect(after.settings.platform.twitch.alwaysEnterChat).toBe(false);
    client.calls.length = 0;
    const saved = await adapter.send<RuntimeSnapshot>(message, after.accountKeys);
    expect(requests()).toEqual([
      "POST /v1/accounts/twitch-2/messages",
      "POST /v1/accounts/kick/messages",
    ]);
    expect(saved.settings.notifyRewardEarned).toBe(false);
    expect(saved.settings.platform.twitch.alwaysEnterChat).toBe(true);
    expect(saved.settings.platform.twitch.enabled).toBe(true);
    expect(saved.settings.platform.kick.enabled).toBe(false);
  });

  it("keeps the language in localStorage, out of the CLI config, and on every snapshot", async () => {
    const { adapter, client } = await adapterFor();

    const languageOnly = await adapter.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { languageOverride: "es" },
    });
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("es");
    expect(languageOnly.settings.languageOverride).toBe("es");
    // Nothing left to save: the server is only asked for the snapshot.
    expect(client.calls.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
      { type: "getSnapshot" },
      { type: "getSnapshot" },
    ]);

    await adapter.send({
      type: "saveSettings",
      settingsPatch: { languageOverride: "fr", notifyRewardEarned: false },
    });
    expect(client.calls.at(-1)?.body).toEqual({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
    });

    const polled = await adapter.send<RuntimeSnapshot>({ type: "tickNow" });
    expect(polled.settings.languageOverride).toBe("fr");
    expect(polled.settings.notifyRewardEarned).toBe(false);
  });

  it("reports a refused change with serve's code and paths, and rejects", async () => {
    const { adapter, onError } = await adapterFor();
    const message = { type: "saveSettings", settingsPatch: { muteFarmingTabs: false } } as const;
    await expect(adapter.send(message)).rejects.toMatchObject({
      code: "settings_unrepresentable",
      paths: ["muteFarmingTabs"],
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "settings_unrepresentable" }),
      message,
    );
  });

  it("keeps UI preferences under its own prefix in localStorage", async () => {
    const { adapter } = await adapterFor();
    await adapter.setStorage({ selectedPlatform: "kick" });
    expect(localStorage.getItem(`${STORAGE_PREFIX}selectedPlatform`)).toBe('"kick"');
    await expect(adapter.getStorage("selectedPlatform")).resolves.toEqual({
      selectedPlatform: "kick",
    });
    await expect(adapter.getStorage("missing")).resolves.toEqual({});
  });
});

async function openAllAccountsSettings(container: Element) {
  await click(container.querySelector('button[data-view="settings"]'));
  await click(container.querySelector('[data-settings-scope="all"]'));
}

describe("app over the control plane", () => {
  it("shows one Drops destination in both menus when a short window combines the cards", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_LAYOUT_QUERY || query === COMBINED_DROPS_MEDIA_QUERY,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const { container } = await mountApp(fixtureClient());
    expect(container.querySelector('[data-drops-section="games"]')).not.toBeNull();
    const nav = container.querySelector("[data-phone-nav]")!;
    expect(nav.querySelector('[data-view="games"]')).toBeNull();
    expect(nav.querySelector("[aria-current]")?.textContent).toBe(text("navGroupDrops"));
    await click(container.querySelector("[data-phone-menu]"));
    const drawer = container.querySelector("[data-phone-drawer]")!;
    expect(drawer.querySelector('[data-view="games"]')).toBeNull();
    expect(drawer.querySelector('[data-view="queue"]')?.textContent).toContain(
      text("navGroupDrops"),
    );
  });

  it("keeps the drawer closed after leaving and returning to the phone layout", async () => {
    const phone = Object.assign(new EventTarget(), { matches: true });
    vi.stubGlobal("matchMedia", (query: string) =>
      query === PHONE_LAYOUT_QUERY ? phone : Object.assign(new EventTarget(), { matches: false }),
    );
    const { container } = await mountApp(fixtureClient());
    await click(container.querySelector("[data-phone-menu]"));
    expect(container.querySelector("[data-phone-drawer]")).not.toBeNull();
    for (const matches of [false, true]) {
      await act(async () => {
        phone.matches = matches;
        phone.dispatchEvent(new Event("change"));
      });
      expect(container.querySelector("[data-phone-drawer]")).toBeNull();
    }
    expect(container.querySelector("[data-phone-menu]")?.getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("uses a temporary phone drawer that closes on navigation or backdrop tap", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_LAYOUT_QUERY,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const { container } = await mountApp(fixtureClient());
    const toggle = () => container.querySelector("[data-phone-menu]");
    expect(container.querySelector("#window-sidebar")).toBeNull();
    expect(container.querySelectorAll("[data-phone-nav] button")).toHaveLength(4);
    expect(toggle()?.closest("[data-window-header]")).not.toBeNull();
    expect(container.querySelector("[data-frame-content] [data-title-row] h1")).not.toBeNull();
    expect(container.querySelector("[data-phone-nav] [data-phone-menu]")).toBeNull();
    expect(container.querySelector("[data-android-controls]")).toBeNull();
    await click(container.querySelector('[data-phone-nav] [data-view="games"]'));
    expect(
      container.querySelector('[data-phone-nav] [data-view="games"]')?.getAttribute("aria-current"),
    ).toBe("page");
    const backdrop = () => container.querySelector("[data-sidebar-backdrop]");
    await click(toggle());
    const dialog = container.querySelector<HTMLDialogElement>("dialog[data-phone-drawer]");
    expect(dialog?.open).toBe(true);
    expect(dialog?.querySelector("[data-sidebar-entries] [data-account-switcher]")).not.toBeNull();
    await click(container.querySelector("[data-account-switcher]"));
    expect(dialog?.querySelector("[data-account-menu]")).not.toBeNull();
    expect(backdrop()).not.toBeNull();
    expect(dialog?.contains(document.activeElement)).toBe(true);
    await act(async () => {
      dialog?.dispatchEvent(new Event("cancel"));
    });
    expect(document.activeElement).toBe(toggle());
    await click(toggle());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    const dismiss = container.querySelector("#window-sidebar [data-phone-close]");
    expect(dismiss?.getAttribute("aria-label")).toBe(text("appDismiss"));
    expect(document.activeElement).toBe(dismiss);
    expect(toggle()?.closest("[inert]")).not.toBeNull();
    expect(container.querySelector("[data-phone-nav]")?.hasAttribute("inert")).toBe(true);
    await click(dismiss);
    expect(backdrop()).toBeNull();
    expect(document.activeElement).toBe(toggle());
    await click(container.querySelector('[data-phone-nav] [data-view="queue"]'));
    expect(backdrop()).toBeNull();
    expect(
      container.querySelector("[data-phone-nav] [aria-current]")?.getAttribute("data-view"),
    ).toBe("queue");
    await click(toggle());
    await click(backdrop());
    expect(document.activeElement).toBe(toggle());
    expect(backdrop()).toBeNull();
    await click(toggle());
    await click(container.querySelector('#window-sidebar button[data-view="settings"]'));
    expect(container.querySelector("#window-sidebar")).toBeNull();
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle());
    expect(backdrop()).toBeNull();
  });

  it("offers native service controls only in the Android shell", async () => {
    const marker = document.createElement("meta");
    marker.name = "lurkloot-android";
    marker.content = "Stop LurkLoot";
    marker.dataset.updates = "Check for updates";
    document.head.append(marker);
    try {
      const { container } = await mountApp(fixtureClient());
      expect(
        container.querySelector('[data-android-controls] a[href="/android/stop"]')?.textContent,
      ).toBe("Stop LurkLoot");
      expect(
        container.querySelector('[data-android-controls] a[href="/android/updates"]')?.textContent,
      ).toBe("Check for updates");
      expect(
        container.querySelector('[data-android-controls] a[href="/android/notifications"]'),
      ).not.toBeNull();
    } finally {
      marker.remove();
    }
  });

  it("starts expanded on desktop and restores the chosen theme and sidebar after relaunch", async () => {
    vi.stubGlobal("lurklootDesktop", {});
    const disk: Record<string, unknown> = {};
    const edits: unknown[] = [];
    const launch = async () => {
      const client = fixtureClient();
      const request = client.request;
      client.request = async <T,>(
        method: "GET" | "POST" | "DELETE",
        path: string,
        body?: unknown,
      ) => {
        if (path === "/v1/preferences") {
          if (method === "POST") {
            for (const [key, raw] of Object.entries(body as Record<string, unknown>)) {
              if (key === "appearance") {
                const patch = raw as object;
                edits.push(patch);
                disk[key] = { ...(disk[key] as object), ...patch };
              } else disk[key] = raw;
            }
          }
          return structuredClone(disk) as T;
        }
        const result = await request<T>(method, path, body);
        return path === "/v1/accounts" ? { ...result, serverPreferences: true } : result;
      };
      const { container } = await mountApp(client);
      const toggle = () => container.querySelector("[data-sidebar-toggle]");
      return { container, toggle };
    };
    const first = await launch();
    expect(first.toggle()?.getAttribute("aria-expanded")).toBe("true");
    await click(first.toggle());
    await openAllAccountsSettings(first.container);
    const themeButton = (label: string) =>
      [...first.container.querySelectorAll('[data-tour="themes"] button')].find(
        (button) => button.textContent?.trim() === label,
      );
    await vi.waitFor(() => expect(themeButton(text("themeAlwaysDark"))).toBeDefined());
    await click(themeButton(text("themeAlwaysDark")));
    await click(themeButton("Overworld"));
    expect(edits).toEqual([{ mode: "dark" }, { dark: "overworld" }]);
    expect(localStorage.length).toBe(0);
    unmountApp();
    const second = await launch();
    expect(second.toggle()?.getAttribute("aria-expanded")).toBe("false");
    await vi.waitFor(() => expect(document.documentElement.dataset.theme).toBe("overworld"));
    await click(second.toggle());
    unmountApp();
    const third = await launch();
    expect(third.toggle()?.getAttribute("aria-expanded")).toBe("true");
    await vi.waitFor(() => expect(document.documentElement.dataset.theme).toBe("overworld"));
  });

  it("shows no extension-only control anywhere", async () => {
    const { container } = await mountApp();

    // The rail lists a Twitch Extension provider once it is switched on, and
    // the fixture has none on, so no Extensions group yet. Accounts is there.
    expect(container.querySelector('[data-rail-group="navExtensions"]')).toBeNull();
    expect(container.querySelector('button[data-view="nopixel"]')).toBeNull();
    // Fortnite is retired: its extension is gone from Twitch.
    expect(container.querySelector('button[data-view="fortnite"]')).toBeNull();
    expect(container.querySelector("[data-account-switcher]")).not.toBeNull();
    // No tips, rate or star nudges, update notice or onboarding tour.
    expect(container.textContent).not.toContain(text("rateNudgeTitle"));

    await click(container.querySelector('button[data-view="settings"]'));
    await vi.waitFor(() =>
      expect(container.querySelector('[id="settings-section-general.drops"]')).not.toBeNull(),
    );
    expect(container.querySelector('[id="settings-section-twitch.extensions"]')).not.toBeNull();
    const ofAccount = container.textContent ?? "";
    await click(container.querySelector('[data-settings-scope="all"]'));
    const ofAll = container.textContent ?? "";
    for (const key of [
      "tablessTitle",
      "autoCloseTabsTitle",
      "muteTabsTitle",
      "keepVideosUnmutedTitle",
      "adFocusTitle",
      "pauseManualTitle",
      "autoStartTitle",
      "hideTipsTitle",
      "inPagePanelTitle",
      "diagnosticLoggingTitle",
      "cliExportButton",
      "cliExportTitle",
    ]) {
      expect(ofAccount, key).not.toContain(text(key));
      expect(ofAll, key).not.toContain(text(key));
    }
    expect(container.querySelector('[id="settings-section-general.farmingTabs"]')).toBeNull();
    // The language is the app's own, so its picker stays.
    expect(ofAll).toContain(text("settingsLanguageTitle"));

    // The CLI keeps an activity history (#1088), so Activity is the log, with
    // no diagnostics stream: the CLI keeps diagnostics in its log only.
    await click(container.querySelector('button[data-view="activity"]'));
    expect(container.querySelector("[data-activity-summary]")).toBeNull();
    expect(container.querySelector("[data-activity-view-tab]")).toBeNull();
    expect(container.textContent).not.toContain(text("exportAllDiagnostics"));
  });

  it("pages and clears the CLI's activity history over HTTP", async () => {
    const { container, client } = await mountApp();
    const sent = () =>
      client.calls.map((call) => (call.body as { type?: string } | undefined)?.type);

    await click(container.querySelector('button[data-view="activity"]'));
    await vi.waitFor(() => {
      expect(sent()).toContain("getActivity");
      expect(sent()).toContain("getActivitySessions");
    });
    // The history's sessions and rows, drawn by the popup's own Activity log.
    const sessions = () => container.querySelectorAll("[data-activity-session]");
    await vi.waitFor(() => expect(sessions().length).toBeGreaterThan(0));
    // The open session's point tally, from getActivitySessions.
    expect([...sessions()].map((session) => session.textContent).join(" ")).toContain(
      "RivalsPilot",
    );
    const clear = () =>
      [...container.querySelectorAll("button")].find((button) =>
        [text("clearActivityHistory"), text("confirmClearActivityHistory")].includes(
          button.textContent ?? "",
        ),
      );
    await click(clear());
    await click(clear());
    await vi.waitFor(() => expect(sent()).toContain("clearActivity"));
    await vi.waitFor(() => expect(sessions()).toHaveLength(0));
  });

  it("enables NoPixelV in Settings through the control plane, then lists it", async () => {
    const { container, client } = await mountApp();
    await click(container.querySelector('button[data-view="settings"]'));
    const toggle = () =>
      container.querySelector(
        '[id="settings-section-twitch.extensions"] [role="switch"][aria-label="NoPixelV"]',
      );
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("false"));
    await click(toggle());
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("true"));
    expect(client.calls).toContainEqual({
      method: "POST",
      path: "/v1/accounts/twitch/messages",
      body: { type: "setTwitchExtensionEnabled", provider: "nopixel", enabled: true },
    });
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-view="nopixel"]')).not.toBeNull(),
    );
  });

  it("saves a Discord webhook and sends a test message through the control plane", async () => {
    const webhook = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";
    const { container, client } = await mountApp();
    await openAllAccountsSettings(container);
    const input = () =>
      container.querySelector('[data-notification-field="webhookUrl"]') as HTMLInputElement | null;
    await vi.waitFor(() => expect(input()).not.toBeNull());
    expect(input()!.disabled).toBe(false);
    await act(async () => {
      const field = input()!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        webhook,
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(client.calls).toContainEqual({
        method: "POST",
        path: "/v1/accounts/twitch/messages",
        body: {
          type: "saveSettings",
          settingsPatch: { notifications: { discord: { webhookUrl: webhook } } },
        },
      }),
    );
    const test = () =>
      container.querySelector("[data-notification-test]") as HTMLButtonElement | null;
    await vi.waitFor(() => expect(test()?.disabled).toBe(false));
    await click(test());
    await vi.waitFor(() =>
      expect(container.querySelector("[data-notification-status]")?.textContent).toBe(
        text("notificationChannelTestSent"),
      ),
    );
  });

  it("shows that a saved token did not follow its address to another server", async () => {
    const { container } = await mountApp();
    await openAllAccountsSettings(container);
    const channel = () =>
      container.querySelector('[data-notification-channel="ntfy"]') as HTMLElement;
    const field = (key: string) =>
      channel().querySelector(`[data-notification-field="${key}"]`) as HTMLInputElement;
    const enter = (key: string, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field(key),
          value,
        );
        field(key).dispatchEvent(new Event("input", { bubbles: true }));
        field(key).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
    await vi.waitFor(() => expect(channel()).not.toBeNull());
    await enter("topicUrl", "https://ntfy.example/drops-4711");
    await enter("accessToken", "tk_AbCdEf0123456789AbCdEf0123456");
    await vi.waitFor(() => expect(field("accessToken").value).toMatch(/^•+$/));
    await enter("topicUrl", "https://other.example/drops-4711");
    await vi.waitFor(() => expect(field("accessToken").value).toBe(""));
    expect(field("topicUrl").value).not.toBe("");
    expect(channel().querySelector("[data-notification-status]")?.textContent).toBe(
      text("notificationChannelSecretRemoved"),
    );
  });

  it("never saves a token for the previous server when the new address was not saved", async () => {
    const client = fixtureClient();
    const request = client.request;
    let busy = false;
    const saves: unknown[] = [];
    client.request = ((method, path, body) => {
      const message = body as { type?: string; settingsPatch?: { notifications?: unknown } };
      if (message?.type === "saveSettings") {
        saves.push(message.settingsPatch?.notifications);
        if (busy) return Promise.reject(new ControlPlaneError(503, "config_busy", "busy"));
      }
      return request(method, path, body);
    }) as typeof client.request;
    const { container } = await mountApp(client);
    await openAllAccountsSettings(container);
    const channel = () =>
      container.querySelector('[data-notification-channel="ntfy"]') as HTMLElement;
    const field = (key: string) =>
      channel().querySelector(`[data-notification-field="${key}"]`) as HTMLInputElement;
    const enter = (key: string, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field(key),
          value,
        );
        field(key).dispatchEvent(new Event("input", { bubbles: true }));
        field(key).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
    const status = () => channel().querySelector("[data-notification-status]")?.textContent;
    await vi.waitFor(() => expect(channel()).not.toBeNull());
    await enter("topicUrl", "https://ntfy.example/drops-4711");
    await vi.waitFor(() => expect(field("topicUrl").value).toMatch(/^•+$/));
    busy = true;
    await enter("topicUrl", "https://other.example/drops-4711");
    await vi.waitFor(() => expect(status()).toContain(text("notificationChannelNtfyTopicUrl")));
    expect(field("topicUrl").value).toBe("https://other.example/drops-4711");
    busy = false;
    await enter("accessToken", "tk_AbCdEf0123456789AbCdEf0123456");
    await vi.waitFor(() => expect(field("accessToken").value).toMatch(/^•+$/));
    expect(saves.at(-1)).toEqual({
      ntfy: {
        topicUrl: "https://other.example/drops-4711",
        accessToken: "tk_AbCdEf0123456789AbCdEf0123456",
      },
    });
    expect(field("topicUrl").value).toMatch(/^•+$/);
    expect(status()).toBe("");
  });

  it("keeps a Discord webhook set by serve's environment read-only", async () => {
    const client = fixtureClient();
    const request = client.request;
    client.request = (async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
      const answer = await request(method, path, body);
      return method === "GET" && path === "/v1/accounts"
        ? {
            ...(answer as object),
            notificationChannels: { discord: { environmentFields: ["webhookUrl"] } },
          }
        : answer;
    }) as typeof client.request;
    const { container } = await mountApp(client);
    await openAllAccountsSettings(container);
    await vi.waitFor(() =>
      expect(container.querySelector('[data-notification-field="webhookUrl"]')).not.toBeNull(),
    );
    const input = container.querySelector(
      '[data-notification-field="webhookUrl"]',
    ) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(container.querySelector("[data-notification-status]")?.textContent).toBe(
      text("notificationChannelEnvironmentNote").replace("$1", "LURKLOOT_DISCORD_WEBHOOK_URL"),
    );
  });

  it("polls the snapshot over HTTP at the popup's five-second cadence", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { client } = await mountApp();
    const snapshots = () =>
      client.calls.filter(
        (call) =>
          call.path === "/v1/accounts/twitch/messages"
          && (call.body as { type?: string } | undefined)?.type === "getSnapshot",
      ).length;
    const before = snapshots();

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await vi.waitFor(() => expect(snapshots()).toBe(before + 1));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await vi.waitFor(() => expect(snapshots()).toBe(before + 2));
    // The list as often, for the status of the accounts that are not shown.
    expect(client.calls.filter((call) => call.path === "/v1/accounts")).toHaveLength(3);
  });

  it("keeps Twitch's campaigns on screen when Kick's account is not running", async () => {
    stopFixtureAccount("kick");
    showPlatformSwitch();
    const { container } = await mountApp();
    const status = () => container.querySelector("[data-automation-state]");
    await vi.waitFor(() => expect(status()?.getAttribute("data-automation-state")).toBe("running"));
    await viewPlatform(container, "kick");
    await vi.waitFor(() =>
      expect(status()?.getAttribute("data-automation-state")).toBe("unavailable"),
    );
  });

  describe("each account's own campaign order", () => {
    beforeEach(showPlatformSwitch);

    const order = (container: Element) =>
      container.querySelector<HTMLElement>("[data-queue-strategy]")?.dataset.value;
    const choose = async (container: Element, value: string) => {
      await click(container.querySelector("[data-queue-strategy]"));
      await click(
        [...document.querySelectorAll<HTMLElement>("[role=option]")].find(
          (option) => option.dataset.value === value,
        ),
      );
    };
    const isSave = (body: unknown) =>
      (body as { type?: string } | undefined)?.type === "saveSettings";

    it("shows and saves the viewed account's", async () => {
      const { container, client } = await mountApp();
      await vi.waitFor(() => expect(order(container)).toBe("ending_soonest"));
      await viewPlatform(container, "kick");
      expect(order(container)).toBe("lowest_availability");
      await viewPlatform(container, "twitch");
      await choose(container, "lowest_availability");
      await viewPlatform(container, "kick");
      await choose(container, "ending_soonest");
      const saves = () => client.calls.filter(({ body }) => isSave(body));
      await vi.waitFor(() => expect(saves()).toHaveLength(2));
      // Each goes to its own account, which alone ticks.
      expect(saves().map(({ path, body }) => [path, body])).toEqual(
        (
          [
            ["twitch", "lowest_availability"],
            ["kick", "ending_soonest"],
          ] as const
        ).map(([platform, priorityMode]) => [
          `/v1/accounts/${platform}/messages`,
          {
            type: "saveSettings",
            settingsPatch: { priorityMode },
            tickAfterSave: true,
            tickAfterSavePlatforms: [platform],
          },
        ]),
      );
      expect(order(container)).toBe("ending_soonest");
      await viewPlatform(container, "twitch");
      expect(order(container)).toBe("lowest_availability");
    });

    it("never shows Kick's failed change on Twitch, and takes it back on Kick", async () => {
      const client = fixtureClient();
      const request = client.request;
      let failing = false;
      let fail: (() => void) | undefined;
      client.request = (async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
        if (!failing || !isSave(body)) return request(method, path, body);
        await new Promise<void>((resolve) => {
          fail = resolve;
        });
        throw new ControlPlaneError(500, "internal_error", "not saved");
      }) as typeof client.request;
      const { container } = await mountApp(client);
      // Both accounts start the same, so Kick's change would show on Twitch.
      await choose(container, "lowest_availability");
      await viewPlatform(container, "kick");
      expect(order(container)).toBe("lowest_availability");
      failing = true;
      await choose(container, "ending_soonest");
      expect(order(container)).toBe("ending_soonest");
      await viewPlatform(container, "twitch");
      expect(order(container)).toBe("lowest_availability");
      await vi.waitFor(() => expect(fail).toBeDefined());
      // The save itself rejects, beside the notice that it failed.
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        await act(async () => fail!());
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      } finally {
        process.off("unhandledRejection", unhandled);
      }
      expect(unhandled).toHaveBeenCalledTimes(1);
      expect(order(container)).toBe("lowest_availability");
      await viewPlatform(container, "kick");
      await vi.waitFor(() => expect(order(container)).toBe("lowest_availability"));
    });
  });

  it("opens Accounts from the status line's Sign in action", async () => {
    showPlatformSwitch();
    const { container } = await mountApp();
    // The fixture leaves Kick signed out.
    await viewPlatform(container, "kick");
    await vi.waitFor(() =>
      expect(container.querySelector('[data-auth-action="kick"]')).not.toBeNull(),
    );
    await click(container.querySelector('[data-auth-action="kick"]'));
    await vi.waitFor(() => expect(container.querySelector("[data-accounts]")).not.toBeNull());
    expect(
      container.querySelector('[data-add-account] [data-add-platform="kick"][aria-pressed="true"]'),
    ).not.toBeNull();
  });
});

describe("the sign-in prompt", () => {
  const webLogin = (): WebLoginApi => ({
    status: vi.fn(async () => ({
      available: true,
      method: "password" as const,
      signedIn: false,
    })),
    signIn: vi.fn(async () => ({ ok: true as const })),
    setUp: vi.fn(async () => ({ ok: true as const })),
    chooseToken: vi.fn(async () => ({ ok: true as const })),
    signOut: vi.fn(async () => ({ ok: true as const })),
  });
  const prompt = async (tokens: ReturnType<typeof createTokenPromptBridge>) => {
    await act(async () => {
      void tokens.prompt("required");
    });
  };

  it("asks a browser for the password once one is set", async () => {
    const tokens = createTokenPromptBridge();
    const api = webLogin();
    const { container } = await mountApp(fixtureClient(), tokens, api);
    await prompt(tokens);
    await vi.waitFor(() =>
      expect(container.querySelector("dialog")?.getAttribute("data-sign-in")).toBe("password"),
    );
    expect(api.status).toHaveBeenCalled();
  });

  it.each([
    ["before the app is connected", () => true],
    [
      "while the first snapshot loads",
      (body: unknown) => (body as { type?: string } | undefined)?.type === "getSnapshot",
    ],
  ])("stops the loading mark behind it %s", async (_, waits) => {
    const tokens = createTokenPromptBridge();
    const fixture = fixtureClient();
    let answer = () => {};
    const signedIn = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const client: typeof fixture = {
      ...fixture,
      request: async (...request) => {
        if (waits(request[2])) await signedIn;
        return fixture.request(...request);
      },
    };
    const mounted = mountApp(client, tokens, webLogin());
    const turning = () =>
      document.querySelector("main[data-window-loading]")?.querySelector(".lurk-mark-turning");
    await vi.waitFor(() => expect(turning()).toBeInstanceOf(Element));
    await prompt(tokens);
    expect(document.querySelector("dialog")).not.toBeNull();
    expect(turning()).toBeNull();
    answer();
    await mounted;
  });

  it("asks the desktop window for the token alone, as before", async () => {
    vi.stubGlobal("lurklootDesktop", {});
    const tokens = createTokenPromptBridge();
    const api = webLogin();
    const { container } = await mountApp(fixtureClient(), tokens, api);
    await prompt(tokens);
    const dialog = container.querySelector("dialog");
    expect(dialog?.getAttribute("data-sign-in")).toBe("token");
    expect(container.querySelector("[data-use-password]")).toBeNull();
    expect(container.querySelector("[data-password-input]")).toBeNull();
    expect(api.status).not.toHaveBeenCalled();
  });

  it("puts this page's sign-in in Settings after Appearance, and not in the desktop app", async () => {
    const sections = (container: Element) =>
      [...container.querySelectorAll('[id^="settings-section-general."]')].map((section) =>
        section.id.replace("settings-section-", ""),
      );
    const browser = await mountApp(fixtureClient(), createTokenPromptBridge(), webLogin());
    await openAllAccountsSettings(browser.container);
    await vi.waitFor(() => expect(sections(browser.container)).toContain("general.signIn"));
    expect(sections(browser.container).slice(0, 2)).toEqual([
      "general.appearance",
      "general.signIn",
    ]);
    expect(browser.container.querySelector("[data-sign-in-method]")).not.toBeNull();
    unmountApp();

    vi.stubGlobal("lurklootDesktop", {});
    const api = webLogin();
    const desktop = await mountApp(fixtureClient(), createTokenPromptBridge(), api);
    await openAllAccountsSettings(desktop.container);
    await vi.waitFor(() => expect(sections(desktop.container)).toContain("general.appearance"));
    expect(sections(desktop.container)).not.toContain("general.signIn");
    expect(api.status).not.toHaveBeenCalled();
  });

  it("leaves sign-in out of Settings where serve has none", async () => {
    const api = webLogin();
    api.status = vi.fn(async () => ({ available: false, method: null, signedIn: false }));
    const { container } = await mountApp(fixtureClient(), createTokenPromptBridge(), api);
    await openAllAccountsSettings(container);
    await vi.waitFor(() => expect(api.status).toHaveBeenCalled());
    expect(container.querySelector('[id="settings-section-general.signIn"]')).toBeNull();
  });
});

describe("desktop app updates (#1028)", () => {
  function report(detail: unknown) {
    act(() => {
      window.dispatchEvent(new CustomEvent(DESKTOP_UPDATE_EVENT, { detail }));
    });
  }

  it("shows nothing until the desktop app reports an update", async () => {
    const { container } = await mountApp();
    expect(container.querySelector("[data-desktop-update]")).toBeNull();
    // A malformed report is ignored.
    report({ status: "ready" });
    report({ status: "elsewhere", version: "2.1.0" });
    expect(container.querySelector("[data-desktop-update]")).toBeNull();
  });

  it("offers the install, and asks the desktop app for it only when clicked", async () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    const { container } = await mountApp();
    report({ status: "ready", version: "2.1.0" });
    const bar = container.querySelector('[data-desktop-update="ready"]');
    expect(bar?.textContent).toContain(text("appDesktopUpdateReady").replace("$1", "2.1.0"));
    expect(open).not.toHaveBeenCalled();
    await click(container.querySelector("[data-desktop-update-install]"));
    expect(open).toHaveBeenCalledWith(
      `https://lurkloot.jamezrin.com/guide/headless/desktop#${INSTALL_UPDATE_FRAGMENT}`,
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("keeps the update out of the sidebar's corner, stacked with the app's notices", async () => {
    const { container } = await mountApp();
    report({ status: "ready", version: "2.1.0" });
    const bar = container.querySelector("[data-desktop-update]");
    const corner = container.querySelector("[data-app-notices]");
    expect(corner?.contains(bar)).toBe(true);
    // The sidebar and its account switcher are at the window's start.
    expect(corner?.className).toContain("end-4");
    expect(corner?.className).not.toContain("start-4");
    expect(bar?.className).not.toContain("fixed");
  });

  it("shows an update the desktop app reported before the app mounted", async () => {
    Reflect.set(window, DESKTOP_UPDATE_PROPERTY, { status: "ready", version: "2.1.0" });
    try {
      const { container } = await mountApp();
      expect(container.querySelector('[data-desktop-update="ready"]')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(window, DESKTOP_UPDATE_PROPERTY);
    }
  });

  it("shows the install's progress and a failure that can be tried again", async () => {
    const { container } = await mountApp();
    report({ status: "installing", version: "2.1.0" });
    expect(container.querySelector('[data-desktop-update="installing"]')?.textContent).toContain(
      text("appDesktopUpdateInstalling").replace("$1", "2.1.0"),
    );
    expect(container.querySelector("[data-desktop-update-install]")).toBeNull();
    report({ status: "failed", version: "2.1.0" });
    expect(container.querySelector('[data-desktop-update="failed"]')?.textContent).toContain(
      text("appDesktopUpdateFailed").replace("$1", "2.1.0"),
    );
    expect(container.querySelector("[data-desktop-update-install]")).not.toBeNull();
  });
});

describe("a newer version of the CLI (#1452)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const release = (version: string) => vi.stubEnv("LURKLOOT_FIXTURE_UPDATE", version);
  const noticeOf = (container: Element) => container.querySelector("[data-update-available]");
  const dismiss = (container: Element) =>
    click(
      noticeOf(container)?.querySelector(`button[aria-label="${text("updateNoticeDismiss")}"]`),
    );

  it("shows nothing until serve names one, and then without a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = await mountApp();
    expect(noticeOf(container)).toBeNull();
    release("9.1.0");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(noticeOf(container)?.textContent).toContain(
      text("appUpdateAvailable").replace("$1", "9.1.0"),
    );
  });

  it("links to what changed and to how to update, in the corner of the app's notices", async () => {
    release("9.1.0");
    const { container } = await mountApp();
    const notice = noticeOf(container)!;
    expect(notice.closest("[data-app-notices]")).not.toBeNull();
    // Links and a button, which the keyboard reaches.
    expect(
      [...notice.querySelectorAll("a")].map(({ textContent, href, target, rel }) => ({
        textContent,
        href,
        target,
        rel,
      })),
    ).toEqual([
      {
        textContent: text("updateNoticeAction"),
        href: "https://github.com/jamezrin/lurkloot/releases/tag/v9.1.0",
        target: "_blank",
        rel: "noreferrer noopener",
      },
      {
        textContent: text("appUpdateHow"),
        href: CLI_UPDATE_GUIDE_URL,
        target: "_blank",
        rel: "noreferrer noopener",
      },
    ]);
  });

  it("stays dismissed after a reload, until a later version is out", async () => {
    release("9.1.0");
    const first = await mountApp();
    await dismiss(first.container);
    expect(noticeOf(first.container)).toBeNull();
    unmountApp();

    const again = await mountApp();
    expect(noticeOf(again.container)).toBeNull();
    unmountApp();

    release("9.2.0");
    const later = await mountApp();
    expect(noticeOf(later.container)?.textContent).toContain("9.2.0");
  });

  it("is dismissed in every browser when serve keeps the preferences", async () => {
    release("9.1.0");
    let saved: Record<string, unknown> = {};
    const shared = () => {
      const client = fixtureClient();
      const request = client.request;
      client.request = async <T,>(
        method: "GET" | "POST" | "DELETE",
        path: string,
        body?: unknown,
      ) => {
        if (path === "/v1/preferences") {
          if (method === "POST") saved = { ...saved, ...(body as object) };
          return saved as T;
        }
        const result = await request<T>(method, path, body);
        return path === "/v1/accounts" ? { ...result, serverPreferences: true } : result;
      };
      return client;
    };
    const { container } = await mountApp(shared());
    await dismiss(container);
    expect(saved).toEqual({ dismissedUpdate: "9.1.0" });
    unmountApp();
    localStorage.clear();
    const elsewhere = await mountApp(shared());
    expect(noticeOf(elsewhere.container)).toBeNull();
  });

  // As after any other save: the answer has what could not be read at the start.
  it("shows the server's language once dismissing it brings that back", async () => {
    release("9.1.0");
    const client = fixtureClient();
    const request = client.request;
    client.request = async <T,>(
      method: "GET" | "POST" | "DELETE",
      path: string,
      body?: unknown,
    ) => {
      if (path === "/v1/preferences") {
        if (method === "GET") throw new ControlPlaneError(500, "internal_error", "unavailable");
        return { ...(body as object), language: "ar" } as T;
      }
      const result = await request<T>(method, path, body);
      return path === "/v1/accounts" ? { ...result, serverPreferences: true } : result;
    };
    const { container } = await mountApp(client);
    expect(document.documentElement.lang).toBe("en");
    await dismiss(container);
    expect(noticeOf(container)).toBeNull();
    await vi.waitFor(() => expect(document.documentElement.lang).toBe("ar"));
  });

  it("goes away when dismissed even if that cannot be saved", async () => {
    release("9.1.0");
    const { container } = await mountApp();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage is full");
    });
    try {
      await dismiss(container);
      expect(noticeOf(container)).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

it("mounts the frame and can still save when the preferences request fails", async () => {
  const client = fixtureClient();
  const request = client.request;
  const saves: unknown[] = [];
  client.request = async <T,>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
    if (path === "/v1/preferences") {
      if (method === "GET") throw new ControlPlaneError(500, "internal_error", "unavailable");
      saves.push(body);
      return { language: "ar" } as T;
    }
    const result = await request<T>(method, path, body);
    return path === "/v1/accounts" ? { ...result, serverPreferences: true } : result;
  };
  const { container } = await mountApp(client);
  expect(container.querySelector("[data-app-notice]")).not.toBeNull();
  await click(container.querySelector("[data-sidebar-toggle]"));
  expect(saves).toHaveLength(1);
  await vi.waitFor(() => expect(document.documentElement.lang).toBe("ar"));
  expect(document.documentElement.dir).toBe("rtl");
});

it("still saves farming settings when language persistence fails", async () => {
  const client = fixtureClient();
  const preferences = appPreferences(localStorage);
  vi.spyOn(preferences, "setLanguage").mockRejectedValue(new Error("disk full"));
  const adapter = createHttpPopupAdapter({
    client,
    accounts: createAuthApi(client),
    viewed: await loadViewedAccounts(appPreferences(localStorage), []),
    preferences,
    version: "1",
    getMessage: () => "",
    uiLanguage: "en",
    openLink: vi.fn(),
  });
  await expect(
    adapter.send({
      type: "saveSettings",
      settingsPatch: { languageOverride: "es", notifyRewardEarned: false },
    }),
  ).rejects.toThrow("disk full");
  expect(client.calls.find(({ method }) => method === "POST")?.body).toEqual({
    type: "saveSettings",
    settingsPatch: { notifyRewardEarned: false },
  });
  expect(preferences.language()).toBe("browser");
});
