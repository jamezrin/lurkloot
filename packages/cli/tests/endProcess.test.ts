import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PLATFORMS } from "@lurkloot/shared/models";
import { accountFile } from "./helpers/fakeFarming";

// How `run` and `serve` end, with the CLI as a real process, since what is
// tested here is what keeps a process running.

const CLI_PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

// Loaded before the CLI: every connection goes to `port` on this machine, so
// the outage is the same everywhere and nothing reaches a platform.
const REDIRECT = `
import { Socket } from "node:net";
const { connect } = Socket.prototype;
Socket.prototype.connect = function (options, ...rest) {
  if (typeof options !== "object" || Array.isArray(options)) throw new Error("Unexpected connection");
  const { path, lookup, ...others } = options;
  return connect.call(this, { ...others, host: "127.0.0.1", port: Number(process.env.OUTAGE_PORT) }, ...rest);
};
`;

// What a finished command may still have to do, beside a connection nobody ends.
const LEAVE_WORK_BEHIND = `
import { appendFile } from "node:fs/promises";
import { connect } from "node:net";
import { endProcessWhenDone } from "./endProcess.mjs";
connect(Number(process.env.OUTAGE_PORT), "127.0.0.1").on("error", () => {});
process.exitCode = 3;
process.stdout.write("x".repeat(1_000_000) + "end of stdout");
process.stderr.write("y".repeat(1_000_000) + "end of stderr");
(async () => {
  const until = performance.now() + 700;
  while (performance.now() < until) await appendFile(process.env.LOG_FILE, ".");
  await appendFile(process.env.LOG_FILE, "end of file");
})();
endProcessWhenDone();
`;

let bundled: string;
let dir: string;
// Accepts connections and never answers, not even the TLS handshake.
let outage: Server;
const connections = new Set<Socket>();
const stopChildren: (() => void)[] = [];

beforeAll(async () => {
  // Under node_modules, where impit and ws resolve.
  const cacheDir = join(CLI_PACKAGE_DIR, "node_modules", ".cache");
  mkdirSync(cacheDir, { recursive: true });
  bundled = await mkdtemp(join(cacheDir, "end-process-"));
  await build({
    entryPoints: ["index.ts", "endProcess.ts"].map((name) => join(CLI_PACKAGE_DIR, "src", name)),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    mainFields: ["module", "main"],
    outdir: bundled,
    outExtension: { ".js": ".mjs" },
    external: ["impit", "ws"],
    logLevel: "silent",
  });
  writeFileSync(join(bundled, "redirect.mjs"), REDIRECT);
  writeFileSync(join(bundled, "work.mjs"), LEAVE_WORK_BEHIND);
}, 60_000);
afterAll(() => rm(bundled, { recursive: true, force: true }));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "end-process-"));
  outage = createServer((socket) => {
    connections.add(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => outage.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  for (const stop of stopChildren.splice(0)) stop();
  for (const socket of connections) socket.destroy();
  connections.clear();
  await new Promise((resolve) => outage.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

function start(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, args, {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      OUTAGE_PORT: String((outage.address() as AddressInfo).port),
      ...env,
    },
  });
  stopChildren.push(() => child.kill("SIGKILL"));
  const ended = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve(signal ?? code));
  });
  return { child, ended };
}

// Windows has no SIGTERM, and a pipe nobody reads blocks its writer there.
describe.skipIf(process.platform === "win32")("a finished run or serve", () => {
  it.each([["run"], ["serve", "--port", "0"]])(
    "in an outage, %s ends as soon as it has saved everything",
    async (...command) => {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ transport: "http", authDir: "./auth", updateCheck: false }),
      );
      const { child, ended } = start(
        ["--import", join(bundled, "redirect.mjs"), join(bundled, "index.mjs"), ...command],
        {
          SA_TWITCH_AUTH_TOKEN: "twitch-token",
          SA_TWITCH_DEVICE_ID: "device",
          SA_KICK_SESSION_TOKEN: "1%7Ckick-token",
        },
      );
      let log = "";
      child.stderr.setEncoding("utf8").on("data", (text: string) => (log += text));
      child.stdout.resume();
      const file = (id: string, name: string) => accountFile(join(dir, "state.json"), id, name);
      const saved = (id: string) =>
        (JSON.parse(readFileSync(file(id, "diagnostics"), "utf8")) as unknown[]).length;
      await vi.waitFor(
        () => {
          expect(connections.size).toBeGreaterThan(0);
          for (const id of PLATFORMS) expect(existsSync(file(id, "diagnostics"))).toBe(true);
        },
        { timeout: 20_000 },
      );
      const before = Object.fromEntries(PLATFORMS.map((id) => [id, saved(id)]));
      const stoppedAt = performance.now();
      child.kill("SIGTERM");
      expect(await ended).toBe(0);
      // Node gives up on such a connection after 10 s.
      expect(performance.now() - stoppedAt).toBeLessThan(5_000);
      expect(log).toContain("Received SIGTERM; shutting down");
      for (const id of PLATFORMS) {
        JSON.parse(readFileSync(file(id, "state"), "utf8"));
        // What it had only in memory when it was stopped.
        expect(saved(id)).toBeGreaterThan(before[id]);
      }
      const names = readdirSync(dir, { recursive: true, encoding: "utf8" });
      expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
    40_000,
  );

  it("waits for output and files, and keeps the exit code", async () => {
    const logFile = join(dir, "work.log");
    const { child, ended } = start([join(bundled, "work.mjs")], { LOG_FILE: logFile });
    // Nobody reads the output yet, so most of it waits inside the child.
    await vi.waitFor(() => expect(readFileSync(logFile, "utf8")).toMatch(/end of file$/), {
      timeout: 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(child.exitCode).toBeNull();
    const output = ["", ""];
    for (const [index, stream] of [child.stdout, child.stderr].entries())
      stream.setEncoding("utf8").on("data", (text: string) => (output[index] += text));
    const readAt = performance.now();
    expect(await ended).toBe(3);
    expect(performance.now() - readAt).toBeLessThan(5_000);
    expect(output.map((text) => [text.length, text.slice(-13)])).toEqual([
      [1_000_013, "end of stdout"],
      [1_000_013, "end of stderr"],
    ]);
  }, 30_000);
});
