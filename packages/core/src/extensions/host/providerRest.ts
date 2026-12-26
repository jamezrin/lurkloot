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
// A rest only pays when somebody uses the watch meanwhile. While nobody does,
// the lane goes on trying one channel after another, and leaves every other tick
// to the sources below in case one of them has something to watch again.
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
// leaves most of the time to other sources.
const MIN_FAILED_CHANNELS = 3;
// How many channels are tried after a rest before the next one: the best guess,
// and the one that failed longest ago, so that every channel gets its turn. The
// best guess is the channel that last worked or, when that one is offline, any
// that did not already fail while the service worked.
const PROBES_AFTER_REST = 2;

// How long to leave a failing provider alone, after `earlier` tries that failed
// as well: five minutes, the channel cooldown, and then ten. No longer, since it
// is also how late the lane notices that the provider is back.
export function outageDelayMs(earlier: number): number {
  return (earlier ? 10 : 5) * 60_000;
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
  // The channel each provider last worked on.
  const worked = new Map<TwitchExtensionProviderId, string>();
  // Channels that failed while their provider worked, so are broken themselves.
  const broken = new Map<TwitchExtensionProviderId, Set<string>>();

  function resting(id: TwitchExtensionProviderId): boolean {
    return (outages.get(id)?.until ?? 0) > options.now();
  }

  function clear(id?: TwitchExtensionProviderId): void {
    if (id) {
      outages.delete(id);
      worked.delete(id);
      broken.delete(id);
    } else {
      outages.clear();
      worked.clear();
      broken.clear();
    }
  }

  // How many channels failed since the last rest ended.
  function failedInRound(outage: Outage): number {
    return [...outage.failedAt.values()].filter((at) => at >= outage.until).length;
  }

  // Returns whether this was a failed probe after a rest: the caller then moves on
  // at once, to the next probe or the next rest, rather than at its next poll,
  // which can be an hour away. True at most PROBES_AFTER_REST times per rest.
  function record(
    id: TwitchExtensionProviderId,
    report: TwitchExtensionReport,
    username: string | undefined,
  ): boolean {
    const login = username?.toLowerCase();
    const working = report.status === "farming" || report.status === "complete";
    if (working || SERVICE_ANSWERS.has(report.reasonCode)) {
      const over = outages.get(id);
      outages.delete(id);
      // Without a rest in between it was these channels, not the service.
      if (over && !over.rests)
        broken.set(id, new Set([...(broken.get(id) ?? []), ...over.failedAt.keys()]));
      if (working && login) {
        worked.set(id, login);
        broken.get(id)?.delete(login);
      }
      return false;
    }
    if (
      !login
      || (report.status !== "error" && report.status !== "unavailable")
      || !SERVICE_FAILURES.has(report.reasonCode)
    )
      return false;
    const outage = outages.get(id) ?? { failedAt: new Map(), rests: 0, until: 0, resting: false };
    outages.set(id, outage);
    const again = (outage.failedAt.get(login) ?? -1) >= outage.until;
    // Set again rather than updated, so the map stays ordered by failure time.
    outage.failedAt.delete(login);
    outage.failedAt.set(login, options.now());
    return outage.rests > 0 && !resting(id) && !again && failedInRound(outage) <= PROBES_AFTER_REST;
  }

  // Which of the channels free to try (`open`, in order of preference) comes
  // next: one that has not failed, else the one that failed longest ago, so a
  // broken channel at the head of the list never hides the ones behind it.
  // Undefined when there is none, or when the provider rests. `unused` says that
  // nothing holds the watch, so a rest would leave it to nobody.
  function next(
    id: TwitchExtensionProviderId,
    open: readonly ChannelCandidate[],
    live: readonly ChannelCandidate[],
    unused: boolean,
  ): ChannelCandidate | undefined {
    const outage = outages.get(id);
    if (!outage) return open[0];
    const untried = open.find((candidate) => !outage.failedAt.has(candidate.username));
    if (untried || !open.length) return untried;
    const oldest = (from: readonly ChannelCandidate[]) => {
      for (const login of outage.failedAt.keys()) {
        const candidate = from.find((entry) => entry.username === login);
        if (candidate) return candidate;
      }
      return undefined;
    };
    if (resting(id)) return unused ? oldest(open) : undefined;
    if (outage.resting) {
      outage.resting = false;
      options.diagnostic(`Twitch extension ${id} rest is over; trying it again`, "debug");
    }
    const failed = failedInRound(outage);
    // After a rest each channel is probed once; before the first one, a channel
    // may come round again until enough of them have failed.
    const left = outage.rests
      ? open.filter((entry) => (outage.failedAt.get(entry.username) ?? 0) < outage.until)
      : open;
    if (
      outage.rests ? failed >= PROBES_AFTER_REST || !left.length : failed >= MIN_FAILED_CHANNELS
    ) {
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
    if (!outage.rests || failed) return oldest(left);
    return (
      left.find((entry) => entry.username === worked.get(id))
      ?? oldest(left.filter((entry) => !broken.get(id)?.has(entry.username)))
      ?? oldest(left)
    );
  }

  return { record, next, resting, clear };
}
