import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILING_WINDOW_MS } from "@lurkloot/core/criticalHealth";
import { bindProblemAlerts } from "@lurkloot/core/background/problemAlerts";
import { observeProblems } from "@lurkloot/core/problemAlerts";
import type { CredentialAvailability } from "@lurkloot/core/controller";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { ignoreEvent } from "@lurkloot/core/adapter";
import { KickAdapter } from "@lurkloot/core/kick";
import { kickHttpError } from "@lurkloot/core/kick/transport";
import type {
  ExtensionSettings,
  Platform,
  PlatformAuthHealth,
  PlatformProblemAlerts,
  SchedulerState,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { DEFAULT_STATE, mergeSchedulerState } from "@lurkloot/core/defaults";
import { testCompatibility } from "../helpers/compatibility";
import { deferred, drainMicrotasks, farming, harness } from "../helpers/backgroundController";

// Problem alerts (#1449), through the controller: ticks a minute apart, with
// the answers of the auth probe and of discovery decided by each test.

// Hours of ticks take a few seconds, and longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const MINUTE = 60_000;
const START = Date.parse("2026-12-24T10:00:00.000Z");
const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890";

const SIGN_IN = {
  title: "Sign-in needed",
  message: "Your Twitch account is signed out. Sign in to Twitch again to keep farming.",
  accountName: "viewer",
};
const STOPPED = {
  title: "Farming stopped working",
  message: "Farming on Twitch keeps failing. Open Lurkloot to see what went wrong.",
  accountName: "viewer",
};

type Answer = Omit<PlatformAuthHealth, "checkedAt">;
const accepted: Answer = { status: "healthy", accountId: "1", login: "viewer" };
const other: Answer = { status: "healthy", accountId: "2", login: "other" };
const refused: Answer = { status: "invalid_credentials", reasonCode: "credentials_rejected" };

type Overrides = Parameters<typeof harness>[1];

function setup(settings: Partial<ExtensionSettings> = {}, overrides: Overrides = {}) {
  const base = farming({ ...DEFAULT_SETTINGS, ...settings });
  const env = harness(
    {
      ...base,
      platform: { ...base.platform, kick: { ...base.platform.kick, enabled: false } },
    },
    overrides,
  );
  let answer = accepted;
  vi.mocked(env.twitch.checkAuthHealth).mockImplementation(async () => ({
    ...answer,
    checkedAt: new Date().toISOString(),
  }));
  const settle = async () => {
    await drainMicrotasks();
    await env.controller.settleBackgroundWork();
    await drainMicrotasks();
  };
  return {
    env,
    settle,
    // One tick a minute, for `minutes`, with the probe answering `next`.
    async run(next: Answer, minutes: number) {
      answer = next;
      for (let minute = 0; minute < minutes; minute += 1) {
        vi.setSystemTime(Date.now() + MINUTE);
        await env.controller.tick(["twitch"]);
        await settle();
      }
    },
    async setEnabled(platform: Platform, enabled: boolean) {
      await env.controller.setPlatformEnabled({ type: "setPlatformEnabled", platform, enabled });
      await settle();
    },
    alerts: () =>
      env.deps.createNotification.mock.calls
        .map(([notification]) => notification)
        .filter(({ title }) => title === SIGN_IN.title || title === STOPPED.title),
  };
}

// The state as the next worker or process loads it.
const reloaded = (state: SchedulerState): SchedulerState =>
  mergeSchedulerState(JSON.parse(JSON.stringify(state)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("sign-in alerts", () => {
  it("alerts once, however long the sign-in stays refused", async () => {
    const test = setup();
    await test.run(accepted, 2);
    await test.run(refused, 10);
    expect(test.alerts()).toEqual([]);

    await test.run(refused, 7 * 60);

    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  it("does not alert for a refusal that does not last", async () => {
    const test = setup();
    await test.run(accepted, 1);
    for (let round = 0; round < 20; round += 1) {
      await test.run(refused, 5);
      await test.run(accepted, 1);
    }
    expect(test.alerts()).toEqual([]);
  });

  it.each<[string, Answer]>([
    ["network failure", { status: "unavailable", reasonCode: "network_unavailable" }],
    ["platform outage", { status: "unavailable", reasonCode: "platform_unavailable" }],
    ["request challenge", { status: "unavailable", reasonCode: "request_challenged" }],
    ["unreadable credential", { status: "unavailable", reasonCode: "credential_lookup_failed" }],
    ["security block", { status: "blocked", reasonCode: "security_policy_blocked" }],
  ])("does not raise the sign-in alert for a %s", async (_name, answer) => {
    const test = setup();
    await test.run(accepted, 1);
    await test.run(answer, 3 * 60);
    expect(test.alerts().filter(({ title }) => title === SIGN_IN.title)).toEqual([]);
  });

  it("keeps timing a refusal through checks that got no answer", async () => {
    const test = setup();
    await test.run(accepted, 1);
    await test.run(refused, 1);
    await test.run({ status: "unavailable", reasonCode: "network_unavailable" }, 15);
    expect(test.alerts()).toEqual([]);
    await test.run(refused, 1);
    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  it("does not alert for an account that was never signed in", async () => {
    const test = setup();
    await test.run(refused, 3 * 60);
    expect(test.alerts()).toEqual([]);
  });

  it("alerts for an account that was signed in before the record existed", async () => {
    const first = setup();
    await first.run(accepted, 1);
    const { problemAlerts: _none, ...older } = first.env.state;
    const test = setup({}, { initialState: reloaded(older as SchedulerState) });
    await test.run(refused, 12);
    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  // An install that updates while it is already signed out: no healthy check is
  // left in the state, only whose campaigns it stores.
  it.each<[string, Platform, PlatformAuthHealth]>([
    ["a refusal", "twitch", { ...refused, checkedAt: "2026-12-24T09:59:00.000Z" }],
    [
      "a network failure",
      "twitch",
      {
        status: "unavailable",
        reasonCode: "network_unavailable",
        checkedAt: "2026-12-24T09:59:00.000Z",
      },
    ],
    ["a refusal", "kick", { ...refused, checkedAt: "2026-12-24T09:59:00.000Z" }],
  ])("alerts after an update that found %s on %s", async (_name, platform, health) => {
    const base = farming(DEFAULT_SETTINGS);
    const env = harness(
      {
        ...base,
        platform: {
          twitch: { ...base.platform.twitch, enabled: platform === "twitch" },
          kick: { ...base.platform.kick, enabled: platform === "kick" },
        },
      },
      {
        initialState: mergeSchedulerState({
          campaignAccounts: { [platform]: "1" },
          authHealth: { ...DEFAULT_STATE.authHealth, [platform]: health },
        }),
      },
    );
    vi.mocked(env[platform].checkAuthHealth).mockImplementation(async () => ({
      ...refused,
      checkedAt: new Date().toISOString(),
    }));
    for (let minute = 0; minute < 60; minute += 1) {
      vi.setSystemTime(Date.now() + MINUTE);
      await env.controller.tick([platform]);
      await drainMicrotasks();
      await env.controller.settleBackgroundWork();
    }
    await drainMicrotasks();
    const titles = env.deps.createNotification.mock.calls.map(([{ title }]) => title);
    expect(titles.filter((title) => title === SIGN_IN.title)).toHaveLength(1);
  });

  // Every change of the record is a save. A tick commits the accepted check and
  // then the refusal of its own request.
  it.each([
    ["before an alert", undefined],
    ["after one", "2026-12-24T09:00:00.000Z"],
  ])("leaves the record alone while checks and requests disagree, %s", (_name, signInToldAt) => {
    const at = (minute: number, answer: Answer): SchedulerState => ({
      ...DEFAULT_STATE,
      authHealth: {
        ...DEFAULT_STATE.authHealth,
        twitch: { ...answer, checkedAt: new Date(START + minute * MINUTE).toISOString() },
      },
    });
    let record: PlatformProblemAlerts | undefined = {
      account: { id: "1", login: "viewer" },
      ...(signInToldAt ? { signInToldAt } : {}),
    };
    const first = JSON.stringify(record);
    let previous = at(0, refused);
    for (let minute = 1; minute < 8 * 60; minute += 1) {
      for (const answer of [accepted, refused]) {
        const state = at(minute, answer);
        const observed = observeProblems(record, previous, state, "twitch", {
          missingMeansSignedOut: true,
          enabled: true,
          criticalFailurePromptEnabled: true,
        });
        expect(observed.alert).toBeUndefined();
        expect(JSON.stringify(observed.record)).toBe(first);
        ({ record } = observed);
        previous = state;
      }
    }
  });

  // The stored campaigns still name an account the user left long ago.
  it.each<PlatformAuthHealth["status"]>(["missing_credentials", "checking", "unavailable"])(
    "does not alert after an update whose cookie is gone, last seen as %s",
    async (status) => {
      const test = setup(
        {},
        {
          checkCredentialAvailability: async () => ({ status: "missing" }),
          initialState: mergeSchedulerState({
            campaignAccounts: { twitch: "1" },
            authHealth: { ...DEFAULT_STATE.authHealth, twitch: { status } },
          }),
        },
      );
      await test.run(accepted, 60);
      expect(test.alerts()).toEqual([]);
    },
  );

  it("neither repeats nor forgets across a restart", async () => {
    const first = setup();
    await first.run(accepted, 1);
    await first.run(refused, 6);

    const second = setup({}, { initialState: reloaded(first.env.state) });
    await second.run(refused, 6);
    expect(second.alerts()).toEqual([SIGN_IN]);

    const third = setup({}, { initialState: reloaded(second.env.state) });
    await third.env.controller.handleStartup();
    await third.run(refused, 3 * 60);
    expect(third.alerts()).toEqual([]);
  });

  it("alerts again after a sign-in that worked, and for another account", async () => {
    const test = setup();
    await test.run(accepted, 1);
    await test.run(refused, 12);
    await test.run(accepted, 15);
    await test.run(refused, 12);
    expect(test.alerts()).toHaveLength(2);

    await test.run(other, 1);
    await test.run(refused, 12);
    expect(test.alerts().map(({ title: _title, ...rest }) => rest)).toEqual([
      { message: SIGN_IN.message, accountName: "viewer" },
      { message: SIGN_IN.message, accountName: "viewer" },
      { message: SIGN_IN.message, accountName: "other" },
    ]);
  });

  it("does not alert on every turn of a platform that keeps changing its answer", async () => {
    const test = setup();
    await test.run(accepted, 1);
    for (let hour = 0; hour < 8; hour += 1) {
      await test.run(refused, 58);
      await test.run(accepted, 2);
    }
    expect(test.alerts()).toHaveLength(1);

    // Refused for good right after a short acceptance: worth a second alert.
    await test.run(refused, 7 * 60);
    expect(test.alerts()).toHaveLength(2);
  });

  it("does not alert while the platform is off, nor repeat when it comes back", async () => {
    const test = setup();
    await test.run(accepted, 1);
    await test.run(refused, 5);
    await test.setEnabled("twitch", false);
    await test.run(refused, 60);
    expect(test.alerts()).toEqual([]);

    // The wait starts over.
    await test.setEnabled("twitch", true);
    await test.run(refused, 8);
    expect(test.alerts()).toEqual([]);
    await test.run(refused, 4);
    expect(test.alerts()).toEqual([SIGN_IN]);

    await test.setEnabled("twitch", false);
    await test.setEnabled("twitch", true);
    await test.run(refused, 7 * 60);
    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  it("does not alert about a problem that settled while the switch was off", async () => {
    const test = setup({ notifyProblems: false });
    await test.run(accepted, 1);
    await test.run(refused, 12);
    await test.env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { notifyProblems: true },
    });
    await test.run(refused, 60);
    expect(test.alerts()).toEqual([]);

    await test.run(accepted, 15);
    await test.run(refused, 12);
    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  it("alerts for a missing credential only where the platform removes it", async () => {
    const alertsFor = async (browserTabs: boolean) => {
      let availability: CredentialAvailability = { status: "available" };
      const test = setup(
        {},
        {
          checkCredentialAvailability: async () => availability,
          ...(browserTabs ? {} : { capabilities: { browserTabs: false } }),
        },
      );
      await test.run(accepted, 1);
      availability = { status: "missing" };
      await test.run(accepted, 12);
      return test.alerts();
    };
    expect(await alertsFor(true)).toEqual([SIGN_IN]);
    // The command-line hosts: the user signed the account out there.
    expect(await alertsFor(false)).toEqual([]);
  });

  it("reaches a notification channel with the platform and the account", async () => {
    const test = setup(
      { notifications: { ...DEFAULT_SETTINGS.notifications, discord: { webhookUrl: WEBHOOK } } },
      { notificationFetch: async () => new Response(null, { status: 204 }) },
    );
    await test.run(accepted, 1);
    await test.run(refused, 12);
    const bodies = test.env.deps.notificationFetch!.mock.calls.map(([, init]) => init.body);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("### Twitch Sign\\\\-in needed");
    expect(bodies[0]).toContain("-# viewer");
  });
});

// Kick through its real adapter: a token it no longer accepts gets `200 {}` from
// the identity endpoint and a 401 only from the followed-live one.
describe("a rejected Kick sign-in", () => {
  async function alertsAfter(followed: () => unknown, extension: boolean) {
    let signedIn = true;
    const base = farming(DEFAULT_SETTINGS);
    const env = harness(
      {
        ...base,
        platform: { ...base.platform, twitch: { ...base.platform.twitch, enabled: false } },
      },
      extension ? {} : { capabilities: { browserTabs: false } },
    );
    const adapter = new KickAdapter(
      {
        fetchJson: async <T>(url: string): Promise<T> => {
          if (url.endsWith("/api/v1/user"))
            return (signedIn ? { id: 7, username: "viewer" } : {}) as T;
          return followed() as T;
        },
      },
      undefined,
      { compatibility: testCompatibility().kick },
      ignoreEvent,
    );
    vi.mocked(env.kick.checkAuthHealth).mockImplementation((signal) =>
      adapter.checkAuthHealth(signal),
    );
    for (let minute = 0; minute < 60; minute += 1) {
      if (minute === 2) signedIn = false;
      vi.setSystemTime(Date.now() + MINUTE);
      await env.controller.tick(["kick"]);
      await drainMicrotasks();
      await env.controller.settleBackgroundWork();
    }
    await drainMicrotasks();
    return env.deps.createNotification.mock.calls
      .map(([notification]) => notification)
      .filter(({ title }) => title === SIGN_IN.title);
  }

  it.each([true, false])("alerts once (extension: %s)", async (extension) => {
    const unauthenticated = () => {
      throw kickHttpError(401, JSON.stringify({ message: "Unauthenticated." }));
    };
    expect(await alertsAfter(unauthenticated, extension)).toEqual([
      {
        title: SIGN_IN.title,
        message: "Your Kick account is signed out. Sign in to Kick again to keep farming.",
        accountName: "viewer",
      },
    ]);
  });

  it.each<[string, () => unknown]>([
    ["accepts the token", () => ({ data: [] })],
    [
      "is blocked",
      () => {
        throw kickHttpError(403, JSON.stringify({ error: "Request blocked by security policy." }));
      },
    ],
    [
      "is down",
      () => {
        throw kickHttpError(503, "");
      },
    ],
  ])("does not alert when the second endpoint %s", async (_name, followed) => {
    expect(await alertsAfter(followed, false)).toEqual([]);
  });
});

describe("alerts a channel could not deliver", () => {
  type Reply = () => Promise<Response>;
  const reply =
    (status: number, headers?: Record<string, string>): Reply =>
    async () =>
      new Response(null, { status, headers });
  const works = reply(204);
  const offline: Reply = async () => {
    throw new TypeError("offline");
  };

  function withChannel(first: Reply, initialState?: SchedulerState) {
    let answer = first;
    let wait = async () => undefined as void;
    const test = setup(
      { notifications: { ...DEFAULT_SETTINGS.notifications, discord: { webhookUrl: WEBHOOK } } },
      {
        notificationFetch: async () => answer(),
        wait: () => wait(),
        ...(initialState ? { initialState } : {}),
      },
    );
    return {
      ...test,
      answerWith(next: Reply) {
        answer = next;
      },
      // Holds the wait before a second attempt until it is released.
      holdWait() {
        const reached = deferred<void>();
        const released = deferred<void>();
        wait = () => {
          reached.resolve();
          return released.promise;
        };
        return { reached: reached.promise, release: () => released.resolve() };
      },
      // One check outside a tick, not waiting for deliveries.
      check(next: Answer) {
        vi.setSystemTime(Date.now() + MINUTE);
        vi.mocked(test.env.twitch.checkAuthHealth).mockResolvedValue({
          ...next,
          checkedAt: new Date().toISOString(),
        });
        void test.env.controller.checkAuthHealth("twitch");
      },
      requests: () => test.env.deps.notificationFetch!.mock.calls.length,
    };
  }

  it.each<[string, Reply]>([
    ["a 503", reply(503)],
    ["a network error", offline],
    ["a long 429", reply(429, { "retry-after": "1800" })],
  ])("sends it once the channel recovers from %s, and nothing else twice", async (_n, fails) => {
    const test = withChannel(fails);
    await test.run(accepted, 1);
    await test.run(refused, 60);
    expect(test.requests()).toBeGreaterThan(1);

    test.answerWith(works);
    const before = test.requests();
    await test.run(refused, 3 * 60);
    expect(test.requests()).toBe(before + 1);
    expect(test.alerts()).toEqual([SIGN_IN]);
    expect(test.env.state.problemAlerts?.twitch).not.toHaveProperty("undelivered");
  });

  it("tries at most about once an hour while the outage lasts", async () => {
    const test = withChannel(reply(503));
    await test.run(accepted, 1);
    await test.run(refused, 6 * 60);
    const settled = test.requests();
    const saves = test.env.deps.saveState.mock.calls.length;
    await test.run(refused, 6 * 60);
    // Two requests a try.
    expect(test.requests() - settled).toBeLessThanOrEqual(12);
    expect(test.requests() - settled).toBeGreaterThanOrEqual(8);
    // Only the check and the tick save, never the retries.
    expect(test.env.deps.saveState.mock.calls.length - saves).toBeLessThanOrEqual(2 * 6 * 60);
    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  it("does not try again once the service refused the message for good", async () => {
    for (const status of [400, 404]) {
      const test = withChannel(reply(status));
      await test.run(accepted, 1);
      await test.run(refused, 3 * 60);
      expect(test.requests()).toBe(1);
    }
  });

  it("does not send it after the problem ended or the switch was turned off", async () => {
    const ended = withChannel(offline);
    await ended.run(accepted, 1);
    await ended.run(refused, 12);
    ended.answerWith(works);
    const before = ended.requests();
    await ended.run(accepted, 90);
    expect(ended.requests()).toBe(before);
    expect(ended.env.state.problemAlerts?.twitch).not.toHaveProperty("undelivered");

    const off = withChannel(offline);
    await off.run(accepted, 1);
    await off.run(refused, 12);
    await off.env.controller.handleMessage({
      type: "saveSettings",
      settingsPatch: { notifyProblems: false },
    });
    off.answerWith(works);
    const requests = off.requests();
    await off.run(refused, 90);
    expect(off.requests()).toBe(requests);
  });

  // Every length up to past the second retry, so that the check that ends the
  // problem falls on the minute a retry is due as well as beside it.
  const outages = Array.from({ length: 10 }, (_, index) => 11 + index);

  it.each<[string, Answer]>([
    ["the same account", accepted],
    ["another account", other],
  ])("never sends it on the check that accepts %s", async (_name, answer) => {
    for (const minutes of outages) {
      const test = withChannel(offline);
      await test.run(accepted, 1);
      await test.run(refused, minutes);
      test.answerWith(works);
      const before = test.requests();
      await test.run(answer, 20);
      expect(test.requests() - before, `${minutes} minutes`).toBe(0);
    }
  });

  it("never sends it after a restart whose first check is accepted", async () => {
    for (const startup of [false, true]) {
      for (const minutes of outages.slice(2, 6)) {
        const first = withChannel(offline);
        await first.run(accepted, 1);
        await first.run(refused, minutes);
        expect(first.env.state.problemAlerts?.twitch).toHaveProperty("undelivered");

        const second = withChannel(works, reloaded(first.env.state));
        if (startup) {
          await second.run(accepted, 0);
          await second.env.controller.handleStartup();
          await second.settle();
        }
        await second.run(accepted, 20);
        expect(second.requests(), `${minutes} minutes`).toBe(0);
      }
    }
  });

  it("never sends it after the platform was off and the sign-in works again", async () => {
    for (const minutes of outages) {
      const test = withChannel(offline);
      await test.run(accepted, 1);
      await test.run(refused, minutes);
      await test.setEnabled("twitch", false);
      test.answerWith(works);
      vi.setSystemTime(Date.now() + 2 * 60 * MINUTE);
      const before = test.requests();
      await test.run(accepted, 0);
      await test.setEnabled("twitch", true);
      await test.run(accepted, 20);
      expect(test.requests() - before, `${minutes} minutes`).toBe(0);
    }
  });

  it("does not send it when a check starts, only when one is refused", async () => {
    const test = withChannel(offline);
    await test.run(accepted, 1);
    await test.run(refused, 13);
    test.answerWith(works);
    vi.setSystemTime(Date.now() + 2 * 60 * MINUTE);
    const before = test.requests();
    await test.env.controller.invalidateAuthHealth("twitch");
    await test.settle();
    expect(test.requests()).toBe(before);
    await test.run(refused, 3);
    expect(test.requests()).toBe(before + 1);
  });

  it("never sends it after the user signed the account out in the CLI", async () => {
    for (const minutes of outages) {
      let availability: CredentialAvailability = { status: "available" };
      let answer = offline;
      const test = setup(
        { notifications: { ...DEFAULT_SETTINGS.notifications, discord: { webhookUrl: WEBHOOK } } },
        {
          capabilities: { browserTabs: false },
          checkCredentialAvailability: async () => availability,
          notificationFetch: async () => answer(),
          wait: async () => undefined,
        },
      );
      await test.run(accepted, 1);
      await test.run(refused, minutes);
      availability = { status: "missing" };
      answer = works;
      const requests = test.env.deps.notificationFetch!.mock.calls;
      const before = requests.length;
      await test.run(accepted, 20);
      expect(requests.length - before, `${minutes} minutes`).toBe(0);
    }
  });

  it("never sends a farming-stopped alert once its flag was dismissed", async () => {
    const test = withChannel(offline);
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(new Error("no"));
    await test.run(accepted, 2 * 60);
    expect(test.env.state.problemAlerts?.twitch).toHaveProperty("undelivered");
    const flagged = reloaded(test.env.state);
    // Dismissed as the first thing after a restart (due at once), and late.
    for (const wait of [0, 2 * 60]) {
      const next = withChannel(works, reloaded(flagged));
      vi.setSystemTime(Date.now() + wait * MINUTE);
      await next.env.controller.handleMessage({
        type: "dismissCriticalFailure",
        platform: "twitch",
      });
      await next.settle();
      await next.run(accepted, 20);
      expect(next.requests()).toBe(0);
    }
  });

  // Each happens while the first delivery waits for its second attempt. What the
  // user or the platform said since decides, not what was true when it was queued.
  it.each<[string, (test: ReturnType<typeof withChannel>) => void]>([
    [
      "Problems is turned off",
      ({ env }) => {
        void env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { notifyProblems: false },
        });
      },
    ],
    ["the sign-in is accepted", (test) => test.check(accepted)],
    ["another account signs in", (test) => test.check(other)],
  ])("sends no second attempt once %s", async (_name, happen) => {
    const test = withChannel(offline);
    const waiting = test.holdWait();
    await test.run(accepted, 1);
    await test.run(refused, 10);
    void test.run(refused, 1);
    await waiting.reached;
    expect(test.requests()).toBe(1);
    happen(test);
    await drainMicrotasks();
    await drainMicrotasks();
    test.answerWith(works);
    waiting.release();
    await test.settle();
    expect(test.requests()).toBe(1);
  });

  it("sends no second attempt once the flag is dismissed", async () => {
    const test = withChannel(offline);
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(new Error("no"));
    const waiting = test.holdWait();
    void test.run(accepted, 2 * 60);
    await waiting.reached;
    void test.env.controller.handleMessage({ type: "dismissCriticalFailure", platform: "twitch" });
    await drainMicrotasks();
    await drainMicrotasks();
    test.answerWith(works);
    waiting.release();
    await test.settle();
    expect(test.requests()).toBe(1);
  });

  it.each(["before it is due", "after a restart"])(
    "forgets it when Problems is turned off and on again, %s",
    async (when) => {
      const first = withChannel(offline);
      await first.run(accepted, 1);
      await first.run(refused, 13);
      expect(first.env.state.problemAlerts?.twitch).toHaveProperty("undelivered");
      const test =
        when === "after a restart" ? withChannel(offline, reloaded(first.env.state)) : first;
      for (const notifyProblems of [false, true])
        await test.env.controller.handleMessage({
          type: "saveSettings",
          settingsPatch: { notifyProblems },
        });
      await test.settle();
      expect(test.env.state.problemAlerts?.twitch).not.toHaveProperty("undelivered");
      test.answerWith(works);
      const before = test.requests();
      await test.run(refused, 3 * 60);
      expect(test.requests()).toBe(before);
    },
  );

  it("does not send a farming-stopped alert that the sign-in alert covers by now", async () => {
    const test = withChannel(offline);
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(new Error("no"));
    await test.run(accepted, 90);
    expect(test.alerts()).toEqual([STOPPED]);
    expect(test.env.state.problemAlerts?.twitch).toHaveProperty("undelivered");
    const before = test.requests();
    test.answerWith(works);
    await test.run(refused, 2 * 60);
    await test.run(accepted, 2 * 60);
    const bodies = test.env.deps
      .notificationFetch!.mock.calls.slice(before)
      .map(([, init]) => String(init.body));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("in needed");
  });

  it("sends it after a restart during the outage, without a second OS notification", async () => {
    const first = withChannel(offline);
    await first.run(accepted, 1);
    await first.run(refused, 14);
    expect(first.alerts()).toEqual([SIGN_IN]);

    const second = withChannel(works, reloaded(first.env.state));
    await second.run(refused, 60);
    expect(second.requests()).toBe(1);
    expect(second.alerts()).toEqual([]);

    const third = withChannel(works, reloaded(second.env.state));
    await third.run(refused, 60);
    expect(third.requests()).toBe(0);
  });

  it("sends a farming-stopped alert the same way", async () => {
    const test = withChannel(offline);
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(new Error("no"));
    await test.run(accepted, 2 * 60);
    expect(test.alerts()).toEqual([STOPPED]);
    test.answerWith(works);
    const before = test.requests();
    await test.run(accepted, 2 * 60);
    expect(test.requests()).toBe(before + 1);
    expect(test.alerts()).toEqual([STOPPED]);
  });
});

// The hooks of two commits run in order, but the second commit can be made
// before the first one's hook has saved the record.
it("ends a refusal that an earlier hook recorded after the accepting commit was made", async () => {
  let stored = {
    ...DEFAULT_STATE,
    problemAlerts: { twitch: { account: { id: "1", login: "viewer" } } },
  };
  let hook: (change: unknown) => Promise<void> = async () => undefined;
  bindProblemAlerts(
    {
      storage: {
        loadSettings: async () => farming(DEFAULT_SETTINGS),
        loadState: async () => stored,
      },
    } as never,
    { onCommit: (run: typeof hook) => ((hook = run), () => undefined) } as never,
    { lifecycleSlice: { controllerShutdown: false } } as never,
    {
      commitState: async (
        _platforms: unknown,
        _guard: unknown,
        mutate: (state: SchedulerState) => typeof stored | undefined,
      ) => {
        stored = mutate(stored) ?? stored;
        return { status: "accepted", state: stored };
      },
      undeliveredNotification: () => ({ channels: [], due: false }),
      flushNotifications: () => undefined,
    } as never,
  );
  const at = (minute: number, answer: Answer): SchedulerState => ({
    ...stored,
    authHealth: {
      ...DEFAULT_STATE.authHealth,
      twitch: { ...answer, checkedAt: new Date(START + minute * MINUTE).toISOString() },
    },
  });
  const states = [at(0, refused), at(1, refused), at(2, accepted)];
  const commit = (index: number) => ({
    kind: "state",
    platforms: ["twitch"],
    previous: states[index - 1],
    state: states[index],
  });
  await hook(commit(1));
  expect(stored.problemAlerts.twitch).toHaveProperty("refusedSince");
  await hook(commit(2));
  expect(stored.problemAlerts.twitch).not.toHaveProperty("refusedSince");
});

describe("farming-stopped alerts", () => {
  const failingMinutes = FAILING_WINDOW_MS / MINUTE;
  // Every attempt fails from the first tick, with a detail no alert may show. A
  // discovery that worked once would keep the tick farming from its snapshot.
  const breakFarming = (test: ReturnType<typeof setup>) =>
    vi
      .mocked(test.env.twitch.refreshCampaigns)
      .mockRejectedValue(new Error("secret-token rejected at https://gql.example"));

  it("alerts once per flag and never shows the error", async () => {
    const test = setup();
    breakFarming(test);
    await test.run(accepted, 7 * 60);
    expect(test.env.state.criticalHealth?.twitch?.status).toBe("flagged");
    expect(test.alerts()).toEqual([STOPPED]);

    const restarted = setup({}, { initialState: reloaded(test.env.state) });
    breakFarming(restarted);
    await restarted.run(accepted, 60);
    expect(restarted.alerts()).toEqual([]);

    // Dismissed, and failing on: the detector flags it again after its cooldown.
    await restarted.env.controller.handleMessage({
      type: "dismissCriticalFailure",
      platform: "twitch",
    });
    await restarted.run(accepted, 3 * failingMinutes);
    expect(restarted.alerts()).toEqual([STOPPED]);
  });

  it("does not alert when the detector or the switch is off", async () => {
    for (const settings of [{ criticalFailurePromptEnabled: false }, { notifyProblems: false }]) {
      const test = setup(settings);
      breakFarming(test);
      await test.run(accepted, 3 * 60);
      expect(test.alerts()).toEqual([]);
    }
  });

  it("does not alert about a flag from before the record existed", async () => {
    const first = setup({ notifyProblems: false });
    breakFarming(first);
    await first.run(accepted, 2 * 60);
    expect(first.env.state.criticalHealth?.twitch?.status).toBe("flagged");
    const { problemAlerts: _none, ...older } = first.env.state;

    const test = setup({}, { initialState: reloaded(older as SchedulerState) });
    await test.run(accepted, 60);
    expect(test.alerts()).toEqual([]);
  });

  const flagTwitch = (state: SchedulerState): SchedulerState => ({
    ...state,
    criticalHealth: {
      twitch: {
        status: "flagged",
        reason: "page_context_churn",
        flaggedAt: new Date().toISOString(),
        failingMs: 0,
        failingTicks: 0,
        managedTabOpens: [],
        breakerOpen: false,
        records: [],
      },
    },
  });

  it("sends only the sign-in alert when the account is signed out as well", async () => {
    const first = setup();
    await first.run(accepted, 1);
    await first.run(refused, 3);
    // Flagged while the refusal is still being timed.
    const test = setup({}, { initialState: flagTwitch(reloaded(first.env.state)) });
    await test.run(refused, 3 * 60);
    expect(test.alerts()).toEqual([SIGN_IN]);
    await test.run(accepted, 30);
    expect(test.alerts()).toEqual([SIGN_IN]);
  });

  it("still tells about the flag when the refusal turns out not to last", async () => {
    const first = setup();
    await first.run(accepted, 1);
    await first.run(refused, 3);
    const test = setup({}, { initialState: flagTwitch(reloaded(first.env.state)) });
    await test.run(refused, 3);
    expect(test.alerts()).toEqual([]);
    await test.run(accepted, 30);
    expect(test.alerts()).toEqual([STOPPED]);
  });

  it("never shows the reason of an HTTP failure either", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(
      new SafeFetchError({ kind: "http_error", status: 500, reason: "secret-token" }),
    );
    await test.run(accepted, 3 * 60);
    expect(test.alerts()).toEqual([STOPPED]);
  });
});
