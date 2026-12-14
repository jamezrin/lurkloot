// A platform's blocked channels (its `excludedChannels` setting) are never
// watched: not for drops, Twitch extension rewards, the Watchlist or watch
// streaks. Watching a channel gives it your viewership, which can count
// toward what the platform pays its streamer. So the scheduler checks the list
// before it picks a channel and before it keeps watching one, and the streak
// lane before it sends a channel watch events. Only a watch the user starts
// themselves ignores it.
export function isChannelBlocked(blocked: readonly string[] | undefined, login: string): boolean {
  const channel = login.trim().replace(/^@+/, "").toLowerCase();
  return Boolean(channel) && (blocked ?? []).some((entry) => entry.toLowerCase() === channel);
}
