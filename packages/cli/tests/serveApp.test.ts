import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  acceptedCodings,
  APP_CONTENT_SECURITY_POLICY,
  defaultAppRoot,
  resolveAppAsset,
} from "../src/runtime/appAssets";
import {
  type ControlPlane,
  type ControlPlaneRoute,
  startControlPlane,
} from "../src/runtime/controlPlane";
import { createLogger } from "../src/logger";

const TOKEN = "serve-token-sentinel-0123456789";
const SECRET = "secret-outside-the-app-root";
const INDEX = '<!doctype html><script type="module" src="./assets/index-abc123.js"></script>';
const quiet = { ...createLogger("error"), log: () => {}, error: () => {} };

// Stand-ins for the API's own, which serve.test.ts covers.
const ROUTES: ControlPlaneRoute[] = [
  { method: "GET", path: "/v1/accounts", handle: async () => ({ body: {} }) },
  { method: "POST", path: "/v1/accounts/:id/messages", handle: async () => ({ body: {} }) },
];

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: Buffer;
}

// node:http with a raw path, so `..` and encoded separators reach the server
// as sent rather than normalised by a URL parser first.
function send(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  return new Promise((resolveReply, rejectReply) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path,
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolveReply({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", rejectReply);
    req.end();
  });
}

let base: string;
let root: string;
let plane: ControlPlane | undefined;

beforeAll(async () => {
  // base/secret.txt and base/app.txt sit beside the root, base/app/.
  base = await mkdtemp(join(tmpdir(), "lurkloot-app-"));
  root = join(base, "app");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), INDEX);
  writeFileSync(join(root, "assets", "index-abc123.js"), "export {};");
  writeFileSync(join(root, "assets", "index-abc123.css"), "body{}");
  writeFileSync(join(root, "favicon.svg"), "<svg/>");
  writeFileSync(join(root, "assets", "big-abc123.js"), "x".repeat(32 * 1024 * 1024));
  writeFileSync(join(root, ".env"), SECRET);
  writeFileSync(join(base, "secret.txt"), SECRET);
  writeFileSync(join(base, "app.txt"), SECRET);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

afterEach(async () => {
  await plane?.close();
  plane = undefined;
});

async function start(
  options: { host?: string; token?: string; appRoot?: string | undefined } = {},
) {
  plane = await startControlPlane({
    host: options.host ?? "127.0.0.1",
    port: 0,
    ...(options.token ? { token: options.token } : {}),
    ...("appRoot" in options
      ? options.appRoot
        ? { appRoot: options.appRoot }
        : {}
      : { appRoot: root }),
    logger: quiet,
    routes: ROUTES,
  });
  return plane.port;
}

describe("serve's app UI", () => {
  it("serves the page at / with its content type, security headers and no caching", async () => {
    const port = await start();
    const reply = await send(port, "/");
    expect(reply.status).toBe(200);
    expect(reply.text).toBe(INDEX);
    expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(reply.headers["content-security-policy"]).toBe(APP_CONTENT_SECURITY_POLICY);
    expect(reply.headers["x-frame-options"]).toBe("DENY");
    expect(reply.headers["x-content-type-options"]).toBe("nosniff");
    expect(reply.headers["cache-control"]).toBe("no-cache");
  });

  it("serves hashed assets with their types, cached for good", async () => {
    const port = await start();
    const script = await send(port, "/assets/index-abc123.js");
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    const style = await send(port, "/assets/index-abc123.css");
    expect(style.headers["content-type"]).toBe("text/css; charset=utf-8");
    const icon = await send(port, "/favicon.svg");
    expect(icon.headers["content-type"]).toBe("image/svg+xml");
    expect(icon.headers["cache-control"]).toBe("no-cache");
  });

  it("answers the app's own paths with the page (SPA fallback)", async () => {
    const port = await start();
    for (const path of ["/accounts", "/drops/queue", "/settings?tab=general"]) {
      const reply = await send(port, path);
      expect(reply.status, path).toBe(200);
      expect(reply.text, path).toBe(INDEX);
    }
  });

  it("answers a missing file with a 404, not the page", async () => {
    const port = await start();
    const reply = await send(port, "/assets/index-gone.js");
    expect(reply.status).toBe(404);
    expect(reply.text).not.toContain("<!doctype");
  });

  it("never lists a directory", async () => {
    const port = await start();
    for (const path of ["/assets", "/assets/"]) {
      const reply = await send(port, path);
      expect(reply.status, path).toBe(200);
      expect(reply.text, path).toBe(INDEX);
      expect(reply.text, path).not.toContain("index-abc123.css");
    }
  });

  it("refuses every path out of the app's root", async () => {
    const port = await start();
    const attempts = [
      "/../secret.txt",
      "/assets/../../secret.txt",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/..%5csecret.txt",
      "/%2e%2e%5csecret.txt",
      "/..%00/secret.txt",
      "/../app.txt",
      "/.env",
      "/assets/%2e/../.env",
      `/${encodeURIComponent(join(base, "secret.txt"))}`,
      "//etc/passwd",
      "/%ff",
    ];
    for (const path of attempts) {
      const reply = await send(port, path);
      expect(reply.text, path).not.toContain(SECRET);
      expect(reply.text, path).not.toContain("root:");
      expect([200, 400, 404], path).toContain(reply.status);
    }
  });

  it("maps paths inside the root only, whatever the encoding", async () => {
    for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/a/%2e%2e/%2e%2e/secret.txt"]) {
      const result = await resolveAppAsset(root, path);
      expect(result.kind, path).toBe("not_found");
    }
    expect((await resolveAppAsset(root, "/..%5csecret.txt")).kind).toBe("bad_request");
    expect((await resolveAppAsset(root, "/%E0%A4%A")).kind).toBe("bad_request");
  });

  // Counts open descriptors through /proc, so Linux only.
  it.skipIf(process.platform !== "linux")(
    "closes the file when a client goes away mid-download",
    async () => {
      const port = await start();
      const openFiles = () =>
        readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`).endsWith("big-abc123.js");
          } catch {
            return false;
          }
        }).length;
      await new Promise<void>((resolveRead) => {
        const socket = connect(port, "127.0.0.1", () =>
          socket.write("GET /assets/big-abc123.js HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        );
        // Read the first bytes, then stop reading and hang up.
        socket.once("data", () => {
          socket.destroy();
          resolveRead();
        });
      });
      await expect.poll(openFiles, { timeout: 2000 }).toBe(0);
    },
  );

  it("answers HEAD without a body, and refuses writes to the app's paths", async () => {
    const port = await start();
    const head = await send(port, "/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(Number(head.headers["content-length"])).toBe(INDEX.length);
    const post = await send(port, "/", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
  });

  it("serves the page without the token, and still guards the API with it", async () => {
    const port = await start({ token: TOKEN });
    expect((await send(port, "/")).status).toBe(200);
    expect((await send(port, "/assets/index-abc123.js")).status).toBe(200);
    expect((await send(port, "/v1/accounts")).status).toBe(401);
    expect(
      (await send(port, "/v1/accounts", { headers: { authorization: `Bearer ${TOKEN}` } })).status,
    ).toBe(200);
  });

  it("says why instead of serving the page when no token could let the client in", async () => {
    const port = await start({ host: "0.0.0.0" });
    expect((await send(port, "/")).text).toBe(INDEX);
    const reply = await send(port, "/", { headers: { host: "nas.local" } });
    expect(reply.status).toBe(403);
    expect(reply.text).toContain("Open the server by its IP address");
  });

  it("refuses a foreign Host for the page too (DNS rebinding)", async () => {
    const port = await start();
    const reply = await send(port, "/", { headers: { host: "attacker.example:8420" } });
    expect(reply.status).toBe(403);
    expect(reply.text).not.toContain("<!doctype");
  });

  // A reverse proxy in front of a non-loopback bind (compose's 0.0.0.0): the
  // app's writes carry the proxy's Origin, which must match the Host it sends.
  it("accepts the app's writes through a proxy that passes the original Host, not one that rewrites it", async () => {
    plane = await startControlPlane({
      host: "0.0.0.0",
      port: 0,
      token: TOKEN,
      appRoot: root,
      logger: quiet,
      routes: ROUTES,
    });
    const post = (host: string) =>
      new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: plane!.port,
            method: "POST",
            path: "/v1/accounts/twitch/messages",
            headers: {
              host,
              origin: "https://lurkloot.example",
              authorization: `Bearer ${TOKEN}`,
              "content-type": "application/json",
            },
            agent: false,
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", rejectStatus);
        req.end(JSON.stringify({ type: "getSnapshot" }));
      });
    expect(await post("lurkloot.example")).toBe(200);
    expect(await post(`127.0.0.1:${plane.port}`)).toBe(403);
    expect((await send(plane.port, "/", { headers: { host: "lurkloot.example" } })).status).toBe(
      200,
    );
  });

  it("keeps /v1 the API's: an unknown endpoint is a JSON 404, never the page", async () => {
    const port = await start();
    for (const path of ["/v1", "/v1/", "/v1/nope"]) {
      const reply = await send(port, path);
      expect(reply.status, path).toBe(404);
      expect(JSON.parse(reply.text), path).toMatchObject({ error: { code: "not_found" } });
    }
  });

  it("serves the control plane alone without a bundle", async () => {
    const port = await start({ appRoot: undefined });
    const reply = await send(port, "/");
    expect(reply.status).toBe(404);
    expect(JSON.parse(reply.text)).toMatchObject({ error: { code: "not_found" } });
  });

  it("finds the bundle beside the CLI that runs, and none where there is none", () => {
    // dist/index.mjs beside dist/app/index.html, as the CLI build lays them out.
    expect(defaultAppRoot(pathToFileURL(join(base, "index.mjs")).href)).toBe(`${root}/`);
    expect(defaultAppRoot(pathToFileURL(join(root, "assets", "index.mjs")).href)).toBeUndefined();
  });
});

// What a browser sends: Chromium and Firefox offer brotli over https and on localhost, not over plain http.
const OVER_HTTPS = "gzip, deflate, br, zstd";
const OVER_LAN_HTTP = "gzip, deflate";

describe("which compressed copy a client gets", () => {
  it.each<[string | undefined, string[]]>([
    [undefined, []],
    ["", []],
    [OVER_HTTPS, ["br", "gzip"]],
    [OVER_LAN_HTTP, ["gzip"]],
    ["br", ["br"]],
    ["GZIP", ["gzip"]],
    ["gzip;q=1.0, br;q=0.5", ["gzip", "br"]],
    ["br;q=0, gzip", ["gzip"]],
    ["br ; q=0.000 , gzip ; q=0.001", ["gzip"]],
    ["gzip;q=0", []],
    ["*", ["br", "gzip"]],
    ["*;q=0", []],
    ["*;q=0, gzip", ["gzip"]],
    ["br;q=0, *", ["gzip"]],
    ["identity", []],
    ["identity, gzip", ["gzip"]],
    ["identity;q=1, gzip;q=0.5", []],
    ["identity;q=0.5, *;q=0.2, br", ["br"]],
    ["identity;q=0", []],
    ["deflate, zstd", []],
    ["gzipped, xbr", []],
    // Weights that make no sense refuse the coding, so the client gets a file it can read.
    ["gzip;q=high, br;q=2", []],
    ["gzip;q=-1", []],
    ["gzip;q=", []],
    [",, ;q=1, gzip;level=9", ["gzip"]],
  ])("%j: %j", (header, codings) => {
    expect(acceptedCodings(header)).toEqual(codings);
  });
});

describe("serve's compressed app files", () => {
  const packages = fileURLToPath(new URL("../../", import.meta.url));
  const read = (path: string) => readFileSync(join(packages, path));
  // Real text of the kinds the app ships, so the sizes mean something: its catalog, some of its
  // own source and its stylesheet. Written and compressed by the build's own script.
  const FILES: Record<string, Buffer> = {
    "assets/index-abc123.js": Buffer.concat(
      ["Popup.tsx", "settings.tsx", "drops.tsx"].map((file) => read(`ui/src/${file}`)),
    ),
    "assets/index-abc123.css": read("ui/src/styles.css"),
    "assets/en-abc123.js": read("locales/messages/en.json"),
    "assets/tiny-abc123.js": Buffer.from("export {};"),
    "assets/font-abc123.woff2": Buffer.alloc(4096, "font"),
    "icon-128.png": Buffer.alloc(4096, "png"),
    "index.html": Buffer.from(
      '<!doctype html><script type="module" src="./assets/index-abc123.js"></script><link rel="stylesheet" href="./assets/index-abc123.css">',
    ),
  };
  const FIRST_VISIT = [
    "index.html",
    "assets/index-abc123.js",
    "assets/index-abc123.css",
    "assets/en-abc123.js",
  ];
  const SCRIPT = "/assets/index-abc123.js";
  const script = FILES["assets/index-abc123.js"]!;
  let built: string;

  beforeAll(() => {
    const source = join(base, "app-ui-dist");
    built = join(base, "built");
    mkdirSync(join(source, "assets"), { recursive: true });
    for (const [path, content] of Object.entries(FILES)) writeFileSync(join(source, path), content);
    // A copy left by an older build goes with it.
    mkdirSync(built);
    writeFileSync(join(built, "old.js.gz"), "old");
    execFileSync(process.execPath, [
      fileURLToPath(new URL("../scripts/copyAppUi.mjs", import.meta.url)),
      source,
      built,
    ]);
  }, 30_000);

  const get = (port: number, path: string, coding?: string, method = "GET") =>
    send(port, path, {
      method,
      headers: coding === undefined ? {} : { "accept-encoding": coding },
    });

  it("are written by the build beside each text file worth it, and the originals kept", () => {
    const files = readdirSync(built, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    expect(files).toEqual(
      [
        ...["index-abc123.js", "index-abc123.css", "en-abc123.js"].flatMap((name) => [
          name,
          `${name}.br`,
          `${name}.gz`,
        ]),
        "tiny-abc123.js",
        "font-abc123.woff2",
        "icon-128.png",
        "index.html",
      ].sort(),
    );
    const asset = join(built, "assets", "index-abc123.js");
    expect(readFileSync(asset).equals(script)).toBe(true);
    expect(brotliDecompressSync(readFileSync(`${asset}.br`)).equals(script)).toBe(true);
    expect(gunzipSync(readFileSync(`${asset}.gz`)).equals(script)).toBe(true);
  });

  it.each([
    ["br", OVER_HTTPS, brotliDecompressSync],
    ["gzip", OVER_LAN_HTTP, gunzipSync],
  ] as const)("go out as %s with the original's headers", async (coding, accept, decompress) => {
    const port = await start({ appRoot: built });
    const plain = await get(port, SCRIPT);
    const reply = await get(port, SCRIPT, accept);
    expect(reply.status).toBe(200);
    expect(reply.headers["content-encoding"]).toBe(coding);
    // Compressed once, by the build: one pass gives the original back.
    expect(decompress(reply.body).equals(script)).toBe(true);
    expect(Number(reply.headers["content-length"])).toBe(reply.body.length);
    // Everything else is the plain answer's: type, caching, security headers and Vary.
    const rest = ({ headers }: Reply) => ({
      ...headers,
      date: undefined,
      "content-length": undefined,
      "content-encoding": undefined,
    });
    expect(rest(reply)).toEqual(rest(plain));
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toBe("Accept-Encoding");
    expect(plain.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(plain.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(plain.headers["content-security-policy"]).toBe(APP_CONTENT_SECURITY_POLICY);

    const head = await get(port, SCRIPT, accept, "HEAD");
    expect(head.body.length).toBe(0);
    expect(rest(head)).toEqual(rest(reply));
    expect(head.headers["content-length"]).toBe(reply.headers["content-length"]);
    expect(head.headers["content-encoding"]).toBe(coding);
  });

  it("give way to the original for a client that takes none", async () => {
    const port = await start({ appRoot: built });
    for (const accept of [undefined, "", "identity", "deflate", "br;q=0, gzip;q=0"]) {
      const reply = await get(port, SCRIPT, accept);
      expect(reply.headers["content-encoding"], accept).toBeUndefined();
      expect(reply.body.equals(script), accept).toBe(true);
      expect(Number(reply.headers["content-length"]), accept).toBe(script.length);
    }
  });

  it("give way to the original where the build wrote none, and never touch fonts or images", async () => {
    const port = await start({ appRoot: built });
    for (const path of ["index.html", "assets/tiny-abc123.js"]) {
      const reply = await get(port, `/${path}`, OVER_HTTPS);
      expect(reply.headers["content-encoding"], path).toBeUndefined();
      expect(reply.headers.vary, path).toBe("Accept-Encoding");
      expect(reply.body.equals(FILES[path]!), path).toBe(true);
    }
    for (const path of ["assets/font-abc123.woff2", "icon-128.png"]) {
      const reply = await get(port, `/${path}`, OVER_HTTPS);
      expect(reply.headers["content-encoding"], path).toBeUndefined();
      expect(reply.headers.vary, path).toBeUndefined();
      expect(reply.body.equals(FILES[path]!), path).toBe(true);
    }
  });

  it("fall back to the other copy, then to the original, when one is missing", async () => {
    const partial = join(base, "partial");
    mkdirSync(partial);
    writeFileSync(join(partial, "index.html"), INDEX);
    writeFileSync(join(partial, "app.js"), "the original");
    writeFileSync(join(partial, "app.js.gz"), "the gzip copy");
    // A directory by a copy's name is no copy.
    mkdirSync(join(partial, "app.js.br"));
    const port = await start({ appRoot: partial });
    const gzip = await get(port, "/app.js", OVER_HTTPS);
    expect([gzip.headers["content-encoding"], gzip.text]).toEqual(["gzip", "the gzip copy"]);
    const plain = await get(port, "/app.js", "br");
    expect([plain.headers["content-encoding"], plain.text]).toEqual([undefined, "the original"]);
  });

  it("are not files of their own, and open no way around the path checks", async () => {
    writeFileSync(join(base, "secret.js"), SECRET);
    writeFileSync(join(base, "secret.js.gz"), SECRET);
    const port = await start({ appRoot: built });
    for (const path of [
      `${SCRIPT}.br`,
      `${SCRIPT}.gz`,
      `${SCRIPT}.GZ`,
      `${SCRIPT}%2egz`,
      "/assets/gone.js",
      "/../secret.js",
      "/%2e%2e/secret.js",
      "/assets/..%2f..%2fsecret.js",
      "/../secret.js.gz",
    ]) {
      for (const accept of [undefined, OVER_HTTPS, OVER_LAN_HTTP]) {
        const reply = await get(port, path, accept);
        expect(reply.status, path).toBe(404);
        expect(reply.text, path).toBe("Not found");
        expect(reply.headers["content-encoding"], path).toBeUndefined();
      }
    }
  });

  it("keep a first visit to about a third of its size, brotli below gzip", async () => {
    const port = await start({ appRoot: built });
    const visit = async (accept?: string) => {
      let bytes = 0;
      for (const path of FIRST_VISIT) {
        const reply = await get(port, `/${path}`, accept);
        expect(reply.status, path).toBe(200);
        bytes += reply.body.length;
      }
      return bytes;
    };
    const [plain, gzip, brotli] = [
      await visit(),
      await visit(OVER_LAN_HTTP),
      await visit(OVER_HTTPS),
    ];
    expect(plain).toBe(FIRST_VISIT.reduce((sum, path) => sum + FILES[path]!.length, 0));
    expect(gzip / plain).toBeLessThan(0.35);
    expect(brotli).toBeLessThan(gzip);
  });
});
