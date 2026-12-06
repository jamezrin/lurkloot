import { describe, expect, it } from "vitest";
import { formatDateTime, formatEventTime } from "../../popup-ui/src/format";
import {
  dateTimeFormat,
  listFormat,
  numberFormat,
  relativeTimeFormat,
} from "../../popup-ui/src/intlFormat";

const LOCALES = ["en", "es", "pt-BR", "zh-CN", "ar", "fa", "ja", "de"];
const DATES = [
  "2026-01-01T00:00:00.000Z",
  "2026-06-15T13:45:09.000Z",
  "2025-12-31T23:59:59.000Z",
  new Date().toISOString(),
];

describe("cached Intl formatters", () => {
  it("share one formatter per locale and option set", () => {
    expect(dateTimeFormat("en", { hour: "2-digit" })).toBe(
      dateTimeFormat("en", { hour: "2-digit" }),
    );
    expect(dateTimeFormat("en", { hour: "2-digit" })).not.toBe(
      dateTimeFormat("es", { hour: "2-digit" }),
    );
    expect(dateTimeFormat("en", { hour: "2-digit" })).not.toBe(
      dateTimeFormat("en", { hour: "numeric" }),
    );
    expect(numberFormat(undefined)).toBe(numberFormat(undefined));
  });

  it("format exactly as the toLocale methods they replace", () => {
    for (const at of DATES) {
      const date = new Date(at);
      expect(formatEventTime(at)).toBe(
        date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      );
      for (const locale of LOCALES) {
        expect(formatDateTime(at, locale.replace("-", "_"))).toBe(
          date.toLocaleString(locale, {
            weekday: "short",
            day: "numeric",
            month: "short",
            ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
            hour: "2-digit",
            minute: "2-digit",
          }),
        );
        const options = { weekday: "short", month: "short", day: "numeric" } as const;
        expect(dateTimeFormat(locale, options).format(date)).toBe(
          date.toLocaleDateString(locale, options),
        );
      }
    }
    expect(numberFormat(undefined).format(1234567.5)).toBe((1234567.5).toLocaleString());
    expect(numberFormat("de").format(1234567)).toBe(new Intl.NumberFormat("de").format(1234567));
    expect(relativeTimeFormat("es", { numeric: "auto" }).format(-1, "day")).toBe(
      new Intl.RelativeTimeFormat("es", { numeric: "auto" }).format(-1, "day"),
    );
    expect(listFormat("fr", { type: "disjunction" }).format(["a", "b", "c"])).toBe(
      new Intl.ListFormat("fr", { type: "disjunction" }).format(["a", "b", "c"]),
    );
  });

  it("keeps formatDateTime's guards", () => {
    expect(formatDateTime("", "en")).toBe("");
    expect(formatDateTime("not a date", "en")).toBe("");
    expect(formatEventTime("not a date")).toBe("");
  });
});
