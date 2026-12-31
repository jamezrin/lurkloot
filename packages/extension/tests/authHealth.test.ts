import { describe, expect, it } from "vitest";
import {
  DEFAULT_STATE,
  mergeSchedulerState,
  normalizePlatformAuthHealth,
} from "@lurkloot/core/defaults";
import { ignoreEvent, type PlatformAdapter } from "@lurkloot/core/adapter";
import { KickAdapter } from "@lurkloot/core/kick";
import { kickHttpError } from "@lurkloot/core/kick/transport";
import { applyPlatformAuthHealth } from "@lurkloot/core/authHealth";
import { testCompatibility } from "./helpers/compatibility";

const KICK_COMPAT = testCompatibility().kick;

describe("authentication health normalization", () => {
  it("requires adapters to expose a browser-neutral auth probe", async () => {
    const probe: PlatformAdapter["checkAuthHealth"] = async () => ({ status: "checking" });
    expect(await probe()).toEqual({ status: "checking" });
  });

  it.each([{ id: 42 }, { username: "viewer" }, { user: { slug: "viewer" } }])(
    "requires authenticated Kick identity for healthy status",
    async (identity) => {
      const calls: string[] = [];
      const fetcher = {
        fetchJson: async <T>(url: string): Promise<T> => {
          calls.push(url);
          return identity as T;
        },
      };

      const health = await new KickAdapter(
        fetcher,
        undefined,
        { compatibility: KICK_COMPAT },
        ignoreEvent,
      ).checkAuthHealth();

      expect(health.status).toBe("healthy");
      expect(Date.parse(health.checkedAt ?? "")).not.toBeNaN();
      expect(calls).toEqual(["https://kick.com/api/v1/user"]);
    },
  );

  it.each([{}, { data: [] }, { data: [{ id: "public-campaign" }] }])(
    "treats an identity-free Kick body as unavailable, not signed out",
    async (response) => {
      // Kick answers this endpoint `200 {}` when the Bearer is missing, so an empty body
      // means the request lost its credentials in transport. Reporting invalid_credentials
      // here is what suspended farming for signed-in users (regression from #213/#214).
      const fetcher = { fetchJson: async <T>(): Promise<T> => response as T };

      await expect(
        new KickAdapter(
          fetcher,
          undefined,
          { compatibility: KICK_COMPAT },
          ignoreEvent,
        ).checkAuthHealth(),
      ).resolves.toMatchObject({
        status: "unavailable",
        reasonCode: "platform_unavailable",
        message: { key: "authPlatformUnavailable" },
      });
    },
  );
  // The followed-live endpoint settles an identity answer that proves nothing.
  const empty = () => ({});
  const refusal =
    (status: number, body = "") =>
    () => {
      throw kickHttpError(status, body);
    };
  const unauthenticated = JSON.stringify({ message: "Unauthenticated." });
  const invalid = { status: "invalid_credentials", reasonCode: "credentials_rejected" };
  const unknown = { status: "unavailable", reasonCode: "platform_unavailable" };
  it.each<[string, () => unknown, () => unknown, object]>([
    ["a clean 401", empty, refusal(401, unauthenticated), invalid],
    ["a success", empty, () => ({ data: [] }), unknown],
    [
      "a security block",
      empty,
      refusal(403, JSON.stringify({ error: "Request blocked by security policy." })),
      unknown,
    ],
    ["a 401 challenge page", empty, refusal(401, "<html>"), unknown],
    ["a 403", empty, refusal(403, unauthenticated), unknown],
    ["an outage", empty, refusal(503), unknown],
    ["a 403 identity answer, then a success", refusal(403), () => ({ data: [] }), unknown],
    ["an empty 403 twice", refusal(403), refusal(403), unknown],
    ["a 403 identity answer, then a 401", refusal(403), refusal(401), invalid],
  ])("asks Kick again and reads %s", async (_name, identity, followed, expected) => {
    const calls: string[] = [];
    const answer = (host: string, reply: () => unknown) => ({
      fetchJson: async <T>(url: string): Promise<T> => {
        calls.push(`${host} ${new URL(url).pathname}`);
        return reply() as T;
      },
    });
    const health = await new KickAdapter(
      answer("any", identity),
      undefined,
      // Only the fetcher that never opens a tab may be asked.
      { compatibility: KICK_COMPAT, realtimeFetcher: answer("tabless", followed) },
      ignoreEvent,
    ).checkAuthHealth();

    expect(health).toMatchObject(expected);
    expect(calls).toEqual(["any /api/v1/user", "tabless /api/v1/user/livestreams"]);
  });

  it("defaults both platforms to unchecked checking state", () => {
    expect(DEFAULT_STATE.authHealth).toEqual({
      twitch: { status: "checking" },
      kick: { status: "checking" },
    });
    expect(mergeSchedulerState(undefined).authHealth).toEqual(DEFAULT_STATE.authHealth);
  });

  it("adds defaults to legacy state without losing operational data", () => {
    const merged = mergeSchedulerState({ lastTickAt: "2026-07-22T12:00:00.000Z" });
    expect(merged.lastTickAt).toBe("2026-07-22T12:00:00.000Z");
    expect(merged.authHealth).toEqual(DEFAULT_STATE.authHealth);
  });

  it("exposes a normalizer for host-neutral persisted values", () => {
    expect(normalizePlatformAuthHealth({ status: "healthy" })).toEqual({ status: "healthy" });
  });

  it("keeps the username only of a healthy check, and only a well-formed one", () => {
    expect(
      normalizePlatformAuthHealth({ status: "healthy", accountId: "42", login: "nightowl" }),
    ).toEqual({ status: "healthy", accountId: "42", login: "nightowl" });
    for (const login of ["two words", "", "a".repeat(65), 42])
      expect(normalizePlatformAuthHealth({ status: "healthy", login }).login).toBeUndefined();
    expect(
      normalizePlatformAuthHealth({ status: "invalid_credentials", login: "nightowl" }).login,
    ).toBeUndefined();
  });

  it("drops timestamps from in-progress checking results", () => {
    expect(
      normalizePlatformAuthHealth({
        status: "checking",
        checkedAt: "2026-07-22T12:00:00.000Z",
      }),
    ).toEqual({ status: "checking" });
  });

  it.each([
    ["missing_credentials", "credentials_missing", "authMissingCredentials"],
    ["invalid_credentials", "credentials_rejected", "authInvalidCredentials"],
    ["blocked", "security_policy_blocked", "authSecurityPolicyBlocked"],
    ["unavailable", "credential_lookup_failed", "authCredentialLookupFailed"],
    ["unavailable", "platform_unavailable", "authPlatformUnavailable"],
    ["unavailable", "network_unavailable", "authNetworkUnavailable"],
  ] as const)("round-trips %s with its safe reason", (status, reasonCode, key) => {
    expect(
      normalizePlatformAuthHealth({
        status,
        checkedAt: "2026-07-22T12:00:00.000Z",
        reasonCode,
        message: { key },
      }),
    ).toEqual({
      status,
      checkedAt: "2026-07-22T12:00:00.000Z",
      reasonCode,
      message: { key },
    });
  });

  it("reconstructs safe state without copying secrets or arbitrary metadata", () => {
    const normalized = normalizePlatformAuthHealth({
      status: "blocked",
      checkedAt: "2026-07-22T12:00:00.000Z",
      reasonCode: "security_policy_blocked",
      message: {
        key: "authSecurityPolicyBlocked",
        values: { reference: "ref-123", token: "secret" },
        response: "private",
      },
      token: "secret",
      cookie: "secret",
      headers: { authorization: "Bearer secret" },
      response: { account: "private" },
      url: "https://kick.com/?token=secret",
    });

    expect(normalized).toEqual({
      status: "blocked",
      checkedAt: "2026-07-22T12:00:00.000Z",
      reasonCode: "security_policy_blocked",
      message: { key: "authSecurityPolicyBlocked", values: { reference: "ref-123" } },
    });
    expect(JSON.stringify(normalized)).not.toContain("secret");
  });

  it.each([undefined, null, "healthy", { status: "unknown", token: "secret" }])(
    "falls back malformed records to checking",
    (value) => {
      expect(normalizePlatformAuthHealth(value)).toEqual({ status: "checking" });
    },
  );

  it("omits invalid optional metadata while retaining a valid status", () => {
    expect(
      normalizePlatformAuthHealth({
        status: "healthy",
        checkedAt: "not-a-date",
        reasonCode: "credentials_rejected",
        message: { key: "authInvalidCredentials", values: { reference: { nested: true } } },
      }),
    ).toEqual({ status: "healthy" });

    expect(
      normalizePlatformAuthHealth({
        status: "blocked",
        reasonCode: "security_policy_blocked",
        message: { key: "unknown", values: { reference: "x" } },
      }),
    ).toEqual({ status: "blocked", reasonCode: "security_policy_blocked" });
  });

  it("bounds safe troubleshooting references", () => {
    const base = {
      status: "blocked",
      reasonCode: "security_policy_blocked",
      message: { key: "authSecurityPolicyBlocked" },
    } as const;

    expect(
      normalizePlatformAuthHealth({
        ...base,
        message: { ...base.message, values: { reference: Number.NaN } },
      }),
    ).toEqual({ ...base, message: base.message });
    expect(
      normalizePlatformAuthHealth({
        ...base,
        message: { ...base.message, values: { reference: "x".repeat(129) } },
      }),
    ).toEqual({ ...base, message: base.message });
  });

  it("updates health and emits a reference-free durable transition", () => {
    const changed = applyPlatformAuthHealth(DEFAULT_STATE, "kick", {
      status: "blocked",
      checkedAt: "2026-07-22T12:00:00.000Z",
      reasonCode: "security_policy_blocked",
      message: { key: "authSecurityPolicyBlocked", values: { reference: "ref-123" } },
    });

    expect(changed.state.authHealth.kick).toEqual({
      status: "blocked",
      checkedAt: "2026-07-22T12:00:00.000Z",
      reasonCode: "security_policy_blocked",
      message: { key: "authSecurityPolicyBlocked", values: { reference: "ref-123" } },
    });
    expect(changed.event).toEqual({
      category: "activity",
      code: "auth_health_changed",
      level: "error",
      platform: "kick",
      data: { from: "checking", to: "blocked", reason: "security_policy_blocked" },
    });
    expect(JSON.stringify(changed.event)).not.toContain("ref-123");
  });

  it.each([
    ["healthy", "info"],
    ["checking", "info"],
    ["missing_credentials", "warn"],
    ["invalid_credentials", "warn"],
    ["unavailable", "warn"],
    ["blocked", "error"],
  ] as const)("uses the safe activity level for %s", (status, level) => {
    const changed = applyPlatformAuthHealth(
      {
        ...DEFAULT_STATE,
        authHealth: {
          ...DEFAULT_STATE.authHealth,
          twitch: { status: status === "healthy" ? "checking" : "healthy" },
        },
      },
      "twitch",
      { status },
    );
    expect(changed.event?.level).toBe(level);
  });

  it("stores timestamp-only refreshes without emitting activity", () => {
    const state = {
      ...DEFAULT_STATE,
      authHealth: {
        ...DEFAULT_STATE.authHealth,
        kick: { status: "healthy" as const, checkedAt: "2026-07-22T12:00:00.000Z" },
      },
    };

    const refreshed = applyPlatformAuthHealth(state, "kick", {
      status: "healthy",
      checkedAt: "2026-07-22T12:05:00.000Z",
    });
    expect(refreshed.state.authHealth.kick.checkedAt).toBe("2026-07-22T12:05:00.000Z");
    expect(refreshed.event).toBeUndefined();
  });

  it("normalizes hostile transition candidates before storing them", () => {
    const changed = applyPlatformAuthHealth(DEFAULT_STATE, "twitch", {
      status: "healthy",
      token: "secret",
      headers: { authorization: "secret" },
    } as never);
    expect(changed.state.authHealth.twitch).toEqual({ status: "healthy" });
    expect(JSON.stringify(changed)).not.toContain("secret");
  });
});
