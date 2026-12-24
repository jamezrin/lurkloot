# Multiple Accounts, Stage 1: Engines and Storage — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run one farming engine per account inside `lurkloot run` and `lurkloot serve`, with per-account credentials and state, while users still have at most one account per platform.

**Architecture:** `credentials.json` becomes the list of accounts. A supervisor builds one engine (today's loop body around one `createBackgroundController`) per account, and owns signals, storage and the HTTP host. `/v1/accounts` replaces `/v1/session`; the app UI merges the two accounts' snapshots so its views do not change yet.

**Tech Stack:** TypeScript (strict, ESM), pnpm workspace, Node 24+, Vitest, React (app UI), Rust (one constant in the desktop shell).

**Spec:** `docs/superpowers/specs/2026-12-13-multiple-accounts-design.md`

**Not in this plan (later stages):** settings scopes, the new `config.json` layout and the `config` commands (stage 2); adding a second account, targeted sign-in, repeated users, Pause all, the switcher, the Accounts page and account names in alerts (stage 3). Stage 1's code must handle several accounts on one platform, and its tests use them, but no command, route or screen creates one.

## Global Constraints

- Work on branch `feat/multiple-accounts-engines` in `.worktrees/multiple-accounts-engines`, from `origin/develop`.
- `@lurkloot/core` learns nothing about accounts. Its only change is Task 1.
- Account ids: `twitch`, `kick`, then `twitch-2`, `twitch-3`. An id is never given out again after removal. Ids contain no username.
- `SA_TWITCH_*` and `SA_KICK_*` apply only to the accounts `twitch` and `kick`, with today's precedence.
- `credentials.json` keeps mode `0600`, is written to a temporary file and renamed, and is re-read immediately before each write. No backup copy is ever made of it.
- Reading never writes. `run` never writes `config.json`.
- The files of the previous version (`state.json`, its sidecars, or the old SQLite documents) are never changed or deleted.
- `/v1` answers carry no credential and no platform user id. `getSnapshot` results are the exception, as today.
- Signing in as a different user keeps the account's id, settings and history, as today.
- Diagnostics and log lines are English literals. This stage adds no locale keys.
- Nothing disguises that accounts run together. The start offset is for load only.
- Run `pnpm check` before each pull request. **PR A** = Tasks 1–6, which still farms both platforms in one engine. Users see only the new `auth status` output and the new `credentials.json` form. **PR B** = Tasks 7–11; the app UI does not work between Tasks 8 and 9, so it merges only as a whole.

## Review Focus

1. **`credentials.json` is unreadable** (hand edit, permissions): running engines keep farming and none is stopped or recreated. At startup the command stops and names the file. (Task 7)
2. **The auth folder is read-only**, as with a Docker secret mount: the username cannot be saved, one warning is logged, and farming goes on. (Task 7)
3. **The old `state.json` or a history file is damaged:** the account starts with that document empty, a warning names it, and the old file is left as it was. (Task 4)
4. **Only `SA_*` variables are set and there is no `credentials.json`:** the accounts `twitch` and `kick` farm and receive the old state. (Tasks 2, 4)
5. **Ctrl+C while a second engine is still waiting for its start offset or starting:** the process exits without waiting for the offset. (Task 7)

## File Map

| File | Responsibility |
|---|---|
| `packages/cli/src/accountRegistry.ts` (new, replaces `authStore.ts`) | The account list, credentials per account, env overrides, credential health |
| `packages/shared/src/platformState.ts` (new) | Which `SchedulerState` fields belong to a platform; split and merge by platform |
| `packages/cli/src/runtimeStorage.ts`, `jsonStorage.ts`, `sqliteStorage.ts` | Per-account documents beside the old ones |
| `packages/cli/src/accountSeed.ts` (new) | One-time copy of the old state into `twitch` and `kick` |
| `packages/cli/src/runtime/settingsHub.ts` (new) | One settings document shared by several engines |
| `packages/cli/src/runtime/accountEngine.ts` (new) | One engine: what `runWithStorage` builds around a controller |
| `packages/cli/src/runtime/supervisor.ts` (new) | Creates, starts, stops and replaces engines as the account list changes |
| `packages/cli/src/runtime/run.ts` | Signals, host and shutdown order only |
| `packages/cli/src/runtime/accountRoutes.ts` (new), `controlPlane.ts`, `controlPlaneAuth.ts`, `serve.ts` | `/v1/accounts` |
| `packages/app-ui/src/accountRouting.ts` (new) | Sends each popup message to the right account and merges snapshots |

---

### Task 1: Username and Kick user id in the sign-in check

**Files:**
- Modify: `packages/shared/src/models.ts` (`PlatformAuthHealth`), `packages/core/src/core/defaults.ts` (`normalizePlatformAuthHealth`), `packages/core/src/platforms/twitch/index.ts` (`CURRENT_USER_QUERY`, `checkAuthHealth`), `packages/core/src/platforms/kick/index.ts` (`checkAuthHealth`)
- Test: `packages/extension/tests/{authHealth,adapters}.test.ts`, `packages/extension/tests/backgroundController/{watchStreakLane,channelPoints}.test.ts`

**Interfaces:**
- Produces: `PlatformAuthHealth.login?: string`, set only on a healthy check, beside `accountId`. Kick now sets `accountId` too.

- [ ] **Step 1: Write the failing tests**

```ts
// Twitch, answering { data: { currentUser: { id: "42", login: "nightowl" } } }
expect(await adapter.checkAuthHealth()).toMatchObject({ status: "healthy", accountId: "42", login: "nightowl" });
// Kick, answering { id: 7, username: "NightOwl", slug: "nightowl" }
expect(await adapter.checkAuthHealth()).toMatchObject({ status: "healthy", accountId: "7", login: "NightOwl" });
// Kick, answering { slug: "nightowl" }: healthy, login from the slug, no accountId
// Kick, answering {}: still "unavailable"
expect(normalizePlatformAuthHealth({ status: "healthy", accountId: "42", login: "nightowl" }).login).toBe("nightowl");
expect(normalizePlatformAuthHealth({ status: "healthy", login: "two words" }).login).toBeUndefined();
expect(normalizePlatformAuthHealth({ status: "invalid_credentials", login: "nightowl" }).login).toBeUndefined();
```

- [ ] **Step 2: Run them and see them fail:** `pnpm --filter @lurkloot/extension test authHealth adapters`.
- [ ] **Step 3: Implement.** The Twitch query becomes `query CurrentUser { currentUser { id login } }`, keeping the operation name. A login is valid when it matches `/^[A-Za-z0-9_-]{1,64}$/`; otherwise leave the field out. Kick reads `response.user ?? response`.
- [ ] **Step 4: Check the new Kick `accountId` changes nothing else.** It is read by `signedInAccount` in `watchStreakLane.ts`, `channelPoints.ts` and the discovery key in `discovery.ts`. Add a test that a healthy Kick account with an id starts no streak read and no channel-points push.
- [ ] **Step 5: Run the extension test suite. Expected: PASS.** Update exact-equality expectations that now carry the two fields.
- [ ] **Step 6: Commit:** `feat(core): report the signed-in username in auth health`

### Task 2: Account registry

**Files:**
- Create: `packages/cli/src/accountRegistry.ts`
- Test: `packages/cli/tests/accountRegistry.test.ts`

**Interfaces:**
- Produces (all take `env: NodeJS.ProcessEnv = process.env` last where shown):

```ts
export type PlatformCredentials; // moved unchanged from authStore.ts
export interface Account { id: string; platform: Platform; login?: string; userId?: string; signedInAt?: string; recorded: boolean }
export interface AccountsReading { accounts: Account[]; lookupFailed: boolean }

export function readAccounts(authDir: string, env?): AccountsReading;          // known accounts only
export function farmAccounts(authDir: string, env?): AccountsReading;          // plus a signed-out stand-in for a platform with none
export function accountIdFor(authDir: string, platform: Platform, env?): string; // the platform's first account, else the next id
export function loadAccountCredentials(authDir: string, id: string, env?): PlatformCredentials;
export function refreshAccountCredentials(target: PlatformCredentials, authDir: string, id: string, env?): void;
export function signInAccount(authDir: string, id: string, platform: Platform, credentials: PlatformCredentials, identity?: { userId?: string; login?: string }): void;
export function updateSessionCookie(authDir: string, id: string, value: string): void;
export interface CheckedIdentity { userId: string; login?: string; checkedAt: string }
export function recordIdentity(authDir: string, id: string, identity: CheckedIdentity, env?): void;
export function signOutAccount(authDir: string, id: string): boolean;
export function removeAccount(authDir: string, id: string): boolean;
export function removedAt(authDir: string, id: string): string | undefined;    // ISO time of the last removal
export function accountCredentialHealth(authDir: string, id: string, env?): LocalCredentialHealth;
export { credentialAvailabilityOf, hasTwitchAuth, hasKickAuth };               // moved unchanged
```

File format, with `issued` holding the highest number given out per platform (`1` is the bare id):

```json
{
  "version": 2,
  "issued": { "twitch": 3, "kick": 0 },
  "removed": { "twitch-3": "2026-12-13T10:00:00.000Z" },
  "accounts": [
    { "id": "twitch", "platform": "twitch", "login": "nightowl", "userId": "42",
      "signedInAt": "2026-12-13T09:00:00.000Z", "credentials": { "authToken": "…", "clientId": "…" } },
    { "id": "twitch-2", "platform": "twitch", "login": "nightowl_alt", "userId": "43" }
  ]
}
```

- [ ] **Step 1: Write the failing tests.** One test each, against a temporary folder:
  - The old file `{ twitch: { authToken: "a" }, kick: { sessionToken: "b" } }` reads as accounts `twitch` and `kick`, and reading leaves the file's bytes unchanged.
  - An old file whose `kick` is `{}` reads as `twitch` only.
  - The first write to an old file produces version 2 with both accounts and mode `0600`, and leaves no temporary file behind.
  - `accountIdFor` on an empty folder is `twitch`. After sign-in, sign-out and remove it is `twitch-2`.
  - `signInAccount` replaces the credentials whole (a stored `kasadaSessionCookie` is gone) and clears `login` and `userId` unless `identity` is given.
  - `signOutAccount` keeps the record and its `login`; `removeAccount` drops it and sets `removedAt`.
  - `updateSessionCookie` and `recordIdentity` do nothing for an unknown id. `recordIdentity` writes nothing when the values are unchanged (same file inode).
  - `recordIdentity` is also ignored when `checkedAt` is before the record's `signedInAt`, or when an `SA_*` variable supplies the sign-in. Otherwise an earlier user's name would be stored beside the new credentials.
  - With only `SA_TWITCH_AUTH_TOKEN` set and no file, `readAccounts` gives `{ id: "twitch", recorded: false }` and its credentials come from the environment.
  - The variable does not affect the credentials of `twitch-2`.
  - `farmAccounts` on an empty folder gives signed-out `twitch` and `kick`.
  - A corrupt file gives `lookupFailed: true`; every writing function then throws and leaves the bytes unchanged. This replaces today's behaviour, where a sign-in overwrites a corrupt file and would now lose every account.
  - A file with a higher `version` is treated the same way.
- [ ] **Step 2: Run:** `pnpm --filter @lurkloot/cli test accountRegistry`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Keep it synchronous, as `authStore.ts` is: a synchronous read-change-write cannot interleave within one process. Write with a temporary file in the same folder and `renameSync`. Order accounts by platform (Twitch first), then number.
- [ ] **Step 4: Run the test. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): keep a registry of accounts in credentials.json`

### Task 3: Move sign-in, transports and commands onto the registry

**Files:**
- Modify: `packages/cli/src/auth/{twitchBrowserLogin,twitchDeviceFlow,kickDeviceFlow,importCredentials}.ts`, `packages/cli/src/transport/index.ts`, `packages/cli/src/runtime/controlPlaneAuth.ts`, `packages/cli/src/index.ts`
- Delete: `packages/cli/src/authStore.ts` and its test once nothing imports it
- Test: `packages/cli/tests/{auth,credentialRefresh,serveAuth,config}.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:

```ts
export function createTransport(transport: Transport, credentials: PlatformCredentials, enabled: EnabledPlatforms,
  options?: { saveSessionCookie?(value: string): void }): Promise<TransportHandle>;
export function createCredentialRefreshingTransport(handle: TransportHandle, refresh: () => void): TransportHandle;
```

- [ ] **Step 1: Write the failing tests.** Every sign-in (browser, both device logins, import) writes to `accountIdFor(authDir, platform)`. The browser login also stores the `userId` and `login` Twitch's validate endpoint returned. An import with both platforms writes two accounts. `auth status` prints:

```json
{ "authDir": "…", "accounts": [ { "id": "twitch", "platform": "twitch", "login": "nightowl",
  "credentials": { "authToken": true, "deviceId": false, "kasadaSessionCookie": false }, "source": "stored", "status": "checking" } ] }
```

- [ ] **Step 2: Run them. Expected: FAIL.**
- [ ] **Step 3: Implement.** Until Task 8, `run` and `serve` still build one transport, from the credentials of the two accounts `accountIdFor` names. A device login that used to merge into old fields now replaces them.
- [ ] **Step 4: Run `pnpm --filter @lurkloot/cli test` and `typecheck`. Expected: PASS.** Adjust the tests that asserted merging.
- [ ] **Step 5: Document it:** the new `auth status` output and file format in `packages/cli/README.md` (near lines 388 and 493), the registry in the credential store part of `docs/architecture.md`, and in `headless/sign-in.md` that `lurkloot auth status` lists each account with its username.
- [ ] **Step 6: Commit:** `feat(cli)!: sign in through the account registry`, with a `BREAKING CHANGE:` footer for the `auth status` output and for going back a version, which needs signing in again.

### Task 4: Per-account storage and the one-time copy

**Files:**
- Create: `packages/shared/src/platformState.ts`, `packages/cli/src/accountSeed.ts`
- Modify: `packages/cli/src/runtimeStorage.ts`, `jsonStorage.ts`, `sqliteStorage.ts`
- Test: `packages/extension/tests/platformState.test.ts`, `packages/cli/tests/runtimeStorage.test.ts`, `packages/cli/tests/accountSeed.test.ts`

**Interfaces:**
- Produces:

```ts
// @lurkloot/shared/platformState. The table behind these is a
// Record<keyof SchedulerState, "platform" | "twitch" | "shared">, so a new field fails the typecheck.
export function pickPlatformState(state: SchedulerState, platform: Platform, empty: SchedulerState): SchedulerState;
export function mergePlatformStates(states: Partial<Record<Platform, SchedulerState>>, base: SchedulerState): SchedulerState;

// runtimeStorage.ts
export interface AccountDocuments { state: StateStore; activity: DocumentStore; diagnostics: DocumentStore; lane: DocumentStore; seeded: DocumentStore }
// added to RuntimeDocuments / RuntimeStorage, beside the old top-level documents:
account(id: string): AccountDocuments;
removeAccount(id: string): Promise<void>;   // also fine when nothing is stored
accountIds(): Promise<string[]>;            // ids that have any stored document

// accountSeed.ts
export function seedAccount(storage: RuntimeStorage, account: Pick<Account, "id" | "platform">, options: { removedAt?: string; logger: Logger }): Promise<void>;
```

- [ ] **Step 1: Write the failing `platformState` tests.** Picking `twitch` from a state with both platforms filled keeps Twitch's `sessions`, `authHealth`, `campaigns`, `removedCampaigns`, `farmingSessions` and `twitchExtensions`, and gives Kick the values of `empty`. Merging the two picks gives back the original. `lastTickAt` takes the later value.
- [ ] **Step 2: Write the failing storage tests**, in the existing `describe.each(["json", "sqlite"])`: two accounts' documents do not see each other or the old ones; `removeAccount` deletes only its own; `accountIds` lists them after reopening. JSON paths are `<state path>.accounts/<id>/{state,activity,diagnostics,lane,seeded}.json`. SQLite keeps schema version 1 and names documents `account/<id>/<document>`. An id that does not match `/^(twitch|kick)(-[1-9]\d*)?$/` throws.
- [ ] **Step 3: Write the failing seed tests:**
  - Old state, activity and diagnostics with both platforms: `twitch` gets only Twitch's part, `kick` only Kick's, and activity or diagnostic rows with no platform go to both. The lane document goes to `twitch` only.
  - The old documents are byte-for-byte unchanged.
  - A second call copies nothing, even after the account's state was emptied.
  - `twitch-2` copies nothing. `twitch` with a `removedAt` copies nothing either, but still gets its marker.
  - A damaged old activity document: the state is still copied, one warning names the document, and the copy counts as finished.
  - A copy that fails to write rejects, leaves `seeded` unset, and succeeds when repeated.
- [ ] **Step 4: Run all three. Expected: FAIL.**
- [ ] **Step 5: Implement.** Write the `seeded` document (`{ "version": 1, "at": "<ISO time>" }`) last; it is what marks the copy finished. Every account gets one, whether or not anything was copied, because Task 7 compares `at` with `removedAt`. "Damaged" means the document was read but is not valid JSON or has the wrong shape. Any other read error rejects, so the next start retries.
- [ ] **Step 6: Run the tests. Expected: PASS.**
- [ ] **Step 7: Commit:** `feat(cli): store state and history per account`

### Task 5: One settings document, several engines

In stage 1 `config.json` keeps its layout: `platform.<p>` belongs to that platform's account, and every other key is shared. Stage 2 replaces that rule with the scope table.

**Files:**
- Create: `packages/cli/src/runtime/settingsHub.ts`
- Modify: `packages/cli/src/runtime/run.ts` (export `SettingsStore` from here still)
- Test: `packages/cli/tests/settingsHub.test.ts`

**Interfaces:**
- Produces:

```ts
export interface SettingsHub {
  // The store one engine's controller is built on.
  view(id: string, platform: Platform): SettingsStore;
  // Runs a message that may write settings, one at a time across engines, then
  // gives changed shared keys to every other registered engine.
  write<T>(id: string, send: () => Promise<T>): Promise<T>;
  register(id: string, adopt: (patch: SettingsPatch) => Promise<void>): () => void;
}
export function createSettingsHub(store: SettingsStore, logger: Logger): SettingsHub;
```

- [ ] **Step 1: Write the failing tests**, with an in-memory `SettingsStore`:
  - `view("twitch", "twitch").load()` has `platform.kick.enabled === false`, whatever the store holds.
  - Saving through the Twitch view leaves the store's `platform.kick` block untouched, `enabled` included.
  - A patch to `platform.kick` through the Twitch view throws `CliSettingsStoreError` with code `unrepresentable` and path `platform.kick`.
  - Two engines writing `autoClaim` and `priorityMode` at the same time: both land.
  - After a write of `autoClaim: false` through `twitch`, `kick`'s `adopt` is called once with `{ autoClaim: false }`. During that call `kick`'s view still loads `true` until its own save, and afterwards `false`.
  - A write of only `platform.twitch` calls no `adopt`.
  - An `adopt` that rejects is logged, the write still succeeds, and that view then loads the new value.
  - A change made directly in the store (a hand edit) is seen by the next `load` of every view.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** The old value is held for a view during `adopt` because the controller works out its reactions by comparing a patch with what `load` returns. Without it, the other engine would see the new value already in place and react to nothing. A store without `applyPatch` (`run`) gives views without one.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): share one settings document between engines`

### Task 6: Extract the account engine

A move, not a rewrite: the body of `runWithStorage` up to its signal handling becomes one engine. `runLoop` creates a single engine for both platforms until Task 8, so behaviour does not change.

**Files:**
- Create: `packages/cli/src/runtime/accountEngine.ts`
- Modify: `packages/cli/src/runtime/run.ts`
- Test: the existing `run`, `runHermes`, `runExtensionBroadcast`, `runNoServer`, `serve*` and `notifications` tests stay unchanged and green

**Interfaces:**
- Produces:

```ts
export interface AccountEngineOptions {
  label?: string;                    // log scope in place of the platform; unset keeps today's scopes
  platforms: readonly Platform[];    // whose first ticks `start` runs
  settings: SettingsStore;
  storage: LoopStorage;
  transport: TransportHandle;
  logger: Logger;
  notificationEnv: readonly NotificationEnvValue[];
  diagnosticSecrets?: () => DiagnosticSecrets;
  checkCredentialAvailability?: (platform: Platform) => Promise<CredentialAvailability>;
}
export interface AccountEngine {
  readonly controller: FarmingController;
  readonly activityHistory: ActivityHistoryRepository;
  recentDiagnostics(): readonly DiagnosticRecord[];
  open(): Promise<void>;     // restores diagnostics; before the host starts
  start(): Promise<void>;    // startup reconciliation, then the first jobs
  runOnce(): Promise<void>;
  stop(): Promise<void>;     // idempotent; today's stopFarming, jobs disposed first
}
export function createAccountEngine(options: AccountEngineOptions): AccountEngine;
```

- [ ] **Step 1: Write one failing test** in `packages/cli/tests/accountEngine.test.ts`: two engines built on `idleTransport()` and `testStorage()`; stopping one while its tick is blocked leaves the other's next tick running, and a second `stop()` resolves without disposing the transport again.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Move the code.** Keep every comment that explains an ordering. `stop()` called before `start()` finishes waits for startup reconciliation, as today.
- [ ] **Step 4: Run the CLI suite. Expected: PASS, with no edits to existing tests.**
- [ ] **Step 5: Document** the split between `run.ts` and `accountEngine.ts` in the runtime backend part of `docs/architecture.md`.
- [ ] **Step 6: Commit:** `refactor(cli): extract one account's engine from the run loop`

### Task 7: Supervisor

**Files:**
- Create: `packages/cli/src/runtime/supervisor.ts`
- Test: `packages/cli/tests/supervisor.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 4, 5, 6.
- Produces:

```ts
export const ENGINE_START_OFFSET_MS = 5_000;
export const REGISTRY_CHECK_MS = 5_000;
export const ENGINE_RETRY_MS = 60_000;

export interface SupervisedAccount { account: Account /* login and userId from the engine's healthy check when it has one */; engine?: AccountEngine; failed: boolean }
export interface Supervisor {
  open(): Promise<void>;
  start(): Promise<void>;                          // resolves once every current engine has started or failed
  runOnce(): Promise<void>;
  accounts(): SupervisedAccount[];                 // registry order
  send(id: string, message: RuntimeMessage): Promise<unknown>;
  reconcile(): Promise<void>;                      // apply registry changes now
  stop(): Promise<void>;
}
export function createSupervisor(options: {
  readAccounts(): AccountsReading;                 // farmAccounts in production
  removedAt(id: string): string | undefined;
  recordIdentity(id: string, identity: CheckedIdentity): void;
  storage: RuntimeStorage;
  settings: SettingsHub;
  createEngine(account: Account, settings: SettingsStore, documents: AccountDocuments): Promise<AccountEngine>;
  logger: Logger;
}): Supervisor;
export class UnknownAccountError extends Error {}
export class AccountUnavailableError extends Error {}
```

- [ ] **Step 1: Write the failing tests**, with fake timers and engines from `fakeFarming.ts`, using accounts `twitch`, `twitch-2` and `kick`:
  - All three farm. `twitch-2` starts 5 s after `twitch`; `kick` starts at once.
  - `createEngine` rejecting for `twitch` leaves the others farming, marks it `failed`, makes `send("twitch", …)` reject with `AccountUnavailableError`, and is retried after 60 s.
  - A rejected sign-in, a pause and a stop of `twitch` each leave `twitch-2` ticking.
  - An account added to the registry starts within 5 s. One removed is stopped, and only then are its documents deleted.
  - At `open()`, documents whose `seeded` time is missing or earlier than the id's `removedAt` are deleted. This holds for an id an `SA_*` variable brought back too: it starts empty once, and keeps its new history at the next restart.
  - Documents of an id the registry has never given out are kept, with a warning.
  - `lookupFailed: true` changes nothing: no engine stops, starts or is recreated. *(Review Focus 1)* At `open()` there is nothing to keep running, so it rejects with an error naming the file, and the command exits 1 without creating any state.
  - A healthy check with `accountId` and `login` calls `recordIdentity` once per change. When it throws, one warning is logged across many ticks and farming goes on. *(Review Focus 2)*
  - `stop()` during the 5 s wait resolves at once, and during an engine's startup waits only for that engine's own stop. *(Review Focus 5)*
  - `stop()` stops engines in parallel: three engines that each need 4 s take about 4 s.
  - Messages `saveSettings`, `setPlatformEnabled`, `setAutomation` and `updateIdleWatchlist` go through `SettingsHub.write`; `getSnapshot` does not.
  - An unknown id rejects with `UnknownAccountError`.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** One reconcile runs at a time; a second request during it runs once more afterwards. `seedAccount` runs before `createEngine`, and its failure is an engine failure. The Twitch Extension lane saves settings from inside an engine, so `createAccountEngine`'s lane must also save through the hub; `setTwitchExtensionEnabled` itself must not, or it would wait on itself.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): supervise one engine per account`

### Task 8: Run and serve on the supervisor, with `/v1/accounts`

**Files:**
- Create: `packages/cli/src/runtime/accountRoutes.ts`
- Modify: `packages/cli/src/runtime/{run,serve,controlPlane,controlPlaneAuth}.ts`, `packages/cli/src/index.ts`, `packages/shared/src/controlPlane.ts`, `packages/cli/scripts/smokeExecutable.mjs`, `.github/workflows/build-cli-executables.yml` (comment only), `packages/desktop/src-tauri/src/twitch_sign_in.rs` (`BROWSER_LOGIN_PATH`) and the paths in its tests, `packages/extension/tests/desktopBoundary.test.ts`
- Test: `packages/cli/tests/{serve,serveAuth,serveActivity,serveApp,serveLauncher,run,auth}.test.ts`

**Interfaces:**
- Consumes: Task 7.
- Produces, in `@lurkloot/shared/controlPlane`:

```ts
export interface AccountView {
  id: string; platform: Platform; login?: string; enabled: boolean;
  running: boolean;                     // false when its engine could not start
  auth: PlatformAuthHealthView;
}
/** The answer to `GET /v1/accounts`. */
export interface AccountsAnswer {
  version: string; serverPreferences?: boolean;
  notificationChannels: Record<NotificationChannelId, { environmentFields: string[] }>;
  accounts: AccountView[];
  deviceLogins: Record<Platform, DeviceLoginView | null>;
}
// New error codes: "unknown_account" (404), "account_unavailable" (503).
```

| Route | Replaces |
|---|---|
| `GET /v1/accounts` | `GET /v1/session`, `GET /v1/session/auth` |
| `POST /v1/accounts/:id/messages` | `POST /v1/session/messages` |
| `POST /v1/accounts/:id/logout` | `POST /v1/session/auth/:platform/logout` |
| `GET`, `POST /v1/accounts/sign-in/twitch/browser-login` | same under `/v1/session/auth` |
| `POST`, `GET`, `DELETE /v1/accounts/sign-in/:platform/device-login` | same under `/v1/session/auth` |

Sign-in names a platform, not an account: it is the spec's sign-in "that names no account", and goes to `accountIdFor`. Request and answer bodies otherwise stay as they are.

- [ ] **Step 1: Write the failing server tests.** Port the existing cases to the new paths, and add: every old `/v1/session*` path is a JSON 404; an unknown id is 404 `unknown_account`, a failed engine 503 `account_unavailable`; a message naming the other platform is 400 `invalid_message`; `GET /v1/accounts` contains no token, cookie or platform user id (reuse the sentinels) and still answers when one engine failed; the token, `Host`, `Origin` and trusted-network checks apply to each new route, including an encoded id such as `%2e%2e`.
- [ ] **Step 2: Write the failing command tests.** `auth remove twitch` deletes the record and the account's documents at the default state path or `--state`. It exits 1, listing the ids, for an unknown id, and exits 1 naming the variable when `SA_TWITCH_AUTH_TOKEN` supplies the account. It says that the settings in `config.json` stay (stage 2 changes that). Signing in afterwards creates `twitch-2`, which starts with no history.
  `discover` covers every account from the registry, one log scope per account id.
- [ ] **Step 3: Run. Expected: FAIL.**
- [ ] **Step 4: Implement.** `ControlPlaneRoute.path` accepts `:name` segments, and `handle(body, params)` receives them decoded; `sign-in` is matched before `:id`. `RunOptions` loses `transport` and gains `readAccounts` and `createTransport(account: Account): Promise<TransportHandle>`, built with only that account's platform enabled. `startHost` receives the `Supervisor`. `deviceLogins` stay one per platform. A sign-in or sign-out calls `supervisor.reconcile()` and then sends that account `tickNow`. `--once` uses `runOnce`.
- [ ] **Step 5: Keep the shutdown order** that `docs/architecture.md`, "CLI control plane", describes: host, then engines, then preferences and storage. The existing launcher and shutdown tests must pass with only their setup changed.
- [ ] **Step 6: Run the CLI suite, the extension's `desktopBoundary` test, and `pnpm --filter @lurkloot/desktop test:rust`. Expected: PASS.** If Rust is not installed, say so in the pull request and rely on `build-desktop.yml`.
- [ ] **Step 7: Commit:** `feat(cli)!: farm each account in its own engine`, with a `BREAKING CHANGE:` footer naming the removed `/v1/session` routes.

### Task 9: App UI on `/v1/accounts`

**Files:**
- Create: `packages/app-ui/src/accountRouting.ts`
- Modify: `packages/app-ui/src/{adapter,auth,accounts,App}.ts*`, `packages/app-ui/fixture/controlPlane.ts`, `packages/shared/src/controlPlane.ts` (delete the unused session types), `packages/extension/tests/controlPlaneContract.test.ts`
- Test: `packages/app-ui/tests/accountRouting.test.ts`, plus the existing three suites

**Interfaces:**
- Consumes: Task 4 `mergePlatformStates`, Task 8 contract.
- Produces:

```ts
export interface AccountRouter { send<T>(message: RuntimeMessage): Promise<T> }
export function createAccountRouter(options: {
  accounts(): Promise<readonly AccountView[]>;     // reread after a 404 unknown_account, then one retry
  post<T>(accountId: string, message: RuntimeMessage): Promise<T>;
}): AccountRouter;
```

- [ ] **Step 1: Write the failing tests:**
  - `getSnapshot` asks both accounts and returns one snapshot: each platform's settings block and state from its own account.
  - A message with `platform` goes only to that platform's account, and its snapshot answer is merged with the other account's last one.
  - `saveSettings` with `{ autoClaim: false, platform: { twitch: {…}, kick: {…} } }` sends the shared keys with the Twitch block, then the Kick block alone. With only shared keys it sends one request. `tickAfterSavePlatforms` is narrowed to each account's platform.
  - `tickNow` and `clearActivity` go to both; `testNotificationChannel` to the first; `setTwitchExtensionEnabled` to Twitch.
  - One account answering 503 `account_unavailable` still gives a snapshot, with that platform's `authHealth` `unavailable`. Both failing rejects.
  - When an account's id changes after a removal, the next message reaches the new one.
- [ ] **Step 2: Run:** `pnpm --filter @lurkloot/app-ui test`. Expected: FAIL.
- [ ] **Step 3: Implement.** The adapter keeps its language handling and posts through the router. The Accounts view reads `GET /v1/accounts` and keeps one card per platform, showing the username when known. The sidebar does not change in this stage.
- [ ] **Step 4: Run the app UI suite, `controlPlaneContract.test.ts` and `pnpm knip`. Expected: PASS.**
- [ ] **Step 5: Look at it:** `pnpm dev:app:fixture`, then `pnpm dev:app` against a real `serve`: snapshot, pause, a settings change on each platform, sign-out and sign-in.
- [ ] **Step 6: Commit:** `feat(app-ui): talk to each account's engine`

### Task 10: Diagnostics per account

**Files:**
- Modify: `packages/cli/src/runtime/diagnostics.ts`, `packages/cli/src/index.ts` (`diagnostics export`), `packages/cli/src/runtime/serve.ts`, `packages/cli/src/runtimeStorage.ts` (`openRuntimeReader`)
- Test: `packages/cli/tests/diagnostics.test.ts`

**Interfaces:**
- Produces: `export function withoutUsernames(text: string, accounts: readonly Account[]): string`, replacing each known `login` and `userId` with the account id.

- [ ] **Step 1: Write the failing tests:**
  - `withoutUsernames("Watching NightOwl's page", [{ id: "twitch", login: "nightowl", … }])` is `"Watching twitch's page"`. It matches whole words in any case, longest name first, and leaves `nightowls` alone.
  - `diagnostics export` with two accounts prints one report per account, each after a line `Account: twitch`. `--account kick` prints one. An unknown id exits 1 and lists the ids.
  - The export contains no login and no user id of any account, the other platform's included, when a message holds one.
  - Before the first start after an update, the export reads the old documents and writes nothing.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** Apply it to event messages when exporting, not when recording, so a name learned later is covered. Do not use the secrets list, which redacts whole lines. Names come from the registry and from each account's stored `authHealth`, which is the only place an `SA_*` account's name is kept.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): export diagnostics per account without usernames`

### Task 11: Guards, documentation and a live run

**Files:**
- Modify: `RELEASING.md` (the `/v1/session` mention near line 167), `docs/architecture.md` (runtime backend, "CLI control plane", credential store, "Window frame and the app UI"), `packages/cli/README.md` (routes, `auth`, `diagnostics`, files on disk), `packages/app-ui/README.md`, `packages/desktop/README.md` if it names a route, guide pages `headless/sign-in.md`, `headless/docker.md` and `troubleshooting/report-a-problem.md`
- Test: `packages/cli/tests/accountBoundary.test.ts`

- [ ] **Step 1: Write the guard test.** In `packages/cli/src`, only `accountRegistry.ts` has the string literal `"credentials.json"`, only `run.ts` calls `createAccountEngine(`, and under `src/runtime/` only `run.ts` calls `process.once("SIGINT"` (`transport/cycleTlsClient.ts` has its own handlers to end its helper process, which stay). No file in `packages/core/src` contains `AccountEngine` or `accountRegistry`.
- [ ] **Step 2: Write the documentation.** Keep `multiple-accounts.md` and the FAQ as they are: one CLI per account is still the way to farm a second one. Document that the new state folder is `<state file>.accounts`.
- [ ] **Step 3: Run `pnpm verify`. Expected: PASS.**
- [ ] **Step 4: Live run, with the maintainer's accounts.** Copy a real 2.0 data folder, start the new `serve` on the copy, and check: both platforms keep their progress and history, the Accounts page shows the usernames, and drops progress for 30 minutes. Then repeat the start with `"transport": "cycletls"` and check that two helper processes start and both stop on Ctrl+C. Never commit anything from the folder.
- [ ] **Step 5: Measure** resident memory against 2.0 for both transports, and put the numbers in the pull request.
- [ ] **Step 6: Commit:** `docs(cli): describe per-account engines and the accounts API`
