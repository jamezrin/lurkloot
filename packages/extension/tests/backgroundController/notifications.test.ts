import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_CAPABILITIES } from "@lurkloot/core/controller";
import {
  createNotifications,
  NOTIFICATION_QUEUE_LIMIT,
  NOTIFICATION_REQUEST_LIMIT,
} from "@lurkloot/core/background/notifications";
import type {
  EngineNotification,
  NotificationAdapter,
  NotificationDeliveryOutcome,
  NotificationRelevance,
  NotificationStillWanted,
} from "@lurkloot/core/notifications/types";
import type { EngineSettings, ExtensionSettings } from "@lurkloot/shared/models";
import { DEFAULT_NOTIFICATION_SETTINGS } from "@lurkloot/shared/notificationChannels";
import { DEFAULT_SETTINGS, mergeEngineSettings } from "@lurkloot/shared/settings";
import {
  allDiagnostics,
  campaign,
  deferred,
  farming,
  harness,
} from "../helpers/backgroundController";

// Notification channel delivery (#1214). Through the controller, with the
// Discord adapter: the same alerts as the OS notification reach the webhook in
// settings, on a host that passes the port, without ever holding a lock or a
// tick for it. The owner module alone, with fake adapters: it bounds what a
// channel that keeps failing can cost, the same way for every adapter.

const ID = "123456789012345678";
const TOKEN = "AbC_def-123456789012345678901234567890";
const WEBHOOK = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;
const OTHER_WEBHOOK = `https://discord.com/api/webhooks/${ID}/other-token-1234567890`;

const discord = (webhookUrl: string) => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  discord: { webhookUrl },
});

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

describe("Discord alerts through the controller", () => {
  it("sends each OS notification to Discord too, with the same text", async () => {
    const env = harness(withWebhook({ notifyRewardEarned: true }), {
      notificationFetch: reply(200),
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
    expect(postedHeadings(env.deps.notificationFetch!)).toEqual(notified);
  });

  it("sends each challenge reward, even when two win the same card", async () => {
    const env = harness(withWebhook({ notifyRewardEarned: true }), {
      notificationFetch: reply(200),
    });
    env.kick.claimChallenges = vi.fn(async () => [
      { id: "daily", rarity: "common", recurrence: "daily", cardId: "card-1" },
      { id: "weekly", rarity: "common", recurrence: "weekly", cardId: "card-1" },
    ]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();

    expect(postedHeadings(env.deps.notificationFetch!)).toEqual([
      "### Challenge reward claimed\nYou won a common card from your daily challenge.",
      "### Challenge reward claimed\nYou won a common card from your weekly challenge.",
    ]);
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
      { notificationFetch: reply(204) },
    );
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimed")]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();

    expect(postedHeadings(env.deps.notificationFetch!)).toContain(
      "### No drops left\nTwitch has no eligible drops to farm.",
    );
    expect(env.deps.notificationFetch).toHaveBeenCalledTimes(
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
    const env = harness(withWebhook({ autoClaim: false }), { notificationFetch: reply(200) });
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

    const [[, init]] = vi.mocked(env.deps.notificationFetch!).mock.calls;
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
    const env = harness(withWebhook({ autoClaim: false }), { notificationFetch: reply(200) });
    env.state.campaigns.twitch = [campaign("twitch", "claimable")];

    await env.controller.handleMessage({
      type: "claimReward",
      platform: "twitch",
      campaignId: "twitch-campaign",
      rewardId: "reward",
    });
    await env.controller.settleBackgroundWork();

    expect(postedHeadings(env.deps.notificationFetch!)).toEqual([
      "### Reward claimed\nReward from twitch campaign",
    ]);
  });

  it("sends nothing the notification toggles turned off", async () => {
    const env = harness(
      withWebhook({ notifyRewardEarned: false, notifyNoDropsLeft: false, autoClaim: false }),
      { notificationFetch: reply(200) },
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

    expect(env.deps.notificationFetch).not.toHaveBeenCalled();
  });

  it("sends nothing without a webhook URL", async () => {
    const env = harness(withWebhook({ notifications: discord("") }), {
      notificationFetch: reply(200),
    });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();

    expect(env.deps.createNotification).toHaveBeenCalled();
    expect(env.deps.notificationFetch).not.toHaveBeenCalled();
    await expect(
      env.controller.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
    ).resolves.toEqual({
      ok: false,
      reason: "not_configured",
    });
  });

  it("on a host without the capability, warns once that the setting does nothing", async () => {
    const env = harness(withWebhook());
    expect(env.rawController.capabilities.notificationChannels).toBe(false);

    await env.controller.tick();
    await env.controller.tick();

    const warnings = allDiagnostics(env).filter((event) =>
      event.message.includes("cannot send Discord notifications"),
    );
    expect(warnings).toHaveLength(1);
    await expect(
      env.controller.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
    ).resolves.toEqual({
      ok: false,
      reason: "not_configured",
    });
  });

  it("never holds a tick or a settings save for a request that does not answer", async () => {
    let requestSignal: AbortSignal | undefined;
    const env = harness(withWebhook(), {
      notificationFetch: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      },
    });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);

    await env.rawController.tick();
    await vi.waitFor(() => expect(env.deps.notificationFetch).toHaveBeenCalledOnce());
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
    const env = harness(withWebhook(), { notificationFetch: fetch });

    await expect(
      env.controller.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
    ).resolves.toEqual({
      ok: false,
      reason: "unauthorized",
      status: 404,
    });
    expect(postedHeadings(env.deps.notificationFetch!)).toEqual([
      "### Lurkloot test message\nLurkloot will post its alerts here.",
    ]);

    // Latched: an alert sends nothing.
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);
    await env.controller.tick();
    await env.controller.settleBackgroundWork();
    expect(env.deps.notificationFetch).toHaveBeenCalledOnce();

    fetch.mockImplementation(reply(200));
    await expect(
      env.controller.handleMessage({ type: "testNotificationChannel", channel: "discord" }),
    ).resolves.toEqual({
      ok: true,
    });
    expect(env.deps.notificationFetch).toHaveBeenCalledTimes(2);
    const notifiedBefore = env.deps.createNotification.mock.calls.length;
    env.state.campaigns.kick = [campaign("kick", "in_progress")];
    vi.mocked(env.kick.refreshCampaigns).mockResolvedValue([campaign("kick", "claimable")]);
    await env.controller.tick();
    await env.controller.settleBackgroundWork();
    const after = postedHeadings(env.deps.notificationFetch!).slice(2);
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
    const env = harness(withWebhook(), { notificationFetch: fetch, wait: async () => undefined });
    env.state.campaigns.twitch = [campaign("twitch", "in_progress")];
    vi.mocked(env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch", "claimable")]);

    await env.controller.tick();
    await env.controller.settleBackgroundWork();
    await env.controller.handleMessage({ type: "testNotificationChannel", channel: "discord" });
    fetch.mockImplementation(reply(404));
    await env.controller.handleMessage({ type: "testNotificationChannel", channel: "discord" });

    const reported = JSON.stringify(env.reportEvents.mock.calls);
    expect(reported).toContain("Discord webhook delivery failed after 2 attempts (network error)");
    expect(reported).not.toContain(TOKEN);
    expect(reported).not.toContain(ID);
    expect(reported).not.toContain("/webhooks/");
  });
});

// A fake channel: its identity is the settings' Discord webhook URL, so the
// tests change it the way a user would, and every attempt answers whatever
// `answer` returns.
type Answer = () => Promise<NotificationDeliveryOutcome>;

function fakeAdapter(id: string, answer: Answer) {
  const notify = vi.fn(
    async (_notification: EngineNotification, context: { signal: AbortSignal }) => {
      if (context.signal.aborted) return { kind: "aborted" } as const;
      const outcome = await answer();
      return context.signal.aborted ? ({ kind: "aborted" } as const) : outcome;
    },
  );
  const adapter: NotificationAdapter = {
    id: id as never,
    label: `Fake ${id}`,
    configure: (settings) =>
      settings.discord.webhookUrl
        ? { ok: true, channel: { identity: settings.discord.webhookUrl, notify } }
        : { ok: false, reason: "not_configured" },
  };
  return { adapter, notify };
}

const delivered: Answer = async () => ({ kind: "delivered", status: 200 });
const outcome =
  (value: NotificationDeliveryOutcome): Answer =>
  async () =>
    value;

// The owner module alone, with the clock in the test's hands: `wait` moves it.
function owner(...adapters: NotificationAdapter[]) {
  const diagnostics: Array<[string, string]> = [];
  const work: Promise<unknown>[] = [];
  const lifecycleSlice = { controllerShutdown: false, observersOpen: true };
  const hostNotify = vi.fn(async () => undefined);
  const accountName = vi.fn<() => string | undefined>();
  let settings: EngineSettings = mergeEngineSettings({ notifications: discord(WEBHOOK) });
  const api = createNotifications(
    {
      capabilities: { ...CLI_CAPABILITIES, notificationChannels: true },
      notifications: { fetch: vi.fn(), accountName },
      events: { notify: hostNotify },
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
    adapters,
  );
  let sequence = 0;
  const alert = (key: string | undefined = `alert-${sequence}`): EngineNotification => {
    sequence += 1;
    return { type: "reward_earned", title: "Reward earned", message: `m${sequence}`, key };
  };
  const settle = async () => {
    while (work.length > 0) await work.shift();
  };
  return {
    ...api,
    hostNotify,
    accountName,
    diagnostics,
    work,
    warnings: () => diagnostics.filter(([level]) => level === "warn").map(([, text]) => text),
    setUrl(next: string) {
      settings = mergeEngineSettings({ notifications: discord(next) });
    },
    queue(notification = alert(), stillWanted?: NotificationStillWanted) {
      return api.notify(settings, notification, stillWanted);
    },
    async send(notification = alert()) {
      await api.notify(settings, notification);
      api.flushNotifications();
      await settle();
    },
    async flush() {
      api.flushNotifications();
      await settle();
    },
    alert,
  };
}

const MINUTE = 60_000;

describe("notification delivery owner", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-06T00:00:00Z");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("captures the name before delivery and deduplicates a drop within each engine", async () => {
    const channel = fakeAdapter("shared", delivered);
    const first = owner(channel.adapter);
    const second = owner(channel.adapter);
    first.accountName.mockReturnValue("nightowl");
    second.accountName.mockReturnValue("nightowl_alt");
    const drop = first.alert("same-drop");
    await first.queue(drop);
    await first.queue(drop);
    await second.queue(drop);
    first.accountName.mockReturnValue("renamed");
    await first.flush();
    await second.flush();
    expect(channel.notify.mock.calls.map(([alert]) => alert.accountName)).toEqual([
      "nightowl",
      "nightowl_alt",
    ]);
    expect(drop).not.toHaveProperty("accountName");
    expect(first.hostNotify).toHaveBeenCalledWith({
      title: "Reward earned",
      message: "m1",
      accountName: "nightowl",
    });
  });

  it("uses an alert's own account name only on a host that names none itself", async () => {
    const channel = fakeAdapter("shared", delivered);
    const hook = owner(channel.adapter);
    const alert = { ...hook.alert(), accountName: "earlier-user" };
    hook.accountName.mockReturnValue(undefined);
    await hook.send(alert);
    expect(channel.notify.mock.calls[0]![0].accountName).toBeUndefined();
    expect(hook.hostNotify).toHaveBeenLastCalledWith({ title: "Reward earned", message: "m1" });
  });

  it("shows the OS notification first, then queues for every configured channel", async () => {
    const first = fakeAdapter("first", delivered);
    const second = fakeAdapter("second", delivered);
    const hook = owner(first.adapter, second.adapter);
    await hook.send();
    expect(hook.hostNotify).toHaveBeenCalledWith({ title: "Reward earned", message: "m1" });
    expect(first.notify).toHaveBeenCalledOnce();
    expect(second.notify).toHaveBeenCalledOnce();

    // A test message is a channel's own: the OS notification stays quiet.
    await hook.notify(mergeEngineSettings(undefined), {
      type: "test",
      title: "t",
      message: "m",
    });
    expect(hook.hostNotify).toHaveBeenCalledOnce();
  });

  it("queues nothing for a channel whose setup is not valid", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    hook.setUrl("");
    await hook.send();
    expect(hook.hostNotify).toHaveBeenCalledOnce();
    expect(fake.notify).not.toHaveBeenCalled();
    await expect(hook.testNotificationChannel("fake")).resolves.toEqual({
      ok: false,
      reason: "not_configured",
    });
  });

  it("answers an unknown channel as not configured", async () => {
    const hook = owner(fakeAdapter("fake", delivered).adapter);
    for (const channel of ["slack", "__proto__", 1, undefined]) {
      await expect(hook.testNotificationChannel(channel)).resolves.toEqual({
        ok: false,
        reason: "not_configured",
      });
    }
  });

  it("does not let a slow channel hold up another", async () => {
    const slow = fakeAdapter("slow", () => new Promise<never>(() => undefined));
    const fast = fakeAdapter("fast", delivered);
    const hook = owner(slow.adapter, fast.adapter);
    await hook.queue();
    await hook.queue();
    hook.flushNotifications();
    // The fast channel's drain is the second tracked: it finishes while the
    // slow one is still waiting on its first request.
    await hook.work[1];
    expect(fast.notify).toHaveBeenCalledTimes(2);
    expect(slow.notify).toHaveBeenCalledOnce();
    hook.abortNotificationDeliveries("test over");
  });

  it("stops using a setup the service rejected after one request, until it changes", async () => {
    const fake = fakeAdapter("fake", outcome({ kind: "unauthorized", status: 404 }));
    const hook = owner(fake.adapter);
    for (let minute = 0; minute < 240; minute += 1) {
      vi.setSystemTime(Date.parse("2026-12-06T00:00:00Z") + minute * MINUTE);
      await hook.send();
    }
    expect(fake.notify).toHaveBeenCalledOnce();
    expect(hook.warnings()).toEqual([
      "Fake fake rejected the notification and will not be used until its setup changes or a test message succeeds (status=404)",
    ]);

    fake.notify.mockImplementation(delivered);
    hook.setUrl(OTHER_WEBHOOK);
    await hook.send();
    expect(fake.notify).toHaveBeenCalledTimes(2);
    hook.setUrl(WEBHOOK);
    await hook.send();
    expect(fake.notify).toHaveBeenCalledTimes(2);
    await expect(hook.testNotificationChannel("fake")).resolves.toEqual({ ok: true });
    await hook.send();
    expect(fake.notify).toHaveBeenCalledTimes(4);
  });

  it("retries once after a short rate limit", async () => {
    const fake = fakeAdapter("fake", delivered);
    fake.notify.mockImplementationOnce(async () => ({ kind: "rate_limited", retryAfterMs: 1000 }));
    const hook = owner(fake.adapter);
    await hook.send();
    expect(fake.notify).toHaveBeenCalledTimes(2);
    expect(hook.diagnostics.at(-1)).toEqual([
      "debug",
      "Fake fake delivered a notification (status=200, attempt=2)",
    ]);
  });

  it("pauses for a long rate limit and drops what arrives meanwhile", async () => {
    const fake = fakeAdapter("fake", outcome({ kind: "rate_limited", retryAfterMs: 7_200_000 }));
    const hook = owner(fake.adapter);
    const start = Date.now();
    for (let minute = 0; minute < 180; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send();
    }
    // Clamped to an hour: one request at the start of each hour.
    expect(fake.notify).toHaveBeenCalledTimes(3);
    expect(hook.warnings()).toContain(
      "Fake fake is rate limited; notifications are paused for 3600s",
    );
    expect(hook.warnings()).toContain("Fake fake dropped 1 notification (paused)");
  });

  it("backs off further with each outage in a row", async () => {
    const fake = fakeAdapter("fake", outcome({ kind: "unavailable", status: 503 }));
    const hook = owner(fake.adapter);
    const start = Date.now();
    for (let minute = 0; minute < 240; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send();
    }
    expect(fake.notify.mock.calls.length).toBeLessThanOrEqual(20);
    expect(hook.warnings()[0]).toBe(
      "Fake fake delivery failed after 2 attempts (status=503); notifications are paused for 60s",
    );
    expect(hook.warnings()).toContain(
      "Fake fake delivery failed after 2 attempts (status=503); notifications are paused for 3600s",
    );

    // A delivered message resets the back-off.
    fake.notify.mockImplementation(delivered);
    vi.setSystemTime(start + 10 * 60 * MINUTE);
    await hook.send();
    fake.notify.mockImplementation(outcome({ kind: "unavailable", status: 503 }));
    await hook.send();
    expect(hook.warnings().at(-1)).toContain("paused for 60s");
  });

  // A redirect, or an address with nothing behind it: the user has to act, but
  // it may also come right by itself, so it costs what an outage costs.
  it("backs off from a setup problem that may pass, and says what it is", async () => {
    const fake = fakeAdapter(
      "fake",
      outcome({ kind: "unavailable", status: 404, problem: "destination" }),
    );
    const hook = owner(fake.adapter);
    const start = Date.now();
    for (let minute = 0; minute < 24 * 60; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send();
    }
    // Two requests for each alert it tries: hourly once the pause is at its cap.
    expect(fake.notify.mock.calls.length).toBeLessThanOrEqual(60);
    expect(hook.warnings()[0]).toBe(
      "Fake fake delivery failed after 2 attempts (status=404, check its destination); notifications are paused for 60s",
    );

    fake.notify.mockImplementation(outcome({ kind: "unavailable", problem: "redirect" }));
    await hook.testNotificationChannel("fake");
    expect(hook.warnings().at(-1)).toBe("Fake fake test message failed (its address redirects)");
  });

  it("keeps each channel's bounds to itself", async () => {
    const failing = fakeAdapter("failing", outcome({ kind: "unauthorized", status: 401 }));
    const working = fakeAdapter("working", delivered);
    const hook = owner(failing.adapter, working.adapter);
    for (let index = 0; index < 5; index += 1) await hook.send();
    expect(failing.notify).toHaveBeenCalledOnce();
    expect(working.notify).toHaveBeenCalledTimes(5);
  });

  it("sends an alert a rolled-back tick re-emits every tick only once", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    const start = Date.now();
    for (let minute = 0; minute < 60; minute += 1) {
      vi.setSystemTime(start + minute * MINUTE);
      await hook.send(hook.alert("earned:twitch:campaign:reward"));
    }
    expect(fake.notify).toHaveBeenCalledOnce();

    // Once it has not come back for the whole window, it is new again.
    vi.setSystemTime(start + 59 * MINUTE + 10 * MINUTE + 1);
    await hook.send(hook.alert("earned:twitch:campaign:reward"));
    expect(fake.notify).toHaveBeenCalledTimes(2);
  });

  it("sends an alert a reset dropped when the next tick raises it again", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    const key = "earned:twitch:campaign:reward";
    // Queued by a tick the host reset aborts before anything is sent.
    await hook.queue(hook.alert(key));
    hook.abortNotificationDeliveries("Host reset");
    await hook.flush();
    expect(fake.notify).not.toHaveBeenCalled();

    await hook.send(hook.alert(key));
    expect(fake.notify).toHaveBeenCalledOnce();
    // Delivered now, so a repeat is a duplicate again.
    await hook.send(hook.alert(key));
    expect(fake.notify).toHaveBeenCalledOnce();
  });

  it("sends an alert whose request a reset aborted when it is raised again", async () => {
    const fake = fakeAdapter("fake", delivered);
    fake.notify.mockImplementationOnce(
      (_notification, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => resolve({ kind: "aborted" }), {
            once: true,
          });
        }),
    );
    const hook = owner(fake.adapter);
    const key = "earned:twitch:campaign:reward";
    await hook.queue(hook.alert(key));
    const flushed = hook.flush();
    await Promise.resolve();
    hook.abortNotificationDeliveries("Host reset");
    await flushed;

    await hook.send(hook.alert(key));
    expect(fake.notify).toHaveBeenCalledTimes(2);
  });

  it("asks whether a standing alert is still wanted before every request", async () => {
    const held = deferred<NotificationDeliveryOutcome>();
    const fake = fakeAdapter("fake", delivered);
    fake.notify.mockImplementationOnce(() => held.promise as never);
    const hook = owner(fake.adapter);
    const relevance: NotificationRelevance[] = [];
    const stillWanted = async () => relevance.shift() ?? "wanted";

    // Queued behind a slow request, and no longer true by the time it is its turn.
    await hook.queue();
    const flushed = hook.flush();
    await hook.queue(hook.alert("problem:1"), stillWanted);
    relevance.push("obsolete");
    held.resolve({ kind: "delivered" });
    await flushed;
    expect(fake.notify).toHaveBeenCalledOnce();
    expect(hook.undeliveredNotification("problem:1").channels).toEqual([]);

    // Between two attempts, for now only: the channel still owes it.
    fake.notify.mockImplementation(outcome({ kind: "network" }));
    relevance.push("wanted", "later");
    await hook.queue(hook.alert("problem:2"), stillWanted);
    await hook.flush();
    expect(fake.notify).toHaveBeenCalledTimes(2);
    expect(hook.undeliveredNotification("problem:2").channels).toEqual(["fake"]);

    // Withdrawn during the last request: nothing is owed.
    relevance.push("wanted", "wanted", "obsolete");
    await hook.queue(hook.alert("problem:3"), stillWanted);
    await hook.flush();
    expect(fake.notify).toHaveBeenCalledTimes(4);
    expect(hook.undeliveredNotification("problem:3").channels).toEqual([]);
  });

  it("sends an alert dropped by a pause or a full queue once it is raised again", async () => {
    const fake = fakeAdapter("fake", outcome({ kind: "rate_limited", retryAfterMs: 5 * MINUTE }));
    const hook = owner(fake.adapter);
    const start = Date.now();
    await hook.send();
    expect(fake.notify).toHaveBeenCalledOnce();

    // Raised while the channel is paused: dropped, and its key with it.
    fake.notify.mockImplementation(delivered);
    await hook.send(hook.alert("nodrops:twitch"));
    expect(fake.notify).toHaveBeenCalledOnce();
    vi.setSystemTime(start + 5 * MINUTE + 1);
    await hook.send(hook.alert("nodrops:twitch"));
    expect(fake.notify).toHaveBeenCalledTimes(2);

    // Raised with the queue full: the same.
    for (let index = 0; index < NOTIFICATION_QUEUE_LIMIT; index += 1) await hook.queue();
    await hook.queue(hook.alert("nodrops:kick"));
    await hook.flush();
    await hook.send(hook.alert("nodrops:kick"));
    expect(fake.notify).toHaveBeenCalledTimes(2 + NOTIFICATION_QUEUE_LIMIT + 1);
  });

  it("sends what is queued after a reset without waiting for another flush", async () => {
    const fake = fakeAdapter("fake", delivered);
    let answerFirst!: (outcome: NotificationDeliveryOutcome) => void;
    fake.notify.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerFirst = resolve;
        }),
    );
    const hook = owner(fake.adapter);
    await hook.queue();
    hook.flushNotifications();
    await Promise.resolve();
    hook.abortNotificationDeliveries("Host reset");

    // Queued and flushed while the aborted drain has not finished yet.
    await hook.queue();
    hook.flushNotifications();
    expect(fake.notify).toHaveBeenCalledOnce();
    answerFirst({ kind: "aborted" });
    await hook.flush();
    expect(fake.notify).toHaveBeenCalledTimes(2);
  });

  it("queues at most ten alerts at once", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    for (let index = 0; index < 200; index += 1) await hook.queue();
    await hook.flush();
    expect(fake.notify).toHaveBeenCalledTimes(NOTIFICATION_QUEUE_LIMIT);
    expect(hook.warnings()).toEqual(["Fake fake dropped 190 notifications (queue full)"]);
  });

  it("sends at most thirty requests in ten minutes", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    const start = Date.now();
    for (let second = 0; second < 600; second += 5) {
      vi.setSystemTime(start + second * 1000);
      await hook.send();
    }
    expect(fake.notify).toHaveBeenCalledTimes(NOTIFICATION_REQUEST_LIMIT);
    expect(hook.warnings().every((text) => text.endsWith("(request limit)"))).toBe(true);
    await expect(hook.testNotificationChannel("fake")).resolves.toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
  });

  it("lets only one of two tests started together take the last request", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    for (let index = 0; index < NOTIFICATION_REQUEST_LIMIT - 1; index += 1) await hook.send();
    const answers = await Promise.all([
      hook.testNotificationChannel("fake"),
      hook.testNotificationChannel("fake"),
    ]);
    expect(fake.notify).toHaveBeenCalledTimes(NOTIFICATION_REQUEST_LIMIT);
    expect(answers).toEqual([
      { ok: true },
      { ok: false, reason: "rate_limited", retryAfterSeconds: 600 },
    ]);
  });

  it.each<[NotificationDeliveryOutcome, unknown]>([
    [{ kind: "delivered", status: 200 }, { ok: true }],
    [{ kind: "delivered" }, { ok: true }],
    [
      { kind: "unauthorized", status: 401 },
      { ok: false, reason: "unauthorized", status: 401 },
    ],
    [
      { kind: "rate_limited", status: 429, retryAfterMs: 7000 },
      { ok: false, reason: "rate_limited", status: 429, retryAfterSeconds: 7 },
    ],
    [
      { kind: "rejected", status: 400 },
      { ok: false, reason: "rejected", status: 400 },
    ],
    [
      { kind: "unavailable", status: 502 },
      { ok: false, reason: "unavailable", status: 502 },
    ],
    [
      { kind: "unauthorized", status: 403, problem: "destination" },
      { ok: false, reason: "unauthorized", status: 403, problem: "destination" },
    ],
    [
      { kind: "rejected", status: 400, problem: "access" },
      { ok: false, reason: "rejected", status: 400, problem: "access" },
    ],
    [
      { kind: "unavailable", problem: "redirect" },
      { ok: false, reason: "unavailable", problem: "redirect" },
    ],
    [{ kind: "network" }, { ok: false, reason: "network" }],
    [{ kind: "timeout" }, { ok: false, reason: "timeout" }],
    [{ kind: "aborted" }, { ok: false, reason: "network" }],
  ])("maps a test message's outcome %j", async (answer, result) => {
    const fake = fakeAdapter("fake", outcome(answer));
    const hook = owner(fake.adapter);
    await expect(hook.testNotificationChannel("fake")).resolves.toEqual(result);
    expect(fake.notify).toHaveBeenCalledOnce();
    expect(fake.notify.mock.calls[0]![0]).toMatchObject({
      type: "test",
      title: "notificationTestTitle",
      message: "notificationTestMessage",
    });
  });

  it("aborts a request in flight and drops the queue on shutdown", async () => {
    let signal: AbortSignal | undefined;
    const fake = fakeAdapter("fake", delivered);
    fake.notify.mockImplementation(
      (_notification, context) =>
        new Promise((resolve) => {
          signal = context.signal;
          context.signal.addEventListener("abort", () => resolve({ kind: "aborted" }), {
            once: true,
          });
        }),
    );
    const hook = owner(fake.adapter);
    await hook.queue();
    await hook.queue();
    const flushed = hook.flush();
    await Promise.resolve();
    hook.abortNotificationDeliveries("Controller shutdown");
    await flushed;
    expect(signal?.aborted).toBe(true);
    expect(fake.notify).toHaveBeenCalledOnce();
    expect(hook.warnings()).toEqual([]);
  });
  it("drops an alert raised before a reset that ends while its OS notification shows", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    let shown!: () => void;
    hook.hostNotify.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          shown = () => resolve(undefined);
        }),
    );
    const raised = hook.queue();
    hook.abortNotificationDeliveries("Host reset");
    shown();
    await raised;
    await hook.flush();
    expect(fake.notify).not.toHaveBeenCalled();

    await hook.send();
    expect(fake.notify).toHaveBeenCalledOnce();
  });

  it("aborts a test a reset interrupts while it loads, and gives a later one the new signal", async () => {
    const fake = fakeAdapter("fake", delivered);
    const hook = owner(fake.adapter);
    const interrupted = hook.testNotificationChannel("fake");
    hook.abortNotificationDeliveries("Host reset");
    await expect(interrupted).resolves.toEqual({ ok: false, reason: "network" });
    expect(fake.notify).not.toHaveBeenCalled();

    await expect(hook.testNotificationChannel("fake")).resolves.toEqual({ ok: true });
    expect(fake.notify.mock.calls[0]![1].signal.aborted).toBe(false);
  });

  it("does not let a superseded test's rejection replace the newer setup's", async () => {
    const fake = fakeAdapter("fake", delivered);
    let answerOld!: (outcome: NotificationDeliveryOutcome) => void;
    fake.notify
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerOld = resolve;
          }),
      )
      .mockImplementationOnce(outcome({ kind: "unauthorized", status: 401 }));
    const hook = owner(fake.adapter);
    const old = hook.testNotificationChannel("fake");
    await vi.waitFor(() => expect(fake.notify).toHaveBeenCalledOnce());
    hook.setUrl(OTHER_WEBHOOK);
    await expect(hook.testNotificationChannel("fake")).resolves.toMatchObject({
      reason: "unauthorized",
    });
    answerOld({ kind: "unauthorized", status: 401 });
    await expect(old).resolves.toMatchObject({ reason: "unauthorized" });

    // The newer setup stays latched: nothing is sent to it.
    await hook.send();
    expect(fake.notify).toHaveBeenCalledTimes(2);
  });
});
