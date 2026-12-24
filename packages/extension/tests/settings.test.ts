import { PLATFORMS } from "@lurkloot/shared/models";
import { describe, expect, it } from "vitest";
import {
  applySettingsPatch,
  DEFAULT_ENGINE_SETTINGS,
  DEFAULT_SETTINGS,
  mergeEngineSettings,
  mergeSettings,
  overlaySettingsPatch,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import { migrateSettings } from "@lurkloot/shared/settingsSchema";
import { defaultRewardFilter } from "@lurkloot/shared/rewardFilter";
import {
  buildSettingsExportPayload,
  parseSettingsImportPayload,
} from "@lurkloot/shared/settingsExport";

describe("engine settings", () => {
  // The tab-policy fields (mute / keep-unmuted / auto-close / ad focus) and the
  // pure-UI fields are host-only: the engine reads none of them, so they must not
  // appear on the EngineSettings contract.
  const HOST_ONLY_FIELDS = [
    "muteFarmingTabs",
    "keepFarmingVideosUnmuted",
    "autoCloseFinishedDrops",
    "adFocusMode",
    "languageOverride",
    "rateNudgeStatus",
    "githubStarNudgeStatus",
    "kofiNudgeDismissed",
    "diagnosticLogging",
  ] as const;

  it("normalizes the engine contract without the host-only fields", () => {
    const engine = mergeEngineSettings({ pollIntervalMinutes: 5 });
    expect(engine.pollIntervalMinutes).toBe(5);
    expect(engine.platform.twitch).toBeDefined();
    for (const field of HOST_ONLY_FIELDS) expect(field in engine).toBe(false);
  });

  it("layers host-only fields on top of the engine defaults", () => {
    // The extension defaults are the engine defaults plus the host-only fields.
    expect(DEFAULT_SETTINGS).toMatchObject(DEFAULT_ENGINE_SETTINGS);
    for (const field of HOST_ONLY_FIELDS) expect(field in DEFAULT_SETTINGS).toBe(true);
    expect(DEFAULT_SETTINGS.adFocusMode).toBe("window");
    expect(DEFAULT_SETTINGS.languageOverride).toBe("browser");
    expect(DEFAULT_SETTINGS.rateNudgeStatus).toBe("pending");
    expect(DEFAULT_SETTINGS.githubStarNudgeStatus).toBe("pending");
  });
});

describe("overlaySettingsPatch", () => {
  it("layers a patch without normalizing it", () => {
    const merged = overlaySettingsPatch(DEFAULT_ENGINE_SETTINGS, {
      pollIntervalMinutes: 999,
      platform: { kick: { enabled: false } },
      muteFarmingTabs: false,
    });
    // Kept as given, for the host to normalize or reject.
    expect(merged.pollIntervalMinutes).toBe(999);
    expect(merged.muteFarmingTabs).toBe(false);
    expect(merged.platform.kick.enabled).toBe(false);
    expect(merged.platform.twitch).toEqual(DEFAULT_ENGINE_SETTINGS.platform.twitch);
  });

  it("preserves the shared Twitch Extension defaults around a partial patch", () => {
    expect(overlaySettingsPatch(DEFAULT_ENGINE_SETTINGS, {}).twitchExtensions).toEqual(
      DEFAULT_ENGINE_SETTINGS.twitchExtensions,
    );
    expect(
      overlaySettingsPatch(DEFAULT_ENGINE_SETTINGS, {
        twitchExtensions: { nopixel: { enabled: true } },
      }).twitchExtensions,
    ).toEqual({
      nopixel: { enabled: true, autoOpenPacks: false },
      fortnite: DEFAULT_ENGINE_SETTINGS.twitchExtensions.fortnite,
      alienware: DEFAULT_ENGINE_SETTINGS.twitchExtensions.alienware,
    });
  });

  it("is what applySettingsPatch normalizes", () => {
    const patch: SettingsPatch = {
      pollIntervalMinutes: 999,
      platform: { twitch: { enabled: false } },
    };
    expect(applySettingsPatch(DEFAULT_SETTINGS, patch)).toEqual(
      mergeSettings(overlaySettingsPatch(DEFAULT_SETTINGS, patch)),
    );
  });
});

describe("settings", () => {
  it("defaults alwaysEnterChat to off on both platforms and keeps explicit values", () => {
    expect(DEFAULT_ENGINE_SETTINGS.platform.twitch.alwaysEnterChat).toBe(false);
    expect(DEFAULT_ENGINE_SETTINGS.platform.kick.alwaysEnterChat).toBe(false);
    const merged = mergeEngineSettings({
      platform: {
        twitch: { alwaysEnterChat: true },
        kick: { alwaysEnterChat: "yes" },
      },
    } as never);
    expect(merged.platform.twitch.alwaysEnterChat).toBe(true);
    expect(merged.platform.kick.alwaysEnterChat).toBe(false);
  });

  it("ignores legacy property names, which the migration registry handles first", () => {
    const merged = mergeSettings({
      watchQueueFallbackOnly: false,
      verboseLogging: true,
      autoClaimChannelPoints: false,
      platform: {
        ...DEFAULT_SETTINGS.platform,
        twitch: { ...DEFAULT_SETTINGS.platform.twitch, watchQueueChannels: ["legacy"] },
      },
    } as never);
    expect(merged.idleWatchlistFallbackOnly).toBe(DEFAULT_SETTINGS.idleWatchlistFallbackOnly);
    // verboseLogging is not read here; the default applies.
    expect(merged.diagnosticLogging).toBe(true);
    expect(merged.platform.twitch.autoClaimChannelPoints).toBe(true);
    expect(merged.platform.twitch.watchlistChannels).toEqual([]);
    expect(merged).not.toHaveProperty("watchQueueFallbackOnly");
  });

  it("defaults compatibility selections to automatic detection", () => {
    expect(mergeSettings(undefined).compatibility).toEqual({
      twitch: { profile: "auto", heartbeatTransport: "auto", inventoryQueryVersion: "auto" },
      kick: { profile: "auto", claimLinkHandling: "auto" },
    });
  });

  it("preserves bundled compatibility identifiers and normalizes invalid selections", () => {
    const settings = mergeSettings({
      compatibility: {
        twitch: {
          profile: "twitch-2026-07",
          heartbeatTransport: "twitch-heartbeat-gql-v1",
          inventoryQueryVersion: "auto",
        },
        kick: { profile: "kick-2026-07", claimLinkHandling: "kick-claim-v1" },
      },
    } as never);
    expect(settings.compatibility.twitch.profile).toBe("twitch-2026-07");
    expect(settings.compatibility.twitch.heartbeatTransport).toBe("twitch-heartbeat-gql-v1");
    expect(settings.compatibility.kick).toEqual({
      profile: "kick-2026-07",
      claimLinkHandling: "kick-claim-v1",
    });

    expect(
      mergeSettings({
        compatibility: {
          twitch: {
            profile: "  ",
            heartbeatTransport: 42,
            inventoryQueryVersion: " twitch-inventory-v1 ",
          },
          kick: { profile: null, claimLinkHandling: " kick-claim-v1 " },
        },
      } as never).compatibility,
    ).toEqual({
      twitch: {
        profile: "auto",
        heartbeatTransport: "auto",
        inventoryQueryVersion: "twitch-inventory-v1",
      },
      kick: { profile: "auto", claimLinkHandling: "kick-claim-v1" },
    });
  });

  it("applies partial compatibility patches without erasing sibling selections", () => {
    const current = mergeSettings({
      compatibility: {
        twitch: {
          profile: "twitch-2026-07",
          heartbeatTransport: "twitch-heartbeat-gql-v1",
          inventoryQueryVersion: "twitch-inventory-v1",
        },
        kick: { profile: "kick-2026-07", claimLinkHandling: "kick-claim-v1" },
      },
    } as never);

    const settings = applySettingsPatch(current, {
      compatibility: { twitch: { heartbeatTransport: "auto" } },
    });

    expect(settings.compatibility).toEqual({
      twitch: {
        profile: "twitch-2026-07",
        heartbeatTransport: "auto",
        inventoryQueryVersion: "twitch-inventory-v1",
      },
      kick: { profile: "kick-2026-07", claimLinkHandling: "kick-claim-v1" },
    });
  });

  it("defaults mockup popup settings", () => {
    expect(DEFAULT_SETTINGS).toMatchObject({
      muteFarmingTabs: true,
      keepFarmingVideosUnmuted: true,
      pauseOnManualWatch: true,
      autoCloseFinishedDrops: true,
      notifyRewardEarned: true,
      notifyNoDropsLeft: true,
      autoStartDropFarming: true,
      showTips: true,
      languageOverride: "browser",
      idleWatchlistFallbackOnly: true,
      pollIntervalMinutes: 1,
      diagnosticLogging: true,
      platform: {
        twitch: { excludedChannels: [], categoryMode: "all", categories: [] },
        kick: { excludedChannels: [], categoryMode: "all", categories: [] },
      },
    });
  });

  it("shows popup tips by default and preserves an explicit hidden preference", () => {
    expect(mergeSettings(undefined).showTips).toBe(true);
    expect(mergeSettings({ showTips: false }).showTips).toBe(false);
    expect(mergeSettings({ showTips: "no" } as never).showTips).toBe(true);
  });

  it("keeps campaign pins as an ordered, deduplicated id list", () => {
    expect(DEFAULT_SETTINGS.platform.twitch.campaignPins).toEqual([]);
    expect(DEFAULT_SETTINGS.platform.kick.campaignPins).toEqual([]);
    expect(
      mergeSettings({
        platform: { kick: { campaignPins: [" first ", "second", "first"] } },
      } as never).platform.kick.campaignPins,
    ).toEqual(["first", "second"]);
  });

  it("clamps persisted numeric settings to browser-safe ranges", () => {
    expect(
      mergeSettings({ pollIntervalMinutes: 0, offlineRetryLimit: 0 }).pollIntervalMinutes,
    ).toBe(1);
    expect(mergeSettings({ pollIntervalMinutes: 0.75 }).pollIntervalMinutes).toBe(1);
    expect(
      mergeSettings({ pollIntervalMinutes: 90, offlineRetryLimit: 99 }).pollIntervalMinutes,
    ).toBe(60);
    expect(
      mergeSettings({ pollIntervalMinutes: Number.NaN, offlineRetryLimit: Number.NaN })
        .pollIntervalMinutes,
    ).toBe(DEFAULT_SETTINGS.pollIntervalMinutes);
    expect(mergeSettings({ offlineRetryLimit: Number.NaN }).offlineRetryLimit).toBe(
      DEFAULT_SETTINGS.offlineRetryLimit,
    );
    expect(mergeSettings({}).kickPageContextRecoverySuccesses).toBe(3);
    expect(
      mergeSettings({ kickPageContextRecoverySuccesses: 0 } as never)
        .kickPageContextRecoverySuccesses,
    ).toBe(1);
    expect(
      mergeSettings({ kickPageContextRecoverySuccesses: 11 } as never)
        .kickPageContextRecoverySuccesses,
    ).toBe(10);
    expect(
      mergeSettings({ kickPageContextRecoverySuccesses: 4.6 } as never)
        .kickPageContextRecoverySuccesses,
    ).toBe(5);
    expect(
      mergeSettings({ kickPageContextRecoverySuccesses: Number.NaN } as never)
        .kickPageContextRecoverySuccesses,
    ).toBe(3);

    expect(DEFAULT_ENGINE_SETTINGS.tablessFallbackFailureLimit).toBe(5);
    expect(mergeEngineSettings({}).tablessFallbackFailureLimit).toBe(5);
    expect(
      mergeEngineSettings({ tablessFallbackFailureLimit: 0 }).tablessFallbackFailureLimit,
    ).toBe(1);
    expect(
      mergeEngineSettings({ tablessFallbackFailureLimit: 11 }).tablessFallbackFailureLimit,
    ).toBe(10);
    expect(
      mergeEngineSettings({ tablessFallbackFailureLimit: 4.6 }).tablessFallbackFailureLimit,
    ).toBe(5);
    expect(
      mergeEngineSettings({ tablessFallbackFailureLimit: Number.NaN }).tablessFallbackFailureLimit,
    ).toBe(5);
    expect(
      mergeEngineSettings({
        offlineRetryLimit: 9,
        tablessFallbackFailureLimit: 2,
      }),
    ).toMatchObject({
      offlineRetryLimit: 9,
      tablessFallbackFailureLimit: 2,
    });
  });

  it("clamps post-claim handoff settings and defaults them when absent", () => {
    expect(mergeSettings({}).postClaimHandoff).toBe(true);
    expect(mergeSettings({}).postClaimHandoffIntervalSeconds).toBe(5);
    expect(mergeSettings({}).postClaimHandoffMaxSeconds).toBe(45);

    expect(
      mergeSettings({ postClaimHandoffIntervalSeconds: 0 }).postClaimHandoffIntervalSeconds,
    ).toBe(1);
    expect(
      mergeSettings({ postClaimHandoffIntervalSeconds: 99 }).postClaimHandoffIntervalSeconds,
    ).toBe(30);
    expect(mergeSettings({ postClaimHandoffMaxSeconds: 1 }).postClaimHandoffMaxSeconds).toBe(5);
    expect(mergeSettings({ postClaimHandoffMaxSeconds: 999 }).postClaimHandoffMaxSeconds).toBe(120);

    expect(
      mergeSettings({ postClaimHandoffIntervalSeconds: Number.NaN })
        .postClaimHandoffIntervalSeconds,
    ).toBe(DEFAULT_SETTINGS.postClaimHandoffIntervalSeconds);
    expect(
      mergeSettings({ postClaimHandoffMaxSeconds: Number.NaN }).postClaimHandoffMaxSeconds,
    ).toBe(DEFAULT_SETTINGS.postClaimHandoffMaxSeconds);
    expect(mergeSettings({ postClaimHandoff: false }).postClaimHandoff).toBe(false);
  });

  it("normalizes deadline filtering enablement and its safety margin independently", () => {
    expect(DEFAULT_ENGINE_SETTINGS.skipUnfinishableRewards).toBe(true);
    expect(DEFAULT_ENGINE_SETTINGS.deadlineSafetyMarginMinutes).toBe(5);
    expect(mergeEngineSettings({ skipUnfinishableRewards: false }).skipUnfinishableRewards).toBe(
      false,
    );
    expect(
      mergeEngineSettings({ skipUnfinishableRewards: "no" } as never).skipUnfinishableRewards,
    ).toBe(true);
    expect(
      mergeEngineSettings({ deadlineSafetyMarginMinutes: -9 }).deadlineSafetyMarginMinutes,
    ).toBe(0);
    expect(
      mergeEngineSettings({ deadlineSafetyMarginMinutes: 0 }).deadlineSafetyMarginMinutes,
    ).toBe(0);
    expect(
      mergeEngineSettings({ deadlineSafetyMarginMinutes: 4.6 }).deadlineSafetyMarginMinutes,
    ).toBe(5);
    expect(
      mergeEngineSettings({ deadlineSafetyMarginMinutes: 99 }).deadlineSafetyMarginMinutes,
    ).toBe(60);
    expect(
      mergeEngineSettings({ deadlineSafetyMarginMinutes: Number.NaN }).deadlineSafetyMarginMinutes,
    ).toBe(5);
  });

  it("keeps diagnostic logging independent from the removed engine log-level setting", () => {
    expect(mergeSettings(undefined).diagnosticLogging).toBe(true);
    expect(mergeSettings({ diagnosticLogging: true }).diagnosticLogging).toBe(true);
    expect(
      mergeSettings({ diagnosticLogging: false, enabledLogLevels: ["debug"] } as never)
        .diagnosticLogging,
    ).toBe(false);
    expect("enabledLogLevels" in mergeSettings({ enabledLogLevels: ["debug"] } as never)).toBe(
      false,
    );
  });

  it("normalizes imported list, priority, mode, and boolean settings", () => {
    const settings = mergeSettings({
      running: "yes",
      keepFarmingVideosUnmuted: false,
      pauseOnManualWatch: "no",
      priorityMode: "bad",
      platform: {
        twitch: {
          enabled: "true",
          watchlistChannels: [" Creator ", "", "creator"],
          excludedChannels: [" @SkipMe ", "skipme"],
          categories: [
            { id: " Game-A ", name: " Game A " },
            { id: "game-a", name: "Dup" },
            { id: "", name: "blank" },
          ],
        },
        kick: {
          enabled: false,
          watchlistChannels: ["KickOne"],
          excludedChannels: ["KickSkip"],
          categories: [{ id: "cat-1", name: "Category" }],
          campaignPins: [" campaign ", "campaign", ""],
          excludedCampaignIds: [" Abc ", "abc", "Abc"],
          campaignMode: "some",
          pickedCampaignIds: [" Abc ", "abc", "Abc"],
        },
      },
    } as unknown as Parameters<typeof mergeSettings>[0]);

    expect(settings.keepFarmingVideosUnmuted).toBe(false);
    expect(settings.pauseOnManualWatch).toBe(DEFAULT_SETTINGS.pauseOnManualWatch);
    expect(settings.priorityMode).toBe(DEFAULT_SETTINGS.priorityMode);
    expect(settings.platform.twitch.enabled).toBe(DEFAULT_SETTINGS.platform.twitch.enabled);
    expect(settings.platform.twitch.watchlistChannels).toEqual(["creator"]);
    expect(settings.platform.twitch.excludedChannels).toEqual(["skipme"]);
    // Categories: trimmed, deduped by lowercased id (order preserved), blanks dropped.
    expect(settings.platform.twitch.categories).toEqual([{ id: "Game-A", name: "Game A" }]);
    expect(settings.platform.kick.enabled).toBe(false);
    expect(settings.platform.kick.watchlistChannels).toEqual(["kickone"]);
    expect(settings.platform.kick.excludedChannels).toEqual(["kickskip"]);
    expect(settings.platform.kick.categories).toEqual([{ id: "cat-1", name: "Category" }]);
    expect(settings.platform.kick.campaignPins).toEqual(["campaign"]);
    // Campaign ids are trimmed and deduped but kept case-sensitive so they match
    // campaign.id verbatim in the scheduler (unlike channel/game lists).
    expect(settings.platform.kick.excludedCampaignIds).toEqual(["Abc", "abc"]);
    expect(settings.platform.kick.pickedCampaignIds).toEqual(["Abc", "abc"]);
    expect(settings.platform.kick.campaignMode).toBe("all");
    // Settings stored before these keys existed keep farming every campaign.
    expect(settings.platform.twitch.campaignMode).toBe("all");
    expect(settings.platform.twitch.pickedCampaignIds).toEqual([]);
  });

  it("validates the ad focus mode", () => {
    expect(DEFAULT_SETTINGS.adFocusMode).toBe("window");
    expect(mergeSettings(undefined).adFocusMode).toBe("window");
    expect(mergeSettings({ adFocusMode: "tab" }).adFocusMode).toBe("tab");
    expect(mergeSettings({ adFocusMode: "none" }).adFocusMode).toBe("none");
    expect(
      mergeSettings({ adFocusMode: "sideways" } as unknown as Parameters<typeof mergeSettings>[0])
        .adFocusMode,
    ).toBe("window");
  });

  it("validates the priority mode", () => {
    expect(DEFAULT_SETTINGS.priorityMode).toBe("ending_soonest");
    expect(mergeSettings(undefined).priorityMode).toBe("ending_soonest");
    expect(mergeSettings({ priorityMode: "lowest_availability" }).priorityMode).toBe(
      "lowest_availability",
    );
    // "priority_list_only" is no longer a mode; migration turns it into the
    // per-platform farmPinnedOnly switch, and an unknown value falls back to
    // the default.
    expect(mergeSettings({ priorityMode: "priority_list_only" } as never).priorityMode).toBe(
      "ending_soonest",
    );
    expect(
      mergeSettings({ priorityMode: "nonsense" } as unknown as Parameters<typeof mergeSettings>[0])
        .priorityMode,
    ).toBe("ending_soonest");
  });

  it("validates the rate nudge status", () => {
    expect(DEFAULT_SETTINGS.rateNudgeStatus).toBe("pending");
    expect(mergeSettings(undefined).rateNudgeStatus).toBe("pending");
    expect(mergeSettings({ rateNudgeStatus: "rated" }).rateNudgeStatus).toBe("rated");
    expect(mergeSettings({ rateNudgeStatus: "dismissed" }).rateNudgeStatus).toBe("dismissed");
    expect(
      mergeSettings({ rateNudgeStatus: "bogus" } as unknown as Parameters<typeof mergeSettings>[0])
        .rateNudgeStatus,
    ).toBe("pending");
  });

  it("validates the github star nudge status", () => {
    expect(DEFAULT_SETTINGS.githubStarNudgeStatus).toBe("pending");
    expect(mergeSettings(undefined).githubStarNudgeStatus).toBe("pending");
    expect(mergeSettings({ githubStarNudgeStatus: "starred" }).githubStarNudgeStatus).toBe(
      "starred",
    );
    expect(mergeSettings({ githubStarNudgeStatus: "dismissed" }).githubStarNudgeStatus).toBe(
      "dismissed",
    );
    expect(
      mergeSettings({ githubStarNudgeStatus: "bogus" } as unknown as Parameters<
        typeof mergeSettings
      >[0]).githubStarNudgeStatus,
    ).toBe("pending");
  });

  it("validates the language override", () => {
    expect(mergeSettings(undefined).languageOverride).toBe("browser");
    expect(mergeSettings({ languageOverride: "es" }).languageOverride).toBe("es");
    expect(mergeSettings({ languageOverride: "zh_CN" }).languageOverride).toBe("zh_CN");
    expect(mergeSettings({ languageOverride: "pt_BR" }).languageOverride).toBe("pt_BR");
    expect(mergeSettings({ languageOverride: "ar" }).languageOverride).toBe("ar");
    expect(mergeSettings({ languageOverride: "tr" }).languageOverride).toBe("tr");
    expect(mergeSettings({ languageOverride: "ja" }).languageOverride).toBe("ja");
    expect(mergeSettings({ languageOverride: "id" }).languageOverride).toBe("id");
    expect(mergeSettings({ languageOverride: "pl" }).languageOverride).toBe("pl");
    expect(mergeSettings({ languageOverride: "ko" }).languageOverride).toBe("ko");
    expect(mergeSettings({ languageOverride: "uk" }).languageOverride).toBe("uk");
    expect(mergeSettings({ languageOverride: "cs" }).languageOverride).toBe("cs");
    expect(mergeSettings({ languageOverride: "fa" }).languageOverride).toBe("fa");
    expect(
      mergeSettings({ languageOverride: "pt" } as unknown as Parameters<typeof mergeSettings>[0])
        .languageOverride,
    ).toBe("browser");
  });

  it("preserves watchlist channel priority order while removing duplicates", () => {
    const settings = mergeSettings({
      platform: {
        twitch: {
          ...DEFAULT_SETTINGS.platform.twitch,
          watchlistChannels: ["third", "first", "second", "first"],
        },
        kick: { ...DEFAULT_SETTINGS.platform.kick, watchlistChannels: [] },
      },
    });

    expect(settings.platform.twitch.watchlistChannels).toEqual(["third", "first", "second"]);
  });

  it("defaults categoryMode to all and ignores the legacy gamePriority list", () => {
    const settings = mergeSettings({
      platform: {
        twitch: { enabled: true, watchlistChannels: [], gamePriority: ["13", "rust"] },
        kick: { enabled: true, watchlistChannels: [] },
      },
    } as unknown as Parameters<typeof mergeSettings>[0]);

    expect(settings.platform.twitch.categoryMode).toBe("all");
    expect(settings.platform.kick.categoryMode).toBe("all");
    // The legacy ordering list is dropped (it had no display names), so no bare
    // ids like "13" leak in as categories.
    expect(settings.platform.twitch.categories).toEqual([]);
    expect(settings.platform.kick.categories).toEqual([]);
  });

  it("keeps every valid category mode and falls back to all for an invalid one", () => {
    for (const categoryMode of ["all", "include"] as const) {
      expect(
        mergeSettings({ platform: { twitch: { categoryMode } } } as never).platform.twitch
          .categoryMode,
      ).toBe(categoryMode);
    }
    expect(
      mergeSettings({ platform: { kick: { categoryMode: "everything" } } } as never).platform.kick
        .categoryMode,
    ).toBe("all");
    expect(
      mergeSettings({ platform: { kick: { categoryMode: false } } } as never).platform.kick
        .categoryMode,
    ).toBe("all");
  });

  it("normalizes and dedupes the category list identically in every mode", () => {
    for (const categoryMode of ["all", "include"] as const) {
      const settings = mergeSettings({
        platform: {
          twitch: {
            categoryMode,
            categories: [
              { id: " 13 ", name: " Rust " },
              { id: "13", name: "Rust duplicate" },
              { id: "", name: "No id" },
              { id: "21", name: "Other", imageUrl: "http://insecure.example/art.png" },
            ],
          },
        },
      } as never);

      expect(settings.platform.twitch.categories).toEqual([
        { id: "13", name: "Rust" },
        { id: "21", name: "Other" },
      ]);
    }
  });

  // The whole point of one shared list: a selection survives a round trip
  // through "all" untouched, so switching back restores it.
  it("preserves the stored list across mode switches", () => {
    const categories = [
      { id: "13", name: "Rust" },
      { id: "21", name: "Other" },
    ];
    let settings = mergeSettings({
      platform: { twitch: { categoryMode: "include", categories } },
    } as never);
    settings = applySettingsPatch(settings, { platform: { twitch: { categoryMode: "all" } } });
    expect(settings.platform.twitch.categories).toEqual(categories);
    settings = applySettingsPatch(settings, { platform: { twitch: { categoryMode: "include" } } });
    expect(settings.platform.twitch.categories).toEqual(categories);
  });

  // Blocking suppresses a game without erasing the star or the selection, so
  // unblocking restores exactly what was there.
  it("keeps favourites and selections while a game is blocked", () => {
    const rust = { id: "13", name: "Rust" };
    let settings = mergeSettings({
      platform: {
        twitch: { categoryMode: "include", categories: [rust], favouriteCategories: [rust] },
      },
    } as never);
    settings = applySettingsPatch(settings, {
      platform: { twitch: { blockedCategories: [rust] } },
    });
    expect(settings.platform.twitch.favouriteCategories).toEqual([rust]);
    expect(settings.platform.twitch.categories).toEqual([rust]);
    settings = applySettingsPatch(settings, { platform: { twitch: { blockedCategories: [] } } });
    expect(settings.platform.twitch.favouriteCategories).toEqual([rust]);
  });

  // Migration then normalization is the pipeline every host runs on a stored
  // document, so an upgrading profile must come out farming the same set.
  it("carries a legacy allowlist through migration into an include-mode profile", () => {
    const categories = [{ id: "13", name: "Rust" }];
    const migrated = migrateSettings({
      schemaVersion: 4,
      platform: {
        twitch: { farmAllCategories: false, categories },
        kick: { farmAllCategories: true },
      },
    });
    const settings = mergeSettings(migrated.settings as never);

    expect(settings.platform.twitch.categoryMode).toBe("include");
    expect(settings.platform.twitch.categories).toEqual(categories);
    expect(settings.platform.kick.categoryMode).toBe("all");
  });
});

describe("per-platform claim settings", () => {
  it("defaults autoClaimChannelPoints on for Twitch", () => {
    expect(mergeSettings(undefined).platform.twitch.autoClaimChannelPoints).toBe(true);
  });

  it("defaults autoClaimChallenges on for Kick", () => {
    expect(mergeSettings(undefined).platform.kick.autoClaimChallenges).toBe(true);
  });

  it("honors an explicit autoClaimChallenges of false", () => {
    const merged = mergeSettings({
      platform: {
        ...DEFAULT_SETTINGS.platform,
        kick: { ...DEFAULT_SETTINGS.platform.kick, autoClaimChallenges: false },
      },
    });
    expect(merged.platform.kick.autoClaimChallenges).toBe(false);
  });
});

describe("per-platform eligibility in the engine contract", () => {
  it("defaults to farming every reward, unlinked campaigns included, pinned or not", () => {
    for (const platform of PLATFORMS) {
      expect(DEFAULT_ENGINE_SETTINGS.platform[platform]).toMatchObject({
        rewardFilter: defaultRewardFilter(platform),
        unlinkedCampaigns: "include",
      });
      expect(DEFAULT_ENGINE_SETTINGS.platform[platform]).not.toHaveProperty("farmPinnedOnly");
    }
  });

  it("normalizes each platform's switches and filter through the engine merge", () => {
    const merged = mergeEngineSettings({
      platform: {
        twitch: { unlinkedCampaigns: "first" },
        kick: { unlinkedCampaigns: "last", farmPinnedOnly: "yes", rewardFilter: "skip" },
      },
    } as never);
    expect(merged.platform.kick.unlinkedCampaigns).toBe("last");
    expect(merged.platform.kick.rewardFilter).toEqual(defaultRewardFilter("kick"));
    expect(merged.platform.twitch.unlinkedCampaigns).toBe("include");
  });

  it("keeps the retired global switches off the engine contract", () => {
    const merged = mergeEngineSettings({
      farmingEligibility: { farmUnlinkedCampaigns: false },
      farmPinnedOnly: true,
    } as never);
    expect("farmingEligibility" in merged).toBe(false);
    expect("farmPinnedOnly" in merged).toBe(false);
  });

  it("keeps dropsListFilter off the engine contract", () => {
    expect("dropsListFilter" in mergeEngineSettings({})).toBe(false);
  });
});

describe("in-page panel default", () => {
  // On by default is a deliberate product call, not an oversight. The feature
  // exists for people who do not pin the extension and find the toolbar popup
  // awkward to reach; gating it behind a toggle inside that popup would only
  // ever reach the people who already open it comfortably. Flipping this to
  // false silently un-ships the feature for almost everyone, so it is pinned.
  it("shows the in-page panel unless the user turns it off", () => {
    expect(DEFAULT_SETTINGS.showInPagePanel).toBe(true);
    expect(mergeSettings(undefined).showInPagePanel).toBe(true);
    expect(mergeSettings({}).showInPagePanel).toBe(true);
  });

  it("respects an explicit opt-out", () => {
    expect(mergeSettings({ showInPagePanel: false }).showInPagePanel).toBe(false);
  });
});

describe("subscription marks setting", () => {
  it("defaults to no marks on either platform", () => {
    const settings = mergeSettings(undefined);

    expect(settings.platform.twitch.subscribedRewardMarks).toEqual([]);
    expect(settings.platform.kick.subscribedRewardMarks).toEqual([]);
  });

  it("keeps campaign:reward keys verbatim and drops malformed entries", () => {
    const settings = mergeSettings({
      ...DEFAULT_SETTINGS,
      platform: {
        ...DEFAULT_SETTINGS.platform,
        twitch: {
          ...DEFAULT_SETTINGS.platform.twitch,
          subscribedRewardMarks: [
            " Camp-1:Reward-A ",
            "Camp-1:Reward-A",
            "no-separator",
            ":reward",
            "campaign:",
            7 as unknown as string,
          ],
        },
      },
    });

    expect(settings.platform.twitch.subscribedRewardMarks).toEqual(["Camp-1:Reward-A"]);
  });

  it("applies a platform patch and survives a settings export and import", () => {
    const patched = applySettingsPatch(DEFAULT_SETTINGS, {
      platform: { twitch: { subscribedRewardMarks: ["campaign:reward"] } },
    });

    expect(patched.platform.twitch.subscribedRewardMarks).toEqual(["campaign:reward"]);
    expect(patched.platform.kick.subscribedRewardMarks).toEqual([]);
    const file = JSON.parse(JSON.stringify(buildSettingsExportPayload(patched)));
    expect(parseSettingsImportPayload(file).settings.platform.twitch.subscribedRewardMarks).toEqual(
      ["campaign:reward"],
    );
  });
});
