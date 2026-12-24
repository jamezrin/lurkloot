import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILING_WINDOW_MS } from "@lurkloot/core/criticalHealth";
import type { CredentialAvailability } from "@lurkloot/core/controller";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import type {
  ExtensionSettings,
  Platform,
  PlatformAuthHealth,
  SchedulerState,
} from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { drainMicrotasks, farming, harness } from "../helpers/backgroundController";

// Problem alerts (#1449), through the controller: ticks a minute apart, with
// the answers of the auth probe and of discovery decided by each test.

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
      { notifications: { discord: { webhookUrl: WEBHOOK } } },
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
