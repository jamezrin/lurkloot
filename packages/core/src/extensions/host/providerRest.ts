import type {
  ChannelCandidate,
  TwitchExtensionProviderId,
  TwitchExtensionReasonCode,
  TwitchExtensionReport,
} from "@lurkloot/shared/models";

// A provider whose service is down fails on every channel. The five-minute
// cooldown is per channel, so with enough live channels the lane would walk
// round them for ever, earn nothing, and keep the watch from every source below
// it. So when it would start a second round, the provider rests instead.
//
// The rule is about the whole list, not a few failures in a row: a rest starts
// only when every live channel has failed since the provider last worked, and a
// channel that has not failed is always tried, during a rest too. Broken
// channels of a provider that works can therefore never rest it.
//
// Memory only. An outage is a guess about now, not a fact about the account like
// a reached cap: a restart costs one round of the live channels, and never holds
// back a provider that recovered while the engine was off.

// What a failing service looks like: no answer, an HTTP error, a refused token,
// or an answer nobody can read. One channel can cause each of them too, which is
// why the whole list has to fail.
const SERVICE_FAILURES: ReadonlySet<TwitchExtensionReasonCode> = new Set([
  "transport-error",
  "provider-error",
  "auth-required",
  "compatibility-error",
]);
// Answers about the channel, or the season, that only a working service gives.
const SERVICE_ANSWERS: ReadonlySet<TwitchExtensionReasonCode> = new Set([
  "channel-ineligible",
  "channel-not-connected",
  "phase-closed",
]);
// Fewer channels than this never rest a provider: their own cooldown already
// leaves most of the time to other sources. It is also how many are tried after
// a rest before the next one.
const MIN_FAILED_CHANNELS = 3;

// How long to leave a failing provider alone, after `earlier` tries that failed
// as well: five minutes, the channel cooldown, doubling to half an hour, the
// longest a finished provider waits for its reprobe.
export function outageDelayMs(earlier: number): number {
  return Math.min(30, 5 * 2 ** earlier) * 60_000;
}

interface Outage {
  // When each channel last failed, longest ago first.
  readonly failedAt: Map<string, number>;
  rests: number;
  until: number;
  resting: boolean;
}

export function createProviderRests(options: {
  now(): number;
  diagnostic(message: string, level?: "warn" | "debug"): void;
}) {
  const outages = new Map<TwitchExtensionProviderId, Outage>();

  function resting(id: TwitchExtensionProviderId): boolean {
    return (outages.get(id)?.until ?? 0) > options.now();
  }

  function clear(id?: TwitchExtensionProviderId): void {
    if (id) outages.delete(id);
    else outages.clear();
  }

  function record(
    id: TwitchExtensionProviderId,
    report: TwitchExtensionReport,
    username: string | undefined,
  ): void {
    if (
      report.status === "farming"
      || report.status === "complete"
      || SERVICE_ANSWERS.has(report.reasonCode)
    ) {
      clear(id);
      return;
    }
    if (
      !username
      || (report.status !== "error" && report.status !== "unavailable")
      || !SERVICE_FAILURES.has(report.reasonCode)
    )
      return;
    const outage = outages.get(id) ?? { failedAt: new Map(), rests: 0, until: 0, resting: false };
    outages.set(id, outage);
    const login = username.toLowerCase();
    // Set again rather than updated, so the map stays ordered by failure time.
    outage.failedAt.delete(login);
    outage.failedAt.set(login, options.now());
  }

  // Which of the channels free to try (`open`, in order of preference) comes
  // next: one that has not failed, else the one that failed longest ago, so a
  // broken channel at the head of the list never hides the ones behind it.
  // Undefined when there is none, or when the provider rests.
  function next(
    id: TwitchExtensionProviderId,
    open: readonly ChannelCandidate[],
    live: readonly ChannelCandidate[],
  ): ChannelCandidate | undefined {
    const outage = outages.get(id);
    if (!outage) return open[0];
    const untried = open.find((candidate) => !outage.failedAt.has(candidate.username));
    if (untried || !open.length || resting(id)) return untried;
    if (outage.resting) {
      outage.resting = false;
      options.diagnostic(`Twitch extension ${id} rest is over; trying it again`, "debug");
    }
    const failed = [...outage.failedAt.values()].filter((at) => at >= outage.until).length;
    if (failed >= MIN_FAILED_CHANNELS) {
      const restMs = outageDelayMs(outage.rests);
      outage.rests += 1;
      outage.until = options.now() + restMs;
      outage.resting = true;
      // A channel that went offline may be fixed when it is back.
      const logins = new Set(live.map((candidate) => candidate.username));
      for (const login of outage.failedAt.keys())
        if (!logins.has(login)) outage.failedAt.delete(login);
      options.diagnostic(
        `Twitch extension ${id} failed on every live channel; resting it for ${restMs / 60_000} minutes`,
      );
      return undefined;
    }
    for (const login of outage.failedAt.keys()) {
      const candidate = open.find((entry) => entry.username === login);
      if (candidate) return candidate;
    }
    return undefined;
  }

  return { record, next, resting, clear };
}
