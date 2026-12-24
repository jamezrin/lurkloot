import React from "react";
import {
  PREFERRED_STREAM_LANGUAGE_LIMIT,
  STREAM_LANGUAGES,
  type StreamLanguage,
} from "@lurkloot/shared/streamLanguages";
import { I18nContext } from "./context";
import { SelectControl } from "./settingsControls";

type Choice = StreamLanguage | "none";

// Chrome's trimmed language data has no name for this one in any language, and
// Intl then hands back the code itself.
const UNNAMED: Partial<Record<StreamLanguage, string>> = { ase: "streamLanguageAse" };

// The languages named in the UI's own language, in its alphabetical order.
function languageOptions(
  locale: string,
  t: (key: string) => string,
): Array<{ value: StreamLanguage; label: string }> {
  const tag = locale.replace(/_/g, "-");
  const names = new Intl.DisplayNames([tag, "en"], { type: "language" });
  const collator = new Intl.Collator(tag);
  return STREAM_LANGUAGES.map((value) => {
    const localized = names.of(value);
    const unnamed = UNNAMED[value];
    const name = localized && localized !== value ? localized : unnamed ? t(unnamed) : value;
    // A menu entry, not a word in a sentence: several languages write their
    // language names in lowercase.
    return { value, label: name.charAt(0).toLocaleUpperCase(tag) + name.slice(1) };
  }).sort((left, right) => collator.compare(left.label, right.label));
}

// "Preferred stream languages": one menu per place, best first, and an empty
// one while there is room. Picking a language that already has another place
// swaps the two, so reordering needs neither a drag nor a second control.
export function PreferredStreamLanguagesRow({
  languages,
  onChange,
}: {
  languages: readonly StreamLanguage[];
  onChange(languages: StreamLanguage[]): void;
}): React.ReactElement {
  const { t, locale } = React.useContext(I18nContext);
  const options = React.useMemo(
    (): Array<{ value: Choice; label: string }> => [
      { value: "none", label: t("preferredStreamLanguageNone") },
      ...languageOptions(locale, t),
    ],
    [t, locale],
  );
  const places: Choice[] = [...languages, "none" as const].slice(
    0,
    PREFERRED_STREAM_LANGUAGE_LIMIT,
  );
  const pick = (place: number, choice: Choice): void => {
    const next = [...places];
    const other = choice === "none" ? -1 : next.indexOf(choice);
    if (other !== -1) next[other] = next[place]!;
    next[place] = choice;
    onChange(next.filter((entry): entry is StreamLanguage => entry !== "none"));
  };
  return (
    <div className="py-2.5" data-preferred-stream-languages>
      <div className="text-label font-semibold text-zinc-800 dark:text-zinc-100">
        {t("preferredStreamLanguagesTitle")}
      </div>
      <div className="mt-0.5 max-w-[60ch] text-body leading-snug text-zinc-500 dark:text-zinc-400">
        {t("preferredStreamLanguagesDescription")}
      </div>
      <ol className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
        {places.map((choice, place) => (
          <li key={place} className="flex items-center gap-2">
            <span
              aria-hidden
              className="w-3 text-center text-body font-bold tabular"
              style={{ color: "var(--ink-text)" }}
            >
              {place + 1}
            </span>
            <SelectControl<Choice>
              label={t("preferredStreamLanguagePlace", String(place + 1))}
              value={choice}
              options={options}
              onChange={(next) => pick(place, next)}
            />
          </li>
        ))}
      </ol>
    </div>
  );
}
