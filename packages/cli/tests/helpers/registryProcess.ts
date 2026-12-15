import fs, { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import {
  type CheckedIdentity,
  recordIdentity,
  removeAccount,
  retryWhileLocked,
  signInAccount,
} from "../../src/accountRegistry";

// One process of accountRegistryLock.test.ts, which bundles and starts it:
// `node <bundle> <authDir> <stop> <action> [argument]`. `stop` says what happens
// right before the registry's file is replaced: "pause" until the file `go`
// exists, "die", or "run" on.
const [authDir, stop, action, argument = ""] = process.argv.slice(2) as string[];

const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (basename(String(to)) === "credentials.json") {
    if (stop === "die") process.kill(process.pid, "SIGKILL");
    if (stop === "pause" && !existsSync(join(authDir!, "go"))) {
      writeFileSync(join(authDir!, "paused"), "");
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(join(authDir!, "go"))) Atomics.wait(sleeper, 0, 0, 5);
    }
  }
  rename(from, to);
};
syncBuiltinESMExports();

const signIn = (id: string) =>
  retryWhileLocked(() =>
    id.startsWith("kick")
      ? signInAccount(authDir!, id, "kick", { kick: { sessionToken: id } }, undefined, {})
      : signInAccount(authDir!, id, "twitch", { twitch: { authToken: id } }, undefined, {}),
  );

switch (action) {
  case "identity": {
    const identity: CheckedIdentity = { userId: "42", checkedAt: "2999-01-01T00:00:00.000Z" };
    // As the supervisor does: a write that cannot get its turn is skipped.
    recordIdentity(authDir!, "twitch", identity, {});
    break;
  }
  case "remove":
    await retryWhileLocked(() => removeAccount(authDir!, argument));
    break;
  case "sign-in":
    await signIn(argument);
    break;
  case "many":
    for (let number = 2; number < 32; number++) await signIn(`${argument}-${number}`);
    break;
}
