import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { SchedulerState, WatchStreakEntry, WatchStreakList } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import type { WatchStreakSource } from "@lurkloot/core/adapter";
import { WATCH_STREAK_ALARM_NAME } from "@lurkloot/core/controller";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { DEFAULT_STATE } from "../../src/core/storage";
import {
  allDiagnostics,
  deferred,
  farming,
  harness,
  notFarming,
} from "../helpers/backgroundController";

// The streak lane (#1272): its own job reads the platform's list of the
// account's watch streaks. No tick waits on it, and only it writes the list.

type Env = ReturnType<typeof harness>;
type Read = Awaited<ReturnType<WatchStreakSource["read"]>>;

const entry = (login: string, count = 4): WatchStreakEntry => ({
  channelId: `${login}-id`,
  login,
  count,
  due: false,
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function state(extra: Partial<SchedulerState> = {}): SchedulerState {
  return {
    ...structuredClone(DEFAULT_STATE),
    authHealth: { twitch: { status: "healthy", accountId: "42" }, kick: { status: "healthy" } },
    ...extra,
  };
}

function stored(list: Partial<WatchStreakList> = {}): Partial<SchedulerState> {
  return {
    watchStreakLists: {
      twitch: {
        accountId: "42",
        checkedAt: ago(6),
        fetchedAt: ago(6),
        entries: [entry("old")],
        ...list,
      },
    },
  };
}

// The adapter's streak source with a stubbed read.
function stubRead(
  env: Env,
  read: () => Promise<Read> = async () => ({ accountId: "42", entries: [entry("dano")] }),
) {
  const stub = vi.fn(read);
  Object.assign(env.twitch, { watchStreaks: { read: stub } satisfies WatchStreakSource });
  return stub;
}

const runJob = (env: Env) => env.controller.runJob(WATCH_STREAK_ALARM_NAME);
const logins = (env: Env) =>
  env.state.watchStreakLists?.twitch?.entries.map((streak) => streak.login);

describe("Watch streak job", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is ensured with the cadence jobs, every minute", async () => {
    const env = harness(farming(DEFAULT_SETTINGS));
    await env.controller.ensureCadenceJobs();
    expect(env.deps.createAlarm).toHaveBeenCalledWith(WATCH_STREAK_ALARM_NAME, {
      periodInMinutes: 1,
    });
  });

  it("stores the list and reads again only after five minutes", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = stubRead(env);

    await runJob(env);
    expect(env.state.watchStreakLists?.twitch).toEqual({
      accountId: "42",
      checkedAt: "2026-12-12T12:00:00.000Z",
      fetchedAt: "2026-12-12T12:00:00.000Z",
      entries: [entry("dano")],
    });

    vi.setSystemTime(Date.now() + 4 * 60_000);
    await runJob(env);
    expect(read).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 60_000);
    await runJob(env);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reaches the popup's snapshot, also after the stored state is loaded again", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    stubRead(env);
    await runJob(env);

    const snapshot = (await env.controller.handleMessage({
      type: "getSnapshot",
    })) as RuntimeSnapshot;
    expect(snapshot.state.watchStreakLists?.twitch?.entries).toEqual([entry("dano")]);
    // Both hosts load stored state through mergeSchedulerState.
    const reloaded = mergeSchedulerState(JSON.parse(JSON.stringify(env.state)));
    expect(reloaded.watchStreakLists).toEqual(snapshot.state.watchStreakLists);
  });

  it("reads again after a clock rollback", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state(stored({ checkedAt: new Date(Date.now() + 3_600_000).toISOString() })),
    });
    const read = stubRead(env);
    await runJob(env);
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps the last good entries when a read fails", async () => {
    const before = state(stored());
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: structuredClone(before) });
    const read = stubRead(env, async () => {
      throw new SafeFetchError({ kind: "authentication_rejected", status: 401 });
    });

    await runJob(env);

    const previous = before.watchStreakLists!.twitch!;
    const list = env.state.watchStreakLists!.twitch!;
    expect(list.entries).toEqual(previous.entries);
    expect(list.fetchedAt).toBe(previous.fetchedAt);
    expect(Date.parse(list.checkedAt)).toBeGreaterThan(Date.parse(previous.checkedAt));
    // Never an auth status, a platform error or a backoff.
    expect(env.state.authHealth).toEqual(before.authHealth);
    expect(env.state.sessions).toEqual(before.sessions);
    expect(
      allDiagnostics(env).filter(({ message }) => message.includes("Watch streak read failed")),
    ).toEqual([expect.objectContaining({ level: "debug", platform: "twitch" })]);
    // A failure waits for the interval like any other read.
    await runJob(env);
    expect(read).toHaveBeenCalledOnce();
  });

  it("does not read while Twitch is off or signed out", async () => {
    const off = harness(notFarming(DEFAULT_SETTINGS), { initialState: state() });
    const signedOut = harness(farming(DEFAULT_SETTINGS), {
      initialState: state({
        ...stored(),
        authHealth: { twitch: { status: "missing_credentials" }, kick: { status: "healthy" } },
      }),
    });
    for (const env of [off, signedOut]) {
      const read = stubRead(env);
      await runJob(env);
      expect(read).not.toHaveBeenCalled();
    }
    expect(logins(signedOut)).toEqual(["old"]);
  });

  it("drops a list that belongs to another account", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state(stored({ accountId: "7", checkedAt: ago(1) })),
    });
    const read = deferred<Read>();
    const reading = stubRead(env, async () => read.promise);

    const run = runJob(env);
    // A new account is read at once, and the old list is gone meanwhile.
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    expect(env.state.watchStreakLists?.twitch).toBeUndefined();
    read.resolve({ accountId: "42", entries: [entry("dano")] });
    await run;
    expect(logins(env)).toEqual(["dano"]);
  });

  it("discards an answer for an account other than the signed-in one", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state(stored()) });
    stubRead(env, async () => ({ accountId: "7", entries: [entry("theirs")] }));

    await runJob(env);

    expect(logins(env)).toEqual(["old"]);
    expect(env.state.watchStreakLists?.twitch?.accountId).toBe("42");
  });

  it("commits nothing when the account changes while it reads", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = deferred<Read>();
    const reading = stubRead(env, async () => read.promise);

    const run = runJob(env);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    env.state.authHealth.twitch = { status: "healthy", accountId: "7" };
    read.resolve({ accountId: "42", entries: [entry("dano")] });
    await run;

    expect(env.state.watchStreakLists?.twitch).toBeUndefined();
  });

  it("does not commit a read that finishes after shutdown or a host reset", async () => {
    for (const stop of [
      (env: Env) => env.controller.shutdown(),
      (env: Env) => env.controller.prepareForHostReset(),
    ]) {
      const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
      const read = deferred<Read>();
      const reading = stubRead(env, async () => read.promise);

      const run = runJob(env);
      await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
      await stop(env);
      read.resolve({ accountId: "42", entries: [entry("dano")] });
      await run;

      expect(env.state.watchStreakLists?.twitch).toBeUndefined();
    }
  });

  it("never reads for a job that shutdown or a host reset overtook while it loaded", async () => {
    for (const stop of [
      (env: Env) => env.controller.shutdown(),
      (env: Env) => env.controller.prepareForHostReset(),
    ]) {
      const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
      const read = stubRead(env);
      const run = runJob(env);
      await Promise.all([run, stop(env)]);
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("never runs inside a tick and holds no tick while reading", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = deferred<Read>();
    const reading = stubRead(env, async () => read.promise);

    await env.controller.tick(["twitch"]);
    expect(reading).not.toHaveBeenCalled();
    // The mocked auth probe reports no account id; the real one does.
    env.state.authHealth.twitch = { status: "healthy", accountId: "42" };
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "42",
    });

    const run = runJob(env);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    await env.controller.tick(["twitch"]);
    // One read at a time.
    await runJob(env);
    expect(reading).toHaveBeenCalledOnce();
    read.resolve({ accountId: "42", entries: [entry("dano")] });
    await run;

    expect(logins(env)).toEqual(["dano"]);
  });

  it("keeps the new list when a tick that started before the read commits after it", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state(stored()) });
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "42",
    });
    const discovery = deferred<[]>();
    vi.mocked(env.twitch.refreshCampaigns).mockImplementation(async () => discovery.promise);
    const reading = stubRead(env);

    const tick = env.controller.tick(["twitch"]);
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalled());
    const run = runJob(env);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    discovery.resolve([]);
    await Promise.all([tick, run]);

    expect(logins(env)).toEqual(["dano"]);
  });

  it("stores nothing for a platform without streaks", async () => {
    const env = harness(farming(DEFAULT_SETTINGS), {
      initialState: state({
        authHealth: {
          twitch: { status: "healthy", accountId: "42" },
          kick: { status: "healthy", accountId: "9" },
        },
      }),
    });
    stubRead(env);
    await runJob(env);
    await runJob(env);
    expect(env.state.watchStreakLists?.kick).toBeUndefined();
  });

  it("asks over hours of minute fires at most once per interval", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z"), toFake: ["Date"] });
    const env = harness(farming(DEFAULT_SETTINGS), { initialState: state() });
    const read = stubRead(env, async () => {
      throw new SafeFetchError({ kind: "http_error", status: 429 });
    });

    for (let minute = 0; minute < 180; minute += 1) {
      await runJob(env);
      vi.setSystemTime(Date.now() + 60_000);
    }

    expect(read).toHaveBeenCalledTimes(36);
  });
});
