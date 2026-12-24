import { jsonDocument } from "../src/jsonStorage";
import { stateSidecarPath } from "../src/storage";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { EngineEvent, EventEmitter } from "@lurkloot/shared/events";
import { createLogger } from "../src/logger";
import {
  createDiagnosticsHistory,
  DIAGNOSTICS_LIMIT,
  DIAGNOSTICS_WRITE_INTERVAL_MS,
  diagnosticCredentialValues,
  exportCliDiagnostics,
  knownNames,
  loadDiagnostics,
  withoutUsernames,
} from "../src/runtime/diagnostics";
import {
  exportAccountDiagnostics,
  UnknownDiagnosticsAccountError,
} from "../src/runtime/diagnosticsExport";
import { openRuntimeReader, openRuntimeStorage, type StorageBackend } from "../src/runtimeStorage";
import { mergeSchedulerState } from "@lurkloot/core/defaults";
import type { Account } from "../src/accountRegistry";
import { accountRoutes } from "../src/runtime/accountRoutes";
import { runLoop } from "../src/runtime/run";
import { serveLoop } from "../src/runtime/serve";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { type CliSettingsDocument, parseSettingsDocument } from "../src/settingsDocument";
import {
  accountFile,
  accountsOn,
  fakeSupervisor,
  idleTransport,
  loopStorage,
  noCredentials,
} from "./helpers/fakeFarming";
import { settingsDocument } from "./helpers/settings";

let dir: string;
let statePath: string;
const historyStore = () => jsonDocument(stateSidecarPath(statePath, "diagnostics"));
const logger = createLogger("error");
const at = "2026-11-19T00:00:00.000Z";
const diagnostic = (message: string): Extract<EngineEvent, { category: "diagnostic" }> => ({
  category: "diagnostic",
  platform: "twitch",
  level: "debug",
  emittedAt: at,
  message,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lurkloot-diagnostics-"));
  statePath = join(dir, "custom-state.json");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("CLI diagnostics", () => {
  it("includes both the stored and wire forms of an encoded Kick credential", () => {
    const token = "12345%7Ctest-kick-session";
    expect(diagnosticCredentialValues({ kick: { sessionToken: token } })).toEqual(
      expect.arrayContaining([token, "12345|test-kick-session"]),
    );
    expect(diagnosticCredentialValues({ kick: { sessionToken: "%broken" } })).toContain("%broken");
  });

  it("exports a bounded buffer in order and keeps it beside a custom state file", async () => {
    const history = await createDiagnosticsHistory(historyStore(), logger);
    history.append(Array.from({ length: DIAGNOSTICS_LIMIT }, (_, i) => diagnostic(`record ${i}`)));
    history.append([diagnostic("next"), diagnostic("newest")]);
    await history.close();
    const { events: persisted } = await loadDiagnostics(historyStore());
    expect(persisted).toEqual(history.recent());
    expect(persisted).toHaveLength(DIAGNOSTICS_LIMIT);
    expect(persisted[0].message).toBe("newest");
    expect(persisted.at(-1)?.message).toBe("record 2");
    if (process.platform !== "win32") {
      expect((await stat(stateSidecarPath(statePath, "diagnostics"))).mode & 0o777).toBe(0o600);
    }
  });

  it("drains pending writes and ignores a late report after closing", async () => {
    const history = await createDiagnosticsHistory(historyStore(), logger);
    history.append([diagnostic("before shutdown")]);
    const closed = history.close();
    history.append([diagnostic("late report")]);
    await closed;
    expect((await loadDiagnostics(historyStore())).events.map((event) => event.message)).toEqual([
      "before shutdown",
    ]);
  });

  it("coalesces updates within the write interval and flushes pending rows on close", async () => {
    vi.useFakeTimers();
    try {
      const history = await createDiagnosticsHistory(historyStore(), logger);
      const messagesOnDisk = async () =>
        (await loadDiagnostics(historyStore())).events.map((event) => event.message);
      history.append([diagnostic("first")]);
      await vi.waitFor(async () => expect(await messagesOnDisk()).toEqual(["first"]));
      history.append([diagnostic("second")]);
      history.append([diagnostic("third")]);
      expect(history.recent().map((event) => event.message)).toEqual(["third", "second", "first"]);
      expect(await messagesOnDisk()).toEqual(["first"]);
      await vi.advanceTimersByTimeAsync(DIAGNOSTICS_WRITE_INTERVAL_MS);
      await vi.waitFor(async () =>
        expect(await messagesOnDisk()).toEqual(["third", "second", "first"]),
      );
      expect(
        (await readFile(stateSidecarPath(statePath, "diagnostics"), "utf8")).trimEnd(),
      ).not.toContain("\n");
      history.append([diagnostic("last")]);
      expect(await messagesOnDisk()).not.toContain("last");
      await history.close();
      expect(await messagesOnDisk()).toEqual(["last", "third", "second", "first"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("exports engine diagnostics from run even at error log level", async () => {
    await runLoop({
      statePath,
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      ...accountsOn(idleTransport()),
      logger,
      once: true,
    });
    const { events } = await loadDiagnostics(
      jsonDocument(accountFile(statePath, "twitch", "diagnostics")),
    );
    expect(events.some((event) => event.level === "debug")).toBe(true);
    expect(await readFile(accountFile(statePath, "twitch", "state"), "utf8")).not.toContain(
      '"events"',
    );
  });

  it.each(["SIGTERM", "stdin EOF"])("persists the last teardown diagnostic on %s", async (stop) => {
    const input = new PassThrough();
    const transport = idleTransport();
    const createAdapter = transport.createAdapter;
    let emitKickDiagnostic: EventEmitter | undefined;
    transport.createAdapter = (platform, emit, settings) => {
      if (platform === "kick") emitKickDiagnostic = emit;
      return createAdapter(platform, emit, settings);
    };
    vi.mocked(transport.dispose).mockImplementation(async () => {
      emitKickDiagnostic?.({
        ...diagnostic("Final teardown report"),
        platform: "kick",
        code: "kick_fetch_summary",
      });
    });
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      describeCredentials: noCredentials,
      appRoot: null,
      exitWithInput: input,
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath,
      storage: loopStorage({ diagnostics: historyStore() }, "kick"),
      checkCredentialAvailability: async () => ({ status: "available" }),
      ...accountsOn(transport, ["kick"]),
      logger,
    });
    try {
      await vi.waitFor(() => expect(emitKickDiagnostic).toBeDefined());
    } finally {
      if (stop === "SIGTERM") process.emit("SIGTERM");
      else input.end();
      await running;
      input.destroy();
    }
    const { events } = await loadDiagnostics(historyStore());
    expect(events[0]?.message).toBe("Final teardown report");
  });

  // The caller only knows the config as it was at the start, and the address of
  // a user's own server has no shape the shared redaction could know (#1450).
  it("keeps out a notification channel's address that was saved after the start", async () => {
    const address = "https://hooks.example/lurkloot/s3cr3t-path";
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({ settings: { notifications: { webhook: { url: address } } } }),
    );
    const transport = idleTransport();
    const createAdapter = transport.createAdapter;
    let emitDiagnostic: EventEmitter | undefined;
    transport.createAdapter = (platform, emit, settings) => {
      if (platform === "kick") emitDiagnostic = emit;
      return createAdapter(platform, emit, settings);
    };
    vi.mocked(transport.dispose).mockImplementation(async () => {
      emitDiagnostic?.({
        ...diagnostic(`Failed at ${address}`),
        platform: "kick",
        code: "kick_fetch_summary",
      });
    });
    const running = serveLoop({
      binding: { host: "127.0.0.1", port: 0 },
      describeCredentials: noCredentials,
      appRoot: null,
      configPath,
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      statePath,
      storage: loopStorage({ diagnostics: historyStore() }, "kick"),
      checkCredentialAvailability: async () => ({ status: "available" }),
      ...accountsOn(transport, ["kick"]),
      logger,
    });
    await vi.waitFor(() => expect(emitDiagnostic).toBeDefined());
    process.emit("SIGTERM");
    await running;
    const { events } = await loadDiagnostics(historyStore());
    expect(events.map(({ message }) => message)).toContain("[redacted]");
    expect(JSON.stringify(events)).not.toContain("s3cr3t-path");
  });

  it("uses a readable report when the diagnostics file is missing or corrupt", async () => {
    expect(await loadDiagnostics(historyStore())).toEqual({ events: [] });
    await writeFile(stateSidecarPath(statePath, "diagnostics"), "{broken");
    expect(await loadDiagnostics(historyStore())).toEqual({ events: [] });
  });

  it("retries a failed snapshot on close without another append", async () => {
    const path = stateSidecarPath(statePath, "diagnostics");
    await mkdir(path);
    const onWarn = vi.fn();
    const history = await createDiagnosticsHistory(historyStore(), { ...logger, warn: onWarn });
    history.append([diagnostic("before recovery")]);
    await vi.waitFor(() => expect(onWarn).toHaveBeenCalledOnce());
    expect(history.recent().map((event) => event.message)).toEqual(["before recovery"]);

    await rm(path, { recursive: true });
    await history.close();
    expect((await loadDiagnostics(historyStore())).events.map((event) => event.message)).toEqual([
      "before recovery",
    ]);
  });

  it("includes global diagnostics and filters the other platform in a serve export", async () => {
    const history = await createDiagnosticsHistory(historyStore(), logger);
    history.append([
      { ...diagnostic("global event"), platform: undefined },
      { ...diagnostic("kick event"), platform: "kick" },
      diagnostic("twitch event"),
    ]);
    await history.close();
    const result = exportCliDiagnostics({
      snapshot: { state: DEFAULT_STATE, settings: toEngineSettings(DEFAULT_CLI_SETTINGS) },
      events: history.recent(),
      platform: "twitch",
      history: { source: "live buffer" },
    });
    expect(result.events.map((event) => event.message)).toEqual(["twitch event", "global event"]);
    expect(result.report).not.toContain("kick event");
    expect(result.report.indexOf("global event")).toBeLessThan(
      result.report.indexOf("twitch event"),
    );
  });

  it("excludes credentials from events, persisted history and report context", async () => {
    const secrets = [
      "test-twitch-auth-3434",
      "test-kick-session-4545",
      "test-kasada-session-5656",
      "test-serve-access-6767",
    ];
    const [twitch, kick, kasada, serve] = secrets;
    const history = await createDiagnosticsHistory(historyStore(), logger, () => secrets);
    history.append([
      diagnostic("Discovery completed"),
      {
        ...diagnostic(`Unexpected response: ${twitch} ${kick} ${kasada} ${serve}`),
        code: serve,
        data: { authorization: kick, authToken: twitch, "KP_UIDz-ssn": kasada, cookie: kick },
      },
      diagnostic("AUTHORIZATION: Bearer unknown-header-value"),
      diagnostic('{"Cookie":"unknown-cookie-value; other=unknown-second-cookie"}'),
      diagnostic("KP_UIDz-ssn=unknown-kasada-value"),
      diagnostic("Requested https://test.invalid/path?access_token=unknown-query-token"),
      diagnostic("Sent PASS oauth:unknown-irc-value"),
      diagnostic("Unexpected integrity v4.local.unknown-integrity-value"),
      diagnostic("Received auth-token unknown-twitch-value"),
    ]);
    await history.close();

    const state = structuredClone(DEFAULT_STATE);
    Object.assign(state, { credentials: { twitch, kick, kasada, serve } });
    Object.assign(state.authHealth.twitch, {
      status: "healthy",
      accountId: twitch,
      message: { key: "authHealthy", values: { reference: kasada } },
    });
    Object.assign(state.sessions.twitch, { status: "watching", message: kick });
    state.farmingSessions = { twitch: { id: serve, startedAt: at } };
    const settings = toEngineSettings(DEFAULT_CLI_SETTINGS);
    Object.assign(settings, { serveToken: serve, authorization: twitch });
    settings.platform.twitch.watchlistChannels = [kick];
    const { events } = await loadDiagnostics(historyStore());
    const result = exportCliDiagnostics({
      snapshot: { state, settings },
      events,
      platform: "twitch",
      history: { source: "live buffer" },
    });
    const persisted = await readFile(stateSidecarPath(statePath, "diagnostics"), "utf8");
    for (const payload of [persisted, JSON.stringify(result)]) {
      for (const forbidden of [
        ...secrets,
        "unknown-",
        "authorization",
        "cookie",
        "KP_UIDz",
        "authToken",
        "serveToken",
      ]) {
        expect(payload.toLowerCase()).not.toContain(forbidden.toLowerCase());
      }
    }
    expect(result.report).toContain("Discovery completed");
    expect(result.report).toContain("auth status: healthy");
    expect(result.report).toContain("status: watching");
    expect(result.report).toContain(`farming started at: ${at}`);
  });
});

it("never writes an empty base over diagnostics it could not read", async () => {
  const doc = historyStore();
  const old = await createDiagnosticsHistory(doc, logger);
  old.append([diagnostic("old")]);
  await old.close();
  vi.spyOn(doc, "read").mockRejectedValueOnce(new Error("locked"));
  const next = await createDiagnosticsHistory(doc, logger);
  next.append([diagnostic("new")]);
  await next.close();
  expect((await loadDiagnostics(doc)).events.map((e) => e.message)).toEqual(["new", "old"]);
});

const account = (id: string, login?: string, userId?: string): Account => ({
  id,
  platform: id.startsWith("kick") ? "kick" : "twitch",
  ...(login ? { login } : {}),
  ...(userId ? { userId } : {}),
  recorded: true,
});

describe("withoutUsernames", () => {
  const owl = [account("twitch", "nightowl", "4711")];

  it("replaces whole words in any case and leaves longer words alone", () => {
    expect(withoutUsernames("Watching NightOwl's page", owl)).toBe("Watching twitch's page");
    expect(withoutUsernames("nightowls and anightowl and night_owl", owl)).toBe(
      "nightowls and anightowl and night_owl",
    );
    expect(withoutUsernames("user 4711, id 47110", owl)).toBe("user twitch, id 47110");
  });

  it("takes the longest name first and replaces in one pass", () => {
    const names = [account("twitch", "owl"), account("kick", "nightowl")];
    expect(withoutUsernames("nightowl and owl", names)).toBe("kick and twitch");
    // A login equal to another account's id is not replaced twice.
    const swapped = [account("twitch", "twitch-2"), account("twitch-2", "nightowl")];
    expect(withoutUsernames("twitch-2 and nightowl", swapped)).toBe("twitch and twitch-2");
  });

  it("takes the user id out of a claim instance id", () => {
    expect(withoutUsernames("claimed 12345#campaign#drop", [account("twitch", "o", "12345")])).toBe(
      "claimed twitch#campaign#drop",
    );
  });

  it("escapes regex characters and takes hyphenated slugs", () => {
    const names = [account("kick", "a.b+c(d)"), account("kick-2", "my-slug")];
    expect(withoutUsernames("a.b+c(d) axb+c(d) my-slug", names)).toBe("kick axb+c(d) kick-2");
    expect(withoutUsernames("nothing", [account("twitch")])).toBe("nothing");
  });

  it("gathers names from the registry and from every stored authHealth", () => {
    const state = mergeSchedulerState(undefined);
    state.authHealth.kick = { status: "healthy", login: "slug", accountId: "99099" };
    const names = knownNames(
      [account("twitch", "nightowl")],
      [{ account: account("kick"), state }],
    );
    expect(withoutUsernames("nightowl slug 99099", names)).toBe("twitch kick kick");
  });

  it("still knows the name of an account that was signed out since", () => {
    const state = mergeSchedulerState({
      problemAlerts: { kick: { account: { id: "99099", login: "slug" } } },
    });
    state.authHealth.kick = { status: "invalid_credentials" };
    const names = knownNames([], [{ account: account("kick"), state }]);
    expect(withoutUsernames("slug 99099", names)).toBe("kick kick");
  });
});

describe("diagnostics export per account", () => {
  const owl = account("twitch", "nightowl", "4711");
  const slug = account("kick", "kickslug", "99099");
  const settings = settingsDocument(DEFAULT_CLI_SETTINGS);
  const shown = toEngineSettings(DEFAULT_CLI_SETTINGS);
  const row = (message: string, platform?: "twitch" | "kick") => ({
    id: message,
    at,
    category: "diagnostic",
    level: "info",
    message,
    ...(platform ? { platform } : {}),
  });
  const reading = (...accounts: Account[]) => ({ accounts, lookupFailed: false });

  async function exportWith(
    backend: StorageBackend,
    accounts: Account[],
    options: {
      account?: string;
      removedAt?: Record<string, string>;
      settings?: CliSettingsDocument;
    } = {},
  ) {
    const storage = await openRuntimeReader(backend, statePath, join(dir, "config.json"));
    try {
      return await exportAccountDiagnostics({
        reading: reading(...accounts),
        storage,
        removedAt: (id) => options.removedAt?.[id],
        settings: options.settings ?? settings,
        secrets: [],
        accountId: options.account,
      });
    } finally {
      await storage.close();
    }
  }

  async function writeOld(backend: StorageBackend) {
    const storage = await openRuntimeStorage(backend, statePath, join(dir, "config.json"));
    const state = mergeSchedulerState(undefined);
    state.authHealth.twitch = { status: "healthy", login: "nightowl", accountId: "4711" };
    state.authHealth.kick = { status: "healthy", login: "kickslug", accountId: "99099" };
    await storage.state.save(state);
    await storage.diagnostics.write([
      row("kick said kickslug", "kick"),
      row("Watching NightOwl", "twitch"),
      row("global mentions 4711 and kickslug"),
    ]);
    await storage.close();
  }

  it.each(["json", "sqlite"] as const)("prints one report per account (%s)", async (backend) => {
    await writeOld(backend);
    const { text } = await exportWith(backend, [owl, slug]);
    expect(text.indexOf("Account: twitch\n")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Account: kick\n")).toBeGreaterThan(text.indexOf("Account: twitch\n"));
    const [twitchPart, kickPart] = text.split("Account: kick\n");
    expect(twitchPart).toContain("Watching twitch");
    expect(twitchPart).not.toContain("kick said");
    expect(kickPart).toContain("kick said kick");
    for (const name of ["nightowl", "kickslug", "4711", "99099"])
      expect(text.toLowerCase()).not.toContain(name);
  });

  it("reports each account's own settings", async () => {
    const accounts = [owl, account("twitch-2", "owl2", "4712")];
    const { text } = await exportWith("json", accounts, {
      settings: parseSettingsDocument({ accounts: { "twitch-2": { enabled: false } } }).document,
    });
    const [first, second] = text.split("Account: twitch-2");
    expect(first).toContain("platform enabled: true");
    expect(second).toContain("platform enabled: false");
  });

  it("marks an account that repeats another, until that one is refused", async () => {
    vi.stubEnv("SA_TWITCH_AUTH_TOKEN", undefined);
    const accounts = [owl, account("twitch-2", "nightowl", "4711"), slug];
    const headings = async () => (await exportWith("json", accounts)).text.match(/^Account: .*$/gm);
    expect(await headings()).toEqual([
      "Account: twitch",
      "Account: twitch-2 (repeats twitch)",
      "Account: kick",
    ]);
    const storage = await openRuntimeStorage("json", statePath, join(dir, "config.json"));
    const state = mergeSchedulerState(undefined);
    state.authHealth.twitch = { status: "invalid_credentials", checkedAt: at };
    await storage.state.save(state);
    await storage.close();
    expect(await headings()).toEqual(["Account: twitch", "Account: twitch-2", "Account: kick"]);
    accounts[0] = { ...owl, signedInAt: new Date(Date.parse(at) + 1).toISOString() };
    expect(await headings()).toContain("Account: twitch-2 (repeats twitch)");
  });

  it("covers one account with --account and lists the ids for an unknown one", async () => {
    await writeOld("json");
    const { text } = await exportWith("json", [owl, slug], { account: "kick" });
    expect(text).toContain("Account: kick\n");
    expect(text).not.toContain("Account: twitch");
    const failure = await exportWith("json", [owl, slug], { account: "nope" }).catch((e) => e);
    expect(failure).toBeInstanceOf(UnknownDiagnosticsAccountError);
    expect(failure.message).toContain("twitch, kick");
  });

  it("names stored authHealth even where the registry has no name", async () => {
    await writeOld("json");
    const { text } = await exportWith("json", [account("twitch"), account("kick")]);
    expect(text.toLowerCase()).not.toContain("nightowl");
    expect(text).toContain("Watching twitch");
  });

  it.each(["json", "sqlite"] as const)(
    "reads the old documents and writes nothing before the first start (%s)",
    async (backend) => {
      await writeOld(backend);
      const before = await readdir(dir);
      const snapshot = await Promise.all(
        before.map((name) => readFile(join(dir, name)).catch(() => "")),
      );
      await exportWith(backend, [owl, slug]);
      expect(await readdir(dir)).toEqual(before);
      expect(
        await Promise.all(before.map((name) => readFile(join(dir, name)).catch(() => ""))),
      ).toEqual(snapshot);
    },
  );

  it("works on a missing store without creating one", async () => {
    const { text } = await exportWith("json", [owl]);
    expect(text).toContain("(no events)");
    expect(await readdir(dir)).toEqual([]);
  });

  it("reads an account's own documents once it is seeded, and not the old ones", async () => {
    await writeOld("json");
    const storage = await openRuntimeStorage("json", statePath, join(dir, "config.json"));
    const own = storage.account("twitch");
    await own.diagnostics.write([row("own history", "twitch")]);
    await own.seeded.write({ version: 1, at: new Date().toISOString() });
    await storage.close();
    const { text } = await exportWith("json", [owl, slug]);
    expect(text).toContain("own history");
    expect(text).not.toContain("Watching");
  });

  it("gives a removed account's id nothing of the old documents or its own stale ones", async () => {
    await writeOld("json");
    const removed = new Date().toISOString();
    const { text } = await exportWith("json", [owl], { removedAt: { twitch: removed } });
    expect(text).toContain("(no events)");
    const storage = await openRuntimeStorage("json", statePath, join(dir, "config.json"));
    const stale = storage.account("twitch-2");
    await stale.diagnostics.write([row("stale", "twitch")]);
    await stale.seeded.write({ version: 1, at: "2020-01-01T00:00:00.000Z" });
    await storage.close();
    const second = await exportWith("json", [account("twitch-2")], {
      removedAt: { "twitch-2": removed },
    });
    expect(second.text).not.toContain("stale");
  });

  it.each([
    // The copy began before the removal, and its marker came after it.
    ["its copy began before the removal", "2026-12-01T00:00:00.000Z"],
    ["the time of the removal cannot be read", "yesterday"],
  ])("reports nothing of a removed account when %s", async (_name, removed) => {
    const storage = await openRuntimeStorage("json", statePath, join(dir, "config.json"));
    const stale = storage.account("twitch-2");
    await stale.diagnostics.write([row("stale", "twitch")]);
    await stale.seeded.write({ version: 1, at: "2026-12-10T00:00:00.000Z" });
    await storage.close();
    const removedAt = { "twitch-2": removed };
    expect((await exportWith("json", [], { removedAt })).text).toMatch(/No accounts/);
    const { text } = await exportWith("json", [account("twitch-2")], { removedAt });
    expect(text).not.toContain("stale");
  });

  it.each([
    ["before the copy", false],
    ["with the accounts already copied", true],
  ])("reads past damaged parts of the old state %s", async (_name, seeded) => {
    await writeOld("json");
    const old = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
    old.sessions = { twitch: null, kick: 5 };
    old.campaigns = { twitch: [null], kick: {} };
    await writeFile(statePath, JSON.stringify(old));
    if (seeded) {
      const storage = await openRuntimeStorage("json", statePath, join(dir, "config.json"));
      for (const id of ["twitch", "kick"])
        await storage.account(id).seeded.write({ version: 1, at });
      await storage.close();
    }
    const { text } = await exportWith("json", [account("twitch"), account("kick")]);
    expect(text).toContain("Account: twitch\n");
    expect(text).toContain("Account: kick\n");
    // The undamaged part still gives the names to take out.
    for (const name of ["nightowl", "kickslug", "4711", "99099"])
      expect(text.toLowerCase()).not.toContain(name);
    if (!seeded) expect(text).toContain("Watching twitch");
  });

  it("covers stored accounts the registry lacks, and says so when there are none", async () => {
    const storage = await openRuntimeStorage("json", statePath, join(dir, "config.json"));
    const own = storage.account("kick");
    await own.diagnostics.write([row("from kick", "kick")]);
    await own.seeded.write({ version: 1, at });
    await storage.close();
    const { text } = await exportWith("json", []);
    expect(text).toContain("Account: kick\n");
    expect(text).toContain("from kick");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    const none = await exportWith("json", []);
    expect(none.text).toMatch(/No accounts/);
  });

  it("warns when only the removals could not be read", async () => {
    await writeOld("json");
    const storage = await openRuntimeReader("json", statePath, join(dir, "config.json"));
    const result = await exportAccountDiagnostics({
      reading: reading(account("twitch")),
      storage,
      removedAt: () => {
        throw new Error("Could not read credentials.json (EMFILE)");
      },
      settings,
      secrets: [],
    });
    await storage.close();
    expect(result.text).toContain("Account: twitch\n");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/may include an account that was removed/);
  });

  it("warns once when the registry could not be read", async () => {
    const storage = await openRuntimeReader("json", statePath, join(dir, "config.json"));
    const result = await exportAccountDiagnostics({
      reading: { accounts: [], lookupFailed: true, failure: "credentials.json is broken" },
      storage,
      removedAt: () => undefined,
      settings,
      secrets: [],
    });
    await storage.close();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/could not all be removed/);
  });

  it.each(["json", "sqlite"] as const)(
    "reports never-seeded old documents when the registry is unreadable (%s)",
    async (backend) => {
      await writeOld(backend);
      const storage = await openRuntimeReader(backend, statePath, join(dir, "config.json"));
      const run = (accounts: Account[], accountId?: string) =>
        exportAccountDiagnostics({
          reading: { accounts, lookupFailed: true, failure: "broken" },
          storage,
          removedAt: () => undefined,
          settings,
          secrets: [],
          accountId,
        });
      try {
        const none = await run([]);
        expect(none.text).toContain("Account: twitch\n");
        expect(none.text).toContain("Account: kick\n");
        expect(none.text).toContain("Watching twitch");
        expect(none.warnings[0]).toMatch(/may include an account that was removed/);
        // An SA_* Twitch account alone: Kick's name still goes.
        const only = await run([account("twitch")]);
        expect(only.text.split("Account: kick")[0]).not.toContain("kick said");
        for (const name of ["nightowl", "kickslug", "4711", "99099"])
          expect(only.text.toLowerCase()).not.toContain(name);
        const failure = await run([], "nope").catch((e) => e);
        expect(failure).toBeInstanceOf(UnknownDiagnosticsAccountError);
        expect(failure.warnings).toHaveLength(1);
      } finally {
        await storage.close();
      }
    },
  );

  it("covers a signed-out platform that still has old documents", async () => {
    await writeOld("json");
    const { text } = await exportWith("json", [owl]);
    expect(text).toContain("Account: kick\n");
    expect(text).toContain("kick said kick");
  });

  it("reads past any failure of the old diagnostics", async () => {
    await writeOld("json");
    await rm(stateSidecarPath(statePath, "diagnostics"));
    await mkdir(stateSidecarPath(statePath, "diagnostics"));
    const { text } = await exportWith("json", [owl]);
    expect(text).toContain("Account: twitch\n");
    expect(text).toContain("(no events)");
  });

  it("takes the registry's name of an account whose engine is not running", async () => {
    const kickState = mergeSchedulerState(undefined);
    const supervisor = fakeSupervisor(
      async () => ({ state: kickState, settings: shown }),
      [{ id: "twitch", failed: true }, { id: "kick" }],
    );
    supervisor.accounts()[1]!.engine!.recentDiagnostics = () => [
      row("saw nightowl", "kick") as never,
    ];
    const routes = (registryAccounts: () => readonly Account[]) =>
      accountRoutes({
        supervisor,
        loadSettings: async () => shown,
        describeCredentials: () => ({}) as never,
        deviceLogin: () => null,
        settingsWritable: false,
        serverPreferences: false,
        notificationEnvironmentFields: {},
        registryAccounts,
      });
    const ask = async (registryAccounts: () => readonly Account[]) =>
      (await routes(registryAccounts)[1]!.handle(
        { type: "exportDiagnostics", platform: "kick" },
        { id: "kick" },
      )) as { body: { result: { report: string } } };
    const named = await ask(() => [account("twitch", "nightowl", "4711")]);
    expect(named.body.result.report).toContain("saw twitch");
    const broken = await ask(() => {
      throw new Error("unreadable");
    });
    expect(broken.body.result.report).toContain("saw nightowl");
  });

  it("takes names out of the app's export too, from every account", async () => {
    const owlState = mergeSchedulerState(undefined);
    owlState.authHealth.twitch = { status: "healthy", login: "nightowl", accountId: "4711" };
    const kickState = mergeSchedulerState(undefined);
    kickState.authHealth.kick = { status: "healthy", login: "kickslug", accountId: "99099" };
    const supervisor = fakeSupervisor(
      async () => ({ state: owlState, settings }),
      [
        { id: "twitch", handleMessage: async () => ({ state: owlState, settings: shown }) },
        { id: "kick", handleMessage: async () => ({ state: kickState, settings: shown }) },
      ],
    );
    supervisor.accounts()[0]!.engine!.recentDiagnostics = () => [
      { ...row("Watching NightOwl and kickslug", "twitch") } as never,
      { ...row("twitch is signed in as nightowl", "twitch") } as never,
      { ...row("[kickslug] Reward earned: A hat", "twitch") } as never,
    ];
    const [, messages] = accountRoutes({
      supervisor,
      loadSettings: async () => shown,
      describeCredentials: () => ({}) as never,
      deviceLogin: () => null,
      settingsWritable: false,
      serverPreferences: false,
      notificationEnvironmentFields: {},
    });
    const answer = (await messages!.handle(
      { type: "exportDiagnostics", platform: "twitch" },
      { id: "twitch" },
    )) as { body: { result: { report: string } } };
    expect(answer.body.result.report).toContain("Watching twitch and kick");
    expect(answer.body.result.report).toContain("twitch is signed in as twitch");
    expect(answer.body.result.report).toContain("[kick] Reward earned: A hat");
    expect(answer.body.result.report).not.toContain("kickslug");
    expect(answer.body.result.report.toLowerCase()).not.toContain("nightowl");
  });
});
