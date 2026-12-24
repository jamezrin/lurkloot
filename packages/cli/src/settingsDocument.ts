import { isDeepStrictEqual } from "node:util";
import {
  PLATFORMS,
  type EngineSettings,
  type Platform,
  type PlatformSettingsByPlatform,
} from "@lurkloot/shared/models";
import { isRecord } from "@lurkloot/shared/records";
import {
  ACCOUNT_SETTING_KEYS,
  accountHasSetting,
  SETTING_SCOPES,
  type AccountOwnSettings,
  type AccountSettingKey,
  type SettingScope,
} from "@lurkloot/shared/settingScopes";
import type { SettingsPatch } from "@lurkloot/shared/settings";
import { migrateSettings, SETTINGS_SCHEMA_VERSION_KEY } from "@lurkloot/shared/settingsSchema";
import {
  cliAcceptedSettingPaths,
  CliSettingsValidationError,
  DEFAULT_CLI_SETTINGS,
  parseCliSettingsWithDiagnostics,
  type CliSettings,
  type CliSettingsDiagnostic,
  type CliSettingsOffender,
} from "./settings";

// config.json's settings, whichever layout the file uses. The old layout has
// one `settings` block for everything; the other keeps the settings of each
// account in `accounts`. Both are read into the same document here, so the
// rest of the CLI does not depend on the layout. Nothing here writes; the store
// that does is in settingsStore.ts.

export interface AccountRef {
  id: string;
  platform: Platform;
}

// Settings kept per account. The single-account `SettingsStore` in
// runtime/run.ts is what one engine uses.
export interface AccountsSettingsStore {
  load(account: AccountRef): Promise<EngineSettings>;
  // Changes only the values in `changes`. The store may have moved on since the
  // caller loaded it, so a value the caller did not change is not for it to save.
  save(account: AccountRef, changes: SettingsPatch): Promise<void>;
  applyPatch?(account: AccountRef, current: EngineSettings, patch: SettingsPatch): EngineSettings;
  // Changes the whole document as it is then (see AccountsConfigStore.update).
  update?(
    change: (
      document: CliSettingsDocument,
      raw: Readonly<Record<string, unknown>>,
    ) => CliSettingsDocument,
  ): Promise<{ changed: boolean; backup?: string }>;
}

type SharedSettingKey = {
  [K in keyof typeof SETTING_SCOPES]: (typeof SETTING_SCOPES)[K] extends "all" ? K : never;
}[keyof typeof SETTING_SCOPES];

type CliSharedSettings = Pick<CliSettings, SharedSettingKey>;

// Flat, as in the file: the platform's block beside the account's own keys. A
// Kick account has no `twitchExtensions` (see accountHasSetting).
export type CliAccountSettings<P extends Platform = Platform> = P extends "twitch"
  ? PlatformSettingsByPlatform["twitch"] & AccountOwnSettings
  : PlatformSettingsByPlatform["kick"] & Omit<AccountOwnSettings, "twitchExtensions">;

export interface CliSettingsDocument {
  layout: "old" | "accounts";
  shared: CliSharedSettings;
  // Complete entries. The old layout always has exactly `twitch` and `kick`.
  // An id no account uses yet is kept.
  accounts: Record<string, CliAccountSettings>;
}

type RawRecord = Record<string, unknown>;

const SHARED_SETTING_KEYS = (Object.keys(SETTING_SCOPES) as (keyof typeof SETTING_SCOPES)[]).filter(
  (key): key is SharedSettingKey => SETTING_SCOPES[key] === "all",
);
const ACCEPTED_PATHS = new Set(cliAcceptedSettingPaths());
export const PLATFORM_LABELS: Record<Platform, string> = { twitch: "Twitch", kick: "Kick" };

export function platformOfAccountId(id: string): Platform | undefined {
  return /^(twitch|kick)(-[1-9]\d*)?$/.exec(id)?.[1] as Platform | undefined;
}

export function defaultAccountSettings<P extends Platform>(platform: P): CliAccountSettings<P> {
  return accountPart(DEFAULT_CLI_SETTINGS, platform);
}

function accountPart<P extends Platform>(
  settings: CliSettings,
  platform: P,
): CliAccountSettings<P> {
  const entry: RawRecord = { ...settings.platform[platform] };
  for (const key of ownKeys(platform)) entry[key] = settings[key];
  return structuredClone(entry) as unknown as CliAccountSettings<P>;
}

function sharedPart(settings: CliSettings): CliSharedSettings {
  const shared: RawRecord = {};
  for (const key of SHARED_SETTING_KEYS) shared[key] = settings[key];
  return structuredClone(shared) as unknown as CliSharedSettings;
}

function ownKeys(platform: Platform): AccountSettingKey[] {
  return ACCOUNT_SETTING_KEYS.filter((key) => accountHasSetting(platform, key));
}

// The account's own settings: its entry, or the defaults where it has none.
export function accountEntry(
  document: CliSettingsDocument,
  { id, platform }: AccountRef,
): CliAccountSettings {
  return document.accounts[id] ?? defaultAccountSettings(platform);
}

// One account's settings in the shape an engine takes: the shared values, the
// account's own, and the other platform at its defaults and off.
export function composeAccountSettings(
  document: CliSettingsDocument,
  account: AccountRef,
): CliSettings {
  const { platform } = account;
  const block: RawRecord = { ...accountEntry(document, account) };
  const own: RawRecord = {};
  for (const key of ownKeys(platform)) {
    own[key] = block[key];
    delete block[key];
  }
  const platforms: RawRecord = {};
  for (const name of PLATFORMS) {
    platforms[name] =
      name === platform ? block : { ...DEFAULT_CLI_SETTINGS.platform[name], enabled: false };
  }
  return structuredClone({
    ...DEFAULT_CLI_SETTINGS,
    ...document.shared,
    ...own,
    platform: platforms,
  }) as unknown as CliSettings;
}

// The reverse: the document with the shared values and this account's entry
// taken from `settings`.
export function withAccountSettings(
  document: CliSettingsDocument,
  account: AccountRef,
  settings: CliSettings,
): CliSettingsDocument {
  return withAccountEntry(
    { ...document, shared: sharedPart(settings) },
    account,
    accountPart(settings, account.platform),
  );
}

// The document with the account's own settings set to `entry`. An account at
// the defaults gets no entry it did not have. The old layout cannot hold one
// account's own change, so such a change moves the document to the other one.
export function withAccountEntry(
  document: CliSettingsDocument,
  account: AccountRef,
  entry: CliAccountSettings,
): CliSettingsDocument {
  if (isDeepStrictEqual(entry, accountEntry(document, account))) return document;
  return {
    ...document,
    layout: "accounts",
    accounts: { ...document.accounts, [account.id]: entry },
  };
}

// Whether the `settings` of an old-layout file say anything for the platform's
// account: a key in its platform block, or one that applies to each account,
// under any name a version gave it.
export function oldLayoutHoldsAccount(settings: unknown, platform: Platform): boolean {
  if (!isRecord(settings)) return false;
  const version = settingsVersion(settings);
  return Object.entries(settings).some(([key, value]) => {
    if (key === SETTINGS_SCHEMA_VERSION_KEY) return false;
    if (key === "platform") {
      const block = isRecord(value) ? value[platform] : undefined;
      return isRecord(block) && Object.keys(block).length > 0;
    }
    return landingPaths({ [key]: value }, [platform], version).some((landing) => {
      const [name, block] = landing.split(".");
      if (name === "platform") return block === undefined || block === platform;
      if (scopeOf(name) === "old-layout") return true;
      return (
        ACCOUNT_SETTING_KEYS.includes(name as AccountSettingKey)
        && accountHasSetting(platform, name as AccountSettingKey)
      );
    });
  });
}

function settingsVersion(settings: RawRecord): RawRecord {
  return Object.hasOwn(settings, SETTINGS_SCHEMA_VERSION_KEY)
    ? { [SETTINGS_SCHEMA_VERSION_KEY]: settings[SETTINGS_SCHEMA_VERSION_KEY] }
    : {};
}

// Diagnostics and errors of an `accounts` file name full paths in the file, such
// as `accounts.twitch-2.enabled`. Errors of the old layout keep their paths
// relative to `settings`, as parseCliSettingsWithDiagnostics reports them.
export function parseSettingsDocument(raw: { settings?: unknown; accounts?: unknown }): {
  document: CliSettingsDocument;
  diagnostics: CliSettingsDiagnostic[];
} {
  if (raw.accounts === undefined) {
    const { settings, diagnostics } = parseCliSettingsWithDiagnostics(raw.settings);
    return {
      document: {
        layout: "old",
        shared: sharedPart(settings),
        accounts: {
          twitch: accountPart(settings, "twitch"),
          kick: accountPart(settings, "kick"),
        },
      },
      diagnostics: diagnostics.map(settingsDiagnostic),
    };
  }
  return parseAccountsLayout(raw.settings === undefined ? {} : raw.settings, raw.accounts);
}

function parseAccountsLayout(
  settings: unknown,
  accounts: unknown,
): ReturnType<typeof parseSettingsDocument> {
  if (!isRecord(settings)) throw new Error('Config "settings" must be a JSON object');
  if (!isRecord(accounts)) throw new Error('Config "accounts" must be a JSON object');
  // One version covers both blocks. A version this build cannot read is the
  // whole file's problem, so it is thrown here, before any key is judged.
  const version = settingsVersion(settings);
  migrateSettings(version);

  const offenders: CliSettingsOffender[] = [];
  const diagnostics: CliSettingsDiagnostic[] = [];
  const allAccounts = withoutMisplacedSettings(settings, version, offenders);
  const shared = parseCollecting(allAccounts, offenders, (offender) =>
    rootedOffender(offender, "settings", allAccounts),
  );
  diagnostics.push(...(shared?.diagnostics ?? []).map(settingsDiagnostic));

  const entries: CliSettingsDocument["accounts"] = {};
  for (const [id, entry] of Object.entries(accounts)) {
    const root = `accounts.${id}`;
    const platform = platformOfAccountId(id);
    if (!platform) {
      offenders.push({
        path: root,
        message: `"${root}" is not an account id; expected one such as "twitch" or "kick-2"`,
      });
      continue;
    }
    if (!isRecord(entry)) {
      offenders.push({ path: root, message: `"${root}" must be a JSON object` });
      continue;
    }
    const { own, block } = splitEntry(entry, root, platform, version, offenders);
    const parsed = parseCollecting(
      // Settings that are invalid by themselves were reported above.
      { ...(shared ? allAccounts : version), ...own, platform: { [platform]: block } },
      offenders,
      (offender) =>
        isOtherPlatformPath(offender.path, platform)
          ? undefined
          : rootedOffender(offender, root, own, platform),
    );
    if (!parsed) continue;
    entries[id] = accountPart(parsed.settings, platform);
    for (const diagnostic of parsed.diagnostics) {
      // The rest is about `settings`, and was reported once above.
      if (
        Object.hasOwn(own, diagnostic.path.split(".")[0])
        || diagnostic.path.startsWith(`platform.${platform}.`)
      )
        diagnostics.push(entryDiagnostic(diagnostic, root, platform, entries[id]));
    }
  }

  if (!shared || offenders.length > 0) throw new CliSettingsValidationError(offenders);
  return {
    document: { layout: "accounts", shared: sharedPart(shared.settings), accounts: entries },
    diagnostics,
  };
}

// Parses one block, adding what it rejects to `offenders` so that one error
// lists every problem in the file.
function parseCollecting(
  raw: RawRecord,
  offenders: CliSettingsOffender[],
  locate: (offender: CliSettingsOffender) => CliSettingsOffender | undefined,
) {
  try {
    return parseCliSettingsWithDiagnostics(raw);
  } catch (error) {
    if (!(error instanceof CliSettingsValidationError)) throw error;
    for (const offender of error.offenders) {
      const located = locate(offender);
      if (located) offenders.push(located);
    }
    return undefined;
  }
}

function scopeOf(path: string): SettingScope | undefined {
  const key = path.split(".")[0];
  return Object.hasOwn(SETTING_SCOPES, key)
    ? SETTING_SCOPES[key as keyof typeof SETTING_SCOPES]
    : undefined;
}

// `settings` without the keys that cannot stand there beside `accounts`.
function withoutMisplacedSettings(
  settings: RawRecord,
  version: RawRecord,
  offenders: CliSettingsOffender[],
): RawRecord {
  const kept: RawRecord = {};
  for (const [key, value] of Object.entries(settings)) {
    const path = `settings.${key}`;
    if (key === SETTINGS_SCHEMA_VERSION_KEY) {
      kept[key] = value;
      continue;
    }
    if (key === "platform") {
      offenders.push(...misplacedPlatformOffenders(value));
      continue;
    }
    const scopes = landingPaths({ [key]: value }, PLATFORMS, version).map(scopeOf);
    if (scopes.includes("old-layout")) {
      offenders.push({
        path,
        message: `"${path}" exists only in the old layout; set "watchSourcePriority" in the account's entry under "accounts" instead`,
      });
    } else if (scopes.includes("account")) {
      offenders.push({
        path,
        message: `"${path}" belongs to one account; move it into the account's entry under "accounts"`,
      });
    } else {
      kept[key] = value;
    }
  }
  return kept;
}

function misplacedPlatformOffenders(platforms: unknown): CliSettingsOffender[] {
  const offenders: CliSettingsOffender[] = [];
  for (const [name, block] of isRecord(platforms) ? Object.entries(platforms) : []) {
    if (!PLATFORMS.includes(name as Platform) || !isRecord(block)) continue;
    for (const key of Object.keys(block)) {
      const path = `settings.platform.${name}.${key}`;
      offenders.push({
        path,
        message: `"${path}" belongs to one account; move it to "accounts.${name}.${key}"`,
      });
    }
  }
  if (offenders.length > 0) return offenders;
  return [
    {
      path: "settings.platform",
      message:
        '"settings.platform" cannot stand beside "accounts"; each platform\'s settings go into the account\'s entry there',
    },
  ];
}

// Sorts an entry's flat keys into the full settings shape: the account's own
// keys at the top and its platform's in their block. A key that cannot stand in
// an entry is reported and left out.
function splitEntry(
  entry: RawRecord,
  root: string,
  platform: Platform,
  version: RawRecord,
  offenders: CliSettingsOffender[],
): { own: RawRecord; block: RawRecord } {
  const own: RawRecord = {};
  const block: RawRecord = {};
  for (const [key, value] of Object.entries(entry)) {
    const path = `${root}.${key}`;
    const refuse = (message: string) => offenders.push({ path, message: `"${path}" ${message}` });
    if (key === "platform") {
      refuse(`is not used: an entry is flat, so put its settings straight into "${root}"`);
      continue;
    }
    if (key === SETTINGS_SCHEMA_VERSION_KEY) {
      refuse(`belongs in "settings.${key}", which covers every entry`);
      continue;
    }
    if (ACCEPTED_PATHS.has(`platform.${platform}.${key}`)) {
      block[key] = value;
      continue;
    }
    const other = PLATFORMS.find((name) => ACCEPTED_PATHS.has(`platform.${name}.${key}`));
    if (other) {
      refuse(`is a setting of ${PLATFORM_LABELS[other]} accounts only`);
      continue;
    }

    // An older version may have had the key in the platform block or at the top.
    // It belongs to the block when a migration takes it from there.
    const fromBlock = landingPaths(
      { platform: { [platform]: { [key]: value } } },
      [platform],
      version,
    );
    const inBlock = !fromBlock.includes(`platform.${platform}.${key}`);
    const landings = inBlock ? fromBlock : landingPaths({ [key]: value }, [platform], version);
    const scopes = landings.map(scopeOf);
    if (scopes.includes("old-layout")) {
      refuse(`exists only in the old layout; set "${root}.watchSourcePriority" instead`);
    } else if (scopes.includes("all")) {
      refuse(`applies to every account; it belongs in "settings", as "settings.${key}"`);
    } else if (
      ACCOUNT_SETTING_KEYS.includes(key as AccountSettingKey)
      && !accountHasSetting(platform, key as AccountSettingKey)
    ) {
      const owner = PLATFORMS.find((name) => accountHasSetting(name, key as AccountSettingKey));
      refuse(`is a setting of ${owner ? PLATFORM_LABELS[owner] : "other"} accounts only`);
    } else if (
      // `enabledLogLevels` is accepted under `settings` alone, with a warning.
      (ACCEPTED_PATHS.has(key) && scopeOf(key) === undefined)
      || landings.some(
        (landing) => landing.startsWith(`platform.${platform}.`) && !ACCEPTED_PATHS.has(landing),
      )
    ) {
      offenders.push({ path, message: `unknown setting "${path}"` });
    } else if (inBlock) {
      block[key] = value;
    } else {
      own[key] = value;
    }
  }
  return { own, block };
}

// Where the one setting in `raw` ends up once every migration has run, as
// `autoClaim` or `platform.twitch.enabled`. Comparing with the same document
// without it also catches a value that only changes other settings, such as
// `running: false`, so the scopes hold for keys of any version without a
// second list of renames. A setting that is simply dropped lands nowhere.
function landingPaths(
  raw: RawRecord,
  platforms: readonly Platform[],
  version: RawRecord,
): string[] {
  const emptyBlocks = Object.fromEntries(platforms.map((platform) => [platform, {}]));
  const blocks = isRecord(raw.platform) ? raw.platform : {};
  const without = settingValues(migrateSettings({ ...version, platform: emptyBlocks }).settings);
  const migrated = migrateSettings({
    ...version,
    ...raw,
    platform: { ...emptyBlocks, ...blocks },
  });
  const written = settingValues(raw);
  const landings = new Set<string>();
  for (const [path, value] of settingValues(migrated.settings)) {
    if (written.has(path) || !without.has(path) || !isDeepStrictEqual(value, without.get(path)))
      landings.add(path);
  }
  for (const { code, replacement, replacements } of migrated.diagnostics) {
    const targets = replacements ?? (replacement ? [replacement] : []);
    for (const target of targets) landings.add(settingPath(target));
    // The moves that name no single path went into the platform blocks.
    if (targets.length === 0 && code === "moved_property") landings.add("platform");
  }
  return [...landings];
}

function settingValues(settings: RawRecord): Map<string, unknown> {
  const values = new Map<string, unknown>();
  for (const [key, value] of Object.entries(settings)) {
    if (key !== "platform") {
      values.set(key, value);
      continue;
    }
    for (const [platform, block] of Object.entries(isRecord(value) ? value : {})) {
      for (const [name, entry] of Object.entries(isRecord(block) ? block : {}))
        values.set(`platform.${platform}.${name}`, entry);
    }
  }
  return values;
}

// Cuts a path down to the setting it is in: `platform.twitch.rewardFilter.kinds`
// is in `platform.twitch.rewardFilter`.
function settingPath(path: string): string {
  const parts = path.split(".");
  return parts.slice(0, parts[0] === "platform" ? 3 : 1).join(".");
}

function isOtherPlatformPath(path: string, platform: Platform): boolean {
  return path.startsWith("platform.") && !path.startsWith(`platform.${platform}.`);
}

// A path of the full settings shape as the file has it.
function rootedPath(path: string, root: string, platform?: Platform): string {
  const prefix = `platform.${platform}.`;
  return `${root}.${platform && path.startsWith(prefix) ? path.slice(prefix.length) : path}`;
}

function rootedPlatformNames(message: string, root: string, platform: Platform): string {
  return message
    .replaceAll("platform.twitch and platform.kick ", `${root}.`)
    .replace(new RegExp(`\\bplatform\\.${platform}(?=[".\\s]|$)`, "g"), root);
}

// Points an offender of the full settings shape at the place the user wrote.
// `written` holds the top-level keys that came from there.
function rootedOffender(
  offender: CliSettingsOffender,
  root: string,
  written: RawRecord,
  platform?: Platform,
): CliSettingsOffender {
  const topLevel = !offender.path.includes(".");
  const message = offender.message.replace(
    /("|under )([^".\s]+)(?=(["\s.]|$))/g,
    (match, lead: string, name: string, next: string) =>
      // A quoted bare name may also be a key nested in a setting.
      Object.hasOwn(written, name) && (next === "." || (lead === '"' && topLevel))
        ? `${lead}${root}.${name}`
        : match,
  );
  return {
    path: rootedPath(offender.path, root, platform),
    message: platform ? rootedPlatformNames(message, root, platform) : message,
  };
}

function replacedMessage(
  { code }: CliSettingsDiagnostic,
  path: string,
  replacement: string,
): string {
  return `${path} ${code === "moved_property" ? "moved to" : "is deprecated; use"} ${replacement}`;
}

function settingsDiagnostic(diagnostic: CliSettingsDiagnostic): CliSettingsDiagnostic {
  const path = rootedPath(diagnostic.path, "settings");
  if (diagnostic.code === "limit_exceeded") return { ...diagnostic, path };
  const { replacement, replacements } = diagnostic;
  if (replacement) {
    const target = rootedPath(replacement, "settings");
    const message = replacedMessage(diagnostic, path, target);
    return { ...diagnostic, path, replacement: target, message };
  }
  return {
    ...diagnostic,
    path,
    ...(replacements && {
      replacements: replacements.map((target) => rootedPath(target, "settings")),
    }),
    message: diagnostic.message.startsWith(diagnostic.path)
      ? `settings.${diagnostic.message}`
      : diagnostic.message,
  };
}

// The same for an entry, where a value that moved onto both platforms moved
// only within this account.
function entryDiagnostic(
  diagnostic: CliSettingsDiagnostic,
  root: string,
  platform: Platform,
  entry: CliAccountSettings,
): CliSettingsDiagnostic {
  const path = rootedPath(diagnostic.path, root, platform);
  if (diagnostic.code === "limit_exceeded") return { ...diagnostic, path };
  const { code, replacement, replacements } = diagnostic;
  const targets = (replacements ?? (replacement ? [replacement] : []))
    .filter((target) => !isOtherPlatformPath(target, platform))
    .map((target) => rootedPath(target, root, platform));
  if (targets.length === 1) {
    const message = replacedMessage(diagnostic, path, targets[0]);
    return { code, path, replacement: targets[0], message };
  }
  if (targets.length > 1) {
    // Only the old switch for pinned campaigns only has two targets, the lists of
    // reward kinds that farm the other campaigns. It empties both, or does nothing.
    const { kinds, favouriteKinds } = entry.rewardFilter;
    const emptied = kinds.length === 0 && favouriteKinds.length === 0;
    const message = `${path} is from an older version${
      emptied ? `; ${targets.join(" and ")} are now empty` : " and changes nothing here"
    }`;
    return { code, path, replacements: targets, message };
  }
  const message = diagnostic.message.startsWith("platform.")
    ? diagnostic.message
    : `${root}.${diagnostic.message}`;
  return { code, path, message: rootedPlatformNames(message, root, platform) };
}
