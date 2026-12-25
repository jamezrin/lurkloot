import { describe, expect, it, vi } from "vitest";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { AccountView } from "@lurkloot/shared/controlPlane";
import type { AccountKeys, RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { DropCampaign, Platform, SchedulerState } from "@lurkloot/shared/models";
import {
  accountOwnSettings,
  splitSettingsPatch,
  type AccountOwnSettings,
} from "@lurkloot/shared/settingScopes";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  overlaySettingsPatch,
  type SettingsPatch,
} from "@lurkloot/shared/settings";
import { createAccountRouter } from "../src/accountRouting";
import { createAccountPost } from "../src/adapter";
import {
  ControlPlaneError,
  createControlPlaneClient,
  isControlPlaneError,
  SNAPSHOT_TAG_HEADER,
} from "../src/api";
import { loadViewedAccounts } from "../src/viewedAccount";
import { deepFreeze } from "./helpers";

const OTHER: Record<Platform, Platform> = { twitch: "kick", kick: "twitch" };

type PlatformBlock = RuntimeSnapshot["settings"]["platform"][Platform];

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
    deviceLogin: null,
  };
}

// What one account's engine answers: its own platform's data, with the other
// platform off and at its defaults, and empty. The accounts share one settings
// document, in which each has its own `platform` block and values of some keys.
async function fakeServe(options: { enabled?: Record<Platform, boolean> } = {}) {
  const enabled = options.enabled ?? { twitch: true, kick: true };
  // Nothing reads the per-account values in it.
  let stored = mergeSettings(DEFAULT_SETTINGS);
  const own = new Map<string, { keys: AccountOwnSettings; block: PlatformBlock }>();
  const ownOf = ({ id, platform, enabled }: AccountView) => {
    const found = own.get(id) ?? {
      keys: accountOwnSettings(DEFAULT_SETTINGS),
      block: { ...DEFAULT_SETTINGS.platform[platform], enabled },
    };
    own.set(id, found);
    return found;
  };
  let listed = [account("twitch", "twitch", enabled.twitch), account("kick", "kick", enabled.kick)];
  // The list as the app last read it. A reread takes the current one.
  let read = listed;
  const removed = new Set<string>();
  const sent: Array<[id: string, message: RuntimeMessage]> = [];
  const failures = new Map<string, () => Error>();
  // The next request of this type to this account waits: `before` it reaches
  // the engine, or `after` the engine answered.
  const holds: Array<{ id: string; type: string; at: "before" | "after"; until: Promise<void> }> =
    [];
  const settingsOf = (target: AccountView) =>
    ({
      ...stored,
      ...ownOf(target).keys,
      platform: {
        [target.platform]: ownOf(target).block,
        [OTHER[target.platform]]: {
          ...DEFAULT_SETTINGS.platform[OTHER[target.platform]],
          enabled: false,
        },
      },
    }) as unknown as RuntimeSnapshot["settings"];
  const change = (target: AccountView, patch: SettingsPatch) => {
    const { platform: block, account: ownPatch, all } = splitSettingsPatch(patch);
    stored = mergeSettings(overlaySettingsPatch(stored, all));
    const changed = mergeSettings(
      overlaySettingsPatch(settingsOf(target), { ...ownPatch, platform: block }),
    );
    own.set(target.id, {
      keys: accountOwnSettings(changed),
      block: changed.platform[target.platform],
    });
  };
  const snapshot = (target: AccountView): RuntimeSnapshot => ({
    settings: structuredClone(settingsOf(target)),
    state: stateOf(target),
  });
  const stateOf = ({ id, platform }: AccountView): SchedulerState => ({
    ...DEFAULT_STATE,
    campaigns: {
      ...DEFAULT_STATE.campaigns,
      [platform]: [{ id: `${id}-campaign` } as DropCampaign].filter(
        (campaign) => !removed.has(campaign.id),
      ),
    },
    sessions: {
      ...DEFAULT_STATE.sessions,
      [platform]: { platform, offlineChecks: 0, status: "watching" },
    },
    authHealth: { ...DEFAULT_STATE.authHealth, [platform]: { status: "healthy", login: id } },
  });
  const accounts = vi.fn(async (reread?: boolean) => {
    if (reread) read = listed;
    return read;
  });
  const post = async (id: string, message: RuntimeMessage): Promise<unknown> => {
    sent.push([id, message]);
    const index = holds.findIndex((hold) => hold.id === id && hold.type === message.type);
    const [hold] = index < 0 ? [] : holds.splice(index, 1);
    if (hold?.at === "before") await hold.until;
    const answer = handle(id, message).then(
      (result) => () => result,
      (error: unknown) => () => {
        throw error;
      },
    );
    if (hold?.at === "after") await hold.until;
    return (await answer)();
  };
  const handle = async (id: string, message: RuntimeMessage): Promise<unknown> => {
    const target = listed.find((entry) => entry.id === id);
    if (!target) throw new ControlPlaneError(404, "unknown_account", "no such account");
    const failure = failures.get(id);
    if (failure) throw failure();
    if (target.repeats) throw unavailable();
    switch (message.type) {
      case "saveSettings": {
        if (message.settingsPatch.platform?.[OTHER[target.platform]])
          throw new ControlPlaneError(400, "settings_unrepresentable", "not of this account");
        if (target.platform === "kick" && message.settingsPatch.twitchExtensions)
          throw new ControlPlaneError(400, "settings_unrepresentable", "not of this account");
        change(target, message.settingsPatch);
        return snapshot(target);
      }
      case "setAutomation":
        change(target, { platform: { [message.platform]: { enabled: message.enabled } } });
        return snapshot(target);
      case "removeCompletedCampaigns":
        for (const campaign of message.campaignIds) removed.add(campaign);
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
        change(target, { twitchExtensions: { [message.provider]: { enabled: message.enabled } } });
        return { enabled: message.enabled };
      case "switchChannel":
        return { outcome: "no_other_channel" };
      case "selectRewardLane":
        return { selected: true };
      case "searchCategories":
        return { categories: [{ id, name: id }] };
      default:
        return snapshot(target);
    }
  };
  const viewed = await loadViewedAccounts(
    { getStorage: async () => ({}), setStorage: async () => {} },
    listed,
  );
  const shownKeys = (): AccountKeys =>
    Object.fromEntries(
      Object.entries(viewed.current(read)).map(([platform, { id }]) => [platform, id]),
    );
  // Over the app's own client and the tags serve gives snapshots, so every race
  // below can also be one between answers that say "unchanged".
  let unchanged = 0;
  const client = createControlPlaneClient({
    tokenStore: { get: () => undefined, set: () => {}, clear: () => {} },
    promptToken: async () => null,
    fetchImpl: async (input, init) => {
      const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(String(input))![1]!;
      try {
        const text = JSON.stringify({
          result: (await post(id, JSON.parse(String(init!.body)) as RuntimeMessage)) ?? null,
        });
        // The text itself is as good a tag as its hash.
        const headers = { [SNAPSHOT_TAG_HEADER]: encodeURIComponent(text) };
        const known = new Headers(init!.headers).get(SNAPSHOT_TAG_HEADER);
        if (known !== headers[SNAPSHOT_TAG_HEADER]) return new Response(text, { headers });
        unchanged += 1;
        return new Response(null, { status: 204, headers });
      } catch (error) {
        if (!isControlPlaneError(error) || error.status === 0) throw error;
        const { status, code, message } = error;
        return new Response(JSON.stringify({ error: { code, message } }), { status });
      }
    },
  });
  const ask = createAccountPost(client);
  const router = createAccountRouter({
    accounts,
    // The same object can be the answer again, so nothing may write to it.
    post: async <T>(id: string, message: RuntimeMessage) => deepFreeze(await ask<T>(id, message)),
    viewed,
  });
  return {
    // As the popup sends from a page that shows the accounts last read.
    router: {
      send: <T>(message: RuntimeMessage, shown: AccountKeys = shownKeys()) =>
        router.send<T>(message, shown),
      known: () => router.known(read),
    },
    viewed,
    choose: (id: string) => viewed.choose(read.find((entry) => entry.id === id)!),
    accounts,
    unchanged: () => unchanged,
    sent,
    ids: () => sent.map(([id]) => id),
    fail: (id: string, failure: () => Error = unavailable) => failures.set(id, failure),
    recover: (id: string) => failures.delete(id),
    // Another client's message.
    elsewhere: handle,
    hold: (id: string, type: RuntimeMessage["type"], at: "before" | "after") => {
      let release!: () => void;
      const until = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.push({ id, type, at, until });
      return release;
    },
    replace: (id: string, next: string) => {
      listed = listed.map((entry) => (entry.id === id ? { ...entry, id: next } : entry));
    },
    repeat: (id: string, repeats: string) => {
      listed = listed.map((entry) =>
        entry.id === id ? { ...entry, repeats, running: false } : entry,
      );
    },
    addTwitch: (...ids: string[]) => {
      const [twitch, ...others] = listed;
      listed = read = [twitch!, ...ids.map((id) => account("twitch", id)), ...others];
    },
    remove: (id: string) => {
      listed = listed.filter((entry) => entry.id !== id);
    },
  };
}

const getSnapshot = { type: "getSnapshot" } as const;
const kickOff = { type: "setAutomation", platform: "kick", enabled: false } as const;
const twitchSave: RuntimeMessage = {
  type: "saveSettings",
  settingsPatch: { platform: { twitch: { watchlistChannels: ["shroud"] } } },
};

describe("one snapshot from two accounts", () => {
  it("asks both accounts and takes each platform's settings and state from its own", async () => {
    const { router, sent } = await fakeServe();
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
    const { router, sent } = await fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    const message = { type: "setAutomation", platform: "kick", enabled: false } as const;
    const merged = await router.send<RuntimeSnapshot>(message);
    expect(sent).toEqual([["kick", message]]);
    expect(merged.settings.platform.kick.enabled).toBe(false);
    expect(merged.settings.platform.twitch.enabled).toBe(true);
    expect(merged.state.campaigns.twitch.map(({ id }) => id)).toEqual(["twitch-campaign"]);
  });

  it("shows and changes a platform's first account when it has several", async () => {
    const { router, addTwitch, remove, fail, ids, sent } = await fakeServe();
    addTwitch("twitch-2", "twitch-3");
    const campaigns = async () =>
      (await router.send<RuntimeSnapshot>(getSnapshot)).state.campaigns.twitch.map(({ id }) => id);
    expect(await campaigns()).toEqual(["twitch-campaign"]);
    await router.send(twitchSave);
    await router.send({ type: "clearActivity" });
    expect(new Set(ids())).toEqual(new Set(["twitch", "kick"]));
    // Also while that one does not run: the next one is somebody else.
    fail("twitch");
    const merged = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.twitch.status).toBe("unavailable");
    expect(ids()).not.toContain("twitch-2");
    sent.length = 0;
    remove("twitch");
    expect(await campaigns()).toEqual(["twitch-2-campaign"]);
  });

  it("asks for the other account's snapshot when it has none yet", async () => {
    const { router, sent } = await fakeServe();
    const message = { type: "setAutomation", platform: "kick", enabled: false } as const;
    const merged = await router.send<RuntimeSnapshot>(message);
    expect(sent).toEqual([
      ["kick", message],
      ["twitch", getSnapshot],
    ]);
    expect(merged.settings.platform.twitch.enabled).toBe(true);
  });

  it("takes the shared settings from the account that answered, not from an older snapshot", async () => {
    const { router } = await fakeServe();
    await router.send(getSnapshot);
    await router.send({ type: "saveSettings", settingsPatch: { notifyRewardEarned: false } });
    const kickOnly = await router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { platform: { kick: { watchlistChannels: ["xqc"] } } },
    });
    expect(kickOnly.settings.notifyRewardEarned).toBe(false);
    expect(kickOnly.settings.platform.kick.watchlistChannels).toEqual(["xqc"]);
  });

  it("does not read the account list again for every message", async () => {
    const { router, accounts } = await fakeServe();
    await router.send(getSnapshot);
    await router.send(getSnapshot);
    expect(accounts.mock.calls.filter(([reread]) => reread)).toEqual([]);
  });
});

describe("an account that cannot answer", () => {
  it.each(["twitch", "kick"] as const)(
    "shows %s as unavailable and keeps the other's data",
    async (down) => {
      const serve = await fakeServe();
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
    const on = await fakeServe();
    on.fail("kick");
    const merged = await on.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(merged.settings.platform.kick.enabled).toBe(true);
    const off = await fakeServe({ enabled: { twitch: true, kick: false } });
    off.fail("kick");
    const answer = await off.router.send<RuntimeSnapshot>(getSnapshot);
    expect(answer.settings.platform.kick.enabled).toBe(false);
  });

  it("stays unavailable in the answer to a message for the other platform", async () => {
    const serve = await fakeServe();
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
    const serve = await fakeServe();
    serve.fail("kick", () => new ControlPlaneError(500, "internal_error", "The request failed"));
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
  });

  it("reports a refresh that failed for one account", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    serve.fail("kick", () => new ControlPlaneError(500, "internal_error", "The request failed"));
    await expect(serve.router.send({ type: "tickNow" })).rejects.toMatchObject({
      code: "internal_error",
    });
    serve.recover("kick");
    // The failed refresh says nothing about the account's sign-in.
    const merged = await serve.router.send<RuntimeSnapshot>({
      type: "setAutomation",
      platform: "twitch",
      enabled: false,
    });
    expect(merged.state.authHealth.kick.status).toBe("healthy");
  });

  it.each([
    ["account_unavailable", 503],
    ["unknown_account", 404],
  ] as const)("refreshes the other account when one answers %s", async (code, status) => {
    const serve = await fakeServe();
    serve.fail("kick", () => new ControlPlaneError(status, code, "no"));
    const merged = await serve.router.send<RuntimeSnapshot>({ type: "tickNow" });
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(merged.state.authHealth.twitch.status).toBe("healthy");
  });

  it("shows both as unavailable when neither runs, but fails a check of them", async () => {
    const serve = await fakeServe();
    serve.fail("twitch");
    serve.fail("kick");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth).toEqual({
      twitch: { status: "unavailable" },
      kick: { status: "unavailable" },
    });
    expect(merged.accountKeys).toEqual({});
    await expect(serve.router.send({ type: "tickNow" })).rejects.toMatchObject({
      code: "account_unavailable",
    });
  });

  it("rejects when serve itself is gone, even if one answer still got through", async () => {
    const serve = await fakeServe();
    serve.fail("kick", () => new ControlPlaneError(0, "network_error", "Failed to fetch"));
    await expect(serve.router.send(getSnapshot)).rejects.toMatchObject({ code: "network_error" });
  });

  it("rejects a message for its own platform", async () => {
    const serve = await fakeServe();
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
    const { router, sent } = await fakeServe();
    const merged = await router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false, platform: { twitch, kick } },
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch", "kick"],
    });
    expect(sent).toEqual([
      [
        "twitch",
        {
          type: "saveSettings",
          settingsPatch: { notifyRewardEarned: false, platform: { twitch } },
          tickAfterSave: true,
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
    expect(merged.settings.notifyRewardEarned).toBe(false);
    expect(merged.settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    expect(merged.settings.platform.kick.watchlistChannels).toEqual(["xqc"]);
  });

  it("starts the second request only after the first answered", async () => {
    const order: string[] = [];
    const answered = await fakeServe();
    const router = createAccountRouter({
      accounts: answered.accounts,
      viewed: answered.viewed,
      post: async <T>(id: string): Promise<T> => {
        order.push(`${id} sent`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`${id} answered`);
        return null as T;
      },
    });
    await router.send(
      { type: "saveSettings", settingsPatch: { platform: { twitch, kick } } },
      { twitch: "twitch", kick: "kick" },
    );
    expect(order.slice(0, 4)).toEqual([
      "twitch sent",
      "twitch answered",
      "kick sent",
      "kick answered",
    ]);
  });

  it("sends only shared keys in one request", async () => {
    const { router, sent } = await fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    await router.send({ type: "saveSettings", settingsPatch: { notifyRewardEarned: false } });
    expect(sent).toEqual([
      ["twitch", { type: "saveSettings", settingsPatch: { notifyRewardEarned: false } }],
    ]);
  });

  it("sends one platform's block with the shared keys to that platform's account", async () => {
    const { router, sent } = await fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    const settingsPatch: SettingsPatch = { notifyRewardEarned: false, platform: { kick } };
    await router.send({ type: "saveSettings", settingsPatch });
    expect(sent).toEqual([["kick", { type: "saveSettings", settingsPatch }]]);
  });

  // serve has the other engine adopt shared keys, and tick unless the save
  // names platforms. Sent twice, they could undo what another client saved in
  // between.
  it("sends a save that asks for a tick once", async () => {
    const { router, sent } = await fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    await router.send({
      type: "saveSettings",
      settingsPatch: { pollIntervalMinutes: 3 },
      tickAfterSave: true,
    });
    expect(sent).toEqual([
      [
        "twitch",
        {
          type: "saveSettings",
          settingsPatch: { pollIntervalMinutes: 3 },
          tickAfterSave: true,
        },
      ],
    ]);
  });

  it.each(["twitch", "kick"] as const)(
    "sends shared keys through %s when only that account is to tick",
    async (platform) => {
      const { router, sent } = await fakeServe();
      await router.send(getSnapshot);
      sent.length = 0;
      const message: RuntimeMessage = {
        type: "saveSettings",
        settingsPatch: { pollIntervalMinutes: 3 },
        tickAfterSave: true,
        tickAfterSavePlatforms: [platform],
      };
      await router.send(message);
      expect(sent).toEqual([[platform, message]]);
    },
  );

  it("has one platform's block tick both accounts when no platform is named", async () => {
    const { router, sent } = await fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    const message: RuntimeMessage = {
      type: "saveSettings",
      settingsPatch: { platform: { kick } },
      tickAfterSave: true,
    };
    await router.send(message);
    expect(sent).toEqual([["kick", message]]);
  });

  it("saves shared keys through the other account when the first is not running", async () => {
    const serve = await fakeServe();
    serve.fail("twitch");
    const merged = await serve.router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
      tickAfterSave: true,
    });
    expect(merged.settings.notifyRewardEarned).toBe(false);
    expect(merged.state.authHealth.twitch).toEqual({ status: "unavailable" });
  });

  it("reports a failed second request, and the next snapshot shows what was saved", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    serve.fail("kick", () => new ControlPlaneError(400, "settings_invalid", "bad", ["platform"]));
    const save = serve.router.send({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false, platform: { twitch, kick } },
    });
    await expect(save).rejects.toMatchObject({ code: "settings_invalid" });
    serve.recover("kick");
    const { settings } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(settings.notifyRewardEarned).toBe(false);
    expect(settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    expect(settings.platform.kick.watchlistChannels).toEqual([]);
  });

  it("does not send the Kick block when the first request fails", async () => {
    const serve = await fakeServe();
    serve.fail("twitch");
    const save = serve.router.send({
      type: "saveSettings",
      settingsPatch: { platform: { twitch, kick } },
    });
    await expect(save).rejects.toMatchObject({ code: "account_unavailable" });
    expect(serve.ids()).toEqual(["twitch"]);
  });
});

describe("saving one account's own settings", () => {
  const twitch = { watchlistChannels: ["shroud"] };
  const kick = { watchlistChannels: ["xqc"] };
  const packs: SettingsPatch = { twitchExtensions: { nopixel: { autoOpenPacks: true } } };

  async function afterSnapshot() {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    serve.sent.length = 0;
    return serve;
  }

  it.each(["twitch", "kick"] as const)("sends them to the %s account alone", async (platform) => {
    const { router, sent } = await afterSnapshot();
    const merged = await router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
      accountPlatform: platform,
    });
    expect(sent).toEqual([
      [platform, { type: "saveSettings", settingsPatch: { autoClaim: false } }],
    ]);
    expect(merged.accountSettings?.[platform].autoClaim).toBe(false);
    expect(merged.accountSettings?.[OTHER[platform]].autoClaim).toBe(true);
  });

  it("refuses them without an account, and sends nothing", async () => {
    const { router, sent } = await afterSnapshot();
    await expect(
      router.send({
        type: "saveSettings",
        settingsPatch: {
          autoClaim: false,
          pollIntervalMinutes: 3,
          ...packs,
          platform: { twitch, kick },
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_message" });
    expect(sent).toEqual([]);
  });

  it("sends each value once, with its own account's block", async () => {
    const { router, sent } = await afterSnapshot();
    const merged = await router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { autoClaim: false, pollIntervalMinutes: 3, platform: { twitch } },
      accountPlatform: "kick",
      tickAfterSave: true,
    });
    expect(sent).toEqual([
      [
        "twitch",
        {
          type: "saveSettings",
          settingsPatch: { pollIntervalMinutes: 3, platform: { twitch } },
          tickAfterSave: true,
        },
      ],
      [
        "kick",
        {
          type: "saveSettings",
          settingsPatch: { autoClaim: false },
          tickAfterSave: true,
          tickAfterSavePlatforms: ["kick"],
        },
      ],
    ]);
    expect(merged.settings.pollIntervalMinutes).toBe(3);
    expect(merged.settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    expect(merged.accountSettings?.twitch.autoClaim).toBe(true);
    expect(merged.accountSettings?.kick.autoClaim).toBe(false);
  });

  it("sends them with their account's block and the shared keys in one request", async () => {
    const { router, sent } = await afterSnapshot();
    const settingsPatch: SettingsPatch = {
      autoClaim: false,
      pollIntervalMinutes: 3,
      platform: { kick },
    };
    await router.send({ type: "saveSettings", settingsPatch, accountPlatform: "kick" });
    expect(sent).toEqual([["kick", { type: "saveSettings", settingsPatch }]]);
  });

  it.each([undefined, "twitch", "kick"] as const)(
    "sends Twitch Extensions to Twitch when the account is %s",
    async (accountPlatform) => {
      const { router, sent } = await afterSnapshot();
      const merged = await router.send<RuntimeSnapshot>({
        type: "saveSettings",
        settingsPatch: packs,
        ...(accountPlatform ? { accountPlatform } : {}),
      });
      expect(sent).toEqual([["twitch", { type: "saveSettings", settingsPatch: packs }]]);
      expect(merged.accountSettings?.twitch.twitchExtensions.nopixel.autoOpenPacks).toBe(true);
      expect(merged.accountSettings?.kick.twitchExtensions.nopixel.autoOpenPacks).toBe(false);
    },
  );

  it("splits Twitch Extensions from Kick's own settings", async () => {
    const { router, sent } = await afterSnapshot();
    await router.send({
      type: "saveSettings",
      settingsPatch: { autoClaim: false, ...packs },
      accountPlatform: "kick",
    });
    expect(sent).toEqual([
      ["twitch", { type: "saveSettings", settingsPatch: packs }],
      ["kick", { type: "saveSettings", settingsPatch: { autoClaim: false } }],
    ]);
  });

  it("ticks that account alone when no platform is named", async () => {
    const { router, sent } = await afterSnapshot();
    await router.send({
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
      accountPlatform: "kick",
      tickAfterSave: true,
    });
    expect(sent).toEqual([
      [
        "kick",
        {
          type: "saveSettings",
          settingsPatch: { autoClaim: false },
          tickAfterSave: true,
          tickAfterSavePlatforms: ["kick"],
        },
      ],
    ]);
  });

  it("ticks Twitch alone for a Twitch Extension's option", async () => {
    const { router, sent } = await afterSnapshot();
    // As the popup sends it.
    const message = {
      type: "saveSettings",
      settingsPatch: packs,
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch"],
    } satisfies RuntimeMessage;
    await router.send(message);
    expect(sent).toEqual([["twitch", message]]);
  });

  it("ticks both accounts for Kick's own settings when both are named", async () => {
    const { router, sent } = await afterSnapshot();
    await router.send({
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
      accountPlatform: "kick",
      tickAfterSave: true,
      tickAfterSavePlatforms: ["twitch", "kick"],
    });
    // Without names, serve has the other engine tick too.
    expect(sent).toEqual([
      ["kick", { type: "saveSettings", settingsPatch: { autoClaim: false }, tickAfterSave: true }],
    ]);
  });

  it("ticks both when shared keys change too", async () => {
    const { router, sent } = await afterSnapshot();
    const message = {
      type: "saveSettings",
      settingsPatch: { autoClaim: false, pollIntervalMinutes: 3 },
      tickAfterSave: true,
    } as const;
    await router.send({ ...message, accountPlatform: "kick" });
    expect(sent).toEqual([["kick", message]]);
  });

  it("never falls back on the other account", async () => {
    const serve = await afterSnapshot();
    serve.fail("twitch");
    for (const settingsPatch of [{ autoClaim: false }, packs]) {
      await expect(
        serve.router.send({ type: "saveSettings", settingsPatch, accountPlatform: "twitch" }),
      ).rejects.toMatchObject({ code: "account_unavailable" });
    }
    expect(serve.ids()).toEqual(["twitch", "twitch"]);
  });

  it("keeps what was saved before the second request failed", async () => {
    const serve = await afterSnapshot();
    serve.fail("kick", () => new ControlPlaneError(400, "settings_invalid", "bad", ["autoClaim"]));
    await expect(
      serve.router.send({
        type: "saveSettings",
        settingsPatch: { autoClaim: false, pollIntervalMinutes: 3, platform: { twitch } },
        accountPlatform: "kick",
      }),
    ).rejects.toMatchObject({ code: "settings_invalid" });
    serve.recover("kick");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.settings.pollIntervalMinutes).toBe(3);
    expect(merged.settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    expect(merged.accountSettings?.kick.autoClaim).toBe(true);
  });
});

describe("each account's own values", () => {
  const save = (settingsPatch: SettingsPatch) => ({ type: "saveSettings", settingsPatch }) as const;

  it("shows both accounts' in one snapshot", async () => {
    const { router, elsewhere } = await fakeServe();
    await elsewhere("twitch", save({ priorityMode: "lowest_availability" }));
    await elsewhere("kick", save({ autoClaim: false }));
    const { accountSettings } = await router.send<RuntimeSnapshot>(getSnapshot);
    const defaults = accountOwnSettings(DEFAULT_SETTINGS);
    expect(accountSettings).toEqual({
      twitch: { ...defaults, priorityMode: "lowest_availability" },
      kick: { ...defaults, autoClaim: false },
    });
  });

  it("shows the defaults for an account that never answered", async () => {
    const serve = await fakeServe();
    await serve.elsewhere("twitch", save({ autoClaim: false }));
    await serve.elsewhere("kick", save({ preferKnownChannels: false }));
    serve.fail("kick");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.accountSettings?.twitch.autoClaim).toBe(false);
    expect(merged.accountSettings?.kick).toEqual(accountOwnSettings(DEFAULT_SETTINGS));
    expect(merged.settings.platform.kick).toEqual({
      ...DEFAULT_SETTINGS.platform.kick,
      enabled: true,
    });
  });

  it("keeps an account's last known values while it cannot answer", async () => {
    const serve = await fakeServe();
    await serve.elsewhere("kick", save({ autoClaim: false }));
    await serve.router.send(getSnapshot);
    serve.fail("kick");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.accountSettings?.kick.autoClaim).toBe(false);
  });

  it("never shows a replaced account's values for the new one", async () => {
    const serve = await fakeServe();
    await serve.elsewhere(
      "twitch",
      save({ autoClaim: false, platform: { twitch: { watchlistChannels: ["shroud"] } } }),
    );
    await serve.router.send(getSnapshot);
    serve.replace("twitch", "twitch-2");
    serve.fail("twitch-2");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.accountSettings?.twitch.autoClaim).toBe(true);
    expect(merged.settings.platform.twitch.watchlistChannels).toEqual([]);
    expect(merged.settings.platform.twitch.enabled).toBe(true);
  });

  it("keeps Twitch's when a late answer comes from Kick", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "setAutomation", "after");
    const change = router.send<RuntimeSnapshot>({
      type: "setAutomation",
      platform: "kick",
      enabled: false,
    });
    await new Promise((resolve) => setTimeout(resolve));
    await router.send({ ...save({ autoClaim: false }), accountPlatform: "twitch" });
    release();
    const { accountSettings } = await change;
    expect(accountSettings?.twitch.autoClaim).toBe(false);
    expect(accountSettings?.kick.autoClaim).toBe(true);
  });

  it("keeps a change to Kick's when a poll from before it arrives", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "getSnapshot", "after");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await router.send({ ...save({ autoClaim: false }), accountPlatform: "kick" });
    release();
    expect((await poll).accountSettings?.kick.autoClaim).toBe(false);
    const { accountSettings } = await router.send<RuntimeSnapshot>({
      type: "setAutomation",
      platform: "twitch",
      enabled: false,
    });
    expect(accountSettings?.kick.autoClaim).toBe(false);
    expect(accountSettings?.twitch.autoClaim).toBe(true);
  });
});

// Which accounts each message reaches. A new message type does not compile
// without a row.
const RECIPIENTS: {
  [T in RuntimeMessage["type"]]: [message: Extract<RuntimeMessage, { type: T }>, ids: string[]];
} = {
  getSnapshot: [{ type: "getSnapshot" }, ["twitch", "kick"]],
  tickNow: [{ type: "tickNow" }, ["twitch", "kick"]],
  clearActivity: [{ type: "clearActivity", platform: "kick" }, ["kick"]],
  saveSettings: [
    { type: "saveSettings", settingsPatch: { platform: { kick: { watchlistChannels: [] } } } },
    ["kick"],
  ],
  testNotificationChannel: [{ type: "testNotificationChannel", channel: "discord" }, ["twitch"]],
  setTwitchExtensionEnabled: [
    { type: "setTwitchExtensionEnabled", provider: "nopixel", enabled: true },
    ["twitch"],
  ],
  setPlatformEnabled: [{ type: "setPlatformEnabled", platform: "kick", enabled: true }, ["kick"]],
  setAutomation: [{ type: "setAutomation", platform: "kick", enabled: true }, ["kick"]],
  updateIdleWatchlist: [
    { type: "updateIdleWatchlist", platform: "kick", channel: "xqc", action: "add" },
    ["kick"],
  ],
  claimReward: [
    { type: "claimReward", platform: "kick", campaignId: "c", rewardId: "r" },
    ["kick"],
  ],
  removeCompletedCampaigns: [
    { type: "removeCompletedCampaigns", platform: "kick", campaignIds: ["c"] },
    ["kick"],
  ],
  selectRewardLane: [
    { type: "selectRewardLane", platform: "kick", campaignId: "c", track: "t", lane: "l" },
    ["kick"],
  ],
  switchChannel: [{ type: "switchChannel", platform: "kick", channel: "a" }, ["kick"]],
  revealRewardCode: [
    { type: "revealRewardCode", platform: "kick", accountId: "a", campaignId: "c", rewardId: "r" },
    ["kick"],
  ],
  markRewardCodeRedeemed: [
    {
      type: "markRewardCodeRedeemed",
      platform: "kick",
      accountId: "a",
      campaignId: "c",
      rewardId: "r",
      redeemed: true,
    },
    ["kick"],
  ],
  searchCategories: [{ type: "searchCategories", platform: "kick", query: "x" }, ["kick"]],
  dismissCriticalFailure: [{ type: "dismissCriticalFailure", platform: "kick" }, ["kick"]],
  getActivity: [{ type: "getActivity", platform: "kick", category: "activity" }, ["kick"]],
  getActivitySessions: [{ type: "getActivitySessions", platform: "kick" }, ["kick"]],
  exportDiagnostics: [{ type: "exportDiagnostics", platform: "kick" }, ["kick"]],
  getPlaybackControl: [{ type: "getPlaybackControl", platform: "kick" }, ["kick"]],
  playbackTelemetry: [
    {
      type: "playbackTelemetry",
      platform: "kick",
      telemetry: {} as Extract<RuntimeMessage, { type: "playbackTelemetry" }>["telemetry"],
    },
    ["kick"],
  ],
  resumeAfterManualClose: [{ type: "resumeAfterManualClose", platform: "kick" }, ["kick"]],
  // serve refuses these three, whichever account they name.
  resetExtension: [{ type: "resetExtension" }, ["twitch"]],
  exportCliCredentials: [{ type: "exportCliCredentials" }, ["twitch"]],
  getTabId: [{ type: "getTabId" }, ["twitch"]],
};

describe("who receives a message", () => {
  it.each(Object.entries(RECIPIENTS))("sends %s to its accounts", async (_type, row) => {
    const [message, ids] = row;
    const { router, sent } = await fakeServe();
    await router.send(getSnapshot);
    sent.length = 0;
    await router.send(message);
    expect(sent).toEqual(ids.map((id) => [id, message]));
  });
});

describe("requests that overlap", () => {
  it("ignores a snapshot that arrives after the answer to a later change", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "getSnapshot", "after");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await router.send(kickOff);
    release();
    expect((await poll).settings.platform.kick.enabled).toBe(false);
    const merged = await router.send<RuntimeSnapshot>(twitchSave);
    expect(merged.settings.platform.kick.enabled).toBe(false);
  });

  it("does not bring a removed campaign back", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "getSnapshot", "after");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await router.send({
      type: "removeCompletedCampaigns",
      platform: "kick",
      campaignIds: ["kick-campaign"],
    });
    release();
    expect((await poll).state.campaigns.kick).toEqual([]);
    expect((await router.send<RuntimeSnapshot>(twitchSave)).state.campaigns.kick).toEqual([]);
  });

  it("keeps a change whose answer comes after that of a later snapshot request", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "setAutomation", "before");
    const change = router.send<RuntimeSnapshot>(kickOff);
    await router.send(getSnapshot);
    release();
    expect((await change).settings.platform.kick.enabled).toBe(false);
    const merged = await router.send<RuntimeSnapshot>(twitchSave);
    expect(merged.settings.platform.kick.enabled).toBe(false);
  });

  it("ignores a snapshot requested during a change but read before it", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const change = hold("kick", "setAutomation", "before");
    const changed = router.send(kickOff);
    const snapshot = hold("kick", "getSnapshot", "after");
    const poll = router.send(getSnapshot);
    await new Promise((resolve) => setTimeout(resolve));
    change();
    await changed;
    snapshot();
    await poll;
    const merged = await router.send<RuntimeSnapshot>(twitchSave);
    expect(merged.settings.platform.kick.enabled).toBe(false);
  });

  // Neither order of sending nor of answering says which of two overlapping
  // changes the engine applied last.
  it.each(["before", "after"] as const)(
    "shows both of two overlapping changes, with the first held %s the engine",
    async (at) => {
      const { router, hold } = await fakeServe();
      await router.send(getSnapshot);
      const release = hold("kick", "setAutomation", at);
      const first = router.send<RuntimeSnapshot>(kickOff);
      await new Promise((resolve) => setTimeout(resolve));
      await router.send({
        type: "saveSettings",
        settingsPatch: { platform: { kick: { watchlistChannels: ["xqc"] } } },
      });
      release();
      for (const { settings } of [await first, await router.send<RuntimeSnapshot>(twitchSave)]) {
        expect(settings.platform.kick.enabled).toBe(false);
        expect(settings.platform.kick.watchlistChannels).toEqual(["xqc"]);
      }
    },
  );

  it("keeps shared settings changed through the other account meanwhile", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "setAutomation", "after");
    const change = router.send<RuntimeSnapshot>(kickOff);
    await new Promise((resolve) => setTimeout(resolve));
    await router.send({ type: "saveSettings", settingsPatch: { notifyRewardEarned: false } });
    release();
    const merged = await change;
    expect(merged.settings.notifyRewardEarned).toBe(false);
    expect(merged.settings.platform.kick.enabled).toBe(false);
  });

  it("shows a late refresh as it is now, without undoing a change made meanwhile", async () => {
    const { router, hold } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "tickNow", "after");
    const refresh = router.send<RuntimeSnapshot>({ type: "tickNow" });
    await router.send(kickOff);
    release();
    expect((await refresh).settings.platform.kick.enabled).toBe(false);
  });

  it("still answers a change when the snapshot it asks for afterwards fails", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    const release = serve.hold("kick", "setAutomation", "after");
    const change = serve.router.send<RuntimeSnapshot>(kickOff);
    await new Promise((resolve) => setTimeout(resolve));
    await serve.router.send(twitchSave);
    serve.fail("kick");
    release();
    expect((await change).settings.platform.kick.enabled).toBe(false);
  });

  it("keeps a newer snapshot when the one a late change asks for fails", async () => {
    const serve = await fakeServe();
    const { router } = serve;
    await router.send(getSnapshot);
    const answer = serve.hold("kick", "setAutomation", "after");
    const change = router.send<RuntimeSnapshot>(kickOff);
    await new Promise((resolve) => setTimeout(resolve));
    await router.send(twitchSave);
    const askedAgain = serve.hold("kick", "getSnapshot", "before");
    answer();
    await new Promise((resolve) => setTimeout(resolve));
    await serve.elsewhere("kick", {
      type: "saveSettings",
      settingsPatch: { platform: { kick: { watchlistChannels: ["xqc"] } } },
    });
    await router.send(getSnapshot);
    serve.fail("kick");
    askedAgain();
    expect((await change).settings.platform.kick).toMatchObject({
      enabled: false,
      watchlistChannels: ["xqc"],
    });
  });

  it("asks again after a change that failed, as it may have been saved", async () => {
    const serve = await fakeServe();
    const { router } = serve;
    await router.send(getSnapshot);
    const release = serve.hold("kick", "getSnapshot", "before");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await new Promise((resolve) => setTimeout(resolve));
    // Saved, but the answer is lost.
    await serve.elsewhere("kick", kickOff);
    serve.fail("kick", () => new Error("connection lost"));
    await expect(router.send(kickOff)).rejects.toThrow("connection lost");
    serve.recover("kick");
    release();
    expect((await poll).settings.platform.kick.enabled).toBe(false);
  });

  it("does not fall back on a late snapshot from before the last one", async () => {
    const serve = await fakeServe();
    const { router } = serve;
    await router.send(getSnapshot);
    const release = serve.hold("kick", "getSnapshot", "after");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await new Promise((resolve) => setTimeout(resolve));
    await router.send(kickOff);
    serve.fail("kick", () => new Error("connection lost"));
    await expect(router.send(kickOff)).rejects.toThrow("connection lost");
    release();
    expect((await poll).settings.platform.kick.enabled).toBe(false);
  });

  it("ignores a late failure once the account has answered again", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    serve.fail("kick");
    const release = serve.hold("kick", "getSnapshot", "after");
    const poll = serve.router.send<RuntimeSnapshot>(getSnapshot);
    await new Promise((resolve) => setTimeout(resolve));
    serve.recover("kick");
    await serve.router.send(getSnapshot);
    release();
    expect((await poll).state.authHealth.kick.status).toBe("healthy");
    const merged = await serve.router.send<RuntimeSnapshot>(twitchSave);
    expect(merged.state.authHealth.kick.status).toBe("healthy");
  });

  it("keeps an account unavailable when an answer from before that arrives", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    const release = serve.hold("kick", "getSnapshot", "after");
    const poll = serve.router.send<RuntimeSnapshot>(getSnapshot);
    await new Promise((resolve) => setTimeout(resolve));
    serve.fail("kick");
    await serve.router.send(getSnapshot);
    release();
    expect((await poll).state.authHealth.kick).toEqual({ status: "unavailable" });
  });

  it("has a first snapshot even when a change was answered meanwhile", async () => {
    const { router, hold } = await fakeServe();
    const releases = [hold("twitch", "getSnapshot", "after"), hold("kick", "getSnapshot", "after")];
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await router.send({ type: "setTwitchExtensionEnabled", provider: "nopixel", enabled: true });
    for (const release of releases) release();
    const merged = await poll;
    expect(merged.state.campaigns.twitch).toHaveLength(1);
    expect(merged.state.campaigns.kick).toHaveLength(1);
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
    [{ type: "switchChannel", platform: "twitch", channel: "a" }, { outcome: "no_other_channel" }],
    [{ type: "dismissCriticalFailure", platform: "kick" }, null],
  ];

  it.each(byPlatform)("passes %j to its platform's account only, unchanged", async (message, r) => {
    const { router, sent } = await fakeServe();
    await expect(router.send(message)).resolves.toEqual(r);
    expect(sent).toEqual([[(message as { platform: Platform }).platform, message]]);
  });

  it("refuses an activity query that names no platform", async () => {
    // One cursor cannot page through two histories.
    const { router, sent } = await fakeServe();
    await expect(router.send({ type: "getActivity", category: "activity" })).rejects.toMatchObject({
      code: "invalid_message",
    });
    expect(sent).toEqual([]);
  });

  it("sends tickNow to both and answers with their merged snapshot", async () => {
    const { router, ids } = await fakeServe();
    const merged = await router.send<RuntimeSnapshot>({ type: "tickNow" });
    expect(ids()).toEqual(["twitch", "kick"]);
    expect(merged.settings.platform.kick.enabled).toBe(true);
  });

  it("clears both histories, and fails if either was not cleared", async () => {
    const serve = await fakeServe();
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
    const serve = await fakeServe();
    const message = { type: "testNotificationChannel", channel: "discord" } as const;
    await expect(serve.router.send(message)).resolves.toEqual({ ok: true });
    expect(serve.ids()).toEqual(["twitch"]);
    serve.sent.length = 0;
    serve.fail("twitch");
    await expect(serve.router.send(message)).resolves.toEqual({ ok: true });
    expect(serve.ids()).toEqual(["twitch", "kick"]);
  });

  it("sends a Twitch Extension's switch to Twitch", async () => {
    const { router, sent } = await fakeServe();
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
  it("rereads the list after an unknown account and asks the new one", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    serve.sent.length = 0;
    serve.replace("twitch", "twitch-2");
    const message = { type: "searchCategories", platform: "twitch", query: "a" } as const;
    await expect(serve.router.send(message)).resolves.toEqual({
      categories: [{ id: "twitch-2", name: "twitch-2" }],
    });
    expect(serve.sent).toEqual([
      ["twitch", message],
      ["twitch-2", message],
    ]);
    serve.sent.length = 0;
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(serve.ids().sort()).toEqual(["kick", "twitch-2"]);
    expect(merged.state.campaigns.twitch.map(({ id }) => id)).toEqual(["twitch-2-campaign"]);
  });

  // Every message that changes something of one account.
  const changes: Array<[string, RuntimeMessage]> = (
    [
      { type: "saveSettings", settingsPatch: { autoClaim: false }, accountPlatform: "kick" },
      {
        type: "saveSettings",
        settingsPatch: { platform: { kick: { watchlistChannels: ["a"] } } },
        tickAfterSave: true,
      },
      { type: "setPlatformEnabled", platform: "kick", enabled: false },
      { type: "setAutomation", platform: "kick", enabled: false },
      { type: "updateIdleWatchlist", platform: "kick", channel: "a", action: "add" },
      { type: "claimReward", platform: "kick", campaignId: "c", rewardId: "r" },
      { type: "removeCompletedCampaigns", platform: "kick", campaignIds: ["c"] },
      { type: "selectRewardLane", platform: "kick", campaignId: "c", track: "t", lane: "l" },
      { type: "switchChannel", platform: "kick", channel: "a" },
      { type: "dismissCriticalFailure", platform: "kick" },
      { type: "resumeAfterManualClose", platform: "kick" },
      { type: "clearActivity" },
      { type: "clearActivity", platform: "kick" },
    ] satisfies RuntimeMessage[]
  ).map((message) => [message.type, message]);
  const onKick2 = (sent: Array<[string, RuntimeMessage]>) =>
    sent.filter(([id, { type }]) => id === "kick-2" && type !== "getSnapshot");

  it.each(changes)("never sends %s to the new one", async (_type, message) => {
    const serve = await fakeServe();
    const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(accountKeys).toEqual({ twitch: "twitch", kick: "kick" });
    serve.replace("kick", "kick-2");
    // The list still has the old one, then no longer.
    for (let count = 0; count < 2; count += 1) {
      await expect(serve.router.send(message, accountKeys)).rejects.toMatchObject({
        code: "unknown_account",
      });
      expect(onKick2(serve.sent)).toEqual([]);
      const next = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      expect(next.accountKeys).toEqual({ twitch: "twitch", kick: "kick-2" });
      expect(next.state.campaigns.kick.map(({ id }) => id)).toEqual(["kick-2-campaign"]);
    }
    serve.sent.length = 0;
    await serve.router.send(message, { twitch: "twitch", kick: "kick-2" });
    expect(onKick2(serve.sent)).toEqual([["kick-2", expect.anything()]]);
  });

  // The popup shows the answer under the account it asked about, and a cursor is
  // one history's own.
  it.each([
    { type: "getActivity", platform: "kick", category: "activity", cursor: "kick-next" },
    { type: "getActivitySessions", platform: "kick" },
    { type: "exportDiagnostics", platform: "kick" },
  ] satisfies RuntimeMessage[])("never answers %j from the new one", async (message) => {
    const serve = await fakeServe();
    const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    serve.replace("kick", "kick-2");
    await serve.accounts(true);
    serve.sent.length = 0;
    await expect(serve.router.send(message, accountKeys)).rejects.toMatchObject({
      code: "unknown_account",
    });
    expect(serve.ids()).toEqual(["kick"]);
  });

  it("never sends a Twitch Extension's switch or option to the new one", async () => {
    const serve = await fakeServe();
    const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    serve.replace("twitch", "twitch-2");
    await serve.accounts(true);
    serve.sent.length = 0;
    for (const message of [
      { type: "setTwitchExtensionEnabled", provider: "nopixel", enabled: true },
      {
        type: "saveSettings",
        settingsPatch: { twitchExtensions: { nopixel: { autoOpenPacks: true } } },
        accountPlatform: "kick",
      },
    ] satisfies RuntimeMessage[])
      await expect(serve.router.send(message, accountKeys)).rejects.toMatchObject({
        code: "unknown_account",
      });
    expect(serve.ids()).toEqual(["twitch", "twitch"]);
  });

  it("saves shared settings through whichever account there is", async () => {
    const serve = await fakeServe();
    const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    serve.replace("twitch", "twitch-2");
    const saved = await serve.router.send<RuntimeSnapshot>(
      { type: "saveSettings", settingsPatch: { notifyRewardEarned: false } },
      accountKeys,
    );
    expect(saved.settings.notifyRewardEarned).toBe(false);
    expect(saved.accountKeys).toEqual({ twitch: "twitch-2", kick: "kick" });
  });

  it("sends a change nowhere when no account of the platform was shown", async () => {
    const serve = await fakeServe();
    serve.fail("kick");
    const { accountKeys, settings } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    // What is shown for Kick are defaults, and not an account's values.
    expect(settings.platform.kick.watchlistChannels).toEqual([]);
    expect(accountKeys).toEqual({ twitch: "twitch" });
    serve.recover("kick");
    serve.sent.length = 0;
    await expect(
      serve.router.send(
        {
          type: "saveSettings",
          settingsPatch: {
            notifyRewardEarned: false,
            platform: { twitch: { enabled: false }, kick: { watchlistChannels: ["a"] } },
          },
        },
        accountKeys,
      ),
    ).rejects.toMatchObject({ code: "account_unavailable" });
    expect(serve.sent).toEqual([]);
    // It is there with the next snapshot, and keeps its key while it is silent.
    for (const failing of [false, true]) {
      if (failing) serve.fail("kick");
      const next = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      expect(next.accountKeys).toEqual({ twitch: "twitch", kick: "kick" });
    }
  });

  it("never shows the old account's data beside the other platform's answer", async () => {
    const serve = await fakeServe();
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

  it.each([
    ["poll", "getSnapshot"],
    ["change", "setAutomation"],
  ] as const)(
    "ignores a late answer to a %s from the account that was replaced",
    async (_, type) => {
      const serve = await fakeServe();
      await serve.router.send(getSnapshot);
      const release = serve.hold("kick", type, "after");
      const late = serve.router.send<RuntimeSnapshot>(
        type === "getSnapshot" ? getSnapshot : kickOff,
      );
      await new Promise((resolve) => setTimeout(resolve));
      serve.replace("kick", "kick-2");
      const replaced = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      expect(replaced.accountKeys?.kick).toBe("kick-2");
      release();
      for (const merged of [await late, await serve.router.send<RuntimeSnapshot>(twitchSave)]) {
        expect(merged.accountKeys?.kick).toBe("kick-2");
        expect(merged.state.campaigns.kick.map(({ id }) => id)).toEqual(["kick-2-campaign"]);
      }
    },
  );

  it("gives up after one retry", async () => {
    const serve = await fakeServe();
    serve.fail("twitch", () => new ControlPlaneError(404, "unknown_account", "no such account"));
    const message = { type: "searchCategories", platform: "twitch", query: "a" } as const;
    await expect(serve.router.send(message)).rejects.toMatchObject({ code: "unknown_account" });
    expect(serve.ids()).toEqual(["twitch", "twitch"]);
  });

  it("treats a platform with no account as one that cannot answer", async () => {
    const serve = await fakeServe();
    serve.remove("kick");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.state.authHealth.kick).toEqual({ status: "unavailable" });
    expect(merged.state.campaigns.twitch).toHaveLength(1);
  });
});

describe("the account the user chose", () => {
  // A page that showed `twitch`, with `twitch-2` beside it.
  async function twoTwitch() {
    const serve = await fakeServe();
    serve.addTwitch("twitch-2");
    const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    serve.sent.length = 0;
    return { ...serve, accountKeys };
  }
  const campaigns = ({ state }: RuntimeSnapshot) => state.campaigns.twitch.map(({ id }) => id);
  const settled = () => new Promise((resolve) => setTimeout(resolve));
  const saveOwn = {
    type: "saveSettings",
    settingsPatch: { autoClaim: false, platform: { twitch: { watchlistChannels: ["shroud"] } } },
    accountPlatform: "twitch",
  } satisfies RuntimeMessage;

  it.each(Object.entries(RECIPIENTS))("gets %s", async (_type, [message]) => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.sent.length = 0;
    const about =
      message.type === "saveSettings"
        ? { ...message, settingsPatch: { platform: { twitch: { watchlistChannels: [] } } } }
        : "platform" in message
          ? { ...message, platform: "twitch" as const }
          : message;
    await serve.router.send(about);
    expect(serve.ids()).toContain("twitch-2");
    expect(serve.ids()).not.toContain("twitch");
  });

  it("is chosen without a message, and needs only its snapshot", async () => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await settled();
    expect(serve.sent).toEqual([]);
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(serve.sent).toEqual([
      ["twitch-2", getSnapshot],
      ["kick", getSnapshot],
    ]);
    expect(merged.accountKeys).toEqual({ twitch: "twitch-2", kick: "kick" });
    expect(campaigns(merged)).toEqual(["twitch-2-campaign"]);
    expect(merged.state.authHealth.twitch.login).toBe("twitch-2");
  });

  it("has nothing of the other one's before it answered", async () => {
    const serve = await twoTwitch();
    await serve.router.send(saveOwn);
    serve.choose("twitch-2");
    const known = serve.router.known();
    expect(known.accountKeys).toEqual({ kick: "kick" });
    expect(campaigns(known)).toEqual([]);
    expect(known.accountSettings?.twitch).toEqual(accountOwnSettings(DEFAULT_SETTINGS));
    expect(known.settings.platform.twitch).toEqual({
      ...DEFAULT_SETTINGS.platform.twitch,
      enabled: true,
    });
    // Nobody has asked it yet, so it is not unavailable either.
    expect(known.state.authHealth.twitch).toEqual({ status: "checking" });
    expect(known.state.campaigns.kick.map(({ id }) => id)).toEqual(["kick-campaign"]);
  });

  it.each([
    ["poll", getSnapshot],
    ["change", saveOwn],
    ["refresh", { type: "tickNow" }],
  ] as const)("is not replaced by a late answer to a %s", async (_name, message) => {
    const serve = await twoTwitch();
    const release = serve.hold("twitch", message.type, "after");
    const late = serve.router.send<RuntimeSnapshot>(message, serve.accountKeys);
    await settled();
    serve.choose("twitch-2");
    const chosen = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    release();
    for (const answer of [await late, serve.router.known()]) {
      expect(answer.accountKeys).toEqual({ twitch: "twitch-2", kick: "kick" });
      expect(answer.state.campaigns).toEqual(chosen.state.campaigns);
      expect(answer.accountSettings).toEqual(chosen.accountSettings);
      expect(answer.settings.platform).toEqual(chosen.settings.platform);
    }
  });

  it.each([
    ["poll", getSnapshot, unavailable],
    ["poll", getSnapshot, () => new ControlPlaneError(404, "unknown_account", "gone")],
    ["change", saveOwn, unavailable],
  ] as const)("is not unavailable when a %s of the other one fails late", async (...row) => {
    const [, message, failure] = row;
    const serve = await twoTwitch();
    serve.fail("twitch", failure);
    const release = serve.hold("twitch", message.type, "after");
    const late = serve.router
      .send<RuntimeSnapshot>(message, serve.accountKeys)
      .catch(() => undefined);
    await settled();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    release();
    await late;
    const known = serve.router.known();
    expect(known.state.authHealth.twitch).toEqual({ status: "healthy", login: "twitch-2" });
    expect(campaigns(known)).toEqual(["twitch-2-campaign"]);
  });

  it("is shown as last known at once when the user goes back, and asked again", async () => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.sent.length = 0;
    serve.choose("twitch");
    const known = serve.router.known();
    expect(serve.sent).toEqual([]);
    expect(known.accountKeys).toEqual({ twitch: "twitch", kick: "kick" });
    expect(campaigns(known)).toEqual(["twitch-campaign"]);
    await serve.elsewhere("twitch", saveOwn);
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(serve.ids()).toEqual(["twitch", "kick"]);
    expect(merged.accountSettings?.twitch.autoClaim).toBe(false);
  });

  it.each(["before", "after"] as const)(
    "gets no save made for the other one, chosen %s it is sent",
    async (when) => {
      const serve = await twoTwitch();
      const release = serve.hold("twitch", "saveSettings", "after");
      if (when === "before") serve.choose("twitch-2");
      const save = serve.router.send<RuntimeSnapshot>(saveOwn, serve.accountKeys);
      await settled();
      if (when === "after") serve.choose("twitch-2");
      release();
      const answer = await save;
      expect(serve.sent.filter(([, { type }]) => type === "saveSettings")).toEqual([
        ["twitch", { type: "saveSettings", settingsPatch: saveOwn.settingsPatch }],
      ]);
      expect(answer.accountKeys?.twitch).toBe("twitch-2");
      expect(answer.accountSettings?.twitch.autoClaim).toBe(true);
      expect(answer.settings.platform.twitch.watchlistChannels).toEqual([]);
      serve.choose("twitch");
      const back = serve.router.known();
      expect(back.accountSettings?.twitch.autoClaim).toBe(false);
      expect(back.settings.platform.twitch.watchlistChannels).toEqual(["shroud"]);
    },
  );

  it("shares a setting saved through the other one, without a request of its own", async () => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.choose("twitch");
    serve.sent.length = 0;
    const saved = await serve.router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
    });
    expect(saved.settings.notifyRewardEarned).toBe(false);
    serve.choose("twitch-2");
    expect(serve.router.known().settings.notifyRewardEarned).toBe(false);
    expect(serve.ids()).toEqual(["twitch"]);
  });

  it("keeps a shared setting through an older answer of an account that went off screen", async () => {
    const serve = await twoTwitch();
    const release = serve.hold("twitch", "getSnapshot", "after");
    const late = serve.router.send(getSnapshot);
    await settled();
    serve.choose("twitch-2");
    await serve.elsewhere("kick", {
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
    });
    await serve.router.send(getSnapshot);
    release();
    await late;
    expect(serve.router.known().settings.notifyRewardEarned).toBe(false);
  });

  it("is the platform's next one once it is gone, and no request fails", async () => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.remove("twitch-2");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.accountKeys?.twitch).toBe("twitch");
    expect(campaigns(merged)).toEqual(["twitch-campaign"]);
    expect(merged.state.authHealth.twitch.status).toBe("healthy");
  });

  it("is the account it repeats, once serve stops it for that", async () => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.repeat("twitch-2", "twitch");
    const merged = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    expect(merged.accountKeys?.twitch).toBe("twitch");
    expect(merged.state.authHealth.twitch).toEqual({ status: "healthy", login: "twitch" });
  });

  it("stays on screen when its engine fails, and shared settings go through another", async () => {
    const serve = await twoTwitch();
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.fail("twitch-2");
    serve.fail("kick");
    serve.sent.length = 0;
    const saved = await serve.router.send<RuntimeSnapshot>({
      type: "saveSettings",
      settingsPatch: { notifyRewardEarned: false },
    });
    expect(serve.ids().filter((id) => id === "twitch")).toEqual(["twitch"]);
    expect(saved.settings.notifyRewardEarned).toBe(false);
    expect(saved.accountKeys?.twitch).toBe("twitch-2");
    expect(campaigns(saved)).toEqual(["twitch-2-campaign"]);
    const own = { ...saveOwn, settingsPatch: { autoClaim: false } };
    await expect(serve.router.send(own)).rejects.toMatchObject({ code: "account_unavailable" });
  });
});

// Requests that overlap a change, where what is known of an account is older than
// the last thing the user did or saw.
describe("what an account last answered", () => {
  const nopixelOn = {
    type: "setTwitchExtensionEnabled",
    provider: "nopixel",
    enabled: true,
  } as const;
  const settled = () => new Promise((resolve) => setTimeout(resolve));

  it.each([
    ["that answers with a snapshot", kickOff],
    ["that does not", nopixelOn],
  ] as const)(
    "is not shown again after its return when a change of another one %s is answered meanwhile",
    async (_name, message) => {
      const serve = await fakeServe();
      serve.addTwitch("twitch-2");
      serve.choose("twitch-2");
      await serve.router.send(getSnapshot);
      serve.choose("twitch");
      const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
      await serve.elsewhere("twitch-2", {
        type: "saveSettings",
        settingsPatch: { autoClaim: false, platform: { twitch: { enabled: false } } },
      });

      const change = serve.hold(message === kickOff ? "kick" : "twitch", message.type, "after");
      const changed = serve.router.send(message, accountKeys);
      await settled();
      const look = serve.hold("twitch-2", "getSnapshot", "after");
      serve.choose("twitch-2");
      const back = serve.router.send<RuntimeSnapshot>(getSnapshot);
      await settled();
      change();
      await changed;
      look();
      const shown = await back;
      expect(shown.accountKeys?.twitch).toBe("twitch-2");
      expect(shown.accountSettings?.twitch.autoClaim).toBe(false);
      expect(shown.settings.platform.twitch.enabled).toBe(false);
    },
  );

  it("is read until no change is answered meanwhile, once it is on screen again", async () => {
    const serve = await fakeServe();
    serve.addTwitch("twitch-2");
    serve.choose("twitch-2");
    await serve.router.send(getSnapshot);
    serve.choose("twitch");
    const { accountKeys } = await serve.router.send<RuntimeSnapshot>(getSnapshot);
    serve.choose("twitch-2");
    const looks = [1, 2].map(() => serve.hold("twitch-2", "getSnapshot", "after"));
    const back = serve.router.send<RuntimeSnapshot>(getSnapshot);
    for (const release of looks) {
      await settled();
      await serve.router.send(nopixelOn, accountKeys);
      release();
    }
    await serve.elsewhere("twitch-2", {
      type: "saveSettings",
      settingsPatch: { autoClaim: false },
    });
    expect((await back).accountSettings?.twitch.autoClaim).toBe(false);
  });

  it.each(["twitch", "kick"])(
    "does not undo a Twitch Extension toggle answered while %s is slow",
    async (slow) => {
      const serve = await fakeServe();
      await serve.router.send(getSnapshot);
      const release = serve.hold(slow, "getSnapshot", "after");
      const look = serve.router.send<RuntimeSnapshot>(getSnapshot);
      await settled();
      await serve.router.send(nopixelOn);
      release();
      expect((await look).accountSettings?.twitch.twitchExtensions.nopixel.enabled).toBe(true);
    },
  );

  it("does not undo a Twitch Extension toggle in the answer to the other platform's change", async () => {
    const serve = await fakeServe();
    await serve.router.send(getSnapshot);
    await serve.router.send(nopixelOn);
    serve.sent.length = 0;
    const answer = await serve.router.send<RuntimeSnapshot>(kickOff);
    expect(answer.accountSettings?.twitch.twitchExtensions.nopixel.enabled).toBe(true);
    // Only what changed without a snapshot is read again, and once.
    expect(serve.ids()).toEqual(["kick", "twitch"]);
    await serve.router.send(kickOff);
    expect(serve.ids()).toEqual(["kick", "twitch", "kick"]);
  });
});

// serve answers a poll with nothing but "unchanged" when the app holds the
// snapshot already. It then counts as that snapshot, asked for when the poll was.
describe("an account that says its snapshot did not change", () => {
  const campaignOf = ({ state }: RuntimeSnapshot, platform: Platform) =>
    state.campaigns[platform].map(({ id }) => id);

  it("shows what it last answered", async () => {
    const { router, unchanged } = await fakeServe();
    const first = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(unchanged()).toBe(0);
    expect(await router.send(getSnapshot)).toEqual(first);
    expect(unchanged()).toBe(2);
  });

  it("does not take back a change that was answered before it came", async () => {
    const { router, hold, unchanged } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("kick", "getSnapshot", "after");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    await vi.waitFor(() => expect(unchanged()).toBe(1));
    await router.send(kickOff);
    release();
    expect((await poll).settings.platform.kick.enabled).toBe(false);
    expect(unchanged()).toBe(2);
    expect(router.known().settings.platform.kick.enabled).toBe(false);
    const next = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(next.settings.platform.kick.enabled).toBe(false);
  });

  it("does not show under the account chosen before it came", async () => {
    const serve = await fakeServe();
    serve.addTwitch("twitch-2");
    const { router, choose, hold, unchanged } = serve;
    await router.send(getSnapshot);
    const release = hold("twitch", "getSnapshot", "after");
    const poll = router.send<RuntimeSnapshot>(getSnapshot);
    // The first one is asked before the other is chosen.
    await vi.waitFor(() => expect(unchanged()).toBe(1));
    choose("twitch-2");
    const chosen = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(campaignOf(chosen, "twitch")).toEqual(["twitch-2-campaign"]);
    const before = unchanged();
    release();
    expect(campaignOf(await poll, "twitch")).toEqual(["twitch-2-campaign"]);
    expect(unchanged()).toBe(before + 1);
    expect(campaignOf(router.known(), "twitch")).toEqual(["twitch-2-campaign"]);

    // Back on the first one, which kept its own.
    choose("twitch");
    const back = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(campaignOf(back, "twitch")).toEqual(["twitch-campaign"]);
  });

  it("is the snapshot of when it was asked, though a newer one came meanwhile", async () => {
    const { router, hold, elsewhere, unchanged } = await fakeServe();
    await router.send(getSnapshot);
    const release = hold("twitch", "getSnapshot", "after");
    const late = router.send<RuntimeSnapshot>(getSnapshot);
    await vi.waitFor(() => expect(unchanged()).toBe(1));
    await elsewhere("twitch", {
      type: "removeCompletedCampaigns",
      platform: "twitch",
      campaignIds: ["twitch-campaign"],
    });
    const newer = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(campaignOf(newer, "twitch")).toEqual([]);
    release();
    expect(campaignOf(await late, "twitch")).toEqual([]);
    expect(campaignOf(router.known(), "twitch")).toEqual([]);
  });

  it("answers for itself after a time without an engine", async () => {
    const { router, fail, recover, unchanged } = await fakeServe();
    await router.send(getSnapshot);
    fail("kick");
    const silent = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(silent.state.authHealth.kick.status).toBe("unavailable");
    recover("kick");
    const before = unchanged();
    const again = await router.send<RuntimeSnapshot>(getSnapshot);
    expect(unchanged()).toBe(before + 2);
    expect(again.state.authHealth.kick.status).toBe("healthy");
  });
});

describe("a serve with no accounts at all", () => {
  it.each([getSnapshot, { type: "tickNow" }] as const)(
    "answers %j with the defaults",
    async (m) => {
      const serve = await fakeServe();
      serve.remove("twitch");
      serve.remove("kick");
      await serve.accounts(true);
      const merged = await serve.router.send<RuntimeSnapshot>(m);
      expect(serve.sent).toEqual([]);
      expect(merged.settings).toEqual({
        ...DEFAULT_SETTINGS,
        platform: {
          twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: false },
          kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: false },
        },
      });
      expect(merged.accountKeys).toEqual({});
      expect(merged.state.campaigns).toEqual({ twitch: [], kick: [] });
    },
  );
});
