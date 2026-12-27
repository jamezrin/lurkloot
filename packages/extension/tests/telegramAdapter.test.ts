import { describe, expect, it, vi } from "vitest";
import { buildTelegramMessage, telegramAdapter } from "@lurkloot/core/notifications/telegram";
import type {
  EngineNotification,
  NotificationDeliveryOutcome,
  NotificationFetch,
} from "@lurkloot/core/notifications/types";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationSettings,
} from "@lurkloot/shared/notificationChannels";

const TOKEN = "123456789:AbC_dEf-GhIjKlMnOpQrStUvWxYz0123456";
const settings = (botToken: string, chatId: string): NotificationSettings => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  telegram: { botToken, chatId },
});

const reward: EngineNotification = {
  type: "reward_claimed",
  title: "Reward claimed",
  message: "Golden Hat from Some Campaign",
  platform: "kick",
  accountName: "nightowl",
  gameName: "Some Game",
  imageUrl: "https://files.kick.com/hat.png",
};

const respond = (status: number, body?: unknown) =>
  vi.fn<NotificationFetch>(
    async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );

async function send(fetch: NotificationFetch): Promise<NotificationDeliveryOutcome> {
  const configured = telegramAdapter.configure(settings(TOKEN, "-1001234567890"));
  if (!configured.ok) throw new Error(configured.reason);
  return configured.channel.notify(reward, { fetch, signal: new AbortController().signal });
}

describe("buildTelegramMessage", () => {
  it("is plain text with no link preview", () => {
    expect(buildTelegramMessage("-1001234567890", reward)).toEqual({
      chat_id: "-1001234567890",
      text: "Kick Reward claimed\nGolden Hat from Some Campaign\nnightowl · Some Game",
      link_preview_options: { is_disabled: true },
    });
  });

  // With no parse_mode Telegram reads no markup, but it still finds mentions,
  // which would notify a member of the group.
  it("lets no name format text or mention anyone", () => {
    const { text, ...rest } = buildTelegramMessage("1", {
      ...reward,
      title: "<b>bold</b> *x* [a](https://evil.example)",
      message: "Follow @someone or mail a@b.example",
      gameName: "@game",
    });
    expect(rest).not.toHaveProperty("parse_mode");
    expect(rest).not.toHaveProperty("entities");
    expect(text).toContain("<b>bold</b> *x* [a](https://evil.example)");
    expect(text).not.toMatch(/@\w/);
    expect(text.replaceAll("\u2060", "")).toContain("Follow @someone or mail a@b.example");
  });

  it("stays under Telegram's 4,096 characters", () => {
    const { text } = buildTelegramMessage("1", {
      ...reward,
      title: "🎁".repeat(5000),
      message: "@a".repeat(5000),
      gameName: "🎁".repeat(5000),
    });
    expect(text.length).toBeLessThanOrEqual(4096);
  });
});

describe("telegramAdapter", () => {
  it("needs the token and the chat", () => {
    for (const saved of [settings("", ""), settings(TOKEN, ""), settings("", "1")])
      expect(telegramAdapter.configure(saved)).toEqual({ ok: false, reason: "not_configured" });
    expect(telegramAdapter.configure(settings("nope", "1"))).toEqual({
      ok: false,
      reason: "invalid_config",
    });
  });

  it("posts to Telegram alone, whatever the settings hold", async () => {
    const fetch = respond(200, { ok: true, result: {} });
    await expect(send(fetch)).resolves.toEqual({ kind: "delivered", status: 200 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual(buildTelegramMessage("-1001234567890", reward));
    expect(init.body).not.toContain(TOKEN);
  });

  const refused = (error_code: number, description: string, parameters?: object) => ({
    ok: false,
    error_code,
    description,
    ...(parameters ? { parameters } : {}),
  });
  it.each<[string, number, unknown, NotificationDeliveryOutcome]>([
    ["a revoked token", 401, refused(401, "Unauthorized"), { kind: "unauthorized", status: 401 }],
    [
      "a token Telegram cannot read",
      404,
      refused(404, "Not Found"),
      { kind: "unauthorized", status: 404 },
    ],
    [
      "an unknown chat",
      400,
      refused(400, "Bad Request: chat not found"),
      { kind: "unauthorized", status: 400, problem: "destination" },
    ],
    [
      "a group that became a supergroup",
      400,
      refused(400, "Bad Request: group chat was upgraded to a supergroup chat", {
        migrate_to_chat_id: -100123,
      }),
      { kind: "unauthorized", status: 400, problem: "destination" },
    ],
    [
      "a user who blocked the bot or never wrote to it",
      403,
      refused(403, "Forbidden: bot was blocked by the user"),
      { kind: "unauthorized", status: 403, problem: "destination" },
    ],
    [
      "a message it does not take",
      400,
      refused(400, "Bad Request: message text is empty"),
      { kind: "rejected", status: 400 },
    ],
    // Not Telegram's own answer, so it says nothing about the setup.
    ["a proxy's 403", 403, "<html>", { kind: "unavailable", status: 403 }],
    ["a proxy's 404", 404, "<html>", { kind: "unavailable", status: 404 }],
    ["an outage", 502, "<html>", { kind: "unavailable", status: 502 }],
    [
      "flood control",
      429,
      refused(429, "Too Many Requests: retry after 7", { retry_after: 7 }),
      { kind: "rate_limited", status: 429, retryAfterMs: 7000 },
    ],
  ])("reads %s", async (_, status, body, outcome) => {
    await expect(send(respond(status, body))).resolves.toEqual(outcome);
  });
});
