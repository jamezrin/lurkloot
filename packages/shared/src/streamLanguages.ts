// The languages a stream can be preferred by ("Preferred stream languages"),
// as BCP 47 tags so the UI can name them with Intl.DisplayNames. One list for
// both platforms: every language a Twitch channel can set, plus the ones only
// Kick has. Each adapter maps it to its platform's own codes, and a language a
// platform does not have never matches there.
export const STREAM_LANGUAGES = [
  "en",
  "ar",
  "ase",
  "az",
  "bg",
  "bs",
  "ca",
  "cs",
  "da",
  "de",
  "el",
  "es",
  "fa",
  "fi",
  "fil",
  "fr",
  "he",
  "hi",
  "hr",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "mk",
  "mn",
  "ms",
  "nl",
  "no",
  "pl",
  "pt",
  "ro",
  "ru",
  "sk",
  "sq",
  "sr",
  "sv",
  "sw",
  "ta",
  "th",
  "tr",
  "uk",
  "ur",
  "vi",
  "zh",
  "zh-HK",
] as const;

export type StreamLanguage = (typeof STREAM_LANGUAGES)[number];

// What a platform said a stream's language is. "other" is a language it named
// that the list above does not have, or an explicit "none set": it is known not
// to be a preferred one, unlike a language nobody has read yet (undefined).
export type ChannelLanguage = StreamLanguage | "other";

export const PREFERRED_STREAM_LANGUAGE_LIMIT = 3;

export function isStreamLanguage(value: unknown): value is StreamLanguage {
  return (STREAM_LANGUAGES as readonly unknown[]).includes(value);
}

export function normalizePreferredStreamLanguages(value: unknown): StreamLanguage[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isStreamLanguage))].slice(0, PREFERRED_STREAM_LANGUAGE_LIMIT);
}

// Position in the user's order, best first. Anything else, an unread language
// included, ranks after every preferred one.
export function streamLanguageRank(
  language: ChannelLanguage | undefined,
  preferred: readonly StreamLanguage[],
): number {
  const index = (preferred as readonly unknown[]).indexOf(language);
  return index === -1 ? preferred.length : index;
}
