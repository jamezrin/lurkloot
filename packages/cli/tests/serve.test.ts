import { afterEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import { createServer, type Server } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import {
  type ActivityHistoryRepository,
  InvalidActivityCursorError,
} from "@lurkloot/shared/activityHistory";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { AccountFarmingView, AccountsAnswer } from "@lurkloot/shared/controlPlane";
import { DEFAULT_CRITICAL_HEALTH } from "@lurkloot/shared/criticalHealth";
import type { ChannelCandidate, EngineSettings } from "@lurkloot/shared/models";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { accountRoutes } from "../src/runtime/accountRoutes";
import {
  type ControlPlane,
  type ControlPlaneMessage,
  isLoopbackHost,
  resolveServeBinding,
  SERVE_INSECURE_ENV,
  SERVE_TOKEN_ENV,
  SERVE_TRUSTED_NETWORKS_ENV,
  ServeConfigError,
  startControlPlane,
  SUPPORTED_MESSAGE_TYPES,
  tokenlessRefusal,
} from "../src/runtime/controlPlane";
import { parseTrustedNetworks } from "../src/runtime/trustedNetworks";
import { serveLoop, type ServeOptions, startAccountControlPlane } from "../src/runtime/serve";
import {
  accountCredentialHealth,
  farmAccounts,
  removeAccount,
  removedAt,
  signInAccount,
} from "../src/accountRegistry";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { createAccountsConfigStore, type AccountsConfigStoreOptions } from "../src/settingsStore";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { TWITCH_ANDROID_CLIENT_ID } from "../src/twitch";
import { CLI_VERSION } from "../src/version";
import {
  accountsOn,
  fakeSupervisor,
  idleTransport,
  loopStorage,
  memoryRuntimeStorage,
  noCredentials,
} from "./helpers/fakeFarming";
import { combinedSettings, memorySettings, settingsDocument } from "./helpers/settings";

const TOKEN = "serve-token-sentinel-0123456789";
const TWITCH_SECRET = "twitch-secret-sentinel-abcdef";
const ACCOUNT_SECRET = "account-id-sentinel-987";
// Silent: one test fails the controller on purpose.
const quiet = { ...createLogger("error"), log: () => {}, error: () => {} };

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: unknown;
}

// node:http rather than fetch, so tests control Host and Origin exactly.
function send(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<Reply> {
  return new Promise((resolveReply, rejectReply) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/v1/health",
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          bodies.push(text);
          resolveReply({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", rejectReply);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

// The account a message is for: the one of the platform it names, else twitch.
function accountOf(message: unknown): string {
  const { platform, settingsPatch } = (message ?? {}) as {
    platform?: unknown;
    settingsPatch?: { platform?: object } | null;
  };
  return platform === "kick" || "kick" in (settingsPatch?.platform ?? {}) ? "kick" : "twitch";
}

function postMessage(
  port: number,
  message: unknown,
  headers: Record<string, string> = {},
  id = accountOf(message),
) {
  return send(port, {
    method: "POST",
    path: `/v1/accounts/${id}/messages`,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(message),
  });
}

function errorCode(reply: Reply): string | undefined {
  return (reply.json as { error?: { code?: string } } | undefined)?.error?.code;
}

function snapshot() {
  const state = structuredClone(DEFAULT_STATE);
  state.authHealth.twitch = {
    status: "healthy",
    checkedAt: "2026-11-03T00:00:00.000Z",
    accountId: ACCOUNT_SECRET,
    message: { key: "authHealthy" },
  };
  return { settings: toEngineSettings(DEFAULT_CLI_SETTINGS) as EngineSettings, state };
}

// Every response body any test received, checked for planted secrets at the end.
const bodies: string[] = [];
const planes: ControlPlane[] = [];
let tempDir: string | undefined;

afterEach(async () => {
  await Promise.all(planes.splice(0).map((plane) => plane.close()));
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

async function start(
  options: {
    token?: string;
    host?: string;
    trusted?: string;
    insecure?: true;
    settingsWritable?: boolean;
    activityHistory?: ActivityHistoryRepository;
    accounts?: Parameters<typeof fakeSupervisor>[1];
  } = {},
) {
  const handleMessage = vi.fn(async (message: ControlPlaneMessage) =>
    message.type === "getSnapshot" ? snapshot() : undefined,
  );
  const { activityHistory } = options;
  const supervisor = fakeSupervisor(
    handleMessage,
    options.accounts ?? ["twitch", "kick"].map((id) => ({ id, activityHistory })),
  );
  const plane = await startAccountControlPlane(supervisor, {
    binding: {
      host: options.host ?? "127.0.0.1",
      port: 0,
      ...(options.token ? { token: options.token } : {}),
      ...(options.trusted ? { trustedNetworks: parseTrustedNetworks(options.trusted) } : {}),
      ...(options.insecure ? { insecure: true } : {}),
    },
    logger: quiet,
    settingsWritable: options.settingsWritable ?? false,
    loadSettings: async () => toEngineSettings(DEFAULT_CLI_SETTINGS),
    describeCredentials: ({ id }) =>
      accountCredentialHealth("/nonexistent-lurkloot-auth", id, {
        SA_TWITCH_AUTH_TOKEN: TWITCH_SECRET,
      }),
  });
  planes.push(plane as ControlPlane);
  return { port: (plane as ControlPlane).port, handleMessage };
}

describe("serve binding", () => {
  it("binds loopback by default with no token", () => {
    expect(resolveServeBinding({ env: {} })).toEqual({ host: "127.0.0.1", port: 8420 });
  });

  it.each(["0.0.0.0", "::", "192.168.1.10", "example.com"])(
    "refuses to bind %s without a token",
    (host) => {
      expect(() => resolveServeBinding({ host, env: {} })).toThrow(ServeConfigError);
      expect(() => resolveServeBinding({ host, env: { [SERVE_TOKEN_ENV]: "   " } })).toThrow(
        /without an access token/,
      );
    },
  );

  it("binds a non-loopback host once a token is configured", () => {
    expect(
      resolveServeBinding({ host: "0.0.0.0", port: 9000, env: { [SERVE_TOKEN_ENV]: TOKEN } }),
    ).toEqual({ host: "0.0.0.0", port: 9000, token: TOKEN });
  });

  it("keeps a configured token on a loopback bind", () => {
    // How a launcher locks its own serve to its window (#1023).
    expect(resolveServeBinding({ port: 0, env: { [SERVE_TOKEN_ENV]: TOKEN } })).toEqual({
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
    });
  });

  it("refuses a short token and an invalid port", () => {
    expect(() => resolveServeBinding({ env: { [SERVE_TOKEN_ENV]: "short" } })).toThrow(
      /at least 16/,
    );
    expect(() => resolveServeBinding({ port: 70000, env: {} })).toThrow(/--port/);
  });

  it("binds a non-loopback host with trusted networks and no token", () => {
    const binding = resolveServeBinding({
      host: "0.0.0.0",
      env: { [SERVE_TRUSTED_NETWORKS_ENV]: "192.168.1.0/24, fd00::/8" },
    });
    expect(binding.token).toBeUndefined();
    expect(binding.trustedNetworks?.ranges).toEqual(["192.168.1.0/24", "fd00::/8"]);
  });

  it("treats an empty list of trusted networks as none", () => {
    const env = { [SERVE_TRUSTED_NETWORKS_ENV]: " , " };
    expect(resolveServeBinding({ env })).toEqual({ host: "127.0.0.1", port: 8420 });
    expect(() => resolveServeBinding({ host: "0.0.0.0", env })).toThrow(/without an access token/);
  });

  it.each([
    "nas.local",
    "192.168.1.0/33",
    "192.168.1.0/",
    "192.168.1.0/24/8",
    "192.168.1",
    "fe80::1%eth0",
    "0.0.0.0/0",
    "::/0",
    "::ffff:192.168.1.0/120",
    "0:0:0:0:0:FFFF:c0a8:0101",
    "192.168.1.0/24,oops",
  ])("refuses to start with trusted networks %s, even with a token", (value) => {
    const env = { [SERVE_TOKEN_ENV]: TOKEN, [SERVE_TRUSTED_NETWORKS_ENV]: value };
    expect(() => resolveServeBinding({ env })).toThrow(ServeConfigError);
    expect(() => resolveServeBinding({ env })).toThrow(SERVE_TRUSTED_NETWORKS_ENV);
  });

  it("binds a non-loopback host with the insecure switch, over a token", () => {
    const networks = { [SERVE_TRUSTED_NETWORKS_ENV]: "10.0.0.0/8" };
    for (const env of [{}, { [SERVE_TOKEN_ENV]: TOKEN }, networks])
      for (const value of ["1", "true", " TRUE "])
        expect(
          resolveServeBinding({ host: "0.0.0.0", env: { ...env, [SERVE_INSECURE_ENV]: value } }),
        ).toEqual({ host: "0.0.0.0", port: 8420, insecure: true });
  });

  it("leaves the check on for an off value, and refuses any other", () => {
    for (const value of ["", "0", "false"])
      expect(() =>
        resolveServeBinding({ host: "0.0.0.0", env: { [SERVE_INSECURE_ENV]: value } }),
      ).toThrow(/without an access token/);
    expect(() => resolveServeBinding({ env: { [SERVE_INSECURE_ENV]: "yes please" } })).toThrow(
      SERVE_INSECURE_ENV,
    );
  });

  it("recognises loopback names only", () => {
    for (const host of ["localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]", "::ffff:127.0.0.1"])
      expect(isLoopbackHost(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "10.0.0.1", "localhost.evil.com", "127.0.0.1.nip.io", ""])
      expect(isLoopbackHost(host)).toBe(false);
  });
});

describe("control plane message allow-list", () => {
  it("lists only messages the CLI host supports", () => {
    expect([...SUPPORTED_MESSAGE_TYPES].sort()).toEqual(
      [
        "clearActivity",
        "getActivity",
        "getActivitySessions",
        "claimReward",
        "dismissCriticalFailure",
        "removeCompletedCampaigns",
        "exportDiagnostics",
        "setTwitchExtensionEnabled",
        "getSnapshot",
        "markRewardCodeRedeemed",
        "revealRewardCode",
        "saveSettings",
        "searchCategories",
        "selectRewardLane",
        "setAutomation",
        "setPlatformEnabled",
        "switchChannel",
        "testNotificationChannel",
        "tickNow",
        "updateIdleWatchlist",
      ].sort(),
    );
  });

  const accepted: RuntimeMessage[] = [
    { type: "setTwitchExtensionEnabled", provider: "fortnite", enabled: true },
    { type: "getSnapshot" },
    { type: "tickNow" },
    { type: "setPlatformEnabled", platform: "twitch", enabled: false },
    { type: "setAutomation", platform: "kick", enabled: true },
    { type: "saveSettings", settingsPatch: { autoClaim: false } },
    { type: "updateIdleWatchlist", platform: "kick", channel: "someone", action: "add" },
    { type: "claimReward", platform: "twitch", campaignId: "c", rewardId: "r" },
    { type: "selectRewardLane", platform: "twitch", campaignId: "c", track: "t", lane: "l" },
    { type: "switchChannel", platform: "twitch", channel: "someone" },
    {
      type: "revealRewardCode",
      platform: "twitch",
      accountId: "a",
      campaignId: "c",
      rewardId: "r",
    },
    {
      type: "markRewardCodeRedeemed",
      platform: "twitch",
      accountId: "a",
      campaignId: "c",
      rewardId: "r",
      redeemed: true,
    },
    { type: "searchCategories", platform: "twitch", query: "valorant" },
    { type: "dismissCriticalFailure", platform: "kick" },
    { type: "removeCompletedCampaigns", platform: "twitch", campaignIds: ["c"] },
  ];

  it.each(accepted)("forwards $type to the controller", async (message) => {
    const { port, handleMessage } = await start({ settingsWritable: true });
    const reply = await postMessage(port, message);
    expect(reply.status).toBe(200);
    expect(handleMessage).toHaveBeenCalledWith(message);
    expect(reply.json).toEqual({
      result: message.type === "getSnapshot" ? expect.any(Object) : null,
    });
  });

  it("answers exportDiagnostics in the host using the controller snapshot", async () => {
    const { port, handleMessage } = await start();
    const reply = await postMessage(port, { type: "exportDiagnostics", platform: "twitch" });
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({
      result: { events: [], report: expect.stringContaining("Lurkloot diagnostics log") },
    });
    // The shown account's snapshot, and the other account's for its names.
    expect(handleMessage.mock.calls).toEqual([
      [{ type: "getSnapshot" }],
      [{ type: "getSnapshot" }],
    ]);
  });

  it.each([
    "saveSettings",
    "updateIdleWatchlist",
    "setPlatformEnabled",
    "setAutomation",
    "setTwitchExtensionEnabled",
  ] as const)("refuses %s while settings are read-only", async (type) => {
    const { port, handleMessage } = await start();
    const message = accepted.find((candidate) => candidate.type === type);
    const reply = await postMessage(port, message);
    expect(reply.status).toBe(409);
    expect(errorCode(reply)).toBe("settings_read_only");
    expect(handleMessage).not.toHaveBeenCalled();
  });

  const refused: RuntimeMessage[] = [
    { type: "getTabId" },
    { type: "exportCliCredentials" },
    { type: "getPlaybackControl", platform: "twitch" },
    {
      type: "playbackTelemetry",
      platform: "twitch",
      telemetry: {} as never,
    },
    { type: "resumeAfterManualClose", platform: "twitch" },
    { type: "resetExtension" },
  ];

  it.each(refused)("refuses $type with a typed 422", async (message) => {
    const { port, handleMessage } = await start();
    const reply = await postMessage(port, message);
    expect(reply.status).toBe(422);
    expect(errorCode(reply)).toBe("unsupported_message");
    expect(handleMessage).not.toHaveBeenCalled();
  });

  function memoryHistory(): ActivityHistoryRepository & {
    load: ReturnType<typeof vi.fn>;
    loadSessions: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
  } {
    return {
      load: vi.fn(async () => ({ events: [], nextCursor: "next" })),
      loadSessions: vi.fn(async () => []),
      clear: vi.fn(async () => undefined),
    };
  }

  it("answers the activity messages from the history, not the controller", async () => {
    const activityHistory = memoryHistory();
    const { port, handleMessage } = await start({ activityHistory });

    const page = await postMessage(port, {
      type: "getActivity",
      category: "activity",
      platform: "twitch",
      limit: 80,
    });
    expect(page.status).toBe(200);
    expect(page.json).toEqual({ result: { events: [], nextCursor: "next" } });
    expect(activityHistory.load).toHaveBeenCalledWith({
      category: "activity",
      platform: "twitch",
      limit: 80,
    });

    const sessions = await postMessage(port, { type: "getActivitySessions", platform: "kick" });
    expect(sessions.json).toEqual({ result: { sessions: [] } });
    expect(activityHistory.loadSessions).toHaveBeenCalledWith("kick");

    const cleared = await postMessage(port, { type: "clearActivity" });
    expect(cleared.json).toEqual({ result: null });
    expect(activityHistory.clear).toHaveBeenCalledOnce();

    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("refuses malformed activity messages before the history", async () => {
    const activityHistory = memoryHistory();
    const { port } = await start({ activityHistory });
    for (const message of [
      { type: "getActivity" },
      { type: "getActivity", category: "everything" },
      { type: "getActivity", category: "activity", platform: "youtube" },
      { type: "getActivity", category: "activity", limit: "80" },
      { type: "getActivity", category: "activity", cursor: 7 },
      { type: "getActivity", category: "activity", query: ["x"] },
      { type: "getActivitySessions" },
      { type: "getActivitySessions", platform: "youtube" },
    ]) {
      const reply = await postMessage(port, message);
      expect([JSON.stringify(message), reply.status, errorCode(reply)]).toEqual([
        JSON.stringify(message),
        400,
        "invalid_message",
      ]);
    }
    expect(activityHistory.load).not.toHaveBeenCalled();
    expect(activityHistory.loadSessions).not.toHaveBeenCalled();
  });

  it("answers a cursor the history did not issue with a 400", async () => {
    const activityHistory = memoryHistory();
    activityHistory.load.mockRejectedValueOnce(new InvalidActivityCursorError());
    const { port } = await start({ activityHistory });
    const reply = await postMessage(port, {
      type: "getActivity",
      category: "activity",
      cursor: "forged",
    });
    expect(reply.status).toBe(400);
    expect(errorCode(reply)).toBe("invalid_message");
  });

  it("refuses unknown and prototype-named types", async () => {
    const { port, handleMessage } = await start();
    for (const type of ["somethingNew", "__proto__", "constructor", "toString"]) {
      const reply = await postMessage(port, { type });
      expect(reply.status).toBe(422);
      expect(errorCode(reply)).toBe("unsupported_message");
    }
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("refuses malformed bodies before the controller", async () => {
    const { port, handleMessage } = await start();
    const cases: Array<[string, number, string]> = [
      ["{not json", 400, "invalid_json"],
      ["[]", 400, "invalid_message"],
      ['{"kind":"getSnapshot"}', 400, "invalid_message"],
      ['{"type":"tickNow","x":1', 400, "invalid_json"],
      ['{"type":"setPlatformEnabled","platform":"youtube","enabled":true}', 400, "invalid_message"],
      ['{"type":"claimReward","campaignId":"c","rewardId":"r"}', 400, "invalid_message"],
      // Fields the controller reads before the settings store sees the change.
      ['{"type":"saveSettings"}', 400, "invalid_message"],
      ['{"type":"saveSettings","settingsPatch":null}', 400, "invalid_message"],
      ['{"type":"saveSettings","settingsPatch":[]}', 400, "invalid_message"],
      ...["null", "true", "7", '"twitch"', '{"0":"twitch"}', '["youtube"]', "[null]"].map(
        (platforms): [string, number, string] => [
          `{"type":"saveSettings","settingsPatch":{},"tickAfterSavePlatforms":${platforms}}`,
          400,
          "invalid_message",
        ],
      ),
      ['{"type":"setPlatformEnabled","platform":"kick","enabled":"yes"}', 400, "invalid_message"],
      ['{"type":"setAutomation","platform":"kick"}', 400, "invalid_message"],
      ['{"type":"removeCompletedCampaigns","platform":"kick"}', 400, "invalid_message"],
      [
        '{"type":"revealRewardCode","platform":"twitch","accountId":"a","rewardId":"r"}',
        400,
        "invalid_message",
      ],
      // Whose list was shown is required.
      [
        '{"type":"revealRewardCode","platform":"twitch","campaignId":"c","rewardId":"r"}',
        400,
        "invalid_message",
      ],
      [
        '{"type":"markRewardCodeRedeemed","platform":"twitch","campaignId":"c","rewardId":"r","redeemed":true}',
        400,
        "invalid_message",
      ],
      [
        '{"type":"markRewardCodeRedeemed","platform":"twitch","accountId":"a","campaignId":"c","rewardId":"r"}',
        400,
        "invalid_message",
      ],
      [
        '{"type":"removeCompletedCampaigns","platform":"kick","campaignIds":[7]}',
        400,
        "invalid_message",
      ],
      [
        '{"type":"removeCompletedCampaigns","platform":"kick","campaignIds":["c"],"owners":{"c":7}}',
        400,
        "invalid_message",
      ],
      [
        '{"type":"removeCompletedCampaigns","platform":"kick","campaignIds":["c"],"owners":["a"]}',
        400,
        "invalid_message",
      ],
      // A notification channel the CLI does not know, or none.
      ['{"type":"testNotificationChannel"}', 400, "invalid_message"],
      ['{"type":"testNotificationChannel","channel":"slack"}', 400, "invalid_message"],
      ['{"type":"testNotificationChannel","channel":"__proto__"}', 400, "invalid_message"],
      [
        '{"type":"updateIdleWatchlist","platform":"kick","channel":7,"action":"add"}',
        400,
        "invalid_message",
      ],
      [
        '{"type":"updateIdleWatchlist","platform":"kick","channel":"a","action":"toggle"}',
        400,
        "invalid_message",
      ],
    ];
    for (const [body, status, code] of cases) {
      const reply = await send(port, {
        method: "POST",
        path: "/v1/accounts/twitch/messages",
        headers: { "content-type": "application/json" },
        body,
      });
      expect([reply.status, errorCode(reply)]).toEqual([status, code]);
    }
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("requires a JSON content type, so a cross-site simple POST never runs", async () => {
    const { port, handleMessage } = await start();
    const reply = await send(port, {
      method: "POST",
      path: "/v1/accounts/twitch/messages",
      headers: { "content-type": "text/plain" },
      body: '{"type":"tickNow"}',
    });
    expect(reply.status).toBe(415);
    expect(errorCode(reply)).toBe("unsupported_media_type");
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("limits the request body size", async () => {
    const { port, handleMessage } = await start();
    const reply = await postMessage(port, {
      type: "saveSettings",
      settingsPatch: { padding: "x".repeat(70 * 1024) },
    });
    expect(reply.status).toBe(413);
    expect(errorCode(reply)).toBe("payload_too_large");
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("answers a controller failure with a generic 500", async () => {
    const { port, handleMessage } = await start();
    handleMessage.mockRejectedValueOnce(new Error(`boom ${TWITCH_SECRET}`));
    const reply = await postMessage(port, { type: "tickNow" });
    expect(reply.status).toBe(500);
    expect(reply.json).toEqual({
      error: { code: "internal_error", message: "The request failed" },
    });
  });

  it("routes only known endpoints and methods", async () => {
    const { port } = await start();
    expect((await send(port, { path: "/v1/nope" })).status).toBe(404);
    const wrongMethod = await send(port, { path: "/v1/accounts/twitch/messages" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.allow).toBe("POST");
    expect((await send(port, { method: "POST", path: "/v1/health" })).status).toBe(405);
  });
});

describe("control plane access", () => {
  it("rejects a foreign Host header on a loopback bind (DNS rebinding)", async () => {
    const { port } = await start();
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1.nip.io"]) {
      const reply = await send(port, { headers: { host } });
      expect(reply.status).toBe(403);
      expect(errorCode(reply)).toBe("forbidden_host");
    }
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, "localhost"])
      expect((await send(port, { headers: { host } })).status).toBe(200);
  });

  it("rejects a cross-origin Origin and accepts a same-origin one", async () => {
    const { port, handleMessage } = await start();
    const foreign = await postMessage(
      port,
      { type: "tickNow" },
      { origin: "https://evil.example" },
    );
    expect(foreign.status).toBe(403);
    expect(errorCode(foreign)).toBe("forbidden_origin");
    const opaque = await postMessage(port, { type: "tickNow" }, { origin: "null" });
    expect(opaque.status).toBe(403);
    expect(handleMessage).not.toHaveBeenCalled();
    const same = await postMessage(
      port,
      { type: "tickNow" },
      { origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` },
    );
    expect(same.status).toBe(200);
  });

  it("requires the bearer token on every endpoint once one is configured", async () => {
    const { port, handleMessage } = await start({ token: TOKEN });
    for (const path of ["/v1/health", "/v1/accounts"]) {
      const missing = await send(port, { path });
      expect(missing.status).toBe(401);
      expect(errorCode(missing)).toBe("unauthorized");
      expect(missing.headers["www-authenticate"]).toBe("Bearer");
      for (const authorization of [
        `Bearer ${TOKEN}x`,
        `Bearer ${TOKEN.slice(0, -1)}`,
        `Basic ${TOKEN}`,
        TOKEN,
        "Bearer",
      ]) {
        expect((await send(port, { path, headers: { authorization } })).status).toBe(401);
      }
      expect(
        (await send(port, { path, headers: { authorization: `Bearer ${TOKEN}` } })).status,
      ).toBe(200);
    }
    expect((await postMessage(port, { type: "tickNow" })).status).toBe(401);
    expect(handleMessage).not.toHaveBeenCalledWith({ type: "tickNow" });
    const authorized = await postMessage(
      port,
      { type: "tickNow" },
      { authorization: `bearer ${TOKEN}` },
    );
    expect(authorized.status).toBe(200);
  });

  it("refuses connections once closed", async () => {
    const plane = await startControlPlane({ host: "127.0.0.1", port: 0, logger: quiet });
    await plane.close();
    await expect(send(plane.port)).rejects.toThrow();
  });
});

describe("trusted networks", () => {
  const networks = parseTrustedNetworks("192.168.1.0/24 10.0.0.5 fd00::/8 fe80::/10");
  const refusal = (remoteAddress: string | undefined, headers: Record<string, string> = {}) =>
    tokenlessRefusal(
      { remoteAddress, headers: { host: "192.168.1.10:8420", ...headers } },
      networks.includes,
    )?.code;

  it("matches the peer's address", () => {
    for (const address of [
      "192.168.1.1",
      "192.168.1.255",
      "::ffff:192.168.1.20",
      "10.0.0.5",
      "fd12::1",
      "fe80::1%eth0",
    ])
      expect(refusal(address), address).toBeUndefined();
    for (const address of [
      "192.168.2.1",
      "10.0.0.6",
      "::ffff:8.8.8.8",
      "2001:db8::1",
      "",
      undefined,
    ])
      expect(refusal(address), address).toBe("forbidden_client");
  });

  it("reads a range written with host bits, and keeps the families apart", () => {
    expect(parseTrustedNetworks("192.168.1.50/24").includes("192.168.1.7")).toBe(true);
    expect(parseTrustedNetworks("::/1").includes("8.8.8.8")).toBe(false);
    expect(parseTrustedNetworks("::/1").includes("::ffff:8.8.8.8")).toBe(false);
  });

  it.each([
    "forwarded",
    "via",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "cf-connecting-ip",
    "true-client-ip",
  ])("does not trust a proxied request (%s)", (header) => {
    expect(refusal("192.168.1.1", { [header]: "192.168.1.20" })).toBe("forbidden_client");
  });

  it("trusts only a Host no page can rebind", () => {
    for (const host of ["192.168.1.10", "[fd00::1]:8420", "localhost:8420"])
      expect(refusal("192.168.1.1", { host }), host).toBeUndefined();
    for (const host of ["evil.example:8420", "nas.local", "192.168.1.10.nip.io", ""])
      expect(refusal("192.168.1.1", { host }), host).toBe("forbidden_host");
  });

  it("lets a trusted device in without the token, and others in with it", async () => {
    const trusted = await start({ host: "0.0.0.0", token: TOKEN, trusted: "127.0.0.0/8" });
    expect((await postMessage(trusted.port, { type: "tickNow" })).status).toBe(200);
    const host = "nas.local";
    const named = await send(trusted.port, { headers: { host } });
    expect(named.status).toBe(401);
    expect(
      (await send(trusted.port, { headers: { host, authorization: `Bearer ${TOKEN}` } })).status,
    ).toBe(200);

    const other = await start({ host: "0.0.0.0", token: TOKEN, trusted: "10.0.0.0/8" });
    expect((await postMessage(other.port, { type: "tickNow" })).status).toBe(401);
    expect(other.handleMessage).not.toHaveBeenCalled();
  });

  it("answers 403, not a token prompt, when there is no token", async () => {
    const { port, handleMessage } = await start({ host: "0.0.0.0", trusted: "10.0.0.0/8" });
    // This machine, as on a loopback bind.
    expect((await send(port)).status).toBe(200);
    const rebound = await postMessage(
      port,
      { type: "tickNow" },
      { host: "evil.example", origin: "http://evil.example" },
    );
    expect(rebound.status).toBe(403);
    expect(errorCode(rebound)).toBe("forbidden_host");
    const proxied = await postMessage(port, { type: "tickNow" }, { "x-forwarded-for": "10.0.0.1" });
    expect(proxied.status).toBe(403);
    expect(errorCode(proxied)).toBe("forbidden_client");
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("still refuses a cross-origin request from a trusted device", async () => {
    const { port } = await start({ host: "0.0.0.0", trusted: "127.0.0.0/8" });
    const reply = await postMessage(port, { type: "tickNow" }, { origin: "https://evil.example" });
    expect(errorCode(reply)).toBe("forbidden_origin");
  });

  it("takes nothing away from a loopback bind with no token", async () => {
    const { port } = await start({ trusted: "10.0.0.0/8" });
    expect((await send(port, { headers: { "x-forwarded-for": "10.0.0.1" } })).status).toBe(200);
  });
});

describe("insecure switch", () => {
  it("lets anyone in, by name or through a proxy, but no other site's page", async () => {
    const { port } = await start({ host: "0.0.0.0", insecure: true });
    const host = "nas.local";
    const headers = { host, origin: "http://nas.local", "x-forwarded-for": "8.8.8.8" };
    expect((await postMessage(port, { type: "tickNow" }, headers)).status).toBe(200);
    const foreign = await postMessage(
      port,
      { type: "tickNow" },
      { host, origin: "https://evil.example" },
    );
    expect(errorCode(foreign)).toBe("forbidden_origin");
  });

  it("keeps the Host check of a loopback bind", async () => {
    const { port } = await start({ insecure: true });
    expect(errorCode(await send(port, { headers: { host: "evil.example" } }))).toBe(
      "forbidden_host",
    );
  });
});

describe("the list of accounts", () => {
  it("reports version, accounts and masked auth health", async () => {
    const { port } = await start({
      accounts: [
        { id: "twitch", login: "owl", userId: ACCOUNT_SECRET, signedInAt: "2026-11-02" },
        { id: "kick" },
      ],
    });
    const reply = await send(port, { path: "/v1/accounts" });
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({
      version: CLI_VERSION,
      accounts: [
        {
          id: "twitch",
          platform: "twitch",
          login: "owl",
          enabled: true,
          running: true,
          auth: {
            status: "healthy",
            checkedAt: "2026-11-03T00:00:00.000Z",
            credential: { present: true, source: "environment", status: "checking" },
          },
          farming: { session: { status: "idle" } },
          deviceLogin: null,
        },
        {
          id: "kick",
          platform: "kick",
          enabled: true,
          running: true,
          auth: {
            status: "checking",
            credential: { present: false, source: "none", status: "missing_credentials" },
          },
          farming: { session: { status: "idle" } },
          deviceLogin: null,
        },
      ],
      notificationChannels: {
        discord: { environmentFields: [] },
        ntfy: { environmentFields: [] },
        telegram: { environmentFields: [] },
        webhook: { environmentFields: [] },
      },
      deviceLogins: { twitch: null, kick: null },
    });
    // It picks safe fields only, never the platform's user id.
    expect(reply.text).not.toContain(ACCOUNT_SECRET);
    expect(CLI_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("what each account is doing", () => {
  type Snapshot = ReturnType<typeof snapshot>;
  const channel: ChannelCandidate = {
    platform: "twitch",
    username: "rivalspilot",
    displayName: "RivalsPilot",
    url: "https://www.twitch.tv/rivalspilot",
  };
  const campaign = { id: "c1", platform: "twitch", name: "Summer Drops", rewards: [] };
  const farmingOf = async (change: (state: Snapshot["state"], answer: Snapshot) => void) => {
    const { port } = await start({
      accounts: [
        {
          id: "twitch",
          handleMessage: async () => {
            const answer = snapshot();
            change(answer.state, answer);
            return answer;
          },
        },
      ],
    });
    const reply = await send(port, { path: "/v1/accounts" });
    expect(reply.status).toBe(200);
    return { farming: (reply.json as AccountsAnswer).accounts[0]!.farming, text: reply.text };
  };
  const watch = (state: Snapshot["state"], session: object) => {
    state.campaigns.twitch = [campaign as never];
    Object.assign(state.sessions.twitch, { status: "watching", channel, ...session });
  };

  it.each<[string, (state: Snapshot["state"], answer: Snapshot) => void, AccountFarmingView]>([
    [
      "the session's status and reason",
      (state) => {
        Object.assign(state.sessions.twitch, { status: "paused", reasonCode: "scheduled_pause" });
      },
      { session: { status: "paused", reasonCode: "scheduled_pause" } },
    ],
    [
      "a pause from closing the watch tab",
      (state) => {
        state.manualClosePause = { twitch: { pausedAt: "2026-11-03T00:00:00.000Z" } as never };
      },
      { session: { status: "idle" }, manualClosePaused: true },
    ],
    [
      "a critical failure",
      (state) => {
        state.criticalHealth = { twitch: { ...DEFAULT_CRITICAL_HEALTH, status: "flagged" } };
      },
      { session: { status: "idle" }, failing: true },
    ],
    [
      "no critical failure found before the user turned the check off",
      (state, answer) => {
        state.criticalHealth = { twitch: { ...DEFAULT_CRITICAL_HEALTH, status: "flagged" } };
        answer.settings = { ...answer.settings, criticalFailurePromptEnabled: false };
      },
      { session: { status: "idle" } },
    ],
    [
      "critical health that is fine",
      (state) => {
        state.criticalHealth = { twitch: DEFAULT_CRITICAL_HEALTH };
      },
      { session: { status: "idle" } },
    ],
    [
      "the campaign it watches for",
      (state) => watch(state, { campaignId: "c1", reasonCode: "eligible_campaign" }),
      {
        session: { status: "watching", reasonCode: "eligible_campaign" },
        watching: { channel: "RivalsPilot", title: "Summer Drops" },
      },
    ],
    [
      "the Twitch Extension it watches for",
      (state) => watch(state, { supplementalWatch: { id: "nopixel", tablessOnly: true } }),
      {
        session: { status: "watching" },
        watching: { channel: "RivalsPilot", title: "nopixel" },
      },
    ],
    [
      "a channel of the watchlist, by username when it has no other name",
      (state) => watch(state, { channel: { ...channel, displayName: undefined } }),
      { session: { status: "watching" }, watching: { channel: "rivalspilot" } },
    ],
    [
      "no channel once it is not watched any more",
      (state) => watch(state, { status: "error", campaignId: "c1" }),
      { session: { status: "error" } },
    ],
    [
      "nothing of the other platform",
      (state) => {
        Object.assign(state.sessions.kick, { status: "watching", channel });
        state.manualClosePause = { kick: { pausedAt: "2026-11-03T00:00:00.000Z" } as never };
        state.criticalHealth = { kick: { ...DEFAULT_CRITICAL_HEALTH, status: "flagged" } };
      },
      { session: { status: "idle" } },
    ],
  ])("says %s", async (_name, change, expected) => {
    expect((await farmingOf(change)).farming).toEqual(expected);
  });

  it("reports only the current reward’s public progress", async () => {
    const { farming, text } = await farmingOf((state) => {
      watch(state, { campaignId: "c1", rewardId: "r2" });
      state.campaigns.twitch[0] = {
        ...state.campaigns.twitch[0]!,
        rewards: ["r1", "r2"].map((id) => ({
          id,
          name: "Reward " + id,
          watchedMinutes: 21,
          requiredMinutes: 60,
          status: "in_progress",
          claimId: ACCOUNT_SECRET,
        })),
      };
    });
    expect(farming?.watching?.reward).toEqual({
      name: "Reward r2",
      watchedMinutes: 21,
      requiredMinutes: 60,
    });
    expect(text).not.toContain(ACCOUNT_SECRET);
  });

  it("says nothing else of the state", async () => {
    const { farming, text } = await farmingOf((state) => {
      watch(state, {
        campaignId: "c1",
        rewardId: ACCOUNT_SECRET,
        message: `oauth ${TWITCH_SECRET}`,
        channel: { ...channel, broadcastId: ACCOUNT_SECRET, title: TWITCH_SECRET },
      });
      state.authHealth.twitch.message = TWITCH_SECRET as never;
      state.criticalHealth = {
        twitch: {
          ...DEFAULT_CRITICAL_HEALTH,
          status: "flagged",
          records: [{ at: "2026-11-03", platform: "twitch", kind: "auth", detail: TWITCH_SECRET }],
        },
      };
    });
    expect(farming).toEqual({
      session: { status: "watching" },
      failing: true,
      watching: { channel: "RivalsPilot", title: "Summer Drops" },
    });
    expect(text).not.toContain(ACCOUNT_SECRET);
    expect(text).not.toContain(TWITCH_SECRET);
  });

  it("asks each of five accounts for one snapshot", async () => {
    const ids = ["twitch", "twitch-2", "twitch-3", "kick", "kick-2"];
    const { port, handleMessage } = await start({ accounts: ids.map((id) => ({ id })) });
    const { json } = await send(port, { path: "/v1/accounts" });
    expect((json as AccountsAnswer).accounts.map(({ farming }) => farming?.session.status)).toEqual(
      ids.map(() => "idle"),
    );
    expect(handleMessage.mock.calls).toEqual(ids.map(() => [{ type: "getSnapshot" }]));
  });

  // The list's route over a supervisor whose engines a test can change.
  const listOver = (
    supervisor: ReturnType<typeof fakeSupervisor>,
    loadSettings = async () => toEngineSettings(DEFAULT_CLI_SETTINGS),
  ) => {
    const route = accountRoutes({
      supervisor,
      loadSettings,
      describeCredentials: noCredentials,
      deviceLogin: () => null,
      settingsWritable: false,
      serverPreferences: false,
      notificationEnvironmentFields: {},
    }).find(({ method, path }) => method === "GET" && path === "/v1/accounts")!;
    return async () => ((await route.handle(undefined, {})).body as AccountsAnswer).accounts;
  };
  const engineWith = (handleMessage: () => Promise<unknown>) =>
    fakeSupervisor(handleMessage, [{ id: "twitch" }]).accounts()[0]!.engine;
  const silent = () => new Promise<never>(() => {});

  it("waits 2 s in all for accounts that do not answer, and lists them without it", async () => {
    vi.useFakeTimers();
    try {
      const supervisor = fakeSupervisor(
        async () => snapshot(),
        [
          { id: "twitch", handleMessage: silent },
          { id: "twitch-2" },
          { id: "twitch-3", running: false },
          { id: "kick", handleMessage: silent },
        ],
      );
      const done = vi.fn();
      const answer = listOver(supervisor)();
      void answer.then(done);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalled();
      expect(
        (await answer).map(({ id, auth, farming }) => [id, auth.status, farming !== undefined]),
      ).toEqual([
        ["twitch", "unavailable", false],
        ["twitch-2", "healthy", true],
        ["twitch-3", "checking", false],
        ["kick", "unavailable", false],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks an engine that hangs once, however often the list is read", async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let giveUp!: (error: Error) => void;
      const hang = vi.fn<() => Promise<unknown>>(
        () => new Promise((_resolve, reject) => (giveUp = reject)),
      );
      const supervisor = fakeSupervisor(hang, [{ id: "twitch" }]);
      const list = listOver(supervisor);
      const polls = [];
      for (let count = 0; count < 20; count += 1) {
        polls.push(list());
        await vi.advanceTimersByTimeAsync(500);
      }
      // Each waited its own 2 s.
      const late = vi.fn();
      const last = list();
      void last.then(late);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(late).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      for (const [account] of await Promise.all([...polls, last])) {
        expect(account!.auth.status).toBe("unavailable");
        expect(account).not.toHaveProperty("farming");
      }
      expect(hang).toHaveBeenCalledTimes(1);

      // Nobody waits for it by now.
      giveUp(new Error("gone"));
      await vi.advanceTimersByTimeAsync(0);
      hang.mockImplementation(async () => snapshot());
      expect((await list())[0]!.farming).toEqual({ session: { status: "idle" } });
      expect(hang).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("asks the next engine of an account whose last one hangs", async () => {
    vi.useFakeTimers();
    try {
      const supervisor = fakeSupervisor(silent, [{ id: "twitch" }]);
      const list = listOver(supervisor);
      const waiting = list();
      await vi.advanceTimersByTimeAsync(100);
      supervisor.accounts()[0]!.engine = engineWith(async () => snapshot());
      // No timer runs meanwhile.
      const [account] = await list();
      expect(account!.auth.status).toBe("healthy");
      expect(account!.farming).toEqual({ session: { status: "idle" } });
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await waiting)[0]).not.toHaveProperty("farming");
    } finally {
      vi.useRealTimers();
    }
  });

  describe.each([
    ["is replaced", () => engineWith(async () => snapshot())],
    ["is removed", undefined],
  ])("an account that %s while the list is built", (_name, nextEngine) => {
    const change = (supervisor: ReturnType<typeof fakeSupervisor>) => {
      const [entry] = supervisor.accounts().splice(0, 1);
      // A new entry, as the supervisor gives out new ones.
      if (nextEngine) supervisor.accounts().push({ ...entry!, engine: nextEngine() });
    };

    it("has nothing of another engine, before it is asked", async () => {
      const own = vi.fn(async () => snapshot());
      const supervisor = fakeSupervisor(own, [{ id: "twitch", login: "owl" }]);
      const list = listOver(supervisor, async () => {
        change(supervisor);
        return toEngineSettings(DEFAULT_CLI_SETTINGS);
      });
      const [account] = await list();
      expect(account).toMatchObject({ login: "owl", auth: { status: "checking" } });
      expect(account).not.toHaveProperty("farming");
      expect(supervisor.send).not.toHaveBeenCalled();
    });

    it("has nothing of the old one either, once it answers", async () => {
      const supervisor = fakeSupervisor(async () => {
        change(supervisor);
        return snapshot();
      }, [{ id: "twitch", login: "owl" }]);
      const [account] = await listOver(supervisor)();
      expect(account).toMatchObject({ login: "owl", auth: { status: "checking" } });
      expect(account).not.toHaveProperty("farming");
    });
  });
});

describe("accounts of their own", () => {
  const healthy = (userId: string) => async (message: ControlPlaneMessage) => {
    if (message.type !== "getSnapshot") return { from: userId };
    const answer = snapshot();
    answer.state.authHealth.twitch.accountId = userId;
    return answer;
  };

  it("sends a message to the account it addresses only", async () => {
    const first = vi.fn(healthy("first"));
    const second = vi.fn(healthy("second"));
    const { port } = await start({
      accounts: [
        { id: "twitch", handleMessage: first },
        { id: "twitch-2", handleMessage: second },
      ],
    });
    const reply = await postMessage(port, { type: "tickNow" }, {}, "twitch-2");
    expect(reply.json).toEqual({ result: { from: "second" } });
    expect(second).toHaveBeenCalledWith({ type: "tickNow" });
    expect(first).not.toHaveBeenCalled();
  });

  it("answers activity from the addressed account's own history", async () => {
    const history = (id: string): ActivityHistoryRepository => ({
      load: async () => ({ events: [], nextCursor: id }),
      loadSessions: async () => [],
      clear: async () => undefined,
    });
    const { port } = await start({
      accounts: ["twitch", "twitch-2"].map((id) => ({ id, activityHistory: history(id) })),
    });
    const message = { type: "getActivity", category: "activity" };
    for (const id of ["twitch", "twitch-2"])
      expect((await postMessage(port, message, {}, id)).json).toEqual({
        result: { events: [], nextCursor: id },
      });
  });

  it.each(["twitch-9", "sign-in", "default", "..%2f..%2fetc", "%00", "__proto__"])(
    "answers 404 for the unknown id %s",
    async (id) => {
      const { port, handleMessage } = await start();
      const reply = await postMessage(port, { type: "tickNow" }, {}, id);
      expect(reply.status).toBe(404);
      expect(errorCode(reply)).toBe("unknown_account");
      expect(handleMessage).not.toHaveBeenCalled();
    },
  );

  it.each(["%2e%2e", "%zz", ""])("has no route for the id %j", async (id) => {
    const { port, handleMessage } = await start();
    const reply = await postMessage(port, { type: "tickNow" }, {}, id);
    expect(reply.status).toBe(404);
    expect(errorCode(reply)).toBe("not_found");
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", { failed: true }],
    ["still being created", { running: false }],
  ])("answers 503 for every message while the engine is %s", async (_name, engine) => {
    const { port } = await start({
      settingsWritable: true,
      accounts: [{ id: "twitch" }, { id: "kick", ...engine }],
    });
    for (const message of [
      { type: "tickNow" },
      { type: "getSnapshot" },
      { type: "exportDiagnostics", platform: "kick" },
      { type: "getActivity", category: "activity" },
      { type: "clearActivity" },
      { type: "saveSettings", settingsPatch: { autoClaim: false } },
    ]) {
      const reply = await postMessage(port, message, {}, "kick");
      expect([message.type, reply.status, errorCode(reply)]).toEqual([
        message.type,
        503,
        "account_unavailable",
      ]);
    }
    expect((await postMessage(port, { type: "tickNow" }, {}, "twitch")).status).toBe(200);
  });

  it("lists every account when one failed, is being created, or does not answer", async () => {
    const { port } = await start({
      accounts: [
        { id: "twitch", userId: ACCOUNT_SECRET },
        { id: "twitch-2", failed: true, userId: ACCOUNT_SECRET },
        { id: "twitch-3", running: false },
        {
          id: "kick",
          handleMessage: async () => {
            throw new Error(`boom ${TWITCH_SECRET}`);
          },
        },
      ],
    });
    const reply = await send(port, { path: "/v1/accounts" });
    expect(reply.status).toBe(200);
    const { accounts } = reply.json as AccountsAnswer;
    expect(accounts.map(({ farming }) => farming?.session.status)).toEqual([
      "idle",
      undefined,
      undefined,
      undefined,
    ]);
    expect(accounts.map(({ id, running, auth }) => [id, running, auth.status])).toEqual([
      ["twitch", true, "healthy"],
      ["twitch-2", false, "unavailable"],
      ["twitch-3", false, "checking"],
      ["kick", true, "unavailable"],
    ]);
    expect(reply.text).not.toContain(ACCOUNT_SECRET);
  });

  it("refuses a message that names the other platform", async () => {
    const { port, handleMessage } = await start({ settingsWritable: true });
    const messages: Array<[string, RuntimeMessage]> = [
      ["kick", { type: "setPlatformEnabled", platform: "twitch", enabled: false }],
      ["twitch", { type: "claimReward", platform: "kick", campaignId: "c", rewardId: "r" }],
      ["twitch", { type: "exportDiagnostics", platform: "kick" }],
      ["twitch", { type: "getActivity", category: "activity", platform: "kick" }],
      ["twitch", { type: "getActivitySessions", platform: "kick" }],
      ["kick", { type: "setTwitchExtensionEnabled", provider: "nopixel", enabled: true }],
      ["twitch", { type: "clearActivity", platform: "kick" }],
      [
        "twitch",
        {
          type: "saveSettings",
          settingsPatch: { autoClaim: false },
          tickAfterSavePlatforms: ["kick"],
        },
      ],
    ];
    for (const [id, message] of messages) {
      const reply = await postMessage(port, message, {}, id);
      expect([message.type, reply.status, errorCode(reply)]).toEqual([
        message.type,
        400,
        "invalid_message",
      ]);
    }
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("answers the removed session routes with a JSON 404", async () => {
    const { port } = await start();
    const removed: Array<[string, string]> = [
      ["GET", "/v1/session"],
      ["POST", "/v1/session/messages"],
      ["GET", "/v1/session/auth"],
      ["GET", "/v1/session/auth/twitch/browser-login"],
      ["POST", "/v1/session/auth/twitch/browser-login"],
      ["POST", "/v1/session/auth/twitch/device-login"],
      ["GET", "/v1/session/auth/kick/device-login"],
      ["DELETE", "/v1/session/auth/kick/device-login"],
      ["POST", "/v1/session/auth/kick/logout"],
    ];
    for (const [method, path] of removed) {
      const reply = await send(port, { method, path });
      expect([path, reply.status, errorCode(reply)]).toEqual([path, 404, "not_found"]);
    }
  });

  const routes: Array<[string, string]> = [
    ["GET", "/v1/accounts"],
    ["POST", "/v1/accounts/twitch/messages"],
    ["POST", "/v1/accounts/%2e%2e/messages"],
    ["POST", "/v1/accounts/..%2ftwitch/messages"],
    ["POST", "/v1/accounts/twitch/logout"],
    ["GET", "/v1/accounts/sign-in/twitch/browser-login"],
    ["POST", "/v1/accounts/sign-in/twitch/browser-login"],
    ["POST", "/v1/accounts/sign-in/kick/device-login"],
    ["GET", "/v1/accounts/sign-in/kick/device-login"],
    ["DELETE", "/v1/accounts/sign-in/kick/device-login"],
  ];

  it.each(routes)("guards %s %s", async (method, path) => {
    const refusal = async (port: number, headers: Record<string, string> = {}) => {
      const reply = await send(port, {
        method,
        path,
        headers: { "content-type": "application/json", ...headers },
        ...(method === "POST" ? { body: '{"type":"tickNow"}' } : {}),
      });
      return [reply.status, errorCode(reply)];
    };
    const withToken = await start({ token: TOKEN });
    expect(await refusal(withToken.port)).toEqual([401, "unauthorized"]);
    expect(await refusal(withToken.port, { authorization: `Bearer ${TOKEN}x` })).toEqual([
      401,
      "unauthorized",
    ]);
    const open = await start();
    expect(await refusal(open.port, { host: "evil.example" })).toEqual([403, "forbidden_host"]);
    expect(await refusal(open.port, { origin: "https://evil.example" })).toEqual([
      403,
      "forbidden_origin",
    ]);
    const network = await start({ host: "0.0.0.0", trusted: "10.0.0.0/8" });
    expect(await refusal(network.port, { "x-forwarded-for": "10.0.0.1" })).toEqual([
      403,
      "forbidden_client",
    ]);
    for (const { handleMessage } of [withToken, open, network])
      expect(handleMessage).not.toHaveBeenCalled();
  });
});

describe("serveLoop", () => {
  // The version runs from the record of an earlier check, so nothing is asked.
  async function updateOf(options: Pick<ServeOptions, "updateCheck">) {
    const storage = memoryRuntimeStorage();
    await storage.updateCheck.write({ checkedAt: new Date().toISOString(), latest: "2.0.0" });
    const stop = new AbortController();
    let port = 0;
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: "/nonexistent/state.json",
      storage,
      ...accountsOn(idleTransport()),
      logger: quiet,
      stopSignal: stop.signal,
      describeCredentials: noCredentials,
      onListening: (address) => {
        port = address.port;
      },
      ...options,
    });
    try {
      await vi.waitFor(() => expect(port).not.toBe(0));
      return ((await send(port, { path: "/v1/accounts" })).json as AccountsAnswer).update;
    } finally {
      stop.abort("done");
      await running;
    }
  }

  it("tells the app of a newer version, and of none when the check is off", async () => {
    const asked = vi.fn<typeof fetch>();
    expect(await updateOf({ updateCheck: { version: "1.25.0", fetch: asked } })).toEqual({
      version: "2.0.0",
      notesUrl: "https://github.com/jamezrin/lurkloot/releases/tag/v2.0.0",
    });
    expect(await updateOf({ updateCheck: { version: "2.0.0", fetch: asked } })).toBeUndefined();
    expect(await updateOf({})).toBeUndefined();
    expect(asked).not.toHaveBeenCalled();
  });

  it("farms with the shared loop and answers the API until SIGTERM", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "serve-test-"));
    const transport = idleTransport();
    const createAdapter = transport.createAdapter;
    transport.createAdapter = (platform, emit, settings) => {
      emit?.({
        category: "diagnostic",
        level: "debug",
        platform,
        message: `Unexpected value ${TOKEN}`,
      });
      return createAdapter(platform, emit, settings);
    };
    let port = 0;
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0, token: TOKEN },
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: join(tempDir, "state.json"),
      storage: loopStorage(),
      ...accountsOn(transport),
      logger: quiet,
      checkCredentialAvailability: async () => ({ status: "available" }),
      describeCredentials: ({ id }) =>
        accountCredentialHealth(tempDir!, id, { SA_TWITCH_AUTH_TOKEN: TWITCH_SECRET }),
      onListening: (address) => {
        port = address.port;
      },
    });
    try {
      await vi.waitFor(() => expect(port).not.toBe(0));
      const headers = { authorization: `Bearer ${TOKEN}` };
      const session = await send(port, { path: "/v1/accounts", headers });
      expect(session.status).toBe(200);
      expect((session.json as { version: string }).version).toBe(CLI_VERSION);
      const snap = await postMessage(port, { type: "getSnapshot" }, headers);
      expect(snap.status).toBe(200);
      expect((snap.json as { result: { state: unknown } }).result.state).toBeDefined();
      await vi.waitFor(async () => {
        const reply = await send(port, { path: "/v1/accounts", headers });
        expect((reply.json as AccountsAnswer).accounts[0]?.auth.status).toBe("healthy");
      });
      const message = { type: "exportDiagnostics", platform: "twitch" };
      expect((await postMessage(port, message)).status).toBe(401);
      expect((await postMessage(port, { ...message, platform: "other" }, headers)).status).toBe(
        400,
      );
      await vi.waitFor(async () => {
        const reply = await postMessage(port, message, headers);
        expect(reply.status).toBe(200);
        expect(reply.text).not.toContain(TOKEN);
        const { result } = reply.json as { result: { events: unknown[]; report: string } };
        expect(result.events.length).toBeGreaterThan(0);
        expect(result.report).toContain("Lurkloot diagnostics log");
        expect(result.report).toContain("auth status: healthy");
        expect(result.report).toContain("[redacted]");
      });
    } finally {
      process.emit("SIGTERM");
      await running;
    }
    // The server closed before the transport went.
    expect(transport.dispose).toHaveBeenCalledTimes(1);
    await expect(send(port)).rejects.toThrow();
  });

  it("reads and writes settings through an injected settings store", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "serve-test-"));
    const { store } = memorySettings(toEngineSettings(DEFAULT_CLI_SETTINGS));
    const save = vi.spyOn(store, "save");
    let port = 0;
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: join(tempDir, "state.json"),
      storage: loopStorage(),
      settingsStore: store,
      ...accountsOn(idleTransport()),
      logger: quiet,
      describeCredentials: noCredentials,
      onListening: (address) => {
        port = address.port;
      },
    });
    try {
      await vi.waitFor(() => expect(port).not.toBe(0));
      const reply = await postMessage(port, {
        type: "saveSettings",
        settingsPatch: { autoClaim: false },
      });
      expect(reply.status).toBe(200);
      expect(save).toHaveBeenCalledWith(
        { id: "twitch", platform: "twitch" },
        expect.objectContaining({ autoClaim: false }),
      );
      expect(
        (reply.json as { result: { settings: EngineSettings } }).result.settings.autoClaim,
      ).toBe(false);
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("follows the account list: shared settings, a removal and a new sign-in", {
    timeout: 12_000,
  }, async () => {
    tempDir = await mkdtemp(join(tmpdir(), "serve-test-"));
    const authDir = join(tempDir, "auth");
    const configPath = join(tempDir, "config.json");
    writeFileSync(configPath, SERVE_CONFIG, "utf8");
    signInAccount(authDir, "twitch-2", "twitch", { twitch: { authToken: TWITCH_SECRET } });
    const storage = memoryRuntimeStorage();
    let port = 0;
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      configPath,
      settings: loadConfig(configPath).document,
      statePath: join(tempDir, "state.json"),
      storage,
      ...accountsOn(idleTransport()),
      readAccounts: () => farmAccounts(authDir, {}),
      removedAt: (id) => removedAt(authDir, id),
      logger: quiet,
      checkCredentialAvailability: async () => ({ status: "available" }),
      describeCredentials: ({ id }) => accountCredentialHealth(authDir, id, {}),
      auth: {
        authDir,
        identify: async () => undefined,
        env: {},
        fetchImpl: async () =>
          Response.json({ client_id: TWITCH_ANDROID_CLIENT_ID, login: "owl", user_id: "1" }),
      },
      onListening: (address) => {
        port = address.port;
      },
    });
    const list = async () =>
      ((await send(port, { path: "/v1/accounts" })).json as AccountsAnswer).accounts;
    try {
      await vi.waitFor(() => expect(port).not.toBe(0));
      expect((await list()).map(({ id }) => id)).toEqual(["twitch-2", "kick"]);
      // A shared setting changed through one account reaches the others.
      const settingsPatch = { pollIntervalMinutes: 7, platform: { twitch: { enabled: false } } };
      const patch = { type: "saveSettings", settingsPatch };
      expect((await postMessage(port, patch, {}, "twitch-2")).status).toBe(200);
      for (const id of ["twitch-2", "kick"])
        expect((await currentSettings(port, id)).pollIntervalMinutes).toBe(7);
      expect(await list()).toMatchObject([
        { id: "twitch-2", enabled: false },
        { id: "kick", enabled: true },
      ]);

      removeAccount(authDir, "twitch-2");
      const address = `https://www.twitch.tv/#access_token=${TWITCH_SECRET.replaceAll("-", "")}&token_type=bearer`;
      const signedIn = await send(port, {
        method: "POST",
        path: "/v1/accounts/sign-in/twitch/browser-login",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      });
      expect(signedIn.status).toBe(200);
      // The engine opens immediately, but its health check waits for the next start slot.
      await vi.waitFor(
        async () =>
          expect(await list()).toMatchObject([
            { id: "twitch-3", login: "owl", running: true, auth: { status: "healthy" } },
            { id: "kick" },
          ]),
        { timeout: 9_000 },
      );
      // It has no entry in the file, so it farms with the defaults.
      expect(loadConfig(configPath).document.accounts).not.toHaveProperty("twitch-3");
      expect((await list())[0]).toMatchObject({ enabled: true });
      const { platform } = await currentSettings(port, "twitch-3");
      expect(platform.twitch).toEqual(toEngineSettings(DEFAULT_CLI_SETTINGS).platform.twitch);
      await vi.waitFor(async () => expect(await storage.accountIds()).not.toContain("twitch-2"));
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("has the stand-in's engine farm in full for the first account", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "serve-test-"));
    const authDir = join(tempDir, "auth");
    const configPath = join(tempDir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ accounts: { twitch: { enabled: true, watchlistChannels: ["alpha"] } } }),
      "utf8",
    );
    const transport = idleTransport();
    const observing = vi.fn(async () => undefined);
    const observer = vi.fn(() => ({
      platform: "twitch" as const,
      targetKey: undefined,
      start: observing,
      drainEvents: () => [],
      stop: async () => undefined,
    }));
    Object.assign(transport.adapters.twitch, {
      checkChannel: async (candidate: ChannelCandidate) => ({
        live: true,
        categoryMatches: true,
        candidate,
      }),
      createDiscoverySignalController: observer,
    });
    let port = 0;
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      configPath,
      settings: loadConfig(configPath).document,
      statePath: join(tempDir, "state.json"),
      storage: memoryRuntimeStorage(),
      ...accountsOn(transport),
      readAccounts: () => farmAccounts(authDir, {}),
      removedAt: (id) => removedAt(authDir, id),
      logger: quiet,
      checkCredentialAvailability: async () => ({ status: "available" }),
      describeCredentials: ({ id }) => accountCredentialHealth(authDir, id, {}),
      auth: {
        authDir,
        identify: async () => undefined,
        env: {},
        fetchImpl: async () =>
          Response.json({ client_id: TWITCH_ANDROID_CLIENT_ID, login: "owl", user_id: "1" }),
      },
      onListening: (address) => {
        port = address.port;
      },
    });
    try {
      await vi.waitFor(() => expect(port).not.toBe(0));
      await vi.waitFor(() => expect(observing).toHaveBeenCalled());
      const off = { type: "setPlatformEnabled", platform: "twitch", enabled: false };
      expect((await postMessage(port, off)).status).toBe(200);
      observing.mockClear();

      const address = `https://www.twitch.tv/#access_token=${TWITCH_SECRET.replaceAll("-", "")}&token_type=bearer`;
      const added = await send(port, {
        method: "POST",
        path: "/v1/accounts/sign-in/twitch/browser-login",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      });
      expect(added.json).toMatchObject({ accountId: "twitch", outcome: "added" });
      // A platform switched off keeps its observer away until it is switched on.
      await vi.waitFor(() => expect(observing).toHaveBeenCalled());
      const { platform } = await currentSettings(port);
      expect(platform.twitch).toMatchObject({ enabled: true, watchlistChannels: ["alpha"] });
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("adds an account with a copy of another's settings, and removes it whole", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "serve-test-"));
    const authDir = join(tempDir, "auth");
    const configPath = join(tempDir, "config.json");
    const channels = (names: string[], enabled: boolean) => ({ enabled, watchlistChannels: names });
    writeFileSync(
      configPath,
      JSON.stringify({ accounts: { twitch: channels(["alpha"], false) } }),
      "utf8",
    );
    const user = { userId: ACCOUNT_SECRET };
    signInAccount(authDir, "twitch", "twitch", { twitch: { authToken: TWITCH_SECRET } }, user);
    const statePath = join(tempDir, "state.json");
    const store = createAccountsConfigStore(configPath);
    const { load } = store;
    const firstReads: Record<string, EngineSettings> = {};
    store.load = async (account) => {
      const settings = await load(account);
      firstReads[account.id] ??= settings;
      return settings;
    };
    let port = 0;
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      configPath,
      settingsStore: store,
      settings: loadConfig(configPath).document,
      statePath,
      ...accountsOn(idleTransport()),
      readAccounts: () => farmAccounts(authDir, {}),
      removedAt: (id) => removedAt(authDir, id),
      logger: quiet,
      checkCredentialAvailability: async () => ({ status: "available" }),
      describeCredentials: ({ id }) => accountCredentialHealth(authDir, id, {}),
      auth: {
        authDir,
        identify: async () => undefined,
        env: {},
        fetchImpl: async () =>
          Response.json({ client_id: TWITCH_ANDROID_CLIENT_ID, login: "owl", user_id: "1" }),
      },
      onListening: (address) => {
        port = address.port;
      },
    });
    const list = async () =>
      ((await send(port, { path: "/v1/accounts" })).json as AccountsAnswer).accounts;
    const watchlist = async (id: string) =>
      (await currentSettings(port, id)).platform.twitch.watchlistChannels;
    try {
      await vi.waitFor(() => expect(port).not.toBe(0));
      const address = `https://www.twitch.tv/#access_token=${TWITCH_SECRET.replaceAll("-", "")}&token_type=bearer`;
      const added = await send(port, {
        method: "POST",
        path: "/v1/accounts/sign-in/twitch/browser-login",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, options: { copySettingsFrom: "twitch" } }),
      });
      expect(added.json).toMatchObject({ accountId: "twitch-2", outcome: "added" });
      await vi.waitFor(async () =>
        expect(await list()).toMatchObject([
          { id: "twitch", enabled: false },
          { id: "twitch-2", enabled: true, running: true },
          { id: "kick", placeholder: true },
        ]),
      );
      expect(firstReads["twitch-2"]?.platform.twitch).toMatchObject(channels(["alpha"], true));

      const add = { type: "updateIdleWatchlist", platform: "twitch", action: "add" };
      await postMessage(port, { ...add, channel: "beta" }, {}, "twitch-2");
      await postMessage(port, { ...add, channel: "gamma" }, {}, "twitch");
      expect([await watchlist("twitch"), await watchlist("twitch-2")]).toEqual([
        ["alpha", "gamma"],
        ["alpha", "beta"],
      ]);

      const documents = join(`${statePath}.accounts`, "twitch-2");
      await vi.waitFor(() => expect(existsSync(documents)).toBe(true));
      // A change on its way must not bring the settings back.
      const late = postMessage(port, { ...add, channel: "delta" }, {}, "twitch-2");
      const removed = await send(port, { method: "DELETE", path: "/v1/accounts/twitch-2" });
      expect(removed.json).toEqual({
        platform: "twitch",
        accountId: "twitch-2",
        incomplete: false,
      });
      // Nothing is left when the answer comes.
      expect(existsSync(documents)).toBe(false);
      expect(loadConfig(configPath).document.accounts).not.toHaveProperty("twitch-2");
      expect((await list()).map(({ id }) => id)).toEqual(["twitch", "kick"]);
      await late;
      await new Promise((resolveLater) => setTimeout(resolveLater, 50));
      expect(existsSync(documents)).toBe(false);
      expect(loadConfig(configPath).document.accounts).not.toHaveProperty("twitch-2");
      expect(await watchlist("twitch")).toEqual(["alpha", "gamma"]);
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  });

  it("stops the loop and rejects when the port is taken", async () => {
    const blocker: Server = createServer();
    await new Promise<void>((resolveListen) => blocker.listen(0, "127.0.0.1", resolveListen));
    const taken = (blocker.address() as { port: number }).port;
    const transport = idleTransport();
    try {
      await expect(
        serveLoop({
          binding: { host: "127.0.0.1", port: taken },
          settings: settingsDocument(DEFAULT_CLI_SETTINGS),
          statePath: "/nonexistent-lurkloot-state.json",
          storage: loopStorage(),
          ...accountsOn(transport),
          logger: quiet,
          describeCredentials: noCredentials,
        }),
      ).rejects.toThrow(/EADDRINUSE/);
      expect(transport.dispose).toHaveBeenCalledTimes(1);
      expect(process.listeners("SIGTERM")).toHaveLength(0);
    } finally {
      await new Promise((resolveClose) => blocker.close(resolveClose));
    }
  });
});

// A config in the current schema form, so a save edits values in place.
const SERVE_CONFIG = `{
  // Transport comment that must survive.
  "transport": "http",
  "authDir": "./credentials",
  "settings": {
    "schemaVersion": ${CURRENT_SETTINGS_SCHEMA_VERSION},
    // Settings comment that must survive a value edit.
    "pollIntervalMinutes": 5,
    "autoClaim": true,
    "platform": {
      "twitch": {
        "watchlistChannels": ["alpha", "beta"]
      }
    }
  }
}
`;

interface ServingConfig {
  port: number;
  configPath: string;
  logged: string[];
  stop(): Promise<void>;
}

// serveLoop as `lurkloot serve` starts it: settings from the config file, and
// the config-file store built from its path unless a test injects one.
async function serveConfig(
  options: {
    storeOptions?: AccountsConfigStoreOptions;
    ids?: string[];
    // Serves a file that is there already, as after a restart.
    configPath?: string;
  } = {},
): Promise<ServingConfig> {
  const { ids = ["twitch", "kick"] } = options;
  tempDir ??= await mkdtemp(join(tmpdir(), "serve-settings-"));
  const configPath = options.configPath ?? join(tempDir, "config.json");
  if (!options.configPath) writeFileSync(configPath, SERVE_CONFIG, "utf8");
  const logged: string[] = [];
  let port = 0;
  const running = serveLoop({
    binding: { host: "127.0.0.1", port: 0 },
    configPath,
    ...(options.storeOptions
      ? { settingsStore: createAccountsConfigStore(configPath, options.storeOptions) }
      : {}),
    settings: loadConfig(configPath).document,
    statePath: join(tempDir, "state.json"),
    storage: loopStorage(),
    ...accountsOn(idleTransport(), ids),
    logger: { ...quiet, info: (message) => logged.push(message) },
    checkCredentialAvailability: async () => ({ status: "available" }),
    describeCredentials: noCredentials,
    onListening: (address) => {
      port = address.port;
    },
  });
  await vi.waitFor(() => expect(port).not.toBe(0));
  // Past startup reconciliation and the first ticks.
  await vi.waitFor(async () => {
    const reply = await send(port, { path: "/v1/accounts" });
    const { accounts } = reply.json as AccountsAnswer;
    expect(accounts.map(({ id }) => id)).toEqual(ids);
    // One that is off is not checked, and a second one of a platform is only
    // checked seconds later.
    const checked = accounts.filter(({ id, platform, enabled }) => enabled && id === platform);
    expect(checked.map(({ auth }) => auth.status)).toEqual(checked.map(() => "healthy"));
  });
  return {
    port,
    configPath,
    logged,
    stop: async () => {
      process.emit("SIGTERM");
      await running;
    },
  };
}

async function currentSettings(port: number, id = "twitch"): Promise<EngineSettings> {
  const reply = await postMessage(port, { type: "getSnapshot" }, {}, id);
  return (reply.json as { result: { settings: EngineSettings } }).result.settings;
}

// The per-account keys have moved, out of the settings and into the entries.
function expectCommentsAndOrderKept(text: string, converted: boolean): void {
  expect(text).toContain("// Transport comment that must survive.");
  expect(text).toContain("// Settings comment that must survive a value edit.");
  const order = [
    '"transport"',
    '"authDir"',
    '"schemaVersion"',
    '"pollIntervalMinutes"',
    ...(converted ? ['"accounts"', '"autoClaim"'] : ['"autoClaim"', '"platform"']),
  ].map((key) => text.indexOf(key));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((left, right) => left - right));
}

describe("serve saves settings to config.json", () => {
  it("writes nothing on startup", async () => {
    const serving = await serveConfig();
    try {
      await postMessage(serving.port, { type: "getSnapshot" });
      expect(readFileSync(serving.configPath, "utf8")).toBe(SERVE_CONFIG);
    } finally {
      await serving.stop();
    }
  });

  const changes: Array<{
    message: ControlPlaneMessage;
    converts?: true;
    check: (settings: EngineSettings) => void;
  }> = [
    {
      message: { type: "saveSettings", settingsPatch: { pollIntervalMinutes: 9 } },
      check: (settings) => expect(settings.pollIntervalMinutes).toBe(9),
    },
    {
      message: { type: "updateIdleWatchlist", platform: "twitch", channel: "Gamma", action: "add" },
      converts: true,
      check: (settings) =>
        expect(settings.platform.twitch.watchlistChannels).toEqual(["alpha", "beta", "gamma"]),
    },
    {
      message: { type: "setPlatformEnabled", platform: "kick", enabled: false },
      converts: true,
      check: (settings) => expect(settings.platform.kick.enabled).toBe(false),
    },
    {
      message: { type: "setAutomation", platform: "twitch", enabled: false },
      converts: true,
      check: (settings) => expect(settings.platform.twitch.enabled).toBe(false),
    },
  ];

  it.each(changes)(
    "applies and saves $message.type",
    async ({ message, converts = false, check }) => {
      const serving = await serveConfig();
      try {
        const reply = await postMessage(serving.port, message);
        expect(reply.status).toBe(200);
        check((reply.json as { result: { settings: EngineSettings } }).result.settings);
        check(await currentSettings(serving.port, accountOf(message)));
        const text = readFileSync(serving.configPath, "utf8");
        expect(text).not.toBe(SERVE_CONFIG);
        check(toEngineSettings(combinedSettings(loadConfig(serving.configPath).document)));
        expectCommentsAndOrderKept(text, converts);
        // The first change of one account's own setting moves the file to the
        // layout that has room for it, and says where the old one is.
        const backup = `${serving.configPath}.bak`;
        const named = serving.logged.filter((line) => line.includes(backup));
        expect(named).toHaveLength(converts ? 1 : 0);
        expect(existsSync(backup)).toBe(converts);
        if (converts) expect(readFileSync(backup, "utf8")).toBe(SERVE_CONFIG);
      } finally {
        await serving.stop();
      }
    },
  );

  it("validates and persists Twitch Extension toggles", async () => {
    const serving = await serveConfig();
    try {
      for (const fields of [
        { provider: "unknown", enabled: true },
        { provider: "nopixel", enabled: 1 },
      ]) {
        const reply = await postMessage(serving.port, {
          type: "setTwitchExtensionEnabled",
          ...fields,
        });
        expect(reply.status).toBe(400);
      }
      for (const enabled of [true, false]) {
        const reply = await postMessage(serving.port, {
          type: "setTwitchExtensionEnabled",
          provider: "nopixel",
          enabled,
        });
        expect(reply.status).toBe(200);
        expect(reply.json).toEqual({ result: { enabled } });
        expect((await currentSettings(serving.port)).twitchExtensions.nopixel.enabled).toBe(
          enabled,
        );
        expect(
          combinedSettings(loadConfig(serving.configPath).document).twitchExtensions.nopixel
            .enabled,
        ).toBe(enabled);
      }
    } finally {
      await serving.stop();
    }
  });

  it("pauses one of two Twitch accounts, also across a restart", async () => {
    const ids = ["twitch", "twitch-2", "kick"];
    const expectPaused = async (port: number) => {
      const reply = await send(port, { path: "/v1/accounts" });
      const { accounts } = reply.json as AccountsAnswer;
      expect(accounts.map(({ id, enabled }) => [id, enabled])).toEqual([
        ["twitch", false],
        ["twitch-2", true],
        ["kick", true],
      ]);
      expect((await currentSettings(port, "twitch")).platform.twitch.enabled).toBe(false);
      expect((await currentSettings(port, "twitch-2")).platform.twitch.enabled).toBe(true);
    };
    const serving = await serveConfig({ ids });
    try {
      const message = { type: "setPlatformEnabled", platform: "twitch", enabled: false };
      expect((await postMessage(serving.port, message, {}, "twitch")).status).toBe(200);
      await expectPaused(serving.port);
    } finally {
      await serving.stop();
    }
    const restarted = await serveConfig({ ids, configPath: serving.configPath });
    try {
      await expectPaused(restarted.port);
    } finally {
      await restarted.stop();
    }
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["twitch", "platform.kick", { platform: { kick: { enabled: false } } }],
    ["kick", "platform.twitch", { platform: { twitch: { enabled: false } } }],
    ["kick", "twitchExtensions", { twitchExtensions: { nopixel: { enabled: true } } }],
  ])("refuses, through %s, a patch with %s", async (id, path, patch) => {
    const serving = await serveConfig();
    try {
      const settingsPatch = { autoClaim: false, ...patch };
      const reply = await postMessage(
        serving.port,
        { type: "saveSettings", settingsPatch },
        {},
        id,
      );
      expect(reply.status).toBe(400);
      expect(reply.json).toMatchObject({
        error: { code: "settings_unrepresentable", paths: [path] },
      });
      expect(readFileSync(serving.configPath, "utf8")).toBe(SERVE_CONFIG);
    } finally {
      await serving.stop();
    }
  });

  const rejected: Array<{
    patch: Record<string, unknown>;
    code: string;
    paths: string[];
  }> = [
    {
      patch: { muteFarmingTabs: false },
      code: "settings_unrepresentable",
      paths: ["muteFarmingTabs"],
    },
    {
      patch: { twitchExtensions: { nopixel: { enabled: "yes" } } },
      code: "settings_invalid",
      paths: ["twitchExtensions.nopixel.enabled"],
    },
    {
      patch: { pauseOnManualWatch: true },
      code: "settings_unrepresentable",
      paths: ["pauseOnManualWatch"],
    },
    {
      patch: { platform: { kick: { alwaysWatch: true } } },
      code: "settings_unrepresentable",
      paths: ["platform.kick.alwaysWatch"],
    },
    {
      patch: { pollIntervalMinutes: "soon" },
      code: "settings_invalid",
      paths: ["pollIntervalMinutes"],
    },
    {
      patch: { pollIntervalMinutes: 999 },
      code: "settings_invalid",
      paths: ["pollIntervalMinutes"],
    },
    { patch: { priorityMode: "random" }, code: "settings_invalid", paths: ["priorityMode"] },
    {
      patch: { platform: { twitch: { categoryMode: "everything" } } },
      code: "settings_invalid",
      paths: ["platform.twitch.categoryMode"],
    },
    {
      patch: {
        platform: { twitch: { watchlistChannels: Array.from({ length: 60 }, (_, i) => `c${i}`) } },
      },
      code: "settings_invalid",
      paths: ["platform.twitch.watchlistChannels"],
    },
  ];

  it("answers a rejected change with 400 and its paths, changing nothing", async () => {
    const serving = await serveConfig();
    try {
      const before = await currentSettings(serving.port);
      for (const { patch, code, paths } of rejected) {
        const reply = await postMessage(serving.port, {
          type: "saveSettings",
          settingsPatch: patch,
        });
        expect([reply.status, errorCode(reply)], JSON.stringify(patch)).toEqual([400, code]);
        expect((reply.json as { error: { paths: string[] } }).error.paths).toEqual(paths);
        expect(readFileSync(serving.configPath, "utf8")).toBe(SERVE_CONFIG);
        expect(await currentSettings(serving.port)).toEqual(before);
      }
      // Nothing is left holding the settings lock or the save queue.
      const reply = await postMessage(serving.port, {
        type: "saveSettings",
        settingsPatch: { autoClaim: false },
      });
      expect(reply.status).toBe(200);
      expect(
        toEngineSettings(combinedSettings(loadConfig(serving.configPath).document)).autoClaim,
      ).toBe(false);
    } finally {
      await serving.stop();
    }
  });

  it("keeps the controller's settings when writing the file fails", async () => {
    const serving = await serveConfig({
      storeOptions: {
        fileSystem: {
          rename: async () => {
            throw new Error("disk full");
          },
        },
      },
    });
    try {
      const before = await currentSettings(serving.port);
      const reply = await postMessage(serving.port, {
        type: "setPlatformEnabled",
        platform: "kick",
        enabled: false,
      });
      expect(reply.status).toBe(500);
      expect(errorCode(reply)).toBe("internal_error");
      expect(readFileSync(serving.configPath, "utf8")).toBe(SERVE_CONFIG);
      expect(await currentSettings(serving.port)).toEqual(before);
    } finally {
      await serving.stop();
    }
  });

  it("keeps farming on the last settings when the config file breaks, and saves nothing", async () => {
    const serving = await serveConfig();
    const broken = '{ "transport": "http", "settings": { "autoClaim": tru } }\n';
    try {
      const before = await currentSettings(serving.port);
      writeFileSync(serving.configPath, broken, "utf8");
      const snapshot = await postMessage(serving.port, { type: "getSnapshot" });
      expect(snapshot.status).toBe(200);
      expect((snapshot.json as { result: { settings: EngineSettings } }).result.settings).toEqual(
        before,
      );
      const reply = await postMessage(serving.port, {
        type: "saveSettings",
        settingsPatch: { autoClaim: false },
      });
      expect(reply.status).toBe(503);
      expect(errorCode(reply)).toBe("settings_unavailable");
      // The parse error names a local path; it goes to the log, not the body.
      expect(reply.text).not.toContain(serving.configPath);
      expect(readFileSync(serving.configPath, "utf8")).toBe(broken);
    } finally {
      await serving.stop();
    }
  });
});

describe("response bodies", () => {
  // Runs last in this file: every body any test above received.
  it("never carry a token, credential or account id", () => {
    expect(bodies.length).toBeGreaterThan(20);
    for (const body of bodies) {
      expect(body).not.toContain(TOKEN);
      expect(body).not.toContain(TWITCH_SECRET);
      expect(body).not.toMatch(/authToken|sessionToken|cookie|kasada/i);
    }
  });
});
