import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { gunzipSync } from "node:zlib";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { DropCampaign, EngineSettings, Platform } from "@lurkloot/shared/models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpPopupAdapter } from "../../app-ui/src/adapter";
import { createControlPlaneClient } from "../../app-ui/src/api";
import type { AppPreferences } from "../../app-ui/src/preferences";
import type { ViewedAccounts } from "../../app-ui/src/viewedAccount";
import { createLogger } from "../src/logger";
import {
  type ControlPlane,
  type ControlPlaneRoute,
  SNAPSHOT_TAG_HEADER,
  startControlPlane,
} from "../src/runtime/controlPlane";
import { createAuthRoutes } from "../src/runtime/controlPlaneAuth";
import { startAccountControlPlane } from "../src/runtime/serve";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { fakeSupervisor, noCredentials } from "./helpers/fakeFarming";

// What the app's polls cost (`getSnapshot` every five seconds, per account): an
// answer the client holds already is not sent again, and one it does not hold
// is compressed.

const TOKEN = "serve-token-sentinel-0123456789";
const quiet = { ...createLogger("error"), log: () => {}, error: () => {} };
const planes: ControlPlane[] = [];

afterEach(async () => {
  await Promise.all(planes.splice(0).map((plane) => plane.close()));
});

function campaign(platform: Platform, index: number): DropCampaign {
  const id = createHash("sha256").update(`${platform}${index}`).digest("hex");
  return {
    id,
    platform,
    name: `Season ${index} launch drops`,
    gameName: `Game ${index}`,
    status: "active",
    url: `https://www.example.com/news/${id.slice(0, 12)}`,
    rewards: [0, 1, 2].map((reward) => ({
      id: `${id.slice(reward, reward + 32)}`,
      name: `Reward ${reward}`,
      imageUrl: `https://www.example.com/${id.slice(0, 20)}/${reward}.png`,
      requiredMinutes: 60 * (reward + 1),
      watchedMinutes: 10,
      status: "in_progress",
    })),
  } as unknown as DropCampaign;
}

/** Engines whose snapshots a test changes, behind a real control plane. */
function farm() {
  const campaigns = Object.fromEntries(
    (["twitch", "kick"] as const).map((platform) => [
      platform,
      Array.from({ length: 40 }, (_, index) => campaign(platform, index)),
    ]),
  ) as Record<Platform, DropCampaign[]>;
  const snapshotOf = (platform: Platform) => ({
    settings: toEngineSettings(DEFAULT_CLI_SETTINGS) as EngineSettings,
    state: {
      ...structuredClone(DEFAULT_STATE),
      campaigns: { twitch: [], kick: [], [platform]: structuredClone(campaigns[platform]) },
      authHealth: { ...DEFAULT_STATE.authHealth, [platform]: { status: "healthy" as const } },
    },
  });
  const engine = (platform: Platform) => ({
    id: platform,
    handleMessage: async (message: RuntimeMessage) =>
      message.type === "getActivity" ? { events: [] } : snapshotOf(platform),
  });
  return {
    snapshotOf,
    watch: (platform: Platform, minutes: number) => {
      campaigns[platform][0]!.rewards[0]!.watchedMinutes += minutes;
    },
    async serve(token?: string) {
      const plane = (await startAccountControlPlane(
        fakeSupervisor(vi.fn(), [engine("twitch"), engine("kick")]),
        {
          binding: { host: "127.0.0.1", port: 0, ...(token ? { token } : {}) },
          logger: quiet,
          settingsWritable: true,
          loadSettings: async () => toEngineSettings(DEFAULT_CLI_SETTINGS),
          describeCredentials: noCredentials,
        },
      )) as ControlPlane;
      planes.push(plane);
      return plane.port;
    },
  };
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  // As it came over the wire.
  bytes: Buffer;
}

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Reply> {
  return new Promise((resolveReply, rejectReply) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method, path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolveReply({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bytes: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", rejectReply);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const ask = (
  port: number,
  headers: Record<string, string> = {},
  message: object = { type: "getSnapshot" },
  id = "twitch",
) =>
  send(
    port,
    "POST",
    `/v1/accounts/${id}/messages`,
    { "content-type": "application/json", ...headers },
    message,
  );
const known = (reply: Reply) => ({
  [SNAPSHOT_TAG_HEADER]: String(reply.headers[SNAPSHOT_TAG_HEADER]),
});
const watched = (reply: Reply) =>
  (JSON.parse(reply.bytes.toString()) as { result: RuntimeSnapshot }).result.state.campaigns
    .twitch[0]!.rewards[0]!.watchedMinutes;

describe("a snapshot the client holds already", () => {
  it("is tagged with the hash of its bytes, and not sent again", async () => {
    const port = await farm().serve();
    const first = await ask(port);
    expect(first.status).toBe(200);
    expect(first.headers[SNAPSHOT_TAG_HEADER]).toBe(
      createHash("sha256").update(first.bytes).digest("base64url"),
    );
    const again = await ask(port, known(first));
    expect(again.status).toBe(204);
    expect(again.bytes).toHaveLength(0);
    expect(known(again)).toEqual(known(first));
    expect(again.headers["cache-control"]).toBe("no-store");
    expect(again.headers["content-type"]).toBeUndefined();
    expect(again.headers["content-length"]).toBeUndefined();
  });

  it("is sent whole once anything in it changed", async () => {
    const { serve, watch } = farm();
    const port = await serve();
    const first = await ask(port);
    watch("twitch", 1);
    const changed = await ask(port, known(first));
    expect(changed.status).toBe(200);
    expect(known(changed)).not.toEqual(known(first));
    expect(watched(changed)).toBe(watched(first) + 1);
    expect((await ask(port, known(changed))).status).toBe(204);
    // Back to what it was: the tag is of the answer, not of a moment.
    watch("twitch", -1);
    expect((await ask(port, known(first))).status).toBe(204);
  });

  it("is sent whole to a client that names no tag, or one of another account", async () => {
    const port = await farm().serve();
    const first = await ask(port);
    for (const reply of [await ask(port), await ask(port, { [SNAPSHOT_TAG_HEADER]: "stale" })]) {
      expect(reply.status).toBe(200);
      expect(reply.bytes.equals(first.bytes)).toBe(true);
    }
    expect((await ask(port, known(first), undefined, "kick")).status).toBe(200);
  });

  it("is each browser tab's own", async () => {
    const { serve, watch } = farm();
    const port = await serve();
    const [one, other] = [await ask(port), await ask(port)];
    watch("twitch", 1);
    const seen = await ask(port, known(one));
    expect(seen.status).toBe(200);
    expect((await ask(port, known(seen))).status).toBe(204);
    // The other tab has not seen the change yet.
    const late = await ask(port, known(other));
    expect(late.status).toBe(200);
    expect(watched(late)).toBe(watched(seen));
  });

  it("is still held after serve restarted, unless it changed", async () => {
    const { serve, watch } = farm();
    const first = await ask(await serve());
    await planes.pop()!.close();
    const port = await serve();
    expect((await ask(port, known(first))).status).toBe(204);
    watch("twitch", 1);
    expect((await ask(port, known(first))).status).toBe(200);
  });

  // An answer to a change is the app's proof that it was made, so it is always
  // the snapshot itself.
  it("concerns getSnapshot alone", async () => {
    const port = await farm().serve();
    const first = await ask(port);
    for (const message of [{ type: "tickNow" }, { type: "saveSettings", settingsPatch: {} }]) {
      const reply = await ask(port, known(first), message);
      expect(reply.status).toBe(200);
      expect(reply.headers[SNAPSHOT_TAG_HEADER]).toBeUndefined();
      expect(reply.bytes.equals(first.bytes)).toBe(true);
    }
  });

  it("is told only to who may read it", async () => {
    const port = await farm().serve(TOKEN);
    const authorization = `Bearer ${TOKEN}`;
    const first = await ask(port, { authorization });
    expect((await ask(port, { authorization, ...known(first) })).status).toBe(204);
    const refused = await ask(port, known(first));
    expect(refused.status).toBe(401);
    expect(refused.headers[SNAPSHOT_TAG_HEADER]).toBeUndefined();
    const foreign = { authorization, origin: "http://evil.example", ...known(first) };
    expect((await ask(port, foreign)).status).toBe(403);
    // The header needs a preflight, and that gets no CORS headers.
    const preflight = await send(port, "OPTIONS", "/v1/accounts/twitch/messages", {
      authorization,
      "access-control-request-headers": SNAPSHOT_TAG_HEADER,
    });
    expect(preflight.status).toBe(405);
    expect(preflight.headers["access-control-allow-headers"]).toBeUndefined();
  });
});

describe("compressed answers", () => {
  const gzip = { "accept-encoding": "br, gzip, deflate" };

  it("are gzip of the same JSON, for a client that takes it", async () => {
    const port = await farm().serve();
    const plain = await ask(port);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toBe("accept-encoding");
    const packed = await ask(port, gzip);
    expect(packed.status).toBe(200);
    expect(packed.headers).toMatchObject({
      "content-encoding": "gzip",
      "content-length": String(packed.bytes.length),
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      vary: "accept-encoding",
    });
    expect(gunzipSync(packed.bytes).equals(plain.bytes)).toBe(true);
    expect(packed.bytes.length).toBeLessThan(plain.bytes.length / 4);
    // The tag is of the JSON, so it holds whichever way that was sent.
    expect(known(packed)).toEqual(known(plain));
    expect((await ask(port, known(packed))).status).toBe(204);
  });

  it.each(["identity", "gzip;q=0", "br, gzip; q=0.0", "deflate", "x-gzip2"])(
    "are not sent to a client that says %s",
    async (accepted) => {
      const reply = await ask(await farm().serve(), { "accept-encoding": accepted });
      expect(reply.headers["content-encoding"]).toBeUndefined();
      expect(JSON.parse(reply.bytes.toString())).toHaveProperty("result");
    },
  );

  it("are not worth it for a small answer", async () => {
    const port = await farm().serve();
    const reply = await ask(port, gzip, { type: "getActivity", category: "activity" });
    expect(reply.status).toBe(200);
    expect(reply.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(reply.bytes.toString())).toEqual({ result: { events: [] } });
  });

  // The size of a compressed answer can tell what is in it, so a route has to
  // ask for it, and an error, which may repeat the request, is never compressed.
  it("are only those of a route that asks for it, and never errors", async () => {
    const long = "x".repeat(5000);
    const route = (path: string, compressed?: true): ControlPlaneRoute => ({
      method: "GET",
      path,
      ...(compressed ? { compressed } : {}),
      handle: async () => ({ body: { long } }),
    });
    const plane = await startControlPlane({
      host: "127.0.0.1",
      port: 0,
      logger: quiet,
      routes: [route("/v1/open", true), route("/v1/closed")],
    });
    planes.push(plane);
    const open = await send(plane.port, "GET", "/v1/open", gzip);
    expect(open.headers["content-encoding"]).toBe("gzip");
    const closed = await send(plane.port, "GET", "/v1/closed", gzip);
    expect(closed.headers["content-encoding"]).toBeUndefined();
    expect(closed.headers.vary).toBeUndefined();
    expect(closed.bytes.length).toBeGreaterThan(5000);

    const refused = await ask(await farm().serve(), gzip, { type: long });
    expect(refused.status).toBe(422);
    expect(refused.headers["content-encoding"]).toBeUndefined();
  });

  it("are never those of a sign-in route", () => {
    const routes = createAuthRoutes({} as never, fakeSupervisor(vi.fn()));
    expect(routes.length).toBeGreaterThan(5);
    expect(routes.filter(({ compressed }) => compressed)).toEqual([]);
  });

  it("do no harm when the client is gone before they are ready", async () => {
    const port = await farm().serve();
    await Promise.all(
      Array.from(
        { length: 10 },
        () =>
          new Promise<void>((resolveGone) => {
            const req = httpRequest({
              host: "127.0.0.1",
              port,
              method: "POST",
              path: "/v1/accounts/twitch/messages",
              headers: { "content-type": "application/json", ...gzip },
              agent: false,
            });
            req.on("error", () => resolveGone());
            req.end('{"type":"getSnapshot"}', () => setImmediate(() => req.destroy()));
            req.on("close", () => resolveGone());
          }),
      ),
    );
    expect((await ask(port, gzip)).status).toBe(200);
  });
});

/** The app's own adapter, over the real control plane and Node's fetch. */
async function openApp(port: number, options: { oldServe?: true; oldApp?: true } = {}) {
  const answers: Array<{ status: number; bytes: number }> = [];
  const client = createControlPlaneClient({
    baseUrl: `http://127.0.0.1:${port}`,
    tokenStore: { get: () => undefined, set: () => {}, clear: () => {} },
    promptToken: async () => null,
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      if (options.oldServe || options.oldApp) headers.delete(SNAPSHOT_TAG_HEADER);
      const response = await fetch(input, { ...init, headers });
      answers.push({
        status: response.status,
        bytes: Number(response.headers.get("content-length") ?? 0),
      });
      if (!options.oldServe) return response;
      return new Response(response.body, { status: response.status });
    },
  });
  const listed = (await client.request("GET", "/v1/accounts")) as {
    accounts: Array<{ id: string; platform: Platform }>;
  };
  answers.length = 0;
  const accounts = listed.accounts as never;
  const adapter = createHttpPopupAdapter({
    client,
    accounts: { knownAccounts: async () => accounts, latest: () => accounts },
    viewed: {
      current: (all: Array<{ platform: Platform }>) =>
        Object.fromEntries(all.map((account) => [account.platform, account])),
    } as unknown as ViewedAccounts,
    version: "test",
    preferences: { language: () => "browser" } as unknown as AppPreferences,
    getMessage: () => "",
    uiLanguage: "en",
    openLink: () => {},
  });
  return {
    answers,
    poll: () => adapter.send<RuntimeSnapshot>({ type: "getSnapshot" }),
  };
}

describe("the app's polls", () => {
  // The regression guard: a minute of polls, with one that brings a minute of
  // progress, counted in bytes.
  it("transfer each snapshot once in a minute with one change", async () => {
    const { serve, watch, snapshotOf } = farm();
    const { answers, poll } = await openApp(await serve());
    const whole = Buffer.byteLength(JSON.stringify({ result: snapshotOf("twitch") }));
    for (let tick = 0; tick < 12; tick += 1) {
      if (tick === 6) watch("twitch", 1);
      const { state } = await poll();
      // Never anything but what the engines have now.
      expect(state.campaigns).toEqual({
        twitch: snapshotOf("twitch").state.campaigns.twitch,
        kick: snapshotOf("kick").state.campaigns.kick,
      });
    }
    expect(answers).toHaveLength(24);
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(3);
    expect(answers.filter(({ status }) => status === 204)).toHaveLength(21);
    const bytes = answers.reduce((sum, answer) => sum + answer.bytes, 0);
    expect(bytes).toBeGreaterThan(0);
    // 24 whole snapshots before, now 3 compressed ones.
    expect(bytes).toBeLessThan((24 * whole) / 30);
  });

  it.each([{ oldServe: true }, { oldApp: true }] as const)(
    "work as before when only one side knows the tag (%o)",
    async (age) => {
      const { serve, watch } = farm();
      const { answers, poll } = await openApp(await serve(), age);
      const minutes = (snapshot: RuntimeSnapshot) =>
        snapshot.state.campaigns.twitch[0]!.rewards[0]!.watchedMinutes;
      const first = await poll();
      await poll();
      watch("twitch", 1);
      expect(minutes(await poll())).toBe(minutes(first) + 1);
      expect(answers.map(({ status }) => status)).toEqual(Array(6).fill(200));
    },
  );
});
