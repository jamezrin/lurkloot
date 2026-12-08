import { describe, expect, it, vi } from "vitest";
import { createTwitchExtensionHost } from "@lurkloot/core/extensions/host";
import { createProviderPermissions } from "@lurkloot/core/extensions/host/permissions";
import {
  twitchExtensionProvider,
  twitchExtensionProviderAvailable,
} from "@lurkloot/core/extensions/registry";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import { DEFAULT_SETTINGS, applySettingsPatch } from "@lurkloot/shared/settings";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import {
  RETIRED_TWITCH_EXTENSION_PROVIDERS,
  isTwitchExtensionProviderRetired,
} from "@lurkloot/shared/watchSources";
import { DEFAULT_HOST_CAPABILITIES, watchSourceShown } from "../../popup-ui/src/hostCapabilities";
import { viewForHost } from "../../popup-ui/src/shell";

// Fortnite's Twitch extension and its backend are gone (2026-12-08). The
// provider stays registered with its code, settings and permissions, but no
// host may discover, start or show it.
describe("retired Twitch Extension providers", () => {
  const fortnite = twitchExtensionProvider("fortnite")!;

  it("retires Fortnite and only Fortnite", () => {
    expect([...RETIRED_TWITCH_EXTENSION_PROVIDERS]).toEqual(["fortnite"]);
    expect(isTwitchExtensionProviderRetired("fortnite")).toBe(true);
    expect(isTwitchExtensionProviderRetired("nopixel")).toBe(false);
    expect(twitchExtensionProviderAvailable(fortnite)).toBe(false);
    expect(twitchExtensionProviderAvailable(twitchExtensionProvider("nopixel")!)).toBe(true);
  });

  it("keeps the retired provider registered with its backend", () => {
    expect(fortnite.backendOrigin).toBe("https://backend.p-n6412w7dsu.exmggames.com/*");
    expect(fortnite.backendSocketOrigin).toBe("wss://backend.p-n6412w7dsu.exmggames.com/*");
  });

  function permissionsSetup() {
    const enabled = new Set<string>(["fortnite"]);
    const request = vi.fn(async () => true);
    const contains = vi.fn(async () => true);
    const start = vi.fn(async () => {});
    const stop = vi.fn();
    const setEnabled = vi.fn(async (id: string, value: boolean) => {
      if (value) enabled.add(id);
      else enabled.delete(id);
    });
    const permissions = createProviderPermissions({
      permissions: { request, contains },
      runtime: { start, stop },
      enabled: async (id) => enabled.has(id),
      setEnabled,
      clearTransientState: vi.fn(async () => {}),
    });
    return { permissions, enabled, request, start, stop, setEnabled };
  }

  it("cannot be turned on and asks for no permission", async () => {
    const s = permissionsSetup();
    s.enabled.clear();
    expect(await s.permissions.enable("fortnite")).toBe(false);
    expect(await s.permissions.enableGranted("fortnite")).toBe(false);
    expect(s.request).not.toHaveBeenCalled();
    expect(s.start).not.toHaveBeenCalled();
    expect(s.setEnabled).not.toHaveBeenCalled();
  });

  it("is stopped on reconcile without rewriting the user's saved setting", async () => {
    const s = permissionsSetup();
    await s.permissions.reconcile();
    expect(s.start).not.toHaveBeenCalled();
    expect(s.stop).toHaveBeenCalledWith(fortnite);
    expect(s.setEnabled).not.toHaveBeenCalled();
    expect(s.enabled.has("fortnite")).toBe(true);
  });

  function hostSetup() {
    let settings = structuredClone(DEFAULT_SETTINGS);
    settings.platform.twitch.enabled = true;
    settings.twitchExtensions.fortnite.enabled = true;
    const state = structuredClone(DEFAULT_STATE);
    state.authHealth.twitch = { status: "healthy" };
    state.sessions.twitch = { platform: "twitch", status: "idle", offlineChecks: 0 };
    const query = vi.fn(
      async (_query: string, _variables: Record<string, unknown>, _signal?: AbortSignal) =>
        ({ data: {} }) as unknown,
    );
    const fortniteDriver = vi.fn(async () => ({ stop: vi.fn() }));
    const host = createTwitchExtensionHost({
      source: { query, hasSession: async () => true, now: () => Date.now() },
      permissions: {
        contains: async () => true,
        request: async () => true,
      },
      drivers: { fortnite: fortniteDriver, nopixel: async () => ({ stop: vi.fn() }) },
      loadSettings: async () => settings,
      loadState: async () => state,
      savePatch: async (patch: SettingsPatch) => {
        settings = applySettingsPatch(settings, patch);
      },
      diagnostic: vi.fn(),
      publish: vi.fn(),
      requestTick: vi.fn(),
      viewerLogin: async () => "viewer",
    });
    return { host, state, query, fortniteDriver, settings: () => settings };
  }

  it("never discovers or starts while left enabled, over hours of ticks", async () => {
    const s = hostSetup();
    for (let tick = 0; tick < 240; tick++) {
      expect(await s.host.chooseWatchTarget(s.settings(), s.state)).toBeUndefined();
      expect(
        await s.host.chooseWatchTarget(s.settings(), s.state, undefined, "fortnite"),
      ).toBeUndefined();
    }
    await s.host.reconcile();
    expect(s.query).not.toHaveBeenCalled();
    expect(s.fortniteDriver).not.toHaveBeenCalled();
    expect(s.host.snapshot().fortnite).toBeUndefined();
    expect(s.settings().twitchExtensions.fortnite.enabled).toBe(true);
  });

  it("releases a session still held by Fortnite to NoPixelV, even ranked above it", async () => {
    const s = hostSetup();
    const now = Date.now();
    const jwt = `e30.${btoa(JSON.stringify({ channel_id: "123", exp: Math.floor(now / 1000) + 3600, role: "viewer", opaque_user_id: "Utest", user_id: "42" }))}.signature`;
    const install = (id: string) => ({
      installation: {
        extension: { id, version: "1.0.0" },
        activationConfig: { state: "ACTIVE" },
      },
    });
    const noPixel = install("nstuq90nghenyqwqme61jgvmtp253a");
    const streams: Record<string, { id: string; login: string; ext: ReturnType<typeof install> }> =
      {
        "32982": { id: "123", login: "buddha", ext: noPixel },
        "33214": { id: "789", login: "happyhappygal", ext: install(fortnite.extensionId) },
      };
    s.query.mockImplementation((async (_query: string, variables: Record<string, unknown>) => {
      if (typeof variables.channelID === "string")
        return {
          data: {
            user: { channel: { selfInstalledExtensions: [{ ...noPixel, token: { jwt } }] } },
          },
        };
      if (typeof variables.gameID === "string") {
        const stream = streams[variables.gameID];
        return {
          data: {
            game: {
              streams: {
                edges: [{ node: { broadcaster: { id: stream.id, login: stream.login } } }],
              },
            },
          },
        };
      }
      const logins = variables.logins as string[];
      return {
        data: {
          users: Object.values(streams)
            .filter((stream) => logins.includes(stream.login))
            .map((stream) => ({
              id: stream.id,
              login: stream.login,
              channel: { selfInstalledExtensions: [stream.ext] },
            })),
        },
      };
    }) as never);
    s.settings().twitchExtensions.nopixel.enabled = true;
    s.settings().platform.twitch.watchSourcePriority = [
      "fortnite",
      "nopixel",
      "drops",
      "watchlist",
    ];
    s.state.sessions.twitch = {
      platform: "twitch",
      status: "watching",
      offlineChecks: 0,
      watchMode: "tabless",
      supplementalWatch: { id: "fortnite", tablessOnly: true },
      channel: {
        platform: "twitch",
        username: "happyhappygal",
        url: "https://www.twitch.tv/happyhappygal",
        channelId: "789",
        live: true,
      },
    };
    for (let tick = 0; tick < 5; tick++)
      expect(await s.host.chooseWatchTarget(s.settings(), s.state)).toMatchObject({
        id: "nopixel",
        channel: { username: "buddha" },
      });
    const asked = s.query.mock.calls.map(
      ([, variables]) => (variables as { gameID?: string }).gameID,
    );
    expect(asked).not.toContain("33214");
    expect(s.fortniteDriver).not.toHaveBeenCalled();
  });

  it("is hidden from every popup host and its view falls back to the Queue", () => {
    expect(watchSourceShown("fortnite", DEFAULT_HOST_CAPABILITIES)).toBe(false);
    expect(watchSourceShown("nopixel", DEFAULT_HOST_CAPABILITIES)).toBe(true);
    expect(viewForHost("fortnite", DEFAULT_HOST_CAPABILITIES)).toBe("queue");
    expect(viewForHost("nopixel", DEFAULT_HOST_CAPABILITIES)).toBe("nopixel");
  });
});
