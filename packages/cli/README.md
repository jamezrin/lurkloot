# @lurkloot/cli

A headless command-line / Docker runtime for Lurkloot. It reuses the browser
extension's farming engine (`@lurkloot/core`) through clean port/adapter seams —
there is **no faking of `chrome`/`browser` globals**, and **no browser at all**:
it uses HTTP for farming and WebSockets for live updates.

## Upgrading from 1.x

Run one instance for all your accounts. In Docker, mount the whole data directory at
`/data` so Lurkloot can replace the sign-in file. The first run copies existing progress
and history into [per-account storage](#runtime-storage). The old configuration still works.
When an account edit converts it, Lurkloot saves the original beside it as `config.json.bak`
or a numbered backup. To downgrade, restore the old configuration and sign in again.
Version 1.x reads the local state and history from before the upgrade. It cannot
see progress or activity saved in the separate account stores by 2.0.

For scripts, read the `accounts` array from `auth status` in place of the old `twitch` and
`kick` objects. An unreadable sign-in file now gives exit code 1. Replace `/v1/session`
calls with `GET /v1/accounts` and send messages to `POST /v1/accounts/<id>/messages`.
Use the returned ID with `--account` to target one account, for example
`lurkloot discover --account twitch-2`.

## Quick start

```bash
pnpm install
pnpm --filter @lurkloot/cli build          # bundles dist/index.mjs
node packages/cli/dist/index.mjs validate-config --config ./config.json
# or, from the repo root:
pnpm cli validate-config --config ./config.json
```

## Runtime storage

Set the top-level `storage` field in `config.json` to `"json"` or `"sqlite"` and restart.
Farming settings stay editable in `config.json` and credentials stay in their private store.

- `"json"` (the default) uses the existing scheduler state, activity, diagnostics and provider
  cooldown files. The accounts **Pause all** paused are in `<state file>.paused-accounts.json`
  (with SQLite, in the same database), and the last [check for a newer
  version](#checking-for-a-newer-version) in `<state file>.update-check.json`.
  Server preferences go in `config.json.preferences.json` beside the config.
- `"sqlite"` stores the documents in one SQLite database. Its name appends `.sqlite`
  to the state path, so the default is `state.json.sqlite` and `--state /data/team` uses
  `/data/team.sqlite`. This uses Node's built-in SQLite support (included in the standalone app).

The desktop app always saves preferences through its own server. The web app defaults to
`"uiPreferences": "browser"` with either backend. Set `"uiPreferences": "server"` at the
top level or launch `serve --server-preferences` to share display choices across clients.
The server leaves per-browser preferences untouched and does not import them.
Use one running CLI or desktop instance per state path and preferences file. Multiple browsers
can connect to that instance. Separate writers can overwrite each other's changes.

Each account keeps its own state, activity history, diagnostics and cooldowns. With JSON
they are in `<state file>.accounts/<id>/` (`state.json.accounts/twitch/` by default); with
SQLite they are separate documents in the same database. While it farms, `state.json` and
`diagnostics.json` are rewritten at least once an hour, and everything since is in
`state.changes.json` and `diagnostics.changes.json` beside them. To make a backup, stop
the CLI and copy an account's whole folder, or with SQLite the database file. Copies of
the JSON files made while it farms still load, but can lack the latest progress. The first
time an account runs, it gets a copy of what the previous version stored for its platform.
The previous version's files (`state.json` and the files beside it, or its SQLite
documents) are only read, never changed or deleted, so an older version still finds them.
If one of them is damaged, or an old history cannot be read, the account starts without it
and the log names the file. An old state that cannot be read stops the account, and it is
tried again every minute.
`auth remove <id>` deletes an account's folder or documents, and not the previous version's
files.

Switching backends leaves the old data in place. Each backend resumes its own history.
The JSON file descriptions below apply to the default backend.

## Standalone executables

Each [GitHub release](https://github.com/jamezrin/lurkloot/releases/latest)
has the CLI as one archive per system, with no Node to install:

| System | Archive |
|---|---|
| Linux x64 | `lurkloot-cli-<version>-linux-x64.tar.gz` |
| Linux arm64 | `lurkloot-cli-<version>-linux-arm64.tar.gz` |
| macOS Apple Silicon | `lurkloot-cli-<version>-macos-arm64.tar.gz` |
| macOS Intel | `lurkloot-cli-<version>-macos-x64.tar.gz` |
| Windows x64 | `lurkloot-cli-<version>-windows-x64.zip` |

`SHA256SUMS` on the same release covers every archive, and each one has build
provenance (`gh attestation verify <archive> --repo jamezrin/lurkloot`).

An archive unpacks to one folder:

- `lurkloot` (`lurkloot.exe` on Windows): the CLI, built as a Node.js
  [single executable application](https://nodejs.org/api/single-executable-applications.html).
- `impit/`: the [impit](https://github.com/apify/impit) package (Apache-2.0)
  that carries Kick requests past Cloudflare on the default transport. It holds
  the unmodified package's `package.json` and JavaScript, with this platform's
  native add-on (`impit-node.<platform>.node`) beside them. Its add-on cannot
  load from inside `lurkloot`, so the CLI loads it from this folder, as the
  Docker image loads it from `node_modules`. Keep the folder next to `lurkloot`.
  If it is missing, `run`, `serve` and `discover` on the default `impersonate`
  (or `impit`) transport, and `auth kick device-login` on any transport but
  `cycletls`, stop with an error naming the folder.
- `cycletls/`: the Go binary of [CycleTLS](https://github.com/Danny-Dasilva/CycleTLS)
  as `cycletls` (`cycletls.exe`), the `cycletls` transport's alternative to
  impit, with its GPL-3.0 `LICENSE` and a `NOTICE` linking its source. It is a
  separate program: the CLI starts it as its own process and talks to it over
  a local socket, as it does from `dist/cycletls/` under Node and in Docker.
  Keep the folder next to `lurkloot`. If it is missing, `run`, `serve`,
  `discover` and `auth kick device-login` on the `cycletls` transport stop with
  an error naming it; other transports never start it.
- `app/`: the app `lurkloot serve` serves at `/`.
- `LICENSE` (Lurkloot's own, GPL-3.0-or-later), `LICENSES/Apache-2.0.txt` (for impit and for
  parts of Lurkloot contributed under that license) and `NOTICE`. The NOTICE lists the third-party software in the
  archive, with its licenses.

First run, on Linux or macOS:

```bash
tar -xzf lurkloot-cli-<version>-linux-x64.tar.gz
cd lurkloot-cli-<version>-linux-x64
./lurkloot auth twitch browser-login   # creates config.json here on first use
./lurkloot serve                       # App and control plane at http://127.0.0.1:8420/
```

On Windows, unzip the archive and run `.\lurkloot.exe serve` from PowerShell
in that folder. Every command below works the same with `lurkloot` in place of
`node dist/index.mjs` or `pnpm cli`. Config, state and credentials go where
`--config` points (`config.json` in the current directory by default), not
beside the executable, so an upgrade is unpacking the new archive and running
it from the same directory.

- **macOS:** the binaries are signed ad hoc, not notarized. A browser download
  is quarantined, so Gatekeeper blocks the first start; clear the flag with
  `xattr -dr com.apple.quarantine lurkloot-cli-<version>-macos-arm64`, or allow
  `lurkloot`, `impit/impit-node.darwin-*.node` and `cycletls/cycletls` under
  System Settings → Privacy & Security.
- **Windows:** the executables are not code-signed, so SmartScreen may warn on
  the first start (More info → Run anyway).
- **Linux:** built on the GitHub-hosted Ubuntu runners against the official
  Node.js binary, so they need glibc 2.28 or newer; there is no musl (Alpine)
  build. Use the Docker image there.

To build one for the machine you are on (the Node version running the build is
the one inside the executable; releases use Node 24):

```bash
pnpm install
pnpm --filter @lurkloot/cli build:executable   # dist/executable/lurkloot-cli-<version>-<target>/
node packages/cli/scripts/smokeExecutable.mjs packages/cli/dist/executable/lurkloot-cli-*
```

`--archive <dir>` after `build:executable` also writes the release archive.

## Config

The CLI creates the requested config file automatically when it does not exist.
The generated file is JSONC: it lists every supported default and includes
comments explaining the important choices. Existing `.json` and `.jsonc` files
both accept `//` / `/* */` comments and trailing commas.

The CLI has its **own** settings schema — it is *not* the extension's
`ExtensionSettings` verbatim. Only settings that do something in the headless,
tabless watch path are accepted; the schema is validated strictly, so an unknown
key (or an extension-only one copy-pasted from the browser config) is a **hard
error** that names the offender. `running` is gone — the CLI always runs. An
unversioned config that still has it loads: `running: false` switches off each
platform block the config lists, with a warning, and the key is dropped. The CLI
has no browser tabs, so it always watches tabless: `tablessMode` is derived, not
configured. A config that still sets it loads, with a warning that the key is
ignored. **Credentials never go in the config** — they live in the auth store.

Legacy `settings.enabledLogLevels` is accepted but ignored, with one actionable
warning per command; use the global `--log debug|info|warn|error` option instead.
`diagnosticLogging` is extension-only and is rejected because the CLI's `--log`
option is its sole event filter.

Each account has its own settings, in an entry of `accounts` named after its id. `auth status`
prints the ids: the first accounts are `twitch` and `kick`. `settings` holds what applies to every
account:

```jsonc
{
  "transport": "impersonate",   // default (impit); also "impit", "cycletls", or "http" for Twitch-only setups
  "authDir": "auth",            // resolved relative to this file
  "settings": {                 // every account
    "pollIntervalMinutes": 5
  },
  "accounts": {                 // one entry per account id
    "twitch": { "watchlistChannels": ["somechannel"] },
    "kick": { "enabled": false }
  }
}
```

- In `settings`: `offlineRetryLimit`, `pollIntervalMinutes`, `postClaimHandoff` and its two timings,
  `criticalFailurePromptEnabled`, `notifyRewardEarned`, `notifyRewardEarnedFavouritesOnly`,
  `notifyNoDropsLeft`, `notifyChannelPointGoals`, `notifyProblems`, `notifications`, `watchPauseSchedule` and `compatibility`.
- In an account's entry: `enabled`, `autoClaim`, `priorityMode`, `preferKnownChannels`,
  `preferredStreamLanguages`,
  `completedByRewardFilter`, `keepFinishedCampaigns`, `skipUnfinishableRewards`,
  `deadlineSafetyMarginMinutes`, `watchSourcePriority`, `watchlistChannels`, `excludedChannels`,
  `categoryMode`, `rewardFilter`, `campaignPins`, `excludedCampaignIds`, `campaignMode`, `pickedCampaignIds`,
  `unlinkedCampaigns`,
  `categories`, `favouriteCategories`,
  `blockedCategories`, `subscribedRewardMarks`, `skippedRewards` and `alwaysEnterChat`. A Twitch account also has
  `autoClaimChannelPoints`, `channelPointsPushClaim`, `joinRaids`, `strictCampaignAvailability`,
  `endingBeforeDailyRewards`, `watchlistSecondChannel`, `twitchExtensions` and the [watch streak settings](#watch-streaks), and a Kick account has
  `autoClaimChallenges`.

A setting left out has its default, never another account's value, and an account without an entry
has all the defaults. A setting in the wrong place is an error that says where it goes. An entry
whose id no account has is kept, with a warning from `validate-config`, `run` and `serve`.

A file without `accounts` has the old layout and stays valid. There, `settings` also holds the
account settings, with each platform's under `settings.platform.twitch` and `settings.platform.kick`.
They apply to the accounts `twitch` and `kick`, and any other account has the defaults. The file
moves to the new layout when `serve`, `config import` or `auth remove` has to change one account's
settings. A change of a shared setting does not move it, and `run` never writes the file. The file as it
was is kept as `config.json.bak` beside it, or as `config.json.bak-2` and so on if that name is
taken, and the log says where. Only your user can read it, as it may hold a webhook URL.

`config import`, `auth remove` and your editor can change the file while `serve` runs. A save changes
only the settings it is about, and starts over when the file changed in the meantime. If the file
keeps changing, the save fails and writes nothing.

A save keeps the file's comments, with two exceptions, both for a file in the old layout:

- Comments about a setting that moves to `accounts` are only in the backup.
- Comments about a setting that was renamed or removed since the file was written go with it. A
  change of a shared setting makes no backup.

An earlier version does not accept `accounts`. To go back to one, stop Lurkloot and put the
copy named in the log back as `config.json`.

Campaign order has three layers, and only the last one is automatic:
An account's `campaignPins` lists the campaign ids to farm first, in that order; then campaigns
whose category is in its `favouriteCategories`, in star order; then
everything else by `priorityMode` (`ending_soonest` or `lowest_availability`), after the account's reward type order when its `rewardFilter.kindOrder` is set.
With an account's `unlinkedCampaigns` set to `"last"`, its unlinked campaigns
that are neither pinned nor in a favourite category come after all of these,
in the same `priorityMode` order.
Which campaigns are farmed at all is eligibility, not order — a strategy is
always in effect. Each account's `rewardFilter` is `{ "kinds": [...], "subscriptions": "..." }`.
`kinds` lists the reward kinds to farm: any of `item`, `badge` and `emote` on
Twitch, only `item` on Kick, combined as any-of; `[]` farms nothing (see below).
Optional `pinnedKinds` and `favouriteKinds` choose the kinds for pinned
campaigns and for campaigns of a `favouriteCategories` game instead; left out,
they follow `kinds`. A pinned campaign of a favourite game uses `pinnedKinds`.
In a config at `schemaVersion` 12 or later an empty list farms nothing from its
group, so farming only pins is empty `favouriteKinds` and `kinds`; this replaced
`farmPinnedOnly`, which still loads, with a warning. A config without a
`schemaVersion`, or an older one, keeps reading `[]` as every kind.
`subscriptions` is `include` (the default), `skip` to leave out rewards that
need a channel subscription, or `only` to farm just those. Only matching
rewards (and what they wait on) are farmed, and a campaign is left once those
are earned. A config still using the old `campaignPriorities` map,
`priorityMode: "priority_list_only"`, global `farmPinnedOnly`, `farmRewardTypes`
or `farmingEligibility` is migrated automatically, with a deprecation warning
naming each moved key.

`preferKnownChannels` defaults to `true`. For a general Drops campaign, the
CLI can pick a live Watchlist or followed channel outside the Twitch or Kick
directory results when the stream is in an allowed category and passes the
campaign's eligibility checks. Eligible Watchlist channels rank ahead of
followed channels, then other directory channels. Campaign allow lists and
`excludedChannels` still apply to Drops. Setting `preferKnownChannels` to
`false` skips the follow lookup and uses viewer count to rank campaign channels
within the same allow-list priority.

`preferredStreamLanguages` is an ordered list of up to three stream languages, such as
`["fr", "es"]`, empty by default. Among the channels a campaign can be farmed on, one that
streams in these languages comes after Watchlist and followed channels and before viewer
count. It never leaves a campaign unfarmed. An unknown code is an error that lists the
accepted ones.

`watchSourcePriority` selects the first eligible watch source independently for
each account. Twitch defaults to
`["drops", "nopixel", "fortnite", "alienware", "watchlist"]`;
Kick defaults to `["drops", "watchlist"]`. Reorder the array to prefer a
source, including while already watching. Unknown, duplicate and wrong-platform
entries are discarded; missing sources append in their default order. Idle
Watchlist keeps its own channel order. `excludedChannels` (Blocked channels in
the app) apply to every source: Drops, supplemental providers, the Watchlist
and watch streaks. A blocked channel is never watched.

The deprecated `idleWatchlistFallbackOnly` field remains accepted in the old
layout only. When a platform has no explicit priority and that field is `false`, it
migrates to Watchlist first. An explicit priority always wins, and the
generated config uses the arrays of each account.

`categoryMode` is `"all"` (farm every category) or `"include"` (farm only the
categories in `categories`). Neither mode ranks: list order has no scheduling
effect. `blockedCategories` is never farmed in either mode, and
`favouriteCategories` ranks its campaigns above the strategy without filtering
anything. An unknown mode is rejected rather than defaulted. A config still
using the old `farmAllCategories` boolean is migrated automatically — `false`
becomes `"include"`, anything else becomes `"all"` — and a config using the
removed `"exclude"` mode becomes `"all"` plus `blockedCategories`, both with a
startup warning.

Twitch's campaign dashboard may return no campaigns to headless clients. In
that case the CLI scans up to four games from `categories` and
`favouriteCategories` (plus games already present in Inventory), with up to
eight live Drops-enabled channels per game. Add games you care about to
`categories` even when `categoryMode` is `"all"`. This discovers only campaigns
visible on those live channels; offline and unscanned campaigns remain unknown.
Inventory is still authoritative for started campaigns and reward progress.

For each account, `unlinkedCampaigns` defaults to `"include"`: `"skip"` never
farms campaigns that need an account link, and `"last"` farms them only once no
linked campaign can be farmed. The old `farmUnlinkedCampaigns` boolean still
loads, with a warning: `true` becomes `"include"` and `false` becomes `"skip"`. Skipping subscription campaigns is
`rewardFilter.subscriptions: "skip"`. When every discovered campaign is
filtered out, the run logs a warning saying so.

`watchPauseSchedule` is one optional daily window when farming stops watching
on both platforms (#1162). It is off by default:

```jsonc
"watchPauseSchedule": {
  "enabled": true,
  "start": "23:00",            // 24-hour wall-clock time in timeZone
  "end": "07:00",              // a start after the end crosses midnight
  "timeZone": "Europe/Madrid"  // an IANA zone name, such as "UTC"
}
```

While the window applies, the CLI stops its watch connections and starts none.
Drop claims, Kick challenge claims and account checks keep running, and farming
resumes on its own when the window ends, unless the platform is disabled.
`serve` reports the pause on each platform's session as reason
`scheduled_pause`. Times follow the zone's wall clock: on a daylight-saving
night a skipped time means the moment the clock jumps, and a repeated time
means its first occurrence, so the window never runs twice in one night. An
invalid time, equal start and end times, or an unknown zone is a config error
naming the field. Fields left out take their defaults (`01:00`, `07:00`, `UTC`).

Rejected (extension-only, no effect headlessly): `muteFarmingTabs`, `keepFarmingVideosUnmuted`, `pauseOnManualWatch`,
`adFocusMode`, `autoCloseFinishedDrops`, `autoStartDropFarming`,
`languageOverride`, `rateNudgeStatus`, `githubStarNudgeStatus`, `kofiNudgeDismissed`, `diagnosticLogging`.
The retired `dropsListFilter` is no longer rejected: it is migrated away for
every host, with a deprecation warning.

### Checking for a newer version

`run` and `serve` ask GitHub for the latest stable release
(`GET https://api.github.com/repos/jamezrin/lurkloot/releases/latest`) a minute
after they start and then every 8 hours, once per process however many accounts
it farms. The 8 hours count across restarts as long as the state directory is
kept; a container recreated without a volume asks again after each start. When it is newer than the version that
runs, the log gets one line, once per version, and [the app](#the-app) shows a
notice until it is dismissed in that browser (in all of them with
`"uiPreferences": "server"`). Nothing is downloaded or installed. The request
carries no version, account, setting or identifier, follows no redirect and
gives up after 10 seconds; a failure is a `--log debug` line.

The check is a plain Node request, so it uses the proxy in `HTTPS_PROXY` only
with `NODE_USE_ENV_PROXY=1` set as well. Kick requests through impit use
`HTTPS_PROXY` by themselves. On a network that allows only the proxy, set both or
turn the check off; otherwise it fails each time.

`"updateCheck": false` at the top level of the config, or
`LURKLOOT_UPDATE_CHECK=0` in the environment, turns it off, and then no request
is sent. Either is enough: the variable set to `1` does not turn on what the
config turned off. Another value of the variable is an error. `run --once` and
the other commands never check. A build that only repeats the number of the last
release, such as the `develop` image, is told of the next one.

### Exporting and importing settings

```bash
pnpm cli config export --out settings.json
pnpm cli config import settings.json            # "-" reads stdin
pnpm cli config export --account twitch-2 --out account.json
pnpm cli config import account.json --account twitch-3
```

With one account per platform, `config export` writes both accounts and the shared settings in one
file, in the extension's format. The extension can import it, but `config import` refuses the
extension's own exports, because they hold settings only the extension has. The import gives each account its platform's half. The settings the
file holds once, such as `autoClaim`, go to both accounts, and `twitchExtensions` goes to the Twitch
account.

That file has room for one account per platform and one value of `autoClaim`, `priorityMode` and so
on. When a platform has several accounts, or the two accounts differ in one of those settings, the
export needs `--account <id>`. It then holds that account's own settings only, and can be imported
into any account of the same platform, but not into the extension. To back up everything, copy
`config.json`.

`config import --account <id>` changes that account and nothing else. From a full file it takes the
half of the account's platform. Without `--account`, an account's file goes to the platform's only
account.

Without `--account`, both commands also work before the first sign-in: a platform with no account
uses the settings its first account will have, and `--account` also takes that account's id.

An import keeps the comments of `config.json`, as any [save](#config) does, and the entries of other
accounts. Neither command handles [notification channels](#notification-channels): an export leaves
them out, and an import keeps the local ones.

### Settings with limited CLI support

These settings can be shared with the extension. Their CLI support depends on
the platform and transport. A per-platform setting that asks for an unavailable
feature and differs from its default logs one warning per run. If the signed-in
identity changes during a run, the warning can first appear when the new adapter
lacks the feature. Once logged, it stays quiet for the rest of that run.

| Setting | Why | Tracked in |
|---|---|---|
| `alwaysEnterChat` of a Kick account on `http` | The HTTP transport cannot reach Kick realtime through the WAF | [#1099](https://github.com/jamezrin/lurkloot/issues/1099) |

All Twitch sign-ins attempt push. If the connection stays unavailable, the
CLI polls for channel-point claims, and watch streaks are confirmed from
Twitch's streak list instead. See [Twitch push (Hermes)](#twitch-push-hermes) for retry
behavior and how to verify live acceptance. `tests/inertSettings.test.ts`
checks adapter support per transport and Twitch sign-in.

### Watch streaks

While Twitch farming runs, the CLI also keeps watch streaks in the background, without
interrupting Drops. Three settings of the Twitch account choose them:

| Setting | Values |
|---|---|
| `watchStreakDefault` | `"picked"` (default): only `watchStreakChannels`. `"watchlist"`: every Watchlist channel. `"all"`: every streak the account has, and every Watchlist channel |
| `watchStreakChannels` | Channels to keep a streak on, whatever the default |
| `watchStreakIgnoredChannels` | Channels to leave alone, whatever the default |

Reading the account's streak list was verified live with all three Twitch sign-ins. Sending the
watch events that keep a streak was verified with a browser session only, not yet with a CLI
sign-in. `lurkloot run --once` does not keep streaks. Configs that still use `watchlistStreakChannels`
or the `watchStreak*` tuning load with a warning.

### A second Watchlist channel

Twitch pays channel points on two channels at once. With `"watchlistSecondChannel": true` in the
Twitch account's entry (off by default), the CLI also watches the next live Watchlist channel while it
watches another one, and claims its bonus when `autoClaimChannelPoints` is on. It never opens a video
stream there and never slows Drops down. A watch streak that is due takes the place first.

The CLI cannot see what you watch yourself. While you watch Twitch elsewhere on the same account, one
of the channels may earn nothing. Not yet verified with a CLI sign-in, like the watch events for
streaks, and `lurkloot run --once` does not do it.

## Twitch Extensions

NoPixelV, Fortnite and Alienware Arena are available in `run` and `serve` and
disabled by default.
Enable a provider in the app's Twitch Extensions settings, or in the Twitch account's entry in
`config.json`:

```jsonc
"twitchExtensions": {
  "nopixel": { "enabled": true, "autoOpenPacks": false },
  "fortnite": { "enabled": true, "allowTakeovers": false },
  "alienware": { "enabled": true }
}
```

Enabling a provider authorizes the CLI to contact its backend. NoPixelV joins
the selected channel's Twitch chat for watchtime credit. Enable `autoOpenPacks`
to open eligible packs when they arrive. Fortnite records confirmed sprite
captures. `allowTakeovers` opts in to eligible takeover actions. Alienware Arena
reports the Arena points (ARP) earned today against the daily cap; link your
Twitch account on alienwarearena.com and share your Twitch identity with the
Arena Rewards Tracker first. After the cap it waits until the next UTC day. The CLI logs
confirmed rewards and saves completion and cooldown deadlines to `lane.json` in the
account's folder, `<state file>.accounts/<id>/` (see [Runtime storage](#runtime-storage)),
keyed to the Twitch login. The first run of the account copies the previous version's
`twitch-extension-lane.json` beside the state file. Lane memory contains no credentials.

Every provider uses the Client-ID of the sign-in on file, on either CLI
transport. Some providers require you to share your Twitch identity with
the extension on Twitch.

| Twitch sign-in | NoPixelV | Fortnite | Alienware Arena |
| --- | --- | --- | --- |
| Imported web session (`auth import`) | Supported web-client path | Supported web-client path | Supported web-client path |
| Android (`auth twitch browser-login`) | Attempted with the Android Client-ID, subject to Twitch accepting the provider queries | Same | Same |
| Smart TV (`auth twitch device-login`) | Attempted with the Smart TV Client-ID, subject to Twitch accepting the provider queries | Same | Same |

Live CLI earning is unverified for each sign-in. If Twitch explicitly refuses
a provider query for a non-web sign-in, the CLI logs one warning for that
provider and leaves it idle until the credentials change. Other farming
continues.

Each provider session refreshes once a minute. With any sign-in, the CLI also
follows NoPixelV's broadcast topic when Twitch accepts the connection and
topic, and refreshes the provider when it receives a giveaway start or end
notification. Live acceptance of the broadcast subscription and delivery of
these notifications remain unverified for CLI sign-ins. See
[Twitch push (Hermes)](#twitch-push-hermes).

## Transports

| Transport | Twitch | Kick | Notes |
|---|---|---|---|
| `http` | ✅ plain Node fetch | ⚠️ Cloudflare WAF may refuse it (403) | Lightest; Twitch-only in practice. |
| `impersonate` | ✅ | ✅ **impit Chrome 124 TLS/HTTP-2** | Recommended default. Reaches both with no browser. Names the default library, impit today. |
| `impit` | ✅ | ✅ **impit Chrome 124 TLS/HTTP-2** | impit by name, in process (a native add-on). |
| `cycletls` | ✅ | ✅ **cycletls Chrome 124 JA3/HTTP-2** | The previous default, kept as a fallback. Runs CycleTLS's Go binary as a separate process, one per account, ended when the CLI exits. |

New Twitch device logins use the **SMARTBOX (Smart TV) client**. Previously
issued Android tokens retain their recorded client ID. Twitch may hide its
campaign dashboard from those clients, so CLI discovery can be partial as
described above. An imported web session from the updated extension uses the
web client identity and mints its own integrity token in Node; its protected
dashboard request was verified live. Twitch drop claiming with the CLI alone
still needs an account-level live test.

Kick's Cloudflare WAF inspects the TLS/JA3 + HTTP-2 fingerprint, so a plain Node
request can be rejected (HTTP 403), most often from datacenter addresses. The
`impersonate` transport sends a real Chrome fingerprint through
[impit](https://github.com/apify/impit) and reaches Kick's API without a
browser; `cycletls` sends the pinned Chrome 124 fingerprint through
[cycletls](https://github.com/Danny-Dasilva/CycleTLS) instead. Both send the
same Chrome user agent to Kick, and impit's client hints are made to match it.
The Twitch HLS heartbeat rides the same library. The viewer socket uses Node's
WebSocket client with the same Kick session bearer. `auth kick device-login`
uses the configured library, and impit when the transport is `http`.

On `http`, a Kick 401 or 403 with a non-empty, non-JSON body is reported as a WAF
challenge. At the identity endpoint, this makes the account check report Kick
as temporarily unavailable, and farming retries with platform backoff. JSON
credential rejections still ask you to sign in again.

On `impersonate`, `impit` and `cycletls`, set the Kick account's `alwaysEnterChat` to `true` to join the
channel's chat while watching. The CLI opens the chat socket only when needed,
and `serve` reports presence in `state.chatPresence.kick` in the snapshot.
Drop discovery signals use their own Pusher connection with the existing
handshake.

## Auth

`<authDir>/credentials.json` lists your accounts and holds their credentials. The
`auth` sub-commands write it; `auth status` lists what is there.

```bash
pnpm cli auth twitch browser-login   # Twitch sign-in in a browser, full campaign list
pnpm cli auth twitch device-login    # Twitch device-code OAuth, no browser
pnpm cli auth kick device-login      # Kick smart-TV link flow, no browser
pnpm cli auth import creds.json      # import an extension export ("-" = stdin)
pnpm cli auth kick logout            # forget the stored credentials
pnpm cli auth status
pnpm cli auth twitch browser-login --account twitch-2   # sign in to one account again
pnpm cli auth remove twitch-2        # remove an account, its settings and its stored data
```

`auth status` prints one entry per account:

```json
{
  "authDir": "/data/auth",
  "accounts": [
    {
      "id": "twitch",
      "platform": "twitch",
      "login": "nightowl",
      "credentials": { "authToken": true, "deviceId": false, "kasadaSessionCookie": false },
      "source": "stored",
      "status": "checking"
    }
  ]
}
```

- `id` is Lurkloot's own name for the account: `twitch` and `kick` for the first
  on each platform. An id is never reused for another account.
- `platform` is `twitch` or `kick`.
- `login` is the username. It is left out when it is not known yet, and when an
  `SA_*` variable signs the account in.
- `credentials` says which values are present, never the values. A Kick account
  has only `sessionToken`.
- `source` is `stored`, `environment` (an `SA_*` variable) or `none`.
- `status` is `checking` when there is a credential, which only `run` and
  `serve` verify, and otherwise `missing_credentials`, with a `reasonCode` saying why.
- `repeats` is there only for an account that is not farmed, because it is the same
  user as an earlier one. It is that account's id.

Lurkloot farms every account in this list at once. Only when two of them sign in the same
user is the later one left out. Its sign-in and data stay, and `run`, `serve` and
`discover` log which account they leave out. Pausing the first one does not start the
other. It takes over when the first one is signed out or removed, or when the platform
refuses its sign-in, until that works again. Who an `SA_*` variable signs in is only known
once `run` or `serve` has checked it.

An account that was signed out stays in the list. With no accounts the list is
empty. If the file cannot be read, the command names it and exits with code 1.

`auth remove <id>` signs the account out and deletes the data stored for it (see
[Runtime storage](#runtime-storage)) and its settings in `config.json`. If it cannot change
`config.json`, the account is removed all the same, and a warning names the entry to delete.
A `config.json` that does not load stops the command before it changes anything.
It refuses an account that an `SA_*` variable supplies. An unknown id exits with
code 1 and lists the ids there are.

The previous version's files are left as they are. They may still have the history and
the platform user id of `twitch` or `kick`, so the command names those it finds. Delete them
yourself if you do not need them.

### The credentials file

`credentials.json` is readable by its owner only (mode `0600`):

```jsonc
{
  "version": 2,
  "issued": { "twitch": 1, "kick": 1 }, // the highest id number given out
  "removed": {},                         // ids that must not be given out again
  "accounts": [
    {
      "id": "twitch",
      "platform": "twitch",
      "login": "nightowl",
      "userId": "1234567",
      "signedInAt": "2026-12-13T10:00:00.000Z",
      "credentials": { "authToken": "…", "clientId": "…" }
    }
  ]
}
```

A file from an earlier version still works. The first change rewrites it in this
form, without a backup, because it holds secrets. An earlier version cannot read
the new form, so going back needs signing in again.

Every write replaces the file with a new one, which a single file mounted into a
container cannot survive: mount the folder that holds it, not the file. A file that
is damaged, or from a newer version, is never overwritten. `run`, `serve` and
`discover` stop at startup and name it, and sign-in commands and routes refuse
without changing it. Fix or restore the file, or move it away to sign in again. An
empty file counts as no accounts. If the file breaks while Lurkloot runs, farming goes
on with the sign-ins it had.

You can run `auth` commands while `run` or `serve` is running. For a moment each change
keeps a folder named `credentials.json.lock` beside the file, so that two processes never
undo each other's changes. One left by a crash is cleared after ten seconds. If a
command says that the lock is in the way, try again.

### Signing in

A sign-in goes to the account of the user who signed in, so the CLI asks Twitch or Kick who
that is before it saves anything. If that user has no account yet, it goes to the only account
of the platform whose user is not known, such as one from an earlier version. Otherwise it
adds an account. It replaces everything stored for the account it goes to. The command says which
account it added or refreshed, with the username when it is known.

To sign in to one account again, add `--account <id>` with its id from `auth status`. The sign-in
is then saved only if that account's user signed in. If someone else did, such as the user your
browser was still signed in as, the command names them and saves nothing. An account whose user is
not known yet takes anyone. An id that is unknown, or belongs to the other platform, stops the
command before the sign-in starts.

Nothing is saved when the platform refuses the sign-in. If the platform does not say who signed
in, a sign-in without `--account` is saved only when that platform has no account yet, because it
could go to the wrong one. Try again later. A command that saved nothing exits with code 1.

- **`auth twitch browser-login`** is the recommended Twitch login. It prints a
  Twitch sign-in link. Open it in any browser and sign in; Twitch then sends you
  to `https://www.twitch.tv/#access_token=…`. Paste that whole address at the
  prompt, or pipe it in. The token is checked with Twitch and saved with its
  client ID; it is never logged. twitch.tv can remove the `#access_token` part
  from the address bar almost at once. If it does, open the browser's developer
  tools on the Network tab with **Preserve log** on before you sign in, filter
  for `access_token`, and copy the `location` header of the `id.twitch.tv`
  redirect. This token sees every drop campaign without a Client-Integrity
  token.
- **`auth twitch device-login`** runs Twitch's device-code OAuth against the
  Smart TV client: it prints an activation URL + code, you approve it on any
  device, and the token and its client ID are saved together. Twitch only lets
  this token see campaigns you have already started, so the CLI finds others by
  scanning live channels of your configured games, which misses campaigns on
  offline channels.
- **`auth kick device-login`** runs Kick's smart-TV link flow (the same one the
  Kick TV app uses): it prints a `kick.com/tv/login` URL + a 6-digit code; open
  it on your phone, where it opens in the Kick app you're signed in to, and
  confirm the code, and the session token is saved — no cookie export needed.
  The link does not open in a desktop browser (kick.com has no page for it).
- **`auth import`** ingests a credential blob exported by the updated extension
  (Settings → **Export credentials**) for Twitch and/or Kick. It signs in to each
  platform on its own and says how each went: one that is refused does not stop the
  other, and the command then exits with code 1. With `--account <id>` it imports that
  account's platform only. A Twitch web
  import needs the exported device ID and Kasada session cookie as well as the
  OAuth token. The extension reads that cookie from `k.twitchcdn.net`, so
  clicking **Export credentials** asks for that one extra site permission. If
  the popup closes when the browser asks, open it and export again. Decline
  the permission and the export carries only the login cookies. The CLI validates the web client identity, mints integrity
  without launching a browser, and persists cookie rotation in its private
  auth store. Older exports lacking these fields cannot import Twitch; export
  again from the updated extension or use `auth twitch browser-login`.

Env-var overrides (useful for Docker secrets) take precedence over the store:
`SA_TWITCH_AUTH_TOKEN`, `SA_TWITCH_DEVICE_ID`, `SA_TWITCH_CLIENT_ID`,
`SA_KICK_SESSION_TOKEN`. They apply to the accounts `twitch` and `kick` only. The rotating Kasada cookie is loaded only from the
private auth store, so a stale environment value cannot override a refresh.

### Twitch push (Hermes)

The CLI attempts Twitch's Hermes push connection for every sign-in: **web**
(`auth import`), **Android** (`auth twitch browser-login`), and **Smart TV**
(`auth twitch device-login`). It uses the sign-in's Client-ID and authenticates
with its OAuth token. The only identity header it sets on the socket is
`Origin: https://www.twitch.tv`. When Twitch accepts the relevant subscriptions,
the CLI can do the following.

- claims channel-point bonuses as Twitch announces them
  (`channelPointsPushClaim`), with the one-minute claim job as the fallback;
- joins the raids of the channel being watched when `joinRaids` is on. Twitch
  decides whether that gives bonus points;
- sees watch-streak payouts, which confirm a streak before the next read of
  Twitch's streak list does;
- hears when the watched stream ends, checks it 60 s later and switches
  channel without waiting for the next discovery;
- while NoPixelV holds the watch slot, follows its Twitch Extension broadcast
  topic with the provider session's token, held in memory and never logged,
  and refreshes the provider when a giveaway starts or ends.

After three consecutive connection, authentication, or points-topic failures,
the CLI logs at debug level with default settings. It warns once per observer
when an explicitly enabled non-default push-claim setting depends on the
connection. It retries after 5, 10, 20, and then 30 minutes between attempts.
The one-minute job claims channel-point bonuses when automatic claiming is
enabled and push claiming is inactive. Periodic stream checks and provider
refreshes continue, and so do watch streaks.
Updating the Twitch login replaces the old connection on the next
reconciliation. Chat presence (`alwaysEnterChat`) uses a separate connection
for every sign-in.

Live Hermes acceptance per CLI sign-in is unverified. To confirm it for your
sign-in, run with `--log debug` while the CLI is watching a Twitch channel
and wants the points topic (for example, with default claim settings). Look for
`Twitch channel-points push subscribed to community-points-user-v1.<id>`.

`run --once`, SIGINT, SIGTERM, and `serve --exit-with-stdin` wait for the
Hermes socket to close. The socket is dropped if the peer takes more than
2 s to answer the close frame.

## Commands

- `validate-config` — load + normalize the config; print the effective settings: `settings` for every
  account, and `accounts` with each account and each entry of the config. `updateCheck` says whether
  `run` and `serve` would [check for a newer version](#checking-for-a-newer-version).
- `config export [--out <file>] [--account <id>]` and `config import <file> [--account <id>]` — see
  [Exporting and importing settings](#exporting-and-importing-settings).
- `discover [--account <id>]` — one discovery pass per account that is on, or for one account.
  It also looks on a platform with no account, without a sign-in.
- `run` — full farming loop (discovery + watch heartbeats) until SIGINT/SIGTERM,
  persisting `state.json`. `pnpm cli run --once` is the explicit refresh command:
  it discovers campaigns, refreshes authoritative progress, claims eligible
  rewards, persists state, and exits.
- `serve [--host 127.0.0.1] [--port 8420]` — the same farming loop as `run`,
  plus [the app](#the-app) and a local HTTP control plane (see
  [Control plane](#control-plane-serve)).
  It takes `--transport` and `--state` like `run`, but has no `--once`.
- `auth import <file> [--account <id>]` — import an extension credential export ("-" = stdin).
- `auth twitch browser-login [--account <id>]` — Twitch sign-in in a browser; paste back the address it ends on.
- `auth twitch device-login [--account <id>]` — Twitch device-code OAuth (no browser).
- `auth kick device-login [--account <id>]` — Kick smart-TV link flow (no browser).
- `auth <platform> logout [--account <id>]` — forget the stored `twitch` / `kick` credentials (an
  `SA_*` env override, if set, still applies — it warns when that's the case). With several
  accounts on the platform it needs `--account`, and lists their ids without it.
- `auth status` — list each account with its username and which credentials it has.
- `auth remove <id>` — remove an account, its settings and its stored data.

The CLI is built on [yargs](https://yargs.js.org): every command and subcommand
has `--help`, unknown flags/subcommands are rejected, and `--config` / `--log`
are accepted everywhere. For shell autocomplete, source the generated script:

```bash
pnpm cli completion >> ~/.bashrc   # or ~/.zshrc, then restart your shell
```

## The app

`lurkloot serve` also serves the Lurkloot app: the extension popup's views in a
full window, plus an Accounts page that signs in to Twitch and Kick through the
same flows as `auth`. Start it and open the address it prints:

```bash
pnpm build:cli                # bundles the CLI and the app (dist/app)
pnpm cli serve                # App and control plane at http://127.0.0.1:8420/
```

The app talks to the [control plane](#control-plane-serve) on the same origin.
If `LURKLOOT_SERVE_TOKEN` is set, the first visit chooses how the app signs in,
for every browser: with a password (the token is asked for once to set it, then
a browser stays signed in, with no time limit, until it signs out), or with the
token alone, pasted into each tab as before. Settings → Sign-in for this page
changes the choice and the password; changing the password signs out every
other browser. The choice and a scrypt hash of the password are kept in
`web-login.json` in the auth directory. The token keeps working as a bearer
token for scripts and replaces a forgotten password.

The app's Settings page has a switch between the account shown and all accounts, and saves each
change to that place in `config.json`.

With Docker, [`compose.yaml`](compose.yaml) runs `serve` from the published image:

```bash
mkdir lurkloot && cd lurkloot
curl -fsSLO https://raw.githubusercontent.com/jamezrin/lurkloot/main/packages/cli/compose.yaml
echo "LURKLOOT_SERVE_TOKEN=$(openssl rand -hex 32)" > .env
docker compose up -d          # http://127.0.0.1:8420
```

Sign in from the app's Accounts page, or with `docker compose run --rm lurkloot auth …`.
Config, state and credentials live in `./data`.

To skip the token on your own network, see [Trusted networks](#trusted-networks),
or [turn it off entirely](#no-access-check).

Inside the container `serve` binds `0.0.0.0`, which requires the token, and the
compose file publishes the port on this machine's loopback only
(`127.0.0.1:8420:8420`). Opening the app from another machine is remote access:
publish the port further only behind a reverse proxy that terminates HTTPS, so
the token never crosses the network in clear. The proxy must pass the original
`Host` header through: serve refuses a request whose `Origin` names another
host than its `Host`, so a proxy that rewrites `Host` to the upstream address
breaks every change the app makes. Caddy and Traefik pass it by default; nginx
needs `proxy_set_header Host $host;`. `run` stays the image's default command,
for farming with no app.

## Control plane (`serve`)

`lurkloot serve` farms exactly like `lurkloot run` (one shared loop) and also
answers a small HTTP API, so an app UI can operate the CLI. `run` never starts a
server. On SIGINT/SIGTERM the server closes first, then the loop shuts down as
`run` does.

| Endpoint | Answer |
| --- | --- |
| `GET /v1/health` | `{ "status": "ok" }`, for liveness checks. |
| `GET /v1/accounts` | `{ version, accounts, deviceLogins, … }`. Each account has `id`, `platform`, `login` (when known), `enabled`, `running` (false while its engine could not start or is not there yet) and `auth`: the engine's last live `status` with its `reasonCode`/`checkedAt`, plus `credential: { present, source, status }`, the same network-free reading as `auth status`. `farming` is what its engine is doing: the watch `session`'s `status` and `reasonCode`, `manualClosePaused` and `failing` (a critical failure) when true, and `watching: { channel, title, reward? }`, where the optional `reward` gives the active timed reward’s name, watchedMinutes and requiredMinutes, and `title` is the campaign or the id of the Twitch Extension, if it watches for one. An account without an engine has no `farming`, nor has one that does not answer within 2 seconds, whose `auth.status` is then `unavailable`. `deviceLogin` is the last device login to that account, or null, and `deviceLogins` has the one that adds an account per platform. `update: { version, notesUrl }` is there while a [newer version](#checking-for-a-newer-version) is known. `placeholder: true` marks the stand-in of a platform with no account, and `repeats` names the account whose user this one has too, which is why it does not farm. Never a token, cookie or platform user id. |
| `POST /v1/accounts/pause-all` | Pauses every account that is on, and remembers which, also across a restart. Body: `{}`. Answers `{ changed, failed }`, two lists of account ids. The log says why an account failed. |
| `POST /v1/accounts/resume-all` | Resumes the accounts `pause-all` paused, except those switched on since. If the last remembered account was switched on manually, the next call clears the selection without changing any accounts. With no selection, it resumes every signed-in account. Same body and answer. |
| `POST /v1/accounts/:id/messages` | Body: one `RuntimeMessage` (`@lurkloot/shared/messages`), the popup's own contract, with `Content-Type: application/json`. Answers `{ "result": … }`: the CLI host or controller result (a snapshot for most messages), or `null`. |

Each account is farmed by its own engine, and a message goes to the engine of the account in
the path. An engine answers for its own platform: it shows the other one switched off, and a
message that names the other platform is a 400 `invalid_message`. An unknown id is a 404
`unknown_account`; an account whose engine failed or has not started yet is a 503
`account_unavailable`.

Polling `getSnapshot` need not transfer the same snapshot again. Each answer to it has an
`X-Lurkloot-Snapshot-Tag` header, a hash of its JSON. Send that value back in the same header with
the next `getSnapshot` to that account: while the snapshot is still the same, the answer is an empty
204. The header is optional, and other messages ignore it.

The answers of `GET /v1/accounts` and `POST /v1/accounts/:id/messages` are gzipped for a client that
sends `Accept-Encoding: gzip` (`curl --compressed`), unless they are too small to gain from it.

The `/v1/session` routes of earlier versions are gone, and `/v1/accounts` replaces them. A
client that used one now asks `GET /v1/accounts` for the account ids, then posts to
`/v1/accounts/<id>/messages`.

### Signing in over the control plane

The sign-in routes run the same flows as the `auth` commands and write the same
private auth store (`<authDir>/credentials.json`). They add no other way to get a
credential.

There is one set of them to add an account, below `/v1/accounts/sign-in/<platform>`, and one per
account, below `/v1/accounts/<id>/sign-in`:

- **Adding** gives the user who signed in an account. If that user has one already, it is refreshed
  instead.
- **An account's own** take only its user. Anybody else is refused and nothing is saved. An account
  whose user is not known yet takes anyone. A platform's placeholder has none of its own: add an
  account.

| Endpoint below either | Answer |
| --- | --- |
| `GET …/browser-login` (Twitch only) | `{ platform, authorizeUrl, redirectUri }`: the link `auth twitch browser-login` prints. |
| `POST …/browser-login` (Twitch only) | Body `{ "address": "https://www.twitch.tv/#access_token=…" }`, the address Twitch ended on. The server reads the token, checks it with Twitch, then saves it. Answers with the [result](#the-result-of-a-sign-in). |
| `POST …/import` | Body: the file the extension's **Export credentials** saves. Signs in to the one platform only, by the rules of `auth import`. Answers with the result. |
| `POST …/device-login` | Starts the Twitch device-code flow or the Kick TV link. Answers `{ deviceLogin }` with `status: "pending"`, `verificationUrl`, `userCode` and `expiresAt`. |
| `GET …/device-login` | `{ deviceLogin }`. Poll it: `status` goes from `pending` to `approved` (with the `result`), `expired`, `failed` (with `errorCode` and `error.message`) or `cancelled`. Only `approved` writes the store. |
| `DELETE …/device-login` | Cancels the flow; a late approval is dropped. Answers `{ deviceLogin }`. |

| Endpoint | Answer |
| --- | --- |
| `POST /v1/accounts/:id/logout` | Forgets the account's stored credentials, as `auth <platform> logout` does, and cancels its sign-ins in flight. Answers `{ platform, forgotten, environmentOverride }`. |
| `DELETE /v1/accounts/:id` | Removes the account as `auth remove` does: its sign-in, its stored data and its settings. Answers once its engine has stopped and all is deleted, with `{ platform, accountId, incomplete }`. `incomplete: true` means the account is gone but something of it could not be deleted, or its engine took longer than 30 seconds to stop and its data goes once it has; the log says which. |

Each target has one device login and one browser sign-in or import at a time. Starting another
replaces the one before, and a browser sign-in or import that worked cancels the target's device
login. Those of other targets go on. Closing `serve` ends them all.

Every POST needs `Content-Type: application/json`; an empty body counts as `{}`.

#### The result of a sign-in

`{ platform, accountId, outcome, login?, environmentOverride }`. `outcome` is `added` or
`refreshed`, and `login` is the platform's username. `environmentOverride: true` means an `SA_*`
variable still supplies the account's credential, so its engine keeps using that one.

An added account starts switched on, with the settings `config.json` already has for its id, or else
the defaults. A POST that adds an account may carry `"options": { "copySettingsFrom": "<id>" }`
beside its other fields to start with a copy of the settings of another account of that platform.
Later changes to one do not reach the other. A user who already had an account keeps its settings.

The running loop picks a change up without a restart: a new account gets its engine at once, and
the transport reloads the store before it builds each platform adapter. After a sign-in or logout,
`serve` also asks for a tick, so the auth probe reports the new state at once.

A failed, expired or cancelled sign-in leaves the stored credentials as they were. These are the
codes; a failed device login has the same ones in `errorCode`:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_redirect`, `invalid_request` | The address has no token, or Twitch refused the sign-in; or the body has no `address`, or `copySettingsFrom` is not an account of that platform. |
| 400 | `invalid_credentials_file` | The imported body is not an extension export, or has no sign-in. |
| 404 | `unknown_account` | There is no account with that id, or it was removed meanwhile. |
| 409 | `login_cancelled` | The sign-in was replaced or cancelled before it was saved. |
| 409 | `other_user` | Somebody else than the account's user signed in. `error.login` has the username, when known. |
| 409 | `unknown_user` | The platform did not say who signed in, so it may be somebody else. |
| 409 | `account_supplied_by_environment` | An `SA_*` variable supplies the account, so it cannot be removed. |
| 409 | `settings_read_only` | This host cannot write its config file, so it cannot copy settings. |
| 422 | `login_rejected` | Twitch or Kick rejected the sign-in, or Twitch's token was not issued to the sign-in link's client. The message says which. |
| 422 | `credentials_file_lacks_platform` | The imported file has no sign-in for that platform. |
| 422 | `credentials_file_incomplete` | Its Twitch sign-in lacks the device ID or Kasada session cookie. |
| 500 | `settings_not_saved` | The settings of the new account could not be saved, so it was not added. The log says why. |
| 500 | `internal_error` | `credentials.json` could not be read or written. The log says why. |
| 502 | `upstream_unavailable` | Twitch or Kick could not be reached to start a flow or check a token. |

Supported messages: `getSnapshot`, `exportDiagnostics`, `tickNow`, `claimReward`,
`removeCompletedCampaigns` (`platform` and a list of `campaignIds`), `selectRewardLane`,
`switchChannel` (`platform` and the `channel` login to leave),
`revealRewardCode` (`platform`, the `accountId` of the list in `state.rewardCodes`,
`campaignId` and `rewardId`; answers `{ ok: true, code }` with a reward's code, which is
stored nowhere, or `{ ok: false }`), `markRewardCodeRedeemed` (the same plus a boolean
`redeemed`),
`searchCategories`, `dismissCriticalFailure`, the settings
messages `saveSettings`, `updateIdleWatchlist`, `setPlatformEnabled`, `setAutomation`
and `setTwitchExtensionEnabled`, and the activity messages `getActivity`,
`getActivitySessions` and `clearActivity`. The provider toggle takes
`provider` (`nopixel`, `fortnite` or `alienware`) and a boolean `enabled`. Its result is
`{ enabled }`. Live updates come from polling `getSnapshot`, including provider
summaries in `state.twitchExtensions`.

The activity messages read the [activity history](#activity-history):

| Message | Answer |
| --- | --- |
| `{ "type": "getActivity", "category": "activity", "platform"?, "limit"?, "cursor"? }` | `{ events, nextCursor? }`, newest first, at most 100 per page (80 by default). Pass `nextCursor` back as `cursor` for the next page. `category: "diagnostic"` returns an empty activity page. Use `exportDiagnostics` for recent diagnostics. |
| `{ "type": "getActivitySessions", "platform": "twitch" }` | `{ sessions }`: the platform's farming sessions with their point tallies and reward counts, newest first. |
| `{ "type": "clearActivity", "platform"? }` | `null`, once the account's history and its sessions are emptied. |

A settings message is applied by the running loop and saved to the config file
(`--config`, `config.json` by default) at once. A setting each account has for itself is saved for the
account in the path. A shared one applies to every account, whichever path it was sent to. Only the
values that change are rewritten, through a temporary file and a rename, so the file keeps its key
order, `transport`, `authDir` and [comments](#config). A change the CLI config cannot
hold is refused and nothing is written: an extension-only setting (such as
`muteFarmingTabs`), a value the CLI pins (`pauseOnManualWatch`,
`autoStartDropFarming`), or a value `validate-config` would reject or correct (a
wrong type, an out-of-range number, an unknown choice, a watchlist over the
limit), or a setting of the other platform's account. `run` never writes the config file. Change settings through the API
while `serve` runs, or edit the file while it is stopped: a hand edit is read
the next time the loop loads its settings, but nothing that follows a settings
change (switching a platform on or off, the poll interval) runs for it until a
restart.

Errors are JSON, `{ "error": { "code", "message" } }`. A refused settings change
also carries `paths`, the dotted settings paths it is about (for example
`"platform.twitch.watchlistChannels"`):

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_json`, `invalid_message` | Unparseable body, no string `type`, a missing/unknown `platform`, a settings message without its fields (`settingsPatch` object, boolean `enabled`, string `channel`), or a `getActivity` with no `category`, a wrong field type, or a `cursor` this server did not issue. |
| 400 | `settings_unrepresentable` | The change sets something the CLI config cannot hold, or changes a value the CLI pins. Nothing is written. |
| 400 | `settings_invalid` | The change has a value the CLI settings rules reject. Nothing is written. |
| 401 | `unauthorized` | A token is configured and the request lacks `Authorization: Bearer <token>`. |
| 403 | `forbidden_client`, `forbidden_host`, `forbidden_origin` | See the security model below. |
| 404 / 405 | `not_found`, `method_not_allowed` | Unknown endpoint or method. |
| 409 | `settings_read_only` | A settings message to a host started without a settings store that saves (not `lurkloot serve`). |
| 413 | `payload_too_large` | Body over 64 KiB. |
| 415 | `unsupported_media_type` | A POST that is not `application/json`. |
| 422 | `unsupported_message` | A message type the CLI host does not support, including the extension-only ones (`getTabId`, `playbackTelemetry`, `getPlaybackControl`, `exportCliCredentials`, `resumeAfterManualClose`, `resetExtension`). |
| 500 | `internal_error` | The controller failed; the details go to the log only. |
| 500 | `settings_not_saved` | The edited config would not load back as the new settings; nothing was written. Details in the log. |
| 503 | `settings_not_saved` | Something else kept writing the config file; nothing was written. Retry. |
| 503 | `settings_unavailable` | The config file cannot be read or parsed (fix it, then retry); nothing was written. Details in the log. |

### Security model

- **Loopback by default.** `serve` binds `127.0.0.1`. Any other `--host`
  (`0.0.0.0`, a LAN address) refuses to start unless an access token is set in
  `LURKLOOT_SERVE_TOKEN` (at least 16 characters), or
  [trusted networks](#trusted-networks) are, or the
  [check is off](#no-access-check). The token is read from the
  environment only, never from a flag (it would show in `ps`) or the config
  file. For a remote Docker host, terminate HTTPS in front of it.
- **Bearer token.** With a token set, every request, loopback included, needs
  `Authorization: Bearer <token>`, except from a trusted network or with
  the check off. It is compared in constant time.
- **DNS rebinding.** On a loopback bind, a request whose `Host` header is not
  `localhost`, `127.x.x.x` or `[::1]` is refused.
- **Cross-site requests.** There are no CORS headers, so a browser lets no other
  site read a response. A request with an `Origin` other than the server's own
  is refused, and a POST must be `application/json`, which a cross-site page
  cannot send without a CORS preflight.
- **No secrets out.** No response or log line carries a token, cookie or
  credential value; the session view is built from named safe fields only.
  The pasted Twitch address and a Twitch device code are never returned or
  logged, and the request log records the path without its query string. The
  Kick link and code go back to the caller, who must open them. They are never
  logged, because anyone holding both can collect the session once it is approved.
  `packages/cli/tests/serveAuth.test.ts` checks every sign-in response and log line
  for planted tokens.
- **The app's files are public, the API is not.** With the app bundled, every
  path outside `/v1` is a static file of the app, served with no token so the
  page can load and ask for it, but with the same Host check. The files are
  read from the bundle's directory only: dot segments, encoded separators and
  NUL are refused, and directories are never listed. The page is sent with a
  content-security policy that keeps it to its own origin, and it cannot be
  framed.
- **Sign-in needs the same access as everything else.** On a non-loopback bind
  only a holder of `LURKLOOT_SERVE_TOKEN` or a device on a trusted network can
  start a sign-in or log out, unless the check is off, and the token must travel
  over HTTPS.

```bash
# local
lurkloot serve
curl -s http://127.0.0.1:8420/v1/accounts
curl -s -H 'content-type: application/json' -d '{"type":"getSnapshot"}' \
  http://127.0.0.1:8420/v1/accounts/twitch/messages
# stop farming Kick; saved to config.json
curl -s -H 'content-type: application/json' \
  -d '{"type":"setPlatformEnabled","platform":"kick","enabled":false}' \
  http://127.0.0.1:8420/v1/accounts/kick/messages

# reachable from other machines: a token is required
LURKLOOT_SERVE_TOKEN="$(openssl rand -hex 32)" lurkloot serve --host 0.0.0.0
```

### Trusted networks

`LURKLOOT_SERVE_TRUSTED_NETWORKS` lists the addresses and ranges that need no
token, separated by commas or spaces:

```bash
LURKLOOT_SERVE_TRUSTED_NETWORKS="192.168.1.0/24" lurkloot serve --host 0.0.0.0
```

Any device in those ranges can do everything the app can: change settings, sign
in and log out, and read your Twitch reward codes, which whoever has them can
redeem. This example is plain HTTP, so anyone who can watch the network can read
a code shown to another machine: put an HTTPS proxy in front of it to read codes
from there. Anyone else needs the token, or is refused with a 403 if none is
set. This machine keeps access when there is no token; when there is one, add
`127.0.0.1` to skip it here too. `serve` refuses to start on an entry it cannot
read, and on a `/0` range.

A request from a trusted address still needs the token when:

- **It names the server by a host name**, such as `http://nas.local:8420`. Open
  it by IP address. Without a token, a web page on a name that resolves to your
  server could otherwise control it (DNS rebinding).
- **It comes through a proxy**, seen by a `Forwarded`, `X-Forwarded-*`, `Via`,
  `X-Real-IP`, `CF-Connecting-IP` or `True-Client-IP` header. `serve` sees the proxy's address,
  not the client's, and never believes the header. A proxy that sends none of
  them looks like a device of its own, so keep its address out of the list, and
  set a token if it runs on this machine.

With Docker, set the variable in `.env` beside the token and publish the port
beyond this machine (`"8420:8420"` under `ports:`). The range must match the
address the container sees. Docker Engine on Linux normally passes a LAN
device's own IPv4 address through. Docker Desktop, rootless Docker and IPv6 can
show every device as Docker's gateway (such as `172.18.0.1`). Trusting that
address trusts everyone who can reach the port. `--log debug` logs the
address of each client refused access without a token.

### No access check

`LURKLOOT_SERVE_INSECURE=1` turns the check off: `serve` binds any address with no
token, and lets in everyone who can reach it, by host name and through a proxy
too. It wins over `LURKLOOT_SERVE_TOKEN` and `LURKLOOT_SERVE_TRUSTED_NETWORKS`,
and `serve` logs a warning when it starts. Whoever is let in can change settings,
sign in and log out, and read your Twitch reward codes.

```bash
LURKLOOT_SERVE_INSECURE=1 lurkloot serve --host 0.0.0.0
```

Prefer trusted networks when an IP address will do. With the check off, a web page
you visit can also reach the app through DNS rebinding, even if the port is closed
to the internet. Use it only where something else controls access, such as a proxy
with its own sign-in. Requests from another site's pages (`Origin`) are still
refused, and so are foreign `Host` names on the default loopback bind.

With Docker Compose, add it to `.env` beside the token and publish the port beyond
this machine, as for trusted networks.

### Running under a launcher

Two `serve` options exist for a parent process that starts `serve` as its child,
such as the desktop app. Both are off by default, and `run` has neither.

- **`--ready-json`** prints one line on stdout once the control plane listens:

  ```json
  {"event":"ready","url":"http://127.0.0.1:49152/"}
  ```

  `url` is the address that reaches the server from this machine. With
  `--port 0` it carries the port the OS picked; on a wildcard bind it names
  `127.0.0.1`. It never carries the token. The human log line is still written.
  Lurkloot's own logger writes to stderr, but do not rely on stdout holding
  only the ready line. Read stdout line by line
  and take the first line that parses as JSON with `"event":"ready"`; do not
  assume it is the first or only line. With `--exit-with-stdin`, `serve` skips
  the ready line if it observes EOF before announcing readiness. Pipe EOF can
  arrive after the ready line. A subsequent exit with code 0 is normal.
- **`--exit-with-stdin`** shuts down when stdin ends, closes or fails, the same
  way as SIGINT/SIGTERM. The server closes, any startup reconciliation and
  pending state writes finish, and the process exits with code 0. A launcher
  stops `serve` by closing the pipe, including on Windows. If the launcher
  crashes, the OS closes the pipe. `serve` reads and discards anything written
  to stdin. Give the launcher a pipe for this option. With stdin redirected
  from a file or the null device (such as `/dev/null` under `docker run` without
  `-i`), `serve` exits before binding or printing a ready line.

With either option, output is best effort: a launcher may stop reading stdout
and stderr before it closes stdin, and the lines `serve` then cannot write are
dropped instead of stopping it, so the shutdown still runs to the end.

A launcher that updates Lurkloot itself sets `LURKLOOT_UPDATE_CHECK=0`, as the
desktop and Android apps do, so that `serve` neither
[checks for a newer version](#checking-for-a-newer-version) nor shows its notice.

To keep other programs on the machine out of the API, the launcher sets a fresh
`LURKLOOT_SERVE_TOKEN` for each launch. A token applies to a loopback bind too
(see [Security model](#security-model)).

```bash
LURKLOOT_SERVE_TOKEN="$(openssl rand -hex 32)" \
  lurkloot serve --port 0 --ready-json --exit-with-stdin
```

## Farming several accounts

One `run` or `serve` process farms all enabled accounts. Repeat the sign-in command as a
different user to add one. In Docker, reuse the same volume and container. Use
`lurkloot auth status` to find IDs for `--account` and the `accounts` section of the config.
Twitch and Kick can see accounts sharing a connection and may take action against them.
See the [multi-account guide](https://lurkloot.jamezrin.com/guide/accounts/multiple-accounts).

## Notification channels

The CLI has no desktop notifications, but it can send the alerts that
`notifyRewardEarned`, `notifyNoDropsLeft`, `notifyChannelPointGoals` and `notifyProblems` turn on (reward earned
or claimed, Kick challenge rewards, a reward code about to
expire, no drops left, a channel points goal reached, an account that needs to sign in
again, farming that keeps failing) to Discord, ntfy, Telegram and a JSON webhook.
`notifyRewardEarnedFavouritesOnly` (off by default) limits the `notifyRewardEarned` alerts to
games in the account's `favouriteCategories`, which leaves out Kick challenge rewards: they have
no game.
Anyone who can read them there can see the account username when it is known. Each
channel is off while its settings are empty. Set them in `config.json`, in the app,
or with environment variables:

| `settings.notifications` | Variable | Value |
| --- | --- | --- |
| `discord.webhookUrl` | `LURKLOOT_DISCORD_WEBHOOK_URL` | `https://discord.com/api/webhooks/<id>/<token>`, also on `discordapp.com`, `canary.` and `ptb.`, with an optional `thread_id`. |
| `ntfy.topicUrl` | `LURKLOOT_NTFY_TOPIC_URL` | `https://ntfy.sh/<topic>`, or the same on any `http` or `https` server. |
| `ntfy.accessToken` | `LURKLOOT_NTFY_ACCESS_TOKEN` | An access token (`tk_…`), for a topic that needs one. |
| `telegram.botToken` | `LURKLOOT_TELEGRAM_BOT_TOKEN` | The bot's token from @BotFather. |
| `telegram.chatId` | `LURKLOOT_TELEGRAM_CHAT_ID` | The chat's numeric ID, or the `@name` of a public channel or group. |
| `webhook.url` | `LURKLOOT_WEBHOOK_URL` | Any `http` or `https` address, without a user name, password or fragment. |

A variable takes precedence over `config.json`, is never written to it, and makes
the field read-only in the app (compose.yaml passes them through from `.env`). The
[user guide](https://lurkloot.jamezrin.com/guide/settings/notifications) explains
how to set each channel up, and documents the webhook's JSON body.

- A value that is not valid stops the CLI with a message naming the setting or the
  variable, never the value. A channel that is only partly set up, such as a bot
  token without a chat ID, logs a warning at startup and in `validate-config`.
- The addresses and tokens are credentials: `config export` leaves them out,
  `config import` keeps the local ones, `validate-config` masks them, and
  diagnostic exports redact them. `serve` never sends one back; its snapshot names
  the ones that are set (`storedNotificationSecrets`).
- An ntfy access token only goes to the server it was saved for. `serve` removes it
  when a change through the control plane moves `topicUrl` to another scheme, host
  or port and does not set a token itself. For the same reason both variables go
  together: `LURKLOOT_NTFY_ACCESS_TOKEN` alone is an error, and with
  `LURKLOOT_NTFY_TOPIC_URL` alone a token in `config.json` is not used.
- Redirects are never followed, on any channel: enter the final address.
- An older version refuses a config with a channel it does not know, even an empty
  one. Before you go back to one, remove the `ntfy`, `telegram` and `webhook` blocks.
- `serve` answers `{ "type": "testNotificationChannel", "channel": "discord" }` (or
  `ntfy`, `telegram`, `webhook`; the app's **Send test**) with `{ ok: true }` or
  `{ ok: false, reason }`, plus the `status` the service answered with and, when the
  answer says it, the `problem` to fix: `access`, `destination` or `redirect`. It
  never returns the service's answer itself. The list of accounts names the fields
  the environment sets, per channel (`notificationChannels.<id>.environmentFields`),
  never a value.
- Delivery limits apply per account and channel. Each can send 30 messages per 10
  minutes, with a queue of 10, the same alert at most once per 10 minutes, and an 8 s
  timeout. A 429 asking for 5 s or less is retried once after that wait; any other
  429 pauses the channel for the time it asks for, at least 60 s and at most an
  hour. A network failure, a 5xx, a redirect, or an answer that may pass by itself
  (such as Discord's 403, or a 404 from a webhook) is retried once, then pauses the
  channel for 60 s, doubling up to an hour while it keeps failing, and sending
  resumes on its own afterwards. A setup the service refuses (a deleted Discord
  webhook, a wrong token, an unknown Telegram chat) is not used again until it
  changes or a test succeeds. The log says when alerts are dropped.

## Event logging

The farming engine reports typed activity and diagnostic batches directly to
the CLI. The CLI preserves their causal order, formats activity records into
human-readable lines, and passes diagnostic messages through unchanged. Lines
go to stderr and are filtered only by `--log`; each account's `state.json` and
`state.changes.json` in its folder contain scheduler state. A line from an account's engine
names the account in its bracket, as `[twitch-2]` or `[twitch-2/run]`. The first healthy check that
identifies a user logs the account ID and username once per user during the run.
Alert lines also include the username when known. Use Docker
logs, systemd/journald, Loki, or another external collector when long-term
retention is needed. Loading and saving an old
state file also removes any legacy embedded `events` field.

### Activity history

`run` and `serve` also keep the activity the extension's Activity view shows
(claims, farming starts and stops, interruptions, obtained rewards and each
farming session's point and reward totals) for each account, in `activity.json` in
the account's folder, `<state file>.accounts/<id>/` (with SQLite, a document in the
database). A new account starts from a copy of the previous version's
`state.json.activity.json`, which stays where it is. History keeps up to 2,000
events from the last 30 days and up to 200 session summaries per platform,
including open sessions and ones that ended in the last 30 days.
The app localizes the structured records. Activity snapshots contain structured
timeline events and session summaries. They keep interruption details up to
1,024 characters and redact credential-shaped text. HTTPS activity links retain
publisher query parameters and anchors, with embedded credentials removed.

The CLI saves activity atomically and combines batches into at most one
scheduled write every 30 seconds. On shutdown the CLI awaits controller and
Twitch Extensions lane teardown, then gives in-flight farming jobs and background
work up to five seconds to finish. SIGINT, SIGTERM and stdin EOF with
`serve --exit-with-stdin` all settle state writes, dispose the transport and
flush both histories. The app's Clear activity action saves the empty history
before returning success.

The CLI reads activity snapshots up to 4 MiB. If an activity file is unreadable
or exceeds the limit, it logs a warning and starts with an empty history.
If the file declares an unsupported version, the CLI leaves it on disk,
keeps new activity in memory for that run, and rejects requests to clear it.

Subscription requirements are reported separately from watch progress. The CLI
never tries to satisfy them by opening or farming a stream, and it reports
partial subscription progress as unavailable when Twitch does not provide an
authoritative count rather than inventing `0/N`. During the normal loop, a
waiting requirement is logged only when it first appears; once Twitch confirms
the reward, the next poll detects and claims it, with the existing reward-claimed
engine event providing the notification. Run `pnpm cli run --once` whenever an
immediate non-interactive refresh is needed.

## Diagnostics export

After reproducing a problem with `run` or `serve`, export from the same working
directory or pass absolute paths. Use the same `--config` and, if set,
`--state` as the farming process. The paths below are examples:

```sh
lurkloot diagnostics export --config /path/to/config.json --state /path/to/state.json --out diagnostics.log
# Save the Compose service's report on the host:
docker compose exec -T lurkloot node /app/dist/index.mjs diagnostics export --config /data/config.json > diagnostics.log
```

Append the matching `--state` path to the command before `>` if the container
uses a custom state file. For Docker without Compose, replace
`docker compose exec -T lurkloot` with `docker exec <container>`.

Attach the resulting text file under **Additional context** in your bug report.
Omit `--out` (or pass `--out -`) for stdout. A file specified with `--out` must be new.

The command writes one report per account, each after a line `Account: <id>`. Pass
`--account <id>` for one account; an unknown id exits with code 1 and lists the ids. An
account that is the same user as an earlier one says `(repeats <id>)` after its id. With
`--out`, one file holds all the reports. With no accounts it prints a "No accounts" note.

The command works while farming or after shutdown. It reads the local config,
each account's last saved scheduler state, and up to 500 recent engine diagnostics from
its saved sidecar (`<state file>.accounts/<id>/diagnostics.json`, or the SQLite
document). For an account that has not run yet, it reads the previous version's
files instead. The report identifies its source and includes the sidecar's last
write time when available. The loop keeps diagnostics across restarts regardless
of `--log`. It writes a private atomic snapshot per account at most once every five seconds
during farming. It publishes pending rows when the interval ends, even if
no new diagnostics arrive. Clean shutdown flushes any remaining rows.
Missing, unreadable or oversized history yields a report with no events.
Both history sidecars share a 4 MiB read limit. A disk write
failure leaves the in-memory history available to `serve` and is retried.
Run one farming process per state file.

The report includes Lurkloot and runtime versions, selected farming settings,
auth health codes, session status and recent English diagnostic lines for both
platforms. Credential values are used only to redact text. Raw settings,
platform user IDs, headers, credential fields and diagnostic metadata are excluded.
Usernames and platform user IDs of every account are replaced by the account ids (whole
words, any case).

Check the report before you share it. The redaction has limits:

- A name that is percent-encoded, as in a URL, is not removed.
- A name that nothing stores any more is not removed: a former user of an account, or an
  account that an `SA_*` variable signed in and that is no longer healthy.
- If `credentials.json` cannot be read, a warning says that names may remain, and that the
  report may include an account that was removed.

For a live export of one account, post
`{"type":"exportDiagnostics","platform":"twitch"}` (or `"kick"`) to
`/v1/accounts/<id>/messages` on `serve` using its usual authentication. It has the same
redaction, so check it too. The response's
`result.report` is the attachable text and `result.events` contains the redacted
diagnostic rows for that platform plus unscoped diagnostics.

## Docker

No browser means a slim Node image:

```bash
# build from the repo root
docker build -f packages/cli/Dockerfile -t lurkloot-cli .

# Or use the published image. The first command creates a documented config.json.
# Authenticate Twitch and/or Kick before starting the farming loop.
docker run --rm -it -v "$PWD/data:/data" \
  ghcr.io/jamezrin/lurkloot-cli:latest auth twitch browser-login
docker run --rm -it -v "$PWD/data:/data" \
  ghcr.io/jamezrin/lurkloot-cli:latest auth kick device-login

# Leave the farming loop running in the background.
docker run -d --name lurkloot --restart unless-stopped \
  -v "$PWD/data:/data" ghcr.io/jamezrin/lurkloot-cli:latest

# Or run serve with the app from compose.yaml: see "The app" above.

# The same flow with an image built locally:
docker run --rm -v "$PWD/data:/data" lurkloot-cli
# one-off discovery
docker run --rm -v "$PWD/data:/data" lurkloot-cli discover --config /data/config.json
```

Published tags: `latest` and `main` are the newest release, `vX` and `vX.Y` are
the newest in that line, `vX.Y.Z` is one release, `latest-rc` and `vX.Y.Z-rc`
are release candidates, and `develop` is built from every push to the `develop`
branch.

Authenticate first — `auth twitch browser-login` (paste the address from any
browser) and `auth twitch device-login` / `auth kick device-login` all work
inside the container, or run them on any host and mount the resulting
`auth/` dir in. An updated extension export can also supply Twitch and Kick
credentials through `auth import`; Kick alone can use `SA_KICK_SESSION_TOKEN`.
Mount the folder that holds `credentials.json`, not the file itself: every write
replaces the file, which a single-file mount cannot survive.
