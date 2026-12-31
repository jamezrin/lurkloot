import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDiscordWebhookMessage,
  discordAdapter,
  discordWebhookRequestUrl,
  postDiscordWebhook,
} from "@lurkloot/core/notifications/discord";
import type { NotificationFetch } from "@lurkloot/core/notifications/types";
import { DEFAULT_NOTIFICATION_SETTINGS } from "@lurkloot/shared/notificationChannels";

const ID = "123456789012345678";
const TOKEN = "AbC_def-123456789012345678901234567890";
const SAVED = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;
const REQUEST = discordWebhookRequestUrl(SAVED)!;
const BODY = buildDiscordWebhookMessage({ type: "test", title: "Test", message: "Hello" });

function respond(status: number, init: { headers?: Record<string, string>; body?: unknown } = {}) {
  return vi.fn<NotificationFetch>(
    async () =>
      new Response(init.body === undefined ? null : JSON.stringify(init.body), {
        status,
        headers: init.headers,
      }),
  );
}

describe("discordWebhookRequestUrl", () => {
  it("pins the API version and asks Discord to wait and accept components", () => {
    expect(discordWebhookRequestUrl(SAVED)).toBe(
      `https://discord.com/api/v10/webhooks/${ID}/${TOKEN}?wait=true&with_components=true`,
    );
  });

  it("keeps a thread id", () => {
    expect(discordWebhookRequestUrl(`${SAVED}?thread_id=98765432109876543`)).toBe(
      `https://discord.com/api/v10/webhooks/${ID}/${TOKEN}?wait=true&with_components=true&thread_id=98765432109876543`,
    );
  });

  it("refuses anything that is not a webhook URL", () => {
    for (const value of [
      "",
      "https://example.com/api/webhooks/1/2",
      `${SAVED}/slack`,
      `http://discord.com/api/webhooks/${ID}/${TOKEN}`,
    ]) {
      expect(discordWebhookRequestUrl(value)).toBeUndefined();
    }
  });
});

describe("postDiscordWebhook", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("posts JSON with no credentials, no redirects, no referrer and no cache", async () => {
    const fetch = respond(200, { body: { id: "1" } });
    await expect(
      postDiscordWebhook(fetch, REQUEST, BODY, new AbortController().signal),
    ).resolves.toEqual({
      kind: "delivered",
      status: 200,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(REQUEST);
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    expect(JSON.parse(init.body as string)).toEqual(BODY);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    [204, { kind: "delivered", status: 204 }],
    [401, { kind: "unauthorized", status: 401 }],
    [404, { kind: "unauthorized", status: 404 }],
    // A temporary block at Discord's edge, not a dead webhook.
    [403, { kind: "unavailable", status: 403 }],
    [400, { kind: "rejected", status: 400 }],
    [413, { kind: "rejected", status: 413 }],
    // Never followed: the webhook's URL holds its token.
    [302, { kind: "unavailable", status: 302, problem: "redirect" }],
    [500, { kind: "unavailable", status: 500 }],
    [503, { kind: "unavailable", status: 503 }],
  ])("reads status %i", async (status, outcome) => {
    await expect(
      postDiscordWebhook(respond(status), REQUEST, BODY, new AbortController().signal),
    ).resolves.toEqual(outcome);
  });

  it("reads a rate limit's wait from Retry-After, then the body, else a minute", async () => {
    const signal = new AbortController().signal;
    await expect(
      postDiscordWebhook(
        respond(429, { headers: { "retry-after": "2.5" } }),
        REQUEST,
        BODY,
        signal,
      ),
    ).resolves.toEqual({ kind: "rate_limited", status: 429, retryAfterMs: 2500 });
    await expect(
      postDiscordWebhook(respond(429, { body: { retry_after: 0.25 } }), REQUEST, BODY, signal),
    ).resolves.toEqual({ kind: "rate_limited", status: 429, retryAfterMs: 250 });
    await expect(postDiscordWebhook(respond(429), REQUEST, BODY, signal)).resolves.toEqual({
      kind: "rate_limited",
      status: 429,
      retryAfterMs: 60_000,
    });
  });

  it("lets the timeout and an abort end a rate limit whose body never ends", async () => {
    vi.useFakeTimers();
    // A 429 with no Retry-After header, whose body never finishes arriving.
    const stalled = vi.fn<NotificationFetch>(
      async () => new Response(new ReadableStream({ start() {} }), { status: 429 }),
    );
    const timedOut = postDiscordWebhook(stalled, REQUEST, BODY, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(timedOut).resolves.toEqual({ kind: "timeout" });

    const owner = new AbortController();
    const aborted = postDiscordWebhook(stalled, REQUEST, BODY, owner.signal);
    await vi.advanceTimersByTimeAsync(0);
    owner.abort(new Error("Controller shutdown"));
    await expect(aborted).resolves.toEqual({ kind: "aborted" });
  });

  it("releases a rate limit's body once its wait is read", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn<NotificationFetch>(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          status: 429,
          headers: { "retry-after": "3" },
        }),
    );
    await expect(
      postDiscordWebhook(fetch, REQUEST, BODY, new AbortController().signal),
    ).resolves.toEqual({ kind: "rate_limited", status: 429, retryAfterMs: 3000 });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reads a network failure by name only", async () => {
    const fetch = vi.fn<NotificationFetch>(async () => {
      throw new TypeError(`fetch failed for ${SAVED}`);
    });
    await expect(
      postDiscordWebhook(fetch, REQUEST, BODY, new AbortController().signal),
    ).resolves.toEqual({
      kind: "network",
    });
  });

  it("times out a request that does not answer", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<NotificationFetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const outcome = postDiscordWebhook(fetch, REQUEST, BODY, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(outcome).resolves.toEqual({ kind: "timeout" });
  });

  it("reports an abort by its owner as aborted", async () => {
    const owner = new AbortController();
    const fetch = vi.fn<NotificationFetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const outcome = postDiscordWebhook(fetch, REQUEST, BODY, owner.signal);
    owner.abort(new Error("Controller shutdown"));
    await expect(outcome).resolves.toEqual({ kind: "aborted" });
    await expect(postDiscordWebhook(fetch, REQUEST, BODY, owner.signal)).resolves.toEqual({
      kind: "aborted",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("discordAdapter", () => {
  const settings = (webhookUrl: string) => ({
    ...DEFAULT_NOTIFICATION_SETTINGS,
    discord: { webhookUrl },
  });

  it("is not configured without a webhook, and invalid with one that does not parse", () => {
    expect(discordAdapter.configure(DEFAULT_NOTIFICATION_SETTINGS)).toEqual({
      ok: false,
      reason: "not_configured",
    });
    expect(discordAdapter.configure(settings("https://example.com/hook"))).toEqual({
      ok: false,
      reason: "invalid_config",
    });
  });

  it("posts the alert to the saved webhook, identified by its URL", async () => {
    const configured = discordAdapter.configure(settings(SAVED));
    expect(configured.ok).toBe(true);
    if (!configured.ok) return;
    expect(configured.channel.identity).toBe(SAVED);
    const fetch = respond(204);
    await expect(
      configured.channel.notify(
        { type: "test", title: "Test", message: "Hello" },
        { fetch, signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ kind: "delivered", status: 204 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(REQUEST);
    expect(JSON.parse(init.body as string)).toEqual(BODY);
  });
});
