import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCompatibility } from "@lurkloot/core";
import type {
  CompletedReward,
  PageFetcher,
  RewardCodeCheck,
  RewardCodeSource,
} from "@lurkloot/core/adapter";
import { REWARD_CODES_ALARM_NAME } from "@lurkloot/core/controller";
import { TwitchAdapter } from "@lurkloot/core/twitch";
import { buildDiagnosticsExport } from "@lurkloot/shared/diagnostics";
import { buildFailureReport } from "@lurkloot/shared/failureReport";
import type { DropCampaign, ExtensionSettings, SchedulerState } from "@lurkloot/shared/models";
import { rewardCodeReminderAt, signedInRewardCodes } from "@lurkloot/shared/rewardCodes";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { buildSettingsExportPayload } from "@lurkloot/shared/settingsExport";
import { DEFAULT_STATE, mergeSchedulerState } from "@lurkloot/core/defaults";
import {
  allDiagnostics,
  asSnapshot,
  deferred,
  farming,
  harness,
} from "../helpers/backgroundController";

// The reward-code service (#1454), driven over hours of its own job.

const START = Date.parse("2027-01-01T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SECRET = "SECRET CODE+12345";
const at = (offset: number) => new Date(START + offset).toISOString();

const reward = (id: string, patch: Partial<CompletedReward> = {}): CompletedReward => ({
  campaignId: "camp",
  rewardId: id,
  rewardName: `Reward ${id}`,
  gameName: "Game",
  ...patch,
});
const target = (rewardId: string) => ({
  platform: "twitch" as const,
  accountId: "me",
  campaignId: "camp",
  rewardId,
});

function fakeSource(rewards: CompletedReward[], check: RewardCodeCheck = { kind: "code" }) {
  let inFlight = 0;
  let most = 0;
  const one = async <T>(answer: T): Promise<T> => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return answer;
  };
  return {
    rewards,
    answer: check,
    get mostAtOnce() {
      return most;
    },
    list: vi.fn(function (this: void) {
      return one<Awaited<ReturnType<RewardCodeSource["list"]>>>({
        accountId: "me",
        rewards: source().rewards,
      });
    }),
    check: vi.fn((_reward: CompletedReward) => one(source().answer)),
    reveal: vi.fn((_target: unknown) => one<string | undefined>(SECRET)),
  };
  function source() {
    return current;
  }
}
let current: ReturnType<typeof fakeSource>;

function setup(
  source: ReturnType<typeof fakeSource> | undefined,
  overrides: Parameters<typeof harness>[1] & { settings?: Partial<ExtensionSettings> } = {},
) {
  const { settings, ...rest } = overrides;
  const env = harness(
    farming({ ...DEFAULT_SETTINGS, notifyRewardEarned: true, ...settings }),
    rest,
  );
  // The harness starts from DEFAULT_STATE itself, whose campaigns every test here
  // would share.
  if (env.state.campaigns === DEFAULT_STATE.campaigns)
    env.state.campaigns = { twitch: [], kick: [] };
  if (source) {
    current = source;
    Object.assign(env.twitch, { rewardCodes: source });
  }
  signIn(env, "me");
  return env;
}

function signIn(
  env: ReturnType<typeof harness>,
  accountId: string | undefined,
  status = "healthy",
) {
  env.state.authHealth = {
    ...env.state.authHealth,
    twitch: { status, checkedAt: at(0), ...(accountId ? { accountId } : {}) } as never,
  };
}

const run = (env: ReturnType<typeof harness>) => env.controller.runJob(REWARD_CODES_ALARM_NAME);

async function drive(env: ReturnType<typeof harness>, ms: number, stepMs = 5 * 60 * 1000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    vi.setSystemTime(Math.min(until, Date.now() + stepMs));
    await run(env);
  }
}

const earned = (type: "code" | "badge", obtainedAt = at(0)): DropCampaign => ({
  id: "camp",
  platform: "twitch",
  name: "Campaign",
  status: "active",
  rewards: [
    {
      id: "group",
      name: "Reward",
      benefits: [{ id: "b", name: "Benefit", type }],
      requiredMinutes: 0,
      watchedMinutes: 0,
      status: "claimed",
      obtainedAt,
    },
  ],
});
const records = (state: SchedulerState) => state.rewardCodes?.twitch?.records ?? [];
const record = (env: ReturnType<typeof harness>, id: string) =>
  records(env.state).find(({ rewardId }) => rewardId === id);
const requests = (source: ReturnType<typeof fakeSource>) =>
  source.list.mock.calls.length + source.check.mock.calls.length + source.reveal.mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("reading reward codes", () => {
  it("finds a code once, keeps no value and reads the list every six hours", async () => {
    const source = fakeSource([reward("a")], {
      kind: "code",
      expiresAt: at(30 * DAY),
      redeemUrl: "https://game.example/redeem",
    });
    const env = setup(source);
    await run(env);
    expect(records(env.state)).toEqual([
      {
        ...reward("a"),
        foundAt: at(0),
        expiresAt: at(30 * DAY),
        redeemUrl: "https://game.example/redeem",
      },
    ]);

    await drive(env, DAY);
    expect(source.list).toHaveBeenCalledTimes(5);
    expect(source.check).toHaveBeenCalledTimes(1);
    expect(source.reveal).not.toHaveBeenCalled();
    expect(source.mostAtOnce).toBe(1);
  });

  it("asks about ten rewards a read, one at a time, and gives up slowly on one without a code", async () => {
    const source = fakeSource(
      Array.from({ length: 25 }, (_, index) => reward(`r${index}`)),
      { kind: "none" },
    );
    const env = setup(source);
    await run(env);
    expect(source.check).toHaveBeenCalledTimes(10);
    expect(source.mostAtOnce).toBe(1);
    // A platform in trouble for a week does not finish a reward off.
    await drive(env, 7 * DAY, HOUR);
    source.answer = { kind: "code", expiresAt: at(90 * DAY) };
    await drive(env, 8 * DAY, HOUR);
    expect(records(env.state)).toHaveLength(25);

    const never = setup(fakeSource(current.rewards, { kind: "none" }));
    await drive(never, 40 * DAY, HOUR);
    // Five questions each, and none after that.
    expect(current.check).toHaveBeenCalledTimes(125);
  });

  it("finds a code that comes hours or weeks after the reward was earned", async () => {
    for (const delay of [7 * HOUR, 40 * DAY]) {
      vi.setSystemTime(START);
      const source = fakeSource([reward("a")], { kind: "none" });
      const env = setup(source);
      env.state.campaigns.twitch = [earned("code")];
      await drive(env, delay);
      expect(records(env.state)).toEqual([]);
      source.answer = { kind: "code", expiresAt: at(90 * DAY) };
      await drive(env, 1.5 * DAY, HOUR);
      expect(record(env, "a")).toBeDefined();
    }
  });

  it("asks daily at most, and not for ever, for a known code that never comes", async () => {
    const source = fakeSource([reward("a")], { kind: "none" });
    const env = setup(source);
    env.state.campaigns.twitch = [earned("code")];
    await drive(env, 100 * DAY, HOUR);
    expect(source.check.mock.calls.length).toBeLessThanOrEqual(65);
    const asked = source.check.mock.calls.length;
    await drive(env, 30 * DAY, HOUR);
    expect(source.check).toHaveBeenCalledTimes(asked);
  });

  it("keeps asking for a reward the inventory itself says is a code (#1543)", async () => {
    // Nothing stored knows the campaign, as after an install.
    const source = fakeSource([reward("a", { hasCode: true }), reward("b")], { kind: "none" });
    const env = setup(source);
    await drive(env, 40 * DAY, HOUR);
    source.answer = { kind: "code", expiresAt: at(90 * DAY) };
    await drive(env, 1.5 * DAY, HOUR);
    // A record takes neither the flag nor anything else a check did not confirm.
    expect(records(env.state)).toEqual([
      { ...reward("a"), foundAt: expect.any(String), expiresAt: at(90 * DAY) },
    ]);
  });

  it("does not ask for a code the inventory says has expired", async () => {
    const source = fakeSource([
      reward("old", { hasCode: true, expiresAt: at(-DAY) }),
      reward("new", { hasCode: true, expiresAt: at(DAY) }),
    ]);
    const env = setup(source);
    await run(env);
    expect(source.check.mock.calls.map(([{ rewardId }]) => rewardId)).toEqual(["new"]);
  });

  it("takes an expiry date the inventory gives later, but not over the code's own", async () => {
    const later = async (check: RewardCodeCheck, expiresAt: string) => {
      vi.setSystemTime(START);
      const source = fakeSource([reward("a", { hasCode: true })], check);
      const env = setup(source);
      await run(env);
      expect(record(env, "a")).toBeDefined();
      source.rewards = [reward("a", { hasCode: true, expiresAt })];
      await drive(env, DAY, HOUR);
      // The date is known now, so there is nothing left to ask.
      expect(source.check).toHaveBeenCalledTimes(1);
      return record(env, "a");
    };
    expect(await later({ kind: "code" }, at(5 * DAY))).toMatchObject({ expiresAt: at(5 * DAY) });
    expect(await later({ kind: "code" }, at(-HOUR))).toBeUndefined();
    for (const listed of [at(5 * DAY), at(-HOUR)])
      expect(await later({ kind: "code", expiresAt: at(30 * DAY) }, listed)).toMatchObject({
        expiresAt: at(30 * DAY),
      });
  });

  it("never asks about a badge", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    env.state.campaigns.twitch = [earned("badge")];
    await run(env);
    env.state.campaigns.twitch = [];
    await drive(env, 2 * DAY, HOUR);
    expect(source.check).not.toHaveBeenCalled();
  });

  it("finds the other codes while one reward is always refused", async () => {
    const source = fakeSource(["a", "b", "c", "d"].map((id) => reward(id)));
    source.check.mockImplementation(
      async ({ rewardId }): Promise<RewardCodeCheck> =>
        rewardId === "a" ? { kind: "unavailable" } : { kind: "code", expiresAt: at(90 * DAY) },
    );
    const env = setup(source);
    await drive(env, 30 * DAY, HOUR);
    expect(records(env.state).map(({ rewardId }) => rewardId)).toEqual(["b", "c", "d"]);
    const { rewardCodes } = env.state;
    expect(rewardCodes?.twitch?.progress?.["camp\na"]?.refused).toBe(true);
    expect(mergeSchedulerState(clone(env.state)).rewardCodes).toEqual(rewardCodes);
    // One question a read for the refused one.
    expect(source.check.mock.calls.length).toBeLessThanOrEqual(130);

    // A code earned now is still found within its hour.
    env.state.campaigns.twitch = [{ ...earned("code", at(30 * DAY)), id: "new" }];
    source.rewards = [...source.rewards, reward("e", { campaignId: "new" })];
    await drive(env, HOUR);
    expect(record(env, "e")).toBeDefined();
  });

  it.each([250, 600])("settles %i rewards, and still finds a new code", async (total) => {
    const source = fakeSource(
      Array.from({ length: total }, (_, index) => reward(`r${index}`)),
      { kind: "none" },
    );
    const env = setup(source);
    await drive(env, 100 * DAY, 6 * HOUR);
    const asked = source.check.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(5 * total);
    await drive(env, 30 * DAY, 6 * HOUR);
    expect(source.check).toHaveBeenCalledTimes(asked);
    const { progress = {} } = env.state.rewardCodes?.twitch ?? {};
    expect(Object.keys(progress).length).toBeLessThanOrEqual(500);

    const now = at(130 * DAY);
    env.state.campaigns.twitch = [{ ...earned("code", now), id: "new" }];
    source.rewards = [...source.rewards, reward("last", { campaignId: "new" })];
    source.answer = { kind: "code", expiresAt: at(200 * DAY) };
    await drive(env, HOUR);
    expect(record(env, "last")).toBeDefined();
  });

  it("finds a code listed last among many rewards nothing is known of", async () => {
    const source = fakeSource(Array.from({ length: 250 }, (_, index) => reward(`r${index}`)));
    source.check.mockImplementation(
      async ({ rewardId }): Promise<RewardCodeCheck> =>
        rewardId === "r249" ? { kind: "code", expiresAt: at(90 * DAY) } : { kind: "none" },
    );
    const env = setup(source);
    await drive(env, 8 * DAY, HOUR);
    expect(record(env, "r249")).toBeDefined();
  });

  it("looks sooner for the code of a reward just earned, for an hour", async () => {
    const source = fakeSource([reward("old", { campaignId: "other" })], { kind: "none" });
    const env = setup(source);
    await run(env);
    source.list.mockClear();
    source.check.mockClear();
    env.state.campaigns.twitch = [earned("code")];
    source.rewards = [reward("old", { campaignId: "other" }), reward("a")];
    await drive(env, HOUR - 1);
    // Every fifteen minutes, and only about the campaign just earned.
    expect(source.list.mock.calls.length).toBeLessThanOrEqual(4);
    expect(source.list.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(source.check.mock.calls.every(([{ campaignId }]) => campaignId === "camp")).toBe(true);

    source.list.mockClear();
    await drive(env, 5 * HOUR);
    expect(source.list.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("keeps looking sooner until every code reward earned together is found", async () => {
    const source = fakeSource([reward("a")], { kind: "code", expiresAt: at(90 * DAY) });
    const env = setup(source);
    const campaign = earned("code");
    env.state.campaigns.twitch = [
      { ...campaign, rewards: [...campaign.rewards, { ...campaign.rewards[0]!, id: "second" }] },
    ];
    await run(env);
    expect(record(env, "a")).toBeDefined();
    await drive(env, 30 * 60 * 1000);
    source.rewards = [reward("a"), reward("b")];
    await drive(env, 20 * 60 * 1000);
    expect(record(env, "b")).toBeDefined();
    // Both are found, so the quick reads end.
    source.list.mockClear();
    await drive(env, 5 * HOUR);
    expect(source.list).not.toHaveBeenCalled();
  });

  it("stays quiet for days when the platform refuses, and touches nothing else", async () => {
    const source = fakeSource([]);
    source.list.mockImplementation(async () => undefined);
    const env = setup(source);
    await run(env);
    const before = structuredClone(env.state);
    await drive(env, 7 * DAY, 10 * 60 * 1000);

    // Half an hour, doubling to six hours: 4 a day at most once it settles.
    expect(source.list.mock.calls.length).toBeLessThanOrEqual(33);
    const { rewardCodes: _codes, ...after } = env.state;
    const { rewardCodes: _before, ...rest } = before;
    expect(after).toEqual(rest);
    expect(env.state.rewardCodes?.twitch).toMatchObject({ records: [] });
    expect(allDiagnostics(env).every(({ level }) => level === "debug")).toBe(true);
    expect(env.deps.createNotification).not.toHaveBeenCalled();
    expect(env.deps.ensureTwitchIntegrity).not.toHaveBeenCalled();
    expect(env.deps.openWatchTab).not.toHaveBeenCalled();

    source.list.mockImplementation(async () => ({ accountId: "me", rewards: [reward("a")] }));
    await drive(env, 6 * HOUR);
    expect(env.state.rewardCodes?.twitch?.failures).toBeUndefined();
    expect(record(env, "a")).toBeDefined();
  });

  it("stops a read at the first refusal", async () => {
    const source = fakeSource([reward("a"), reward("b")], { kind: "unavailable" });
    const env = setup(source);
    await run(env);
    expect(source.check).toHaveBeenCalledTimes(1);
    expect(records(env.state)).toEqual([]);
    expect(env.state.rewardCodes?.twitch?.failures).toBe(1);
  });

  it("reads nothing when the platform is off, signed out or has no codes", async () => {
    const source = fakeSource([reward("a")]);
    const off = setup(source);
    off.settings.platform.twitch.enabled = false;
    await run(off);
    const out = setup(source);
    signIn(out, undefined, "signed_out");
    await run(out);
    expect(requests(source)).toBe(0);
    const none = setup(undefined);
    await drive(none, HOUR);
    expect(none.state.rewardCodes).toBeUndefined();
  });

  it("reads nothing while the state cannot be saved", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source, {
      saveState: async () => {
        throw new Error("storage is full");
      },
    });
    await drive(env, DAY, HOUR);
    expect(requests(source)).toBe(0);
  });

  it("drops the list of another account", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    await run(env);
    await env.controller.handleMessage({
      type: "markRewardCodeRedeemed",
      ...target("a"),
      redeemed: true,
    });
    expect(record(env, "a")?.redeemedAt).toBe(at(0));

    signIn(env, "other");
    // Answered for the account that just left: not written under the new one.
    await run(env);
    expect(env.state.rewardCodes?.twitch).toMatchObject({ accountId: "other", records: [] });
    source.list.mockImplementation(async () => ({ accountId: "other", rewards: [reward("a")] }));
    await drive(env, 6 * HOUR);
    expect(record(env, "a")).toBeDefined();
    expect(record(env, "a")).not.toHaveProperty("redeemedAt");
  });
});

describe("the reminder", () => {
  const expiring = (ms: number): RewardCodeCheck => ({ kind: "code", expiresAt: at(ms) });
  const alerts = (env: ReturnType<typeof harness>) =>
    env.deps.createNotification.mock.calls.map(([{ title, message }]) => ({ title, message }));

  it("is raised once, a day before, across a restart", async () => {
    const source = fakeSource([reward("a")], expiring(3 * DAY));
    const env = setup(source);
    await run(env);
    await drive(env, 2 * DAY - 1);
    expect(alerts(env)).toEqual([]);
    await drive(env, 1);
    expect(alerts(env)).toEqual([
      {
        title: "Code expires soon",
        message: "Your code for Reward a expires in less than a day. Redeem it before then.",
      },
    ]);

    const restarted = setup(source, { initialState: mergeSchedulerState(clone(env.state)) });
    await drive(restarted, 2 * DAY, HOUR);
    expect(alerts(restarted)).toEqual([]);
    expect(alerts(env)).toHaveLength(1);
  });

  it("comes sooner than a day for a code found later than that", async () => {
    const env = setup(fakeSource([reward("a")], expiring(8 * HOUR)));
    await run(env);
    await drive(env, 4 * HOUR - 1);
    expect(alerts(env)).toEqual([]);
    await drive(env, 5 * 60 * 1000);
    expect(alerts(env)).toHaveLength(1);
  });

  it("waits for the network of nothing", async () => {
    const source = fakeSource([reward("a")], expiring(2 * DAY));
    const env = setup(source);
    await run(env);
    source.list.mockImplementation(async () => undefined);
    signIn(env, "me", "unavailable");
    await drive(env, 2 * DAY, HOUR);
    expect(alerts(env)).toHaveLength(1);
  });

  it.each([
    [
      "a redeemed code",
      async (env: ReturnType<typeof harness>) => {
        await env.controller.handleMessage({
          type: "markRewardCodeRedeemed",
          ...target("a"),
          redeemed: true,
        });
      },
    ],
    [
      "a code the inventory no longer lists",
      async () => {
        current.rewards = [];
      },
    ],
    ["another account", async (env: ReturnType<typeof harness>) => signIn(env, "other")],
    [
      "a signed-out account",
      async (env: ReturnType<typeof harness>) => signIn(env, undefined, "signed_out"),
    ],
    [
      "the alert switched off",
      async (env: ReturnType<typeof harness>) => {
        env.settings.notifyRewardEarned = false;
      },
    ],
    [
      "a game that is not starred while only favourites alert",
      async (env: ReturnType<typeof harness>) => {
        env.settings.notifyRewardEarnedFavouritesOnly = true;
      },
    ],
  ])("is not raised for %s", async (_, change) => {
    const env = setup(fakeSource([reward("a")], expiring(3 * DAY)));
    await run(env);
    await change(env);
    await drive(env, 4 * DAY, HOUR);
    expect(alerts(env)).toEqual([]);
  });

  it("follows the settings as they are when it is raised, not when the run began", async () => {
    const env = setup(fakeSource([reward("a")], expiring(3 * DAY)));
    await run(env);
    vi.setSystemTime(START + 2.5 * DAY);
    const began = env.settings;
    env.deps.loadSettings.mockResolvedValue({ ...began, notifyRewardEarned: false });
    env.deps.loadSettings.mockResolvedValueOnce(began);
    await run(env);
    expect(alerts(env)).toEqual([]);
    expect(record(env, "a")).not.toHaveProperty("remindedAt");
    env.deps.loadSettings.mockResolvedValue(began);
    await run(env);
    expect(alerts(env)).toHaveLength(1);
  });

  it("passes over codes of games not starred, and keeps them for when they are", async () => {
    // More than one run raises, all found before the starred one.
    const others = ["b", "c", "d", "e", "f", "g"];
    const env = setup(
      fakeSource(
        [...others.map((id) => reward(id, { gameName: "Other" })), reward("a")],
        expiring(3 * DAY),
      ),
      { settings: { notifyRewardEarnedFavouritesOnly: true } },
    );
    const star = (...names: string[]) => {
      env.settings.platform.twitch.favouriteCategories = names.map((name) => ({ id: name, name }));
    };
    star("Game");
    await drive(env, 2 * DAY + 2 * HOUR, HOUR);
    expect(records(env.state)).toHaveLength(7);
    expect(alerts(env)).toEqual([
      expect.objectContaining({ message: expect.stringContaining("Reward a") }),
    ]);
    for (const id of others) expect(record(env, id)).not.toHaveProperty("remindedAt");

    star("Game", "Other");
    await drive(env, 3 * HOUR, HOUR);
    expect(alerts(env)).toHaveLength(7);
  });

  it.each<[string, Partial<DropCampaign>, Partial<CompletedReward>]>([
    [
      "one of several categories, which the inventory does not name",
      {
        categories: [
          { id: "21", name: "Other" },
          { id: "13", name: "Rust" },
        ],
      },
      { gameName: undefined },
    ],
    [
      "a game the star has under another name",
      { categoryId: "13", gameName: "Rust 2" },
      { gameName: "Rust 2" },
    ],
  ])("matches a star by the campaign's categories: %s", async (_, game, listed) => {
    const settings = farming({ ...DEFAULT_SETTINGS, notifyRewardEarnedFavouritesOnly: true });
    settings.platform.twitch.favouriteCategories = [{ id: "13", name: "Rust" }];
    const source = fakeSource([reward("a", listed)], expiring(3 * DAY));
    const env = setup(source, { settings });
    env.state.campaigns.twitch = [{ ...earned("code"), ...game }];
    await run(env);

    // The campaign is long gone by the reminder, and the host has restarted.
    const later = mergeSchedulerState(clone(env.state));
    later.campaigns.twitch = [];
    const restarted = setup(source, { settings, initialState: later });
    await drive(restarted, 2 * DAY + HOUR, HOUR);
    expect(alerts(restarted)).toHaveLength(1);
  });

  it("raises none for a code without an expiry date, or one that expired unseen", async () => {
    const env = setup(fakeSource([reward("a")], { kind: "code" }));
    await run(env);
    await drive(env, 40 * DAY, 6 * HOUR);
    const late = setup(fakeSource([reward("a")], expiring(41 * DAY)));
    await run(late);
    vi.setSystemTime(START + 42 * DAY);
    await run(late);
    expect(alerts(env)).toEqual([]);
    expect(alerts(late)).toEqual([]);
  });

  it("is raised for a code whose expiry date came later", async () => {
    const source = fakeSource([reward("a")], { kind: "code" });
    const env = setup(source);
    await run(env);
    source.answer = expiring(5 * DAY);
    await drive(env, 5 * DAY - 1, HOUR);
    expect(record(env, "a")).toMatchObject({ foundAt: at(0), expiresAt: at(5 * DAY) });
    expect(alerts(env)).toHaveLength(1);
  });

  it("comes before the expiry when the clock was ahead as the code was found", () => {
    const found = { ...reward("a"), foundAt: at(9 * DAY), expiresAt: at(3 * DAY) };
    expect(rewardCodeReminderAt(found)).toBe(START + 2 * DAY);
  });

  it("is not raised when it cannot be recorded", async () => {
    let broken = false;
    const env = setup(fakeSource([reward("a")], expiring(3 * DAY)), {
      saveState: async (next) => {
        if (broken) throw new Error("storage is full");
        saved = next;
      },
    });
    let saved: SchedulerState = env.state;
    env.deps.loadState.mockImplementation(async () => saved);
    signIn(env, "me");
    await run(env);
    expect(records(saved)).toHaveLength(1);
    broken = true;
    await drive(env, 2.5 * DAY, HOUR);
    expect(alerts(env)).toEqual([]);
    broken = false;
    await drive(env, HOUR);
    expect(alerts(env)).toHaveLength(1);
  });
});

describe("showing and marking a code", () => {
  it("asks the platform only for a code it found for this account", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    await run(env);
    const reveal = (id: string) =>
      env.controller.handleMessage({ type: "revealRewardCode", ...target(id) });
    await expect(reveal("a")).resolves.toEqual({ ok: true, code: SECRET });
    await expect(reveal("unknown")).resolves.toEqual({ ok: false });
    signIn(env, "other");
    await expect(reveal("a")).resolves.toEqual({ ok: false });
    expect(source.reveal).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the account that was signed in before", { accountId: "me" }],
    ["nobody", { accountId: undefined }],
  ])("refuses a request made for %s", async (_, owner) => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    await run(env);
    // Another account, which has the same reward.
    signIn(env, "other");
    source.list.mockImplementation(async () => ({ accountId: "other", rewards: source.rewards }));
    await run(env);
    expect(env.state.rewardCodes?.twitch?.accountId).toBe("other");
    expect(record(env, "a")).toBeDefined();
    const asked = { ...target("a"), ...owner } as ReturnType<typeof target>;
    await expect(
      env.controller.handleMessage({ type: "revealRewardCode", ...asked }),
    ).resolves.toEqual({ ok: false });
    expect(source.reveal).not.toHaveBeenCalled();
    await env.controller.handleMessage({
      type: "markRewardCodeRedeemed",
      ...asked,
      redeemed: true,
    });
    expect(record(env, "a")).not.toHaveProperty("redeemedAt");
  });

  it("withholds the code when the sign-in can no longer be checked", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    await run(env);
    const answer = deferred<string | undefined>();
    source.reveal.mockImplementation(() => answer.promise);
    const shown = env.controller.handleMessage({ type: "revealRewardCode", ...target("a") });
    await vi.waitFor(() => expect(source.reveal).toHaveBeenCalled());
    signIn(env, undefined, "unavailable");
    answer.resolve(SECRET);
    await expect(shown).resolves.toEqual({ ok: false });
  });

  it("keeps a new code when only redeemed ones fill the list", async () => {
    const source = fakeSource(
      Array.from({ length: 200 }, (_, index) => reward(`r${index}`)),
      { kind: "code", expiresAt: at(90 * DAY) },
    );
    const env = setup(source);
    await drive(env, 6 * DAY, HOUR);
    const list = env.state.rewardCodes?.twitch;
    expect(list?.records).toHaveLength(200);
    env.state.rewardCodes = {
      twitch: { ...list!, records: list!.records.map((each) => ({ ...each, redeemedAt: at(0) })) },
    };
    source.rewards = [...source.rewards, reward("new")];
    await drive(env, 6 * HOUR);
    const reloaded = records(mergeSchedulerState(clone(env.state)));
    expect(reloaded).toHaveLength(200);
    expect(reloaded.map(({ rewardId }) => rewardId)).toContain("new");
  });

  it("asks once for two presses, and withholds the code when the account changed", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    await run(env);
    const answer = deferred<string | undefined>();
    source.reveal.mockImplementation(() => answer.promise);
    const message = { type: "revealRewardCode", ...target("a") } as const;
    const pending = [env.controller.handleMessage(message), env.controller.handleMessage(message)];
    await vi.waitFor(() => expect(source.reveal).toHaveBeenCalled());
    signIn(env, "other");
    answer.resolve(SECRET);
    await expect(Promise.all(pending)).resolves.toEqual([{ ok: false }, { ok: false }]);
    expect(source.reveal).toHaveBeenCalledTimes(1);
  });

  it("hides a redeemed code and brings it back", async () => {
    const env = setup(fakeSource([reward("a")]));
    await run(env);
    const mark = async (redeemed: boolean) =>
      asSnapshot(
        await env.controller.handleMessage({
          type: "markRewardCodeRedeemed",
          ...target("a"),
          redeemed,
        }),
      );
    expect(records((await mark(true)).state)[0]?.redeemedAt).toBe(at(0));
    expect(records((await mark(false)).state)[0]).not.toHaveProperty("redeemedAt");
  });

  it("keeps the list, and takes marks, while the sign-in cannot be checked", async () => {
    const source = fakeSource([reward("a")]);
    const env = setup(source);
    await run(env);
    signIn(env, undefined, "unavailable");
    expect(signedInRewardCodes(env.state, "twitch")?.records).toHaveLength(1);
    await env.controller.handleMessage({
      type: "markRewardCodeRedeemed",
      ...target("a"),
      redeemed: true,
    });
    expect(record(env, "a")?.redeemedAt).toBe(at(0));
    // Whose code the platform would answer with is unknown.
    await expect(
      env.controller.handleMessage({ type: "revealRewardCode", ...target("a") }),
    ).resolves.toEqual({ ok: false });
    expect(source.reveal).not.toHaveBeenCalled();
    for (const status of ["signed_out", "missing_credentials"]) {
      signIn(env, undefined, status);
      expect(signedInRewardCodes(env.state, "twitch")).toBeUndefined();
    }
  });

  it("keeps a mark made while a tick is under way", async () => {
    const env = setup(fakeSource([reward("a")]));
    await run(env);
    const gate = deferred<void>();
    vi.mocked(env.twitch.checkAuthHealth).mockResolvedValue({
      status: "healthy",
      accountId: "me",
    } as never);
    vi.mocked(env.twitch.refreshCampaigns).mockImplementation(async () => {
      await gate.promise;
      return [];
    });
    const tick = env.controller.tick(["twitch"]);
    await vi.waitFor(() => expect(env.twitch.refreshCampaigns).toHaveBeenCalled());
    await env.rawController.handleMessage({
      type: "markRewardCodeRedeemed",
      ...target("a"),
      redeemed: true,
    });
    gate.resolve();
    await tick;
    expect(record(env, "a")?.redeemedAt).toBeDefined();
  });
});

// The guard for every place a code could leak to. The platform's own answers,
// errors included, carry the secret; only `revealRewardCode` may pass it on.
describe("a code stays out of everything but the answer to Show code", () => {
  it.each([
    ["answers", false],
    ["errors that quote it", true],
  ])("with %s", async (_, failing) => {
    let fail = false;
    const operations: string[] = [];
    const fetcher = {
      fetchJson: async (_url: string, init?: RequestInit) => {
        const { operationName } = JSON.parse(String(init?.body)) as { operationName: string };
        operations.push(operationName);
        if (fail) throw new Error(`HTTP 500 near ${SECRET}`);
        if (operationName === "EarnedRewardCodes")
          return {
            data: {
              currentUser: {
                id: "me",
                inventory: {
                  earnedDropRewards: {
                    edges: [
                      {
                        node: {
                          status: "CLAIMED",
                          item: {
                            id: "a",
                            name: "Reward a",
                            distributionType: "CODE",
                            // The code as a form would write it.
                            redemptionURL: "https://game.example/redeem?code=SECRET+CODE%2B12345",
                          },
                          campaign: { id: "camp", brandName: "Game" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
        return {
          data: {
            currentUser: {
              inventory: { rewardValue: { value: SECRET, expiresAt: at(3 * DAY) } },
            },
          },
        };
      },
    } as unknown as PageFetcher;
    const posted: string[] = [];
    const logged: unknown[] = [];
    const consoles = (["debug", "error", "info", "log", "warn"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args)),
    );
    const env = setup(undefined, {
      settings: {
        diagnosticLogging: true,
        notifications: {
          discord: {
            webhookUrl: `https://discord.com/api/webhooks/123456789012345678/${"a".repeat(68)}`,
          },
        },
      } as Partial<ExtensionSettings>,
      notificationFetch: async (_url, init) => {
        posted.push(String(init.body));
        return new Response(null, { status: 204 });
      },
    });
    const adapterEvents: unknown[] = [];
    const { rewardCodes } = new TwitchAdapter(
      fetcher,
      async () => true,
      {
        compatibility: resolveCompatibility(DEFAULT_SETTINGS.compatibility, {
          host: "extension",
          twitchIdentity: "web",
        }).compatibility.twitch,
      },
      (event) => adapterEvents.push(event),
    );
    Object.assign(env.twitch, { rewardCodes });

    await run(env);
    expect(record(env, "a")).toMatchObject({ expiresAt: at(3 * DAY) });
    fail = failing;
    const revealed = await env.controller.handleMessage({
      type: "revealRewardCode",
      ...target("a"),
    });
    expect(revealed).toEqual(failing ? { ok: false } : { ok: true, code: SECRET });
    const marked = await env.controller.handleMessage({
      type: "markRewardCodeRedeemed",
      ...target("a"),
      redeemed: false,
    });
    await drive(env, 2.5 * DAY, HOUR);
    await env.controller.settleBackgroundWork();
    // Both reads, the reminder and its post really happened.
    expect(operations).toEqual(expect.arrayContaining(["EarnedRewardCodes", "RewardCodeModal"]));
    expect(env.deps.createNotification).toHaveBeenCalledTimes(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("Reward a");

    const snapshot = asSnapshot(await env.controller.handleMessage({ type: "getSnapshot" }));
    const events = env.reportEvents.mock.calls.flatMap(([batch]) => batch);
    const history = events.map((event, index) => ({ ...event, id: `${index}`, at: at(0) }));
    const surfaces: Record<string, unknown> = {
      "saved state": [env.state, env.deps.saveState.mock.calls],
      snapshot: [snapshot, marked],
      "activity and diagnostics": [events, adapterEvents],
      notifications: [env.deps.createNotification.mock.calls, posted],
      console: logged,
      "diagnostics export": buildDiagnosticsExport({
        events: history,
        version: "1",
        environment: { label: "browser", value: "test" },
        locale: "en",
        at: at(0),
        snapshot,
      }),
      "failure report": buildFailureReport({
        platform: "twitch",
        version: "1",
        userAgent: "test",
        locale: "en",
        at: at(0),
        settings: env.settings,
        state: env.state,
        events: history as never,
      }),
      "settings export": buildSettingsExportPayload(env.settings),
      "stored record, reloaded": mergeSchedulerState({
        ...clone(env.state),
        rewardCodes: {
          twitch: {
            ...env.state.rewardCodes?.twitch,
            ...{ code: SECRET },
            records: records(env.state).map((entry) => ({ ...entry, code: SECRET, value: SECRET })),
          },
        },
      } as never),
    };
    for (const spy of consoles) spy.mockRestore();
    // The link is the code in another spelling.
    for (const [name, content] of Object.entries(surfaces))
      for (const leak of [SECRET, "game.example"])
        expect(JSON.stringify(content), name).not.toContain(leak);
  });
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
