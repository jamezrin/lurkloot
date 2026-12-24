import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, type Logger } from "../src/logger";
import { runLoop } from "../src/runtime/run";
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  LATEST_RELEASE_URL,
  startUpdateCheck,
  UPDATE_CHECK_ENV,
  type UpdateCheck,
  updateCheckEnabled,
} from "../src/runtime/updateCheck";
import type { DocumentStore } from "../src/runtimeStorage";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import { isNewerRelease, isReleaseVersion, releaseOfTag } from "../src/version";
import {
  accountsOn,
  idleTransport,
  loopStorage,
  memoryRuntimeStorage,
} from "./helpers/fakeFarming";
import { settingsDocument } from "./helpers/settings";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function recordingLogger() {
  const lines: Array<{ level: string; message: string }> = [];
  const log: Logger["log"] = (level, message) => void lines.push({ level, message });
  const logger: Logger = {
    level: "debug",
    log,
    debug: (message) => log("debug", message),
    info: (message) => log("info", message),
    warn: (message) => log("warn", message),
    error: (message) => log("error", message),
  };
  const shown = () => lines.filter(({ level }) => level !== "debug").map(({ message }) => message);
  return { logger, lines, shown };
}

const release = (tag: unknown, extra: object = {}) =>
  Response.json({ tag_name: tag, draft: false, prerelease: false, ...extra });

const answering = (answer: () => Response | Promise<Response>) =>
  vi.fn<typeof fetch>(async () => answer());

describe("release versions", () => {
  it.each([
    // [released, running, newer]
    ["2.0.0", "1.25.0", true],
    ["1.25.1", "1.25.0", true],
    ["1.26.0", "1.25.9", true],
    ["1.10.0", "1.9.0", true],
    ["1.25.0", "1.25.0", false],
    // Someone on a pre-release: not back to an older stable one, but on to its own.
    ["1.25.0", "2.0.0-rc.1", false],
    ["2.0.0", "2.0.0-rc.1", true],
    ["2.0.1", "2.0.0-rc.1", true],
    ["1.25.0", "2.0.0", false],
    // Build metadata does not order versions.
    ["2.0.0", "2.0.0+build.5", false],
    ["2.0.0", "2.0.0-rc.1+build.5", true],
    // Nothing to compare with.
    ["2.0.0", "0.0.0", false],
    ["2.0.0", "0.0.0-dev", false],
    ["2.0.0", "development", false],
    ["2.0.0", "", false],
  ])("%s for someone on %s is newer: %s", (released, running, newer) => {
    expect(isNewerRelease(released, running)).toBe(newer);
  });

  it("takes only a stable release tag", () => {
    expect(releaseOfTag("v2.0.0")).toBe("2.0.0");
    for (const tag of [
      "2.0.0",
      "v2.0",
      "v2.0.0-rc.1",
      "v02.0.0",
      "v2.0.0\n",
      " v2.0.0",
      "v2.0.0/../../../evil",
      "v2.0.0?x=https://evil.example",
      "v2.0.0\u001b[31m",
      "v99999999999999999999.0.0",
      "",
      undefined,
      null,
      7,
      ["v2.0.0"],
    ])
      expect(releaseOfTag(tag), String(tag)).toBeUndefined();
  });

  it("knows a build without a real version", () => {
    for (const version of ["1.25.0", "2.0.0", "2.0.0-rc.1"])
      expect(isReleaseVersion(version)).toBe(true);
    for (const version of ["", "0.0.0", "0.0.0-dev", "dev", "2.0", "unknown"])
      expect(isReleaseVersion(version)).toBe(false);
  });
});

describe("the switches", () => {
  it("checks unless the variable or the setting says no", () => {
    expect(updateCheckEnabled({}, {})).toBe(true);
    expect(updateCheckEnabled({ updateCheck: true }, { [UPDATE_CHECK_ENV]: "1" })).toBe(true);
    expect(updateCheckEnabled({}, { [UPDATE_CHECK_ENV]: "" })).toBe(true);
    expect(updateCheckEnabled({}, { [UPDATE_CHECK_ENV]: "0" })).toBe(false);
    expect(updateCheckEnabled({}, { [UPDATE_CHECK_ENV]: " False " })).toBe(false);
    expect(updateCheckEnabled({ updateCheck: false }, {})).toBe(false);
    // Either one is enough: neither turns the other back on.
    expect(updateCheckEnabled({ updateCheck: false }, { [UPDATE_CHECK_ENV]: "1" })).toBe(false);
    expect(updateCheckEnabled({ updateCheck: true }, { [UPDATE_CHECK_ENV]: "0" })).toBe(false);
  });

  it("refuses a value it does not know, as the other switches do", () => {
    expect(() => updateCheckEnabled({}, { [UPDATE_CHECK_ENV]: "no" })).toThrow(
      "LURKLOOT_UPDATE_CHECK must be 1 or 0",
    );
  });
});

describe("the update check", () => {
  let document: DocumentStore;
  const running: UpdateCheck[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-24T10:00:00.000Z") });
    document = memoryRuntimeStorage().updateCheck;
  });
  afterEach(async () => {
    await Promise.all(running.splice(0).map((check) => check.close()));
    vi.useRealTimers();
  });

  function start(
    fetchImpl: typeof fetch,
    { version = "1.25.0", logger = createLogger("error"), store = document } = {},
  ) {
    const check = startUpdateCheck({ version, document: store, logger, fetch: fetchImpl });
    running.push(check);
    return check;
  }

  it("asks GitHub once the start has settled, for nothing but the latest release", async () => {
    const asked = answering(() => release("v2.0.0"));
    const check = start(asked);
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS - 1);
    expect(asked).not.toHaveBeenCalled();
    expect(check.available()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toHaveBeenCalledTimes(1);
    const [url, init] = asked.mock.calls[0]!;
    expect(url).toBe("https://api.github.com/repos/jamezrin/lurkloot/releases/latest");
    expect(LATEST_RELEASE_URL).toBe(url);
    // The whole request: no version, no cookie, no token, no id.
    expect(init).toEqual({
      headers: { accept: "application/vnd.github+json", "user-agent": "lurkloot" },
      credentials: "omit",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(check.available()).toEqual({
      version: "2.0.0",
      notesUrl: "https://github.com/jamezrin/lurkloot/releases/tag/v2.0.0",
    });
  });

  it("builds the link itself, whatever the answer says", async () => {
    const { logger, lines } = recordingLogger();
    const evil = "https://evil.example/";
    const check = start(
      answering(() => release("v2.0.0", { html_url: evil, name: evil, body: evil, url: evil })),
      { logger },
    );
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(JSON.stringify([check.available(), lines, await document.read()])).not.toContain("evil");
  });

  it("logs a newer version once, however often it finds it, and the next one again", async () => {
    const { logger, shown } = recordingLogger();
    let tag = "v2.0.0";
    const asked = answering(() => release(tag));
    const check = start(asked, { logger });
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(asked.mock.calls.length).toBeGreaterThan(5);
    expect(asked.mock.calls.length).toBeLessThanOrEqual(3 * 3 + 1);
    expect(shown()).toEqual([
      "Lurkloot 2.0.0 is out, and this is 1.25.0. What changed: https://github.com/jamezrin/lurkloot/releases/tag/v2.0.0",
    ]);
    tag = "v2.0.1";
    await vi.advanceTimersByTimeAsync(DAY);
    expect(shown()).toHaveLength(2);
    expect(shown()[1]).toContain("Lurkloot 2.0.1 is out");
    expect(check.available()?.version).toBe("2.0.1");
  });

  it("knows the last answer after a restart, and neither asks nor logs again", async () => {
    const first = start(answering(() => release("v2.0.0")));
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    await first.close();

    const { logger, shown } = recordingLogger();
    const asked = answering(() => release("v2.0.0"));
    const second = start(asked, { logger });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.available()?.version).toBe("2.0.0");
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS * 5);
    expect(asked).not.toHaveBeenCalled();
    // It goes on with what is left of the wait, not a whole new one.
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - FIRST_CHECK_DELAY_MS * 5);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual([]);
    await second.close();

    // Updated: what was newer before is what runs now.
    const updated = start(asked, { version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(0);
    expect(updated.available()).toBeUndefined();
  });

  it("logs a version that ran here before, once the user is back on an older one", async () => {
    const asked = answering(() => release("v2.0.0"));
    const newest = start(asked, { version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    await newest.close();

    const { logger, shown } = recordingLogger();
    for (let restart = 0; restart < 3; restart += 1) {
      const older = start(asked, { logger });
      await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
      expect(older.available()?.version).toBe("2.0.0");
      await older.close();
    }
    // What is known is enough: it does not take another request.
    expect(asked).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual([expect.stringContaining("Lurkloot 2.0.0 is out, and this is 1.25.0")]);
  });

  it("logs a version once although it could not save that at first", async () => {
    let failing = true;
    const store: DocumentStore = {
      read: () => document.read(),
      // The time of the check is saved, and then the disk is full.
      write: async (value) => {
        if (failing && (value as { latest?: string }).latest) throw new Error("ENOSPC");
        await document.write(value);
      },
    };
    const asked = answering(() => release("v2.0.0"));
    const { logger, shown } = recordingLogger();
    for (let restart = 0; restart < 3; restart += 1) {
      const check = start(asked, { logger, store });
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
      // The app says so all the same.
      expect(check.available()?.version).toBe("2.0.0");
      await check.close();
    }
    expect(shown().length).toBeLessThanOrEqual(1);
    failing = false;
    for (let restart = 0; restart < 3; restart += 1) {
      const check = start(asked, { logger, store });
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
      await check.close();
    }
    expect(shown()).toEqual([expect.stringContaining("Lurkloot 2.0.0 is out")]);
  });

  it.each([
    ["an answer", () => release("v2.0.0")],
    ["a failure", () => Promise.reject(new TypeError("fetch failed"))],
  ])("asks a few times a day when a container restarts all day, with %s", async (_, answer) => {
    const asked = answering(answer);
    for (let elapsed = 0; elapsed < 2 * DAY; elapsed += 90_000) {
      const check = start(asked);
      await vi.advanceTimersByTimeAsync(90_000);
      await check.close();
    }
    expect(asked.mock.calls.length).toBeGreaterThan(0);
    expect(asked.mock.calls.length).toBeLessThanOrEqual(2 * 3 + 1);
  });

  it("never asks when it cannot keep the time of the check", async () => {
    const asked = answering(() => release("v2.0.0"));
    const { logger, shown } = recordingLogger();
    const full = { read: async () => undefined, write: () => Promise.reject(new Error("ENOSPC")) };
    start(asked, { store: full, logger });
    const unreadable = {
      read: () => Promise.reject(new Error("EACCES")),
      write: async () => undefined,
    };
    start(asked, { store: unreadable, logger });
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(asked).not.toHaveBeenCalled();
    expect(shown()).toEqual([]);
  });

  it.each([
    ["damaged", () => Promise.reject(new SyntaxError("Unexpected end of JSON input"))],
    ["of another shape", async () => ({ value: ["no"], savedAt: "" })],
    [
      "from a clock that was ahead",
      async () => ({ value: { checkedAt: "2031-01-01T00:00:00.000Z" }, savedAt: "" }),
    ],
    ["with a made-up version", async () => ({ value: { latest: "9.9.9/evil" }, savedAt: "" })],
  ])("starts over from a record that is %s", async (_, read) => {
    const written: unknown[] = [];
    const asked = answering(() => release("v2.0.0"));
    const check = start(asked, {
      store: { read, write: async (value) => void written.push(value) },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(check.available()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(written.at(-1)).toEqual({
      checkedAt: "2026-12-24T10:01:00.000Z",
      latest: "2.0.0",
      announced: "2.0.0",
    });
  });

  it.each([
    ["offline", () => Promise.reject(new TypeError("fetch failed"))],
    ["rate limited", () => Response.json({ message: "rate limit" }, { status: 403 })],
    ["not found", () => Response.json({ message: "Not Found" }, { status: 404 })],
    ["no JSON", () => new Response("<html>\nsign in to the hotel network</html>")],
    ["no release", () => Response.json([])],
    ["null", () => Response.json(null)],
    ["a pre-release", () => release("v3.0.0", { prerelease: true })],
    ["a draft", () => release("v3.0.0", { draft: true })],
    ["a pre-release tag", () => release("v3.0.0-rc.1")],
    ["no tag", () => release(undefined)],
    ["a crafted tag", () => release("v3.0.0\u001b[2K https://evil.example")],
  ])("keeps quiet and what it knew when GitHub answers %s", async (_, answer) => {
    await document.write({ checkedAt: "2026-12-20T00:00:00.000Z", latest: "2.0.0" });
    const { logger, lines, shown } = recordingLogger();
    const check = start(answering(answer), { logger });
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(shown()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.message).toMatch(/^Could not check for a new version: [^\n\u001b]+$/);
    expect(lines[0]?.message).not.toMatch(/evil|hotel/);
    expect(check.available()?.version).toBe("2.0.0");
  });

  it("gives up on an answer that does not come, and tries again later", async () => {
    const { logger, lines } = recordingLogger();
    const signals: AbortSignal[] = [];
    const asked = vi.fn<typeof fetch>((_url, init) => {
      signals.push(init!.signal!);
      return new Promise(() => {});
    });
    start(asked, { logger });
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + 30_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(lines.map(({ level }) => level)).toEqual(["debug"]);
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("stops at once in the middle of a request, and does nothing after it", async () => {
    const { logger, lines } = recordingLogger();
    let signal: AbortSignal | undefined;
    const asked = vi.fn<typeof fetch>((_url, init) => {
      signal = init!.signal!;
      return new Promise(() => {});
    });
    const check = start(asked, { logger });
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(asked).toHaveBeenCalledTimes(1);
    // No timer moves: closing waits for none.
    await check.close();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it("does nothing at all in a build with no real version", async () => {
    const store = { read: vi.fn(async () => undefined), write: vi.fn(async () => undefined) };
    const asked = answering(() => release("v2.0.0"));
    for (const version of ["0.0.0", "development", ""]) start(asked, { version, store });
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(asked).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();
  });
});

it("follows no redirect", async () => {
  const visited: string[] = [];
  const server = createServer((request, response) => {
    visited.push(request.url ?? "");
    if (request.url === "/latest") response.writeHead(302, { location: "/elsewhere" }).end();
    else response.end(JSON.stringify({ tag_name: "v9.9.9" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const { logger, lines } = recordingLogger();
  // The real fetch, with the options of the check.
  const check = startUpdateCheck({
    version: "1.25.0",
    document: memoryRuntimeStorage().updateCheck,
    logger,
    fetch: (_url, init) => fetch(`http://127.0.0.1:${port}/latest`, init),
  });
  try {
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]?.level).toBe("debug");
    expect(visited).toEqual(["/latest"]);
    expect(check.available()).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await check.close();
    server.close();
  }
});

describe("the check in the farming loop", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const loop = (options: Partial<Parameters<typeof runLoop>[0]>) =>
    runLoop({
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath: "/nonexistent/state.json",
      storage: loopStorage(),
      ...accountsOn(idleTransport(), ["twitch", "kick"]),
      logger: createLogger("error"),
      checkCredentialAvailability: async () => ({ status: "available" }),
      ...options,
    });

  it("farms on and shuts down while GitHub never answers, and asks once for all accounts", async () => {
    vi.useFakeTimers();
    const asked = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const transport = idleTransport();
    const refresh = vi.spyOn(transport.adapters.twitch, "refreshCampaigns");
    const stop = new AbortController();
    const done = loop({
      ...accountsOn(transport, ["twitch", "twitch-2", "kick"]),
      updateCheck: { version: "1.25.0", fetch: asked },
      stopSignal: stop.signal,
    });
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(asked).toHaveBeenCalledTimes(1);
    const before = refresh.mock.calls.length;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(refresh.mock.calls.length).toBeGreaterThan(before);
    expect(asked).toHaveBeenCalledTimes(1);
    stop.abort("done");
    await vi.advanceTimersByTimeAsync(0);
    await done;
  });

  it("asks nothing when it is off, and in a single tick", async () => {
    vi.useFakeTimers();
    const global = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("not here"));
    const asked = answering(() => release("v2.0.0"));
    try {
      const stop = new AbortController();
      const done = loop({ stopSignal: stop.signal });
      await vi.advanceTimersByTimeAsync(3 * FIRST_CHECK_DELAY_MS);
      stop.abort("done");
      await vi.advanceTimersByTimeAsync(0);
      await done;
      const once = loop({ once: true, updateCheck: { version: "1.25.0", fetch: asked } });
      await vi.advanceTimersByTimeAsync(3 * FIRST_CHECK_DELAY_MS);
      await once;
      expect(global).not.toHaveBeenCalled();
      expect(asked).not.toHaveBeenCalled();
    } finally {
      global.mockRestore();
    }
  });
});
