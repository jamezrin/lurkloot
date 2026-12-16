// Exercise the packaged CLI and UI in isolation, without real accounts or
// network access to either platform. Never write test data into APK assets.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = await mkdtemp(join(tmpdir(), "lurkloot-android-"));
try {
  await cp("build/assets", dir, { recursive: true });
  const child = spawn(process.execPath, ["start.cjs"], {
    cwd: dir,
    env: { HOME: dir },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    let ready;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        ready = JSON.parse(await readFile(join(dir, "ready.json"), "utf8"));
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await delay(100);
      }
    }
    assert.ok(ready, "CLI did not signal readiness");
    const { url, token } = ready;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.match(token, /^[a-f0-9]{64}$/);
    const html = await (await fetch(url)).text();
    assert.ok(!html.includes(token));
    const assets = [...html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g)];
    assert.ok(assets.length >= 2);
    for (const [, path] of assets) {
      const response = await fetch(new URL(path, url));
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    const accounts = new URL("v1/accounts", url);
    assert.equal((await fetch(accounts)).status, 401);
    const response = await fetch(accounts, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).serverPreferences, true);
    execFileSync(
      "java",
      ["-ea", "-cp", "build/tests:build/json.jar", "com.jamezrin.lurkloot.ControlPlaneTest"],
      {
        env: { ...process.env, TEST_URL: url, TEST_TOKEN: token },
      },
    );
    child.kill("SIGTERM");
    const limit = setTimeout(() => child.kill("SIGKILL"), 10000);
    const [code] = await exited;
    clearTimeout(limit);
    assert.equal(code, 0);
    console.log("Android bundle passed startup, UI, authentication and shutdown checks.");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
