import { describe, expect, it, vi } from "vitest";
import { createAlienwareDriver } from "@lurkloot/core/extensions/alienware/driver";
import { alienwareReport, parseAlienwareTrack } from "@lurkloot/core/extensions/alienware/state";
import type { DriverSession } from "@lurkloot/core/extensions/host/session";
import { validateTwitchExtensionReport } from "@lurkloot/core/extensions/reports";

const TRACK = "https://www.alienwarearena.com/twitch/extensions/track";

function session(overrides: Partial<DriverSession> = {}): DriverSession {
  return {
    jwt: "private-jwt",
    expiresAt: Date.now() + 3_600_000,
    channelId: "587475410",
    version: "1.0.3",
    identityLinked: true,
    signal: new AbortController().signal,
    ...overrides,
  };
}

// Bodies as `GET /twitch/extensions/track` returned them on 2026-12-08, with
// the viewer's Arena id left out.
const ONLINE = {
  success: true,
  state: "streamer_online",
  message: "Hooray! You’re currently earning ARP the easy way!",
  ttl: 59,
  extraInfo: { points: 0.4, id: 91, channel_id: "587475410", channel_group: {} },
  userMaxArp: 15,
  timeWatched: 1,
  userCurrentArp: 0.8,
};
const GRANT = {
  success: true,
  state: "grant_permission",
  message: "To start earning ARP, please grant us permission by clicking on the button down below.",
  ttl: 59,
};

function fetcherFor(...bodies: unknown[]) {
  const queue = [...bodies];
  return vi.fn(async (_url: string, _init?: RequestInit) => {
    const body = queue.length > 1 ? queue.shift() : queue[0];
    return body instanceof Response ? body : Response.json(body);
  });
}

describe("Alienware Arena tracker responses", () => {
  it("reads every state the published tracker shows", () => {
    expect(parseAlienwareTrack(ONLINE)).toEqual({
      state: "streamer_online",
      earned: 0.8,
      cap: 15,
    });
    for (const state of [
      "daily_cap_reached",
      "streamer_offline",
      "no_channel_found",
      "grant_permission",
      "logged_out",
    ])
      expect(parseAlienwareTrack({ success: true, state })).toEqual({ state });
    // The tracker's logged-out message is the one it shows on failure.
    expect(parseAlienwareTrack({ success: false })).toEqual({ state: "logged_out" });
    expect(parseAlienwareTrack({ success: true, state: "new_state" })).toEqual({
      state: "unknown",
      name: "new_state",
    });
    expect(parseAlienwareTrack({ success: true, state: "<b>x</b>" })).toEqual({
      state: "unknown",
    });
    expect(parseAlienwareTrack(null)).toEqual({ state: "unknown" });
  });

  it("maps each state to a report the lane accepts", () => {
    const reports = [
      alienwareReport(parseAlienwareTrack(ONLINE), 15),
      alienwareReport({ state: "streamer_online", earned: 15.04, cap: 15 }, 15),
      alienwareReport({ state: "daily_cap_reached" }, 20),
      alienwareReport({ state: "streamer_offline" }, 15),
      alienwareReport({ state: "no_channel_found" }, 15),
      alienwareReport({ state: "grant_permission" }, 15),
      alienwareReport({ state: "logged_out" }, 15),
      alienwareReport({ state: "unknown" }, 15),
    ];
    for (const report of reports) expect(validateTwitchExtensionReport(report)).toEqual(report);
    expect(reports.map((report) => [report.status, report.reasonCode])).toEqual([
      ["farming", "watchtime"],
      ["complete", "rewards-complete"],
      ["complete", "rewards-complete"],
      ["unavailable", "channel-ineligible"],
      ["unavailable", "channel-ineligible"],
      ["unavailable", "identity-required"],
      ["unavailable", "identity-required"],
      ["error", "compatibility-error"],
    ]);
    expect(reports[0].progress).toEqual([{ key: "daily-arp", earned: 0.8, required: 15 }]);
    // A capped answer names no numbers; the last cap seen fills the counter.
    expect(reports[2].progress).toEqual([{ key: "daily-arp", earned: 20, required: 20 }]);
    expect(reports[5].pending).toEqual([{ key: "account-link", state: "blocked" }]);
  });

  it("keeps the counter in tenths", () => {
    expect(
      alienwareReport({ state: "streamer_online", earned: 0.1 + 0.2, cap: 15 }, 15).progress,
    ).toEqual([{ key: "daily-arp", earned: 0.3, required: 15 }]);
  });
});

describe("Alienware Arena tabless driver", () => {
  it("sends the tracker's one GET with the JWT and channel in headers and no cookies", async () => {
    const fetcher = fetcherFor(ONLINE);
    const emit = vi.fn();
    const driver = await createAlienwareDriver(fetcher)(session(), emit);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe(TRACK);
    expect(init?.method).toBe("GET");
    expect(init?.credentials).toBe("omit");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-extension-jwt")).toBe("private-jwt");
    expect(headers.get("x-extension-channel")).toBe("587475410");
    expect(headers.get("authorization")).toBeNull();
    expect(emit).toHaveBeenLastCalledWith({
      status: "farming",
      reasonCode: "watchtime",
      progress: [{ key: "daily-arp", earned: 0.8, required: 15 }],
      pending: [],
    });
    await driver.refresh!();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private-jwt");
    driver.stop();
  });

  it("makes no request for a token without the viewer's Twitch identity", async () => {
    const fetcher = fetcherFor(GRANT);
    const emit = vi.fn();
    const driver = await createAlienwareDriver(fetcher)(session({ identityLinked: false }), emit);
    await driver.refresh!();
    expect(fetcher).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith({
      status: "unavailable",
      reasonCode: "identity-required",
      progress: [],
      pending: [{ key: "account-link", state: "blocked" }],
    });
  });

  it("reports the cap with the cap the tracker last named", async () => {
    const fetcher = fetcherFor(
      { ...ONLINE, userMaxArp: 20, userCurrentArp: 19.6 },
      // As returned on 2026-12-08: the capped answer names no points.
      {
        success: true,
        state: "daily_cap_reached",
        message:
          "You have reached the daily maximum ARP awarded for watching official Alienware Arena Twitch channels. Come back again tomorrow!",
        ttl: 59,
      },
    );
    const emit = vi.fn();
    const driver = await createAlienwareDriver(fetcher)(session(), emit);
    await driver.refresh!();
    expect(emit).toHaveBeenLastCalledWith({
      status: "complete",
      reasonCode: "rewards-complete",
      progress: [{ key: "daily-arp", earned: 20, required: 20 }],
      pending: [],
    });
  });

  it("reports a rejected token as auth and other failures as provider errors", async () => {
    for (const [status, reasonCode] of [
      [403, "auth-required"],
      [401, "auth-required"],
      [500, "provider-error"],
    ] as const) {
      const diagnostic = vi.fn();
      const emit = vi.fn();
      const driver = await createAlienwareDriver(
        fetcherFor(new Response("no", { status })),
        Date.now,
        diagnostic,
      )(session(), emit);
      expect(emit).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "error", reasonCode }),
      );
      expect(diagnostic).toHaveBeenCalledWith(`Alienware Arena tracker rejected: HTTP ${status}`);
      driver.stop();
    }
  });

  it("treats a body that is not JSON as a compatibility error", async () => {
    const emit = vi.fn();
    await createAlienwareDriver(fetcherFor(new Response("<html>")))(session(), emit);
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "error", reasonCode: "compatibility-error" }),
    );
  });

  it("names an unknown state once, however often it is polled", async () => {
    const diagnostic = vi.fn();
    const emit = vi.fn();
    const driver = await createAlienwareDriver(
      fetcherFor({ success: true, state: "maintenance" }),
      Date.now,
      diagnostic,
    )(session(), emit);
    await driver.refresh!();
    await driver.refresh!();
    expect(diagnostic.mock.calls).toEqual([
      ["Alienware Arena tracker answered an unknown state: maintenance"],
    ]);
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "error", reasonCode: "compatibility-error" }),
    );
  });

  it("sends nothing once the session token has expired", async () => {
    const fetcher = fetcherFor(ONLINE);
    const emit = vi.fn();
    await createAlienwareDriver(fetcher)(session({ expiresAt: Date.now() - 1 }), emit);
    expect(fetcher).not.toHaveBeenCalled();
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "error", reasonCode: "auth-required" }),
    );
  });

  it("emits nothing for an answer that arrives after its session ended", async () => {
    let release!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const parent = new AbortController();
    const emit = vi.fn();
    const starting = createAlienwareDriver(fetcher)(session({ signal: parent.signal }), emit);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
    parent.abort();
    release(Response.json(ONLINE));
    const driver = await starting;
    expect(emit).not.toHaveBeenCalled();
    await driver.refresh!();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
