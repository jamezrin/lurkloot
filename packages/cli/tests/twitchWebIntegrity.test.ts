import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildKasadaProof,
  decodeKasadaSaltCandidates,
  decodeKasadaScript,
  TwitchWebIntegrityManager,
} from "../src/auth/twitchWebIntegrity";

const packedSample = readFileSync(
  new URL("./fixtures/kasada-packed-sample.js", import.meta.url),
  "utf8",
);
const TWITCH_BUILD_ID = "fe5b2c52-54aa-485a-8c6d-92c621919a38";

function withClientVersion(
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
): (url: string, init?: RequestInit) => Promise<Response> {
  return (url, init) => {
    if (new URL(url).hostname === "www.twitch.tv") {
      return Promise.resolve(
        new Response(`<script>window.__twilightBuildID="${TWITCH_BUILD_ID}"</script>`),
      );
    }
    return fetcher(url, init);
  };
}

describe("Kasada SDK proof", () => {
  it("decodes salt candidates from a packed SDK script", () => {
    expect(decodeKasadaSaltCandidates(packedSample)).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  // The fixture's pool follows the version with "30uz", as a later SDK could.
  it("reads the SDK version without the digits of the next pooled string", () => {
    expect(decodeKasadaScript(packedSample)).toMatchObject({
      salts: ["a".repeat(64), "b".repeat(64)],
      sdkVersion: "j-1.2.900",
    });
  });

  it("follows a renamed wrapper, not only the original variable names", () => {
    const renamed = packedSample
      .replace('var c="length";var t=A(H,', 'var l="length";var t=D(p,')
      .replace("var H=", "var p=")
      .replace("if(f===a[3]){if(v!=null&&v.V)", "if(n===$[3]){if(e$!=null&&e$.ab)")
      .replace("var y=[24,50,14,40,22,38];{P.V=", "var $m=[24,50,14,40,22,38];{var O;d.t=");
    expect(decodeKasadaSaltCandidates(renamed)).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it("follows the SDK's shuffled string tag rather than a fixed tag position", () => {
    const shuffled = packedSample
      .replace("if(f===a[3])", "if(f===a[5])")
      .replace("var y=[24,50,14,40,22,38]", "var y=[24,50,14,38,22,40]");
    expect(decodeKasadaSaltCandidates(shuffled)).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it("rejects an SDK script whose packed layout changed", () => {
    expect(() => decodeKasadaSaltCandidates("window.KPSDK = {};")).toThrow(/SDK.*changed/i);
  });

  it("builds a fresh clearance-bound proof with the observed answer chain", () => {
    const proof = buildKasadaProof({
      clearanceToken: "3;1790696500000;abcdefghijklmnopqrstuv",
      salt: "a".repeat(64),
      workTime: 1790696500004,
      id: "1".repeat(32),
      st: 1790696500000,
      rst: 1790696500115,
    });
    expect(proof).toMatchObject({
      workTime: 1790696500004,
      id: "1".repeat(32),
      answers: [8, 3],
      st: 1790696500000,
      rst: 1790696500115,
      d: 115,
    });
    expect(proof.duration).toBeGreaterThanOrEqual(0);
  });
});

describe("TwitchWebIntegrityManager", () => {
  it("validates a salt candidate against protected GQL and saves the rotated session cookie", async () => {
    const paths: string[] = [];
    const submittedProofs: Array<{ workTime: number; id: string; answers: number[] }> = [];
    const rotated: string[] = [];
    const sdkVersions: string[] = [];
    const clientVersions: string[] = [];
    let mintedUserAgent: string | null = null;
    let mintCount = 0;
    const fetcher = withClientVersion(async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      paths.push(path);
      if (path === "/oauth2/validate")
        return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
      if (path.endsWith("/p.js")) {
        expect(url.search).toBe("");
        return new Response(packedSample);
      }
      if (path.endsWith("/fp")) {
        sdkVersions.push(url.searchParams.get("x-kpsdk-v") ?? "");
        const headers = new Headers({ "x-kpsdk-ct": "3;1790696500000;abcdefghijklmnopqrstuv" });
        headers.append("set-cookie", "KP_UIDz-ssn=rotated-seed; Path=/; Secure; SameSite=None");
        headers.append(
          "set-cookie",
          "KP_UIDz=3;1790696500000;abcdefghijklmnopqrstuv; Path=/; Secure; SameSite=None",
        );
        return new Response("ok", { headers });
      }
      if (path === "/integrity") {
        const headers = new Headers(init?.headers);
        sdkVersions.push(headers.get("x-kpsdk-v") ?? "");
        clientVersions.push(headers.get("client-version") ?? "");
        mintedUserAgent ??= headers.get("user-agent");
        submittedProofs.push(JSON.parse(headers.get("x-kpsdk-cd") ?? "{}"));
        return Response.json({ token: `mint-${++mintCount}`, expiration: Date.now() + 60_000 });
      }
      if (path === "/gql") {
        const headers = new Headers(init?.headers);
        clientVersions.push(headers.get("client-version") ?? "");
        const token = headers.get("client-integrity");
        return token === "mint-1"
          ? Response.json({ errors: [{ message: "failed integrity check" }] })
          : Response.json({ data: { currentUser: { dropCampaigns: [] } } });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "initial-seed",
      fetcher,
      onSessionCookie: (value) => rotated.push(value),
    });

    expect(await manager.ensure()).toBe(true);
    expect(new Set(sdkVersions)).toEqual(new Set(["j-1.2.900"]));
    expect(sdkVersions.length).toBeGreaterThan(0);
    expect(new Set(clientVersions)).toEqual(new Set([TWITCH_BUILD_ID]));
    expect(clientVersions.length).toBeGreaterThanOrEqual(2);
    expect(manager.current()).toMatchObject({
      integrity: "mint-2",
      deviceId: "device-id",
      clientVersion: TWITCH_BUILD_ID,
      userAgent: mintedUserAgent,
    });
    expect(paths.filter((path) => path === "/integrity")).toHaveLength(2);
    expect(submittedProofs).toHaveLength(2);
    expect(submittedProofs[0]?.id).not.toBe(submittedProofs[1]?.id);
    expect(rotated).toEqual(["rotated-seed"]);
    expect(await manager.ensure()).toBe(true);
    expect(paths.filter((path) => path === "/integrity")).toHaveLength(2);
    expect(await manager.ensure({ forceRefresh: true, rejectedToken: "old-token" })).toBe(true);
    expect(paths.filter((path) => path === "/integrity")).toHaveLength(2);
    expect(await manager.ensure({ forceRefresh: true, rejectedToken: "mint-2" })).toBe(true);
    expect(manager.current()?.integrity).toBe("mint-3");
    expect(paths.filter((path) => path === "/integrity")).toHaveLength(3);
  });

  it("fails clearly when an imported web token has no Kasada session cookie", async () => {
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
    });
    await expect(manager.ensure()).rejects.toThrow(/Kasada session cookie.*extension export/i);
  });

  it("backs off after a failed mint instead of repeating the SDK exchange on every call", async () => {
    let now = 1_000_000;
    let clearanceCalls = 0;
    let clearanceOk = false;
    const userAgents = new Set<string | null>();
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      now: () => now,
      fetcher: withClientVersion(async (input, init) => {
        const path = new URL(input).pathname;
        if (path === "/oauth2/validate")
          return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
        userAgents.add(new Headers(init?.headers).get("user-agent"));
        if (path.endsWith("/p.js")) return new Response(packedSample);
        if (path.endsWith("/fp")) {
          clearanceCalls++;
          return clearanceOk
            ? new Response("ok", { headers: { "x-kpsdk-ct": "clearance" } })
            : new Response("blocked", { status: 429 });
        }
        if (path === "/integrity")
          return Response.json({ token: "valid-token", expiration: Date.now() + 60_000 });
        if (path === "/gql") return Response.json({ data: { currentUser: { dropCampaigns: [] } } });
        throw new Error(`Unexpected request ${path}`);
      }),
    });

    await expect(manager.ensure()).rejects.toThrow(/clearance failed: HTTP 429/);
    expect(await manager.ensure({ forceRefresh: true })).toBe(false);
    expect(clearanceCalls).toBe(1);

    now += 60_000;
    await expect(manager.ensure()).rejects.toThrow(/clearance failed/);
    expect(clearanceCalls).toBe(2);
    now += 60_000;
    expect(await manager.ensure()).toBe(false);
    expect(clearanceCalls).toBe(2);

    now += 60_000;
    clearanceOk = true;
    expect(await manager.ensure()).toBe(true);
    expect(clearanceCalls).toBe(3);
    expect([...userAgents]).toHaveLength(1);
    expect([...userAgents][0]).toMatch(/ Chrome\/\d+/);
    expect([...userAgents][0]).not.toMatch(/Headless/);
  });

  it("points to the browser sign-in once a run of failed mints reaches three", async () => {
    let now = 1_000_000;
    let scriptOk = false;
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      now: () => now,
      fetcher: withClientVersion(async (input) => {
        const path = new URL(input).pathname;
        if (path === "/oauth2/validate")
          return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
        if (path.endsWith("/p.js")) return new Response(scriptOk ? packedSample : "var changed=1;");
        if (path.endsWith("/fp"))
          return new Response("ok", { headers: { "x-kpsdk-ct": "clearance" } });
        if (path === "/integrity")
          return Response.json({ token: "valid-token", expiration: Date.now() + 60_000 });
        if (path === "/gql") return Response.json({ data: { currentUser: { dropCampaigns: [] } } });
        throw new Error(`Unexpected request ${path}`);
      }),
    });
    const warnings: string[] = [];
    const failMint = async () => {
      await expect(
        manager.ensure({ forceRefresh: true }, (message) => warnings.push(message)),
      ).rejects.toThrow(/packed layout changed/);
      now += 60 * 60_000;
    };
    const hints = () => warnings.filter((message) => message.includes("browser-login"));

    await failMint();
    await failMint();
    expect(hints()).toEqual([]);
    await failMint();
    expect(hints()).toHaveLength(1);
    expect(hints()[0]).toMatch(/integrity token 3 times in a row/);
    expect(hints()[0]).toMatch(/lurkloot auth twitch browser-login/);
    // Further failures in the same run do not repeat it.
    await failMint();
    await failMint();
    expect(hints()).toHaveLength(1);

    // A successful mint starts a new run, which warns again at its third failure.
    scriptOk = true;
    expect(await manager.ensure({ forceRefresh: true })).toBe(true);
    scriptOk = false;
    await failMint();
    await failMint();
    expect(hints()).toHaveLength(1);
    await failMint();
    expect(hints()).toHaveLength(2);
  });

  it("aborts the page fetch when the SDK script fails and still backs off", async () => {
    let scriptCalls = 0;
    let pageAborted = false;
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      now: () => 1_000_000,
      fetcher: async (input, init) => {
        const url = new URL(input);
        if (url.pathname === "/oauth2/validate")
          return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
        if (url.pathname.endsWith("/p.js")) {
          scriptCalls++;
          return new Response("missing", { status: 500 });
        }
        if (url.hostname === "www.twitch.tv") {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                pageAborted = true;
                reject(init.signal?.reason);
              },
              { once: true },
            );
          });
        }
        throw new Error(`Unexpected request ${url.pathname}`);
      },
    });

    const warnings: string[] = [];
    await expect(manager.ensure({}, (message) => warnings.push(message))).rejects.toThrow(
      /SDK script failed: HTTP 500/,
    );
    expect(pageAborted).toBe(true);
    expect(warnings).toEqual([]);
    expect(await manager.ensure()).toBe(false);
    expect(scriptCalls).toBe(1);
  });

  it("still mints when twitch.tv cannot be read, reusing the last build id", async () => {
    let page = (): Response => new Response("down", { status: 503 });
    let minted = 0;
    const clientVersions: Array<string | null> = [];
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      fetcher: async (input, init) => {
        const url = new URL(input);
        if (url.hostname === "www.twitch.tv") return page();
        if (url.pathname === "/oauth2/validate")
          return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
        if (url.pathname.endsWith("/p.js")) return new Response(packedSample);
        if (url.pathname.endsWith("/fp"))
          return new Response("", { headers: { "x-kpsdk-ct": "clearance" } });
        if (url.pathname === "/integrity") {
          clientVersions.push(new Headers(init?.headers).get("client-version"));
          return Response.json({ token: `mint-${++minted}`, expiration: Date.now() + 60_000 });
        }
        if (url.pathname === "/gql")
          return Response.json({ data: { currentUser: { dropCampaigns: [] } } });
        throw new Error(`Unexpected request ${url.pathname}`);
      },
    });
    const warnings: string[] = [];
    const refresh = () =>
      manager.ensure({ forceRefresh: true }, (message) => warnings.push(message));

    expect(await refresh()).toBe(true);
    expect(manager.current()).not.toHaveProperty("clientVersion");
    page = () => new Response(`<script>window.__twilightBuildID="${TWITCH_BUILD_ID}"</script>`);
    expect(await refresh()).toBe(true);
    page = () => new Response("<html>interstitial</html>");
    expect(await refresh()).toBe(true);

    expect(clientVersions).toEqual([null, TWITCH_BUILD_ID, TWITCH_BUILD_ID]);
    expect(manager.current()).toMatchObject({
      integrity: "mint-3",
      clientVersion: TWITCH_BUILD_ID,
    });
    expect(warnings).toEqual([
      expect.stringMatching(/HTTP 503.*without it/),
      expect.stringMatching(/no build id.*last one read/),
    ]);
  });

  it("does not back off when every waiter cancelled the mint", async () => {
    const controller = new AbortController();
    let validations = 0;
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      fetcher: withClientVersion(async (input, init) => {
        const path = new URL(input).pathname;
        if (path === "/oauth2/validate") {
          validations++;
          if (validations === 1) {
            return new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
            );
          }
          return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
        }
        if (path.endsWith("/p.js")) return new Response(packedSample);
        if (path.endsWith("/fp"))
          return new Response("ok", { headers: { "x-kpsdk-ct": "clearance" } });
        if (path === "/integrity")
          return Response.json({ token: "valid-token", expiration: Date.now() + 60_000 });
        if (path === "/gql") return Response.json({ data: { currentUser: { dropCampaigns: [] } } });
        throw new Error(`Unexpected request ${path}`);
      }),
    });

    const cancelled = manager.ensure({ signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(await manager.ensure()).toBe(true);
    expect(validations).toBe(2);
  });

  it("retries dashboard validation inline when the persisted hash expires", async () => {
    const queries: Record<string, unknown>[] = [];
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      fetcher: withClientVersion(async (input, init) => {
        const path = new URL(input).pathname;
        if (path === "/oauth2/validate")
          return Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" });
        if (path.endsWith("/p.js")) return new Response(packedSample);
        if (path.endsWith("/fp"))
          return new Response("ok", { headers: { "x-kpsdk-ct": "clearance" } });
        if (path === "/integrity")
          return Response.json({ token: "valid-token", expiration: Date.now() + 60_000 });
        if (path === "/gql") {
          queries.push(JSON.parse(String(init?.body)));
          return queries.length === 1
            ? Response.json({ errors: [{ message: "PersistedQueryNotFound" }] })
            : Response.json({ data: { currentUser: { dropCampaigns: [] } } });
        }
        throw new Error(`Unexpected request ${path}`);
      }),
    });
    expect(await manager.ensure()).toBe(true);
    expect(queries).toHaveLength(2);
    expect(queries[1]?.query).toContain("query ViewerDropsDashboard");
  });

  it("lets one waiter abort without cancelling another shared mint", async () => {
    const first = new AbortController();
    let release!: (response: Response) => void;
    const validation = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const manager = new TwitchWebIntegrityManager({
      authToken: "web-token",
      deviceId: "device-id",
      kasadaSessionCookie: "seed",
      fetcher: withClientVersion(async (input, init) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        const path = new URL(input).pathname;
        if (path === "/oauth2/validate") return validation;
        if (path.endsWith("/p.js")) return new Response(packedSample);
        if (path.endsWith("/fp"))
          return new Response("ok", { headers: { "x-kpsdk-ct": "clearance" } });
        if (path === "/integrity")
          return Response.json({ token: "valid-token", expiration: Date.now() + 60_000 });
        if (path === "/gql") return Response.json({ data: { currentUser: { dropCampaigns: [] } } });
        throw new Error(`Unexpected request ${path}`);
      }),
    });
    const aborted = manager.ensure({ signal: first.signal });
    const active = manager.ensure();
    first.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    release(Response.json({ client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko" }));
    expect(await active).toBe(true);
  });
});
