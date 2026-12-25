import { describe, expect, it, vi } from "vitest";
import type {
  ChannelCandidate,
  DropCampaign,
  DropReward,
  ExtensionSettings,
  SchedulerState,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { EffectExecutor, driveEffects, perform } from "@lurkloot/core/effectExecutor";
import {
  decidePlatformTick,
  startSchedulerTick,
  type SchedulerEffect,
  type SchedulerEffectType,
  type SchedulerEffects,
  type SchedulerTickInput,
} from "@lurkloot/core/scheduler";
import {
  selectionAdapterFromDiscoverySnapshot,
  type DiscoverySnapshot,
} from "@lurkloot/core/discoverySnapshot";
import {
  ChannelPointsClaimGate,
  registerChannelPointsClaimEffect,
} from "@lurkloot/core/background/channelPoints";
import { registerRewardClaimEffect } from "@lurkloot/core/background/claimService";
import {
  KickChallengeClaimGate,
  registerKickRuntimeEffects,
} from "@lurkloot/core/background/kickRuntime";
import { createTickEffectExecutor } from "@lurkloot/core/background/tickEffects";
import { registerWatchTabEffects } from "@lurkloot/core/background/manualWatch";
import { registerSupplementalTargetEffect } from "@lurkloot/core/background/supplementalSources";
import { createTabRegistry } from "@lurkloot/core/tabRegistry";
import { UnusableWatchTabError } from "@lurkloot/core/watchTabError";
import { DEFAULT_STATE } from "../src/core/storage";

// The scheduler tick decides from plain inputs and names its side effects
// (#599). These tests drive it with canned effect results: no adapter, no port.

const reward = (id: string, patch: Partial<DropReward> = {}): DropReward => ({
  id,
  name: id,
  requiredMinutes: 60,
  watchedMinutes: 20,
  status: "in_progress",
  ...patch,
});

const campaign = (id: string, rewards: DropReward[]): DropCampaign => ({
  id,
  platform: "twitch",
  name: id,
  status: "active",
  rewards,
  endsAt: "2099-01-01T00:00:00.000Z",
});

const channel = (username: string): ChannelCandidate => ({
  platform: "twitch",
  username,
  displayName: username,
  url: `https://www.twitch.tv/${username}`,
  live: true,
});

function snapshot(campaigns: DropCampaign[], candidate: ChannelCandidate): DiscoverySnapshot {
  return {
    platform: "twitch",
    revision: 1,
    observedAt: Date.now(),
    complete: true,
    idleCandidates: [],
    followedChannels: [],
    metrics: {
      campaigns: campaigns.length,
      candidates: 1,
      cacheHits: 0,
      cacheMisses: 1,
      batchRequests: 1,
      singleFallbacks: 0,
    },
    campaigns: campaigns.map((entry) => ({
      campaign: entry,
      candidates: [
        {
          candidate,
          live: true,
          categoryMatches: true,
          eligible: true as const,
          observedAt: Date.now(),
        },
      ],
    })),
  };
}

function settings(patch: Partial<ExtensionSettings> = {}): ExtensionSettings {
  return {
    ...DEFAULT_SETTINGS,
    tablessMode: false,
    ...patch,
    platform: {
      twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true, autoClaimChannelPoints: true },
      kick: { ...DEFAULT_SETTINGS.platform.kick, enabled: false },
    },
  };
}

const state: SchedulerState = {
  ...DEFAULT_STATE,
  authHealth: { twitch: { status: "healthy" }, kick: { status: "healthy" } },
};

function input(
  campaigns: DropCampaign[],
  candidate: ChannelCandidate,
  patch: Partial<SchedulerTickInput> = {},
): SchedulerTickInput {
  const discovered = snapshot(campaigns, candidate);
  return {
    state,
    settings: settings(),
    platforms: ["twitch"],
    discovery: { twitch: { campaigns, complete: true } },
    selectionViews: {
      twitch: selectionAdapterFromDiscoverySnapshot(discovered, state.sessions.twitch),
    },
    capabilities: {
      twitch: {
        supportsTabless: true,
        watchTabs: true,
        claimChallenges: false,
        claimChannelPoints: true,
      },
    },
    ...patch,
  };
}

type CannedResults = {
  [K in SchedulerEffectType]?: (
    effect: SchedulerEffects[K]["effect"],
  ) => SchedulerEffects[K]["result"];
};

// Runs the Twitch tick, answering each effect from `results`, and returns the
// effects in the order the tick named them.
async function decide(tickInput: SchedulerTickInput, results: CannedResults = {}) {
  const tick = startSchedulerTick(tickInput);
  const effects: SchedulerEffect[] = [];
  await driveEffects(decidePlatformTick(tick, "twitch", tickInput), async (effect) => {
    effects.push(effect);
    const answer = results[effect.type] as ((effect: SchedulerEffect) => unknown) | undefined;
    if (answer) return answer(effect);
    if (effect.type === "claimRewards") return { campaigns: effect.campaigns, events: [] };
    if (effect.type === "openWatchTab") return { tabId: 7, managedByExtension: true };
    if (effect.type === "releasePageContexts") return effect.contexts;
    if (effect.type === "claimChannelPoints") return false;
    return undefined;
  });
  return { tick, effects };
}

describe("effect executor", () => {
  type TestEffects = { ping: { effect: { type: "ping"; value: number }; result: number } };

  it("gives every effect type exactly one handler", async () => {
    const executor = new EffectExecutor<TestEffects, undefined>().register(
      "ping",
      ({ value }) => value + 1,
    );
    expect(() => executor.register("ping", ({ value }) => value)).toThrow(
      'Effect "ping" already has a handler',
    );
    await expect(executor.run({ type: "ping", value: 1 }, undefined)).resolves.toBe(2);
  });

  it("rejects an effect nobody handles", async () => {
    const executor = new EffectExecutor<TestEffects, undefined>();
    await expect(executor.run({ type: "ping", value: 1 }, undefined)).rejects.toThrow(
      'Effect "ping" has no handler',
    );
  });

  it("resumes the deciding code with the handler's result, or throws its error at the yield", async () => {
    async function* decideTwice() {
      const first = yield* perform<TestEffects, "ping">({ type: "ping", value: 1 });
      try {
        yield* perform<TestEffects, "ping">({ type: "ping", value: -1 });
        return "unreachable";
      } catch (error) {
        return `${first} then ${(error as Error).message}`;
      }
    }
    const result = await driveEffects(decideTwice(), async (effect) => {
      if (effect.value < 0) throw new Error("refused");
      return effect.value * 10;
    });
    expect(result).toBe("10 then refused");
  });

  it("starts no effect once the signal aborts, and still closes the deciding code", async () => {
    const abort = new AbortController();
    const ran: number[] = [];
    let closed = false;
    async function* decideTwice() {
      try {
        yield* perform<TestEffects, "ping">({ type: "ping", value: 1 });
        yield* perform<TestEffects, "ping">({ type: "ping", value: 2 });
      } finally {
        closed = true;
      }
    }
    const driving = driveEffects(
      decideTwice(),
      async (effect) => {
        ran.push(effect.value);
        abort.abort(new Error("reset"));
        return 0;
      },
      abort.signal,
    );

    await expect(driving).rejects.toThrow("reset");
    expect(ran).toEqual([1]);
    expect(closed).toBe(true);
  });

  // #591: no interim handlers remain. Every effect type is registered by the
  // service that owns it, exactly once.
  it("starts empty: every scheduler effect type belongs to an owning service", () => {
    const executor = createTickEffectExecutor();
    const types: SchedulerEffectType[] = [
      "stopWatchTab",
      "openWatchTab",
      "selectSupplementalTarget",
      "claimRewards",
      "claimChallenges",
      "releasePageContexts",
      "claimChannelPoints",
    ];
    for (const type of types) expect(executor.has(type)).toBe(false);
  });

  it("leaves watch tabs to manual watch's handlers", () => {
    const executor = createTickEffectExecutor();
    registerWatchTabEffects(executor, undefined);
    expect(executor.has("openWatchTab")).toBe(true);
    expect(executor.has("stopWatchTab")).toBe(true);
    expect(() => registerWatchTabEffects(executor, undefined)).toThrow();
  });

  it("leaves supplemental target selection to the supplemental sources' one handler", () => {
    const executor = createTickEffectExecutor();
    registerSupplementalTargetEffect(executor, undefined);
    expect(executor.has("selectSupplementalTarget")).toBe(true);
    expect(() => registerSupplementalTargetEffect(executor, undefined)).toThrow();
  });

  it("selects supplemental targets only for Twitch, through the port", async () => {
    const select = vi.fn(async () => ({
      id: "nopixel",
      tablessOnly: true as const,
      channel: {
        platform: "twitch" as const,
        username: "x",
        url: "https://www.twitch.tv/x",
        live: true,
      },
    }));
    const executor = registerSupplementalTargetEffect(createTickEffectExecutor(), { select });
    const context = {
      adapters: {},
      settings: DEFAULT_SETTINGS,
      tabRegistry: createTabRegistry(),
      emit: () => undefined,
    };
    const state = structuredClone(DEFAULT_STATE);
    await expect(
      executor.run(
        { type: "selectSupplementalTarget", platform: "kick", state, source: "nopixel" },
        context,
      ),
    ).resolves.toBeUndefined();
    await expect(
      executor.run(
        { type: "selectSupplementalTarget", platform: "twitch", state, source: "nopixel" },
        context,
      ),
    ).resolves.toMatchObject({ id: "nopixel" });
    expect(select).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledWith(state, DEFAULT_SETTINGS, undefined, "nopixel");
  });

  it("leaves the reward claim to the claim service's one handler", () => {
    const executor = createTickEffectExecutor();
    expect(executor.has("claimRewards")).toBe(false);

    registerRewardClaimEffect(executor, {});
    expect(executor.has("claimRewards")).toBe(true);
    expect(() => registerRewardClaimEffect(executor, {})).toThrow();
  });

  it("leaves the challenge claim and page-context release to the Kick runtime's one handler each", () => {
    const executor = createTickEffectExecutor();
    expect(executor.has("claimChallenges")).toBe(false);
    expect(executor.has("releasePageContexts")).toBe(false);

    registerKickRuntimeEffects(executor, new KickChallengeClaimGate());
    expect(executor.has("claimChallenges")).toBe(true);
    expect(executor.has("releasePageContexts")).toBe(true);
    expect(() => registerKickRuntimeEffects(executor, new KickChallengeClaimGate())).toThrow();
  });

  it("leaves the channel-points claim to the channel-points service's one handler", () => {
    const executor = createTickEffectExecutor();
    expect(executor.has("claimChannelPoints")).toBe(false);

    registerChannelPointsClaimEffect(executor, new ChannelPointsClaimGate());
    expect(executor.has("claimChannelPoints")).toBe(true);
    expect(() =>
      registerChannelPointsClaimEffect(executor, new ChannelPointsClaimGate()),
    ).toThrow();
  });
});

describe("scheduler tick decisions from plain inputs", () => {
  it("claims, then opens the watch tab, then claims channel points", async () => {
    const drops = campaign("drops", [reward("first")]);
    const creator = channel("creator");
    const { tick, effects } = await decide(input([drops], creator));

    expect(effects.map((effect) => effect.type)).toEqual([
      "claimRewards",
      "openWatchTab",
      "claimChannelPoints",
    ]);
    expect(effects[1]).toMatchObject({
      type: "openWatchTab",
      channel: expect.objectContaining({ username: "creator" }),
    });
    expect(tick.state.sessions.twitch).toMatchObject({
      status: "watching",
      campaignId: "drops",
      rewardId: "first",
      watchMode: "tab",
      tabId: 7,
      tabManagedByExtension: true,
    });
    expect(tick.state.managedWatchTabs?.twitch).toMatchObject({ tabId: 7, ownedByExtension: true });
  });

  it("decides on the campaigns its claims produced", async () => {
    // The second reward needs the first claimed. The claim result satisfies
    // that, so this same tick selects the second reward.
    const first = reward("first", { status: "claimable", watchedMinutes: 60 });
    const second = reward("second", {
      watchedMinutes: 0,
      status: "locked",
      preconditionRewardIds: ["first"],
      preconditionsMet: false,
    });
    const drops = campaign("drops", [first, second]);
    const { tick } = await decide(input([drops], channel("creator")), {
      claimRewards: ({ campaigns }) => ({
        campaigns: campaigns.map((entry) => ({
          ...entry,
          rewards: entry.rewards.map((candidate) =>
            candidate.id === "first"
              ? { ...candidate, status: "claimed" as const }
              : { ...candidate, preconditionsMet: true },
          ),
        })),
        events: [],
      }),
    });

    expect(tick.state.sessions.twitch).toMatchObject({ status: "watching", rewardId: "second" });
    expect(tick.state.campaigns.twitch[0].rewards[0].status).toBe("claimed");
  });

  it("closes the tab it just opened when the selection went stale meanwhile", async () => {
    const creator = channel("creator");
    const { tick, effects } = await decide(
      input([campaign("drops", [reward("first")])], creator, {
        selectionIsCurrent: { twitch: () => false },
      }),
    );

    // The selection is checked before any tab effect and is already stale.
    expect(effects.map((effect) => effect.type)).toEqual(["claimRewards"]);
    expect(tick.state.sessions.twitch.status).not.toBe("watching");

    let current = true;
    const late = await decide(
      input([campaign("drops", [reward("first")])], creator, {
        selectionIsCurrent: { twitch: () => current },
      }),
      {
        openWatchTab: () => {
          current = false;
          return { tabId: 9, managedByExtension: true };
        },
      },
    );
    expect(late.effects.map((effect) => effect.type)).toEqual([
      "claimRewards",
      "openWatchTab",
      "stopWatchTab",
    ]);
    expect(late.effects[2]).toMatchObject({ session: { tabId: 9, tabManagedByExtension: true } });
    expect(late.tick.state.managedWatchTabs?.twitch).toBeUndefined();
  });

  it("counts and retains an opened tab if selection goes stale and cleanup fails", async () => {
    let current = true;
    const { tick, effects } = await decide(
      input([campaign("drops", [reward("first")])], channel("creator"), {
        selectionIsCurrent: { twitch: () => current },
      }),
      {
        openWatchTab: () => {
          current = false;
          return { tabId: 9, managedByExtension: true };
        },
        stopWatchTab: () => "still_open",
      },
    );
    expect(effects.at(-1)).toMatchObject({ type: "stopWatchTab", closeManagedTab: true });
    expect(tick.state.managedWatchTabs?.twitch).toMatchObject({ tabId: 9, pendingClose: true });
    expect(tick.state.criticalHealth?.twitch?.managedTabOpens).toHaveLength(1);
  });

  it("stops the tab and releases the page context for a disabled platform", async () => {
    const tickInput = input([], channel("creator"), {
      settings: {
        ...settings(),
        platform: {
          ...settings().platform,
          twitch: { ...settings().platform.twitch, enabled: false },
        },
      },
    });
    const { tick, effects } = await decide(tickInput);

    expect(effects.map((effect) => effect.type)).toEqual(["stopWatchTab", "releasePageContexts"]);
    expect(effects[1]).toMatchObject({ reason: "automation_disabled" });
    expect(tick.state.sessions.twitch).toMatchObject({
      status: "paused",
      reasonCode: "automation_disabled",
    });
  });

  it("turns an effect's error into the platform error session", async () => {
    const { tick } = await decide(
      input([campaign("drops", [reward("first")])], channel("creator")),
      {
        openWatchTab: () => {
          throw new Error("tab refused");
        },
      },
    );

    expect(tick.state.sessions.twitch).toMatchObject({
      status: "error",
      reasonCode: "platform_error",
      errorChecks: 1,
      message: "tab refused",
    });
  });

  it.each(["manual", "disabled", "signed out", "idle", "tabless"])(
    "retains a refused close while %s and releases it after a successful retry",
    async (gate) => {
      const drops = [campaign("drops", [reward("first")])];
      const creator = channel("creator");
      const first = await decide(input(drops, creator));
      const stopped = input(gate === "idle" ? [] : drops, creator, {
        state: first.tick.state,
        settings: settings({ tablessMode: gate === "tabless" }),
      });
      if (gate === "manual")
        stopped.state.manualWatch = {
          twitch: {
            platform: "twitch",
            tabId: 42,
            active: true,
            checkedAt: new Date().toISOString(),
          },
        };
      if (gate === "disabled") stopped.settings.platform.twitch.enabled = false;
      if (gate === "signed out")
        stopped.state.authHealth = {
          ...state.authHealth,
          twitch: { status: "missing_credentials" },
        };
      const refused = await decide(stopped, { stopWatchTab: () => "still_open" });
      expect(refused.tick.state.managedWatchTabs?.twitch?.tabId).toBe(7);
      expect(refused.tick.state.sessions.twitch).toMatchObject({
        tabId: 7,
        tabManagedByExtension: true,
      });
      const retry = await decide(
        { ...stopped, state: refused.tick.state },
        { stopWatchTab: () => "stopped" },
      );
      expect(retry.effects.find((effect) => effect.type === "stopWatchTab")).toMatchObject({
        session: { tabId: 7 },
      });
      expect(retry.tick.state.managedWatchTabs?.twitch).toBeUndefined();
      expect(retry.tick.state.sessions.twitch.tabId).toBeUndefined();
    },
  );

  it("retries a failed handoff without taking ownership of the user's tab", async () => {
    const creator = channel("creator");
    const first = await decide(input([campaign("drops", [reward("first")])], creator), {
      openWatchTab: () => ({ tabId: 7, managedByExtension: false }),
    });
    const refused = await decide(input([], creator, { state: first.tick.state }), {
      stopWatchTab: () => "still_open",
    });
    expect(refused.tick.state.managedWatchTabs?.twitch).toBeUndefined();
    expect(refused.tick.state.sessions.twitch).toMatchObject({
      tabId: 7,
      tabManagedByExtension: false,
    });
    const retry = await decide(input([], creator, { state: refused.tick.state }), {
      stopWatchTab: () => "stopped",
    });
    expect(retry.effects.find((effect) => effect.type === "stopWatchTab")).toMatchObject({
      session: { tabId: 7, tabManagedByExtension: false },
    });
    expect(retry.tick.state.sessions.twitch.tabId).toBeUndefined();
  });

  describe("a watch tab that did not show the channel page (#794)", () => {
    const blocked = {
      kind: "security_policy_blocked" as const,
      reason: "Request blocked by security policy.",
      reference: "c0e117f5",
    };
    const drops = () => [campaign("drops", [reward("first")])];

    it("backs the platform off instead of marking authentication unhealthy", async () => {
      const { tick } = await decide(input(drops(), channel("creator")), {
        openWatchTab: () => {
          throw new UnusableWatchTabError(9, blocked, { openedManagedTab: true });
        },
      });

      expect(tick.state.authHealth.twitch.status).toBe("healthy");
      expect(tick.state.sessions.twitch).toMatchObject({
        status: "error",
        reasonCode: "platform_error",
        errorChecks: 1,
      });
      expect(tick.state.sessions.twitch.retryAfter).toBeDefined();
      expect(tick.state.sessions.twitch.message).toContain("Request blocked by security policy.");
    });

    it("counts a tab it opened only to reject as churn", async () => {
      const { tick } = await decide(input(drops(), channel("creator")), {
        openWatchTab: () => {
          throw new UnusableWatchTabError(9, blocked, { openedManagedTab: true });
        },
      });

      expect(tick.state.criticalHealth?.twitch?.managedTabOpens).toHaveLength(1);
    });

    it("stops a rejected tab it was reusing, so the retry loads a fresh page", async () => {
      const reused = {
        platform: "twitch" as const,
        tabId: 4,
        channelUrl: channel("creator").url,
        ownedByExtension: true as const,
      };
      const watching = {
        ...state,
        sessions: {
          ...state.sessions,
          twitch: {
            ...state.sessions.twitch,
            status: "watching" as const,
            tabId: 4,
            tabManagedByExtension: true,
          },
        },
        managedWatchTabs: { twitch: reused },
      };
      const { tick, effects } = await decide(
        input(drops(), channel("creator"), { state: watching }),
        {
          openWatchTab: () => {
            throw new UnusableWatchTabError(4, blocked, { openedManagedTab: false });
          },
        },
      );

      expect(effects.map((effect) => effect.type)).toEqual([
        "claimRewards",
        "openWatchTab",
        "stopWatchTab",
      ]);
      expect(effects[2]).toMatchObject({ session: { tabId: 4, tabManagedByExtension: true } });
      expect(tick.state.sessions.twitch).toMatchObject({
        tabId: undefined,
        tabManagedByExtension: undefined,
      });
      expect(tick.state.managedWatchTabs?.twitch).toBeUndefined();
      expect(tick.state.criticalHealth?.twitch?.managedTabOpens ?? []).toHaveLength(0);
    });

    it("retries cleanup for hours without replacing a rejected tab beside the original", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const creator = channel("creator");
        const tab = {
          platform: "twitch" as const,
          tabId: 9,
          channelUrl: creator.url,
          ownedByExtension: true as const,
        };
        const start = Date.UTC(2026, 6, 1);
        let current = state;
        let opens = 0;
        const step = async (minute: number, close: boolean) => {
          vi.setSystemTime(start + minute * 60_000);
          const { tick, effects } = await decide(
            input(drops(), creator, {
              state: current,
              settings: settings({ criticalFailurePromptEnabled: false }),
            }),
            {
              openWatchTab: () => {
                opens++;
                throw new UnusableWatchTabError(9, blocked, {
                  openedManagedTab: true,
                  unclosedTab: tab,
                });
              },
              stopWatchTab: () => (close ? "stopped" : "still_open"),
            },
          );
          if (minute > 0 && minute <= 360) {
            expect(effects.find((effect) => effect.type === "stopWatchTab")).toMatchObject({
              session: { tabId: 9 },
              closeManagedTab: true,
            });
          }
          current = tick.state;
        };
        for (let minute = 0; minute < 360; minute++) {
          await step(minute, false);
          expect(current.managedWatchTabs?.twitch).toMatchObject(tab);
          expect(current.sessions.twitch.tabId).toBe(9);
        }
        await step(360, true);
        expect(current.managedWatchTabs?.twitch).toBeUndefined();
        expect(current.sessions.twitch.tabId).toBeUndefined();
        expect(opens).toBe(1);
        await step(361, false);
        expect(opens).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([false, true])(
      "stops a day of rejected tabs with alternating close failures (tabless %s)",
      async (tablessMode) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const creator = channel("creator");
          const opens: number[] = [];
          let current = state;
          for (let minute = 0; minute < 1440; minute++) {
            vi.setSystemTime(Date.UTC(2026, 6, 1, 0, minute));
            const { tick } = await decide(
              input(drops(), creator, { state: current, settings: settings({ tablessMode }) }),
              {
                openWatchTab: () => {
                  opens.push(minute);
                  throw new UnusableWatchTabError(9, blocked, {
                    openedManagedTab: true,
                    unclosedTab: {
                      platform: "twitch",
                      tabId: 9,
                      ownedByExtension: true,
                      channelUrl: creator.url,
                    },
                  });
                },
                stopWatchTab: () => "stopped",
              },
            );
            current = tick.state;
            const session = current.sessions.twitch;
            if (session.status === "watching" && session.watchMode === "tabless") {
              session.lastHeartbeatOk = false;
              session.heartbeatChecks = (session.heartbeatChecks ?? 0) + 1;
            }
          }
          expect(opens.length).toBeGreaterThan(1);
          expect(opens.at(-1)).toBeLessThan(120);
          expect(current.criticalHealth?.twitch).toMatchObject({
            status: "flagged",
            breakerOpen: true,
          });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("tracks the rejected destination and can continue tabless during cleanup", async () => {
      const first = await decide(input(drops(), channel("old")));
      const creator = channel("new");
      const rejected = await decide(input(drops(), creator, { state: first.tick.state }), {
        openWatchTab: () => {
          throw new UnusableWatchTabError(7, blocked, {
            openedManagedTab: false,
            attemptedUrl: creator.url,
          });
        },
        stopWatchTab: () => "still_open",
      });
      expect(rejected.tick.state.managedWatchTabs?.twitch).toMatchObject({
        channelUrl: creator.url,
        pendingClose: true,
      });
      rejected.tick.state.sessions.twitch.retryAfter = undefined;
      const next = await decide(
        input(drops(), creator, {
          state: rejected.tick.state,
          settings: settings({ tablessMode: true }),
        }),
        { stopWatchTab: () => "still_open" },
      );
      expect(next.tick.state.sessions.twitch).toMatchObject({
        status: "watching",
        watchMode: "tabless",
        tabId: 7,
      });
      expect(next.effects.some((e) => e.type === "openWatchTab")).toBe(false);
    });

    it("does not reopen the tab on the next tick", async () => {
      const first = await decide(input(drops(), channel("creator")), {
        openWatchTab: () => {
          throw new UnusableWatchTabError(9, blocked, { openedManagedTab: true });
        },
      });

      const next = await decide(input(drops(), channel("creator"), { state: first.tick.state }));

      expect(next.effects.map((effect) => effect.type)).not.toContain("openWatchTab");
      expect(next.tick.state.sessions.twitch).toMatchObject({
        status: "error",
        reasonCode: "platform_backoff",
      });
    });

    // Minute ticks for six hours against a block that never lifts. The backoff
    // keeps the opens below the churn limit, so only the flag can end the loop.
    async function runPersistentBlock(patch: Partial<ExtensionSettings> = {}) {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.parse("2026-10-14T00:00:00.000Z");
        let current = state;
        const opens: number[] = [];
        for (let minute = 0; minute <= 6 * 60; minute += 1) {
          vi.setSystemTime(start + minute * 60 * 1000);
          const { tick } = await decide(
            input(drops(), channel("creator"), { state: current, settings: settings(patch) }),
            {
              openWatchTab: () => {
                opens.push(minute);
                throw new UnusableWatchTabError(9, blocked, { openedManagedTab: true });
              },
            },
          );
          current = tick.state;
        }
        return { opens, state: current };
      } finally {
        vi.useRealTimers();
      }
    }

    it("stops reopening a tab that is still rejected once the platform is flagged", async () => {
      const { opens, state: final } = await runPersistentBlock();

      expect(final.criticalHealth?.twitch).toMatchObject({ status: "flagged", breakerOpen: true });
      expect(final.sessions.twitch).toMatchObject({
        status: "idle",
        reasonCode: "critical_failure",
      });
      expect(opens.at(-1)).toBeLessThan(2 * 60);
    });

    it("keeps retrying at the backoff cap when the critical-failure prompt is off", async () => {
      const { opens, state: final } = await runPersistentBlock({
        criticalFailurePromptEnabled: false,
      });

      expect(final.sessions.twitch.status).toBe("error");
      expect(opens.at(-1)).toBeGreaterThan(5 * 60);
    });
  });
});
