import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDiscordWebhookMessage,
  discordWebhookRequestUrl,
  postDiscordWebhook,
  type WebhookFetch,
} from "@lurkloot/core/discordWebhook";

const ID = "123456789012345678";
const TOKEN = "AbC_def-123456789012345678901234567890";
const SAVED = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;
const BODY = buildDiscordWebhookMessage({ kind: "test", title: "Test", message: "Hello" }, 0);

function respond(status: number, init: { headers?: Record<string, string>; body?: unknown } = {}) {
  return vi.fn<WebhookFetch>(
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
      postDiscordWebhook(fetch, SAVED, BODY, new AbortController().signal),
    ).resolves.toEqual({
      kind: "delivered",
      status: 200,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(discordWebhookRequestUrl(SAVED));
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    expect(JSON.parse(init.body as string)).toEqual(BODY);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends nothing for a saved value that does not parse", async () => {
    const fetch = respond(200);
    await expect(
      postDiscordWebhook(fetch, "https://example.com/hook", BODY, new AbortController().signal),
    ).resolves.toEqual({ kind: "invalid_webhook" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [204, { kind: "delivered", status: 204 }],
    [401, { kind: "forbidden", status: 401 }],
    [403, { kind: "forbidden", status: 403 }],
    [404, { kind: "forbidden", status: 404 }],
    [400, { kind: "rejected", status: 400 }],
    [413, { kind: "rejected", status: 413 }],
    [500, { kind: "unavailable", status: 500 }],
    [503, { kind: "unavailable", status: 503 }],
  ])("reads status %i", async (status, outcome) => {
    await expect(
      postDiscordWebhook(respond(status), SAVED, BODY, new AbortController().signal),
    ).resolves.toEqual(outcome);
  });

  it("reads a rate limit's wait from Retry-After, then the body, else a minute", async () => {
    const signal = new AbortController().signal;
    await expect(
      postDiscordWebhook(respond(429, { headers: { "retry-after": "2.5" } }), SAVED, BODY, signal),
    ).resolves.toEqual({ kind: "rate_limited", status: 429, retryAfterMs: 2500 });
    await expect(
      postDiscordWebhook(respond(429, { body: { retry_after: 0.25 } }), SAVED, BODY, signal),
    ).resolves.toEqual({ kind: "rate_limited", status: 429, retryAfterMs: 250 });
    await expect(postDiscordWebhook(respond(429), SAVED, BODY, signal)).resolves.toEqual({
      kind: "rate_limited",
      status: 429,
      retryAfterMs: 60_000,
    });
  });

  it("reads a network failure by name only", async () => {
    const fetch = vi.fn<WebhookFetch>(async () => {
      throw new TypeError(`fetch failed for ${SAVED}`);
    });
    await expect(
      postDiscordWebhook(fetch, SAVED, BODY, new AbortController().signal),
    ).resolves.toEqual({
      kind: "network",
    });
  });

  it("times out a request that does not answer", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<WebhookFetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const outcome = postDiscordWebhook(fetch, SAVED, BODY, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(outcome).resolves.toEqual({ kind: "timeout" });
  });

  it("reports an abort by its owner as aborted", async () => {
    const owner = new AbortController();
    const fetch = vi.fn<WebhookFetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const outcome = postDiscordWebhook(fetch, SAVED, BODY, owner.signal);
    owner.abort(new Error("Controller shutdown"));
    await expect(outcome).resolves.toEqual({ kind: "aborted" });
    await expect(postDiscordWebhook(fetch, SAVED, BODY, owner.signal)).resolves.toEqual({
      kind: "aborted",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
