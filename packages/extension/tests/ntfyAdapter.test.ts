import { describe, expect, it, vi } from "vitest";
import { buildNtfyMessage, ntfyAdapter } from "@lurkloot/core/notifications/ntfy";
import type {
  EngineNotification,
  NotificationDeliveryOutcome,
  NotificationFetch,
} from "@lurkloot/core/notifications/types";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationSettings,
} from "@lurkloot/shared/notificationChannels";

const TOKEN = "tk_AbCdEfGhIjKlMnOpQrStUvWxYz012";
const settings = (topicUrl: string, accessToken = ""): NotificationSettings => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  ntfy: { topicUrl, accessToken },
});

const reward: EngineNotification = {
  type: "reward_earned",
  title: "Reward earned",
  message: "Golden Hat from Some Campaign",
  platform: "twitch",
  accountName: "nightowl",
  gameName: "Some Game",
  rewardName: "Golden Hat",
  imageUrl: "https://static-cdn.jtvnw.net/hat.png",
  ends: { at: "2027-01-12T18:00:00.000Z", label: "Ends $1" },
};

const respond = (status: number, body?: unknown) =>
  vi.fn<NotificationFetch>(
    async () =>
      new Response(
        body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body),
        { status },
      ),
  );

// What the server answers a message it took, as ntfy documents it.
const ACCEPTED = { id: "hwQ2YpKdmg", time: 1, event: "message", topic: "drops" };

async function send(
  fetch: NotificationFetch,
  saved = settings("https://ntfy.example/drops", TOKEN),
): Promise<NotificationDeliveryOutcome> {
  const configured = ntfyAdapter.configure(saved);
  if (!configured.ok) throw new Error(configured.reason);
  return configured.channel.notify(reward, { fetch, signal: new AbortController().signal });
}

describe("buildNtfyMessage", () => {
  it("shows what the alert carries", () => {
    expect(buildNtfyMessage("drops", reward)).toEqual({
      topic: "drops",
      title: "Twitch Reward earned",
      message: "Golden Hat from Some Campaign\nnightowl · Some Game · Ends 2027-01-12 18:00 UTC",
      icon: "https://static-cdn.jtvnw.net/hat.png",
    });
    expect(buildNtfyMessage("drops", { type: "test", title: "Test", message: "Hello" })).toEqual({
      topic: "drops",
      title: "Test",
      message: "Hello",
    });
  });

  it("shows a type of alert it has never heard of by its content", () => {
    expect(
      buildNtfyMessage("drops", {
        ...reward,
        type: "something_new" as never,
        title: "Something new",
        message: "It happened.",
      }),
    ).toMatchObject({
      title: "Twitch Something new",
      message: "It happened.\nnightowl · Some Game · Ends 2027-01-12 18:00 UTC",
    });
  });

  // Longer than 4,096 bytes and ntfy turns the message into an attachment.
  it("stays under ntfy's limits, whatever the names hold", () => {
    const message = buildNtfyMessage("drops", {
      ...reward,
      title: "🎁".repeat(5000),
      message: "🎁".repeat(5000),
      gameName: "🎁".repeat(5000),
      accountName: "🎁".repeat(5000),
    });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    expect(bytes(message.message)).toBeLessThanOrEqual(4096);
    expect(bytes(message.title)).toBeLessThanOrEqual(1024);
    // No half of a character at the cut.
    expect(message.message).not.toMatch(/\p{Cs}/u);
    expect(message.message.endsWith("…")).toBe(true);
  });

  it("leaves out an image that is not a plain https address", () => {
    expect(
      buildNtfyMessage("drops", { ...reward, imageUrl: "http://192.168.1.1/x.png" }),
    ).not.toHaveProperty("icon");
  });
});

describe("ntfyAdapter", () => {
  it("is configured by its topic URL alone", () => {
    expect(ntfyAdapter.configure(settings(""))).toEqual({ ok: false, reason: "not_configured" });
    expect(ntfyAdapter.configure(settings("", TOKEN))).toEqual({
      ok: false,
      reason: "not_configured",
    });
    expect(ntfyAdapter.configure(settings("https://ntfy.sh"))).toEqual({
      ok: false,
      reason: "invalid_config",
    });
    expect(ntfyAdapter.configure(settings("https://ntfy.sh/drops")).ok).toBe(true);
  });

  it("is a new setup once the topic or the token changes", () => {
    const identity = (saved: NotificationSettings) => {
      const configured = ntfyAdapter.configure(saved);
      return configured.ok ? configured.channel.identity : undefined;
    };
    const identities = [
      settings("https://ntfy.sh/drops"),
      settings("https://ntfy.sh/other"),
      settings("https://ntfy.example/drops"),
      settings("https://ntfy.sh/drops", TOKEN),
    ].map(identity);
    expect(new Set(identities).size).toBe(4);
  });

  it("posts to the root of the topic's own server, with the token in a header", async () => {
    const fetch = respond(200, ACCEPTED);
    await expect(send(fetch)).resolves.toEqual({ kind: "delivered", status: 200 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://ntfy.example/");
    expect(init.headers).toEqual({
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
    });
    expect(JSON.parse(init.body as string)).toEqual(buildNtfyMessage("drops", reward));
  });

  it("sends no authorization without a token", async () => {
    const fetch = respond(200, ACCEPTED);
    await send(fetch, settings("http://192.168.1.20:8090/drops"));
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://192.168.1.20:8090/");
    expect(init.headers).toEqual({ "content-type": "application/json" });
  });

  const error = (code: number, http: number) => ({ code, http, error: "x", link: "y" });
  it.each<[string, number, unknown, NotificationDeliveryOutcome]>([
    ["a wrong token", 401, error(40101, 401), { kind: "unauthorized", status: 401 }],
    [
      "a topic the token may not post to",
      403,
      error(40301, 403),
      { kind: "unauthorized", status: 403 },
    ],
    // Something in front of the server, which may let the next one through.
    [
      "a 403 that is not ntfy's",
      403,
      "<html>",
      { kind: "unavailable", status: 403, problem: "access" },
    ],
    [
      "a topic name the server refuses",
      400,
      error(40010, 400),
      { kind: "unauthorized", status: 400, problem: "destination" },
    ],
    ["a message it does not take", 400, error(40021, 400), { kind: "rejected", status: 400 }],
    ["a body that is too large", 413, error(41303, 413), { kind: "rejected", status: 413 }],
    [
      "nothing at this address",
      404,
      "not found",
      { kind: "unavailable", status: 404, problem: "destination" },
    ],
    [
      "a server that takes no POST",
      405,
      undefined,
      { kind: "unavailable", status: 405, problem: "destination" },
    ],
    // Some other web server that answers everything: nothing was sent.
    [
      "a 200 that is not ntfy's",
      200,
      "<html>",
      { kind: "unavailable", status: 200, problem: "destination" },
    ],
    ["a server error", 502, "x", { kind: "unavailable", status: 502 }],
    [
      "a rate limit",
      429,
      error(42901, 429),
      { kind: "rate_limited", status: 429, retryAfterMs: 60_000 },
    ],
  ])("reads %s", async (_, status, body, outcome) => {
    await expect(send(respond(status, body))).resolves.toEqual(outcome);
  });
});
