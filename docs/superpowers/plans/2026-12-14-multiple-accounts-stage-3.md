# Multiple Accounts, Stage 3: Adding and Switching Accounts — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user add any number of Twitch and Kick accounts, from the app or the command line, farm them all at once, and switch between them in the app.

**Architecture:** Stages 1 and 2 already give each account its own engine, data and settings, but only the first account of a platform is farmed. This stage finds out who signed in before it saves a sign-in, sends it to the right account or a new one, and starts an engine for each. The app UI keeps its two-platform snapshot: its router fills each platform's half from the account *chosen* on that platform, so the shared views do not change.

**Tech Stack:** TypeScript (strict, ESM), pnpm workspace, Node 24+, Vitest, React, Base UI, Tauri 2 (Rust).

**Spec:** `docs/superpowers/specs/2026-12-13-multiple-accounts-design.md`, sections "Behaviour", "Screens", "Account registry and credentials", "Control plane" and "Commands". The approved mockups are in the folder beside it.

## Global Constraints

- Work in `.worktrees/multiple-accounts-app`, in stacked draft pull requests, each part of #1322. No release may contain only part of this stack. `pnpm check` passes on each branch.

  | Branch | Based on | Tasks |
  |---|---|---|
  | `feat/app-credentials-import` (#1339, exists) | `fix/account-settings-races` (#1348), after a rebase | 1 |
  | `feat/account-sign-ins` | the one above | 2–4: several accounts in the CLI |
  | `feat/account-control-plane` | the one above | 5–7: what the app needs from `serve` |
  | `feat/app-account-switcher` | the one above | 8–9: switching |
  | `feat/app-accounts-page` | the one above | 10–11: adding and managing |
  | `feat/desktop-accounts` | the one above | 12: sign-in window and tray |
  | `feat/account-alerts` | the one above | 13–14: alerts, guards, guide |

- The extension's popup and app tab look and behave as before: one account per platform, the Twitch/Kick toggle, one Settings page.
- Switching accounts never starts, stops or changes farming.
- Nothing hides that accounts run together: no per-account proxy, fingerprint or timing disguise.
- An id is never used again after its account is removed. Ids contain no username.
- `SA_*` variables belong to the accounts `twitch` and `kick` only.
- No answer, log line or error has a token, cookie, pasted address, imported file content or platform user id. A diagnostics export names accounts by id only.
- Nothing is saved from a sign-in that was refused, cancelled or replaced.
- There is no limit on the number of accounts.
- Diagnostics, CLI output and log lines are English literals. New UI text goes through the locale catalogs. Only `en.json` is written by hand; one Haiku subagent translates each pull request's new text.
- Tests use no real credentials and make no live Twitch or Kick calls.

## Review Focus

1. **The user signs in to the wrong account on an existing row,** because the browser was still signed in as someone else: nothing is saved, and the page says who it was. (Tasks 2, 5, 10)
2. **The user clicks a second account while the first one's data is still loading, or while a save is on its way:** no value, queue or activity of one shows under the other, and the save goes to the account it was made for. (Task 8)
3. **The account on screen is removed from another window or the command line:** the app moves to the first account instead of showing errors or the removed one's data. (Tasks 8, 9)
4. **Two accounts turn out to be the same user after both have started:** the newer one stops, and does not start again when the older one is paused. (Task 3)
5. **Pause all is pressed, then one account is resumed by hand, then paused by hand, then Resume all:** that account stays paused. (Task 6)

## Decisions the spec left open

- **A repeated account has no engine.** It keeps its row, which names the account it repeats and offers **Sign out** and **Remove**. Its settings and drops cannot be opened until it farms.
- **Who signed in is asked through the platform adapter's own health check,** on a short-lived transport with the new credentials. Both platforms already report the user id and name there, so there is no second way to ask. The Twitch browser sign-in already knows, and skips it.
- **A command-line sign-in without `--account` whose user cannot be told** is kept only when the platform has no account yet. Otherwise nothing is saved: it could go to the wrong account. The app's **Add account** always keeps it, as the spec says.
- **A platform with no account keeps its signed-out stand-in engine,** so the app always has two halves to show. The list marks it, and no screen shows it as an account.
- **Clear activity clears the viewed account only.** Today it clears both platforms. The extension still does.
- **Refresh still asks the chosen account of each platform,** not every account.
- **Alerts in Discord name the user; log lines keep the account id.** Each engine logs once which user an id is. The delivery code in core needs the name, so its host port gains an optional `accountName`. The spec said core's only change is the username in the health check; this is one more, and core still knows nothing of other accounts.
- **#1339 joins the stack,** because this stage rewrites the page it adds to. Its import then works for a new or an existing account.

## File Map

| File | Responsibility |
|---|---|
| `packages/cli/src/auth/signIn.ts` (new) | Who signed in, which account it goes to, saving it. The only caller of `signInAccount` |
| `packages/cli/src/accountRegistry.ts` | The list of accounts. No longer picks one per platform |
| `packages/cli/src/accountRemoval.ts` (new) | Removing an account, for the command and the route |
| `packages/cli/src/runtime/supervisor.ts` | Which accounts have an engine, repeated ones included |
| `packages/cli/src/runtime/pauseAll.ts` (new) | Pause all, Resume all and their memory |
| `packages/cli/src/runtime/{accountRoutes,controlPlaneAuth}.ts` | Routes |
| `packages/app-ui/src/viewedAccount.ts` (new) | The chosen account of each platform, and its stored preference |
| `packages/app-ui/src/accountRouting.ts` | Messages and snapshots by chosen account |
| `packages/ui/src/accountSwitcher.tsx` (new) | The switcher, moved out of `windowShell.tsx` |
| `packages/ui/src/accountStatus.ts` (new) | An account's status text, tone and whether it needs the user |
| `packages/app-ui/src/accounts/{AccountsView,AccountRow,AddAccount,SignInMethods}.tsx` (new) | The Accounts page, split out of `accounts.tsx` |
| `packages/desktop/src-tauri/src/{lib,serve_api,twitch_sign_in}.rs` | Sign-in window per account, tray items |

---

### Task 1: Bring #1339 onto the stack

- [ ] **Step 1: Rebase** `feat/app-credentials-import` onto `fix/account-settings-races`, and set the base of #1339 to it. Keep the guide text of both sides.
- [ ] **Step 2: Run `pnpm check`. Expected: PASS.** Push with `--force-with-lease`. #1339 stays a draft.

### Task 2: Who signed in, and where it goes

**Files:**
- Create: `packages/cli/src/auth/signIn.ts`
- Modify: `packages/cli/src/accountRegistry.ts`, `packages/cli/src/auth/{twitchBrowserLogin,twitchDeviceFlow,kickDeviceFlow,importCredentials}.ts`, `packages/cli/src/runtime/controlPlaneAuth.ts`, `packages/cli/tests/accountBoundary.test.ts`
- Test: `packages/cli/tests/signIn.test.ts`, `packages/cli/tests/accountRegistry.test.ts`

**Interfaces:**
- Consumes: `createTransport` (`transport/index.ts`); `readAccounts`, `signInAccount`, `retryWhileLocked`.
- Produces:

```ts
export interface SignInUser { userId: string; login?: string }
// Undefined when the platform did not answer. Throws SignInRefusedError "rejected" when it refused
// the credentials. `credentials` gets a Kasada cookie rotated meanwhile. Always disposes its transport.
export type IdentifyUser = (platform: Platform, credentials: PlatformCredentials, signal?: AbortSignal) => Promise<SignInUser | undefined>;
export function createIdentifyUser(transport: Transport): IdentifyUser;

export type SignInTarget =
  | { kind: "account"; id: string }                       // only that account's user
  | { kind: "add" }                                       // the app's Add account
  | { kind: "match" };                                    // a command that names no account
export type SignInRefusal =
  | "rejected" | "other_user" | "unknown_user" | "unknown_account";
export class SignInRefusedError extends Error { reason: SignInRefusal; login?: string }
export interface SignInResult { accountId: string; outcome: "added" | "refreshed"; login?: string }
export function saveSignIn(options: {
  authDir: string; platform: Platform; credentials: PlatformCredentials; target: SignInTarget;
  user?: SignInUser; identify: IdentifyUser; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  // Runs before an added account is saved, with the id it will get. Rejecting stops the sign-in.
  prepare?: (id: string) => Promise<void>;
  // Undoes `prepare` when that id was not used after all.
  discard?: (id: string) => Promise<void>;
}): Promise<SignInResult>;
```

- [ ] **Step 1: Write the failing tests** of `saveSignIn`, on a real `credentials.json` in a temporary folder:
  - `account`: the same user refreshes it; another user gives `other_user` with their `login`; no answer gives `unknown_user`; an account with no known user accepts anyone, and also no answer. An id that is gone gives `unknown_account`. Each refusal leaves the file byte for byte.
  - `add`: a user who is already there refreshes that account with outcome `refreshed`; otherwise `twitch`, then `twitch-2`; after removing `twitch-2`, the next is `twitch-3`. No answer still adds, without a name.
  - `match`: the user's account; else the only account of the platform with no known user; else a new one. With two such accounts, a new one. No answer and no account on the platform adds; no answer with an account gives `unknown_user`.
  - With `SA_TWITCH_AUTH_TOKEN` set, adding a Twitch user never takes the id `twitch`.
  - Two `add` at once get two ids. When another process takes the prepared id, `discard` runs for it and `prepare` for the next.
  - An abort before the save leaves the file alone, also while `identify` or `prepare` is running.
  - A Kasada cookie rotated during `identify` is the one saved.
- [ ] **Step 2: Run. Expected: FAIL.** `pnpm --filter @lurkloot/cli test signIn`
- [ ] **Step 3: Implement.** The target is decided again inside the registry lock: the reading made before `identify` may be old. `signInAccount` gets `{ expect: "new" | "existing" }` and throws when that no longer holds. `identify` gives up after 15 s, which counts as no answer.
- [ ] **Step 4: Move every sign-in onto it.** The four auth modules stop calling `accountIdFor` and `signInAccount`; `accountIdFor` is deleted. Add a boundary test: only `auth/signIn.ts` calls `signInAccount`.
- [ ] **Step 5: Run the CLI suite. Expected: PASS.**
- [ ] **Step 6: Commit:** `feat(cli): check who signed in before saving a sign-in`

### Task 3: Farm every account

**Files:**
- Modify: `packages/cli/src/accountRegistry.ts` (`farmAccounts`; `accountsInUse`, `describeIdle` and `AccountsReading.idle` deleted), `packages/cli/src/runtime/{supervisor,run,discover}.ts`, `packages/cli/src/index.ts`
- Test: `packages/cli/tests/{supervisor,accountRegistry,runAccounts,discover,diagnostics}.test.ts`

**Interfaces:**
- Produces:

```ts
export interface Account { /* as today */ placeholder?: true }  // the signed-out stand-in of a platform with no account
export interface SupervisedAccount { account: Account; engine?: AccountEngine; failed: boolean; repeats?: string }
```

- [ ] **Step 1: Write the failing tests:**
  - `twitch`, `twitch-2` and `kick` in the file give three engines. Those of one platform start `ENGINE_START_OFFSET_MS` apart.
  - `twitch-2` rejected, failing to start, paused or removed: `twitch` goes on.
  - `twitch-2` whose check finds `twitch`'s user is stopped and reads `repeats: "twitch"`. So does one the file already says is the same user, which never gets an engine.
  - Pausing `twitch`, losing the network, or its engine failing to start does not start `twitch-2`. Signing it out, removing it, or a rejected sign-in does, and `twitch-2` stops again once `twitch` is healthy.
  - An `SA_*` account counts by the user its own check found, never by the name in the file.
  - With three accounts of one user, only the lowest id farms, and both others name it.
  - A platform with no account has one `placeholder`; adding an account uses its id and keeps its engine.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement** in `apply`: which accounts may have an engine is computed from the list and each entry's `identity`, so a change of either runs the same pass. A check that finds a new user, or a rejected one, asks for a pass.
- [ ] **Step 4: Add a guard** that drives two hours of ticks with two accounts of one user and asserts at most one engine start per account, plus one for each real change of the older one's sign-in.
- [ ] **Step 5: Run the CLI suite. Expected: PASS.**
- [ ] **Step 6: Commit:** `feat(cli): farm every signed-in account`

### Task 4: Commands

**Files:**
- Create: `packages/cli/src/accountRemoval.ts` (moved out of `authRemoveCommand`)
- Modify: `packages/cli/src/index.ts`, `packages/cli/README.md`
- Test: `packages/cli/tests/{auth,config,discover}.test.ts`

**Interfaces:**
- Produces:

```ts
export type RemovalNote = { level: "info" | "warn"; message: string };
// Throws only before the account is gone. What could not be deleted afterwards is a note.
export function removeAccountEverywhere(options: {
  authDir: string; id: string;
  deleteData: (id: string) => Promise<RemovalNote[]>;
  deleteSettings: (id: string) => Promise<RemovalNote[]>;
}): Promise<RemovalNote[]>;
```

- [ ] **Step 1: Write the failing command tests.**
  - Every sign-in command takes `--account <id>` and says which account it added or refreshed, with the username when known. A refusal exits 1, saves nothing and says why, naming the user who signed in for `other_user`.
  - `auth import` with both platforms handles each on its own. With `--account` it imports that account's platform only.
  - `auth twitch logout` with two Twitch accounts and no `--account` exits 1 and lists the ids; with one account it works as today.
  - `discover --account twitch-2` covers that account only. `config export`, `config import` and `diagnostics export` already take it, and now accept `twitch-2`.
  - `auth status` has no `idle` any more; a repeated account has `repeats`.
  - An account's sign-in that expired before the update, signed in again: still one account.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run. Expected: PASS.** Then `pnpm check`.
- [ ] **Step 5: Commit:** `feat(cli): add and choose accounts on the command line`, and open the pull request.

### Task 5: Sign-in routes per account

**Files:**
- Modify: `packages/shared/src/controlPlane.ts`, `packages/cli/src/runtime/{controlPlaneAuth,accountRoutes,serve}.ts`
- Test: `packages/cli/tests/{serveAuth,serve}.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 4.
- Produces:

```ts
// Add:      /v1/accounts/sign-in/twitch/browser-login   /v1/accounts/sign-in/:platform/{device-login,import}
// Existing: /v1/accounts/:id/sign-in/{browser-login,device-login,import}
// Remove:   DELETE /v1/accounts/:id
export interface AddAccountOptions { copySettingsFrom?: string }   // body field `options`, on the Add routes only
export interface SignInAnswer { platform: Platform; accountId: string; outcome: "added" | "refreshed"; login?: string; environmentOverride: boolean }
// DeviceLoginView gains `result?: SignInAnswer` once approved, and `errorCode?: ControlPlaneErrorCode` once failed.
// ControlPlaneErrorCode gains "other_user", "unknown_user", "account_supplied_by_environment".
// ControlPlaneErrorBody.error gains `login?: string`, for "other_user" only.
export interface AccountView { /* as today, plus */ placeholder?: true; repeats?: string; deviceLogin: DeviceLoginView | null }
// AccountsAnswer.deviceLogins stays: the ones that add an account.
```

- [ ] **Step 1: Write the failing tests:**
  - Device logins for `twitch`, for `twitch-2` and for adding a Twitch account run side by side. Starting another of the same kind replaces only that one. Signing out or removing `twitch-2` cancels its own only.
  - A browser sign-in cancels the device login with the same target only.
  - Each refusal of Task 2 has its code, 409 for `other_user` and `unknown_user`, 422 for `login_rejected`.
  - `copySettingsFrom: "twitch"` gives the new account `twitch`'s per-account settings as saved, on, before its engine first reads them. Changing one afterwards does not change the other. An id of the other platform or one that is gone is refused with `invalid_request` before any sign-in starts.
  - Without it, settings already in the file for that id are kept, and the account is on. If that user was already here, nothing is copied.
  - If saving the settings fails, no account is added and the answer is `settings_not_saved`.
  - `DELETE` stops the engine, then deletes sign-in, settings, state, activity and diagnostics; with an `SA_*` variable it is refused with `account_supplied_by_environment`. It also works for a repeated account and one whose engine failed.
  - No answer, log line or error has a token, address, code of Kick's link, or user id.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** `AuthFlows` keys its records by target, `add:twitch` or an account id, instead of by platform. `prepare` records the prior settings entry before writing. If another sign-in has claimed the id, leave its settings untouched. Otherwise `discard` restores only fields that preparation changed and that still hold the prepared value. Keep pre-existing entries and concurrent edits. Remove a newly created entry only if nothing else changed.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): sign in, add and remove single accounts over the control plane`

### Task 6: Pause all

**Files:**
- Create: `packages/cli/src/runtime/pauseAll.ts`
- Modify: `packages/cli/src/{runtimeStorage,jsonStorage,sqliteStorage}.ts` (one document `pausedAccounts`, beside `preferences`), `packages/cli/src/runtime/{run,serve,accountRoutes}.ts`, `packages/shared/src/controlPlane.ts`
- Test: `packages/cli/tests/pauseAll.test.ts`, `packages/cli/tests/runtimeStorage.test.ts`

**Interfaces:**
- Produces:

```ts
export interface PauseAll {
  pause(): Promise<PauseAllAnswer>;
  resume(): Promise<PauseAllAnswer>;
  // Every account that was switched on takes itself off the memory, whoever did it.
  accountResumed(id: string): void;
}
/** The answer to POST /v1/accounts/pause-all and /v1/accounts/resume-all. */
export interface PauseAllAnswer { changed: string[]; failed: string[] }
```

- [ ] **Step 1: Write the failing tests**, for both storage backends where they store something:
  - Pausing with `twitch` on, `twitch-2` off and `kick` on pauses two; resuming brings back those two only, also after a restart in between.
  - The order in Review Focus 5. Pausing all again adds to the memory.
  - With no prior Pause all, Resume all turns on every signed-in account. If manual actions exhausted a Pause all selection, the next Resume all consumes that empty selection without changing any accounts. Placeholders and repeated accounts are never touched.
  - An account that cannot save is in `failed`, is not in the memory, and the others are still paused.
  - A memory naming a removed account is ignored. A damaged document counts as empty and is logged.
  - The memory is written before the first account is paused, so a crash between leaves no paused account forgotten.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** Accounts change through `supervisor.send(id, { type: "setPlatformEnabled", … })`, the same path as the switch in the header.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): pause and resume every account at once`

### Task 7: What each account is doing

**Files:**
- Modify: `packages/shared/src/controlPlane.ts`, `packages/cli/src/runtime/accountRoutes.ts`, `packages/app-ui/fixture/controlPlane.ts`
- Test: `packages/cli/tests/serve.test.ts`, `packages/app-ui/tests/fixture.test.ts`

**Interfaces:**
- Produces:

```ts
export interface AccountFarmingView {
  // What automationPresentation reads, so list and status strip cannot disagree.
  session: Pick<WatchSession, "status" | "reasonCode">;
  manualClosePaused?: true;
  failing?: true;                                    // criticalHealth is "flagged"
  watching?: { channel: string; title?: string };    // title: campaign, or the Twitch Extension's id
}
// AccountView gains `farming?: AccountFarmingView`, absent without an engine.
```

- [ ] **Step 1: Write the failing tests.** Each field from a snapshot; nothing else of the state gets out, checked by planting a user id and a token-like string in the engine's state. One account that does not answer within 2 s is listed without `farming`, and does not delay the others beyond that. Five accounts cost one snapshot each per request.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement,** and extend the fixture: two Twitch accounts and one Kick account, one of them needing a sign-in, with the routes of Tasks 5 and 6. `LURKLOOT_FIXTURE_ACCOUNTS=none` starts with none.
- [ ] **Step 4: Run. Expected: PASS.** Then `pnpm check`.
- [ ] **Step 5: Commit:** `feat(cli): list what each account is doing`, and open the pull request.

### Task 8: The app follows the chosen account

**Files:**
- Create: `packages/app-ui/src/viewedAccount.ts`
- Modify: `packages/app-ui/src/{accountRouting,adapter,App}.tsx?`, `packages/shared/src/{preferences,messages,activityHistory}.ts`, `packages/cli/src/runtime/preferences.ts`, `packages/ui/src/Popup.tsx`
- Test: `packages/app-ui/tests/{viewedAccount,accountRouting}.test.ts`, `packages/app-ui/tests/{replacedAccount,switching}.test.tsx`

**Interfaces:**
- Consumes: Task 7.
- Produces:

```ts
export const SELECTED_ACCOUNT_KEY = "popup:selectedAccount";   // UiPreferences.account: an account id
export interface ViewedAccounts {
  // The account shown for each platform. Without a choice, or once the chosen one is gone: the
  // platform's first that farms, else its first, else its placeholder.
  current(accounts: readonly AccountView[]): Partial<Record<Platform, AccountView>>;
  choose(account: Pick<AccountView, "id" | "platform">): void;
  subscribe(listener: () => void): () => void;
}
// createAccountRouter({ accounts, post, viewed }): `viewed` replaces "the platform's account".
// { type: "clearActivity"; platform?: Platform }: with a platform, only that one's account.
// PopupWindowFrame.selection?: { key: string; platform: Platform }: the host's chosen account.
```

- [ ] **Step 1: Write the failing router tests:**
  - With `twitch` and `twitch-2`, every message goes to the chosen one. Choosing the other sends nothing but a `getSnapshot`.
  - An answer for `twitch` that arrives after `twitch-2` was chosen changes nothing on screen, whether it was a poll, a change or a failure. Going back to `twitch` shows its last known data at once and asks again.
  - A save made while `twitch` was shown goes to `twitch`, also when `twitch-2` is chosen before it is sent, and its answer does not show under `twitch-2`.
  - A shared setting saved through one account shows for both without another request to the second.
  - The chosen account is gone: the platform's next one is shown, and the stored choice changes only when the user chooses.
  - With no accounts at all, the snapshot is the defaults with both platforms off, and no request fails.
  - Clear activity reaches the viewed account only.
- [ ] **Step 2: Write the failing popup tests.** Changing `selection` drops pending edits of the old account's settings, the activity list, the diagnostics request and an armed confirmation, as changing platform does today, and shows the loading state rather than the old account's data. The extension passes none: `popupWindowFrame`, `windowFrameHosts` and `coreBoundary` stay unchanged and green.
- [ ] **Step 3: Run. Expected: FAIL.**
- [ ] **Step 4: Implement.** `last`, `newest` and `silent` are kept per account id, not per platform, and "is this answer still wanted" becomes "is this the chosen account". `met` and `isReplaced` go away. Keep the `clock` rules and their comments.
- [ ] **Step 5: Run. Expected: PASS.**
- [ ] **Step 6: Commit:** `feat(app-ui): show the account the user chose`

### Task 9: Switcher

**Files:**
- Create: `packages/ui/src/{accountSwitcher.tsx,accountStatus.ts}`
- Modify: `packages/ui/src/{windowShell,windowFrame,shell}.tsx`, `packages/ui/src/index.ts`, `packages/app-ui/src/App.tsx`, `packages/locales/messages/*.json`
- Test: `packages/extension/tests/accountStatus.test.ts`, `packages/app-ui/tests/switcher.test.tsx`

**Interfaces:**
- Produces:

```ts
export interface AccountEntry {
  id: string; platform: Platform; login?: string;
  status: { labelKey: string; tone: AccountStatusTone };
  needsUser: boolean;
}
export function accountEntry(account: AccountView): AccountEntry;
// PopupWindowFrame.accountsView becomes
accounts?: { view: string; entries: readonly AccountEntry[] | undefined; selected?: string;
             onSelect(id: string): void; onAdd(): void };
```

  New strings: `accountFarming` "Farming", `accountNothingToFarm` "Nothing to farm", `accountSignInAgain` "Sign in again", `accountRepeats` "Same user as $1", `accountAddFirst` "Add an account", `accountAddFirstHint` "Twitch or Kick", `accountAdd` "Add account", `accountNeedsYou` "Another account needs you". Paused, Checking, Not signed in and Can't check right now reuse today's keys.

- [ ] **Step 1: Write the failing mapping tests.** One per status in the spec, through `automationPresentation`. `needsUser` is true for a rejected sign-in, a critical failure and a repeated account, and false for a network problem and a deliberate sign-out.
- [ ] **Step 2: Write the failing switcher tests:**
  - It sits under the brand row. Closed: initial, username, "Twitch · Farming". Two accounts with the same username are told apart by platform.
  - Open: grouped by platform in the order of their ids, a platform without accounts left out, then **Add account** and **Manage accounts**. Twenty accounts scroll inside the menu, which stays within the window.
  - The amber mark shows only for an account other than the one shown, and its meaning is in the button's accessible name.
  - No accounts: "Add an account", which opens the form. Collapsed: the avatar with its mark, and the name in a tooltip.
  - An account without a username reads "Twitch account"; its initial is the platform's.
  - Arrow keys, Enter and Escape work, and focus returns to the button.
- [ ] **Step 3: Run. Expected: FAIL.**
- [ ] **Step 4: Implement,** then look at it with `pnpm dev:app:fixture`: open, closed, collapsed, the narrowest window, the light and dark themes, and Arabic. Compare with `switcher.png`, option A.
- [ ] **Step 5: Translate** the new strings with one Haiku subagent. Run `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit:** `feat(app-ui): switch between accounts at the top of the sidebar`, and open the pull request with screenshots.

### Task 10: Accounts page

**Files:**
- Create: `packages/app-ui/src/accounts/{AccountsView,AccountRow,SignInMethods}.tsx`
- Delete: `packages/app-ui/src/accounts.tsx`
- Modify: `packages/app-ui/src/{auth,App}.tsx?`, `packages/locales/messages/en.json`
- Test: `packages/app-ui/tests/accounts.test.tsx`

**Interfaces:**
- Consumes: Tasks 5–9.
- Produces:

```ts
export type SignInFor = { kind: "account"; account: AccountView } | { kind: "add"; platform: Platform; options: AddAccountOptions };
export function SignInMethods(props: { api: AuthApi; target: SignInFor; pending: DeviceLoginView | null; onDone(result: SignInAnswer): void }): React.ReactElement;
```

  New strings: `accountsPauseAll` "Pause all", `accountsResumeAll` "Resume all", `accountsSomeFailed` "Could not change $1. Try again.", `accountViewDrops` "View drops", `accountSettingsAction` "Account settings", `accountRemove` "Remove", `accountRemoveConfirm` "Removes $1 from Lurkloot with its sign-in, settings and history. This cannot be undone.", `accountRejectedDetail` "$1 no longer accepts this sign-in, so this account has stopped farming. Its settings and history are kept.", `accountRepeatsDetail` "This is the same user as $1, which is farming already. Remove it, or sign out and sign in as someone else.", `accountOtherUser` "You signed in as $1, which is not this account. Nothing was changed.", `accountUnknownUser` "Lurkloot could not check who signed in, so nothing was changed. Try again.".

- [ ] **Step 1: Write the failing tests:**
  - Rows as in `accounts-and-settings.png`: grouped by platform, play/pause or **Sign in**, opening to what the account is doing and its actions. Placeholders are not listed. With no accounts, the page is the form of Task 11.
  - Play/pause on a row acts on that account and not on the one being viewed.
  - **View drops** and **Account settings** choose the account and open that view. A repeated account has neither.
  - **Sign in** opens the methods for that account, #1339's file import included. `other_user` and `unknown_user` show their text and leave the methods open.
  - **Remove** asks first. Removing the viewed account shows the first one. An environment account shows today's note and no **Remove**.
  - **Pause all** while any account is on, otherwise **Resume all**; accounts in `failed` are named.
  - A row removed elsewhere while its confirmation is open closes with no error.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** The sign-in components move as they are and take a target in place of a platform.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(app-ui): manage each account on the Accounts page`

### Task 11: Add account

**Files:**
- Create: `packages/app-ui/src/accounts/AddAccount.tsx`
- Modify: `packages/app-ui/src/App.tsx`, `packages/locales/messages/*.json`
- Test: `packages/app-ui/tests/addAccount.test.tsx`

**Interfaces:**
- Consumes: `SignInMethods` (Task 10).

  New strings: `accountAddTitle` "Add an account", `accountAddPlatform` "Platform", `accountAddSettings` "Settings", `accountAddDefaults` "Start with the defaults", `accountAddCopy` "Copy from $1", `accountAddWarning` "You already have a $1 account here. $1 can see that your accounts farm from the same connection, and could act against them. Lurkloot does nothing to hide it.", `accountAlreadyHere` "That's $1, which is already here. To add a different account, sign in from a private browser window.", `accountAdded` "$1 was added."

- [ ] **Step 1: Write the failing tests:**
  - The form as in `add-account.png`. **Settings** lists the defaults and each account of the chosen platform, and is left out when there is none. Changing platform resets it.
  - The warning shows when the platform has an account, and does not block.
  - The sign-in steps follow in the same form. **Cancel** cancels a device login that is waiting.
  - `outcome: "refreshed"` shows `accountAlreadyHere`. In the desktop app it shows only the first sentence, because its sign-in window is private already.
  - After adding, the new account is the one shown, and its row says **Checking** until its first check.
  - Reloading the page while a device login for adding waits opens the form with it.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement,** then look at both pages with the fixture, as in Task 9.
- [ ] **Step 4: Translate** the strings of Tasks 10 and 11 with one Haiku subagent. Run `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(app-ui): add an account`, and open the pull request with screenshots.

### Task 12: Desktop app

**Files:**
- Modify: `packages/desktop/src-tauri/src/{lib,serve_api,twitch_sign_in}.rs`, `packages/app-ui/src/desktopHost.ts`
- Test: the Rust tests in those files, `packages/app-ui/tests/accounts.test.tsx`

**Interfaces:**
- Produces: the sign-in link's fragment is `lurkloot-sign-in-window`, with `&account=<id>` for an existing account or `&copy-from=<id>` for a new one. The result event carries `accountId` and `outcome`, and `login` with `other_user`.

- [ ] **Step 1: Write the failing tests.**
  - Each fragment gives its route and body. An id that does not match `^twitch(-[1-9][0-9]*)?$`, both keys at once, or an unknown key opens no window.
  - The result reaches the page as today, without the address or token.
  - Asking for another account while a sign-in window is open closes it and opens one for the new account. Today's window would be brought forward and sign in to the wrong one.
  - The tray always lists **Pause all** and **Resume all**. Each posts to its route with the launch's token; a failure is logged and shows nothing.
- [ ] **Step 2: Run. Expected: FAIL.** `pnpm --filter @lurkloot/desktop test:rust`
- [ ] **Step 3: Implement.** The calls run off the main thread, like the sign-in's.
- [ ] **Step 4: Run. Expected: PASS.** Then `pnpm check`.
- [ ] **Step 5: Commit:** `feat(desktop): sign in to a chosen account and pause all from the tray`, and open the pull request.

### Task 13: Names in alerts

**Files:**
- Modify: `packages/core/src/background/{notifications,hostPorts}.ts`, `packages/core/src/notifications/{types.ts,adapters/discord.ts}`, `packages/cli/src/runtime/{accountEngine,run,supervisor}.ts`, `packages/cli/src/runtime/diagnostics.ts`
- Test: `packages/cli/tests/{notifications,accountEngine,diagnostics}.test.ts`, the extension suite's notification tests

**Interfaces:**
- Produces: the host's `notifications` port gains `accountName?(): string | undefined`; `NotificationBase` gains `accountName?: string`, filled by the delivery owner when it queues.

- [ ] **Step 1: Write the failing tests.**
  - A Discord reward alert of `nightowl_alt` has the name on its small line, escaped like every other name. The CLI's own alert line has it too. An account with no name yet gives the alert as today.
  - Two accounts earning the same drop send two alerts: deduplication is per engine.
  - The first healthy check logs `twitch-2 is signed in as nightowl_alt`, once per user.
  - A diagnostics export of any account has no username of any account, the new log line and alerts included.
  - The extension's alerts are unchanged.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit:** `feat(cli): name the account in alerts`

### Task 14: Guards, documentation and checks by hand

**Files:**
- Modify: `docs/architecture.md`, `packages/{cli,app-ui,desktop}/README.md`, guide pages `accounts/multiple-accounts`, `headless/{app,config,docker,sign-in}`, `desktop/using`, `settings/{reference.mdx,discord-notifications.md}`, `packages/site/src/faq.ts`
- Test: `packages/cli/tests/accountBoundary.test.ts`

- [ ] **Step 1: Write the failing guards.** Only `pauseAll.ts` writes its document; only `accountRemoval.ts` calls `removeAccount`; no file in `packages/ui` imports `controlPlane` values, only types.
- [ ] **Step 2: Run. Expected: FAIL,** then make them pass.
- [ ] **Step 3: Write the documentation.** The guide says how to add an account in the app, on the command line and with Docker, that platforms can see accounts sharing a connection, and that the extension still needs one browser profile per account. The `support` note of `accounts/multiple-accounts` changes with it. Remove every "one account per platform" from code comments and docs.
- [ ] **Step 4: Run `pnpm verify` and the Rust tests. Expected: PASS.**
- [ ] **Step 5: Measure memory** of `serve` with five signed-out accounts, on the default transport and on `cycletls`, and write both numbers in the pull request.
- [ ] **Step 6: Check by hand, with the maintainer and on a copy of their data folder:** two real Twitch accounts and one Kick account farming for an hour, with a pause, a restart, a removal and an expired sign-in. Then delete the copy.
- [ ] **Step 7: Commit:** `docs(cli): describe farming several accounts`, and open the last pull request.
