// Installs the desktop app from its .dmg on a macOS runner and drives it the way a person would:
// first start, closing and reopening the window, the tray, launch at startup, and quitting. It is
// the stand-in for a hands-on test, since no maintainer has a Mac.
//
//   node packages/desktop/scripts/smokeMacos.mjs --dmg <file.dmg> --out <folder for logs>
//
// CI only (build-desktop-installers.yml). It replaces /Applications/Lurkloot.app and deletes the
// app's data, so it refuses to run anywhere else. It signs in to nothing: the app farms with no
// account. The runner image lets its shell control other apps, which clicking the tray and the
// window's buttons needs.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { dmg: { type: "string" }, out: { type: "string" } } });
if (process.platform !== "darwin" || process.env.CI !== "true") {
  throw new Error(
    "smokeMacos.mjs replaces the installed app and deletes its data; it only runs on a macOS CI runner",
  );
}
if (!values.dmg || !values.out) throw new Error("--dmg and --out are required");

const APP = "/Applications/Lurkloot.app";
const ID = "name.jamezrin.lurkloot";
const DATA = join(homedir(), "Library/Application Support", ID);
const SERVE_LOG = join(homedir(), "Library/Logs", ID, "serve.log");
const LAUNCH_AGENT = join(homedir(), "Library/LaunchAgents", `${ID}.plist`);
const out = values.out;
mkdirSync(out, { recursive: true });

const run = (command, ...args) =>
  execFileSync(command, args, { encoding: "utf8", timeout: 60_000 });
const jxa = (script) => run("osascript", "-l", "JavaScript", "-e", script).trim();
const appleScript = (script) => run("osascript", "-e", script).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, check, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`timed out after ${seconds}s waiting for ${what}`);
    await sleep(500);
  }
}

/** Every process running from the installed app: the shell, serve and cycletls. */
function processes() {
  return run("ps", "-axo", "pid=,command=")
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match?.[2].startsWith(`${APP}/`))
    .map(([, pid, command]) => ({ pid: Number(pid), command: command.slice(APP.length + 1) }));
}
const shell = () => processes().find(({ command }) => command.startsWith("Contents/MacOS/"));
const serve = () => processes().find(({ command }) => /sidecar\/lurkloot serve/.test(command));
const cycletls = () => processes().find(({ command }) => /cycletls\/cycletls/.test(command));

/** The app's ordinary windows now on screen. */
function windows() {
  const pid = shell()?.pid;
  if (!pid) return [];
  const listed = jxa(`
    ObjC.import("CoreGraphics");
    const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
    JSON.stringify(all.filter((w) => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowLayer === 0));
  `);
  return JSON.parse(listed);
}

/** Whether the app has a Dock icon: 0 is NSApplicationActivationPolicyRegular, 1 is Accessory. */
const inDock = () =>
  jxa(`
    ObjC.import("AppKit");
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("${ID}");
    String(apps.js.length > 0 && Number(apps.js[0].activationPolicy) === 0);
  `) === "true";

const log = () => (existsSync(SERVE_LOG) ? readFileSync(SERVE_LOG, "utf8") : "");
/** serve's port from its ready line; the log starts afresh on each launch. */
const servePort = () => /"event":"ready".*?:(\d+)\//.exec(log())?.[1];

/** Whether the page is talking to serve, from a web view process rather than the shell. */
function pageConnected(port) {
  try {
    return run("lsof", "-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fc")
      .split("\n")
      .some((line) => /^ccom\.apple\.Web/.test(line));
  } catch {
    return false;
  }
}

function screenshot(name) {
  try {
    run("screencapture", "-x", join(out, `${name}.png`));
  } catch (error) {
    console.log(`  (no screenshot: ${error.message.split("\n")[0]})`);
  }
}

const tray = `tell application "System Events" to tell (first process whose bundle identifier is "${ID}")`;
async function clickTray(item) {
  // The icon has no menu until it is clicked, so it takes a real right-click where it sits. It is in
  // the app's last menu bar: the only one when the app has no Dock icon and so no menus of its own.
  const [x, y, width, height] = appleScript(`${tray}
    set {x, y} to position of menu bar item 1 of last menu bar
    set {w, h} to size of menu bar item 1 of last menu bar
    return (x as text) & " " & y & " " & w & " " & h
  end tell`)
    .split(" ")
    .map(Number);
  jxa(`
    ObjC.import("CoreGraphics");
    const at = $.CGPointMake(${x + width / 2}, ${y + height / 2});
    for (const type of [$.kCGEventRightMouseDown, $.kCGEventRightMouseUp]) {
      $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), type, at, $.kCGMouseButtonRight));
      delay(0.1);
    }
  `);
  await sleep(1500);
  screenshot(`tray-${item.toLowerCase().replaceAll(" ", "-")}`);
  try {
    appleScript(`with timeout of 10 seconds
      ${tray} to click menu item "${item}" of menu 1 of menu bar item 1 of last menu bar
    end timeout`);
  } catch (error) {
    // Typing an item's name selects it in an open menu.
    console.log(`  (choosing "${item}" with the keyboard: ${error.message.split("\n").at(-2)})`);
    appleScript(`tell application "System Events"
      keystroke "${item}"
      delay 0.5
      key code 36
    end tell`);
  }
}

async function started({ hidden = false } = {}) {
  await until("the app to start", shell);
  await until("serve to start", serve);
  const port = await until("serve's ready line", servePort, 90);
  if (!hidden) {
    await until("a window", () => windows().length > 0);
    await until("the window's page to connect to serve", () => pageConnected(port));
  }
  return port;
}

/** Nothing left running, and serve stopped by itself rather than being killed. */
async function stopped() {
  await until("every process to exit", () => processes().length === 0, 30);
  const text = log();
  if (!/Input closed/.test(text)) throw new Error("serve did not stop through its closed input");
  if (/panicked|killing|killed/i.test(text)) throw new Error("serve was killed or crashed");
  // Each account has its own folder, and a platform nobody signed in to has one too.
  for (const account of ["twitch", "kick"]) {
    if (!existsSync(join(DATA, "state.json.accounts", account, "state.json")))
      throw new Error(`serve saved no state for ${account}`);
  }
}

/** Cmd+Q and the Dock's Quit both send the app this request. */
const requestQuit = () =>
  jxa(`
    ObjC.import("AppKit");
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("${ID}");
    apps.js.length > 0 && apps.js[0].terminate;
  `);

let failures = 0;
async function step(name, action) {
  try {
    await action();
    console.log(`ok      ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAILED  ${name}: ${error.message}`);
    console.log(`        running: ${JSON.stringify(processes().map(({ command }) => command))}`);
    screenshot(`failed-${failures}`);
  }
  if (existsSync(SERVE_LOG)) copyFileSync(SERVE_LOG, join(out, "serve.log"));
}

rmSync(APP, { recursive: true, force: true });
rmSync(DATA, { recursive: true, force: true });
rmSync(LAUNCH_AGENT, { force: true });
// The cycletls transport starts its helper at once, so quitting has one to leave behind.
mkdirSync(DATA, { recursive: true });
writeFileSync(
  join(DATA, "config.json"),
  `${JSON.stringify({ transport: "cycletls", settings: {} })}\n`,
);

await step("installs from the .dmg", () => {
  const mount = join(tmpdir(), "lurkloot-dmg");
  mkdirSync(mount, { recursive: true });
  run("hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, values.dmg);
  try {
    run("ditto", join(mount, "Lurkloot.app"), APP);
  } finally {
    run("hdiutil", "detach", mount);
  }
});

await step("starts, opens its window and loads the app from serve", async () => {
  run("open", "-a", APP);
  await started();
  await until("cycletls to start", cycletls);
  if (!inDock()) throw new Error("there is no Dock icon");
  await sleep(3000);
  screenshot("window");
});

await step("a second launch keeps one copy", async () => {
  run("open", "-n", "-a", APP);
  await sleep(4000);
  const shells = processes().filter(({ command }) => command.startsWith("Contents/MacOS/"));
  if (shells.length !== 1) throw new Error(`${shells.length} copies are running`);
});

await step("closing the window keeps farming", async () => {
  appleScript(`${tray} to click (first button of window 1 whose subrole is "AXCloseButton")`);
  await until("the window to go", () => windows().length === 0, 15);
  await until("the Dock icon to go", () => !inDock(), 15);
  await sleep(3000);
  if (!shell() || !serve()) throw new Error("the app stopped");
});

await step("opening the app again brings the window back", async () => {
  run("open", "-a", APP);
  await until("a window", () => windows().length > 0, 15);
  await until("the Dock icon", inDock, 15);
});

await step("Launch at startup adds the login item", async () => {
  await clickTray("Launch at startup");
  await until("the LaunchAgent", () => existsSync(LAUNCH_AGENT), 15);
  run("plutil", "-lint", LAUNCH_AGENT);
  copyFileSync(LAUNCH_AGENT, join(out, "launch-agent.plist"));
});

await step("Quit in the tray stops everything", async () => {
  await clickTray("Quit");
  await stopped();
  if (!/lurkloot serve exited \(exit status: 0\)/.test(log()))
    throw new Error("serve did not exit with status 0");
});

await step("the login item starts it in the tray with no window", async () => {
  // What launchd does with the file at sign-in.
  run("launchctl", "bootstrap", `gui/${process.getuid()}`, LAUNCH_AGENT);
  await started({ hidden: true });
  await sleep(5000);
  if (windows().length > 0) throw new Error("a window opened");
  if (inDock()) throw new Error("there is a Dock icon");
});

await step("Open Lurkloot in the tray opens the window", async () => {
  await clickTray("Open Lurkloot");
  await until("a window", () => windows().length > 0, 15);
  await until("the Dock icon", inDock, 15);
});

await step("turning Launch at startup off removes the login item", async () => {
  await clickTray("Launch at startup");
  await until("the LaunchAgent to go", () => !existsSync(LAUNCH_AGENT), 15);
});

await step("Cmd+Q and the Dock's Quit stop everything", async () => {
  requestQuit();
  await stopped();
});

await step("uninstalls by deleting the app, and keeps the data", () => {
  rmSync(APP, { recursive: true });
  if (!existsSync(join(DATA, "config.json"))) throw new Error("the config is gone");
});

console.log(failures === 0 ? "\nAll steps passed." : `\n${failures} step(s) failed.`);
process.exitCode = failures === 0 ? 0 : 1;
