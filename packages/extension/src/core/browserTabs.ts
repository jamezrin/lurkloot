import {
  PLATFORMS,
  type AdFocusMode,
  type ChannelCandidate,
  type ManagedPageContextTab,
  type ManagedWatchTab,
  type Platform,
  type PreparedWatchTab,
  type SchedulerManagedPageContexts,
  type TabClosureOrigin,
  type WatchSession,
  type WatchTabOptions,
  type WatchTabStopOutcome,
} from "@lurkloot/shared/models";
import type {
  EventEmitter,
  PageContextCloseReason,
  PageContextOpenReason,
} from "@lurkloot/shared/events";
import type { LogLevel } from "@lurkloot/shared/logging";
import type { KickPageContextCycleObservation } from "@lurkloot/core/adapter";
import {
  ManagedPageContextBlockedError,
  ManagedPageContextCleanupError,
  SafeFetchError,
  safeFetchFailure,
  type SafeFetchFailure,
} from "@lurkloot/core/fetchError";
import { isTimestampStale, PLAYBACK_TELEMETRY_MAX_AGE_MS } from "@lurkloot/core/timestamps";
import type { PageContextOpenAccountingReason } from "@lurkloot/core/criticalHealth";
import { withAbortSignal } from "@lurkloot/core/abort";
import { UnusableWatchTabError, WatchTabPreparationError } from "@lurkloot/core/watchTabError";
import { fetchTwitchInBackgroundWith as fetchTwitchInBackgroundWithIdentity } from "@lurkloot/core/twitch/transport";
import type { CookieApi } from "@lurkloot/core/transport";
import {
  describeContextBoot,
  forgetOpeningWatchTab,
  forgetRemovedPageContextTab,
  forgetTabClosure,
  hasReplacementTwitchIntegrity,
  hasValidTwitchIntegrity,
  INTEGRITY_REFRESH_TIMEOUT_MS,
  isValidTwitchIntegrity,
  managedTabBreakerOpen,
  noteManagedTwitchMint,
  noteExtensionCreatedTab,
  noteOpeningWatchTab,
  noteTabClosure,
  noteTwitchIntegrityRejected,
  noteUnreachablePage,
  observePageContextRecovery,
  resetPlaybackPriming,
  twitchMintHeld,
  waitForIntegrityCapture,
  type PageContextTab,
  type TabRegistry,
  type TwitchIntegrityAcquisitionResult,
} from "@lurkloot/core/tabRegistry";
import type { TwitchIntegrityRequest } from "@lurkloot/core/twitchIntegrity";
import { errorMessage } from "@lurkloot/shared/errors";

// The browser tab mechanics (#598): watch tabs, playback priming, ad focus,
// page-context tabs and in-page fetches, and booting a twitch.tv page to mint an
// integrity token. Only the extension has browser tabs, so this lives here. It
// takes the browser API as an argument and never imports wxt, so tests drive it
// with a fake. What a tab is for, and when one may be opened, closed or
// recovered, is decided in core (@lurkloot/core/tabRegistry); this module only
// performs it and records the outcome in the registry it is given.

const ignoreEvent: EventEmitter = () => {};

function diagnostic(
  emit: EventEmitter,
  level: LogLevel,
  message: string,
  platform?: Platform,
): void {
  emit({ category: "diagnostic", level, message, platform });
}

// The only place the engine closes a tab (#598). The origin is recorded
// before the browser call, because the removal event can arrive before that
// call resolves, and dropped again if the close fails, so a later user close
// of the same tab still reads as the user's. browserTabs.test.ts checks that no
// other code here calls tabs.remove.
async function closeTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  tabId: number,
  origin: Exclude<TabClosureOrigin, "user">,
): Promise<void> {
  const remove = browserApi.tabs.remove;
  if (!remove) throw new Error("Tab removal is unavailable");
  noteTabClosure(registry, tabId, origin);
  try {
    await remove(tabId);
  } catch (error) {
    forgetTabClosure(registry, tabId);
    throw error;
  }
  forgetOpeningWatchTab(registry, tabId);
}

type OwnedTabClose =
  | { outcome: "closed" }
  | { outcome: "gone" }
  // `url` is what the tab showed after the failed close, when it could be read.
  | { outcome: "open"; error: unknown; url?: string };

// A close can fail while the tab stays open ("Tabs cannot be edited right
// now"). Only a tab that is really gone may be forgotten: forgetting an open one
// orphans it, and the next caller opens a replacement beside it (#794).
function isMissingTabError(error: unknown): boolean {
  return /no tab with id|invalid tab id/i.test(errorMessage(error));
}

async function inspectFailedRelease(
  browserApi: BrowserTabApi,
  tabId: number,
  error: unknown,
  signal?: AbortSignal,
): Promise<OwnedTabClose> {
  try {
    const tab = await withAbortSignal(browserApi.tabs.get(tabId), signal);
    if (tab?.id === tabId) return { outcome: "open", error, url: tab.url };
  } catch (lookupError) {
    signal?.throwIfAborted();
    if (!isMissingTabError(lookupError)) return { outcome: "open", error };
  }
  return { outcome: "gone" };
}

async function closeOwnedTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  tabId: number,
  origin: Exclude<TabClosureOrigin, "user">,
  signal?: AbortSignal,
): Promise<OwnedTabClose> {
  try {
    await withAbortSignal(closeTab(registry, browserApi, tabId, origin), signal);
    return { outcome: "closed" };
  } catch (error) {
    signal?.throwIfAborted();
    return await inspectFailedRelease(browserApi, tabId, error, signal);
  }
}

// Closes the managed watch tabs a state held, if each still shows its channel,
// and returns the ones the browser would not close. A tab that shows another
// page, or that cannot be looked up, is never returned: after a browser restart
// its id may belong to a tab of the user's, which must not be owned.
export async function closeManagedWatchTabsWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  tabs: readonly ManagedWatchTab[],
  origin: Exclude<TabClosureOrigin, "user">,
): Promise<ManagedWatchTab[]> {
  const stillOpen = await Promise.all(
    tabs.map(async (managed) => {
      const { tabId, channelUrl } = managed;
      try {
        const tab = await browserApi.tabs.get(tabId);
        if (tab?.id !== tabId || tab.url !== channelUrl) return [];
      } catch {
        // The recorded tab may already be closed or its id may be stale.
        return [];
      }
      const closed = await closeOwnedTab(registry, browserApi, tabId, origin);
      // Looked at again: the tab can move to another page while the close fails.
      return closed.outcome === "open" && closed.url === channelUrl ? [managed] : [];
    }),
  );
  return stillOpen.flat();
}

export interface BrowserTabApi {
  tabs: {
    get(tabId: number): Promise<BrowserTab | undefined>;
    update(tabId: number, properties: Record<string, unknown>): Promise<unknown>;
    remove?(tabId: number): Promise<void>;
    query(queryInfo: Record<string, unknown>): Promise<BrowserTab[]>;
    create(createProperties: Record<string, unknown>): Promise<{ id?: number } | void>;
    executeScript?: (tabId: number, details: { code: string }) => Promise<unknown[] | undefined>;
  };
  scripting?: {
    executeScript?: (details: unknown) => Promise<Array<{ result?: unknown }>>;
  };
  windows?: {
    update(windowId: number, properties: Record<string, unknown>): Promise<unknown>;
  };
  // True where the extension itself runs in private browsing: Firefox set to
  // always use it, where every tab and the extension share the private cookies.
  extension?: { inIncognitoContext?: boolean };
}

interface BrowserTab {
  id?: number;
  url?: string;
  pinned?: boolean;
  active?: boolean;
  status?: string;
  windowId?: number;
  mutedInfo?: { muted?: boolean };
  incognito?: boolean;
  // Firefox only.
  cookieStoreId?: string;
}

// Whether a page has the cookies the extension's own requests carry, and so the
// same sign-in: not one in a private window or in a Firefox container.
function sharesExtensionCookies(
  browserApi: BrowserTabApi,
  { incognito, cookieStoreId }: BrowserTab,
): boolean {
  if (browserApi.extension?.inIncognitoContext === true)
    return (
      incognito !== false && (cookieStoreId === undefined || cookieStoreId === "firefox-private")
    );
  return !incognito && (cookieStoreId === undefined || cookieStoreId === "firefox-default");
}

// Where to open a page context. A tab with no window goes to the window in
// front, which can be a private one with another sign-in, so then a window with
// the extension's own cookies is named. With none, nothing may be opened.
async function pageContextWindow(
  browserApi: BrowserTabApi,
  origin: string,
  signal?: AbortSignal,
): Promise<{ windowId?: number }> {
  const activeTabs = await withAbortSignal(
    browserApi.tabs.query({ active: true, windowType: "normal" }),
    signal,
  );
  const ownIncognito = browserApi.extension?.inIncognitoContext === true;
  const isOwn = ({ incognito }: BrowserTab) => (incognito ?? ownIncognito) === ownIncognito;
  if (activeTabs.every(isOwn)) return {};
  const windowId = activeTabs.find((tab) => isOwn(tab) && tab.windowId != null)?.windowId;
  if (windowId != null) return { windowId };
  throw new ManagedPageContextBlockedError(
    `Did not open a page on ${new URL(origin).host}: only private windows are open`,
  );
}

function platformForOrigin(origin: string): Platform | undefined {
  if (origin === "https://kick.com" || origin === "https://www.kick.com") return "kick";
  if (origin === "https://www.twitch.tv" || origin === "https://twitch.tv") return "twitch";
  return undefined;
}

const DEFAULT_WATCH_TAB_OPTIONS: WatchTabOptions = {
  muted: true,
  closeManagedTabs: true,
  keepVideosUnmuted: true,
};

// A platform's reading of what a tab actually rendered, for a platform that can
// serve an error document in place of its page (Kick's WAF, #794). It is
// injected into the tab's MAIN world, so it must be self-contained: executeScript
// only serializes the function's own source. It only reads the document; what
// happens to an unusable tab is decided here and in the scheduler.
export type PageDocumentInspector = () => { usable: boolean; failure?: SafeFetchFailure };

export type OpenWatchTabBrowserOptions = Partial<WatchTabOptions> & {
  inspectDocument?: PageDocumentInspector;
};

const PLAYBACK_PRIME_RESTORE_DELAY_MS = 1500;

// Priming foreground-activates the watch tab for a moment, so it must never
// become an open-ended loop: a tab whose player the browser permanently blocks
// keeps reporting playingVideoCount === 0, which would otherwise flicker the tab
// to the foreground on every scheduler tick and make the browser toolbar and the
// extensions menu unusable. Attempts are counted per watch target, spaced by a
// back-off, and give up after the cap with a warning. The counter resets as soon
// as a tick finds playback healthy, so a genuinely deferred player is still
// coaxed along.
const PLAYBACK_PRIME_MAX_ATTEMPTS = 3;

const PLAYBACK_PRIME_BACKOFF_MS = 5 * 60_000;

export async function openPinnedMutedTabWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  channel: ChannelCandidate,
  session?: WatchSession,
  options?: OpenWatchTabBrowserOptions,
  emit: EventEmitter = ignoreEvent,
): Promise<PreparedWatchTab> {
  const { inspectDocument, ...watchOptions } = options ?? {};
  const tabOptions = { ...DEFAULT_WATCH_TAB_OPTIONS, ...watchOptions };
  tabOptions.signal?.throwIfAborted();
  const registered = tabOptions.managedTab ?? managedTabFromSession(session, channel.url);

  if (registered) {
    try {
      const tab = await browserApi.tabs.get(registered.tabId);
      if (tab?.id) {
        const updateProperties = watchTabUpdateProperties(tab, channel.url, tabOptions.muted);
        if (Object.keys(updateProperties).length > 0) {
          await browserApi.tabs.update(tab.id, updateProperties);
        }
        const failure = await watchDocumentFailure(
          browserApi,
          tab.id,
          channel.url,
          inspectDocument,
          tabOptions.signal,
        );
        if (failure)
          throw new UnusableWatchTabError(tab.id, failure, {
            openedManagedTab: false,
            attemptedUrl: channel.url,
          });
        if (!shouldPrimePlayback(tab, channel.url, session)) {
          // Playback is healthy, so the budget has served its purpose.
          resetPlaybackPriming(registry, channel.platform);
        } else if (tabOptions.keepVideosUnmuted) {
          await maybePrimeTabPlayback(registry, browserApi, tab.id, tab.active, channel, emit);
        }
        diagnostic(
          emit,
          "debug",
          `Reusing managed watch tab ${tab.id} for ${channel.username}`,
          channel.platform,
        );
        tabOptions.signal?.throwIfAborted();
        return {
          tabId: tab.id,
          managedByExtension: true,
          managedTab: managedTab(channel, tab.id),
        };
      }
    } catch (error) {
      tabOptions.signal?.throwIfAborted();
      if (error instanceof UnusableWatchTabError) throw error;
      // The registered managed tab can go stale after browser restarts or manual tab closure.
      diagnostic(
        emit,
        "debug",
        `Managed watch tab ${registered.tabId} is gone; opening a new one`,
        channel.platform,
      );
    }
  } else if (session?.tabId && session.tabManagedByExtension === false) {
    try {
      const tab = await browserApi.tabs.get(session.tabId);
      if (tab?.id) {
        const updateProperties = watchTabUpdateProperties(tab, channel.url, tabOptions.muted);
        if (Object.keys(updateProperties).length > 0) {
          await browserApi.tabs.update(tab.id, updateProperties);
        }
        const failure = await watchDocumentFailure(
          browserApi,
          tab.id,
          channel.url,
          inspectDocument,
          tabOptions.signal,
        );
        if (failure)
          throw new UnusableWatchTabError(tab.id, failure, {
            openedManagedTab: false,
            attemptedUrl: channel.url,
          });
        if (!shouldPrimePlayback(tab, channel.url, session)) {
          // Playback is healthy, so the budget has served its purpose.
          resetPlaybackPriming(registry, channel.platform);
        } else if (tabOptions.keepVideosUnmuted) {
          await maybePrimeTabPlayback(registry, browserApi, tab.id, tab.active, channel, emit);
        }
        diagnostic(
          emit,
          "debug",
          `Reusing your tab ${tab.id} for ${channel.username}`,
          channel.platform,
        );
        tabOptions.signal?.throwIfAborted();
        return { tabId: tab.id, managedByExtension: false };
      }
    } catch (error) {
      tabOptions.signal?.throwIfAborted();
      if (error instanceof UnusableWatchTabError) throw error;
      // Reused user tabs are best-effort only; if missing, create a managed tab.
      diagnostic(
        emit,
        "debug",
        `Reused tab ${session.tabId} is gone; opening a managed one`,
        channel.platform,
      );
    }
  }

  const extraManagedTabIds = new Set<number>();
  if (registered?.tabId != null) extraManagedTabIds.add(registered.tabId);
  if (session?.tabManagedByExtension && session.tabId != null)
    extraManagedTabIds.add(session.tabId);
  for (const tabId of extraManagedTabIds) {
    if (!browserApi.tabs.remove) continue;
    const closed = await closeOwnedTab(
      registry,
      browserApi,
      tabId,
      "extension-cleanup",
      tabOptions.signal,
    );
    if (closed.outcome === "open") {
      throw new Error(
        `Could not close watch tab ${tabId} before opening a replacement: ${errorMessage(closed.error)}`,
      );
    }
    if (closed.outcome === "closed")
      diagnostic(emit, "debug", `Removed stale watch tab ${tabId}`, channel.platform);
  }

  const tab = (await browserApi.tabs.create({
    url: channel.url,
    pinned: true,
    active: false,
  })) as { id?: number };
  if (tab.id == null) {
    diagnostic(
      emit,
      "error",
      `Could not create ${channel.platform} watch tab for ${channel.username}`,
      channel.platform,
    );
    throw new Error(`Could not create ${channel.platform} watch tab`);
  }
  // Before any other await: priming brings the tab to the front, so it can
  // report playback before the tick that opened it commits.
  noteExtensionCreatedTab(registry, tab.id);
  noteOpeningWatchTab(registry, managedTab(channel, tab.id));
  try {
    tabOptions.signal?.throwIfAborted();
    await browserApi.tabs.update(tab.id, { pinned: true, muted: tabOptions.muted, active: false });
    const failure = await watchDocumentFailure(
      browserApi,
      tab.id,
      channel.url,
      inspectDocument,
      tabOptions.signal,
    );
    if (failure) throw new UnusableWatchTabError(tab.id, failure, { openedManagedTab: true });
    if (tabOptions.keepVideosUnmuted) {
      // Deliberately no reset here: a replacement tab for the same failing channel
      // keeps spending the same budget, or the cap never engages under tab churn.
      await maybePrimeTabPlayback(registry, browserApi, tab.id, false, channel, emit);
    }
    tabOptions.signal?.throwIfAborted();
  } catch (error) {
    // Cleanup must run even when the signal that cancelled preparation has fired.
    const closed = await closeOwnedTab(registry, browserApi, tab.id, "extension-cleanup");
    if (closed.outcome === "open" && error instanceof UnusableWatchTabError) {
      throw new UnusableWatchTabError(tab.id, error.failure, {
        openedManagedTab: true,
        unclosedTab: managedTab(channel, tab.id),
      });
    }
    if (error instanceof UnusableWatchTabError || tabOptions.signal?.aborted) throw error;
    throw new WatchTabPreparationError(
      tab.id,
      error,
      closed.outcome === "open" ? managedTab(channel, tab.id) : undefined,
    );
  }
  diagnostic(emit, "info", `Opened watch tab ${tab.id} for ${channel.username}`, channel.platform);
  return { tabId: tab.id, managedByExtension: true, managedTab: managedTab(channel, tab.id) };
}

async function watchDocumentFailure(
  browserApi: BrowserTabApi,
  tabId: number,
  channelUrl: string,
  inspect: PageDocumentInspector | undefined,
  signal?: AbortSignal,
): Promise<SafeFetchFailure | undefined> {
  if (!inspect) return undefined;
  await waitForTabReady(browserApi, tabId, new URL(channelUrl).origin, signal);
  return await inspectTabDocument(browserApi, tabId, inspect, signal);
}

// Extensions cannot run scripts in the browser's own error page.
const UNINSPECTABLE_DOCUMENT: SafeFetchFailure = {
  kind: "invalid_response",
  reason: "The page could not be inspected",
};

// A document the inspector cannot run in counts as unusable.
async function inspectTabDocument(
  browserApi: BrowserTabApi,
  tabId: number,
  inspect: PageDocumentInspector,
  signal?: AbortSignal,
): Promise<SafeFetchFailure | undefined> {
  signal?.throwIfAborted();
  let verdict: unknown;
  try {
    if (browserApi.scripting?.executeScript) {
      const [result] = await withAbortSignal(
        browserApi.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: inspect,
        }),
        signal,
      );
      verdict = result?.result;
    } else if (browserApi.tabs.executeScript) {
      const results = await withAbortSignal(
        browserApi.tabs.executeScript(tabId, { code: `(${inspect.toString()})()` }),
        signal,
      );
      verdict = results?.[0];
    }
  } catch {
    signal?.throwIfAborted();
  }
  const record =
    verdict && typeof verdict === "object"
      ? (verdict as { usable?: unknown; ok?: unknown; failure?: unknown })
      : undefined;
  if (record?.usable === true || record?.ok === true) return undefined;
  return record?.failure ? safeFetchFailure(record.failure) : UNINSPECTABLE_DOCUMENT;
}

function watchTabUpdateProperties(
  tab: BrowserTab,
  url: string,
  muted: boolean,
): Record<string, unknown> {
  const updateProperties: Record<string, unknown> = {};
  if (tab.url !== url) updateProperties.url = url;
  if (tab.pinned !== true) updateProperties.pinned = true;
  if (tab.mutedInfo?.muted !== muted) updateProperties.muted = muted;
  if (tab.active !== false) updateProperties.active = false;
  return updateProperties;
}

function shouldPrimePlayback(tab: BrowserTab, url: string, session?: WatchSession): boolean {
  if (tab.url !== url) return true;
  const playback = session?.playback;
  if (!playback) return true;
  if (isTimestampStale(playback.checkedAt, PLAYBACK_TELEMETRY_MAX_AGE_MS, Date.now())) return true;
  // Priming foreground-activates the tab to coax a deferred player into loading
  // and playing — not to unmute. A muted-but-playing video is fine, so do not
  // re-prime just because the browser kept it muted.
  return playback.videoCount === 0 || playback.playingVideoCount === 0;
}

export { PLAYBACK_PRIME_BACKOFF_MS, PLAYBACK_PRIME_MAX_ATTEMPTS };

async function maybePrimeTabPlayback(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  tabId: number,
  alreadyInFront: boolean | undefined,
  channel: ChannelCandidate,
  emit: EventEmitter,
  now: number = Date.now(),
): Promise<void> {
  const platform = channel.platform;
  const tracked = registry.playbackPrimeStates.get(platform);
  const state =
    tracked?.channelUrl === channel.url
      ? tracked
      : { channelUrl: channel.url, attempts: 0, lastAttemptAt: 0, exhausted: false };
  if (state.exhausted) return;

  if (state.attempts >= PLAYBACK_PRIME_MAX_ATTEMPTS) {
    registry.playbackPrimeStates.set(platform, { ...state, exhausted: true });
    diagnostic(
      emit,
      "warn",
      `Playback for ${channel.username} did not start after ${PLAYBACK_PRIME_MAX_ATTEMPTS} priming attempts; leaving the watch tab in the background`,
      platform,
    );
    return;
  }

  if (state.attempts > 0 && now - state.lastAttemptAt < PLAYBACK_PRIME_BACKOFF_MS) {
    diagnostic(
      emit,
      "debug",
      `Skipping playback priming on watch tab ${tabId} until the back-off elapses`,
      platform,
    );
    return;
  }

  registry.playbackPrimeStates.set(platform, {
    ...state,
    attempts: state.attempts + 1,
    lastAttemptAt: now,
  });
  await primeTabPlayback(registry, browserApi, tabId, alreadyInFront, platform, emit);
}

async function primeTabPlayback(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  tabId: number,
  alreadyInFront: boolean | undefined,
  platform: Platform,
  emit: EventEmitter,
): Promise<void> {
  const [previousActive] = await browserApi.tabs.query({ active: true, currentWindow: true });
  const previousActiveId = previousActive?.id;

  diagnostic(emit, "debug", `Priming playback on watch tab ${tabId}`, platform);
  // The user can have it in front already, also in another window.
  if (!alreadyInFront && previousActiveId !== tabId) registry.frontedWatchTabs.set(platform, tabId);
  try {
    await browserApi.tabs.update(tabId, { active: true });
    await wait(playbackPrimeRestoreDelayMs());

    if (previousActiveId != null && previousActiveId !== tabId) {
      await browserApi.tabs.update(previousActiveId, { active: true });
    }
  } finally {
    registry.frontedWatchTabs.delete(platform);
  }
}

function playbackPrimeRestoreDelayMs(): number {
  return typeof process !== "undefined" && process.env.NODE_ENV === "test"
    ? 0
    : PLAYBACK_PRIME_RESTORE_DELAY_MS;
}

function wait(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function managedTabFromSession(
  session: WatchSession | undefined,
  channelUrl: string,
): ManagedWatchTab | undefined {
  if (!session?.tabId || !session.tabManagedByExtension) return undefined;
  return {
    platform: session.platform,
    tabId: session.tabId,
    channelUrl,
    ownedByExtension: true,
  };
}

function managedTab(channel: ChannelCandidate, tabId: number): ManagedWatchTab {
  return {
    platform: channel.platform,
    tabId,
    channelUrl: channel.url,
    ownedByExtension: true,
  };
}

export async function stopWatchTabWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  session: WatchSession,
  options?: Partial<WatchTabOptions>,
  emit: EventEmitter = ignoreEvent,
): Promise<WatchTabStopOutcome> {
  const tabOptions = { ...DEFAULT_WATCH_TAB_OPTIONS, ...options };
  tabOptions.signal?.throwIfAborted();
  if (!session.tabId) return "stopped";
  if (session.tabManagedByExtension && tabOptions.closeManagedTabs && browserApi.tabs.remove) {
    const closed = await closeOwnedTab(
      registry,
      browserApi,
      session.tabId,
      tabOptions.closureOrigin ?? "extension-cleanup",
      tabOptions.signal,
    );
    tabOptions.signal?.throwIfAborted();
    if (closed.outcome === "open") {
      diagnostic(
        emit,
        "warn",
        `Could not close managed watch tab ${session.tabId}: ${errorMessage(closed.error)}`,
        session.platform,
      );
      return "still_open";
    }
    diagnostic(
      emit,
      "debug",
      closed.outcome === "closed"
        ? `Closed managed watch tab ${session.tabId}`
        : `Watch tab ${session.tabId} was already closed`,
      session.platform,
    );
    return "stopped";
  }
  try {
    await browserApi.tabs.update(session.tabId, {
      muted: false,
      pinned: false,
      active: false,
    });
    diagnostic(
      emit,
      "debug",
      `Released your tab ${session.tabId} (unmuted, unpinned)`,
      session.platform,
    );
  } catch (error) {
    const result = await inspectFailedRelease(browserApi, session.tabId, error, tabOptions.signal);
    if (result.outcome === "open") {
      diagnostic(
        emit,
        "warn",
        `Could not release watch tab ${session.tabId}: ${errorMessage(error)}`,
        session.platform,
      );
      return "still_open";
    }
    diagnostic(emit, "debug", `Watch tab ${session.tabId} was already closed`, session.platform);
  }
  forgetOpeningWatchTab(registry, session.tabId);
  tabOptions.signal?.throwIfAborted();
  return "stopped";
}

// While an ad is rolling, the managed watch tab must be the active tab in a
// focused window or the browser throttles the ad countdown's requestAnimationFrame
// loop (the visibility keep-alive only fools page JS, not the rAF engine). We
// bring the tab to focus for the duration of the ad and restore the user's
// previous tab/window once every platform's ad has finished. Holds are tracked
// per platform so two simultaneous ads don't restore focus prematurely.
// Ad focus is re-evaluated on every playback telemetry report (several times a
// second on a busy page), so the hold must be idempotent: we only issue browser
// calls when the tab is not already where we want it. A hold is also capped —
// a detector stuck reporting an ad must never pin the user's focus forever.
const AD_FOCUS_MAX_HOLD_MS = 3 * 60 * 1000;

export { AD_FOCUS_MAX_HOLD_MS };

export async function applyAdFocusWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  platform: Platform,
  tabId: number | undefined,
  adActive: boolean,
  mode: AdFocusMode,
  emit: EventEmitter = ignoreEvent,
): Promise<void> {
  if (mode === "none" || !adActive || tabId == null) {
    registry.adFocusExpired.delete(platform);
    await releaseAdFocus(registry, browserApi, platform, tabId, emit);
    return;
  }

  // This ad episode already exhausted its cap; stay out of the user's way until
  // the platform stops reporting an ad.
  if (registry.adFocusExpired.has(platform)) return;

  const heldSince = registry.adFocusHolds.get(platform);
  if (heldSince != null && Date.now() - heldSince >= AD_FOCUS_MAX_HOLD_MS) {
    registry.adFocusExpired.add(platform);
    diagnostic(
      emit,
      "warn",
      `Ad focus held for over ${Math.round(AD_FOCUS_MAX_HOLD_MS / 1000)}s; releasing it`,
      platform,
    );
    await releaseAdFocus(registry, browserApi, platform, tabId, emit);
    return;
  }

  if (registry.adFocusHolds.size === 0) {
    const [active] = await browserApi.tabs.query({ active: true, currentWindow: true });
    if (active?.id !== tabId) {
      registry.previousFocus = { tabId: active?.id, windowId: active?.windowId };
    }
  }
  const alreadyHeld = heldSince != null;
  if (!alreadyHeld) registry.adFocusHolds.set(platform, Date.now());

  const tab = await browserApi.tabs.get(tabId).catch(() => undefined);
  const needsWindowFocus =
    mode === "window"
    && tab?.windowId != null
    && !(await isWindowFocused(browserApi, tab.windowId));
  if (tab?.active === true && !needsWindowFocus) return;

  if (tab?.active !== true) {
    registry.frontedWatchTabs.set(platform, tabId);
    await browserApi.tabs.update(tabId, { active: true });
  }
  if (needsWindowFocus && tab?.windowId != null) {
    await browserApi.windows?.update(tab.windowId, { focused: true });
  }
  if (!alreadyHeld) {
    diagnostic(emit, "debug", `Focusing watch tab ${tabId} for an ad`, platform);
  }
}

// The tabs API has no "is this window focused" call, but the active tab of the
// last focused window answers the same question without a windows.get binding.
async function isWindowFocused(browserApi: BrowserTabApi, windowId: number): Promise<boolean> {
  const [active] = await browserApi.tabs
    .query({ active: true, lastFocusedWindow: true })
    .catch(() => []);
  return active?.windowId === windowId;
}

async function releaseAdFocus(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  platform: Platform,
  watchTabId: number | undefined,
  emit: EventEmitter,
): Promise<void> {
  if (!registry.adFocusHolds.delete(platform)) return;
  registry.frontedWatchTabs.delete(platform);
  if (registry.adFocusHolds.size > 0) return;

  const restore = registry.previousFocus;
  registry.previousFocus = undefined;
  if (!restore?.tabId) return;

  // Only restore if the watch tab is still the active tab; otherwise the user
  // has already moved on and we should not yank focus back.
  if (watchTabId != null) {
    const [active] = await browserApi.tabs.query({ active: true, currentWindow: true });
    if (active?.id !== watchTabId) return;
  }

  diagnostic(emit, "debug", `Restoring previous tab ${restore.tabId} after the ad`, platform);
  await browserApi.tabs.update(restore.tabId, { active: true }).catch(() => undefined);
  if (restore.windowId != null) {
    await browserApi.windows?.update(restore.windowId, { focused: true }).catch(() => undefined);
  }
}

export interface PageFetchOptions {
  retainPageContext?: {
    platform: Platform;
    managedContext?: ManagedPageContextTab;
    retainCreatedPageContext?: boolean;
  };
  emit?: EventEmitter;
  openReason?: PageContextOpenReason;
  // Integrity preparation must not create a user-facing activity entry, but the
  // controller still needs to account for every extension-owned context it
  // opens in the managed-tab churn breaker.
  emitPageContextActivity?: boolean;
  onManagedPageContextOpen?: TwitchIntegrityRequest["onManagedPageContextOpen"];
  accountingReason?: PageContextOpenAccountingReason;
  // Demands a context that is about to boot the SPA from scratch, because the
  // caller is waiting for the page to issue something (see ensureTwitchIntegrity-
  // WithBrowser). An already-loaded user tab is idle and would only time out, and
  // reloading it to force activity is not ours to do — so user tabs are skipped
  // and an extension-owned context is created or explicitly navigated instead.
  requireFreshPageContext?: boolean;
  // Uses a page on the origin that is already open and usable, the user's or a
  // managed one, and otherwise fails: it opens, closes and navigates nothing,
  // and what it finds there is no evidence about a managed page.
  // For reads nobody is waiting for, which are not worth a tab.
  existingContextOnly?: boolean;
  // The caller's own request got no answer. A new tab that cannot be inspected
  // then shows the browser's error page, so the origin is out of reach: no other
  // tab opens there for such a request until it answers one (#1536).
  requestUnanswered?: boolean;
  // Without an inspector every tab on the origin counts as a usable context.
  inspectDocument?: PageDocumentInspector;
  // Maps pageFetchJson's challenge marker (a non-empty, non-JSON 401 or 403) to
  // the platform's error. Without it the marker is a plain http_error.
  challengeError?: (status: number) => Error;
}

// Page context to open when no token has been captured: a logged-in twitch.tv
// SPA route that immediately issues authenticated GQL carrying Client-Integrity,
// which the background webRequest listener captures (see entrypoints/background.ts).
export const TWITCH_PAGE_CONTEXT_URL = "https://www.twitch.tv/drops/inventory";

// Ensures a valid Client-Integrity token exists before an authenticated mutation
// (drop claims). When none is captured — e.g. tabless farming with no twitch.tv
// tab open — opens or reuses a logged-in twitch.tv page-context tab so the SPA
// mints one the webRequest listener captures, waits for it, then releases the tab.
// A forced refresh additionally covers the case where Twitch rejected a token
// that has not locally expired: it skips the fast path, demands a token
// different from the rejected one, and only ever boots an extension-owned
// context so a user's own twitch.tv tab is never navigated or closed.
export async function ensureTwitchIntegrityWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  originUrl: string,
  timeoutMs: number = INTEGRITY_REFRESH_TIMEOUT_MS,
  emit: EventEmitter = ignoreEvent,
  request?: TwitchIntegrityRequest,
  // Where a mint this call starts reports. The mint is shared and can outlive
  // its caller, whose collector drops whatever arrives after it closes, so the
  // host passes a reporter that outlives every caller.
  acquisitionEmit: EventEmitter = emit,
): Promise<boolean> {
  request?.signal?.throwIfAborted();
  const forceRefresh = request?.forceRefresh === true;
  const reason = request?.reason ?? (forceRefresh ? "rejection_recovery" : "readiness");
  if (!forceRefresh) {
    if (hasValidTwitchIntegrity(registry)) return true;
    const captured = await startTwitchIntegrityAcquisition(
      registry,
      browserApi,
      originUrl,
      timeoutMs,
      emit,
      acquisitionEmit,
      undefined,
      false,
      reason,
      request?.onManagedPageContextOpen,
      request?.signal,
    );
    if (captured) request?.onIntegrityCaptured?.(captured.value);
    return captured != null;
  }

  // Another operation's refresh already replaced the token this caller was
  // rejected on. It has not tried the current one yet, so minting again cannot
  // help it — and would cost another cold boot.
  if (
    request?.rejectedToken != null
    && hasReplacementTwitchIntegrity(registry, request.rejectedToken)
  ) {
    diagnostic(
      emit,
      "debug",
      "Reusing the Twitch integrity token another operation just minted instead of booting another page context",
      "twitch",
    );
    request.onIntegrityCaptured?.(
      registry.latestTwitchIntegrityCapture?.value ?? registry.twitchIntegrity!,
    );
    return true;
  }

  const rejectedToken = request?.rejectedToken ?? registry.twitchIntegrity?.integrity;
  if (noteTwitchIntegrityRejected(registry, rejectedToken)) {
    diagnostic(
      acquisitionEmit,
      "warn",
      "Twitch keeps rejecting integrity tokens this browser has just minted, so Lurkloot stopped opening twitch.tv tabs to mint more; claims and the drops dashboard may fail until a twitch.tv tab you open yourself provides a token, or Twitch is turned off and on",
      "twitch",
    );
  }
  const captured = await startTwitchIntegrityAcquisition(
    registry,
    browserApi,
    originUrl,
    timeoutMs,
    emit,
    acquisitionEmit,
    rejectedToken,
    true,
    reason,
    request?.onManagedPageContextOpen,
    request?.signal,
  );
  if (captured) request?.onIntegrityCaptured?.(captured.value);
  return captured != null;
}

// Callers share one mint, and none of them owns it: a caller whose signal
// aborts only stops waiting. Whatever stopped that caller (a discovery
// invalidated by a settings save or a credential change, an aborted tick) has
// nothing to do with whether Twitch still needs a token, and cancelling a mint
// that has already opened its tab wastes the boot and makes the next tick open
// another. Only the integrity lifecycle cancels it, through
// cancelTwitchIntegrityAcquisition: Twitch disabled, a host reset, shutdown.
function startTwitchIntegrityAcquisition(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  originUrl: string,
  timeoutMs: number,
  emit: EventEmitter,
  acquisitionEmit: EventEmitter,
  rejectedToken: string | undefined,
  forceRefresh: boolean,
  reason: NonNullable<TwitchIntegrityRequest["reason"]>,
  onManagedPageContextOpen?: TwitchIntegrityRequest["onManagedPageContextOpen"],
  callerSignal?: AbortSignal,
): Promise<TwitchIntegrityAcquisitionResult | undefined> {
  if (twitchMintHeld(registry)) {
    diagnostic(
      emit,
      "debug",
      "Not opening a twitch.tv page context: minting is held after Twitch rejected freshly minted tokens",
      "twitch",
    );
    return Promise.resolve(undefined);
  }
  if (registry.inFlightIntegrityAcquisition) {
    diagnostic(
      emit,
      "debug",
      "Joining the Twitch integrity acquisition already in flight",
      "twitch",
    );
    const joined = withAbortSignal(registry.inFlightIntegrityAcquisition.promise, callerSignal);
    if (!forceRefresh) return joined;
    return joined.then((captured) => {
      callerSignal?.throwIfAborted();
      if (
        captured
        && captured.managedContext
        && captured.value.integrity !== rejectedToken
        && isValidTwitchIntegrity(captured.value)
      )
        return captured;
      return startTwitchIntegrityAcquisition(
        registry,
        browserApi,
        originUrl,
        timeoutMs,
        emit,
        acquisitionEmit,
        rejectedToken,
        true,
        reason,
        onManagedPageContextOpen,
        callerSignal,
      );
    });
  }

  const abort = new AbortController();
  const promise = mintTwitchIntegrity(
    registry,
    browserApi,
    originUrl,
    timeoutMs,
    acquisitionEmit,
    rejectedToken,
    forceRefresh,
    reason,
    onManagedPageContextOpen,
    abort.signal,
  ).finally(() => {
    registry.twitchIntegrityCapturesBySourceTab.clear();
    if (registry.inFlightIntegrityAcquisition?.promise === promise) {
      registry.inFlightIntegrityAcquisition = undefined;
    }
  });
  registry.inFlightIntegrityAcquisition = { promise, abort };
  return withAbortSignal(promise, callerSignal);
}

// The page-context boot itself, with no bounding logic: callers reach it through
// ensureTwitchIntegrityWithBrowser, which decides whether a boot is warranted.
async function mintTwitchIntegrity(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  originUrl: string,
  timeoutMs: number,
  emit: EventEmitter,
  rejectedToken: string | undefined,
  // Carried explicitly rather than derived from `rejectedToken != null`: a forced
  // refresh can legitimately have no token to compare against (nothing captured
  // yet, or a host that cannot report what it sent), and it must still demand a
  // freshly created context. Inferring it would silently downgrade those cases to
  // a plain mint, which may inherit an idle tab that issues no request and can
  // only ever time out.
  forceRefresh: boolean,
  reason: NonNullable<TwitchIntegrityRequest["reason"]>,
  onManagedPageContextOpen?: TwitchIntegrityRequest["onManagedPageContextOpen"],
  signal?: AbortSignal,
): Promise<TwitchIntegrityAcquisitionResult | undefined> {
  const failureLevel = reason === "proactive_refresh" ? "debug" : "warn";
  diagnostic(
    emit,
    "info",
    reason === "proactive_refresh"
      ? "Proactively refreshing Twitch integrity through a twitch.tv page context"
      : forceRefresh
        ? "Twitch rejected the current integrity token; using a twitch.tv page context to mint a replacement"
        : "No valid Twitch integrity token; using a twitch.tv page context to capture one",
    "twitch",
  );
  const origin = new URL(originUrl).origin;
  const minimumCaptureGeneration = registry.twitchIntegrityCaptureGeneration;
  let pageContext: PageContextTab | undefined;
  try {
    pageContext = await acquirePageContextTab(
      registry,
      browserApi,
      originUrl,
      origin,
      {
        retainPageContext: {
          platform: "twitch",
          retainCreatedPageContext: false,
        },
        emit,
        requireFreshPageContext: forceRefresh,
        emitPageContextActivity: reason === "rejection_recovery",
        onManagedPageContextOpen,
        accountingReason:
          reason === "proactive_refresh"
            ? "proactive_integrity_refresh"
            : reason === "readiness"
              ? "integrity_readiness"
              : "integrity_rejection_recovery",
      },
      signal,
    );
    if (reason !== "rejection_recovery" && pageContext.source === "created") {
      diagnostic(
        emit,
        "debug",
        reason === "proactive_refresh"
          ? "Opened a managed twitch.tv page context for proactive integrity refresh"
          : "Opened a managed twitch.tv page context for Twitch integrity readiness",
        "twitch",
      );
    }

    // Which context we got decides whether waiting can work at all: only a
    // freshly created tab is guaranteed to boot the SPA and issue authenticated
    // GQL for the listener to read a token from. An inherited or already-idle tab
    // may issue nothing, and the wait can only ever time out.
    const source = pageContext.source ?? "unknown";
    diagnostic(
      emit,
      "debug",
      `Waiting up to ${timeoutMs}ms for a Twitch integrity token from a ${source} page context (tab ${pageContext.tabId})`,
      "twitch",
    );
    // On success the capture itself is logged once by setTwitchIntegrity (info);
    // here we only surface the failure case so the log isn't doubled up.
    const startedAt = Date.now();
    const captured = await waitForIntegrityCapture(
      registry,
      timeoutMs,
      rejectedToken,
      signal,
      forceRefresh ? pageContext.tabId : undefined,
      forceRefresh ? minimumCaptureGeneration : 0,
    );
    const settledAt = Date.now();
    // Logged on both outcomes, not just the failure: a success that took 20s is
    // the same latency problem as a timeout, and only the phase split says which
    // part of the cold boot to attack.
    const boot =
      registry.twitchContextBoot?.tabId === pageContext.tabId
        ? registry.twitchContextBoot
        : undefined;
    const phases = boot ? ` (${describeContextBoot(boot, settledAt)})` : "";
    if (!captured) {
      diagnostic(
        emit,
        failureLevel,
        `Timed out waiting for a Twitch integrity token after ${settledAt - startedAt}ms from a ${source} page context${phases} (is twitch.tv logged in?)`,
        "twitch",
      );
    } else {
      diagnostic(
        emit,
        "debug",
        `Waited ${settledAt - startedAt}ms for a Twitch integrity token from a ${source} page context${phases}`,
        "twitch",
      );
    }
    if (captured && pageContext.createdByExtension)
      noteManagedTwitchMint(registry, captured.value.integrity);
    return captured
      ? {
          value: captured.value,
          managedContext: pageContext.createdByExtension,
        }
      : undefined;
  } catch (error) {
    signal?.throwIfAborted();
    const message = errorMessage(error);
    diagnostic(
      emit,
      failureLevel,
      `Could not open a twitch.tv tab to capture an integrity token: ${message}`,
      "twitch",
    );
    return undefined;
  } finally {
    if (pageContext) {
      await releasePageContextTab(
        registry,
        browserApi,
        origin,
        pageContext,
        emit,
        signal?.aborted === true,
      );
    }
  }
}

// The extension's Twitch identity replays the page-captured integrity token.
export function fetchTwitchInBackgroundWith<T>(
  registry: TabRegistry,
  api: CookieApi,
  url: string,
  init?: RequestInit,
): Promise<T> {
  return fetchTwitchInBackgroundWithIdentity<T>(api, url, init, registry.twitchRequestIdentity);
}

export async function fetchJsonInPageWithBrowser<T>(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  originUrl: string,
  url: string,
  init?: RequestInit,
  options?: PageFetchOptions,
): Promise<T> {
  const signal = init?.signal;
  signal?.throwIfAborted();
  const origin = new URL(originUrl).origin;
  const existingOnly = options?.existingContextOnly === true;
  const pageContext = existingOnly
    ? await findExistingPageContextTab(registry, browserApi, origin, options, signal ?? undefined)
    : await acquirePageContextTab(registry, browserApi, originUrl, origin, options, signal);

  try {
    signal?.throwIfAborted();
    const initJson = pageFetchInitJson(init);
    const runtimeBrowser = browserApi;

    if (runtimeBrowser.scripting?.executeScript) {
      const execution = runtimeBrowser.scripting.executeScript({
        target: { tabId: pageContext.tabId },
        // args must be JSON-serializable; `undefined` is rejected ("unserializable"),
        // so pass `null` when there is no init (e.g. Kick GET requests).
        args: [url, initJson],
        // Kick needs the page MAIN world for Cloudflare/session context.
        // Twitch GQL also runs in MAIN, but uses XHR below to avoid Twitch's
        // page fetch wrappers.
        world: "MAIN",
        func: pageFetchJson,
      });
      const [result] = await withAbortSignal(execution, signal);
      // executeScript resolves one entry per injected frame; an empty array
      // means the context tab was closed or navigated away before injection.
      // Surface that clearly instead of dereferencing undefined.
      if (!result) throw new Error(`Page context for ${origin} returned no script result`);
      return await unwrapPageFetchResult<T>(result.result, pageContext, options?.challengeError);
    }

    if (runtimeBrowser.tabs.executeScript) {
      const code = `(${pageFetchJson.toString()})(${JSON.stringify(url)}, ${JSON.stringify(initJson ?? undefined)})`;
      const execution = runtimeBrowser.tabs.executeScript(pageContext.tabId, { code });
      const results = await withAbortSignal(execution, signal);
      const result = results?.[0];
      return await unwrapPageFetchResult<T>(result, pageContext, options?.challengeError);
    }

    throw new Error("No supported page script execution API is available");
  } finally {
    // An existing context was never acquired, so there is nothing to give back.
    if (!existingOnly)
      await releasePageContextTab(
        registry,
        browserApi,
        origin,
        pageContext,
        options?.emit,
        signal?.aborted === true && pageContext.openedForRequest === true,
      );
  }
}

function pageFetchInitJson(init?: RequestInit): string | null {
  if (!init) return null;
  const { signal: _signal, ...serializableInit } = init;
  return JSON.stringify(serializableInit);
}

async function unwrapPageFetchResult<T>(
  candidate: unknown,
  pageContext: PageContextTab,
  challengeError?: PageFetchOptions["challengeError"],
): Promise<T> {
  if (!candidate || typeof candidate !== "object") return candidate as T;
  const envelope = candidate as Record<string, unknown>;
  if (envelope.__lurklootPageFetch !== true) return candidate as T;
  if (envelope.ok === true) return envelope.data as T;
  const failure = safeFetchFailure(envelope.error);
  if (envelope.challenge === true && (failure.status === 401 || failure.status === 403)) {
    await pageContext.recordRejection?.();
    if (challengeError) throw challengeError(failure.status);
  }
  throw new SafeFetchError(failure);
}

async function acquirePageContextTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  originUrl: string,
  origin: string,
  options?: PageFetchOptions,
  signal?: AbortSignal | null,
): Promise<PageContextTab> {
  signal?.throwIfAborted();
  let entry = registry.pageContextTabs.get(origin);
  if (entry?.abort.signal.aborted) {
    throw new ManagedPageContextCleanupError();
  }
  let promise: Promise<PageContextTab>;
  if (entry) {
    // Inherited from a concurrent caller: this tab has already served its own
    // request and may now be idle, which matters to anyone waiting for the page
    // to issue a fresh request (see ensureTwitchIntegrityWithBrowser). It is not
    // owned by this request, so aborting this caller must not discard it.
    promise = entry.promise.then((tab) => ({
      ...tab,
      openedForRequest: false,
      source: "shared_entry" as const,
    }));
  } else {
    const abort = new AbortController();
    entry = {
      promise: findOrCreatePageContextTab(
        registry,
        browserApi,
        originUrl,
        origin,
        options,
        abort.signal,
      ),
      refs: 0,
      abort,
    };
    registry.pageContextTabs.set(origin, entry);
    promise = entry.promise;
  }
  entry.refs += 1;
  try {
    return await withAbortSignal(promise, signal);
  } catch (error) {
    entry.refs -= 1;
    if (entry.refs === 0 && registry.pageContextTabs.get(origin) === entry) {
      entry.abort.abort(signal?.aborted ? signal.reason : error);
      const abandoned = entry;
      // Aborting the creation signal handles work still in progress. If the
      // creation promise already fulfilled, the caller can lose the abort
      // race without ever receiving the tab to release, so reclaim it here.
      // As for an aborted page fetch, only a context opened for this request
      // gives up its retention; one that was already retained stays.
      void (async () => {
        try {
          const tab = await abandoned.promise;
          await disposePageContextTab(
            registry,
            browserApi,
            origin,
            tab,
            options?.emit ?? ignoreEvent,
            tab.openedForRequest === true,
          );
        } catch {
          // A failed creation cleans up its own newly opened tab.
        } finally {
          if (registry.pageContextTabs.get(origin) === abandoned) {
            registry.pageContextTabs.delete(origin);
          }
        }
      })();
    }
    throw error;
  }
}

async function releasePageContextTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  origin: string,
  pageContext: PageContextTab,
  emit: EventEmitter = ignoreEvent,
  discardRetainedContext = false,
): Promise<void> {
  const entry = registry.pageContextTabs.get(origin);
  if (!entry) {
    if (pageContext.createdByExtension) {
      diagnostic(
        emit,
        "debug",
        `Left page context tab ${pageContext.tabId} on ${new URL(origin).host} open because nothing tracks it any more`,
        platformForOrigin(origin),
      );
    }
    return;
  }

  entry.refs -= 1;
  if (entry.refs > 0) {
    if (pageContext.createdByExtension) {
      diagnostic(
        emit,
        "debug",
        `Kept page context tab ${pageContext.tabId} on ${new URL(origin).host} open for ${entry.refs} other ${entry.refs === 1 ? "caller" : "callers"}`,
        platformForOrigin(origin),
      );
    }
    return;
  }

  if (shouldClosePageContext(pageContext, discardRetainedContext)) {
    entry.abort.abort();
  } else if (registry.pageContextTabs.get(origin) === entry) {
    registry.pageContextTabs.delete(origin);
  }
  try {
    await disposePageContextTab(
      registry,
      browserApi,
      origin,
      pageContext,
      emit,
      discardRetainedContext,
    );
  } finally {
    if (registry.pageContextTabs.get(origin) === entry) registry.pageContextTabs.delete(origin);
  }
}

function shouldClosePageContext(
  pageContext: PageContextTab,
  discardRetainedContext: boolean,
): boolean {
  return pageContext.createdByExtension && (!pageContext.retainedContext || discardRetainedContext);
}

async function disposePageContextTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  origin: string,
  pageContext: PageContextTab,
  emit: EventEmitter,
  discardRetainedContext: boolean,
): Promise<void> {
  if (!shouldClosePageContext(pageContext, discardRetainedContext)) {
    if (pageContext.retainedContext) {
      diagnostic(
        emit,
        "debug",
        `Retained managed page context on ${new URL(pageContext.retainedContext.origin).host} because it may still be required`,
        pageContext.retainedContext.platform,
      );
    }
    return;
  }
  const closed = await closeOwnedPageContext(
    registry,
    browserApi,
    pageContext.tabId,
    "extension-cleanup",
  );
  const host = new URL(origin).host;
  if (closed.outcome === "closed") {
    diagnostic(
      emit,
      "debug",
      `Closed temporary page context tab ${pageContext.tabId} on ${host}`,
      platformForOrigin(origin),
    );
  } else if (closed.outcome === "open") {
    diagnostic(
      emit,
      "warn",
      `Could not close temporary page context tab ${pageContext.tabId} on ${host}: ${errorMessage(closed.error)}`,
      platformForOrigin(origin),
    );
  }
}

async function closeOwnedPageContext(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  tabId: number,
  reason: Exclude<TabClosureOrigin, "user">,
  signal?: AbortSignal,
): Promise<OwnedTabClose> {
  if (registry.tabClosures.has(tabId)) {
    return {
      outcome: "open",
      error: new ManagedPageContextCleanupError(),
    };
  }
  const closed = await closeOwnedTab(registry, browserApi, tabId, reason, signal);
  if (closed.outcome !== "open") forgetRemovedPageContextTab(registry, {}, tabId);
  return closed;
}

// The page contexts already open on an origin: the managed one, usable or not,
// and a usable tab of the user's own. Changes nothing. Whatever runs in a page
// uses that page's sign-in, so only one with the extension's cookies counts.
async function openPageContexts(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  origin: string,
  options?: PageFetchOptions,
  signal?: AbortSignal,
): Promise<{
  contextPlatform?: Platform;
  retained?: ManagedPageContextTab;
  userTabId?: number;
}> {
  signal?.throwIfAborted();
  const retain = options?.retainPageContext;
  const contextPlatform = retain?.platform ?? platformForOrigin(origin);
  if (contextPlatform) {
    const preparation = registry.managedPageContexts?.prepare(contextPlatform);
    if (preparation) await withAbortSignal(preparation, signal);
  }
  const retained =
    retain?.managedContext
    ?? (contextPlatform ? registry.retainedPageContextTabs.get(contextPlatform) : undefined);
  const tabs = await withAbortSignal(browserApi.tabs.query({ url: `${origin}/*` }), signal);
  const retainedIds = new Set(
    [...registry.retainedPageContextTabs.values(), retained]
      .filter((tab): tab is ManagedPageContextTab => tab != null && tab.origin === origin)
      .map((tab) => tab.tabId),
  );
  for (const tabId of registry.tabClosures.keys()) retainedIds.add(tabId);
  for (const tab of options?.requireFreshPageContext === true ? [] : tabs) {
    if (tab.id == null || retainedIds.has(tab.id)) continue;
    if (!sharesExtensionCookies(browserApi, tab)) continue;
    if (!(await pageContextFailure(browserApi, tab.id, options?.inspectDocument, signal)))
      return { contextPlatform, retained, userTabId: tab.id };
  }
  return { contextPlatform, retained };
}

// Whether a managed context can serve a request as it is.
async function managedContextUsable(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  retained: ManagedPageContextTab,
  origin: string,
  options?: PageFetchOptions,
  signal?: AbortSignal,
): Promise<boolean> {
  const tab = await withAbortSignal(browserApi.tabs.get(retained.tabId), signal);
  return (
    !retained.cleanupPending
    && !registry.tabClosures.has(retained.tabId)
    && tab?.id === retained.tabId
    && tab.url?.startsWith(origin) === true
    && sharesExtensionCookies(browserApi, tab)
    && !(await pageContextFailure(browserApi, tab.id, options?.inspectDocument, signal))
  );
}

async function findExistingPageContextTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  origin: string,
  options?: PageFetchOptions,
  signal?: AbortSignal,
): Promise<PageContextTab> {
  const { retained, userTabId } = await openPageContexts(
    registry,
    browserApi,
    origin,
    options,
    signal,
  );
  if (userTabId != null) return { tabId: userTabId, createdByExtension: false, source: "user_tab" };
  if (retained?.origin === origin) {
    const usable = await managedContextUsable(
      registry,
      browserApi,
      retained,
      origin,
      options,
      signal,
    ).catch(() => false);
    signal?.throwIfAborted();
    if (usable) return { tabId: retained.tabId, createdByExtension: true, source: "managed_tab" };
  }
  throw new ManagedPageContextBlockedError(`No usable page is open on ${new URL(origin).host}`);
}

async function findOrCreatePageContextTab(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  originUrl: string,
  origin: string,
  options?: PageFetchOptions,
  signal?: AbortSignal,
): Promise<PageContextTab> {
  const retain = options?.retainPageContext;
  const retainCreatedContext = retain !== undefined && retain.retainCreatedPageContext !== false;
  const requireFresh = options?.requireFreshPageContext === true;
  let openReason = options?.openReason ?? "background_rejected";
  const {
    contextPlatform,
    retained,
    userTabId: tabId,
  } = await openPageContexts(registry, browserApi, origin, options, signal);
  if (tabId != null) {
    if (retained?.origin === origin) {
      if (!registry.tabClosures.has(retained.tabId)) {
        const closed = await closeOwnedPageContext(
          registry,
          browserApi,
          retained.tabId,
          "extension-cleanup",
          signal,
        );
        if (closed.outcome === "closed") {
          options?.emit?.({
            category: "activity",
            code: "page_context_closed",
            level: "info",
            platform: retained.platform,
            data: { host: new URL(retained.origin).host, reason: "user_tab_available" },
          });
        } else if (closed.outcome === "gone") {
          diagnostic(
            options?.emit ?? ignoreEvent,
            "debug",
            `Forgot managed page context on ${new URL(retained.origin).host} because the tab was already gone`,
            retained.platform,
          );
        } else {
          diagnostic(
            options?.emit ?? ignoreEvent,
            "warn",
            `Kept managed page context on ${new URL(retained.origin).host} because it could not be closed: ${errorMessage(closed.error)}`,
            retained.platform,
          );
        }
      }
    }
    signal?.throwIfAborted();
    diagnostic(
      options?.emit ?? ignoreEvent,
      "debug",
      `Reused user page context on ${new URL(origin).host}`,
      retain?.platform,
    );
    return { tabId, createdByExtension: false, source: "user_tab" };
  }

  if (retained?.origin === origin) {
    try {
      if (await managedContextUsable(registry, browserApi, retained, origin, options, signal)) {
        registry.retainedPageContextTabs.set(retained.platform, retained);
        registry.retainedPageContextRevision += 1;
        // We own this tab, so re-navigating it to boot the SPA again is safe —
        // it is the only way a retained (and by now idle) context issues the
        // authenticated request the caller is waiting on.
        if (requireFresh) {
          signal?.throwIfAborted();
          await withAbortSignal(browserApi.tabs.update(retained.tabId, { url: originUrl }), signal);
          await waitForTabReady(browserApi, retained.tabId, origin, signal);
          diagnostic(
            options?.emit ?? ignoreEvent,
            "debug",
            `Reloaded managed page context on ${new URL(origin).host} to force a fresh page request`,
            retained.platform,
          );
          return {
            tabId: retained.tabId,
            createdByExtension: true,
            retainedContext: retained,
            openedForRequest: true,
            source: "managed_tab",
          };
        }
        diagnostic(
          options?.emit ?? ignoreEvent,
          "debug",
          `Reused managed page context on ${new URL(origin).host}`,
          retained.platform,
        );
        return {
          tabId: retained.tabId,
          createdByExtension: true,
          retainedContext: retained,
          source: "managed_tab",
        };
      }
    } catch {
      signal?.throwIfAborted();
    }
    if (registry.tabClosures.has(retained.tabId)) {
      throw new ManagedPageContextCleanupError();
    }
    openReason = "managed_context_unusable";
    const closed = await closeOwnedPageContext(
      registry,
      browserApi,
      retained.tabId,
      "extension-cleanup",
      signal,
    );
    if (closed.outcome === "open") {
      diagnostic(
        options?.emit ?? ignoreEvent,
        "warn",
        `Kept unusable managed page context on ${new URL(origin).host} because it could not be closed: ${errorMessage(closed.error)}`,
        retained.platform,
      );
      throw new ManagedPageContextCleanupError(
        `Did not replace the managed page context on ${new URL(origin).host} while it is still open`,
      );
    }
    if (closed.outcome === "closed") {
      options?.emit?.({
        category: "activity",
        code: "page_context_closed",
        level: "info",
        platform: retained.platform,
        data: { host: new URL(origin).host, reason: "managed_context_unusable" },
      });
    } else {
      diagnostic(
        options?.emit ?? ignoreEvent,
        "debug",
        `Forgot managed page context on ${new URL(origin).host} because the tab was already gone`,
        retained.platform,
      );
    }
  }

  // The breaker is open: this platform kept reopening a managed tab. Opening
  // another one is exactly the user-hostile behaviour we detected, so the fetch
  // fails instead. It closes on its own once the churn evidence ages out.
  if (contextPlatform && managedTabBreakerOpen(registry, contextPlatform)) {
    throw new ManagedPageContextBlockedError();
  }

  if (
    contextPlatform
    && options?.requestUnanswered
    && registry.unreachablePages.get(contextPlatform)?.origin === origin
  ) {
    throw new ManagedPageContextBlockedError(`${new URL(origin).host} is still out of reach`);
  }

  const target = await pageContextWindow(browserApi, origin, signal);
  signal?.throwIfAborted();
  const tab = await browserApi.tabs.create({
    url: originUrl,
    pinned: false,
    active: false,
    ...target,
  });
  if (tab?.id == null) {
    signal?.throwIfAborted();
    throw new Error(`Could not open page context for ${originUrl}`);
  }
  const createdAt = Date.now();
  const tabIdCreated = tab.id;
  noteExtensionCreatedTab(registry, tabIdCreated);
  if (contextPlatform === "twitch") registry.twitchContextBoot = { tabId: tabIdCreated, createdAt };
  let context: ManagedPageContextTab | undefined;
  let recordRejection: PageContextTab["recordRejection"];
  if (contextPlatform) {
    context = {
      platform: contextPlatform,
      tabId: tabIdCreated,
      originUrl,
      origin,
      ownedByExtension: true,
      ...(retainCreatedContext ? {} : { cleanupPending: true }),
    };
    registry.retainedPageContextTabs.set(contextPlatform, context);
    registry.retainedPageContextRevision += 1;
    let rejection: Promise<void> | undefined;
    recordRejection = () =>
      (rejection ??= Promise.resolve(
        registry.managedPageContexts?.rejected(contextPlatform, createdAt),
      ).catch(() =>
        diagnostic(
          options?.emit ?? ignoreEvent,
          "warn",
          `Could not record a rejected managed page context on ${new URL(origin).host}`,
          contextPlatform,
        ),
      ));
  }
  const created: PageContextTab = {
    tabId: tabIdCreated,
    createdByExtension: true,
    openedForRequest: true,
    source: "created",
    recordRejection,
  };
  try {
    // Account for the physical open before the document is inspected or the
    // request can give up this tab. A caller abort can stop waiting for the
    // commit, but the open happened and the commit still runs.
    try {
      const accounting = options?.onManagedPageContextOpen
        ? options.onManagedPageContextOpen(createdAt)
        : contextPlatform
          && registry.managedPageContexts?.opened(
            contextPlatform,
            createdAt,
            options?.accountingReason ?? openReason,
          );
      if (accounting) await withAbortSignal(Promise.resolve(accounting), signal);
    } catch {
      signal?.throwIfAborted();
      diagnostic(
        options?.emit ?? ignoreEvent,
        "warn",
        `Could not account for a managed page context opened on ${new URL(origin).host}`,
        contextPlatform,
      );
    }
    signal?.throwIfAborted();
    await withAbortSignal(
      browserApi.tabs.update(tabIdCreated, { muted: true, active: false }),
      signal,
    );
    await waitForTabReady(browserApi, tabIdCreated, origin, signal);
    if (registry.twitchContextBoot?.tabId === tabIdCreated)
      registry.twitchContextBoot.readyAt = Date.now();
    const failure = await pageContextFailure(
      browserApi,
      tabIdCreated,
      options?.inspectDocument,
      signal,
    );
    if (failure === UNINSPECTABLE_DOCUMENT && contextPlatform && options?.requestUnanswered) {
      await noteUnreachablePage(registry, contextPlatform, origin);
      diagnostic(
        options.emit ?? ignoreEvent,
        "warn",
        `Could not reach ${new URL(origin).host} from the background or a tab; opening no more tabs there until it answers`,
        contextPlatform,
      );
      throw new SafeFetchError({ kind: "network_error", reason: "The page could not be reached" });
    }
    if (failure) {
      await recordRejection?.();
      throw new SafeFetchError(failure);
    }
  } catch (error) {
    await disposePageContextTab(
      registry,
      browserApi,
      origin,
      created,
      options?.emit ?? ignoreEvent,
      true,
    );
    throw error;
  }
  if (context && retainCreatedContext) {
    if (options?.emitPageContextActivity !== false) {
      options?.emit?.({
        category: "activity",
        code: "page_context_opened",
        level: "info",
        platform: context.platform,
        data: { host: new URL(origin).host, reason: openReason },
      });
    }
    return { ...created, retainedContext: context };
  }
  return created;
}

async function pageContextFailure(
  browserApi: BrowserTabApi,
  tabId: number,
  inspect: PageDocumentInspector | undefined,
  signal?: AbortSignal,
): Promise<SafeFetchFailure | undefined> {
  return inspect ? await inspectTabDocument(browserApi, tabId, inspect, signal) : undefined;
}

async function waitForTabReady(
  browserApi: BrowserTabApi,
  tabId: number,
  origin: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (typeof process !== "undefined" && process.env.NODE_ENV === "test") return;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const tab = await withAbortSignal(browserApi.tabs.get(tabId), signal);
      const url = tab?.url;
      if (tab && url?.startsWith(origin) && (tab.status == null || tab.status === "complete"))
        return;
    } catch {
      signal?.throwIfAborted();
      // Keep polling until the page either becomes ready or times out.
    }
    await withAbortSignal(wait(100), signal);
  }
}

export async function reconcileManagedPageContextRecoveryWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  platform: Platform,
  observation: KickPageContextCycleObservation,
  requiredSuccesses: number,
  emit: EventEmitter = ignoreEvent,
): Promise<boolean> {
  const step = observePageContextRecovery(registry, platform, observation, requiredSuccesses, emit);
  if (step.kind !== "recovered") return step.kind === "retained";
  const { context } = step;

  const verificationRevision = registry.retainedPageContextRevision;
  let retainedTab: Awaited<ReturnType<BrowserTabApi["tabs"]["get"]>>;
  try {
    retainedTab = await browserApi.tabs.get(context.tabId);
  } catch (error) {
    if (isMissingTabError(error)) {
      forgetRemovedPageContextTab(registry, {}, context.tabId);
    }
    return true;
  }
  if (
    registry.retainedPageContextRevision !== verificationRevision
    || registry.pageContextTabs.has(context.origin)
  ) {
    return true;
  }
  if (retainedTab?.id !== context.tabId) {
    registry.retainedPageContextTabs.delete(platform);
    registry.retainedPageContextRevision += 1;
    diagnostic(
      emit,
      "debug",
      `Forgot managed page context on ${new URL(context.origin).host} because the retained tab was already gone or changed`,
      platform,
    );
    return true;
  }
  if (typeof retainedTab.url !== "string") {
    diagnostic(
      emit,
      "debug",
      `Retained managed page context on ${new URL(context.origin).host} because the tab URL is temporarily unavailable`,
      platform,
    );
    return true;
  }
  let retainedOrigin: string;
  try {
    retainedOrigin = new URL(retainedTab.url).origin;
  } catch {
    diagnostic(
      emit,
      "debug",
      `Retained managed page context on ${new URL(context.origin).host} because the tab URL is temporarily unreadable`,
      platform,
    );
    return true;
  }
  if (retainedOrigin !== context.origin) {
    registry.retainedPageContextTabs.delete(platform);
    registry.retainedPageContextRevision += 1;
    diagnostic(
      emit,
      "debug",
      `Forgot managed page context on ${new URL(context.origin).host} because the retained tab changed`,
      platform,
    );
    return true;
  }
  if (!browserApi.tabs.remove) {
    diagnostic(
      emit,
      "debug",
      `Retained managed page context on ${new URL(context.origin).host} because tab removal is unavailable`,
      platform,
    );
    return true;
  }
  const closed = await closeOwnedPageContext(
    registry,
    browserApi,
    context.tabId,
    "extension-recovery",
  );
  if (closed.outcome === "closed") {
    emit({
      category: "activity",
      code: "page_context_closed",
      level: "info",
      platform,
      data: { host: new URL(context.origin).host, reason: "background_recovered" },
    });
  } else if (closed.outcome === "open") {
    diagnostic(
      emit,
      "debug",
      `Retained managed page context on ${new URL(context.origin).host} because the tab could not be closed`,
      platform,
    );
  }
  return true;
}

export async function stopManagedPageContextTabsWithBrowser(
  registry: TabRegistry,
  browserApi: BrowserTabApi,
  contexts: SchedulerManagedPageContexts,
  options: {
    platforms?: readonly Platform[];
    reason?: PageContextCloseReason;
    emit?: EventEmitter;
  } = {},
): Promise<SchedulerManagedPageContexts> {
  const platforms = options.platforms ?? PLATFORMS;
  const remaining = { ...contexts };
  for (const platform of platforms) {
    const context = contexts[platform];
    if (!context) continue;
    const closed = await closeOwnedPageContext(
      registry,
      browserApi,
      context.tabId,
      "extension-cleanup",
    );
    if (closed.outcome === "open") {
      if (!registry.retainedPageContextTabs.has(platform)) {
        registry.retainedPageContextTabs.set(platform, context);
        registry.retainedPageContextRevision += 1;
      }
      diagnostic(
        options.emit ?? ignoreEvent,
        "warn",
        `Kept managed page context on ${new URL(context.origin).host} because it could not be closed: ${errorMessage(closed.error)}`,
        platform,
      );
      continue;
    }
    delete remaining[platform];
    if (closed.outcome === "closed") {
      options.emit?.({
        category: "activity",
        code: "page_context_closed",
        level: "info",
        platform,
        data: {
          host: new URL(context.origin).host,
          reason: options.reason ?? "automation_disabled",
        },
      });
    } else {
      diagnostic(
        options.emit ?? ignoreEvent,
        "debug",
        `Forgot managed page context on ${new URL(context.origin).host} because the tab was already gone`,
        platform,
      );
    }
  }
  return remaining;
}

// Injected into a page's MAIN world via executeScript to fetch with the page's
// cookies/session — used for Kick, which needs Cloudflare/session context. All
// Twitch requests go through fetchTwitchInBackground instead, because Twitch GQL
// cannot be reached from the twitch.tv page (CORS / anti-tampering). Must be
// self-contained: executeScript only serializes this function's own source, so
// module-scope helpers are unavailable in the page.
//
// Test seam: exported so tests can call it directly with a stubbed fetch/document
// instead of only through the mocked executeScript path (see fetchJsonInPageWithBrowser's
// tests). Exporting does not affect executeScript injection, which serializes only
// this function's own toString() output, not how it was imported.
export async function pageFetchJson(targetUrl: string, initJson?: string): Promise<unknown> {
  const parsedInit = initJson ? JSON.parse(initJson) : undefined;
  const headers = new Headers(parsedInit?.headers ?? {});
  // Mirrors needsKickSessionBearer (KICK_BEARER_PATHS and
  // KICK_CHANNEL_POINTS_PATH); inlined because
  // executeScript only serializes this function's own source, so module-scope
  // helpers are unavailable in the page. Matches on parsed host/pathname so the
  // session token is never attached to a look-alike host or to an unintended
  // subpath of /api/v1/user.
  let needsKickBearer = false;
  try {
    const parsedTarget = new URL(targetUrl);
    needsKickBearer =
      parsedTarget.protocol === "https:"
      && (parsedTarget.host === "web.kick.com"
        || parsedTarget.host === "websockets.kick.com"
        || (parsedTarget.host === "kick.com"
          && (parsedTarget.pathname === "/api/v1/user"
            || parsedTarget.pathname === "/api/v1/user/livestreams"
            || /^\/api\/v2\/channels\/[^/]+\/points$/.test(parsedTarget.pathname))));
  } catch {
    needsKickBearer = false;
  }
  if (needsKickBearer && !headers.has("authorization")) {
    const sessionToken = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("session_token="))
      ?.slice("session_token=".length);
    if (sessionToken) headers.set("authorization", `Bearer ${decodeURIComponent(sessionToken)}`);
  }
  try {
    const response = await fetch(targetUrl, {
      ...parsedInit,
      headers,
      credentials: parsedInit?.credentials ?? "include",
    });
    const text = await response.text();
    if (!response.ok) {
      const authStatus = response.status === 401 || response.status === 403;
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          body = parsed as Record<string, unknown>;
      } catch {
        // Never retain non-JSON response bodies.
        // This function is serialized into the page, so it cannot call the
        // transport classifier. Return only the status and a challenge marker.
        if (authStatus && text.trim() !== "") {
          return {
            __lurklootPageFetch: true,
            ok: false,
            challenge: true,
            error: { kind: "http_error", status: response.status },
          };
        }
      }
      const rawReason =
        typeof body.error === "string"
          ? body.error
          : typeof body.message === "string"
            ? body.message
            : undefined;
      const reason = rawReason && rawReason.length <= 256 ? rawReason : undefined;
      const rawReference = body.reference;
      const reference =
        (typeof rawReference === "string" && rawReference.length > 0 && rawReference.length <= 128)
        || (typeof rawReference === "number" && Number.isFinite(rawReference))
          ? rawReference
          : undefined;
      const blocked = /security policy|request blocked/i.test(reason ?? "");
      return {
        __lurklootPageFetch: true,
        ok: false,
        error: {
          kind: blocked
            ? "security_policy_blocked"
            : authStatus
              ? "authentication_rejected"
              : "http_error",
          status: response.status,
          ...(reason ? { reason } : {}),
          ...(reference !== undefined ? { reference } : {}),
        },
      };
    }
    const contentType = response.headers.get("content-type") ?? "";
    const data = contentType.includes("application/json") ? JSON.parse(text) : { html: text };
    return { __lurklootPageFetch: true, ok: true, data };
  } catch {
    return {
      __lurklootPageFetch: true,
      ok: false,
      error: { kind: "network_error" },
    };
  }
}
