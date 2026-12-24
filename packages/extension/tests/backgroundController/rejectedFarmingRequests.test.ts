import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import {
  allDiagnostics,
  campaign,
  drainMicrotasks,
  farming,
  harness,
} from "../helpers/backgroundController";

// The platform refuses what farming asks for as signed out, while the sign-in
// check, which asks another endpoint, passes on every tick (#1482).
const rejected = () => new SafeFetchError({ kind: "authentication_rejected", status: 401 });
const MINUTE = 60_000;
const STOPPED = "Farming stopped working";

function setup() {
  const settings = farming(DEFAULT_SETTINGS);
  const env = harness({
    ...settings,
    platform: {
      ...settings.platform,
      kick: { ...settings.platform.kick, enabled: false },
    },
  });
  vi.mocked(env.twitch.checkAuthHealth).mockImplementation(async () => ({
    status: "healthy",
    accountId: "1",
    login: "viewer",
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
    refreshes: () => vi.mocked(env.twitch.refreshCampaigns).mock.calls.length,
    alerts: () =>
      env.deps.createNotification.mock.calls.map(([notification]) => notification.title),
    async run(minutes: number) {
      for (let minute = 0; minute < minutes; minute += 1) {
        vi.setSystemTime(Date.now() + MINUTE);
        await env.controller.tick(["twitch"]);
        await settle();
      }
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-12-24T10:00:00Z");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("farming requests rejected while the sign-in check passes", () => {
  it("flags the platform, alerts once and backs off over eight hours", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.refreshCampaigns).mockImplementation(async () => {
      throw rejected();
    });

    await test.run(30);
    expect(test.alerts()).toEqual([]);

    await test.run(30);
    expect(test.env.state.criticalHealth?.twitch).toMatchObject({
      status: "flagged",
      reason: "no_progress",
    });
    expect(test.env.state.criticalHealth?.twitch?.records.at(-1)).toMatchObject({
      code: "authentication_rejected",
      status: 401,
    });

    await test.run(7 * 60);
    expect(test.alerts()).toEqual([STOPPED]);
    expect(test.env.state.authHealth.twitch.status).toBe("healthy");
    // 1, 2, 4, 8 and 16 minutes apart, then every 30.
    expect(test.refreshes()).toBeGreaterThan(10);
    expect(test.refreshes()).toBeLessThan(25);
    expect(
      allDiagnostics(test.env).filter(({ message }) =>
        message.startsWith("Campaign refresh was rejected"),
      ),
    ).toHaveLength(test.refreshes());
  });

  it("takes one rejected refresh for neither a sign-out nor a stop", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValueOnce(rejected());

    await test.run(1);
    expect(test.env.state.authHealth.twitch.status).toBe("healthy");
    expect(test.env.state.criticalHealth?.twitch?.failingTicks).toBe(1);

    await test.run(60);
    expect(test.refreshes()).toBe(61);
    expect(test.env.state.criticalHealth?.twitch).toMatchObject({
      status: "ok",
      failingTicks: 0,
    });
    expect(test.alerts()).toEqual([]);
  });

  it("flags rejections that begin while an older campaign list is in use", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.listCandidateChannels).mockResolvedValue([]);
    vi.mocked(test.env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch")]);
    await test.run(2);
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(rejected());

    await test.run(60);

    expect(test.env.state.campaigns.twitch).toHaveLength(1);
    expect(test.env.state.criticalHealth?.twitch?.status).toBe("flagged");
    expect(test.refreshes()).toBeLessThan(12);
  });

  it("refreshes at once when the user asks, or signs in again", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(rejected());
    await test.run(40);
    const before = test.refreshes();
    await test.run(1);
    expect(test.refreshes()).toBe(before);

    await test.env.controller.handleMessage({ type: "tickNow" });
    await test.settle();
    expect(test.refreshes()).toBe(before + 1);

    await test.env.controller.handleMessage({ type: "dismissCriticalFailure", platform: "twitch" });
    await test.settle();
    expect(test.refreshes()).toBe(before + 2);

    await test.env.controller.invalidateAuthHealth("twitch");
    await test.settle();
    await test.run(1);
    expect(test.refreshes()).toBeGreaterThan(before + 2);
  });

  it("flags a request later in the tick that keeps being rejected", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.refreshCampaigns).mockResolvedValue([campaign("twitch")]);
    vi.mocked(test.env.watchTabs.twitch.open).mockRejectedValue(rejected());

    await test.run(60);

    expect(test.env.state.criticalHealth?.twitch?.status).toBe("flagged");
    expect(test.alerts()).toEqual([STOPPED]);
  });

  it("leaves a sign-in that is really gone to the sign-in check", async () => {
    const test = setup();
    vi.mocked(test.env.twitch.refreshCampaigns).mockRejectedValue(rejected());
    await test.run(5);
    vi.mocked(test.env.twitch.checkAuthHealth).mockImplementation(async () => ({
      status: "invalid_credentials",
      reasonCode: "credentials_rejected",
      checkedAt: new Date().toISOString(),
    }));

    await test.run(120);

    expect(test.env.state.criticalHealth?.twitch).toMatchObject({
      status: "ok",
      failingTicks: 0,
    });
    expect(test.alerts()).not.toContain(STOPPED);
  });
});
