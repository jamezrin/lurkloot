import type { TFunction } from "./types";
import { dateTimeFormat } from "./intlFormat";

export function formatEventTime(at: string): string {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return "";
  return dateTimeFormat(undefined, EVENT_TIME).format(time);
}

export function initials(value: string): string {
  const result = value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
  return result || "SM";
}

export function formatCountdown(value: string, t: TFunction): string {
  const timestamp = Date.parse(value);
  if (!value || Number.isNaN(timestamp)) return t("later");
  const diff = timestamp - Date.now();
  if (diff <= 0) return t("ended");
  return formatSpan(diff);
}

// A campaign boundary relative to now, saying which side of it we are on: "in
// 2d 4h" before it, "3d 1h ago" after. Empty when the time is unknown.
export function formatRelative(value: string, t: TFunction): string {
  const timestamp = Date.parse(value);
  if (!value || Number.isNaN(timestamp)) return "";
  const diff = timestamp - Date.now();
  return diff > 0 ? t("relativeIn", formatSpan(diff)) : t("relativeAgo", formatSpan(-diff));
}

export function formatSpan(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  // A zero second unit says nothing: "12d", not "12d 0h".
  if (days > 0) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function formatMinutes(minutes: number): string {
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  return mins ? `${hours}h ${mins}m` : `${hours}h`;
}

export function formatViewers(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}K`;
  return String(count);
}

const EVENT_TIME: Intl.DateTimeFormatOptions = {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
};
const DATE_TIME: Intl.DateTimeFormatOptions = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
};
const DATE_TIME_WITH_YEAR: Intl.DateTimeFormatOptions = { ...DATE_TIME, year: "numeric" };
const CLOCK_TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
const WEEKDAY_CLOCK_TIME: Intl.DateTimeFormatOptions = { ...CLOCK_TIME, weekday: "short" };

// A campaign boundary as a reader wants it: weekday, date and time, in the
// popup's own language rather than the browser's.
export function formatDateTime(value: string, locale: string | undefined): string {
  const time = Date.parse(value);
  if (!value || Number.isNaN(time)) return "";
  try {
    // The year only when it is not this one, so a campaign that crosses New
    // Year cannot be read as ending before it starts.
    const date = new Date(time);
    // Catalog codes use an underscore (pt_BR, zh_CN); BCP 47 wants a hyphen.
    const thisYear = date.getFullYear() === new Date().getFullYear();
    return dateTimeFormat(
      locale?.replace(/_/g, "-"),
      thisYear ? DATE_TIME : DATE_TIME_WITH_YEAR,
    ).format(date);
  } catch {
    return new Date(time).toLocaleString();
  }
}

// A moment that is coming soon, as short as it can be read: the time alone
// today, with the weekday this week, as formatDateTime beyond that. Without a
// locale it uses the browser's, like formatEventTime.
export function formatClockTime(
  at: number,
  locale: string | undefined,
  now: number = Date.now(),
): string {
  if (Number.isNaN(at)) return "";
  const date = new Date(at);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  // Local calendar days can have 23 or 25 hours.
  const tomorrow = new Date(midnight);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const cutoff = new Date(midnight);
  cutoff.setDate(cutoff.getDate() + 6);
  if (date >= cutoff) return formatDateTime(date.toISOString(), locale);
  try {
    return dateTimeFormat(
      locale?.replace(/_/g, "-"),
      date >= midnight && date < tomorrow ? CLOCK_TIME : WEEKDAY_CLOCK_TIME,
    ).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
}
