import { buildDiagnosticsExport } from "@lurkloot/shared/diagnostics";
import type React from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { AnimatePresence } from "motion/react";
import { createPollGuard } from "./pollGuard";
import { isPageHidden, pollWhileVisible } from "./pollWhileVisible";
import { createQuickPolls, engineWorkOf, type QuickPolls } from "./quickPolls";
import { structuralShare, structuralShareById } from "./structuralShare";
import { useWatchlistStatusNow } from "./watchlistStatusClock";
import { useCampaignHistoryClock } from "./campaignHistoryClock";
import { useChannelPointsBalanceClock } from "./channelPointsBalanceClock";
import { shownCampaignHolds, useCampaignHoldClock } from "./campaignHoldClock";
import { RotateCcw } from "lucide-react";
import type {
  AccountKeys,
  ActivityPage,
  ActivitySessionsPage,
  CategorySearchResult,
  CliCredentialBlob,
  DiagnosticsExport,
  ChannelSwitchResult,
  RewardCodeReveal,
  RewardLaneSelection,
  RuntimeMessage,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import type { FarmingSessionSummary } from "@lurkloot/shared/farmingSessions";
import type { ActivityHistoryRecord } from "@lurkloot/shared/events";
import type {
  CampaignMode,
  CategorySelection,
  DropCampaign,
  ExtensionSettings,
  LanguageOverride,
  Platform,
  RewardCodeRecord,
  PlatformSettings,
  TwitchExtensionProviderId,
  WatchSourceId,
} from "@lurkloot/shared/models";
import { secondChannelWatched } from "@lurkloot/shared/secondChannel";
import { DEFAULT_SETTINGS, mergeSettings, type SettingsPatch } from "@lurkloot/shared/settings";
import {
  buildSettingsExportPayload,
  parseSettingsImportPayload,
} from "@lurkloot/shared/settingsExport";
import {
  setWatchStreakKept,
  watchStreakChoiceFor,
  watchStreakRows,
} from "@lurkloot/shared/watchStreaks";
import { effectiveLocale, isRtlLocale, type MessageCatalog } from "@lurkloot/shared/i18n";
import { loadCatalog } from "@lurkloot/locales";
import { buildFailureReport } from "@lurkloot/shared/failureReport";
import {
  campaignModePatch,
  toggleExclusionPatch,
  togglePickPatch,
  type CampaignChoicePatch,
} from "@lurkloot/shared/campaignPicks";
import { signedInAccountOnly } from "@lurkloot/shared/platformState";
import { signedInRewardCodes } from "@lurkloot/shared/rewardCodes";
import {
  applySubscriptionMarks,
  isCodeReward,
  isRewardObtained,
  subscriptionMarkKey,
} from "@lurkloot/shared/rewards";
import {
  type SkippedRewardSettings,
  toggleSkippedRewardPatch,
  withoutCampaignSkipsPatch,
} from "@lurkloot/shared/skippedRewards";
import {
  completedCampaignOwner,
  isRemovedFromCompleted,
  removalsOf,
} from "@lurkloot/shared/campaignFilters";
import {
  settingsOf,
  showsSameAccounts,
  storedSettings,
  type StoredSettings,
  withSettingsEdit,
} from "./accountSettings";
import {
  I18nContext,
  PopupRuntimeContext,
  RewardLaneContext,
  type RewardLanePicker,
  rewardLaneKey,
  SignInActionContext,
  type SkippedRewardActions,
  SkippedRewardContext,
  SubscriptionMarkContext,
} from "./context";
import { type PendingRewardLane, settlePendingRewardLanes } from "./rewardLanes";
import { createTranslator, needsFallbackCatalog } from "./translator";
import { type PopupHostViewFrame, type PopupView, viewForHost, viewForPlatform } from "./shell";
import { DEFAULT_HOST_CAPABILITIES, HostCapabilitiesContext } from "./hostCapabilities";
import { GamesPanel } from "./games";
import { RewardCodesSection } from "./rewardCodes";
import {
  GITHUB_STAR_NUDGE_MIN_DAYS,
  GUIDE_URL,
  KOFI_NUDGE_MIN_DAYS,
  KOFI_URL,
  PLATFORM_INVENTORY_URLS,
  PLATFORMS,
  RATE_NUDGE_MIN_DAYS,
  SCREENSHOT_VARIANTS,
  SCREENSHOT_WATCHLIST_LIVE,
  SELECTED_PLATFORM_KEY,
} from "./constants";
import type {
  CampaignView,
  GameItem,
  PopupAdapter,
  PopupInitialState,
  ScreenshotVariant,
  TFunction,
} from "./types";
import { type OnboardingAudience, variantShowsPopup } from "./types";
import {
  campaignViewFromCampaign,
  showsSubscriptionChoice,
  reuseIfUnchanged,
  reuseUnchangedViews,
  channelViewFromSession,
  gameItemsFromCampaigns,
  campaignSection,
  campaignsWithHistory,
  pinCampaignAt,
  platformPins,
  queueRankRules,
  rankCampaigns,
  replacePlatformPins,
  unpinCampaign,
  streamerItemFromFallback,
  watchlistPointsView,
  withWatchlistPictures,
} from "./viewModels";
import { IconButton, cn, scrollIntoPanel } from "./primitives";
import { ActivityLog, diagnosticRowsInUse } from "./activity";
import { ActivityHostSummary } from "./activitySummary";
import {
  advanceActivityRequestScope,
  applyActivityMutationForRequest,
  applyActivityPageForRequest,
  beginActivityMutation,
  beginDiagnosticsExport,
  buildDiagnosticsExportFilename,
  createActivityMutationSequence,
  createActivityRequestScope,
  createActivityStream,
  createDiagnosticStream,
  createDiagnosticsExportRequest,
  holdActivityRows,
  isActivityRequestCurrent,
  isDiagnosticsExportCurrent,
  isLatestActivityMutation,
  type ActivityRequestScope,
  type ActivityStream,
} from "./activity.logic";
import {
  historyPage,
  readHistoryPage,
  startDiagnosticReader,
  useSettledSearch,
} from "./diagnosticReader";
import {
  installedForDays,
  KofiNudge,
  RateNudge,
  reviewStoreLink,
  shouldShowGithubStarNudge,
  shouldShowRateNudge,
} from "./rateNudge";
import { GithubStarNudge } from "./githubStarNudge";
import { popupNoticeSlot } from "./popupNoticeSlot";
import { UpdateNotice } from "./updateNotice";
import { QueuePanel } from "./queue";
import { blockTogglePatch, favouriteTogglePatch } from "./categoryActions";
import { CompletedPanel } from "./completed";
import { CriticalFailurePanel } from "./criticalFailure";
import { openHttpsLink } from "./links";
import { RunSwitch } from "./controls";
import { IdleWatchlistPanel } from "./idleWatchlist";
import { AccountProgressSlot } from "./accountProgress";
import { CombinedDropsPage } from "./combinedDrops";
import { canSwitchChannel } from "./channelSwitch";
import { CompactFrame, PopupLoadingShell } from "./compactFrame";
import type { FrameProps } from "./frame";
import { WindowLoading } from "./windowLoading";
import { type PopupWindowFrame, useWindowFrameLayout, WindowFrame } from "./windowFrame";
import { usePlatformSwitchPreference } from "./platformSwitchPreference";
import { automationPresentation, type AutomationPresentation } from "./automationStatus";
import { watchPauseWindowAt } from "@lurkloot/shared/watchPauseSchedule";
import { formatWatchPauseInstant } from "./watchPauseSettings";
import {
  changeTwitchExtensionEnabled,
  TwitchExtensionView,
  twitchExtensionProviderEntry,
} from "./twitchExtensions";
import { SettingsView } from "./settings";
import { TipsBanner } from "./tips";
import { ThemeProvider } from "./themes/appearance";
import { createDemoPopupAdapter } from "./demo";
import { OnboardingOverlay } from "./onboardingTour";
import { dismissesForGood, TOUR_STEPS, type TourAction, tourReducer } from "./onboardingTour.logic";

export function screenshotVariant(id: string | null | undefined): ScreenshotVariant {
  return SCREENSHOT_VARIANTS[id ?? "drops"] ?? SCREENSHOT_VARIANTS.drops;
}

function withoutKey(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (!set.has(key)) return set;
  const next = new Set(set);
  next.delete(key);
  return next;
}

function isPlatform(value: unknown): value is Platform {
  return value === "twitch" || value === "kick";
}

/** What the onboarding tour shows: the destination it points at, and the
 * overlay it draws over the frame, which itself stays inert underneath. */
export interface PopupTourFrame {
  view: PopupView;
  platform: Platform;
  settingsFocus?: string;
  overlay: React.ReactNode;
}

// One entry per platform, compared by identity.
type AccountVisits = Readonly<Record<Platform, { key?: string }>>;

type CombinedDropSection = "games" | "completed";
const isCombinedDropSection = (view: PopupView): view is CombinedDropSection =>
  view === "games" || view === "completed";

const NO_DIAGNOSTICS: ActivityHistoryRecord[] = [];

/** The popup. A host that can say whether onboarding is pending (only the
 * extension's toolbar popup) gets the onboarding tour on top of it; previews
 * and every other host get the frame alone, exactly as before.
 *
 * `themeRoot` is for a host that draws the popup as part of its own page: the
 * theme goes on that element, which must contain the popup and carry
 * `data-theme-root`, and never on the document. A preview has no themes unless
 * it passes one. */
export function Popup({
  adapter,
  initialState,
  windowFrame,
  themeRoot,
}: {
  adapter: PopupAdapter;
  initialState?: PopupInitialState;
  windowFrame?: PopupWindowFrame;
  themeRoot?: HTMLElement;
}): React.ReactElement {
  const frame = (
    <PopupFrame adapter={adapter} initialState={initialState} windowFrame={windowFrame} />
  );
  const preview = initialState?.preview;
  if (preview && !themeRoot) return frame;
  return (
    <ThemeProvider adapter={adapter} root={themeRoot} scalable={!themeRoot && !windowFrame}>
      {adapter.getPendingOnboarding && !preview ? (
        <OnboardingTourHost
          adapter={adapter}
          initialState={initialState}
          windowFrame={windowFrame}
        />
      ) : (
        frame
      )}
    </ThemeProvider>
  );
}

// Decides whether the tour shows, and swaps the frame for a demo one while it
// does. The tour frame talks only to its own demo adapter, so the tour never
// reads or writes the user's real state; the real frame mounts once it closes.
function OnboardingTourHost({
  adapter,
  initialState,
  windowFrame,
}: {
  adapter: PopupAdapter;
  initialState?: PopupInitialState;
  windowFrame?: PopupWindowFrame;
}): React.ReactElement {
  const [phase, dispatch] = useReducer(tourReducer, { kind: "loading" });
  const [audience, setAudience] = useState<OnboardingAudience>("new");
  // A returning user may already have picked a language; the tour speaks it.
  const [languageOverride, setLanguageOverride] = useState<LanguageOverride>("browser");
  // Asked once per popup: a later identity change must not re-arm a tour the
  // user has just dismissed while the dismissal is still being stored.
  const pendingAdapterRef = useRef(adapter);
  useEffect(() => {
    let cancelled = false;
    const answer = (pending: OnboardingAudience | null, override?: LanguageOverride) => {
      if (cancelled) return;
      if (pending) {
        setAudience(pending);
        setLanguageOverride(override ?? "browser");
      }
      dispatch(pending ? "arm" : "disarm");
    };
    const storedOverride = () =>
      Promise.resolve()
        .then(() => pendingAdapterRef.current.getOnboardingLanguage?.())
        .catch(() => undefined);
    Promise.resolve()
      .then(() => pendingAdapterRef.current.getPendingOnboarding!())
      .then(
        async (pending) => answer(pending, pending ? await storedOverride() : undefined),
        () => answer(null),
      );
    return () => {
      cancelled = true;
    };
  }, []);

  const onAction = useCallback(
    (action: TourAction) => {
      dispatch(action);
      if (!dismissesForGood(action)) return;
      // The tour closes whether or not the dismissal is stored.
      Promise.resolve()
        .then(() => adapter.dismissPendingOnboarding?.())
        .catch(() => undefined);
    },
    [adapter],
  );

  // A factory reset brings a fresh install's tour back, in the same popup.
  const wrappedAdapter = useMemo<PopupAdapter>(() => {
    const reset = adapter.resetExtension;
    if (!reset) return adapter;
    return {
      ...adapter,
      resetExtension: async () => {
        const snapshot = await reset.call(adapter);
        setAudience("new");
        setLanguageOverride("browser");
        dispatch("arm");
        return snapshot;
      },
    };
  }, [adapter]);

  // One demo adapter for the whole tour: a new one would re-run the frame's
  // snapshot load and send it back to Twitch mid-step.
  const tourAdapter = useMemo(
    () => createDemoPopupAdapter({ scenario: "tour", version: adapter.version }),
    [adapter.version],
  );

  // The loading shell, not the real frame: the real frame would flash the
  // user's data before a tour, and rendering nothing sizes the popup to zero.
  if (phase.kind === "loading")
    return (
      <FrameLoading
        windowFrame={windowFrame}
        dir="ltr"
        getMessage={(key) => adapter.getMessage(key)}
      />
    );
  if (phase.kind === "hidden") {
    return (
      <PopupFrame
        key="real"
        adapter={wrappedAdapter}
        initialState={initialState}
        windowFrame={windowFrame}
      />
    );
  }

  const step = phase.kind === "step" ? TOUR_STEPS[phase.index] : undefined;
  const locale = effectiveLocale(languageOverride, adapter.getUiLanguage());
  return (
    <PopupFrame
      key="tour"
      adapter={tourAdapter}
      initialState={{ preview: true, locale }}
      tour={{
        view: step?.view ?? "queue",
        platform: step?.platform ?? "twitch",
        ...(step?.settingsFocus ? { settingsFocus: step.settingsFocus } : {}),
        overlay: <OnboardingOverlay phase={phase} audience={audience} onAction={onAction} />,
      }}
    />
  );
}

// What a frame shows before there is anything to put in it.
function FrameLoading({
  windowFrame,
  dir,
  getMessage,
}: {
  windowFrame: PopupWindowFrame | undefined;
  dir: "ltr" | "rtl";
  getMessage(key: string): string;
}): React.ReactElement {
  return windowFrame ? (
    <WindowLoading dir={dir} turning={!windowFrame.covered}>
      {getMessage("windowLoading")}
    </WindowLoading>
  ) : (
    <PopupLoadingShell dir={dir}>{getMessage("loading")}</PopupLoadingShell>
  );
}

/** The popup's runtime and its views, whichever frame they are drawn in. The
 * frame itself is CompactFrame or WindowFrame: what differs between the two
 * belongs there, not here. */
export function PopupFrame({
  adapter,
  initialState,
  tour,
  windowFrame,
}: {
  adapter: PopupAdapter;
  initialState?: PopupInitialState;
  tour?: PopupTourFrame;
  windowFrame?: PopupWindowFrame;
}): React.ReactElement {
  const preview = initialState?.preview ?? false;
  const touring = Boolean(tour);
  const initialVariant = initialState?.variant ?? screenshotVariant("drops");
  // Live demo channels for any preview that opens on the watchlist, whether the
  // shot or a `view` override puts it there.
  const watchlistShot =
    preview
    && (initialState?.view
      ? initialState.view === "watchlist"
      : variantShowsPopup(initialVariant) && initialVariant.view === "watchlist");
  const [snapshot, setSnapshotState] = useState<RuntimeSnapshot | null>(null);
  // Every snapshot is structurally shared with the one on screen: an
  // unchanged poll keeps the same object and renders nothing, and a changed
  // one keeps the identity of every part that did not move, so the
  // identity-keyed derivations below are reused for it.
  const setSnapshot = useCallback(
    (
      update:
        | RuntimeSnapshot
        | null
        | ((current: RuntimeSnapshot | null) => RuntimeSnapshot | null),
    ) => {
      // While an earlier update waits in a transition, React runs the later
      // ones again on every render, from the same snapshot. They must give the
      // same object back: a new one each time re-runs the effects keyed on the
      // snapshot, which render again, without end. A drop in a sortable list is
      // such a transition, because the drag library runs `onDragEnd` in one.
      let last: { from: RuntimeSnapshot | null; to: RuntimeSnapshot | null } | undefined;
      setSnapshotState((current) => {
        if (!last || last.from !== current) {
          const next = typeof update === "function" ? update(current) : update;
          last = { from: current, to: current && next ? structuralShare(current, next) : next };
        }
        return last.to;
      });
    },
    [],
  );
  const [overrideCatalog, setOverrideCatalog] = useState<MessageCatalog | undefined>();
  const [fallbackCatalog, setFallbackCatalog] = useState<MessageCatalog | undefined>();
  const [pickedPlatform, setPlatform] = useState<Platform>(
    preview && variantShowsPopup(initialVariant) ? initialVariant.platform : "twitch",
  );
  // The account a host chose, where it chooses one. Its platform is then the one
  // on screen.
  const selection = windowFrame?.selection;
  const platform = selection?.platform ?? pickedPlatform;
  // The account whose answer came without its key: it could not answer, and the
  // snapshot says so.
  const [silentAccount, setSilentAccount] = useState<string>();
  const shownKey = snapshot?.accountKeys?.[platform];
  // The snapshot is not of the chosen account. Nothing of it may show as if it
  // were, so the view gives way to a loading line. That also ends everything the
  // view's own components held of the last account.
  const accountLoading =
    selection !== undefined
    && shownKey !== selection.key
    && !(shownKey === undefined && silentAccount === selection.key);
  // One destination at a time. Platform is the other axis and is independent of
  // it, so every view keeps working on either platform.
  const hostCapabilities = adapter.hostCapabilities ?? DEFAULT_HOST_CAPABILITIES;
  const [requestedView, setView] = useState<PopupView>(() => {
    if (preview && initialState?.view) return initialState.view;
    if (!preview || !variantShowsPopup(initialVariant)) return "queue";
    if (initialVariant.view === "settings") return "settings";
    return initialVariant.view === "watchlist" ? "watchlist" : "queue";
  });
  const { wide: wideWindow, combineDropViews } = useWindowFrameLayout(windowFrame);
  // A view the host cannot show (a Twitch Extension's, without that
  // capability) resolves to the Queue wherever it came from.
  const viewTheHostShows = viewForHost(requestedView, hostCapabilities);
  const view: PopupView =
    combineDropViews && isCombinedDropSection(viewTheHostShows) ? "queue" : viewTheHostShows;
  // The section of the combined drops page last asked for, and a count, so
  // asking again focuses it again.
  const [dropSectionFocus, setDropSectionFocus] = useState<{
    section: CombinedDropSection;
    generation: number;
  }>();
  // A window widened while Completed or Games is open moves to the combined
  // page at that section, so narrowing it again lands on the Queue.
  useEffect(() => {
    if (!combineDropViews || !isCombinedDropSection(requestedView)) return;
    const section = requestedView;
    setDropSectionFocus((current) => ({ section, generation: (current?.generation ?? 0) + 1 }));
    setView("queue");
  }, [combineDropViews, requestedView]);
  useEffect(() => {
    if (!dropSectionFocus) return;
    // Both sections are already on screen, each scrolling on its own, so
    // the one asked for takes focus instead of being scrolled to.
    document
      .querySelector<HTMLElement>(`[data-drops-section="${dropSectionFocus.section}"]`)
      ?.focus({ preventScroll: true });
  }, [dropSectionFocus]);
  // One of the host's own destinations, open over the current view. Choosing
  // any built-in view closes it.
  const hostViews = windowFrame?.hostViews ?? [];
  const platformSwitch = usePlatformSwitchPreference(
    adapter,
    Boolean(windowFrame?.accounts),
    preview,
  );
  const [hostViewId, setHostViewId] = useState<string | undefined>();
  const hostView = hostViews.find((entry) => entry.id === hostViewId);
  const [settingsOpenGeneration, setSettingsOpenGeneration] = useState(0);
  const [extensionPending, setExtensionPending] = useState(false);
  const activityOpen = view === "activity" && !hostView;
  const activityHistory = hostCapabilities.activityHistory;
  // Diagnostic logging is one of the extension's own preferences. A host
  // without them (the CLI app) keeps no diagnostic history, whatever the
  // merged settings default to, so its Activity view has no diagnostics stream.
  const diagnosticLogging =
    hostCapabilities.extensionPreferences && Boolean(snapshot?.settings.diagnosticLogging);
  const [activityStream, setActivityStream] = useState<ActivityStream>(createActivityStream);
  const [activitySessions, setActivitySessions] = useState<FarmingSessionSummary[]>([]);
  const [diagnosticStream, setDiagnosticStream] = useState<ActivityStream>(createDiagnosticStream);
  const [reportEvents, setReportEvents] = useState<ActivityHistoryRecord[]>([]);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [diagnosticSearchQuery, setDiagnosticSearchQuery] = useState("");
  const [loadingMoreActivity, setLoadingMoreActivity] = useState(false);
  const [clearActivityArmed, setClearActivityArmed] = useState(false);
  const [clearingActivity, setClearingActivity] = useState(false);
  const [clearActivityFailed, setClearActivityFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [noticeAnswered, setNoticeAnswered] = useState(false);
  const [pendingChangelogVersion, setPendingChangelogVersion] = useState<string>();
  const [pendingAutomation, setPendingAutomation] = useState<Partial<Record<Platform, boolean>>>(
    {},
  );
  // Lanes picked in the lane picker (#904), shown as equipped from the click
  // until the campaign shows them, and the tracks whose last pick failed.
  const [pendingRewardLanes, setPendingRewardLanes] = useState<
    Readonly<Record<string, PendingRewardLane>>
  >({});
  const [failedRewardLanes, setFailedRewardLanes] = useState<ReadonlySet<string>>(() => new Set());
  const rewardLaneRequests = useRef<{ next: number; latest: Record<string, number> }>({
    next: 0,
    latest: {},
  });
  // Request to jump to a campaign in the drops list (expand + scroll). The seq
  // counter lets repeated clicks on the same campaign re-trigger the effect.
  const [campaignFocus, setCampaignFocus] = useState<{ id: string; seq: number } | null>(null);
  // A settings group to scroll to when Settings opens, set only by a link into
  // Settings (the watch-source chip) so opening Settings from the rail starts
  // at the top as usual.
  const [settingsFocus, setSettingsFocus] = useState<string | undefined>(undefined);
  const settingsRef = useRef<StoredSettings | null>(null);
  // The settings storage last confirmed, and the edits still on their way to
  // it. The popup shows the first with the second replayed on top, so a save
  // that fails takes back only what it did not store. Each edit keeps the
  // platform it was made on, since by then another one may be on screen.
  const committedSettingsRef = useRef<StoredSettings | null>(null);
  const pendingSettingsEditsRef = useRef<
    { patch: SettingsPatch; platform: Platform; madeFor: AccountKeys | undefined }[]
  >([]);
  const settingsSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const snapshotRequestGenerationRef = useRef(0);
  // Follows every request for a snapshot, whatever it was sent for.
  const [snapshotPoll] = useState(() => createPollGuard(adapter.readsAlwaysEnd === true));
  // Orders the polls and the answers to actions. `shown` is the newest one on
  // screen, and a poll sent before it is dropped.
  const snapshotOrderRef = useRef({ sent: 0, shown: 0 });
  // The looks after an action, while the popup polls at all.
  const quickPollsRef = useRef<QuickPolls | undefined>(undefined);
  // The chosen account, for what comes back after another was chosen.
  const selectionRef = useRef(selection);
  // The account last shown of each platform. Showing another one makes a new
  // entry, also when one comes back, so a message that keeps the entries of when
  // it was sent can tell whether its answer is still about the same account. A look
  // at the other platform makes none.
  const accountVisitsRef = useRef<AccountVisits>({
    twitch: {},
    kick: {},
    ...(selection ? { [selection.platform]: { key: selection.key } } : {}),
  });
  // The settings held here are older than this visit to the account.
  const settingsOutdatedRef = useRef(false);
  const activityRequestScopeRef = useRef(createActivityRequestScope(platform));
  const diagnosticsExportRequestRef = useRef(createDiagnosticsExportRequest(platform));
  const activityMutationSequenceRef = useRef(createActivityMutationSequence());
  const diagnosticMutationSequenceRef = useRef(createActivityMutationSequence());
  const activityClearInFlightRef = useRef(false);
  const activityClearSequenceRef = useRef(0);
  const [activityRequestGeneration, setActivityRequestGeneration] = useState(0);
  const typedDiagnosticSearch = diagnosticSearchQuery.trim();
  const trimmedDiagnosticSearchQuery = useSettledSearch(typedDiagnosticSearch);
  // The last list of diagnostics whose first page is complete.
  const [completeDiagnostics, setCompleteDiagnostics] = useState<ActivityRequestScope>();
  const loadingMoreActivityRef = useRef(loadingMoreActivity);
  loadingMoreActivityRef.current = loadingMoreActivity;
  const diagnosticsUnfinished =
    showDiagnostics
    && !preview
    && (!completeDiagnostics
      || !isActivityRequestCurrent(completeDiagnostics, {
        generation: activityRequestGeneration,
        platform,
        query: typedDiagnosticSearch,
      })
      || (loadingMoreActivity && typedDiagnosticSearch !== ""));
  const languageOverride =
    initialState?.locale
    ?? snapshot?.settings.languageOverride
    ?? DEFAULT_SETTINGS.languageOverride;
  const locale = effectiveLocale(languageOverride, adapter.getUiLanguage());
  const dir: "ltr" | "rtl" = isRtlLocale(locale) ? "rtl" : "ltr";
  // Stable across renders, and so are the two context values below: every
  // component reading them re-renders when they change identity, which made
  // each five-second poll re-render every card and every translated string.
  const t: TFunction = useMemo(
    () =>
      createTranslator({
        languageOverride,
        overrideCatalog,
        fallbackCatalog,
        getMessage: (key, substitutions) => adapter.getMessage(key, substitutions),
      }),
    [languageOverride, overrideCatalog, fallbackCatalog, adapter],
  );
  const i18nValue = useMemo(() => ({ t, dir, locale }), [t, dir, locale]);
  const runtimeValue = useMemo(() => ({ adapter, preview }), [adapter, preview]);

  function invalidateActivityRequests(
    nextPlatform: Platform = activityRequestScopeRef.current.platform,
    nextQuery: string = activityRequestScopeRef.current.query,
  ): ActivityRequestScope {
    const nextScope = advanceActivityRequestScope(
      activityRequestScopeRef.current,
      nextPlatform,
      nextQuery,
    );
    activityRequestScopeRef.current = nextScope;
    setActivityRequestGeneration(nextScope.generation);
    setLoadingMoreActivity(false);
    return nextScope;
  }

  const fallbackCatalogNeeded = needsFallbackCatalog(
    languageOverride,
    adapter.getMessageFallsBackToEnglish,
  );
  useEffect(() => {
    if (!fallbackCatalogNeeded) return;
    let cancelled = false;
    void loadCatalog("en").then((catalog) => {
      if (!cancelled) setFallbackCatalog(catalog);
    });
    return () => {
      cancelled = true;
    };
  }, [adapter, fallbackCatalogNeeded]);

  useEffect(() => {
    let cancelled = false;
    if (languageOverride === "browser") {
      setOverrideCatalog(undefined);
      return () => {
        cancelled = true;
      };
    }
    void loadCatalog(languageOverride).then((catalog) => {
      if (!cancelled) setOverrideCatalog(catalog);
    });
    return () => {
      cancelled = true;
    };
  }, [adapter, languageOverride]);

  // Takes `committed` as what storage holds and returns what the popup shows:
  // it with every edit still saving replayed on top.
  function adoptCommittedSettings(committed: StoredSettings): StoredSettings {
    committedSettingsRef.current = committed;
    const stored = pendingSettingsEditsRef.current.reduce(
      (current, edit) => withSettingsEdit(current, edit.patch, edit.platform, edit.madeFor),
      committed,
    );
    settingsRef.current = stored;
    return stored;
  }

  function mergedSettingsOf(nextSnapshot: RuntimeSnapshot): StoredSettings {
    return { ...storedSettings(nextSnapshot), settings: mergeSettings(nextSnapshot.settings) };
  }

  function snapshotWithMergedSettings(nextSnapshot: RuntimeSnapshot): RuntimeSnapshot {
    return { ...nextSnapshot, ...adoptCommittedSettings(mergedSettingsOf(nextSnapshot)) };
  }

  // Keeps the settings held here, which may be ahead of what storage has. Those
  // of an account that is gone are not kept: an edit of them would be one of the
  // new account's.
  function snapshotPreservingLocalSettings(
    nextSnapshot: RuntimeSnapshot,
    local = settingsRef.current,
  ): RuntimeSnapshot {
    if (!local || !showsSameAccounts(local, nextSnapshot))
      return snapshotWithMergedSettings(nextSnapshot);
    return { ...nextSnapshot, ...local };
  }

  // The platform shows this account from now on. It can differ from the last one
  // shown there also after a look at the other platform, when that one was removed
  // meanwhile. What was pressed for it is not shown as if it were this one's, and
  // its late answer is told apart by the new visit.
  function startAccountVisit(metPlatform: Platform, key: string): void {
    const last = accountVisitsRef.current[metPlatform].key;
    if (last === key) return;
    accountVisitsRef.current = { ...accountVisitsRef.current, [metPlatform]: { key } };
    // Nothing was pressed for a platform not shown before.
    if (last === undefined) return;
    setRefreshing(false);
    if (metPlatform === "twitch") setExtensionPending(false);
    setPendingAutomation(({ [metPlatform]: _left, ...rest }) => rest);
    setPendingRewardLanes((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([, pick]) => pick.platform !== metPlatform),
      ),
    );
    setFailedRewardLanes(new Set<string>());
  }

  // Whether an answer is about the account on screen now. `visits` are those of when
  // the message was sent. An answer without the account's key says nothing about
  // whose it is, so it counts only when no other account came since.
  function isForShownAccount(answer: RuntimeSnapshot, visits: AccountVisits): boolean {
    const shown = selectionRef.current;
    if (!shown) return true;
    const key = answer.accountKeys?.[shown.platform];
    if (key !== undefined) return key === shown.key;
    if (visits[shown.platform] !== accountVisitsRef.current[shown.platform]) return false;
    setSilentAccount(shown.key);
    return true;
  }

  // Shows the answer to a change, or leaves it when it is not about the account
  // on screen now: that one was asked for a snapshot when it came there.
  function showAnswer(answer: RuntimeSnapshot, visits: AccountVisits): void {
    if (isForShownAccount(answer, visits)) setSnapshot(snapshotWithMergedSettings(answer));
  }

  // Asks for a snapshot and shows it, unless something newer came meanwhile. A
  // failed one keeps the last good snapshot; the next poll retries.
  function pollSnapshot(): void {
    const generation = snapshotRequestGenerationRef.current;
    const visits = accountVisitsRef.current;
    const order = snapshotOrderRef.current;
    const sent = ++order.sent;
    void snapshotPoll.follow(adapter.send<RuntimeSnapshot>({ type: "getSnapshot" })).then(
      (nextSnapshot) => {
        if (generation !== snapshotRequestGenerationRef.current) return;
        if (sent < order.shown) return;
        if (!isForShownAccount(nextSnapshot, visits)) return;
        order.shown = sent;
        if (settingsOutdatedRef.current) {
          // An account that cannot answer shows what it had before, and that is
          // what is outdated.
          const shown = selectionRef.current;
          settingsOutdatedRef.current =
            shown !== undefined
            && nextSnapshot.state.authHealth[shown.platform].status === "unavailable";
          setSnapshot(snapshotWithMergedSettings(nextSnapshot));
          return;
        }
        // Keep the locally-held settings rather than the refreshed ones so an
        // in-flight edit is never clobbered mid-typing. The tradeoff: a setting
        // changed by the background (e.g. startup auto-pausing `running`) is not
        // reflected until the popup is reopened.
        setSnapshot((current) => {
          if (!current) return snapshotPreservingLocalSettings(nextSnapshot);
          const local = storedSettings(current);
          settingsRef.current = local;
          return snapshotPreservingLocalSettings(nextSnapshot, local);
        });
      },
      () => undefined,
    );
  }

  // Sends what the user asked for. Where the engine has the result only after the
  // answer, or long before it (`engineWorkOf`), the popup looks for it between its
  // polls. Not when another account came on screen meanwhile.
  async function sendAction<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T> {
    const visits = accountVisitsRef.current;
    const work = engineWorkOf(message);
    const endLooks = work === "until" ? quickPollsRef.current?.start() : undefined;
    const answer = await (shown ? adapter.send<T>(message, shown) : adapter.send<T>(message));
    if (visits !== accountVisitsRef.current) return answer;
    // A poll sent before this answer may lack what it says.
    snapshotOrderRef.current.shown = ++snapshotOrderRef.current.sent;
    endLooks?.();
    if (work === "after") quickPollsRef.current?.start();
    return answer;
  }

  // Sends a message that changes something, for the accounts on screen. Where
  // the host names them, one may be gone by now, and the change fails; what there
  // is instead shows at once.
  async function sendChange<T>(message: RuntimeMessage): Promise<T> {
    const shown = snapshot?.accountKeys;
    if (!shown) return sendAction<T>(message);
    try {
      return await sendAction<T>(message, shown);
    } catch (error) {
      pollSnapshot();
      throw error;
    }
  }

  // Sends a message that reads an account's history. Where the host chooses the
  // account, that of the one on screen: the answer shows under its name.
  function sendRead<T>(message: RuntimeMessage): Promise<T> {
    const shown = selectionRef.current;
    return shown
      ? adapter.send<T>(message, { [shown.platform]: shown.key })
      : adapter.send<T>(message);
  }

  // The host chose another account. Nothing held of the last one is true of it,
  // and what was asked of the last one must not land on it. Edits still saving
  // stay queued for the account they were made for.
  //
  // The other platform's account, when the snapshot already has it, is the change
  // of platform every host has. Only what is on screen of the last one ends, a
  // Clear among it.
  useLayoutEffect(() => {
    const previous = selectionRef.current;
    selectionRef.current = selection;
    if (previous?.key === selection?.key) return;
    const nextPlatform = selection?.platform ?? previous!.platform;
    if (selection) startAccountVisit(nextPlatform, selection.key);
    setPlatform(nextPlatform);
    invalidateActivityRequests(nextPlatform, "");
    diagnosticsExportRequestRef.current = beginDiagnosticsExport(
      diagnosticsExportRequestRef.current,
      nextPlatform,
    );
    activityClearInFlightRef.current = false;
    setClearActivityArmed(false);
    setClearActivityFailed(false);
    setClearingActivity(false);
    setDiagnosticSearchQuery("");
    setReportEvents([]);
    setCampaignFocus(null);
    setView((current: PopupView) => viewForPlatform(current, nextPlatform));
    if (selection && !accountLoading) return;

    snapshotRequestGenerationRef.current += 1;
    quickPollsRef.current?.stop();
    settingsOutdatedRef.current = true;
    setActivityStream(createActivityStream());
    setActivitySessions([]);
    setDiagnosticStream(createDiagnosticStream());
    setShowDiagnostics(false);
    setSettingsFocus(undefined);
    const known = adapter.knownSnapshot?.();
    if (known) {
      setSnapshot(snapshotWithMergedSettings(known));
    } else {
      committedSettingsRef.current = null;
      settingsRef.current = null;
      setSnapshot(null);
    }
    pollSnapshot();
  }, [selection?.key]);

  const previewPlatform = variantShowsPopup(initialVariant) ? initialVariant.platform : "twitch";

  useEffect(() => {
    const visits = accountVisitsRef.current;
    void Promise.all([
      snapshotPoll.follow(adapter.send<RuntimeSnapshot>({ type: "getSnapshot" })),
      preview
        ? Promise.resolve({ [SELECTED_PLATFORM_KEY]: previewPlatform })
        : adapter.getStorage(SELECTED_PLATFORM_KEY),
    ]).then(([nextSnapshot, stored]) => {
      const savedPlatform = stored[SELECTED_PLATFORM_KEY];
      if (isPlatform(savedPlatform)) setPlatform(savedPlatform);
      showAnswer(nextSnapshot, visits);
    });
  }, [adapter, previewPlatform, preview]);

  useEffect(() => {
    if (!watchlistShot || !snapshot) return;
    scrollIntoPanel(document.getElementById("idle-watchlist"));
  }, [snapshot, watchlistShot]);

  useEffect(() => {
    if (preview || !adapter.getPendingChangelogVersion) return;
    void adapter.getPendingChangelogVersion().then(setPendingChangelogVersion);
  }, [adapter, preview]);

  useEffect(() => {
    // The tour's demo answers getActivity, so its Activity step has events.
    if (!activityOpen || !activityHistory || (preview && !touring) || clearingActivity) return;
    let cancelled = false;
    const requestScope = activityRequestScopeRef.current;
    // Of this scope alone: another account or a cleared history starts anew.
    const eventsPoll = createPollGuard(adapter.readsAlwaysEnd === true);
    const sessionsPoll = createPollGuard(adapter.readsAlwaysEnd === true);
    const refreshEvents = () => {
      const refreshRequest = beginActivityMutation(activityMutationSequenceRef.current);
      void eventsPoll
        .follow(
          sendRead<ActivityPage>({
            type: "getActivity",
            platform: requestScope.platform,
            category: "activity",
            limit: 80,
          }),
        )
        .then((page) => {
          if (!cancelled) {
            setActivityStream((current) =>
              applyActivityMutationForRequest(
                current,
                page,
                "refresh",
                requestScope,
                activityRequestScopeRef.current,
                activityMutationSequenceRef.current,
                refreshRequest,
              ),
            );
          }
        })
        .catch(() => undefined);
    };
    // The session summaries the Activity view groups its rows under.
    const refreshSessions = () => {
      void sessionsPoll
        .follow(
          sendRead<ActivitySessionsPage>({
            type: "getActivitySessions",
            platform: requestScope.platform,
          }),
        )
        .then((page) => {
          if (!cancelled && isActivityRequestCurrent(requestScope, activityRequestScopeRef.current))
            setActivitySessions((current) => structuralShareById(current, page?.sessions ?? []));
        })
        .catch(() => undefined);
    };
    const refresh = () => {
      if (
        activityClearInFlightRef.current
        || !isActivityRequestCurrent(requestScope, activityRequestScopeRef.current)
      )
        return;
      if (!eventsPoll.waiting()) refreshEvents();
      if (!sessionsPoll.waiting()) refreshSessions();
    };
    refresh();
    const stopPolling = pollWhileVisible(refresh);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [
    activityHistory,
    activityOpen,
    activityRequestGeneration,
    adapter,
    clearingActivity,
    preview,
    touring,
  ]);

  useEffect(() => {
    if (
      activityRequestScopeRef.current.platform !== platform
      || activityRequestScopeRef.current.query
    ) {
      invalidateActivityRequests(platform, "");
    }
    setActivityStream(createActivityStream());
    setActivitySessions([]);
    setDiagnosticStream(createDiagnosticStream());
    setDiagnosticSearchQuery("");
    setShowDiagnostics(false);
    setClearActivityArmed(false);
    setClearActivityFailed(false);
  }, [platform]);

  // Before paint, so that no frame has the rows of one search under another.
  useLayoutEffect(() => {
    if (activityRequestScopeRef.current.query === trimmedDiagnosticSearchQuery) return;
    invalidateActivityRequests(platform, trimmedDiagnosticSearchQuery);
    setDiagnosticStream(createDiagnosticStream());
  }, [platform, trimmedDiagnosticSearchQuery]);

  useEffect(() => {
    if (!diagnosticLogging) handleShowDiagnosticsChange(false);
  }, [diagnosticLogging]);

  // The failure report needs recent activity, but the Activity view's stream is
  // only populated once the user opens that tab — and the panel lives on the
  // drops tab, so the report would otherwise be emptiest for exactly the user who
  // is about to file an issue. Fetch a page of our own while the panel is up.
  const criticalFailureFlagged = snapshot?.state.criticalHealth?.[platform]?.status === "flagged";
  useEffect(() => {
    // A host without a history has nothing to fetch; the report goes without.
    if (!criticalFailureFlagged || preview || !activityHistory) return undefined;
    let cancelled = false;
    void sendRead<ActivityPage>({
      type: "getActivity",
      platform,
      category: "activity",
      limit: 40,
    })
      .then((page) => {
        if (!cancelled) setReportEvents(page.events);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activityHistory, adapter, platform, selection?.key, preview, criticalFailureFlagged]);

  useEffect(() => {
    if (
      !activityOpen
      || !activityHistory
      || preview
      || clearingActivity
      || !showDiagnostics
      || !diagnosticLogging
    )
      return undefined;
    const requestScope = activityRequestScopeRef.current;
    return startDiagnosticReader({
      read: (part) =>
        sendRead<ActivityPage>({
          type: "getActivity",
          platform: requestScope.platform,
          category: "diagnostic",
          query: requestScope.query || undefined,
          ...part,
        }),
      show: (page, kind) =>
        setDiagnosticStream((current) =>
          applyActivityPageForRequest(
            current,
            page,
            kind,
            requestScope,
            activityRequestScopeRef.current,
            diagnosticRowsInUse,
          ),
        ),
      onComplete: () => setCompleteDiagnostics(requestScope),
      isPaused: () => activityClearInFlightRef.current || loadingMoreActivityRef.current,
    });
  }, [
    activityHistory,
    activityOpen,
    activityRequestGeneration,
    adapter,
    clearingActivity,
    preview,
    showDiagnostics,
    diagnosticLogging,
  ]);

  function loadMoreActivity(): void {
    if (activityClearInFlightRef.current || clearingActivity || loadingMoreActivity) return;
    const requestScope = activityRequestScopeRef.current;
    const requests: Promise<unknown>[] = [];
    // Only the visible view pages: the toggle switches between the streams
    // instead of merging them, so paging the hidden one just burns requests.
    if (!showDiagnostics && activityStream.nextCursor) {
      const cursor = activityStream.nextCursor;
      const pageRequest = beginActivityMutation(activityMutationSequenceRef.current);
      requests.push(
        sendRead<ActivityPage>({
          type: "getActivity",
          platform: requestScope.platform,
          category: "activity",
          cursor,
          limit: 80,
        }).then((page) => {
          setActivityStream((current) =>
            applyActivityMutationForRequest(
              current,
              page,
              "page",
              requestScope,
              activityRequestScopeRef.current,
              activityMutationSequenceRef.current,
              pageRequest,
            ),
          );
        }),
      );
    }
    if (showDiagnostics && diagnosticLogging && diagnosticStream.nextCursor) {
      const cursor = diagnosticStream.nextCursor;
      const pageRequest = beginActivityMutation(diagnosticMutationSequenceRef.current);
      setDiagnosticStream(holdActivityRows);
      requests.push(
        readHistoryPage(
          (part) =>
            sendRead<ActivityPage>({
              type: "getActivity",
              platform: requestScope.platform,
              category: "diagnostic",
              query: requestScope.query || undefined,
              ...part,
            }),
          (page) =>
            setDiagnosticStream((current) =>
              applyActivityPageForRequest(
                current,
                page,
                "page",
                requestScope,
                activityRequestScopeRef.current,
              ),
            ),
          () =>
            isActivityRequestCurrent(requestScope, activityRequestScopeRef.current)
            && isLatestActivityMutation(diagnosticMutationSequenceRef.current, pageRequest),
          historyPage(cursor),
        ),
      );
    }
    if (requests.length === 0) return;
    setLoadingMoreActivity(true);
    void Promise.allSettled(requests).finally(() => {
      if (isActivityRequestCurrent(requestScope, activityRequestScopeRef.current))
        setLoadingMoreActivity(false);
    });
  }

  function clearActivityHistory(): void {
    if (activityClearInFlightRef.current) return;
    if (!clearActivityArmed) {
      setClearActivityArmed(true);
      setClearActivityFailed(false);
      return;
    }
    activityClearInFlightRef.current = true;
    invalidateActivityRequests();
    setClearingActivity(true);
    setClearActivityFailed(false);
    // It may end with another account on screen, or after a later one was started
    // there or here. Neither is its own to end.
    const sequence = ++activityClearSequenceRef.current;
    const key = selection?.key;
    const isCurrent = () =>
      sequence === activityClearSequenceRef.current && key === selectionRef.current?.key;
    void sendChange<void>({
      type: "clearActivity",
      ...(selection ? { platform: selection.platform } : {}),
    })
      .then(() => {
        if (!isCurrent()) return;
        activityClearInFlightRef.current = false;
        invalidateActivityRequests();
        setActivityStream(createActivityStream());
        setActivitySessions([]);
        setDiagnosticStream(createDiagnosticStream());
        setDiagnosticSearchQuery("");
        invalidateActivityRequests(platform, "");
        setClearActivityArmed(false);
        setClearingActivity(false);
      })
      .catch(() => {
        if (!isCurrent()) return;
        activityClearInFlightRef.current = false;
        setClearActivityArmed(false);
        setClearActivityFailed(true);
        setClearingActivity(false);
      });
  }

  function answerNudge(patch: SettingsPatch): void {
    setNoticeAnswered(true);
    void updateSettings(patch);
  }

  function dismissUpdateNotice(): void {
    setNoticeAnswered(true);
    setPendingChangelogVersion(undefined);
    void adapter.dismissPendingChangelogVersion?.();
  }

  // Keep the snapshot (and its Activity log) live while the popup is open, so
  // background scheduler ticks are reflected without needing a manual refresh.
  useEffect(() => {
    if (preview) return;
    const stopPolling = pollWhileVisible(() => {
      if (!snapshotPoll.waiting()) pollSnapshot();
    });
    // The looks after an action are extra, so one is left out while the last
    // request is awaited or nobody sees the popup.
    const quickPolls = createQuickPolls(() => {
      if (!snapshotPoll.pending() && !isPageHidden()) pollSnapshot();
    });
    quickPollsRef.current = quickPolls;
    return () => {
      stopPolling();
      quickPolls.stop();
      quickPollsRef.current = undefined;
    };
  }, [adapter, preview]);

  function selectPlatform(nextPlatform: Platform): void {
    if (selection) {
      windowFrame?.onPlatformChange?.(nextPlatform);
      return;
    }
    if (nextPlatform !== activityRequestScopeRef.current.platform) {
      invalidateActivityRequests(nextPlatform, "");
      diagnosticsExportRequestRef.current = beginDiagnosticsExport(
        diagnosticsExportRequestRef.current,
        nextPlatform,
      );
    }
    setDiagnosticSearchQuery("");
    setPlatform(nextPlatform);
    // Extensions are Twitch-only: switching to Kick while standing in that view
    // would leave the rail pointing at a destination it no longer lists.
    setView((current: PopupView) => viewForPlatform(current, nextPlatform));
    if (!preview)
      void adapter.setStorage({ [SELECTED_PLATFORM_KEY]: nextPlatform }).catch(() => {});
  }

  // The tour drives the frame: platform first, since switching platform can
  // move the view, then the view. It waits for the snapshot, whose load sets
  // the stored platform and would otherwise undo the tour's.
  const snapshotLoaded = snapshot !== null;
  useEffect(() => {
    if (!tour || !snapshotLoaded) return;
    if (tour.platform !== platform) selectPlatform(tour.platform);
    changeView(tour.view, tour.settingsFocus);
  }, [tour?.platform, tour?.view, tour?.settingsFocus, snapshotLoaded]);

  // Every rail destination goes through here so leaving Activity always settles
  // its in-flight requests, and entering Settings always rearms the one-shot
  // export confirmation.
  function changeView(requested: PopupView, focusGroupId?: string): void {
    let nextView = requested;
    if (combineDropViews && isCombinedDropSection(requested)) {
      nextView = "queue";
      const section = requested;
      setDropSectionFocus((current) => ({
        section,
        generation: (current?.generation ?? 0) + 1,
      }));
    }
    setSettingsFocus(nextView === "settings" ? focusGroupId : undefined);
    const leavingHostView = hostView !== undefined;
    setHostViewId(undefined);
    if (nextView === view) {
      if (leavingHostView && nextView === "settings")
        setSettingsOpenGeneration((current) => current + 1);
      return;
    }
    if (activityOpen) closeActivityView();
    if (nextView === "settings") setSettingsOpenGeneration((current) => current + 1);
    setView(nextView);
  }

  function openHostView(id: string): void {
    if (activityOpen) closeActivityView();
    setSettingsFocus(undefined);
    setHostViewId(id);
  }

  // The status line's Sign in action, on a host that signs in itself.
  const signInView = windowFrame?.signInView;
  // Called through a ref, like the subscription mark below, so the context
  // value keeps one identity across the five-second poll.
  const openHostViewRef = useRef(openHostView);
  openHostViewRef.current = openHostView;
  const signInAvailable = Boolean(signInView && hostViews.some((entry) => entry.id === signInView));
  const signInAction = useMemo(
    () => (signInAvailable && signInView ? () => openHostViewRef.current(signInView) : null),
    [signInAvailable, signInView],
  );

  function closeActivityView(): void {
    if (activityOpen) {
      invalidateActivityRequests(platform, "");
      diagnosticsExportRequestRef.current = beginDiagnosticsExport(
        diagnosticsExportRequestRef.current,
        platform,
      );
    }
    setClearActivityArmed(false);
    setClearActivityFailed(false);
    setDiagnosticSearchQuery("");
    setDiagnosticStream(createDiagnosticStream());
  }

  function handleShowDiagnosticsChange(nextShowDiagnostics: boolean): void {
    if (showDiagnostics && !nextShowDiagnostics) {
      invalidateActivityRequests(platform, "");
      diagnosticsExportRequestRef.current = beginDiagnosticsExport(
        diagnosticsExportRequestRef.current,
        platform,
      );
      setDiagnosticSearchQuery("");
      setDiagnosticStream(createDiagnosticStream());
    }
    setShowDiagnostics(nextShowDiagnostics);
  }

  async function exportDiagnosticsLog(): Promise<number | undefined> {
    const downloadFile = adapter.downloadFile;
    if (!downloadFile) return undefined;
    const request = beginDiagnosticsExport(diagnosticsExportRequestRef.current, platform);
    diagnosticsExportRequestRef.current = request;
    const exportedAt = new Date();
    const result = await sendRead<DiagnosticsExport>({
      type: "exportDiagnostics",
      platform: request.platform,
    });
    if (!isDiagnosticsExportCurrent(request, diagnosticsExportRequestRef.current)) return undefined;
    const { events, report } = buildDiagnosticsExport({
      events: result.events,
      platform: request.platform,
      coverage: "full",
      version: adapter.version,
      environment: {
        label: "browser",
        value: typeof navigator === "undefined" ? "unknown" : navigator.userAgent,
      },
      locale,
      at: exportedAt.toISOString(),
      snapshot: snapshot && {
        ...snapshot,
        settings: settingsOf(snapshot, request.platform),
      },
    });
    downloadFile(
      buildDiagnosticsExportFilename(request.platform, exportedAt),
      report,
      "text/plain",
    );
    return events.length;
  }

  // The provider views drive the same handler the settings list does, with a
  // pending flag so their toggle cannot be double-fired while the permission
  // prompt and the tick are in flight.
  async function changeExtensionEnabled(
    provider: TwitchExtensionProviderId,
    enabled: boolean,
  ): Promise<boolean | void> {
    if (extensionPending) return;
    const visits = accountVisitsRef.current;
    setExtensionPending(true);
    try {
      return await setExtensionEnabled(provider, enabled);
    } finally {
      if (visits.twitch === accountVisitsRef.current.twitch) setExtensionPending(false);
    }
  }

  async function setExtensionEnabled(
    provider: TwitchExtensionProviderId,
    enabled: boolean,
  ): Promise<boolean> {
    const visits = accountVisitsRef.current;
    const result = await changeTwitchExtensionEnabled(
      { ...adapter, send: sendChange },
      provider,
      enabled,
    );
    if (enabled && !result) return false;
    const changed = visits.twitch !== accountVisitsRef.current.twitch;
    if (changed && !committedSettingsRef.current) return result;
    // The background has committed the setting; show it now. The follow-up
    // tick can take tens of seconds, and the poll never refreshes settings, so
    // waiting on it would leave the switch greyed out on its old position.
    const nextSettings = adoptCommittedSettings(
      withSettingsEdit(
        committedSettingsRef.current ?? storedSettings(snapshot!),
        { twitchExtensions: { [provider]: { enabled: result } } } as SettingsPatch,
        "twitch",
        snapshot!.accountKeys,
      ),
    );
    setSnapshot((current) => (current ? { ...current, ...nextSettings } : current));
    // A look still under way may not show the toggle yet, and its settings would be
    // taken as they are.
    if (settingsOutdatedRef.current) {
      snapshotRequestGenerationRef.current += 1;
      pollSnapshot();
    }
    // The check would run on the account that came since, not on this one.
    if (changed) return result;
    const generation = snapshotRequestGenerationRef.current;
    void sendAction<RuntimeSnapshot>({ type: "tickNow" }).then(
      (next) => {
        if (generation !== snapshotRequestGenerationRef.current) return;
        if (!isForShownAccount(next, visits)) return;
        setSnapshot(snapshotPreservingLocalSettings(next));
      },
      () => undefined,
    );
    return result;
  }

  // Where accounts have their own settings, the edit is for the account on
  // screen now, whichever is there when the queued save runs. If it is gone by
  // then, the host refuses the save.
  async function updateSettings(
    patch: SettingsPatch,
    options?: { tickAfterSave?: boolean; tickAfterSavePlatforms?: Platform[] },
  ): Promise<void> {
    if (!snapshot) return;
    const settingsPatch = patch;
    const madeFor = snapshot.accountKeys;
    const edit = { patch: settingsPatch, platform, madeFor };
    const shown = settingsRef.current ?? storedSettings(snapshot);
    const perAccount = shown.accountSettings !== undefined;
    committedSettingsRef.current ??= shown;
    pendingSettingsEditsRef.current = [...pendingSettingsEditsRef.current, edit];
    const nextSettings = withSettingsEdit(shown, settingsPatch, platform, madeFor);
    settingsRef.current = nextSettings;
    setSnapshot((current) => (current ? { ...current, ...nextSettings } : current));
    const save = settingsSaveQueue.current
      .catch(() => undefined)
      .then(async () => {
        let saved: RuntimeSnapshot | undefined;
        let failure: { error: unknown } | undefined;
        const visits = accountVisitsRef.current;
        try {
          const message: RuntimeMessage = {
            type: "saveSettings",
            settingsPatch,
            tickAfterSave: options?.tickAfterSave,
            tickAfterSavePlatforms: options?.tickAfterSavePlatforms,
            ...(perAccount ? { accountPlatform: platform } : {}),
          };
          saved = await sendAction<RuntimeSnapshot>(message, madeFor);
        } catch (error) {
          failure = { error };
          // A failed save may still have stored the edit: the background saves
          // before it reschedules its jobs, and that can throw. Read back what
          // storage holds instead of guessing; if that fails too, the edit is
          // taken as not stored.
          saved = await snapshotPoll
            .follow(adapter.send<RuntimeSnapshot>({ type: "getSnapshot" }))
            .catch(() => undefined);
        }
        pendingSettingsEditsRef.current = pendingSettingsEditsRef.current.filter(
          (pending) => pending !== edit,
        );
        if (saved && !isForShownAccount(saved, visits)) {
          // Another account came on screen. Only what this edit changed for
          // every account is true of it, which `withSettingsEdit` sees to.
          saved = undefined;
          if (!failure && committedSettingsRef.current)
            committedSettingsRef.current = withSettingsEdit(
              committedSettingsRef.current,
              settingsPatch,
              edit.platform,
              madeFor,
            );
        }
        const committed = saved ? mergedSettingsOf(saved) : committedSettingsRef.current;
        if (!committed) {
          // There is nothing on screen to bring up to date.
          if (failure) throw failure.error;
          return;
        }
        const stored = adoptCommittedSettings(committed);
        setSnapshot((current) =>
          saved ? { ...saved, ...stored } : current ? { ...current, ...stored } : current,
        );
        if (failure) throw failure.error;
      });
    settingsSaveQueue.current = save;
    await save;
  }

  // Addressed by platform rather than "the selected one": each platform tab now
  // carries its own switch, so either can be toggled without selecting it first.
  async function setAutomation(pendingPlatform: Platform, enabled: boolean): Promise<void> {
    if (!snapshot || pendingAutomation[pendingPlatform] != null) return;
    const visits = accountVisitsRef.current;
    setPendingAutomation((current) => ({ ...current, [pendingPlatform]: enabled }));
    try {
      showAnswer(
        await sendChange<RuntimeSnapshot>({
          type: "setAutomation",
          platform: pendingPlatform,
          enabled,
        }),
        visits,
      );
    } catch (error) {
      console.error("Failed to update automation", error);
    } finally {
      if (visits[pendingPlatform] === accountVisitsRef.current[pendingPlatform])
        setPendingAutomation((current) => {
          const { [pendingPlatform]: _completed, ...rest } = current;
          return rest;
        });
    }
  }

  // Moves the drop to another channel. The strip shows the answer; a poll shows
  // the channel it went to.
  async function switchChannel(channel: string): Promise<ChannelSwitchResult | undefined> {
    try {
      return await sendChange<ChannelSwitchResult>({ type: "switchChannel", platform, channel });
    } finally {
      pollSnapshot();
    }
  }

  // Undoes the pause caused by manually closing the managed watch tab. Keeps
  // the user's enabled/running settings untouched — only the pause is cleared.
  async function resumeAfterManualClose(): Promise<void> {
    if (!snapshot) return;
    const resumingPlatform = platform;
    const visits = accountVisitsRef.current;
    try {
      showAnswer(
        await sendChange<RuntimeSnapshot>({
          type: "resumeAfterManualClose",
          platform: resumingPlatform,
        }),
        visits,
      );
    } catch (error) {
      console.error("Failed to resume farming", error);
    }
  }

  // Deletes campaigns from Completed for good. A poll already in flight read
  // the list before the removal, so its answer is dropped.
  async function removeCompletedCampaigns(campaignIds: string[]): Promise<void> {
    const visits = accountVisitsRef.current;
    // Whose each campaign is as listed, so the engine removes it only for that
    // account, and not for one that took the list over since.
    const owners: Record<string, string> = {};
    if (snapshot) {
      const owner = completedCampaignOwner(snapshot.state, platform);
      if (owner) for (const id of campaignIds) owners[id] = owner;
    }
    try {
      const next = await sendChange<RuntimeSnapshot>({
        type: "removeCompletedCampaigns",
        platform,
        campaignIds,
        ...(snapshot ? { owners } : {}),
      });
      if (!isForShownAccount(next, visits)) return;
      snapshotRequestGenerationRef.current += 1;
      setSnapshot(snapshotWithMergedSettings(next));
    } catch (error) {
      console.error("Failed to remove campaigns from Completed", error);
    }
  }

  async function markRewardCodeRedeemed(
    accountId: string,
    { campaignId, rewardId }: RewardCodeRecord,
    redeemed: boolean,
  ): Promise<boolean> {
    const visits = accountVisitsRef.current;
    try {
      const next = await sendChange<RuntimeSnapshot>({
        type: "markRewardCodeRedeemed",
        platform,
        accountId,
        campaignId,
        rewardId,
        redeemed,
      });
      if (!isForShownAccount(next, visits)) return true;
      snapshotRequestGenerationRef.current += 1;
      setSnapshot(snapshotWithMergedSettings(next));
      // A mark that was refused leaves the record as it was.
      const record = signedInRewardCodes(next.state, platform)?.records.find(
        (each) => each.campaignId === campaignId && each.rewardId === rewardId,
      );
      return Boolean(record?.redeemedAt) === redeemed;
    } catch (error) {
      console.error("Failed to mark a reward code", error);
      return false;
    }
  }

  async function refreshNow(): Promise<void> {
    if (!snapshot || refreshing) return;
    const visits = accountVisitsRef.current;
    setRefreshing(true);
    try {
      showAnswer(await sendAction<RuntimeSnapshot>({ type: "tickNow" }), visits);
    } catch (error) {
      console.error("Failed to refresh the schedule", error);
    } finally {
      if (visits[platform] === accountVisitsRef.current[platform]) setRefreshing(false);
    }
  }

  async function searchCategories(
    searchPlatform: Platform,
    query: string,
  ): Promise<CategorySelection[]> {
    const result = await adapter.send<CategorySearchResult>({
      type: "searchCategories",
      platform: searchPlatform,
      query,
    });
    return result.categories;
  }

  // Exports the session credentials the headless CLI's `auth import` consumes.
  // Gated behind inline confirmation in the settings view; available only when
  // the host adapter supports credential export (the live extension, not demo).
  const exportCredentials = adapter.exportCredentials
    ? async () => {
        const blob = await adapter.send<CliCredentialBlob>({ type: "exportCliCredentials" });
        adapter.exportCredentials?.(blob);
      }
    : undefined;
  const resetExtension = adapter.resetExtension
    ? async () => {
        await settingsSaveQueue.current.catch(() => undefined);
        snapshotRequestGenerationRef.current += 1;
        const nextSnapshot = await adapter.resetExtension!();
        settingsRef.current = mergedSettingsOf(nextSnapshot);
        invalidateActivityRequests("twitch");
        setActivityStream(createActivityStream());
        setActivitySessions([]);
        setDiagnosticStream(createDiagnosticStream());
        setShowDiagnostics(false);
        setPlatform("twitch");
        setPendingChangelogVersion(undefined);
        setSnapshot(snapshotWithMergedSettings(nextSnapshot));
        setView("queue");
      }
    : undefined;

  // What the last render derived from the snapshot. Derivation reruns only
  // when its inputs changed, and its output keeps every view object that is
  // unchanged, so memoised rows skip the five-second poll entirely.
  const derived = useRef<{
    inputs?: readonly unknown[];
    campaigns?: CampaignView[];
    gameMap?: Record<string, GameItem>;
    subscriptionChoice?: Record<Platform, boolean>;
  }>({});

  // The mark toggle every campaign card reads from context. Its identity never
  // changes, so marking one reward does not re-render every memoised card; it
  // calls the latest render's handler through the ref.
  const subscriptionMarkHandler = useRef<(campaignId: string, rewardId: string) => void>(
    () => undefined,
  );
  const toggleSubscriptionMark = useMemo(
    () => (campaignId: string, rewardId: string) =>
      subscriptionMarkHandler.current(campaignId, rewardId),
    [],
  );
  // The skip control every campaign card reads from context (#1459), held
  // stable the same way.
  const skippedRewardHandler = useRef<SkippedRewardActions>(undefined);
  const skippedRewards = useMemo<SkippedRewardActions>(
    () => ({
      toggle: (campaign, rewardId) => skippedRewardHandler.current?.toggle(campaign, rewardId),
      clear: (campaignId) => skippedRewardHandler.current?.clear(campaignId),
    }),
    [],
  );
  // The lane picker every reward campaign card reads from context (#904), held
  // stable the same way.
  const rewardLaneHandler = useRef<(campaignId: string, track: string, lane: string) => void>(
    () => undefined,
  );
  const selectRewardLane = useMemo(
    () => (campaignId: string, track: string, lane: string) =>
      rewardLaneHandler.current(campaignId, track, lane),
    [],
  );
  // A pick stops being shown once the snapshot catches up with it.
  useEffect(() => {
    if (!snapshot) return;
    setPendingRewardLanes((current) =>
      settlePendingRewardLanes(current, snapshot.state.campaigns, Date.now()),
    );
  }, [snapshot]);
  const rewardLanePicker = useMemo<RewardLanePicker>(() => {
    const pending: Record<string, string> = {};
    for (const [key, pick] of Object.entries(pendingRewardLanes)) {
      if (pick.platform === platform) pending[key] = pick.lane;
    }
    return { select: selectRewardLane, pending, failed: failedRewardLanes };
  }, [selectRewardLane, pendingRewardLanes, failedRewardLanes, platform]);
  const watchlistStatusNow = useWatchlistStatusNow(
    snapshot?.state.watchlistStatus?.[platform],
    snapshot?.state.secondChannels?.[platform],
  );
  useCampaignHistoryClock(snapshot?.state.campaignHistory?.[platform]);
  useChannelPointsBalanceClock(snapshot?.state.channelPointsBalances?.[platform]);
  useCampaignHoldClock(snapshot, platform);

  if (!snapshot) {
    return (
      <PopupRuntimeContext.Provider value={runtimeValue}>
        <I18nContext.Provider value={i18nValue}>
          <FrameLoading windowFrame={windowFrame} dir={dir} getMessage={t} />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>
    );
  }

  // The viewed account's own values where accounts have them. Nothing below
  // reads a per-account setting from anywhere else.
  const settings = mergeSettings(settingsOf(snapshot, platform));
  // Shows the pick at once. The background answers when the platform has
  // taken the lane, before the refresh that shows it in the campaign; a refused
  // pick goes back to what the campaign shows and says it failed.
  rewardLaneHandler.current = (campaignId, track, lane) => {
    const key = rewardLaneKey(campaignId, track);
    const requests = rewardLaneRequests.current;
    const requestId = ++requests.next;
    requests.latest[key] = requestId;
    const visits = accountVisitsRef.current;
    const pick: PendingRewardLane = { platform, campaignId, track, lane, requestId };
    setPendingRewardLanes((current) => ({ ...current, [key]: pick }));
    setFailedRewardLanes((current) => withoutKey(current, key));
    void sendChange<RewardLaneSelection | undefined>({
      type: "selectRewardLane",
      platform,
      campaignId,
      track,
      lane,
    })
      .then(
        // A host that answers with no verdict took the pick.
        (reply) => reply?.selected !== false,
        () => false,
      )
      .then((selected) => {
        if (requests.latest[key] !== requestId) return;
        if (visits[platform] !== accountVisitsRef.current[platform]) return;
        setPendingRewardLanes((current) => {
          if (current[key]?.requestId !== requestId) return current;
          if (selected) return { ...current, [key]: { ...pick, selectedAt: Date.now() } };
          const { [key]: _refused, ...rest } = current;
          return rest;
        });
        if (!selected) setFailedRewardLanes((current) => new Set(current).add(key));
      });
  };
  subscriptionMarkHandler.current = (campaignId, rewardId) => {
    const key = subscriptionMarkKey(campaignId, rewardId);
    const next = new Set(settings.platform[platform].subscribedRewardMarks ?? []);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    void updateSettings(
      { platform: { [platform]: { subscribedRewardMarks: [...next] } } },
      { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
    );
  };

  // Downloads the current settings as a portable JSON file. Available only
  // when the host adapter supports it (the live extension, not the demo).
  const exportSettings = adapter.exportSettings
    ? () =>
        adapter.exportSettings?.(
          buildSettingsExportPayload(settingsOf(settingsRef.current ?? snapshot, platform)),
        )
    : undefined;

  // Prompts for a settings file, validates/migrates it (never trusting file
  // contents), and applies the result as a full patch — the same save path
  // every other settings mutation uses, so it goes through the same queue and
  // storage lock. Returns null when the user cancels the file picker.
  const importSettings = adapter.importSettings
    ? async () => {
        const raw = await adapter.importSettings!();
        if (raw == null) return null;
        const { settings: imported, watchPauseTurnedOff } = parseSettingsImportPayload(raw);
        await updateSettings(imported as SettingsPatch, { tickAfterSave: true });
        return { watchPauseTurnedOff };
      }
    : undefined;

  const compatibilityResolution = adapter.resolveCompatibility?.(settings.compatibility);
  const excludedIds = new Set(settings.platform[platform].excludedCampaignIds);
  // Every campaign the platform reported, in scheduler order. Each view picks
  // the sections it owns (campaignSection), so a campaign is never missing from
  // the popup entirely — it is in the Queue, under Skipped or Upcoming, or in
  // Completed. The kept ones the platform no longer reports follow, for
  // Completed alone (campaignsWithHistory).
  // With the user's subscription marks applied first, as the engine applies
  // them on its next check, so a mark reorders the list at once and the cards'
  // reasons describe the order shown.
  const subscriptionMarks = settings.platform[platform].subscribedRewardMarks ?? [];
  // One instant for the order and the views, so both judge the same rewards.
  const rankedAt = Date.now();
  const campaignHistory = snapshot.state.campaignHistory?.[platform];
  const historyAccountId = completedCampaignOwner(snapshot.state, platform);
  // A kept campaign is judged with the marks too, so a mark can list it.
  const withMarks = (campaign: DropCampaign) => applySubscriptionMarks(campaign, subscriptionMarks);
  const storedCampaigns = snapshot.state.campaigns[platform].map(withMarks);
  const listedCampaigns = campaignsWithHistory(
    storedCampaigns,
    campaignHistory,
    historyAccountId,
    settings,
    withMarks,
  );
  const rawCampaigns = rankCampaigns(listedCampaigns, settings, rankedAt);
  const queueRules = queueRankRules(rawCampaigns, settings, rankedAt);
  const removedFromCompleted = removalsOf(
    snapshot.state.removedCampaigns?.[platform],
    historyAccountId,
  );
  const shownCampaigns = rawCampaigns.filter(
    (campaign) => !isRemovedFromCompleted(campaign, removedFromCompleted, settings),
  );
  const session = snapshot.state.sessions[platform];
  const sessionChannel = channelViewFromSession(session);
  const criticalFailure = snapshot.state.criticalHealth?.[platform];
  // Only the flagged platform loses its drops list; the other one keeps working.
  const criticalFailureReason =
    settings.criticalFailurePromptEnabled && criticalFailure?.status === "flagged"
      ? criticalFailure.reason
      : undefined;
  // Pins are stored for both platforms in one list, but the Queue only shows
  // this platform's live ones: its pin positions, its "Unpin all" count, and its
  // writes leave every other pin alone. A completed or expired campaign has no
  // pin control, so its pin is out of scope too.
  const platformCampaignIds = new Set(
    snapshot.state.campaigns[platform]
      .filter((campaign) => {
        const section = campaignSection(campaign, settings);
        return section !== "completed" && section !== "expired";
      })
      .map((campaign) => campaign.id),
  );
  const storedPins = settings.platform[platform].campaignPins;
  const pins = platformPins(storedPins, platformCampaignIds);
  const setAside = shownCampaignHolds(snapshot, platform, rankedAt);
  const savePlatformPins = (next: string[]) =>
    updateSettings(
      {
        platform: {
          [platform]: { campaignPins: replacePlatformPins(storedPins, platformCampaignIds, next) },
        },
      },
      { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
    );
  // From the latest edit, not the rendered settings: a second click can come
  // before the first has rendered, and each save replaces the whole lists.
  const saveCampaignChoice = (
    patchFor: (
      current: PlatformSettings,
      all: ExtensionSettings,
    ) => CampaignChoicePatch | SkippedRewardSettings,
    target: Platform = platform,
  ) => {
    const latest = mergeSettings(settingsOf(settingsRef.current ?? snapshot, target));
    return updateSettings(
      { platform: { [target]: patchFor(latest.platform[target], latest) } },
      { tickAfterSave: true, tickAfterSavePlatforms: [target] },
    );
  };
  skippedRewardHandler.current = {
    toggle: (campaign, rewardId) =>
      void saveCampaignChoice((current) => toggleSkippedRewardPatch(current, campaign, rewardId)),
    clear: (campaignId) =>
      void saveCampaignChoice((current) => withoutCampaignSkipsPatch(current, campaignId)),
  };
  // Settings can edit the platform that is not on screen, so the campaigns
  // under way are that platform's own.
  const changeCampaignMode = (target: Platform, mode: CampaignMode) =>
    void saveCampaignChoice(
      (current, all) =>
        campaignModePatch(
          current,
          mode,
          snapshot.state.campaigns[target].filter((campaign) => {
            const section = campaignSection(campaign, all);
            return section !== "completed" && section !== "expired";
          }),
        ),
      target,
    );
  const derivationInputs = [
    snapshot.state.campaigns[platform],
    campaignHistory,
    historyAccountId,
    snapshot.settings,
    snapshot.accountSettings,
    session,
    platform,
    t,
    removedFromCompleted,
    // Which campaigns are listed can change with the time alone, as a kept
    // campaign ends, while the snapshot stays the same (useCampaignHistoryClock
    // re-renders then).
    // A repeat window can also change the reason without moving the card.
    JSON.stringify(shownCampaigns.map(({ id }) => [id, queueRules.get(id), setAside.get(id)])),
  ] as const;
  const inputsChanged =
    !derived.current.inputs
    || derivationInputs.some((input, index) => input !== derived.current.inputs![index]);
  const campaigns = inputsChanged
    ? reuseUnchangedViews(
        derived.current.campaigns,
        shownCampaigns.map((campaign) =>
          campaignViewFromCampaign(campaign, session, excludedIds.has(campaign.id), {
            skipUnfinishableRewards: settings.skipUnfinishableRewards,
            deadlineSafetyMarginMinutes: settings.deadlineSafetyMarginMinutes,
            now: rankedAt,
            rankRules: queueRules,
            setAside,
            settings: {
              ...settings,
              platform: {
                ...settings.platform,
                [platform]: { ...settings.platform[platform], campaignPins: pins },
              },
            },
          }),
        ),
      )
    : derived.current.campaigns!;
  const games = gameItemsFromCampaigns(snapshot.state.campaigns[platform], t);
  // Categories that currently have active drop campaigns, surfaced as one-tap
  // "Has active drops" suggestions in the category filter editor (zero network).
  const dropCategorySuggestions: Record<Platform, GameItem[]> = {
    twitch: gameItemsFromCampaigns(snapshot.state.campaigns.twitch, t),
    kick: gameItemsFromCampaigns(snapshot.state.campaigns.kick, t),
  };
  // The kept campaigns' games too, so Completed names a game no running
  // campaign has. The stored campaigns' win, and only they feed Games.
  const keptGames = gameItemsFromCampaigns(listedCampaigns.slice(storedCampaigns.length), t);
  const gameMap = reuseIfUnchanged(
    derived.current.gameMap,
    Object.fromEntries([...keptGames, ...games].map((game) => [game.id, game])),
  );
  // Per platform, whether the reward filter asks about subscription rewards.
  // Kept by value: Settings rebuilds its registry whenever this changes identity.
  const subscriptionChoice = reuseIfUnchanged(derived.current.subscriptionChoice, {
    twitch: showsSubscriptionChoice(
      snapshot.state.campaigns.twitch,
      settings.platform.twitch.rewardFilter,
    ),
    kick: showsSubscriptionChoice(
      snapshot.state.campaigns.kick,
      settings.platform.kick.rewardFilter,
    ),
  });
  derived.current = {
    inputs: derivationInputs,
    campaigns,
    gameMap,
    subscriptionChoice,
  };
  const watchlistChannels = settings.platform[platform].watchlistChannels;
  const secondChannel = secondChannelWatched(
    settings,
    snapshot.state,
    platform,
    watchlistStatusNow,
  )?.login;
  const idleWatchlist = watchlistChannels.map((username) =>
    streamerItemFromFallback(
      username,
      session,
      t,
      snapshot.state.watchlistStatus?.[platform],
      watchlistStatusNow,
      secondChannel,
      watchlistPointsView(
        snapshot.state.channelPointsBalances?.[platform],
        snapshot.state.authHealth[platform],
        settings.platform[platform].enabled,
        username,
        watchlistStatusNow,
      ),
      settings.platform[platform].enabled,
    ),
  );
  const screenshotWatchlist = watchlistShot
    ? idleWatchlist.map((item) => {
        const live = SCREENSHOT_WATCHLIST_LIVE[item.id];
        if (!live) return item;
        return {
          ...item,
          name: live.displayName,
          live: true,
          viewers: live.viewers,
          subtitle: live.subtitle,
        };
      })
    : idleWatchlist;
  const automation = {
    twitch: pendingAutomation.twitch ?? settings.platform.twitch.enabled,
    kick: pendingAutomation.kick ?? settings.platform.kick.enabled,
  };
  const automationPending: Record<Platform, boolean> = {
    twitch: pendingAutomation.twitch != null,
    kick: pendingAutomation.kick != null,
  };
  // When the daily watch pause ends, for the status line (#1162).
  const pauseWindow = watchPauseWindowAt(settings.watchPauseSchedule, Date.now());
  const scheduledResume = pauseWindow?.active
    ? formatWatchPauseInstant(pauseWindow.resumesAt, settings.watchPauseSchedule.timeZone)
    : undefined;
  const automationPresentationByPlatform = Object.fromEntries(
    (Object.keys(PLATFORMS) as Platform[]).map((id) => [
      id,
      automationPresentation({
        platform: id,
        enabled: automation[id],
        pending: pendingAutomation[id] != null,
        authHealth: snapshot.state.authHealth[id],
        session: snapshot.state.sessions[id],
        manualClosePaused: Boolean(snapshot.state.manualClosePause?.[id]),
        manualWatch: snapshot.state.manualWatch?.[id],
        scheduledResume,
      }),
    ]),
  ) as Record<Platform, AutomationPresentation>;
  const presentation = automationPresentationByPlatform[platform];
  const activeCampaign = campaigns.find((campaign) => campaign.farmingChannel);
  const farmingChannel = activeCampaign?.farmingChannel ?? sessionChannel;
  // Which watch source the platform is on right now, read from the session the
  // scheduler already reports: a supplemental watch names its provider, a
  // campaign's channel is Drops, and any other channel came from the watchlist.
  const liveSource: WatchSourceId | undefined =
    !automation[platform] || presentation.state !== "running"
      ? undefined
      : session.supplementalWatch
        ? twitchExtensionProviderEntry(session.supplementalWatch.id)?.id
        : activeCampaign
          ? "drops"
          : farmingChannel
            ? "watchlist"
            : undefined;
  const sourceOrder = settings.platform[platform].watchSourcePriority;
  // The status strip shows in every view, but only the queue can reveal the
  // card, so the link goes there first; the queue applies the focus as it opens.
  const onFarmingTitleClick = activeCampaign
    ? () => {
        setCampaignFocus((prev) => ({ id: activeCampaign.id, seq: (prev?.seq ?? 0) + 1 }));
        changeView("queue");
      }
    : undefined;
  // How many campaigns each game has in play right now, keyed the way a
  // CategorySelection id compares (lowercased), for the Games view's counts.
  const gameCampaignCounts = campaigns.reduce<Record<string, number>>((counts, campaign) => {
    if (campaign.section !== "queue" && campaign.section !== "skipped") return counts;
    const key = campaign.gameId.toLowerCase();
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
  const railCounts: Partial<Record<PopupView, number>> = {
    queue: campaigns.filter((campaign) => campaign.section === "queue").length,
    // Both tabs of that view, so the rail's number matches what it opens onto.
    completed: campaigns.filter(
      (campaign) => campaign.section === "completed" || campaign.section === "expired",
    ).length,
    games:
      settings.platform[platform].categoryMode === "all"
        ? dropCategorySuggestions[platform].length
        : settings.platform[platform].categories.length,
    watchlist: settings.platform[platform].watchlistChannels.length,
  };
  const combinedDropsPage = combineDropViews && view === "queue" && !hostView;
  // A wide window lays the Watchlist out as cards, the channels beside the
  // streaks instead of behind their tab switch, on either platform: Kick keeps
  // no streaks, but its Channels card must not move or resize on a switch.
  const combinedWatchlistPage = wideWindow && view === "watchlist" && !hostView;
  const streakChoice = watchStreakChoiceFor(settings, platform);
  const channelPointGoals = settings.platform[platform].channelPointGoals ?? {};
  // Games and Completed are views of their own in the popup, and the
  // combined drops page's sidebar in a window frame.
  const gamesPanel = (
    // Keyed by platform so a search typed on one platform, and
    // the results it found, cannot be added to the other's lists.
    <GamesPanel
      key={platform}
      platform={platform}
      settings={settings}
      suggestions={dropCategorySuggestions[platform]}
      campaignCounts={gameCampaignCounts}
      onCategoryModeChange={(categoryMode) =>
        void updateSettings(
          { platform: { [platform]: { categoryMode } } },
          { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
        )
      }
      onCategoriesChange={(categories) =>
        void updateSettings(
          { platform: { [platform]: { categories } } },
          { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
        )
      }
      onFavouritesChange={(favouriteCategories) =>
        void updateSettings(
          { platform: { [platform]: { favouriteCategories } } },
          { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
        )
      }
      onBlockedChange={(blockedCategories) =>
        void updateSettings(
          { platform: { [platform]: { blockedCategories } } },
          { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
        )
      }
      onSearchCategories={(query) => searchCategories(platform, query)}
    />
  );
  const rewardCodes = signedInRewardCodes(snapshot.state, platform);
  const completedPanel = (
    <div className="space-y-3">
      <RewardCodesSection
        // A code shown for one account must not stay for the next one.
        key={JSON.stringify([platform, rewardCodes?.accountId, snapshot.accountKeys?.[platform]])}
        platform={platform}
        list={rewardCodes}
        hasCodeRewards={listedCampaigns.some(({ rewards }) =>
          rewards.some((reward) => isCodeReward(reward) && isRewardObtained(reward)),
        )}
        onReveal={async ({ campaignId, rewardId }) =>
          rewardCodes
            ? sendRead<RewardCodeReveal>({
                type: "revealRewardCode",
                platform,
                accountId: rewardCodes.accountId,
                campaignId,
                rewardId,
              })
            : { ok: false }
        }
        onMarkRedeemed={async (record, redeemed) =>
          rewardCodes !== undefined
          && markRewardCodeRedeemed(rewardCodes.accountId, record, redeemed)
        }
      />
      <CompletedPanel
        platform={platform}
        accountId={historyAccountId}
        campaigns={campaigns}
        gameMap={gameMap}
        focus={campaignFocus}
        refreshing={refreshing}
        onRefreshCampaign={() => refreshNow()}
        onRemove={removeCompletedCampaigns}
      />
    </div>
  );
  const queueContent = (
    <>
      {/* Tips are an extension preference: a host without
      it has no setting to turn them off. */}
      {hostCapabilities.extensionPreferences && settings.showTips ? (
        <TipsBanner initialIndex={preview ? 0 : undefined} preview={preview} />
      ) : null}
      <QueuePanel
        campaigns={campaigns}
        gameMap={gameMap}
        focus={campaignFocus}
        refreshing={refreshing}
        strategy={settings.priorityMode}
        pinnedCount={pins.length}
        unlinkedCampaigns={settings.platform[platform].unlinkedCampaigns}
        platform={platform}
        rewardFilter={settings.platform[platform].rewardFilter}
        showSubscriptionChoice={subscriptionChoice[platform]}
        onRewardFilterChange={(rewardFilter) =>
          void updateSettings(
            { platform: { [platform]: { rewardFilter } } },
            {
              tickAfterSave: true,
              tickAfterSavePlatforms: [platform],
            },
          )
        }
        onStrategyChange={(priorityMode) =>
          void updateSettings({ priorityMode }, { tickAfterSave: true })
        }
        onUnpinAll={() => void savePlatformPins([])}
        onUnlinkedCampaignsChange={(unlinkedCampaigns) =>
          void updateSettings(
            { platform: { [platform]: { unlinkedCampaigns } } },
            {
              tickAfterSave: true,
              tickAfterSavePlatforms: [platform],
            },
          )
        }
        onRefreshCampaign={() => refreshNow()}
        onPinChange={(campaignId, position) =>
          savePlatformPins(
            position == null
              ? unpinCampaign(pins, campaignId)
              : pinCampaignAt(pins, campaignId, position),
          )
        }
        campaignMode={settings.platform[platform].campaignMode}
        onCampaignModeChange={(mode) => changeCampaignMode(platform, mode)}
        onTogglePick={(id) => saveCampaignChoice((current) => togglePickPatch(current, id))}
        onToggleExclude={(id) => saveCampaignChoice((current) => toggleExclusionPatch(current, id))}
        onToggleFavouriteCategory={(category) =>
          updateSettings(
            {
              platform: {
                [platform]: favouriteTogglePatch(settings.platform[platform], category),
              },
            },
            {
              tickAfterSave: true,
              tickAfterSavePlatforms: [platform],
            },
          )
        }
        onToggleBlockedCategory={(category) =>
          updateSettings(
            {
              platform: {
                [platform]: blockTogglePatch(settings.platform[platform], category),
              },
            },
            {
              tickAfterSave: true,
              tickAfterSavePlatforms: [platform],
            },
          )
        }
        onOpenGames={() => changeView("games")}
        onOpenSettings={(groupId) => changeView("settings", groupId)}
      />
    </>
  );
  const VIEW_TITLE_KEYS: Record<PopupView, string> = {
    queue: "navQueue",
    completed: "navCompleted",
    games: "navGames",
    watchlist: "navWatchlist",
    nopixel: "navNoPixel",
    fortnite: "navFortnite",
    alienware: "navAlienware",
    activity: "activityTitle",
    settings: "settingsTitle",
  };
  const viewTitle = t(
    hostView ? hostView.labelKey : combinedDropsPage ? "navGroupDrops" : VIEW_TITLE_KEYS[view],
  );
  const updateNotice =
    pendingChangelogVersion && adapter.changelogUrl
      ? { version: pendingChangelogVersion, href: adapter.changelogUrl(pendingChangelogVersion) }
      : undefined;
  const now = new Date();
  const reviewStore = reviewStoreLink(adapter.reviewStore);
  const noticeSlot = popupNoticeSlot({
    preview,
    hasUpdateNotice: Boolean(updateNotice),
    // The prompts record their answer in the extension’s own preferences.
    showRateNudge:
      hostCapabilities.extensionPreferences
      && reviewStore !== null
      && shouldShowRateNudge(
        snapshot.state.installedAt,
        settings.rateNudgeStatus,
        now,
        RATE_NUDGE_MIN_DAYS,
      ),
    showGithubStarNudge:
      hostCapabilities.extensionPreferences
      && shouldShowGithubStarNudge(
        snapshot.state.installedAt,
        settings.githubStarNudgeStatus,
        now,
        GITHUB_STAR_NUDGE_MIN_DAYS,
      ),
    showKofiNudge:
      hostCapabilities.extensionPreferences
      && !noticeAnswered
      && !settings.kofiNudgeDismissed
      && installedForDays(snapshot.state.installedAt, now, KOFI_NUDGE_MIN_DAYS),
  });

  const refreshButton = (
    <IconButton
      label={t("refreshSchedule")}
      onClick={() => void refreshNow()}
      disabled={refreshing}
    >
      <RotateCcw size={14} className={cn(refreshing && "animate-spin")} />
    </IconButton>
  );
  // Refreshing looks for campaigns and runs a check, so the button sits with
  // those: beside the title of a drops view, and beside Activity's last check.
  const refreshInTitle =
    !hostView && (view === "queue" || view === "games" || view === "completed");
  const runSwitch = (
    <RunSwitch
      running={automation[platform]}
      pending={automationPending[platform] || accountLoading}
      label={t("automationTitle", PLATFORMS[platform].label)}
      onChange={(value) => setAutomation(platform, value)}
    />
  );
  const supplementalProvider = twitchExtensionProviderEntry(session.supplementalWatch?.id);
  const hostViewFrame: PopupHostViewFrame = {
    openView: changeView,
    accountsChanged: () => {
      // A look sent before the change may not show it.
      snapshotRequestGenerationRef.current += 1;
      settingsOutdatedRef.current = true;
      pollSnapshot();
    },
  };
  const frame: FrameProps = {
    dir,
    platform,
    viewId: hostView ? hostView.id : view,
    rail: {
      view,
      platform,
      counts: railCounts,
      sourceOrder,
      liveSource,
      twitchExtensions: settings.twitchExtensions,
      presentation: automationPresentationByPlatform,
      version: adapter.version,
      onViewChange: changeView,
      onPlatformChange: selectPlatform,
      onOpenInventory: () => openHttpsLink(PLATFORM_INVENTORY_URLS[platform], adapter.openLink),
      onOpenGuide: () => openHttpsLink(GUIDE_URL, adapter.openLink),
      onOpenKofi: () => openHttpsLink(KOFI_URL, adapter.openLink),
      onOpenChangelog: adapter.changelogUrl
        ? () => openHttpsLink(adapter.changelogUrl!(adapter.version), adapter.openLink)
        : undefined,
    },
    status: {
      platform,
      presentation,
      campaign: activeCampaign,
      farmingChannel,
      supplementalName: supplementalProvider ? t(supplementalProvider.navKey) : undefined,
      chatPresence: snapshot.state.chatPresence?.[platform],
      channelSwitch:
        session.channel && canSwitchChannel(session, snapshot.state.campaigns[platform])
          ? {
              scope: accountVisitsRef.current[platform],
              run: () => switchChannel(session.channel!.username),
            }
          : undefined,
      accountProgress: (
        <AccountProgressSlot
          poll={snapshot.state.accountProgress?.[platform]}
          signedIn={snapshot.state.authHealth[platform].status === "healthy"}
        />
      ),
      onCampaignClick: session.supplementalWatch ? undefined : onFarmingTitleClick,
      onResume: resumeAfterManualClose,
      enabled: automation[platform],
      runSwitch,
    },
    title: viewTitle,
    titleAction: refreshInTitle ? refreshButton : null,
    // While the tour runs the frame only shows, under the tour's overlay.
    inert: touring,
    overlay: tour?.overlay,
    // The view itself is swapped outright rather than cross-faded: the rail
    // makes navigation frequent, and an exit animation would hold the outgoing
    // panel on screen every time. Notices keep their own enter/exit, which is
    // where motion earns its place.
    children: (
      <>
        <AnimatePresence initial={false}>
          {noticeSlot === "update" && updateNotice ? (
            <UpdateNotice
              key="update-notice"
              version={updateNotice.version}
              href={updateNotice.href}
              onDismiss={dismissUpdateNotice}
            />
          ) : null}
          {noticeSlot === "rate" && reviewStore ? (
            <RateNudge
              key="rate-nudge"
              store={reviewStore}
              onRate={() => answerNudge({ rateNudgeStatus: "rated" })}
              onDismiss={() => answerNudge({ rateNudgeStatus: "dismissed" })}
            />
          ) : null}
          {noticeSlot === "github-star" ? (
            <GithubStarNudge
              key="github-star-nudge"
              onStar={() => answerNudge({ githubStarNudgeStatus: "starred" })}
              onDismiss={() => answerNudge({ githubStarNudgeStatus: "dismissed" })}
            />
          ) : null}
          {noticeSlot === "kofi" ? (
            <KofiNudge
              key="kofi-nudge"
              onDismiss={() => answerNudge({ kofiNudgeDismissed: true })}
            />
          ) : null}
        </AnimatePresence>
        {hostView ? (
          <div data-host-view-panel={hostView.id}>{hostView.render(hostViewFrame)}</div>
        ) : accountLoading ? (
          <p role="status" data-account-loading className="py-6 text-label text-zinc-500">
            {t("loading")}
          </p>
        ) : view === "settings" ? (
          <SettingsView
            suggestions={dropCategorySuggestions}
            onSearchCategories={searchCategories}
            settings={settings}
            onSettingsChange={updateSettings}
            onExtensionEnabledChange={
              adapter.requestTwitchExtensionPermission ? setExtensionEnabled : undefined
            }
            onExportCredentials={exportCredentials}
            onExportSettings={exportSettings}
            onImportSettings={importSettings}
            onReset={resetExtension}
            exportConfirmationResetKey={settingsOpenGeneration}
            compatibilityRegistry={adapter.compatibilityRegistry}
            compatibilityResolution={compatibilityResolution}
            onOpenGames={(gamesPlatform) => {
              if (gamesPlatform !== platform) selectPlatform(gamesPlatform);
              changeView("games");
            }}
            onCampaignModeChange={changeCampaignMode}
            version={adapter.version}
            hostSettingsGroups={windowFrame?.settingsGroups}
            focusGroupId={
              preview && variantShowsPopup(initialVariant) && initialVariant.view === "settings"
                ? "general.drops"
                : settingsFocus
            }
            showSubscriptionChoice={subscriptionChoice}
            viewedAccount={
              hostCapabilities.accountSettings
                ? {
                    platform,
                    login: snapshot.state.authHealth[platform].login,
                    key: snapshot.accountKeys?.[platform],
                  }
                : undefined
            }
            platformSwitch={platformSwitch.available ? platformSwitch : undefined}
            storedNotificationSecrets={snapshot.storedNotificationSecrets}
          />
        ) : view === "activity" && !activityHistory ? (
          <ActivityHostSummary
            lastTickAt={snapshot.state.lastTickAt}
            refresh={refreshButton}
            presentation={automationPresentationByPlatform}
            sessions={snapshot.state.sessions}
          />
        ) : view === "activity" ? (
          <ActivityLog
            activityEvents={activityStream.events}
            sessions={activitySessions}
            diagnosticEvents={
              typedDiagnosticSearch === trimmedDiagnosticSearchQuery
                ? diagnosticStream.events
                : NO_DIAGNOSTICS
            }
            platform={platform}
            lastTickAt={snapshot.state.lastTickAt}
            refresh={refreshButton}
            diagnosticLogging={diagnosticLogging}
            showDiagnostics={showDiagnostics}
            hasMore={Boolean(
              showDiagnostics ? diagnosticStream.nextCursor : activityStream.nextCursor,
            )}
            clearArmed={clearActivityArmed}
            clearFailed={clearActivityFailed}
            loadingMore={loadingMoreActivity}
            clearing={clearingActivity}
            version={adapter.version}
            locale={locale}
            searchQuery={diagnosticSearchQuery}
            onSearchQueryChange={setDiagnosticSearchQuery}
            searchingDiagnostics={Boolean(typedDiagnosticSearch)}
            diagnosticsUnfinished={diagnosticsUnfinished}
            onShowDiagnosticsChange={handleShowDiagnosticsChange}
            onLoadMore={loadMoreActivity}
            onClear={clearActivityHistory}
            writeClipboard={adapter.writeClipboard}
            onExportAll={adapter.downloadFile ? exportDiagnosticsLog : undefined}
          />
        ) : view === "games" ? (
          gamesPanel
        ) : view === "watchlist" ? (
          // Keyed by platform and account so a half-typed channel or goal
          // cannot survive a switch and land in the other one's list.
          <IdleWatchlistPanel
            key={JSON.stringify([platform, snapshot.accountKeys?.[platform]])}
            platform={platform}
            streamers={screenshotWatchlist}
            blockedChannels={settings.platform[platform].excludedChannels}
            cards={combinedWatchlistPage}
            watchOrder={settings.platform[platform].watchSourcePriority}
            onChangeOrder={() => changeView("settings", `${platform}.watchSourcePriority`)}
            streaks={
              streakChoice && {
                choice: streakChoice,
                rows: withWatchlistPictures(
                  watchStreakRows(
                    signedInAccountOnly(
                      snapshot.state.watchStreakLists?.[platform],
                      snapshot.state.authHealth[platform],
                    ),
                    snapshot.state.watchStreaks?.[platform]?.attempts ?? [],
                    streakChoice,
                    Date.now(),
                  ),
                  snapshot.state.watchlistStatus?.[platform],
                  streakChoice.watchlistChannels,
                ),
                history: snapshot.state.watchStreaks?.[platform]?.history,
                // The engine reads these on its own job, so nothing has to run.
                onToggle: (login, kept) =>
                  void updateSettings({
                    platform: { [platform]: setWatchStreakKept(streakChoice, login, kept) },
                  }),
                onDefaultChange: (watchStreakDefault) =>
                  void updateSettings({ platform: { [platform]: { watchStreakDefault } } }),
              }
            }
            pointGoals={channelPointGoals}
            onPointGoalChange={(login, goal) => {
              const { [login]: _previous, ...others } = channelPointGoals;
              void updateSettings({
                platform: {
                  [platform]: {
                    channelPointGoals: goal === undefined ? others : { ...others, [login]: goal },
                  },
                },
              });
            }}
            onChange={(ordered) =>
              updateSettings(
                {
                  platform: {
                    [platform]: {
                      watchlistChannels: ordered.map((streamer) => streamer.id),
                      // A removed channel's goal goes with it.
                      ...(Object.keys(channelPointGoals).some(
                        (login) => !ordered.some(({ id }) => id.trim().toLowerCase() === login),
                      )
                        ? {
                            channelPointGoals: Object.fromEntries(
                              Object.entries(channelPointGoals).filter(([login]) =>
                                ordered.some(({ id }) => id.trim().toLowerCase() === login),
                              ),
                            ),
                          }
                        : {}),
                    },
                  },
                },
                { tickAfterSave: true, tickAfterSavePlatforms: [platform] },
              )
            }
          />
        ) : view === "nopixel" || view === "fortnite" || view === "alienware" ? (
          <TwitchExtensionView
            providerId={view}
            settings={settings}
            summary={snapshot.state.twitchExtensions?.[view]}
            chatPresence={snapshot.state.chatPresence?.twitch}
            active={
              snapshot.state.sessions.twitch.status === "watching"
              && snapshot.state.sessions.twitch.watchMode === "tabless"
              && snapshot.state.sessions.twitch.supplementalWatch?.id === view
            }
            pending={extensionPending}
            onEnabledChange={(enabled) => changeExtensionEnabled(view, enabled)}
            onOptionChange={(enabled) => {
              // Alienware Arena has no option of its own.
              if (view === "alienware") return;
              void updateSettings(
                view === "nopixel"
                  ? {
                      twitchExtensions: {
                        nopixel: { autoOpenPacks: enabled },
                      },
                    }
                  : {
                      twitchExtensions: {
                        fortnite: { allowTakeovers: enabled },
                      },
                    },
                { tickAfterSave: true, tickAfterSavePlatforms: ["twitch"] },
              );
            }}
            onSetup={() => {
              const setup = twitchExtensionProviderEntry(view)?.setupUrl;
              if (setup) adapter.openLink(setup);
            }}
            onChangeOrder={() => changeView("settings", "twitch.watchSourcePriority")}
          />
        ) : criticalFailureReason ? (
          // A flagged platform loses its lists entirely: every drops
          // view would be lying about what is being farmed.
          <CriticalFailurePanel
            platform={platform}
            reason={criticalFailureReason}
            buildReport={() =>
              buildFailureReport({
                platform,
                version: adapter.version,
                userAgent: typeof navigator === "undefined" ? "unknown" : navigator.userAgent,
                locale,
                at: new Date().toISOString(),
                settings,
                state: snapshot.state,
                events: reportEvents.length > 0 ? reportEvents : activityStream.events,
              })
            }
            onDismiss={() => {
              const visits = accountVisitsRef.current;
              void sendChange({ type: "dismissCriticalFailure", platform })
                // Not on an account that came since.
                .then(() =>
                  visits[platform] === accountVisitsRef.current[platform]
                    ? refreshNow()
                    : undefined,
                )
                .catch(() => undefined);
            }}
            openLink={adapter.openLink}
            writeClipboard={adapter.writeClipboard ?? (async () => false)}
          />
        ) : view === "completed" ? (
          completedPanel
        ) : combinedDropsPage ? (
          <CombinedDropsPage
            queue={queueContent}
            games={gamesPanel}
            completed={completedPanel}
            queueCount={railCounts.queue}
            gamesCount={railCounts.games}
            completedCount={railCounts.completed}
          />
        ) : (
          queueContent
        )}
      </>
    ),
  };
  return (
    <PopupRuntimeContext.Provider value={runtimeValue}>
      <HostCapabilitiesContext.Provider value={hostCapabilities}>
        <I18nContext.Provider value={i18nValue}>
          <SubscriptionMarkContext.Provider value={toggleSubscriptionMark}>
            <SkippedRewardContext.Provider value={skippedRewards}>
              <RewardLaneContext.Provider value={rewardLanePicker}>
                <SignInActionContext.Provider value={signInAction}>
                  {windowFrame ? (
                    <WindowFrame
                      {...frame}
                      windowFrame={windowFrame}
                      wide={wideWindow}
                      combineDropViews={combineDropViews}
                      combinedPage={combinedDropsPage || combinedWatchlistPage}
                      hostView={hostView?.id}
                      onHostViewChange={openHostView}
                      platformSwitch={platformSwitch.shown}
                    />
                  ) : (
                    <CompactFrame {...frame} onOpenInTab={adapter.openInTab} />
                  )}
                </SignInActionContext.Provider>
              </RewardLaneContext.Provider>
            </SkippedRewardContext.Provider>
          </SubscriptionMarkContext.Provider>
        </I18nContext.Provider>
      </HostCapabilitiesContext.Provider>
    </PopupRuntimeContext.Provider>
  );
}
