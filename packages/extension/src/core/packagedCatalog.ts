import type { MessageCatalog } from "@lurkloot/shared/i18n";
import { SUPPORTED_LOCALES } from "@lurkloot/shared/settings";
import type { SupportedLocale } from "@lurkloot/shared/models";

// The background's message catalogs, read from the copies the build already
// packages as `_locales/<locale>/messages.json` (wxt.config.ts) rather than
// imported from @lurkloot/locales. The background is bundled as one file, so
// that package's per-locale dynamic imports were inlined into it: every
// service-worker start loaded all eighteen catalogs, most of background.js,
// to translate notifications in one language.
export async function loadPackagedCatalog(
  locale: string,
  fetchFile: (path: string) => Promise<Response>,
): Promise<MessageCatalog | undefined> {
  if (!SUPPORTED_LOCALES.includes(locale as SupportedLocale)) return undefined;
  try {
    const response = await fetchFile(`/_locales/${locale}/messages.json`);
    if (!response.ok) return undefined;
    return (await response.json()) as MessageCatalog;
  } catch {
    return undefined;
  }
}
