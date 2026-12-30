// @vitest-environment happy-dom
// Its switches, checkboxes and number fields are Base UI parts, which need
// real mouse and keyboard events; linkedom has none.
import type React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import { DEFAULT_SETTINGS, mergeSettings } from "@lurkloot/shared/settings";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { SettingsView } from "../../ui/src/settings";
import type { PopupAdapter } from "../../ui/src/types";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

// Every message key the registry resolves for a DEFAULT_SETTINGS render without
// a compatibility registry supplied. A key missing here falls back to the raw
// key name, which makes the assertions below fail confusingly rather than
// cleanly, so keep this in sync with settingsRegistry.tsx. (Mirrors the map in
// settingsSearchView.test.tsx, which mounts the same tree.)
const labels: Record<string, string> = {
  settingsSearchPlaceholder: "Search settings…",
  settingsSearchNoResults: "No settings match",
  settingsGroupAppearance: "Appearance & behavior",
  settingsGroupNotifications: "Notifications",
  settingsGroupDrops: "Drops",
  settingsGroupFarmingTabs: "Farming tabs",
  settingsGroupAdvanced: "Advanced",
  settingsGroupCategories: "Categories",
  settingsGroupExcludedChannels: "Excluded channels",
  settingsLanguageTitle: "Language",
  settingsLanguageDescription: "Choose the language used by the popup and extension notifications.",
  autoStartTitle: "Auto-start on launch",
  autoStartDescription: "Begin farming as soon as the extension loads.",
  pauseManualTitle: "Pause when watching manually",
  pauseManualDescription: "Stop farming while you have a stream open and are watching yourself.",
  hideTipsTitle: "Hide tips",
  hideTipsDescription: "Remove helpful tips from the main popup.",
  rewardEarnedTitle: "Reward earned",
  rewardEarnedDescription: "Notify when a drop reward is claimable.",
  rewardEarnedFavouritesOnlyTitle: "Only favourite games",
  rewardEarnedFavouritesOnlyDescription:
    "Limit Reward earned alerts to games you starred in Games. With none starred, no reward alerts are sent.",
  rewardEarnedFavouritesOnlyDisabledReason: "Turn on Reward earned to change this setting.",
  noDropsLeftTitle: "No drops left",
  noDropsLeftDescription: "Notify when all active campaigns are exhausted.",
  autoClaimTitle: "Auto-claim drops",
  autoClaimDescription: "Claim earned drop rewards automatically when they become available.",
  campaignPriorityTitle: "Campaign priority",
  campaignPriorityDescription: "How campaigns are chosen to farm.",
  preferKnownChannelsTitle: "Prefer followed and Watchlist channels",
  preferKnownChannelsDescription: "Picks a channel you know over an unfamiliar one.",
  watchSourcePriorityTitle: "Watch-source priority",
  watchSourcePriorityDescription:
    "The first available source is watched. Disabled or unavailable sources are skipped.",
  watchSourcePriorityMoveUp: "Move $1 up",
  watchSourcePriorityMoveDown: "Move $1 down",
  watchSourcePriorityReset: "Reset priority",
  watchSourceDrops: "Drops",
  watchSourceNoPixel: "NoPixelV",
  watchSourceFortnite: "Fortnite",
  watchSourceWatchlist: "Watchlist",
  unlinkedCampaignsTitle: "Campaigns without a linked account",
  unlinkedCampaignsDescription:
    "Farm, skip or farm last the campaigns that need you to link your game account.",
  unlinkedModeInclude: "Include",
  unlinkedModeSkip: "Skip",
  unlinkedModeLast: "Farm last",
  unlinkedModeIncludeHint: "Farmed with the rest. Link the account to claim their rewards.",
  rewardFilterTitle: "Rewards to farm",
  rewardFilterDescription:
    "What Lurkloot farms on $1. The filter menu in the Queue changes the same setting.",
  rewardKindsTitle: "Reward types",
  rewardKindsDescription: "A reward is farmed if any part of it matches.",
  rewardKindItem: "In-game items",
  rewardKindBadge: "Badges",
  rewardKindEmote: "Emotes",
  subscriptionRewardsTitle: "Subscription rewards",
  subscriptionRewardsDescription: "Rewards that need a channel subscription.",
  subscriptionModeInclude: "Include",
  subscriptionModeSkip: "Skip",
  subscriptionModeOnly: "Only",
  subscriptionModeIncludeHint: "Subscription rewards are farmed with the rest.",
  subscriptionModeSkipHint: "Rewards that need a subscription are not farmed.",
  subscriptionModeOnlyHint: "Only rewards that need a subscription are farmed.",
  notLinked: "Not linked",
  forgetExcludedTitle: "Forget excluded campaigns",
  forgetExcludedDescription: "Clear every campaign you excluded from farming.",
  tablessTitle: "Tabless low-resource mode",
  tablessDescription: "Farm via lightweight watch signals instead of a video tab.",
  autoCloseTabsTitle: "Auto-close farming tabs",
  autoCloseTabsDescription: "Automatically close when the extension is idle.",
  muteTabsTitle: "Mute farming tabs",
  muteTabsDescription: "Keep drop and Watch Queue tabs muted while farming.",
  keepVideosUnmutedTitle: "Keep farming videos unmuted",
  keepVideosUnmutedDescription: "Keeps page video players unmuted while the browser tab is muted.",
  adFocusTitle: "Focus tab during ads",
  adFocusDescription: "Ad countdowns freeze in background tabs.",
  schedulerIntervalTitle: "Scheduler interval",
  schedulerIntervalDescription: "How often campaign and streamer status refreshes.",
  tablessFallbackFailureLimitTitle: "Tabless fallback threshold",
  tablessFallbackFailureLimitDescription:
    "Open a video tab after this many consecutive failed tabless watch signals.",
  tablessFallbackFailureLimitDisabledReason:
    "Enable tabless low-resource mode to change this setting.",
  failuresSuffix: "failures",
  kickPageContextRecoverySuccessesTitle: "Kick fallback-page recovery",
  kickPageContextRecoverySuccessesDescription:
    "Close an extension-opened Kick fallback page after this many successful refresh cycles.",
  kickPageContextRecoverySuccessesDisabledReason: "Enable Kick to change this setting.",
  cyclesSuffix: "cycles",
  postClaimHandoffTitle: "Fast reward handoff",
  postClaimHandoffDescription: "After claiming a drop, briefly check for the next reward.",
  postClaimHandoffIntervalTitle: "Handoff check interval",
  postClaimHandoffIntervalDescription: "How long to wait between checks for the next reward.",
  postClaimHandoffMaxTitle: "Handoff time limit",
  postClaimHandoffMaxDescription: "Give up and return to the regular schedule after this long.",
  skipUnfinishableRewardsTitle: "Skip rewards that cannot be completed",
  skipUnfinishableRewardsDescription: "Do not farm impossible rewards.",
  deadlineSafetyMarginTitle: "Deadline safety margin",
  deadlineSafetyMarginDescription: "Extra minutes required before farming a reward.",
  deadlineSafetyMarginDisabledReason: "Enable deadline filtering to change the safety margin.",
  diagnosticLoggingTitle: "Include diagnostic logs",
  diagnosticLoggingDescription: "Record additional technical details.",
  tablessDisabledReason: "Disabled while tabless low-resource mode is enabled.",
  secondsSuffix: "sec",
  minutesSuffix: "min",
  off: "Off",
  tabOnly: "Tab only",
  tabAndWindow: "Tab + window",
  endingSoonest: "Ending soonest",
  lowAvailabilityFirst: "Low availability first",
  autoClaimChannelPointsTitle: "Auto-claim channel points",
  autoClaimChannelPointsDescription: "Claim channel-point bonuses while farming this platform.",
  alwaysEnterChatTitle: "Always enter channel chat",
  alwaysEnterChatDescription:
    "Join the chat of each channel being watched. Streamers and moderators can see you in the chat's viewer list. Messages are never sent.",
  autoClaimChallengesTitle: "Auto-claim daily challenges",
  autoClaimChallengesDescription:
    "Claim Kick's daily challenge reward once its watch-time goal is met.",
  settingsGroupPlatformAdvanced: "Advanced & compatibility",
  twitchSectionDescription:
    "Channel points, category filter, excluded channels, and Twitch compatibility.",
  kickSectionDescription:
    "Daily challenges, category filter, excluded channels, and Kick compatibility.",
  twitchAdvancedDescription: "Campaign availability and the transports Lurkloot uses.",
  kickAdvancedDescription: "How Lurkloot opens Kick claim links.",
  categoryModeTitle: "Category filter",
  settingsGamesPointerTitle: "Games and categories",
  settingsGamesPointerDescription:
    "Choose which $1 games are farmed, star the ones that should rank first, or block them.",
  settingsGamesPointerAction: "Open Games",
  categoryModeDescription:
    "Farm every $1 category, include only the categories you select, or exclude them.",
  categoryModeAll: "All categories",
  categoryModeInclude: "Only selected",
  excludedChannelsTitle: "Excluded drop channels",
  excludedChannelsDescription: "Campaign farming will skip these streamers.",
  excludedChannelsEmpty: "No excluded drop channels.",
};

describe("deadline feasibility setting", () => {
  function mountSettings(
    settings = DEFAULT_SETTINGS,
    onOpenGames?: () => void,
    showSubscriptionChoice?: React.ComponentProps<typeof SettingsView>["showSubscriptionChoice"],
  ) {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onSettingsChange = vi.fn(async () => undefined);
    const adapter = {} as PopupAdapter;
    const container = document.getElementById("app")!;

    act(() => {
      root = createRoot(container);
      root.render(
        <PopupRuntimeContext.Provider value={{ adapter, preview: true }}>
          <I18nContext.Provider
            value={{
              t: (key, substitution) => {
                const values = Array.isArray(substitution)
                  ? substitution
                  : substitution === undefined
                    ? []
                    : [substitution];
                return values.reduce(
                  (text, value, index) => text.replaceAll(`$${index + 1}`, value),
                  labels[key] ?? key,
                );
              },
              dir: "ltr",
              locale: "en",
            }}
          >
            <SettingsView
              suggestions={{ twitch: [], kick: [] }}
              onSearchCategories={async () => []}
              settings={settings}
              onSettingsChange={onSettingsChange}
              exportConfirmationResetKey={0}
              onOpenGames={onOpenGames}
              showSubscriptionChoice={showSubscriptionChoice}
            />
          </I18nContext.Provider>
        </PopupRuntimeContext.Provider>,
      );
    });

    // The deadline-feasibility controls live in the "Advanced" group inside
    // the General section, which is hidden until the advanced switch is on.
    const advancedSwitch = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Show advanced settings",
    );
    act(() => advancedSwitch?.click());
    return { container, onSettingsChange };
  }

  // Types into a Base UI number field and blurs it, which is when it commits.
  // The native setter is used so React's value tracker sees a real change.
  async function setNumberInput(input: HTMLInputElement, value: string): Promise<void> {
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("defaults the toggle on and saves changes immediately", () => {
    const { container, onSettingsChange } = mountSettings();
    const toggle = container.querySelector(
      '[role="switch"][aria-label="Skip rewards that cannot be completed"]',
    ) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    act(() => toggle.click());
    expect(onSettingsChange).toHaveBeenCalledWith(
      { skipUnfinishableRewards: false },
      { tickAfterSave: true },
    );
  });

  it("disables but preserves the margin input when filtering is off", () => {
    const { container } = mountSettings({
      ...DEFAULT_SETTINGS,
      skipUnfinishableRewards: false,
      deadlineSafetyMarginMinutes: 17,
    });
    const input = container.querySelector(
      'input[aria-label="Deadline safety margin"]',
    ) as HTMLInputElement;
    expect(input.value).toBe("17");
    expect(input.disabled).toBe(true);
  });

  it("renders and saves the tabless fallback threshold", async () => {
    const { container, onSettingsChange } = mountSettings();
    const input = container.querySelector(
      'input[aria-label="Tabless fallback threshold"]',
    ) as HTMLInputElement;
    expect(input.value).toBe("5");

    await setNumberInput(input, "7");
    expect(onSettingsChange).toHaveBeenCalledWith(
      { tablessFallbackFailureLimit: 7 },
      { tickAfterSave: true },
    );

    // Out-of-range entries clamp to the field's bounds (1–10).
    await setNumberInput(input, "40");
    expect(onSettingsChange).toHaveBeenLastCalledWith(
      { tablessFallbackFailureLimit: 10 },
      { tickAfterSave: true },
    );
  });

  it("disables the tabless fallback threshold when tabless mode is off", () => {
    const { container } = mountSettings({ ...DEFAULT_SETTINGS, tablessMode: false });
    const input = container.querySelector(
      'input[aria-label="Tabless fallback threshold"]',
    ) as HTMLInputElement;
    expect(input.disabled).toBe(true);
  });

  it("renders and saves the Kick fallback-page recovery threshold", async () => {
    // The field is only editable while Kick farming is on, which is off by default.
    const { container, onSettingsChange } = mountSettings(
      mergeSettings({ platform: { kick: { enabled: true } } } as never),
    );
    const input = container.querySelector(
      'input[aria-label="Kick fallback-page recovery"]',
    ) as HTMLInputElement;
    expect(input.value).toBe("3");

    await setNumberInput(input, "6");
    expect(onSettingsChange).toHaveBeenCalledWith(
      { kickPageContextRecoverySuccesses: 6 },
      { tickAfterSave: true },
    );
  });

  it("disables the Kick fallback-page recovery threshold when Kick is off", () => {
    const settings = mergeSettings({
      platform: { kick: { enabled: false } },
    } as never);
    const { container } = mountSettings(settings);
    const input = container.querySelector(
      'input[aria-label="Kick fallback-page recovery"]',
    ) as HTMLInputElement;
    expect(input.disabled).toBe(true);
  });

  // The Queue's Then by divider hides with its tier, so Settings keeps the
  // strategy reachable when every queued campaign is pinned or starred.
  it("saves the queue strategy from the Drops group and re-ticks", async () => {
    const { container, onSettingsChange } = mountSettings({
      ...DEFAULT_SETTINGS,
      priorityMode: "ending_soonest",
    });
    const trigger = container.querySelector(
      'button[aria-haspopup="listbox"][aria-label="Campaign priority"]',
    ) as HTMLButtonElement;
    expect(trigger.dataset.value).toBe("ending_soonest");

    await act(async () => {
      trigger.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.dataset.value === "lowest_availability",
    );
    await act(async () => {
      option?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(onSettingsChange).toHaveBeenCalledWith(
      { priorityMode: "lowest_availability" },
      { tickAfterSave: true },
    );
  });

  it("edits the same reward filter from each platform's Settings", async () => {
    const { container, onSettingsChange } = mountSettings(DEFAULT_SETTINGS, undefined, {
      twitch: true,
    });
    const group = container.querySelector<HTMLElement>('[id="settings-group-twitch.rewards"]')!;
    expect(group).not.toBeNull();
    expect(group.textContent).toContain("Rewards to farm");
    expect(group.textContent).toContain("What Lurkloot farms on Twitch.");
    // One cell per reward kind and Queue group (#932).
    expect(group.querySelectorAll('[role="checkbox"][data-reward-kind]')).toHaveLength(9);
    // Farming only pins is the grid's empty columns (#932), not a switch.
    expect(
      group.querySelector('[role="switch"][aria-label="Farm pinned campaigns only"]'),
    ).toBeNull();
    const unlinked = group.querySelector<HTMLElement>("[data-unlinked-mode]")!;
    expect(unlinked.getAttribute("role")).toBe("radiogroup");
    expect(unlinked.getAttribute("data-unlinked-mode")).toBe("include");
    expect(group.textContent).toContain("Campaigns without a linked account");
    // Rewards come before the category pointer.
    const order = [...container.querySelectorAll('[id^="settings-group-twitch."]')].map(
      (node) => node.id,
    );
    expect(order.indexOf("settings-group-twitch.rewards")).toBeLessThan(
      order.indexOf("settings-group-twitch.categories"),
    );

    await act(async () => {
      group.querySelector<HTMLElement>('[data-subscription-option="skip"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onSettingsChange).toHaveBeenCalledWith(
      {
        platform: {
          twitch: { rewardFilter: { ...defaultRewardFilter("twitch"), subscriptions: "skip" } },
        },
      },
      { tickAfterSave: true, tickAfterSavePlatforms: ["twitch"] },
    );

    await act(async () => {
      group.querySelector<HTMLElement>('[data-unlinked-option="last"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onSettingsChange).toHaveBeenCalledWith(
      { platform: { twitch: { unlinkedCampaigns: "last" } } },
      { tickAfterSave: true, tickAfterSavePlatforms: ["twitch"] },
    );

    // Kick has one kind and, here, no subscription rewards: its one-row grid
    // of Queue groups (#932) and the unlinked choice.
    const kick = container.querySelector<HTMLElement>('[id="settings-group-kick.rewards"]')!;
    expect(kick.querySelector("[data-unlinked-mode]")).not.toBeNull();
    expect(kick.querySelectorAll('[role="checkbox"][data-reward-kind="item"]')).toHaveLength(3);
    expect(kick.querySelector("[data-subscription-mode]")).toBeNull();
    expect(kick.textContent).toContain("What Lurkloot farms on Kick.");
  });

  it("keeps a narrowed subscription choice in Settings without campaign data", () => {
    const { container } = mountSettings(
      mergeSettings({
        platform: { kick: { rewardFilter: { kinds: ["item"], subscriptions: "skip" } } },
      } as never),
    );
    const kick = container.querySelector<HTMLElement>('[id="settings-group-kick.rewards"]')!;
    expect(
      kick.querySelector("[data-subscription-mode]")?.getAttribute("data-subscription-mode"),
    ).toBe("skip");
  });

  it("no longer lists farming eligibility under Drops", () => {
    const { container } = mountSettings();
    const drops = container.querySelector<HTMLElement>(
      '[id="settings-section-general.drops"], [id="settings-group-general.drops"]',
    )!;
    expect(drops).not.toBeNull();
    expect(drops.textContent).not.toContain("Farm campaigns without a linked account");
    expect(drops.textContent).not.toContain("require a subscription");
  });

  it("saves Always enter channel chat for Twitch and reconciles Twitch", () => {
    const { container, onSettingsChange } = mountSettings();
    const toggle = container.querySelector(
      '[role="switch"][aria-label="Always enter channel chat"]',
    ) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    act(() => toggle.click());
    expect(onSettingsChange).toHaveBeenCalledWith(
      { platform: { twitch: { alwaysEnterChat: true } } },
      { tickAfterSave: true, tickAfterSavePlatforms: ["twitch"] },
    );
  });

  it("reconciles the chosen platform after changing watch-source priority", () => {
    const { container, onSettingsChange } = mountSettings();
    const button = container.querySelector(
      'button[aria-label="Move NoPixelV up"]',
    ) as HTMLButtonElement;

    act(() => button.click());

    expect(onSettingsChange).toHaveBeenCalledWith(
      {
        platform: {
          twitch: {
            watchSourcePriority: ["nopixel", "drops", "fortnite", "alienware", "watchlist"],
          },
        },
      },
      { tickAfterSave: true, tickAfterSavePlatforms: ["twitch"] },
    );
  });

  // Categories are chosen, ranked and blocked in Games; Settings points there
  // instead of keeping a second editor.
  it("sends category editing to the Games view", () => {
    const onOpenGames = vi.fn();
    const { container } = mountSettings(DEFAULT_SETTINGS, onOpenGames);

    const links = [...container.querySelectorAll<HTMLButtonElement>("[data-settings-link]")];
    expect(links.map((link) => link.textContent)).toEqual(["Open Games", "Open Games"]);
    expect(container.querySelector('select[aria-label="Category filter"]')).toBeNull();

    act(() => links[0]!.click());
    expect(onOpenGames).toHaveBeenCalledOnce();
  });

  it("saves notification preferences without a scheduler tick", () => {
    const { container, onSettingsChange } = mountSettings();
    const toggle = container.querySelector(
      '[role="switch"][aria-label="Reward earned"]',
    ) as HTMLButtonElement;

    act(() => toggle.click());

    expect(onSettingsChange).toHaveBeenCalledWith({ notifyRewardEarned: false });
  });

  it("offers favourites-only reward alerts only while reward alerts are on", () => {
    const toggleIn = (container: HTMLElement) =>
      container.querySelector(
        '[role="switch"][aria-label="Only favourite games"]',
      ) as HTMLButtonElement;
    const on = mountSettings();
    expect(toggleIn(on.container).getAttribute("aria-checked")).toBe("false");
    act(() => toggleIn(on.container).click());
    expect(on.onSettingsChange).toHaveBeenCalledWith({ notifyRewardEarnedFavouritesOnly: true });

    const off = mountSettings({ ...DEFAULT_SETTINGS, notifyRewardEarned: false });
    expect(toggleIn(off.container).disabled).toBe(true);
  });
});

describe("settings actions and about", () => {
  function mount(props: { version?: string; onReset?: () => Promise<void> }) {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.getElementById("app")!;
    act(() => {
      root = createRoot(container);
      root.render(
        <PopupRuntimeContext.Provider value={{ adapter: {} as PopupAdapter, preview: true }}>
          <I18nContext.Provider
            value={{ t: (key) => labels[key] ?? key, dir: "ltr", locale: "en" }}
          >
            <SettingsView
              suggestions={{ twitch: [], kick: [] }}
              onSearchCategories={async () => []}
              settings={DEFAULT_SETTINGS}
              onSettingsChange={async () => undefined}
              exportConfirmationResetKey={0}
              {...props}
            />
          </I18nContext.Provider>
        </PopupRuntimeContext.Provider>,
      );
    });
    return container;
  }

  it("ends with an About section carrying the version and project links", () => {
    const container = mount({ version: "9.9.9" });
    const about = container.querySelector("#settings-section-about");
    expect(about?.textContent).toContain("v9.9.9");
    const links = [...(about?.querySelectorAll("a") ?? [])].map((link) =>
      link.getAttribute("aria-label"),
    );
    expect(links).toEqual(["siteAttribution", "chromeWebStoreAttribution", "githubAttribution"]);
    expect(container.querySelector("footer")).toBeNull();
    // The footer is always open: no collapse toggle on its heading.
    expect(about?.querySelector("[aria-expanded]")).toBeNull();
  });

  it("confirms a reset in place, on the action's own row", async () => {
    const onReset = vi.fn(async () => undefined);
    const container = mount({ onReset });
    const actions = container.querySelector("#settings-section-actions")!;
    const button = (label: string) =>
      [...actions.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

    act(() => button("factoryResetButton")!.click());
    expect(actions.textContent).toContain("factoryResetConfirm");
    expect(button("factoryResetButton")).toBeUndefined();

    await act(async () => button("factoryResetConfirmButton")!.click());
    expect(onReset).toHaveBeenCalledOnce();
  });
});
