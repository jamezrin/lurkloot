import { describe, expect, it, vi } from "vitest";
import {
  createTwitchExtensionHost,
  type TwitchExtensionDriverFactory,
  type TwitchExtensionLaneMemoryPort,
} from "@lurkloot/core/extensions/host";
import { DEFAULT_SETTINGS, applySettingsPatch } from "@lurkloot/shared/settings";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import type { TwitchExtensionReport } from "@lurkloot/shared/models";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";

const EXTENSION_ID = "ehc5ey5g9hoehi8ys54lr6eknomqgr";
const FARMING: TwitchExtensionReport = {
  status: "farming",
  reasonCode: "watchtime",
  progress: [{ key: "daily-arp", earned: 14.8, required: 15 }],
  pending: [],
};
const CAPPED: TwitchExtensionReport = {
  status: "complete",
  reasonCode: "rewards-complete",
  progress: [{ key: "daily-arp", earned: 15, required: 15 }],
  pending: [],
};

// A host watching one Arena streamer, whose driver answers `reports` in turn:
// the first when its session starts, the next on each refresh.
function setup(reports: TwitchExtensionReport[], start: number) {
  let now = start;
  let settings = applySettingsPatch(structuredClone(DEFAULT_SETTINGS), {
    platform: { twitch: { enabled: true } },
  });
  const state = structuredClone(DEFAULT_STATE);
  state.authHealth.twitch = { status: "healthy" };
  state.sessions.twitch = {
    platform: "twitch",
    status: "watching",
    offlineChecks: 0,
    watchMode: "tabless",
    supplementalWatch: { id: "alienware", tablessOnly: true },
    channel: {
      platform: "twitch",
      username: "pirategray",
      url: "https://www.twitch.tv/pirategray",
      channelId: "123",
      live: true,
    },
  };
  const jwt = () =>
    `e30.${btoa(JSON.stringify({ channel_id: "123", exp: Math.floor(now / 1000) + 3600, role: "viewer", opaque_user_id: "Utest", user_id: "42" }))}.signature`;
  const query = vi.fn(async () => ({
    data: {
      user: {
        channel: {
          selfInstalledExtensions: [
            {
              installation: {
                extension: { id: EXTENSION_ID, version: "1.0.3" },
                activationConfig: { state: "ACTIVE" },
              },
              token: { jwt: jwt() },
            },
          ],
        },
      },
    },
  }));
  const queue = [...reports];
  const next = () => queue.shift() ?? reports[reports.length - 1];
  const alienware: TwitchExtensionDriverFactory = async (_session, emit) => {
    emit(next());
    return { stop: () => undefined, refresh: async () => emit(next()) };
  };
  const stored: { value?: Record<string, unknown> } = {};
  const memory: TwitchExtensionLaneMemoryPort = {
    load: async () => structuredClone(stored.value),
    save: async (value) => {
      stored.value = structuredClone(value) as unknown as Record<string, unknown>;
    },
  };
  const host = createTwitchExtensionHost({
    source: { query, hasSession: async () => true, now: () => now },
    permissions: { contains: async () => true, request: async () => true },
    drivers: { alienware },
    loadSettings: async () => settings,
    loadState: async () => state,
    savePatch: async (patch: SettingsPatch) => {
      settings = applySettingsPatch(settings, patch);
    },
    diagnostic: vi.fn(),
    publish: vi.fn(),
    memory,
    viewerLogin: async () => "viewer",
  });
  return {
    host,
    stored,
    advance(ms: number) {
      now += ms;
    },
  };
}

const knownComplete = (stored: { value?: Record<string, unknown> }) =>
  (stored.value?.knownComplete as Record<string, number> | undefined)?.alienware;

describe("Alienware Arena daily cap in the lane", () => {
  it("holds a cap it watched being reached until the next UTC midnight", async () => {
    const start = Date.UTC(2026, 11, 8, 20, 0);
    const s = setup([FARMING, CAPPED], start);
    await s.host.setEnabled("alienware", true);
    s.advance(60_000);
    await s.host.reconcile();
    await vi.waitFor(() => expect(knownComplete(s.stored)).toBe(Date.UTC(2026, 11, 9)));
  });

  it("holds at least half an hour when the cap is reached just before midnight", async () => {
    const start = Date.UTC(2026, 11, 8, 23, 50);
    const s = setup([FARMING, CAPPED], start);
    await s.host.setEnabled("alienware", true);
    s.advance(60_000);
    await s.host.reconcile();
    await vi.waitFor(() => expect(knownComplete(s.stored)).toBe(start + 60_000 + 30 * 60_000));
  });

  // Arena does not say when its day resets. A cap seen at first look, as after
  // midnight before Arena's own reset, is reprobed as usual rather than held
  // for another whole day.
  it("reprobes a cap seen at first look every half hour", async () => {
    const start = Date.UTC(2026, 11, 9, 0, 5);
    const s = setup([CAPPED], start);
    await s.host.setEnabled("alienware", true);
    await vi.waitFor(() => expect(knownComplete(s.stored)).toBe(start + 30 * 60_000));
  });
});
