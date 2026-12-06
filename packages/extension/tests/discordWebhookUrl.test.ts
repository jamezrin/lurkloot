import { describe, expect, it } from "vitest";
import { redactDiagnosticText } from "@lurkloot/shared/diagnostics";
import {
  DISCORD_WEBHOOK_URL_MAX_LENGTH,
  normalizeDiscordWebhookUrl,
  parseDiscordWebhookUrl,
} from "@lurkloot/shared/discordWebhook";
import { DEFAULT_SETTINGS, mergeEngineSettings, mergeSettings } from "@lurkloot/shared/settings";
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

describe("discordWebhookUrl setting", () => {
  it("is off by default", () => {
    expect(DEFAULT_SETTINGS.discordWebhookUrl).toBe("");
    expect(mergeEngineSettings(undefined).discordWebhookUrl).toBe("");
  });

  it("is normalized to the canonical form, or off when invalid", () => {
    expect(
      normalizeDiscordWebhookUrl(` https://ptb.discord.com/api/v10/webhooks/${ID}/${TOKEN}`),
    ).toBe(CANONICAL);
    expect(mergeSettings({ discordWebhookUrl: `${CANONICAL}?x=1` }).discordWebhookUrl).toBe(
      CANONICAL,
    );
    expect(mergeSettings({ discordWebhookUrl: "https://example.com/hook" }).discordWebhookUrl).toBe(
      "",
    );
    expect(mergeSettings({ discordWebhookUrl: 42 } as never).discordWebhookUrl).toBe("");
  });

  it("is never exported", () => {
    const payload = buildSettingsExportPayload(mergeSettings({ discordWebhookUrl: CANONICAL }));
    expect(payload.settings).not.toHaveProperty("discordWebhookUrl");
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(ID);
  });

  it("is ignored on import, so applying the import keeps the local webhook", () => {
    const payload = buildSettingsExportPayload(DEFAULT_SETTINGS);
    const file = {
      ...payload,
      settings: { ...payload.settings, discordWebhookUrl: CANONICAL },
    };
    const { settings } = parseSettingsImportPayload(JSON.parse(JSON.stringify(file)));
    expect(settings).not.toHaveProperty("discordWebhookUrl");
    const local = mergeSettings({ discordWebhookUrl: `${CANONICAL}?thread_id=98765432109876543` });
    expect(mergeSettings({ ...local, ...settings }).discordWebhookUrl).toBe(
      local.discordWebhookUrl,
    );
  });

  it("withoutUnexportedSettings leaves every other setting", () => {
    const settings = mergeSettings({ discordWebhookUrl: CANONICAL, pollIntervalMinutes: 7 });
    const { discordWebhookUrl: _dropped, ...rest } = settings;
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
