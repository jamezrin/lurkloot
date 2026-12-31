import { PLATFORMS } from "@lurkloot/shared/models";
import { toEngineSettings } from "../src/settings";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { defaultConfigJsonc, loadConfig, parseConfig } from "../src/config";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { removeAccount, signInAccount, signOutAccount } from "../src/accountRegistry";
import { openRuntimeStorage } from "../src/runtimeStorage";
import { defaultAccountSettings, type CliSettingsDocument } from "../src/settingsDocument";
import { createAccountsConfigStore } from "../src/settingsStore";
import { signIn } from "./helpers/accounts";
import { accountFile } from "./helpers/fakeFarming";
import { combinedSettings, settingsDocument } from "./helpers/settings";

const CONFIG_PATH = "/tmp/lurkloot/config.json";
const CLI_PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = join(CLI_PACKAGE_DIR, "dist/index.mjs");
const DEFAULT_DOCUMENT: CliSettingsDocument = {
  ...settingsDocument(DEFAULT_CLI_SETTINGS),
  layout: "accounts",
};
const LEGACY_WARNING =
  "settings.enabledLogLevels is deprecated and ignored; use --log debug|info|warn|error";

beforeAll(() => {
  // The bundle alone: nothing here uses the app UI or CycleTLS that a full build adds.
  execFileSync("pnpm", ["build:bundle"], { cwd: CLI_PACKAGE_DIR, stdio: "pipe" });
});

function cliEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SA_TWITCH_AUTH_TOKEN: undefined,
    SA_TWITCH_DEVICE_ID: undefined,
    SA_TWITCH_CLIENT_ID: undefined,
    SA_KICK_SESSION_TOKEN: undefined,
    LURKLOOT_UPDATE_CHECK: undefined,
    ...overrides,
  };
}

// Loads this class, the source of one, in place of impit's. The last preload wins.
const IMPIT_IS = (source: string) => `
  import { registerHooks } from "node:module";
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "impit"
        ? {
            url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(`export ${source}`)}),
            shortCircuit: true,
          }
        : next(specifier, context),
  });
`;

// Ends the CLI with its own exit code when a test lets it reach the network,
// instead of leaving a request to Twitch or Kick unnoticed. It covers Node's own
// networking and impit, which asks Kick on the "http" transport too.
const REFUSE = `() => {
  process.stderr.write("A test reached the network\\n");
  process.exit(97);
}`;
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`
  ${IMPIT_IS(`class Impit { fetch = ${REFUSE}; }`)}
  import net from "node:net";
  const refuse = ${REFUSE};
  globalThis.fetch = refuse;
  net.Socket.prototype.connect = refuse;
`)}`;

interface User {
  id: string;
  login: string;
}

// Instead of the network: both ways to sign in to Twitch, and who signed in.
// Nobody means that Twitch refuses the token.
const twitchSays = (user: User | null) =>
  `data:text/javascript,${encodeURIComponent(`
  const user = ${JSON.stringify(user)};
  const answers = {
    "/oauth2/validate": {
      client_id: "kd1unb4b3q4t58fwlpcbzcbnm76a8fp", user_id: user?.id, login: user?.login,
    },
    "/oauth2/device": {
      device_code: "d", user_code: "CODE", verification_uri: "v", interval: 0, expires_in: 60,
    },
    "/oauth2/token": { access_token: "new-token" },
    "/gql": { data: { currentUser: user } },
  };
  globalThis.fetch = async (url) => Response.json(answers[new URL(url).pathname]);
`)}`;
const OWL: User = { id: "42", login: "owl" };
const FOX: User = { id: "43", login: "redfox" };

// The same for Kick, which is asked through impit.
const kickSays = (user: User | null) =>
  `data:text/javascript,${encodeURIComponent(
    IMPIT_IS(`class Impit {
      async fetch() {
        return ${
          user
            ? `Response.json(${JSON.stringify({ id: Number(user.id), username: user.login })})`
            : 'Response.json({ message: "Unauthenticated." }, { status: 401 })'
        };
      }
    }`),
  )}`;

function runCli(
  configPath: string,
  args: string[],
  overrides?: NodeJS.ProcessEnv,
  ...preloads: string[]
) {
  return runCliWithInput("", configPath, args, overrides, ...preloads);
}

function runCliWithInput(
  input: string,
  configPath: string,
  args: string[],
  overrides?: NodeJS.ProcessEnv,
  ...preloads: string[]
) {
  return spawnSync(
    process.execPath,
    [
      ...[NO_NETWORK, ...preloads].flatMap((preload) => ["--import", preload]),
      CLI_PATH,
      ...args,
      "--config",
      configPath,
    ],
    {
      cwd: CLI_PACKAGE_DIR,
      encoding: "utf8",
      env: cliEnv(overrides),
      input,
    },
  );
}

function writeLegacyConfig(dir: string): string {
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      transport: "http",
      settings: {
        enabledLogLevels: ["error"],
        platform: {
          twitch: { enabled: false },
          kick: { enabled: false },
        },
      },
    }),
  );
  return path;
}

describe("parseConfig", () => {
  it("defaults to the impersonate transport and <configDir>/auth", () => {
    const config = parseConfig({}, CONFIG_PATH);
    expect(config.transport).toBe("impersonate");
    expect(config.authDir).toBe(resolve("/tmp/lurkloot", "auth"));
  });

  it("resolves authDir relative to the config file directory", () => {
    const config = parseConfig({ authDir: "creds" }, CONFIG_PATH);
    expect(config.authDir).toBe(resolve("/tmp/lurkloot", "creds"));
  });

  it("merges settings over the CLI defaults", () => {
    const config = parseConfig({ settings: { pollIntervalMinutes: 7 } }, CONFIG_PATH);
    expect(combinedSettings(config.document).pollIntervalMinutes).toBe(7);
    // A field left out of the config still gets its default.
    expect(typeof combinedSettings(config.document).autoClaim).toBe("boolean");
    expect(combinedSettings(config.document).platform.twitch).toBeDefined();
  });

  it("reads a file with accounts into one document", () => {
    const config = parseConfig(
      {
        settings: { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION, pollIntervalMinutes: 7 },
        accounts: {
          twitch: { autoClaim: false, watchlistChannels: ["a"] },
          "twitch-2": { watchlistChannels: ["b"] },
          kick: { enabled: false },
        },
      },
      CONFIG_PATH,
    );
    expect(config.document.layout).toBe("accounts");
    expect(Object.keys(config.document.accounts)).toEqual(["twitch", "twitch-2", "kick"]);
    expect(config.document.shared.pollIntervalMinutes).toBe(7);
    expect(config.document.accounts).toMatchObject({
      twitch: { enabled: true, autoClaim: false, watchlistChannels: ["a"] },
      kick: { enabled: false, autoClaim: true },
    });
    expect(parseConfig({ settings: {} }, CONFIG_PATH).document.layout).toBe("old");
  });

  it("warns about an account's entry by its path in the file", () => {
    const config = parseConfig(
      {
        settings: { schemaVersion: 6, enabledLogLevels: ["error"] },
        accounts: {
          "twitch-2": {
            idleWatchlistChannels: ["a"],
            categoryMode: "exclude",
            farmingEligibility: { farmSubscriptionCampaigns: false },
            priorityMode: "priority_list_only",
          },
        },
      },
      CONFIG_PATH,
    );
    expect(config.warnings).toEqual([
      LEGACY_WARNING,
      "accounts.twitch-2.priorityMode is from an older version; accounts.twitch-2.rewardFilter.favouriteKinds and accounts.twitch-2.rewardFilter.kinds are now empty",
      'accounts.twitch-2.categoryMode "exclude" is now "all", with its categories moved to accounts.twitch-2.blockedCategories',
      "accounts.twitch-2.farmingEligibility.farmSubscriptionCampaigns is now accounts.twitch-2.rewardFilter.subscriptions",
      "accounts.twitch-2.idleWatchlistChannels is deprecated; use accounts.twitch-2.watchlistChannels",
    ]);
  });

  it("warns once when enabledLogLevels is present", () => {
    const config = parseConfig({ settings: { enabledLogLevels: ["error"] } }, CONFIG_PATH);
    expect(config.warnings).toEqual([
      "settings.enabledLogLevels is deprecated and ignored; use --log debug|info|warn|error",
    ]);
  });

  it("loads a top-level farmPinnedOnly with one warning, farming only pins on both platforms", () => {
    const config = parseConfig({ settings: { farmPinnedOnly: true } }, CONFIG_PATH);
    for (const platform of PLATFORMS) {
      expect(combinedSettings(config.document).platform[platform].rewardFilter).toMatchObject({
        kinds: [],
        favouriteKinds: [],
      });
      expect(combinedSettings(config.document).platform[platform]).not.toHaveProperty(
        "farmPinnedOnly",
      );
    }
    expect(config.warnings).toEqual([
      "settings.farmPinnedOnly moved to platform.twitch and platform.kick farmPinnedOnly; then platform.twitch.farmPinnedOnly is now empty favouriteKinds and kinds in platform.twitch.rewardFilter; then platform.kick.farmPinnedOnly is now empty favouriteKinds and kinds in platform.kick.rewardFilter",
    ]);
  });

  // The value is applied, so the warning must not call it ignored, and it
  // names only the key the file contains, not the one migration 8 copied it to
  // before migration 9 renamed it.
  it("says where a v7 unlinked switch went instead of calling it ignored", () => {
    const config = parseConfig(
      { settings: { schemaVersion: 7, farmingEligibility: { farmUnlinkedCampaigns: false } } },
      CONFIG_PATH,
    );
    expect(combinedSettings(config.document).platform.twitch.unlinkedCampaigns).toBe("skip");
    expect(combinedSettings(config.document).platform.kick.unlinkedCampaigns).toBe("skip");
    expect(config.warnings).toEqual([
      "settings.farmingEligibility.farmUnlinkedCampaigns moved to platform.twitch and platform.kick unlinkedCampaigns",
    ]);
  });

  it("warns about a v6 exclude mode even without a categories list", () => {
    const config = parseConfig(
      { settings: { schemaVersion: 6, platform: { twitch: { categoryMode: "exclude" } } } },
      CONFIG_PATH,
    );
    expect(combinedSettings(config.document).platform.twitch.categoryMode).toBe("all");
    expect(config.warnings).toEqual([
      'settings.platform.twitch.categoryMode "exclude" is now "all", with its categories moved to platform.twitch.blockedCategories',
    ]);
  });

  it("says that an unversioned running: false switched a listed platform off", () => {
    const config = parseConfig(
      { settings: { running: false, platform: { twitch: { enabled: true } } } },
      CONFIG_PATH,
    );
    expect(combinedSettings(config.document).platform.twitch.enabled).toBe(false);
    expect(config.warnings).toEqual([
      "settings.running was removed; automation was switched off, so twitch kept the disabled state they were shown with",
    ]);
  });

  it("loads a config that still sets tablessMode, warning that it is ignored", () => {
    const config = parseConfig({ settings: { tablessMode: false } }, CONFIG_PATH);
    expect(combinedSettings(config.document)).not.toHaveProperty("tablessMode");
    expect(config.warnings).toEqual([
      "settings.tablessMode is ignored: the CLI has no browser tabs, so it always watches tabless",
    ]);
  });

  it("keeps the first 30 watchlist channels and names the ones it drops", () => {
    const channels = Array.from({ length: 33 }, (_, index) => `channel${index + 1}`);
    const config = parseConfig(
      { settings: { platform: { kick: { watchlistChannels: channels } } } },
      CONFIG_PATH,
    );
    expect(combinedSettings(config.document).platform.kick.watchlistChannels).toEqual(
      channels.slice(0, 30),
    );
    expect(config.warnings).toEqual([
      "settings.platform.kick.watchlistChannels: The kick watchlist holds at most 30 channels; ignoring the other 3: channel31, channel32, channel33",
    ]);
  });

  it("does not warn for an watchlist at the limit, counting duplicates once", () => {
    const channels = Array.from({ length: 30 }, (_, index) => `channel${index + 1}`);
    const config = parseConfig(
      {
        settings: {
          platform: { twitch: { watchlistChannels: [...channels, "Channel1", "@channel2"] } },
        },
      },
      CONFIG_PATH,
    );
    expect(combinedSettings(config.document).platform.twitch.watchlistChannels).toEqual(channels);
    expect(config.warnings).toEqual([]);
  });

  it("moves top-level campaign pins and exclusions onto both platforms, warning", () => {
    const config = parseConfig(
      { settings: { campaignPins: ["pin"], excludedCampaignIds: ["skip"] } },
      CONFIG_PATH,
    );
    for (const platform of PLATFORMS) {
      expect(combinedSettings(config.document).platform[platform].campaignPins).toEqual(["pin"]);
      expect(combinedSettings(config.document).platform[platform].excludedCampaignIds).toEqual([
        "skip",
      ]);
    }
    expect(config.warnings).toEqual([
      "settings.campaignPins moved to platform.twitch.campaignPins and platform.kick.campaignPins",
      "settings.excludedCampaignIds moved to platform.twitch.excludedCampaignIds and platform.kick.excludedCampaignIds",
    ]);
  });

  it("has no config warnings by default", () => {
    expect(parseConfig({}, CONFIG_PATH).warnings).toEqual([]);
  });

  it("surfaces credential-safe compatibility resolver warnings", () => {
    const config = parseConfig(
      {
        settings: { compatibility: { twitch: { profile: "secret-unknown-profile" } } },
      },
      CONFIG_PATH,
    );

    expect(config.warnings).toEqual([
      "Unknown Twitch profile compatibility selection; using twitch-2026-10",
    ]);
    expect(config.warnings.join(" ")).not.toContain("secret-unknown-profile");
  });

  it("defers identity-specific Twitch compatibility warnings until credentials are loaded", () => {
    const config = parseConfig(
      {
        settings: {
          compatibility: { twitch: { heartbeatTransport: "twitch-heartbeat-trowel-v1" } },
        },
      },
      CONFIG_PATH,
    );

    expect(config.warnings).toEqual([]);
  });

  it("rejects extension-only settings copied from the browser config", () => {
    expect(() => parseConfig({ settings: { adFocusMode: "window" } }, CONFIG_PATH)).toThrow(
      /extension-only/,
    );
  });

  it("rejects diagnosticLogging as extension-only", () => {
    expect(() => parseConfig({ settings: { diagnosticLogging: true } }, CONFIG_PATH)).toThrow(
      /extension-only/,
    );
  });

  it("rejects an unknown top-level config key", () => {
    expect(() => parseConfig({ credentials: {} }, CONFIG_PATH)).toThrow(/Unknown config key/);
  });

  it("accepts every known transport", () => {
    for (const transport of ["http", "impersonate", "impit", "cycletls"] as const) {
      expect(parseConfig({ transport }, CONFIG_PATH).transport).toBe(transport);
    }
  });

  it("rejects the retired browser transport", () => {
    expect(() => parseConfig({ transport: "browser" }, CONFIG_PATH)).toThrow(/Unknown transport/);
  });

  it("rejects an unknown transport", () => {
    expect(() => parseConfig({ transport: "carrier-pigeon" }, CONFIG_PATH)).toThrow(
      /Unknown transport/,
    );
  });

  it("rejects a non-object config", () => {
    expect(() => parseConfig([], CONFIG_PATH)).toThrow(/must be a JSON object/);
    expect(() => parseConfig(null, CONFIG_PATH)).toThrow(/must be a JSON object/);
  });

  it("warns with the full deprecated and replacement paths", () => {
    const config = parseConfig(
      {
        settings: {
          watchQueueFallbackOnly: false,
          platform: { kick: { watchQueueChannels: ["a"] } },
        },
      },
      CONFIG_PATH,
    );
    expect(config.warnings).toContain(
      "settings.watchQueueFallbackOnly is deprecated; use settings.idleWatchlistFallbackOnly",
    );
    // The Watch Queue key was renamed twice; the warning names the current key.
    expect(config.warnings).toContain(
      "settings.platform.kick.watchQueueChannels is deprecated; use settings.platform.kick.watchlistChannels",
    );
    expect(config.warnings.join("\n")).not.toContain("idleWatchlistChannels");
  });

  it("warns about a moved property with its destination path", () => {
    const config = parseConfig({ settings: { autoClaimChannelPoints: false } }, CONFIG_PATH);
    expect(config.warnings).toContain(
      "settings.autoClaimChannelPoints moved to settings.platform.twitch.autoClaimChannelPoints",
    );
  });

  it("repeats the warnings on every independent load", () => {
    const raw = { settings: { watchQueueFallbackOnly: false } };
    expect(parseConfig(raw, CONFIG_PATH).warnings).toEqual(parseConfig(raw, CONFIG_PATH).warnings);
  });

  it("emits no migration warnings for a config with no deprecated keys", () => {
    expect(
      parseConfig({ settings: { schemaVersion: 1, autoClaim: true } }, CONFIG_PATH).warnings,
    ).toEqual([]);
  });

  it("generates a template that carries the current schema version", () => {
    expect(defaultConfigJsonc()).toContain(`"schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION}`);
    expect(parseConfig(parseJsonc(defaultConfigJsonc()), CONFIG_PATH).warnings).toEqual([]);
  });

  it("never rewrites the config file while migrating", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-config-"));
    const path = join(dir, "config.jsonc");
    writeFileSync(path, '{ "settings": { "watchQueueFallbackOnly": false } }\n');
    const before = readFileSync(path, "utf8");
    const beforeStat = statSync(path).mtimeMs;

    const config = loadConfig(path);

    expect(config.document.accounts.twitch.watchSourcePriority[0]).toBe("watchlist");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(statSync(path).mtimeMs).toBe(beforeStat);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("loadConfig", () => {
  it("creates and loads a documented default JSONC config when the file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-config-"));
    try {
      const path = join(dir, "nested", "config.json");
      const config = loadConfig(path);
      const generated = readFileSync(path, "utf8");

      expect(generated).toContain("// Credentials are stored separately");
      expect(generated).toContain('"transport": "impersonate"');
      expect(generated).toContain("Compatibility identifiers are bundled");
      expect(generated).toContain("Raw destinations and hashes cannot be supplied");
      expect(generated).toContain('"heartbeatTransport": "auto"');
      expect(generated).toContain('"inventoryQueryVersion": "auto"');
      expect(generated).toContain('"claimLinkHandling": "auto"');
      expect(config.transport).toBe("impersonate");
      expect(config.authDir).toBe(join(dir, "nested", "auth"));
      expect(config.document).toEqual(DEFAULT_DOCUMENT);
      // Owner-only, since it can come to hold a webhook URL.
      if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a config that the first save of an account's setting does not convert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-config-"));
    try {
      const path = join(dir, "config.json");
      loadConfig(path);
      const store = createAccountsConfigStore(path);
      const kick = { id: "kick", platform: "kick" } as const;
      const settings = await store.load(kick);
      settings.autoClaim = false;
      settings.platform.kick.watchlistChannels = ["owl"];
      await store.save(kick, settings);
      expect(readdirSync(dir)).toEqual(["config.json"]);
      expect(readFileSync(path, "utf8")).toContain("Compatibility identifiers are bundled");
      const { accounts } = loadConfig(path).document;
      expect(accounts.kick).toMatchObject({ autoClaim: false, watchlistChannels: ["owl"] });
      expect(accounts.twitch).toEqual(defaultAccountSettings("twitch"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts comments and trailing commas in an existing config", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-config-"));
    try {
      const path = join(dir, "config.jsonc");
      writeFileSync(
        path,
        `{
        // Kick-compatible transport
        "transport": "impersonate",
        "settings": {
          "pollIntervalMinutes": 7,
        },
      }`,
      );

      expect(combinedSettings(loadConfig(path).document).pollIntervalMinutes).toBe(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a useful location for malformed JSONC", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-config-"));
    try {
      const path = join(dir, "config.json");
      writeFileSync(path, '{\n  "transport":,\n}\n');
      expect(() => loadConfig(path)).toThrow(/not valid JSONC: .*line 2, column/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the generated template aligned with runtime defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-config-"));
    try {
      const path = join(dir, "config.json");
      writeFileSync(path, defaultConfigJsonc());
      expect(defaultConfigJsonc()).toContain('"skipUnfinishableRewards": true');
      expect(defaultConfigJsonc()).toContain(
        "0 uses exact feasibility; 1-60 adds a safety buffer.",
      );
      expect(defaultConfigJsonc()).toContain('"deadlineSafetyMarginMinutes": 5');
      expect(loadConfig(path).warnings).toEqual([]);
      expect(loadConfig(path).document).toEqual(DEFAULT_DOCUMENT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents the per-platform eligibility keys in the template", () => {
    // These gate what a headless run earns, so an omitted key is a real
    // documentation gap — and the round-trip above cannot catch it.
    const { accounts } = parseJsonc(defaultConfigJsonc());
    for (const platform of PLATFORMS) {
      const defaults = DEFAULT_CLI_SETTINGS.platform[platform];
      expect(accounts[platform]).toMatchObject({
        rewardFilter: defaults.rewardFilter,
        unlinkedCampaigns: defaults.unlinkedCampaigns,
        campaignMode: defaults.campaignMode,
        pickedCampaignIds: defaults.pickedCampaignIds,
      });
    }
  });

  it("sets every setting of either kind in the template, and nothing else", () => {
    const { settings, accounts } = parseJsonc(defaultConfigJsonc());
    const { schemaVersion, ...shared } = settings;
    expect(schemaVersion).toBe(CURRENT_SETTINGS_SCHEMA_VERSION);
    expect(shared).toEqual(DEFAULT_DOCUMENT.shared);
    expect(Object.keys(accounts)).toEqual(["twitch", "kick"]);
    for (const platform of PLATFORMS)
      expect(Object.keys(accounts[platform]).sort()).toEqual(
        Object.keys(defaultAccountSettings(platform)).sort(),
      );
  });

  it("says in the template how an entry gets its name", () => {
    expect(defaultConfigJsonc()).toContain("lurkloot auth status");
  });

  it("documents the category mode and both of its values in the template", () => {
    // The round-trip merges defaults, so an omitted key would still pass there.
    // Assert the template renders the key and explains every mode, since the
    // template doubles as the CLI settings reference.
    const template = defaultConfigJsonc();
    expect(template).toContain(
      `"categoryMode": "${DEFAULT_CLI_SETTINGS.platform.twitch.categoryMode}"`,
    );
    expect(template).not.toContain("farmAllCategories");
    for (const mode of ["all", "include"]) expect(template).toContain(`"${mode}"`);
    expect(template).not.toContain('"exclude"');
    // Ranking and the denylist are their own lists now (#352).
    expect(template).toContain('"favouriteCategories"');
    expect(template).toContain('"blockedCategories"');
  });

  it("documents the post-claim handoff settings in the template", () => {
    // The round-trip above merges defaults, so an omitted key would still pass
    // there. Assert the template itself carries them, with the rendered values.
    const template = defaultConfigJsonc();
    expect(template).toContain(`"postClaimHandoff": ${DEFAULT_CLI_SETTINGS.postClaimHandoff}`);
    expect(template).toContain(
      `"postClaimHandoffIntervalSeconds": ${DEFAULT_CLI_SETTINGS.postClaimHandoffIntervalSeconds}`,
    );
    expect(template).toContain(
      `"postClaimHandoffMaxSeconds": ${DEFAULT_CLI_SETTINGS.postClaimHandoffMaxSeconds}`,
    );
  });
});

describe("CLI config warning integration", () => {
  it("reports Kick route transitions and one summary from discover --log debug", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-discover-routes-"));
    try {
      const configPath = join(dir, "config.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          transport: "http",
          settings: {
            platform: { twitch: { enabled: false }, kick: { enabled: true } },
          },
        }),
      );
      const fakeNetwork =
        "globalThis.fetch = async (url) => { if (!['https://web.kick.com/api/v1/drops/campaigns', 'https://web.kick.com/api/v1/drops/progress'].includes(String(url))) throw new Error('Unexpected request'); return new Response(JSON.stringify({data: []}), {status: 200, headers: {'content-type': 'application/json'}}); };";
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(fakeNetwork)}`,
          CLI_PATH,
          "discover",
          "--log",
          "debug",
          "--config",
          configPath,
        ],
        {
          cwd: CLI_PACKAGE_DIR,
          encoding: "utf8",
          env: {
            ...process.env,
            SA_KICK_SESSION_TOKEN: undefined,
            SA_TWITCH_AUTH_TOKEN: undefined,
            SA_TWITCH_DEVICE_ID: undefined,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("discovered 0 campaign(s)");
      expect(result.stderr.match(/INFO \[kick\] Kick fetch web\.kick\.com/g) ?? []).toHaveLength(1);
      expect(
        result.stderr.match(
          /DEBUG \[kick\] Kick fetch success summary: web\.kick\.com\.background=2/g,
        ) ?? [],
      ).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["validate-config", ["validate-config"]],
    ["discover", ["discover"]],
    ["run once", ["run", "--once"]],
    ["auth status", ["auth", "status"]],
  ])("emits the legacy warning exactly once for %s", (_name, args) => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    try {
      const result = runCli(writeLegacyConfig(dir), args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr.split(LEGACY_WARNING)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters the legacy warning at --log error", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    try {
      const result = runCli(writeLegacyConfig(dir), ["validate-config", "--log", "error"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain(LEGACY_WARNING);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps validate-config stdout as valid JSON while warning on stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    try {
      const result = runCli(writeLegacyConfig(dir), ["validate-config"]);
      expect(result.status, result.stderr).toBe(0);
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      expect(JSON.parse(result.stdout)).toMatchObject({ transport: "http" });
      expect(result.stdout).not.toContain(LEGACY_WARNING);
      expect(result.stderr).toContain(LEGACY_WARNING);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("auth commands", () => {
  let dir: string;
  let configPath: string;
  let authDir: string;
  // The old layout turns off `twitch` and `kick` only. A test that runs the CLI
  // with another account needs this, so that nothing reaches the network.
  const turnOff = (...ids: string[]) =>
    writeFileSync(
      configPath,
      JSON.stringify({
        transport: "http",
        accounts: Object.fromEntries(ids.map((id) => [id, { enabled: false }])),
      }),
    );
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    configPath = writeLegacyConfig(dir);
    authDir = join(dir, "auth");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const status = (env?: NodeJS.ProcessEnv) => {
    const result = runCli(configPath, ["auth", "status"], env);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };

  it("status lists each account, without credentials or user ids", () => {
    expect(status()).toEqual({ authDir, accounts: [] });

    const twitch = { authToken: "secret-token", clientId: "client" };
    const identity = { userId: "4242", login: "nightowl" };
    signInAccount(authDir, "twitch", "twitch", { twitch }, identity);
    signIn(authDir, { kick: { sessionToken: "secret-session" } });
    signOutAccount(authDir, "kick");
    expect(status()).toEqual({
      authDir,
      accounts: [
        {
          id: "twitch",
          platform: "twitch",
          login: "nightowl",
          credentials: { authToken: true, deviceId: false, kasadaSessionCookie: false },
          source: "stored",
          status: "checking",
        },
        {
          id: "kick",
          platform: "kick",
          credentials: { sessionToken: false },
          source: "none",
          status: "missing_credentials",
          reasonCode: "credentials_missing",
        },
      ],
    });
  });

  it("status does not give an environment sign-in the stored name", () => {
    signInAccount(authDir, "twitch", "twitch", { twitch: { authToken: "a" } }, { login: "owl" });
    const [account] = status({ SA_TWITCH_AUTH_TOKEN: "env" }).accounts;
    expect(account).toMatchObject({ id: "twitch", source: "environment" });
    expect(account).not.toHaveProperty("login");
  });

  it("every command agrees on which accounts repeat another", async () => {
    const twitch = { authToken: "secret-token" };
    // The user stored for `twitch` is not the one the variable signs in.
    for (const id of ["twitch", "twitch-2", "twitch-3"])
      signInAccount(authDir, id, "twitch", { twitch }, { userId: "4242" });
    turnOff("twitch", "twitch-2", "twitch-3", "kick");
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    const repeats = (accounts: Array<{ id: string; repeats?: string }>) =>
      accounts.map((account) => [account.id, account.repeats]);
    expect(repeats(status().accounts)).toEqual([
      ["twitch", undefined],
      ["twitch-2", "twitch"],
      ["twitch-3", "twitch"],
    ]);
    expect(repeats(status(env).accounts)).toEqual([
      ["twitch", undefined],
      ["twitch-2", undefined],
      ["twitch-3", "twitch-2"],
    ]);
    expect(JSON.stringify(status())).not.toContain("idle");
    const left = /The account twitch-3 is not farmed, because it is the same user as twitch-2/g;

    const discover = runCli(configPath, ["discover"], env);
    expect(discover.status, discover.stderr).toBe(0);
    for (const id of ["twitch", "twitch-2", "kick"])
      expect(discover.stderr).toContain(`[${id}] disabled in config`);
    expect(discover.stderr.match(left)).toHaveLength(1);
    const named = runCli(configPath, ["discover", "--account", "twitch-3"], env);
    expect(named.status, named.stderr).toBe(1);
    expect(named.stderr.match(left)).toHaveLength(1);

    // Without the variable, so that it waits for no second engine.
    const run = runCli(configPath, ["run", "--once"]);
    expect(run.status, run.stderr).toBe(0);
    expect(
      run.stderr.match(/is not farmed, because it is the same user as twitch\./g),
    ).toHaveLength(2);
    expect(readdirSync(join(dir, "state.json.accounts")).sort()).toEqual(["kick", "twitch"]);

    const report = runCli(configPath, ["diagnostics", "export"], env);
    expect(report.stdout.match(/^Account: .*$/gm)).toEqual([
      "Account: twitch",
      "Account: twitch-2",
      "Account: twitch-3 (repeats twitch-2)",
      "Account: kick",
    ]);
  });

  // The sign-ins by account id, as [token, username].
  const signIns = () =>
    Object.fromEntries(
      JSON.parse(readFileSync(join(authDir, "credentials.json"), "utf8")).accounts.map(
        (account: {
          id: string;
          login?: string;
          credentials?: { authToken?: string; sessionToken?: string };
        }) => [
          account.id,
          [account.credentials?.authToken ?? account.credentials?.sessionToken, account.login],
        ],
      ),
    );
  // Stores an account's sign-in as one token named after its id.
  const has = (id: string, user?: User) => {
    const platform = id.startsWith("twitch") ? "twitch" : "kick";
    const token = `${id}-old`;
    signInAccount(
      authDir,
      id,
      platform,
      { twitch: { authToken: token }, kick: { sessionToken: token } },
      user && { userId: user.id, login: user.login },
    );
  };
  // The command fails with a message alone, and changes no sign-in.
  const refused = (result: ReturnType<typeof runCli>, before: string) => {
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("    at ");
    expect(result.stderr).not.toContain("--help");
    expect(result.stderr).not.toMatch(/new-?token/);
    expect(readFileSync(join(authDir, "credentials.json"), "utf8")).toBe(before);
    return result.stderr.trim().split("\n").at(-1)!;
  };
  const credentials = () => readFileSync(join(authDir, "credentials.json"), "utf8");
  const exported = (credentials: object) => {
    const path = join(dir, "export.json");
    writeFileSync(path, JSON.stringify({ version: 1, credentials }));
    return path;
  };
  const TWITCH_PART = { authToken: "new-token", clientId: "client" };
  const KICK_PART = { sessionToken: "new-session" };
  const ADDRESS = "https://www.twitch.tv/#access_token=newtoken&token_type=bearer";

  describe("signing in to Twitch", () => {
    const ways: Array<[string, (args: string[], user: User | null) => ReturnType<typeof runCli>]> =
      [
        [
          "browser-login",
          (args, user) =>
            runCliWithInput(
              ADDRESS,
              configPath,
              ["auth", "twitch", "browser-login", ...args],
              undefined,
              twitchSays(user),
            ),
        ],
        [
          "device-login",
          (args, user) =>
            runCli(
              configPath,
              ["auth", "twitch", "device-login", ...args],
              undefined,
              twitchSays(user),
            ),
        ],
        [
          "import",
          (args, user) =>
            runCli(
              configPath,
              ["auth", "import", exported({ twitch: TWITCH_PART }), ...args],
              undefined,
              twitchSays(user),
            ),
        ],
      ];

    it.each(ways)("with %s adds an account or refreshes one, and says which", (_name, login) => {
      has("twitch", OWL);
      const added = login([], FOX);
      expect(added.status, added.stderr).toBe(0);
      expect(added.stderr).toContain("Added the account twitch-2 (redfox)");
      const refreshed = login([], OWL);
      expect(refreshed.status, refreshed.stderr).toBe(0);
      expect(refreshed.stderr).toContain("Refreshed the sign-in of twitch (owl)");
      const named = login(["--account", "twitch-2"], FOX);
      expect(named.status, named.stderr).toBe(0);
      expect(named.stderr).toContain("Refreshed the sign-in of twitch-2 (redfox)");
      expect(Object.keys(signIns())).toEqual(["twitch", "twitch-2"]);
      expect(signIns().twitch[0]).toMatch(/new-?token/);
      for (const { stderr } of [added, refreshed, named]) expect(stderr).not.toMatch(/new-?token/);
    });

    it.each(ways)("with %s --account refuses another user, and names them", (_name, login) => {
      has("twitch", OWL);
      has("twitch-2", FOX);
      const before = credentials();
      const message = refused(login(["--account", "twitch"], FOX), before);
      expect(message).toContain("redfox signed in");
      expect(message).toContain("not saved");
    });

    it.each(ways)("with %s stops at an id it cannot use, before it starts", (_name, login) => {
      has("twitch", OWL);
      has("kick");
      const before = credentials();
      const unknown = refused(login(["--account", "twitch-2"], OWL), before);
      expect(unknown).toBe("There is no account twitch-2. The accounts are: twitch, kick");
    });

    it.each(ways.slice(0, 2))("with %s refuses an account of Kick", (_name, login) => {
      has("twitch", OWL);
      has("kick");
      const message = refused(login(["--account", "kick"], OWL), credentials());
      expect(message).toBe(
        "The account kick is not a Twitch account. The Twitch accounts are: twitch",
      );
    });

    it("refreshes the account of a sign-in that expired before the update", () => {
      mkdirSync(authDir);
      // The previous version's file says not whose it is.
      const old = { twitch: { authToken: "expired", clientId: "client" }, kick: {} };
      writeFileSync(join(authDir, "credentials.json"), JSON.stringify(old));
      const result = ways[0][1]([], OWL);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Refreshed the sign-in of twitch (owl)");
      expect(signIns()).toEqual({ twitch: ["newtoken", "owl"] });
    });
  });

  it("stops a Kick sign-in at an id it cannot use, before it starts", () => {
    has("twitch");
    const login = (id: string) =>
      refused(runCli(configPath, ["auth", "kick", "device-login", "--account", id]), credentials());
    expect(login("kick")).toBe("There is no account kick. The accounts are: twitch");
    expect(login("twitch")).toBe(
      "The account twitch is not a Kick account. There are no Kick accounts",
    );
  });

  it("a Kick request that no test answers ends the command", () => {
    const file = exported({ kick: KICK_PART });
    const result = runCli(configPath, ["auth", "import", file], undefined, twitchSays(OWL));
    expect(result.status, result.stderr).toBe(97);
  });

  describe("import", () => {
    const both = { twitch: TWITCH_PART, kick: KICK_PART };
    const importing = (file: object, twitch: User | null, kick: User | null, ...args: string[]) =>
      runCli(
        configPath,
        ["auth", "import", exported(file), ...args],
        undefined,
        twitchSays(twitch),
        kickSays(kick),
      );

    it("signs in to both platforms, and names both accounts", () => {
      has("kick", FOX);
      const result = importing(both, OWL, FOX);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Added the account twitch (owl)");
      expect(result.stderr).toContain("Refreshed the sign-in of kick (redfox)");
      expect(signIns()).toEqual({
        twitch: ["new-token", "owl"],
        kick: ["new-session", "redfox"],
      });
    });

    it.each([
      ["Twitch", null, OWL, { kick: ["new-session", "owl"] }, "Added the account kick (owl)"],
      ["Kick", OWL, null, { twitch: ["new-token", "owl"] }, "Added the account twitch (owl)"],
    ] as const)(
      "keeps the other platform when %s refuses",
      (platform, twitch, kick, stored, said) => {
        const result = importing(both, twitch, kick);
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain(`${platform} rejected the sign-in, so it was not saved`);
        expect(result.stderr).toContain(said);
        expect(result.stderr).not.toContain("--help");
        expect(signIns()).toEqual(stored);
      },
    );

    it("with --account takes that account's platform only", () => {
      has("kick", FOX);
      const result = importing(both, OWL, FOX, "--account", "kick");
      expect(result.status, result.stderr).toBe(0);
      expect(signIns()).toEqual({ kick: ["new-session", "redfox"] });
    });

    it("with --account says when the file has nothing for that platform", () => {
      has("kick", FOX);
      const file = { twitch: TWITCH_PART };
      const before = credentials();
      const message = refused(importing(file, OWL, FOX, "--account", "kick"), before);
      expect(message).toBe("The file has no Kick sign-in");
    });
  });

  it("logout needs --account when the platform has several accounts", () => {
    for (const id of ["twitch", "twitch-2", "kick"]) has(id);
    const before = credentials();
    const logout = (...args: string[]) => runCli(configPath, ["auth", "twitch", "logout", ...args]);
    const unnamed = refused(logout(), before);
    expect(unnamed).toContain("--account");
    expect(unnamed).toMatch(/twitch, twitch-2$/);
    expect(refused(logout("--account", "twitch-3"), before)).toContain(
      "There is no account twitch-3. The accounts are: twitch, twitch-2, kick",
    );
    expect(refused(logout("--account", "kick"), before)).toContain("not a Twitch account");
    const named = logout("--account", "twitch-2");
    expect(named.status, named.stderr).toBe(0);
    expect(named.stderr).toContain("Forgot stored twitch-2 credentials");
    expect(signIns()).toEqual({
      twitch: ["twitch-old", undefined],
      "twitch-2": [undefined, undefined],
      kick: ["kick-old", undefined],
    });
  });

  it("logout says so when the platform has no account", () => {
    const result = runCli(configPath, ["auth", "twitch", "logout"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("No stored twitch credentials to forget");
  });

  it("logout keeps the account and warns while the environment signs it in", () => {
    signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
    const result = runCli(configPath, ["auth", "kick", "logout"], { SA_KICK_SESSION_TOKEN: "env" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Forgot stored kick credentials");
    expect(result.stderr).toContain("still authenticated via an SA_* env override");
    const accounts = status().accounts as Array<{ id: string; source: string }>;
    expect(accounts.map(({ id, source }) => [id, source])).toEqual([
      ["twitch", "stored"],
      ["kick", "none"],
    ]);
  });

  it.each([
    ["status", ["auth", "status"]],
    ["logout", ["auth", "kick", "logout"]],
    ["import", ["auth", "import", "export.json"]],
    ["remove", ["auth", "remove", "twitch"]],
    ["run", ["run"]],
    ["run --once", ["run", "--once"]],
    ["serve", ["serve", "--port", "0"]],
    ["discover", ["discover"]],
  ])("%s stops and names a credentials file it cannot use", (_name, args) => {
    const path = join(authDir, "credentials.json");
    mkdirSync(authDir);
    writeFileSync(path, "{broken");
    const blob = join(dir, "export.json");
    writeFileSync(blob, JSON.stringify({ credentials: { kick: { sessionToken: "kk" } } }));
    const result = runCli(
      configPath,
      args.map((arg) => (arg === "export.json" ? blob : arg)),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    // The message alone, with no stack trace.
    expect(result.stderr.trimEnd().split("\n").at(-1)).toBe(`${path} is not valid JSON`);
    expect(result.stderr).not.toContain("    at ");
    expect(readFileSync(path, "utf8")).toBe("{broken");
    // It stopped before it created any state.
    expect(readdirSync(dir).sort()).toEqual(["auth", "config.json", "export.json"]);
  });

  it("run starts, and import signs in, with a credentials file a crash left blank", () => {
    const path = join(authDir, "credentials.json");
    mkdirSync(authDir);
    writeFileSync(path, "");
    const run = runCli(configPath, ["run", "--once", "--log", "error"]);
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("");
    const blob = join(dir, "export.json");
    const twitch = { authToken: "secret-token", clientId: "client" };
    writeFileSync(blob, JSON.stringify({ credentials: { twitch } }));
    const imported = runCli(configPath, ["auth", "import", blob], undefined, twitchSays(OWL));
    expect(imported.status, imported.stderr).toBe(0);
    expect(status().accounts).toMatchObject([{ id: "twitch", login: "owl", source: "stored" }]);
  });

  describe("remove", () => {
    const runOnce = (...args: string[]) => {
      const result = runCli(configPath, ["run", "--once", "--log", "error", ...args]);
      expect(result.status, result.stderr).toBe(0);
    };
    const ids = (env?: NodeJS.ProcessEnv) =>
      (status(env).accounts as Array<{ id: string }>).map(({ id }) => id);
    const useSqlite = () => {
      const config = JSON.parse(readFileSync(configPath, "utf8")) as object;
      writeFileSync(configPath, JSON.stringify({ ...config, storage: "sqlite" }));
    };

    it.each([
      ["the default state path", []],
      ["--state", ["--state", "custom.json"]],
    ])("deletes the sign-in and the stored data at %s", (_name, stateArgs) => {
      const args = stateArgs.map((arg) => (arg === "custom.json" ? join(dir, arg) : arg));
      const statePath = args[1] ?? join(dir, "state.json");
      turnOff("twitch", "kick", "twitch-2");
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      // The previous version's history, which `twitch` takes over.
      const old = JSON.stringify({
        version: 1,
        events: [
          {
            id: "old",
            at: "2026-11-19T00:00:00.000Z",
            category: "activity",
            level: "info",
            platform: "twitch",
            code: "reward_claimed",
            data: { campaignName: "OLDCAMPAIGN", rewardName: "Hat" },
          },
        ],
        sessions: [],
      });
      const oldPath = `${statePath}.activity.json`;
      writeFileSync(oldPath, old);
      runOnce(...args);
      const activityOf = (id: string) =>
        readFileSync(accountFile(statePath, id, "activity"), "utf8");
      expect(activityOf("twitch")).toContain("OLDCAMPAIGN");

      const result = runCli(configPath, ["auth", "remove", "twitch", ...args]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Removed the account twitch");
      expect(result.stderr).toContain(`Deleted the settings of twitch from ${configPath}`);
      expect(ids()).toEqual(["kick"]);
      expect(readdirSync(`${statePath}.accounts`)).toEqual(["kick"]);
      expect(readFileSync(oldPath, "utf8")).toBe(old);
      // It only ever names what is there.
      expect(result.stderr).toContain(`Not deleted: ${oldPath}.`);

      // The next sign-in is a new account, with no history.
      signIn(authDir, { twitch: { authToken: "c" } });
      expect(ids()).toEqual(["twitch-2", "kick"]);
      runOnce(...args);
      expect(existsSync(accountFile(statePath, "twitch-2", "state"))).toBe(true);
      for (const name of readdirSync(join(`${statePath}.accounts`, "twitch-2")))
        expect(readFileSync(join(`${statePath}.accounts`, "twitch-2", name), "utf8")).not.toContain(
          "OLDCAMPAIGN",
        );
    });

    // Comments beside an account's entry, and an id no account has.
    const ACCOUNTS = `{
  // Kept.
  "transport": "http",
  "settings": { "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION} },
  "accounts": {
    // Goes with the entry.
    "twitch": { "enabled": false },
    // Kept too.
    "kick": { "enabled": false },
    "twitch-9": { "autoClaim": false }
  }
}
`;

    it("deletes the account's entry, and nothing else in the config", () => {
      writeFileSync(configPath, ACCOUNTS);
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      const { ino } = statSync(configPath);
      const result = runCli(configPath, ["auth", "remove", "twitch"]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(configPath, "utf8")).toBe(
        ACCOUNTS.replace(/ {4}\/\/ Goes[^\n]*\n[^\n]*\n/, ""),
      );
      // Replaced by a rename, so no reader ever has a part of it.
      expect(statSync(configPath).ino).not.toBe(ino);
      expect(readdirSync(dir).sort()).toEqual(["auth", "config.json"]);
    });

    it("shows a complete config to whoever reads it meanwhile", async () => {
      writeFileSync(configPath, ACCOUNTS);
      signIn(authDir, { twitch: { authToken: "a" } });
      const child = spawn(
        process.execPath,
        ["--import", NO_NETWORK, CLI_PATH, "auth", "remove", "twitch", "--config", configPath],
        { env: cliEnv(), stdio: "ignore" },
      );
      const exited = once(child, "exit");
      const seen = new Set<string>();
      while (child.exitCode === null && child.signalCode === null) {
        seen.add(Object.keys(loadConfig(configPath).document.accounts).join());
        await new Promise((resume) => setTimeout(resume, 1));
      }
      expect((await exited)[0]).toBe(0);
      seen.add(Object.keys(loadConfig(configPath).document.accounts).join());
      expect([...seen]).toEqual(["twitch,kick,twitch-9", "kick,twitch-9"]);
    });

    it("writes nothing when the config has no entry for the account", () => {
      writeFileSync(configPath, ACCOUNTS);
      signInAccount(authDir, "twitch-2", "twitch", { twitch: { authToken: "a" } });
      const { ino, mtimeMs } = statSync(configPath);
      const result = runCli(configPath, ["auth", "remove", "twitch-2"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(`no settings for twitch-2 in ${configPath}`);
      expect(readFileSync(configPath, "utf8")).toBe(ACCOUNTS);
      expect(statSync(configPath)).toMatchObject({ ino, mtimeMs });
    });

    it.each([
      ["its platform's block", "twitch", { platform: { twitch: { enabled: true } } }],
      ["a setting of every account", "kick", { autoClaim: true }],
      ["an older name of one", "twitch", { watchQueueFallbackOnly: false }],
    ])("converts an old-layout file that holds %s", (_name, id, settings) => {
      const before = JSON.stringify({ transport: "http", settings });
      writeFileSync(configPath, before);
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      const result = runCli(configPath, ["auth", "remove", id]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(`${configPath}.bak`, "utf8")).toBe(before);
      expect(result.stderr).toContain(`${configPath}.bak`);
      expect(Object.keys(loadConfig(configPath).document.accounts)).toEqual(
        PLATFORMS.filter((platform) => platform !== id),
      );
    });

    it.each([
      ["only shared settings", "twitch", { pollIntervalMinutes: 5, notifyRewardEarned: false }],
      [
        "the other platform's",
        "kick",
        {
          platform: { twitch: { enabled: false }, kick: {} },
          twitchExtensions: { nopixel: { enabled: true } },
        },
      ],
      ["no settings", "twitch", undefined],
    ])("leaves an old-layout file alone that holds %s", (_name, id, settings) => {
      const before = JSON.stringify({ transport: "http", settings });
      writeFileSync(configPath, before);
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      const result = runCli(configPath, ["auth", "remove", id]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(configPath, "utf8")).toBe(before);
      expect(readdirSync(dir).sort()).toEqual(["auth", "config.json"]);
    });

    // Root may write anywhere.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
      ["accounts", ACCOUNTS, '"accounts.twitch"'],
      [
        "old",
        '{ "settings": { "platform": { "twitch": { "enabled": false } } } }',
        '"settings.platform.twitch"',
      ],
    ])("removes the account when it cannot write the %s layout", (_layout, text, entry) => {
      const readOnly = join(dir, "read-only");
      mkdirSync(readOnly);
      configPath = join(readOnly, "config.json");
      authDir = join(readOnly, "auth");
      writeFileSync(configPath, text);
      signIn(authDir, { twitch: { authToken: "a" } });
      chmodSync(readOnly, 0o500);
      try {
        const result = runCli(configPath, ["auth", "remove", "twitch"]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("Removed the account twitch");
        const warning = result.stderr.split("\n").find((line) => line.includes(entry));
        expect(warning).toContain("WARN");
        expect(warning).toContain(configPath);
        expect(result.stderr).not.toContain("    at ");
        expect(readFileSync(configPath, "utf8")).toBe(text);
        expect(ids()).toEqual([]);
      } finally {
        chmodSync(readOnly, 0o700);
      }
    });

    it("deletes the stored data in a SQLite store", async () => {
      useSqlite();
      signIn(authDir, { twitch: { authToken: "a" } });
      runOnce();
      const stored = async () => {
        const storage = await openRuntimeStorage("sqlite", join(dir, "state.json"), configPath);
        return storage.accountIds().finally(() => storage.close());
      };
      expect(await stored()).toEqual(["kick", "twitch"]);
      const result = runCli(configPath, ["auth", "remove", "twitch"]);
      expect(result.status, result.stderr).toBe(0);
      expect(await stored()).toEqual(["kick"]);
    });

    it("names the previous version's data that stays in a SQLite store", async () => {
      useSqlite();
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      const storage = await openRuntimeStorage("sqlite", join(dir, "state.json"), configPath);
      await storage.state.save(await storage.state.load());
      await storage.diagnostics.write([]);
      await storage.close();
      const result = runCli(configPath, ["auth", "remove", "twitch"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(`Not deleted: ${join(dir, "state.json.sqlite")}.`);
    });

    it("names no old data for an account that never had any", () => {
      signInAccount(authDir, "twitch-2", "twitch", { twitch: { authToken: "a" } });
      writeFileSync(join(dir, "state.json"), "{}");
      const result = runCli(configPath, ["auth", "remove", "twitch-2"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("Not deleted");
    });

    it.each(["json", "sqlite"])("creates no %s store where there is none", (backend) => {
      if (backend === "sqlite") useSqlite();
      signIn(authDir, { twitch: { authToken: "a" } });
      const result = runCli(configPath, ["auth", "remove", "twitch"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("no stored data");
      expect(result.stderr).not.toContain("Not deleted");
      // The backup of the config, which had settings for the account.
      expect(readdirSync(dir).sort()).toEqual(["auth", "config.json", "config.json.bak"]);
    });

    it("removes the sign-in even when the stored data cannot be deleted", () => {
      useSqlite();
      signIn(authDir, { twitch: { authToken: "a" } });
      const database = join(dir, "state.json.sqlite");
      writeFileSync(database, "not a database, but long enough to look at");
      const result = runCli(configPath, ["auth", "remove", "twitch"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Could not delete the stored data");
      expect(result.stderr).toContain(database);
      expect(ids()).toEqual([]);
    });

    it("lists the accounts for an unknown id, and changes nothing", () => {
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      const before = readFileSync(join(authDir, "credentials.json"), "utf8");
      for (const id of ["twitch-2", "youtube", "../kick"]) {
        const result = runCli(configPath, ["auth", "remove", id]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("twitch, kick");
      }
      expect(readFileSync(join(authDir, "credentials.json"), "utf8")).toBe(before);
    });

    it("says that there are no accounts when there are none", () => {
      const result = runCli(configPath, ["auth", "remove", "twitch"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("no accounts");
    });

    it.each([
      ["twitch", "SA_TWITCH_AUTH_TOKEN"],
      ["kick", "SA_KICK_SESSION_TOKEN"],
    ])("leaves %s alone while %s supplies it", (id, variable) => {
      signIn(authDir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
      runOnce();
      const before = readFileSync(join(authDir, "credentials.json"), "utf8");
      const result = runCli(configPath, ["auth", "remove", id], { [variable]: "env-secret" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(variable);
      expect(result.stderr).not.toContain("env-secret");
      expect(readFileSync(join(authDir, "credentials.json"), "utf8")).toBe(before);
      expect(existsSync(accountFile(join(dir, "state.json"), id, "state"))).toBe(true);
    });
  });

  it("discover covers every account", () => {
    turnOff("twitch-2", "kick");
    signInAccount(authDir, "twitch-2", "twitch", { twitch: { authToken: "b" } });
    signInAccount(authDir, "kick", "kick", { kick: { sessionToken: "a" } });
    const result = runCli(configPath, ["discover"]);
    expect(result.status, result.stderr).toBe(0);
    const skipped = result.stderr.split("\n").filter((line) => line.includes("skipping"));
    expect(skipped.map((line) => /\[([a-z0-9-]+)\] disabled/.exec(line)?.[1])).toEqual([
      "twitch-2",
      "kick",
    ]);
  });

  it("discover --account fails when the selected account is disabled", () => {
    turnOff("twitch", "twitch-2", "kick");
    for (const id of ["twitch", "twitch-2"]) has(id);
    const discover = (id: string) => runCli(configPath, ["discover", "--account", id]);
    const result = discover("twitch-2");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr.match(/\[[a-z0-9-]+\] disabled/g)).toEqual(["[twitch-2] disabled"]);
    // Nobody signed in to `kick`.
    expect(refused(discover("kick"), credentials())).toBe(
      "There is no account kick. The accounts are: twitch, twitch-2",
    );
  });
});

describe("settings commands", () => {
  let dir: string;
  let configPath: string;
  let authDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    configPath = join(dir, "config.json");
    authDir = join(dir, "auth");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const schemaVersion = CURRENT_SETTINGS_SCHEMA_VERSION;
  const write = (config: object) =>
    writeFileSync(configPath, JSON.stringify({ transport: "http", ...config }));
  const run = (args: string[], env?: NodeJS.ProcessEnv) => {
    const result = runCli(configPath, args, env);
    expect(result.status, result.stderr).toBe(0);
    return result;
  };
  const refused = (args: string[]) => {
    const before = readFileSync(configPath, "utf8");
    const result = runCli(configPath, args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("    at ");
    expect(readFileSync(configPath, "utf8")).toBe(before);
    return result.stderr;
  };
  const addSecondTwitch = () => {
    signInAccount(authDir, "twitch", "twitch", { twitch: { authToken: "a" } });
    signInAccount(authDir, "twitch-2", "twitch", { twitch: { authToken: "b" } });
  };

  it("prints the same shape for both layouts, complete and with secrets masked", () => {
    const webhookUrl =
      "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";
    const shared = { schemaVersion, notifications: { discord: { webhookUrl } } };
    write({ settings: { ...shared, autoClaim: false, platform: { kick: { enabled: false } } } });
    const old = run(["validate-config"]);
    write({
      settings: shared,
      accounts: { twitch: { autoClaim: false }, kick: { autoClaim: false, enabled: false } },
    });
    const converted = run(["validate-config"]);
    expect(converted.stdout).toBe(old.stdout);
    expect(old.stdout + old.stderr).not.toContain("AbC_def");
    const printed = JSON.parse(old.stdout);
    expect(Object.keys(printed)).toEqual([
      "transport",
      "storage",
      "uiPreferences",
      "updateCheck",
      "authDir",
      "settings",
      "accounts",
    ]);
    expect(printed.settings).toEqual({
      ...DEFAULT_DOCUMENT.shared,
      notifications: {
        ...DEFAULT_DOCUMENT.shared.notifications,
        discord: { webhookUrl: "[redacted]" },
      },
    });
    expect(printed.accounts).toEqual({
      twitch: { ...defaultAccountSettings("twitch"), autoClaim: false },
      kick: { ...defaultAccountSettings("kick"), autoClaim: false, enabled: false },
    });
  });

  it("warns about a notification channel that is only partly set up", () => {
    const botToken = "123456789:AbCdEfGhIjKlMnOpQrStUvWxYz012345678";
    write({ settings: { schemaVersion, notifications: { telegram: { botToken } } } });
    const missing = "Nothing is sent to Telegram: notifications.telegram.chatId is not set";
    const { stdout, stderr } = run(["validate-config"]);
    expect(stderr).toContain(missing);
    expect(stdout + stderr).not.toContain(botToken);
    const complete = run(["validate-config"], { LURKLOOT_TELEGRAM_CHAT_ID: "42424242" });
    expect(complete.stderr).not.toContain("Telegram");
    expect(JSON.parse(complete.stdout).settings.notifications.telegram).toEqual({
      botToken: "[redacted]",
      chatId: "42424242",
    });
  });

  it("prints every known account and every entry, and warns about an unknown one", () => {
    addSecondTwitch();
    write({ accounts: { "twitch-9": { enabled: false }, kick: { enabled: false } } });
    const result = run(["validate-config"]);
    const { accounts } = JSON.parse(result.stdout);
    expect(Object.keys(accounts)).toEqual(["twitch", "twitch-2", "twitch-9", "kick"]);
    write({ accounts: { "twitch-9": {} } });
    expect(Object.keys(JSON.parse(run(["validate-config"]).stdout).accounts)).toEqual([
      "twitch",
      "twitch-2",
      "twitch-9",
    ]);
    expect(accounts["twitch-2"]).toEqual(defaultAccountSettings("twitch"));
    expect(accounts["twitch-9"]).toEqual({ ...defaultAccountSettings("twitch"), enabled: false });
    expect(result.stderr.match(/accounts\.twitch-9/g)).toHaveLength(1);
    expect(result.stderr).not.toContain("accounts.kick");
  });

  it("does not call an entry unknown when the accounts cannot be read", () => {
    write({ accounts: { "twitch-2": {} } });
    mkdirSync(authDir);
    const path = join(authDir, "credentials.json");
    writeFileSync(path, "{broken");
    const result = run(["validate-config"]);
    expect(Object.keys(JSON.parse(result.stdout).accounts)).toEqual(["twitch-2"]);
    expect(result.stderr).toContain(`${path} is not valid JSON`);
    expect(result.stderr).not.toContain("accounts.twitch-2");
  });

  it("run and serve warn once about an unknown entry, without a username", async () => {
    signInAccount(
      authDir,
      "twitch",
      "twitch",
      { twitch: { authToken: "a" } },
      { userId: "4242", login: "nightowl" },
    );
    write({
      accounts: { twitch: { enabled: false }, kick: { enabled: false }, "kick-3": {} },
    });
    const once = run(["run", "--once"]);
    // With its input closed, serve stops as soon as it has started.
    const served = run(["serve", "--port", "0", "--exit-with-stdin"]);
    for (const { stderr } of [once, served]) {
      const warnings = stderr.split("\n").filter((line) => line.includes("accounts."));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("WARN [config] ");
      expect(warnings[0]).toContain("accounts.kick-3");
      expect(warnings[0]).toContain("lurkloot auth status");
      expect(warnings[0]).not.toContain("nightowl");
    }
  });

  it("says whether it checks for new versions, by the setting and the variable", () => {
    const checks = (env?: NodeJS.ProcessEnv) =>
      JSON.parse(run(["validate-config"], env).stdout).updateCheck;
    write({});
    expect(checks()).toBe(true);
    expect(checks({ LURKLOOT_UPDATE_CHECK: "0" })).toBe(false);
    write({ updateCheck: false });
    expect(checks()).toBe(false);
    expect(checks({ LURKLOOT_UPDATE_CHECK: "1" })).toBe(false);
  });

  it("refuses to start with a check that is neither on nor off", () => {
    write({});
    for (const command of [["validate-config"], ["run"], ["serve", "--port", "0"]]) {
      const result = runCli(configPath, command, { LURKLOOT_UPDATE_CHECK: "nope" });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("LURKLOOT_UPDATE_CHECK must be 1 or 0\n");
    }
  });

  it("is quiet on a fresh install", () => {
    const result = run(["validate-config"]);
    expect(result.stderr).toBe(`Created default config at ${configPath}\n`);
    expect(run(["validate-config"]).stderr).toBe("");
  });

  it("refuses to export over the active config file and leaves it untouched", () => {
    write({});
    expect(refused(["config", "export", "--out", configPath])).toMatch(
      /--out must not be the active config file/,
    );
  });

  it("refuses to export over a hard link to the active config file", () => {
    write({});
    const before = readFileSync(configPath, "utf8");
    const link = join(dir, "link.json");
    linkSync(configPath, link);
    expect(refused(["config", "export", "--out", link])).toMatch(
      /--out must not be the active config file/,
    );
    expect(readFileSync(configPath, "utf8")).toBe(before);
    // Another file that exists is replaced, also one with the same content.
    const copy = join(dir, "copy.json");
    writeFileSync(copy, before, "utf8");
    run(["config", "export", "--out", copy]);
    expect(JSON.parse(readFileSync(copy, "utf8"))).toHaveProperty("kind");
  });

  it.skipIf(process.platform === "win32")(
    "refuses to export through a link to the active config file",
    () => {
      write({});
      const before = readFileSync(configPath, "utf8");
      const link = join(dir, "link.json");
      symlinkSync(configPath, link);
      expect(refused(["config", "export", "--out", link])).toMatch(
        /--out must not be the active config file/,
      );
      expect(readFileSync(configPath, "utf8")).toBe(before);
    },
  );

  it("does not quote a file that is not JSON", () => {
    write({});
    const file = join(dir, "broken.json");
    writeFileSync(file, '{"token":secret-value}');
    const message = refused(["config", "import", file]);
    expect(message).toContain(`${file} is not valid JSON`);
    expect(message).not.toContain("secret");
  });

  it("round-trips settings through export and import before the first sign-in", () => {
    write({ settings: { autoClaim: false, platform: { kick: { enabled: false } } } });
    const exportPath = join(dir, "exported.json");
    run(["config", "export", "--out", exportPath]);
    const before = readFileSync(configPath, "utf8");
    expect(run(["config", "import", exportPath]).stderr).toContain("already");
    expect(readFileSync(configPath, "utf8")).toBe(before);

    rmSync(configPath);
    run(["config", "import", exportPath]);
    expect(loadConfig(configPath).document.accounts).toMatchObject({
      twitch: { autoClaim: false, enabled: true },
      kick: { autoClaim: false, enabled: false },
    });
  });

  it("import keeps comments, and names the backup of a file it converts", () => {
    const text = `{
  // About the transport.
  "transport": "http",
  "storage": "sqlite",
  "settings": {
    "schemaVersion": ${schemaVersion},
    // About the poll.
    "pollIntervalMinutes": 5,
    // About claiming.
    "autoClaim": true
  }
}
`;
    writeFileSync(configPath, text);
    const file = join(dir, "export.json");
    const exported = (settings: object) =>
      writeFileSync(file, JSON.stringify({ kind: "lurkloot-settings", schemaVersion, settings }));

    exported({ pollIntervalMinutes: 9 });
    const shared = run(["config", "import", file]);
    expect(readFileSync(configPath, "utf8")).toBe(text.replace('Minutes": 5', 'Minutes": 9'));
    expect(shared.stderr).not.toContain(".bak");
    expect(existsSync(`${configPath}.bak`)).toBe(false);

    exported({ pollIntervalMinutes: 9, autoClaim: false });
    const before = readFileSync(configPath, "utf8");
    const converted = run(["config", "import", file]);
    expect(converted.stderr.match(/config\.json\.bak/g)).toHaveLength(1);
    expect(readFileSync(`${configPath}.bak`, "utf8")).toBe(before);
    const saved = readFileSync(configPath, "utf8");
    for (const comment of ["// About the transport.", "// About the poll."])
      expect(saved).toContain(comment);
    expect(loadConfig(configPath)).toMatchObject({
      storage: "sqlite",
      document: { accounts: { twitch: { autoClaim: false }, kick: { autoClaim: false } } },
    });
  });

  it("moves one account's settings to another of its platform", () => {
    addSecondTwitch();
    write({ accounts: { twitch: { watchlistChannels: ["owl"] }, kick: { enabled: false } } });
    // Nobody signed in to `kick` yet.
    expect(refused(["config", "export"]).trim()).toMatch(/: twitch, twitch-2, kick$/);
    expect(JSON.parse(run(["config", "export", "--account", "kick"]).stdout)).toMatchObject({
      platform: "kick",
      settings: { enabled: false },
    });
    signIn(authDir, { kick: { sessionToken: "c" } });
    expect(refused(["config", "export"])).toContain("twitch, twitch-2, kick");
    expect(refused(["config", "export", "--account", "kick-2"])).toContain(
      "There is no account kick-2",
    );
    const file = join(dir, "twitch.json");
    writeFileSync(file, run(["config", "export", "--account", "twitch"]).stdout);
    expect(refused(["config", "import", file])).toContain("--account");
    expect(refused(["config", "import", file, "--account", "kick"])).toContain("Twitch");
    run(["config", "import", file, "--account", "twitch-2"]);
    const { accounts } = loadConfig(configPath).document;
    expect(accounts["twitch-2"]).toEqual(accounts.twitch);
    expect(accounts.kick.enabled).toBe(false);
  });

  it("import reads stdin, and reports a renamed key by its path", () => {
    write({});
    const result = spawnSync(
      process.execPath,
      ["--import", NO_NETWORK, CLI_PATH, "config", "import", "-", "--config", configPath],
      {
        encoding: "utf8",
        env: cliEnv(),
        input: JSON.stringify({
          kind: "lurkloot-account-settings",
          schemaVersion: 6,
          platform: "kick",
          settings: { idleWatchlistChannels: ["owl"] },
        }),
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "settings.idleWatchlistChannels is deprecated; use settings.watchlistChannels",
    );
    expect(loadConfig(configPath).document.accounts.kick.watchlistChannels).toEqual(["owl"]);
  });

  it("import refuses a file that is not JSON without a stack trace", () => {
    write({});
    const file = join(dir, "export.json");
    writeFileSync(file, "nope");
    expect(refused(["config", "import", file])).toContain("JSON");
  });

  it.each(["export", "import"])("%s stops at a credentials file it cannot use", (verb) => {
    write({});
    mkdirSync(authDir);
    writeFileSync(join(authDir, "credentials.json"), "{broken");
    const file = join(dir, "export.json");
    writeFileSync(file, JSON.stringify({ kind: "lurkloot-settings", settings: {} }));
    expect(refused(["config", verb, ...(verb === "import" ? [file] : [])])).toContain(
      "credentials.json is not valid JSON",
    );
  });
});

it("exports diagnostics per account in the bundled CLI and writes nothing beside the state", () => {
  const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
  try {
    const configPath = join(dir, "config.json");
    const statePath = join(dir, "state.json");
    writeFileSync(configPath, JSON.stringify({ transport: "http" }));
    signIn(join(dir, "auth"), {
      twitch: { authToken: "test-auth-1", deviceId: "test-device-1" },
      kick: { sessionToken: "test-session-1" },
    });
    writeFileSync(
      `${statePath}.diagnostics.json`,
      JSON.stringify([
        {
          id: "1",
          at: "2026-11-19T00:00:00.000Z",
          category: "diagnostic",
          level: "info",
          message: "Old line",
        },
      ]),
    );
    const listing = () => readdirSync(dir).sort();
    const before = listing();
    const args = ["diagnostics", "export", "--state", statePath];

    const both = runCli(configPath, args);
    expect(both.status, both.stderr).toBe(0);
    expect(both.stdout).toMatch(/Account: twitch\n[\s\S]*Account: kick\n/);

    const one = runCli(configPath, [...args, "--account", "kick"]);
    expect(one.status, one.stderr).toBe(0);
    expect(one.stdout).toContain("Account: kick\n");
    expect(one.stdout).not.toContain("Account: twitch");

    signInAccount(join(dir, "auth"), "twitch-2", "twitch", {
      twitch: { authToken: "test-auth-2" },
    });
    const second = runCli(configPath, [...args, "--account", "twitch-2"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout.match(/^Account: .*$/gm)).toEqual(["Account: twitch-2"]);
    removeAccount(join(dir, "auth"), "twitch-2");

    const unknown = runCli(configPath, [...args, "--account", "nope"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toContain("There is no account nope. The accounts are: twitch, kick");

    const out = join(dir, "report.txt");
    const written = runCli(configPath, [...args, "--out", out]);
    expect(written.status, written.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toMatch(/Account: twitch\n[\s\S]*Account: kick\n/);
    expect(listing()).toEqual([...before, "report.txt"].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("exports redacted diagnostics from a custom state path in the bundled CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
  try {
    const configPath = join(dir, "custom-config.json");
    const statePath = join(dir, "custom-state.json");
    const sidecar = `${statePath}.diagnostics.json`;
    const outputPath = join(dir, "diagnostics.log");
    const twitch = {
      authToken: "test-twitch-auth-1094",
      deviceId: "test-twitch-device-1094",
      clientId: "test-twitch-client-1094",
      kasadaSessionCookie: "test-kasada-session-1094",
    };
    const wireToken = "12345|test-kick-session-1094";
    const sessionToken = encodeURIComponent(wireToken);
    const serveToken = "test-serve-access-1094";
    const env = { LURKLOOT_SERVE_TOKEN: serveToken };
    const secrets = [...Object.values(twitch), sessionToken, wireToken, serveToken];
    writeFileSync(
      configPath,
      JSON.stringify({
        transport: "http",
        settings: {
          schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
          platform: { twitch: { enabled: false }, kick: { enabled: false } },
        },
      }),
    );
    signIn(join(dir, "auth"), { twitch, kick: { sessionToken } });
    const seedSidecar = () =>
      writeFileSync(
        sidecar,
        JSON.stringify(
          [
            "Prior process diagnostic",
            ...secrets.map((secret) => `Unexpected value ${secret}`),
          ].map((message, i) => ({
            id: String(i),
            at: "2026-11-19T00:00:00.000Z",
            category: "diagnostic",
            level: "debug",
            message,
          })),
        ),
      );
    const expectRedacted = (text: string) => {
      expect(text).toContain("Prior process diagnostic");
      expect(text).toContain("[redacted]");
      for (const secret of secrets) expect(text).not.toContain(secret);
    };

    seedSidecar();
    const writtenAt = statSync(sidecar).mtime.toISOString();
    const stateArgs = ["--state", statePath];
    const exportArgs = ["diagnostics", "export", ...stateArgs];
    const printed = runCli(configPath, exportArgs, env);
    expect(printed.status, printed.stderr).toBe(0);
    expectRedacted(printed.stdout);
    expect(printed.stdout).toContain("diagnostic source: saved sidecar");
    expect(printed.stdout).toContain(`sidecar written at: ${writtenAt}`);

    const fileArgs = [...exportArgs, "--out", outputPath];
    const exported = runCli(configPath, fileArgs, env);
    expect(exported.status, exported.stderr).toBe(0);
    expect(exported.stdout).toBe("");
    const report = readFileSync(outputPath, "utf8");
    expectRedacted(report);
    if (process.platform !== "win32") {
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
    }
    const refused = runCli(configPath, fileArgs, env);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toBe(
      "Diagnostics output file already exists. Choose a new --out path.\n",
    );
    expect(readFileSync(outputPath, "utf8")).toBe(report);

    // Each account starts with a copy of the previous version's history.
    const ran = runCli(configPath, ["run", "--once", "--log", "error", ...stateArgs], env);
    expect(ran.status, ran.stderr).toBe(0);
    const before = readFileSync(sidecar, "utf8");
    for (const id of PLATFORMS) {
      const restored = readFileSync(accountFile(statePath, id, "diagnostics"), "utf8");
      expectRedacted(restored);
      expect(JSON.parse(restored).length).toBeGreaterThan(secrets.length + 1);
    }
    seedSidecar();
    expect(readFileSync(sidecar, "utf8")).toBe(before);

    const child = spawn(
      process.execPath,
      [CLI_PATH, "serve", "--port", "0", "--config", configPath, ...stateArgs],
      { env: cliEnv(env), stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 },
    );
    const exited = once(child, "exit");
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    try {
      const url = await vi.waitFor(
        () => {
          const url = stderr.match(/\[serve\].* (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
          if (!url) throw new Error(`Serve did not report a bound address: ${stderr}`);
          return url;
        },
        { timeout: 5_000 },
      );
      const response = await fetch(`${url}/v1/accounts/kick/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${serveToken}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "exportDiagnostics", platform: "kick" }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expectRedacted(body);
      expect(body).toContain("diagnostic source: live buffer");
    } finally {
      child.kill();
      await exited;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

// A copy of the built CLI with neither library beside it.
describe("a transport whose library is missing", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-no-library-"));
    cpSync(CLI_PATH, join(dir, "dist", "index.mjs"));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(
      join(CLI_PACKAGE_DIR, "node_modules", "ws"),
      join(dir, "node_modules", "ws"),
      "dir",
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const start = (command: string[], transport: string) => {
    const data = mkdtempSync(join(dir, "data-"));
    const ran = spawnSync(
      process.execPath,
      [
        join(dir, "dist", "index.mjs"),
        ...command,
        "--transport",
        transport,
        "--config",
        writeLegacyConfig(data),
      ],
      { encoding: "utf8", env: cliEnv(), timeout: 10_000 },
    );
    return { ...ran, files: readdirSync(data) };
  };
  const commands = [["run"], ["run", "--once"], ["serve", "--port", "0"]];
  const missing: Array<[string, RegExp]> = [
    ["cycletls", /The cycletls binary is missing/],
    ["impit", /Cannot find package 'impit'/],
    ["impersonate", /Cannot find package 'impit'/],
  ];

  it.each(
    commands.flatMap((command) =>
      missing.map(([transport, message]) => [command.join(" "), transport, message, command]),
    ) as Array<[string, string, RegExp, string[]]>,
  )(
    "stops %s on %s before anything starts",
    (_name, transport, message, command) => {
      const { status, stderr, files } = start(command, transport);
      expect(stderr).toMatch(message);
      expect(stderr).not.toContain("Starting farming loop");
      expect(status).toBe(1);
      expect(files).toEqual(["config.json"]);
    },
    15_000,
  );

  it("does not matter to the http transport", () => {
    const { status, stderr } = start(["run", "--once"], "http");
    expect(status, stderr).toBe(0);
  }, 15_000);
});

it("round-trips Twitch Extension settings through the config and its engine mapping", () => {
  const twitchExtensions = {
    nopixel: { enabled: true, autoOpenPacks: true },
    fortnite: { enabled: true, allowTakeovers: true },
    alienware: { enabled: true },
  };
  const template = parseJsonc(defaultConfigJsonc());
  expect(template.accounts.kick).not.toHaveProperty("twitchExtensions");
  expect(template.accounts.twitch.twitchExtensions).toEqual({
    nopixel: { enabled: false, autoOpenPacks: false },
    fortnite: { enabled: false, allowTakeovers: false },
    alienware: { enabled: false },
  });
  const config = parseConfig({ settings: { twitchExtensions } }, CONFIG_PATH);
  expect(combinedSettings(config.document).twitchExtensions).toEqual(twitchExtensions);
  expect(toEngineSettings(combinedSettings(config.document)).twitchExtensions).toEqual(
    twitchExtensions,
  );
  expect(() =>
    parseConfig(
      {
        settings: { twitchExtensions: { fortnite: { allowTakeovers: "yes" } } },
      },
      CONFIG_PATH,
    ),
  ).toThrow(/twitchExtensions.fortnite.allowTakeovers/);
});

describe("subscription marks in the generated config", () => {
  it("lists subscribedRewardMarks for both platforms", () => {
    const config = parseJsonc(defaultConfigJsonc());

    expect(config.accounts.twitch.subscribedRewardMarks).toEqual([]);
    expect(config.accounts.kick.subscribedRewardMarks).toEqual([]);
  });
});

describe("skipped rewards in the generated config", () => {
  it("lists skippedRewards for both platforms", () => {
    const config = parseJsonc(defaultConfigJsonc());

    expect(config.accounts.twitch.skippedRewards).toEqual([]);
    expect(config.accounts.kick.skippedRewards).toEqual([]);
  });
});

// The real parser decides what "-" is, so these go through the built CLI.
describe('"-" as an argument', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-dash-"));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ transport: "http" }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // `--config` goes first: the last argument of a case is the last one parsed.
  const cli = (command: string[], args: string[], input = "") =>
    spawnSync(
      process.execPath,
      ["--import", NO_NETWORK, CLI_PATH, ...command, "--config", join(dir, "config.json"), ...args],
      { cwd: dir, encoding: "utf8", env: cliEnv(), input },
    );
  const files = () => readdirSync(dir).sort();

  describe.each(["config", "diagnostics"])("%s export", (command) => {
    const run = (args: string) => cli([command, "export"], args.split(" ").filter(Boolean));
    // A settings export says when it was made.
    const undated = (text: string) => text.replace(/"exportedAt": ".*"/, "");

    it.each([
      "--out -",
      "--out=-",
      "--log warn --out -",
      "--log warn --out=-",
      "--out - --log warn",
      "--out=- --log warn",
    ])("prints only the export for %s", (args) => {
      const result = run(args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toBe("");
      expect(undated(result.stdout)).toBe(undated(run("").stdout));
      expect(files()).toEqual(["config.json"]);
    });

    it.each([
      ["-", "Unknown argument: -"],
      ["--out - -", "Unknown argument: -"],
      ["--out=- -", "Unknown argument: -"],
      ["--out report.txt -", "Unknown argument: -"],
      ["--log -", "Unknown argument: -"],
      ["--account -", "Unknown argument: -"],
      ["--out - nope", "Unknown argument: nope"],
      ["--out - --nope", "Unknown argument: nope"],
      ["--out", "Not enough arguments following: out"],
      ["--out --log warn", "Not enough arguments following: out"],
      // A name that starts with "-" needs the other spelling.
      ["--out -report.txt", "Not enough arguments following: out"],
    ])("refuses %s", (args, message) => {
      const result = run(args);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trimEnd().split("\n").at(-1)).toBe(message);
      expect(files()).toEqual(["config.json"]);
    });

    it("writes to a file whose name starts with - for --out=-report.txt", () => {
      const result = run("--out=-report.txt");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("");
      expect(files()).toEqual(["-report.txt", "config.json"]);
    });
  });

  it("imports from stdin what an export prints", () => {
    const exported = JSON.parse(cli(["config", "export"], ["--out", "-"]).stdout);
    exported.settings.pollIntervalMinutes = 9;
    const result = cli(["config", "import"], ["-"], JSON.stringify(exported));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(loadConfig(join(dir, "config.json")).document.shared.pollIntervalMinutes).toBe(9);
  });

  describe.each([
    ["config", "stdin-key"],
    ["auth", 'missing a "credentials" object'],
  ])("%s import", (command, answer) => {
    // Both refuse this input, and say why.
    const input = JSON.stringify({ kind: "lurkloot-settings", settings: { "stdin-key": 1 } });

    it.each(["-", "--log info -", "- --log info"])("reads stdin for %s", (args) => {
      const result = cli([command, "import"], args.split(" "), input);
      expect(result.stderr).toContain(answer);
      expect(result.stdout).toBe("");
    });

    it("refuses a second -", () => {
      const result = cli([command, "import"], ["-", "-"], input);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Unknown argument: -");
    });
  });
});
