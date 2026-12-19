import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { resolveNotificationEnv, withNotificationEnvOverride } from "../src/notificationEnv";
import { createSettingsHub } from "../src/runtime/settingsHub";
import type { AccountRef, CliSettingsDocument } from "../src/settingsDocument";
import {
  type AccountsConfigStore,
  CliSettingsStoreError,
  createAccountsConfigStore,
} from "../src/settingsStore";
import { exportSettings, importSettings } from "../src/settingsTransfer";

// `serve`, `config import` and `auth remove` run in processes of their own, so
// each has its own store over the one file.

const TWITCH: AccountRef = { id: "twitch", platform: "twitch" };
const KICK: AccountRef = { id: "kick", platform: "kick" };
const FARMED = [TWITCH, KICK].map((account) => ({ ...account, recorded: true }));
const SECRET = "AbC_def-1234567890123456";
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${SECRET}`;

const version = { schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION };
const OLD = JSON.stringify(
  {
    settings: {
      ...version,
      pollIntervalMinutes: 5,
      platform: {
        twitch: { watchlistChannels: ["alpha"] },
        kick: { watchlistChannels: ["kicker"] },
      },
    },
  },
  null,
  2,
);
const NEW = JSON.stringify(
  {
    settings: { ...version, pollIntervalMinutes: 5 },
    accounts: {
      twitch: { watchlistChannels: ["alpha"] },
      kick: { watchlistChannels: ["kicker"] },
    },
  },
  null,
  2,
);

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lurkloot-races-"));
  configPath = join(dir, "config.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const read = () => loadConfig(configPath).document;
const others = () =>
  readdirSync(dir)
    .filter((name) => name !== "config.json")
    .sort();

type Step = "writeTempFile" | "rename";

// A store that stops after its file operation number `at` of that kind, lets
// `meanwhile` run to its end, and goes on.
function interrupted(step: Step, at: number, meanwhile: () => Promise<unknown>) {
  let count = 0;
  const pause = async (kind: Step) => {
    if (kind === step && (count += 1) === at) await meanwhile();
  };
  return createAccountsConfigStore(configPath, {
    fileSystem: {
      async writeTempFile(path, content, mode) {
        await writeFile(path, content, { flag: "wx", mode });
        await pause("writeTempFile");
      },
      async rename(from, to) {
        await rename(from, to);
        await pause("rename");
      },
    },
  });
}

// What `serve` does with a change: the controller's load, patch and save,
// through the settings hub.
function engine(store: AccountsConfigStore, { id, platform }: AccountRef) {
  const view = createSettingsHub(store, createLogger("error")).view(id, platform);
  return {
    view,
    async change(patch: SettingsPatch) {
      await view.save(view.applyPatch!(await view.load(), patch));
    },
  };
}

const change = (account: AccountRef, patch: SettingsPatch) =>
  engine(createAccountsConfigStore(configPath), account).change(patch);

const without = (id: string) => (document: CliSettingsDocument) => {
  const { [id]: _removed, ...accounts } = document.accounts;
  return { ...document, accounts };
};
const remove = (store: AccountsConfigStore, id: string) => store.update(without(id));

describe.each([
  ["old", OLD],
  ["accounts", NEW],
] as const)("two writers of one config.json in the %s layout", (layout, text) => {
  beforeEach(() => writeFileSync(configPath, text, "utf8"));

  it("lands both accounts' changes", async () => {
    const store = interrupted("writeTempFile", 1, () =>
      change(KICK, { platform: { kick: { watchlistChannels: ["kicker", "second"] } } }),
    );
    await engine(store, TWITCH).change({ autoClaim: false });
    const { accounts } = read();
    expect(accounts.twitch.autoClaim).toBe(false);
    expect(accounts.kick.autoClaim).toBe(true);
    expect(accounts.kick.watchlistChannels).toEqual(["kicker", "second"]);
    // The file as it was before either, once.
    expect(others()).toEqual(layout === "old" ? ["config.json.bak"] : []);
    if (layout === "old") expect(readFileSync(join(dir, "config.json.bak"), "utf8")).toBe(text);
  });

  it("lands an account's change and a shared one", async () => {
    let between = "";
    const store = interrupted("writeTempFile", layout === "old" ? 2 : 1, async () => {
      await change(KICK, { pollIntervalMinutes: 15 });
      between = readFileSync(configPath, "utf8");
    });
    await engine(store, TWITCH).change({ autoClaim: false });
    expect(read().shared.pollIntervalMinutes).toBe(15);
    expect(read().accounts.twitch.autoClaim).toBe(false);
    // Only the file that was converted is in the backup.
    expect(others()).toEqual(layout === "old" ? ["config.json.bak"] : []);
    if (layout === "old") expect(readFileSync(join(dir, "config.json.bak"), "utf8")).toBe(between);
  });

  it("lands two shared changes, and keeps the layout", async () => {
    const store = interrupted("writeTempFile", 1, () => change(KICK, { offlineRetryLimit: 7 }));
    await engine(store, TWITCH).change({ pollIntervalMinutes: 15 });
    expect(read()).toMatchObject({
      layout,
      shared: { pollIntervalMinutes: 15, offlineRetryLimit: 7 },
    });
    expect(others()).toEqual([]);
  });

  it("lands two changes to one account", async () => {
    const store = interrupted("writeTempFile", 1, () =>
      change(TWITCH, { platform: { twitch: { watchlistChannels: ["alpha", "beta"] } } }),
    );
    await engine(store, TWITCH).change({ autoClaim: false });
    expect(read().accounts.twitch).toMatchObject({
      autoClaim: false,
      watchlistChannels: ["alpha", "beta"],
    });
  });

  it("keeps what changed between an engine's load and its save", async () => {
    const { view } = engine(createAccountsConfigStore(configPath), TWITCH);
    const changed = view.applyPatch!(await view.load(), { autoClaim: false });
    await change(TWITCH, {
      pollIntervalMinutes: 15,
      platform: { twitch: { watchlistChannels: ["alpha", "beta"] } },
    });
    await view.save(changed);
    expect(read().shared.pollIntervalMinutes).toBe(15);
    expect(read().accounts.twitch).toMatchObject({
      autoClaim: false,
      watchlistChannels: ["alpha", "beta"],
    });
  });

  it("imports into the file as it is by then", async () => {
    const raw = structuredClone(exportSettings(read(), FARMED, "twitch")) as {
      settings: Record<string, unknown>;
    };
    raw.settings.autoClaim = false;
    const importing = interrupted("writeTempFile", 1, () =>
      change(KICK, {
        pollIntervalMinutes: 15,
        platform: { kick: { watchlistChannels: ["kicker", "second"] } },
      }),
    );
    await importing.update((document) => importSettings(document, FARMED, raw, "twitch").document);
    expect(read()).toMatchObject({
      shared: { pollIntervalMinutes: 15 },
      accounts: { twitch: { autoClaim: false }, kick: { watchlistChannels: ["kicker", "second"] } },
    });
    expect(others()).toEqual(layout === "old" ? ["config.json.bak"] : []);
  });

  it("lands a change that an import overtakes", async () => {
    const raw = structuredClone(exportSettings(read(), FARMED, "twitch")) as {
      settings: Record<string, unknown>;
    };
    raw.settings.autoClaim = false;
    const store = interrupted("writeTempFile", 1, () =>
      createAccountsConfigStore(configPath).update(
        (document) => importSettings(document, FARMED, raw, "twitch").document,
      ),
    );
    await engine(store, TWITCH).change({ priorityMode: "lowest_availability" });
    expect(read().accounts.twitch).toMatchObject({
      autoClaim: false,
      priorityMode: "lowest_availability",
    });
  });

  it("removes an account's settings and keeps another's change", async () => {
    const removing = interrupted("writeTempFile", 1, () => change(KICK, { autoClaim: false }));
    await remove(removing, "twitch");
    expect(read().accounts).toEqual({
      kick: expect.objectContaining({ autoClaim: false, watchlistChannels: ["kicker"] }),
    });
  });

  it("never brings back the entry of an account removed meanwhile", async () => {
    const store = interrupted("writeTempFile", 1, () =>
      remove(createAccountsConfigStore(configPath), "twitch"),
    );
    await engine(store, TWITCH).change({ pollIntervalMinutes: 15 });
    expect(read().shared.pollIntervalMinutes).toBe(15);
    expect(Object.keys(read().accounts)).toEqual(["kick"]);
  });

  it("gives a removed account nothing but what is changed after that", async () => {
    const { view } = engine(createAccountsConfigStore(configPath), TWITCH);
    const changed = view.applyPatch!(await view.load(), { autoClaim: false });
    await remove(createAccountsConfigStore(configPath), "twitch");
    await view.save(changed);
    expect(JSON.parse(readFileSync(configPath, "utf8")).accounts.twitch).toEqual({
      autoClaim: false,
    });
  });

  it("gives up on a file that never stops changing, and leaves it as it is", async () => {
    let changes = 0;
    const store = createAccountsConfigStore(configPath, {
      fileSystem: {
        async writeTempFile(path, content, mode) {
          await writeFile(path, content, { flag: "wx", mode });
          changes += 1;
          writeFileSync(configPath, `${text}\n// ${changes}\n`, "utf8");
        },
      },
    });
    const failure = await engine(store, TWITCH)
      .change({ autoClaim: false })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliSettingsStoreError);
    expect((failure as CliSettingsStoreError).code).toBe("config_busy");
    expect(changes).toBeLessThan(50);
    expect(readFileSync(configPath, "utf8")).toBe(`${text}\n// ${changes}\n`);
    expect(others()).toEqual([]);
    // It is not stuck.
    await change(TWITCH, { autoClaim: false });
    expect(read().accounts.twitch.autoClaim).toBe(false);
  });

  it("keeps the config file's own webhook when the environment's is in use", async () => {
    const base = createAccountsConfigStore(configPath);
    const values = resolveNotificationEnv({ LURKLOOT_DISCORD_WEBHOOK_URL: WEBHOOK });
    const other = WEBHOOK.replace("123456789012345678", "876543210987654321");
    const hub = createSettingsHub(
      withNotificationEnvOverride(
        {
          ...base,
          // Another process saves between the override's work and the store's.
          save: async (...args) => {
            await change(KICK, { notifications: { discord: { webhookUrl: other } } });
            await base.save(...args);
          },
        },
        values,
      ),
      createLogger("error"),
    );
    const view = hub.view("twitch", "twitch");
    await view.save(view.applyPatch!(await view.load(), { autoClaim: false }));
    expect(read().shared.notifications.discord.webhookUrl).toBe(other);
    expect(read().accounts.twitch.autoClaim).toBe(false);
  });
});

describe("the backup of a conversion", () => {
  beforeEach(() => writeFileSync(configPath, OLD, "utf8"));

  it("holds the file that was converted when both writers convert", async () => {
    const store = interrupted("writeTempFile", 1, async () => {
      await change(KICK, { pollIntervalMinutes: 15 });
      await change(KICK, { autoClaim: false });
    });
    await engine(store, TWITCH).change({ autoClaim: false });
    expect(others()).toEqual(["config.json.bak"]);
    expect(
      JSON.parse(readFileSync(join(dir, "config.json.bak"), "utf8")).settings.pollIntervalMinutes,
    ).toBe(15);
    expect(read().accounts).toMatchObject({
      twitch: { autoClaim: false },
      kick: { autoClaim: false },
    });
  });

  it("is on disk before the config is replaced", async () => {
    let copies: string[] = [];
    const store = createAccountsConfigStore(configPath, {
      fileSystem: {
        async rename(from, to) {
          if (to === configPath)
            copies = readdirSync(dir).filter(
              (name) =>
                join(dir, name) !== from
                && name !== basename(configPath)
                && readFileSync(join(dir, name), "utf8") === OLD,
            );
          await rename(from, to);
        },
      },
    });
    await engine(store, TWITCH).change({ autoClaim: false });
    expect(copies).toHaveLength(1);
    expect(others()).toEqual(["config.json.bak"]);
  });

  it("keeps the copy under the name it has when it cannot get its own", async () => {
    const store = createAccountsConfigStore(configPath, {
      fileSystem: {
        async rename(from, to) {
          if (to !== configPath) throw new Error("EPERM: operation not permitted");
          await rename(from, to);
        },
      },
    });
    const { changed, backup } = await store.update((document) => ({
      ...document,
      layout: "accounts",
    }));
    expect(changed).toBe(true);
    expect(existsSync(backup!)).toBe(true);
    expect(readFileSync(backup!, "utf8")).toBe(OLD);
    expect(others()).toEqual([basename(backup!)]);
  });
});
