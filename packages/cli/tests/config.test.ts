import { PLATFORMS } from "@lurkloot/shared/models";
import { toEngineSettings } from "../src/settings";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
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
import { signInAccount, signOutAccount } from "../src/accountRegistry";
import { openRuntimeStorage } from "../src/runtimeStorage";
import { signIn } from "./helpers/accounts";
import { accountFile } from "./helpers/fakeFarming";

const CONFIG_PATH = "/tmp/lurkloot/config.json";
const CLI_PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = join(CLI_PACKAGE_DIR, "dist/index.mjs");
const LEGACY_WARNING =
  "settings.enabledLogLevels is deprecated and ignored; use --log debug|info|warn|error";

beforeAll(() => {
  execFileSync("pnpm", ["build"], { cwd: CLI_PACKAGE_DIR, stdio: "pipe" });
});

function cliEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SA_TWITCH_AUTH_TOKEN: undefined,
    SA_TWITCH_DEVICE_ID: undefined,
    SA_TWITCH_CLIENT_ID: undefined,
    SA_KICK_SESSION_TOKEN: undefined,
    ...overrides,
  };
}

// Ends the CLI with its own exit code when a test lets it reach the network,
// instead of leaving a request to Twitch or Kick unnoticed. It covers Node's own
// networking, which the "http" transport uses, not impit.
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`
  import net from "node:net";
  const refuse = () => {
    process.stderr.write("A test reached the network\\n");
    process.exit(97);
  };
  globalThis.fetch = refuse;
  net.Socket.prototype.connect = refuse;
`)}`;

function runCli(configPath: string, args: string[], overrides?: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    ["--import", NO_NETWORK, CLI_PATH, ...args, "--config", configPath],
    {
      cwd: CLI_PACKAGE_DIR,
      encoding: "utf8",
      env: cliEnv(overrides),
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
    expect(config.settings.pollIntervalMinutes).toBe(7);
    // A field left out of the config still gets its default.
    expect(typeof config.settings.autoClaim).toBe("boolean");
    expect(config.settings.platform.twitch).toBeDefined();
  });

  it("keeps the settings document beside the combined settings", () => {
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
    expect(config.settings).toMatchObject({
      pollIntervalMinutes: 7,
      autoClaim: false,
      platform: { twitch: { enabled: true, watchlistChannels: ["a"] }, kick: { enabled: false } },
    });
    expect(parseConfig({ settings: {} }, CONFIG_PATH).document.layout).toBe("old");
    expect(parseConfig({ accounts: {} }, CONFIG_PATH).settings).toEqual(DEFAULT_CLI_SETTINGS);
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
      "accounts.twitch-2.priorityMode is from an older version; its value now belongs in accounts.twitch-2.rewardFilter.favouriteKinds and accounts.twitch-2.rewardFilter.kinds",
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
      expect(config.settings.platform[platform].rewardFilter).toMatchObject({
        kinds: [],
        favouriteKinds: [],
      });
      expect(config.settings.platform[platform]).not.toHaveProperty("farmPinnedOnly");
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
    expect(config.settings.platform.twitch.unlinkedCampaigns).toBe("skip");
    expect(config.settings.platform.kick.unlinkedCampaigns).toBe("skip");
    expect(config.warnings).toEqual([
      "settings.farmingEligibility.farmUnlinkedCampaigns moved to platform.twitch and platform.kick unlinkedCampaigns",
    ]);
  });

  it("warns about a v6 exclude mode even without a categories list", () => {
    const config = parseConfig(
      { settings: { schemaVersion: 6, platform: { twitch: { categoryMode: "exclude" } } } },
      CONFIG_PATH,
    );
    expect(config.settings.platform.twitch.categoryMode).toBe("all");
    expect(config.warnings).toEqual([
      'settings.platform.twitch.categoryMode "exclude" is now "all", with its categories moved to platform.twitch.blockedCategories',
    ]);
  });

  it("says that an unversioned running: false switched a listed platform off", () => {
    const config = parseConfig(
      { settings: { running: false, platform: { twitch: { enabled: true } } } },
      CONFIG_PATH,
    );
    expect(config.settings.platform.twitch.enabled).toBe(false);
    expect(config.warnings).toEqual([
      "settings.running was removed; automation was switched off, so twitch kept the disabled state they were shown with",
    ]);
  });

  it("loads a config that still sets tablessMode, warning that it is ignored", () => {
    const config = parseConfig({ settings: { tablessMode: false } }, CONFIG_PATH);
    expect(config.settings).not.toHaveProperty("tablessMode");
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
    expect(config.settings.platform.kick.watchlistChannels).toEqual(channels.slice(0, 30));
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
    expect(config.settings.platform.twitch.watchlistChannels).toEqual(channels);
    expect(config.warnings).toEqual([]);
  });

  it("moves top-level campaign pins and exclusions onto both platforms, warning", () => {
    const config = parseConfig(
      { settings: { campaignPins: ["pin"], excludedCampaignIds: ["skip"] } },
      CONFIG_PATH,
    );
    for (const platform of PLATFORMS) {
      expect(config.settings.platform[platform].campaignPins).toEqual(["pin"]);
      expect(config.settings.platform[platform].excludedCampaignIds).toEqual(["skip"]);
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

    expect(config.settings.idleWatchlistFallbackOnly).toBe(false);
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
      expect(config.settings).toEqual(DEFAULT_CLI_SETTINGS);
      // Owner-only, since it can come to hold a webhook URL.
      if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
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

      expect(loadConfig(path).settings.pollIntervalMinutes).toBe(7);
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
      expect(loadConfig(path).settings).toEqual(DEFAULT_CLI_SETTINGS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents the per-platform eligibility keys in the template", () => {
    // These gate what a headless run earns, so an omitted key is a real
    // documentation gap — and the round-trip above cannot catch it.
    const platforms = parseJsonc(defaultConfigJsonc()).settings.platform;
    for (const platform of PLATFORMS) {
      const defaults = DEFAULT_CLI_SETTINGS.platform[platform];
      expect(platforms[platform]).toMatchObject({
        rewardFilter: defaults.rewardFilter,
        unlinkedCampaigns: defaults.unlinkedCampaigns,
      });
    }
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

  it("every command agrees on the account in use beside an SA_* variable", async () => {
    signInAccount(authDir, "twitch-2", "twitch", { twitch: { authToken: "secret-token" } });
    const env = { SA_TWITCH_AUTH_TOKEN: "env" };
    const idle = (accounts: Array<{ id: string; idle?: boolean }>) =>
      accounts.filter((account) => account.idle).map(({ id }) => id);
    expect(status(env).accounts.map(({ id }: { id: string }) => id)).toEqual([
      "twitch",
      "twitch-2",
    ]);
    expect(idle(status(env).accounts)).toEqual(["twitch-2"]);
    expect(idle(status().accounts)).toEqual([]);

    const discover = runCli(configPath, ["discover"], env);
    expect(discover.status, discover.stderr).toBe(0);
    expect(discover.stderr).toContain("[twitch] disabled in config");
    expect(discover.stderr).not.toContain("[twitch-2]");
    expect(discover.stderr.match(/The account twitch-2 is not farmed/g)).toHaveLength(1);

    const run = runCli(configPath, ["run", "--once"], env);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr.match(/The account twitch-2 is not farmed/g)).toHaveLength(1);
    expect(readdirSync(join(dir, "state.json.accounts")).sort()).toEqual(["kick", "twitch"]);

    const report = runCli(configPath, ["diagnostics", "export"], env);
    expect(report.stdout.match(/^Account: .*$/gm)).toEqual([
      "Account: twitch",
      "Account: twitch-2 (idle)",
      "Account: kick",
    ]);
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
    writeFileSync(blob, JSON.stringify({ credentials: { kick: { sessionToken: "kk" } } }));
    const imported = runCli(configPath, ["auth", "import", blob]);
    expect(imported.status, imported.stderr).toBe(0);
    expect(status().accounts).toMatchObject([{ id: "kick", source: "stored" }]);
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
      expect(result.stderr).toContain(`The settings in ${configPath} stay`);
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
      expect(readdirSync(dir).sort()).toEqual(["auth", "config.json"]);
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
});

describe("config export/import", () => {
  it("refuses to export over the active config file and leaves it untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    try {
      const configPath = writeLegacyConfig(dir);
      const before = readFileSync(configPath, "utf8");
      const result = runCli(configPath, ["config", "export", "--out", configPath]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/--out must not be the active config file/);
      expect(readFileSync(configPath, "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips settings through export and import", () => {
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-command-"));
    try {
      const configPath = writeLegacyConfig(dir);
      const exportPath = join(dir, "exported.json");
      const exportResult = runCli(configPath, ["config", "export", "--out", exportPath]);
      expect(exportResult.status, exportResult.stderr).toBe(0);

      const importResult = runCli(configPath, ["config", "import", exportPath]);
      expect(importResult.status, importResult.stderr).toBe(0);

      const validateResult = runCli(configPath, ["validate-config"]);
      expect(validateResult.status, validateResult.stderr).toBe(0);
      const settings = JSON.parse(validateResult.stdout).settings;
      expect(settings.platform.twitch.enabled).toBe(false);
      expect(settings.platform.kick.enabled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
  expect(template.settings.twitchExtensions).toEqual({
    nopixel: { enabled: false, autoOpenPacks: false },
    fortnite: { enabled: false, allowTakeovers: false },
    alienware: { enabled: false },
  });
  const config = parseConfig({ settings: { twitchExtensions } }, CONFIG_PATH);
  expect(config.settings.twitchExtensions).toEqual(twitchExtensions);
  expect(toEngineSettings(config.settings).twitchExtensions).toEqual(twitchExtensions);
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

    expect(config.settings.platform.twitch.subscribedRewardMarks).toEqual([]);
    expect(config.settings.platform.kick.subscribedRewardMarks).toEqual([]);
  });
});
