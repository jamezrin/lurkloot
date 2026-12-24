import { describe, expect, it } from "vitest";
import { redactDiagnosticText } from "@lurkloot/shared/diagnostics";
import {
  DISCORD_WEBHOOK_URL_MAX_LENGTH,
  normalizeDiscordWebhookUrl,
  parseDiscordWebhookUrl,
} from "@lurkloot/shared/notificationChannels/discord";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  isNotificationChannelId,
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
  normalizeNotificationSettings,
  notificationSecrets,
  overlayNotificationSettings,
  parseNotificationSettings,
} from "@lurkloot/shared/notificationChannels";
import {
  applySettingsPatch,
  DEFAULT_SETTINGS,
  mergeEngineSettings,
  mergeSettings,
  overlaySettingsPatch,
} from "@lurkloot/shared/settings";
import {
  buildSettingsExportPayload,
  parseSettingsImportPayload,
  withoutUnexportedSettings,
} from "@lurkloot/shared/settingsExport";

const ID = "123456789012345678";
const TOKEN = "AbC_def-123456789012345678901234567890";
const CANONICAL = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;

describe("parseDiscordWebhookUrl", () => {
  it.each([
    [CANONICAL, CANONICAL],
    [`  ${CANONICAL}\n`, CANONICAL],
    [`https://discordapp.com/api/webhooks/${ID}/${TOKEN}`, CANONICAL],
    [`https://canary.discord.com/api/webhooks/${ID}/${TOKEN}`, CANONICAL],
    [`https://ptb.discord.com/api/webhooks/${ID}/${TOKEN}`, CANONICAL],
    [`HTTPS://Discord.COM/api/webhooks/${ID}/${TOKEN}`, CANONICAL],
    [`https://discord.com/api/v10/webhooks/${ID}/${TOKEN}`, CANONICAL],
    [`https://discord.com/api/v9/webhooks/${ID}/${TOKEN}`, CANONICAL],
    [`${CANONICAL}?wait=true`, CANONICAL],
    [`${CANONICAL}?thread_id=98765432109876543`, `${CANONICAL}?thread_id=98765432109876543`],
    [
      `${CANONICAL}?wait=true&thread_id=98765432109876543&with_components=true`,
      `${CANONICAL}?thread_id=98765432109876543`,
    ],
    [`https://discord.com/api/webhooks/12345678901234567/${"x".repeat(16)}`, undefined],
  ])("accepts %s", (input, expected) => {
    const result = parseDiscordWebhookUrl(input);
    expect(result.ok).toBe(true);
    if (result.ok && expected) expect(result.url).toBe(expected);
  });

  it.each([
    ["", "empty"],
    ["   ", "empty"],
    [`http://discord.com/api/webhooks/${ID}/${TOKEN}`, "malformed"],
    [`ftp://discord.com/api/webhooks/${ID}/${TOKEN}`, "malformed"],
    [`discord.com/api/webhooks/${ID}/${TOKEN}`, "malformed"],
    [`${CANONICAL}#fragment`, "malformed"],
    [`https://discord.com\\api\\webhooks\\${ID}\\${TOKEN}`, "malformed"],
    [`https://discord.com/api/webhooks/${ID}/${TOKEN} extra`, "malformed"],
    [`https://discord.com/api/webhooks/${ID}/tökén${TOKEN}`, "malformed"],
    [
      `https://discord.com/api/webhooks/${ID}/${"a".repeat(DISCORD_WEBHOOK_URL_MAX_LENGTH)}`,
      "malformed",
    ],
    [`https://evil.example/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`https://discord.com.evil.example/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`https://user:pass@discord.com/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`https://discord.com@evil.example/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`https://discord.com:8443/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`https://canary.discordapp.com/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`https://discord.gg/api/webhooks/${ID}/${TOKEN}`, "host"],
    [`${CANONICAL}/slack`, "path"],
    [`${CANONICAL}/github`, "path"],
    [`${CANONICAL}/`, "path"],
    [`https://discord.com/api/webhooks/${ID}`, "path"],
    [`https://discord.com/api/webhooks/1234/${TOKEN}`, "path"],
    [`https://discord.com/api/webhooks/${ID}/short`, "path"],
    [`https://discord.com/api/webhooks/${ID}/${TOKEN}.`, "path"],
    [`https://discord.com/webhooks/${ID}/${TOKEN}`, "path"],
    [`https://discord.com/api/webhooks/${ID}/${TOKEN}/messages/1`, "path"],
    [`https://discord.com/api/channels/${ID}/messages`, "path"],
    [`https://discord.com/api/../api/webhooks/${ID}/${TOKEN}`, "path"],
    [`${CANONICAL}?thread_id=abc`, "thread"],
    [`${CANONICAL}?thread_id=`, "thread"],
    [`${CANONICAL}?thread_id=1&thread_id=98765432109876543`, "thread"],
    [`${CANONICAL}?thread_id=98765432109876543&thread_id=98765432109876543`, "thread"],
  ])("rejects %s as %s", (input, issue) => {
    expect(parseDiscordWebhookUrl(input)).toEqual({ ok: false, issue });
  });

  it("rejects values that are not strings", () => {
    for (const value of [undefined, null, 1, {}, [CANONICAL]]) {
      expect(parseDiscordWebhookUrl(value)).toEqual({ ok: false, issue: "malformed" });
    }
  });

  it("is idempotent on its own output", () => {
    for (const input of [CANONICAL, `${CANONICAL}?thread_id=98765432109876543`]) {
      const first = parseDiscordWebhookUrl(input);
      expect(first.ok).toBe(true);
      if (first.ok) expect(parseDiscordWebhookUrl(first.url)).toEqual(first);
    }
  });
});

const discord = (webhookUrl: unknown) => ({ notifications: { discord: { webhookUrl } } }) as never;

describe("notifications setting", () => {
  it("is off by default", () => {
    expect(DEFAULT_SETTINGS.notifications).toEqual({
      discord: { webhookUrl: "" },
      ntfy: { topicUrl: "", accessToken: "" },
      telegram: { botToken: "", chatId: "" },
      webhook: { url: "" },
    });
    expect(mergeEngineSettings(undefined).notifications.discord.webhookUrl).toBe("");
  });

  it("is normalized to the canonical form, or off when invalid", () => {
    expect(
      normalizeDiscordWebhookUrl(` https://ptb.discord.com/api/v10/webhooks/${ID}/${TOKEN}`),
    ).toBe(CANONICAL);
    expect(mergeSettings(discord(`${CANONICAL}?x=1`)).notifications.discord.webhookUrl).toBe(
      CANONICAL,
    );
    expect(
      mergeSettings(discord("https://example.com/hook")).notifications.discord.webhookUrl,
    ).toBe("");
    expect(mergeSettings(discord(42)).notifications.discord.webhookUrl).toBe("");
    expect(mergeSettings({ notifications: "x" } as never).notifications).toEqual(
      DEFAULT_NOTIFICATION_SETTINGS,
    );
  });

  it("does not share the defaults' objects", () => {
    const settings = mergeSettings(undefined);
    settings.notifications.discord.webhookUrl = CANONICAL;
    expect(DEFAULT_SETTINGS.notifications.discord.webhookUrl).toBe("");
    expect(mergeSettings(undefined).notifications.discord.webhookUrl).toBe("");
  });

  it("is patched per channel", () => {
    const current = mergeSettings(discord(CANONICAL));
    expect(applySettingsPatch(current, { pollIntervalMinutes: 7 }).notifications).toEqual(
      current.notifications,
    );
    expect(
      applySettingsPatch(current, { notifications: { discord: { webhookUrl: "" } } }).notifications,
    ).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(
      overlaySettingsPatch(current, { notifications: { slack: { token: "t" } } } as never)
        .notifications,
    ).toEqual({ ...current.notifications, slack: { token: "t" } });
  });

  it("is never exported", () => {
    const payload = buildSettingsExportPayload(mergeSettings(discord(CANONICAL)));
    expect(payload.settings).not.toHaveProperty("notifications");
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(ID);
  });

  it("is ignored on import, so applying the import keeps the local channels", () => {
    const payload = buildSettingsExportPayload(DEFAULT_SETTINGS);
    const file = {
      ...payload,
      settings: {
        ...payload.settings,
        notifications: { ...DEFAULT_NOTIFICATION_SETTINGS, discord: { webhookUrl: CANONICAL } },
      },
    };
    const { settings } = parseSettingsImportPayload(JSON.parse(JSON.stringify(file)));
    expect(settings).not.toHaveProperty("notifications");
    const local = mergeSettings(discord(`${CANONICAL}?thread_id=98765432109876543`));
    expect(mergeSettings({ ...local, ...settings }).notifications).toEqual(local.notifications);
  });

  it("withoutUnexportedSettings leaves every other setting", () => {
    const settings = mergeSettings({
      notifications: { ...DEFAULT_NOTIFICATION_SETTINGS, discord: { webhookUrl: CANONICAL } },
      pollIntervalMinutes: 7,
    });
    const { notifications: _dropped, ...rest } = settings;
    expect(withoutUnexportedSettings(settings)).toEqual(rest);
  });
});

describe("diagnostic redaction", () => {
  it.each([
    `Posting to ${CANONICAL} failed`,
    `failed: /api/v10/webhooks/${ID}/${TOKEN}?wait=true`,
    `webhooks/${ID}/${TOKEN}`.replace(/^/, "/"),
  ])("redacts a webhook in %s", (text) => {
    expect(redactDiagnosticText(text)).toBe("[redacted]");
  });

  it("keeps the English delivery diagnostics", () => {
    const text = "Discord webhook delivered a notification (status=200, attempt=1)";
    expect(redactDiagnosticText(text)).toBe(text);
  });
});

describe("notification channel specs", () => {
  it("register every channel, with defaults that parse as themselves", () => {
    expect(NOTIFICATION_CHANNEL_IDS).toEqual(["discord", "ntfy", "telegram", "webhook"]);
    for (const id of NOTIFICATION_CHANNEL_IDS) {
      const spec = NOTIFICATION_CHANNELS[id];
      expect(spec.id).toBe(id);
      expect(spec.parse(spec.defaults)).toEqual({ ok: true, config: spec.defaults });
      expect(spec.isConfigured(spec.defaults as never)).toBe(false);
      // Literal keys with no underscore, so check-locales.mjs finds them.
      for (const key of [
        spec.titleKey,
        spec.descriptionKey,
        spec.unauthorizedKey,
        ...(spec.destinationKey ? [spec.destinationKey] : []),
        ...spec.fields.flatMap((field) => [
          field.invalidKey,
          ...(field.labelKey ? [field.labelKey] : []),
        ]),
      ]) {
        expect(key).toMatch(/^[A-Za-z0-9]+$/);
      }
    }
  });

  it("knows only registered ids, not inherited properties", () => {
    expect(isNotificationChannelId("discord")).toBe(true);
    for (const value of ["slack", "toString", "__proto__", "constructor", 1, undefined]) {
      expect(isNotificationChannelId(value)).toBe(false);
    }
  });

  it("parse Discord strictly and canonically, never quoting the value", () => {
    const spec = NOTIFICATION_CHANNELS.discord;
    expect(
      spec.parse({ webhookUrl: ` https://ptb.discord.com/api/v10/webhooks/${ID}/${TOKEN}` }),
    ).toEqual({ ok: true, config: { webhookUrl: CANONICAL } });
    expect(spec.parse({ webhookUrl: "   " })).toEqual({ ok: true, config: { webhookUrl: "" } });
    expect(spec.parse({})).toEqual({ ok: true, config: { webhookUrl: "" } });
    const bad = spec.parse({
      webhookUrl: `https://evil.example/api/webhooks/${ID}/${TOKEN}`,
      extra: 1,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues.map((issue) => issue.field)).toEqual(["extra", "webhookUrl"]);
      expect(JSON.stringify(bad.issues)).not.toContain(TOKEN);
    }
    expect(spec.parse("nope").ok).toBe(false);
    expect(spec.parse({ webhookUrl: 42 })).toEqual({
      ok: false,
      issues: [{ field: "webhookUrl", message: "must be a string" }],
    });
  });
});

describe("notification settings block", () => {
  it("parses strictly, naming unknown channels and fields by path", () => {
    expect(parseNotificationSettings(undefined)).toEqual({
      ok: true,
      settings: DEFAULT_NOTIFICATION_SETTINGS,
    });
    expect(parseNotificationSettings({ discord: { webhookUrl: CANONICAL } })).toEqual({
      ok: true,
      settings: { ...DEFAULT_NOTIFICATION_SETTINGS, discord: { webhookUrl: CANONICAL } },
    });
    const result = parseNotificationSettings({
      discord: { webhookUrl: "https://example.com/hook", colour: "red" },
      slack: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.path).sort()).toEqual([
        "discord.colour",
        "discord.webhookUrl",
        "slack",
      ]);
    }
    expect(parseNotificationSettings([])).toEqual({
      ok: false,
      issues: [{ path: "", message: "must be a JSON object" }],
    });
    expect(parseNotificationSettings({ discord: "x" })).toMatchObject({
      ok: false,
      issues: [{ path: "discord" }],
    });
  });

  it("normalizes leniently: what does not parse falls back, the rest is kept", () => {
    expect(normalizeNotificationSettings(undefined)).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(normalizeNotificationSettings("x")).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(
      normalizeNotificationSettings({
        discord: { webhookUrl: `${CANONICAL}?x=1`, unknown: true },
        slack: { token: "t" },
      }),
    ).toEqual({ ...DEFAULT_NOTIFICATION_SETTINGS, discord: { webhookUrl: CANONICAL } });
    expect(
      normalizeNotificationSettings({ discord: { webhookUrl: "https://example.com/hook" } }),
    ).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    // The result is a copy: changing it leaves the defaults alone.
    const normalized = normalizeNotificationSettings(undefined);
    normalized.discord.webhookUrl = CANONICAL;
    expect(DEFAULT_NOTIFICATION_SETTINGS.discord.webhookUrl).toBe("");
  });

  it("overlays a patch per channel, keeping what it does not name and what it does not know", () => {
    const current = { ...DEFAULT_NOTIFICATION_SETTINGS, discord: { webhookUrl: CANONICAL } };
    expect(overlayNotificationSettings(current, undefined)).toBe(current);
    expect(overlayNotificationSettings(current, {})).toEqual(current);
    expect(overlayNotificationSettings(current, { discord: { webhookUrl: "" } })).toEqual(
      DEFAULT_NOTIFICATION_SETTINGS,
    );
    expect(
      overlayNotificationSettings(current, { discord: { extra: 1 }, slack: { token: "t" } }),
    ).toEqual({
      ...current,
      discord: { webhookUrl: CANONICAL, extra: 1 },
      slack: { token: "t" },
    });
    // A patch of the wrong shape is kept as sent, for validation to reject.
    expect(overlayNotificationSettings(current, { discord: "x" })).toEqual({
      ...current,
      discord: "x",
    });
    expect(overlayNotificationSettings(current, "x")).toBe("x");
  });

  it("lists every secret that is set", () => {
    expect(notificationSecrets(DEFAULT_NOTIFICATION_SETTINGS)).toEqual([]);
    expect(
      notificationSecrets({ ...DEFAULT_NOTIFICATION_SETTINGS, discord: { webhookUrl: CANONICAL } }),
    ).toEqual([CANONICAL]);
  });
});
