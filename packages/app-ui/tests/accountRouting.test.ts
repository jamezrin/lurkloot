import { describe, expect, it, vi } from "vitest";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { AccountView } from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { DropCampaign, Platform } from "@lurkloot/shared/models";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  overlaySettingsPatch,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import { createAccountRouter } from "../src/accountRouting";
import { ControlPlaneError } from "../src/api";

const OTHER: Record<Platform, Platform> = { twitch: "kick", kick: "twitch" };

const unavailable = () => new ControlPlaneError(503, "account_unavailable", "not running");

function account(platform: Platform, id: string = platform, enabled = true): AccountView {
  return {
    id,
    platform,
    enabled,
    running: true,
    auth: {
      status: "healthy",
      credential: { present: true, source: "stored", status: "checking" },
    },
  };
}

// What one account's engine answers: its own platform's data, with the other
// platform off and empty. Both accounts share one settings document.
function fakeServe(options: { enabled?: Record<Platform, boolean> } = {}) {
  const enabled = options.enabled ?? { twitch: true, kick: true };
  let stored = mergeSettings({
    ...DEFAULT_SETTINGS,
    platform: {
      twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: enabled.twitch },
      kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: enabled.kick },
    },
  });
  let listed = [account("twitch", "twitch", enabled.twitch), account("kick", "kick", enabled.kick)];
  // The list as the app last read it. A reread takes the current one.
  let read = listed;
  const sent: Array<[id: string, message: RuntimeMessage]> = [];
  const failures = new Map<string, () => Error>();
  const snapshot = ({ id, platform }: AccountView): RuntimeSnapshot => ({
    settings: overlaySettingsPatch(stored, {
      platform: { [OTHER[platform]]: { enabled: false } },
    }) as RuntimeSnapshot["settings"],
    state: {
      ...DEFAULT_STATE,
      campaigns: {
        ...DEFAULT_STATE.campaigns,
        [platform]: [{ id: `${id}-campaign` } as DropCampaign],
      },
      sessions: {
        ...DEFAULT_STATE.sessions,
        [platform]: { platform, offlineChecks: 0, status: "watching" },
      },
      authHealth: { ...DEFAULT_STATE.authHealth, [platform]: { status: "healthy", login: id } },
    },
  });
  const accounts = vi.fn(async (reread?: boolean) => {
    if (reread) read = listed;
    return read;
  });
  const post = vi.fn(async (id: string, message: RuntimeMessage): Promise<unknown> => {
    sent.push([id, message]);
    const target = listed.find((entry) => entry.id === id);
    if (!target) throw new ControlPlaneError(404, "unknown_account", "no such account");
    const failure = failures.get(id);
    if (failure) throw failure();
    switch (message.type) {
      case "saveSettings": {
        if (message.settingsPatch.platform?.[OTHER[target.platform]])
          throw new ControlPlaneError(400, "settings_unrepresentable", "not of this account");
        stored = mergeSettings(overlaySettingsPatch(stored, message.settingsPatch));
        return snapshot(target);
      }
      case "setAutomation":
        stored = mergeSettings(
          overlaySettingsPatch(stored, {
            platform: { [message.platform]: { enabled: message.enabled } },
          }),
        );
        return snapshot(target);
      case "getActivity":
        return { events: [{ id: `${id}-event` }], nextCursor: `${id}-next` };
      case "getActivitySessions":
        return { sessions: [{ id: `${id}-session` }] };
      case "exportDiagnostics":
        return { events: [{ id: `${id}-diagnostic` }] };
      case "clearActivity":
      case "dismissCriticalFailure":
        return null;
      case "testNotificationChannel":
        return { ok: true };
      case "setTwitchExtensionEnabled":
        return { enabled: message.enabled };
      case "selectRewardLane":
        return { selected: true };
      case "searchCategories":
        return { categories: [{ id, name: id }] };
      default:
        return snapshot(target);
    }
  });
  const router = createAccountRouter({
    accounts,
    post: post as <T>(id: string, message: RuntimeMessage) => Promise<T>,
  });
  return {
    router,
    accounts,
    sent,
    ids: () => sent.map(([id]) => id),
    fail: (id: string, failure: () => Error = unavailable) => failures.set(id, failure),
    recover: (id: string) => failures.delete(id),
    replace: (id: string, next: string) => {
      listed = listed.map((entry) => (entry.id === id ? { ...entry, id: next } : entry));
    },
    remove: (id: string) => {
      listed = listed.filter((entry) => entry.id !== id);
    },
  };
}

const getSnapshot = { type: "getSnapshot" } as const;

describe("one snapshot from two accounts", () => {
  it("asks both accounts and takes each platform's settings and state from its own", async () => {
    const { router, sent } = fakeServe();
    const merged = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(sent).toEqual([
      ["twitch", getSnapshot],
      ["kick", getSnapshot],
    ]);
    // Each engine reports the other platform off.
    expect(merged.settings.platform.twitch.enabled).toBe(true);
    expect(merged.settings.platform.kick.enabled).toBe(true);
    expect(merged.state.campaigns.twitch.map(({ id }) => id)).toEqual(["twitch-campaign"]);
    expect(merged.state.campaigns.kick.map(({ id }) => id)).toEqual(["kick-campaign"]);
    expect(merged.state.authHealth).toMatchObject({
      twitch: { status: "healthy" },
      kick: { status: "healthy" },
    });
  });

  it("sends a platform's message to its account and merges the other's last snapshot", async () => {
    const { router, sent } = fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    const message = { type: "setAutomation", platform: "kick", enabled: false } as const;
    const merged = await router.send<RuntimeSnapshot>(message);
    expect(sent).toEqual([["kick", message]]);
    expect(merged.settings.platform.kick.enabled).toBe(false);
    expect(merged.settings.platform.twitch.enabled).toBe(true);
    expect(merged.state.campaigns.twitch.map(({ id }) => id)).toEqual(["twitch-campaign"]);
  });

  it("asks for the other account's snapshot when it has none yet", async () => {
    const { router, sent } = fakeServe();
    const message = { type: "setAutomation", platform: "kick", enabled: false } as const;
    const merged = await router.send<RuntimeSnapshot>(message);
    expect(sent).toEqual([
      ["kick", message],
      ["twitch", getSnapshot],
    ]);
    expect(merged.settings.platform.twitch.enabled).toBe(true);
  });

  it("takes the shared settings from the account that answered, not from an older snapshot", async () => {
    const { router } = fakeServe();
    await router.send(getSnapshot);
    await router.send({ type: "saveSettings", settingsPatch: { autoClaim: false } });
    const kickOnly = await router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { platform: { kick: { watchlistChannels: ["xqc"] } } },
    });
    expect(kickOnly.settings.autoClaim).toBe(false);
    expect(kickOnly.settings.platform.kick.watchlistChannels).toEqual(["xqc"]);
  });

  it("does not read the account list again for every message", async () => {
    const { router, accounts } = fakeServe();
    await router.send(getSnapshot);
    await router.send(getSnapshot);
    expect(accounts.mock.calls.filter(([reread]) => reread)).toEqual([]);
  });
});

describe("an account that cannot answer", () => {
  it.each(["twitch", "kick"] as const)(
    "shows %s as unavailable and keeps the other's data",
    async (down) => {
      const serve = fakeServe();
      const before = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      serve.fail(down);
      const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      const up = OTHER[down];
      expect(merged.state.authHealth[down]).toEqual({ status: "unavailable" });
      expect(merged.state.authHealth[up].status).toBe("healthy");
      expect(merged.state.campaigns[up]).toEqual(before.state.campaigns[up]);
      // What it last stored stays. It farms nothing now.
      expect(merged.state.campaigns[down]).toEqual(before.state.campaigns[down]);
      expect(merged.state.sessions[down].status).toBe("idle");
      expect(merged.state.sessions[up].status).toBe("watching");
      expect(merged.settings.platform[down].enabled).toBe(true);
      serve.recover(down);
      const after = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      expect(after).toEqual(before);
    },
  );

  it("says whether its platform is on even when it never answered", async () => {
    const on = fakeServe();
    on.fail("kick");
    const merged = await on.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(merged.settings.platform.kick.enabled).toBe(true);
    const off = fakeServe({ enabled: { twitch: true, kick: false } });
    off.fail("kick");
    const answer = await off.router.send<RuntimeSnapshot>(getSnapshot);
    expect(answer.settings.platform.kick.enabled).toBe(false);
  });

  it("stays unavailable in the answer to a message for the other platform", async () => {
    const serve = fakeServe();
    serve.fail("kick");
    await serve.router.send(getSnapshot);
    const merged = await serve.router.send<RuntimeSnapshot>({
      type: "setAutomation",
      platform: "twitch",
      enabled: false,
    });
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(merged.settings.platform.twitch.enabled).toBe(false);
  });

  it("covers an account that fails to read its own state", async () => {
    const serve = fakeServe();
    serve.fail("kick", () => new ControlPlaneError(500, "internal_error", "The request failed"));
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
  });

  it("rejects when both fail", async () => {
    const serve = fakeServe();
    serve.fail("twitch");
    serve.fail("kick");
    await expect(serve.router.send(getSnapshot)).rejects.toMatchObject({
      code: "account_unavailable",
    });
  });

  it("rejects when serve itself is gone, even if one answer still got through", async () => {
    const serve = fakeServe();
    serve.fail("kick", () => new ControlPlaneError(0, "network_error", "Failed to fetch"));
    await expect(serve.router.send(getSnapshot)).rejects.toMatchObject({ code: "network_error" });
  });

  it("rejects a message for its own platform", async () => {
    const serve = fakeServe();
    serve.fail("kick");
    await expect(
      serve.router.send({ type: "setAutomation", platform: "kick", enabled: false }),
    ).rejects.toMatchObject({ code: "account_unavailable" });
  });
});

describe("saving settings", () => {
  const twitch = { watchlistChannels: ["shroud"] };
  const kick = { watchlistChannels: ["xqc"] };

  it("sends the shared keys with the Twitch block, then the Kick block alone", async () => {
    const { router, sent } = fakeServe();
    const merged = await router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { autoClaim: false, platform: { twitch, kick } },
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch", "kick"],
    });
    expect(sent).toEqual([
      [
        "twitch",
        {
          type: "saveSettings",
          settingsPatch: { autoClaim: false, platform: { twitch } },
          tickAfterSave: true,
          tickAfterSavePlatforms: ["twitch"],
        },
      ],
      [
        "kick",
        {
          type: "saveSettings",
          settingsPatch: { platform: { kick } },
          tickAfterSave: true,
          tickAfterSavePlatforms: ["kick"],
        },
      ],
    ]);
    expect(merged.settings.autoClaim).toBe(false);
    expect(merged.settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    expect(merged.settings.platform.kick.watchlistChannels).toEqual(["xqc"]);
  });

  it("starts the second request only after the first answered", async () => {
    const order: string[] = [];
    const answered = fakeServe();
    const router = createAccountRouter({
      accounts: answered.accounts,
      post: async <T>(id: string): Promise<T> => {
        order.push(`${id} sent`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`${id} answered`);
        return null as T;
      },
    });
    await router.send({ type: "saveSettings", settingsPatch: { platform: { twitch, kick } } });
    expect(order.slice(0, 4)).toEqual([
      "twitch sent",
      "twitch answered",
      "kick sent",
      "kick answered",
    ]);
  });

  it("sends only shared keys in one request", async () => {
    const { router, sent } = fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    await router.send({ type: "saveSettings", settingsPatch: { autoClaim: false } });
    expect(sent).toEqual([
      ["twitch", { type: "saveSettings", settingsPatch: { autoClaim: false } }],
    ]);
  });

  it("sends one platform's block with the shared keys to that platform's account", async () => {
    const { router, sent } = fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    const settingsPatch: SettingsPatch = { autoClaim: false, platform: { kick } };
    await router.send({ type: "saveSettings", settingsPatch });
    expect(sent).toEqual([["kick", { type: "saveSettings", settingsPatch }]]);
  });

  it("still ticks the account the shared keys were not sent to when a tick was asked for", async () => {
    const { router, sent } = fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    await router.send({
      type: "saveSettings",
      settingsPatch: { skipUnfinishableRewards: true },
      tickAfterSave: true,
    });
    expect(sent).toEqual([
      [
        "twitch",
        {
          type: "saveSettings",
          settingsPatch: { skipUnfinishableRewards: true },
          tickAfterSave: true,
        },
      ],
      ["kick", { type: "saveSettings", settingsPatch: {}, tickAfterSave: true }],
    ]);
    sent.length = 0;
    await router.send({
      type: "saveSettings",
      settingsPatch: { twitchExtensions: { nopixel: { autoOpenPacks: true } } },
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch"],
    });
    expect(sent.map(([id]) => id)).toEqual(["twitch"]);
  });

  it("saves shared keys through the other account when the first is not running", async () => {
    const serve = fakeServe();
    serve.fail("twitch");
    const merged = await serve.router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
      tickAfterSave: true,
    });
    expect(merged.settings.autoClaim).toBe(false);
    expect(merged.state.authHealth.twitch).toEqual({ status: "unavailable" });
  });

  it("reports a failed second request, and the next snapshot shows what was saved", async () => {
    const serve = fakeServe();
    await serve.router.send(getSnapshot);
    serve.fail("kick", () => new ControlPlaneError(400, "settings_invalid", "bad", ["platform"]));
    const save = serve.router.send({
      type: "saveSettings",
      settingsPatch: { autoClaim: false, platform: { twitch, kick } },
    });
    await expect(save).rejects.toMatchObject({ code: "settings_invalid" });
    serve.recover("kick");
    const { settings } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(settings.autoClaim).toBe(false);
    expect(settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    expect(settings.platform.kick.watchlistChannels).toEqual([]);
  });

  it("does not send the Kick block when the first request fails", async () => {
    const serve = fakeServe();
    serve.fail("twitch");
    const save = serve.router.send({
      type: "saveSettings",
      settingsPatch: { platform: { twitch, kick } },
    });
    await expect(save).rejects.toMatchObject({ code: "account_unavailable" });
    expect(serve.ids()).toEqual(["twitch"]);
  });
});

describe("messages that are not answered with a snapshot", () => {
  const byPlatform: Array<[RuntimeMessage, unknown]> = [
    [
      { type: "getActivity", platform: "kick", category: "activity", cursor: "kick-next" },
      // The cursor is that account's own, so the next page goes back to it.
      { events: [{ id: "kick-event" }], nextCursor: "kick-next" },
    ],
    [
      { type: "getActivity", platform: "twitch", category: "diagnostic", query: "x" },
      { events: [{ id: "twitch-event" }], nextCursor: "twitch-next" },
    ],
    [{ type: "getActivitySessions", platform: "kick" }, { sessions: [{ id: "kick-session" }] }],
    [{ type: "exportDiagnostics", platform: "kick" }, { events: [{ id: "kick-diagnostic" }] }],
    [
      { type: "searchCategories", platform: "kick", query: "x" },
      { categories: [{ id: "kick", name: "kick" }] },
    ],
    [
      { type: "selectRewardLane", platform: "twitch", campaignId: "c", track: "t", lane: "l" },
      { selected: true },
    ],
    [{ type: "dismissCriticalFailure", platform: "kick" }, null],
  ];

  it.each(byPlatform)("passes %j to its platform's account only, unchanged", async (message, r) => {
    const { router, sent } = fakeServe();
    await expect(router.send(message)).resolves.toEqual(r);
    expect(sent).toEqual([[(message as { platform: Platform }).platform, message]]);
  });

  it("refuses an activity query that names no platform", async () => {
    // One cursor cannot page through two histories.
    const { router, sent } = fakeServe();
    await expect(router.send({ type: "getActivity", category: "activity" })).rejects.toMatchObject({
      code: "invalid_message",
    });
    expect(sent).toEqual([]);
  });

  it("sends tickNow to both and answers with their merged snapshot", async () => {
    const { router, ids } = fakeServe();
    const merged = await router.send<RuntimeSnapshot>({ type: "tickNow" });
    expect(ids()).toEqual(["twitch", "kick"]);
    expect(merged.settings.platform.kick.enabled).toBe(true);
  });

  it("clears both histories, and fails if either was not cleared", async () => {
    const serve = fakeServe();
    await expect(serve.router.send({ type: "clearActivity" })).resolves.toBeNull();
    expect(serve.ids()).toEqual(["twitch", "kick"]);
    serve.sent.length = 0;
    serve.fail("twitch");
    await expect(serve.router.send({ type: "clearActivity" })).rejects.toMatchObject({
      code: "account_unavailable",
    });
    expect(serve.ids()).toEqual(["twitch", "kick"]);
  });

  it("sends a test notification through the first account that runs", async () => {
    const serve = fakeServe();
    const message = { type: "testNotificationChannel", channel: "discord" } as const;
    await expect(serve.router.send(message)).resolves.toEqual({ ok: true });
    expect(serve.ids()).toEqual(["twitch"]);
    serve.sent.length = 0;
    serve.fail("twitch");
    await expect(serve.router.send(message)).resolves.toEqual({ ok: true });
    expect(serve.ids()).toEqual(["twitch", "kick"]);
  });

  it("sends a Twitch Extension's switch to Twitch", async () => {
    const { router, sent } = fakeServe();
    const message = {
      type: "setTwitchExtensionEnabled",
      provider: "nopixel",
      enabled: true,
    } as const;
    await expect(router.send(message)).resolves.toEqual({ enabled: true });
    expect(sent).toEqual([["twitch", message]]);
  });
});

describe("an account replaced by another", () => {
  it("rereads the list after an unknown account and reaches the new one", async () => {
    const serve = fakeServe();
    await serve.router.send(getSnapshot);
    serve.sent.length = 0;
    serve.replace("twitch", "twitch-2");
    const message = { type: "setAutomation", platform: "twitch", enabled: false } as const;
    const merged = await serve.router.send<RuntimeSnapshot>(message);
    expect(serve.sent).toEqual([
      ["twitch", message],
      ["twitch-2", message],
    ]);
    expect(merged.state.campaigns.twitch.map(({ id }) => id)).toEqual(["twitch-2-campaign"]);
    serve.sent.length = 0;
    await serve.router.send(getSnapshot);
    expect(serve.ids().sort()).toEqual(["kick", "twitch-2"]);
  });

  it("never shows the old account's data beside the other platform's answer", async () => {
    const serve = fakeServe();
    await serve.router.send(getSnapshot);
    serve.replace("twitch", "twitch-2");
    await serve.accounts(true);
    const merged = await serve.router.send<RuntimeSnapshot>({
      type: "setAutomation",
      platform: "kick",
      enabled: false,
    });
    expect(merged.state.campaigns.twitch.map(({ id }) => id)).toEqual(["twitch-2-campaign"]);
    serve.replace("twitch-2", "twitch-3");
    serve.fail("twitch-3");
    const failed = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(failed.state.campaigns.twitch).toEqual([]);
    expect(failed.state.authHealth.twitch).toEqual({ status: "unavailable" });
  });

  it("gives up after one retry", async () => {
    const serve = fakeServe();
    serve.fail("twitch", () => new ControlPlaneError(404, "unknown_account", "no such account"));
    await expect(
      serve.router.send({ type: "setAutomation", platform: "twitch", enabled: false }),
    ).rejects.toMatchObject({ code: "unknown_account" });
    expect(serve.ids()).toEqual(["twitch", "twitch"]);
  });

  it("treats a platform with no account as one that cannot answer", async () => {
    const serve = fakeServe();
    serve.remove("kick");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(merged.state.campaigns.twitch).toHaveLength(1);
  });
});
