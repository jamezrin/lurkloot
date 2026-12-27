import type { ChannelCandidate } from "@lurkloot/shared/models";

// Where Kick has the channel of an account name with underscores. Some accounts
// keep them in the address (kick.com/liquid_esports), others have hyphens there
// (better_voice is at kick.com/better-voice), and Kick shows the account name
// everywhere, so what a user types into the Watchlist can have no channel under
// it. Nothing in the name says which it is: only Kick's answers do.

// The address a name without a channel may have instead.
export function hyphenatedSlug(login: string): string | undefined {
  return login.includes("_") ? login.replaceAll("_", "-") : undefined;
}

// The names in Kick's answers that a channel has besides `username`, the one it
// goes by here: its address, the account's name, or neither when all are equal.
export function kickChannelAliases(
  username: string,
  ...names: Array<string | null | undefined>
): Pick<ChannelCandidate, "aliases"> {
  const aliases = new Set(names.flatMap((name) => name?.toLowerCase() || []));
  aliases.delete(username.toLowerCase());
  return aliases.size > 0 ? { aliases: [...aliases] } : {};
}

export function kickChannelPageUrl(slug: string): string {
  return `https://kick.com/${encodeURIComponent(slug)}`;
}

export function kickChannelInfoUrl(slug: string): string {
  return `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/info`;
}

// The addresses Kick confirmed for names that are not their channel's address.
// Only requests and links use them. A channel keeps the name it was asked by, so
// the scheduler, the Watchlist and its stored answers still match it.
export class KickChannelAddresses {
  private readonly slugs = new Map<string, string>();

  slugOf(login: string): string {
    const name = login.toLowerCase();
    return this.slugs.get(name) ?? name;
  }

  // Whether this is news.
  remember(login: string, slug: string): boolean {
    const name = login.toLowerCase();
    if (this.slugs.get(name) === slug) return false;
    this.slugs.set(name, slug);
    return true;
  }

  forget(login: string): void {
    this.slugs.delete(login.toLowerCase());
  }
}
