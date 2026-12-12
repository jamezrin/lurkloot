// Cached Intl formatters. `date.toLocaleString(locale, options)` and its
// siblings build a new Intl formatter on every call, around 30 µs each in V8,
// and the popup calls them for every campaign card, schedule hint and
// activity row on each render; a cached formatter's `format` costs under 1 µs.
// A formatter is immutable, so one per locale and option set is shared.
//
// `locale` undefined means the browser's default, as `[]` does for the
// toLocale* methods. A locale Intl rejects throws, from here as from them.

const cache = new Map<string, unknown>();

function cached<T>(kind: string, locale: string | undefined, options: object, create: () => T): T {
  const key = `${kind}\u0000${locale ?? ""}\u0000${JSON.stringify(options)}`;
  let formatter = cache.get(key) as T | undefined;
  if (!formatter) {
    formatter = create();
    cache.set(key, formatter);
  }
  return formatter;
}

export function dateTimeFormat(
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  return cached("date", locale, options, () => new Intl.DateTimeFormat(locale, options));
}

export function numberFormat(
  locale: string | undefined,
  options: Intl.NumberFormatOptions = {},
): Intl.NumberFormat {
  return cached("number", locale, options, () => new Intl.NumberFormat(locale, options));
}

export function relativeTimeFormat(
  locale: string | undefined,
  options: Intl.RelativeTimeFormatOptions,
): Intl.RelativeTimeFormat {
  return cached("relative", locale, options, () => new Intl.RelativeTimeFormat(locale, options));
}

export function listFormat(
  locale: string | undefined,
  options: Intl.ListFormatOptions,
): Intl.ListFormat {
  return cached("list", locale, options, () => new Intl.ListFormat(locale, options));
}
