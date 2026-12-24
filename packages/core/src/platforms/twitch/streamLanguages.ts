import type { ChannelCandidate, DropCampaign } from "@lurkloot/shared/models";
import {
  STREAM_LANGUAGES,
  type ChannelLanguage,
  streamLanguageRank,
  type StreamLanguage,
} from "@lurkloot/shared/streamLanguages";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import type { ChannelLanguageLookup, FoundChannelLanguages } from "../adapter";
import type { LanguageAnswer } from "../languageLookupState";

// Twitch's `Language` enum, checked against the live schema. An unknown value
// fails the whole request, so the languages only Kick has are never sent.
const TWITCH_CODES: Partial<Record<StreamLanguage, string>> = {
  "ar": "AR",
  "ase": "ASL",
  "bg": "BG",
  "ca": "CA",
  "cs": "CS",
  "da": "DA",
  "de": "DE",
  "el": "EL",
  "en": "EN",
  "es": "ES",
  "fi": "FI",
  "fil": "TL",
  "fr": "FR",
  "hi": "HI",
  "hu": "HU",
  "id": "ID",
  "it": "IT",
  "ja": "JA",
  "ko": "KO",
  "ms": "MS",
  "nl": "NL",
  "no": "NO",
  "pl": "PL",
  "pt": "PT",
  "ro": "RO",
  "ru": "RU",
  "sk": "SK",
  "sv": "SV",
  "th": "TH",
  "tr": "TR",
  "uk": "UK",
  "vi": "VI",
  "zh": "ZH",
  "zh-HK": "ZH_HK",
};
const BY_TWITCH_CODE = new Map(
  STREAM_LANGUAGES.flatMap((language) => {
    const code = TWITCH_CODES[language];
    return code ? [[code, language] as const] : [];
  }),
);

export function twitchStreamLanguage(value: unknown): ChannelLanguage | undefined {
  if (value === undefined) return undefined;
  return (typeof value === "string" && BY_TWITCH_CODE.get(value.toUpperCase())) || "other";
}

export const STREAM_LANGUAGES_OPERATION = "StreamLanguages";
// Streams read per language and game, and how many of them a campaign takes on.
const FOUND_CHANNEL_LIMIT = 8;
// Matches the directories a campaign of several categories reads.
const GAME_LIMIT = 4;

export interface TwitchStreamLanguagesData {
  users?: Array<{
    login?: string;
    broadcastSettings?: { language?: string | null } | null;
  } | null> | null;
  // g0, g1…: the games, each with l0, l1…: its streams per language.
  [game: `g${number}`]: Record<`l${number}`, { edges?: Array<StreamEdge> | null } | null> | null;
}

interface StreamEdge {
  node?: {
    id?: string;
    title?: string;
    viewersCount?: number;
    broadcaster?: {
      id?: string;
      login?: string;
      displayName?: string;
      profileImageURL?: string;
      broadcastSettings?: { language?: string | null } | null;
    } | null;
  } | null;
}

// The game directory filters by language but does not say which language a
// stream has. This one query answers both for a campaign: the language of the
// channels it already lists, and the top Drops-enabled streams per preferred
// language. The filter goes by the broadcaster's setting, not by the stream's
// own `language`, which can differ.
function twitchStreamLanguagesQuery(games: number, languages: number): string {
  const range = (count: number) => Array.from({ length: count }, (_, index) => index);
  const variables = [
    "$logins: [String!]!",
    ...range(games).map((game) => `$g${game}: ID!`),
    ...range(languages).map((language) => `$o${language}: GameStreamOptions!`),
  ];
  const streams = range(languages)
    .map(
      (language) =>
        `    l${language}: streams(first: ${FOUND_CHANNEL_LIMIT}, options: $o${language}) { ...LanguageStreams }`,
    )
    .join("\n");
  return `query ${STREAM_LANGUAGES_OPERATION}(${variables.join(", ")}) {
  users(logins: $logins) { login broadcastSettings { language } }
${range(games)
  .map((game) => `  g${game}: game(id: $g${game}) {\n${streams}\n  }`)
  .join("\n")}
}
fragment LanguageStreams on StreamConnection {
  edges {
    node {
      id
      title
      viewersCount
      broadcaster {
        id
        login
        displayName
        profileImageURL(width: 50)
        broadcastSettings { language }
      }
    }
  }
}`;
}

// One request per category, however many languages there are. It is made even
// while the watched channel is in the best language: it also tells when that
// channel changed its language or left the directory.
export function twitchLanguageLookup(
  languages: readonly StreamLanguage[],
  current: ChannelCandidate | undefined,
  currentEnded: boolean,
  request: (
    key: string,
    variables: Record<string, unknown>,
    query: string,
    signal?: AbortSignal,
  ) => Promise<LanguageAnswer<TwitchStreamLanguagesData> | undefined>,
): ChannelLanguageLookup {
  const wanted = languages.flatMap((language) => {
    const code = TWITCH_CODES[language];
    return code ? [{ language, code }] : [];
  });
  return {
    async find(campaign, listed, { signal, skip, limit }) {
      // Checking the channels of an allow list tells their language, and one
      // Drops-enabled stream in the whole directory leaves nothing to choose.
      if (wanted.length === 0 || campaign.allowedChannels?.length || listed.length < 2)
        return undefined;
      const games = campaignGames(campaign, listed);
      if (games.length === 0) return undefined;
      const logins = new Set(listed.map(({ username }) => username.toLowerCase()));
      if (current) logins.add(current.username.toLowerCase());
      const answer = await request(
        [...games.map(({ id }) => id), ...wanted.map(({ code }) => code)].join(","),
        {
          logins: [...logins],
          ...Object.fromEntries(games.map(({ id }, index) => [`g${index}`, id])),
          ...Object.fromEntries(
            wanted.map(({ code }, index) => [
              `o${index}`,
              {
                sort: "VIEWER_COUNT",
                broadcasterLanguages: [code],
                systemFilters: ["DROPS_ENABLED"],
              },
            ]),
          ),
        },
        twitchStreamLanguagesQuery(games.length, wanted.length),
        signal,
      );
      if (!answer) return undefined;
      const found = parseTwitchStreamLanguages(answer.value, campaign, games, wanted, skip);
      const better = found.channels.filter(
        ({ language }) => currentEnded || streamLanguageRank(language, languages) < limit,
      );
      if (answer.fresh) return { ...found, channels: better, fresh: true };
      // An older answer no longer says the found channels are live, so they
      // need a stream check. Only the campaign being farmed is worth one every
      // refresh; the others get theirs once the watch comes to them.
      const unchecked = better.map((channel) => ({ ...channel, live: undefined }));
      if (!current?.campaignId || current.campaignId === campaign.id)
        return { ...found, channels: unchecked, fresh: false };
      // Another campaign of the same game must be able to take over the watched
      // channel, which the session knows to be live. If the answer misses it,
      // the ones it has stand in, or the watch would leave the language.
      const login = current.username.toLowerCase();
      const watched = better.filter(({ username }) => username === login);
      const sameGame = games.some(({ id }) => id === current.categoryId);
      const preferred = streamLanguageRank(current.language, languages) < languages.length;
      return {
        ...found,
        channels:
          watched.length > 0
            ? watched.map((channel) => ({ ...channel, live: current.live }))
            : sameGame && preferred && !listed.some(({ username }) => username === login)
              ? unchecked
              : [],
        fresh: false,
      };
    },
  };
}

// The categories the listing came from: a campaign of several names more than
// it reads, and some have no Drops-enabled stream at all.
function campaignGames(
  campaign: DropCampaign,
  listed: readonly ChannelCandidate[],
): Array<{ id: string; name?: string }> {
  const listedIds = new Set(listed.map(({ categoryId }) => categoryId));
  const games = campaign.categories
    ? campaign.categories.filter(({ id }) => listedIds.has(id))
    : campaign.categoryId
      ? [{ id: campaign.categoryId, name: campaign.gameName }]
      : [];
  return games.filter(({ id }) => /^\d+$/.test(id)).slice(0, GAME_LIMIT);
}

function parseTwitchStreamLanguages(
  data: TwitchStreamLanguagesData,
  campaign: DropCampaign,
  games: ReadonlyArray<{ id: string; name?: string }>,
  wanted: ReadonlyArray<{ language: StreamLanguage }>,
  skip: ReadonlySet<string>,
): Omit<FoundChannelLanguages, "fresh"> {
  const languages = new Map<string, ChannelLanguage>();
  const read = (login: string, settings?: { language?: string | null } | null) => {
    const language = twitchStreamLanguage(settings?.language);
    if (language) languages.set(login.toLowerCase(), language);
    return language;
  };
  for (const user of data.users ?? []) if (user?.login) read(user.login, user.broadcastSettings);
  const channels: ChannelCandidate[] = [];
  wanted.forEach(({ language }, languageIndex) => {
    games.forEach((game, gameIndex) => {
      for (const edge of data[`g${gameIndex}`]?.[`l${languageIndex}`]?.edges ?? []) {
        const node = edge.node;
        const broadcaster = node?.broadcaster;
        if (!node || !broadcaster?.login) continue;
        const login = broadcaster.login.toLowerCase();
        // The directory can lag behind a channel that changed its language.
        if (read(login, broadcaster.broadcastSettings) !== language || skip.has(login)) continue;
        channels.push({
          platform: "twitch",
          username: login,
          displayName: broadcaster.displayName ?? broadcaster.login,
          profileImageUrl: safeHttpsUrl(broadcaster.profileImageURL),
          url: `https://www.twitch.tv/${broadcaster.login}`,
          campaignId: campaign.id,
          categoryId: game.id,
          categoryName: game.name,
          isAclMatch: false,
          viewerCount: node.viewersCount,
          title: node.title,
          language,
          live: true,
          channelId: broadcaster.id,
          broadcastId: node.id,
        });
      }
    });
  });
  return { languages, channels: channels.slice(0, FOUND_CHANNEL_LIMIT) };
}
