import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountsAnswer,
  AccountView,
  DeviceLoginAnswer,
  DeviceLoginView,
  PlatformAuthHealthView,
} from "@lurkloot/shared/controlPlane";
import {
  AccountsView,
  DEVICE_LOGIN_POLL_MS,
  DeviceLoginFlow,
  describeAuthError,
} from "../src/accounts";
import { ControlPlaneError } from "../src/api";
import { type AuthApi, createAuthApi } from "../src/auth";
import {
  DESKTOP_HOST_PROPERTY,
  SIGN_IN_WINDOW_FRAGMENT,
  TWITCH_SIGN_IN_EVENT,
} from "../src/desktopHost";
import { replaceFixtureAccount, resetFixture } from "../fixture/controlPlane";
import { appPreferences } from "../src/preferences";
import { loadViewedAccounts } from "../src/viewedAccount";
import { fixtureClient } from "./helpers";
import type { Platform } from "@lurkloot/shared/models";
import { createDemoPopupAdapter } from "@lurkloot/ui";
// Not exported from the package root: the frame provides it to host views.
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";

// Keys, with their substitutions, so the assertions do not depend on the copy.
const i18n = {
  t: (key: string, substitutions?: string | string[]) =>
    substitutions === undefined ? key : `${key}:${[substitutions].flat().join("|")}`,
  dir: "ltr" as const,
  locale: "en",
};

let root: Root | undefined;

beforeEach(() => {
  resetFixture("onePerPlatform");
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountAccounts({ signedIn = false } = {}) {
  document.body.innerHTML = '<div id="root"></div>';
  const client = fixtureClient();
  const api = createAuthApi(client);
  // The fixture starts signed in to Twitch, which hides the ways to sign in.
  if (!signedIn) {
    const { accounts } = await api.accounts();
    await api.logout(accounts.find(({ platform }) => platform === "twitch")!.id);
  }
  client.calls.length = 0;
  const adapter = { ...createDemoPopupAdapter(), openLink: vi.fn() };
  const container = document.getElementById("root")!;
  const viewed = await loadViewedAccounts(appPreferences(localStorage), []);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={i18n}>
          <AccountsView api={api} viewed={viewed} />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
  });
  await vi.waitFor(() =>
    expect(
      container
        .querySelector('[data-account="kick"] [data-account-status]')
        ?.getAttribute("data-account-status"),
    ).toBe("missing_credentials"),
  );
  return { container, client, adapter };
}

/** The view over a serve whose accounts both answer with `auth`. */
async function mountStatus(
  auth: PlatformAuthHealthView,
  answers: Partial<AuthApi> = {},
  logins: Partial<Record<Platform, string>> = {},
) {
  const account = (platform: Platform): AccountView => ({
    // Not the platform's name: the card finds its account by platform.
    id: `${platform}-7`,
    platform,
    ...(logins[platform] ? { login: logins[platform] } : {}),
    enabled: true,
    running: true,
    auth: { ...auth },
    deviceLogin: null,
  });
  const api = {
    ...answers,
    accounts: async (): Promise<Partial<AccountsAnswer>> => ({
      accounts: [account("twitch"), account("kick")],
      deviceLogins: { twitch: null, kick: null },
    }),
  } as unknown as AuthApi;
  document.body.innerHTML = '<div id="root"></div>';
  const container = document.getElementById("root")!;
  const adapter = { ...createDemoPopupAdapter(), openLink: vi.fn() };
  await act(async () => {
    root = createRoot(container);
    root.render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={i18n}>
          <AccountsView
            api={api}
            viewed={await loadViewedAccounts(appPreferences(localStorage), [])}
          />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
  });
  return { container };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Accounts", () => {
  it("sends the pasted Twitch address once and clears it, whatever the answer", async () => {
    const { container, client } = await mountAccounts();
    const input = container.querySelector<HTMLInputElement>("[data-browser-login-address]")!;
    const submit = container.querySelector<HTMLButtonElement>("[data-browser-login-submit]")!;

    await act(async () => type(input, "https://www.twitch.tv/"));
    await act(async () => submit.click());
    await vi.waitFor(() =>
      expect(container.querySelector('[data-account-notice="error"]')).not.toBeNull(),
    );
    expect(input.value).toBe("");

    const address = "https://www.twitch.tv/#access_token=abc123def456&scope=&token_type=bearer";
    await act(async () => type(input, address));
    await act(async () => submit.click());
    await vi.waitFor(() =>
      expect(container.querySelector("[data-account-signed-in]")?.textContent).toContain(
        "fixture_viewer",
      ),
    );
    expect(input.value).toBe("");
    expect(
      client.calls.filter((call) => call.path === "/v1/accounts/twitch/sign-in/browser-login"),
    ).toHaveLength(2);
    // The address is never kept: not on the page, not in either storage.
    expect(container.innerHTML).not.toContain("abc123def456");
    expect(JSON.stringify({ ...localStorage })).not.toContain("abc123def456");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("abc123def456");
  });

  it("shows the account instead of the ways to sign in once signed in, and back after signing out", async () => {
    const { container } = await mountAccounts();
    const twitch = container.querySelector('[data-account="twitch"]')!;
    expect(twitch.querySelector("[data-account-signed-in]")).toBeNull();
    expect(twitch.querySelector("[data-account-logout]")).toBeNull();

    const input = twitch.querySelector<HTMLInputElement>("[data-browser-login-address]")!;
    await act(async () => type(input, "https://www.twitch.tv/#access_token=abc123def456"));
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-browser-login-submit]")!.click(),
    );
    await vi.waitFor(() =>
      expect(twitch.querySelector("[data-account-signed-in]")?.textContent).toBe(
        "appTwitchBrowserLoginDoneAs:fixture_viewer",
      ),
    );
    expect(twitch.querySelector("[data-browser-login-address]")).toBeNull();
    expect(twitch.querySelector("[data-device-login]")).toBeNull();
    // The other platform is still signed out.
    expect(container.querySelector('[data-device-login="kick"]')).not.toBeNull();

    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-account-logout]")!.click(),
    );
    await vi.waitFor(() =>
      expect(twitch.querySelector("[data-browser-login-address]")).not.toBeNull(),
    );
    expect(twitch.querySelector("[data-account-signed-in]")).toBeNull();
    expect(twitch.querySelector('[data-account-notice="ok"]')?.textContent).toBe(
      "appAccountSignedOutDone",
    );

    // Signed in again, the card no longer says "Signed out."
    await act(async () =>
      type(
        twitch.querySelector<HTMLInputElement>("[data-browser-login-address]")!,
        "https://www.twitch.tv/#access_token=abc123def456",
      ),
    );
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-browser-login-submit]")!.click(),
    );
    await vi.waitFor(() => expect(twitch.querySelector("[data-account-logout]")).not.toBeNull());
    expect(twitch.querySelector("[data-account-notice]")).toBeNull();
  });

  it("adds an account where there is none, and leaves one that repeats it out", async () => {
    const client = fixtureClient();
    replaceFixtureAccount("twitch", "twitch-2");
    const { accounts } = await createAuthApi(client).accounts();
    const { placeholder: _placeholder, ...twitch } = accounts.find(
      ({ platform }) => platform === "twitch",
    )!;
    const viewed = await loadViewedAccounts(appPreferences(localStorage), accounts);
    expect(viewed.current([{ ...twitch, id: "twitch", repeats: "twitch-2" }, twitch]).twitch).toBe(
      twitch,
    );

    const mounted = await mountAccounts();
    const card = mounted.container.querySelector('[data-account="twitch"]')!;
    expect(card.querySelector("[data-account-status]")?.getAttribute("data-account-status")).toBe(
      "missing_credentials",
    );
    await act(async () =>
      card.querySelector<HTMLButtonElement>("[data-device-login-start]")!.click(),
    );
    await act(async () =>
      type(
        card.querySelector<HTMLInputElement>("[data-browser-login-address]")!,
        "https://www.twitch.tv/#access_token=abc123def456",
      ),
    );
    await act(async () =>
      card.querySelector<HTMLButtonElement>("[data-browser-login-submit]")!.click(),
    );
    await vi.waitFor(() => expect(card.querySelector("[data-account-logout]")).not.toBeNull());
    expect(
      mounted.client.calls.filter(({ method }) => method === "POST").map(({ path }) => path),
    ).toEqual([
      "/v1/accounts/sign-in/twitch/device-login",
      "/v1/accounts/sign-in/twitch/browser-login",
    ]);
  });

  it("signs out of the account the card shows, whatever its id", async () => {
    replaceFixtureAccount("twitch", "twitch-2");
    const { container, client } = await mountAccounts();
    const twitch = container.querySelector('[data-account="twitch"]')!;
    const input = twitch.querySelector<HTMLInputElement>("[data-browser-login-address]")!;
    await act(async () => type(input, "https://www.twitch.tv/#access_token=abc123def456"));
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-browser-login-submit]")!.click(),
    );
    const signOut = () => twitch.querySelector<HTMLButtonElement>("[data-account-logout]");
    await vi.waitFor(() => expect(signOut()).not.toBeNull());
    await act(async () => signOut()!.click());
    await vi.waitFor(() =>
      expect(twitch.querySelector("[data-browser-login-address]")).not.toBeNull(),
    );
    expect(client.calls).toContainEqual({
      method: "POST",
      path: "/v1/accounts/twitch-2/logout",
      body: {},
    });
  });

  it("reads the accounts again when the one to sign out of is gone", async () => {
    resetFixture("onePerPlatform");
    const { container, client } = await mountAccounts({ signedIn: true });
    const twitch = container.querySelector('[data-account="twitch"]')!;
    replaceFixtureAccount("twitch", "twitch-2");
    const reads = () => client.calls.filter(({ path }) => path === "/v1/accounts").length;
    const before = reads();
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-account-logout]")!.click(),
    );
    await vi.waitFor(() =>
      expect(twitch.querySelector('[data-account-notice="error"]')?.textContent).toBe(
        "appErrorGeneric:unknown_account",
      ),
    );
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
    // It never signs out of an account the card did not show.
    expect(client.calls.filter(({ path }) => path.endsWith("/logout"))).toHaveLength(1);
  });

  it("shows the username of a signed-in account, and nothing where there is none", async () => {
    const signedIn: PlatformAuthHealthView = {
      status: "healthy",
      credential: { present: true, source: "stored", status: "checking" },
    };
    const { container } = await mountStatus(signedIn, {}, { kick: "fixture_viewer" });
    const name = (platform: Platform) =>
      container.querySelector(`[data-account="${platform}"] [data-account-login]`);
    expect(name("kick")?.textContent).toBe("fixture_viewer");
    expect(name("twitch")).toBeNull();
  });

  // serve still knows who was signed in last.
  it("does not show the username of a signed-out account", async () => {
    const { container } = await mountStatus(
      {
        status: "missing_credentials",
        credential: { present: false, source: "none", status: "missing_credentials" },
      },
      {},
      { kick: "fixture_viewer" },
    );
    expect(container.querySelector("[data-account-login]")).toBeNull();
  });

  it.each([
    ["invalid_credentials", false],
    ["unavailable", true],
    ["checking", true],
  ] as const)(
    "with a saved sign-in that is %s, shows it as signed in: %s",
    async (status, kept) => {
      const { container } = await mountStatus({
        status,
        credential: { present: true, source: "stored", status: "checking" },
      });
      for (const platform of ["twitch", "kick"]) {
        const card = container.querySelector(`[data-account="${platform}"]`)!;
        expect(Boolean(card.querySelector("[data-account-signed-in]"))).toBe(kept);
        expect(Boolean(card.querySelector("[data-device-login]"))).toBe(!kept);
        expect(card.querySelector("[data-account-logout]")).not.toBeNull();
      }
    },
  );

  // A platform that is off is not probed, so its last check can predate a
  // sign-in or sign-out: what is saved decides then.
  it.each([
    ["missing_credentials", "stored", "healthy"],
    ["healthy", "none", "missing_credentials"],
  ] as const)(
    "goes by the saved sign-in when the last check (%s) predates it (%s)",
    async (status, source, shown) => {
      const { container } = await mountStatus({
        status,
        credential: {
          present: source === "stored",
          source,
          status: source === "stored" ? "checking" : "missing_credentials",
        },
      });
      const card = container.querySelector('[data-account="kick"]')!;
      expect(card.querySelector("[data-account-status]")?.getAttribute("data-account-status")).toBe(
        shown,
      );
      expect(Boolean(card.querySelector("[data-account-signed-in]"))).toBe(source === "stored");
    },
  );

  it("says it cannot check when the saved sign-ins cannot be read", async () => {
    const { container } = await mountStatus({
      status: "healthy",
      credential: { present: false, source: "none", status: "unavailable" },
    });
    expect(
      container
        .querySelector('[data-account="kick"] [data-account-status]')
        ?.getAttribute("data-account-status"),
    ).toBe("unavailable");
  });

  // A platform that is off is not checked again after a new sign-in.
  it("drops an old rejection once a new sign-in replaces it, but not a later one", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const auth: PlatformAuthHealthView = {
      status: "invalid_credentials",
      checkedAt: "2026-12-12T10:00:00.000Z",
      credential: { present: true, source: "stored", status: "checking" },
    };
    const { container } = await mountStatus(auth, {
      completeBrowserLogin: async () => ({
        platform: "twitch",
        accountId: "twitch-7",
        outcome: "refreshed",
        environmentOverride: false,
        login: "viewer",
      }),
    });
    const twitch = container.querySelector('[data-account="twitch"]')!;
    const signedIn = () => twitch.querySelector("[data-account-signed-in]");
    expect(signedIn()).toBeNull();

    await act(async () =>
      type(
        twitch.querySelector<HTMLInputElement>("[data-browser-login-address]")!,
        "https://www.twitch.tv/#access_token=abc123def456",
      ),
    );
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-browser-login-submit]")!.click(),
    );
    await vi.waitFor(() => expect(signedIn()).not.toBeNull());
    expect(twitch.querySelector("[data-account-status]")?.textContent).toBe("appAccountSignedIn");
    // Kick's own rejection stands.
    expect(container.querySelector('[data-device-login="kick"]')).not.toBeNull();

    // The new sign-in is checked, and refused too.
    auth.checkedAt = "2026-12-12T10:05:00.000Z";
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await vi.waitFor(() => expect(signedIn()).toBeNull());
    expect(twitch.querySelector("[data-browser-login-address]")).not.toBeNull();
  });

  it("shows the Kick code, polls while it is pending and stops once it ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { container, client } = await mountAccounts();
    const kick = container.querySelector('[data-device-login="kick"]')!;

    await act(async () =>
      kick.querySelector<HTMLButtonElement>("[data-device-login-start]")!.click(),
    );
    await vi.waitFor(() =>
      expect(kick.querySelector("[data-device-login-code]")?.textContent).toBe("482913"),
    );

    const polls = () =>
      client.calls.filter(
        (call) => call.method === "GET" && call.path === "/v1/accounts/sign-in/kick/device-login",
      ).length;
    // The fixture approves on the fifteenth poll.
    for (let index = 0; index < 15; index += 1) {
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      await vi.waitFor(() => expect(polls()).toBe(index + 1));
    }
    await vi.waitFor(() => expect(kick.getAttribute("data-device-login-status")).toBe("approved"));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(polls()).toBe(15);
  });

  it("cancels a pending device login", async () => {
    const { container, client } = await mountAccounts();
    const twitch = container.querySelector('[data-device-login="twitch"]')!;
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-device-login-start]")!.click(),
    );
    await vi.waitFor(() =>
      expect(twitch.querySelector("[data-device-login-cancel]")).not.toBeNull(),
    );
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-device-login-cancel]")!.click(),
    );
    await vi.waitFor(() =>
      expect(twitch.getAttribute("data-device-login-status")).toBe("cancelled"),
    );
    expect(client.calls).toContainEqual({
      method: "DELETE",
      path: "/v1/accounts/twitch/sign-in/device-login",
    });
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
              onChanged={() => undefined}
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

  // Kick's TV link only opens in Kick's phone app (kick.com has no desktop
  // page for it), so it is a QR code to scan, and a link only on a touch screen.
  it("shows the Kick link as a QR code and offers it as a link only on a touch screen", async () => {
    const start = async (touch: boolean) => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: touch && query === "(any-pointer: coarse)",
      }));
      resetFixture("onePerPlatform");
      const { container } = await mountAccounts();
      const kick = container.querySelector('[data-device-login="kick"]')!;
      await act(async () =>
        kick.querySelector<HTMLButtonElement>("[data-device-login-start]")!.click(),
      );
      await vi.waitFor(() => expect(kick.querySelector("[data-device-login-code]")).not.toBeNull());
      return kick;
    };

    const desktop = await start(false);
    expect(desktop.querySelector("[data-device-login-qr] path")?.getAttribute("d")).toMatch(/^M/);
    expect(desktop.querySelector("[data-device-login-open]")).toBeNull();
    expect(desktop.querySelector("a[href*='fixture-kick-tv']")).toBeNull();
    act(() => root?.unmount());
    root = undefined;

    const phone = await start(true);
    expect(phone.querySelector("[data-device-login-qr]")).not.toBeNull();
    expect(phone.querySelector("[data-device-login-open]")).not.toBeNull();
  });

  it("offers the Twitch device link as a link, with no QR code", async () => {
    const { container } = await mountAccounts();
    const twitch = container.querySelector('[data-device-login="twitch"]')!;
    await act(async () =>
      twitch.querySelector<HTMLButtonElement>("[data-device-login-start]")!.click(),
    );
    await vi.waitFor(() => expect(twitch.querySelector("[data-device-login-open]")).not.toBeNull());
    expect(twitch.querySelector("[data-device-login-qr]")).toBeNull();
  });
});

describe("importing the extension's credentials file", () => {
  const FILE = { version: 1, credentials: { kick: { sessionToken: "kick-sentinel" } } };

  async function pick(container: HTMLElement, platform: Platform, content: string) {
    const input = container.querySelector<HTMLInputElement>(`[data-import-file="${platform}"]`)!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File([content], "lurkloot-credentials.json", { type: "application/json" })],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  const card = (container: HTMLElement, platform: Platform) =>
    container.querySelector<HTMLElement>(`[data-account="${platform}"]`)!;

  it("signs in to the card's platform and says to delete the file", async () => {
    const { container, client } = await mountAccounts();
    await pick(container, "kick", JSON.stringify(FILE));
    await vi.waitFor(() =>
      expect(card(container, "kick").querySelector("[data-account-signed-in]")).not.toBeNull(),
    );
    expect(client.calls.filter(({ path }) => path.endsWith("/import"))).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/v1/accounts/sign-in/kick/import",
        body: FILE,
      }),
    ]);
    // The reminder outlives the import's own controls.
    expect(card(container, "kick").querySelector("[data-import-open]")).toBeNull();
    expect(card(container, "kick").querySelector("[data-import-done]")?.textContent).toBe(
      "appImportCredentialsDone",
    );
    expect(card(container, "twitch").querySelector("[data-import-done]")).toBeNull();
    expect(container.innerHTML).not.toContain("kick-sentinel");
  });

  it("drops the reminder once signed out", async () => {
    const { container } = await mountAccounts();
    await pick(container, "kick", JSON.stringify(FILE));
    await vi.waitFor(() =>
      expect(container.querySelector('[data-account-logout="kick"]')).not.toBeNull(),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-account-logout="kick"]')!.click();
    });
    await vi.waitFor(() =>
      expect(container.querySelector('[data-import-open="kick"]')).not.toBeNull(),
    );
    expect(container.querySelector("[data-import-done]")).toBeNull();
  });

  it.each([
    ["is not JSON", "not { json kick-sentinel"],
    ["is too large to be one", JSON.stringify({ ...FILE, padding: "x".repeat(70_000) })],
  ])("sends nothing when the file %s", async (_name, content) => {
    const { container, client } = await mountAccounts();
    await pick(container, "kick", content);
    await vi.waitFor(() =>
      expect(card(container, "kick").querySelector('[role="alert"]')?.textContent).toBe(
        "appErrorCredentialsFileInvalid",
      ),
    );
    expect(client.calls.some(({ path }) => path.endsWith("/import"))).toBe(false);
  });

  it("names the platform the file has no sign-in for, and takes another file", async () => {
    const { container } = await mountAccounts();
    await pick(container, "twitch", JSON.stringify(FILE));
    await vi.waitFor(() =>
      expect(card(container, "twitch").querySelector('[role="alert"]')?.textContent).toBe(
        "appErrorCredentialsFileLacksPlatform:Twitch",
      ),
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-import-open="twitch"]')!.disabled,
    ).toBe(false);
  });
});

describe("describeAuthError", () => {
  it("names Kick when Kick rejects the imported credentials", () => {
    const refused = new ControlPlaneError(422, "login_rejected", "rejected");
    expect(describeAuthError(refused, i18n.t, "kick")).toBe("Kick: authSignInRejected");
  });

  const unavailable = new ControlPlaneError(503, "upstream_unavailable", "upstream down");

  it("names the platform a sign-in request was for when it is unreachable", () => {
    expect(describeAuthError(unavailable, i18n.t, "kick")).toBe("appErrorPlatformUnavailable:Kick");
  });

  it("names both platforms only when the request was not for one", () => {
    expect(describeAuthError(unavailable, i18n.t)).toBe("appErrorUpstreamUnavailable");
  });
});

describe("Twitch sign-in in the desktop app (#1026)", () => {
  const signInLink = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>("[data-sign-in-window-open]");
  const pasteInput = (container: HTMLElement) =>
    container.querySelector<HTMLInputElement>("[data-browser-login-address]");
  const report = async (detail: unknown) =>
    act(async () => {
      window.dispatchEvent(new CustomEvent(TWITCH_SIGN_IN_EVENT, { detail }));
    });

  afterEach(() => {
    Reflect.deleteProperty(window, DESKTOP_HOST_PROPERTY);
  });

  function asDesktopApp() {
    Object.defineProperty(window, DESKTOP_HOST_PROPERTY, {
      value: Object.freeze({ twitchSignInWindow: true }),
      configurable: true,
    });
  }

  it("keeps the paste flow in a plain browser", async () => {
    const { container } = await mountAccounts();
    expect(container.querySelector("[data-sign-in-window]")).toBeNull();
    expect(pasteInput(container)).not.toBeNull();
  });

  it("asks the desktop app for its sign-in window and shows who signed in", async () => {
    asDesktopApp();
    const { container, adapter, client } = await mountAccounts();
    expect(pasteInput(container)).toBeNull();

    await act(async () => signInLink(container)!.click());
    await vi.waitFor(() => expect(adapter.openLink).toHaveBeenCalledTimes(1));
    const opened = new URL(adapter.openLink.mock.calls[0][0] as string);
    expect(opened.hash).toBe(`#${SIGN_IN_WINDOW_FRAGMENT}`);
    expect(container.querySelector("[data-sign-in-window-waiting]")).not.toBeNull();

    // The shell posts the address to serve itself, then reports the outcome.
    await client.request("POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: "https://www.twitch.tv/#access_token=as_fixture_viewer",
    });
    client.calls.length = 0;
    await report({ status: "signedIn", login: "fixture_viewer", environmentOverride: false });
    await vi.waitFor(() =>
      expect(container.querySelector("[data-account-signed-in]")?.textContent).toBe(
        "appTwitchBrowserLoginDoneAs:fixture_viewer",
      ),
    );
    expect(container.querySelector("[data-sign-in-window-waiting]")).toBeNull();
    // The shell posted the address itself: the page never did.
    expect(
      client.calls.filter(
        (call) =>
          call.method === "POST" && call.path === "/v1/accounts/sign-in/twitch/browser-login",
      ),
    ).toHaveLength(0);
  });

  it("says when the window was closed early, and shows serve's refusal", async () => {
    asDesktopApp();
    const { container } = await mountAccounts();
    await report({ status: "cancelled" });
    expect(container.querySelector('[data-account-notice="error"]')?.textContent).toBe(
      "appTwitchSignInWindowCancelled",
    );
    await report({
      status: "failed",
      error: { status: 400, code: "login_rejected", message: "Twitch rejected the token" },
    });
    expect(container.querySelector('[data-account-notice="error"]')?.textContent).toBe(
      "appErrorLoginRejected",
    );
    expect(pasteInput(container)).toBeNull();
  });

  it.each(["redirect_unreadable", "redirect_unverified"])(
    "falls back to pasting when the window cannot use Twitch's answer (%s)",
    async (code) => {
      asDesktopApp();
      const { container, adapter } = await mountAccounts();
      await report({ status: "failed", error: { code, message: "x" } });
      expect(container.querySelector('[data-account-notice="error"]')?.textContent).toBe(
        "appTwitchSignInWindowUnreadable",
      );
      expect(pasteInput(container)).not.toBeNull();
      // The paste steps' link is unmarked, so the desktop app opens it in the
      // system browser, where the address can be copied.
      await act(async () =>
        container.querySelector<HTMLButtonElement>("[data-browser-login-open]")!.click(),
      );
      await vi.waitFor(() => expect(adapter.openLink).toHaveBeenCalledTimes(1));
      expect(new URL(adapter.openLink.mock.calls[0][0] as string).hash).toBe("");
    },
  );

  it("offers the paste flow on request and ignores events it cannot read", async () => {
    asDesktopApp();
    const { container } = await mountAccounts();
    await report({ status: "somethingElse" });
    await report("not an object");
    expect(container.querySelector("[data-account-notice]")).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>("[data-browser-login-paste]")!.click(),
    );
    expect(pasteInput(container)).not.toBeNull();
    expect(signInLink(container)).not.toBeNull();
  });
});
