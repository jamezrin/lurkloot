import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { createDemoPopupAdapter } from "@lurkloot/ui";
import en from "@lurkloot/locales/messages/en.json";
import { resetFixture } from "../fixture/controlPlane";
// Not exported from the package root: the popup provides them to its views.
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { SettingsView } from "../../ui/src/settings";
import { resetPatch } from "../../ui/src/accountSettings";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";

const english = en as Record<string, { message: string }>;
const text = (key: string, ...substitutions: string[]) =>
  substitutions.reduce(
    (message, value, index) => message.replace(`$${index + 1}`, value),
    english[key]!.message,
  );

beforeEach(() => {
  resetFixture("onePerPlatform");
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  unmountApp();
  vi.unstubAllGlobals();
});

type Scope = "account" | "all";

const option = (container: Element, scope: Scope) =>
  container.querySelector<HTMLButtonElement>(`[data-settings-scope="${scope}"]`)!;
const shownScope = (container: Element) =>
  container.querySelector<HTMLElement>('[data-settings-scope][aria-pressed="true"]')?.dataset
    .settingsScope;
const hint = (container: Element) =>
  container.querySelector("[data-settings-scope-hint]")?.textContent;
const section = (container: Element, id: string) =>
  container.querySelector(`[id="settings-section-${id}"]`);
const shows = (container: Element, key: string) =>
  container.querySelector("[data-scroll-panel]")!.textContent!.includes(text(key));
const open = (container: Element, view = "settings") =>
  click(container.querySelector(`button[data-view="${view}"]`));
const panel = (container: Element) => container.querySelector<HTMLElement>("[data-scroll-panel]")!;
const pressed = (container: Element) =>
  [...container.querySelectorAll("[data-settings-scope]")].map((each) =>
    each.getAttribute("aria-pressed"),
  );
const autoClaim = (container: Element) =>
  container
    .querySelector(`[role="switch"][aria-label="${text("autoClaimTitle")}"]`)
    ?.getAttribute("aria-checked");

async function view(container: Element, platform: "twitch" | "kick") {
  await click(container.querySelector("[data-account-switcher]"));
  await click(document.querySelector(`[data-account-option="${platform}"]`));
}

async function search(container: Element, query: string) {
  const input = container.querySelector<HTMLInputElement>("[data-view-toolbar] input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// Each result card's title and whom its settings are for.
const cards = (container: Element) =>
  [...container.querySelectorAll("section[id^='settings-section-']")].map((card) => [
    card.querySelector("[data-settings-section-title]")?.textContent,
    card.querySelector("[data-settings-scope-badge]")?.textContent,
  ]);

describe("whose settings the Settings page edits", () => {
  it("opens on the viewed account, named in the title row and in the line under it", async () => {
    const { container } = await mountApp();
    await open(container);
    const toggle = option(container, "account").parentElement!;
    expect(toggle.closest("[data-view-toolbar]")).not.toBeNull();
    expect(toggle.getAttribute("aria-label")).toBe(text("settingsScopeLabel"));
    expect(option(container, "account").textContent).toBe("fixture_viewer");
    expect(option(container, "all").textContent).toBe(text("settingsScopeAll"));
    expect(shownScope(container)).toBe("account");
    expect(hint(container)).toBe(text("settingsScopeAccountHint", "fixture_viewer", "Twitch"));
    expect(shows(container, "autoClaimTitle")).toBe(true);
    expect(shows(container, "schedulerIntervalTitle")).toBe(false);
    expect(section(container, "twitch")).not.toBeNull();
    expect(section(container, "twitch.extensions")).not.toBeNull();
    expect(section(container, "kick")).toBeNull();

    await click(option(container, "all"));
    expect(shownScope(container)).toBe("all");
    expect(hint(container)).toBe(text("settingsScopeAllHint"));
    expect(shows(container, "autoClaimTitle")).toBe(false);
    expect(shows(container, "schedulerIntervalTitle")).toBe(true);
    expect(section(container, "twitch.extensions")).toBeNull();

    // Leaving it on All accounts is not remembered.
    await open(container, "queue");
    await open(container);
    expect(shownScope(container)).toBe("account");
  });

  it("calls an account without a username by its platform", async () => {
    const { container } = await mountApp();
    await view(container, "kick");
    await open(container);
    expect(option(container, "account").textContent).toBe("Kick");
    expect(hint(container)).toBe(text("settingsScopePlatformHint", "Kick"));
  });

  it("follows the viewed account, and stays on All accounts", async () => {
    const { container } = await mountApp();
    await open(container);
    expect(autoClaim(container)).toBe("true");
    await view(container, "kick");
    expect(shownScope(container)).toBe("account");
    expect(autoClaim(container)).toBe("false");
    expect(section(container, "twitch")).toBeNull();
    expect(section(container, "twitch.extensions")).toBeNull();
    expect(section(container, "kick")).not.toBeNull();

    await click(option(container, "all"));
    await view(container, "twitch");
    expect(shownScope(container)).toBe("all");
    expect(hint(container)).toBe(text("settingsScopeAllHint"));
  });

  it("finds settings of both scopes, each card saying whose they are", async () => {
    const { container } = await mountApp();
    await open(container);
    const advanced = text("settingsGroupAdvanced");
    await search(container, "safety margin");
    expect(cards(container)).toEqual([[advanced, "fixture_viewer"]]);
    // The line under the title is about one scope, the results about both.
    expect(hint(container)).toBeUndefined();
    await search(container, "handoff time");
    expect(cards(container)).toEqual([[advanced, text("settingsScopeAll")]]);

    await search(container, "advanced");
    const found = cards(container);
    expect(found).toContainEqual([advanced, "fixture_viewer"]);
    expect(found).toContainEqual([advanced, text("settingsScopeAll")]);
    const ids = [...container.querySelectorAll("section[id]")].map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);

    await search(container, "daily challenges");
    expect(cards(container)).toEqual([]);
    expect(container.textContent).toContain(text("settingsSearchNoResults", "daily challenges"));
    await search(container, "NoPixelV");
    expect(cards(container)).toContainEqual([text("extensionSettingsTitle"), "fixture_viewer"]);
  });

  it("finds nothing of the other platform's account", async () => {
    const { container } = await mountApp();
    await view(container, "kick");
    await open(container);
    await search(container, "channel points");
    expect(cards(container)).toEqual([]);
    await search(container, "NoPixelV");
    expect(cards(container)).toEqual([]);
    await search(container, "daily challenges");
    expect(cards(container)).toEqual([["Kick", "Kick"]]);
  });

  it("leaves the search for the scope picked during it, either one", async () => {
    const { container } = await mountApp();
    await open(container);
    await search(container, "deadline");
    // The results are of both scopes, so neither is the one shown.
    expect(pressed(container)).toEqual(["false", "false"]);
    await click(option(container, "all"));
    expect(shownScope(container)).toBe("all");
    expect(hint(container)).toBe(text("settingsScopeAllHint"));
    expect(shows(container, "schedulerIntervalTitle")).toBe(true);

    // Also the scope the page had before the search.
    await search(container, "deadline");
    await click(option(container, "all"));
    expect(pressed(container)).toEqual(["false", "true"]);
    expect(hint(container)).toBe(text("settingsScopeAllHint"));
    expect(container.querySelector<HTMLInputElement>("[data-view-toolbar] input")!.value).toBe("");
  });

  it("mounts the whole list after a switch", async () => {
    const { container } = await mountApp();
    await open(container);
    for (const [scope, last] of [
      ["all", "schedulerIntervalTitle"],
      ["account", "deadlineSafetyMarginTitle"],
    ] as const) {
      await click(option(container, scope));
      await vi.waitFor(() => expect(section(container, "general.advanced")).not.toBeNull());
      expect(shows(container, last)).toBe(true);
      expect(section(container, "about")).not.toBeNull();
    }
  });

  it("starts a picked scope at its top", async () => {
    const { container } = await mountApp();
    await open(container);
    panel(container).scrollTop = 300;
    await click(option(container, "account"));
    expect(panel(container).scrollTop).toBe(300);
    await click(option(container, "all"));
    expect(panel(container).scrollTop).toBe(0);
  });

  it("gives the switch its room back once a scope is picked", async () => {
    const { container } = await mountApp();
    await open(container);
    const input = container.querySelector<HTMLInputElement>("[data-view-toolbar] input")!;
    const narrow = () => input.closest("[data-settings-search]")!.className.includes("min-w-11");
    expect(narrow()).toBe(true);
    await act(async () => input.focus());
    expect(narrow()).toBe(false);
    // Leaving the box does not: that would move the switch from under a click.
    await act(async () => input.blur());
    expect(narrow()).toBe(false);
    await click(option(container, "all"));
    expect(narrow()).toBe(true);
    for (const scope of ["account", "all"] as const) {
      const label = option(container, scope);
      expect(label.querySelector("[title]")?.getAttribute("title")).toBe(label.textContent);
    }
  });

  it("works by keyboard", async () => {
    const { container } = await mountApp();
    await open(container);
    await act(async () => option(container, "account").focus());
    await act(async () => {
      option(container, "account").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(option(container, "all")));
    // A native button, so Enter and Space click it.
    expect(option(container, "all").tagName).toBe("BUTTON");
    await click(document.activeElement);
    expect(shownScope(container)).toBe("all");
  });

  it("forgets the excluded campaigns of the viewed account only", async () => {
    const client = fixtureClient();
    for (const platform of ["twitch", "kick"])
      await client.request("POST", `/v1/accounts/${platform}/messages`, {
        type: "saveSettings",
        settingsPatch: { platform: { [platform]: { excludedCampaignIds: [`${platform}-gone`] } } },
      });
    client.calls.length = 0;
    const { container } = await mountApp(client);
    await open(container);
    const forget = [
      ...section(container, "general.drops")!.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.startsWith(text("forget")));
    expect(forget?.textContent).toBe(`${text("forget")}1`);
    await click(forget);
    const saves = () =>
      client.calls.filter(({ body }) => (body as { type?: string })?.type === "saveSettings");
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toMatchObject({
      path: "/v1/accounts/twitch/messages",
      body: { settingsPatch: { platform: { twitch: { excludedCampaignIds: [] } } } },
    });
    await view(container, "kick");
    expect(forget?.isConnected && forget.textContent).toBe(`${text("forget")}1`);
  });

  it("shows the scope that has the group it is opened on", async () => {
    const { container } = await mountApp();
    await open(container, "watchlist");
    await click(
      [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes(text("watchSourceChangeOrderShort")),
      ),
    );
    expect(shownScope(container)).toBe("account");
    expect(
      container.querySelector('[id="settings-group-twitch.watchSourcePriority"]'),
    ).not.toBeNull();
  });
});

describe("opening Settings on a group", () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  function render(focusGroupId?: string, platform: "twitch" | "kick" = "twitch"): Element {
    if (!root) {
      document.body.innerHTML = '<div data-scroll-panel><div id="root"></div></div>';
      root = createRoot(document.getElementById("root")!);
    }
    act(() =>
      root!.render(
        <PopupRuntimeContext.Provider value={{ adapter: createDemoPopupAdapter(), preview: true }}>
          <I18nContext.Provider value={{ t: (key) => key, dir: "ltr", locale: "en" }}>
            <SettingsView
              suggestions={{ twitch: [], kick: [] }}
              onSearchCategories={async () => []}
              settings={DEFAULT_SETTINGS}
              onSettingsChange={async () => undefined}
              exportConfirmationResetKey={0}
              viewedAccount={{ platform }}
              {...(focusGroupId ? { focusGroupId } : {})}
            />
          </I18nContext.Provider>
        </PopupRuntimeContext.Provider>,
      ),
    );
    return document.getElementById("root")!;
  }

  it("picks the scope that has it, and the account when both or neither do", () => {
    for (const [group, scope] of [
      ["general.notifications", "all"],
      ["general.drops", "account"],
      ["general.advanced", "account"],
      ["kick.watchSourcePriority", "account"],
    ] as const) {
      expect(shownScope(render(group)), group).toBe(scope);
      act(() => root?.unmount());
      root = undefined;
    }
  });

  it("leaves the scrolling to the link, which may change the scope", async () => {
    const container = render("general.drops");
    const scroller = container.closest<HTMLElement>("[data-scroll-panel]")!;
    scroller.scrollTop = 300;
    render("general.notifications");
    expect(shownScope(container)).toBe("all");
    expect(scroller.scrollTop).toBe(300);
  });

  it("follows a later link, and keeps the user's own choice until then", async () => {
    const container = render("general.notifications");
    expect(section(container, "general.notifications")).not.toBeNull();
    await click(option(container, "account"));
    render("general.notifications", "kick");
    expect(shownScope(container)).toBe("account");
    render("general.drops");
    expect(shownScope(container)).toBe("account");
    render("general.notifications");
    expect(shownScope(container)).toBe("all");
    // Opening Settings again while it is open asks for no group.
    render();
    expect(shownScope(container)).toBe("all");
  });
});

describe("resetting the settings of the scope shown", () => {
  type Client = ReturnType<typeof fixtureClient>;
  type Method = Parameters<Client["request"]>[0];
  const rows = (container: Element) =>
    [...container.querySelectorAll<HTMLElement>("[data-reset-settings]")].map((row) => ({
      row,
      scope: row.dataset.resetSettings,
      buttons: [...row.querySelectorAll<HTMLButtonElement>("button")],
    }));
  const reset = (container: Element) => {
    const found = rows(container);
    expect(found).toHaveLength(1);
    return found[0]!;
  };
  const buttonTexts = (container: Element) =>
    reset(container).buttons.map(({ textContent }) => textContent);
  const asks = (container: Element) => buttonTexts(container).length === 2;
  const arm = (container: Element) => click(reset(container).buttons[0]);
  const confirm = (container: Element) => click(reset(container).buttons[1]);
  const ready = (container: Element) =>
    vi.waitFor(() => expect(rows(container).length).toBeGreaterThan(0));
  const saves = (client: Client) =>
    client.calls.filter(({ body }) => (body as { type?: string })?.type === "saveSettings");

  async function settingsPage(client = fixtureClient()) {
    const { container } = await mountApp(client);
    await open(container);
    await ready(container);
    client.calls.length = 0;
    return { container, client };
  }

  it("asks first, and puts only the viewed account's back with one save", async () => {
    const { container, client } = await settingsPage();
    expect(reset(container).scope).toBe("account");
    expect(reset(container).row.textContent).toContain(text("settingsResetTitle"));
    expect(buttonTexts(container)).toEqual([text("settingsResetTitle")]);
    await arm(container);
    expect(reset(container).row.textContent).toContain(
      text("settingsResetAccountConfirm", "fixture_viewer"),
    );
    expect(buttonTexts(container)).toEqual([
      text("factoryResetCancel"),
      text("settingsResetTitle"),
    ]);
    await click(reset(container).buttons[0]);
    expect(asks(container)).toBe(false);
    expect(saves(client)).toEqual([]);

    await arm(container);
    await confirm(container);
    await vi.waitFor(() => expect(asks(container)).toBe(false));
    expect(saves(client)).toHaveLength(1);
    expect(saves(client)[0]).toMatchObject({
      path: "/v1/accounts/twitch/messages",
      body: { settingsPatch: resetPatch("account", "twitch"), tickAfterSave: true },
    });
  });

  it("puts the shown account's values back, and leaves the other's", async () => {
    const { container, client } = await settingsPage();
    await click(container.querySelector(`[role="switch"][aria-label="${text("autoClaimTitle")}"]`));
    await view(container, "kick");
    // The fixture's Kick account has it off, which is not the default.
    expect(autoClaim(container)).toBe("false");
    await ready(container);
    await arm(container);
    expect(reset(container).row.textContent).toContain(text("settingsResetAccountConfirm", "Kick"));
    await confirm(container);
    await vi.waitFor(() => expect(autoClaim(container)).toBe("true"));
    expect(saves(client).map(({ path }) => path)).toEqual([
      "/v1/accounts/twitch/messages",
      "/v1/accounts/kick/messages",
    ]);
    await view(container, "twitch");
    expect(autoClaim(container)).toBe("false");
  });

  it("puts the shared settings back, but for the fields the host sets itself", async () => {
    const client = fixtureClient();
    const request = client.request;
    client.request = (async (method: Method, path: string, body?: unknown) => {
      const answer = await request<Record<string, unknown>>(method, path, body);
      return path === "/v1/accounts"
        ? {
            ...answer,
            notificationChannels: { discord: { environmentFields: ["webhookUrl"] } },
          }
        : answer;
    }) as Client["request"];
    const { container } = await settingsPage(client);
    await click(option(container, "all"));
    await ready(container);
    await arm(container);
    expect(reset(container).row.textContent).toContain(text("settingsResetAllConfirm"));
    await confirm(container);
    await vi.waitFor(() => expect(asks(container)).toBe(false));
    expect(saves(client)).toHaveLength(1);
    const { settingsPatch } = saves(client)[0]!.body as { settingsPatch: object };
    expect(settingsPatch).toEqual(resetPatch("all", "twitch", { discord: ["webhookUrl"] }));
    expect(JSON.stringify(settingsPatch)).not.toContain("webhookUrl");
  });

  it("takes the confirmation back when the scope or the account changes", async () => {
    const { container, client } = await settingsPage();
    for (const leave of [
      () => click(option(container, "all")),
      () => click(option(container, "account")),
      () => view(container, "kick"),
    ]) {
      await arm(container);
      expect(asks(container)).toBe(true);
      await leave();
      await ready(container);
      expect(asks(container)).toBe(false);
    }
    expect(saves(client)).toEqual([]);
  });

  it("keeps to its account behind a slow save, and keeps an edit made after it", async () => {
    const { container, client } = await settingsPage();
    const toggle = () =>
      click(container.querySelector(`[role="switch"][aria-label="${text("autoClaimTitle")}"]`));
    const request = client.request;
    const held: Array<() => void> = [];
    client.request = (async (method: Method, path: string, body?: { type?: string }) => {
      if (body?.type === "saveSettings") await new Promise<void>((resolve) => held.push(resolve));
      return request(method, path, body);
    }) as Client["request"];
    const release = async (count: number) => {
      await vi.waitFor(() => expect(held).toHaveLength(count));
      await act(async () => held[count - 1]!());
      await vi.waitFor(() => expect(saves(client)).toHaveLength(count));
    };

    await toggle();
    await arm(container);
    await confirm(container);
    await view(container, "kick");
    expect(autoClaim(container)).toBe("false");
    await view(container, "twitch");
    await toggle();
    const edited = autoClaim(container);
    await release(1);
    await release(2);
    await release(3);

    expect(saves(client).map(({ path }) => path)).toEqual(
      Array(3).fill("/v1/accounts/twitch/messages"),
    );
    expect(saves(client)[1]!.body).toMatchObject({
      settingsPatch: resetPatch("account", "twitch"),
    });
    // The reset put it on, and the edit after the reset turned it off.
    expect(edited).toBe("false");
    await vi.waitFor(() => expect(autoClaim(container)).toBe("false"));
    await view(container, "kick");
    expect(autoClaim(container)).toBe("false");
  });

  it("says when it failed, and can be tried again", async () => {
    const { container, client } = await settingsPage();
    const request = client.request;
    client.request = (async (method: Method, path: string, body?: { type?: string }) => {
      if (body?.type === "saveSettings") throw new Error("no answer");
      return request(method, path, body);
    }) as Client["request"];
    await arm(container);
    await confirm(container);
    await vi.waitFor(() =>
      expect(reset(container).row.querySelector("[role=alert]")?.textContent).toBe(
        text("settingsResetFailed"),
      ),
    );
    expect(buttonTexts(container)[1]).toBe(text("factoryResetRetry"));

    client.request = request;
    await confirm(container);
    await vi.waitFor(() => expect(asks(container)).toBe(false));
    expect(reset(container).row.querySelector("[role=alert]")).toBeNull();
    expect(saves(client)).toHaveLength(1);
  });

  it("is found by a search, once for each scope and saying whose", async () => {
    const { container } = await settingsPage();
    await search(container, "reset settings");
    expect(
      rows(container).map(({ row, scope }) => [
        scope,
        row.querySelector("[data-settings-scope-badge]")?.textContent,
      ]),
    ).toEqual([
      ["account", "fixture_viewer"],
      ["all", text("settingsScopeAll")],
    ]);
    // This host neither exports nor imports, so there is nothing to find.
    await search(container, "export settings");
    expect(rows(container)).toEqual([]);
  });
});
