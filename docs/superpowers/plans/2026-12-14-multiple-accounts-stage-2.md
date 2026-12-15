# Multiple Accounts, Stage 2: Settings — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each account its own farming settings, keep the rest shared, and show on the Settings page which of the two is being edited.

**Architecture:** One scope table in `@lurkloot/shared` says whether a setting belongs to an account or to all accounts. `config.json` gains an `accounts` block; the CLI reads both layouts into one settings document and composes today's `EngineSettings` from it for each engine, so core does not change. The app UI still merges its two accounts into one snapshot, now with each account's own values beside the shared ones.

**Tech Stack:** TypeScript (strict, ESM), pnpm workspace, Node 24+, `jsonc-parser`, Vitest, React.

**Spec:** `docs/superpowers/specs/2026-12-13-multiple-accounts-design.md`, sections "Settings scopes", "`config.json`", "Commands" and "Settings page".

**Not in this plan (stage 3):** adding a second account, targeted sign-in, Pause all, copying settings to a new account, the account list in the switcher, account names in alerts. Stage 2's code must handle several accounts on one platform, and its tests use them, but no command, route or screen creates one.

**Execution, as chosen for stage 1:** subagent-driven, with the work balanced between the Claude providers, and GPT 6.3 Astra available for reviews.

## Global Constraints

- Work on branch `feat/multiple-accounts-settings` in `.worktrees/multiple-accounts-settings`, based on `feat/multiple-accounts-engines` (#1323), in five stacked draft pull requests, each part of #1322. All five are built in that worktree, one branch after the other:

  | Branch | Based on | Tasks |
  |---|---|---|
  | `feat/multiple-accounts-settings` | `feat/multiple-accounts-engines` | 1–4: settings per account in the CLI |
  | `feat/account-settings-commands` | the one above | 5: commands and template |
  | `feat/app-account-settings` | the one above | 6–7: the app reads and saves them |
  | `feat/settings-scope-switch` | the one above | 8–9: the Settings page |
  | `docs/account-settings` | the one above | 10: guards and guide |

  Between the first and the third, the app still shows one value for both accounts, so no release may contain only part of the stack. `pnpm check` passes on each branch.
- `@lurkloot/core` does not change. `EngineSettings` keeps its shape.
- No layered settings: a missing key means the default, never another account's or a shared value.
- Reading never writes. `run` never writes `config.json`. Only `serve`, `config import` and `auth remove` do.
- A file without `accounts` stays valid indefinitely, and a save that changes only all-accounts settings leaves it in that layout.
- Ids in `accounts` match `/^(twitch|kick)(-[1-9]\d*)?$/`. The entry's platform comes from its id.
- The extension's popup and app tab look and behave as before. Its settings, storage and export format do not change.
- Notification secrets are never exported, printed or logged. `config.json.bak` gets the same file mode the config would get.
- No new credentials or platform user ids in `/v1` answers.
- Diagnostics, CLI output and log lines are English literals. New UI text goes through the locale catalogs, and one Haiku subagent translates it.
- Tests use no real credentials and make no live Twitch or Kick calls.

## Review Focus

1. **The config is converted while the user has it open in an editor, or it is a symlink or a single mounted file that cannot be renamed over:** the save fails as a whole with today's error, and the original keeps its content. A backup may remain. (Task 3)
2. **`config.json.bak` already exists from an earlier conversion:** it is not overwritten. (Task 3)
3. **An old config relies on `idleWatchlistFallbackOnly` for its watch order:** the order is the same after conversion, although the key is gone. (Tasks 2, 3)
4. **The user pastes an old-layout example (`settings.autoClaim`) into a converted file:** a running `serve` keeps the settings it last read and says why, and the error names the place the key belongs. (Tasks 2, 3)
5. **The user changes a setting for Kick and at once switches to Twitch:** the late answer does not show Kick's value under Twitch, and the save goes to Kick. (Tasks 6, 7)

## Decisions the spec left open

- **An account's export file has its own `kind`**, `lurkloot-account-settings`. The extension and older versions already refuse an unknown kind, so neither needs a change.
- **An account's export file holds only per-account settings.** `config import --account` with a full file takes only that account's half.
- **`config import` now keeps comments**, because it uses the same writer as `serve`.
- **`auth remove` converts an old-layout file** that holds settings for the account, since that layout cannot drop one account's `autoClaim`.
- **The command-line app has no reset today**, so "Reset acts on the scope shown" needs a new one: "Reset settings". It leaves farming on or off as it is, and does not touch language or theme.
- **Every guide example moves to the new layout**, since pasting an old one into a new file is an error.

## File Map

| File | Responsibility |
|---|---|
| `packages/shared/src/settingScopes.ts` (new) | The scope table and helpers to split settings and patches by it |
| `packages/cli/src/settingsDocument.ts` (new) | Both config layouts as one document; composing one account's settings from it |
| `packages/cli/src/config.ts` | Reading the file, the generated template, the layout errors |
| `packages/cli/src/settingsStore.ts` | Writing the document: edits, conversion, backup |
| `packages/cli/src/runtime/settingsHub.ts` | Views and adoption per account, by scope |
| `packages/cli/src/settingsTransfer.ts` (new) | `config export` and `config import` payloads |
| `packages/cli/src/index.ts` | Commands |
| `packages/app-ui/src/accountRouting.ts` | Sends each key of a patch to the right account; merged snapshot with each account's values |
| `packages/ui/src/accountSettings.ts` (new) | Which values the viewed account shows, and optimistic edits to them |
| `packages/ui/src/settings.tsx`, `settingsRegistry.tsx`, `settingsSearch.ts` | Scope of each row, the switch, labelled results, Reset settings |

---

### Task 1: Scope table

**Files:**
- Create: `packages/shared/src/settingScopes.ts`
- Test: `packages/extension/tests/settingScopes.test.ts`, `packages/cli/tests/settingScopes.test.ts`

**Interfaces:**
- Produces:

```ts
// "account": each account has its own. "all": one value for every account.
// "extension": the CLI pins it. "old-layout": read from old configs only.
export type SettingScope = "account" | "all" | "extension" | "old-layout";
export const SETTING_SCOPES: { readonly [K in keyof EngineSettings]: SettingScope }; // `as const satisfies`
export type AccountSettingKey;                       // the keys marked "account", `platform` left out
export type AccountOwnSettings = Pick<EngineSettings, AccountSettingKey>;
export const ACCOUNT_SETTING_KEYS: readonly AccountSettingKey[];
// The platforms whose accounts have the setting; `twitchExtensions` is Twitch's.
export function accountHasSetting(platform: Platform, key: AccountSettingKey): boolean;
export function accountOwnSettings(settings: EngineSettings): AccountOwnSettings;
export function splitSettingsPatch(patch: SettingsPatch): {
  platform?: SettingsPatch["platform"];
  account: SettingsPatch;                            // "account" keys outside `platform`
  all: SettingsPatch;                                // everything else
};
```

- [ ] **Step 1: Write the failing tests.**
  - The scopes are exactly the spec's two columns. `tablessMode`, `pauseOnManualWatch`, `autoStartDropFarming` and `tablessFallbackFailureLimit` are `"extension"`, `idleWatchlistFallbackOnly` is `"old-layout"`.
  - `splitSettingsPatch({ autoClaim: false, pollIntervalMinutes: 3, platform: { kick: { enabled: false } } })` puts one key in each part. A key that is not in the table, such as `languageOverride`, goes to `all`.
  - No key of `platform.twitch` or `platform.kick` has the name of an `AccountSettingKey`, because an account entry is flat.
  - In the CLI suite: the first segment of every path from `cliAcceptedSettingPaths()` is a key of `SETTING_SCOPES`, except `enabledLogLevels`, and no accepted key is `"extension"`.
- [ ] **Step 2: Run. Expected: FAIL.** `pnpm --filter @lurkloot/extension test settingScopes` and the same for `@lurkloot/cli`.
- [ ] **Step 3: Implement.** Check that adding a field to `EngineSettings` without a scope fails `pnpm --filter @lurkloot/shared typecheck`, then undo that edit.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(shared): say which settings belong to an account`

### Task 2: Read both layouts into one document

**Files:**
- Create: `packages/cli/src/settingsDocument.ts`
- Modify: `packages/cli/src/config.ts` (`CONFIG_KEYS`, `CliConfig`, `parseConfig`), `packages/cli/src/settings.ts`
- Test: `packages/cli/tests/settingsDocument.test.ts`, `packages/cli/tests/config.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
export interface AccountRef { id: string; platform: Platform }
export type CliSharedSettings;                       // CliSettings' "all" keys
export type CliAccountSettings<P extends Platform = Platform>; // flat: the platform block plus its AccountOwnSettings
export interface CliSettingsDocument {
  layout: "old" | "accounts";
  shared: CliSharedSettings;
  accounts: Record<string, CliAccountSettings>;      // complete entries; "old" always has exactly twitch and kick
}
export function platformOfAccountId(id: string): Platform | undefined;
export function parseSettingsDocument(raw: { settings?: unknown; accounts?: unknown }): { document: CliSettingsDocument; diagnostics: SettingsMigrationDiagnostic[] };
export function defaultAccountSettings<P extends Platform>(platform: P): CliAccountSettings<P>;
// Today's full shape for one account: shared values, its own, and the other platform at its defaults and off.
export function composeAccountSettings(document: CliSettingsDocument, account: AccountRef): CliSettings;
// The reverse: the document with the shared values and this account's entry taken from `settings`.
export function withAccountSettings(document: CliSettingsDocument, account: AccountRef, settings: CliSettings): CliSettingsDocument;
```

  `CliConfig` gains `document: CliSettingsDocument`. Its `settings` stays until Task 5 removes the last use, so each task compiles and passes on its own. For an `accounts` file it holds both platforms, with Twitch's value where the old shape has room for one. Nothing is released in between.

- [ ] **Step 1: Write the failing document tests:**
  - Old layout with `autoClaim: false` and both platform blocks: `twitch` and `kick` both get `autoClaim: false` and their own block; `twitch-2` composes to defaults.
  - New layout: an entry with two keys has defaults for the rest. A missing entry, and `accounts: {}`, give defaults with `enabled: true`.
  - `idleWatchlistFallbackOnly: true` in an old file without `watchSourcePriority` gives each entry the order it has today. In an `accounts` file the key is an error.
  - A file at an older `schemaVersion` (pick one whose migration renames a platform key) migrates entries of both platforms; warnings name `accounts.twitch-2.<key>`, as the user wrote it. Entries and `settings` without a version follow today's rule for an unversioned block.
  - `accounts` together with `settings.autoClaim` or `settings.platform` is one error: it names `settings.autoClaim` and says to move it into the account's entry under `accounts`. `settings.platform.twitch.enabled` names `accounts.twitch.enabled`.
  - Errors that name the path: an invalid id (`Twitch`, `twitch-0`, `youtube`), an entry that is not an object, `accounts` that is not an object, an unknown key, `twitchExtensions` in a Kick entry, `pollIntervalMinutes` in an entry (which says it belongs in `settings`).
  - `withAccountSettings(doc, a, composeAccountSettings(doc, a))` equals `doc`, for both layouts.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** For each entry, expand it and `settings` into the full shape, run `parseCliSettingsWithDiagnostics` on that, and keep the account's part; take the shared part from `settings` alone. So there is still one migration and one set of rules. Report a diagnostic about `settings` once, not once per entry.
- [ ] **Step 4: Run the CLI suite. Expected: PASS, with no edits to existing tests.**
- [ ] **Step 5: Commit:** `feat(cli): read settings per account from config.json`

### Task 3: Write the new layout

**Files:**
- Modify: `packages/cli/src/settingsStore.ts`, `packages/cli/src/settingsDocument.ts` (the store interface)
- Test: `packages/cli/tests/settingsStore.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:

```ts
// settingsDocument.ts. `SettingsStore` in run.ts stays the single-account store an engine uses.
export interface AccountsSettingsStore {
  load(account: AccountRef): Promise<EngineSettings>;
  save(account: AccountRef, settings: EngineSettings): Promise<void>;
  applyPatch?(account: AccountRef, current: EngineSettings, patch: SettingsPatch): EngineSettings;
}
// settingsStore.ts, beside createCliSettingsStore, which Task 4 deletes.
export function createAccountsConfigStore(configPath: string, options?: AccountsConfigStoreOptions): AccountsConfigStore;
export interface AccountsConfigStore extends Required<AccountsSettingsStore> {
  readonly configPath: string;
  // Read, change and write under the same queue as `save`. Returns the backup's path when the file was converted.
  update(change: (document: CliSettingsDocument) => CliSettingsDocument): Promise<{ changed: boolean; backup?: string }>;
}
export interface AccountsConfigStoreOptions { onConverted?: (backup: string) => void /* beside today's options */ }
```

- [ ] **Step 1: Write the failing tests:**
  - The existing round-trip, comment, atomic-write and symlink tests run for both layouts, through `describe.each`.
  - Old file, save of `pollIntervalMinutes` only: the layout stays and no backup is made.
  - Old file, save of one per-account key: the file now has `accounts.twitch` and `accounts.kick`, no per-account key under `settings`, and the same effective settings apart from the change. `config.json.bak` is byte-identical to the old file and has the mode the config gets. Comments outside the moved keys survive, as do `transport`, `authDir` and key order.
  - Converting writes the keys the old file set plus those whose value differs from the default, so a file with `idleWatchlistFallbackOnly: true` ends with an explicit `watchSourcePriority` and without that key.
  - With a different `config.json.bak` present, the backup is `config.json.bak-2`, and the first one is unchanged. With an identical one, no new copy is made.
  - A failed backup or a failed rename leaves the config as it was, and the save rejects.
  - In an `accounts` file, a save through `twitch` leaves the entries `twitch-2` and `kick-7` byte-identical, comments included, although nothing knows those ids. The first save for an id without an entry adds one with only the keys that differ from the defaults.
  - Two saves at once through two ids both land.
  - A patch through `kick` that sets `platform.twitch` or `twitchExtensions` is `unrepresentable` and names the path. A patch that sets `idleWatchlistFallbackOnly` in an `accounts` file is too.
  - Adding `settings.autoClaim` by hand to a converted file: `load` keeps the last good settings and `onUnreadable` is called once; `save` refuses.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** Keep the rule that the edited text is parsed back and must equal the target document, unknown ids included, before anything is written. Write the backup before the rename, through `writeTempFile` in the same directory as the real file.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): save settings per account in config.json`

### Task 4: Engines on their own settings

**Files:**
- Modify: `packages/cli/src/runtime/{settingsHub,run,serve,accountRoutes,supervisor,discover}.ts`, `packages/cli/src/index.ts`, `packages/cli/src/settingsStore.ts` (delete `createCliSettingsStore`), `packages/cli/src/notificationEnv.ts` (`withNotificationEnvOverride` wraps an `AccountsSettingsStore`)
- Test: `packages/cli/tests/{settingsHub,runAccounts,serve,supervisor,discover}.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `createSettingsHub(store: AccountsSettingsStore, logger: Logger): SettingsHub`, with `view`, `write` and `register` as today; `AccountRoutesOptions.loadSettings(account: AccountRef): Promise<EngineSettings>`; `RunOptions.settings`, `discover` and the diagnostics export take the `CliSettingsDocument` and compose per account.

- [ ] **Step 1: Write the failing tests:**
  - A write of `autoClaim: false` through `twitch` calls no `adopt`, and `kick` and `twitch-2` still load `true`.
  - A write of `pollIntervalMinutes` through `twitch` is adopted by `kick` and `twitch-2`, each once, with the old value held until then, as today.
  - A write that changes both gives the others only the all-accounts key.
  - Pausing `twitch` leaves `twitch-2` on, in its settings, in `GET /v1/accounts` and after a restart.
  - Turning on a Twitch Extension for `twitch` changes nothing for `twitch-2`.
  - With a real `config.json` and two engines, concurrent writes of `priorityMode` on one and `watchPauseSchedule` on the other both end up in the file.
  - `run` on either layout farms each account with its own settings and never changes the file, byte for byte.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** `sharedChanges` uses the scope table instead of "everything but `platform`", and `withOnlyPlatform` goes away because composing already does it. Keep the timing rules and their comments; only what counts as shared changes. Existing hub tests that used `autoClaim` as the example of a shared key switch to an all-accounts one.
- [ ] **Step 4: Remove the stage 1 limitation** that accounts of one platform share `enabled`, in the code comments and in `docs/architecture.md`.
- [ ] **Step 5: Run the CLI suite. Expected: PASS.**
- [ ] **Step 6: Commit:** `feat(cli): farm each account with its own settings`

### Task 5: Commands and the template

**Files:**
- Create: `packages/cli/src/settingsTransfer.ts`
- Modify: `packages/cli/src/index.ts` (`validate-config`, `config`, `auth remove`, `run`, `serve`), `packages/cli/src/config.ts` (`defaultConfigJsonc`; `saveConfigSettings` and `CliConfig.settings` deleted), `packages/cli/src/settings.ts`
- Test: `packages/cli/tests/settingsTransfer.test.ts`, `packages/cli/tests/{config,auth}.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3; `farmAccounts` from `accountRegistry.ts`.
- Produces:

```ts
export const ACCOUNT_SETTINGS_EXPORT_KIND = "lurkloot-account-settings";
export interface AccountSettingsExport { kind: typeof ACCOUNT_SETTINGS_EXPORT_KIND; schemaVersion: number; exportedAt: string; platform: Platform; settings: CliAccountSettings }
// Both throw SettingsTransferError, whose message the command prints before it exits 1.
export function exportSettings(document: CliSettingsDocument, accounts: readonly AccountRef[], accountId?: string): SettingsExportEnvelope<unknown> | AccountSettingsExport;
export function importSettings(document: CliSettingsDocument, accounts: readonly AccountRef[], raw: unknown, accountId?: string): { document: CliSettingsDocument; diagnostics: SettingsMigrationDiagnostic[] };
export function unknownAccountWarnings(document: CliSettingsDocument, accounts: readonly AccountRef[]): string[];
```

- [ ] **Step 1: Write the failing transfer tests:**
  - One account per platform whose settings agree: the export is today's format and `parseSettingsImportPayload` from `@lurkloot/shared` accepts it. Importing it gives both accounts its `autoClaim`, and each its platform's half.
  - They differ in `priorityMode`, or there are two Twitch accounts: an export without `--account` fails, and the message lists the ids and, in the first case, the keys that differ. A difference in `twitchExtensions` is none, since Kick has no such setting.
  - `--account twitch-2` exports only its settings, with no notification channel. `parseSettingsImportPayload` rejects that file.
  - Importing an account's file: into an account of the same platform; refused for the other platform; without `--account`, into the platform's only account, and refused when there are several.
  - Importing a full file with `--account kick` changes `kick` only and no all-accounts setting. With two Twitch accounts and no `--account` it is refused.
  - An unknown id is refused and the ids are listed.
- [ ] **Step 2: Write the failing command tests:**
  - `validate-config` prints `settings` (all accounts) and `accounts` with every known account and every entry, complete and with secrets masked. The output's shape is the same for both layouts.
  - `validate-config`, `run` and `serve` warn once about an entry whose id is not in the registry, naming it. They do not warn about `twitch` or `kick` on a platform that has no account yet, so a fresh install is quiet.
  - `config import` keeps comments, and logs the backup's path when it converted the file.
  - `auth remove twitch` deletes `accounts.twitch`. With an old-layout file it converts first, unless the file holds nothing for the account. When the config cannot be written, the account is still removed, the command exits 0 and warns with the entry to delete. A `run` or `serve` reading the file at that moment must see a complete file.
- [ ] **Step 3: Run. Expected: FAIL.**
- [ ] **Step 4: Implement.** The generated template uses the new layout with the entries `twitch` and `kick`, keeping each setting's comment, and says that an entry is named after the id `lurkloot auth status` prints.
- [ ] **Step 5: Run the CLI suite. Expected: PASS.**
- [ ] **Step 6: Commit:** `feat(cli): export, import and remove one account's settings`

### Task 6: App routing by scope

**Files:**
- Modify: `packages/shared/src/messages.ts` (`saveSettings`, `RuntimeSnapshot`), `packages/app-ui/src/accountRouting.ts`, `packages/app-ui/fixture/controlPlane.ts`
- Test: `packages/app-ui/tests/accountRouting.test.ts`, `packages/extension/tests/controlPlaneContract.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
// messages.ts, saveSettings: whose account the patch's per-account keys outside
// `platform` are for. Only a host with settings per account reads it, and it never reaches serve.
accountPlatform?: Platform;
// RuntimeSnapshot: each account's own values, where accounts have their own. The extension leaves it out.
accountSettings?: Record<Platform, AccountOwnSettings>;
```

- [ ] **Step 1: Write the failing tests:**
  - `{ autoClaim: false }` with `accountPlatform: "kick"` is one request, to `kick`, without `accountPlatform` in it. Without `accountPlatform` it is refused and nothing is sent.
  - `{ autoClaim: false, pollIntervalMinutes: 3, platform: { twitch: {…} } }` with `accountPlatform: "kick"`: the Twitch block and the shared key go in one request, `autoClaim` in the other, and no value is sent twice. The existing rules for order, ticks and failures hold.
  - A tick asked for with only per-account keys ticks that account alone.
  - The joined snapshot's `accountSettings` has each account's own values. An account that never answered has the defaults, and its `enabled` comes from `GET /v1/accounts`, never from the other account's snapshot.
  - Overlapping requests: a late answer from Kick does not change `accountSettings.twitch`, and a poll that started before a change to Kick's `autoClaim` does not undo it.
- [ ] **Step 2: Run:** `pnpm --filter @lurkloot/app-ui test accountRouting`. **Expected: FAIL.**
- [ ] **Step 3: Implement**, with `splitSettingsPatch`. Give the fixture two accounts that differ in `autoClaim` and `priorityMode`.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(app-ui): send each setting to its account`

### Task 7: Views show the viewed account's values

Campaign order is changed in the Queue as well as on the Settings page, so every view needs the right account's value.

**Files:**
- Create: `packages/ui/src/accountSettings.ts`
- Modify: `packages/ui/src/Popup.tsx` (`updateSettings`, `snapshotWithMergedSettings`, `adoptCommittedSettings` and where `settings` is derived)
- Test: `packages/extension/tests/accountSettings.test.ts`, `packages/app-ui/tests/app.test.tsx`

**Interfaces:**
- Consumes: Tasks 1, 6.
- Produces:

```ts
export interface StoredSettings { settings: ExtensionSettings; accountSettings?: Record<Platform, AccountOwnSettings> }
// What the views of one platform read. Without accountSettings, `settings` itself, so the extension renders exactly as before.
export function settingsOf(stored: StoredSettings, platform: Platform): ExtensionSettings;
// An edit applied before the host answers, to the account it was made for.
export function withSettingsEdit(stored: StoredSettings, patch: SettingsPatch, platform: Platform): StoredSettings;
```

- [ ] **Step 1: Write the failing tests:**
  - `settingsOf` returns the same object when there is no `accountSettings`. Otherwise `autoClaim` is the platform's own and `pollIntervalMinutes` the shared one.
  - `withSettingsEdit` with `{ autoClaim: false }` for Kick leaves Twitch's value alone.
  - In the mounted app: the Queue's order differs between Twitch and Kick; changing it on Kick sends `accountPlatform: "kick"` and Twitch still shows its own.
  - Change Kick's order, switch to Twitch before the answer comes, then let it fail: Twitch never shows Kick's value, and Kick is back to its stored one.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** `updateSettings` fixes the platform when it is called, not when the queued save runs. The extension's messages must not gain the field: send it only when the snapshot has `accountSettings`.
- [ ] **Step 4: Run the extension, app UI and site suites. Expected: PASS, with no edits to existing popup tests.**
- [ ] **Step 5: Commit:** `feat(popup): show each account's own settings`

### Task 8: The Settings page's switch

**Files:**
- Modify: `packages/ui/src/{settingsRegistry,settings,settingsControls,hostCapabilities,Popup}.tsx`, `packages/ui/src/settingsSearch.ts`, `packages/app-ui/src/adapter.ts`, `packages/locales/messages/*.json`, and every other place that declares all host capabilities
- Test: `packages/extension/tests/{settingsSearch,settingsRegistry}.test.ts`, `packages/app-ui/tests/settingsScope.test.tsx`

**Interfaces:**
- Consumes: Tasks 1, 7.
- Produces: `PopupHostCapabilities.accountSettings: boolean`, `false` by default and `true` in `CLI_HOST_CAPABILITIES`; `SettingsEntryDef.scope: "account" | "all"`, required; and

```ts
export type ShownScope = "account" | "all";
export function settingsInScope(sections: SettingsSectionDef[], scope: ShownScope, platform: Platform): SettingsSectionDef[];
```

  New strings: `settingsScopeAll` "All accounts", `settingsScopeLabel` "Settings for", `settingsScopeAccountHint` "Only for $1 on $2.", `settingsScopeAllHint` "For every account.".

- [ ] **Step 1: Write the failing registry tests:**
  - Every entry that edits an engine setting has that setting's scope from `SETTING_SCOPES`; a row for a `platform` key is `"account"`, one for `compatibility` is `"all"`. Language and theme are `"all"`.
  - `settingsInScope(…, "account", "kick")` has Kick's section and the general per-account rows, and nothing of Twitch, its extensions included. `"all"` has no per-account row. Together, over both platforms, they give every entry exactly once. Groups and sections left empty are gone.
- [ ] **Step 2: Write the failing page tests**, in the mounted app:
  - The title row has a switch with the account's username, or the platform's name when the username is unknown, and **All accounts**. Under it is one line saying whom the settings apply to. The page opens on the account, also after it was left on **All accounts**.
  - Switching the viewed account while on **All accounts** stays there. On the account it shows the new one's values.
  - Search finds rows of both scopes, each card labelled with the username or **All accounts**; a group with rows of both scopes gives two cards. It finds nothing of the other platform's account.
  - Opening Settings on a group from elsewhere shows the scope that has the group.
  - The switch works by keyboard and has an accessible name.
  - In the extension, in both frames: no switch, no labels, and the same rows as before (`popupWindowFrame` and `windowFrameHosts` stay unchanged and green).
- [ ] **Step 3: Run. Expected: FAIL.**
- [ ] **Step 4: Implement** with the existing `Segmented` control as the title's action and the existing search toolbar. Look at `docs/superpowers/specs/2026-12-13-multiple-accounts/accounts-and-settings.png` first. A long username is cut short, so the row never grows past one line on a window of the minimum width.
- [ ] **Step 5: Add the English strings only.** After Task 9, one Haiku subagent translates both tasks' strings into the other 17 catalogs. Until then the locale key check fails on this branch.
- [ ] **Step 6: Run. Expected: PASS.** Then look at it with `pnpm dev:app:fixture`: both scopes, a search, the narrowest window and an RTL language.
- [ ] **Step 7: Commit:** `feat(popup): choose whose settings the Settings page edits`

### Task 9: Reset settings

**Files:**
- Modify: `packages/ui/src/{settings,Popup}.tsx`, `packages/ui/src/accountSettings.ts`, `packages/locales/messages/en.json`
- Test: `packages/extension/tests/accountSettings.test.ts`, `packages/app-ui/tests/settingsScope.test.tsx`

**Interfaces:**
- Consumes: Tasks 7, 8.
- Produces:

```ts
// `managed`: notification fields the host sets itself, which a patch may not touch.
export function resetPatch(scope: ShownScope, platform: Platform, managed?: Partial<Record<NotificationChannelId, readonly string[]>>): SettingsPatch;
```

  New strings: `settingsResetTitle` "Reset settings", `settingsResetAccountConfirm` "Puts every setting of $1 back to its default, its Watchlist and game lists included. Farming stays on or off as it is.", `settingsResetAllConfirm` "Puts the settings of all accounts back to their defaults, notification channels included. Each account's own settings stay.". Both reset buttons say "Reset settings"; cancel, progress, failure and retry reuse the `factoryReset…` strings, except where one names Lurkloot as a whole: the failure is `settingsResetFailed` "The settings could not be reset. Try again.".

- [ ] **Step 1: Write the failing tests.** The account patch has every key of the account's scope except `enabled`, at its default, and no other platform's. The all-accounts patch has only all-accounts keys, without the managed fields. The store's `applyPatch` accepts both as given. On the page: it asks first; it sends one save; switching scope or account disarms the confirmation; a failure says so and can be repeated; a host without `accountSettings` has no such action, and the extension's factory reset is unchanged.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement** beside the factory reset in the Actions section, with its arm and confirm pattern.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(popup): reset one account's settings`

### Task 10: Guards, documentation and a check by hand

**Files:**
- Modify: `docs/architecture.md` (settings scopes, config layout, settings store and hub, app routing), `packages/cli/README.md`, `packages/app-ui/README.md`, guide pages `headless/{app,config,docker}`, `settings/reference.mdx`, and the `config.json` example in each of the 18 guide pages that has one
- Test: `packages/cli/tests/{guideConfigExamples,accountBoundary}.test.ts`

- [ ] **Step 1: Write the failing guards.** In `packages/cli/src` only `settingsStore.ts` writes the config file, apart from `config.ts` creating a new one. Every guide example loads without warnings, uses the new layout, and saves back unchanged through the store with its comments. One example in `headless/config.md` shows the old layout on purpose and is listed in the test.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Write the documentation.** It must say which settings are per account, where each goes, that an old file keeps working and when it is converted, that `config import` now keeps comments, how `--account` works on the `config` commands, and that going back a version needs `config.json.bak`. `faq.ts` and `accounts/multiple-accounts` stay: one CLI per account is still the way to farm a second one.
- [ ] **Step 4: Run `pnpm verify`. Expected: PASS.**
- [ ] **Step 5: Check by hand, on a copy of the maintainer's data folder and only with their agreement:** start `serve` with the old config and change the campaign order on one account in the app. The file is converted, the backup equals the old file, both accounts keep farming with their settings, and the same holds after a restart. Then delete the copy.
- [ ] **Step 6: Commit:** `docs(cli): describe settings per account`
- [ ] **Step 7: Put screenshots** of both scopes and of a search in the fourth pull request.
