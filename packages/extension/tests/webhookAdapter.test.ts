import { describe, expect, it, vi } from "vitest";
import type {
  EngineNotification,
  NotificationDeliveryOutcome,
  NotificationFetch,
  NotificationType,
} from "@lurkloot/core/notifications/types";
import { buildWebhookBody, webhookAdapter } from "@lurkloot/core/notifications/webhook";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationSettings,
} from "@lurkloot/shared/notificationChannels";

const HOOK = "http://homeassistant.local:8123/api/webhook/s3cret?x=1";
const settings = (url: string): NotificationSettings => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  webhook: { url },
});

const respond = (status: number, body: BodyInit | null = null) =>
  vi.fn<NotificationFetch>(async () => new Response(body, { status }));

async function send(fetch: NotificationFetch, notification: EngineNotification) {
  const configured = webhookAdapter.configure(settings(HOOK));
  if (!configured.ok) throw new Error(configured.reason);
  return configured.channel.notify(notification, { fetch, signal: new AbortController().signal });
}

describe("the webhook's body", () => {
  // People build automations on this. A field may be added; one that is
  // renamed, removed or given another meaning needs a new version, and so does
  // a type's name. The guide documents it (settings/notifications.md).
  it("is version 1, exactly", () => {
    expect(
      buildWebhookBody({
        type: "reward_earned",
        key: "earned:twitch:campaign:reward",
        title: "Reward earned",
        message: "Golden Hat from Some Campaign",
        platform: "twitch",
        accountName: "nightowl",
        gameName: "Some Game",
        rewardName: "Golden Hat",
        imageUrl: "https://static-cdn.jtvnw.net/hat.png",
        ends: { at: "2027-01-12T18:00:00.000Z", label: "Ends $1" },
      }),
    ).toEqual({
      version: 1,
      type: "reward_earned",
      platform: "twitch",
      account: "nightowl",
      title: "Reward earned",
      text: "Golden Hat from Some Campaign",
    });
  });

  it("leaves out a platform and an account it does not know", () => {
    expect(buildWebhookBody({ type: "test", title: "Test", message: "Hello" })).toEqual({
      version: 1,
      type: "test",
      title: "Test",
      text: "Hello",
    });
  });

  it("names every alert as it always has", () => {
    // A type renamed in the engine stops this from compiling.
    const published = [
      "reward_earned",
      "reward_claimed",
      "code_expiring",
      "challenge_reward",
      "no_drops_left",
      "sign_in_needed",
      "farming_stopped",
      "test",
    ] as const satisfies readonly NotificationType[];
    for (const type of published)
      expect(buildWebhookBody({ type, title: "t", message: "m" }).type).toBe(type);
    // A new one goes out under its own name.
    expect(
      buildWebhookBody({ type: "something_new" as never, title: "t", message: "m" }),
    ).toMatchObject({ type: "something_new", title: "t", text: "m" });
  });

  it("clamps what the platforms name", () => {
    const body = buildWebhookBody({
      type: "reward_earned",
      title: "a\n b",
      message: "x".repeat(5000),
      accountName: "y".repeat(5000),
    });
    expect(body.title).toBe("a b");
    expect(body.text).toHaveLength(1000);
    expect(body.account).toHaveLength(100);
  });
});

describe("webhookAdapter", () => {
  it("is configured by its address", () => {
    expect(webhookAdapter.configure(settings(""))).toEqual({
      ok: false,
      reason: "not_configured",
    });
    expect(webhookAdapter.configure(settings("ftp://example.com/"))).toEqual({
      ok: false,
      reason: "invalid_config",
    });
  });

  it("posts the body to the address as saved, with nothing else about the user", async () => {
    const fetch = respond(200);
    const alert = { type: "test", title: "Test", message: "Hello" } as const;
    await expect(send(fetch, alert)).resolves.toEqual({ kind: "delivered", status: 200 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(HOOK);
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual(buildWebhookBody(alert));
  });

  it.each<[number, NotificationDeliveryOutcome]>([
    [204, { kind: "delivered", status: 204 }],
    [401, { kind: "unauthorized", status: 401 }],
    // Gone for good, says the address itself.
    [410, { kind: "unauthorized", status: 410, problem: "destination" }],
    // A flow that is not running yet, or a proxy whose server is restarting:
    // it may be there for the next alert.
    [404, { kind: "unavailable", status: 404, problem: "destination" }],
    [405, { kind: "unavailable", status: 405, problem: "destination" }],
    [403, { kind: "unavailable", status: 403, problem: "access" }],
    [400, { kind: "rejected", status: 400 }],
    [422, { kind: "rejected", status: 422 }],
    [500, { kind: "unavailable", status: 500 }],
    [429, { kind: "rate_limited", status: 429, retryAfterMs: 60_000 }],
  ])("reads status %i", async (status, outcome) => {
    await expect(
      send(respond(status), { type: "test", title: "Test", message: "Hello" }),
    ).resolves.toEqual(outcome);
  });

  it("never reads what the address answers", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    await send(respond(200, body), { type: "test", title: "Test", message: "Hello" });
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
