import type { PopupWindowFrame } from "@lurkloot/ui";

// The Lurkloot app tab: the popup's views in the window frame, as an extension
// page of its own (entrypoints/app), for when the toolbar popup is too small.
export const APP_TAB_PATH = "/app.html";

/** The app tab's frame: the desktop app's sidebar, header and combined Drops
 * page, without its Accounts view. The extension farms with the browser's own
 * sessions, so it has no accounts of its own to manage: with no `signInView`
 * the status line's Sign in opens the platform's sign-in page, as it does in
 * the toolbar popup, and with no `accounts` the sidebar has no account
 * switcher. */
export function appTabWindowFrame(
  initialSidebar?: PopupWindowFrame["initialSidebar"],
): PopupWindowFrame {
  return { combineDropViews: true, initialSidebar };
}

interface AppTab {
  id?: number;
  windowId?: number;
  url?: string;
}

export interface AppTabBrowserApi {
  runtime: { getURL(path: string): string };
  tabs: {
    query(queryInfo: Record<string, never>): Promise<AppTab[]>;
    update(tabId: number, properties: { active: boolean }): Promise<unknown>;
    create(properties: { url: string }): Promise<unknown>;
  };
  windows?: { update(windowId: number, properties: { focused: boolean }): Promise<unknown> };
}

function isAppTab(url: string | undefined, appUrl: string): boolean {
  if (!url?.startsWith(appUrl)) return false;
  const rest = url.slice(appUrl.length);
  return rest === "" || rest.startsWith("?") || rest.startsWith("#");
}

/** Focuses the app tab if one is open, in whichever window holds it, and
 * opens one otherwise, so the action never stacks up duplicate tabs. Tab URLs
 * are readable through the `tabs` permission the extension already holds. */
export async function openAppTab(api: AppTabBrowserApi): Promise<void> {
  const appUrl = api.runtime.getURL(APP_TAB_PATH);
  const tabs = await api.tabs.query({});
  const existing = tabs.find((tab) => tab.id != null && isAppTab(tab.url, appUrl));
  if (existing?.id == null) {
    await api.tabs.create({ url: appUrl });
    return;
  }
  await api.tabs.update(existing.id, { active: true });
  if (existing.windowId != null) {
    await api.windows?.update(existing.windowId, { focused: true });
  }
}
