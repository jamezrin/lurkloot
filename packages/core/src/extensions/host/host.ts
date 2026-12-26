import { discoverTwitchExtensionChannels, type TwitchExtensionFetch } from "../discovery";
import { pausedForManualWatch } from "../../core/manualWatch";
import { pausedBySchedule } from "../../core/watchPause";
import {
  twitchExtensionProviderAvailable,
  twitchExtensionProviderOrigins,
  twitchExtensionProviders,
} from "../registry";
import type {
  ChannelCandidate,
  EngineSettings,
  SchedulerState,
  SupplementalWatchTarget,
  TwitchExtensionProviderId,
  TwitchExtensionReport,
  TwitchExtensionSummary,
  WatchSourceId,
} from "@lurkloot/shared/models";
import type { EngineEvent } from "@lurkloot/shared/events";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { normalizeWatchSourcePriority } from "@lurkloot/shared/watchSources";
import { createProviderPermissions, type ProviderPermissionPort } from "./permissions";
import { createProviderRests, outageDelayMs } from "./providerRest";
import {
  createTwitchExtensionRuntime,
  type TwitchExtensionDriverFactory,
  type TwitchExtensionTarget,
} from "./runtime";
import { TwitchExtensionClientRefusal, type SessionSource } from "./session";

export { createTwitchExtensionDrivers } from "./drivers";
export type { ProviderPermissionPort } from "./permissions";
export type { TwitchExtensionDriver, TwitchExtensionDriverFactory } from "./runtime";
export type { DriverSession, SessionSource } from "./session";

// The lane's completion and cooldown deadlines, kept across host restarts
// (#594). Credential-free and bounded: provider ids, epoch deadlines
// and channel logins only. Validated on load, expired entries dropped.
export interface TwitchExtensionLaneMemory {
  readonly version: 1;
  readonly knownComplete: Partial<Record<TwitchExtensionProviderId, number>>;
  readonly completedUntil: Partial<Record<TwitchExtensionProviderId, number>>;
  readonly unavailableUntil: Record<string, number>;
  // Providers waiting for the viewer to share their Twitch identity (#727).
  readonly identityRequiredUntil: Partial<Record<TwitchExtensionProviderId, number>>;
  readonly lastCompletedNoPixelChannel?: string;
  // The Twitch login the deadlines were learned for. Completion belongs to the
  // account, so memory saved for another login is never restored.
  readonly owner?: string;
}

export interface TwitchExtensionLaneMemoryPort {
  load(): Promise<unknown>;
  save(memory: TwitchExtensionLaneMemory): Promise<void>;
}

const CHANNEL_LOGIN = /^[a-z0-9_]{1,25}$/;
// Every deadline the host sets is at most a day away (NoPixelV's is capped at
// the next UTC midnight); anything further out is not ours.
const MAX_DEADLINE_MS = 25 * 60 * 60_000;
const MAX_UNAVAILABLE_ENTRIES = 64;
// Twitch grants identity per extension, so identity-required is the same
// answer on every channel (#727). It blocks the provider, not the channel, for
// this long before the provider is probed again; a channel walk would only
// repeat the report on each one.
const IDENTITY_REPROBE_MS = 15 * 60_000;

export function parseTwitchExtensionLaneMemory(
  value: unknown,
  now: number,
): TwitchExtensionLaneMemory | undefined {
  if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 1)
    return undefined;
  const raw = value as Record<string, unknown>;
  const providerIds = new Set<string>(twitchExtensionProviders.map((provider) => provider.id));
  const deadline = (candidate: unknown): candidate is number =>
    typeof candidate === "number"
    && Number.isFinite(candidate)
    && candidate > now
    && candidate <= now + MAX_DEADLINE_MS;
  const byProvider = (field: unknown): Partial<Record<TwitchExtensionProviderId, number>> => {
    const parsed: Partial<Record<TwitchExtensionProviderId, number>> = {};
    if (!field || typeof field !== "object") return parsed;
    for (const [id, until] of Object.entries(field)) {
      if (providerIds.has(id) && deadline(until)) parsed[id as TwitchExtensionProviderId] = until;
    }
    return parsed;
  };
  const unavailableUntil: Record<string, number> = {};
  if (raw.unavailableUntil && typeof raw.unavailableUntil === "object") {
    for (const [key, until] of Object.entries(raw.unavailableUntil).slice(
      0,
      MAX_UNAVAILABLE_ENTRIES,
    )) {
      const [id, login, ...rest] = key.split(":");
      if (
        rest.length === 0
        && providerIds.has(id)
        && CHANNEL_LOGIN.test(login ?? "")
        && deadline(until)
      )
        unavailableUntil[key] = until;
    }
  }
  const channel = raw.lastCompletedNoPixelChannel;
  const owner = raw.owner;
  return {
    version: 1,
    knownComplete: byProvider(raw.knownComplete),
    completedUntil: byProvider(raw.completedUntil),
    unavailableUntil,
    identityRequiredUntil: byProvider(raw.identityRequiredUntil),
    ...(typeof channel === "string" && /^[a-zA-Z0-9_]{1,25}$/.test(channel)
      ? { lastCompletedNoPixelChannel: channel }
      : {}),
    ...(typeof owner === "string" && CHANNEL_LOGIN.test(owner) ? { owner } : {}),
  };
}

function normalizedLogin(value: string | undefined): string | undefined {
  const login = value?.toLowerCase();
  return login && CHANNEL_LOGIN.test(login) ? login : undefined;
}

// `Twitch extension nopixel farming on prod: watchtime, daily-pack 12/60, giveaway open`
function reportLine(
  id: string,
  report: TwitchExtensionReport,
  channel: { username: string } | undefined,
): string {
  const details = [
    report.reasonCode,
    ...report.progress.map((counter) => `${counter.key} ${counter.earned}/${counter.required}`),
    ...report.pending.map((item) => `${item.key} ${item.state}`),
  ];
  return `Twitch extension ${id} ${report.status}${channel ? ` on ${channel.username}` : ""}: ${details.join(", ")}`;
}

export interface TwitchExtensionHostOptions {
  source: SessionSource;
  // Reads a provider's own channel page during discovery
  // (`discoveryDirectoryUrl`). Without it only Twitch sources are used.
  fetch?: TwitchExtensionFetch;
  permissions: ProviderPermissionPort;
  drivers: Partial<Record<TwitchExtensionProviderId, TwitchExtensionDriverFactory>>;
  loadSettings(): Promise<EngineSettings>;
  loadState(): Promise<SchedulerState>;
  savePatch(patch: SettingsPatch): Promise<void>;
  // Warn level unless `level` says otherwise.
  diagnostic(message: string, level?: "warn" | "debug"): void;
  // Publishes driver activity; the runtime drops it once the session ended.
  publish(events: readonly EngineEvent[]): void;
  // Where completion and cooldowns outlive the process. Without it
  // they live only as long as the host.
  memory?: TwitchExtensionLaneMemoryPort;
  // The signed-in Twitch login, used to scope memory. Return undefined for a
  // confirmed sign-out and reject when the lookup could not establish identity.
  viewerLogin?(): Promise<string | undefined>;
  // Asks the scheduler to choose again now, rather than at its next poll.
  requestTick?(): void;
  // A provider session became ready; the Hermes connection can now follow its
  // broadcast topic without waiting for the next tick (#757).
  onSessionReady?(): void;
}

export function createTwitchExtensionHost(options: TwitchExtensionHostOptions) {
  let generation = 0;
  let closed = false;
  let credentialGeneration = 0;
  const clientRefused = new Set<TwitchExtensionProviderId>();
  const allowed = new Set<TwitchExtensionProviderId>();
  const completedUntil = new Map<TwitchExtensionProviderId, number>();
  // Retain completion through ordinary transitions, but allow a bounded
  // reprobe so new packs/giveaways and daily resets cannot be starved by the
  // other provider. Thirty minutes avoids switching on every scheduler tick.
  const knownComplete = new Map<TwitchExtensionProviderId, number>();
  const activeReprobes = new Set<TwitchExtensionProviderId>();
  const unavailableUntil = new Map<string, number>();
  const identityRequiredUntil = new Map<TwitchExtensionProviderId, number>();
  const identityBlocked = (id: TwitchExtensionProviderId, now: number) =>
    (identityRequiredUntil.get(id) ?? 0) > now;
  const nextUtcMidnight = (now: number) => (Math.floor(now / 86_400_000) + 1) * 86_400_000;
  const completionDeadline = (id: TwitchExtensionProviderId, now: number, delay: number) =>
    id === "nopixel" ? Math.min(now + delay, nextUtcMidnight(now)) : now + delay;
  // How long a completion report holds. A daily cap (`dailyCompletion`) that
  // the lane just watched being reached holds until the next UTC midnight,
  // rather than being reprobed every half hour all day. Arena does not say
  // when its day resets, so a cap seen at first look (after midnight, or after
  // a restart) is reprobed as usual: a later reset costs at most half an hour.
  const completionHold = (id: TwitchExtensionProviderId, now: number, reachedNow: boolean) =>
    reachedNow && twitchExtensionProviders.find((provider) => provider.id === id)?.dailyCompletion
      ? Math.max(nextUtcMidnight(now), now + 30 * 60_000)
      : completionDeadline(id, now, 30 * 60_000);
  let lastCompletedNoPixelChannel: string | undefined;
  // Providers whose service fails on every live channel (providerRest.ts).
  const rests = createProviderRests({
    now: options.source.now,
    diagnostic: options.diagnostic,
  });
  const summaries: Partial<Record<TwitchExtensionProviderId, TwitchExtensionSummary>> = {};
  let channel: { username: string; displayName?: string } | undefined;

  // What was cleared before the stored memory was restored. A restore never
  // brings back what the host already let go of: an account change, a
  // disable, or an ordinary invalidation that drops the short cooldowns.
  const clearedBeforeRestore = {
    all: false,
    completedUntil: false,
    providers: new Set<TwitchExtensionProviderId>(),
  };
  let restoreApplied = false;
  let owner: string | undefined;
  let identityReady = !options.memory;
  let identityCheck: Promise<boolean> | undefined;

  function ensureIdentity(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (identityReady) return Promise.resolve(true);
    if (identityCheck) return identityCheck;
    const revision = credentialGeneration;
    identityCheck = (async () => {
      let login: string | undefined;
      try {
        login = normalizedLogin(await options.viewerLogin?.());
      } catch {
        // The lane yields until a later tick can identify the viewer.
        return false;
      }
      const stored =
        !restoreApplied && login ? await options.memory?.load().catch(() => undefined) : undefined;
      if (closed || revision !== credentialGeneration) return false;
      if (owner && login !== owner) invalidate({ forgetCompletion: true });
      owner = login;
      if (!restoreApplied && login) {
        restoreApplied = true;
        restoreMemory(stored, login);
      }
      identityReady = true;
      if (savePending) persist();
      return true;
    })().finally(() => {
      if (revision === credentialGeneration) identityCheck = undefined;
    });
    return identityCheck;
  }

  function restoreMemory(stored: unknown, login: string): void {
    const memory = parseTwitchExtensionLaneMemory(stored, options.source.now());
    if (!memory || clearedBeforeRestore.all || memory.owner !== login) return;
    const keep = (id: TwitchExtensionProviderId) => !clearedBeforeRestore.providers.has(id);
    for (const [id, until] of Object.entries(memory.knownComplete) as [
      TwitchExtensionProviderId,
      number,
    ][]) {
      if (keep(id) && !knownComplete.has(id)) knownComplete.set(id, until);
    }
    if (!clearedBeforeRestore.completedUntil) {
      for (const [id, until] of Object.entries(memory.completedUntil) as [
        TwitchExtensionProviderId,
        number,
      ][]) {
        if (keep(id) && !completedUntil.has(id)) completedUntil.set(id, until);
      }
      if (keep("nopixel")) lastCompletedNoPixelChannel ??= memory.lastCompletedNoPixelChannel;
    }
    for (const [key, until] of Object.entries(memory.unavailableUntil)) {
      if (keep(key.split(":")[0] as TwitchExtensionProviderId) && !unavailableUntil.has(key))
        unavailableUntil.set(key, until);
    }
    for (const [id, until] of Object.entries(memory.identityRequiredUntil) as [
      TwitchExtensionProviderId,
      number,
    ][]) {
      if (keep(id) && !identityRequiredUntil.has(id)) identityRequiredUntil.set(id, until);
    }
  }

  let saving: Promise<void> = Promise.resolve();
  let savePending = false;
  function persist(): void {
    if (!options.memory) return;
    savePending = !identityReady;
    if (savePending || !owner) return;
    const memory = options.memory;
    const revision = credentialGeneration;
    const login = owner;
    saving = saving.then(async () => {
      if (revision !== credentialGeneration) return;
      const now = options.source.now();
      const live = <K extends string>(entries: Iterable<[K, number]>) =>
        Object.fromEntries([...entries].filter(([, until]) => until > now)) as Partial<
          Record<K, number>
        >;
      try {
        await memory.save({
          version: 1,
          knownComplete: live(knownComplete),
          completedUntil: live(completedUntil),
          unavailableUntil: live(unavailableUntil) as Record<string, number>,
          identityRequiredUntil: live(identityRequiredUntil),
          ...(lastCompletedNoPixelChannel ? { lastCompletedNoPixelChannel } : {}),
          owner: login,
        });
      } catch {
        // The next change saves again; memory keeps working meanwhile.
      }
    });
  }
  function showClientRefusal(id: TwitchExtensionProviderId) {
    summaries[id] = {
      status: "idle",
      reasonCode: "compatibility-error",
      progress: [],
      pending: [],
      updatedAt: new Date(options.source.now()).toISOString(),
    };
  }
  function recordClientRefusal(id: TwitchExtensionProviderId) {
    if (clientRefused.has(id)) return;
    clientRefused.add(id);
    showClientRefusal(id);
    options.diagnostic(
      `Twitch refused the ${id} Extension query for this sign-in; use an imported Twitch web sign-in or change credentials to retry.`,
    );
  }
  const runtime = createTwitchExtensionRuntime({
    source: options.source,
    contains: (origin) => options.permissions.contains({ origins: [origin] }),
    drivers: options.drivers,
    onSessionReady: () => options.onSessionReady?.(),
    report: (id, report) => {
      const previous = summaries[id];
      if (id === "nopixel" && report.status === "complete" && channel)
        lastCompletedNoPixelChannel = channel.username;
      if (report.status === "complete") {
        knownComplete.set(
          id,
          completionHold(id, options.source.now(), previous?.status === "farming"),
        );
      } else if (report.status === "farming") knownComplete.delete(id);
      else if (
        (report.status === "error" || report.status === "unavailable")
        && activeReprobes.has(id)
      ) {
        // A failed due reprobe consumes its turn too; it must not repeatedly
        // evict another earning provider while walking unavailable channels.
        knownComplete.set(id, completionDeadline(id, options.source.now(), 30 * 60_000));
      }
      if (["complete", "farming", "error", "unavailable"].includes(report.status))
        activeReprobes.delete(id);
      if (report.status === "complete" && (completedUntil.get(id) ?? 0) <= options.source.now())
        completedUntil.set(id, completionDeadline(id, options.source.now(), 5 * 60_000));
      const identityRequired =
        report.status === "unavailable" && report.reasonCode === "identity-required";
      if (identityRequired)
        identityRequiredUntil.set(id, options.source.now() + IDENTITY_REPROBE_MS);
      else if ((report.status === "error" || report.status === "unavailable") && channel) {
        // Start cooldown from the observed failure once. Re-reading an old
        // summary during selection must not renew it and starve this channel.
        unavailableUntil.set(
          `${id}:${channel.username.toLowerCase()}`,
          options.source.now() + 5 * 60_000,
        );
      }
      const probeFailed = rests.record(id, report, channel?.username);
      summaries[id] = {
        ...report,
        ...(channel ? { channel: { ...channel } } : {}),
        updatedAt: new Date(options.source.now()).toISOString(),
      };
      // Every enabled provider runs on whatever channel the lane watches, so a
      // channel without its extension is routine, not worth a warning (#728).
      if (
        (report.status === "error" || report.status === "unavailable")
        && report.reasonCode !== "not-installed"
        && (previous?.status !== report.status
          || previous.reasonCode !== report.reasonCode
          || previous.channel?.username !== channel?.username)
      ) {
        // Runtime reports have already passed the bounded allowlist validator.
        // Preserve an actionable outcome after discovery moves to another channel,
        // without retaining vendor bodies, credentials or exception text.
        options.diagnostic(
          `Twitch extension ${id} ${report.status}${channel ? ` on ${channel.username}` : ""}: ${report.reasonCode}`,
        );
      }
      // Every other change of status, reason or counters, at debug (#729), so an
      // export shows whether a provider's progress moved. Keys and counters
      // only; the report has already passed the allowlist validator.
      if (
        report.status !== "error"
        && report.status !== "unavailable"
        && reportLine(id, report, channel)
          !== (previous && reportLine(id, previous, previous.channel))
      ) {
        options.diagnostic(reportLine(id, report, channel), "debug");
      }
      if (["complete", "farming", "error", "unavailable"].includes(report.status)) persist();
      // Release the lane now rather than at the next poll, which can be an
      // hour away; the session would otherwise sit on a provider that stopped.
      if (identityRequired || probeFailed) options.requestTick?.();
    },
    onClientRefusal: (id) => {
      recordClientRefusal(id);
      options.requestTick?.();
    },
    onViolation: (_id, diagnostic) => options.diagnostic(diagnostic),
    publish: options.publish,
  });
  const permissions = createProviderPermissions({
    permissions: options.permissions,
    runtime: {
      // Grant activation permits a later channel selection; it does not open a
      // network connection before the enabled setting is committed.
      start: async (provider) => {
        allowed.add(provider.id);
      },
      stop: (provider) => {
        allowed.delete(provider.id);
        runtime.stop(provider.id);
      },
    },
    enabled: async (id) => (await options.loadSettings()).twitchExtensions[id].enabled,
    setEnabled: async (id, enabled) =>
      options.savePatch({ twitchExtensions: { [id]: { enabled } } }),
    clearTransientState: async (id) => {
      delete summaries[id];
      completedUntil.delete(id);
      knownComplete.delete(id);
      activeReprobes.delete(id);
      discovery.delete(id);
      identityRequiredUntil.delete(id);
      rests.clear(id);
      for (const key of unavailableUntil.keys())
        if (key.startsWith(`${id}:`)) unavailableUntil.delete(key);
      if (id === "nopixel") lastCompletedNoPixelChannel = undefined;
      if (!restoreApplied) clearedBeforeRestore.providers.add(id);
      persist();
    },
  });
  // One channel discovery per provider at a time, shared by every caller. It
  // runs under its own abort controller rather than the first caller's signal,
  // so cancelling one tick cannot reject another tick waiting on it (#587). It
  // is aborted only once the last caller waiting on it has left.
  interface SharedDiscovery {
    promise: Promise<ChannelCandidate[]>;
    abort: AbortController;
    waiters: number;
  }
  const discovery = new Map<
    TwitchExtensionProviderId,
    {
      channels: ChannelCandidate[];
      expiresAt: number;
      pending?: SharedDiscovery;
      // How often in a row the provider's own channel page failed, and until
      // when it is left alone.
      directoryFailures?: number;
      directoryRetryAt?: number;
    }
  >();
  async function awaitSharedDiscovery(
    shared: SharedDiscovery,
    signal?: AbortSignal,
  ): Promise<ChannelCandidate[]> {
    shared.waiters += 1;
    try {
      if (!signal) return await shared.promise;
      signal.throwIfAborted();
      let onAbort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return await Promise.race([shared.promise, aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } finally {
      shared.waiters -= 1;
      if (shared.waiters === 0)
        shared.abort.abort(
          new DOMException("No caller is waiting for this discovery", "AbortError"),
        );
    }
  }
  async function chooseWatchTarget(
    settings: EngineSettings,
    state: SchedulerState,
    signal?: AbortSignal,
    source?: WatchSourceId,
  ): Promise<SupplementalWatchTarget | undefined> {
    if (!(await ensureIdentity()) || !identityReady || closed) return;
    const selectedGeneration = generation;
    for (const [key, until] of unavailableUntil)
      if (until <= options.source.now()) unavailableUntil.delete(key);
    if (
      !settings.platform.twitch.enabled
      || state.authHealth.twitch.status !== "healthy"
      || state.manualClosePause?.twitch
      || pausedForManualWatch(settings, state, "twitch", options.source.now())
      || pausedBySchedule(settings, options.source.now())
    )
      return;
    // User order governs selection between providers. Retain an earning
    // provider's current channel only within that source, after higher sources
    // have yielded. Completion deadlines apply even without an earning holder.
    const session = state.sessions.twitch;
    const holderId = session.status === "watching" ? session.supplementalWatch?.id : undefined;
    const holderSummary = holderId ? summaries[holderId as TwitchExtensionProviderId] : undefined;
    const watchUnused = session.status !== "watching";
    const nowForRanking = options.source.now();
    const holderEarning =
      holderId !== undefined
      && (knownComplete.get(holderId as TwitchExtensionProviderId) ?? 0) <= nowForRanking
      && (!holderSummary || !["complete", "error", "unavailable"].includes(holderSummary.status));
    const order = normalizeWatchSourcePriority(
      "twitch",
      settings.platform.twitch.watchSourcePriority,
    );
    const providers = [...twitchExtensionProviders]
      .filter(twitchExtensionProviderAvailable)
      .filter((provider) => source === undefined || provider.id === source)
      .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    for (const provider of providers) {
      if (!settings.twitchExtensions[provider.id].enabled || !options.drivers[provider.id])
        continue;
      if (
        !(await options.permissions.contains({ origins: twitchExtensionProviderOrigins(provider) }))
      )
        continue;
      signal?.throwIfAborted();
      if (selectedGeneration !== generation) return;
      const now = options.source.now();
      if ((knownComplete.get(provider.id) ?? 0) > now) continue;
      if ((completedUntil.get(provider.id) ?? 0) > now) continue;
      if (clientRefused.has(provider.id) || identityBlocked(provider.id, now)) continue;
      completedUntil.delete(provider.id);
      let cache = discovery.get(provider.id);
      if (!cache) {
        cache = { channels: [], expiresAt: 0 };
        discovery.set(provider.id, cache);
      }
      // A discovery aborted because every caller left may not have settled yet;
      // a new caller starts a fresh one rather than inheriting that abort.
      if (cache.expiresAt <= now && (!cache.pending || cache.pending.abort.signal.aborted)) {
        const entry = cache;
        const abort = new AbortController();
        const shared: SharedDiscovery = { abort, waiters: 0, promise: Promise.resolve([]) };
        const earning =
          holderEarning && provider.id === holderId
            ? session.channel?.username.toLowerCase()
            : undefined;
        shared.promise = discoverTwitchExtensionChannels({
          provider,
          query: options.source.query,
          // A page that keeps failing is asked less often, since each try can
          // hold the tick for its whole time limit. Twitch's lists are still read
          // every time, and so is the page while nothing else uses the watch.
          fetch: watchUnused || (entry.directoryRetryAt ?? 0) <= now ? options.fetch : undefined,
          onDirectoryRead: (ok) => {
            if (!ok && !entry.directoryFailures)
              options.diagnostic(
                `Twitch extension ${provider.id} channel page unavailable; using Twitch's lists only`,
              );
            entry.directoryRetryAt = ok
              ? undefined
              : options.source.now() + outageDelayMs(entry.directoryFailures ?? 0);
            entry.directoryFailures = ok ? 0 : (entry.directoryFailures ?? 0) + 1;
          },
          excludedChannels: settings.platform.twitch.excludedChannels ?? [],
          signal: abort.signal,
        })
          .then((channels) => {
            if (selectedGeneration === generation) {
              entry.channels = channels;
              entry.expiresAt = options.source.now() + 5 * 60_000;
            }
            return channels;
          })
          .catch((error: unknown) => {
            // A failed lookup waits as long as a finished one, or a source that
            // hangs would hold every tick for its whole time limit. Only a
            // channel that is earning right now outlives it: that needs no list.
            if (
              discovery.get(provider.id) === entry
              && !abort.signal.aborted
              && !(error instanceof TwitchExtensionClientRefusal)
            ) {
              entry.channels = entry.channels.filter(({ username }) => username === earning);
              entry.expiresAt = options.source.now() + 5 * 60_000;
              options.diagnostic(
                `Twitch extension ${provider.id} channel lookup failed; trying again in 5 minutes`,
              );
            }
            throw error;
          })
          .finally(() => {
            if (entry.pending === shared) entry.pending = undefined;
          });
        // A discovery every caller has left may reject with nobody listening.
        shared.promise.catch(() => undefined);
        entry.pending = shared;
      }
      let candidates: ChannelCandidate[];
      try {
        candidates = cache.pending
          ? await awaitSharedDiscovery(cache.pending, signal)
          : cache.channels;
      } catch (error) {
        if (error instanceof TwitchExtensionClientRefusal) {
          if (!signal?.aborted && selectedGeneration === generation) {
            runtime.stop(provider.id);
            recordClientRefusal(provider.id);
          }
          continue;
        }
        // Already logged. What the failed lookup left is all there is to choose
        // from, usually nothing, so the next provider or source gets its turn.
        candidates = cache.channels;
      }
      signal?.throwIfAborted();
      if (selectedGeneration !== generation) return;
      const excluded = new Set(
        (settings.platform.twitch.excludedChannels ?? []).map((value) => value.toLowerCase()),
      );
      const eligible = (candidate: ChannelCandidate) =>
        !excluded.has(candidate.username)
        && (unavailableUntil.get(`${provider.id}:${candidate.username}`) ?? 0) <= now;
      // Stay on the current channel while it is still a live, eligible stream
      // for the provider holding the session; discovery refreshes every five
      // minutes, so an offline channel drops out and selection moves on.
      const current =
        holderEarning && provider.id === holderId
          ? candidates.find(
              (candidate) => candidate.username === session.channel?.username.toLowerCase(),
            )
          : undefined;
      if (current && eligible(current))
        return { id: provider.id, channel: current, tablessOnly: true };
      // Daily completion is viewer-wide, but giveaways belong to channels.
      // Rotate bounded reprobes rather than repeatedly visiting the first stream.
      const previousIndex =
        provider.id === "nopixel"
          ? candidates.findIndex((candidate) => candidate.username === lastCompletedNoPixelChannel)
          : -1;
      const ordered =
        previousIndex < 0
          ? candidates
          : [...candidates.slice(previousIndex + 1), ...candidates.slice(0, previousIndex + 1)];
      const selected = rests.next(provider.id, ordered.filter(eligible), candidates, watchUnused);
      if (selected) return { id: provider.id, channel: selected, tablessOnly: true };
    }
  }
  async function reconcile() {
    if (!(await ensureIdentity()) || !identityReady || closed) return;
    const selectedGeneration = ++generation;
    await permissions.reconcile();
    if (selectedGeneration !== generation) return;
    const [settings, state] = await Promise.all([options.loadSettings(), options.loadState()]);
    if (selectedGeneration !== generation) return;
    const session = state.sessions.twitch;
    const candidate = session.channel;
    const paused =
      Boolean(state.manualClosePause?.twitch)
      || pausedForManualWatch(settings, state, "twitch", options.source.now())
      || pausedBySchedule(settings, options.source.now());
    const canRun =
      !paused
      && settings.platform.twitch.enabled
      && state.authHealth.twitch.status === "healthy"
      && session.status === "watching"
      && Boolean(candidate?.channelId);
    channel =
      canRun && candidate && /^[a-zA-Z0-9_]{1,25}$/.test(candidate.username)
        ? { username: candidate.username }
        : undefined;
    const selected: Partial<Record<TwitchExtensionProviderId, TwitchExtensionTarget>> = {};
    for (const provider of twitchExtensionProviders) {
      const id = provider.id;
      activeReprobes.delete(id);
      if (
        !twitchExtensionProviderAvailable(provider)
        || !settings.twitchExtensions[id].enabled
        || !allowed.has(id)
      ) {
        delete summaries[id];
        // Switched off by a settings save rather than the provider's own switch.
        if (!settings.twitchExtensions[id].enabled) rests.clear(id);
        continue;
      }
      if (clientRefused.has(id)) {
        if (!summaries[id]) showClientRefusal(id);
        continue;
      }
      if (identityBlocked(id, options.source.now())) {
        // Keep asking the user to link the account, even after an
        // invalidation or a restart dropped the summary that said so.
        if (summaries[id]?.reasonCode !== "identity-required") {
          summaries[id] = {
            status: "unavailable",
            reasonCode: "identity-required",
            progress: [],
            pending: [{ key: "account-link", state: "blocked" }],
            updatedAt: new Date(options.source.now()).toISOString(),
          };
        }
        continue;
      }
      // A resting provider runs only on a channel the lane chose for it. Say so
      // on any other channel, where the lack of its extension would read as
      // "nothing wrong, just waiting".
      if (rests.resting(id) && session.supplementalWatch?.id !== id) {
        if (summaries[id]?.reasonCode !== "provider-error") {
          summaries[id] = {
            status: "error",
            reasonCode: "provider-error",
            progress: [],
            pending: [],
            updatedAt: new Date(options.source.now()).toISOString(),
          };
        }
        continue;
      }
      // Only the scheduler's selected due reprobe may revisit a completed
      // provider. Incidental runs on lower sources must not renew its deadline.
      const completionUntil = knownComplete.get(id);
      if (
        completionUntil !== undefined
        && (completionUntil > options.source.now() || session.supplementalWatch?.id !== id)
      )
        continue;
      if ((completedUntil.get(id) ?? 0) > options.source.now()) continue;
      if (canRun && candidate?.channelId) {
        selected[id] = { channelId: candidate.channelId, username: candidate.username };
        if (completionUntil !== undefined) activeReprobes.add(id);
      } else
        summaries[id] = {
          status: "idle",
          reasonCode: "channel-required",
          progress: [],
          pending: [],
          updatedAt: new Date(options.source.now()).toISOString(),
        };
    }
    await runtime.update(selected);
  }
  async function setEnabled(
    id: TwitchExtensionProviderId,
    enabled: boolean,
  ): Promise<{ enabled: boolean }> {
    generation += 1;
    const result = enabled
      ? await permissions.enableGranted(id)
      : (await permissions.disable(id), false);
    await reconcile();
    return { enabled: result };
  }
  async function removed(details: { origins?: string[] }) {
    generation += 1;
    await permissions.removed(details);
    await reconcile();
  }
  function invalidate({
    preserveCompleted = false,
    forgetCompletion = false,
  }: {
    preserveCompleted?: boolean;
    forgetCompletion?: boolean;
  } = {}) {
    generation += 1;
    runtime.stop();
    activeReprobes.clear();
    for (const id of Object.keys(summaries) as TwitchExtensionProviderId[]) {
      if (
        !forgetCompletion
        && preserveCompleted
        && summaries[id]?.status === "complete"
        && (knownComplete.get(id) ?? 0) > options.source.now()
      )
        continue;
      delete summaries[id];
      completedUntil.delete(id);
    }
    if (!preserveCompleted) {
      completedUntil.clear();
      lastCompletedNoPixelChannel = undefined;
      if (!restoreApplied) clearedBeforeRestore.completedUntil = true;
    }
    // Completion belongs to the Twitch account; only an account/credential
    // change (or disable/reset, via clearTransientState) may discard it.
    if (forgetCompletion) {
      knownComplete.clear();
      completedUntil.clear();
      unavailableUntil.clear();
      identityRequiredUntil.clear();
      rests.clear();
      discovery.clear();
      lastCompletedNoPixelChannel = undefined;
      if (!restoreApplied) clearedBeforeRestore.all = true;
    }
    persist();
  }

  // Twitch's auth cookie changed. The providers stop at once, since the session
  // may belong to someone else now. Completion and cooldowns are forgotten only
  // when the signed-in login actually changed: Twitch re-sets the cookie on
  // ordinary page loads, and that must not wipe what the lane learned.
  async function credentialsChanged({ clientChanged = false } = {}): Promise<void> {
    credentialGeneration += 1;
    identityReady = false;
    identityCheck = undefined;
    if (clientChanged) {
      clientRefused.clear();
      rests.clear();
      for (const entry of discovery.values()) entry.pending?.abort.abort();
      discovery.clear();
    }
    invalidate({ preserveCompleted: true });
    await ensureIdentity();
  }

  // A tabless-only session whose heartbeats keep failing (#586, #594). Its
  // channel is cooled like an unavailable report, so selection moves to
  // another channel or source instead of falling back to a tab. A failed due
  // reprobe consumes its turn. An active cooldown is never renewed, so a run
  // of failures cannot starve the channel.
  async function recordHeartbeatFailure(failure: {
    provider: string;
    username: string;
    heartbeatChecks: number;
  }): Promise<void> {
    if (!(await ensureIdentity()) || !identityReady || closed) return;
    const provider = twitchExtensionProviders.find(
      (candidate) => candidate.id === failure.provider,
    );
    if (!provider) return;
    const settings = await options.loadSettings();
    if (closed || failure.heartbeatChecks < settings.tablessFallbackFailureLimit) return;
    const now = options.source.now();
    const key = `${provider.id}:${failure.username.toLowerCase()}`;
    if ((unavailableUntil.get(key) ?? 0) > now) return;
    unavailableUntil.set(key, now + 5 * 60_000);
    if (activeReprobes.has(provider.id)) {
      knownComplete.set(provider.id, completionDeadline(provider.id, now, 30 * 60_000));
      activeReprobes.delete(provider.id);
    }
    options.diagnostic(
      `Twitch extension ${provider.id} heartbeat keeps failing on ${failure.username}; trying another channel`,
    );
    persist();
    // The poll interval can be up to an hour; choose another target now, as
    // the ordinary heartbeat fallback does.
    options.requestTick?.();
  }
  function snapshot() {
    return structuredClone(summaries);
  }
  // A push said the watching provider's state changed (#757). Only an enabled,
  // permitted provider's live session on that channel refreshes.
  function refreshNow(provider: string, channelId: string): void {
    const id = twitchExtensionProviders.find((candidate) => candidate.id === provider)?.id;
    if (!id || !allowed.has(id)) return;
    runtime.refreshNow(id, channelId);
  }
  function broadcastToken(provider: string, channelId: string): string | undefined {
    const id = twitchExtensionProviders.find((candidate) => candidate.id === provider)?.id;
    return id && allowed.has(id) ? runtime.broadcastToken(id, channelId) : undefined;
  }
  async function close(): Promise<void> {
    closed = true;
    generation += 1;
    runtime.stop();
    for (const entry of discovery.values()) entry.pending?.abort.abort();
    discovery.clear();
    await saving;
  }
  return {
    close,
    reconcile,
    chooseWatchTarget,
    setEnabled,
    removed,
    invalidate,
    snapshot,
    recordHeartbeatFailure,
    credentialsChanged,
    refreshNow,
    broadcastToken,
  };
}
