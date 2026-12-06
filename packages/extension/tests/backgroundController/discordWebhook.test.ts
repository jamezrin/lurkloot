import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_CAPABILITIES } from "@lurkloot/core/controller";
import {
  createDiscordWebhook,
  DISCORD_QUEUE_LIMIT,
  DISCORD_REQUEST_LIMIT,
} from "@lurkloot/core/background/discordWebhook";
import type { EngineNotification } from "@lurkloot/core/discordWebhook";
import type { ExtensionSettings } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS, mergeEngineSettings } from "@lurkloot/shared/settings";
import { allDiagnostics, campaign, farming, harness } from "../helpers/backgroundController";

// Discord webhook delivery (#1214): the controller sends the same alerts as the
// OS notification to the webhook in settings, on a host that passes the port,
// without ever holding a lock or a tick for it; and the owner module bounds
// what a webhook that keeps failing can cost.

const ID = "123456789012345678";
const TOKEN = "AbC_def-123456789012345678901234567890";
const WEBHOOK = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;
const OTHER_WEBHOOK = `https://discord.com/api/webhooks/${ID}/other-token-1234567890`;

const discord = (webhookUrl: string) => ({ discord: { webhookUrl } });

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const reply = (status: number, headers?: Record<string, string>) => () =>
  Promise.resolve(new Response(null, { status, headers }));

// Each posted message as "### title\nmessage", the way the OS notification
// reads: the platform taken off the heading and Discord's escapes undone.
function postedHeadings(fetch: { mock: { calls: Array<[string, RequestInit]> } }): string[] {
  return fetch.mock.calls.map(([, init]) => {
    const body = JSON.parse(init.body as string);
    const container = body.components[0];
    const first = container.components[0];
    const [heading, message] = (first.type === 9 ? first.components : container.components)
      .slice(0, 2)
      .map(({ content }: { content: string }) => content.replace(/\\([!-/:-@[-`{-~])/g, "$1"));
    return `${heading.replace(/^### (?:Twitch|Kick) /, "### ")}\n${message}`;
  });
}

function withWebhook(settings: Partial<ExtensionSettings> = {}): ExtensionSettings {
  return farming({ ...DEFAULT_SETTINGS, notifications: discord(WEBHOOK), ...settings });
}

describe("Discord webhook alerts through the controller", () => {
  it("sends each OS notification to Discord too, with the same text", async () => {
    const env = harness(withWebhook({ notifyRewardEarned: true }), {
      webhookFetch: reply(200),
    });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);
    env.kick.claimChallenges = vi.fn(async () => [
      { id: "daily", rarity: "mythic", recurrence: "daily" },
    ]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();

    const notified = env.deps.createNotification.mock.calls.map(
      ([notification]) => `### ${notification.title}\n${notification.message}`,
    );
    expect(notified).toEqual(
      expect.arrayContaining([
        "### Reward earned\nReward from twitch campaign",
        "### Challenge reward claimed\nYou won a mythic card from your daily challenge.",
      ]),
    );
    expect(postedHeadings(env.deps.webhookFetch!)).toEqual(notified);
  });

  it("sends the no-drops-left alert", async () => {
    const env = harness(
      withWebhook({
        platform: {
          ...DEFAULT_SETTINGS.platform,
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true },
          kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: false },
        },
      }),
      { webhookFetch: reply(204) },
    );
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimed")]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();

    expect(postedHeadings(env.deps.webhookFetch!)).toContain(
      "### No drops left\nTwitch has no eligible drops to farm.",
    );
    expect(env.deps.webhookFetch).toHaveBeenCalledTimes(
      env.deps.createNotification.mock.calls.length,
    );
  });

  it.each([
    [
      "the drop's own image",
      "https://cdn.example/drop.png",
      "https://cdn.example/box.jpg",
      "https://cdn.example/drop.png",
    ],
    [
      "the game's box art when the drop has none",
      undefined,
      "https://cdn.example/box.jpg",
      "https://cdn.example/box.jpg",
    ],
    ["no image when neither has one", undefined, undefined, undefined],
  ])("shows %s, with the game and campaign end", async (_, rewardImage, boxArt, shown) => {
    const env = harness(withWebhook({ autoClaim: false }), { webhookFetch: reply(200) });
    const claimable = campaign("twitch", "claimable");
    env.state.campaigns.twitch = [
      {
        ...claimable,
        gameName: "Some Game",
        endsAt: "2099-01-01T00:00:00.000Z",
        ...(boxArt ? { gameImageUrl: boxArt } : {}),
        rewards: claimable.rewards.map((reward) => ({
          ...reward,
          ...(rewardImage ? { imageUrl: rewardImage } : {}),
        })),
      },
    ];

    await env.controller.handleMessage({
      type: "claimReward",
      platform: "twitch",
      campaignId: "twitch-campaign",
      rewardId: "reward",
    });
    await env.controller.settleBackgroundWork();

    const [[, init]] = vi.mocked(env.deps.webhookFetch!).mock.calls;
    const [container] = JSON.parse(init.body as string).components;
    const section = container.components[0];
    if (shown) {
      expect(section.accessory).toEqual({
        type: 11,
        media: { url: shown },
        description: `${claimable.rewards[0]!.name} · Some Game`,
      });
    } else {
      expect(section.type).toBe(10);
    }
    const contents = JSON.stringify(container);
    expect(contents).toContain(
      `-# Some Game · Ends <t:${Date.parse("2099-01-01T00:00:00.000Z") / 1000}:R>`,
    );
  });

  it("sends a reward claimed by hand", async () => {
    const env = harness(withWebhook({ autoClaim: false }), { webhookFetch: reply(200) });
    env.state.campaigns.twitch = [campaign("twitch", "claimable")];

    await env.controller.handleMessage({
      type: "claimReward",
      platform: "twitch",
      campaignId: "twitch-campaign",
      rewardId: "reward",
    });
    await env.controller.settleBackgroundWork();

    expect(postedHeadings(env.deps.webhookFetch!)).toEqual([
      "### Reward claimed\nReward from twitch campaign",
    ]);
  });

  it("sends nothing the notification toggles turned off", async () => {
    const env = harness(
      withWebhook({ notifyRewardEarned: false, notifyNoDropsLeft: false, autoClaim: false }),
      { webhookFetch: reply(200) },
    );
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);
    env.kick.claimChallenges = vi.fn(async () => [
      { id: "d", rarity: "rare", recurrence: "daily" },
    ]);

    await env.controller.tick();
    await env.controller.handleMessage({
      type: "claimReward",
      platform: "twitch",
      campaignId: "twitch-campaign",
      rewardId: "reward",
    });
    await env.controller.settleBackgroundWork();

    expect(env.deps.webhookFetch).not.toHaveBeenCalled();
  });

  it("sends nothing without a webhook URL", async () => {
    const env = harness(withWebhook({ notifications: discord("") }), { webhookFetch: reply(200) });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();

    expect(env.deps.createNotification).toHaveBeenCalled();
    expect(env.deps.webhookFetch).not.toHaveBeenCalled();
    await expect(env.controller.handleMessage({ type: "testDiscordWebhook" })).resolves.toEqual({
      ok: false,
      reason: "not_configured",
    });
  });

  it("on a host without the capability, warns once that the setting does nothing", async () => {
    const env = harness(withWebhook());
    expect(env.rawController.capabilities.discordWebhook).toBe(false);

    await env.controller.tick();
    await env.controller.tick();

    const warnings = allDiagnostics(env).filter((event) =>
      event.message.includes("cannot send Discord notifications"),
    );
    expect(warnings).toHaveLength(1);
    await expect(env.controller.handleMessage({ type: "testDiscordWebhook" })).resolves.toEqual({
      ok: false,
      reason: "not_configured",
    });
  });

  it("never holds a tick or a settings save for a request that does not answer", async () => {
    let requestSignal: AbortSignal | undefined;
    const env = harness(withWebhook(), {
      webhookFetch: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      },
    });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);

    await env.rawController.tick();
    await vi.waitFor(() => expect(env.deps.webhookFetch).toHaveBeenCalledOnce());
    await env.rawController.handleMessage({
      type: "saveSettings",
      settingsPatch: { pollIntervalMinutes: 5 },
    });
    await env.rawController.tick();

    expect(env.settings.pollIntervalMinutes).toBe(5);
    await env.rawController.shutdown();
    expect(requestSignal?.aborted).toBe(true);
    await env.rawController.settleBackgroundWork();
  });

  it("answers the Send test, latches a deleted webhook and clears it on a test that succeeds", async () => {
    const fetch = vi.fn<Fetch>(reply(404));
    const env = harness(withWebhook(), { webhookFetch: fetch });

    await expect(env.controller.handleMessage({ type: "testDiscordWebhook" })).resolves.toEqual({
      ok: false,
      reason: "forbidden",
      status: 404,
    });
    expect(postedHeadings(env.deps.webhookFetch!)).toEqual([
      "### Lurkloot test message\nReward and no-drops alerts will be posted here.",
    ]);

    // Latched: an alert sends nothing.
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);
    await env.controller.tick();
    await env.controller.settleBackgroundWork();
    expect(env.deps.webhookFetch).toHaveBeenCalledOnce();

    fetch.mockImplementation(reply(200));
    await expect(env.controller.handleMessage({ type: "testDiscordWebhook" })).resolves.toEqual({
      ok: true,
    });
    expect(env.deps.webhookFetch).toHaveBeenCalledTimes(2);
    const notifiedBefore = env.deps.createNotification.mock.calls.length;
    env.state.campaigns.kick = [campaign("kick", "in_progress")];
    vi.mocked(env.kick.refreshCampaigns).mockResolvedValue([campaign("kick", "claimable")]);
    await env.controller.tick();
    await env.controller.settleBackgroundWork();
    const after = postedHeadings(env.deps.webhookFetch!).slice(2);
    expect(after).toContain("### Reward earned\nReward from kick campaign");
    expect(after).toEqual(
      env.deps.createNotification.mock.calls
        .slice(notifiedBefore)
        .map(([notification]) => `### ${notification.title}\n${notification.message}`),
    );
  });

  it("keeps the webhook out of every event it reports", async () => {
    const fetch = vi.fn<Fetch>(async () => {
      throw new TypeError(`request to ${WEBHOOK}?wait=true failed`);
    });
    const env = harness(withWebhook(), { webhookFetch: fetch, wait: async () => undefined });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();
    await env.controller.handleMessage({ type: "testDiscordWebhook" });
    fetch.mockImplementation(reply(404));
    await env.controller.handleMessage({ type: "testDiscordWebhook" });

    const reported = JSON.stringify(env.reportEvents.mock.calls);
    expect(reported).toContain("Discord webhook delivery failed after 2 attempts (network error)");
    expect(reported).not.toContain(TOKEN);
    expect(reported).not.toContain(ID);
    expect(reported).not.toContain("/webhooks/");
  });
});

// The owner module alone, with the clock in the test's hands: `wait` moves it.
function owner(fetchImpl: Fetch, url = WEBHOOK) {
  const diagnostics: Array<[string, string]> = [];
  const work: Promise<unknown>[] = [];
  const lifecycleSlice = { controllerShutdown: false, observersOpen: true };
  const fetch = vi.fn<Fetch>(fetchImpl);
  let settings = mergeEngineSettings({ notifications: discord(url) });
  const api = createDiscordWebhook(
    {
      capabilities: { ...CLI_CAPABILITIES, discordWebhook: true },
      webhook: { fetch },
      storage: { loadSettings: async () => settings },
      testing: {
        wait: async (ms: number) => {
          vi.setSystemTime(Date.now() + ms);
        },
      },
    } as never,
    { lifecycleSlice } as never,
    {
      diagnosticEvent: (level: string, message: string) => diagnostics.push([level, message]),
      trackBackgroundWork: (run: Promise<unknown>) => work.push(run),
      tr: async (key: string) => key,
    } as never,
  );
  let sequence = 0;
  const alert = (key: string | undefined = `alert-${sequence}`): EngineNotification => {
    sequence += 1;
    return { kind: "reward_earned", title: "Reward earned", message: `m${sequence}`, key };
  };
  return {
    ...api,
    fetch,
    diagnostics,
    warnings: () => diagnostics.filter(([level]) => level === "warn").map(([, text]) => text),
    setUrl(next: string) {
      settings = mergeEngineSettings({ notifications: discord(next) });
    },
    queue(notification = alert()) {
      api.queueDiscordNotification(settings, notification);
    },
    async send(notification = alert()) {
      api.queueDiscordNotification(settings, notification);
      api.flushDiscordNotifications();
      while (work.length > 0) await work.shift();
    },
    async flush() {
      api.flushDiscordNotifications();
      while (work.length > 0) await work.shift();
    },
    alert,
  };
}

const MINUTE = 60_000;

describe("Discord webhook delivery bounds", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-06T00:00:00Z");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops requesting a deleted webhook after one request, until its URL changes", async () => {
    const hook = owner(reply(404));
    for (let minute = 0; minute < 240; minute += 1) {
      vi.setSystemTime(Date.parse("2026-12-06T00:00:00Z") + minute * MINUTE);
      await hook.send();
    }
    expect(hook.fetch).toHaveBeenCalledOnce();
    expect(hook.warnings()).toEqual([
      "Discord webhook rejected the notification and will not be used until its URL changes or a test message succeeds (status=404)",
    ]);

    hook.fetch.mockImplementation(reply(200));
    hook.setUrl(OTHER_WEBHOOK);
    await hook.send();
    expect(hook.fetch).toHaveBeenCalledTimes(2);
    hook.setUrl(WEBHOOK);
    await hook.send();
    expect(hook.fetch).toHaveBeenCalledTimes(2);
    await expect(hook.sendDiscordWebhookTest()).resolves.toEqual({ ok: true });
    await hook.send();
    expect(hook.fetch).toHaveBeenCalledTimes(4);
  });

  it("retries once after a short rate limit", async () => {
    const hook = owner(reply(200));
    hook.fetch.mockImplementationOnce(reply(429, { "retry-after": "1" }));
    await hook.send();
    expect(hook.fetch).toHaveBeenCalledTimes(2);
    expect(hook.diagnostics.at(-1)).toEqual([
      "debug",
      "Discord webhook delivered a notification (status=200, attempt=2)",
    ]);
  });

  it("pauses for a long rate limit and drops what arrives meanwhile", async () => {
    const hook = owner(reply(429, { "retry-after": "7200" }));
    const start = Date.now();
    for (let minute = 0; minute < 180; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send();
    }
    // Clamped to an hour: one request at the start of each hour.
    expect(hook.fetch).toHaveBeenCalledTimes(3);
    expect(hook.warnings()).toContain(
      "Discord webhook is rate limited; notifications are paused for 3600s",
    );
    expect(hook.warnings()).toContain("Discord webhook dropped 1 notification (paused)");
  });

  it("backs off further with each outage in a row", async () => {
    const hook = owner(reply(503));
    const start = Date.now();
    for (let minute = 0; minute < 240; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send();
    }
    expect(hook.fetch.mock.calls.length).toBeLessThanOrEqual(20);
    expect(hook.warnings()[0]).toBe(
      "Discord webhook delivery failed after 2 attempts (status=503); notifications are paused for 60s",
    );
    expect(hook.warnings()).toContain(
      "Discord webhook delivery failed after 2 attempts (status=503); notifications are paused for 3600s",
    );

    // A delivered message resets the back-off.
    hook.fetch.mockImplementation(reply(200));
    vi.setSystemTime(start + 10 * 60 * MINUTE);
    await hook.send();
    hook.fetch.mockImplementation(reply(503));
    await hook.send();
    expect(hook.warnings().at(-1)).toContain("paused for 60s");
  });

  it("sends an alert a rolled-back tick re-emits every tick only once", async () => {
    const hook = owner(reply(200));
    const start = Date.now();
    for (let minute = 0; minute < 60; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send(hook.alert("earned:twitch:campaign:reward"));
    }
    expect(hook.fetch).toHaveBeenCalledOnce();

    // Once it has not come back for the whole window, it is new again.
    vi.setSystemTime(start + 59 * MINUTE + 10 * MINUTE + 1);
    await hook.send(hook.alert("earned:twitch:campaign:reward"));
    expect(hook.fetch).toHaveBeenCalledTimes(2);
  });

  it("queues at most ten alerts at once", async () => {
    const hook = owner(reply(200));
    for (let index = 0; index < 200; index += 1) hook.queue();
    await hook.flush();
    expect(hook.fetch).toHaveBeenCalledTimes(DISCORD_QUEUE_LIMIT);
    expect(hook.warnings()).toEqual(["Discord webhook dropped 190 notifications (queue full)"]);
  });

  it("sends at most thirty requests in ten minutes", async () => {
    const hook = owner(reply(200));
    const start = Date.now();
    for (let second = 0; second < 600; second += 5) {
      vi.setSystemTime(start + second * 1000);
      await hook.send();
    }
    expect(hook.fetch).toHaveBeenCalledTimes(DISCORD_REQUEST_LIMIT);
    expect(hook.warnings().every((text) => text.endsWith("(request limit)"))).toBe(true);
  });

  it.each([
    [reply(200), { ok: true }],
    [reply(204), { ok: true }],
    [reply(401), { ok: false, reason: "forbidden", status: 401 }],
    [reply(404), { ok: false, reason: "forbidden", status: 404 }],
    [
      reply(429, { "retry-after": "7" }),
      { ok: false, reason: "rate_limited", status: 429, retryAfterSeconds: 7 },
    ],
    [reply(400), { ok: false, reason: "rejected", status: 400 }],
    [reply(502), { ok: false, reason: "unavailable", status: 502 }],
    [() => Promise.reject(new TypeError("fetch failed")), { ok: false, reason: "network" }],
  ])("maps a test message's answer (%#)", async (fetchImpl, result) => {
    const hook = owner(fetchImpl as Fetch);
    await expect(hook.sendDiscordWebhookTest()).resolves.toEqual(result);
    expect(hook.fetch).toHaveBeenCalledOnce();
  });

  it("aborts a request in flight and drops the queue on shutdown", async () => {
    let signal: AbortSignal | undefined;
    const hook = owner((_url, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) =>
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
      );
    });
    hook.queue();
    hook.queue();
    const flushed = hook.flush();
    await Promise.resolve();
    hook.abortDiscordDeliveries("Controller shutdown");
    await flushed;
    expect(signal?.aborted).toBe(true);
    expect(hook.fetch).toHaveBeenCalledOnce();
    expect(hook.warnings()).toEqual([]);
  });
});
