import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import type {
  ChannelPointsBalances,
  ExtensionSettings,
  Platform,
  SchedulerState,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { ChannelPointsBalanceRead } from "@lurkloot/core/adapter";
import { CHANNEL_POINTS_BALANCE_ALARM_NAME } from "@lurkloot/core/controller";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { DEFAULT_STATE } from "../../src/core/storage";
import {
  allDiagnostics,
  channel,
  deferred,
  farming,
  harness,
  notFarming,
} from "../helpers/backgroundController";

// The channel points balance service (#1455): its own job reads the account's
// balance on each Watchlist channel, one channel at a time and about once an
// hour, for the Watchlist and its goals. No tick waits on it, and only it writes
// the balances.

type Env = ReturnType<typeof harness>;

const MINUTE = 60_000;
const START = Date.parse("2026-12-24T12:00:00.000Z");
const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();

function watching(
  channels: Partial<Record<Platform, string[]>>,
  settings: ExtensionSettings = farming(DEFAULT_SETTINGS),
): ExtensionSettings {
  return {
    ...settings,
    platform: {
      ...settings.platform,
      twitch: { ...settings.platform.twitch, watchlistChannels: channels.twitch ?? [] },
      kick: { ...settings.platform.kick, watchlistChannels: channels.kick ?? [] },
    },
  };
}

function state(extra: Partial<SchedulerState> = {}): SchedulerState {
  return {
    ...structuredClone(DEFAULT_STATE),
    authHealth: {
      twitch: { status: "healthy", accountId: "42" },
      kick: { status: "healthy", accountId: "7" },
    },
    ...extra,
  };
}

const stored = (platform: Platform, list: Partial<ChannelPointsBalances>) => ({
  channelPointsBalances: {
    [platform]: { accountId: platform === "twitch" ? "42" : "7", channels: {}, ...list },
  },
});

function stubRead(
  env: Env,
  platform: Platform,
  read: (login: string) => Promise<ChannelPointsBalanceRead> = async () => ({
    outcome: "balance",
    points: 100,
  }),
) {
  const stub = vi.fn(async (login: string, _options?: { signal?: AbortSignal }) => read(login));
  env[platform].fetchChannelPointsBalance = stub;
  return stub;
}

const runJob = (env: Env) => env.controller.runJob(CHANNEL_POINTS_BALANCE_ALARM_NAME);
const balances = (env: Env, platform: Platform) => env.state.channelPointsBalances?.[platform];
const channelNames = (count: number) =>
  Array.from({ length: count }, (_, index) => `channel${String(index).padStart(2, "0")}`);

// Wakes the job once a minute, as the host's alarm does.
async function drive(env: Env, minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    await runJob(env);
    vi.setSystemTime(Date.now() + MINUTE);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Channel points balance job", () => {
  it("is ensured with the cadence jobs, every minute", async () => {
    const env = harness(farming(DEFAULT_SETTINGS));
    await env.controller.ensureCadenceJobs();
    expect(env.deps.createAlarm).toHaveBeenCalledWith(CHANNEL_POINTS_BALANCE_ALARM_NAME, {
      periodInMinutes: 1,
    });
  });

  it("stores a balance, a zero and a channel without points for each platform", async () => {
    const env = harness(watching({ twitch: ["Dano", "empty"], kick: ["nobody"] }), {
      initialState: state(),
    });
    stubRead(env, "twitch", async (login) => ({
      outcome: "balance",
      points: login === "dano" ? 12_345 : 0,
      channelId: `${login}-id`,
      accountId: "42",
    }));
    stubRead(env, "kick", async () => ({ outcome: "none" }));

    await runJob(env);

    expect(env.state.channelPointsBalances).toEqual({
      twitch: {
        accountId: "42",
        channels: {
          dano: { checkedAt: at(0), fetchedAt: at(0), points: 12_345, channelId: "dano-id" },
          empty: { checkedAt: at(0), fetchedAt: at(0), points: 0, channelId: "empty-id" },
        },
      },
      kick: {
        accountId: "7",
        channels: { nobody: { checkedAt: at(0), fetchedAt: at(0), noPoints: true } },
      },
    });
  });

  it("reaches the popup's snapshot, also after the stored state is loaded again", async () => {
    const env = harness(watching({ kick: ["dano"] }), { initialState: state() });
    stubRead(env, "kick");
    await runJob(env);

    const snapshot = (await env.controller.handleMessage({
      type: "getSnapshot",
    })) as RuntimeSnapshot;
    const expected = balances(env, "kick");
    expect(expected?.channels.dano?.points).toBe(100);
    expect(snapshot.state.channelPointsBalances?.kick).toEqual(expected);
    const reloaded = mergeSchedulerState(JSON.parse(JSON.stringify(env.state)) as SchedulerState);
    expect(reloaded.channelPointsBalances?.kick).toEqual(expected);
  });

  it("never runs inside a tick, and a tick keeps what is stored", async () => {
    const env = harness(watching({ kick: ["dano"] }), { initialState: state() });
    env.kick.checkAuthHealth = vi.fn(async () => ({ status: "healthy" as const, accountId: "7" }));
    const read = stubRead(env, "kick");
    await runJob(env);
    const before = balances(env, "kick");

    await env.controller.tick(["kick"]);

    expect(read).toHaveBeenCalledOnce();
    expect(balances(env, "kick")).toEqual(before);
  });

  it("does not hold a tick while a read is out, and keeps the read when the tick commits first", async () => {
    const env = harness(watching({ kick: ["dano"] }), { initialState: state() });
    env.kick.checkAuthHealth = vi.fn(async () => ({ status: "healthy" as const, accountId: "7" }));
    const answer = deferred<ChannelPointsBalanceRead>();
    const read = stubRead(env, "kick", () => answer.promise);

    const reading = runJob(env);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await env.controller.tick(["kick"]);
    answer.resolve({ outcome: "balance", points: 5 });
    await reading;

    expect(balances(env, "kick")?.channels.dano?.points).toBe(5);
  });
});

describe("What the balance reads cost", () => {
  // The Watchlist holds 30 channels at most; 50 shows that a longer one would
  // still be spread out.
  it.each([
    ["twitch", 5],
    ["twitch", 50],
    ["kick", 5],
    ["kick", 50],
  ] as const)(
    "asks %s about each of %i channels once an hour, one at a time",
    async (platform, count) => {
      const hours = 6;
      const env = harness(watching({ [platform]: channelNames(count) }), {
        initialState: state(),
      });
      const perMinute = new Map<number, number>();
      let out = 0;
      let mostAtOnce = 0;
      const read = stubRead(env, platform, async () => {
        out += 1;
        mostAtOnce = Math.max(mostAtOnce, out);
        const minute = Math.floor(Date.now() / MINUTE);
        perMinute.set(minute, (perMinute.get(minute) ?? 0) + 1);
        await Promise.resolve();
        out -= 1;
        return { outcome: "balance", points: 100 };
      });

      await drive(env, hours * 60);

      expect(read.mock.calls.length).toBe(count * hours);
      expect(mostAtOnce).toBe(1);
      expect(Math.max(...perMinute.values())).toBe(5);
    },
  );

  it("writes nothing on the wakes in between", async () => {
    // The problem alerts (#1449) note each account once, in a commit of their own.
    const problemAlerts = { twitch: { account: { id: "42" } }, kick: { account: { id: "7" } } };
    const env = harness(watching({ twitch: ["dano"], kick: ["dano"] }), {
      initialState: state({ problemAlerts }),
    });
    stubRead(env, "twitch");
    stubRead(env, "kick");
    await runJob(env);
    env.deps.saveState.mockClear();
    vi.setSystemTime(START + MINUTE);

    await drive(env, 59);

    expect(env.deps.saveState).not.toHaveBeenCalled();
  });

  it("asks nothing while the platform is off, signed out, unsure who is signed in, or paused", async () => {
    const watchlist = { kick: ["dano"] };
    const cases: Array<[string, ExtensionSettings, SchedulerState]> = [
      ["off", watching(watchlist, notFarming(DEFAULT_SETTINGS)), state()],
      ...(["missing_credentials", "invalid_credentials", "unavailable", "blocked"] as const).map(
        (status): [string, ExtensionSettings, SchedulerState] => [
          status,
          watching(watchlist),
          state({ authHealth: { twitch: { status }, kick: { status, accountId: "7" } } }),
        ],
      ),
      [
        "no account id",
        watching(watchlist),
        state({ authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } } }),
      ],
    ];
    for (const [name, settings, initialState] of cases) {
      const env = harness(settings, { initialState });
      const read = stubRead(env, "kick");
      await drive(env, 120);
      expect(read, name).not.toHaveBeenCalled();
    }
  });

  it("asks nothing during the daily pause and picks up after it", async () => {
    const settings: ExtensionSettings = {
      ...watching({ kick: ["dano"] }),
      watchPauseSchedule: { enabled: true, start: "11:00", end: "14:00", timeZone: "UTC" },
    };
    const env = harness(settings, { initialState: state() });
    const read = stubRead(env, "kick");

    await drive(env, 119);
    expect(read).not.toHaveBeenCalled();
    await drive(env, 3);
    expect(read).toHaveBeenCalledOnce();
  });

  it("stops part way through a run when the platform is turned off", async () => {
    const env = harness(watching({ kick: channelNames(5) }), { initialState: state() });
    const read = stubRead(env, "kick", async () => {
      env.deps.loadSettings.mockResolvedValue(
        watching({ kick: channelNames(5) }, notFarming(DEFAULT_SETTINGS)),
      );
      return { outcome: "balance", points: 1 };
    });

    await runJob(env);

    expect(read).toHaveBeenCalledOnce();
  });

  it("does not ask about a channel whose points are known to be off", async () => {
    const env = harness(watching({ twitch: ["off", "on"] }), {
      initialState: state({
        watchlistStatus: {
          twitch: {
            lastCheckedAt: at(0),
            channels: { off: { checkedAt: at(0), pointsEnabled: false } },
          },
        },
      }),
    });
    const read = stubRead(env, "twitch");

    await drive(env, 120);

    expect(new Set(read.mock.calls.map(([login]) => login))).toEqual(new Set(["on"]));
  });

  it("does not ask an adapter without balances", async () => {
    const env = harness(watching({ kick: ["dano"] }), { initialState: state() });
    await drive(env, 3);
    expect(env.deps.saveState).not.toHaveBeenCalled();
  });

  it("asks a few times an hour at most when the balances cannot be stored", async () => {
    const env = harness(watching({ kick: channelNames(10) }), {
      initialState: state(),
      saveState: async () => {
        throw new Error("storage is full");
      },
    });
    const read = stubRead(env, "kick");

    await drive(env, 6 * 60);

    expect(read.mock.calls.length).toBeLessThanOrEqual(6 * 5);
  });
});

describe("Balance reads that fail", () => {
  it("keeps the last balance and when it was read", async () => {
    const env = harness(watching({ kick: ["dano"] }), {
      initialState: state(
        stored("kick", {
          channels: { dano: { checkedAt: at(-60), fetchedAt: at(-60), points: 900 } },
        }),
      ),
    });
    stubRead(env, "kick", async () => {
      throw new SafeFetchError({ kind: "http_error", status: 502 });
    });

    await runJob(env);

    expect(balances(env, "kick")).toEqual({
      accountId: "7",
      retryAt: at(10),
      channels: { dano: { checkedAt: at(0), fetchedAt: at(-60), points: 900 } },
    });
  });

  it("does not let one failing channel keep the others from being read", async () => {
    const names = ["broken", ...channelNames(9)];
    const env = harness(watching({ kick: names }), { initialState: state() });
    const read = stubRead(env, "kick", async (login) => {
      if (login === "broken") throw new SafeFetchError({ kind: "http_error", status: 500 });
      return { outcome: "balance", points: 3 };
    });

    await drive(env, 15);
    expect(
      channelNames(9).every((login) => balances(env, "kick")?.channels[login]?.points === 3),
    ).toBe(true);

    await drive(env, 6 * 60 - 15);
    const asked = (login: string) => read.mock.calls.filter(([name]) => name === login).length;
    // Never read, so asked again whenever the hold after its failure ends.
    expect(asked("broken")).toBeLessThanOrEqual(6 * 6);
    for (const login of channelNames(9)) {
      expect(asked(login)).toBeGreaterThanOrEqual(5);
      expect(asked(login)).toBeLessThanOrEqual(6);
    }
  });

  it("asks again about a channel never read once the hold ends, behind the ones never asked", async () => {
    const env = harness(watching({ kick: ["added", "first", "second"] }), {
      initialState: state(),
    });
    let failures = 1;
    const read = stubRead(env, "kick", async () => {
      if (failures-- > 0) throw new SafeFetchError({ kind: "http_error", status: 502 });
      return { outcome: "balance", points: 5 };
    });

    await drive(env, 10);
    expect(read).toHaveBeenCalledOnce();
    await runJob(env);

    expect(read.mock.calls.map(([login]) => login)).toEqual(["added", "first", "second", "added"]);
    expect(balances(env, "kick")?.channels.added?.points).toBe(5);
    await drive(env, 59);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("asks once an hour while the platform refuses, and never touches health or backoff", async () => {
    const env = harness(watching({ kick: channelNames(30) }), { initialState: state() });
    const read = stubRead(env, "kick", async () => ({
      outcome: "refused",
      reason: "HTTP 403 Request blocked by security policy",
    }));
    const { authHealth, criticalHealth, sessions } = structuredClone(env.state);

    await drive(env, 12 * 60);

    expect(read.mock.calls.length).toBe(12);
    expect(env.state.authHealth).toEqual(authHealth);
    expect(env.state.criticalHealth).toEqual(criticalHealth);
    expect(env.state.sessions).toEqual(sessions);

    expect(allDiagnostics(env).every(({ level }) => level === "debug")).toBe(true);
  });

  it("asks at most every ten minutes while every read fails", async () => {
    const env = harness(watching({ twitch: channelNames(30) }), { initialState: state() });
    const read = stubRead(env, "twitch", async () => {
      throw new Error("network error");
    });

    await drive(env, 12 * 60);

    expect(read.mock.calls.length).toBeLessThanOrEqual(12 * 6);
  });

  it("holds across a restart, and starts again once a read works", async () => {
    const env = harness(watching({ kick: ["dano"] }), {
      initialState: state(stored("kick", { retryAt: at(30) })),
    });
    const read = stubRead(env, "kick");

    await drive(env, 30);
    expect(read).not.toHaveBeenCalled();
    await runJob(env);

    expect(read).toHaveBeenCalledOnce();
    expect(balances(env, "kick")).toEqual({
      accountId: "7",
      channels: { dano: { checkedAt: at(30), fetchedAt: at(30), points: 100 } },
    });
  });

  it("ignores a hold further away than it could have set, after a clock rollback", async () => {
    const env = harness(watching({ kick: ["dano"] }), {
      initialState: state(stored("kick", { retryAt: at(48 * 60) })),
    });
    const read = stubRead(env, "kick");
    await runJob(env);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(["twitch", "kick"] as const)(
    "stores what it reads on %s after the clock moved back, and keeps to once an hour",
    async (platform) => {
      const names = channelNames(5);
      const env = harness(watching({ [platform]: names }), { initialState: state() });
      let points = 100;
      const read = stubRead(env, platform, async () => ({ outcome: "balance", points }));
      await runJob(env);
      read.mockClear();
      points = 200;
      vi.setSystemTime(START - 180 * MINUTE);

      await drive(env, 6 * 60);

      expect(read.mock.calls.length).toBe(5 * 6);
      for (const login of names)
        expect(balances(env, platform)?.channels[login]).toEqual({
          checkedAt: at(120),
          fetchedAt: at(120),
          points: 200,
        });
    },
  );

  it("does not let a failing channel hold back the others after the clock moved back", async () => {
    const names = channelNames(5);
    const env = harness(watching({ kick: ["broken", ...names] }), { initialState: state() });
    const read = stubRead(env, "kick", async (login) => {
      if (login === "broken") throw new SafeFetchError({ kind: "http_error", status: 500 });
      return { outcome: "balance", points: 3 };
    });
    await drive(env, 12);
    read.mockClear();
    vi.setSystemTime(START - 180 * MINUTE);

    await drive(env, 30);

    const asked = read.mock.calls.map(([login]) => login);
    for (const login of names) expect(asked.filter((name) => name === login)).toHaveLength(1);
    expect(asked.filter((name) => name === "broken").length).toBeLessThanOrEqual(3);
  });

  it("gives up on a read that never answers", async () => {
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const env = harness(watching({ kick: ["dano"] }), { initialState: state() });
    const read = stubRead(env, "kick", () => new Promise(() => undefined));

    const run = runJob(env);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    timeout.abort(new Error("timed out"));
    await run;

    expect(balances(env, "kick")?.channels.dano).toEqual({
      checkedAt: expect.any(String),
    });
    expect(balances(env, "kick")?.retryAt).toBeDefined();
  });
});

describe("Whose balances and which channels", () => {
  const known = { checkedAt: at(-5), fetchedAt: at(-5), points: 900 };

  it("drops a channel that left the Watchlist, without asking anything", async () => {
    const env = harness(watching({ kick: ["dano"] }), {
      initialState: state(stored("kick", { channels: { dano: known, gone: known } })),
    });
    const read = stubRead(env, "kick");

    await runJob(env);

    expect(balances(env, "kick")?.channels).toEqual({ dano: known });
    expect(read).not.toHaveBeenCalled();
  });

  it("drops everything once the Watchlist is empty, also with the platform off", async () => {
    const env = harness(watching({}, notFarming(DEFAULT_SETTINGS)), {
      initialState: state(stored("kick", { channels: { dano: known } })),
    });
    await runJob(env);
    expect(balances(env, "kick")).toBeUndefined();
  });

  it("does not bring back a channel removed while it was being read", async () => {
    const env = harness(watching({ kick: ["dano", "gone"] }), { initialState: state() });
    stubRead(env, "kick", async (login) => {
      if (login === "gone") env.deps.loadSettings.mockResolvedValue(watching({ kick: ["dano"] }));
      return { outcome: "balance", points: 1 };
    });

    await runJob(env);

    expect(Object.keys(balances(env, "kick")?.channels ?? {})).toEqual(["dano"]);
  });

  it("never carries a balance over to another account", async () => {
    const env = harness(watching({ kick: ["dano"] }), {
      initialState: state(
        stored("kick", { accountId: "1", retryAt: at(30), channels: { dano: known } }),
      ),
    });
    stubRead(env, "kick", async () => ({ outcome: "balance", points: 1 }));

    await runJob(env);

    expect(balances(env, "kick")).toEqual({
      accountId: "7",
      channels: { dano: { checkedAt: at(0), fetchedAt: at(0), points: 1 } },
    });
  });

  it("keeps the balances while the sign-in cannot be checked", async () => {
    const env = harness(watching({ kick: ["dano"] }), {
      initialState: state({
        ...stored("kick", { channels: { dano: known } }),
        authHealth: { twitch: { status: "unavailable" }, kick: { status: "unavailable" } },
      }),
    });
    await runJob(env);
    expect(balances(env, "kick")?.channels.dano).toEqual(known);
  });

  it("discards a read that belongs to another account, or that ends after the account changed", async () => {
    const other = harness(watching({ twitch: ["dano"] }), { initialState: state() });
    stubRead(other, "twitch", async () => ({ outcome: "balance", points: 1, accountId: "99" }));
    await runJob(other);
    expect(balances(other, "twitch")?.channels.dano?.points).toBeUndefined();

    const changed = harness(watching({ kick: ["dano"] }), { initialState: state() });
    stubRead(changed, "kick", async () => {
      changed.state.authHealth.kick = { status: "healthy", accountId: "8" };
      return { outcome: "balance", points: 1 };
    });
    await runJob(changed);
    expect(balances(changed, "kick")).toBeUndefined();
  });

  it("writes nothing for a read that a shutdown cut off", async () => {
    const env = harness(watching({ kick: ["dano"] }), { initialState: state() });
    const read = stubRead(env, "kick", () => new Promise(() => undefined));
    const run = runJob(env);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    env.deps.saveState.mockClear();

    await env.controller.shutdown();
    await run;

    expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(env.deps.saveState).not.toHaveBeenCalled();
    await runJob(env);
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("Balances the platform sends by itself", () => {
  const watched = { ...channel("twitch"), username: "Dano", channelId: "77" };

  function watchingEnv(extra: Partial<SchedulerState> = {}, watchlist = ["dano"]) {
    const env = harness(watching({ twitch: watchlist }), {
      initialState: state({
        ...extra,
        sessions: {
          ...structuredClone(DEFAULT_STATE.sessions),
          twitch: {
            platform: "twitch",
            status: "watching",
            channel: watched,
            offlineChecks: 0,
          },
        },
      }),
    });
    env.twitch.checkAuthHealth = vi.fn(async () => ({
      status: "healthy" as const,
      accountId: "42",
    }));
    env.twitch.checkChannel = vi.fn(async (candidate) => ({
      live: true,
      categoryMatches: true,
      candidate,
    }));
    return env;
  }

  const claimJob = async (env: Env) => {
    await env.controller.runJob("lurkloot.twitch-channel-points");
    await env.controller.settleBackgroundWork();
  };

  it("takes the balance from the bonus chest check, so the channel is never asked about", async () => {
    const env = watchingEnv();
    let points = 500;
    env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
      options?.onBalance?.({ login: "dano", channelId: "77", accountId: "42", points });
      return false;
    });
    const read = stubRead(env, "twitch");

    await claimJob(env);
    expect(balances(env, "twitch")?.channels.dano).toEqual({
      checkedAt: at(0),
      fetchedAt: at(0),
      points: 500,
      channelId: "77",
    });

    env.deps.saveState.mockClear();
    for (let minute = 0; minute < 180; minute += 1) {
      vi.setSystemTime(START + minute * MINUTE);
      if (minute === 100) points = 550;
      await claimJob(env);
      await runJob(env);
    }
    expect(read).not.toHaveBeenCalled();
    expect(balances(env, "twitch")?.channels.dano?.points).toBe(550);
    // The change, and a stamp now and then; not one write per check.
    expect(env.deps.saveState.mock.calls.length).toBeLessThanOrEqual(7);
  });

  it("ignores a balance of another account or of a channel outside the Watchlist", async () => {
    const env = watchingEnv({}, ["other"]);
    env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
      options?.onBalance?.({ login: "dano", channelId: "77", accountId: "42", points: 5 });
      options?.onBalance?.({ login: "other", channelId: "78", accountId: "99", points: 5 });
      return false;
    });
    await claimJob(env);
    expect(balances(env, "twitch")).toBeUndefined();
    expect(env.deps.saveState).not.toHaveBeenCalled();
  });

  it("alerts once for a live balance crossing and ignores repeated events", async () => {
    const env = watchingEnv(
      stored("twitch", {
        channels: { dano: { checkedAt: at(-5), fetchedAt: at(-5), points: 500, channelId: "77" } },
      }),
    );
    env.settings.notifyChannelPointGoals = true;
    env.settings.platform.twitch.channelPointGoals = { dano: 510 };
    await env.controller.tick(["twitch"]);
    await env.controller.settleBackgroundWork();
    for (const balance of [510, 510, 520]) {
      env.channelPointsPushController.onBalance?.({ userId: "42", channelId: "77", balance });
      await env.controller.settleBackgroundWork();
    }
    expect(env.deps.createNotification).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringMatching(/510.*dano/) }),
    );
  });

  it("follows a live event to the Watchlist channel it names by id", async () => {
    const env = watchingEnv(
      stored("twitch", {
        channels: {
          dano: { checkedAt: at(-5), fetchedAt: at(-5), points: 500, channelId: "77" },
        },
      }),
    );
    await env.controller.tick(["twitch"]);
    await env.controller.settleBackgroundWork();

    env.channelPointsPushController.onBalance?.({ userId: "42", channelId: "77", balance: 510 });
    env.channelPointsPushController.onBalance?.({ userId: "42", channelId: "1", balance: 1 });
    env.channelPointsPushController.onBalance?.({ userId: "99", channelId: "77", balance: 2 });
    await env.controller.settleBackgroundWork();

    expect(balances(env, "twitch")?.channels).toEqual({
      dano: { checkedAt: at(0), fetchedAt: at(0), points: 510, channelId: "77" },
    });
  });

  it.each([
    ["later", 1000],
    ["in the same millisecond", 0],
    ["after the clock moved back", -60 * MINUTE],
  ])("keeps a balance that arrived %s while an older read was out", async (_name, moved) => {
    const env = watchingEnv();
    const answer = deferred<ChannelPointsBalanceRead>();
    const read = stubRead(env, "twitch", () => answer.promise);
    env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
      options?.onBalance?.({ login: "dano", channelId: "77", accountId: "42", points: 510 });
      return false;
    });

    const run = runJob(env);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    vi.setSystemTime(START + moved);
    await claimJob(env);
    // It moves on again before the answer is stored.
    vi.setSystemTime(START + 2 * moved);
    answer.resolve({ outcome: "balance", points: 500, accountId: "42" });
    await run;

    expect(balances(env, "twitch")?.channels.dano?.points).toBe(510);
  });

  it("keeps a live event's balance over a bonus chest check asked before it", async () => {
    const env = watchingEnv(
      stored("twitch", {
        channels: {
          dano: { checkedAt: at(-5), fetchedAt: at(-5), points: 500, channelId: "77" },
        },
      }),
    );
    await env.controller.tick(["twitch"]);
    await env.controller.settleBackgroundWork();
    env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
      env.channelPointsPushController.onBalance?.({ userId: "42", channelId: "77", balance: 510 });
      await env.controller.settleBackgroundWork();
      options?.onBalance?.({ login: "dano", channelId: "77", accountId: "42", points: 500 });
      return false;
    });

    await claimJob(env);
    expect(balances(env, "twitch")?.channels.dano?.points).toBe(510);

    // The next check was asked after it.
    env.twitch.claimChannelPoints = vi.fn(async (_channel, options) => {
      options?.onBalance?.({ login: "dano", channelId: "77", accountId: "42", points: 460 });
      return false;
    });
    await claimJob(env);
    expect(balances(env, "twitch")?.channels.dano?.points).toBe(460);
  });
});

describe.each(["twitch", "kick"] as const)("%s Watchlist goal alerts", (platform) => {
  it("notifies only on crossing, rearming after spending even across restarts", async () => {
    const settings = watching({ [platform]: ["alpha"] });
    settings.platform[platform].channelPointGoals = { alpha: 100 };
    const env = harness(settings, { initialState: state() });
    let points = 90;
    stubRead(env, platform, async () => ({ outcome: "balance", points }));
    await runJob(env);
    expect(env.deps.createNotification).not.toHaveBeenCalled();
    points = 100;
    vi.setSystemTime(START + 61 * MINUTE);
    await runJob(env);
    expect(env.deps.createNotification).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringMatching(/100.*alpha/) }),
    );
    const resumed = harness(settings, { initialState: structuredClone(env.state) });
    stubRead(resumed, platform, async () => ({ outcome: "balance", points }));
    for (const [hour, amount] of [
      [2, 120],
      [3, 40],
      [4, 101],
      [5, 150],
    ] as const) {
      vi.setSystemTime(START + hour * 61 * MINUTE);
      points = amount;
      await runJob(resumed);
      expect(resumed.deps.createNotification).toHaveBeenCalledTimes(hour >= 4 ? 1 : 0);
    }
  });
  it("respects an explicit opt-out", async () => {
    const settings = watching({ [platform]: ["alpha"] });
    settings.platform[platform].channelPointGoals = { alpha: 100 };
    settings.notifyChannelPointGoals = false;
    const env = harness(settings, {
      initialState: state(
        stored(platform, {
          channels: { alpha: { points: 50, checkedAt: at(-65), fetchedAt: at(-65) } },
        }),
      ),
    });
    stubRead(env, platform);
    await runJob(env);
    expect(env.deps.createNotification).not.toHaveBeenCalled();
  });
});
