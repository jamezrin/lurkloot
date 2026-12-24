import { describe, expect, it } from "vitest";
import { redactDiagnosticText } from "@lurkloot/shared/diagnostics";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_CHANNEL_IDS,
  NOTIFICATION_CHANNELS,
  normalizeNotificationSettings,
  notificationSecrets,
  type NotificationSettings,
  storedNotificationSecrets,
  withoutMovedSecrets,
  withoutNotificationSecrets,
} from "@lurkloot/shared/notificationChannels";

// The ntfy, Telegram and JSON webhook channels (#1450): what their settings
// accept, which of them are secrets, and which server a secret belongs to.
// None of these addresses, topics and tokens exist.

const NTFY_TOKEN = "tk_AbCdEfGhIjKlMnOpQrStUvWxYz012";
const BOT_TOKEN = "123456789:AbC_dEf-GhIjKlMnOpQrStUvWxYz0123456";
const { ntfy, telegram, webhook } = NOTIFICATION_CHANNELS;

const issuesOf = (parsed: { ok: boolean; issues?: { field: string; message: string }[] }) =>
  parsed.ok ? undefined : parsed.issues;

describe("ntfy settings", () => {
  it.each([
    ["https://ntfy.sh/my_Topic-1", "https://ntfy.sh/my_Topic-1"],
    ["  https://ntfy.sh/drops/\n", "https://ntfy.sh/drops"],
    ["HTTPS://NTFY.sh:443/drops", "https://ntfy.sh/drops"],
    // The public server has https, so nothing is ever sent to it in the clear.
    ["http://ntfy.sh/drops", "https://ntfy.sh/drops"],
    ["HTTP://NTFY.sh:80/drops", "https://ntfy.sh/drops"],
    ["http://ntfy.sh./drops", "https://ntfy.sh/drops"],
    ["http://192.168.1.20:8090/drops", "http://192.168.1.20:8090/drops"],
    ["http://ntfy.lan/drops", "http://ntfy.lan/drops"],
    ["http://[fd00::20]:8090/drops", "http://[fd00::20]:8090/drops"],
    [`https://ntfy.sh/${"a".repeat(64)}`, `https://ntfy.sh/${"a".repeat(64)}`],
    ["", ""],
    ["   ", ""],
  ])("accepts the topic URL %j", (typed, saved) => {
    const parsed = ntfy.parse({ topicUrl: typed });
    expect(parsed).toEqual({ ok: true, config: { topicUrl: saved, accessToken: "" } });
    // What is saved parses as itself.
    if (parsed.ok) expect(ntfy.parse(parsed.config)).toEqual(parsed);
  });

  it.each([
    "ntfy.sh/drops",
    "drops",
    "ftp://ntfy.sh/drops",
    "https://ntfy.sh",
    "https://ntfy.sh/",
    "https://example.com/ntfy/drops",
    `https://ntfy.sh/${"a".repeat(65)}`,
    "https://ntfy.sh/dr%6Fps",
    "https://ntfy.sh/dröps",
    "https://ntfy.sh/drops?auth=secret",
    "https://ntfy.sh/drops#secret",
    "https://user:secret@ntfy.sh/drops",
    "https://ntfy.sh\\drops",
    "https://ntfy.sh/dr ops",
    "https://ntfy.sh/dr\nops",
    42,
    null,
  ])("refuses the topic URL %j without quoting it", (typed) => {
    const issues = issuesOf(ntfy.parse({ topicUrl: typed }));
    expect(issues).toEqual([{ field: "topicUrl", message: expect.any(String) }]);
    expect(JSON.stringify(issues)).not.toContain("secret");
  });

  it("takes an access token that can go in a header, and nothing else", () => {
    expect(ntfy.parse({ accessToken: ` ${NTFY_TOKEN}\n` })).toEqual({
      ok: true,
      config: { topicUrl: "", accessToken: NTFY_TOKEN },
    });
    for (const bad of [`Bearer ${NTFY_TOKEN}`, "secret", "tk_", `${NTFY_TOKEN}\r\nx: y`, 1]) {
      const issues = issuesOf(ntfy.parse({ accessToken: bad }));
      expect(
        issues?.map(({ field }) => field),
        String(bad),
      ).toEqual(["accessToken"]);
      expect(JSON.stringify(issues)).not.toContain("AbCdEf");
      expect(JSON.stringify(issues)).not.toContain('"secret"');
    }
  });

  it("needs only the topic URL", () => {
    expect(ntfy.isConfigured({ topicUrl: "https://ntfy.sh/drops", accessToken: "" })).toBe(true);
    expect(ntfy.isConfigured({ topicUrl: "", accessToken: NTFY_TOKEN })).toBe(false);
  });
});

describe("Telegram settings", () => {
  it.each([
    ["123456789", "123456789"],
    [" -1001234567890 ", "-1001234567890"],
    [123456789, "123456789"],
    [-1001234567890, "-1001234567890"],
    ["@my_channel", "@my_channel"],
    ["", ""],
  ])("accepts the chat ID %j", (typed, saved) => {
    expect(telegram.parse({ chatId: typed })).toEqual({
      ok: true,
      config: { botToken: "", chatId: saved },
    });
  });

  it.each([
    "my_channel",
    "@a",
    "@1abcd",
    "t.me/my_channel",
    "12 34",
    "1.5",
    1.5,
    "0",
    2 ** 60,
    null,
  ])("refuses the chat ID %j", (typed) => {
    expect(issuesOf(telegram.parse({ chatId: typed }))?.map(({ field }) => field)).toEqual([
      "chatId",
    ]);
  });

  it("takes only a bot token that stays inside its part of the request's path", () => {
    expect(telegram.parse({ botToken: ` ${BOT_TOKEN} ` })).toEqual({
      ok: true,
      config: { botToken: BOT_TOKEN, chatId: "" },
    });
    for (const bad of [
      `bot${BOT_TOKEN}`,
      `${BOT_TOKEN}/../x`,
      `${BOT_TOKEN}?a=b`,
      "123456789:short",
      "123456789",
      42,
    ]) {
      const issues = issuesOf(telegram.parse({ botToken: bad }));
      expect(
        issues?.map(({ field }) => field),
        String(bad),
      ).toEqual(["botToken"]);
      expect(JSON.stringify(issues)).not.toContain("GhIjKl");
    }
  });

  it("needs both the token and the chat", () => {
    expect(telegram.isConfigured({ botToken: BOT_TOKEN, chatId: "1" })).toBe(true);
    expect(telegram.isConfigured({ botToken: BOT_TOKEN, chatId: "" })).toBe(false);
    expect(telegram.isConfigured({ botToken: "", chatId: "1" })).toBe(false);
  });
});

describe("JSON webhook settings", () => {
  it.each([
    ["http://homeassistant.local:8123/api/webhook/abc", undefined],
    ["https://n8n.example/webhook/a?key=1&b=%20", undefined],
    ["HTTPS://Example.COM:443/Hook", "https://example.com/Hook"],
    ["http://127.0.0.1:1880/drops", undefined],
    ["https://example.com", "https://example.com/"],
    ["https://bücher.example/hook", "https://xn--bcher-kva.example/hook"],
    ["", undefined],
  ])("accepts %j", (typed, saved = typed) => {
    const parsed = webhook.parse({ url: typed });
    expect(parsed).toEqual({ ok: true, config: { url: saved } });
    if (parsed.ok) expect(webhook.parse(parsed.config)).toEqual(parsed);
  });

  it.each([
    "example.com/hook",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https:/example.com",
    "https:///example.com",
    "https://user:secret@example.com/hook",
    "https://secret@example.com/hook",
    "https://example.com/hook#secret",
    "https://example.com/ho ok",
    "https://example.com\\hook",
    "https://exa mple.com/",
    "https://example.com:99999/",
    `https://example.com/${"a".repeat(3000)}`,
    // Short enough as typed, too long once the parser has encoded it.
    `https://example.com/${"é".repeat(1000)}`,
    42,
  ])("refuses %j without quoting it", (typed) => {
    const issues = issuesOf(webhook.parse({ url: typed }));
    expect(issues).toEqual([{ field: "url", message: expect.any(String) }]);
    expect(JSON.stringify(issues)).not.toContain("secret");
  });
});

describe("which values are secret", () => {
  const settings: NotificationSettings = {
    ...DEFAULT_NOTIFICATION_SETTINGS,
    ntfy: { topicUrl: "https://ntfy.sh/drops", accessToken: NTFY_TOKEN },
    telegram: { botToken: BOT_TOKEN, chatId: "123456789" },
    webhook: { url: "https://example.com/hook/abc" },
  };

  // A topic name works as a password on a public server, and a webhook's
  // address often holds a token. A chat ID opens nothing without the bot token.
  it("counts all but the Telegram chat ID", () => {
    expect(notificationSecrets(settings).sort()).toEqual(
      ["https://ntfy.sh/drops", NTFY_TOKEN, BOT_TOKEN, "https://example.com/hook/abc"].sort(),
    );
    expect(storedNotificationSecrets(settings)).toEqual({
      ntfy: ["topicUrl", "accessToken"],
      telegram: ["botToken"],
      webhook: ["url"],
    });
    expect(withoutNotificationSecrets(settings)).toEqual({
      ...DEFAULT_NOTIFICATION_SETTINGS,
      telegram: { botToken: "", chatId: "123456789" },
    });
  });

  it("redacts the ones with a known shape from any diagnostic", () => {
    for (const text of [
      `POST https://api.telegram.org/bot${BOT_TOKEN}/sendMessage failed`,
      `token ${BOT_TOKEN} refused`,
      `sent with ${NTFY_TOKEN}`,
      "could not post to https://ntfy.sh/drops",
      "could not post to ntfy.sh/drops",
    ])
      expect(redactDiagnosticText(text), text).toBe("[redacted]");
    for (const text of [
      "ntfy delivered a notification (status=200, attempt=1)",
      "Telegram test message failed (status=400)",
      // Ids with digits, a colon and a UUID are not bot tokens.
      "earned 1234567:0b1e2d3c-4f5a-4678-9abc-def012345678",
    ])
      expect(redactDiagnosticText(text), text).toBe(text);
  });

  it("falls back per field when a stored value does not parse", () => {
    expect(
      normalizeNotificationSettings({
        ntfy: { topicUrl: "nope", accessToken: NTFY_TOKEN },
        telegram: { botToken: BOT_TOKEN, chatId: "nope" },
      }),
    ).toEqual({
      ...DEFAULT_NOTIFICATION_SETTINGS,
      ntfy: { topicUrl: "", accessToken: NTFY_TOKEN },
      telegram: { botToken: BOT_TOKEN, chatId: "" },
    });
  });
});

describe("a saved secret and the server it belongs to", () => {
  const saved = (topicUrl: string, accessToken = NTFY_TOKEN): NotificationSettings => ({
    ...DEFAULT_NOTIFICATION_SETTINGS,
    ntfy: { topicUrl, accessToken },
  });
  const patched = (from: string, ntfyPatch: Record<string, unknown>) =>
    withoutMovedSecrets(saved(from), { ntfy: ntfyPatch }).ntfy;

  it.each([
    ["another host", "https://ntfy.sh/drops", "https://ntfy.example/drops"],
    ["a host that only starts the same", "https://ntfy.sh/drops", "https://ntfy.sh.evil.example/d"],
    ["another port", "http://nas.lan:80/drops", "http://nas.lan:8090/drops"],
    ["the same host without encryption", "https://ntfy.example/drops", "http://ntfy.example/drops"],
    ["no address", "https://ntfy.sh/drops", ""],
    ["a first address", "", "https://ntfy.sh/drops"],
  ])("drops the token when the address moves to %s", (_, from, to) => {
    expect(patched(from, { topicUrl: to })).toEqual({ topicUrl: to, accessToken: "" });
  });

  it.each([
    ["another topic there", "https://ntfy.sh/other"],
    ["the same address written differently", " HTTPS://NTFY.SH:443/drops/ "],
    ["the public server without encryption, which is read with it", "http://ntfy.sh/drops"],
  ])("keeps the token for %s", (_, to) => {
    expect(patched("https://ntfy.sh/drops", { topicUrl: to })).toEqual({ topicUrl: to });
  });

  it("keeps a token the same change sets, and leaves other changes alone", () => {
    const both = {
      topicUrl: "https://ntfy.example/drops",
      accessToken: "tk_AnotherToken0123456789",
    };
    expect(patched("https://ntfy.sh/drops", both)).toEqual(both);
    expect(patched("https://ntfy.sh/drops", { accessToken: "" })).toEqual({ accessToken: "" });
    const patch = { discord: { webhookUrl: "" }, telegram: { chatId: "@somewhere" } };
    expect(withoutMovedSecrets(saved("https://ntfy.sh/drops"), patch)).toBe(patch);
  });

  it("leaves a change that does not parse for validation to reject", () => {
    for (const patch of [{ ntfy: { topicUrl: "nope" } }, { ntfy: "x" }, { slack: {} }, "x", null])
      expect(withoutMovedSecrets(saved("https://ntfy.sh/drops"), patch as never)).toBe(patch);
  });

  // A channel added later that ties a secret to an address, or takes an
  // address and a secret, has to say so here.
  it("names the address of every secret that needs one", () => {
    const tied = NOTIFICATION_CHANNEL_IDS.flatMap((id) =>
      NOTIFICATION_CHANNELS[id].fields.flatMap((field) =>
        field.sentTo ? [`${id}.${field.key} -> ${field.sentTo}`] : [],
      ),
    );
    expect(tied).toEqual(["ntfy.accessToken -> topicUrl"]);
    for (const id of NOTIFICATION_CHANNEL_IDS) {
      const spec = NOTIFICATION_CHANNELS[id];
      const keys = spec.fields.map(({ key }) => key);
      for (const { sentTo } of spec.fields) {
        if (!sentTo) continue;
        expect(keys).toContain(sentTo);
        expect(spec.destination, id).toBeTypeOf("function");
      }
    }
  });
});
