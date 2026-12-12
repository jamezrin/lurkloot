import type { ChannelCandidate, Platform } from "@lurkloot/shared/models";
import { kickChannelFromUrl } from "./kick/channelUrl";
import { twitchChannelFromUrl } from "./twitch/channelUrl";

// The channel a page of a platform's site shows, or undefined for any other
// page. It needs no adapter, whose construction takes settings and credentials,
// so it is a map of its own and the one place the engine reaches a platform's
// parser from.
const CHANNEL_FROM_URL: Readonly<
  Record<Platform, (url: string | undefined) => ChannelCandidate | undefined>
> = { twitch: twitchChannelFromUrl, kick: kickChannelFromUrl };

export function channelFromUrl(
  platform: Platform,
  url: string | undefined,
): ChannelCandidate | undefined {
  return CHANNEL_FROM_URL[platform](url);
}
