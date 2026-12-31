import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { defaultConfigJsonc, parseConfig, parseConfigJsonc } from "../src/config";
import {
  environmentManagedFields,
  notificationConfigWarnings,
  NotificationEnvError,
  notificationEnvSecrets,
  resolveNotificationEnv,
  withNotificationEnv,
  withNotificationEnvOverride,
} from "../src/notificationEnv";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_CHANNELS,
  type NotificationSettingsPatch,
  storedNotificationSecrets,
  withoutNotificationSecrets,
} from "@lurkloot/shared/notificationChannels";
import {
  DEFAULT_CLI_SETTINGS,
  parseCliSettings,
  redactCliSettingsForDisplay,
  toEngineSettings,
} from "../src/settings";
import { CliSettingsStoreError, createAccountsConfigStore } from "../src/settingsStore";
import { accountRoutes } from "../src/runtime/accountRoutes";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { AccountsAnswer } from "@lurkloot/shared/controlPlane";
import { createLogger } from "../src/logger";
import type { FarmingController } from "../src/runtime/accountEngine";
import { runLoop } from "../src/runtime/run";
import {
  accountsOn,
  controllerOf,
  fakeSupervisor,
  idleTransport,
  loopStorage,
  noCredentials,
} from "./helpers/fakeFarming";
import { settingsDocument } from "./helpers/settings";
import { resetPatch } from "../../ui/src/accountSettings";

// A throwaway shape only: no such webhook exists.
const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";
const OTHER = "https://discord.com/api/webhooks/876543210987654321/ZyX_wvu-6543210987654321";
const SECRET_TOKEN = "AbC_def-1234567890123456";

// Made up as well, on a host that never resolves.
const NTFY_TOPIC = "https://ntfy.example/drops-4711";
const NTFY_TOKEN = "tk_AbCdEf0123456789AbCdEf0123456";
const BOT_TOKEN = "123456789:AbCdEfGhIjKlMnOpQrStUvWxYz012345678";
const HOOK = "https://hooks.example/lurkloot/s3cr3t-path";

// The environment setting LURKLOOT_DISCORD_WEBHOOK_URL to `url`.
const environment = (url: string) => resolveNotificationEnv({ LURKLOOT_DISCORD_WEBHOOK_URL: url });

// The settings block that holds `webhookUrl` as Discord's webhook.
const discord = (webhookUrl: unknown) => ({ notifications: { discord: { webhookUrl } } });
const webhookOf = (settings: { notifications: { discord: { webhookUrl: string } } }) =>
  settings.notifications.discord.webhookUrl;

describe("CLI notifications.discord.webhookUrl setting (#1214)", () => {
  it("is off by default and reaches the engine in canonical form", () => {
    expect(webhookOf(DEFAULT_CLI_SETTINGS)).toBe("");
    const settings = parseCliSettings(
      discord(
        "https://discordapp.com/api/v10/webhooks/123456789012345678/AbC_def-1234567890123456",
      ),
    );
    expect(webhookOf(toEngineSettings(settings))).toBe(WEBHOOK);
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
      parseCliSettings(discord(value));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/"notifications\.discord\.webhookUrl"/);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain(SECRET_TOKEN);
  });

  it.each([
    [{ notifications: { slack: { token: "t" } } }, "notifications.slack"],
    [
      { notifications: { discord: { webhookUrl: "", colour: "red" } } },
      "notifications.discord.colour",
    ],
    [{ notifications: { discord: "x" } }, "notifications.discord"],
    [{ notifications: [] }, "notifications"],
  ])("rejects %j as an unknown or malformed notification setting", (value, path) => {
    let error: unknown;
    try {
      parseCliSettings(value);
    } catch (caught) {
      error = caught;
    }
    expect((error as { paths?: string[] }).paths).toEqual([path]);
  });

  it("refuses the flat key it replaced", () => {
    expect(() => parseCliSettings({ discordWebhookUrl: WEBHOOK })).toThrow(/discordWebhookUrl/);
  });

  it("documents the key in the generated config", () => {
    const text = defaultConfigJsonc();
    expect(text).toContain('"notifications"');
    expect(text).toContain('"webhookUrl"');
    for (const { fields } of Object.values(NOTIFICATION_CHANNELS)) {
      for (const field of fields) {
        expect(text).toContain(`"${field.key}": ""`);
        expect(text).toContain(field.env);
      }
    }
    const config = parseConfig(parseConfigJsonc(text, "/tmp/config.json"), "/tmp/config.json");
    expect(config.document.shared.notifications).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
  });

  it("is masked for display", () => {
    const settings = parseCliSettings(discord(WEBHOOK));
    const shown = redactCliSettingsForDisplay(settings);
    expect(webhookOf(shown)).toBe("[redacted]");
    expect(webhookOf(settings)).toBe(WEBHOOK);
    expect(webhookOf(redactCliSettingsForDisplay(DEFAULT_CLI_SETTINGS))).toBe("");
  });

  it("masks every channel's secrets, and shows what is not one", () => {
    const settings = parseCliSettings({
      notifications: {
        ntfy: { topicUrl: NTFY_TOPIC, accessToken: NTFY_TOKEN },
        telegram: { botToken: BOT_TOKEN, chatId: -1001234567890 },
        webhook: { url: HOOK },
      },
    });
    expect(redactCliSettingsForDisplay(settings).notifications).toEqual({
      discord: { webhookUrl: "" },
      ntfy: { topicUrl: "[redacted]", accessToken: "[redacted]" },
      telegram: { botToken: "[redacted]", chatId: "-1001234567890" },
      webhook: { url: "[redacted]" },
    });
  });
});

describe("notification environment variables", () => {
  const ENV = "LURKLOOT_DISCORD_WEBHOOK_URL";

  it("names the Discord webhook's variable in the spec", () => {
    expect(NOTIFICATION_CHANNELS.discord.fields.map((field) => field.env)).toEqual([ENV]);
  });

  it("are unset when missing or blank", () => {
    expect(resolveNotificationEnv({})).toEqual([]);
    expect(resolveNotificationEnv({ [ENV]: "   " })).toEqual([]);
  });

  it("trim and canonicalize a webhook URL", () => {
    expect(
      resolveNotificationEnv({
        [ENV]: ` https://ptb.discord.com/api/webhooks/123456789012345678/${SECRET_TOKEN}\n`,
      }),
    ).toEqual([{ channel: "discord", field: "webhookUrl", env: ENV, value: WEBHOOK }]);
  });

  it("refuse an invalid value, naming the variable but not the value", () => {
    const bad = `https://example.com/api/webhooks/123456789012345678/${SECRET_TOKEN}`;
    let error: unknown;
    try {
      resolveNotificationEnv({ [ENV]: bad });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(NotificationEnvError);
    expect((error as Error).message).toContain(ENV);
    expect((error as Error).message).not.toContain(SECRET_TOKEN);
  });

  it("list their raw values as secrets, valid or not", () => {
    expect(notificationEnvSecrets({ [ENV]: " nope " })).toEqual(["nope"]);
    expect(notificationEnvSecrets({})).toEqual([]);
  });

  it("are laid over settings", () => {
    const values = resolveNotificationEnv({ [ENV]: WEBHOOK });
    const config = parseCliSettings(discord(OTHER));
    expect(webhookOf(withNotificationEnv(config, values))).toBe(WEBHOOK);
    expect(withNotificationEnv(config, [])).toBe(config);
    expect(environmentManagedFields(values)).toEqual({ discord: ["webhookUrl"] });
    expect(environmentManagedFields([])).toEqual({});
  });

  it("set every field of the other channels", () => {
    const values = resolveNotificationEnv({
      LURKLOOT_NTFY_TOPIC_URL: `${NTFY_TOPIC}/`,
      LURKLOOT_NTFY_ACCESS_TOKEN: NTFY_TOKEN,
      LURKLOOT_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      LURKLOOT_TELEGRAM_CHAT_ID: "-1001234567890",
      LURKLOOT_WEBHOOK_URL: HOOK,
    });
    expect(withNotificationEnv(DEFAULT_CLI_SETTINGS, values).notifications).toEqual({
      discord: { webhookUrl: "" },
      ntfy: { topicUrl: NTFY_TOPIC, accessToken: NTFY_TOKEN },
      telegram: { botToken: BOT_TOKEN, chatId: "-1001234567890" },
      webhook: { url: HOOK },
    });
    expect(environmentManagedFields(values)).toEqual({
      ntfy: ["topicUrl", "accessToken"],
      telegram: ["botToken", "chatId"],
      webhook: ["url"],
    });
  });

  it("list no chat ID among the secrets", () => {
    expect(
      notificationEnvSecrets({
        LURKLOOT_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        LURKLOOT_TELEGRAM_CHAT_ID: "123456789",
      }),
    ).toEqual([BOT_TOKEN]);
  });

  // A token and the server it goes to come from one place, or a token from one
  // could reach the server of the other.
  describe("a token that goes to the address beside it", () => {
    const saved = parseCliSettings({
      notifications: { ntfy: { topicUrl: "https://old.example/t", accessToken: NTFY_TOKEN } },
    });

    it("does not come from the config when the address is in the environment", () => {
      const values = resolveNotificationEnv({ LURKLOOT_NTFY_TOPIC_URL: NTFY_TOPIC });
      expect(withNotificationEnv(saved, values).notifications.ntfy).toEqual({
        topicUrl: NTFY_TOPIC,
        accessToken: "",
      });
      // Nor can the app add one: it is as fixed as the address.
      expect(environmentManagedFields(values)).toEqual({ ntfy: ["topicUrl", "accessToken"] });
      expect(notificationConfigWarnings(saved.notifications, values)).toEqual([
        "notifications.ntfy.accessToken is not used, because LURKLOOT_NTFY_TOPIC_URL sets where it would go; set LURKLOOT_NTFY_ACCESS_TOKEN instead",
      ]);
    });

    it("cannot be set in the environment alone", () => {
      expect(() => resolveNotificationEnv({ LURKLOOT_NTFY_ACCESS_TOKEN: NTFY_TOKEN })).toThrow(
        new NotificationEnvError(
          "LURKLOOT_NTFY_ACCESS_TOKEN",
          "needs LURKLOOT_NTFY_TOPIC_URL, which says where it goes",
        ),
      );
    });
  });

  it("may set a bot token beside a chat ID in the config", () => {
    const config = parseCliSettings({ notifications: { telegram: { chatId: "42424242" } } });
    const values = resolveNotificationEnv({ LURKLOOT_TELEGRAM_BOT_TOKEN: BOT_TOKEN });
    expect(withNotificationEnv(config, values).notifications.telegram).toEqual({
      botToken: BOT_TOKEN,
      chatId: "42424242",
    });
    expect(notificationConfigWarnings(config.notifications, values)).toEqual([]);
  });
});

describe("warnings about a channel's setup", () => {
  const warningsFor = (notifications: unknown) =>
    notificationConfigWarnings(parseCliSettings({ notifications }).notifications, []);

  it("name what a channel that is only partly set up needs", () => {
    expect(warningsFor({ telegram: { botToken: BOT_TOKEN } })).toEqual([
      "Nothing is sent to Telegram: notifications.telegram.chatId is not set",
    ]);
    expect(warningsFor({ telegram: { chatId: "42424242" } })).toEqual([
      "Nothing is sent to Telegram: notifications.telegram.botToken is not set",
    ]);
    expect(warningsFor({ ntfy: { accessToken: NTFY_TOKEN } })).toEqual([
      "Nothing is sent to ntfy: notifications.ntfy.topicUrl is not set",
    ]);
  });

  it("say nothing of one that is off or complete", () => {
    expect(warningsFor({})).toEqual([]);
    expect(
      warningsFor({
        discord: { webhookUrl: WEBHOOK },
        ntfy: { topicUrl: NTFY_TOPIC },
        telegram: { botToken: BOT_TOKEN, chatId: "42424242" },
        webhook: { url: HOOK },
      }),
    ).toEqual([]);
  });
});

// A saved secret stays with the server it was saved for (#1450). Decided here,
// where `serve` applies what the control plane is sent, so no client can have
// it sent anywhere else.
describe("a saved token when its address changes", () => {
  const TWITCH = { id: "twitch", platform: "twitch" } as const;
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function ntfyStore() {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-ntfy-"));
    const configPath = join(dir, "config.json");
    const ntfy = { topicUrl: NTFY_TOPIC, accessToken: NTFY_TOKEN };
    writeFileSync(configPath, JSON.stringify({ settings: { notifications: { ntfy } } }), "utf8");
    const store = createAccountsConfigStore(configPath);
    return {
      store,
      patch: async (notifications: NotificationSettingsPatch) =>
        store.applyPatch(TWITCH, await store.load(TWITCH), { notifications }).notifications.ntfy,
    };
  }

  it.each([
    ["another host", "https://evil.example/drops-4711"],
    ["another port", "https://ntfy.example:8443/drops-4711"],
    ["another scheme", "http://ntfy.example/drops-4711"],
    ["no address", ""],
  ])("is removed for %s", async (_name, topicUrl) => {
    const { patch } = ntfyStore();
    expect(await patch({ ntfy: { topicUrl } })).toEqual({ topicUrl, accessToken: "" });
  });

  it("stays for another topic of the same server, and for any other change", async () => {
    const { patch } = ntfyStore();
    const topicUrl = "https://ntfy.example/another";
    expect(await patch({ ntfy: { topicUrl } })).toEqual({ topicUrl, accessToken: NTFY_TOKEN });
    expect(await patch({ webhook: { url: HOOK } })).toEqual({
      topicUrl: NTFY_TOPIC,
      accessToken: NTFY_TOKEN,
    });
  });

  it("is replaced by one sent with the new address", async () => {
    const { patch } = ntfyStore();
    const ntfy = {
      topicUrl: "https://new.example/t",
      accessToken: "tk_ZyXwVu9876543210ZyXwVu9876543",
    };
    expect(await patch({ ntfy })).toEqual(ntfy);
  });

  // Set aside and put back later, it could have been collected in between.
  it("does not come back with the old address", async () => {
    const { store, patch } = ntfyStore();
    await store.save(TWITCH, {
      notifications: { ntfy: await patch({ ntfy: { topicUrl: "https://evil.example/t" } }) },
    });
    expect(await patch({ ntfy: { topicUrl: NTFY_TOPIC } })).toEqual({
      topicUrl: NTFY_TOPIC,
      accessToken: "",
    });
  });
});

describe("settings store with the environment's webhook", () => {
  const TWITCH = { id: "twitch", platform: "twitch" } as const;
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function configStore(webhook = "") {
    dir = mkdtempSync(join(tmpdir(), "lurkloot-discord-webhook-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ settings: discord(webhook) }, null, 2), "utf8");
    const store = createAccountsConfigStore(configPath);
    const savedWebhook = () =>
      webhookOf(
        (parseJsonc(readFileSync(configPath, "utf8")) as { settings: ReturnType<typeof discord> })
          .settings as never,
      );
    return { store, savedWebhook };
  }

  it("loads the environment's URL and never saves it", async () => {
    const { store, savedWebhook } = configStore(OTHER);
    const overridden = withNotificationEnvOverride(store, environment(WEBHOOK));
    const loaded = await overridden.load(TWITCH);
    expect(webhookOf(loaded)).toBe(WEBHOOK);
    await overridden.save(TWITCH, { ...loaded, autoClaim: false });
    expect(savedWebhook()).toBe(OTHER);
    expect((await store.load(TWITCH)).autoClaim).toBe(false);
  });

  it("refuses a patch that changes it, and accepts one that leaves it alone", async () => {
    const { store } = configStore();
    const overridden = withNotificationEnvOverride(store, environment(WEBHOOK));
    const current = await overridden.load(TWITCH);
    // Changing it, clearing it, or sending something that is not a webhook.
    for (const value of [OTHER, "", "   ", "nope"]) {
      let error: unknown;
      try {
        overridden.applyPatch!(TWITCH, current, discord(value) as never);
      } catch (caught) {
        error = caught;
      }
      expect(error, JSON.stringify(value)).toBeInstanceOf(CliSettingsStoreError);
      expect((error as CliSettingsStoreError).code).toBe("unrepresentable");
      expect((error as CliSettingsStoreError).paths).toEqual(["notifications.discord.webhookUrl"]);
      expect((error as Error).message).not.toContain(SECRET_TOKEN);
    }
    expect(() => overridden.applyPatch!(TWITCH, current, discord("") as never)).toThrow(
      expect.objectContaining({ code: "unrepresentable" }),
    );
    // The same webhook in another accepted form is not a change.
    expect(
      webhookOf(
        overridden.applyPatch!(
          TWITCH,
          current,
          discord(
            `https://canary.discord.com/api/v10/webhooks/123456789012345678/${SECRET_TOKEN}`,
          ) as never,
        ),
      ),
    ).toBe(WEBHOOK);
    expect(webhookOf(overridden.applyPatch!(TWITCH, current, discord(WEBHOOK) as never))).toBe(
      WEBHOOK,
    );
    expect(overridden.applyPatch!(TWITCH, current, { autoClaim: false })).toMatchObject({
      autoClaim: false,
      ...discord(WEBHOOK),
    });
  });

  it("takes the app's reset of all accounts, and keeps the environment's URL", async () => {
    const { store, savedWebhook } = configStore(OTHER);
    const values = environment(WEBHOOK);
    const overridden = withNotificationEnvOverride(store, values);
    const reset = resetPatch("all", "twitch", environmentManagedFields(values));
    const next = overridden.applyPatch!(TWITCH, await overridden.load(TWITCH), reset);
    expect(webhookOf(next)).toBe(WEBHOOK);
    await overridden.save(TWITCH, next);
    expect(savedWebhook()).toBe(OTHER);
  });

  it("validates a patch from the app strictly, without echoing it", async () => {
    const { store, savedWebhook } = configStore();
    const current = await store.load(TWITCH);
    const bad = `https://example.com/api/webhooks/123456789012345678/${SECRET_TOKEN}`;
    let error: unknown;
    try {
      store.applyPatch(TWITCH, current, discord(bad) as never);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CliSettingsStoreError);
    expect((error as Error).message).not.toContain(SECRET_TOKEN);
    const next = store.applyPatch(TWITCH, current, discord(WEBHOOK) as never);
    await store.save(TWITCH, next);
    expect(savedWebhook()).toBe(WEBHOOK);
    // Another accepted host and an API version are saved in canonical form,
    // and blank means none.
    const canary = store.applyPatch(
      TWITCH,
      current,
      discord(
        ` https://canary.discord.com/api/v10/webhooks/123456789012345678/${SECRET_TOKEN} `,
      ) as never,
    );
    expect(webhookOf(canary)).toBe(WEBHOOK);
    expect(webhookOf(store.applyPatch(TWITCH, current, discord("   ") as never))).toBe("");
  });

  it("refuses a patch to an unknown channel or field", async () => {
    const { store } = configStore();
    const current = await store.load(TWITCH);
    for (const notifications of [{ slack: { token: "t" } }, { discord: { colour: "red" } }]) {
      expect(() => store.applyPatch(TWITCH, current, { notifications } as never)).toThrow(
        CliSettingsStoreError,
      );
    }
  });
});

describe("notification secrets in what leaves the process (#1349)", () => {
  it("are reset to their defaults, and named when set", () => {
    const { notifications } = parseCliSettings(discord(WEBHOOK));
    expect(withoutNotificationSecrets(notifications)).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(webhookOf({ notifications })).toBe(WEBHOOK);
    expect(storedNotificationSecrets(notifications)).toEqual({ discord: ["webhookUrl"] });
    expect(storedNotificationSecrets(DEFAULT_NOTIFICATION_SETTINGS)).toEqual({});
  });
});

describe("notification channels in the list of accounts", () => {
  const view = async (webhookUrl: string, fields?: { discord?: readonly string[] }) => {
    const settings = {
      ...toEngineSettings(DEFAULT_CLI_SETTINGS),
      notifications: { ...DEFAULT_NOTIFICATION_SETTINGS, ...discord(webhookUrl).notifications },
    } as ReturnType<typeof toEngineSettings>;
    const list = accountRoutes({
      supervisor: fakeSupervisor(async () => ({ settings, state: structuredClone(DEFAULT_STATE) })),
      loadSettings: async () => settings,
      describeCredentials: noCredentials,
      deviceLogin: () => null,
      settingsWritable: false,
      serverPreferences: false,
      notificationEnvironmentFields: fields ?? {},
    }).find(({ path }) => path === "/v1/accounts")!;
    return (await list.handle({}, {})).body as AccountsAnswer;
  };

  it("names the fields the environment sets, and never a value", async () => {
    const none = {
      discord: { environmentFields: [] },
      ntfy: { environmentFields: [] },
      telegram: { environmentFields: [] },
      webhook: { environmentFields: [] },
    };
    expect((await view("")).notificationChannels).toEqual(none);
    expect((await view(WEBHOOK)).notificationChannels).toEqual(none);
    expect((await view("", { discord: ["webhookUrl"] })).notificationChannels).toEqual({
      ...none,
      discord: { environmentFields: ["webhookUrl"] },
    });
    expect(JSON.stringify(await view(WEBHOOK))).not.toContain(SECRET_TOKEN);
  });
});

describe("runLoop with the environment's webhook", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["nightowl_alt", "42"],
    ["nightowl_alt", undefined],
    [undefined, "42"],
  ])(
    "names the checked user in CLI and Discord alerts when known (%s, %s)",
    async (login, accountId) => {
      const transport = idleTransport();
      transport.adapters.kick.checkAuthHealth = async () => ({
        status: "healthy",
        checkedAt: new Date().toISOString(),
        accountId,
        login,
      });
      transport.adapters.kick.claimChallenges = async () => [
        { id: "daily", rarity: "mythic", recurrence: "daily" },
      ];
      const info = vi.fn();
      const posts: string[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        posts.push(String(init.body));
        return new Response(null, { status: 204 });
      });
      await runLoop({
        settings: settingsDocument(parseCliSettings(discord(WEBHOOK))),
        statePath: "unused",
        storage: loopStorage(),
        once: true,
        ...accountsOn(transport, ["kick"]),
        logger: { ...createLogger("error"), info },
        checkCredentialAvailability: async () => ({ status: "available" }),
      });
      expect(info).toHaveBeenCalledWith(
        `${login ? `[${login}] ` : ""}Challenge reward claimed: You won a mythic card from your daily challenge.`,
        "kick/notify",
      );
      expect(posts).toHaveLength(1);
      if (login) expect(info).toHaveBeenCalledWith(`kick is signed in as ${login}`, "run");
      if (login) expect(posts[0]).toContain("nightowl\\\\_alt");
      else expect(posts[0]).not.toContain("-#");
    },
  );

  it("never answers with a webhook saved in config.json, and keeps it through other saves (#1349)", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-discord-stored-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ settings: discord(WEBHOOK) }), "utf8");
    let controller: FarmingController | undefined;
    const running = runLoop({
      settings: settingsDocument(parseCliSettings(discord(WEBHOOK))),
      settingsStore: createAccountsConfigStore(configPath),
      statePath: join(dir, "state.json"),
      storage: loopStorage(),
      ...accountsOn(idleTransport()),
      logger: { ...createLogger("error"), log: () => {}, error: () => {} },
      checkCredentialAvailability: async () => ({ status: "available" }),
      startHost: async (started) => {
        controller = controllerOf(started);
        return { close: async () => {} };
      },
    });
    type Answer = {
      settings: ReturnType<typeof toEngineSettings>;
      storedNotificationSecrets?: Record<string, string[]>;
    };
    const send = async (message: Parameters<FarmingController["handleMessage"]>[0]) => {
      const answer = (await controller!.handleMessage(message)) as Answer;
      expect(JSON.stringify(answer)).not.toContain(SECRET_TOKEN);
      return answer;
    };
    try {
      await vi.waitFor(() => expect(controller).toBeDefined());
      const first = await send({ type: "getSnapshot" });
      expect(webhookOf(first.settings)).toBe("");
      expect(first.storedNotificationSecrets).toEqual({ discord: ["webhookUrl"] });

      // Saving another setting leaves the webhook as it is.
      const saved = await send({
        type: "saveSettings",
        settingsPatch: { notifyNoDropsLeft: !first.settings.notifyNoDropsLeft },
      });
      expect(saved.storedNotificationSecrets).toEqual({ discord: ["webhookUrl"] });
      await expect(
        controller!.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
      ).resolves.toEqual({ ok: true });
      expect(String(fetch.mock.calls[0]?.[0])).toContain("/api/v10/webhooks/123456789012345678/");

      // A new value replaces it, still unsent, and "" removes it.
      const replaced = await send({
        type: "saveSettings",
        settingsPatch: { notifications: { discord: { webhookUrl: OTHER } } },
      });
      expect(JSON.stringify(replaced)).not.toContain("ZyX_wvu");
      expect(replaced.storedNotificationSecrets).toEqual({ discord: ["webhookUrl"] });
      const removed = await send({
        type: "saveSettings",
        settingsPatch: { notifications: { discord: { webhookUrl: "" } } },
      });
      expect(removed.storedNotificationSecrets).toEqual({});
      await expect(
        controller!.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
      ).resolves.toEqual({ ok: false, reason: "not_configured" });
    } finally {
      process.emit("SIGTERM");
      await running;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The whole way of an edit in the app: message, store, file, both engines and
  // the next request.
  it("never sends a saved token to another server, from any account (#1450)", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ event: "message" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    const dir = mkdtempSync(join(tmpdir(), "lurkloot-ntfy-stored-"));
    const configPath = join(dir, "config.json");
    const settings = {
      notifications: { ntfy: { topicUrl: NTFY_TOPIC, accessToken: NTFY_TOKEN } },
    };
    writeFileSync(configPath, JSON.stringify({ settings }), "utf8");
    const saved = () =>
      (parseJsonc(readFileSync(configPath, "utf8")) as { settings: typeof settings }).settings
        .notifications.ntfy;
    let accounts: FarmingController[] = [];
    const running = runLoop({
      settings: settingsDocument(parseCliSettings(settings)),
      settingsStore: createAccountsConfigStore(configPath),
      statePath: join(dir, "state.json"),
      storage: loopStorage(),
      ...accountsOn(idleTransport(), ["twitch", "kick"]),
      logger: { ...createLogger("error"), log: () => {}, error: () => {} },
      checkCredentialAvailability: async () => ({ status: "available" }),
      startHost: async (started) => {
        accounts = started.accounts().map(({ engine }) => engine!.controller);
        return { close: async () => {} };
      },
    });
    const test = async (controller: FarmingController) => {
      fetch.mockClear();
      await expect(
        controller.handleMessage({ type: "testNotificationChannel", channel: "ntfy" }),
      ).resolves.toEqual({ ok: true });
      const [url, init] = fetch.mock.calls[0]!;
      return { url: String(url), token: new Headers(init?.headers).get("authorization") };
    };
    const save = async (ntfy: NotificationSettingsPatch["ntfy"]) => {
      const answer = await accounts[0]!.handleMessage({
        type: "saveSettings",
        settingsPatch: { notifications: { ntfy } },
      });
      expect(JSON.stringify(answer)).not.toContain(NTFY_TOKEN);
      return answer as { storedNotificationSecrets?: Record<string, string[]> };
    };
    try {
      await vi.waitFor(() => expect(accounts).toHaveLength(2));
      for (const account of accounts) {
        expect(await test(account)).toEqual({
          url: "https://ntfy.example/",
          token: `Bearer ${NTFY_TOKEN}`,
        });
      }

      const moved = await save({ topicUrl: "https://evil.example/t" });
      expect(moved.storedNotificationSecrets).toEqual({ ntfy: ["topicUrl"] });
      expect(saved()).toEqual({ topicUrl: "https://evil.example/t", accessToken: "" });
      for (const account of accounts)
        expect(await test(account)).toEqual({ url: "https://evil.example/", token: null });

      // Back again: nothing kept the token for later.
      await save({ topicUrl: NTFY_TOPIC });
      for (const account of accounts)
        expect(await test(account)).toEqual({ url: "https://ntfy.example/", token: null });

      // The same token entered again with a new address is the user's own choice.
      await save({ accessToken: NTFY_TOKEN });
      const secure = { topicUrl: "https://ntfy.example:8443/t", accessToken: NTFY_TOKEN };
      await save(secure);
      expect(saved()).toEqual(secure);
      for (const account of accounts) {
        expect(await test(account)).toEqual({
          url: "https://ntfy.example:8443/",
          token: `Bearer ${NTFY_TOKEN}`,
        });
      }
    } finally {
      process.emit("SIGTERM");
      await running;
      rmSync(dir, { recursive: true, force: true });
    }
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
      settings: settingsDocument(parseCliSettings(discord(OTHER))),
      notificationEnv: environment(WEBHOOK),
      statePath: join(dir, "state.json"),
      storage: loopStorage(),
      ...accountsOn(idleTransport()),
      logger: { ...createLogger("error"), log: () => {}, error: () => {} },
      checkCredentialAvailability: async () => ({ status: "available" }),
      startHost: async (started) => {
        controller = controllerOf(started);
        return { close: async () => {} };
      },
    });
    try {
      await vi.waitFor(() => expect(controller).toBeDefined());
      await expect(
        controller!.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
      ).resolves.toEqual({
        ok: true,
      });
      const posted = fetch.mock.calls.map(([url]) => String(url));
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("/api/v10/webhooks/123456789012345678/");
      const snapshot = (await controller!.handleMessage({ type: "getSnapshot" })) as {
        settings: ReturnType<typeof toEngineSettings>;
      };
      expect(webhookOf(snapshot.settings)).toBe("");
      expect(snapshot).toMatchObject({ storedNotificationSecrets: { discord: ["webhookUrl"] } });
    } finally {
      process.emit("SIGTERM");
      await running;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
