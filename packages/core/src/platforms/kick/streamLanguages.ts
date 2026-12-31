import { channelNames } from "@lurkloot/shared/blockedChannels";
import type { ChannelCandidate, DropCampaign } from "@lurkloot/shared/models";
import {
  STREAM_LANGUAGES,
  isStreamLanguage,
  type ChannelLanguage,
  type StreamLanguage,
} from "@lurkloot/shared/streamLanguages";
import type { ChannelLanguageLookup } from "../adapter";
import type { LanguageAnswer } from "../languageLookupState";

// Kick filters by one lowercase ISO code at a time and refuses a code it does
// not know, so the two it lacks have none here. Its streamers set Norwegian as
// Bokmål.
const KICK_CODES: Partial<Record<StreamLanguage, string | undefined>> = {
  "ase": undefined,
  "no": "nb",
  "zh-HK": undefined,
};

function kickCode(language: StreamLanguage): string | undefined {
  return Object.hasOwn(KICK_CODES, language) ? KICK_CODES[language] : language;
}

// Kick's own English names, which a channel's page gives where the stream lists
// give the code ("French", "fr"). Written out because a runtime without full
// ICU data has no names of its own. The two languages Kick lacks have none.
const KICK_NAMES: Partial<Record<StreamLanguage, string>> = {
  en: "English",
  ar: "Arabic",
  az: "Azerbaijani",
  bg: "Bulgarian",
  bs: "Bosnian",
  ca: "Catalan",
  cs: "Czech",
  da: "Danish",
  de: "German",
  el: "Greek",
  es: "Spanish",
  fa: "Persian",
  fi: "Finnish",
  fil: "Filipino",
  fr: "French",
  he: "Hebrew",
  hi: "Hindi",
  hr: "Croatian",
  hu: "Hungarian",
  id: "Indonesian",
  it: "Italian",
  ja: "Japanese",
  ko: "Korean",
  lt: "Lithuanian",
  lv: "Latvian",
  mk: "Macedonian",
  mn: "Mongolian",
  ms: "Malay",
  nl: "Dutch",
  no: "Norwegian Bokmål",
  pl: "Polish",
  pt: "Portuguese",
  ro: "Romanian",
  ru: "Russian",
  sk: "Slovak",
  sq: "Albanian",
  sr: "Serbian",
  sv: "Swedish",
  sw: "Swahili",
  ta: "Tamil",
  th: "Thai",
  tr: "Turkish",
  uk: "Ukrainian",
  ur: "Urdu",
  vi: "Vietnamese",
  zh: "Chinese",
};
const BY_KICK_VALUE = new Map<string, StreamLanguage>([
  ["norwegian", "no"],
  ...STREAM_LANGUAGES.flatMap((language) =>
    [kickCode(language), KICK_NAMES[language]?.toLowerCase()].flatMap((value) =>
      value ? [[value, language] as const] : [],
    ),
  ),
]);

export function kickStreamLanguage(value: unknown): ChannelLanguage | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return "other";
  const key = value.trim().toLowerCase();
  return BY_KICK_VALUE.get(key) ?? (isStreamLanguage(key) ? key : "other");
}

// What one directory request asks for. A shorter answer is the whole category.
export const KICK_DIRECTORY_LIMIT = 25;
// Found channels a campaign takes on: enough to outlast a few that fail their
// check, which each costs a request.
const FOUND_CHANNEL_LIMIT = 8;

// One request per language and category, in the user's order, until a language
// has a channel the campaign can use. Nothing is asked when the campaign's own
// listing already answers it, or for a language no better than the one watched.
export function kickLanguageLookup(
  languages: readonly StreamLanguage[],
  readDirectory: (
    key: string,
    campaign: DropCampaign,
    language: string,
    signal?: AbortSignal,
  ) => Promise<LanguageAnswer<ChannelCandidate[]> | undefined>,
): ChannelLanguageLookup {
  return {
    async find(campaign, listed, { signal, skip, limit }) {
      const allowed = campaign.allowedChannels?.length
        ? new Set(listed.map(({ username }) => username.toLowerCase()))
        : undefined;
      const usable = (candidate: ChannelCandidate) =>
        !channelNames(candidate).some((name) => skip.has(name.toLowerCase()));
      // One channel leaves nothing to reorder, and a listing that is not full
      // has every live channel in it.
      if (allowed ? listed.length < 2 : listed.length < KICK_DIRECTORY_LIMIT) return undefined;
      const known = new Map<string, ChannelLanguage>();
      const channels: ChannelCandidate[] = [];
      let fresh = true;
      for (const language of languages.slice(0, limit)) {
        if (
          !allowed
          && listed.some((candidate) => candidate.language === language && usable(candidate))
        )
          break;
        const code = kickCode(language);
        if (!code) continue;
        const answer = await readDirectory(
          `${campaign.categoryId ?? ""}:${code}`,
          campaign,
          code,
          signal,
        );
        if (!answer) break;
        fresh &&= answer.fresh;
        let answered = false;
        for (const candidate of answer.value) {
          const login = candidate.username.toLowerCase();
          known.set(login, language);
          if (!usable(candidate) || (allowed && !allowed.has(login))) continue;
          answered = true;
          if (!allowed && channels.length < FOUND_CHANNEL_LIMIT)
            channels.push({ ...candidate, language, campaignId: campaign.id });
        }
        if (answered) break;
      }
      return known.size > 0 ? { languages: known, channels, fresh } : undefined;
    },
  };
}
