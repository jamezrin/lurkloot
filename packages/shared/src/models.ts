import type { CriticalHealthState } from "./criticalHealth";
import type { NotificationSettings } from "./notificationChannels";
import type { ChannelLanguage, StreamLanguage } from "./streamLanguages";
import type { WatchPauseSchedule } from "./watchPauseSchedule";

/** Every supported platform, in display order. Derive platform lists from this, never a literal copy. */
export const PLATFORMS = ["twitch", "kick"] as const;

export type Platform = (typeof PLATFORMS)[number];

export type WatchSourceId = "drops" | "nopixel" | "fortnite" | "alienware" | "watchlist";

export type PlatformAuthStatus =
  | "checking"
  | "healthy"
  | "missing_credentials"
  | "invalid_credentials"
  | "blocked"
  | "unavailable";

export type PlatformAuthReasonCode =
  | "credentials_missing"
  | "credentials_rejected"
  | "security_policy_blocked"
  | "credential_lookup_failed"
  | "platform_unavailable"
  | "request_challenged"
  | "network_unavailable";

export type PlatformAuthMessageKey =
  | "authChecking"
  | "authHealthy"
  | "authMissingCredentials"
  | "authInvalidCredentials"
  | "authSecurityPolicyBlocked"
  | "authCredentialLookupFailed"
  | "authPlatformUnavailable"
  | "authNetworkUnavailable";

export interface PlatformAuthMessage {
  key: PlatformAuthMessageKey;
  values?: Partial<Record<"reference", string | number>>;
}

export interface PlatformAuthHealth {
  status: PlatformAuthStatus;
  checkedAt?: string;
  reasonCode?: PlatformAuthReasonCode;
  message?: PlatformAuthMessage;
  // The signed-in account's stable platform id, read by the auth probe on a
  // healthy check. Only a healthy health carries it; it keys per-account
  // runtime records such as watch-streak attempts.
  accountId?: string;
  // The signed-in account's username, read by the same probe to name the account
  // to the user. Only a healthy health carries it.
  login?: string;
}

// What the problem alerts remember about one platform (core/problemAlerts.ts),
// so an alert goes out once per problem, across restarts.
export interface PlatformProblemAlerts {
  // The last account a check found signed in. Absent: none ever was, so there
  // is no sign-in to lose. Empty when the platform did not say which.
  account?: { id?: string; login?: string };
  // The first refusal since the last accepted check, once a second check did
  // not contradict it. Until then auth health holds it.
  refusedSince?: string;
  // The check that settled the sign-out the user was last told about.
  signInToldAt?: string;
  // The first accepted check since then, the same way.
  acceptedSince?: string;
  // The flaggedAt of the critical failure the user was told about.
  toldFailure?: string;
  // The alerts still to be delivered, by key, each with the notification
  // channels that failed to. Kept so that a restart does not lose them.
  undelivered?: Record<string, string[]>;
}

export type CampaignStatus = "active" | "upcoming" | "expired" | "completed";

export type RewardStatus = "locked" | "in_progress" | "claimable" | "claimed";

export type RewardRequirementType = "watch" | "subscription" | "action";

export interface ClaimGuidance {
  kind: "link_required";
  url: string;
}

// Lifecycle of the one-time Chrome Web Store rate/review nudge. "pending" until
// the user either rates or dismisses it, after which it never shows again.
export type RateNudgeStatus = "pending" | "rated" | "dismissed";

// Lifecycle of the one-time GitHub star nudge. "pending" until the user either
// stars or dismisses it, after which it never shows again.
export type GithubStarNudgeStatus = "pending" | "starred" | "dismissed";

// What a reward's benefit is, in LurkLoot's own vocabulary. Each platform's
// parser maps the types its platform reports onto these, and anything it does
// not know onto "unknown"; nothing outside a platform module knows a
// platform's own type names. "item" is something delivered into the game
// itself; a "code" is redeemed on the game's own site, from the platform's
// drops inventory; a "pool" hands out one of several entries, and a pool of
// badges only is a "badge". Kick reports no benefit types.
export const REWARD_BENEFIT_TYPES = ["badge", "emote", "code", "item", "pool", "unknown"] as const;

export type RewardBenefitType = (typeof REWARD_BENEFIT_TYPES)[number];

export interface RewardBenefit {
  id?: string;
  name?: string;
  imageUrl?: string;
  // Absent when the platform did not say: such a benefit stays unclassified.
  type?: RewardBenefitType;
}

export interface DropReward {
  id: string;
  name: string;
  imageUrl?: string;
  benefitIds?: string[];
  // Every benefit the reward grants, in the platform's order, with its type.
  // Absent on platforms that report no benefit types (Kick). Campaigns stored
  // in the older platform-shaped form are converted on load
  // (normalizeStoredCampaigns).
  benefits?: RewardBenefit[];
  requiredMinutes: number;
  requiredSubs?: number;
  isWatchBased?: boolean;
  requirement?: RewardRequirementType;
  watchedMinutes: number;
  status: RewardStatus;
  claimId?: string;
  // Identifies this reward for the signed-in account; never sent to the
  // platform. A claim stays recorded under it when a later response stops
  // reporting it. claimId cannot do that for a Twitch subscription reward, which
  // has one only while Twitch reports its drop instance.
  claimKey?: string;
  availableFrom?: string;
  availableUntil?: string;
  claimUntil?: string;
  preconditionRewardIds?: string[];
  preconditionsMet?: boolean;
  // Set by applySubscriptionMarks when the user marked this subscription
  // reward as subscribed, never by a platform parser. The reward's status stays
  // the platform's report.
  subscriptionMarked?: boolean;
  // When Lurkloot first stored this reward as obtained (claimed, or marked as
  // subscribed), not the platform's claim time. Set by stampObtainedRewards on
  // every state commit from SchedulerState.obtainedRewardTimes, never by a
  // platform parser, and cleared when the reward is no longer obtained. The
  // Completed list orders by it (campaignCompletedAt).
  obtainedAt?: string;
  isCurrentReward?: boolean;
  claimGuidance?: ClaimGuidance;
  // A reward earned again in each window (a Twitch reward-campaign group earned
  // on three days): how many grants are in, of how many. The current grant is
  // what claimKey names, so a claim of one grant never counts for the next.
  repeat?: RewardRepeat;
  // Set when the reward sits on one lane of a track the user picks between.
  // Only the equipped lane earns; the others are action rewards.
  lane?: RewardLaneRef;
}

// Platform -> accountCampaignKey -> reward id -> ISO time the reward was obtained.
export type ObtainedRewardTimes = Partial<Record<Platform, Record<string, Record<string, string>>>>;

export interface RewardRepeat {
  grantCount: number;
  times: number;
}

export interface RewardLaneRef {
  track: string;
  lane: string;
}

// One lane the user can equip on a track, for the popup's picker.
export interface CampaignLaneOption {
  lane: string;
  name: string;
  imageUrl?: string;
  equipped: boolean;
}

export interface CampaignLaneChoice {
  track: string;
  lanes: CampaignLaneOption[];
}

// A category a campaign that spans several earns in.
export interface CampaignCategory {
  id: string;
  name: string;
}

export interface DropCampaign {
  id: string;
  platform: Platform;
  name: string;
  slug?: string;
  gameName?: string;
  gameImageUrl?: string;
  categoryId?: string;
  // Set instead of categoryId on a campaign that earns in any of several
  // categories (a Twitch reward campaign). Each one is matched on its own.
  categories?: CampaignCategory[];
  // Runs on every channel in its categories, not on channels that advertise it,
  // so no per-channel availability lookup can confirm it. A Twitch reward
  // campaign tied to one game is not sitewide: it runs only on the channels
  // whose drops tray lists it (#1073), or on its allowedChannels when Twitch
  // names them (#1530).
  sitewide?: boolean;
  // Who runs the campaign, shown where a game name would be. Never a category.
  brand?: string;
  laneChoices?: CampaignLaneChoice[];
  startsAt?: string;
  endsAt?: string;
  status: CampaignStatus;
  rewards: DropReward[];
  // Set by an adapter that could not read the farmed campaign's progress this
  // time, so the watched minutes come from an older or slower source. A flat
  // reading then says nothing about whether watching it is credited (#1448).
  progressUnread?: true;
  allowedChannels?: string[];
  connectionUrls?: string[];
  isGeneralDrop?: boolean;
  accountLinked?: boolean;
  accountLinkUrl?: string;
  claimGuidance?: ClaimGuidance;
  eligibility?:
    | "eligible"
    | "account_not_linked"
    | "waiting_for_subscription"
    | "upcoming"
    | "expired"
    | "completed"
    | "no_rewards";
  eligibilityReason?: string;
  priority?: number;
  url?: string;
}

// A channel's public identity, looked up from its platform id.
export interface ChannelIdentity {
  login: string;
  displayName?: string;
  imageUrl?: string;
}

export interface ChannelCandidate {
  platform: Platform;
  username: string;
  // The channel's other names, lowercase. On Kick an account's name and its
  // channel's address can differ, and either one can be the `username`.
  aliases?: string[];
  displayName?: string;
  url: string;
  campaignId?: string;
  categoryId?: string;
  categoryName?: string;
  isAclMatch?: boolean;
  viewerCount?: number;
  title?: string;
  // Undefined until something has read it.
  language?: ChannelLanguage;
  // Kick: what the channel's own page said when it was last checked. It can
  // differ from `language`, which the stream lists decide; a change of it tells
  // that the streamer changed their language.
  pageLanguage?: ChannelLanguage;
  live?: boolean;
  profileImageUrl?: string;
  // Identifiers the tabless watcher needs to send watch heartbeats without a
  // tab. Populated by checkChannel when available: broadcastId is the Twitch
  // stream id (or Kick livestream id), channelId is the channel's user id.
  broadcastId?: string;
  channelId?: string;
}

export interface ChannelCheck {
  live: boolean;
  categoryMatches: boolean;
  // Undefined when the platform cannot confirm campaign availability. A
  // definitive false rejects the candidate; soft failures keep the existing
  // live/category validation path usable.
  campaignMatches?: boolean;
  // An offline check that a second, independent signal agrees with, such as
  // the platform pushing that the stream ended, or a listing that does not name
  // the channel two refreshes in a row. One such check ends the watch instead of
  // waiting for offlineRetryLimit consecutive ones.
  offlineConfirmed?: boolean;
  // Set when the platform gave no answer at all, so `live: false` is not a
  // reading of the channel.
  unanswered?: true;
  // Set for a live channel whose broadcast the platform did not name, so a
  // tabless watch may not be able to start on it.
  broadcastUnknown?: true;
  // The platform confirmed that no channel has this name. Unset when it did not
  // say, which is no evidence that there is one.
  notFound?: true;
  reason?: string;
  candidate: ChannelCandidate;
}

export interface SupplementalWatchTarget {
  id: string;
  channel: ChannelCandidate;
  tablessOnly: true;
}

export interface WatchSession {
  supplementalWatch?: { id: string; tablessOnly: true };
  platform: Platform;
  tabId?: number;
  tabManagedByExtension?: boolean;
  channel?: ChannelCandidate;
  campaignId?: string;
  rewardId?: string;
  startedAt?: string;
  // When the current watch tab was opened (or re-opened / re-navigated). Playback
  // telemetry only becomes meaningful once the page has had time to attach a
  // player, so the scheduler grants a grace period from this instant before it
  // starts counting unhealthy playback checks.
  watchTabOpenedAt?: string;
  lastCheckedAt?: string;
  offlineChecks: number;
  playbackChecks?: number;
  // Consecutive verification windows in which a healthy, category-matching watch
  // accrued no additional minutes, plus the reading they are compared against.
  // Trusting a discovery source means nothing else rejects such a channel, so
  // this is what rotates off one that never pays out (#400).
  noProgressChecks?: number;
  lastWatchedMinutes?: number;
  // The reward's minutes when this channel's watch began, so late progress still
  // shows that the channel earned (channelEarned in noProgressHold.ts).
  startMinutes?: number;
  // The channel earned during its watch. Kept because a later reading can be lower.
  earned?: true;
  // Channels the no-progress rotation moved this reward's watch away from
  // (lowercased logins), each held until `until` so a preferred channel that
  // does not pay out is not handed the watch straight back. The hold expires:
  // platforms report progress late, so a stall can also mark a channel that
  // earns. `stalls` counts this reward's stalls on the channel and doubles each
  // new hold; an entry outlives its hold for that, and goes once the channel
  // earns. `language` is the one the channel had when it stalled: enough stalls
  // in preferred languages set that preference aside for the reward. Absent
  // where that language earned, before the stall or since. Kept while
  // nothing is farmed, and cleared once a different campaign or reward is farmed.
  // A channel the user switched away from is held here too (#1456). That is not
  // a stall, so it leaves `stalls` alone.
  noProgressChannels?: {
    campaignId: string;
    rewardId: string;
    channels: Array<{
      login: string;
      until: string;
      stalls: number;
      language?: ChannelLanguage;
    }>;
  };
  // The user asked to move this drop, the reward of the campaign named here, off
  // the channel `from`, a lowercased login (#1456). Another drop is not moved
  // for it. `id` belongs to that press: only the process that took it knows the
  // id, so a request left in storage by one that is gone is ignored, and the
  // next tick removes it.
  channelSwitch?: { id: string; from: string; campaignId: string; rewardId: string };
  errorChecks?: number;
  retryAfter?: string;
  status: "idle" | "starting" | "watching" | "paused" | "error";
  message?: string;
  reasonCode?: WatchReasonCode;
  playback?: PlaybackTelemetry;
  // How the current channel is being watched. "tabless" sends API watch
  // heartbeats with no tab (low-resource mode); "tab" is the classic visible
  // muted tab. Absent means tab-based, preserving prior behavior.
  watchMode?: "tab" | "tabless";
  // True when tabless mode was wanted but we opened a tab anyway (because the
  // heartbeat kept failing). Keeps the channel on its tab until the fallback
  // expires or the channel switches.
  tablessFallback?: boolean;
  // When the current fallback began, and how many fallbacks this channel has
  // had without a healthy tabless heartbeat in between. Tabless is retried once
  // the fallback outlives a delay that doubles per attempt, up to a cap (#884).
  tablessFallbackAt?: string;
  tablessFallbackAttempts?: number;
  // Health of the tabless heartbeat. lastHeartbeatOk is whether the last watch
  // signal was accepted; heartbeatChecks counts consecutive unhealthy checks so
  // the scheduler can fall back to a real tab after tablessFallbackFailureLimit.
  lastHeartbeatAt?: string;
  lastHeartbeatOk?: boolean;
  heartbeatChecks?: number;
  tablessHeartbeat?: TablessHeartbeatCadence;
}

export interface TablessHeartbeatCadence {
  generation: number;
  contextKey: string;
  nextDueAt: string;
}

export type WatchReasonCode =
  | "supplemental_watch"
  | "eligible_campaign"
  | "watchlist_selected"
  | "no_eligible_channel"
  | "no_existing_session"
  | "manual_watch"
  | "manual_tab_close"
  // Inside the daily watch pause window (#1162).
  | "scheduled_pause"
  | "automation_disabled"
  | "platform_disabled"
  | "authentication_unhealthy"
  | "platform_backoff"
  | "platform_error"
  | "campaign_ineligible"
  | "channel_excluded"
  | "channel_offline"
  | "channel_mismatch"
  | "watch_unhealthy"
  | "no_progress"
  | "higher_priority_reward"
  | "higher_priority_watchlist"
  | "keeping_current_watch"
  | "keeping_watchlist"
  | "watch_requirement_completed"
  | "runtime_restart"
  | "target_changed"
  // The user asked for another channel (#1456).
  | "channel_switched"
  | "critical_failure"
  | "permission_missing";

export interface ManagedWatchTab {
  // An uncommitted or failed tab is only eligible for cleanup, never for reuse.
  pendingClose?: true;
  platform: Platform;
  tabId: number;
  channelUrl: string;
  ownedByExtension: true;
}

// The watch tab a host opened for the engine (#598: watch tabs are the host's
// WatchTabPort, not the platform adapter's).
export interface PreparedWatchTab {
  tabId: number;
  managedByExtension: boolean;
  managedTab?: ManagedWatchTab;
}

// Why a tab the engine held was closed (#598). Only a `user` close is the
// user's gesture; the others are the engine's own cleanup and must never be
// read as the user closing a farming tab.
export type TabClosureOrigin = "user" | "extension-cleanup" | "extension-recovery" | "host-restart";

export interface WatchTabOptions {
  muted: boolean;
  closeManagedTabs: boolean;
  keepVideosUnmuted: boolean;
  managedTab?: ManagedWatchTab;
  signal?: AbortSignal;
  // Recorded against the tab if stopping it closes it. Defaults to
  // "extension-cleanup".
  closureOrigin?: Exclude<TabClosureOrigin, "user">;
}

// A failed close or handoff leaves the session responsible for retrying the
// release. Keep the original ownership flag so a user's tab is never closed.
export type WatchTabStopOutcome = "stopped" | "still_open";

export interface ManagedPageContextTab {
  platform: Platform;
  tabId: number;
  originUrl: string;
  origin: string;
  ownedByExtension: true;
  // A temporary tab that needs cleanup before replacement.
  cleanupPending?: true;
  lastFallbackAt?: string;
  fallbackHost?: string;
  backgroundSuccesses?: number;
}

// The page-context tabs the engine holds, one per platform, as persisted in
// SchedulerState.managedPageContextTabs.
export type SchedulerManagedPageContexts = Partial<Record<Platform, ManagedPageContextTab>>;

// Recorded when the user closes an extension-owned watch tab. Closing the
// window LurkLoot opened is the most direct "stop" gesture available, so the
// scheduler treats it as an explicit per-platform pause until the user resumes
// from the popup. It never touches the user's enabled/running settings.
export interface ManualClosePauseState {
  platform: Platform;
  closedAt: string;
  channelUrl?: string;
}

export interface ManualWatchState {
  platform: Platform;
  tabId: number;
  checkedAt: string;
  active: boolean;
  channel?: ChannelCandidate;
}

// The one live strategy that ranks every campaign no pin or favourite game
// already placed. A strategy is always in effect: which campaigns are farmed at
// all is the reward filter's per-group choice (#932), not a mode. Reward type
// order is the reward filter's kindOrder, applied before the strategy.
export type PriorityMode = "ending_soonest" | "lowest_availability";

// Per-platform reward filter: which reward kinds a platform farms, and how
// subscription rewards are treated. A campaign is farmed toward its matching
// rewards and the rewards they wait on, so it is done once those are earned,
// whatever else it offers.
export type RewardKind = "item" | "badge" | "emote";
export type SubscriptionRewardMode = "include" | "skip" | "only";
export interface RewardFilter {
  // Reward kinds farmed from campaigns that are neither pinned nor of a
  // favourite game.
  kinds: RewardKind[];
  subscriptions: SubscriptionRewardMode;
  // Reward kinds farmed from pinned campaigns, and from campaigns of a
  // favourite game (#932). A campaign uses its Queue group's list. An empty
  // list farms nothing from that group: only pins, say, is empty favourite and
  // other lists (it replaced farmPinnedOnly in schema 12).
  pinnedKinds: RewardKind[];
  favouriteKinds: RewardKind[];
  // Reward type order (#1189): when set, campaigns that are not pinned go
  // first by the best reward kind they can earn now, in this order, before
  // the live strategy. Absent means off. It holds every kind the platform has.
  kindOrder?: RewardKind[];
}
export type RewardFilterMiss = "kind" | "subscription";

// What a platform does with campaigns whose account is not linked:
// - "include": farm them, ranked like any other campaign;
// - "skip": never farm them (a pin does not change that);
// - "last": farm them only after every linked campaign, unless the user pinned
//   the campaign or starred its game, which keep their own rank.
export type UnlinkedCampaignMode = "include" | "skip" | "last";

// Visibility categories for the Drops list. A campaign in one of these states is
// only shown when its toggle is on; campaigns in none of them are always shown.
// Filter keys that gate farming: the engine's isEligible consults exactly these.
export type FarmingFilterKey = "notLinked" | "subscription";
// Filter keys that only decide what the Drops list shows. `excluded` is here
// deliberately: exclusion is already enforced for farming by excludedCampaignIds,
// so a farming key named `excluded` would have to mean "farm what I excluded".
export type DisplayFilterKey = "upcoming" | "expired" | "excluded" | "finished";
export type CampaignFilterKey = FarmingFilterKey | DisplayFilterKey;

export interface PlaybackTelemetry {
  platform: Platform;
  checkedAt: string;
  videoCount: number;
  mutedVideoCount: number;
  unmutedVideoCount: number;
  playingVideoCount: number;
  blockedPlaybackCount: number;
  documentHidden: boolean;
  adActive?: boolean;
  readyState?: number;
  currentTime?: number;
  duration?: number;
}

// How aggressively the managed watch tab is brought to focus while an ad is
// rolling, so the ad countdown (driven by requestAnimationFrame, which the
// browser throttles in background tabs/windows) keeps progressing.
export type AdFocusMode = "none" | "tab" | "window";

export type SupportedLocale =
  | "en"
  | "es"
  | "fr"
  | "it"
  | "ru"
  | "de"
  | "zh_CN"
  | "hi"
  | "pt_BR"
  | "ar"
  | "tr"
  | "ja"
  | "id"
  | "pl"
  | "ko"
  | "uk"
  | "cs"
  | "fa";

export type LanguageOverride = "browser" | SupportedLocale;

// A category (Twitch/Kick call it a game/category) the user has picked to farm.
// We store the name alongside the id because a picked category may not appear in
// any current campaign, so the UI must render it without one. `id` matches the
// platform's category/game id; `name` is matched too as a fallback.
export interface CategorySelection {
  id: string;
  name: string;
  imageUrl?: string;
}

// How `categories` is interpreted. Both modes keep the same list, so the user's
// selection survives a mode switch untouched:
// - "all": every category is farmable; the list is retained but inactive.
// - "include": only listed categories are farmed (an empty list farms nothing).
// Neither mode ranks: list position has no scheduling effect. A category the
// user wants ranked goes in favouriteCategories, and one they never want farmed
// goes in blockedCategories, which applies in both modes.
export type CategoryMode = "all" | "include";

// Which campaigns are farmed. Both modes keep the user's picks and exclusions:
// - "all": every campaign that is not excluded.
// - "picked": only campaigns in pickedCampaignIds.
export type CampaignMode = "all" | "picked";

// Chat presence (docs/superpowers/specs/2026-10-05-chat-presence-design.md):
// whether LurkLoot is in the watched channel's chat. Runtime only; attached to
// snapshots, never persisted.
export type ChatPresenceState = "left" | "joining" | "joined" | "error" | "blocked";
export type ChatPresenceBlockReason =
  | "auth"
  | "origin-rejected"
  | "unsupported-provider"
  | "capability-absent";
export interface ChatPresenceStatus {
  state: ChatPresenceState;
  channel?: string;
  reason?: ChatPresenceBlockReason;
}

// One reward the user skipped, by its campaign and its own id: a benefit can be
// shared by several rewards of a campaign.
export interface SkippedReward {
  campaignId: string;
  rewardId: string;
  // When the campaign ends, as last known. Long past it, a campaign that is no
  // longer listed is gone, and the skip with it (refreshSkippedRewards).
  endsAt?: string;
}

export interface PlatformSettings {
  enabled: boolean;
  watchSourcePriority: WatchSourceId[];
  watchlistChannels: string[];
  channelPointGoals?: Record<string, number>;
  deprioritizeCompletedGoals?: boolean;
  excludedChannels?: string[];
  categoryMode: CategoryMode;
  // Eligibility, like categoryMode: a campaign with no reward the filter allows
  // stays listed, skipped with the reason. Per platform, as each platform has
  // its own Queue and its own reward kinds.
  rewardFilter: RewardFilter;
  // Ordered ids of this platform's campaigns the user placed by hand. Sparse by
  // design: dragging one campaign pins that campaign and leaves every other one
  // to the tiers below. Per platform since schema version 11 (#930).
  campaignPins: string[];
  // This platform's campaigns the user excluded: never farmed.
  excludedCampaignIds: string[];
  campaignMode: CampaignMode;
  // This platform's campaigns the user picked. Read only while campaignMode is
  // "picked", and an exclusion wins over a pick. Changed through campaignPicks.ts.
  pickedCampaignIds: string[];
  // This platform's campaigns with no linked account (real on Kick, which
  // accrues watch progress before linking): farmed, skipped or farmed last.
  unlinkedCampaigns: UnlinkedCampaignMode;
  categories: CategorySelection[];
  // Ordered. Campaigns of these categories rank above the live strategy, below
  // pinned campaigns. Purely a ranking mark: it never makes a campaign farmable
  // that eligibility rejected.
  favouriteCategories: CategorySelection[];
  // Never farmed, in either categoryMode. A blocked category keeps any star and
  // list membership it had, so unblocking restores the previous state.
  blockedCategories: CategorySelection[];
  // "<campaignId>:<rewardId>" of subscription rewards the user marked as
  // subscribed. Lurkloot then treats that reward's subscription as detected
  // (docs/superpowers/specs/2026-10-03-subscription-marks-design.md).
  subscribedRewardMarks?: string[];
  // Rewards the user skipped: left out of farming like a type Rewards to farm
  // leaves out (campaignRewardFilter). Changed through skippedRewards.ts.
  skippedRewards?: SkippedReward[];
  // Join the chat of every channel watched tablessly on this platform, so the
  // account appears in its chatter list. Off by default. Providers that need
  // chat presence (NoPixelV) join it regardless.
  alwaysEnterChat?: boolean;
}

// Per-platform settings carry the claim toggles that only make sense on that
// platform, so the type never advertises a knob the platform ignores.
// "picked": only channels the user turned on. "watchlist": every Watchlist
// channel too. "all": every streak the platform lists.
export type WatchStreakDefault = "picked" | "watchlist" | "all";

export interface TwitchPlatformSettings extends PlatformSettings {
  autoClaimChannelPoints: boolean;
  // Advanced: require DropsHighlightService_AvailableDrops to list a campaign
  // before farming it on a channel. Off by default — see #400 and
  // TwitchAdapterOptions.strictCampaignAvailability.
  strictCampaignAvailability: boolean;
  // Let a campaign about to end go ahead of an open once-a-day reward window
  // (#1118) when waiting out that window's watch time today would make it miss
  // a reward it can still finish now. Off by default: an open window always
  // goes first. See rankCampaigns.
  endingBeforeDailyRewards: boolean;
  // Advanced: claim channel-point bonuses from Twitch's live Hermes
  // notification. On by default. Off restores the one-minute ChannelPointsContext
  // alarm as the only dedicated claim trigger. See #529.
  channelPointsPushClaim: boolean;
  // Join the raids of the channel LurkLoot is watching, once each, from the same
  // live connection (#1457). Off by default: nobody has confirmed that Twitch
  // pays the bonus without a player on the raided channel.
  joinRaids: boolean;
  // Which channels' watch streaks are kept unless the user switched one by hand
  // (#1272, packages/shared/src/watchStreaks.ts).
  watchStreakDefault: WatchStreakDefault;
  // Lowercase logins turned on, and off, by hand. A login is in at most one.
  watchStreakChannels: string[];
  watchStreakIgnoredChannels: string[];
  // Also watch the next live Watchlist channel for channel points while another
  // channel is being watched (#1458). Off by default. It only ever gets a place
  // neither the watched channel nor a due streak needs.
  watchlistSecondChannel: boolean;
}

export interface KickPlatformSettings extends PlatformSettings {
  autoClaimChallenges: boolean;
}

export interface PlatformSettingsByPlatform {
  twitch: TwitchPlatformSettings;
  kick: KickPlatformSettings;
}

export interface TwitchCompatibilitySettings {
  profile: string;
  heartbeatTransport: string;
  inventoryQueryVersion: string;
}

export interface KickCompatibilitySettings {
  profile: string;
  claimLinkHandling: string;
}

export interface CompatibilitySettings {
  twitch: TwitchCompatibilitySettings;
  kick: KickCompatibilitySettings;
}

// The universal settings contract the farming engine (packages/core) consumes.
// Host-agnostic: every field here does something during a scheduler tick on any
// host (extension or CLI). Host-only knobs (browser tab policy, popup UI) live on
// ExtensionSettings below, never here.
export interface EngineSettings {
  // There is deliberately no global `running` flag. Farming is active for a
  // platform when that platform is enabled, and nothing else — see
  // isFarmingActive(). A separate master switch used to drift out of step with
  // the per-platform flags (the popup rendered `running && enabled`, so a
  // cleared master hid still-enabled platforms and re-enabling one resurrected
  // the others), and autoStartDropFarming now expresses "do not resume on
  // restart" by clearing the per-platform flags instead.
  autoClaim: boolean;
  // Low-resource mode: farm by sending watch signals instead of opening a
  // video tab. Twitch uses API heartbeats; Kick uses a viewer WebSocket. Falls
  // back to a tab automatically if heartbeats stop earning.
  tablessMode: boolean;
  pauseOnManualWatch: boolean;
  notifyRewardEarned: boolean;
  // Limits every alert notifyRewardEarned controls to favourite (starred) games,
  // by the same rule that ranks them (favouriteCategoryIndex). Pins do not count.
  // An alert about no game at all, such as a Kick challenge, is left out.
  notifyRewardEarnedFavouritesOnly: boolean;
  notifyNoDropsLeft: boolean;
  // A Watchlist balance on either platform that reaches its channelPointGoals target.
  notifyChannelPointGoals: boolean;
  // An account that has to sign in again, and a platform whose farming the
  // critical failure detector flagged.
  notifyProblems: boolean;
  autoStartDropFarming: boolean;
  /** @deprecated Compatibility input for profiles without watchSourcePriority. */
  idleWatchlistFallbackOnly: boolean;
  // Ranks Watchlist and followed channels ahead of anonymous directory
  // channels when picking who to farm a campaign on (see chooseCampaignDecision
  // in the scheduler). Off reverts to viewer-count-only ordering and skips the
  // adapter's followed-channel lookup entirely, so a platform/account that never
  // wants the extra request can turn it off.
  preferKnownChannels: boolean;
  // Stream languages in the user's order, at most three (streamLanguages.ts).
  // Ranks a campaign's channels after preferKnownChannels and before viewer
  // count, never a filter. Empty adds no request to discovery.
  preferredStreamLanguages: StreamLanguage[];
  priorityMode: PriorityMode;
  platform: PlatformSettingsByPlatform;
  compatibility: CompatibilitySettings;
  twitchExtensions: TwitchExtensionsSettings;
  offlineRetryLimit: number;
  // Consecutive failed tabless heartbeats before falling back to a watch tab.
  tablessFallbackFailureLimit: number;
  pollIntervalMinutes: number;
  // Bounded post-claim handoff. After a reward is claimed, re-run discovery for
  // that platform on this cadence until the next eligible reward appears, then
  // transmit immediately instead of waiting for the fixed one-minute watch
  // alarm. Only platforms whose adapter sets supportsPostClaimHandoff use it.
  // The same switch and limits cover the reads of a watched reward that is
  // about to be full, on platforms whose adapter has readWatchedMinutes.
  postClaimHandoff: boolean;
  postClaimHandoffIntervalSeconds: number;
  postClaimHandoffMaxSeconds: number;
  skipUnfinishableRewards: boolean;
  deadlineSafetyMarginMinutes: number;
  // Display only: list a campaign as Completed (Finished) once every reward its
  // Rewards to farm choices cover is obtained, even with other rewards left
  // that those choices skip. Off lists it there only when every reward is
  // claimed. Nothing that farms or claims reads it (see campaignSection).
  completedByRewardFilter: boolean;
  // Keep a copy of each campaign earned from once the platform stops reporting
  // it, so Completed still lists it (SchedulerState.campaignHistory). Off keeps
  // none, deletes the kept ones as it is saved, and Completed lists only what
  // the platform reports. Nothing that farms or claims reads it.
  keepFinishedCampaigns: boolean;
  // Kill switch for the critical-failure detector and its popup prompt. On by
  // default; thresholds themselves are fixed constants in core.
  criticalFailurePromptEnabled: boolean;
  // The optional daily window when watching pauses on every platform (#1162).
  // See watchPauseSchedule.ts for its time-zone and daylight-saving rules.
  watchPauseSchedule: WatchPauseSchedule;
  // The notification channels that also receive the reward and no-drops
  // alerts (#1214), one entry per channel in notificationChannels.ts, such as
  // `discord.webhookUrl` ("" for off). Only hosts that declare the
  // notificationChannels capability (the command-line ones) send to them. A
  // channel's setup is a credential, so the whole block is never exported,
  // never imported, and its secret fields are masked wherever a host prints
  // settings.
  notifications: NotificationSettings;
}

// The browser extension's full settings schema: the engine contract plus the
// host-only knobs the engine never reads. Tab policy (mute / ad focus / auto-close
// / keep-unmuted) is supplied to the engine through the injected WatchTabPort and
// applyAdFocus, not read from settings by the engine; popup UI state (i18n, rate
// nudge) is pure host state.
export type TwitchExtensionProviderId = "nopixel" | "fortnite" | "alienware";
export type TwitchExtensionStatus =
  | "idle"
  | "discovering"
  | "connecting"
  | "farming"
  | "complete"
  | "unavailable"
  | "error";
export type TwitchExtensionReasonCode =
  | "disabled"
  | "permission-required"
  | "auth-required"
  | "identity-required"
  // `not-installed`: the watched channel doesn't have the provider's extension
  // at all; `channel-ineligible` is the vendor's own answer (#728).
  | "channel-required"
  | "not-installed"
  | "channel-ineligible"
  | "channel-not-connected"
  | "watchtime"
  | "giveaway"
  | "collecting"
  | "phase-closed"
  | "rewards-complete"
  | "transport-error"
  | "compatibility-error"
  | "provider-error"
  | "connecting";
export interface TwitchExtensionReport {
  status: TwitchExtensionStatus;
  reasonCode: TwitchExtensionReasonCode;
  progress: {
    // `daily-arp`: Alienware Arena points earned today toward the daily cap.
    key: "daily-pack" | "phase-captures" | "phase-score" | "rewards" | "daily-arp";
    earned: number;
    required: number;
  }[];
  pending: {
    key: "giveaway" | "participation" | "completion" | "takeover" | "account-link";
    state: "open" | "done" | "blocked";
  }[];
}
export interface TwitchExtensionSummary extends TwitchExtensionReport {
  channel?: { username: string; displayName?: string };
  updatedAt: string;
  retryAfter?: string;
}
export interface TwitchExtensionsSettings {
  nopixel: { enabled: boolean; autoOpenPacks: boolean };
  fortnite: { enabled: boolean; allowTakeovers: boolean };
  alienware: { enabled: boolean };
}

export interface ExtensionSettings extends EngineSettings {
  // Number of committed Kick scheduler cycles using direct background fetches
  // required before an extension-owned fallback page is closed.
  kickPageContextRecoverySuccesses: number;
  muteFarmingTabs: boolean;
  keepFarmingVideosUnmuted: boolean;
  autoCloseFinishedDrops: boolean;
  adFocusMode: AdFocusMode;
  languageOverride: LanguageOverride;
  rateNudgeStatus: RateNudgeStatus;
  githubStarNudgeStatus: GithubStarNudgeStatus;
  kofiNudgeDismissed: boolean;
  showTips: boolean;
  // Extension-only persistence policy. Normal farming activity is always
  // recorded; this opt-in adds lower-level technical diagnostics.
  diagnosticLogging: boolean;
  // Shows a Lurkloot button on twitch.tv/kick.com that opens the popup in a
  // draggable panel on the page. Requires opt-in on new installations.
  showInPagePanel: boolean;
}

// A reward claim Lurkloot keeps after it deleted the campaign.
export type ClaimedRewardRecord = Pick<DropReward, "id" | "claimKey" | "claimId">;

// A campaign the user removed from Completed (#1238), and the claims that tell
// it is finished should the platform stop reporting them. The id names the
// campaign and the account it was removed on (accountCampaignKey in
// campaignFilters.ts). A record without an account (one made before records
// were kept per account, or while no account was known) applies to every
// account.
export interface RemovedCampaign {
  id: string;
  claimed: ClaimedRewardRecord[];
}

// A campaign kept after the platform stopped reporting it (campaignHistory),
// without its channel list, and the campaign owner key (ID or login fallback).
export interface CampaignHistoryEntry {
  campaign: DropCampaign;
  accountId?: string;
}

// A completed reward that came with a code (#1454). The code itself is worth
// something to whoever has it, so it is never kept: it is asked for again each
// time the user wants it.
export interface RewardCodeRecord {
  campaignId: string;
  rewardId: string;
  rewardName: string;
  gameName?: string;
  // The categories of its campaign, kept because the campaign may be gone by the
  // reminder. They match the user's category lists; gameName is only to show.
  categories?: CampaignCategory[];
  // Where the code is redeemed. https only, and never one that holds the code.
  redeemUrl?: string;
  // When the code was found, and when it expires, if it does.
  foundAt?: string;
  expiresAt?: string;
  // The user's word that they redeemed it.
  redeemedAt?: string;
  // When the reminder for it was raised. There is one per code.
  remindedAt?: string;
  // Since when the inventory no longer lists it. It is hidden, but its marks
  // are kept for a while in case it comes back.
  missingSince?: string;
}

// What asking about one completed reward has led to so far.
export interface RewardCodeProgress {
  // Answers that count towards giving up on it.
  attempts: number;
  askedAt?: string;
  // The platform refused the last question about it.
  refused?: true;
  // Its campaign is known to give a code.
  coded?: true;
  // Not asked about again.
  done?: true;
}

// The codes of one account. A list of another account replaces it.
export interface RewardCodeList {
  accountId: string;
  // Stamped before every read, so one that fails or is cut short is not
  // repeated at once.
  checkedAt: string;
  // Reads in a row the platform did not answer. Absent after one it did.
  failures?: number;
  records: RewardCodeRecord[];
  // By rewardCodeKey: the rewards asked about, or never worth asking about.
  progress?: Record<string, RewardCodeProgress>;
}

export interface SchedulerState {
  // Host transient summaries are attached to snapshots, not restored as an
  // active provider session. Provider credentials never belong in this state.
  twitchExtensions?: Partial<Record<TwitchExtensionProviderId, TwitchExtensionSummary>>;
  // Live chat presence per platform, attached to snapshots like the
  // twitchExtensions summaries. Never persisted or restored.
  chatPresence?: Partial<Record<Platform, ChatPresenceStatus>>;
  sessions: Record<Platform, WatchSession>;
  authHealth: Record<Platform, PlatformAuthHealth>;
  // Per-platform critical-failure detection. Persisted so the flag survives an
  // MV3 service-worker restart; its counters are reset on restore.
  criticalHealth?: Partial<Record<Platform, CriticalHealthState>>;
  problemAlerts?: Partial<Record<Platform, PlatformProblemAlerts>>;
  managedWatchTabs?: Partial<Record<Platform, ManagedWatchTab>>;
  managedPageContextTabs?: Partial<Record<Platform, ManagedPageContextTab>>;
  manualWatch?: Partial<Record<Platform, ManualWatchState>>;
  manualWatchTabs?: Partial<Record<Platform, Record<string, ManualWatchState>>>;
  // Platforms paused because the user manually closed their managed watch tab.
  // Cleared only by an explicit resume from the popup/CLI host.
  manualClosePause?: Partial<Record<Platform, ManualClosePauseState>>;
  // Last time each platform's account-level gamification endpoints were polled.
  // Persisted because adapters are rebuilt every tick, so an in-memory throttle
  // would never survive to the next one.
  gamification?: Partial<Record<Platform, { lastCheckedAt: string }>>;
  // The open farming session per platform: from the platform's farming being
  // enabled until it is disabled, surviving restarts. Written only by the
  // controller's farming-session reconcile (settings commits and startup).
  farmingSessions?: Partial<Record<Platform, { id: string; startedAt: string }>>;
  // The signed-in account's own progress on its platform, polled on its own
  // stamp (independent of challenge claiming) and shown beside the platform's
  // switch. `progress` is the last good read: a failed poll only moves the stamp.
  accountProgress?: Partial<Record<Platform, AccountProgressPoll>>;
  // Whether each Watchlist channel is live, read on its own job for the
  // Watchlist's badges. Display only: farming never reads it.
  watchlistStatus?: Partial<Record<Platform, WatchlistStatusPoll>>;
  // The account's channel points on each Watchlist channel, read and written
  // only by the channel points balance service. Display only.
  channelPointsBalances?: Partial<Record<Platform, ChannelPointsBalances>>;
  campaignSearchBackoffs?: Partial<Record<Platform, CampaignSearchBackoff>>;
  // Campaigns whose watch time is not credited, and until when each is set
  // aside (#1448). Kept across restarts, so one does not start over.
  campaignHolds?: Partial<Record<Platform, CampaignHold[]>>;
  campaigns: Record<Platform, DropCampaign[]>;
  // Campaigns the user removed from Completed for good. While one is finished
  // or expired it is never stored in `campaigns` again. Kept through a reset of
  // Lurkloot, and never pruned: a pruned one would come back.
  removedCampaigns?: Partial<Record<Platform, RemovedCampaign[]>>;
  // When each reward was first stored as obtained, by platform, account, campaign id and
  // reward id: the record DropReward.obtainedAt is filled from. Kept apart from
  // `campaigns`, which every refresh replaces and the scheduler empties while a
  // platform is signed out or paused. Written only by stampObtainedRewards.
  obtainedRewardTimes?: ObtainedRewardTimes;
  // Campaigns the platform stopped reporting after the account earned from
  // them, so Completed still lists them: up to 100 per platform, never one that
  // `campaigns` holds, and none while keepFinishedCampaigns is off. Written only
  // by recordCampaignHistory and by removals from Completed; farming never
  // reads it.
  campaignHistory?: Partial<Record<Platform, CampaignHistoryEntry[]>>;
  // The account the stored campaigns of each platform belong to, so a campaign
  // that leaves for campaignHistory is kept under it. Refreshes supply the owner alongside the
  // list. Local edits and auth checks preserve it until the next refresh.
  campaignAccounts?: Partial<Record<Platform, string>>;
  deadlineInfeasibleRewardIds?: Partial<Record<Platform, string[]>>;
  // Watch-streak attempts and their day history (#1272), read and written only
  // by the streak lane. Runtime only: never exported with the settings.
  watchStreaks?: Partial<Record<Platform, WatchStreakState>>;
  // The platform's own list of the account's watch streaks, read and written
  // only by the streak lane (#1272).
  watchStreakLists?: Partial<Record<Platform, WatchStreakList>>;
  // The Watchlist channel watched beside the farmed one (#1458), or the last one
  // that was. Read and written only by the streak lane.
  secondChannels?: Partial<Record<Platform, SecondChannelWatch>>;
  // The last raids LurkLoot asked to join, newest last, so a raid is never
  // joined twice across a reconnect or a restart (#1457). Written only by the
  // channel-points service, before it sends the request.
  raidJoins?: Partial<Record<Platform, string[]>>;
  // The rewards of each platform's account that come with a code, without the
  // code. Written only by the reward-code service (#1454).
  rewardCodes?: Partial<Record<Platform, RewardCodeList>>;
  lastTickAt?: string;
  // ISO timestamp recorded once by the background on install; drives the
  // time-based rate/review nudge. Undefined means "unknown" (pre-feature state).
  installedAt?: string;
}

// Account progress is whatever a platform itself tracks for the viewer, so each
// platform gets its own member with its own semantics; nothing outside that
// platform's adapter and its popup view reads the fields. Kick: the global
// viewer level earned by watch time, and the daily streak.
export interface KickAccountProgress {
  platform: "kick";
  level: number;
  // XP earned inside the current level, and still needed to reach the next.
  progressXp: number;
  xpToNextLevel: number;
  // Undefined when the streak could not be read; the level still stands.
  streak?: KickStreak;
  // Today's streak-keeping reward. Undefined when it could not be read.
  dailyReward?: KickDailyReward;
}

// One day of Kick's streak window, as Kick reports it: "claimed" and
// "recharged" days are kept, "pending" is today before its reward is claimed,
// "future" is still ahead, and "missing" is a day that was lost.
export type KickStreakDayStatus = "claimed" | "recharged" | "pending" | "future" | "missing";

export interface KickStreakDay {
  // The day's place in the run (Kick's streak_number).
  number: number;
  status: KickStreakDayStatus;
}

// Kick's daily streak (web.kick.com/api/v1/gamification/streak). A day is kept
// by claiming the daily reward; a recharge can save a run after missed days.
export interface KickStreak {
  // Kick's current_streak: the days in the run, today's only once it is claimed.
  length: number;
  // Kick's current window, padded with upcoming days to its full width.
  days: KickStreakDay[];
  // Recharges the account holds.
  recharges: number;
  // The day before today was missed, so the run ends unless it is recharged.
  broken: boolean;
  // Days a recharge would restore, when Kick offers one now.
  rechargeableDays?: number;
}

// The daily challenge whose claim keeps the streak, read from Kick's challenge
// list (contributes_to_streak).
export interface KickDailyReward {
  // Watch minutes counted toward it today, and the minutes it needs.
  progressMinutes: number;
  thresholdMinutes: number;
  claimed: boolean;
}

export type PlatformAccountProgress = KickAccountProgress;

// One Watchlist channel's stream, as the platform reported it.
export interface WatchlistChannelStatus {
  live: boolean;
  // The platform confirmed that no channel has this name. Only Kick says so.
  notFound?: true;
  // The channel's page (https), when it is not the one its name gives.
  url?: string;
  // The channel's other names (`ChannelCandidate.aliases`).
  aliases?: string[];
  displayName?: string;
  categoryName?: string;
  viewerCount?: number;
  // The channel's profile picture (https), when the platform sent one. The
  // entry keeps it as its own `imageUrl` rather than in `status`.
  imageUrl?: string;
  // The live channel's id and stream, where the platform's answer has them. A
  // watch event needs both (#1458).
  channelId?: string;
  stream?: WatchStreakStream;
}

export interface WatchlistChannelStatusEntry {
  // When the channel was last asked about, answered or not.
  checkedAt: string;
  // The last answer. Unset when the channel has not been answered yet, or its
  // last answer is too old to show: the row then shows no badge rather than a
  // guess.
  status?: WatchlistChannelStatus;
  // When `status` was read.
  fetchedAt?: string;
  // The channel's last known profile picture (https). Unlike `status` it does
  // not go stale: it stays while the channel is in the Watchlist, and a newer
  // answer replaces it.
  imageUrl?: string;
  // Whether the channel has channel points turned on, from its own lookup.
  // Unset until one has answered. Like the picture it does not go stale: it
  // stays until a newer answer says otherwise.
  pointsEnabled?: boolean;
  // When channel points were last asked about, answered or not.
  pointsCheckedAt?: string;
}

// One of the account's watch streaks, as the platform itself reports it (#1272).
export interface WatchStreakStream {
  broadcastId: string;
  startedAt?: string;
  gameId?: string;
  gameName?: string;
}

export interface WatchStreakEntry {
  channelId: string;
  // Lowercase.
  login: string;
  displayName?: string;
  imageUrl?: string;
  count: number;
  // When the platform last counted a stream toward it.
  countedAt?: string;
  // The platform says it still needs a watch. Says nothing about being live.
  due: boolean;
  // Whether the account follows the channel. Unset when the platform did not say.
  followed?: boolean;
  // Present while the channel is live.
  stream?: WatchStreakStream;
}

export interface WatchStreakList {
  // The account the entries belong to. Entries never cross accounts.
  accountId: string;
  // Stamped on every attempt, so a failing read is retried on the next interval.
  checkedAt: string;
  // When `entries` was read. Unset until a read has worked.
  fetchedAt?: string;
  // When every entry's `followed` was last looked up. Unset until one worked.
  followsCheckedAt?: string;
  entries: WatchStreakEntry[];
}

export interface WatchlistStatusPoll {
  // Stamped on every attempt, so a failing read is retried on the next interval.
  lastCheckedAt: string;
  // Keyed by lowercase login; only channels still in the Watchlist.
  channels: Record<string, WatchlistChannelStatusEntry>;
}

// What is known of the account's channel points on one Watchlist channel.
export interface ChannelPointsBalanceEntry {
  // When the channel was last asked about, answered or not.
  checkedAt: string;
  // The last balance the platform gave. Zero is a balance. Unset until one was
  // read, and once the platform says the channel has no points.
  points?: number;
  // When `points` or `noPoints` was read. Older than `checkedAt` when the last
  // read failed.
  fetchedAt?: string;
  // The platform answered that the channel has no channel points.
  noPoints?: true;
  // The platform's id for the channel, when it gives one: live events name
  // the channel by it alone.
  channelId?: string;
}

export interface ChannelPointsBalances {
  // The account the balances belong to. They never cross accounts.
  accountId: string;
  // Nothing is asked before this: set when a read failed or was refused.
  retryAt?: string;
  // Keyed by lowercase login; only channels still in the Watchlist.
  channels: Record<string, ChannelPointsBalanceEntry>;
}

export interface AccountProgressPoll {
  // Stamped on every attempt, so a failing endpoint is retried on the next
  // interval rather than on every tick.
  lastCheckedAt: string;
  progress?: PlatformAccountProgress;
  // When `progress` was read.
  fetchedAt?: string;
}

export interface CampaignSearchBackoff {
  campaignId: string;
  retryAt: string;
  fingerprint: string;
}

// A campaign being watched whose reward is not credited (#1448), kept from the
// first watched minute that credited nothing until one is credited. Once the
// evidence is enough, the campaign is set aside until `until`: every other
// campaign goes first. Read through campaignHolds.ts in shared; the scheduler
// is the only writer.
export interface CampaignHold {
  campaignId: string;
  // The reward that was being earned.
  rewardId: string;
  accountId?: string;
  // When the campaign ends, or a day after its last watch or hold when it has no
  // end date. Until then a refresh that misses it changes nothing.
  endsAt?: string;
  // The highest reading of each of its rewards, by id. Only a higher one is
  // credit, on whichever reward: a reading can drop when it comes from the
  // platform's slower inventory, as it does once the watch leaves.
  watched: Record<string, number>;
  // The highest of the lower readings of the reward.
  lowerMinutes?: number;
  // Watch time that credited nothing since the last hold ended, as of the last
  // good reading. Minutes behind a lower reading count for less.
  uncreditedMs: number;
  // Watch time since the last good reading, which the next one decides about.
  uncheckedMs?: number;
  // Channels it was watched on without credit (lowercased logins), tried after
  // the ones that were not, so each new round goes on where the last ended.
  channels: string[];
  // How often it was set aside. Each new hold is twice as long as the last.
  holds: number;
  until?: string;
  // No campaign on the platform was credited since its last hold began, so the
  // platform can be the cause and not the campaign.
  maybeOutage?: true;
  // A hold ended early once because of that. Only once until it is credited, so
  // campaigns that really credit nothing do not keep ending each other's holds.
  retriedEarly?: true;
  // The pins above the campaign, absent when it is not pinned. The user moving
  // it up ends the hold.
  pinsAbove?: string[];
}

export interface WatchDecision {
  platform: Platform;
  action: "watch" | "fallback" | "idle";
  campaign?: DropCampaign;
  reward?: DropReward;
  channel?: ChannelCandidate;
  reason: string;
  reasonCode: WatchReasonCode;
}

// One try at keeping a channel's watch streak (#1272,
// packages/core/src/core/watchStreaks.ts). Only the latest one per account and
// channel is stored.
// "credited": the platform counted the stream.
// "not_confirmed": every round of watch events ran out without that.
export type WatchStreakOutcome = "pending" | "credited" | "not_confirmed";

export interface WatchStreakAttempt {
  accountId: string;
  channelId: string;
  broadcastId: string;
  // Lowercased login. Identity is the ids above.
  username: string;
  outcome: WatchStreakOutcome;
  // The platform's count and stamp when the attempt started: a later stamp or a
  // higher count means it was counted.
  startCount: number;
  startCountedAt?: string;
  // Watch events sent, over every round.
  sent: number;
  lastSentAt?: string;
  // After a round that failed: the attempt rests until then.
  retryAt?: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

// A Watchlist channel watched for channel points beside the farmed one (#1458,
// packages/core/src/core/secondChannel.ts).
export interface SecondChannelWatch {
  accountId: string;
  channelId: string;
  // Lowercase.
  login: string;
  displayName?: string;
  // Watch events attempted since this channel was chosen, and the last one's
  // time. Stored before the event goes out, so a failed one counts too.
  sent: number;
  lastSentAt: string;
}

export interface WatchStreakState {
  attempts: WatchStreakAttempt[];
  // What Lurkloot saw of each kept channel, per local day, kept for
  // WATCH_STREAK_HISTORY_DAYS. Keyed by lowercased login, then YYYY-MM-DD. A
  // record of Lurkloot's own attempts, not the platform's streak count.
  history?: Record<string, Record<string, WatchStreakDayOutcome>>;
}

// One channel's day in the streak history: "credited" when any attempt that
// day was paid out, "missed" when attempts that day ended without a payout.
export type WatchStreakDayOutcome = "credited" | "missed";
