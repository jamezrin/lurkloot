import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { defaultConfigJsonc, parseConfig, parseConfigJsonc } from "../src/config";
import {
  DISCORD_WEBHOOK_ENV,
  DiscordWebhookEnvError,
  resolveDiscordWebhookEnv,
  withDiscordWebhookOverride,
} from "../src/discordWebhookEnv";
import {
  buildCliSettingsExportPayload,
  DEFAULT_CLI_SETTINGS,
  parseCliSettings,
  parseCliSettingsImportPayload,
  redactCliSettingsForDisplay,
  toEngineSettings,
  withLocalUnexportedSettings,
} from "../src/settings";
import { CliSettingsStoreError, createCliSettingsStore } from "../src/settingsStore";
import { buildSessionView } from "../src/runtime/controlPlane";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { describeCredentialHealth } from "../src/authStore";
import { createLogger } from "../src/logger";
import { runLoop, type FarmingController } from "../src/runtime/run";
import { discardingActivityHistory, idleTransport, memoryStateStore } from "./helpers/fakeFarming";

// A throwaway shape only: no such webhook exists.
const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";
const OTHER = "https://discord.com/api/webhooks/876543210987654321/ZyX_wvu-6543210987654321";
const SECRET_TOKEN = "AbC_def-1234567890123456";

describe("CLI discordWebhookUrl setting (#1214)", () => {
  it("is off by default and reaches the engine in canonical form", () => {
    expect(DEFAULT_CLI_SETTINGS.discordWebhookUrl).toBe("");
    const settings = parseCliSettings({
      discordWebhookUrl:
        "https://discordapp.com/api/v10/webhooks/123456789012345678/AbC_def-1234567890123456",
    });
    expect(toEngineSettings(settings).discordWebhookUrl).toBe(WEBHOOK);
  });

  it.each([
    ["http://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456", /https/],
    [
      "https://example.com/api/webhooks/123456789012345678/AbC_def-1234567890123456",
      /discord\.com/,
    ],
    ["https://discord.com/channels/123456789012345678/AbC_def-1234567890123456", /webhook URL/],
    [`${WEBHOOK}?thread_id=abc`, /thread_id/],
    [42, /must be a string/],
  ])("rejects %j without echoing it", (value, message) => {
    let error: unknown;
    try {
      parseCliSettings({ discordWebhookUrl: value });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/"discordWebhookUrl"/);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain(SECRET_TOKEN);
  });

  it("documents the key in the generated config", () => {
    const text = defaultConfigJsonc();
    expect(text).toContain('"discordWebhookUrl"');
    expect(text).toContain(DISCORD_WEBHOOK_ENV);
    const config = parseConfig(parseConfigJsonc(text, "/tmp/config.json"), "/tmp/config.json");
    expect(config.settings.discordWebhookUrl).toBe("");
  });

  it("is never exported, and an import keeps the local one", () => {
    const local = parseCliSettings({ discordWebhookUrl: WEBHOOK });
    const payload = buildCliSettingsExportPayload(local);
    expect(JSON.stringify(payload)).not.toContain(SECRET_TOKEN);
    expect(payload.settings).not.toHaveProperty("discordWebhookUrl");

    const tampered = { ...payload, settings: { ...payload.settings, discordWebhookUrl: OTHER } };
    const { settings: imported } = parseCliSettingsImportPayload(tampered);
    expect(imported.discordWebhookUrl).toBe("");
    expect(withLocalUnexportedSettings(imported, local).discordWebhookUrl).toBe(WEBHOOK);

    // An invalid one in the file is ignored too, not an import error.
    const broken = { ...payload, settings: { ...payload.settings, discordWebhookUrl: "nope" } };
    expect(() => parseCliSettingsImportPayload(broken)).not.toThrow();
  });

  it("is masked for display", () => {
    const shown = redactCliSettingsForDisplay(parseCliSettings({ discordWebhookUrl: WEBHOOK }));
    expect(shown.discordWebhookUrl).toBe("[redacted]");
    expect(redactCliSettingsForDisplay(DEFAULT_CLI_SETTINGS).discordWebhookUrl).toBe("");
  });
});

describe(DISCORD_WEBHOOK_ENV, () => {
  it("is unset when missing or blank", () => {
    expect(resolveDiscordWebhookEnv({})).toBeUndefined();
    expect(resolveDiscordWebhookEnv({ [DISCORD_WEBHOOK_ENV]: "   " })).toBeUndefined();
  });

  it("trims and canonicalizes a webhook URL", () => {
    expect(
      resolveDiscordWebhookEnv({
        [DISCORD_WEBHOOK_ENV]: ` https://ptb.discord.com/api/webhooks/123456789012345678/${SECRET_TOKEN}\n`,
      }),
    ).toBe(WEBHOOK);
  });

  it("refuses an invalid value, naming the variable but not the value", () => {
    const bad = `https://example.com/api/webhooks/123456789012345678/${SECRET_TOKEN}`;
    let error: unknown;
    try {
      resolveDiscordWebhookEnv({ [DISCORD_WEBHOOK_ENV]: bad });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DiscordWebhookEnvError);
    expect((error as Error).message).toContain(DISCORD_WEBHOOK_ENV);
    expect((error as Error).message).not.toContain(SECRET_TOKEN);
  });
});

describe("settings store with the environment's webhook", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function configStore(webhook = "") {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-discord-webhook-"));
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ settings: { discordWebhookUrl: webhook } }, null, 2),
      "utf8",
    );
    const store = createCliSettingsStore(configPath);
    const savedWebhook = () =>
      (parseJsonc(readFileSync(configPath, "utf8")) as { settings: { discordWebhookUrl: string } })
        .settings.discordWebhookUrl;
    return { store, savedWebhook };
  }

  it("loads the environment's URL and never saves it", async () => {
    const { store, savedWebhook } = configStore(OTHER);
    const overridden = withDiscordWebhookOverride(store, WEBHOOK);
    const loaded = await overridden.load();
    expect(loaded.discordWebhookUrl).toBe(WEBHOOK);
    await overridden.save({ ...loaded, autoClaim: false });
    expect(savedWebhook()).toBe(OTHER);
    expect((await store.load()).autoClaim).toBe(false);
  });

  it("refuses a patch that changes it, and accepts one that leaves it alone", async () => {
    const { store } = configStore();
    const overridden = withDiscordWebhookOverride(store, WEBHOOK);
    const current = await overridden.load();
    expect(() => overridden.applyPatch!(current, { discordWebhookUrl: OTHER })).toThrow(
      CliSettingsStoreError,
    );
    try {
      overridden.applyPatch!(current, { discordWebhookUrl: "" });
    } catch (error) {
      expect((error as CliSettingsStoreError).code).toBe("unrepresentable");
      expect((error as Error).message).not.toContain(SECRET_TOKEN);
    }
    expect(overridden.applyPatch!(current, { discordWebhookUrl: WEBHOOK }).discordWebhookUrl).toBe(
      WEBHOOK,
    );
    expect(overridden.applyPatch!(current, { autoClaim: false })).toMatchObject({
      autoClaim: false,
      discordWebhookUrl: WEBHOOK,
    });
  });

  it("validates a patch from the app strictly, without echoing it", async () => {
    const { store, savedWebhook } = configStore();
    const current = await store.load();
    const bad = `https://example.com/api/webhooks/123456789012345678/${SECRET_TOKEN}`;
    let error: unknown;
    try {
      store.applyPatch(current, { discordWebhookUrl: bad });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect((error as Error).message).not.toContain(SECRET_TOKEN);
    const next = store.applyPatch(current, { discordWebhookUrl: WEBHOOK });
    await store.save(next);
    expect(savedWebhook()).toBe(WEBHOOK);
    // Another accepted host and an API version are saved in canonical form,
    // and blank means none.
    const canary = store.applyPatch(current, {
      discordWebhookUrl: ` https://canary.discord.com/api/v10/webhooks/123456789012345678/${SECRET_TOKEN} `,
    });
    expect(canary.discordWebhookUrl).toBe(WEBHOOK);
    expect(store.applyPatch(current, { discordWebhookUrl: "   " }).discordWebhookUrl).toBe("");
  });
});

describe("session view webhook source", () => {
  const view = (discordWebhookUrl: string, fromEnvironment?: boolean) =>
    buildSessionView({
      version: "test",
      snapshot: {
        settings: { ...toEngineSettings(DEFAULT_CLI_SETTINGS), discordWebhookUrl },
        state: structuredClone(DEFAULT_STATE),
      } as never,
      credentials: describeCredentialHealth("/nonexistent-lurkloot-auth", {}),
      ...(fromEnvironment === undefined ? {} : { discordWebhookFromEnvironment: fromEnvironment }),
    });

  it("names the source and never the URL", () => {
    expect(view("").discordWebhook).toEqual({ source: "none" });
    expect(view(WEBHOOK).discordWebhook).toEqual({ source: "config" });
    expect(view("", true).discordWebhook).toEqual({ source: "environment" });
    expect(JSON.stringify(view(WEBHOOK))).not.toContain(SECRET_TOKEN);
  });
});

describe("runLoop with the environment's webhook", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the test message to it and leaves it out of snapshots", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-discord-loop-"));
    let controller: FarmingController | undefined;
    const running = runLoop({
      settings: parseCliSettings({ discordWebhookUrl: OTHER }),
      discordWebhookUrl: WEBHOOK,
      statePath: join(dir, "state.json"),
      stateStore: memoryStateStore(),
      activityHistory: discardingActivityHistory(),
      transport: idleTransport(),
      logger: { ...createLogger("error"), log: () => {}, error: () => {} },
      checkCredentialAvailability: async () => ({ status: "available" }),
      startHost: async (started) => {
        controller = started;
        return { close: async () => {} };
      },
    });
    try {
      await vi.waitFor(() => expect(controller).toBeDefined());
      await expect(controller!.handleMessage({ type: "testDiscordWebhook" })).resolves.toEqual({
        ok: true,
      });
      const posted = fetch.mock.calls.map(([url]) => String(url));
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("/api/v10/webhooks/123456789012345678/");
      const snapshot = (await controller!.handleMessage({ type: "getSnapshot" })) as {
        settings: { discordWebhookUrl: string };
      };
      expect(snapshot.settings.discordWebhookUrl).toBe("");
    } finally {
      process.emit("SIGTERM");
      await running;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
