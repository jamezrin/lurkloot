import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import { PLATFORM_NAMES } from "../background/constants";
import type { EngineNotification, NotificationBase, RewardNotificationDetails } from "./types";

// What an alert shows on a channel, whatever its type: each part is there when
// the notification carries it. No channel looks at the type to decide what to
// show, so a type the engine adds later needs no change in any of them.
//
// Names come from the platforms, so they are untrusted: whitespace is
// collapsed and the text is clamped by code point. Escaping is the channel's,
// since each service reads its own markup.

const TITLE_LIMIT = 200;
const MESSAGE_LIMIT = 1000;
const ACCOUNT_LIMIT = 100;
const GAME_LIMIT = 100;
const REWARD_LIMIT = 200;
const LABEL_LIMIT = 100;
const URL_LIMIT = 512;

export interface NotificationContent {
  title: string;
  message: string;
  // "Twitch" or "Kick".
  platformName?: string;
  accountName?: string;
  gameName?: string;
  rewardName?: string;
  imageUrl?: string;
  // The campaign's end, and the label's text on each side of it.
  ends?: { at: number; before: string; after: string };
}

function clampText(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  const points = Array.from(collapsed);
  return points.length > limit ? `${points.slice(0, limit - 1).join("")}…` : collapsed;
}

// An image is kept only as a short absolute https URL.
function imageOf(value: string | undefined): string | undefined {
  const url = safeHttpsUrl(value);
  if (!url || url.length > URL_LIMIT || /[\s()<>]/.test(url)) return undefined;
  return url;
}

// Without a readable date, or without exactly one $1 to put it in, there is
// nothing to show.
function endsOf(ends: RewardNotificationDetails["ends"]): NotificationContent["ends"] {
  if (!ends) return undefined;
  const at = Date.parse(ends.at);
  const [before = "", after, ...rest] = clampText(ends.label, LABEL_LIMIT).split("$1");
  if (Number.isNaN(at) || after === undefined || rest.length > 0) return undefined;
  return { at, before, after };
}

export function notificationContent(notification: EngineNotification): NotificationContent {
  const { title, message, platform, accountName, gameName, rewardName, imageUrl, ends } =
    notification as NotificationBase & RewardNotificationDetails;
  return {
    title: clampText(title, TITLE_LIMIT),
    message: clampText(message, MESSAGE_LIMIT),
    platformName: platform && PLATFORM_NAMES[platform],
    accountName: clampText(accountName ?? "", ACCOUNT_LIMIT) || undefined,
    gameName: clampText(gameName ?? "", GAME_LIMIT) || undefined,
    rewardName: clampText(rewardName ?? "", REWARD_LIMIT) || undefined,
    imageUrl: imageOf(imageUrl),
    ends: endsOf(ends),
  };
}

// The same for a channel that takes plain text: the platform and the title,
// then the message and a line with the account, the game and the campaign's
// end. The end is in UTC, since nothing here knows where it is read.
export function plainTextAlert(content: NotificationContent): { title: string; text: string } {
  const { title, message, platformName, accountName, gameName, ends } = content;
  const end = ends && new Date(ends.at).toISOString().replace(/^(.{10})T(.{5}).*$/, "$1 $2 UTC");
  const details = [accountName, gameName, ends && `${ends.before}${end}${ends.after}`]
    .filter(Boolean)
    .join(" · ");
  return {
    title: platformName ? `${platformName} ${title}` : title,
    text: details ? `${message}\n${details}` : message,
  };
}
