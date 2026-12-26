import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionSettings,
  SchedulerState,
  WatchlistChannelStatus,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { WATCHLIST_STATUS_ALARM_NAME } from "@lurkloot/core/controller";
import { DEFAULT_STATE } from "../../src/core/storage";
import {
  allDiagnostics,
  deferred,
  farming,
  harness,
  notFarming,
} from "../helpers/backgroundController";

// The Watchlist status service (#1124): its own job reads whether each
// Watchlist channel is live, for the popup's badges, and no tick waits on it.

type Answers = Record<string, WatchlistChannelStatus>;

const live: WatchlistChannelStatus = {
  live: true,
  displayName: "Dano",
  categoryName: "Just Chatting",
  viewerCount: 1200,
};

function withWatchlist(settings: ExtensionSettings, channels: string[]): ExtensionSettings {
  return {
    ...settings,
    platform: {
      ...settings.platform,
      kick: { ...settings.platform.kick, watchlistChannels: channels },
    },
  };
}

function state(extra: Partial<SchedulerState> = {}): SchedulerState {
  return {
    ...structuredClone(DEFAULT_STATE),
    authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
    ...extra,
  };
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const runJob = (env: ReturnType<typeof harness>) =>
  env.controller.runJob(WATCHLIST_STATUS_ALARM_NAME);

describe("Watchlist status job", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is ensured with the cadence jobs, every minute", async () => {
    const env = harness(farming(DEFAULT_SETTINGS));
    await env.controller.ensureCadenceJobs();
    expect(env.deps.createAlarm).toHaveBeenCalledWith(WATCHLIST_STATUS_ALARM_NAME, {
      periodInMinutes: 1,
    });
  });

  it("reads every Watchlist channel once and stores each answer", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["Dano", "quiet", "dano"]), {
      initialState: state(),
    });
    env.kick.fetchWatchlistStatus = vi.fn(
      async (): Promise<Answers> => ({ dano: live, quiet: { live: false } }),
    );

    await runJob(env);

    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledWith(
      ["dano", "quiet"],
      expect.anything(),
    );
    const poll = env.state.watchlistStatus?.kick;
    expect(poll?.channels.dano?.status).toEqual(live);
    expect(poll?.channels.quiet?.status).toEqual({ live: false });
    expect(poll?.channels.dano?.fetchedAt).toBe(poll?.lastCheckedAt);
  });

  it("never runs inside a tick", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({ dano: live }));

    await env.controller.tick(["kick"]);

    expect(env.kick.fetchWatchlistStatus).not.toHaveBeenCalled();
  });

  it("does not hold a tick while a read is in flight", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    const read = deferred<Answers>();
    env.kick.fetchWatchlistStatus = vi.fn(async () => read.promise);

    const reading = runJob(env);
    await vi.waitFor(() => expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce());
    await env.controller.tick(["kick"]);
    read.resolve({ dano: live });
    await reading;

    expect(env.state.watchlistStatus?.kick?.channels.dano?.status).toEqual(live);
  });

  it("reads at most once per interval, and once at a time", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    const read = deferred<Answers>();
    env.kick.fetchWatchlistStatus = vi.fn(async () => read.promise);

    const first = runJob(env);
    await vi.waitFor(() => expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce());
    await runJob(env);
    read.resolve({ dano: live });
    await first;
    await runJob(env);

    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce();
  });

  it("reads again after the interval, after a clock rollback, and for a newly added channel", async () => {
    const recent = ago(1);
    const cases: Array<{ lastCheckedAt: string; channels: string[] }> = [
      { lastCheckedAt: ago(6), channels: ["dano"] },
      { lastCheckedAt: new Date(Date.now() + 60 * 60_000).toISOString(), channels: ["dano"] },
      { lastCheckedAt: recent, channels: ["dano", "newcomer"] },
    ];
    for (const { lastCheckedAt, channels } of cases) {
      const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), channels), {
        initialState: state({
          watchlistStatus: {
            kick: {
              lastCheckedAt,
              channels: {
                dano: { checkedAt: lastCheckedAt, status: live, fetchedAt: lastCheckedAt },
              },
            },
          },
        }),
      });
      env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({}));
      await runJob(env);
      expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce();
    }
  });

  it("keeps a recent answer for a channel the platform did not answer, and drops an old one", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["recent", "old"]), {
      initialState: state({
        watchlistStatus: {
          kick: {
            lastCheckedAt: ago(6),
            channels: {
              recent: { checkedAt: ago(6), status: live, fetchedAt: ago(6) },
              old: { checkedAt: ago(6), status: live, fetchedAt: ago(30) },
            },
          },
        },
      }),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({}));

    await runJob(env);

    const channels = env.state.watchlistStatus?.kick?.channels;
    expect(channels?.recent?.status).toEqual(live);
    expect(channels?.old?.status).toBeUndefined();
    // Both were asked about, so neither is read again before the interval.
    expect(channels?.old?.checkedAt).toBe(env.state.watchlistStatus?.kick?.lastCheckedAt);
    await runJob(env);
    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce();
  });

  it("drops channels removed from the Watchlist", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state({
        watchlistStatus: {
          kick: {
            lastCheckedAt: ago(6),
            channels: { gone: { checkedAt: ago(6), status: live, fetchedAt: ago(6) } },
          },
        },
      }),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({ dano: live }));

    await runJob(env);

    expect(Object.keys(env.state.watchlistStatus?.kick?.channels ?? {})).toEqual(["dano"]);
  });

  it("stores a channel's picture beside its answer, not in it", async () => {
    const picture = "https://files.example/dano.webp";
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    env.kick.fetchWatchlistStatus = vi.fn(
      async (): Promise<Answers> => ({ dano: { ...live, imageUrl: picture } }),
    );

    await runJob(env);

    const entry = env.state.watchlistStatus?.kick?.channels.dano;
    expect(entry?.imageUrl).toBe(picture);
    expect(entry?.status).toEqual(live);
  });

  // A live badge goes stale; a profile picture does not. The row keeps showing
  // the last one read until a newer answer brings another, or the channel
  // leaves the Watchlist.
  it("keeps a picture past its answer's age, until a newer one replaces it", async () => {
    const kept = "https://files.example/kept.webp";
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["silent", "bare", "changed"]), {
      initialState: state({
        watchlistStatus: {
          kick: {
            lastCheckedAt: ago(6),
            channels: {
              // Unanswered now, and its answer is too old to keep.
              silent: { checkedAt: ago(6), status: live, fetchedAt: ago(30), imageUrl: kept },
              // Answered without a picture this time.
              bare: { checkedAt: ago(6), status: live, fetchedAt: ago(6), imageUrl: kept },
              // Answered with a new picture.
              changed: { checkedAt: ago(6), status: live, fetchedAt: ago(6), imageUrl: kept },
              gone: { checkedAt: ago(6), status: live, fetchedAt: ago(6), imageUrl: kept },
            },
          },
        },
      }),
    });
    env.kick.fetchWatchlistStatus = vi.fn(
      async (): Promise<Answers> => ({
        bare: { live: false },
        changed: { live: false, imageUrl: "https://files.example/new.webp" },
      }),
    );

    await runJob(env);

    const channels = env.state.watchlistStatus?.kick?.channels;
    expect(channels?.silent).toEqual({ checkedAt: expect.any(String), imageUrl: kept });
    expect(channels?.bare?.imageUrl).toBe(kept);
    expect(channels?.changed?.imageUrl).toBe("https://files.example/new.webp");
    expect(channels?.gone).toBeUndefined();
  });

  it("treats a failed read as unanswered, without touching auth or the session", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });
    const before = structuredClone(env.state);

    await runJob(env);

    const poll = env.state.watchlistStatus?.kick;
    expect(poll?.channels.dano).toEqual({ checkedAt: poll?.lastCheckedAt });
    expect(env.state.authHealth).toEqual(before.authHealth);
    expect(env.state.sessions).toEqual(before.sessions);
    expect(allDiagnostics(env)).toContainEqual(
      expect.objectContaining({
        level: "debug",
        platform: "kick",
        message: expect.stringContaining("Watchlist status read failed"),
      }),
    );
    // A failure waits for the interval like any other read.
    await runJob(env);
    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce();
  });

  it("reads nothing for a platform that is off or has an empty Watchlist", async () => {
    const off = harness(withWatchlist(notFarming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    off.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({ dano: live }));
    await runJob(off);
    expect(off.kick.fetchWatchlistStatus).not.toHaveBeenCalled();

    const empty = harness(withWatchlist(farming(DEFAULT_SETTINGS), []), { initialState: state() });
    empty.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({}));
    await runJob(empty);
    expect(empty.kick.fetchWatchlistStatus).not.toHaveBeenCalled();
  });

  it("commits nothing from a read that shutdown aborted", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    const read = deferred<Answers>();
    env.kick.fetchWatchlistStatus = vi.fn(async () => read.promise);

    const reading = runJob(env);
    await vi.waitFor(() => expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce());
    env.controller.shutdown();
    read.resolve({ dano: live });
    await reading;

    expect(env.state.watchlistStatus?.kick).toBeUndefined();
  });

  it("never reads for a poll that shutdown or a host reset overtook while it loaded", async () => {
    for (const stop of [
      (env: ReturnType<typeof harness>) => env.controller.shutdown(),
      (env: ReturnType<typeof harness>) => env.controller.prepareForHostReset(),
    ]) {
      const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
        initialState: state(),
      });
      env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({ dano: live }));

      // Stopped while the job is still loading settings and state, before it
      // has registered a read of its own to abort.
      const polling = runJob(env);
      const stopping = stop(env);
      await Promise.all([polling, stopping]);

      expect(env.kick.fetchWatchlistStatus).not.toHaveBeenCalled();
      expect(env.state.watchlistStatus?.kick).toBeUndefined();
    }
  });

  it("commits nothing from a read that a host reset overtook", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    const read = deferred<Answers>();
    env.kick.fetchWatchlistStatus = vi.fn(async () => read.promise);

    const reading = runJob(env);
    await vi.waitFor(() => expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce());
    await env.controller.prepareForHostReset();
    read.resolve({ dano: live });
    await reading;

    expect(env.state.watchlistStatus?.kick).toBeUndefined();
    // Polling resumes once the reset is over.
    await runJob(env);
    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledTimes(2);
  });

  it("asks over hours of minute fires at most once per interval", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-05T12:00:00Z"), toFake: ["Date"] });
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });

    for (let minute = 0; minute < 180; minute += 1) {
      await runJob(env);
      vi.setSystemTime(Date.now() + 60_000);
    }

    // Three hours at one read per five minutes.
    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledTimes(36);
  });
});

describe("Watchlist channel points check", () => {
  it("asks about channels never checked or 6 hours old, and keeps the rest as they were", async () => {
    const hourAgo = ago(60);
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["fresh", "stale", "added"]), {
      initialState: state({
        watchlistStatus: {
          kick: {
            lastCheckedAt: ago(6),
            channels: {
              fresh: { checkedAt: ago(6), pointsEnabled: false, pointsCheckedAt: hourAgo },
              stale: { checkedAt: ago(6), pointsEnabled: true, pointsCheckedAt: ago(6 * 60) },
            },
          },
        },
      }),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({}));
    env.kick.fetchChannelPointsEnabled = vi.fn(
      async (): Promise<Record<string, boolean>> => ({ stale: false, added: true }),
    );

    await runJob(env);

    expect(env.kick.fetchChannelPointsEnabled).toHaveBeenCalledWith(
      ["stale", "added"],
      expect.anything(),
    );
    const poll = env.state.watchlistStatus?.kick;
    expect(poll?.channels.fresh).toMatchObject({ pointsEnabled: false, pointsCheckedAt: hourAgo });
    expect(poll?.channels.stale).toMatchObject({
      pointsEnabled: false,
      pointsCheckedAt: poll?.lastCheckedAt,
    });
    expect(poll?.channels.added).toMatchObject({
      pointsEnabled: true,
      pointsCheckedAt: poll?.lastCheckedAt,
    });
  });

  it("keeps the setting through a failed check and waits the interval to ask again", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state({
        watchlistStatus: {
          kick: {
            lastCheckedAt: ago(6),
            channels: {
              dano: { checkedAt: ago(6), pointsEnabled: false, pointsCheckedAt: ago(7 * 60) },
            },
          },
        },
      }),
    });
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({ dano: live }));
    env.kick.fetchChannelPointsEnabled = vi.fn(async (): Promise<Record<string, boolean>> => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });

    await runJob(env);

    const poll = env.state.watchlistStatus?.kick;
    // The live answer is stored all the same.
    expect(poll?.channels.dano).toMatchObject({
      status: live,
      pointsEnabled: false,
      pointsCheckedAt: poll?.lastCheckedAt,
    });
    expect(allDiagnostics(env)).toContainEqual(
      expect.objectContaining({
        level: "debug",
        message: expect.stringContaining("Watchlist channel points read failed"),
      }),
    );
    vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ["Date"] });
    await runJob(env);
    expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledTimes(2);
    expect(env.kick.fetchChannelPointsEnabled).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("asks only about channels the settings still have once the live read is done", async () => {
    const watched = withWatchlist(farming(DEFAULT_SETTINGS), ["kept", "removed"]);
    const off = structuredClone(watched);
    off.platform.kick.enabled = false;
    const cases: Array<{ saved: ExtensionSettings; asked: string[] | undefined }> = [
      { saved: withWatchlist(watched, ["kept"]), asked: ["kept"] },
      { saved: off, asked: undefined },
    ];
    for (const { saved, asked } of cases) {
      const env = harness(watched, { initialState: state() });
      const read = deferred<Answers>();
      env.kick.fetchWatchlistStatus = vi.fn(async () => read.promise);
      env.kick.fetchChannelPointsEnabled = vi.fn(
        async (): Promise<Record<string, boolean>> => ({}),
      );

      const reading = runJob(env);
      await vi.waitFor(() => expect(env.kick.fetchWatchlistStatus).toHaveBeenCalledOnce());
      await env.deps.saveSettings(saved);
      read.resolve({ kept: live });
      await reading;

      expect(
        vi.mocked(env.kick.fetchChannelPointsEnabled).mock.calls.map(([logins]) => logins),
      ).toEqual(asked ? [asked] : []);
      expect(env.state.watchlistStatus?.kick?.channels.kept?.status).toEqual(live);
    }
  });

  it("stores the live answers when the points check never answers", async () => {
    const env = harness(withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]), {
      initialState: state(),
    });
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    env.kick.fetchWatchlistStatus = vi.fn(async (): Promise<Answers> => ({ dano: live }));
    // Settles only when its signal aborts, as a stalled fetch does.
    env.kick.fetchChannelPointsEnabled = vi.fn(
      (_logins, options) =>
        new Promise<Record<string, boolean>>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
        }),
    );

    try {
      const reading = runJob(env);
      await vi.waitFor(() => expect(env.kick.fetchChannelPointsEnabled).toHaveBeenCalledOnce());
      timeout.abort(new DOMException("Took too long", "TimeoutError"));
      await reading;
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(env.state.watchlistStatus?.kick?.channels.dano?.status).toEqual(live);
    expect(allDiagnostics(env)).toContainEqual(
      expect.objectContaining({
        level: "debug",
        message: expect.stringContaining("Watchlist channel points read failed"),
      }),
    );
  });
});

// A channel just added is read by the commit that added it, not by the job's
// next fire: until then its row cannot say whether it is live.
describe("Watchlist status after a settings save", () => {
  const read = (at: string) => ({ checkedAt: at, status: live, fetchedAt: at });

  function answering(settings: ExtensionSettings, initialState = state()) {
    const env = harness(settings, { initialState });
    const fetchKick = vi.fn(
      async (logins: readonly string[]): Promise<Answers> =>
        Object.fromEntries(logins.map((login) => [login, live])),
    );
    env.kick.fetchWatchlistStatus = fetchKick;
    return { env, fetchKick, asked: () => fetchKick.mock.calls.map(([logins]) => logins) };
  }

  // The raw controller answers a message without waiting for background work.
  const save = (env: ReturnType<typeof harness>, watchlistChannels: string[]) =>
    env.rawController.handleMessage({
      type: "saveSettings",
      settingsPatch: { platform: { kick: { watchlistChannels } } },
    });

  it("reads an added channel now, and only that one", async () => {
    const lastCheckedAt = ago(1);
    const { env, asked } = answering(
      withWatchlist(farming(DEFAULT_SETTINGS), ["dano"]),
      state({
        watchlistStatus: { kick: { lastCheckedAt, channels: { dano: read(lastCheckedAt) } } },
      }),
    );

    await save(env, ["dano", "Newcomer"]);
    await env.controller.settleBackgroundWork();

    expect(asked()).toEqual([["newcomer"]]);
    const poll = env.state.watchlistStatus?.kick;
    expect(poll?.channels.newcomer?.status).toEqual(live);
    // The rest of the list keeps its answers and its interval.
    expect(poll?.channels.dano).toEqual(read(lastCheckedAt));
    expect(poll?.lastCheckedAt).toBe(lastCheckedAt);
  });

  it("does not hold the save, or its hooks, until the read ends", async () => {
    const { env, fetchKick } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    const answer = deferred<Answers>();
    fetchKick.mockImplementation(async () => answer.promise);

    await save(env, ["dano"]);
    await vi.waitFor(() => expect(fetchKick).toHaveBeenCalledOnce());
    // Waits for every commit hook, the one that started the read among them.
    await env.rawController.handleMessage({
      type: "setPlatformEnabled",
      platform: "twitch",
      enabled: true,
    });

    expect(env.state.watchlistStatus?.kick).toBeUndefined();
    answer.resolve({ dano: live });
    await env.controller.settleBackgroundWork();
    expect(env.state.watchlistStatus?.kick?.channels.dano?.status).toEqual(live);
  });

  it("answers every channel added while a read is out, with one more read", async () => {
    const { env, fetchKick, asked } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    const first = deferred<Answers>();
    fetchKick.mockImplementationOnce(async () => first.promise);

    await save(env, ["one"]);
    await vi.waitFor(() => expect(fetchKick).toHaveBeenCalledOnce());
    await save(env, ["one", "two"]);
    await save(env, ["one", "two", "three"]);
    first.resolve({ one: live });
    await env.controller.settleBackgroundWork();

    expect(asked()).toEqual([["one"], ["two", "three"]]);
    expect(Object.keys(env.state.watchlistStatus?.kick?.channels ?? {})).toEqual([
      "one",
      "two",
      "three",
    ]);
  });

  it("does not read in a loop for a channel the platform never answers for", async () => {
    const { env, fetchKick } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    const first = deferred<Answers>();
    fetchKick.mockImplementationOnce(async () => first.promise);
    fetchKick.mockImplementation(async () => ({}));

    await save(env, ["one"]);
    await vi.waitFor(() => expect(fetchKick).toHaveBeenCalledOnce());
    await save(env, ["one", "two"]);
    first.resolve({});
    await env.controller.settleBackgroundWork();
    for (let fire = 0; fire < 4; fire += 1) await runJob(env);

    expect(fetchKick).toHaveBeenCalledTimes(2);
  });

  it("does not read in a loop when the answers cannot be stored", async () => {
    const { env, fetchKick } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    const first = deferred<Answers>();
    fetchKick.mockImplementationOnce(async () => first.promise);
    await save(env, ["one"]);
    await vi.waitFor(() => expect(fetchKick).toHaveBeenCalledOnce());
    vi.mocked(env.deps.saveState).mockRejectedValue(new Error("quota"));
    await save(env, ["one", "two"]);
    first.resolve({ one: live });
    await env.controller.settleBackgroundWork();

    expect(fetchKick).toHaveBeenCalledTimes(2);
  });

  it("keeps the save when the read fails, and does not report it as an auth problem", async () => {
    const { env, fetchKick } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    fetchKick.mockRejectedValue(new SafeFetchError({ kind: "http_error", status: 429 }));

    const answer = await save(env, ["dano"]);
    await env.controller.settleBackgroundWork();

    expect(answer).toMatchObject({
      settings: { platform: { kick: { watchlistChannels: ["dano"] } } },
    });
    expect(env.settings.platform.kick.watchlistChannels).toEqual(["dano"]);
    expect(env.state.authHealth.kick.status).toBe("healthy");
    expect(fetchKick).toHaveBeenCalledOnce();
  });

  it("reads a whole imported list at once", async () => {
    const { env, asked } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    const channels = Array.from({ length: 30 }, (_, index) => `channel${index}`);

    await save(env, channels);
    await env.controller.settleBackgroundWork();

    expect(asked()).toEqual([channels]);
  });

  it("reads nothing for a save that adds no channel", async () => {
    const lastCheckedAt = ago(1);
    const { env, fetchKick } = answering(
      withWatchlist(farming(DEFAULT_SETTINGS), ["dano", "quiet"]),
      state({
        watchlistStatus: {
          kick: {
            lastCheckedAt,
            channels: { dano: read(lastCheckedAt), quiet: read(lastCheckedAt) },
          },
        },
      }),
    );

    // The same list, a new order, one fewer, an unrelated setting.
    await save(env, ["dano", "quiet"]);
    await save(env, ["quiet", "dano"]);
    await save(env, ["quiet"]);
    await env.rawController.handleMessage({
      type: "saveSettings",
      settingsPatch: { pollIntervalMinutes: 7 },
    });
    await env.controller.settleBackgroundWork();

    expect(fetchKick).not.toHaveBeenCalled();
  });

  it("reads nothing for a platform that is off, and reads its list when it is turned on", async () => {
    const { env, asked } = answering(withWatchlist(notFarming(DEFAULT_SETTINGS), []));

    await save(env, ["dano"]);
    await env.controller.settleBackgroundWork();
    expect(asked()).toEqual([]);

    const toggle = (enabled: boolean) =>
      env.rawController.handleMessage({ type: "setPlatformEnabled", platform: "kick", enabled });
    await toggle(true);
    await env.controller.settleBackgroundWork();
    expect(asked()).toEqual([["dano"]]);

    // Off and on again within the interval asks for nothing new.
    await toggle(false);
    await toggle(true);
    await env.controller.settleBackgroundWork();
    expect(asked()).toEqual([["dano"]]);
  });

  it("starts no read, and no second one, once shut down", async () => {
    const { env, fetchKick } = answering(withWatchlist(farming(DEFAULT_SETTINGS), []));
    const first = deferred<Answers>();
    fetchKick.mockImplementationOnce(async () => first.promise);
    await save(env, ["one"]);
    await vi.waitFor(() => expect(fetchKick).toHaveBeenCalledOnce());
    await save(env, ["one", "two"]);

    env.controller.shutdown();
    first.resolve({ one: live });
    await env.controller.settleBackgroundWork();

    expect(fetchKick).toHaveBeenCalledOnce();
    expect(env.state.watchlistStatus?.kick).toBeUndefined();
  });
});
