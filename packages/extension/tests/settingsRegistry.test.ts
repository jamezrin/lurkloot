import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { COMPATIBILITY_REGISTRY, resolveCompatibility } from "@lurkloot/core";
import {
  DEFAULT_SETTINGS,
  mergeEngineSettings,
  POLL_INTERVAL_MAX_MINUTES,
  POLL_INTERVAL_MIN_MINUTES,
} from "@lurkloot/shared/settings";
import {
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
} from "@lurkloot/shared/notificationChannels";
import { DEFAULT_HOST_CAPABILITIES } from "../../ui/src/hostCapabilities";
import type { PopupHostSettingsGroup } from "../../ui/src/hostSettings";
import { buildSettingsRegistry, settingsInScope } from "../../ui/src/settingsRegistry";
import { filterSettingsTree } from "../../ui/src/settingsSearch";
import { splitSettingsPatch } from "@lurkloot/shared/settingScopes";
import { PLATFORMS } from "@lurkloot/shared/models";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { isValidElement, type ReactNode } from "react";

const englishPath = createRequire(import.meta.url).resolve("@lurkloot/locales/messages/en.json");
const english = JSON.parse(readFileSync(englishPath, "utf8")) as Record<
  string,
  { message: string }
>;

function registry() {
  return buildSettingsRegistry({
    t: (key: string) => key,
    settings: DEFAULT_SETTINGS,
    onSettingsChange: async () => undefined,
    suggestions: { twitch: [], kick: [] },
    onSearchCategories: async () => [],
    compatibilityRegistry: COMPATIBILITY_REGISTRY,
    compatibilityResolution: resolveCompatibility(DEFAULT_SETTINGS.compatibility, {
      host: "extension",
      twitchIdentity: "web",
    }),
  });
}

// Every entry id in tree order: section rows first, then each group's entries.
// Shared by the uniqueness check and the snapshot below.
function allEntryIds(sections: ReturnType<typeof registry>): string[] {
  return sections.flatMap((section) => [
    ...section.rows.map((row) => row.id),
    ...section.groups.flatMap((group) => group.entries.map((entry) => entry.id)),
  ]);
}

describe("settings registry", () => {
  it("exposes exactly the three top-level sections in order", () => {
    expect(registry().map((section) => section.id)).toEqual(["general", "twitch", "kick"]);
  });

  it("gives every section, group and entry a unique id", () => {
    // Section and group ids key persisted collapse state (settingsControls.tsx),
    // so a duplicate there means two groups silently sharing collapse state at
    // runtime, not just a cosmetic clash.
    const ids = registry().flatMap((section) => [
      section.id,
      ...section.groups.map((group) => group.id),
      ...allEntryIds([section]),
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // Groups that render exactly one rich editor are exempt from the "no
  // one-setting subsections" rule below — it targets lists of toggles, not
  // editors. Listed explicitly (not by an `endsWith` suffix match) so a future
  // one-toggle group can never be silently exempted by sharing a suffix, and so
  // the assertion also catches an editor group quietly growing a toggle list.
  // Both platforms now end in a `.advanced` group, and only Kick's is an editor
  // group — a suffix match here would wrongly exempt Twitch's toggle list too.
  const EDITOR_GROUP_IDS = [
    "twitch.watchSourcePriority",
    "kick.watchSourcePriority",
    "twitch.categories",
    "kick.categories",
    "twitch.channels",
    "kick.channels",
    "kick.advanced",
  ];

  it("gives every non-editor group at least two entries, and every editor group exactly one", () => {
    for (const section of registry()) {
      for (const group of section.groups) {
        if (EDITOR_GROUP_IDS.includes(group.id)) {
          expect(group.entries.length, `${section.id}/${group.id}`).toBe(1);
        } else {
          expect(group.entries.length, `${section.id}/${group.id}`).toBeGreaterThanOrEqual(2);
        }
      }
    }
  });

  it("resolves every message key against the English catalog", () => {
    for (const section of registry()) {
      const entries = [...section.rows, ...section.groups.flatMap((group) => group.entries)];
      for (const group of section.groups)
        expect(english[group.titleKey], group.titleKey).toBeTruthy();
      for (const entry of entries) {
        expect(english[entry.titleKey], entry.titleKey).toBeTruthy();
        expect(english[entry.descriptionKey], entry.descriptionKey).toBeTruthy();
      }
    }
  });

  it("marks exactly one advanced group per section", () => {
    const advanced = registry().flatMap((section) =>
      section.groups.filter((group) => group.advanced).map((group) => group.id),
    );
    // Both platform sections end in an identically titled advanced group;
    // Twitch's also holds a farming toggle, Kick's has only compatibility rows.
    expect(advanced).toEqual(["general.advanced", "twitch.advanced", "kick.advanced"]);
  });

  it("omits the compatibility groups when no registry is supplied", () => {
    const withoutCompatibility = buildSettingsRegistry({
      t: (key: string) => key,
      settings: DEFAULT_SETTINGS,
      onSettingsChange: async () => undefined,
      suggestions: { twitch: [], kick: [] },
      onSearchCategories: async () => [],
    });
    const groups = withoutCompatibility.flatMap((section) =>
      section.groups.map((group) => group.id),
    );
    // Kick's advanced group holds nothing but the compatibility editor, so
    // without a registry Kick gets no advanced group at all.
    expect(groups).not.toContain("kick.advanced");
    // Twitch's advanced group survives without a registry because it also holds
    // the strict-availability toggle, but the compatibility rows are gone.
    const entries = allEntryIds(withoutCompatibility);
    expect(entries).not.toContain("twitch.compatibility.rows");
    expect(entries).not.toContain("kick.compatibility.rows");
    expect(entries).toContain("twitch.advanced.channelPointsPushClaim");
    expect(entries).toContain("twitch.advanced.strictCampaignAvailability");
  });

  // A flat list of every entry id, in tree order. This is the real risk for a
  // data tree like this one: a setting silently vanishing (or moving somewhere
  // unintended) in a future edit. It also doubles as readable documentation of
  // the IA — read top to bottom to see exactly what the tree contains.
  it("keeps the full settings tree stable", () => {
    expect(allEntryIds(registry())).toMatchInlineSnapshot(`
      [
        "general.appearance.language",
        "general.appearance.theme",
        "general.appearance.autoStart",
        "general.appearance.pauseOnManualWatch",
        "general.appearance.watchPause",
        "general.appearance.hideTips",
        "general.appearance.inPagePanel",
        "general.notifications.rewardEarned",
        "general.notifications.rewardEarnedFavouritesOnly",
        "general.notifications.noDropsLeft",
        "general.notifications.channelPointGoals",
        "general.notifications.problems",
        "general.drops.strategy",
        "general.drops.autoClaim",
        "general.drops.skipUnfinishable",
        "general.drops.preferKnownChannels",
        "general.drops.preferredStreamLanguages",
        "general.drops.completedByRewardFilter",
        "general.drops.keepFinishedCampaigns",
        "general.drops.forgetExcluded",
        "general.farmingTabs.tabless",
        "general.farmingTabs.autoClose",
        "general.farmingTabs.mute",
        "general.farmingTabs.keepUnmuted",
        "general.farmingTabs.adFocus",
        "general.advanced.pollInterval",
        "general.advanced.tablessFallbackFailureLimit",
        "general.advanced.kickPageContextRecoverySuccesses",
        "general.advanced.postClaimHandoff",
        "general.advanced.postClaimHandoffInterval",
        "general.advanced.postClaimHandoffMax",
        "general.advanced.deadlineSafetyMargin",
        "general.advanced.diagnosticLogging",
        "twitch.autoClaimChannelPoints",
        "twitch.joinRaids",
        "twitch.watchStreakDefault",
        "twitch.watchlistSecondChannel",
        "twitch.deprioritizeCompletedGoals",
        "twitch.alwaysEnterChat",
        "twitch.watchSourcePriority.order",
        "twitch.rewards.campaigns",
        "twitch.rewards.filter",
        "twitch.rewards.unlinked",
        "twitch.rewards.endingBeforeDailyRewards",
        "twitch.categories.games",
        "twitch.channels.excluded",
        "twitch.advanced.channelPointsPushClaim",
        "twitch.advanced.strictCampaignAvailability",
        "twitch.compatibility.rows",
        "kick.autoClaimChallenges",
        "kick.deprioritizeCompletedGoals",
        "kick.alwaysEnterChat",
        "kick.watchSourcePriority.order",
        "kick.rewards.campaigns",
        "kick.rewards.filter",
        "kick.rewards.unlinked",
        "kick.categories.games",
        "kick.channels.excluded",
        "kick.compatibility.rows",
      ]
    `);
  });

  it("only offers scheduler intervals the engine keeps", () => {
    const entry = registry()
      .flatMap((section) => section.groups.flatMap((group) => group.entries))
      .find((candidate) => candidate.id === "general.advanced.pollInterval");
    const row = entry?.render() as { props: { min: number; max: number } } | undefined;
    expect(row?.props.min).toBe(POLL_INTERVAL_MIN_MINUTES * 60);
    expect(row?.props.max).toBe(POLL_INTERVAL_MAX_MINUTES * 60);
    // Both ends survive the engine clamp unchanged, so nothing the row offers
    // is silently rewritten on save.
    expect(
      mergeEngineSettings({ pollIntervalMinutes: row!.props.min / 60 }).pollIntervalMinutes,
    ).toBe(row!.props.min / 60);
    expect(
      mergeEngineSettings({ pollIntervalMinutes: row!.props.max / 60 }).pollIntervalMinutes,
    ).toBe(row!.props.max / 60);
  });
});

describe("notification channels in the settings registry", () => {
  it("has every channel spec's locale keys in the English catalog", () => {
    for (const id of NOTIFICATION_CHANNEL_IDS) {
      const spec = NOTIFICATION_CHANNELS[id];
      const keys = [
        spec.titleKey,
        spec.descriptionKey,
        spec.unauthorizedKey,
        ...(spec.destinationKey ? [spec.destinationKey] : []),
        ...spec.fields.flatMap((field) => [
          field.invalidKey,
          ...(field.labelKey ? [field.labelKey] : []),
        ]),
      ];
      for (const key of keys) expect(english[key]?.message, `${id}: ${key}`).toBeTruthy();
    }
  });

  it("gives a capable host an entry per channel, and others none", () => {
    const ids = (notificationChannels: boolean) =>
      allEntryIds(
        buildSettingsRegistry({
          t: (key: string) => key,
          settings: DEFAULT_SETTINGS,
          onSettingsChange: async () => undefined,
          suggestions: { twitch: [], kick: [] },
          onSearchCategories: async () => [],
          hostCapabilities: { ...DEFAULT_HOST_CAPABILITIES, notificationChannels },
        }),
      ).filter((id) => id.startsWith("general.notifications."));
    const channelEntries = NOTIFICATION_CHANNEL_IDS.map((id) => `general.notifications.${id}`);
    expect(ids(true)).toEqual(expect.arrayContaining(channelEntries));
    expect(ids(false)).not.toEqual(expect.arrayContaining([channelEntries[0]]));
  });

  it("offers the popup size only to the extension, where the popup has a size of its own", () => {
    const shown = (popupScalable: boolean, extensionPreferences: boolean) =>
      allEntryIds(
        buildSettingsRegistry({
          t: (key: string) => key,
          settings: DEFAULT_SETTINGS,
          onSettingsChange: async () => undefined,
          suggestions: { twitch: [], kick: [] },
          onSearchCategories: async () => [],
          popupScalable,
          hostCapabilities: { ...DEFAULT_HOST_CAPABILITIES, extensionPreferences },
        }),
      ).includes("general.appearance.popupSize");
    expect(shown(true, true)).toBe(true);
    expect(shown(false, true)).toBe(false);
    expect(shown(true, false)).toBe(false);
  });
});

describe("the scope of each settings entry", () => {
  const capable = { ...DEFAULT_HOST_CAPABILITIES, notificationChannels: true };

  // The registry, and every patch its rows send.
  function editable() {
    const patches: SettingsPatch[] = [];
    const sections = buildSettingsRegistry({
      t: (key: string) => key,
      settings: DEFAULT_SETTINGS,
      onSettingsChange: async (patch) => void patches.push(patch),
      // The host builds this patch (campaignModePatch); it is the platform's.
      onCampaignModeChange: (platform, campaignMode) =>
        void patches.push({ platform: { [platform]: { campaignMode } } }),
      suggestions: { twitch: [], kick: [] },
      onSearchCategories: async () => [],
      compatibilityRegistry: COMPATIBILITY_REGISTRY,
      compatibilityResolution: resolveCompatibility(DEFAULT_SETTINGS.compatibility, {
        host: "extension",
        twitchIdentity: "web",
      }),
      hostCapabilities: capable,
      platformSwitch: { shown: false, setShown: () => undefined },
      popupScalable: true,
    });
    return { sections, patches };
  }

  const entriesOf = (sections: ReturnType<typeof registry>) =>
    sections.flatMap((section) => [
      ...section.rows,
      ...section.groups.flatMap((group) => group.entries),
    ]);

  // Calls the change handler of a rendered row, wherever it sits in it.
  function edit(node: ReactNode, value: unknown): void {
    if (Array.isArray(node)) for (const child of node) edit(child, value);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    for (const name of ["onChange", "onForget", "onExcludedChannelsChange"]) {
      const handler = node.props[name];
      if (typeof handler === "function") handler(value);
    }
    edit(node.props.children as ReactNode, value);
  }

  // Rows that change no engine setting themselves. Games edits an account's lists.
  const WITHOUT_PATCH: Record<string, "account" | "all"> = {
    "general.appearance.theme": "all",
    "general.appearance.platformSwitch": "all",
    "general.appearance.popupSize": "all",
    "twitch.categories.games": "account",
    "kick.categories.games": "account",
  };

  it("is the scope of the setting the entry edits", () => {
    const { sections, patches } = editable();
    const entries = entriesOf(sections);
    for (const entry of entries) {
      patches.length = 0;
      // The compatibility editor hands over a whole patch.
      edit(entry.render(), entry.id.endsWith(".compatibility.rows") ? { compatibility: {} } : []);
      if (entry.id in WITHOUT_PATCH) {
        expect(patches, entry.id).toEqual([]);
        expect(entry.scope, entry.id).toBe(WITHOUT_PATCH[entry.id]);
        continue;
      }
      expect(patches, entry.id).toHaveLength(1);
      const { account, platform, all } = splitSettingsPatch(patches[0]!);
      const ofAccount = platform !== undefined || Object.keys(account).length > 0;
      expect(entry.scope, entry.id).toBe(ofAccount ? "account" : "all");
      expect(Object.keys(all).length > 0, entry.id).toBe(!ofAccount);
    }
    const scope = (id: string) => entries.find((entry) => entry.id === id)?.scope;
    expect(scope("twitch.alwaysEnterChat")).toBe("account");
    expect(scope("kick.compatibility.rows")).toBe("all");
    expect(scope("general.appearance.language")).toBe("all");
  });

  it("splits the page into each account's entries and everyone's", () => {
    const { sections } = editable();
    const shown = (scope: "account" | "all", platform: "twitch" | "kick") =>
      settingsInScope(sections, scope, platform);
    const twitch = allEntryIds(shown("account", "twitch"));
    const kick = allEntryIds(shown("account", "kick"));
    const all = allEntryIds(shown("all", "twitch"));

    expect(allEntryIds(shown("all", "kick"))).toEqual(all);
    expect(shown("account", "kick").map(({ id }) => id)).toEqual(["general", "kick"]);
    expect(kick.filter((id) => id.startsWith("twitch."))).toEqual([]);
    expect(twitch.filter((id) => id.startsWith("kick."))).toEqual([]);
    // What both accounts have is general, each with its own value.
    const general = twitch.filter((id) => id.startsWith("general."));
    expect(kick.filter((id) => id.startsWith("general."))).toEqual(general);
    expect(entriesOf(shown("all", "twitch")).map(({ scope }) => scope)).not.toContain("account");

    const own = (ids: string[]) => ids.filter((id) => !id.startsWith("general."));
    const once = [...general, ...own(twitch), ...own(kick), ...all];
    expect([...once].sort()).toEqual([...allEntryIds(sections)].sort());
  });

  it("drops what a scope leaves empty, and a description it no longer fits", () => {
    const { sections } = editable();
    for (const platform of PLATFORMS)
      for (const scope of ["account", "all"] as const) {
        const shown = settingsInScope(sections, scope, platform);
        for (const { id, rows, groups, description } of shown) {
          expect(rows.length + groups.length, id).toBeGreaterThan(0);
          expect(
            groups.filter(({ entries }) => entries.length === 0),
            id,
          ).toEqual([]);
          if (scope === "all") expect(description, id).toBeUndefined();
        }
      }
    const groups = settingsInScope(sections, "all", "twitch").flatMap((section) =>
      section.groups.map(({ id }) => id),
    );
    expect(groups).not.toContain("general.drops");
    expect(groups).toContain("twitch.advanced");
  });

  it("drops a group's description where the scope has only part of the group", () => {
    const { sections } = editable();
    const described = (scope: "account" | "all", platform: "twitch" | "kick") =>
      settingsInScope(sections, scope, platform).flatMap(({ groups }) =>
        groups.filter(({ description }) => description).map(({ id }) => id),
      );
    for (const scope of ["account", "all"] as const) {
      expect(described(scope, "twitch")).not.toContain("twitch.advanced");
      expect(described(scope, "twitch")).not.toContain("general.advanced");
    }
    // A group that one scope has whole keeps it.
    expect(described("all", "twitch")).toContain("general.notifications");
    expect(described("account", "kick")).toContain("general.drops");
  });
});

describe("a host's own settings groups", () => {
  const hostGroup: PopupHostSettingsGroup = {
    id: "general.hostOwn",
    titleKey: "appWebSignInTitle",
    descriptionKey: "appSignInSettingsDescription",
    entries: [
      {
        id: "general.hostOwn.method",
        titleKey: "appSignInMethodTitle",
        descriptionKey: "appSignInMethodDescription",
        searchKeys: ["appSignInMethodToken"],
        render: () => null,
      },
      {
        id: "general.hostOwn.signOut",
        titleKey: "appSignOutTitle",
        descriptionKey: "appSignOutDescription",
        render: () => null,
      },
    ],
  };
  const english = (key: string) => {
    const entry = (
      JSON.parse(readFileSync(englishPath, "utf8")) as Record<string, { message: string }>
    )[key];
    return entry?.message ?? key;
  };
  const withHost = (t: (key: string) => string = (key) => key) =>
    buildSettingsRegistry({
      t,
      settings: DEFAULT_SETTINGS,
      onSettingsChange: async () => undefined,
      suggestions: { twitch: [], kick: [] },
      onSearchCategories: async () => [],
      hostGroups: [hostGroup],
    });

  it("leaves the tree as it is for a host that adds none", () => {
    const groups = registry()[0]!.groups.map((group) => group.id);
    expect(groups).not.toContain("general.hostOwn");
  });

  it("puts them after Appearance with their description translated", () => {
    const general = withHost()[0]!;
    expect(general.groups.slice(0, 2).map((group) => group.id)).toEqual([
      "general.appearance",
      "general.hostOwn",
    ]);
    const group = general.groups[1]!;
    expect(group.description).toBe("appSignInSettingsDescription");
    expect(group.entries.map((entry) => entry.id)).toEqual([
      "general.hostOwn.method",
      "general.hostOwn.signOut",
    ]);
  });

  it("shows them with the settings of every account", () => {
    const groupIds = (scope: "account" | "all") =>
      settingsInScope(withHost(), scope, "twitch").flatMap(({ groups }) =>
        groups.map(({ id }) => id),
      );
    expect(groupIds("all")).toContain("general.hostOwn");
    expect(groupIds("account")).not.toContain("general.hostOwn");
  });

  it("lets search find their entries by title and by their search keys", () => {
    for (const query of ["Sign-in method", "Access token"]) {
      const found = filterSettingsTree(withHost(english), {
        t: english,
        query,
        showAdvanced: true,
      }).flatMap((section) =>
        section.groups.flatMap((group) => group.entries.map((entry) => entry.id)),
      );
      expect(found, query).toContain("general.hostOwn.method");
    }
  });
});
