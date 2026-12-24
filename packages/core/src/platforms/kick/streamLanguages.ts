import type { ChannelCandidate, DropCampaign } from "@lurkloot/shared/models";
import {
  STREAM_LANGUAGES,
  isStreamLanguage,
  type ChannelLanguage,
  type StreamLanguage,
} from "@lurkloot/shared/streamLanguages";
import type { ChannelLanguageLookup } from "../adapter";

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

let byKickValue: Map<string, StreamLanguage> | undefined;

// Kick's stream lists give the code ("fr"), a channel's own page the English
// name ("French").
export function kickStreamLanguage(value: unknown): ChannelLanguage | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return "other";
  if (!byKickValue) {
    byKickValue = new Map([["norwegian bokmål", "no"]]);
    const names = new Intl.DisplayNames(["en"], { type: "language" });
    for (const language of STREAM_LANGUAGES) {
      const code = kickCode(language);
      if (!code) continue;
      byKickValue.set(code, language);
      byKickValue.set((names.of(language) ?? code).toLowerCase(), language);
    }
  }
  const key = value.trim().toLowerCase();
  return byKickValue.get(key) ?? (isStreamLanguage(key) ? key : "other");
}

// What one directory request asks for. A shorter answer is the whole category.
export const KICK_DIRECTORY_LIMIT = 25;
// Found channels a campaign takes on: enough to outlast a few that fail their
// check, which each costs a request.
const FOUND_CHANNEL_LIMIT = 8;

// One request per language and category, in the user's order, until a language
// has a channel the campaign can use. Nothing is asked when the campaign's own
// listing already answers it.
export function kickLanguageLookup(
  languages: readonly StreamLanguage[],
  readDirectory: (
    campaign: DropCampaign,
    language: string,
    signal?: AbortSignal,
  ) => Promise<ChannelCandidate[]>,
  report: (error: unknown) => void,
): ChannelLanguageLookup {
  const pages = new Map<string, Promise<ChannelCandidate[]>>();
  let failed = false;
  return {
    async find(campaign, listed, { signal, skip }) {
      const allowed = campaign.allowedChannels?.length
        ? new Set(listed.map(({ username }) => username.toLowerCase()))
        : undefined;
      const usable = (candidate: ChannelCandidate) => !skip.has(candidate.username.toLowerCase());
      // One channel leaves nothing to reorder, and a listing that is not full
      // has every live channel in it.
      if (allowed ? listed.length < 2 : listed.length < KICK_DIRECTORY_LIMIT) return undefined;
      const known = new Map<string, ChannelLanguage>();
      const channels: ChannelCandidate[] = [];
      for (const language of languages) {
        if (
          !allowed
          && listed.some((candidate) => candidate.language === language && usable(candidate))
        )
          break;
        const code = kickCode(language);
        if (!code) continue;
        const key = `${campaign.categoryId ?? ""}:${code}`;
        let page = pages.get(key);
        if (!page) {
          if (failed) break;
          page = readDirectory(campaign, code, signal);
          pages.set(key, page);
        }
        let found: ChannelCandidate[];
        try {
          found = await page;
        } catch (error) {
          signal?.throwIfAborted();
          if (!failed) report(error);
          failed = true;
          break;
        }
        let answered = false;
        for (const candidate of found) {
          const login = candidate.username.toLowerCase();
          known.set(login, language);
          if (!usable(candidate) || (allowed && !allowed.has(login))) continue;
          answered = true;
          if (!allowed && channels.length < FOUND_CHANNEL_LIMIT)
            channels.push({ ...candidate, language, campaignId: campaign.id });
        }
        if (answered) break;
      }
      return known.size > 0 ? { languages: known, channels } : undefined;
    },
  };
}
