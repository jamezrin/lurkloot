import type { ChannelCandidate } from "@lurkloot/shared/models";
import { withHeartbeatTimeout } from "../platforms/twitch/heartbeat/timeout";
import { TwitchExtensionClientRefusal } from "./host/session";
import type { TwitchExtensionProviderDescriptor } from "./types";

// How the host fetches a provider's own page, the same injected port the
// drivers use. Core never reaches for a global fetch.
export type TwitchExtensionFetch = (url: string, init?: RequestInit) => Promise<Response>;
const directoryQuery = `query ExtensionDirectory($gameID: ID!, $limit: Int!) {
  game(id: $gameID) { streams(first: $limit) { edges { node { id viewersCount broadcaster { id login displayName } } } } }
}`;
const installationsQuery = `query ExtensionInstallations($logins: [String!]!) {
  users(logins: $logins) { id login channel { selfInstalledExtensions { installation { extension { id } activationConfig { state } } } } }
}`;
const teamQuery = `query ExtensionTeamLiveMembers($name: String!, $limit: Int!) {
  team(name: $name) { liveMembers(first: $limit) { edges { node { login } } } }
}`;
// Logins from a team or the provider's page, checked in one query: the channel
// must be live and run the provider's extension, as category discovery needs.
const loginCandidatesQuery = `query ExtensionLoginCandidates($logins: [String!]!) {
  users(logins: $logins) { id login stream { id } channel { selfInstalledExtensions { installation { extension { id } activationConfig { state } } } } }
}`;
const LOGIN = /^[a-zA-Z0-9_]{1,25}$/;
const MAX_LOGIN_CANDIDATES = 50;
const MAX_DIRECTORY_BYTES = 2_097_152;
// A twitch.tv/<login> link anywhere in the text: an href, a script, JSON with
// escaped slashes. Nothing depends on where the page puts it.
const TWITCH_LINK = /twitch\.tv\\?\/([A-Za-z0-9_]{1,25})(?![A-Za-z0-9_])/gi;

// Every login a provider page links to, in page order, without duplicates.
// What the links mean is never read; Twitch decides which logins are usable.
export function twitchLoginsInText(text: string): string[] {
  const logins = new Set<string>();
  for (const match of text.matchAll(TWITCH_LINK)) logins.add(match[1].toLowerCase());
  return [...logins];
}

// The provider's own host, or one of its subdomains: a redirect to a regional
// host (www. to eu.) is followed, one anywhere else is not trusted.
function sameSite(directory: string, final: string): boolean {
  try {
    const expected = new URL(directory).hostname.replace(/^www\./, "");
    const url = new URL(final);
    return (
      url.protocol === "https:"
      && (url.hostname === expected || url.hostname.endsWith(`.${expected}`))
    );
  } catch {
    return false;
  }
}

// The tick waits for this page, so a server that accepts the connection and
// never answers would hold it until the host's own fetch gave up (five minutes
// in Node). It gets the same time as each Twitch query beside it, body included.
function directoryLogins(
  url: string,
  fetcher: TwitchExtensionFetch,
  caller?: AbortSignal,
): Promise<string[]> {
  return withHeartbeatTimeout(async (signal) => {
    const response = await fetcher(url, {
      method: "GET",
      credentials: "omit",
      redirect: "follow",
      signal,
    });
    if (!response.ok) throw new Error(`Provider channel page returned HTTP ${response.status}.`);
    if (response.url && !sameSite(url, response.url))
      throw new Error("Provider channel page redirected off its site.");
    const text = await response.text();
    if (text.length > MAX_DIRECTORY_BYTES) throw new Error("Provider channel page is too large.");
    return twitchLoginsInText(text);
  }, caller);
}

async function teamLogins(
  name: string,
  query: (
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<string[]> {
  const envelope = object(await query(teamQuery, { name, limit: 50 }, signal));
  if (envelope?.errors || envelope?.error) throw new Error("Twitch team unavailable.");
  const team = object(object(envelope?.data)?.team);
  // A team that no longer exists reads as null: nothing to watch, not a failure.
  if (!team) return [];
  const edges = object(team.liveMembers)?.edges;
  if (!Array.isArray(edges)) throw new Error("Twitch team is incompatible.");
  return edges
    .map((edge) => object(object(edge)?.node)?.login)
    .filter((login): login is string => typeof login === "string" && LOGIN.test(login))
    .map((login) => login.toLowerCase());
}

function runsExtension(channel: unknown, extensionId: string): boolean {
  return array(object(channel)?.selfInstalledExtensions).some((entry) => {
    const installation = object(object(entry)?.installation),
      id = object(installation?.extension)?.id;
    return (
      typeof id === "string"
      && id.split(":")[0] === extensionId
      && object(installation?.activationConfig)?.state === "ACTIVE"
    );
  });
}

// Channels named by the provider's Twitch teams and its own page, in that
// order: team members first, since Arena's teams are its 2x streamers. Each
// source fails on its own; discovery fails only when every source did, so one
// broken source never hides the channels another one found.
async function discoverLoginChannels(options: {
  provider: TwitchExtensionProviderDescriptor;
  query(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  fetch?: TwitchExtensionFetch;
  onDirectoryRead?(ok: boolean): void;
  excluded: ReadonlySet<string>;
  known: ReadonlySet<string>;
  signal?: AbortSignal;
}): Promise<ChannelCandidate[]> {
  const sources: (() => Promise<string[]>)[] = [
    ...(options.provider.discoveryTeams ?? [])
      .slice(0, 4)
      .map((team) => () => teamLogins(team, options.query, options.signal)),
  ];
  const directory = options.provider.discoveryDirectoryUrl;
  if (directory && options.fetch) {
    const fetcher = options.fetch;
    sources.push(async () => {
      try {
        const found = await directoryLogins(directory, fetcher, options.signal);
        options.onDirectoryRead?.(true);
        return found;
      } catch (error) {
        if (!options.signal?.aborted) options.onDirectoryRead?.(false);
        throw error;
      }
    });
  }
  if (!sources.length) return [];
  const logins: string[] = [];
  let failures = 0;
  for (const source of sources) {
    options.signal?.throwIfAborted();
    try {
      for (const login of await source())
        if (!options.excluded.has(login) && !options.known.has(login) && !logins.includes(login))
          logins.push(login);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof TwitchExtensionClientRefusal) throw error;
      failures += 1;
    }
  }
  if (failures === sources.length) throw new Error("Twitch Extension channel sources unavailable.");
  const checked = logins.slice(0, MAX_LOGIN_CANDIDATES);
  if (!checked.length) return [];
  options.signal?.throwIfAborted();
  const envelope = object(
    await options.query(loginCandidatesQuery, { logins: checked }, options.signal),
  );
  if (envelope?.errors || envelope?.error)
    throw new Error("Twitch Extension installation discovery unavailable.");
  const users = object(envelope?.data)?.users;
  if (!Array.isArray(users))
    throw new Error("Twitch Extension installation discovery is incompatible.");
  const found = new Map<string, ChannelCandidate>();
  for (const raw of users.slice(0, MAX_LOGIN_CANDIDATES)) {
    const user = object(raw);
    const login = typeof user?.login === "string" ? user.login.toLowerCase() : undefined;
    const streamId = object(user?.stream)?.id;
    if (
      !login
      || !checked.includes(login)
      || typeof user?.id !== "string"
      || !/^\d{1,20}$/.test(user.id)
      || typeof streamId !== "string"
      || !/^\d{1,20}$/.test(streamId)
      || !runsExtension(user.channel, options.provider.extensionId)
    )
      continue;
    found.set(login, {
      platform: "twitch",
      username: login,
      channelId: user.id,
      broadcastId: streamId,
      url: `https://www.twitch.tv/${login}`,
      live: true,
    });
  }
  return checked.flatMap((login) => found.get(login) ?? []);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value.slice(0, 25) : [];
}
export async function discoverTwitchExtensionChannels(options: {
  provider: TwitchExtensionProviderDescriptor;
  query(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  // Reads the provider's own channel page, when it has one.
  fetch?: TwitchExtensionFetch;
  // Whether that page could be read. The other sources may find channels anyway.
  onDirectoryRead?(ok: boolean): void;
  excludedChannels: readonly string[];
  signal?: AbortSignal;
}): Promise<ChannelCandidate[]> {
  const categories = await discoverCategoryChannels(options);
  if (!options.provider.discoveryTeams?.length && !options.provider.discoveryDirectoryUrl)
    return categories;
  const byLogin = await discoverLoginChannels({
    provider: options.provider,
    query: options.query,
    fetch: options.fetch,
    onDirectoryRead: options.onDirectoryRead,
    excluded: new Set(options.excludedChannels.map((value) => value.toLowerCase())),
    known: new Set(categories.map((candidate) => candidate.username)),
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  return [...categories, ...byLogin];
}

async function discoverCategoryChannels(options: {
  provider: TwitchExtensionProviderDescriptor;
  query(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  excludedChannels: readonly string[];
  signal?: AbortSignal;
}): Promise<ChannelCandidate[]> {
  const excluded = new Set(options.excludedChannels.map((value) => value.toLowerCase()));
  const candidates = new Map<string, ChannelCandidate>();
  for (const categoryId of options.provider.discoveryCategoryIds.slice(0, 2)) {
    options.signal?.throwIfAborted();
    const envelope = object(
      await options.query(directoryQuery, { gameID: categoryId, limit: 25 }, options.signal),
    );
    if (envelope?.errors || envelope?.error)
      throw new Error("Twitch Extension directory unavailable.");
    const edges = object(object(object(envelope?.data)?.game)?.streams)?.edges;
    if (!Array.isArray(edges)) throw new Error("Twitch Extension directory is incompatible.");
    for (const raw of array(edges)) {
      const node = object(object(raw)?.node),
        broadcaster = object(node?.broadcaster);
      if (
        typeof broadcaster?.id !== "string"
        || !/^\d{1,20}$/.test(broadcaster.id)
        || typeof broadcaster.login !== "string"
        || !/^[a-zA-Z0-9_]{1,25}$/.test(broadcaster.login)
      )
        continue;
      const username = broadcaster.login.toLowerCase();
      if (excluded.has(username)) continue;
      candidates.set(username, {
        platform: "twitch",
        username,
        channelId: broadcaster.id,
        categoryId,
        ...(typeof node?.id === "string" && /^\d{1,20}$/.test(node.id)
          ? { broadcastId: node.id }
          : {}),
        url: `https://www.twitch.tv/${username}`,
        live: true,
      });
      if (candidates.size >= 25) break;
    }
  }
  if (!candidates.size) return [];
  options.signal?.throwIfAborted();
  const envelope = object(
    await options.query(installationsQuery, { logins: [...candidates.keys()] }, options.signal),
  );
  if (envelope?.errors || envelope?.error)
    throw new Error("Twitch Extension installation discovery unavailable.");
  const users = object(envelope?.data)?.users;
  if (!Array.isArray(users))
    throw new Error("Twitch Extension installation discovery is incompatible.");
  const enabled = new Set<string>();
  for (const raw of array(users)) {
    const user = object(raw);
    if (typeof user?.login !== "string") continue;
    const username = user.login.toLowerCase(),
      candidate = candidates.get(username);
    if (!candidate || candidate.channelId !== user.id) continue;
    for (const entry of array(object(user.channel)?.selfInstalledExtensions)) {
      const installation = object(object(entry)?.installation),
        extensionId = object(installation?.extension)?.id;
      if (
        typeof extensionId === "string"
        && extensionId.split(":")[0] === options.provider.extensionId
        && object(installation?.activationConfig)?.state === "ACTIVE"
      )
        enabled.add(username);
    }
  }
  options.signal?.throwIfAborted();
  return [...candidates.values()].filter((candidate) => enabled.has(candidate.username));
}
