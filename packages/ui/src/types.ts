import type { PreferenceStore } from "@lurkloot/shared/preferences";
import type { ChannelPointsBalanceView } from "@lurkloot/shared/channelPointsBalances";
import type { WatchStreakRow } from "@lurkloot/shared/watchStreaks";
import type {
  AccountKeys,
  CliCredentialBlob,
  RuntimeMessage,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import type {
  LanguageOverride,
  CampaignLaneChoice,
  CategorySelection,
  ClaimGuidance,
  CompatibilitySettings,
  DropCampaign,
  Platform,
  RewardFilter,
  RewardKind,
  RewardRequirementType,
  RewardStatus,
  SupportedLocale,
  TwitchExtensionProviderId,
} from "@lurkloot/shared/models";
import type { NotificationChannelId } from "@lurkloot/shared/notificationChannels";
import type { SettingsExportPayload } from "@lurkloot/shared/settingsExport";
import type { CampaignFarmingEvaluation } from "@lurkloot/shared/campaignFarming";
import type { CampaignSection } from "@lurkloot/shared/campaignFilters";
import type { CampaignRankTier, RankRule } from "@lurkloot/shared/ranking";
import type { CampaignRewardKind } from "@lurkloot/shared/rewardFilter";
import type { PopupView } from "./shell";
import type { PopupHostCapabilities } from "./hostCapabilities";

export type CompatibilityLifecycle = "recommended" | "legacy" | "experimental";
export interface CompatibilityOptionMetadata {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly lifecycle: CompatibilityLifecycle;
  readonly hosts: readonly string[];
  readonly identities?: readonly string[];
  // Set on superseded options: the id that replaces this one. Surfaced so a
  // legacy selection says what to move to.
  readonly replacement?: string;
}
export interface PopupCompatibilityRegistry {
  readonly twitch: {
    readonly profiles: Readonly<Record<string, CompatibilityOptionMetadata>>;
    readonly heartbeat: Readonly<Record<string, CompatibilityOptionMetadata>>;
    readonly inventory: Readonly<Record<string, CompatibilityOptionMetadata>>;
  };
  readonly kick: {
    readonly profiles: Readonly<Record<string, CompatibilityOptionMetadata>>;
    readonly claim: Readonly<Record<string, CompatibilityOptionMetadata>>;
  };
}
export interface PopupCompatibilityResolution {
  readonly compatibility: {
    readonly twitch: {
      readonly profile: string;
      readonly heartbeat: string;
      readonly inventory: string;
    };
    readonly kick: { readonly profile: string; readonly claim: string };
  };
  readonly warnings: readonly unknown[];
}

export type GameItem = {
  id: string;
  name: string;
  short: string;
  accent: string;
  imageUrl?: string;
};
export type StreamerItem = {
  id: string;
  name: string;
  live: boolean;
  // The platform has no channel with this name.
  notFound?: boolean;
  // The channel's page, when it is not the one its name gives.
  url?: string;
  // The channel's other names, any of which can be the one that is blocked.
  aliases?: string[];
  subtitle?: string;
  viewers?: number;
  // The channel's profile picture; the row shows its initials without one.
  imageUrl?: string;
  // The channel has turned channel points off, so watching it earns none.
  pointsOff?: boolean;
  // The account's channel points there. Unset when there is nothing to say.
  points?: ChannelPointsBalanceView;
  // Watched for channel points beside the channel being farmed (#1458).
  alsoWatched?: boolean;
};
// A Streaks row as the popup shows it: what the Watchlist read adds to it.
export type WatchStreakRowView = WatchStreakRow & {
  // The channel has turned channel points off.
  pointsOff?: boolean;
};
export type FarmingChannelView = {
  name: string;
  category?: string;
  viewers?: number;
  url?: string;
};
export type ChannelLink = { name: string; url: string };
export type RewardView = {
  id: string;
  name: string;
  progress?: number;
  requiredMinutes: number;
  requiredSubs?: number;
  requirement: RewardRequirementType;
  obtained: boolean;
  // The platform's own report, which a subscription mark never changes. Earned
  // and claimable states are drawn from this, not from `obtained`.
  status: RewardStatus;
  // A benefit of this reward is a badge (isBadgeReward), with that benefit's
  // own name: in a reward granting an item and a badge, the reward's name is
  // the item's.
  badge?: { name?: string };
  // The user marked this subscription reward as subscribed.
  subscriptionMarked?: boolean;
  // The reward can be marked (or unmarked): a subscription reward the platform
  // has not released.
  canMarkSubscription?: boolean;
  // The user skipped this reward and it is not earned (#1459).
  skipped?: boolean;
  // Skipped, but farmed all the same: a reward the user wants needs it first.
  skippedButNeeded?: boolean;
  // The reward can be skipped, or its skip undone.
  canSkip?: boolean;
  art: string;
  tint: string;
  imageUrl?: string;
  claimGuidance?: ClaimGuidance;
  ineligibilityReason?: "insufficient_time";
  // Rewards that must be claimed before this one starts counting (Twitch).
  preconditionIds?: string[];
  // A reward earned once per window: grants in so far, of how many (#904).
  repeat?: { grantCount: number; times: number };
  // When the next window opens, while this one has nothing more to earn.
  nextWindowAt?: string;
  // Sits on a lane of a track that is not equipped, so it is not earned.
  laneUnequipped?: boolean;
};
export type CampaignLifecycleState = "upcoming" | "expired" | "finished";

export type CampaignStats = {
  kind: "watch" | "subscription" | "mixed" | "action";
  totalRequired: number;
  totalFarmed: number;
  remaining: number;
  progress?: number;
  completed: number;
  totalRewards: number;
  nextReward?: RewardView;
  nextRewardRemaining?: number;
  complete: boolean;
};

type CampaignTimelineMarker = {
  id: string;
  name: string;
  // Where on the campaign's watch timeline the reward becomes claimable, 0–1.
  at: number;
  reached: boolean;
};

export type CampaignTimeline = {
  // How far along the watch timeline the campaign is, 0–1.
  progress: number;
  totalMinutes: number;
  remainingMinutes: number;
  markers: CampaignTimelineMarker[];
};

export type CampaignView = {
  id: string;
  gameId: string;
  // What to call a campaign whose gameId names no single game, such as a
  // Twitch reward campaign that spans several categories under one brand.
  brand?: string;
  title: string;
  status: DropCampaign["status"];
  lifecycle?: CampaignLifecycleState;
  linked: boolean;
  // The org account-link URL (Kick connect_url / Twitch accountLinkURL), when the
  // campaign actually requires linking. Absent when there is nothing to link.
  linkUrl?: string;
  // The campaign's info/landing page, when one is provided.
  pageUrl?: string;
  // pageUrl's host when it is off the campaign's platform, such as a
  // publisher's own site.
  pageHost?: string;
  // Twitch's Drops-filtered directory page for the campaign's game. Twitch
  // only: Kick has no equivalent page.
  categoryDropsUrl?: string;
  excluded: boolean;
  // Picked and not excluded. Only means something while campaignMode is "picked".
  picked?: boolean;
  // Which tier of the shared ranking placed this campaign, and whether the user
  // pinned it by hand. The list labels its group dividers from these.
  pinned: boolean;
  // Zero-based place among the pins, and among the favourite games; absent
  // when the campaign is not pinned or its game is not a favourite. The card's
  // "why this rank" line reads these.
  pinIndex?: number;
  favouriteIndex?: number;
  // The reward filter this campaign is judged by: its Queue group's kinds and
  // the shared subscription mode (#932). Absent without settings.
  rewardFilter?: RewardFilter;
  // The campaign's category as the settings lists store it, for starring or
  // blocking the game from the card. Absent for uncategorized campaigns.
  category?: CategorySelection;
  categoryBlocked?: boolean;
  favourited?: boolean;
  rankTier: CampaignRankTier;
  // Every kind among its rewards, with how many rewards are of it, in the
  // platform's reward type order when one is set (campaignRewardKinds): the
  // card's Reward types fact.
  rewardKinds?: CampaignRewardKind[];
  // The kind that placed it in the platform's reward type order (#1189);
  // absent when no order is set or it has nothing to earn now.
  rewardOrderKind?: RewardKind;
  // The rule of the ranking that placed it among the Queue's campaigns
  // (rankRules), for its "why this rank" line. Absent outside the Queue.
  rankRule?: RankRule;
  // Until when every other campaign goes first, because watching this one
  // credited nothing (campaignsSetAside).
  setAsideUntil?: string;
  section: CampaignSection;
  // When Lurkloot saw it finished, for the Completed list's order
  // (campaignCompletedAt). Absent when it is not finished, or finished since
  // the engine last stored the campaigns.
  completedAt?: string;
  // Active campaigns listed as finished only by the reward filter cannot be removed.
  canRemove?: boolean;
  starts: string;
  ends: string;
  // All channels this drop is restricted to, each with a link to its page. Empty
  // for general drops (farmable on any channel in the category).
  channels: ChannelLink[];
  farmingChannel?: FarmingChannelView;
  thumbnail: string;
  tint: string;
  imageUrl?: string;
  rewards: RewardView[];
  // The tracks whose lane the user picks, each with its lanes (#904).
  laneChoices?: CampaignLaneChoice[];
  hasWatchRewards: boolean;
  hasSubscriptionRewards: boolean;
  farmingRejection?: Extract<CampaignFarmingEvaluation, { farmable: false }>;
  // What will still block the campaign once the rejection above is fixed in
  // Lurkloot, in the order the user would meet it (#677). Empty when fixing it
  // is enough, or there is nothing to fix.
  laterBlockers?: Array<Extract<CampaignFarmingEvaluation, { farmable: false }>>;
  // Nothing in the user's settings holds it back any more: what does is a
  // blocker only they can clear outside Lurkloot (a subscription, an account
  // link, another action), so the Queue lists it under "Action required", not
  // "Skipped". A campaign their own settings skip stays in Skipped, with
  // `laterBlockers` saying what would still be needed.
  needsOutsideAction?: boolean;
};

export type TFunction = (key: string, substitutions?: string | string[]) => string;

type ScreenshotCopy = {
  glow: string;
  eyebrowKey: string;
  headlineKey: string;
  subcopyKey: string;
};

export type ScreenshotPopupVariant = ScreenshotCopy & {
  layout: "hero" | "extras" | "steps" | "settings";
  platform: Platform;
  view: "drops" | "settings" | "watchlist";
};

type ScreenshotMarketingVariant = ScreenshotCopy & {
  layout: "updated";
};

export type ScreenshotVariant = ScreenshotPopupVariant | ScreenshotMarketingVariant;

export function variantShowsPopup(variant: ScreenshotVariant): variant is ScreenshotPopupVariant {
  return variant.layout !== "updated";
}

/** Who the first-run tour is offered to: someone who just installed, or an
 * existing user who has just updated. Only the welcome copy differs. */
export type OnboardingAudience = "new" | "returning";

export type ReviewStore = "chrome-web-store" | "firefox-add-ons";

export interface PopupAdapter extends PreferenceStore {
  requestTwitchExtensionPermission?(provider: TwitchExtensionProviderId): Promise<boolean>;
  version: string;
  // `shown` are the `accountKeys` of the snapshot on screen when the user acted.
  // Only a host that answers them gets them, with every message that changes
  // something, so that it never changes another account instead. A host that
  // chooses the account (PopupWindowFrame.selection) also gets that one with the
  // messages that read its history.
  send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T>;
  // Optional: every snapshot and activity read ends by itself, since the host sends
  // one again that gets no answer. Only then does a poll wait for the last one: on
  // a host that cannot promise it, one lost answer would end the polling.
  readsAlwaysEnd?: true;
  // For a host that chooses the account: what it last heard of the accounts shown
  // now, without asking. `accountKeys` leaves out one it heard nothing of yet.
  knownSnapshot?(): RuntimeSnapshot;
  getMessage(key: string, substitutions?: string | string[]): string;
  // Optional: true when getMessage already answers in English for a key the
  // browser's locale lacks, as browser.i18n does from the manifest's
  // default_locale. Only the extension's own documents set it; the popup then
  // skips loading the English catalog while the language follows the browser,
  // since getMessage answers first there. Omitted means false: the app UI and
  // the site demo have no browser i18n and need the catalog.
  getMessageFallsBackToEnglish?: boolean;
  getUiLanguage(): string;
  openLink(url: string): void;
  // Optional extension lifecycle hooks. Demo/site hosts omit these, which also
  // keeps update notices out of screenshots and the landing-page popup demo.
  getPendingChangelogVersion?(): Promise<string | undefined>;
  dismissPendingChangelogVersion?(): Promise<void>;
  changelogUrl?(version: string): string;
  // Optional first-run tour hooks. Demo/site hosts and the in-page panel omit
  // these, which keeps the tour out of them.
  getOnboardingLanguage?(): Promise<LanguageOverride>;
  getPendingOnboarding?(): Promise<OnboardingAudience | null>;
  dismissPendingOnboarding?(): Promise<void>;
  // Optional: open this UI in a whole browser tab, in the window frame. Only
  // the toolbar popup implements it; the popup frame then shows the action
  // beside the Lurkloot name. A host already in a window has nowhere bigger to go.
  openInTab?(): void;
  // Optional: download/persist an exported credential blob for the headless CLI.
  // Only the live extension implements it (the demo omits it, hiding the action).
  exportCredentials?(blob: CliCredentialBlob): void;
  // Optional: download the current settings as a portable JSON file. Only the
  // live extension implements it (the demo omits it, hiding the action).
  exportSettings?(payload: SettingsExportPayload): void;
  // Optional: prompt the user for a settings file and resolve its raw parsed
  // JSON contents (or null if they cancel the picker). Validation/migration of
  // the result happens in Popup.tsx via @lurkloot/shared/settingsExport, not
  // here, so this stays a thin file-read.
  importSettings?(): Promise<unknown | null>;
  // Optional: write text to the system clipboard, resolving to whether it
  // worked. Hosts that omit it (the site demo) make the critical-failure panel
  // fall back to a selectable textarea instead of pretending the copy succeeded.
  writeClipboard?(text: string): Promise<boolean>;
  // Optional: download a text file from the popup. The live extension implements
  // it with a Blob URL; hosts that omit it (the site demo) hide Export all.
  downloadFile?(filename: string, contents: string, mimeType?: string): void;
  resetExtension?(): Promise<RuntimeSnapshot>;
  // Optional: the store the rate nudge sends the user to review in. Omitted
  // means the Chrome Web Store, which the Chromium build and the site demo
  // are installed from. The Firefox build passes "firefox-add-ons". null
  // hides the nudge, for a host that no store distributes.
  reviewStore?: ReviewStore | null;
  compatibilityRegistry?: PopupCompatibilityRegistry;
  resolveCompatibility?(settings: CompatibilitySettings): PopupCompatibilityResolution;
  // Optional: what this host supports. Omitted means every capability, which
  // is the extension. A host that farms without a browser (the CLI app)
  // declares each flag, and the popup leaves out what depends on a false one.
  hostCapabilities?: Readonly<PopupHostCapabilities>;
  // Optional: per notification channel, the fields the host sets itself (such
  // as the CLI's LURKLOOT_DISCORD_WEBHOOK_URL). They are read-only, and their
  // values never reach the popup.
  hostManagedNotificationFields?: Partial<Record<NotificationChannelId, readonly string[]>>;
}

export interface PopupInitialState {
  preview?: boolean;
  locale?: SupportedLocale | null;
  variant?: ScreenshotVariant;
  // Preview only: open on this view instead of the variant's. The landing page
  // uses it to show real panels (games, watchlist…) beside its copy.
  view?: PopupView;
}
