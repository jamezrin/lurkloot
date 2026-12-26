import type { ChannelCandidate } from "./models";

// A platform's blocked channels (its `excludedChannels` setting) are never
// watched: not for drops, Twitch extension rewards, the Watchlist or watch
// streaks. Watching a channel gives it your viewership, which can count
// toward what the platform pays its streamer. So the scheduler checks the list
// before it picks a channel and before it keeps watching one, and the streak
// lane before it sends a channel watch events. Only a watch the user starts
// themselves ignores it.
//
// A channel can go by more than one name, and the user may have blocked any of
// them, so whoever holds the channel passes it whole rather than its username.
export function isChannelBlocked(
  blocked: readonly string[] | undefined,
  channel: string | Pick<ChannelCandidate, "username" | "aliases">,
): boolean {
  if (!blocked?.length) return false;
  const names = typeof channel === "string" ? [channel] : channelNames(channel);
  return names.some((name) => {
    const login = name.trim().replace(/^@+/, "").toLowerCase();
    return Boolean(login) && blocked.some((entry) => entry.toLowerCase() === login);
  });
}

/** Every name the channel is known by, the one Lurkloot uses for it first. */
export function channelNames({
  username,
  aliases = [],
}: Pick<ChannelCandidate, "username" | "aliases">): string[] {
  return [username, ...aliases];
}
