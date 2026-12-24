import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { Platform } from "@lurkloot/shared/models";
import { PLATFORM_SWITCH_KEY } from "@lurkloot/shared/preferences";
import { App } from "../src/App";
import { loadAppCatalogs } from "../src/i18n";
import { appPreferences, STORAGE_PREFIX } from "../src/preferences";
import { createTokenPromptBridge } from "../src/tokenPrompt";
import type { WebLoginApi } from "../src/webLogin";
import { fixtureClient } from "./helpers";

let root: Root | undefined;

export function unmountApp(): void {
  if (root) act(() => root?.unmount());
  root = undefined;
}

// A serve without the page's own sign-in, so a test that does not ask for one
// sends no request for it.
const NO_SIGN_IN: WebLoginApi = {
  status: async () => ({ available: false, method: null, signedIn: false }),
  signIn: async () => ({ ok: false, code: "not_found" }),
  setUp: async () => ({ ok: false, code: "not_found" }),
  chooseToken: async () => ({ ok: false, code: "not_found" }),
  signOut: async () => ({ ok: false, code: "not_found" }),
};

/** The whole app over a client, by default the fixture's. Unmount it with
 * `unmountApp` after each test. */
export async function mountApp(
  client = fixtureClient(),
  tokens = createTokenPromptBridge(),
  webLogin = NO_SIGN_IN,
) {
  document.body.innerHTML = '<div id="root"></div>';
  const catalogs = await loadAppCatalogs("browser", "en-US");
  const container = document.getElementById("root")!;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <App
        client={client}
        subscribeTokenRequests={tokens.subscribe}
        initialCatalogs={catalogs}
        preferences={appPreferences(localStorage)}
        uiLanguage="en-US"
        webLogin={webLogin}
      />,
    );
  });
  await vi.waitFor(() => expect(container.querySelector("main[data-frame=window]")).not.toBeNull());
  await vi.waitFor(() =>
    expect(container.querySelector('button[data-view="queue"]')).not.toBeNull(),
  );
  return { container, client };
}

/** Shows a platform's account, or the page of one nobody is signed in to, which
 * the account switcher does not list. The test has turned the switch on. */
export const viewPlatform = (container: Element, platform: Platform) =>
  click(container.querySelector(`[data-platform-status="${platform}"]`));

/** Turns on "Show the Twitch and Kick switch", before the app is mounted. */
export const showPlatformSwitch = () =>
  localStorage.setItem(STORAGE_PREFIX + PLATFORM_SWITCH_KEY, "true");

export async function click(element: Element | null | undefined) {
  if (!element) throw new Error("element missing");
  await act(async () => {
    (element as HTMLElement).click();
  });
}
