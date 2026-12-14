import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import type { AccountsAnswer, AccountView } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { createDemoPopupAdapter } from "@lurkloot/ui";
import { AccountsView } from "../src/accounts/AccountsView";
import type { Asked } from "../src/accounts/AccountsView";
import { type AuthApi, createAuthApi } from "../src/auth";
import { appPreferences } from "../src/preferences";
import { loadViewedAccounts } from "../src/viewedAccount";
import { click } from "./appHarness";
import { fixtureClient } from "./helpers";
// Not exported from the package root: the frame provides it to host views.
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";

// What the tests of the Accounts page share. They stub the globals it needs and
// call `unmountPage` after each test.

// Keys, with their substitutions, so the assertions do not depend on the copy.
export const i18n = {
  t: (key: string, substitutions?: string | string[]) =>
    substitutions === undefined ? key : `${key}:${[substitutions].flat().join("|")}`,
  dir: "ltr" as const,
  locale: "en",
};
let root: Root | undefined;

export function unmountPage(): void {
  if (root) act(() => root?.unmount());
  root = undefined;
}

export type Client = ReturnType<typeof fixtureClient>;

/** The page by itself, over the fixture or over `api`. */
export async function mountPage({
  client = fixtureClient(),
  api = createAuthApi(client),
  asked,
}: {
  client?: Client;
  api?: AuthApi;
  asked?: Asked;
} = {}) {
  document.body.innerHTML = '<div id="root"></div>';
  // The app has read the list by the time the page opens.
  await api.accounts();
  client.calls.length = 0;
  const adapter = { ...createDemoPopupAdapter(), openLink: vi.fn() };
  const frame = { openView: vi.fn(), accountsChanged: vi.fn() };
  const viewed = await loadViewedAccounts(appPreferences(localStorage), api.latest());
  vi.spyOn(viewed, "choose");
  const container = document.getElementById("root")!;
  const opened = vi.fn();
  const render = async (asked?: Asked) => {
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
  await render(asked);
  return { container, client, api, adapter, frame, viewed, render, opened };
}

/** The page over a serve that lists these accounts. */
export function listing(accounts: () => Partial<AccountView>[], answers: Partial<AuthApi> = {}) {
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

export const HEALTHY: AccountView["auth"] = {
  status: "healthy",
  credential: { present: true, source: "stored", status: "checking" },
};

export const rowOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-account-row="${id}"]`);
export const rows = () =>
  [...document.querySelectorAll("[data-account-row]")].map((row) =>
    row.getAttribute("data-account-row"),
  );
export const within = (id: string, selector: string) =>
  rowOf(id)!.querySelector<HTMLElement>(selector);
export const openRow = (id: string) => click(within(id, "[data-account-open]"));
export const isOpen = (id: string) =>
  within(id, "[data-account-open]")?.getAttribute("aria-expanded") === "true";
export const signInTo = (id: string) => click(within(id, "[data-account-sign-in]"));
export const addButton = () => document.querySelector<HTMLElement>("[data-accounts-add]")!;
/** The form that adds an account, whichever platform it is on. */
export const addForm = () => document.querySelector<HTMLElement>("[data-add-account]")!;
export const inForm = (selector: string) => addForm().querySelector<HTMLElement>(selector);
/** The form at its second step, for this platform. */
export const methodsFor = (platform: Platform) =>
  document.querySelector<HTMLElement>(`[data-add-account="${platform}"][data-add-step="signIn"]`)!;
/** Opens the form, if it is not, and goes on to the ways to sign in. */
export async function addTo(platform: Platform): Promise<HTMLElement> {
  if (!addForm()) await click(addButton());
  await click(inForm(`[data-add-platform="${platform}"]`));
  await click(inForm("[data-add-sign-in]"));
  return methodsFor(platform);
}
export const allSwitch = () => document.querySelector<HTMLElement>("[data-accounts-switch-all]")!;
export const requests = (client: Client) =>
  client.calls
    .filter(({ method, path }) => !(method === "GET" && path === "/v1/accounts"))
    .map(({ method, path }) => `${method} ${path}`);

export function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Pastes an address with this token into the sign-in steps inside `element`. */
export async function paste(element: Element, token: string) {
  await act(async () =>
    type(
      element.querySelector<HTMLInputElement>("[data-browser-login-address]")!,
      `https://www.twitch.tv/#access_token=${token}`,
    ),
  );
  await click(element.querySelector("[data-browser-login-submit]"));
}

export async function pick(element: Element, content: string) {
  const input = element.querySelector<HTMLInputElement>("[data-import-file]")!;
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [new File([content], "lurkloot-credentials.json", { type: "application/json" })],
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
