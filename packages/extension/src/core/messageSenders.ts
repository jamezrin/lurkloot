import type { RuntimeMessage } from "@lurkloot/shared/messages";
import { APP_TAB_PATH } from "./appTab";

// Who may send the background which runtime message.
//
// Hiding an action in a surface's UI does not stop that surface's process from
// sending the message, and a content script shares its process with the page it
// runs in. So the background decides from the sender the browser reports, never
// from anything in the message.
export type MessageSenderKind =
  // The toolbar popup and the app tab: every action of the user.
  | "page"
  // The popup UI in an iframe on twitch.tv and kick.com. It has no credential
  // export and no reset (inPagePanelAdapter.ts).
  | "panel"
  // The content scripts, or anything else outside the extension's own pages.
  | "content";

export interface RuntimeMessageSender {
  // The address of the document that sent the message, as the browser reports it.
  url?: string;
  tab?: { id?: number; url?: string };
}

const PAGE_PATHS: ReadonlySet<string> = new Set(["/popup.html", APP_TAB_PATH]);
const PANEL_PATH = "/inpagePanel.html";

// An unknown or missing address gets the least: a new extension page has to be
// added here before it can send anything of its own.
export function messageSenderKind(
  sender: RuntimeMessageSender | undefined,
  extensionOrigin: string,
): MessageSenderKind {
  // Compared as text: the origin of a moz-extension: URL is "null" in some engines.
  const prefix = `${extensionOrigin}/`;
  if (!sender?.url?.startsWith(prefix)) return "content";
  const path = `/${sender.url.slice(prefix.length).split(/[?#]/, 1)[0]}`;
  if (PAGE_PATHS.has(path)) return "page";
  return path === PANEL_PATH ? "panel" : "content";
}

const PAGE_ONLY = ["page"] as const;
const POPUP_UI = ["page", "panel"] as const;
const CONTENT_ONLY = ["content"] as const;

// Exhaustive, so a new message does not compile until its senders are named.
const ALLOWED_SENDERS: Record<RuntimeMessage["type"], readonly MessageSenderKind[]> = {
  exportCliCredentials: PAGE_ONLY,
  resetExtension: PAGE_ONLY,
  // The panel has no file downloads, so it never asks.
  exportDiagnostics: PAGE_ONLY,
  getSnapshot: POPUP_UI,
  setPlatformEnabled: POPUP_UI,
  setAutomation: POPUP_UI,
  saveSettings: POPUP_UI,
  claimReward: POPUP_UI,
  removeCompletedCampaigns: POPUP_UI,
  selectRewardLane: POPUP_UI,
  switchChannel: POPUP_UI,
  revealRewardCode: POPUP_UI,
  markRewardCodeRedeemed: POPUP_UI,
  searchCategories: POPUP_UI,
  tickNow: POPUP_UI,
  resumeAfterManualClose: POPUP_UI,
  dismissCriticalFailure: POPUP_UI,
  testNotificationChannel: POPUP_UI,
  setTwitchExtensionEnabled: POPUP_UI,
  getActivity: POPUP_UI,
  getActivitySessions: POPUP_UI,
  clearActivity: POPUP_UI,
  // The nav button's menu adds the channel being watched (inPagePanel.ts).
  updateIdleWatchlist: ["page", "panel", "content"],
  getPlaybackControl: CONTENT_ONLY,
  playbackTelemetry: CONTENT_ONLY,
  getTabId: CONTENT_ONLY,
};

export function senderMaySend(kind: MessageSenderKind, type: RuntimeMessage["type"]): boolean {
  // A type this build does not know, `toString` included, has no senders. Nor has
  // one that is not a string: a lookup reads ["getTabId"] as "getTabId", but the
  // dispatcher's own comparisons do not.
  return (
    typeof type === "string"
    && Object.hasOwn(ALLOWED_SENDERS, type)
    && ALLOWED_SENDERS[type].includes(kind)
  );
}
