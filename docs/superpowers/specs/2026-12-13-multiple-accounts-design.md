# Multiple accounts in the CLI and desktop app

Date: 2026-12-13. Status: approved. Written against `origin/develop` at `2207ce213`.

Items marked **(call)** are the author's decisions, not the maintainer's. Everything else was agreed
in conversation.

## Intent

Today `lurkloot serve`, `lurkloot run` and the desktop app farm one Twitch and one Kick account. A
second account needs a second CLI with its own folder, and the desktop app cannot do it at all. One
Lurkloot should farm any number of accounts at once, and its app should let the user look at and
manage each one.

## Goals

- Every account that is on farms all the time, whichever one is being viewed.
- The switcher at the top of the sidebar shows each account's platform, username and status.
- The Accounts page adds, pauses, signs in, signs out and removes accounts one by one.
- Each setting belongs either to one account or to all of Lurkloot, and the app says which.
- A single-account setup keeps working after an update, with its sign-ins, settings and history.

## Non-goals

- The browser extension. It keeps one account per platform, its Twitch/Kick toggle and its single
  Settings page.
- A combined page across accounts. One account is viewed at a time.
- Coordination between accounts. Two may farm the same campaign or watch the same channel.
- Profile pictures. Avatars are an initial on the platform's colour.
- Proxies (#52).

## Anti-goals

- Nothing that hides that several accounts run together: no per-account proxy, fingerprint or
  timing disguise. Spacing out requests is for load only.
- No layered settings. A value never depends on a global default with an account override on top.
- Switching accounts must never start, stop or change farming.
- A half-finished feature must not reach users (see [Delivery](#delivery)).

## Terms

- **Account**: one platform plus one sign-in. Not a Twitch and Kick pair.
- **Account id**: Lurkloot's own name for it: `twitch`, `kick`, `twitch-2`, `twitch-3`.
- **Platform user id**: the id Twitch or Kick gives the user, `authHealth.accountId` today.
- **Engine**: one `createBackgroundController` with everything it needs around it.

## Behaviour

### Farming

- Each account has its own campaigns, progress, queue, activity, diagnostics, backoff and Twitch
  extension sessions. A failure in one leaves the others running, including a failure to start.
- The header's play/pause switch acts on the account shown.
- **Pause all** pauses every account that is on, and remembers which. **Resume all** brings back
  only those. If it remembers none, because each was paused by hand, it resumes every signed-in
  account **(call)**. The memory survives a restart. Resuming one account by hand takes it off the
  list; pausing all again adds to the list.
- The Accounts page shows **Pause all** while any account is on, otherwise **Resume all**. The
  desktop tray always lists both **(call)**, so it needs no status polling.
- `lurkloot run` and Docker farm every account too.

### Adding and signing in

- Signing in to an account that is already there refreshes its sign-in and adds nothing. The answer
  says so, and the page reads "That's nightowl, which is already here", suggesting a private window.
  The desktop app's sign-in window is already private.
- **Sign in** on an existing account accepts only that user. If someone else signed in, or the
  platform cannot say who did, nothing is saved and the page says why. An account whose user is not
  known yet accepts anyone **(call)**.
- A sign-in that names no account, such as `auth twitch browser-login`, goes to the account of that
  user. If there is none, and exactly one account on the platform has no known user, it goes there
  **(call)**. Accounts from before the update start that way, so an expired one can be signed back in.
  Otherwise it adds an account.
- Adding a second account on a platform shows the warning from the mockup: the platform can see that
  the accounts farm from the same connection and could act against them, and Lurkloot does nothing
  to hide it. It informs; it does not block.
- A new account starts from the defaults or from a one-time copy of another account's per-account
  settings, on the same platform. Nothing links the two afterwards. It starts on.
- There is no limit on the number of accounts.
- When *adding* an account, if the platform cannot be reached to say who signed in, the sign-in is
  kept, shown as "Twitch account" or "Kick account", and named at its first healthy check **(call)**.
- Two accounts can turn out to be the same user, through an environment variable or a late name.
  The one with the older id farms. The other does not, and its row says which account it repeats.
  Pausing the older one does not start the other, so pause still means paused. Only when the older
  one is signed out or its sign-in is rejected does the other take over **(call)**.
- If an `SA_*` token changes to another user, the account becomes that user and keeps its settings
  and history, as today.

### Signing out and removing

- **Sign out** forgets the sign-in, stops farming, and keeps settings, history and the row.
- **Remove** asks first, then deletes the sign-in, settings, state, activity and diagnostics.
- An account supplied by an `SA_*` variable shows today's environment note and cannot be removed
  while the variable is set **(call)**.

### Alerts, logs and diagnostics

- OS alerts, Discord messages and activity lines in the log name the account.
- A diagnostics export from the app covers the account shown. `lurkloot diagnostics export` covers
  every account, or one with `--account`. It refers to
  accounts by id and never contains the username or platform user id of any account **(call)**,
  because exports are pasted into public issues. The report's header already lists only chosen
  fields. Messages are new work: a username in one is replaced by the account id, rather than added to
  the existing secrets list, which redacts the whole line.

## Screens

The approved mockups are in [`2026-12-13-multiple-accounts/`](2026-12-13-multiple-accounts/):
`switcher.png` (option **A** was chosen), `accounts-and-settings.png` and `add-account.png`. They set
layout and wording, not exact styles; use the existing components. Where a mockup and this document differ, this document
wins.

**Switcher.**
- It replaces the block at the foot of the sidebar and sits under the brand row, where the
  extension has its platform toggle. This reverses `7a559ecc8`.
- Closed, it shows the avatar, username, and "Platform · status". Open, it groups accounts by
  platform, then offers **Add account** and **Manage accounts**.
- The status is the farming state rather than the sign-in. It comes from the same mapping as the
  status strip (`automationPresentation`), shortened: Farming, Nothing to farm, Paused, Checking,
  Sign in again, Not signed in, Can't check right now.
- An amber mark on the closed switcher means an account *other than the one shown* needs the user:
  a rejected sign-in, a critical failure or a repeated account. A network problem or a deliberate
  sign-out does not count **(call)**.
- With no accounts it reads "Add an account". Collapsed, it is the avatar alone.

**Accounts page.** Rows grouped by platform, each with status and play/pause, or **Sign in** when
that is what it needs. A row opens to what the account is doing, **View drops**, **Account
settings**, **Sign out** and **Remove**. **Add account** opens a form: platform, starting settings,
the warning when it applies, then today's sign-in steps, fallbacks included.

**Settings page.** A switch in the title row: the viewed account, or **All accounts**. It opens on
the viewed account. Search covers both and labels each result with its scope **(call)**. Reset acts
on the scope shown **(call)**.

The app remembers the account last viewed, in place of the platform. If it is gone, the first
account is shown.

## Settings scopes

| Per account | All accounts |
|---|---|
| everything in `platform.<platform>`, `enabled` included | `pollIntervalMinutes`, `offlineRetryLimit` |
| `autoClaim` | `postClaimHandoff` and its two timings |
| `priorityMode` | `criticalFailurePromptEnabled` |
| `preferKnownChannels`, `completedByRewardFilter` | `notifyRewardEarned`, `notifyNoDropsLeft`, `notifications` |
| `skipUnfinishableRewards`, `deadlineSafetyMarginMinutes` | `watchPauseSchedule` |
| `twitchExtensions` (Twitch accounts only) | `compatibility` |

Language, theme and other display choices stay in the UI preferences. `transport`, `storage`,
`uiPreferences` and `authDir` stay at the top of `config.json`. `idleWatchlistFallbackOnly` is
deprecated and read only from the old layout.

The split is one table in `@lurkloot/shared`, because both the CLI and `@lurkloot/ui` read it and
neither may import the other. It is typed over the shared `EngineSettings`, so a new engine setting
without a scope fails the typecheck. The extension-only engine settings are marked as having none. A
CLI test checks that every key the CLI schema accepts has a scope. The settings store, the Settings
page and account copying all use the table.

A change to an "all accounts" setting reaches every running engine as an ordinary settings change,
with the same reactions as if it had been saved there. Saves from different engines are serialized
through one writer, so none is lost.

## Architecture

```text
serve / run ── supervisor ─┬─ engine "twitch"    controller, transport, jobs, stores
                           ├─ engine "twitch-2"  …
                           ├─ engine "kick"      …
                           └─ control plane (serve only)
```

**One engine per account, in one process.** Core has no shared mutable state between controllers, and
#240 planned for this. Each engine gets settings composed from the shared ones plus its account's,
with the other platform off, so the `EngineSettings` and `SchedulerState` shapes do not change. Core
learns nothing about accounts. Its one change: the sign-in check also reports the username, as an
optional field beside `accountId` in `PlatformAuthHealth`. `@lurkloot/ui` gets the account list from
its host through the window frame; the extension passes none.

**The supervisor** takes from `runLoop` what must exist once: signals, shutdown order, the HTTP
host, the storage connection, pause-all and the list of engines. It starts and stops a single engine
while the others run. Shutdown keeps today's order and time limits, with engines stopping in
parallel. Engines on one platform start a few seconds apart and keep that offset.

**Transport and sign-in.** Credentials, cookies, the Twitch device id, the web integrity manager and
its Kasada cookie are per account. At most one device login runs per account, plus one per platform
for an account being added.

### Account registry and credentials

`<authDir>/credentials.json` is the list of accounts: each has its id, platform, username, platform
user id and, unless signed out, its credentials. The file keeps its `0600` mode and atomic, serialized
writes are required now that several engines can write it.

- The first account ever added on a platform takes the bare id (`twitch`), the next ones `twitch-2`,
  `twitch-3` and so on. Ids never change and contain no username, so a rename on the platform breaks
  nothing.
- **An id is never used again after its account is removed.** The registry remembers which ids were
  given out, so leftover settings or state can never reach another person's account. The one
  exception is `twitch` or `kick` recreated by an `SA_*` variable, which starts empty.
- An account does pick up settings already written for its id. Someone can write `config.json`
  first and sign in later, as with Docker today.
- Removal deletes the sign-in and the config entry at once. State the command cannot find, because
  `--state` pointed elsewhere, is deleted when a process next opens that state and sees the id was
  removed. If the config file cannot be written, the command warns and names the entry to delete.
- The current file (one `twitch` and one `kick` entry) reads as accounts `twitch` and `kick`. It
  is rewritten in the new form at the first write, without a backup, since it holds secrets.
- `SA_TWITCH_*` and `SA_KICK_*` apply to the accounts `twitch` and `kick` only, with today's
  precedence, and create them when missing.
- A running process picks up accounts added, refreshed or removed by `auth` commands in another
  terminal, as it picks up credentials today.

### `config.json`

```jsonc
{
  "transport": "impersonate",
  "authDir": "auth",
  // Applies to every account.
  "settings": { "schemaVersion": 14, "pollIntervalMinutes": 1 },
  // One entry per account id. Run "lurkloot auth status" to see which is which.
  "accounts": {
    "twitch": { "enabled": true, "priorityMode": "ending_soonest", "watchlistChannels": ["a"] },
    "twitch-2": { "enabled": true, "twitchExtensions": { "nopixel": { "enabled": true } } }
  }
}
```

- The version above is illustrative. An account entry is flat: its platform's settings beside its
  other per-account ones. A missing key means the default, a missing entry means all defaults.
- `settings.schemaVersion` covers both blocks. Migrations run on the full settings shape, so each
  entry is expanded, migrated and flattened again.
- A file without `accounts` is the **old layout** and stays valid indefinitely. Its per-account
  settings apply to `twitch` and `kick`; other accounts use defaults.
- `serve` converts the file the first time it must save a per-account setting or an account entry,
  keeping a copy as `config.json.bak` and preserving comments where it can. Reading never writes, and
  `run` never writes the config, as today.
- A file that has `accounts` and also per-account keys under `settings` is an error naming both
  places. An entry for an id not in the registry is a warning.

### State

Each account has its own scheduler state, activity, diagnostics and extension memory. UI
preferences and the pause-all memory exist once.

- JSON: `<state path>.accounts/<id>/`. SQLite: the same database, with documents named per account.
- First start after the update: accounts `twitch` and `kick` each get a copy of the old state,
  activity and diagnostics, reduced to their platform. Activity with no platform goes to both. The
  old documents stay untouched, so going back to the previous version still finds its history. A
  copy that fails leaves nothing half-written and is retried at the next start. A finished copy is
  recorded and never repeated, and a removed account is never given one.

### Control plane

- `GET /v1/accounts` lists accounts for the switcher and Accounts page: id, platform, username,
  status, whether it is on, sign-in presence and source, and which account it repeats. The app polls
  it, and fetches a full snapshot only for the account shown.
- Each account has its message, sign-in and removal routes under `/v1/accounts/:id`. Adding,
  pausing all and resuming all sit at the collection level. The message contract stays the popup's
  `RuntimeMessage`, and every snapshot's settings are the composed ones, so the UI views do not change.
- A settings patch may touch both scopes; the store sends each key to its place.
- The `/v1/session` routes are removed **(call)**. They describe one process with one account, and
  `packages/cli/README.md` documents them, so the release notes must say so.
- Every current guard stays: token, Host, Origin, trusted networks, and no credential or platform
  user id in these answers. Types live in `@lurkloot/shared/controlPlane`.

### Commands

- `auth twitch|kick …` and `auth import` add an account or refresh the matching one, and say which.
- `auth status` lists every account with id, platform and username.
- New: `auth remove <id>`, and `--account <id>` on the sign-in commands, `auth … logout`,
  `config export|import`, `diagnostics export` and `discover`.
- `auth … logout` needs `--account` only when the platform has several accounts. `discover` and
  `diagnostics export` cover every account without it.
- With at most one account per platform, `config export` and `config import` work as today, on both
  platforms and in today's format, which the extension shares. Existing backups keep importing: each
  platform's half goes to its account, and `autoClaim` and the other per-account keys outside
  `platform` go to both.
- With several accounts on a platform, or when the two accounts differ in one of those keys, which
  today's format holds once, `--account` is required **(call)**. The file then holds one account's
  settings, is marked as such, and imports only into an account on the same platform in the CLI. The
  extension refuses it. To back up everything, copy `config.json`.
- When `--account` is required and missing, the command stops and lists the ids.
- `validate-config` prints both blocks.

## Risks

- **Requests grow with accounts.** Each engine does its own discovery. Sharing results is left out,
  because campaign data mixes in the account's own progress. The offset limits bursts.
- **Memory.** With the `cycletls` transport each account may run its own helper process. The default
  transport has none. Measure with five accounts before release.
- **Going back a version** after converting: the old version rejects `accounts` in the config
  (restore `config.json.bak`) and needs signing in again.

## Testing

- Two engines on one platform: one's rejected sign-in, crash at start, pause and removal leave the
  other farming.
- Adding an account after removing one: no settings, state or history carried over.
- An expired sign-in from before the update, signed in again from the command line: no second account.
- Old config, credentials and state, for both storage backends: same accounts, settings and history.
- Scope table completeness; a global change reaching all engines; concurrent saves both landing.
- Config examples round-trip through the settings store, comments and unknown ids included.
- No username, platform user id or credential in a diagnostics export; no credential or platform
  user id in `GET /v1/accounts`.
- Pause all and Resume all, including across a restart.
- Extension popup and app tab unchanged (`popupWindowFrame`, `windowFrameHosts`, `coreBoundary`).
- By hand, before release: two real Twitch accounts and one Kick account farming for an hour.

## Delivery

1. **Engines and storage.** Registry, per-account credentials and state, supervisor, username in the
   sign-in check, `/v1/accounts` with the app moved onto it, `auth remove`.
2. **Settings.** Scope table, config layout, settings store, `config` commands, and the Settings
   page's switch, so nobody edits a per-account setting without seeing its scope.
3. **UI.** Switcher, Accounts page, pause all, tray items, guide and translations.

Stages 1 and 2 ship with at most one account per platform, in the app, the API and the commands.
Until stage 3 lifts that, signing in as a different user replaces the login and keeps the settings
and history, exactly as today. Each stage is releasable on its own.

Documentation in the stage that changes the behaviour: `docs/architecture.md`, `packages/cli/README.md`,
and the guide pages `accounts/multiple-accounts`, `headless/{app,config,docker,sign-in}`,
`desktop/using` and `settings/reference`, plus the multiple-accounts answer in `faq.ts`. New UI text
is translated for every locale as `CLAUDE.md` describes.

## Left to the builder

Module and route names, the supervisor's internals, file formats beyond what is shown, the exact
start offset, how a global change is delivered to each engine, how a running process notices
registry changes, and final status wording.
