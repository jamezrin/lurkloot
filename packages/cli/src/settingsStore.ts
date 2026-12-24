import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, lstat, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PLATFORMS, type EngineSettings, type Platform } from "@lurkloot/shared/models";
import { notificationSecrets } from "@lurkloot/shared/notificationChannels";
import { CURRENT_SETTINGS_SCHEMA_VERSION } from "@lurkloot/shared/settingsSchema";
import { overlaySettingsPatch, type SettingsPatch } from "@lurkloot/shared/settings";
import {
  isNotificationChannelId,
  NOTIFICATION_CHANNELS,
  withoutMovedSecrets,
} from "@lurkloot/shared/notificationChannels";
import { errorMessage } from "@lurkloot/shared/errors";
import { asRecord, isRecord } from "@lurkloot/shared/records";
import { accountHasSetting, ACCOUNT_SETTING_KEYS } from "@lurkloot/shared/settingScopes";
import { parseConfig, parseConfigJsonc, type CliConfig } from "./config";
import { editJsoncObject, setJsoncValue } from "./jsoncEdit";
import {
  CliSettingsValidationError,
  DEFAULT_CLI_SETTINGS,
  parseCliSettings,
  parseCliSettingsWithDiagnostics,
  toEngineSettings,
  type CliSettings,
} from "./settings";
import {
  composeAccountSettings,
  defaultAccountSettings,
  parseSettingsDocument,
  platformOfAccountId,
  withAccountSettings,
  type AccountRef,
  type AccountsSettingsStore,
  type CliSettingsDocument,
} from "./settingsDocument";

// The settings store behind `lurkloot serve` (#975, #976): each controller loads
// and saves its account's settings in it, through the settings hub. It maps
// engine settings back to the CLI's own schema, validates them with the rules
// `validate-config` uses, and edits config.json atomically. `run` never uses it: the run loop reads the
// config once and never writes it. `serve` builds it from the config path
// (serveLoop's configPath), so the settings messages its control plane
// forwards are applied and saved here. `config import` and `auth remove` write
// the config through `update`.
//
// Two rules decide what a save may contain:
// - Every CLI key round-trips: load, change, save, load gives back the change.
// - A field the CLI schema has no key for is accepted only while it still holds
//   the value toEngineSettings pins or defaults it to (tablessMode, the
//   pauseOnManualWatch and autoStartDropFarming invariants, ...). Any other value,
//   or a field the engine contract does not have at all (an extension-only knob
//   such as muteFarmingTabs), is rejected with
//   CliSettingsStoreError instead of being dropped.

export type CliSettingsStoreErrorCode =
  // The settings carry a field the CLI config cannot hold, or a value for an
  // engine-only field other than the one the CLI pins.
  | "unrepresentable"
  // The CLI settings rules reject a value, or would cut it down (a watchlist
  // over the engine limit).
  | "invalid"
  // The config file on disk cannot be read or parsed.
  | "config_unreadable"
  // The edited file would not load back as the settings being saved. Nothing
  // was written.
  | "verification_failed"
  // Something else kept writing the config file. Nothing was written.
  | "config_busy";

export class CliSettingsStoreError extends Error {
  readonly code: CliSettingsStoreErrorCode;
  // Dotted settings paths the error is about, e.g. "tablessMode" or
  // "platform.twitch.watchlistChannels". Empty when no single path applies.
  readonly paths: string[];

  constructor(code: CliSettingsStoreErrorCode, message: string, paths: string[] = []) {
    super(message);
    this.name = "CliSettingsStoreError";
    this.code = code;
    this.paths = paths;
  }
}

// The two file operations a save performs, injectable so tests can fail either
// one. `writeTempFile` creates `path` (it must not exist), writes `content`, makes
// its permission bits exactly `mode` and flushes it to disk.
interface SettingsStoreFileSystem {
  writeTempFile(path: string, content: string | Uint8Array, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

// The blocks overlaySettingsPatch layers group by group ([block, group, key]).
export const NESTED_KEYS = [
  "platform",
  "compatibility",
  "twitchExtensions",
  "notifications",
] as const;
type NestedKey = (typeof NESTED_KEYS)[number];
const SCHEMA_VERSION_KEY = "schemaVersion";

// Key sets derived from the defaults, so a new CLI setting is covered without
// a second list to update.
const TOP_LEVEL_CLI_KEYS = Object.keys(DEFAULT_CLI_SETTINGS).filter(
  (key) => !(NESTED_KEYS as readonly string[]).includes(key),
) as (keyof CliSettings)[];
const NESTED_CLI_KEYS: Record<NestedKey, Record<string, string[]>> = {
  platform: {
    twitch: Object.keys(DEFAULT_CLI_SETTINGS.platform.twitch),
    kick: Object.keys(DEFAULT_CLI_SETTINGS.platform.kick),
  },
  compatibility: {
    twitch: Object.keys(DEFAULT_CLI_SETTINGS.compatibility.twitch),
    kick: Object.keys(DEFAULT_CLI_SETTINGS.compatibility.kick),
  },
  twitchExtensions: Object.fromEntries(
    Object.entries(DEFAULT_CLI_SETTINGS.twitchExtensions).map(([id, settings]) => [
      id,
      Object.keys(settings),
    ]),
  ),
  notifications: Object.fromEntries(
    Object.entries(DEFAULT_CLI_SETTINGS.notifications).map(([id, settings]) => [
      id,
      Object.keys(settings),
    ]),
  ),
};

// Every settings path the CLI schema holds, as [key] or [block, platform, key].
export function cliSettingsPaths(): string[][] {
  const paths: string[][] = TOP_LEVEL_CLI_KEYS.map((key) => [key]);
  for (const block of NESTED_KEYS) {
    for (const [group, keys] of Object.entries(NESTED_CLI_KEYS[block])) {
      for (const key of keys) paths.push([block, group, key]);
    }
  }
  return paths;
}

function valueAt(root: unknown, path: readonly string[]): unknown {
  let current = root;
  for (const segment of path) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

// Maps engine settings onto the CLI schema: the inverse of toEngineSettings for
// every CLI key. Throws CliSettingsStoreError when a field outside the CLI
// schema differs from what toEngineSettings would produce, or when the CLI
// rules reject or cut down a value.
export function engineToCliSettings(engine: EngineSettings): CliSettings {
  const input: unknown = engine;
  if (!isRecord(input)) {
    throw new CliSettingsStoreError("invalid", "Settings must be an object");
  }

  const picked: Record<string, unknown> = { [SCHEMA_VERSION_KEY]: CURRENT_SETTINGS_SCHEMA_VERSION };
  for (const key of TOP_LEVEL_CLI_KEYS) {
    if (Object.hasOwn(input, key)) picked[key] = input[key];
  }
  for (const block of NESTED_KEYS) {
    const source = input[block];
    if (!isRecord(source)) continue;
    const out: Record<string, Record<string, unknown>> = {};
    for (const [group, keys] of Object.entries(NESTED_CLI_KEYS[block])) {
      const entry = source[group];
      if (!isRecord(entry)) continue;
      out[group] = {};
      for (const key of keys) {
        if (Object.hasOwn(entry, key)) out[group][key] = entry[key];
      }
    }
    picked[block] = out;
  }

  let parsed: ReturnType<typeof parseCliSettingsWithDiagnostics>;
  try {
    parsed = parseCliSettingsWithDiagnostics(picked);
  } catch (error) {
    throw new CliSettingsStoreError(
      "invalid",
      errorMessage(error),
      error instanceof CliSettingsValidationError ? error.paths : [],
    );
  }
  // The migration reports nothing for current-version input, so only a limit
  // can show up here. Saving it would drop part of the value.
  const limited = parsed.diagnostics.filter((diagnostic) => diagnostic.code === "limit_exceeded");
  if (limited.length > 0) {
    throw new CliSettingsStoreError(
      "invalid",
      `Invalid CLI settings:\n  - ${limited.map((diagnostic) => diagnostic.message).join("\n  - ")}`,
      limited.map((diagnostic) => diagnostic.path),
    );
  }

  const expected = toEngineSettings(parsed.settings) as unknown as Record<string, unknown>;
  const offenders: { path: string; message: string }[] = [];
  const check = (path: string[], value: unknown, expectedParent: unknown) => {
    const dotted = path.join(".");
    const key = path[path.length - 1];
    if (value === undefined) return;
    if (!isRecord(expectedParent) || !Object.hasOwn(expectedParent, key)) {
      offenders.push({
        path: dotted,
        message: `"${dotted}" is not a CLI setting and cannot be saved to the config file`,
      });
    } else if (!isDeepStrictEqual(value, expectedParent[key])) {
      offenders.push({
        path: dotted,
        message: `"${dotted}" cannot be changed in the CLI, which always uses ${JSON.stringify(expectedParent[key])}`,
      });
    }
  };
  for (const [key, value] of Object.entries(input)) {
    if (key === SCHEMA_VERSION_KEY) continue;
    if ((TOP_LEVEL_CLI_KEYS as string[]).includes(key)) continue;
    if ((NESTED_KEYS as readonly string[]).includes(key) && isRecord(value)) {
      const block = key as NestedKey;
      for (const [platform, entry] of Object.entries(value)) {
        if (!Object.hasOwn(NESTED_CLI_KEYS[block], platform) || !isRecord(entry)) {
          check([block, platform], entry, expected[block]);
          continue;
        }
        for (const [nestedKey, nestedValue] of Object.entries(entry)) {
          if (NESTED_CLI_KEYS[block][platform].includes(nestedKey)) continue;
          check([block, platform, nestedKey], nestedValue, valueAt(expected, [block, platform]));
        }
      }
      continue;
    }
    check([key], value, expected);
  }
  if (offenders.length > 0) {
    throw new CliSettingsStoreError(
      "unrepresentable",
      `Settings the CLI config cannot hold:\n  - ${offenders.map((offender) => offender.message).join("\n  - ")}`,
      offenders.map((offender) => offender.path),
    );
  }
  return parsed.settings;
}

interface ConfigFile {
  text: string;
  raw: Record<string, unknown>;
  config: CliConfig;
}

interface ReadConfigFile extends ConfigFile {
  bytes: Buffer;
}

async function readConfigFile(configPath: string): Promise<ReadConfigFile> {
  let bytes: Buffer;
  try {
    bytes = await readFile(configPath);
  } catch (error) {
    throw new CliSettingsStoreError(
      "config_unreadable",
      `Could not read config at ${configPath}: ${errorMessage(error)}`,
    );
  }
  try {
    return { ...parseConfigFile(bytes.toString("utf8"), configPath), bytes };
  } catch (error) {
    throw new CliSettingsStoreError("config_unreadable", errorMessage(error));
  }
}

function parseConfigFile(text: string, configPath: string): ConfigFile {
  const raw = parseConfigJsonc(text, configPath);
  const config = parseConfig(raw, configPath);
  return { text, raw: raw as Record<string, unknown>, config };
}

// What an old-layout file says, with both platforms and the key only it has.
function oldLayoutSettings({ raw }: ConfigFile): CliSettings {
  return parseCliSettings(raw.settings);
}

// Edits only the values that change, so the file keeps its comments, key order
// and formatting. Safe only when the settings block is already in the current
// schema form: an older schemaVersion would replay migrations over the keys
// written here, and a legacy alias left beside its replacement could win.
//
// A key the file leaves out can be derived from another one: without its own
// `watchSourcePriority`, a platform's order follows `idleWatchlistFallbackOnly`.
// Changing the latter then changes the former on reload, so each pass reloads
// the edited text and also writes any value that still comes back different.
function editChangedValues(file: ConfigFile, target: CliSettings, configPath: string): string {
  let text = file.text;
  let current = oldLayoutSettings(file);
  for (let pass = 0; pass < 3 && !isDeepStrictEqual(current, target); pass += 1) {
    for (const path of cliSettingsPaths()) {
      const next = valueAt(target, path);
      if (isDeepStrictEqual(valueAt(current, path), next)) continue;
      text = setJsoncValue(text, ["settings", ...path], next);
    }
    current = oldLayoutSettings(parseConfigFile(text, configPath));
  }
  return text;
}

// Merges `target` into `existing`, keeping the existing key order: keys already
// there keep their place, new ones follow in the schema's order, and keys
// `target` no longer has are dropped unless `keep` says otherwise.
function ordered(
  existing: unknown,
  target: Record<string, unknown>,
  keep: (key: string, value: unknown) => boolean = () => false,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (isRecord(existing)) {
    for (const [key, value] of Object.entries(existing)) {
      if (Object.hasOwn(target, key)) out[key] = target[key];
      else if (keep(key, value)) out[key] = value;
    }
  }
  for (const [key, value] of Object.entries(target)) {
    if (!Object.hasOwn(out, key)) out[key] = value;
  }
  return out;
}

// Writes every setting in the current schema form: the current schemaVersion,
// legacy aliases migrated away, `enabledLogLevels` (still accepted, with its
// deprecation warning) kept as written. Keys that stay keep their place and
// comments, and the rest of the file is untouched. A notification channel that
// is not set up is left out unless the file has it: an older version refuses a
// config with a channel it does not know (#1450).
function rewriteSettingsBlock(file: ConfigFile, target: CliSettings): string {
  const rawSettings = file.raw.settings;
  const nested = (block: NestedKey) => {
    const existing = valueAt(rawSettings, [block]);
    const out: Record<string, unknown> = {};
    for (const [platform, entry] of Object.entries(
      ordered(existing, target[block] as unknown as Record<string, unknown>),
    )) {
      const written = valueAt(existing, [platform]);
      if (
        block === "notifications"
        && written === undefined
        && isDeepStrictEqual(entry, valueAt(DEFAULT_CLI_SETTINGS, [block, platform]))
      )
        continue;
      out[platform] = ordered(written, entry as Record<string, unknown>);
    }
    return out;
  };
  const canonical: Record<string, unknown> = {
    [SCHEMA_VERSION_KEY]: CURRENT_SETTINGS_SCHEMA_VERSION,
    ...target,
    ...Object.fromEntries(NESTED_KEYS.map((block) => [block, nested(block)])),
  };
  const settings = ordered(rawSettings, canonical, (key) => key === "enabledLogLevels");
  return editJsoncObject(file.text, file.raw, { ...file.raw, settings });
}

function inCurrentSchemaForm(file: ConfigFile): boolean {
  const rawSettings = file.raw.settings;
  if (!isRecord(rawSettings)) return false;
  if (rawSettings[SCHEMA_VERSION_KEY] !== CURRENT_SETTINGS_SCHEMA_VERSION) return false;
  return parseCliSettingsWithDiagnostics(rawSettings).diagnostics.length === 0;
}

// Runs an edit of the config's text and parses the result back, so that only a
// text that holds what was asked for, with every other key as it was, is ever
// written.
function verifiedEdit(
  file: ConfigFile,
  configPath: string,
  edit: () => string,
  holdsTarget: (reloaded: ConfigFile) => boolean,
): string {
  let next: string;
  let reloaded: ConfigFile;
  try {
    next = edit();
    reloaded = parseConfigFile(next, configPath);
  } catch (error) {
    throw new CliSettingsStoreError(
      "verification_failed",
      `The edited config would not load: ${errorMessage(error)}`,
    );
  }
  const { settings: _old, accounts: _oldAccounts, ...others } = file.raw;
  const { settings: _new, accounts: _newAccounts, ...reloadedOthers } = reloaded.raw;
  if (!isDeepStrictEqual(reloadedOthers, others) || !holdsTarget(reloaded)) {
    throw new CliSettingsStoreError(
      "verification_failed",
      "The edited config would not load back as the saved settings",
    );
  }
  return next;
}

// Renders the config text that holds `target` in the old layout, or undefined
// when the file already does.
function renderConfigWithSettings(
  file: ConfigFile,
  configPath: string,
  target: CliSettings,
): string | undefined {
  if (isDeepStrictEqual(oldLayoutSettings(file), target)) return undefined;
  return verifiedEdit(
    file,
    configPath,
    () =>
      inCurrentSchemaForm(file)
        ? editChangedValues(file, target, configPath)
        : rewriteSettingsBlock(file, target),
    (reloaded) => isDeepStrictEqual(oldLayoutSettings(reloaded), target),
  );
}

// The same for a whole document, in whichever layout `target` has.
function renderConfigWithDocument(
  file: ConfigFile,
  configPath: string,
  target: CliSettingsDocument,
): string | undefined {
  if (isDeepStrictEqual(file.config.document, target)) return undefined;
  if (target.layout === "old") {
    return renderConfigWithSettings(file, configPath, {
      ...oldLayoutSettings(file),
      ...target.shared,
    });
  }
  return verifiedEdit(
    file,
    configPath,
    () => {
      // One value can change how another reads: `watchStreakChannels` leaves out
      // the ignored ones, so a channel no longer ignored comes back there.
      let edited = file;
      for (let pass = 0; pass < 3; pass += 1) {
        if (isDeepStrictEqual(edited.config.document, target)) break;
        const text = editJsoncObject(edited.text, edited.raw, withAccountsLayout(edited, target));
        edited = parseConfigFile(text, configPath);
      }
      return edited.text;
    },
    ({ config }) => isDeepStrictEqual(config.document, target),
  );
}

// Whether the file's values mean the same in the current schema version, so
// that they can stay as written once the file says it has that version.
function readsAsCurrentVersion({ raw, config }: ConfigFile): boolean {
  const settings = asRecord(raw.settings) ?? {};
  if (settings[SCHEMA_VERSION_KEY] === CURRENT_SETTINGS_SCHEMA_VERSION) return true;
  try {
    const { document } = parseSettingsDocument({
      settings: { ...settings, [SCHEMA_VERSION_KEY]: CURRENT_SETTINGS_SCHEMA_VERSION },
      accounts: raw.accounts,
    });
    return isDeepStrictEqual(document, config.document);
  } catch {
    return false;
  }
}

// The file's content with `target` in the `accounts` layout. A block that does
// not change stays as written. In the others, a key is there when the file had
// it or when it is needed to get the value.
function withAccountsLayout(
  file: ConfigFile,
  target: CliSettingsDocument,
): Record<string, unknown> {
  const { document } = file.config;
  const rawSettings = asRecord(file.raw.settings) ?? {};
  const rawAccounts = asRecord(file.raw.accounts);
  const asWritten = readsAsCurrentVersion(file);

  const version = { [SCHEMA_VERSION_KEY]: CURRENT_SETTINGS_SCHEMA_VERSION };
  const settings =
    asWritten && rawAccounts && isDeepStrictEqual(document.shared, target.shared)
      ? { ...rawSettings, ...version }
      : {
          ...version,
          ...(Object.hasOwn(rawSettings, "enabledLogLevels") && {
            enabledLogLevels: rawSettings.enabledLogLevels,
          }),
          ...neededValues(
            target.shared,
            rawSettings,
            asWritten ? document.shared : undefined,
            DEFAULT_CLI_SETTINGS,
          ),
        };

  const accounts: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(target.accounts)) {
    const before = document.accounts[id];
    if (asWritten && rawAccounts && isDeepStrictEqual(before, entry)) {
      accounts[id] = rawAccounts[id];
      continue;
    }
    const platform = platformOfAccountId(id)!;
    accounts[id] = neededValues(
      entry,
      rawAccounts ? rawAccounts[id] : id === platform ? oldLayoutEntry(rawSettings, platform) : {},
      asWritten ? before : undefined,
      defaultAccountSettings(platform),
    );
  }
  return { ...file.raw, settings, accounts };
}

function oldLayoutEntry(rawSettings: Record<string, unknown>, platform: Platform) {
  return { ...rawSettings, ...asRecord(valueAt(rawSettings, ["platform", platform])) };
}

// The keys a block of the file needs to hold `target`. `written` is what the
// file has there, `reads` what that means (undefined when it means something
// else in the current version) and `defaults` what a key left out means.
function neededValues(
  target: object,
  written: unknown,
  reads: unknown,
  defaults: unknown,
): Record<string, unknown> {
  const needed: Record<string, unknown> = {};
  const has = (key: string) => isRecord(written) && Object.hasOwn(written, key);
  const compare = (key: string, value: unknown) => {
    if (!isDeepStrictEqual(valueAt(has(key) ? reads : defaults, [key]), value)) needed[key] = value;
    else if (has(key)) needed[key] = valueAt(written, [key]);
  };
  for (const [key, value] of Object.entries(target)) {
    if (!(NESTED_KEYS as readonly string[]).includes(key)) {
      compare(key, value);
      continue;
    }
    const block: Record<string, unknown> = {};
    for (const [group, entry] of Object.entries(value as Record<string, object>)) {
      const at = [key, group];
      const values = neededValues(
        entry,
        valueAt(written, at),
        valueAt(reads, at),
        valueAt(defaults, at),
      );
      if (Object.keys(values).length > 0 || valueAt(written, at) !== undefined)
        block[group] = values;
    }
    if (Object.keys(block).length > 0 || has(key)) needed[key] = block;
  }
  return needed;
}

function sameKind(left: unknown, right: unknown): boolean {
  if (left === null || right === null) return left === right;
  if (Array.isArray(left) || Array.isArray(right))
    return Array.isArray(left) && Array.isArray(right);
  return typeof left === typeof right;
}

// The CLI rules normalize the values they keep: a number is clamped or
// rounded, an unknown string falls back to its default, a wrong type to the
// default. That is right for a hand-edited file, but a patch is one deliberate
// change, so each value it sets must come back as given. Lists and objects of
// the right kind may still be normalized (channel names lowercased, duplicates
// dropped, a reward filter completed).
function patchOffenders(patch: Record<string, unknown>, result: EngineSettings): string[] {
  const offenders: string[] = [];
  const compare = (path: string[], value: unknown) => {
    const normalized = valueAt(result, path);
    if (value === undefined || normalized === undefined) return;
    if (
      !sameKind(value, normalized)
      || ((typeof value === "number" || typeof value === "string") && value !== normalized)
    ) {
      offenders.push(path.join("."));
    }
  };
  for (const [key, value] of Object.entries(patch)) {
    if (!(NESTED_KEYS as readonly string[]).includes(key)) {
      compare([key], value);
      continue;
    }
    if (value === undefined) continue;
    if (!isRecord(value)) {
      offenders.push(key);
      continue;
    }
    const groups = NESTED_CLI_KEYS[key as NestedKey];
    for (const [platform, entry] of Object.entries(value)) {
      if (!Object.hasOwn(groups, platform)) {
        offenders.push(`${key}.${platform}`);
        continue;
      }
      if (entry === undefined) continue;
      if (!isRecord(entry)) {
        offenders.push(`${key}.${platform}`);
        continue;
      }
      for (const [nestedKey, nestedValue] of Object.entries(entry)) {
        compare([key, platform, nestedKey], nestedValue);
      }
    }
  }
  return offenders;
}

// The notification fields a patch sets, in the canonical form a save stores
// (a Discord webhook on discord.com with no API version, say), so the check
// below does not take that rewrite for a rejected value. A channel that does
// not parse, or that the CLI does not know, is left as sent, for the save
// rules to reject.
function withCanonicalNotifications(current: EngineSettings, patch: SettingsPatch): SettingsPatch {
  const sent: unknown = patch.notifications;
  if (!isRecord(sent)) return patch;
  const notifications: Record<string, unknown> = { ...sent };
  for (const [id, entry] of Object.entries(sent)) {
    if (!isNotificationChannelId(id) || !isRecord(entry)) continue;
    const spec = NOTIFICATION_CHANNELS[id];
    const parsed = spec.parse({ ...current.notifications[id], ...entry });
    if (!parsed.ok) continue;
    const config = parsed.config as unknown as Record<string, unknown>;
    notifications[id] = Object.fromEntries(
      Object.keys(entry).map((key) => [key, Object.hasOwn(config, key) ? config[key] : entry[key]]),
    );
  }
  return { ...patch, notifications: notifications as SettingsPatch["notifications"] };
}

// A notification channel's saved secret does not follow its address to another
// server (#1450). Every settings change `serve` takes comes through here, so
// this is the one place that decides it, whatever client sent the change.
function withoutMovedNotificationSecrets(
  current: EngineSettings,
  patch: SettingsPatch,
): SettingsPatch {
  if (!patch.notifications) return patch;
  const notifications = withoutMovedSecrets(current.notifications, patch.notifications);
  return notifications === patch.notifications ? patch : { ...patch, notifications };
}

// Applies a settings patch for the CLI: the shared overlay, then the rules
// save checks. See AccountsConfigStore.applyPatch.
function applyCliSettingsPatch(current: EngineSettings, sent: SettingsPatch): EngineSettings {
  const input: unknown = sent;
  if (!isRecord(input)) {
    throw new CliSettingsStoreError("invalid", "A settings patch must be a JSON object");
  }
  const patch = withoutMovedNotificationSecrets(current, withCanonicalNotifications(current, sent));
  const result = toEngineSettings(engineToCliSettings(overlaySettingsPatch(current, patch)));
  const offenders = patchOffenders(patch, result);
  if (offenders.length > 0) {
    throw new CliSettingsStoreError(
      "invalid",
      `Invalid CLI settings:\n  - ${offenders
        .map((path) => `"${path}" is not a value the CLI accepts here`)
        .join("\n  - ")}`,
      offenders,
    );
  }
  return result;
}

const NODE_FILE_SYSTEM: SettingsStoreFileSystem = {
  async writeTempFile(path, content, mode) {
    const handle = await open(path, "wx", mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // open() applies the umask; set the original bits exactly.
    await chmod(path, mode);
  },
  rename: (from, to) => rename(from, to),
};

// How often a write starts over because the config file changed meanwhile.
const MAX_WRITE_ATTEMPTS = 10;

// Replaces the config with `text`, unless it changed since `file` was read: then
// it resolves with false, nothing is written, and the edit has to start over. A
// reader sees the old file or the new one, never a partial write. A symlinked
// config keeps its link: the link's target is replaced. The file keeps its mode,
// except that one holding a secret loses any group and other access. With
// `keepCopy` the file as it was stays beside it, and its path is returned.
//
// Another process can still write between the check and the rename, and lose
// that write. Nothing but a lock would close that gap of microseconds, and a
// lock left behind by a crash would stop every later save.
async function replaceConfig(
  configPath: string,
  file: ReadConfigFile,
  text: string,
  notifications: CliSettings["notifications"],
  keepCopy: boolean,
  fileSystem: SettingsStoreFileSystem,
): Promise<{ backup?: string } | false> {
  const target = await realpath(configPath);
  const mode = (await stat(target)).mode & 0o777;
  const holdsSecret = notificationSecrets(notifications).length > 0;
  const next = temporaryPath(target);
  const copy = temporaryPath(target);
  try {
    // Owner-only whatever it holds: a webhook in a comment or under a key
    // written twice is not among the parsed settings.
    if (keepCopy) await fileSystem.writeTempFile(copy, file.bytes, mode & 0o700);
    await fileSystem.writeTempFile(next, text, holdsSecret ? mode & 0o700 : mode);
    if (!(await holdsBytes(target, file.bytes))) {
      await removeTemporary(next, copy);
      return false;
    }
    await fileSystem.rename(next, target);
  } catch (error) {
    await removeTemporary(next, copy);
    throw error;
  }
  return keepCopy ? { backup: await nameBackup(target, copy, file.bytes, fileSystem) } : {};
}

function temporaryPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
}

async function removeTemporary(...paths: string[]): Promise<void> {
  for (const path of paths) await rm(path, { force: true }).catch(() => undefined);
}

async function holdsBytes(path: string, bytes: Buffer): Promise<boolean> {
  try {
    return (await readFile(path)).equals(bytes);
  } catch {
    // Reading it again says what is wrong.
    return false;
  }
}

// Gives the copy of a config that was converted its name, without ever replacing
// another backup. A backup that already holds the same bytes will do, for
// instance after the config was put back by hand. Only a conversion that went
// through gets here, so one that started over leaves no backup. The config is
// saved by now, so a copy that cannot be renamed stays where it is.
async function nameBackup(
  configPath: string,
  copy: string,
  bytes: Buffer,
  fileSystem: SettingsStoreFileSystem,
): Promise<string> {
  try {
    for (let count = 1; ; count += 1) {
      const path = `${configPath}.bak${count === 1 ? "" : `-${count}`}`;
      const taken = await nameOwner(path);
      if (!taken) {
        await fileSystem.rename(copy, path);
        return path;
      }
      // A link may lead back to the config itself, and a folder has the name.
      if (!taken.isFile() || !(await holdsBytes(path, bytes))) continue;
      // It may have been copied by hand, readable by others.
      const found = taken.mode & 0o777;
      if ((found & 0o700) !== found) await chmod(path, found & 0o700);
      await removeTemporary(copy);
      return path;
    }
  } catch {
    return copy;
  }
}

async function nameOwner(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

// Reads the config again only when it changed on disk, and keeps the last one
// that loaded while the file does not. See AccountsConfigStore.load.
function createConfigReader(
  configPath: string,
  onUnreadable: AccountsConfigStoreOptions["onUnreadable"],
): () => Promise<CliConfig> {
  let cached: { key: string; config: CliConfig } | undefined;
  let reportedUnreadable = false;

  // Stat first, then read: a write landing between the two leaves a key older
  // than the text, so the next call reads again rather than keeping stale
  // settings. A save replaces the file by rename, which changes the inode.
  return async () => {
    let key: string | undefined;
    try {
      const info = await stat(configPath, { bigint: true });
      key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
    } catch {
      key = undefined;
    }
    if (key !== undefined && cached?.key === key) return cached.config;
    let config: CliConfig;
    try {
      ({ config } = await readConfigFile(configPath));
    } catch (error) {
      if (!cached || !(error instanceof CliSettingsStoreError)) throw error;
      // The key stays the last good one, so the next call reads again.
      if (!reportedUnreadable) {
        reportedUnreadable = true;
        onUnreadable?.(error);
      }
      return cached.config;
    }
    reportedUnreadable = false;
    cached = key === undefined ? undefined : { key, config };
    return config;
  };
}

// Runs operations one at a time, also after one that failed.
export function createQueue(): <T>(operation: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (operation) => {
    const run = last.then(operation);
    last = run.catch(() => undefined);
    return run;
  };
}

export function describeConversion(backup: string): string {
  return `The config file now keeps each account's settings under "accounts"; the file as it was is in ${backup}`;
}

export interface AccountsConfigStoreOptions {
  fileSystem?: Partial<SettingsStoreFileSystem>;
  // Called once when load keeps the last settings it read because the file
  // stopped loading (a bad hand edit, an editor caught mid-write), and again
  // only after the file has loaded once more.
  onUnreadable?: (error: CliSettingsStoreError) => void;
  // Called with the backup's path each time a write moved the file to the
  // `accounts` layout.
  onConverted?: (backup: string) => void;
}

// The file keeps the old layout, in which the accounts share some settings,
// until a write needs the other one: when an account's own settings change, or
// `update` asks for it.
export interface AccountsConfigStore extends Required<AccountsSettingsStore> {
  // Absolute path of the config file.
  readonly configPath: string;
  // The engine settings the config file currently describes for the account, as
  // `run` builds them. Parses the file again only when it changed on disk
  // (another inode, size or modification time), so a save or a hand edit is
  // seen by the next call. Each call returns its own copy. Once it has read the
  // file, a file that stops loading leaves it on the last settings it read, so
  // a broken hand edit does not fail every tick; save still refuses to write
  // over it.
  load(account: AccountRef): Promise<EngineSettings>;
  // Changes the account's settings and the shared ones that `changes` holds, in
  // the config file as it is then: every other value is the file's, whoever wrote
  // it. Resolves once the file is replaced, or at once when the file already
  // describes these settings. Rejects with CliSettingsStoreError, leaving the
  // file untouched, when the settings cannot be represented or validated. Saves
  // are applied one at a time.
  save(account: AccountRef, changes: SettingsPatch): Promise<void>;
  // The controller's applySettingsPatch for this store: layers `patch` over
  // `current` with the shared overlay, then validates the result with the rules
  // save uses. Throws CliSettingsStoreError (unrepresentable or invalid, with
  // the offending paths) instead of dropping or correcting what the patch
  // carries, so a rejected change never reaches save.
  applyPatch(account: AccountRef, current: EngineSettings, patch: SettingsPatch): EngineSettings;
  // Changes the document the file holds at that moment, in the same queue as
  // `save`. An unchanged document writes nothing, and one the file cannot hold
  // exactly is rejected with the file untouched. `raw` is what the file has as
  // written. Returns the backup's path when the file was converted.
  //
  // Never replaces a version of the file it has not read. When another process
  // writes the file meanwhile, `change` runs again on the new one, so it must
  // have no effect of its own. Rejects with `config_busy` when that never ends.
  update(
    change: (
      document: CliSettingsDocument,
      raw: Readonly<Record<string, unknown>>,
    ) => CliSettingsDocument,
  ): Promise<{ changed: boolean; backup?: string }>;
}

// A setting the account has no place for is refused rather than dropped.
function refuseSettings(account: AccountRef, paths: string[]): void {
  if (paths.length === 0) return;
  throw new CliSettingsStoreError(
    "unrepresentable",
    `Settings account ${account.id} cannot hold:\n  - ${paths
      .map((path) =>
        path === "idleWatchlistFallbackOnly"
          ? `"${path}" is only read from old configs; set "platform.${account.platform}.watchSourcePriority" instead`
          : `"${path}" is not a setting of a ${account.platform === "twitch" ? "Twitch" : "Kick"} account`,
      )
      .join("\n  - ")}`,
    paths,
  );
}

// What a patch sets that is not for this account, whatever its value.
function refusedPatchPaths({ platform }: AccountRef, patch: unknown): string[] {
  return [
    ...PLATFORMS.filter((name) => name !== platform).map((name) => ["platform", name]),
    ...ACCOUNT_SETTING_KEYS.filter((key) => !accountHasSetting(platform, key)).map((key) => [key]),
    ["idleWatchlistFallbackOnly"],
  ]
    .filter((path) => valueAt(patch, path) !== undefined)
    .map((path) => path.join("."));
}

// The same for complete settings, which have every key: only a value other than
// the one `load` shows would be lost.
function refusedSettingsPaths(account: AccountRef, settings: CliSettings): string[] {
  const empty: CliSettingsDocument = { layout: "accounts", shared: settings, accounts: {} };
  const kept = composeAccountSettings(withAccountSettings(empty, account, settings), account);
  return cliSettingsPaths()
    .filter((path) => !isDeepStrictEqual(valueAt(kept, path), valueAt(settings, path)))
    .map((path) => path.join("."));
}

export function createAccountsConfigStore(
  configPath: string,
  options: AccountsConfigStoreOptions = {},
): AccountsConfigStore {
  const absolute = resolve(process.cwd(), configPath);
  const fileSystem: SettingsStoreFileSystem = { ...NODE_FILE_SYSTEM, ...options.fileSystem };
  const read = createConfigReader(absolute, options.onUnreadable);
  const inOrder = createQueue();

  // Resolves with undefined when the file changed before it could be replaced.
  async function tryUpdate(
    change: Parameters<AccountsConfigStore["update"]>[0],
  ): Promise<{ changed: boolean; backup?: string } | undefined> {
    const file = await readConfigFile(absolute);
    const { document } = file.config;
    const wanted = change(structuredClone(document), file.raw);
    const unknown = Object.keys(wanted.accounts).filter((id) => !platformOfAccountId(id));
    if (unknown.length > 0) {
      throw new CliSettingsStoreError(
        "invalid",
        `Not an account id: ${unknown.map((id) => `"${id}"`).join(", ")}`,
        unknown.map((id) => `accounts.${id}`),
      );
    }
    // Nothing moves a file back to the old layout, which has room for less.
    const staysOld =
      document.layout === "old"
      && wanted.layout === "old"
      && isDeepStrictEqual(wanted.accounts, document.accounts);
    const target: CliSettingsDocument = { ...wanted, layout: staysOld ? "old" : "accounts" };
    const next = renderConfigWithDocument(file, absolute, target);
    if (next === undefined) return { changed: false };
    const converts = document.layout !== target.layout;
    const { notifications } = target.shared;
    const written = await replaceConfig(absolute, file, next, notifications, converts, fileSystem);
    return written ? { changed: true, ...written } : undefined;
  }

  const update: AccountsConfigStore["update"] = (change) =>
    inOrder(async () => {
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
        const result = await tryUpdate(change);
        if (!result) continue;
        if (result.backup === undefined) return result;
        try {
          options.onConverted?.(result.backup);
        } catch {
          // The file is saved by now, so the save did not fail.
        }
        return result;
      }
      throw new CliSettingsStoreError(
        "config_busy",
        `${absolute} kept changing while it was being saved, so nothing was written`,
      );
    });

  return {
    configPath: absolute,
    load: async (account) =>
      structuredClone(toEngineSettings(composeAccountSettings((await read()).document, account))),
    async save(account, changes) {
      await update((document) => {
        const current = toEngineSettings(composeAccountSettings(document, account));
        const next = overlaySettingsPatch(current, changes);
        // The overlay drops a group `compatibility` does not have, which is to be
        // refused instead.
        next.compatibility = { ...changes.compatibility, ...next.compatibility };
        const cli = engineToCliSettings(next);
        refuseSettings(account, refusedSettingsPaths(account, cli));
        return withAccountSettings(document, account, cli);
      });
    },
    applyPatch(account, current, patch) {
      refuseSettings(account, refusedPatchPaths(account, patch));
      return applyCliSettingsPatch(current, patch);
    },
    update,
  };
}
