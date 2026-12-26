import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTwitchExtensionHost } from "@lurkloot/core/extensions/host";
import { createTwitchExtensionCommitHook } from "@lurkloot/core/extensions/host/commitHook";
import { discoverTwitchExtensionChannels } from "@lurkloot/core/extensions/discovery";
import { TwitchExtensionClientRefusal } from "@lurkloot/core/extensions/host/session";
import { twitchExtensionProvider } from "@lurkloot/core/extensions/registry";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { DEFAULT_SETTINGS, applySettingsPatch } from "@lurkloot/shared/settings";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import type { SchedulerState, TwitchExtensionReport } from "@lurkloot/shared/models";

// A Twitch Extension provider whose own servers fail: its channel page that
// never answers must not hold a tick, and a service that fails on every live
// channel must not hold the watch. Everything here runs on a fake clock.

type Id = "nopixel" | "alienware";
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 20, 0, 0);

const report = (
  status: TwitchExtensionReport["status"],
  reasonCode: TwitchExtensionReport["reasonCode"],
): TwitchExtensionReport => ({ status, reasonCode, progress: [], pending: [] });
const FARMING = report("farming", "watchtime");
// How each driver reports a service that answers 503, one that answers 401, no
// answer at all (refused or timed out), and an answer it cannot read.
const FAILURES = {
  "503": report("error", "provider-error"),
  "401": report("error", "auth-required"),
  "no answer": report("error", "transport-error"),
  unreadable: report("error", "compatibility-error"),
};

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

const hangs = (signal?: AbortSignal | null) =>
  new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

function install(id: Id, jwt?: string) {
  return {
    installation: {
      extension: { id: twitchExtensionProvider(id)!.extensionId, version: "1.0.0" },
      activationConfig: { state: "ACTIVE" },
    },
    ...(jwt ? { token: { jwt } } : {}),
  };
}

// The lane as the scheduler drives it: once a minute each source is asked in
// order, the Watchlist takes what is left, and the commit hook follows.
function lane(options: { enabled: Id[]; live: Partial<Record<Id, string[]>> }) {
  let settings = applySettingsPatch(structuredClone(DEFAULT_SETTINGS), {
    platform: { twitch: { enabled: true } },
    twitchExtensions: Object.fromEntries(options.enabled.map((id) => [id, { enabled: true }])),
  });
  let state: SchedulerState = structuredClone(DEFAULT_STATE);
  state.authHealth.twitch = { status: "healthy" };
  const ids = new Map<string, string>();
  const idOf = (login: string) => {
    if (!ids.has(login)) ids.set(login, String(1000 + ids.size));
    return ids.get(login)!;
  };
  const world = {
    live: { nopixel: [], alienware: [], ...options.live } as Record<Id, string[]>,
    // What a provider's backend answers for a channel.
    answer: (_id: Id, _login: string): TwitchExtensionReport => FARMING,
    // Fails or stalls Twitch's own lists; undefined answers as usual.
    lists: (_text: string): Promise<never> | undefined => undefined,
    // Whether anything below the providers has something to watch.
    watchlist: true,
    page: async (_signal?: AbortSignal | null): Promise<Response> =>
      new Response(world.live.alienware.map((login) => `https://www.twitch.tv/${login}`).join(" ")),
  };
  const calls = { ticks: 0, lists: 0, page: 0, sessions: 0, backend: { nopixel: 0, alienware: 0 } };
  const owner = (login: string) =>
    (["nopixel", "alienware"] as const).find((id) => world.live[id].includes(login));
  const query = async (text: string, variables: Record<string, unknown>): Promise<unknown> => {
    if (text.includes("CoordinatorExtensionsForChannel")) {
      calls.sessions += 1;
      const login = [...ids].find(([, id]) => id === variables.channelID)?.[0] ?? "";
      const id = owner(login);
      const claims = {
        channel_id: variables.channelID,
        exp: Math.floor(Date.now() / 1000) + 6 * 3600,
        role: "viewer",
        opaque_user_id: "Utest",
        user_id: "42",
      };
      const jwt = `e30.${btoa(JSON.stringify(claims)).replace(/=/g, "")}.signature`;
      return {
        data: { user: { channel: { selfInstalledExtensions: id ? [install(id, jwt)] : [] } } },
      };
    }
    calls.lists += 1;
    const failure = world.lists(text);
    if (failure) return failure;
    if (text.includes("ExtensionTeamLiveMembers")) return { data: { team: null } };
    if (text.includes("ExtensionDirectory"))
      return {
        data: {
          game: {
            streams: {
              edges: world.live.nopixel.map((login) => ({
                node: { id: "77", broadcaster: { id: idOf(login), login } },
              })),
            },
          },
        },
      };
    return {
      data: {
        users: (variables.logins as string[]).flatMap((login) => {
          const id = owner(login);
          return id
            ? [
                {
                  id: idOf(login),
                  login,
                  stream: { id: "77" },
                  channel: { selfInstalledExtensions: [install(id)] },
                },
              ]
            : [];
        }),
      },
    };
  };
  const diagnostics: string[] = [];
  // Every channel a provider failed on, in order.
  const failed: string[] = [];
  const driver = (id: Id) =>
    vi.fn(
      async (_session: unknown, emit: (value: unknown) => void, channel?: { username: string }) => {
        const poll = async () => {
          calls.backend[id] += 1;
          const answer = world.answer(id, channel!.username);
          if (answer.status === "error") failed.push(channel!.username);
          emit(answer);
        };
        await poll();
        return { stop: () => undefined, refresh: poll };
      },
    );
  const createHost = () =>
    createTwitchExtensionHost({
      source: { query, hasSession: async () => true, now: Date.now },
      fetch: async (_url, init) => {
        calls.page += 1;
        return world.page(init?.signal);
      },
      permissions: { contains: async () => true, request: async () => true },
      drivers: { nopixel: driver("nopixel"), alienware: driver("alienware") },
      loadSettings: async () => settings,
      loadState: async () => state,
      savePatch: async (patch: SettingsPatch) => {
        settings = applySettingsPatch(settings, patch);
      },
      diagnostic: (message) => diagnostics.push(message),
      publish: vi.fn(),
      requestTick: () => {
        tickRequested = true;
      },
    });
  let tickRequested = false;
  let host = createHost();
  let hook = createTwitchExtensionCommitHook(host, () => diagnostics.push("reconcile failed"));

  const watched: string[] = [];
  async function select(signal?: AbortSignal) {
    for (const source of ["nopixel", "alienware"] as const) {
      const target = await host.chooseWatchTarget(settings, state, signal, source);
      if (target) return target;
    }
  }
  // One minute of the engine, with the ticks the lane asks for in it; returns
  // what it watches after them.
  async function minute(): Promise<string> {
    await vi.advanceTimersByTimeAsync(MINUTE);
    let label: string;
    do {
      tickRequested = false;
      label = await tick();
    } while (tickRequested);
    watched.push(label);
    return label;
  }
  async function tick(): Promise<string> {
    calls.ticks += 1;
    const selecting = select();
    // Lets a request that never answers reach its limit.
    let settled = false;
    void selecting.finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    while (!settled) await vi.advanceTimersByTimeAsync(1_000);
    const target = await selecting;
    const channel =
      target?.channel
      ?? (world.watchlist
        ? {
            platform: "twitch" as const,
            username: "watchlist_friend",
            channelId: "999",
            url: "https://www.twitch.tv/watchlist_friend",
            live: true,
          }
        : undefined);
    const previous = state;
    state = structuredClone(state);
    state.lastTickAt = new Date().toISOString();
    state.sessions.twitch = channel
      ? {
          platform: "twitch",
          status: "watching",
          offlineChecks: 0,
          watchMode: "tabless",
          channel,
          ...(target ? { supplementalWatch: { id: target.id, tablessOnly: true } } : {}),
        }
      : { platform: "twitch", status: "idle", offlineChecks: 0 };
    hook.onCommit({
      kind: "state",
      platforms: ["twitch"],
      previous,
      state,
      committedAt: Date.now(),
    });
    await hook.reconcile();
    if (target) return `${target.id}:${target.channel.username}`;
    return channel ? "watchlist" : "idle";
  }
  async function minutes(count: number): Promise<string[]> {
    const from = watched.length;
    for (let index = 0; index < count; index += 1) await minute();
    return watched.slice(from);
  }
  return {
    world,
    calls,
    failed,
    diagnostics,
    minute,
    minutes,
    select,
    host: () => host,
    settings: () => settings,
    // A settings save that does not go through the provider's own switch.
    async save(patch: SettingsPatch) {
      settings = applySettingsPatch(settings, patch);
      await host.reconcile();
    },
    restart() {
      host = createHost();
      hook = createTwitchExtensionCommitHook(host, () => undefined);
    },
  };
}

const logins = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}_${index}`);
const count = (watched: string[], prefix: string) =>
  watched.filter((label) => label.startsWith(prefix)).length;
const rests = (diagnostics: string[]) => diagnostics.filter((line) => line.includes("resting it"));

describe("a provider's own channel page that does not answer", () => {
  const provider = twitchExtensionProvider("alienware")!;
  const team = async (text: string, variables: Record<string, unknown>) =>
    text.includes("ExtensionTeamLiveMembers")
      ? { data: { team: { liveMembers: { edges: [{ node: { login: "pirategray" } }] } } } }
      : {
          data: {
            users: (variables.logins as string[]).map((login, index) => ({
              id: String(index + 1),
              login,
              stream: { id: "77" },
              channel: { selfInstalledExtensions: [install("alienware")] },
            })),
          },
        };
  const discover = (
    fetch: (url: string, init?: RequestInit) => Promise<Response>,
    signal?: AbortSignal,
    query: typeof team = team,
  ) => discoverTwitchExtensionChannels({ provider, query, fetch, excludedChannels: [], signal });

  it.each([
    ["ignores the abort", () => new Promise<Response>(() => undefined)],
    ["honours the abort", (_url: string, init?: RequestInit) => hangs(init?.signal)],
    [
      "never ends its body",
      async (_url: string, init?: RequestInit) =>
        ({ ok: true, url: "", text: () => hangs(init?.signal) }) as unknown as Response,
    ],
  ])("gives up after fifteen seconds when the server %s", async (_name, fetch) => {
    let found: string[] | undefined;
    const running = discover(fetch).then((channels) => {
      found = channels.map((channel) => channel.username);
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(found).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    // Twitch's lists still count.
    expect(found).toEqual(["pirategray"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still uses a page that answers slowly but in time", async () => {
    const running = discover(async () => {
      await new Promise((resolve) => setTimeout(resolve, 14_000));
      return new Response("https://www.twitch.tv/slowpoke");
    });
    await vi.advanceTimersByTimeAsync(14_000);
    expect((await running).map((channel) => channel.username)).toEqual(["pirategray", "slowpoke"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes the caller's abort on at once and leaves nothing behind", async () => {
    const caller = new AbortController();
    let pageSignal: AbortSignal | null | undefined;
    const running = discover((_url, init) => {
      pageSignal = init?.signal;
      return hangs(pageSignal);
    }, caller.signal);
    const outcome = expect(running).rejects.toThrow("settings changed");
    await vi.advanceTimersByTimeAsync(3_000);
    caller.abort(new Error("settings changed"));
    await outcome;
    expect(pageSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  // The regression guard for the stall: how long a tick can wait, on the clock.
  it("holds a tick for at most fifteen seconds, and ever less often", async () => {
    const s = lane({ enabled: ["alienware"], live: { alienware: [] } });
    s.world.lists = () => Promise.reject(new Error("Twitch lists down"));
    s.world.page = hangs;
    const waits: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      const before = Date.now();
      await s.minute();
      waits.push(Date.now() - before - MINUTE);
    }
    // Asked again after five minutes, then after ten.
    expect(waits.filter((wait) => wait > 0)).toEqual([15_000, 15_000, 15_000]);
    expect(s.calls.page).toBe(3);
  });

  it("asks a page that keeps hanging every ten minutes or so, and as usual once it answers", async () => {
    const s = lane({ enabled: ["alienware"], live: { alienware: logins("aw", 5) } });
    const page = s.world.page;
    s.world.page = hangs;
    await s.minutes(3 * 60);
    const before = s.calls.page;
    await s.minutes(6 * 60);
    expect((s.calls.page - before) / 6).toBeLessThanOrEqual(6);
    expect(s.diagnostics).toEqual([
      "Twitch extension alienware channel page unavailable; using Twitch's lists only",
    ]);

    s.world.page = page;
    const recovered = await s.minutes(60);
    expect(recovered.findIndex((label) => label.startsWith("alienware"))).toBeLessThanOrEqual(12);
    const working = s.calls.page;
    await s.minutes(60);
    expect(s.calls.page - working).toBeGreaterThanOrEqual(9);
  });

  it("asks it at every lookup while nothing else uses the watch", async () => {
    const s = lane({ enabled: ["alienware"], live: { alienware: logins("aw", 5) } });
    s.world.watchlist = false;
    const page = s.world.page;
    s.world.page = hangs;
    await s.minutes(2 * 60);
    s.world.page = page;
    const recovered = await s.minutes(10);
    expect(recovered.findIndex((label) => label.startsWith("alienware"))).toBeLessThanOrEqual(6);
  });

  it("leaves no timer when the tick or the lane stops during the lookup", async () => {
    const s = lane({ enabled: ["alienware"], live: { alienware: [] } });
    s.world.page = hangs;
    const tick = new AbortController();
    const first = expect(s.select(tick.signal)).rejects.toThrow("tick cancelled");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(1);
    tick.abort(new Error("tick cancelled"));
    await first;
    expect(vi.getTimerCount()).toBe(0);

    const second = s.select();
    await vi.advanceTimersByTimeAsync(1_000);
    await s.host().close();
    await expect(second).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a failed channel lookup", () => {
  it("yields to the next provider in the same call and waits like a finished one", async () => {
    const s = lane({
      enabled: ["nopixel", "alienware"],
      live: { nopixel: ["gta_0"], alienware: ["aw_0"] },
    });
    s.world.lists = (text) =>
      text.includes("ExtensionDirectory") ? Promise.reject(new Error("directory down")) : undefined;
    const state = structuredClone(DEFAULT_STATE);
    state.authHealth.twitch = { status: "healthy" };
    // No source given, so both providers are considered.
    const choose = () => s.host().chooseWatchTarget(s.settings(), state);
    await expect(choose()).resolves.toMatchObject({ id: "alienware" });
    expect(s.diagnostics).toEqual([
      "Twitch extension nopixel channel lookup failed; trying again in 5 minutes",
    ]);

    s.world.lists = () => undefined;
    const lists = s.calls.lists;
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    await expect(choose()).resolves.toMatchObject({ id: "alienware" });
    expect(s.calls.lists).toBe(lists);
    await vi.advanceTimersByTimeAsync(1);
    await expect(choose()).resolves.toMatchObject({ id: "nopixel" });
  });

  it("does not take the watch from a channel that is earning", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: ["gta_0", "gta_1"] } });
    await s.minutes(2);
    s.world.lists = () => Promise.reject(new Error("Twitch lists down"));
    expect(count(await s.minutes(20), "nopixel:gta_0")).toBe(20);
    // Once it stops earning, nothing new starts from the old list.
    s.world.answer = () => FAILURES["503"];
    await s.minutes(1);
    expect(count(await s.minutes(20), "watchlist")).toBe(20);
  });

  it("still parks a provider whose client Twitch refuses", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: ["gta_0"] } });
    s.world.lists = () => Promise.reject(new TwitchExtensionClientRefusal());
    await s.minutes(30);
    expect(s.calls.lists).toBe(1);
    expect(s.host().snapshot().nopixel).toMatchObject({ reasonCode: "compatibility-error" });
  });
});

describe("a provider whose service fails on every live channel", () => {
  it.each(Object.entries(FAILURES))(
    "gives the watch back and settles to a low rate over a day (%s)",
    async (_name, failure) => {
      const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 12) } });
      s.world.answer = () => failure;
      // One round of the live channels, then a rest of five minutes.
      const first = await s.minutes(17);
      expect(first.slice(0, 12)).toEqual(logins("gta", 12).map((login) => `nopixel:${login}`));
      expect(first.slice(12)).toEqual(Array(5).fill("watchlist"));
      expect(rests(s.diagnostics)).toEqual([
        "Twitch extension nopixel failed on every live channel; resting it for 5 minutes",
      ]);
      await s.minutes(3 * 60 - 17);

      const before = s.calls.backend.nopixel;
      const day = await s.minutes(21 * 60);
      // Two probes every ten minutes, one right after the other, against one
      // channel a minute that keeps the watch without a rest.
      expect(count(day, "watchlist")).toBe(day.length);
      expect((s.calls.backend.nopixel - before) / 21).toBeLessThanOrEqual(12);
      expect(s.calls.backend.nopixel).toBeGreaterThan(before);
      expect(rests(s.diagnostics).at(-1)).toContain("resting it for 10 minutes");
    },
  );

  it("shows it as unavailable while it rests, and logs the start and the end", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 4) } });
    s.world.answer = () => FAILURES["401"];
    await s.minutes(6);
    expect(rests(s.diagnostics)).toHaveLength(1);
    // The Watchlist channel without the extension must not hide the reason.
    expect(s.host().snapshot().nopixel).toMatchObject({
      status: "error",
      reasonCode: "provider-error",
    });
    const backend = s.calls.backend.nopixel;
    await s.minutes(3);
    expect(s.calls.backend.nopixel).toBe(backend);
    expect(s.diagnostics.filter((line) => line.includes("rest is over"))).toEqual([]);
    await s.minutes(2);
    expect(s.diagnostics.filter((line) => line.includes("rest is over"))).toEqual([
      "Twitch extension nopixel rest is over; trying it again",
    ]);
    expect(s.calls.backend.nopixel).toBe(backend + 2);
  });

  it("is used again after the rest once it recovers, and starts over from a short rest", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 6) } });
    s.world.answer = () => FAILURES["503"];
    await s.minutes(4 * 60);
    s.world.answer = () => FARMING;
    const recovered = await s.minutes(60);
    const back = recovered.findIndex((label) => label.startsWith("nopixel"));
    expect(back).toBeLessThanOrEqual(11);
    expect(count(recovered.slice(back), "nopixel")).toBe(recovered.length - back);

    s.world.answer = () => FAILURES["503"];
    await s.minutes(10);
    expect(rests(s.diagnostics).at(-1)).toContain("resting it for 5 minutes");
  });

  // The delay is what a rest costs, so it is measured at every point of a cycle.
  it.each([
    ["within eleven minutes while something below uses the watch", true, 11],
    ["within two minutes while nothing else uses the watch", false, 2],
  ])("notices a recovery %s", async (_name, watchlist, limit) => {
    const delays: number[] = [];
    for (let phase = 0; phase < 12; phase += 1) {
      const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 12) } });
      s.world.watchlist = watchlist;
      await s.minutes(3);
      s.world.answer = () => FAILURES["503"];
      await s.minutes(60 + phase);
      s.world.answer = () => FARMING;
      let minutes = 1;
      while (!(await s.minute()).startsWith("nopixel") && minutes < 120) minutes += 1;
      delays.push(minutes);
    }
    expect(Math.max(...delays)).toBeLessThanOrEqual(limit);
  });

  it("finds the channel that worked before at the first try when others stay broken", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 12) } });
    s.world.answer = (_id, login) => (login === "gta_4" ? FARMING : FAILURES["503"]);
    await s.minutes(10);
    const answer = s.world.answer;
    s.world.answer = () => FAILURES["503"];
    await s.minutes(2 * 60);
    s.world.answer = answer;
    const back = await s.minutes(11);
    expect(back.at(-1)).toBe("nopixel:gta_4");
  });

  // Channels that failed while the service worked are broken themselves, so they
  // must not use up the probes once the channel that worked has gone offline.
  it("finds a working channel at the first try when the one that worked is offline", async () => {
    const broken = logins("broken", 8);
    const good = logins("gta", 4);
    const answer = (_id: Id, login: string) =>
      login.startsWith("broken") ? FAILURES["503"] : FARMING;
    // One more rest each time, so the rotation stands at every place once.
    for (let rest = 0; rest < 6; rest += 1) {
      const s = lane({ enabled: ["nopixel"], live: { nopixel: [...broken, ...good] } });
      s.world.answer = answer;
      expect((await s.minutes(12)).at(-1)).toBe("nopixel:gta_0");
      s.world.answer = () => FAILURES["503"];
      await s.minutes(20);
      s.world.live.nopixel = [...broken, ...good.slice(1)];
      await s.minutes(20 + 11 * rest);
      s.world.answer = answer;
      expect((await s.minutes(11)).at(-1)).toMatch(/^nopixel:gta_/);
    }
  });

  it("still gives the broken channels their turn while the service is down", async () => {
    const s = lane({
      enabled: ["nopixel"],
      live: { nopixel: [...logins("broken", 6), ...logins("gta", 3)] },
    });
    s.world.answer = (_id, login) => (login.startsWith("broken") ? FAILURES["503"] : FARMING);
    await s.minutes(10);
    s.world.answer = () => FAILURES["503"];
    await s.minutes(30);
    s.failed.length = 0;
    await s.minutes(4 * 60);
    expect(new Set(s.failed)).toEqual(new Set(s.world.live.nopixel));
  });

  it("goes on trying while nothing else uses the watch, and yields every other tick", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 8) } });
    s.world.watchlist = false;
    s.world.answer = () => FAILURES["503"];
    await s.minutes(60);
    expect(count(await s.minutes(60), "nopixel")).toBeGreaterThanOrEqual(25);
    // Whatever comes up below gets the watch at the next tick or the one after.
    s.world.watchlist = true;
    expect(await s.minutes(2)).toContain("watchlist");
  });

  it("probes the channel that last worked and each other one in turn after a rest", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 6) } });
    s.world.answer = (_id, login) => (login === "gta_4" ? FARMING : FAILURES["503"]);
    await s.minutes(10);
    s.world.answer = () => FAILURES["503"];
    while (!rests(s.diagnostics).length) await s.minute();
    s.failed.length = 0;
    await s.minutes(60);
    const turns = s.failed.filter((_login, index) => index % 2 === 1);
    expect(s.failed.filter((_login, index) => index % 2 === 0)).toEqual(
      s.failed.filter((_login, index) => index % 2 === 0).map(() => "gta_4"),
    );
    expect(turns.slice(0, 5).sort()).toEqual(["gta_0", "gta_1", "gta_2", "gta_3", "gta_5"]);
  });

  // The regression guard for the ticks a failed probe asks for.
  it("asks for at most two extra ticks per rest, and none before the first one", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 12) } });
    s.world.answer = () => FAILURES["503"];
    await s.minutes(17);
    expect(s.calls.ticks).toBe(17);
    await s.minutes(24 * 60);
    const extra = s.calls.ticks - 17 - 24 * 60;
    expect(extra).toBeGreaterThan(0);
    expect(extra).toBeLessThanOrEqual(2 * rests(s.diagnostics).length);
  });

  it("does not hold up the other provider", async () => {
    const s = lane({
      enabled: ["nopixel", "alienware"],
      live: { nopixel: logins("gta", 5), alienware: logins("aw", 5) },
    });
    s.world.answer = (id) => (id === "nopixel" ? FAILURES["503"] : FARMING);
    const watched = await s.minutes(6 * 60);
    expect(count(watched, "watchlist")).toBe(0);
    expect(count(watched, "alienware") / watched.length).toBeGreaterThan(0.85);
  });

  it.each(["off and on", "off and on in saved settings", "account", "restart"] as const)(
    "is tried again at once after %s",
    async (change) => {
      const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 6) } });
      s.world.answer = () => FAILURES["503"];
      await s.minutes(2 * 60);
      while ((await s.minute()) !== "watchlist");
      expect(await s.minute()).toBe("watchlist");
      if (change === "off and on") {
        await s.host().setEnabled("nopixel", false);
        await s.host().setEnabled("nopixel", true);
      } else if (change === "off and on in saved settings") {
        await s.save({ twitchExtensions: { nopixel: { enabled: false } } });
        await s.save({ twitchExtensions: { nopixel: { enabled: true } } });
      } else if (change === "account") s.host().invalidate({ forgetCompletion: true });
      else s.restart();
      expect(await s.minute()).toMatch(/^nopixel:/);
    },
  );

  it("keeps resting through ordinary invalidations", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 6) } });
    s.world.answer = () => FAILURES["503"];
    await s.minutes(7);
    s.host().invalidate();
    await s.host().reconcile();
    expect(s.host().snapshot().nopixel).toMatchObject({ status: "error" });
    const backend = s.calls.backend.nopixel;
    expect(await s.minutes(4)).toEqual(Array(4).fill("watchlist"));
    expect(s.calls.backend.nopixel).toBe(backend);
    await s.minute();
    expect(s.calls.backend.nopixel).toBeGreaterThan(backend);
  });
});

describe("a healthy provider with broken channels", () => {
  const broken = logins("broken", 5);

  it.each(Object.entries(FAILURES))(
    "reaches the channel that works and never rests (%s)",
    async (_name, failure) => {
      const s = lane({ enabled: ["nopixel"], live: { nopixel: [...broken, "good"] } });
      s.world.answer = (_id, login) => (login === "good" ? FARMING : failure);
      const watched = await s.minutes(6 * 60);
      expect(watched.slice(0, 5)).toEqual(broken.map((login) => `nopixel:${login}`));
      expect(count(watched.slice(5), "nopixel:good")).toBe(watched.length - 5);
      expect(rests(s.diagnostics)).toEqual([]);
    },
  );

  it("starts on a channel that goes live during a rest without waiting for its end", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: [...broken, "good"] } });
    s.world.answer = (_id, login) => (login === "good" ? FARMING : FAILURES["503"]);
    await s.minutes(20);
    // The only good channel is offline long enough for the longest rest.
    s.world.live.nopixel = broken;
    await s.minutes(3 * 60);
    expect(rests(s.diagnostics).at(-1)).toContain("10 minutes");
    while ((await s.minute()) !== "watchlist");
    s.world.live.nopixel = [...broken, "good"];
    // Found by the next channel lookup, as without a rest.
    const back = await s.minutes(6);
    expect(back.at(-1)).toBe("nopixel:good");
    expect(count(await s.minutes(60), "nopixel:good")).toBe(60);
  });

  it.each([
    ["channel-ineligible", report("unavailable", "channel-ineligible")],
    ["channel-not-connected", report("unavailable", "channel-not-connected")],
    ["not-installed", report("unavailable", "not-installed")],
    ["identity-required", report("unavailable", "identity-required")],
  ])("never rests for what is the channel's own (%s)", async (_name, answer) => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 12) } });
    s.world.answer = () => answer;
    await s.minutes(2 * 60);
    expect(rests(s.diagnostics)).toEqual([]);
  });

  it("does not rest for one or two failing channels", async () => {
    const s = lane({ enabled: ["nopixel"], live: { nopixel: logins("gta", 2) } });
    s.world.answer = () => FAILURES["503"];
    await s.minutes(2 * 60);
    expect(rests(s.diagnostics)).toEqual([]);
  });
});
