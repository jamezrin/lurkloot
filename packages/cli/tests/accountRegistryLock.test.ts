import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCK_WAIT_MS,
  readAccounts,
  recordIdentity,
  RegistryLockedError,
  removedAt,
  retryWhileLocked,
  signInAccount,
  signOutAccount,
} from "../src/accountRegistry";

// The registry is written by `serve` and by `auth` commands at once, so these
// use real processes (helpers/registryProcess.ts).

let bundled: string;
let dir: string;
let lock: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  bundled = await mkdtemp(join(tmpdir(), "lurkloot-registry-process-"));
  await build({
    entryPoints: [fileURLToPath(new URL("helpers/registryProcess.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: join(bundled, "process.mjs"),
  });
});
afterAll(() => rm(bundled, { recursive: true, force: true }));
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-lock-"));
  lock = join(dir, "credentials.json.lock");
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function start(...args: string[]): { ended: Promise<number | string | null> } {
  const child = spawn(process.execPath, [join(bundled, "process.mjs"), dir, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(child);
  return {
    ended: new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve(signal ?? code));
    }),
  };
}

const ids = () => readAccounts(dir, {}).accounts.map(({ id }) => id);
const paused = () => vi.waitFor(() => expect(existsSync(join(dir, "paused"))).toBe(true), 5_000);
const go = () => writeFileSync(join(dir, "go"), "");
const signIn = (id: "twitch" | "kick") =>
  signInAccount(dir, id, id, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
// Makes the lock look as old as one a crash left `seconds` ago.
function age(seconds: number): void {
  for (const name of readdirSync(lock)) {
    const time = statSync(join(lock, name)).mtimeMs / 1_000 - seconds;
    utimesSync(join(lock, name), time, time);
  }
}
const leftovers = () => readdirSync(dir).filter((name) => !["paused", "go"].includes(name));

describe("two processes writing the registry", () => {
  it("do not undo a removal with an identity recorded meanwhile", async () => {
    signIn("twitch");
    signIn("kick");
    const identity = start("pause", "identity");
    await paused();
    const removal = start("run", "remove", "twitch");
    // Long enough for it to finish if nothing held it back.
    await Promise.race([removal.ended, new Promise((resolve) => setTimeout(resolve, 700))]);
    go();
    expect(await Promise.all([identity.ended, removal.ended])).toEqual([0, 0]);
    expect(ids()).toEqual(["kick"]);
    expect(removedAt(dir, "twitch")).toEqual(expect.any(String));
    expect(leftovers()).toEqual(["credentials.json"]);
  });

  it("do not undo a sign-in with a removal made meanwhile", async () => {
    signIn("twitch");
    const removal = start("pause", "remove", "twitch");
    await paused();
    const signingIn = start("run", "sign-in", "kick");
    await Promise.race([signingIn.ended, new Promise((resolve) => setTimeout(resolve, 700))]);
    go();
    expect(await Promise.all([removal.ended, signingIn.ended])).toEqual([0, 0]);
    expect(ids()).toEqual(["kick"]);
  });

  it("lose none of many writes", async () => {
    const both = [start("run", "many", "twitch"), start("run", "many", "kick")];
    expect(await Promise.all(both.map(({ ended }) => ended))).toEqual([0, 0]);
    expect(ids()).toHaveLength(60);
    expect(leftovers()).toEqual(["credentials.json"]);
  }, 30_000);
});

describe("a lock a process left when it was killed", () => {
  beforeEach(async () => {
    signIn("twitch");
    expect(await start("die", "sign-in", "kick-2").ended).toBe("SIGKILL");
  });

  it("stops no reader, and no write for longer than a moment", async () => {
    expect(ids()).toEqual(["twitch"]);
    expect(() => signIn("kick")).toThrow(RegistryLockedError);
    age(11);
    signIn("kick");
    expect(ids()).toEqual(["twitch", "kick"]);
    // What the killed process left held credentials.
    expect(leftovers()).toEqual(["credentials.json"]);
  });

  it("is waited for without holding up the process, and named when the wait is over", async () => {
    vi.useFakeTimers();
    const refused = expect(retryWhileLocked(() => signIn("kick"))).rejects.toThrow(lock);
    await vi.advanceTimersByTimeAsync(LOCK_WAIT_MS + 1_000);
    await refused;
    const signingIn = retryWhileLocked(() => signIn("kick"));
    await vi.advanceTimersByTimeAsync(1_000);
    age(11);
    await vi.advanceTimersByTimeAsync(1_000);
    await signingIn;
    expect(ids()).toEqual(["twitch", "kick"]);
  });

  it("from a clock that has gone back since is not kept either", () => {
    age(-3_600);
    signIn("kick");
    expect(ids()).toEqual(["twitch", "kick"]);
  });
});

it("a holder that was stopped so long that it lost the lock writes nothing over the others", async () => {
  signIn("twitch");
  const stopped = start("pause", "sign-in", "kick-2");
  await paused();
  age(11);
  // It takes the abandoned lock, and the stopped process has to begin again.
  signIn("kick");
  go();
  expect(await stopped.ended).toBe(0);
  expect(ids()).toEqual(["twitch", "kick", "kick-2"]);
  expect(leftovers()).toEqual(["credentials.json"]);
});

it("a lock held by a live process is never taken from it", async () => {
  signIn("twitch");
  const holder = start("pause", "remove", "twitch");
  await paused();
  for (let attempt = 0; attempt < 20; attempt++)
    expect(() => signIn("kick")).toThrow(RegistryLockedError);
  go();
  expect(await holder.ended).toBe(0);
  expect(ids()).toEqual([]);
});

it("a write that changes nothing needs no lock", () => {
  signIn("twitch");
  mkdirSync(lock);
  writeFileSync(join(lock, "someone.json"), "");
  expect(signOutAccount(dir, "kick")).toBe(false);
  const identity = { userId: "42", checkedAt: "2000-01-01T00:00:00.000Z" };
  recordIdentity(dir, "twitch", identity, {});
  recordIdentity(dir, "twitch-2", { ...identity, checkedAt: "2999-01-01T00:00:00.000Z" }, {});
  expect(() => signOutAccount(dir, "twitch")).toThrow(lock);
});
