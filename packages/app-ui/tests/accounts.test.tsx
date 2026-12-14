import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@lurkloot/locales/messages/en.json";
import type {
  AccountsAnswer,
  AccountView,
  DeviceLoginAnswer,
  DeviceLoginView,
  PauseAllAnswer,
} from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { createDemoPopupAdapter } from "@lurkloot/ui";
import { AccountsView } from "../src/accounts/AccountsView";
import { DEVICE_LOGIN_POLL_MS, DeviceLoginFlow } from "../src/accounts/SignInMethods";
import { ControlPlaneError } from "../src/api";
import { type AuthApi, createAuthApi } from "../src/auth";
import {
  DESKTOP_HOST_PROPERTY,
  SIGN_IN_WINDOW_FRAGMENT,
  TWITCH_SIGN_IN_EVENT,
} from "../src/desktopHost";
import { describeAuthError } from "../src/errors";
import { resetFixture, setFixtureDeviceToken, stopFixtureAccount } from "../fixture/controlPlane";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";
// Not exported from the package root: the frame provides it to host views.
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";

// Keys, with their substitutions, so the assertions do not depend on the copy.
const i18n = {
  t: (key: string, substitutions?: string | string[]) =>
    substitutions === undefined ? key : `${key}:${[substitutions].flat().join("|")}`,
  dir: "ltr" as const,
  locale: "en",
};
const text = (key: string) => (en as Record<string, { message: string }>)[key]!.message;

let root: Root | undefined;

beforeEach(() => {
  resetFixture("several");
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  unmountApp();
  setFixtureDeviceToken(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Client = ReturnType<typeof fixtureClient>;

/** The page by itself, over the fixture or over `api`. */
async function mountPage({ client = fixtureClient(), api = createAuthApi(client) } = {}) {
  document.body.innerHTML = '<div id="root"></div>';
  // The app has read the list by the time the page opens.
  await api.accounts();
  client.calls.length = 0;
  const adapter = { ...createDemoPopupAdapter(), openLink: vi.fn() };
  const frame = { openView: vi.fn(), accountsChanged: vi.fn() };
  const viewed = { choose: vi.fn() };
  const container = document.getElementById("root")!;
  const opened = vi.fn();
  const render = async (asked?: string) => {
    await act(async () => {
      root ??= createRoot(container);
      root.render(
        <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
          <I18nContext.Provider value={i18n}>
            <AccountsView
              api={api}
              viewed={viewed}
              frame={frame}
              asked={asked}
              onAskedShown={opened}
            />
          </I18nContext.Provider>
        </PopupRuntimeContext.Provider>,
      );
    });
  };
  await render();
  return { container, client, api, adapter, frame, viewed, render, opened };
}

/** The page over a serve that lists these accounts. */
function listing(accounts: () => Partial<AccountView>[], answers: Partial<AuthApi> = {}) {
  const client = fixtureClient();
  client.request = (async () =>
    ({
      accounts: accounts().map((account) => ({
        id: "twitch",
        platform: "twitch",
        login: "nightowl",
        enabled: true,
        running: true,
        auth: HEALTHY,
        farming: { session: { status: "watching" } },
        deviceLogin: null,
        ...account,
      })),
      deviceLogins: { twitch: null, kick: null },
    }) as Partial<AccountsAnswer>) as Client["request"];
  return { client, api: { ...createAuthApi(client), ...answers } };
}

const HEALTHY: AccountView["auth"] = {
  status: "healthy",
  credential: { present: true, source: "stored", status: "checking" },
};

const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-account-row="${id}"]`);
const rows = () =>
  [...document.querySelectorAll("[data-account-row]")].map((row) =>
    row.getAttribute("data-account-row"),
  );
const within = (id: string, selector: string) => rowOf(id)!.querySelector<HTMLElement>(selector);
const openRow = (id: string) => click(within(id, "[data-account-open]"));
const isOpen = (id: string) =>
  within(id, "[data-account-open]")?.getAttribute("aria-expanded") === "true";
const signInTo = (id: string) => click(within(id, "[data-account-sign-in]"));
const methodsFor = (platform: Platform) =>
  document.querySelector<HTMLElement>(`[data-add-account="${platform}"]`)!;
const allSwitch = () => document.querySelector<HTMLElement>("[data-accounts-switch-all]")!;
const requests = (client: Client) =>
  client.calls
    .filter(({ method, path }) => !(method === "GET" && path === "/v1/accounts"))
    .map(({ method, path }) => `${method} ${path}`);

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Pastes an address with this token into the sign-in steps inside `element`. */
async function paste(element: Element, token: string) {
  await act(async () =>
    type(
      element.querySelector<HTMLInputElement>("[data-browser-login-address]")!,
      `https://www.twitch.tv/#access_token=${token}`,
    ),
  );
  await click(element.querySelector("[data-browser-login-submit]"));
}

async function pick(element: Element, content: string) {
  const input = element.querySelector<HTMLInputElement>("[data-import-file]")!;
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [new File([content], "lurkloot-credentials.json", { type: "application/json" })],
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** An older account of the same user farms in the place of the new one. */
async function addRepeated(): Promise<string> {
  const client = fixtureClient();
  const { accountId } = await client.request<{ accountId: string }>(
    "POST",
    "/v1/accounts/sign-in/twitch/browser-login",
    { address: "https://www.twitch.tv/#access_token=late_fixture_viewer" },
  );
  // The platform says who it is only after the first list.
  await client.request("GET", "/v1/accounts");
  return accountId;
}

describe("the list of accounts", () => {
  it("groups them by platform, each with its status and what it needs", async () => {
    await mountPage();
    expect(rows()).toEqual(["twitch", "twitch-2", "kick"]);
    expect(
      [...document.querySelectorAll("[data-account-platform]")].map((group) => [
        group.getAttribute("data-account-platform"),
        group.querySelectorAll("[data-account-row]").length,
      ]),
    ).toEqual([
      ["twitch", 2],
      ["kick", 1],
    ]);
    expect(within("twitch", "[data-account-name]")?.textContent).toBe("fixture_viewer");
    expect(rowOf("twitch")!.textContent).toContain("accountFarming");
    expect(within("twitch", "[data-run-switch]")?.getAttribute("aria-checked")).toBe("true");
    expect(within("twitch", "[data-account-sign-in]")).toBeNull();
    // It cannot farm until somebody signs in.
    expect(rowOf("twitch-2")!.textContent).toContain("accountSignInAgain");
    expect(within("twitch-2", "[data-run-switch]")).toBeNull();
    expect(within("twitch-2", "[data-account-sign-in]")).not.toBeNull();
  });

  it("never lists a stand-in, and offers to sign in to its platform", async () => {
    resetFixture("onePerPlatform");
    await mountPage();
    expect(rows()).toEqual(["twitch"]);
    expect(methodsFor("twitch")).toBeNull();
    expect(methodsFor("kick").querySelector("[data-device-login=kick]")).not.toBeNull();
  });

  it("offers both platforms, and nothing to pause, when there are no accounts", async () => {
    resetFixture("none");
    await mountPage();
    expect(rows()).toEqual([]);
    expect(methodsFor("twitch")).not.toBeNull();
    expect(methodsFor("kick")).not.toBeNull();
    expect(allSwitch()).toBeNull();
  });

  it("opens one row at a time", async () => {
    await mountPage();
    await openRow("twitch");
    expect(isOpen("twitch")).toBe(true);
    await openRow("kick");
    expect(isOpen("twitch")).toBe(false);
    expect(isOpen("kick")).toBe(true);
    await openRow("kick");
    expect(isOpen("kick")).toBe(false);
  });

  it("opens to what the account is doing", async () => {
    await mountPage();
    await openRow("twitch");
    expect(within("twitch", "[data-account-detail]")?.textContent).toMatch(/^watchingLabel \S+ · /);
    await openRow("twitch-2");
    expect(within("twitch-2", "[data-account-detail]")?.textContent).toBe(
      "accountRejectedDetail:Twitch",
    );
  });

  it("has no drops, settings or switch for an account that repeats another", async () => {
    const id = await addRepeated();
    await mountPage();
    await openRow(id);
    expect(within(id, "[data-account-detail]")?.textContent).toBe(
      "accountRepeatsDetail:fixture_viewer",
    );
    for (const action of ["drops", "settings"])
      expect(within(id, `[data-account-view="${action}"]`)).toBeNull();
    expect(within(id, "[data-run-switch]")).toBeNull();
    expect(within(id, "[data-account-sign-in]")).toBeNull();
    expect(within(id, "[data-account-logout]")).not.toBeNull();
    expect(within(id, "[data-account-remove]")).not.toBeNull();
  });

  it("says which account an environment variable signs in, and does not offer to remove it", async () => {
    await mountPage(
      listing(() => [
        {
          auth: {
            ...HEALTHY,
            credential: { present: true, source: "environment", status: "checking" },
          },
        },
      ]),
    );
    await openRow("twitch");
    expect(within("twitch", "[data-environment-override]")).not.toBeNull();
    expect(within("twitch", "[data-account-remove]")).toBeNull();
    expect(within("twitch", "[data-account-logout]")).toBeNull();
    expect(within("twitch", '[data-account-view="drops"]')).not.toBeNull();
  });

  it("opens the row it is asked for, once", async () => {
    const { render, opened } = await mountPage();
    await render("kick");
    expect(isOpen("kick")).toBe(true);
    expect(opened).toHaveBeenCalledTimes(1);
    await openRow("kick");
    await render();
    expect(isOpen("kick")).toBe(false);
  });
});

describe("pausing and resuming", () => {
  it("switches the account of the row, and no other", async () => {
    const { client, frame } = await mountPage();
    await click(within("kick", "[data-run-switch]"));
    await vi.waitFor(() => expect(rowOf("kick")!.textContent).toContain("pausedStatus"));
    expect(requests(client)).toEqual(["POST /v1/accounts/kick/messages"]);
    expect(client.calls[0]!.body).toEqual({
      type: "setAutomation",
      platform: "kick",
      enabled: false,
    });
    expect(within("kick", "[data-run-switch]")?.getAttribute("aria-checked")).toBe("false");
    // The frame's own switch may be of this account.
    expect(frame.accountsChanged).toHaveBeenCalled();
  });

  it("says which account it could not change, and opens nothing", async () => {
    stopFixtureAccount("kick");
    await mountPage();
    await click(within("kick", "[data-run-switch]"));
    await vi.waitFor(() =>
      expect(within("kick", '[data-account-notice="error"]')?.textContent).toBe(
        "accountsSomeFailed:fixture_viewer",
      ),
    );
    expect(isOpen("kick")).toBe(false);
  });

  it("does not pass what it said of one account on to the next", async () => {
    stopFixtureAccount("twitch");
    const { api } = await mountPage();
    await click(within("twitch", "[data-run-switch]"));
    await vi.waitFor(() =>
      expect(within("twitch", '[data-account-notice="error"]')).not.toBeNull(),
    );
    await fixtureClient().request("DELETE", "/v1/accounts/twitch");
    await act(async () => void (await api.accounts()));
    expect(rows()).toEqual(["twitch-2", "kick"]);
    expect(document.querySelector("[data-account-notice]")).toBeNull();
  });

  it("pauses all while any account is on, and then resumes them", async () => {
    const { client, frame } = await mountPage();
    expect(allSwitch().textContent).toBe("accountsPauseAll");
    await click(allSwitch());
    await vi.waitFor(() => expect(allSwitch().textContent).toBe("accountsResumeAll"));
    expect(rowOf("twitch")!.textContent).toContain("pausedStatus");
    expect(frame.accountsChanged).toHaveBeenCalled();
    await click(allSwitch());
    await vi.waitFor(() => expect(allSwitch().textContent).toBe("accountsPauseAll"));
    expect(requests(client)).toEqual([
      "POST /v1/accounts/pause-all",
      "POST /v1/accounts/resume-all",
    ]);
  });

  it("goes by neither stand-ins nor repeated accounts, which no one can switch", async () => {
    await mountPage(
      listing(() => [
        { enabled: false },
        { id: "twitch-2", repeats: "twitch" },
        { id: "kick", platform: "kick", placeholder: true },
      ]),
    );
    expect(allSwitch().textContent).toBe("accountsResumeAll");
  });

  it("shows that it is working, for as long as it takes, and takes no second press", async () => {
    const client = fixtureClient();
    const { request } = client;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    client.request = (async (method: "POST", path: string, body?: unknown) => {
      const answer = await request(method, path, body);
      if (path.endsWith("-all")) await held;
      return answer;
    }) as Client["request"];
    const { api } = await mountPage({ client });
    await click(allSwitch());
    expect(allSwitch().getAttribute("aria-busy")).toBe("true");
    // The accounts pause one after another, and the list shows them do so.
    await act(async () => void (await api.accounts()));
    expect(allSwitch().textContent).toBe("accountsPauseAll");
    await click(allSwitch());
    expect(requests(client)).toEqual(["POST /v1/accounts/pause-all"]);
    await act(async () => release());
    await vi.waitFor(() => expect(allSwitch().getAttribute("aria-busy")).toBe("false"));
    expect(allSwitch().textContent).toBe("accountsResumeAll");
  });

  it("names the accounts that failed, but not one that is gone", async () => {
    stopFixtureAccount("kick");
    const client = fixtureClient();
    const { request } = client;
    client.request = (async (method: "POST", path: string, body?: unknown) => {
      const answer = await request(method, path, body);
      return path.endsWith("-all")
        ? { changed: [], failed: [...(answer as PauseAllAnswer).failed, "twitch-9"] }
        : answer;
    }) as Client["request"];
    const { container } = await mountPage({ client });
    await click(allSwitch());
    await vi.waitFor(() =>
      expect(container.querySelector("[data-accounts-failed]")?.textContent).toBe(
        "accountsSomeFailed:fixture_viewer (Kick)",
      ),
    );
  });
});

describe("signing in to an account", () => {
  it("opens the methods for that account and renews its sign-in", async () => {
    const { client } = await mountPage();
    await signInTo("twitch-2");
    expect(within("twitch-2", "[data-import-open]")).not.toBeNull();
    const input = within("twitch-2", "[data-browser-login-address]") as HTMLInputElement;
    await paste(rowOf("twitch-2")!, "as_fixture_alt");
    // Gone from the page whatever the answer.
    expect(input.value).toBe("");
    await vi.waitFor(() =>
      expect(within("twitch-2", "[data-account-signed-in]")?.textContent).toBe(
        "appTwitchBrowserLoginDoneAs:fixture_alt",
      ),
    );
    expect(within("twitch-2", "[data-browser-login-address]")).toBeNull();
    expect(within("twitch-2", "[data-run-switch]")).not.toBeNull();
    expect(requests(client)).toEqual(["POST /v1/accounts/twitch-2/sign-in/browser-login"]);
    // The address is never kept: not on the page, not in either storage.
    for (const kept of [
      document.body.innerHTML,
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
    ])
      expect(kept).not.toContain("as_fixture_alt");
  });

  it.each([
    ["as_somebody", "accountOtherUser:somebody"],
    ["late_fixture_alt", "accountUnknownUser"],
  ])("leaves the methods open when serve refuses who signed in (%s)", async (token, said) => {
    await mountPage();
    await signInTo("twitch-2");
    await paste(rowOf("twitch-2")!, token);
    await vi.waitFor(() =>
      expect(within("twitch-2", '[data-account-notice="error"]')?.textContent).toBe(said),
    );
    expect(within("twitch-2", "[data-browser-login-address]")).not.toBeNull();
    expect(rowOf("twitch-2")!.textContent).toContain("accountSignInAgain");
  });

  it("says the same when somebody else approved the code", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    setFixtureDeviceToken("as_somebody");
    const { client } = await mountPage();
    await signInTo("twitch-2");
    await click(within("twitch-2", "[data-device-login-start]"));
    // The fixture approves on the fifteenth poll.
    await act(() => vi.advanceTimersByTimeAsync(15 * DEVICE_LOGIN_POLL_MS));
    await vi.waitFor(() =>
      expect(within("twitch-2", '[data-account-notice="error"]')?.textContent).toBe(
        "accountOtherUser:somebody",
      ),
    );
    expect(requests(client)[0]).toBe("POST /v1/accounts/twitch-2/sign-in/device-login");
  });

  it("says that it was somebody else when the platform does not say who", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const client = fixtureClient();
    const { request } = client;
    const error = { message: "x" };
    client.request = (async (method: "GET" | "POST", path: string, body?: unknown) => {
      if (path.endsWith("/browser-login") && method === "POST")
        throw new ControlPlaneError(409, "other_user", "x");
      const answer = await request<{ deviceLogin?: DeviceLoginView }>(method, path, body);
      return path.endsWith("/device-login") && method === "GET"
        ? {
            deviceLogin: {
              ...answer.deviceLogin,
              status: "failed",
              errorCode: "other_user",
              error,
            },
          }
        : answer;
    }) as Client["request"];
    await mountPage({ client });
    await signInTo("twitch-2");
    const said = () =>
      [...rowOf("twitch-2")!.querySelectorAll('[data-account-notice="error"]')].map(
        ({ textContent }) => textContent,
      );
    await paste(rowOf("twitch-2")!, "as_somebody");
    await vi.waitFor(() => expect(said()).toEqual(["accountOtherUserUnnamed"]));
    await click(within("twitch-2", "[data-device-login-start]"));
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_LOGIN_POLL_MS));
    await vi.waitFor(() =>
      expect(said()).toEqual(["accountOtherUserUnnamed", "accountOtherUserUnnamed"]),
    );
  });

  it("is never carried over to another account", async () => {
    await fixtureClient().request("POST", "/v1/accounts/kick/logout", {});
    const { api, client } = await mountPage();
    await signInTo("twitch-2");
    await act(async () =>
      type(within("twitch-2", "[data-browser-login-address]") as HTMLInputElement, "x"),
    );
    // Removed in another window.
    await fixtureClient().request("DELETE", "/v1/accounts/twitch-2");
    await act(async () => void (await api.accounts()));
    expect(rows()).toEqual(["twitch", "kick"]);
    expect(document.querySelector("[data-browser-login-address]")).toBeNull();
    expect(document.querySelector("[data-import-open]")).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(requests(client)).toEqual([]);
  });

  it("closes quietly when the account is gone by the time somebody signed in", async () => {
    const { client } = await mountPage();
    await signInTo("twitch-2");
    await fixtureClient().request("DELETE", "/v1/accounts/twitch-2");
    await paste(rowOf("twitch-2")!, "as_fixture_alt");
    await vi.waitFor(() => expect(rows()).toEqual(["twitch", "kick"]));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    // Not tried on another account.
    expect(requests(client)).toEqual(["POST /v1/accounts/twitch-2/sign-in/browser-login"]);
  });

  it("does not open again by itself after a sign-in and a sign-out", async () => {
    const { api } = await mountPage();
    await signInTo("twitch-2");
    const elsewhere = fixtureClient();
    await elsewhere.request("POST", "/v1/accounts/twitch-2/sign-in/browser-login", {
      address: "https://www.twitch.tv/#access_token=as_fixture_alt",
    });
    await act(async () => void (await api.accounts()));
    expect(within("twitch-2", "[data-browser-login-address]")).toBeNull();
    await elsewhere.request("POST", "/v1/accounts/twitch-2/logout", {});
    await act(async () => void (await api.accounts()));
    expect(within("twitch-2", "[data-account-sign-in]")).not.toBeNull();
    expect(within("twitch-2", "[data-browser-login-address]")).toBeNull();
  });

  // The engine does not check an account that is off again after a new sign-in.
  it("drops an old refusal once a new sign-in replaces it, but not a later one", async () => {
    const auth: AccountView["auth"] = {
      ...HEALTHY,
      status: "invalid_credentials",
      checkedAt: "2026-12-12T10:00:00.000Z",
    };
    const serve = listing(() => [{ enabled: false, auth: { ...auth } }], {
      completeBrowserLogin: async () => ({
        platform: "twitch",
        accountId: "twitch",
        outcome: "refreshed",
        environmentOverride: false,
      }),
    });
    await mountPage(serve);
    await signInTo("twitch");
    await paste(rowOf("twitch")!, "abc");
    await vi.waitFor(() => expect(within("twitch", "[data-run-switch]")).not.toBeNull());
    auth.checkedAt = "2026-12-12T10:05:00.000Z";
    await act(async () => void (await serve.api.accounts()));
    expect(within("twitch", "[data-run-switch]")).toBeNull();
    expect(within("twitch", "[data-account-sign-in]")).not.toBeNull();
    expect(within("twitch", "[data-account-signed-in]")).toBeNull();
  });

  it("picks up a device login that was waiting when the page opened", async () => {
    await fixtureClient().request("POST", "/v1/accounts/twitch-2/sign-in/device-login", {});
    await mountPage();
    expect(within("twitch-2", "[data-device-login-code]")?.textContent).toBe("WDJB-MJHT");
  });

  it("finds its own device login again after it was closed and opened", async () => {
    await mountPage();
    await signInTo("twitch-2");
    await click(within("twitch-2", "[data-device-login-start]"));
    await vi.waitFor(() => expect(within("twitch-2", "[data-device-login-code]")).not.toBeNull());
    await openRow("twitch-2");
    expect(isOpen("twitch-2")).toBe(false);
    await signInTo("twitch-2");
    expect(within("twitch-2", "[data-device-login-code]")).not.toBeNull();
    await click(within("twitch-2", "[data-device-login-cancel]"));
    await vi.waitFor(() => expect(within("twitch-2", "[data-device-login-start]")).not.toBeNull());
    await openRow("twitch-2");
    await signInTo("twitch-2");
    expect(within("twitch-2", "[data-device-login-code]")).toBeNull();
  });
});

describe("a device login whose row was closed", () => {
  it("shows the code of a start that was answered after the row was opened again", async () => {
    const client = fixtureClient();
    const { request } = client;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    client.request = (async (method: "GET" | "POST", path: string, body?: unknown) => {
      const answer = await request(method, path, body);
      if (method === "POST" && path.endsWith("/device-login")) await held;
      return answer;
    }) as Client["request"];
    await mountPage({ client });
    await signInTo("twitch-2");
    await click(within("twitch-2", "[data-device-login-start]"));
    await openRow("twitch-2");
    await signInTo("twitch-2");
    expect(within("twitch-2", "[data-device-login-code]")).toBeNull();
    await act(async () => release());
    await vi.waitFor(() =>
      expect(within("twitch-2", "[data-device-login-code]")?.textContent).toBe("WDJB-MJHT"),
    );
    await click(within("twitch-2", "[data-device-login-cancel]"));
    await vi.waitFor(() =>
      expect(
        within("twitch-2", "[data-device-login]")?.getAttribute("data-device-login-status"),
      ).toBe("cancelled"),
    );
    const { accounts } = await fixtureClient().request<AccountsAnswer>("GET", "/v1/accounts");
    expect(accounts.find(({ id }) => id === "twitch-2")?.deviceLogin?.status).toBe("cancelled");
  });

  it("shows one that another window started, but never one cancelled here", async () => {
    const { api } = await mountPage();
    const elsewhere = fixtureClient();
    const path = "/v1/accounts/twitch-2/sign-in/device-login";
    const reread = () => act(async () => void (await api.accounts()));
    await signInTo("twitch-2");
    await elsewhere.request("POST", path, {});
    await reread();
    expect(within("twitch-2", "[data-device-login-code]")).not.toBeNull();
    const before = structuredClone(api.latest());
    await click(within("twitch-2", "[data-device-login-cancel]"));
    await vi.waitFor(() => expect(within("twitch-2", "[data-device-login-start]")).not.toBeNull());
    // An answer from before the cancel.
    await act(async () => {
      const list = vi.spyOn(api, "latest").mockReturnValue(before);
      await api.accounts();
      list.mockRestore();
    });
    expect(within("twitch-2", "[data-device-login-code]")).toBeNull();
    await reread();
    expect(within("twitch-2", "[data-device-login-code]")).toBeNull();
  });
});

describe("signing out", () => {
  it("keeps the row, which then asks to sign in", async () => {
    const { client, api } = await mountPage();
    await openRow("kick");
    await click(within("kick", "[data-account-logout]"));
    await vi.waitFor(() => expect(within("kick", "[data-account-sign-in]")).not.toBeNull());
    expect(within("kick", '[data-account-notice="ok"]')?.textContent).toBe(
      "appAccountSignedOutDone",
    );
    expect(rowOf("kick")!.textContent).toContain("appAccountSignedOut");
    expect(within("kick", "[data-account-logout]")).toBeNull();
    expect(requests(client)).toEqual(["POST /v1/accounts/kick/logout"]);
    // Signed in again, the row no longer says "Signed out."
    await fixtureClient().request("POST", "/v1/accounts/kick/sign-in/import", {
      credentials: { kick: { sessionToken: "as_fixture_viewer" } },
    });
    await act(async () => void (await api.accounts()));
    expect(within("kick", "[data-account-sign-in]")).toBeNull();
    expect(within("kick", "[data-account-notice]")).toBeNull();
  });

  it("closes quietly when the account is gone", async () => {
    const { client } = await mountPage();
    await openRow("kick");
    await fixtureClient().request("DELETE", "/v1/accounts/kick");
    await click(within("kick", "[data-account-logout]"));
    await vi.waitFor(() => expect(rows()).toEqual(["twitch", "twitch-2"]));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(requests(client)).toEqual(["POST /v1/accounts/kick/logout"]);
  });
});

describe("removing an account", () => {
  const confirm = (id: string) => within(id, "[data-account-remove-confirm]");
  const ask = async (id: string) => {
    await openRow(id);
    await click(within(id, "[data-account-remove]"));
  };

  it("asks first, and removes nothing when the user thinks better of it", async () => {
    const { client } = await mountPage();
    await ask("twitch-2");
    expect(confirm("twitch-2")?.textContent).toContain("accountRemoveConfirm:fixture_alt");
    await click(confirm("twitch-2")!.querySelector("[data-account-remove-cancel]"));
    expect(confirm("twitch-2")).toBeNull();
    expect(isOpen("twitch-2")).toBe(true);
    expect(requests(client)).toEqual([]);
  });

  it("removes the account of the row", async () => {
    const { client } = await mountPage();
    await ask("twitch-2");
    await click(confirm("twitch-2")!.querySelector("[data-account-remove-yes]"));
    await vi.waitFor(() => expect(rows()).toEqual(["twitch", "kick"]));
    expect(requests(client)).toEqual(["DELETE /v1/accounts/twitch-2"]);
  });

  it("closes the question when the account is removed elsewhere, and asks it of no other", async () => {
    const { api } = await mountPage();
    await ask("twitch");
    await fixtureClient().request("DELETE", "/v1/accounts/twitch");
    await act(async () => void (await api.accounts()));
    expect(rows()).toEqual(["twitch-2", "kick"]);
    expect(document.querySelector("[data-account-remove-confirm]")).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  const leavingData = () => {
    const client = fixtureClient();
    const { request } = client;
    client.request = (async (method: "DELETE", path: string, body?: unknown) => {
      const answer = await request<object>(method, path, body);
      return method === "DELETE" ? { ...answer, incomplete: true } : answer;
    }) as Client["request"];
    return client;
  };

  it("says when some of its data is left, also once the row is gone", async () => {
    const { container, api } = await mountPage({ client: leavingData() });
    await ask("kick");
    await click(confirm("kick")!.querySelector("[data-account-remove-yes]"));
    await vi.waitFor(() => expect(rows()).toEqual(["twitch", "twitch-2"]));
    const left = () => container.querySelector("[data-accounts-left]");
    expect(left()?.textContent).toBe("accountRemoveIncomplete:fixture_viewer (Kick)");
    expect(left()?.getAttribute("role")).toBe("alert");
    await act(async () => void (await api.accounts()));
    expect(left()).not.toBeNull();
    await click(left()!.querySelector("[data-dismiss]"));
    expect(left()).toBeNull();
  });

  describe("keeps the keyboard's place", () => {
    const disclosure = (id: string) => within(id, "[data-account-open]");
    const removeElsewhere = async (api: AuthApi, id: string) => {
      await fixtureClient().request("DELETE", `/v1/accounts/${id}`);
      await act(async () => void (await api.accounts()));
    };
    const removeHere = async (id: string) => {
      await ask(id);
      const yes = confirm(id)!.querySelector<HTMLElement>("[data-account-remove-yes]")!;
      yes.focus();
      await click(yes);
      await vi.waitFor(() => expect(rowOf(id)).toBeNull());
    };

    it("goes back to the row when the question is cancelled", async () => {
      await mountPage();
      await ask("twitch");
      const cancel = confirm("twitch")!.querySelector("[data-account-remove-cancel]");
      expect(document.activeElement).toBe(cancel);
      await click(cancel);
      expect(document.activeElement).toBe(disclosure("twitch"));
    });

    it("moves to the next row of an account removed here, or else to the one before", async () => {
      const client = fixtureClient();
      await client.request("POST", "/v1/accounts/sign-in/twitch/browser-login", {
        address: "https://www.twitch.tv/#access_token=as_third",
      });
      await mountPage();
      expect(rows()).toEqual(["twitch", "twitch-2", "twitch-3", "kick"]);
      await removeHere("twitch-3");
      expect(document.activeElement).toBe(disclosure("twitch-2"));
      await removeHere("twitch");
      expect(document.activeElement).toBe(disclosure("twitch-2"));
    });

    it("moves on also when the browser took it from the button that is at work", async () => {
      const client = fixtureClient();
      const { request } = client;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      client.request = (async (method: "DELETE", path: string, body?: unknown) => {
        if (method === "DELETE") await held;
        return request(method, path, body);
      }) as Client["request"];
      await mountPage({ client });
      await ask("twitch");
      const yes = confirm("twitch")!.querySelector<HTMLButtonElement>("[data-account-remove-yes]")!;
      yes.focus();
      await click(yes);
      expect(yes.disabled).toBe(true);
      // As Chrome does with a disabled button.
      yes.disabled = false;
      yes.blur();
      yes.disabled = true;
      expect(document.activeElement).toBe(document.body);
      await act(async () => release());
      await vi.waitFor(() => expect(rowOf("twitch")).toBeNull());
      expect(document.activeElement).toBe(disclosure("twitch-2"));
    });

    it("moves to the ways to sign in once the platform has no account", async () => {
      await mountPage();
      await removeHere("kick");
      expect(document.activeElement).toBe(
        methodsFor("kick").querySelector("[data-device-login-start]"),
      );
    });

    it("moves on from an account that was removed elsewhere", async () => {
      const { api } = await mountPage();
      await signInTo("twitch-2");
      within("twitch-2", "[data-browser-login-address]")!.focus();
      await removeElsewhere(api, "twitch-2");
      expect(document.activeElement).toBe(disclosure("twitch"));
    });

    it("stays where it is when it was not in that row", async () => {
      const { api } = await mountPage();
      disclosure("kick")!.focus();
      await removeElsewhere(api, "twitch");
      expect(document.activeElement).toBe(disclosure("kick"));
      (document.activeElement as HTMLElement).blur();
      await removeElsewhere(api, "twitch-2");
      expect(document.activeElement).toBe(document.body);
    });
  });

  it("says nothing while the list still has an account that is gone", async () => {
    await mountPage(
      listing(() => [{}], {
        remove: async () => {
          throw new ControlPlaneError(404, "unknown_account", "x");
        },
      }),
    );
    await ask("twitch");
    await click(confirm("twitch")!.querySelector("[data-account-remove-yes]"));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector("[data-accounts-left]")).toBeNull();
  });

  it("says nothing when it was gone already", async () => {
    const { client } = await mountPage();
    await ask("kick");
    await fixtureClient().request("DELETE", "/v1/accounts/kick");
    await click(confirm("kick")!.querySelector("[data-account-remove-yes]"));
    await vi.waitFor(() => expect(rows()).toEqual(["twitch", "twitch-2"]));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(requests(client)).toEqual(["DELETE /v1/accounts/kick"]);
  });

  it("shows why it failed, and can be tried again", async () => {
    await mountPage(
      listing(() => [{}], {
        remove: async () => {
          throw new ControlPlaneError(500, "internal_error", "x");
        },
      }),
    );
    await ask("twitch");
    await click(confirm("twitch")!.querySelector("[data-account-remove-yes]"));
    await vi.waitFor(() =>
      expect(within("twitch", '[data-account-notice="error"]')?.textContent).toBe(
        "appErrorGeneric:internal_error",
      ),
    );
    expect(confirm("twitch")).not.toBeNull();
  });
});

describe("signing in to a platform that has no account", () => {
  beforeEach(() => resetFixture("none"));

  it("sends the pasted Twitch address once and clears it, whatever the answer", async () => {
    const { client } = await mountPage();
    const card = methodsFor("twitch");
    const input = card.querySelector<HTMLInputElement>("[data-browser-login-address]")!;
    await act(async () => type(input, "https://www.twitch.tv/"));
    await click(card.querySelector("[data-browser-login-submit]"));
    await vi.waitFor(() =>
      expect(card.querySelector('[data-account-notice="error"]')).not.toBeNull(),
    );
    expect(input.value).toBe("");
    await paste(card, "as_nightowl");
    await vi.waitFor(() => expect(rows()).toEqual(["twitch"]));
    expect(isOpen("twitch")).toBe(true);
    expect(within("twitch", "[data-account-signed-in]")?.textContent).toBe(
      "appTwitchBrowserLoginDoneAs:nightowl",
    );
    expect(requests(client)).toEqual([
      "POST /v1/accounts/sign-in/twitch/browser-login",
      "POST /v1/accounts/sign-in/twitch/browser-login",
    ]);
  });

  // Signs in to Kick with a file, and answers only on `release`.
  async function importSlowly() {
    resetFixture("several");
    await fixtureClient().request("DELETE", "/v1/accounts/kick");
    const client = fixtureClient();
    const { request } = client;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    client.request = (async (method: "POST", path: string, body?: unknown) => {
      const answer = await request(method, path, body);
      if (path.endsWith("/import")) await held;
      return answer;
    }) as Client["request"];
    await mountPage({ client });
    const submit = () =>
      pick(
        methodsFor("kick"),
        JSON.stringify({ credentials: { kick: { sessionToken: "as_nightowl" } } }),
      );
    return {
      submit,
      finish: async () => {
        await act(async () => release());
        await vi.waitFor(() => expect(rowOf("kick-2")).not.toBeNull());
      },
    };
  }

  it("leaves a row open that was opened while it worked, and keeps what it has to say", async () => {
    const { submit, finish } = await importSlowly();
    await submit();
    await openRow("twitch");
    await finish();
    expect(isOpen("twitch")).toBe(true);
    expect(isOpen("kick-2")).toBe(false);
    await openRow("kick-2");
    expect(within("kick-2", "[data-import-done]")).not.toBeNull();
  });

  it("opens nothing when a row was opened and closed while it worked", async () => {
    const { submit, finish } = await importSlowly();
    await submit();
    await openRow("twitch");
    await openRow("twitch");
    await finish();
    expect(isOpen("kick-2")).toBe(false);
  });

  it("is not taken for a sign-in that was started later", async () => {
    const { submit, finish } = await importSlowly();
    await submit();
    await openRow("twitch");
    await click(methodsFor("kick").querySelector("[data-device-login-start]"));
    await finish();
    expect(isOpen("twitch")).toBe(true);
    expect(isOpen("kick-2")).toBe(false);
  });

  it("opens the new row when only an older choice stands", async () => {
    const { submit, finish } = await importSlowly();
    await openRow("twitch");
    await submit();
    await finish();
    expect(isOpen("kick-2")).toBe(true);
  });

  it("picks up a device login that was waiting when the page opened", async () => {
    await fixtureClient().request("POST", "/v1/accounts/sign-in/kick/device-login", {});
    await mountPage();
    expect(methodsFor("kick").querySelector("[data-device-login-code]")?.textContent).toBe(
      "482913",
    );
  });

  it("shows the Kick code, polls while it is pending and stops once it ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { client, api } = await mountPage();
    await click(methodsFor("kick").querySelector("[data-device-login-start]"));
    await vi.waitFor(() =>
      expect(methodsFor("kick").querySelector("[data-device-login-code]")?.textContent).toBe(
        "482913",
      ),
    );
    const polls = () =>
      client.calls.filter(
        (call) => call.method === "GET" && call.path === "/v1/accounts/sign-in/kick/device-login",
      ).length;
    for (let index = 0; index < 15; index += 1) {
      await act(() => vi.advanceTimersByTimeAsync(DEVICE_LOGIN_POLL_MS - 500));
      // The list is read meanwhile, which must not put off the next poll.
      await act(async () => void (await api.accounts()));
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(polls()).toBe(index + 1);
    }
    await vi.waitFor(() => expect(rows()).toEqual(["kick"]));
    expect(within("kick", "[data-account-signed-in]")?.textContent).toBe("appDeviceLoginApproved");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(polls()).toBe(15);
  });

  it("cancels a pending device login", async () => {
    const { client } = await mountPage();
    const flow = methodsFor("twitch").querySelector("[data-device-login]")!;
    await click(flow.querySelector("[data-device-login-start]"));
    await vi.waitFor(() => expect(flow.querySelector("[data-device-login-cancel]")).not.toBeNull());
    await click(flow.querySelector("[data-device-login-cancel]"));
    await vi.waitFor(() => expect(flow.getAttribute("data-device-login-status")).toBe("cancelled"));
    expect(requests(client)).toContain("DELETE /v1/accounts/sign-in/twitch/device-login");
  });

  // Kick's TV link only opens in Kick's phone app (kick.com has no desktop
  // page for it), so it is a QR code to scan, and a link only on a touch screen.
  it.each([false, true])("shows the Kick link as a QR code (touch screen: %s)", async (touch) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: touch && query === "(any-pointer: coarse)",
    }));
    await mountPage();
    const kick = methodsFor("kick");
    await click(kick.querySelector("[data-device-login-start]"));
    await vi.waitFor(() => expect(kick.querySelector("[data-device-login-code]")).not.toBeNull());
    expect(kick.querySelector("[data-device-login-qr] path")?.getAttribute("d")).toMatch(/^M/);
    expect(Boolean(kick.querySelector("[data-device-login-open]"))).toBe(touch);
    expect(Boolean(kick.querySelector("a[href*='fixture-kick-tv']"))).toBe(touch);
  });

  it("offers the Twitch device link as a link, with no QR code", async () => {
    await mountPage();
    const twitch = methodsFor("twitch");
    await click(twitch.querySelector("[data-device-login-start]"));
    await vi.waitFor(() => expect(twitch.querySelector("[data-device-login-open]")).not.toBeNull());
    expect(twitch.querySelector("[data-device-login-qr]")).toBeNull();
  });

  it("keeps a cancelled device login cancelled when a poll sent before the cancel answers after it", async () => {
    vi.useFakeTimers();
    const pendingLogin: DeviceLoginView = {
      platform: "twitch",
      status: "pending",
      startedAt: "2026-11-07T10:00:00.000Z",
      verificationUrl: "https://www.twitch.tv/activate",
      userCode: "ABCD-EFGH",
    };
    let answerPoll!: (value: DeviceLoginAnswer) => void;
    let answerCancel!: (value: DeviceLoginAnswer) => void;
    const api = {
      deviceLogin: vi.fn(() => new Promise<DeviceLoginAnswer>((resolve) => (answerPoll = resolve))),
      cancelDeviceLogin: vi.fn(
        () => new Promise<DeviceLoginAnswer>((resolve) => (answerCancel = resolve)),
      ),
    } as unknown as AuthApi;
    document.body.innerHTML = '<div id="root"></div>';
    const container = document.getElementById("root")!;
    const adapter = { ...createDemoPopupAdapter(), openLink: vi.fn() };
    await act(async () => {
      root = createRoot(container);
      root.render(
        <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
          <I18nContext.Provider value={i18n}>
            <DeviceLoginFlow
              api={api}
              target={{ platform: "twitch" }}
              initial={pendingLogin}
              onDone={() => undefined}
            />
          </I18nContext.Provider>
        </PopupRuntimeContext.Provider>,
      );
    });
    const flow = container.querySelector('[data-device-login="twitch"]')!;
    await act(async () => {
      vi.advanceTimersByTime(DEVICE_LOGIN_POLL_MS);
    });
    expect(api.deviceLogin).toHaveBeenCalledTimes(1);
    await act(async () =>
      flow.querySelector<HTMLButtonElement>("[data-device-login-cancel]")!.click(),
    );
    // Both answers land before React commits: the cancel's, then the older poll's.
    await act(async () => {
      answerCancel({ deviceLogin: { ...pendingLogin, status: "cancelled" } });
      answerPoll({ deviceLogin: pendingLogin });
    });
    expect(flow.getAttribute("data-device-login-status")).toBe("cancelled");
  });
});

describe("importing the extension's credentials file", () => {
  const FILE = { version: 1, credentials: { kick: { sessionToken: "as_kicksentinel" } } };
  beforeEach(() => resetFixture("onePerPlatform"));

  it("signs in to the platform and says to delete the file, until signed out", async () => {
    const { client } = await mountPage();
    await pick(methodsFor("kick"), JSON.stringify(FILE));
    await vi.waitFor(() => expect(rows()).toEqual(["twitch", "kick"]));
    expect(client.calls.filter(({ path }) => path.endsWith("/import"))).toEqual([
      { method: "POST", path: "/v1/accounts/sign-in/kick/import", body: { ...FILE, options: {} } },
    ]);
    expect(within("kick", "[data-import-done]")?.textContent).toBe("appImportCredentialsDone");
    // Nor is it lost while another row is open.
    await openRow("twitch");
    expect(within("twitch", "[data-import-done]")).toBeNull();
    await openRow("kick");
    expect(within("kick", "[data-import-done]")).not.toBeNull();
    await click(within("kick", "[data-account-logout]"));
    await vi.waitFor(() => expect(within("kick", "[data-account-sign-in]")).not.toBeNull());
    expect(within("kick", "[data-import-done]")).toBeNull();
  });

  it("signs an account in again", async () => {
    await fixtureClient().request("POST", "/v1/accounts/twitch/logout", {});
    const { client } = await mountPage();
    await signInTo("twitch");
    const file = {
      credentials: { twitch: { authToken: "as_fixture_viewer", clientId: "c" } },
    };
    await pick(rowOf("twitch")!, JSON.stringify(file));
    await vi.waitFor(() => expect(within("twitch", "[data-import-done]")).not.toBeNull());
    expect(client.calls[0]).toEqual({
      method: "POST",
      path: "/v1/accounts/twitch/sign-in/import",
      body: file,
    });
  });

  it.each([
    ["is not JSON", "not { json as_kicksentinel"],
    ["is too large to be one", JSON.stringify({ ...FILE, padding: "x".repeat(70_000) })],
  ])("sends nothing when the file %s", async (_name, content) => {
    const { client } = await mountPage();
    await pick(methodsFor("kick"), content);
    await vi.waitFor(() =>
      expect(methodsFor("kick").querySelector('[role="alert"]')?.textContent).toBe(
        "appErrorCredentialsFileInvalid",
      ),
    );
    expect(requests(client)).toEqual([]);
  });

  it("names the platform the file has no sign-in for, and takes another file", async () => {
    resetFixture("none");
    await mountPage();
    await pick(methodsFor("twitch"), JSON.stringify(FILE));
    await vi.waitFor(() =>
      expect(methodsFor("twitch").querySelector('[role="alert"]')?.textContent).toBe(
        "appErrorCredentialsFileLacksPlatform:Twitch",
      ),
    );
    expect(
      methodsFor("twitch").querySelector<HTMLButtonElement>("[data-import-open]")!.disabled,
    ).toBe(false);
  });
});

describe("describeAuthError", () => {
  const unavailable = new ControlPlaneError(503, "upstream_unavailable", "upstream down");

  it("names the platform a sign-in request was for when it is unreachable", () => {
    expect(describeAuthError(unavailable, i18n.t, "kick")).toBe("appErrorPlatformUnavailable:Kick");
  });

  it("names both platforms only when the request was not for one", () => {
    expect(describeAuthError(unavailable, i18n.t)).toBe("appErrorUpstreamUnavailable");
  });

  it("says who signed in instead, and when nobody could tell", () => {
    const other = new ControlPlaneError(409, "other_user", "", undefined, "nightowl");
    expect(describeAuthError(other, i18n.t, "twitch")).toBe("accountOtherUser:nightowl");
    const unnamed = new ControlPlaneError(409, "other_user", "");
    expect(describeAuthError(unnamed, i18n.t, "twitch")).toBe("accountOtherUserUnnamed");
    const unknown = new ControlPlaneError(409, "unknown_user", "");
    expect(describeAuthError(unknown, i18n.t, "twitch")).toBe("accountUnknownUser");
  });
});

describe("Twitch sign-in in the desktop app (#1026)", () => {
  const signInLink = () => document.querySelector<HTMLButtonElement>("[data-sign-in-window-open]");
  const pasteInput = () => document.querySelector("[data-browser-login-address]");
  const error = () => document.querySelector('[data-account-notice="error"]')?.textContent;
  const report = async (detail: unknown) =>
    act(async () => {
      window.dispatchEvent(new CustomEvent(TWITCH_SIGN_IN_EVENT, { detail }));
    });

  beforeEach(() => {
    resetFixture("none");
    Object.defineProperty(window, DESKTOP_HOST_PROPERTY, {
      value: Object.freeze({ twitchSignInWindow: true }),
      configurable: true,
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(window, DESKTOP_HOST_PROPERTY);
  });

  it("keeps the paste flow in a plain browser", async () => {
    Reflect.deleteProperty(window, DESKTOP_HOST_PROPERTY);
    await mountPage();
    expect(document.querySelector("[data-sign-in-window]")).toBeNull();
    expect(pasteInput()).not.toBeNull();
  });

  // The shell posts the address to serve itself, then reports the outcome.
  const signInThroughWindow = (login: string) =>
    fixtureClient().request("POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: `https://www.twitch.tv/#access_token=as_${login}`,
    });

  it("asks the desktop app for its sign-in window and shows who signed in", async () => {
    const { adapter, client } = await mountPage();
    expect(pasteInput()).toBeNull();
    await click(signInLink());
    await vi.waitFor(() => expect(adapter.openLink).toHaveBeenCalledTimes(1));
    const opened = new URL(adapter.openLink.mock.calls[0]![0] as string);
    expect(opened.hash).toBe(`#${SIGN_IN_WINDOW_FRAGMENT}`);
    expect(document.querySelector("[data-sign-in-window-waiting]")).not.toBeNull();

    await signInThroughWindow("nightowl");
    await report({ status: "signedIn", login: "nightowl", environmentOverride: false });
    await vi.waitFor(() =>
      expect(within("twitch", "[data-account-signed-in]")?.textContent).toBe(
        "appTwitchBrowserLoginDoneAs:nightowl",
      ),
    );
    expect(document.querySelector("[data-sign-in-window-waiting]")).toBeNull();
    // The shell posted the address itself: the page never did.
    expect(requests(client).filter((request) => request.startsWith("POST"))).toEqual([]);
  });

  it("tells by the name which account the window signed in to", async () => {
    resetFixture("several");
    await mountPage();
    await signInTo("twitch-2");
    await signInThroughWindow("fixture_viewer");
    await report({ status: "signedIn", login: "fixture_viewer", environmentOverride: false });
    // Not the one it was for, which still waits.
    expect(rowOf("twitch-2")!.textContent).toContain("accountSignInAgain");
    expect(within("twitch-2", "[data-account-signed-in]")).toBeNull();
    expect(signInLink()).not.toBeNull();
    await openRow("twitch");
    expect(within("twitch", "[data-account-signed-in]")).not.toBeNull();
  });

  it("says when the window was closed early, and shows serve's refusal", async () => {
    await mountPage();
    await report({ status: "cancelled" });
    expect(error()).toBe("appTwitchSignInWindowCancelled");
    await report({
      status: "failed",
      error: { status: 400, code: "login_rejected", message: "Twitch rejected the token" },
    });
    expect(error()).toBe("appErrorLoginRejected");
    expect(pasteInput()).toBeNull();
  });

  it.each(["redirect_unreadable", "redirect_unverified"])(
    "falls back to pasting when the window cannot use Twitch's answer (%s)",
    async (code) => {
      const { adapter } = await mountPage();
      await report({ status: "failed", error: { code, message: "x" } });
      expect(error()).toBe("appTwitchSignInWindowUnreadable");
      expect(pasteInput()).not.toBeNull();
      // The paste steps' link is unmarked, so the desktop app opens it in the
      // system browser, where the address can be copied.
      await click(document.querySelector("[data-browser-login-open]"));
      await vi.waitFor(() => expect(adapter.openLink).toHaveBeenCalledTimes(1));
      expect(new URL(adapter.openLink.mock.calls[0]![0] as string).hash).toBe("");
    },
  );

  it("offers the paste flow on request and ignores events it cannot read", async () => {
    await mountPage();
    await report({ status: "somethingElse" });
    await report("not an object");
    expect(document.querySelector("[data-account-notice]")).toBeNull();
    await click(document.querySelector("[data-browser-login-paste]"));
    expect(pasteInput()).not.toBeNull();
    expect(signInLink()).not.toBeNull();
  });
});

describe("in the app", () => {
  const switcher = () => document.querySelector<HTMLElement>("[data-account-switcher]")!;
  const shown = () => switcher().getAttribute("data-account-switcher");
  const headerSwitch = () =>
    document.querySelector("[data-window-header] [data-run-switch]")?.getAttribute("aria-checked");
  const poll = () => act(() => vi.advanceTimersByTimeAsync(5000));

  async function openPage(client = fixtureClient()) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { container } = await mountApp(client);
    await click(switcher());
    await click(document.querySelector("[data-account-manage]"));
    expect(container.querySelector("[data-accounts]")).not.toBeNull();
    return { container, client };
  }

  it("pauses an account that is not shown, and leaves the one shown alone", async () => {
    const { client } = await openPage();
    await click(within("kick", "[data-run-switch]"));
    await vi.waitFor(() => expect(rowOf("kick")!.textContent).toContain(text("pausedStatus")));
    expect(shown()).toBe("twitch");
    expect(headerSwitch()).toBe("true");
    expect(
      client.calls.flatMap(({ path, body }) =>
        (body as { type?: string } | undefined)?.type === "setAutomation" ? [path] : [],
      ),
    ).toEqual(["/v1/accounts/kick/messages"]);
  });

  // The popup keeps the settings it holds through a poll.
  it("moves the header's switch with the account shown, also when all are paused", async () => {
    await openPage();
    await click(within("twitch", "[data-run-switch]"));
    await vi.waitFor(() => expect(headerSwitch()).toBe("false"));
    await click(within("twitch", "[data-run-switch]"));
    await vi.waitFor(() => expect(headerSwitch()).toBe("true"));
    await click(allSwitch());
    await vi.waitFor(() => expect(headerSwitch()).toBe("false"));
    await poll();
    expect(headerSwitch()).toBe("false");
    expect(allSwitch().textContent).toBe(text("accountsResumeAll"));
  });

  it.each([
    ["drops", "queue"],
    ["settings", "settings"],
  ])("opens the %s of the account of the row", async (action, view) => {
    const { container } = await openPage();
    await openRow("kick");
    await click(within("kick", `[data-account-view="${action}"]`));
    expect(shown()).toBe("kick");
    expect(container.querySelector("[data-accounts]")).toBeNull();
    expect(
      container.querySelector(`button[data-view="${view}"]`)?.getAttribute("aria-current"),
    ).toBe("page");
    expect(localStorage.getItem("lurkloot.app.popup:selectedAccount")).toBe('"kick"');
  });

  it("shows the first account once the one shown is removed", async () => {
    localStorage.setItem("lurkloot.app.popup:selectedAccount", '"twitch-2"');
    await openPage();
    expect(shown()).toBe("twitch-2");
    await openRow("twitch-2");
    await click(within("twitch-2", "[data-account-remove]"));
    await click(within("twitch-2", "[data-account-remove-yes]"));
    await vi.waitFor(() => expect(shown()).toBe("twitch"));
    expect(rows()).toEqual(["twitch", "kick"]);
    expect(document.querySelector("[data-app-notice]")).toBeNull();
  });

  it("opens the row of a repeated account picked in the switcher, and still shows the last one", async () => {
    const id = await addRepeated();
    const { container } = await mountApp();
    for (let time = 0; time < 2; time += 1) {
      await click(switcher());
      await click(document.querySelector(`[data-account-option="${id}"]`));
      expect(isOpen(id)).toBe(true);
      expect(shown()).toBe("twitch");
      expect(localStorage.getItem("lurkloot.app.popup:selectedAccount")).toBeNull();
      // Opened by hand the next time, the page has no row open.
      await click(container.querySelector('button[data-view="queue"]'));
      await click(switcher());
      await click(document.querySelector("[data-account-manage]"));
      expect(isOpen(id)).toBe(false);
    }
  });

  it("still knows that all are being paused, and then which failed, when the page is opened again", async () => {
    const client = fixtureClient();
    const { request } = client;
    let answer!: (value: PauseAllAnswer) => void;
    client.request = ((method: "POST", path: string, body?: unknown) =>
      path.endsWith("-all")
        ? new Promise((resolve) => (answer = resolve as typeof answer))
        : request(method, path, body)) as Client["request"];
    const { container } = await openPage(client);
    const failure = () => container.querySelector("[data-accounts-failed]");
    const leave = () => click(container.querySelector('button[data-view="queue"]'));
    const comeBack = async () => {
      await click(switcher());
      await click(document.querySelector("[data-account-manage]"));
    };
    await click(allSwitch());
    await leave();
    await comeBack();
    expect(allSwitch().getAttribute("aria-busy")).toBe("true");
    await act(async () => answer({ changed: [], failed: ["kick"] }));
    await vi.waitFor(() => expect(failure()?.textContent).toContain("fixture_viewer (Kick)"));
    expect(failure()?.getAttribute("role")).toBe("alert");
    expect(allSwitch().getAttribute("aria-busy")).toBe("false");

    // Also when the answer comes while the page is closed.
    await click(allSwitch());
    expect(failure()).toBeNull();
    await leave();
    await act(async () => answer({ changed: [], failed: ["twitch-2"] }));
    await comeBack();
    expect(failure()?.textContent).toContain("fixture_alt (Twitch)");
    await click(failure()!.querySelector("[data-dismiss]"));
    expect(failure()).toBeNull();
  });

  it("sends no list request of its own", async () => {
    const { client } = await openPage();
    const reads = () => client.calls.filter(({ path }) => path === "/v1/accounts").length;
    const before = reads();
    await poll();
    expect(reads()).toBe(before + 1);
  });
});
