import { jsonDocument } from "../src/jsonStorage";
import { stateSidecarPath } from "../src/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import type { EngineSettings } from "@lurkloot/shared/models";
import { mergeEngineSettings } from "@lurkloot/shared/settings";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { defaultConfigJsonc, loadConfig } from "../src/config";
import {
  CliSettingsStoreError,
  cliSettingsPaths,
  createAccountsConfigStore,
  engineToCliSettings,
  type AccountsConfigStore,
} from "../src/settingsStore";
import {
  composeAccountSettings,
  defaultAccountSettings,
  type AccountRef,
} from "../src/settingsDocument";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { createLogger } from "../src/logger";
import { splitSettingsPatch } from "@lurkloot/shared/settingScopes";
// The app builds this patch; the store has to take it.
import { resetPatch } from "../../ui/src/accountSettings";
import type { FarmingController } from "../src/runtime/accountEngine";
import { runLoop } from "../src/runtime/run";
import { accountsOn, controllerOf, idleTransport, loopStorage } from "./helpers/fakeFarming";

const TWITCH: AccountRef = { id: "twitch", platform: "twitch" };
const KICK: AccountRef = { id: "kick", platform: "kick" };
const TWITCH_2: AccountRef = { id: "twitch-2", platform: "twitch" };

// One changed value for every key the CLI schema holds. The completeness test
// below fails when a CLI key is added without an entry here.
const MUTATIONS: Record<string, unknown> = {
  "twitchExtensions.nopixel.enabled": true,
  "twitchExtensions.nopixel.autoOpenPacks": true,
  "twitchExtensions.fortnite.enabled": true,
  "twitchExtensions.fortnite.allowTakeovers": true,
  "twitchExtensions.alienware.enabled": true,
  autoClaim: false,
  priorityMode: "lowest_availability",
  idleWatchlistFallbackOnly: false,
  preferKnownChannels: false,
  preferredStreamLanguages: ["fr", "es"],
  completedByRewardFilter: true,
  keepFinishedCampaigns: false,
  offlineRetryLimit: 7,
  pollIntervalMinutes: 15,
  postClaimHandoff: false,
  postClaimHandoffIntervalSeconds: 12,
  postClaimHandoffMaxSeconds: 90,
  skipUnfinishableRewards: false,
  deadlineSafetyMarginMinutes: 30,
  criticalFailurePromptEnabled: false,
  notifyRewardEarned: false,
  notifyRewardEarnedFavouritesOnly: true,
  notifyNoDropsLeft: false,
  notifyChannelPointGoals: false,
  notifyProblems: false,
  watchPauseSchedule: {
    enabled: true,
    start: "22:30",
    end: "06:15",
    timeZone: "Europe/Madrid",
  },
  "notifications.discord.webhookUrl":
    "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456",
  "notifications.ntfy.topicUrl": "https://ntfy.example/drops-4711",
  "notifications.ntfy.accessToken": "tk_AbCdEf0123456789AbCdEf0123456",
  "notifications.telegram.botToken": "123456789:AbCdEfGhIjKlMnOpQrStUvWxYz012345678",
  "notifications.telegram.chatId": "-1001234567890",
  "notifications.webhook.url": "https://hooks.example/lurkloot?key=1",
  "platform.twitch.enabled": false,
  "platform.twitch.watchSourcePriority": ["watchlist", "drops", "nopixel", "fortnite", "alienware"],
  "platform.twitch.watchlistChannels": ["alpha", "beta", "gamma"],
  "platform.twitch.deprioritizeCompletedGoals": false,
  "platform.twitch.channelPointGoals": { alpha: 500 },
  "platform.twitch.excludedChannels": ["spammer"],
  "platform.twitch.categoryMode": "include",
  "platform.twitch.rewardFilter": {
    kinds: ["item"],
    subscriptions: "skip",
    pinnedKinds: ["item", "badge"],
    favouriteKinds: [],
    kindOrder: ["item", "emote", "badge"],
  },
  "platform.twitch.campaignPins": ["campaign-b", "campaign-a"],
  "platform.twitch.excludedCampaignIds": ["campaign-x"],
  "platform.twitch.campaignMode": "picked",
  "platform.twitch.pickedCampaignIds": ["twitch-picked"],
  "platform.twitch.unlinkedCampaigns": "last",
  "platform.twitch.categories": [{ id: "1", name: "Game One" }],
  "platform.twitch.favouriteCategories": [{ id: "2", name: "Game Two" }],
  "platform.twitch.blockedCategories": [{ id: "3", name: "Game Three" }],
  "platform.twitch.subscribedRewardMarks": ["campaign-a:reward-1"],
  "platform.twitch.skippedRewards": [
    { campaignId: "campaign-a", rewardId: "reward-2", endsAt: "2999-01-01T00:00:00Z" },
  ],
  "platform.twitch.autoClaimChannelPoints": false,
  "platform.twitch.strictCampaignAvailability": true,
  "platform.twitch.endingBeforeDailyRewards": true,
  "platform.twitch.channelPointsPushClaim": false,
  "platform.twitch.joinRaids": true,
  "platform.twitch.watchStreakDefault": "watchlist",
  "platform.twitch.watchStreakChannels": ["alpha"],
  "platform.twitch.watchStreakIgnoredChannels": ["gamma"],
  "platform.twitch.watchlistSecondChannel": true,
  "platform.twitch.alwaysEnterChat": true,
  "platform.kick.enabled": false,
  "platform.kick.watchSourcePriority": ["watchlist", "drops"],
  "platform.kick.watchlistChannels": ["kicker"],
  "platform.kick.deprioritizeCompletedGoals": false,
  "platform.kick.channelPointGoals": { kicker: 750 },
  "platform.kick.excludedChannels": ["kickspam"],
  "platform.kick.categoryMode": "include",
  "platform.kick.rewardFilter": {
    kinds: [],
    subscriptions: "only",
    pinnedKinds: ["item"],
    favouriteKinds: ["item"],
  },
  "platform.kick.campaignPins": ["kick-campaign"],
  "platform.kick.excludedCampaignIds": ["kick-skip"],
  "platform.kick.campaignMode": "picked",
  "platform.kick.pickedCampaignIds": ["kick-picked"],
  "platform.kick.unlinkedCampaigns": "skip",
  "platform.kick.categories": [{ id: "10", name: "Kick Game" }],
  "platform.kick.favouriteCategories": [{ id: "11", name: "Kick Favourite" }],
  "platform.kick.blockedCategories": [{ id: "12", name: "Kick Blocked" }],
  "platform.kick.subscribedRewardMarks": ["kick-campaign:reward-2"],
  "platform.kick.skippedRewards": [{ campaignId: "kick-campaign", rewardId: "reward-3" }],
  "platform.kick.autoClaimChallenges": false,
  "platform.kick.alwaysEnterChat": true,
  "compatibility.twitch.profile": "twitch-2026-07",
  "compatibility.twitch.heartbeatTransport": "twitch-heartbeat-gql-v1",
  "compatibility.twitch.inventoryQueryVersion": "twitch-inventory-v1",
  "compatibility.kick.profile": "kick-2026-07",
  "compatibility.kick.claimLinkHandling": "kick-claim-v1",
};

// The base file lists the watchlist rows the streak mutation opts into, so
// that mutation also round-trips on its own.
const BASE_CONFIG = `{
  // Transport comment that must survive.
  "transport": "http",
  "authDir": "./credentials",
  "settings": {
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION},
    // Settings comment that must survive a value edit.
    "pollIntervalMinutes": 5,
    "autoClaim": true,
    "platform": {
      "twitch": {
        "watchlistChannels": ["alpha", "beta"]
      }
    }
  }
}
`;

function setPath(target: Record<string, unknown>, dotted: string, value: unknown): void {
  const path = dotted.split(".");
  let current = target;
  for (const segment of path.slice(0, -1)) current = current[segment] as Record<string, unknown>;
  current[path[path.length - 1]] = structuredClone(value);
}

function getPath(target: unknown, dotted: string): unknown {
  return dotted
    .split(".")
    .reduce<unknown>((value, segment) => (value as Record<string, unknown>)?.[segment], target);
}

// The mutations the account has a place for. None has one for the old watch order
// switch; see the refused patches below.
function mutationsOf({ platform }: AccountRef): [string, unknown][] {
  const others = [
    "idleWatchlistFallbackOnly",
    `platform.${platform === "kick" ? "twitch" : "kick"}.`,
  ];
  if (platform === "kick") others.push("twitchExtensions.");
  return Object.entries(MUTATIONS).filter(
    ([path]) => !others.some((prefix) => path.startsWith(prefix)),
  );
}

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lurkloot-settings-store-"));
  configPath = join(dir, "config.json");
  writeFileSync(configPath, BASE_CONFIG, "utf8");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function tempFilesIn(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".tmp"));
}

describe("settings store round trip", () => {
  it("has a mutation for every CLI settings key", () => {
    expect(
      cliSettingsPaths()
        .map((path) => path.join("."))
        .sort(),
    ).toEqual(Object.keys(MUTATIONS).sort());
  });

  it("drops a reward type order from the file when it is turned off", async () => {
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(TWITCH);
    const filter = engine.platform.twitch.rewardFilter;
    engine.platform.twitch.rewardFilter = { ...filter, kindOrder: ["emote", "badge", "item"] };
    await store.save(TWITCH, engine);
    expect(readFileSync(configPath, "utf8")).toContain("kindOrder");
    const on = await store.load(TWITCH);
    const { kindOrder: _order, ...off } = on.platform.twitch.rewardFilter;
    on.platform.twitch.rewardFilter = off;
    await store.save(TWITCH, on);
    expect(readFileSync(configPath, "utf8")).not.toContain("kindOrder");
    expect((await store.load(TWITCH)).platform.twitch.rewardFilter.kindOrder).toBeUndefined();
  });

  it("adds a shared key to the old layout after those it has", async () => {
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(TWITCH);
    engine.pollIntervalMinutes = 20;
    engine.notifyNoDropsLeft = false;
    await store.save(TWITCH, engine);
    const text = readFileSync(configPath, "utf8");
    expect(text).toContain("// Transport comment that must survive.");
    expect(text).toContain("// Settings comment that must survive a value edit.");
    const raw = parseJsonc(text) as Record<string, any>;
    expect(Object.keys(raw)).toEqual(["transport", "authDir", "settings"]);
    expect(raw.transport).toBe("http");
    expect(raw.authDir).toBe("./credentials");
    expect(Object.keys(raw.settings)).toEqual([
      "schemaVersion",
      "pollIntervalMinutes",
      "autoClaim",
      "platform",
      "notifyNoDropsLeft",
    ]);
    expect(raw.settings.pollIntervalMinutes).toBe(20);
  });

  it("edits the generated commented template in place", async () => {
    writeFileSync(configPath, defaultConfigJsonc(), "utf8");
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(KICK);
    engine.platform.kick.enabled = false;
    await store.save(KICK, engine);
    const text = readFileSync(configPath, "utf8");
    expect(text).toContain("// Credentials are stored separately in this directory");
    expect(text).toContain('"authDir": "auth"');
    expect((await store.load(KICK)).platform.kick.enabled).toBe(false);
  });

  it("migrates a legacy settings block to the current form and keeps enabledLogLevels", async () => {
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          authDir: "auth",
          settings: {
            enabledLogLevels: ["info"],
            pollIntervalMinutes: 4,
            tablessMode: false,
            platform: { twitch: { idleWatchlistChannels: ["legacy"] } },
          },
          transport: "impersonate",
        },
        null,
        2,
      ),
      "utf8",
    );
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(TWITCH);
    expect(engine.platform.twitch.watchlistChannels).toEqual(["legacy"]);
    engine.offlineRetryLimit = 9;
    await store.save(TWITCH, engine);

    const raw = parseJsonc(readFileSync(configPath, "utf8")) as Record<string, any>;
    expect(Object.keys(raw)).toEqual(["authDir", "settings", "transport"]);
    expect(raw.settings.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    expect(raw.settings.enabledLogLevels).toEqual(["info"]);
    expect(Object.keys(raw.settings).slice(0, 2)).toEqual([
      "enabledLogLevels",
      "pollIntervalMinutes",
    ]);
    expect(raw.settings).not.toHaveProperty("tablessMode");
    expect(raw.settings.platform.twitch).not.toHaveProperty("idleWatchlistChannels");
    expect(raw.settings.platform.twitch.watchlistChannels).toEqual(["legacy"]);
    const reloaded = loadConfig(configPath);
    expect(toEngineSettings(composeAccountSettings(reloaded.document, TWITCH))).toEqual(engine);
    expect(reloaded.warnings).toEqual([
      "settings.enabledLogLevels is deprecated and ignored; use --log debug|info|warn|error",
    ]);
  });

  it("writes a settings block into a file that has none", async () => {
    writeFileSync(configPath, '{ "transport": "http" }\n', "utf8");
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(TWITCH);
    engine.offlineRetryLimit = 9;
    await store.save(TWITCH, engine);
    const config = loadConfig(configPath);
    expect(config.transport).toBe("http");
    expect(config.document.shared.offlineRetryLimit).toBe(9);
    expect(toEngineSettings(composeAccountSettings(config.document, TWITCH))).toEqual(engine);
  });
});

describe("settings the CLI cannot hold", () => {
  async function expectRejected(
    change: (engine: Record<string, any>) => void,
    code: string,
    paths: string[],
  ) {
    const store = createAccountsConfigStore(configPath);
    const engine = (await store.load(TWITCH)) as unknown as Record<string, any>;
    change(engine);
    const error = await store
      .save(TWITCH, engine as unknown as EngineSettings)
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect(error.code).toBe(code);
    expect(error.paths).toEqual(paths);
    expect(readFileSync(configPath, "utf8")).toBe(BASE_CONFIG);
    expect(tempFilesIn(dir)).toEqual([]);
  }

  it("rejects turning tabless mode off", async () => {
    await expectRejected((engine) => (engine.tablessMode = false), "unrepresentable", [
      "tablessMode",
    ]);
  });

  it("rejects the headless invariants toEngineSettings pins", async () => {
    await expectRejected(
      (engine) => {
        engine.pauseOnManualWatch = true;
        engine.autoStartDropFarming = false;
      },
      "unrepresentable",
      ["pauseOnManualWatch", "autoStartDropFarming"],
    );
  });

  it("rejects a tabless fallback limit other than the default", async () => {
    await expectRejected((engine) => (engine.tablessFallbackFailureLimit += 1), "unrepresentable", [
      "tablessFallbackFailureLimit",
    ]);
  });

  it("rejects extension-only fields", async () => {
    await expectRejected(
      (engine) => {
        engine.muteFarmingTabs = true;
        engine.platform.twitch.tabOnly = true;
        engine.compatibility.extensionOnly = {};
      },
      "unrepresentable",
      ["platform.twitch.tabOnly", "compatibility.extensionOnly", "muteFarmingTabs"],
    );
  });

  it("accepts an engine-only field still at the value the CLI pins", async () => {
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(TWITCH);
    expect(engine.tablessMode).toBe(true);
    expect(engine.pauseOnManualWatch).toBe(false);
    expect(engine.autoStartDropFarming).toBe(true);
    engine.autoClaim = false;
    await store.save(TWITCH, engine);
    expect((await store.load(TWITCH)).autoClaim).toBe(false);
  });

  it("rejects values validate-config rejects", async () => {
    const store = createAccountsConfigStore(configPath);
    const engine = (await store.load(KICK)) as unknown as Record<string, any>;
    engine.platform.kick.categoryMode = "exclude_all";
    const error = await store
      .save(KICK, engine as unknown as EngineSettings)
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect(error.code).toBe("invalid");
    expect(error.message).toContain('"platform.kick.categoryMode" must be one of');
    expect(readFileSync(configPath, "utf8")).toBe(BASE_CONFIG);
  });

  it("rejects a watchlist the CLI would cut down", () => {
    const engine = toEngineSettings(DEFAULT_CLI_SETTINGS);
    engine.platform.kick.watchlistChannels = Array.from({ length: 31 }, (_, i) => `c${i}`);
    expect(() => engineToCliSettings(engine)).toThrow(
      expect.objectContaining({ code: "invalid", paths: ["platform.kick.watchlistChannels"] }),
    );
  });
});

describe("atomic writes", () => {
  async function changedEngine() {
    const store = createAccountsConfigStore(configPath);
    const engine = await store.load(TWITCH);
    engine.pollIntervalMinutes = 30;
    return engine;
  }

  it("writes through a temporary file in the same directory", async () => {
    const engine = await changedEngine();
    const writes: string[] = [];
    const renames: [string, string][] = [];
    const store = createAccountsConfigStore(configPath, {
      fileSystem: {
        async writeTempFile(path, text) {
          writes.push(path);
          await writeFile(path, text, "utf8");
        },
        async rename(from, to) {
          renames.push([from, to]);
          await rename(from, to);
        },
      },
    });
    await store.save(TWITCH, engine);
    expect(writes).toHaveLength(1);
    expect(writes[0].startsWith(join(dir, ".config.json."))).toBe(true);
    expect(renames).toEqual([[writes[0], configPath]]);
  });

  it("applies concurrent saves one at a time", async () => {
    const store = createAccountsConfigStore(configPath);
    const first = await store.load(TWITCH);
    first.pollIntervalMinutes = 10;
    const second = structuredClone(first);
    second.pollIntervalMinutes = 11;
    await Promise.all([store.save(TWITCH, first), store.save(TWITCH, second)]);
    expect((await store.load(TWITCH)).pollIntervalMinutes).toBe(11);
    expect(tempFilesIn(dir)).toEqual([]);
  });
});

// A patch that sets one dotted path.
function patchFor(dotted: string, value: unknown): Record<string, unknown> {
  const path = dotted.split(".");
  const patch: Record<string, unknown> = {};
  let current = patch;
  for (const segment of path.slice(0, -1)) {
    current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[path[path.length - 1]] = structuredClone(value);
  return patch;
}

describe("applyPatch", () => {
  it("keeps the headless invariants and the values the patch leaves alone", async () => {
    const store = createAccountsConfigStore(configPath);
    const current = await store.load(KICK);
    const next = store.applyPatch(KICK, current, { platform: { kick: { enabled: false } } });
    expect(next).toEqual({
      ...current,
      platform: { ...current.platform, kick: { ...current.platform.kick, enabled: false } },
    });
    expect(next.pauseOnManualWatch).toBe(false);
    expect(next.autoStartDropFarming).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string, string[]]>([
    ["an extension-only key", { muteFarmingTabs: true }, "unrepresentable", ["muteFarmingTabs"]],
    [
      "a pinned invariant",
      { autoStartDropFarming: false },
      "unrepresentable",
      ["autoStartDropFarming"],
    ],
    ["a wrong type", { autoClaim: "yes" }, "invalid", ["autoClaim"]],
    ["an out-of-range number", { offlineRetryLimit: 50 }, "invalid", ["offlineRetryLimit"]],
    ["a non-integer count", { offlineRetryLimit: 2.5 }, "invalid", ["offlineRetryLimit"]],
    [
      "an unknown choice",
      { platform: { kick: { unlinkedCampaigns: "maybe" } } },
      "invalid",
      ["platform.kick.unlinkedCampaigns"],
    ],
    [
      "a bad reward filter",
      { platform: { twitch: { rewardFilter: { kinds: ["gold"] } } } },
      "invalid",
      ["platform.twitch.rewardFilter.kinds"],
    ],
    ["a non-object platform block", { platform: { twitch: true } }, "invalid", ["platform.twitch"]],
    [
      "an unknown platform",
      { platform: { youtube: { enabled: true } } },
      "invalid",
      ["platform.youtube"],
    ],
    [
      "an unknown compatibility platform",
      { compatibility: { youtube: {} } },
      "invalid",
      ["compatibility.youtube"],
    ],
  ])("rejects %s with its paths", async (_label, patch, code, paths) => {
    const store = createAccountsConfigStore(configPath);
    const account = paths[0].startsWith("platform.kick.") ? KICK : TWITCH;
    const current = await store.load(account);
    const error = (() => {
      try {
        store.applyPatch(account, current, patch as never);
      } catch (caught) {
        return caught;
      }
      return undefined;
    })() as CliSettingsStoreError;
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect(error.code).toBe(code);
    expect(error.paths).toEqual(paths);
  });

  it("rejects a patch that is not an object", async () => {
    const store = createAccountsConfigStore(configPath);
    const current = await store.load(TWITCH);
    expect(() => store.applyPatch(TWITCH, current, null as never)).toThrow(CliSettingsStoreError);
  });
});

describe("load", () => {
  it("returns its own copy each time", async () => {
    const store = createAccountsConfigStore(configPath);
    const first = await store.load(TWITCH);
    first.platform.twitch.watchlistChannels.push("mutated");
    first.pollIntervalMinutes = 42;
    const second = await store.load(TWITCH);
    expect(second.platform.twitch.watchlistChannels).toEqual(["alpha", "beta"]);
    expect(second.pollIntervalMinutes).toBe(5);
  });

  it("sees a save and a hand edit on the next call", async () => {
    const store = createAccountsConfigStore(configPath);
    const loaded = await store.load(TWITCH);
    await store.save(TWITCH, { ...loaded, pollIntervalMinutes: 8 });
    expect((await store.load(TWITCH)).pollIntervalMinutes).toBe(8);
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        '"pollIntervalMinutes": 8',
        '"pollIntervalMinutes": 12',
      ),
      "utf8",
    );
    expect((await store.load(TWITCH)).pollIntervalMinutes).toBe(12);
  });
});

describe("load from a config file that stops loading", () => {
  it("keeps the last settings it read, reports once, and reads again once the file loads", async () => {
    const reports: CliSettingsStoreError[] = [];
    const store = createAccountsConfigStore(configPath, {
      onUnreadable: (error) => reports.push(error),
    });
    const good = await store.load(TWITCH);
    writeFileSync(configPath, '{ "settings": { "autoClaim": tru } }\n', "utf8");
    expect(await store.load(TWITCH)).toEqual(good);
    expect(await store.load(TWITCH)).toEqual(good);
    expect(reports.map((error) => error.code)).toEqual(["config_unreadable"]);
    // A save never writes over the broken file.
    await expect(store.save(TWITCH, good)).rejects.toMatchObject({ code: "config_unreadable" });
    writeFileSync(
      configPath,
      BASE_CONFIG.replace('"pollIntervalMinutes": 5', '"pollIntervalMinutes": 7'),
    );
    expect((await store.load(TWITCH)).pollIntervalMinutes).toBe(7);
  });

  it("throws when the file has never loaded", async () => {
    writeFileSync(configPath, "{ nope", "utf8");
    await expect(createAccountsConfigStore(configPath).load(TWITCH)).rejects.toMatchObject({
      code: "config_unreadable",
    });
  });
});

describe("controller-shaped saves", () => {
  // The controller saves applySettingsPatch output, normalized by the shared
  // mergeEngineSettings. If that normalizer and the CLI's drift apart, every
  // commit would rewrite the file or be rejected.
  it("accepts mergeEngineSettings output unchanged, from the template and after every change", async () => {
    for (const text of [BASE_CONFIG, defaultConfigJsonc()]) {
      writeFileSync(configPath, text, "utf8");
      const store = createAccountsConfigStore(configPath);
      for (const account of [TWITCH, KICK])
        await store.save(account, mergeEngineSettings(await store.load(account)));
      expect(readFileSync(configPath, "utf8")).toBe(text);
    }
    const store = createAccountsConfigStore(configPath);
    for (const account of [TWITCH, KICK]) {
      const engine = await store.load(account);
      for (const [path, value] of mutationsOf(account)) {
        setPath(engine as unknown as Record<string, unknown>, path, value);
      }
      await store.save(account, mergeEngineSettings(engine));
    }
    const saved = readFileSync(configPath, "utf8");
    for (const account of [TWITCH, KICK])
      await store.save(account, mergeEngineSettings(await store.load(account)));
    expect(readFileSync(configPath, "utf8")).toBe(saved);
  });
});

const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";

// The same settings as BASE_CONFIG, with two entries no one knows.
const UNKNOWN_ENTRIES = `    // The second account.
    "twitch-2": { "enabled": false, "watchlistChannels": ["Mixed", "case"] }, // Beside it.
    "kick-7": {
      // Kept as written.
      "priorityMode":   "lowest_availability"
    } // Last.`;
const ACCOUNTS_CONFIG = `{
  // Transport comment that must survive.
  "transport": "http",
  "authDir": "./credentials",
  "settings": {
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION},
    // Settings comment that must survive a value edit.
    "pollIntervalMinutes": 5
  },
  // One entry per account.
  "accounts": {
    "twitch": {
      // Entry comment that must survive a value edit.
      "watchlistChannels": ["alpha", "beta"],
      "autoClaim": true
    },
${UNKNOWN_ENTRIES}
  }
}
`;

const readText = () => readFileSync(configPath, "utf8");
const readRaw = () => parseJsonc(readText()) as Record<string, any>;
const backupsIn = (directory: string) =>
  readdirSync(directory)
    .filter((name) => name.includes(".bak"))
    .sort();
const accountFor = (path: string): AccountRef =>
  path.startsWith("platform.kick.") ? KICK : TWITCH;

async function change(
  store: AccountsConfigStore,
  account: AccountRef,
  edit: (settings: EngineSettings) => void,
): Promise<EngineSettings> {
  const settings = await store.load(account);
  edit(settings);
  await store.save(account, settings);
  return settings;
}

// An older version refuses a config with a channel it does not know, even an
// empty one, so a channel nobody set up must not appear in the file (#1450).
describe.each([
  ["old", BASE_CONFIG],
  ["old, from an older version", '{ "settings": { "pollIntervalMinutes": 5 } }'],
  [
    "old, from an older version, with Discord",
    `{ "settings": { "notifications": { "discord": { "webhookUrl": "${WEBHOOK}" } } } }`,
  ],
  ["accounts", ACCOUNTS_CONFIG],
])("notification channels in a config of the %s layout", (_layout, text) => {
  const channels = () => Object.keys(readRaw().settings.notifications ?? {});

  it("are written only once they are used", async () => {
    writeFileSync(configPath, text, "utf8");
    const before = channels();
    const store = createAccountsConfigStore(configPath);
    await change(store, TWITCH, (settings) => {
      settings.pollIntervalMinutes = 20;
    });
    expect(channels()).toEqual(before);
    await change(store, TWITCH, (settings) => {
      settings.notifications.discord.webhookUrl = WEBHOOK.replace("1234", "4321");
    });
    expect(channels()).toEqual(["discord"]);
    await change(store, TWITCH, (settings) => {
      settings.notifications.ntfy.topicUrl = "https://ntfy.example/drops-4711";
    });
    expect(channels()).toEqual(["discord", "ntfy"]);
  });
});

describe.each([
  ["old", BASE_CONFIG],
  ["accounts", ACCOUNTS_CONFIG],
])("accounts store on the %s layout", (layout, text) => {
  const mutations = Object.entries(MUTATIONS).filter(
    ([path]) => path !== "idleWatchlistFallbackOnly",
  );

  beforeEach(() => writeFileSync(configPath, text, "utf8"));

  it("loads each account's settings as the config file describes them", async () => {
    const store = createAccountsConfigStore(configPath);
    const { document } = loadConfig(configPath);
    for (const account of [TWITCH, KICK, TWITCH_2]) {
      expect(await store.load(account)).toEqual(
        toEngineSettings(composeAccountSettings(document, account)),
      );
    }
    expect((await store.load(TWITCH)).platform.kick.enabled).toBe(false);
  });

  it("round-trips every key changed at once", async () => {
    const store = createAccountsConfigStore(configPath);
    for (const account of [TWITCH, KICK]) {
      const saved = await change(store, account, (settings) => {
        for (const [path, value] of mutationsOf(account)) {
          setPath(settings as unknown as Record<string, unknown>, path, value);
        }
      });
      expect(await store.load(account)).toEqual(saved);
      expect(await createAccountsConfigStore(configPath).load(account)).toEqual(saved);
    }
  });

  it.each(mutations)("round-trips %s on its own", async (path, value) => {
    const store = createAccountsConfigStore(configPath);
    const account = accountFor(path);
    if (path === "platform.kick.channelPointGoals") {
      // The base fixtures have no Kick channels. A goal needs a listed channel.
      await change(store, account, (settings) => {
        settings.platform.kick.watchlistChannels = ["kicker"];
      });
    }
    const saved = await change(store, account, (settings) =>
      setPath(settings as unknown as Record<string, unknown>, path, value),
    );
    const reloaded = await store.load(account);
    expect(getPath(reloaded, path)).toEqual(value);
    expect(reloaded).toEqual(saved);
  });

  it("applies a patch to every key, as given", async () => {
    const store = createAccountsConfigStore(configPath);
    for (const [path, value] of mutations) {
      const account = accountFor(path);
      const next = store.applyPatch(account, await store.load(account), patchFor(path, value));
      expect(getPath(next, path), path).toEqual(value);
      await store.save(account, next);
    }
  });

  // Every key is changed first, so one that the app's reset forgets fails here.
  it.each([
    [TWITCH, KICK],
    [KICK, TWITCH],
  ])("takes the app's reset of $id, and of all accounts", async (account, other) => {
    const store = createAccountsConfigStore(configPath);
    for (const each of [TWITCH, KICK]) {
      await change(store, each, (settings) => {
        for (const [path, value] of mutationsOf(each))
          setPath(settings as unknown as Record<string, unknown>, path, value);
      });
    }
    const reset = async (scope: "account" | "all") =>
      store.save(
        account,
        store.applyPatch(account, await store.load(account), resetPatch(scope, account.platform)),
      );
    // Off as it was set, which is not the default.
    const own = { ...defaultAccountSettings(account.platform), enabled: false };
    const before = { one: await store.load(account), other: await store.load(other) };

    await reset("account");
    const { document } = loadConfig(configPath);
    expect(document.accounts[account.id]).toEqual(own);
    expect(await store.load(other)).toEqual(before.other);
    const afterAccount = await store.load(account);
    expect(splitSettingsPatch(afterAccount).all).toEqual(splitSettingsPatch(before.one).all);

    await reset("all");
    const afterAll = loadConfig(configPath).document;
    expect(afterAll.accounts).toEqual(document.accounts);
    expect(afterAll.shared).toEqual(
      Object.fromEntries(
        Object.keys(afterAll.shared).map((key) => [
          key,
          DEFAULT_CLI_SETTINGS[key as keyof typeof DEFAULT_CLI_SETTINGS],
        ]),
      ),
    );
  });

  it("writes nothing when nothing changes", async () => {
    const store = createAccountsConfigStore(configPath);
    for (const account of [TWITCH, KICK, TWITCH_2]) {
      await store.save(account, mergeEngineSettings(await store.load(account)));
    }
    expect(await store.update((document) => document)).toEqual({ changed: false });
    expect(readText()).toBe(text);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("keeps comments, key order and the layout when a shared setting changes", async () => {
    await change(createAccountsConfigStore(configPath), KICK, (settings) => {
      settings.pollIntervalMinutes = 20;
    });
    expect(readText()).toBe(text.replace('"pollIntervalMinutes": 5', '"pollIntervalMinutes": 20'));
    expect(loadConfig(configPath).document.layout).toBe(layout);
    expect(backupsIn(dir)).toEqual([]);
  });

  it("keeps the comments of a file from an older version when a shared setting changes", async () => {
    const old = `{
  // Above settings.
  "settings": {
    // The version.
    "schemaVersion": 12,
    // The interval.
    "pollIntervalMinutes": 5, // beside the interval
    "platform": {
      // Twitch.
      "twitch": {
        // Renamed since, so its comment goes with it.
        "watchlistStreakChannels": ["alpha"],
        // The channels.
        "watchlistChannels": ["alpha", "beta"]
      }
    }
  }
}
`;
    writeFileSync(configPath, old);
    const store = createAccountsConfigStore(configPath);
    const before = await store.load(TWITCH);
    await change(store, KICK, (settings) => {
      settings.pollIntervalMinutes = 20;
    });
    for (const comment of old.match(/\/\/.*/g)!) {
      if (!comment.includes("Renamed")) expect(readText()).toContain(comment);
    }
    expect(readText()).toContain('"pollIntervalMinutes": 20, // beside the interval');
    expect(readRaw().settings).toMatchObject({
      schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      platform: { twitch: { watchStreakChannels: ["alpha"] } },
    });
    expect(await store.load(TWITCH)).toEqual({ ...before, pollIntervalMinutes: 20 });
  });

  it("keeps comments, transport, authDir and key order when an account's setting changes", async () => {
    await change(createAccountsConfigStore(configPath), TWITCH, (settings) => {
      settings.autoClaim = false;
      settings.notifyNoDropsLeft = false;
    });
    expect(readText()).toContain("// Transport comment that must survive.");
    expect(readText()).toContain("// Settings comment that must survive a value edit.");
    const raw = readRaw();
    expect(Object.keys(raw)).toEqual(["transport", "authDir", "settings", "accounts"]);
    expect(raw.authDir).toBe("./credentials");
    expect(raw.settings).toEqual({
      schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      pollIntervalMinutes: 5,
      notifyNoDropsLeft: false,
    });
    expect(raw.accounts.twitch).toEqual({ watchlistChannels: ["alpha", "beta"], autoClaim: false });
  });

  it("leaves the old file intact when writing the temporary file fails", async () => {
    const store = createAccountsConfigStore(configPath, {
      fileSystem: {
        async writeTempFile(path, content) {
          await writeFile(path, content.slice(0, 10), "utf8");
          throw new Error("ENOSPC: no space left on device");
        },
      },
    });
    await expect(change(store, TWITCH, (settings) => (settings.autoClaim = false))).rejects.toThrow(
      "ENOSPC",
    );
    expect(readText()).toBe(text);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("leaves the old file intact when replacing it fails", async () => {
    const converted = vi.fn();
    const store = createAccountsConfigStore(configPath, {
      onConverted: converted,
      fileSystem: {
        async rename(from, to) {
          if (to === configPath) throw new Error("EXDEV: cross-device link not permitted");
          await rename(from, to);
        },
      },
    });
    const edit = (settings: EngineSettings) => {
      settings.autoClaim = false;
    };
    await expect(change(store, TWITCH, edit)).rejects.toThrow("EXDEV");
    expect(readText()).toBe(text);
    expect(tempFilesIn(dir)).toEqual([]);
    expect(converted).not.toHaveBeenCalled();
    // A later save works, and needs no second backup.
    await change(createAccountsConfigStore(configPath), TWITCH, edit);
    expect(loadConfig(configPath).document.accounts.twitch.autoClaim).toBe(false);
    expect(backupsIn(dir)).toEqual(layout === "old" ? ["config.json.bak"] : []);
  });

  it("replaces a symlinked config's target, with any backup beside it", async () => {
    const real = join(dir, "real");
    mkdirSync(real);
    const target = join(real, "config.json");
    writeFileSync(target, text, "utf8");
    rmSync(configPath);
    symlinkSync(target, configPath);
    await change(createAccountsConfigStore(configPath), TWITCH, (settings) => {
      settings.autoClaim = false;
    });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["config.json", "real"]);
    expect(backupsIn(real)).toEqual(layout === "old" ? ["config.json.bak"] : []);
    expect(loadConfig(target).document.accounts.twitch.autoClaim).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the file mode, and makes a config with a webhook owner-only",
    async () => {
      chmodSync(configPath, 0o640);
      const store = createAccountsConfigStore(configPath);
      await change(store, TWITCH, (settings) => (settings.autoClaim = false));
      expect(statSync(configPath).mode & 0o777).toBe(0o640);
      await change(store, TWITCH, (settings) => {
        settings.notifications.discord.webhookUrl = WEBHOOK;
      });
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    },
  );

  it("lands two saves made at once through two accounts", async () => {
    const store = createAccountsConfigStore(configPath);
    const twitch = await store.load(TWITCH);
    const kick = await store.load(KICK);
    twitch.autoClaim = false;
    kick.platform.kick.watchlistChannels = ["kicker"];
    await Promise.all([store.save(TWITCH, twitch), store.save(KICK, kick)]);
    expect(await store.load(TWITCH)).toEqual(twitch);
    expect(await store.load(KICK)).toEqual(kick);
    expect(tempFilesIn(dir)).toEqual([]);
  });

  it.each<[string, AccountRef, Record<string, unknown>, string]>([
    ["the other platform", KICK, { platform: { twitch: { enabled: true } } }, "platform.twitch"],
    ["the other platform", TWITCH_2, { platform: { kick: {} } }, "platform.kick"],
    [
      "a Twitch Extension for Kick",
      KICK,
      { twitchExtensions: { nopixel: { enabled: false } } },
      "twitchExtensions",
    ],
    [
      "the old watch order switch",
      TWITCH,
      { idleWatchlistFallbackOnly: true },
      "idleWatchlistFallbackOnly",
    ],
  ])("refuses a patch that sets %s", async (_label, account, patch, path) => {
    const store = createAccountsConfigStore(configPath);
    const current = await store.load(account);
    expect(() => store.applyPatch(account, current, patch as never)).toThrow(
      expect.objectContaining({
        code: "unrepresentable",
        paths: [path],
        message: expect.stringContaining(`"${path}"`),
      }),
    );
  });

  it("refuses a save of values the account has no place for", async () => {
    const store = createAccountsConfigStore(configPath);
    const settings = await store.load(KICK);
    settings.platform.twitch.enabled = true;
    settings.twitchExtensions.nopixel.enabled = true;
    settings.idleWatchlistFallbackOnly = false;
    await expect(store.save(KICK, settings)).rejects.toMatchObject({
      code: "unrepresentable",
      paths: [
        "idleWatchlistFallbackOnly",
        "platform.twitch.enabled",
        "twitchExtensions.nopixel.enabled",
      ],
    });
    expect(readText()).toBe(text);
  });

  it("gives an account without an entry one with only what differs from the defaults", async () => {
    await change(
      createAccountsConfigStore(configPath),
      { id: "twitch-3", platform: "twitch" },
      (s) => {
        s.priorityMode = "lowest_availability";
        s.twitchExtensions.nopixel.enabled = true;
      },
    );
    expect(readRaw().accounts["twitch-3"]).toEqual({
      priorityMode: "lowest_availability",
      twitchExtensions: { nopixel: { enabled: true } },
    });
  });

  it("writes an account nothing and keeps going after a change that throws", async () => {
    const store = createAccountsConfigStore(configPath);
    await expect(
      store.update(() => {
        throw new Error("changed my mind");
      }),
    ).rejects.toThrow("changed my mind");
    await expect(
      store.update((document) => ({
        ...document,
        accounts: { ...document.accounts, "twitch-0": defaultAccountSettings("twitch") },
      })),
    ).rejects.toMatchObject({ code: "invalid", paths: ["accounts.twitch-0"] });
    // Settings the file would read back differently are not saved at all.
    await expect(
      store.update((document) => ({
        ...document,
        shared: { ...document.shared, pollIntervalMinutes: 9000 },
      })),
    ).rejects.toMatchObject({ code: "verification_failed" });
    expect(readText()).toBe(text);
    expect(backupsIn(dir)).toEqual([]);
    await change(store, TWITCH, (settings) => (settings.autoClaim = false));
    expect((await store.load(TWITCH)).autoClaim).toBe(false);
  });
});

describe("converting the old layout", () => {
  const OLD = `{
  "storage": "json",
  // Beside the transport.
  "transport": "http",
  "settings": {
    // About the version.
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION}, // Beside the version.
    // About claiming.
    "autoClaim": false, // Beside claiming.
    // About the poll.
    "pollIntervalMinutes": 5,
    "preferKnownChannels": true,
    "twitchExtensions": { "nopixel": { "enabled": true } },
    "platform": {
      "twitch": { "watchlistChannels": ["Alpha"] }
    },
    // About the retries.
    "offlineRetryLimit": 7
  },
  // Last.
  "authDir": "./credentials"
}
`;
  const disable = (settings: EngineSettings) => {
    settings.platform.kick.enabled = false;
  };

  beforeEach(() => writeFileSync(configPath, OLD, "utf8"));

  it("moves what the file set, and leaves the rest of its text", async () => {
    const converted = vi.fn();
    const store = createAccountsConfigStore(configPath, { onConverted: converted });
    const before = await store.load(TWITCH);
    await change(store, KICK, disable);
    expect(readText()).toBe(`{
  "storage": "json",
  // Beside the transport.
  "transport": "http",
  "settings": {
    // About the version.
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION}, // Beside the version.
    // About the poll.
    "pollIntervalMinutes": 5,
    // About the retries.
    "offlineRetryLimit": 7
  },
  // Last.
  "authDir": "./credentials",
  "accounts": {
    "twitch": {
      "watchlistChannels": [
        "Alpha"
      ],
      "autoClaim": false,
      "preferKnownChannels": true,
      "twitchExtensions": {
        "nopixel": {
          "enabled": true
        }
      }
    },
    "kick": {
      "enabled": false,
      "autoClaim": false,
      "preferKnownChannels": true
    }
  }
}
`);
    expect(await store.load(TWITCH)).toEqual(before);
    const backup = join(dir, "config.json.bak");
    expect(readFileSync(backup, "utf8")).toBe(OLD);
    expect(converted.mock.calls).toEqual([[backup]]);
    // Once converted, it is an ordinary save.
    await change(store, KICK, (settings) => (settings.autoClaim = true));
    expect(converted).toHaveBeenCalledTimes(1);
    expect(backupsIn(dir)).toEqual(["config.json.bak"]);
  });

  it.each([false, true])(
    "turns idleWatchlistFallbackOnly: %s into an explicit order only when it converts",
    async (fallbackOnly) => {
      const line = `"idleWatchlistFallbackOnly": ${fallbackOnly},\n    "autoClaim": false,`;
      writeFileSync(configPath, OLD.replace('"autoClaim": false,', line), "utf8");
      const store = createAccountsConfigStore(configPath);
      await change(store, TWITCH, (settings) => (settings.pollIntervalMinutes = 9));
      expect(readText()).toContain(line);
      const orders = async () => [
        (await store.load(TWITCH)).platform.twitch.watchSourcePriority,
        (await store.load(KICK)).platform.kick.watchSourcePriority,
      ];
      const { platform } = await store.load(TWITCH);
      const before = await orders();
      await change(store, KICK, disable);
      const { settings, accounts } = readRaw();
      expect(settings).not.toHaveProperty("idleWatchlistFallbackOnly");
      expect((await store.load(TWITCH)).platform).toEqual(platform);
      expect(await orders()).toEqual(before);
      if (fallbackOnly) {
        // The order is the default one, so there is nothing to write.
        expect(before.map((order) => order[0])).toEqual(["drops", "drops"]);
        expect(accounts.twitch).not.toHaveProperty("watchSourcePriority");
        expect(accounts.kick).not.toHaveProperty("watchSourcePriority");
      } else {
        expect(accounts.twitch.watchSourcePriority?.[0]).toBe("watchlist");
        expect(accounts.kick.watchSourcePriority).toEqual(["watchlist", "drops"]);
      }
    },
  );

  it("converts every old settings version", async () => {
    const legacy = JSON.stringify({
      settings: {
        enabledLogLevels: ["info"],
        tablessMode: false,
        watchQueueFallbackOnly: false,
        autoClaimChannelPoints: false,
        pollIntervalMinutes: 4,
        platform: {
          twitch: { watchQueueChannels: ["legacy"], farmAllCategories: false },
          kick: { enabled: false },
        },
      },
      accounts: undefined,
    });
    writeFileSync(configPath, legacy, "utf8");
    const store = createAccountsConfigStore(configPath);
    const kick = await store.load(KICK);
    const saved = await change(store, TWITCH, (settings) => (settings.autoClaim = false));
    expect(await store.load(TWITCH)).toEqual(saved);
    expect(await store.load(KICK)).toEqual(kick);
    const raw = readRaw();
    expect(raw.settings.schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    expect(raw.settings).not.toHaveProperty("platform");
    expect(raw.settings).not.toHaveProperty("tablessMode");
    expect(raw.settings.enabledLogLevels).toEqual(["info"]);
  });

  it("converts without a change to the settings when the document asks for it", async () => {
    const store = createAccountsConfigStore(configPath);
    const result = await store.update((document) => {
      const { twitch: _removed, ...accounts } = document.accounts;
      return { ...document, layout: "accounts", accounts };
    });
    expect(result).toEqual({ changed: true, backup: join(dir, "config.json.bak") });
    expect(Object.keys(readRaw().accounts)).toEqual(["kick"]);
    writeFileSync(configPath, OLD, "utf8");
    expect(await store.update((document) => ({ ...document, layout: "accounts" }))).toEqual(result);
    expect(loadConfig(configPath).document.layout).toBe("accounts");
  });

  it("has saved, whatever the one told about the conversion does", async () => {
    const store = createAccountsConfigStore(configPath, {
      onConverted: () => {
        throw new Error("the log is gone");
      },
    });
    await change(store, KICK, disable);
    expect((await store.load(KICK)).platform.kick.enabled).toBe(false);
    writeFileSync(configPath, OLD, "utf8");
    const { changed, backup } = await store.update((document) => ({
      ...document,
      layout: "accounts",
    }));
    expect([changed, backup]).toEqual([true, join(dir, "config.json.bak")]);
  });

  it("copies the file's bytes into the backup, also those that are not valid text", async () => {
    const [start, end] = OLD.split("About the poll.");
    const bytes = Buffer.concat([Buffer.from(start), Buffer.from([0xe9]), Buffer.from(end)]);
    // The second time it finds its own backup.
    for (let count = 0; count < 2; count += 1) {
      writeFileSync(configPath, bytes);
      await change(createAccountsConfigStore(configPath), KICK, disable);
      expect(readFileSync(join(dir, "config.json.bak")).equals(bytes)).toBe(true);
      expect(backupsIn(dir)).toEqual(["config.json.bak"]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "leaves a broken link alone that has the backup's name",
    async () => {
      const link = join(dir, "config.json.bak");
      symlinkSync(join(dir, "gone"), link);
      await change(createAccountsConfigStore(configPath), KICK, disable);
      expect(readlinkSync(link)).toBe(join(dir, "gone"));
      expect(readFileSync(join(dir, "config.json.bak-2"), "utf8")).toBe(OLD);
      expect(existsSync(join(dir, "gone"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not take a link back to the config for a backup of it",
    async () => {
      symlinkSync(configPath, join(dir, "config.json.bak"));
      await change(createAccountsConfigStore(configPath), KICK, disable);
      expect(readFileSync(join(dir, "config.json.bak-2"), "utf8")).toBe(OLD);
    },
  );

  it("moves the value that counts when the file has a key twice", async () => {
    writeFileSync(
      configPath,
      OLD.replace('"offlineRetryLimit": 7', '"offlineRetryLimit": 7,\n    "autoClaim": true'),
      "utf8",
    );
    const store = createAccountsConfigStore(configPath);
    expect((await store.load(TWITCH)).autoClaim).toBe(true);
    await change(store, KICK, disable);
    expect(readRaw().settings).not.toHaveProperty("autoClaim");
    expect(readRaw().accounts.kick.autoClaim).toBe(true);
    expect((await store.load(TWITCH)).autoClaim).toBe(true);
  });

  it("takes the first backup name that is free or holds the same text", async () => {
    const another = join(dir, "config.json.bak");
    writeFileSync(another, "something else", "utf8");
    mkdirSync(join(dir, "config.json.bak-2"));
    const third = join(dir, "config.json.bak-3");
    const store = createAccountsConfigStore(configPath);
    for (let count = 0; count < 2; count += 1) {
      writeFileSync(configPath, OLD, "utf8");
      const { backup } = await store.update((document) => ({ ...document, layout: "accounts" }));
      expect(backup).toBe(third);
    }
    expect(readFileSync(another, "utf8")).toBe("something else");
    expect(readFileSync(third, "utf8")).toBe(OLD);
    expect(backupsIn(dir)).toEqual(["config.json.bak", "config.json.bak-2", "config.json.bak-3"]);
  });

  // The second and third hold a webhook that the parsed settings do not show.
  it.skipIf(process.platform === "win32").each([
    ["no webhook", OLD],
    [
      "a webhook under a key written twice",
      OLD.replace(
        '"offlineRetryLimit": 7',
        `"notifications": { "discord": { "webhookUrl": "${WEBHOOK}" } },
    "notifications": {}`,
      ),
    ],
    ["a webhook in a comment", `// ${WEBHOOK}\n${OLD}`],
    [
      "a webhook in its settings",
      OLD.replace(
        '"offlineRetryLimit": 7',
        `"notifications": { "discord": { "webhookUrl": "${WEBHOOK}" } }`,
      ),
    ],
  ])("gives only the owner the backup of a config with %s", async (_label, text) => {
    const backup = join(dir, "config.json.bak");
    const modeOf = (path: string) => statSync(path).mode & 0o777;
    for (const copied of [false, true]) {
      rmSync(backup, { force: true });
      // A copy made by hand, which others can read.
      if (copied) {
        writeFileSync(backup, text, "utf8");
        chmodSync(backup, 0o644);
      }
      writeFileSync(configPath, text, "utf8");
      chmodSync(configPath, 0o640);
      // Also when the same save removes the webhook from the config.
      await change(createAccountsConfigStore(configPath), KICK, (settings) => {
        disable(settings);
        settings.notifications.discord.webhookUrl = "";
      });
      expect(backupsIn(dir)).toEqual(["config.json.bak"]);
      expect(modeOf(backup)).toBe(0o600);
      // The config itself keeps its mode.
      expect(modeOf(configPath)).toBe(0o640);
    }
  });

  it("keeps the last settings when a moved key comes back by hand, and refuses to save", async () => {
    const onUnreadable = vi.fn();
    const store = createAccountsConfigStore(configPath, { onUnreadable });
    await change(store, KICK, disable);
    const good = await store.load(TWITCH);
    const broken = readText().replace('"schemaVersion"', '"autoClaim": true,\n    "schemaVersion"');
    writeFileSync(configPath, broken, "utf8");
    expect(await store.load(TWITCH)).toEqual(good);
    expect((await store.load(KICK)).platform.kick.enabled).toBe(false);
    expect(onUnreadable).toHaveBeenCalledTimes(1);
    expect(onUnreadable.mock.calls[0][0].message).toContain("settings.autoClaim");
    await expect(store.save(TWITCH, { ...good, autoClaim: true })).rejects.toMatchObject({
      code: "config_unreadable",
    });
    expect(readText()).toBe(broken);
  });
});

describe("saving one account's entry", () => {
  beforeEach(() => writeFileSync(configPath, ACCOUNTS_CONFIG, "utf8"));

  it("leaves the entries of accounts it does not know byte-identical", async () => {
    const store = createAccountsConfigStore(configPath);
    await change(store, TWITCH, (settings) => {
      settings.autoClaim = false;
      settings.platform.twitch.watchlistChannels = ["gamma"];
      settings.platform.twitch.rewardFilter = {
        ...settings.platform.twitch.rewardFilter,
        subscriptions: "skip",
      };
    });
    expect(readText()).toContain("// Entry comment that must survive a value edit.");
    expect(readText()).toContain(UNKNOWN_ENTRIES);
    expect(readRaw().accounts["kick-7"]).toEqual({ priorityMode: "lowest_availability" });
  });

  it("leaves entries on one line alone, also without a schema version", async () => {
    const other = '"twitch-2":{"watchlistChannels":["Mixed"],"enabled":true}';
    writeFileSync(configPath, `{ "accounts": { "twitch": { "enabled": true }, ${other} } }\n`);
    const store = createAccountsConfigStore(configPath);
    await change(store, TWITCH, (settings) => (settings.preferKnownChannels = false));
    expect(readText()).toContain(`{ "enabled": true, "preferKnownChannels": false }, ${other}`);
    expect(readRaw().settings).toEqual({ schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION });
  });

  it("brings entries of an older version to the current one", async () => {
    writeFileSync(
      configPath,
      `{
  "settings": { "schemaVersion": 4 },
  "accounts": {
    "twitch": { "farmAllCategories": false, "categories": [{ "id": "1", "name": "One" }] },
    "kick-7": { "farmAllCategories": false, "autoClaim": true }
  }
}
`,
      "utf8",
    );
    const store = createAccountsConfigStore(configPath);
    const kick7: AccountRef = { id: "kick-7", platform: "kick" };
    const before = await store.load(kick7);
    expect(before.platform.kick.categoryMode).toBe("include");
    await change(store, TWITCH, (settings) => (settings.autoClaim = false));
    expect(await store.load(kick7)).toEqual(before);
    expect(readRaw()).toEqual({
      settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION },
      accounts: {
        twitch: {
          categories: [{ id: "1", name: "One" }],
          categoryMode: "include",
          autoClaim: false,
        },
        "kick-7": { categoryMode: "include", autoClaim: true },
      },
    });
  });

  it("writes a value that reads differently once another one changes", async () => {
    writeFileSync(
      configPath,
      ACCOUNTS_CONFIG.replace(
        '"autoClaim": true',
        '"watchStreakChannels": ["alpha", "zed"], "watchStreakIgnoredChannels": ["zed"]',
      ),
      "utf8",
    );
    const store = createAccountsConfigStore(configPath);
    const saved = await change(store, TWITCH, (settings) => {
      settings.platform.twitch.watchStreakIgnoredChannels = [];
    });
    expect(saved.platform.twitch.watchStreakChannels).toEqual(["alpha"]);
    expect(await store.load(TWITCH)).toEqual(saved);
  });

  it("drops an ignored key only from the entry that changes", async () => {
    const other = `"twitch-2": { "tablessMode": true }`;
    writeFileSync(
      configPath,
      `{ "settings": { "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION}, "tablessMode": true }, "accounts": { "twitch": { "tablessMode": true }, ${other} } }`,
      "utf8",
    );
    const store = createAccountsConfigStore(configPath);
    await change(store, TWITCH, (settings) => (settings.autoClaim = false));
    expect(readText()).toContain(other);
    const { settings, accounts } = readRaw();
    expect(settings.tablessMode).toBe(true);
    expect(accounts.twitch).toEqual({ autoClaim: false });
  });

  it("removes only the entry an update leaves out", async () => {
    const store = createAccountsConfigStore(configPath);
    expect(
      await store.update((document) => {
        delete document.accounts["twitch-2"];
        return document;
      }),
    ).toEqual({ changed: true });
    const gone = UNKNOWN_ENTRIES.split("\n").slice(0, 2).join("\n");
    expect(readText()).toBe(ACCOUNTS_CONFIG.replace(`${gone}\n`, ""));
    await store.update((document) => ({ ...document, accounts: {} }));
    expect(readRaw().accounts).toEqual({});
    expect(loadConfig(configPath).document.layout).toBe("accounts");
    expect(backupsIn(dir)).toEqual([]);
  });
});

describe("store boundaries", () => {
  it("refuses to save over a config file it cannot load", async () => {
    const broken = '{ "transport": "http", "settings": { "autoClaim": tru } }\n';
    writeFileSync(configPath, broken, "utf8");
    const engine = toEngineSettings(DEFAULT_CLI_SETTINGS);
    engine.platform.kick.enabled = false;
    const error = await createAccountsConfigStore(configPath)
      .save(TWITCH, engine)
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect(error.code).toBe("config_unreadable");
    expect(readFileSync(configPath, "utf8")).toBe(broken);
  });

  // `run` reads config.json and never writes it; only `serve` saves settings.
  // The loop takes a settings store as an option, but never imports this one.
  it("is not used by the run loop", () => {
    const run = readFileSync(new URL("../src/runtime/run.ts", import.meta.url), "utf8");
    expect(run).not.toMatch(/from\s+["'][./]*settingsStore["']/);
  });

  it("is never written by the run loop, even when a settings message reaches it", async () => {
    const before = readFileSync(configPath, "utf8");
    let controller: FarmingController | undefined;
    let farmingSessions = async (): Promise<unknown[]> => [];
    const running = runLoop({
      settings: loadConfig(configPath).document,
      statePath: join(dir, "state.json"),
      storage: loopStorage({
        activity: jsonDocument(stateSidecarPath(join(dir, "state.json"), "activity")),
        diagnostics: jsonDocument(stateSidecarPath(join(dir, "state.json"), "diagnostics")),
      }),
      ...accountsOn(idleTransport()),
      logger: { ...createLogger("error"), log: () => {}, error: () => {} },
      checkCredentialAvailability: async () => ({ status: "available" }),
      // Only to reach the controller; `run` itself starts no host.
      startHost: async (started) => {
        controller = controllerOf(started);
        const engine = started.accounts()[0]!.engine!;
        farmingSessions = () => engine.activityHistory.loadSessions("twitch");
        return { close: async () => {} };
      },
    });
    try {
      await vi.waitFor(() => expect(controller).toBeDefined());
      await expect(
        controller!.handleMessage({ type: "saveSettings", settingsPatch: { autoClaim: false } }),
      ).rejects.toThrow(/applySettingsPatch/);
      await expect(
        controller!.handleMessage({
          type: "setPlatformEnabled",
          platform: "twitch",
          enabled: false,
        }),
      ).rejects.toThrow(/applySettingsPatch/);
      // Farming starts after the host. A stop before that leaves no activity.
      await vi.waitFor(async () => expect(await farmingSessions()).toHaveLength(1));
    } finally {
      process.emit("SIGTERM");
      await running;
    }
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(readdirSync(dir).sort()).toEqual([
      "config.json",
      "state.json.activity.json",
      "state.json.diagnostics.json",
    ]);
  });
});
