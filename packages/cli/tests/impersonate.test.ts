import { afterEach, describe, expect, it, vi } from "vitest";
import { KickWafBlockedError } from "@lurkloot/core/kick/transport";
import { isSafeFetchError } from "@lurkloot/core/fetchError";
import { createImpersonateTransport } from "../src/transport/impersonate";
import { createCycleClient } from "../src/transport/cycle";
import { fakeCycleTls } from "./helpers/fakeCycleTls";
import { createTvLinkAuthenticator } from "../src/transport/kick";
import { CHROME_JA3 } from "../src/transport/common";
import { DEFAULT_ENGINE_SETTINGS } from "@lurkloot/shared/settings";
import type { DropCampaign, DropReward } from "@lurkloot/shared/models";

const ENABLED = { twitch: true, kick: true };

afterEach(() => vi.unstubAllGlobals());

function twitchOperation(init?: RequestInit): string {
  return JSON.parse(String(init?.body)).operationName;
}

function twitchResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function emptyTwitchInventory(): unknown {
  return {
    data: {
      currentUser: {
        id: "viewer-id",
        inventory: { dropCampaignsInProgress: [] },
      },
    },
  };
}

function retainedTwitchDashboard(): unknown {
  return {
    data: {
      currentUser: {
        id: "viewer-id",
        login: "viewer",
        dropCampaigns: [{ id: "retained", status: "ACTIVE", self: { isAccountConnected: true } }],
      },
    },
  };
}

function retainedTwitchCampaignDetails(): unknown {
  return {
    data: {
      dropCampaign: {
        id: "retained",
        name: "Retained Campaign",
        game: { id: "game", slug: "game-slug", displayName: "Game" },
        timeBasedDrops: [
          {
            id: "retained-drop",
            requiredMinutesWatched: 60,
            benefitEdges: [{ benefit: { id: "benefit", name: "Reward" } }],
          },
        ],
      },
    },
  };
}

interface Captured {
  url: string;
  options: {
    ja3?: string;
    userAgent?: string;
    headers: Record<string, string>;
    disableRedirect?: boolean;
  };
  method: string;
}

function fakeClient(
  handler: (
    url: string,
    options: Captured["options"],
    method: string,
  ) => Promise<{ status: number; data: unknown; headers?: Record<string, unknown> }>,
) {
  return fakeCycleTls(handler);
}

describe("impersonate transport", () => {
  it("reaches Kick with a Chrome JA3 fingerprint, Origin, and session Bearer", async () => {
    let captured: Captured | undefined;
    const client = fakeClient((url, options, method) => {
      captured = { url, options, method };
      return Promise.resolve({ status: 200, data: { data: [] } });
    });
    const handle = await createImpersonateTransport(
      { kick: { sessionToken: "sess-token" } },
      ENABLED,
      { initClient: async () => client },
    );

    const campaigns = await handle.adapters.kick.refreshCampaigns();
    expect(campaigns).toEqual([]);
    expect(captured?.method).toBe("get");
    expect(captured?.options.ja3).toBe(CHROME_JA3);
    expect(captured?.options.userAgent).toContain("Chrome/124");
    expect(captured?.options.headers.Origin).toBe("https://kick.com");
    expect(captured?.options.headers.authorization).toBe("Bearer sess-token");

    await handle.dispose();
    expect(client.exit).toHaveBeenCalledTimes(1);
  });

  it("surfaces a Cloudflare 403 as KickWafBlockedError", async () => {
    const client = fakeClient(() =>
      Promise.resolve({
        status: 403,
        data: { error: "Request blocked by security policy.", reference: "9e4db7e3" },
      }),
    );
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });
    await expect(handle.adapters.kick.refreshCampaigns()).rejects.toBeInstanceOf(
      KickWafBlockedError,
    );
    await handle.dispose();
  });

  it("surfaces a non-WAF Kick 403 as a plain auth rejection, not KickWafBlockedError", async () => {
    const client = fakeClient(() =>
      Promise.resolve({
        status: 403,
        data: { error: "Invalid session" },
      }),
    );
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });
    const error = await handle.adapters.kick.refreshCampaigns().catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(KickWafBlockedError);
    expect(isSafeFetchError(error) && error.failure.kind).toBe("authentication_rejected");
    await handle.dispose();
  });

  it("surfaces a non-JSON 403 body (HTML challenge page) as KickWafBlockedError", async () => {
    const client = fakeClient(() =>
      Promise.resolve({
        status: 403,
        data: "<html><body>Attention Required! | Cloudflare</body></html>",
      }),
    );
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });
    await expect(handle.adapters.kick.refreshCampaigns()).rejects.toBeInstanceOf(
      KickWafBlockedError,
    );
    await handle.dispose();
  });

  it("builds a Twitch adapter that does not require cycletls (no WAF there)", async () => {
    const client = fakeClient(() => Promise.resolve({ status: 200, data: {} }));
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });
    expect(handle.adapters.twitch.platform).toBe("twitch");
    expect(handle.adapters.kick.platform).toBe("kick");
    await handle.dispose();
  });

  it("injects resolved Smart TV compatibility into both adapters", async () => {
    const client = fakeClient(() => Promise.resolve({ status: 200, data: {} }));
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });

    const construction = handle.createAdapters(() => {}, DEFAULT_ENGINE_SETTINGS);

    expect(construction.compatibility.twitch.heartbeat).toBe("twitch-heartbeat-hls-v1");
    expect(construction.compatibility.twitch.profile).toBe("twitch-2026-10");
    expect(construction.adapters.twitch.compatibility).toEqual(construction.compatibility.twitch);
    expect(construction.adapters.kick.compatibility).toEqual(construction.compatibility.kick);
    await handle.dispose();
  });

  it("shares Kick claim suppression across fresh impersonated adapter constructions", async () => {
    let claimPosts = 0;
    const client = fakeClient((url) => {
      if (url === "https://web.kick.com/api/v1/drops/claim") {
        claimPosts += 1;
        return Promise.resolve({
          status: 200,
          data: { connect_url: "https://accounts.example/link" },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });
    const campaign = { id: "campaign" } as DropCampaign;
    const reward = { id: "reward", name: "Reward", status: "claimable" } as DropReward;

    await handle
      .createAdapters(() => {}, DEFAULT_ENGINE_SETTINGS)
      .adapters.kick.claimReward(campaign, reward);
    await handle
      .createAdapters(() => {}, DEFAULT_ENGINE_SETTINGS)
      .adapters.kick.claimReward(campaign, reward);

    expect(claimPosts).toBe(1);
    await handle.dispose();
  });

  it("retains Twitch discovery across fresh impersonated adapter constructions", async () => {
    let dashboardAvailable = true;
    let detailsAvailable = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        switch (twitchOperation(init)) {
          case "Inventory":
            return twitchResponse(emptyTwitchInventory());
          case "ViewerDropsDashboard":
            if (dashboardAvailable) {
              dashboardAvailable = false;
              return twitchResponse(retainedTwitchDashboard());
            }
            throw new Error("dashboard unavailable");
          case "DropCampaignDetails":
            if (detailsAvailable) {
              detailsAvailable = false;
              return twitchResponse(retainedTwitchCampaignDetails());
            }
            throw new Error("details unavailable");
          default:
            throw new Error(`Unexpected Twitch operation ${twitchOperation(init)}`);
        }
      }),
    );
    const client = fakeClient(() => Promise.resolve({ status: 200, data: {} }));
    const handle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });

    const first = await handle
      .createAdapters(() => {}, DEFAULT_ENGINE_SETTINGS)
      .adapters.twitch.refreshCampaigns();
    const second = await handle
      .createAdapters(() => {}, DEFAULT_ENGINE_SETTINGS)
      .adapters.twitch.refreshCampaigns();

    expect(first.map((campaign) => campaign.id)).toEqual(["retained"]);
    expect(second.map((campaign) => campaign.id)).toEqual(["retained"]);
    await handle.dispose();
  });

  it("isolates retained Twitch discovery between impersonated transport handles", async () => {
    let seedFirstHandle = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        switch (twitchOperation(init)) {
          case "Inventory":
            return twitchResponse(emptyTwitchInventory());
          case "ViewerDropsDashboard":
            if (seedFirstHandle) return twitchResponse(retainedTwitchDashboard());
            throw new Error("dashboard unavailable");
          case "DropCampaignDetails":
            return twitchResponse(retainedTwitchCampaignDetails());
          default:
            throw new Error(`Unexpected Twitch operation ${twitchOperation(init)}`);
        }
      }),
    );
    const client = fakeClient(() => Promise.resolve({ status: 200, data: {} }));
    const firstHandle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });
    const secondHandle = await createImpersonateTransport({}, ENABLED, {
      initClient: async () => client,
    });

    expect(
      (await firstHandle.adapters.twitch.refreshCampaigns()).map((campaign) => campaign.id),
    ).toEqual(["retained"]);
    seedFirstHandle = false;

    await expect(secondHandle.adapters.twitch.refreshCampaigns()).resolves.toEqual([]);
    await firstHandle.dispose();
    await secondHandle.dispose();
  });

  it("sends an explicitly selected Trowel heartbeat through the injected cycletls transport", async () => {
    const calls: Captured[] = [];
    const client = fakeClient((url, options, method) => {
      calls.push({ url, options, method });
      return Promise.resolve({ status: 204, data: "" });
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: { user: { id: "channel-id", stream: { id: "broadcast-id" } } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const handle = await createImpersonateTransport(
      { twitch: { clientId: "kd1unb4b3q4t58fwlpcbzcbnm76a8fp" } },
      ENABLED,
      { initClient: async () => client },
    );
    const watcher = handle.createAdapter("twitch", () => {}, {
      ...DEFAULT_ENGINE_SETTINGS,
      compatibility: {
        ...DEFAULT_ENGINE_SETTINGS.compatibility,
        twitch: {
          ...DEFAULT_ENGINE_SETTINGS.compatibility.twitch,
          // Trowel is no longer the Android default; it stays selectable.
          heartbeatTransport: "twitch-heartbeat-trowel-v1",
        },
      },
    }).adapter.createTablessWatcher!();
    await watcher.start(
      { platform: "twitch", username: "creator", url: "https://twitch.tv/creator" },
      { userId: "viewer-id" },
    );

    await expect(watcher.tick({})).resolves.toEqual({ ok: true, live: true });

    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: "https://trowel.twitch.tv/track",
          method: "post",
        }),
      ]),
    );
    await handle.dispose();
  });

  it("sends custom-client Spade page resolution and beacon through cycletls", async () => {
    const calls: Captured[] = [];
    const client = fakeClient((url, options, method) => {
      calls.push({ url, options, method });
      if (url === "https://www.twitch.tv/creator") {
        return Promise.resolve({
          status: 200,
          data: Buffer.from('<script src="https://static.twitch.tv/config/settings.js"></script>'),
        });
      }
      if (url === "https://static.twitch.tv/config/settings.js") {
        return Promise.resolve({
          status: 200,
          data: Buffer.from('{"spade_url":"https://spade.twitch.tv/track"}'),
        });
      }
      return Promise.resolve({ status: 204, data: "" });
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: { user: { id: "channel-id", stream: { id: "broadcast-id" } } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const handle = await createImpersonateTransport(
      {
        twitch: { authToken: "token", clientId: "custom-web-client" },
      },
      ENABLED,
      { initClient: async () => client },
    );
    const watcher = handle.createAdapter("twitch", () => {}, {
      ...DEFAULT_ENGINE_SETTINGS,
      compatibility: {
        ...DEFAULT_ENGINE_SETTINGS.compatibility,
        twitch: {
          ...DEFAULT_ENGINE_SETTINGS.compatibility.twitch,
          heartbeatTransport: "twitch-heartbeat-spade-v1",
        },
      },
    }).adapter.createTablessWatcher!();
    await watcher.start(
      { platform: "twitch", username: "creator", url: "https://www.twitch.tv/creator" },
      { userId: "viewer-id" },
    );

    await expect(watcher.tick({})).resolves.toEqual({ ok: true, live: true });

    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: "https://www.twitch.tv/creator", method: "get" }),
        expect.objectContaining({
          url: "https://static.twitch.tv/config/settings.js",
          method: "get",
        }),
        expect.objectContaining({ url: "https://spade.twitch.tv/track", method: "post" }),
      ]),
    );
    const page = calls.find((call) => call.url === "https://www.twitch.tv/creator");
    expect(page?.options.disableRedirect).toBe(true);
    const beacon = calls.find((call) => call.url === "https://spade.twitch.tv/track");
    expect(beacon?.options.disableRedirect).toBe(true);
    expect(beacon?.options.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    await handle.dispose();
  });
});

describe("createTvLinkAuthenticator", () => {
  it("stops an HTTP TV link on a policy rejection without leaking the response", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { message: "Request blocked by security policy", token: "secret" },
          { status: 403 },
        ),
      );
    vi.stubGlobal("fetch", request);
    await expect(createTvLinkAuthenticator("http")("UUID", "123456")).rejects.toThrow(
      /^Kick sign-in failed \(HTTP 403\)$/,
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("https://kick.com/api/tv/link/authenticate/UUID", {
      method: "POST",
      body: JSON.stringify({ key: "123456" }),
      headers: { "content-type": "application/json", accept: "application/json" },
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
  });

  it("POSTs the code without a CSRF warm-up and returns the token", async () => {
    const calls: Captured[] = [];
    const client = fakeClient((url, options, method) => {
      calls.push({ url, options, method });
      return Promise.resolve({ status: 200, data: { token: "tv-session" } });
    });
    const result = await createTvLinkAuthenticator(createCycleClient(client))("ABC-UUID", "123456");
    expect(result.token).toBe("tv-session");

    expect(calls).toHaveLength(1);
    const post = calls.find((c) => c.url.includes("/api/tv/link/authenticate/"));
    expect(post?.method).toBe("post");
    expect(post?.url).toBe("https://kick.com/api/tv/link/authenticate/ABC-UUID");
    expect(post?.options.ja3).toBe(CHROME_JA3);
    expect(post?.options.headers["X-XSRF-TOKEN"]).toBeUndefined();
    expect(post?.options.headers.Cookie).toBeUndefined();
  });

  it("returns no token while the setup code is pending", async () => {
    const client = fakeClient(() =>
      Promise.resolve({ status: 403, data: '{"message":"Invalid setup UUID and Key"}' }),
    );
    const authenticate = createTvLinkAuthenticator(createCycleClient(client));
    expect(await authenticate("UUID", "000000")).toEqual({ token: undefined });
    expect(await authenticate("UUID", "000000")).toEqual({ token: undefined });
  });
});
