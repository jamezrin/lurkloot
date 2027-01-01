# Architecture

Lurkloot is a WXT browser extension that farms Twitch and Kick drops through normal logged-in browser sessions. Tabless watching is the default (`tablessMode: true`): Twitch requests HLS media-segment headers, with the older minute-watched beacons still selectable, and Kick uses a viewer connection, with no stream video. After repeated unhealthy heartbeats, a browser host falls back to a visible muted tab, and that tab plays the stream, so platform ads can run there. The CLI cannot open tabs, so it always watches tabless and retries failed heartbeats in place. The extension does not ask for a password or bypass platform page detection. Session cookies leave the browser only through Settings → Export credentials, a user-confirmed action that writes a local file for the CLI.

## Repository Layout

The repository is a pnpm workspace whose root `package.json` is a pure orchestrator (delegating `dev`/`build`/`test`/`typecheck`/`verify` scripts to packages via `pnpm --filter`). All code lives under `packages/`:

- `packages/extension` — the WXT extension shell (`entrypoints/`, browser-specific `src/`, `wxt.config.ts`, `public/`, `tests/`). Builds to `packages/extension/.output/{chrome-mv3,firefox-mv2}`.
- `packages/core` — the browser-free farming engine (`@lurkloot/core`): scheduler, background controller, platform adapters/parsers, tab/watch abstractions, tabless watch logic, and Twitch integrity helpers. It is consumed by both the extension and CLI.
- `packages/cli` — the headless Node/Docker runtime (`@lurkloot/cli`) with auth, config, storage, and HTTP/impersonation transports around `@lurkloot/core`. `build` bundles `dist/index.mjs` (ESM, `impit` and `ws` left in `node_modules`), copies CycleTLS's Go binary to `dist/cycletls/` and the app UI to `dist/app`; `build:executable` builds the standalone executable (see "Standalone CLI executable" below).
- `packages/locales` — the localized message catalogs and async catalog loader (`@lurkloot/locales`), used by extension code and shared UI.
- `packages/ui` — the shared React popup UI (`@lurkloot/ui`), consumed by the extension, the site and the app UI.
- `packages/app-ui` — the full-window app UI for `lurkloot serve` (`@lurkloot/app-ui`): the shared `@lurkloot/ui` views in a window frame, over an HTTP `PopupAdapter`. Builds a static bundle to `packages/app-ui/dist`.
- `packages/desktop` — the desktop app (`@lurkloot/desktop`, #1024): a Tauri 2 shell in `src-tauri/` that runs the bundled standalone `lurkloot serve` and shows its app UI. Packaging only (see "Desktop app" below).
- `packages/shared` — framework-agnostic models, messages, settings, i18n, and logging (`@lurkloot/shared`).
  The platform list is declared once, as `PLATFORMS` in `@lurkloot/shared/models`, and the
  `Platform` type is derived from it. Code that iterates or validates platforms uses `PLATFORMS`
  rather than a `["twitch", "kick"]` literal; `packages/extension/tests/platformList.test.ts`
  fails on a copy of the list or of the `"twitch" | "kick"` union in any package's `src/`.
- `packages/site` — the Astro marketing/landing page, which imports the real popup UI for its demo.

Package-qualified paths below are written as `packages/<package>/...` when ownership matters. Bare extension paths such as `entrypoints/...` are relative to `packages/extension/`.

## Runtime Components

- `entrypoints/background.ts` registers extension lifecycle hooks, alarms, tab-removal handling, runtime message handling, and browser-specific adapters around `@lurkloot/core`.
- `packages/core/src/background/controller.ts` assembles the controller from its owner modules in the same directory, which coordinate settings/state persistence, scheduler ticks, popup messages, notifications, manual reward claims, and playback-control authorization.
- `packages/core/src/core/scheduler.ts` owns platform-independent campaign selection, Watchlist fallback selection, auto-claiming, retry/backoff, session state, manual-watch pauses, and watch-mode lifecycle decisions.
- `packages/core/src/platforms/adapter.ts` defines the `PlatformAdapter` contract. `packages/core/src/platforms/twitch/index.ts` and `packages/core/src/platforms/kick/index.ts` implement platform-specific discovery, progress, candidate, validation, claim, and tab preparation behavior. A claim refusal that sets `reward.claimGuidance` (Kick's account-link prompt) has been explained by the adapter, so the shared claim loop does not warn about it again on each tick (#779).
- Dependencies between the engine and the platforms go one way (#1235). The engine (`core/`, `background/`, `compatibility/` and `notifications/` in `packages/core/src`) reaches a platform only through `platforms/adapter.ts` and, for reading a channel from a page URL where no adapter exists, `platforms/channelUrl.ts`. It never imports from `platforms/twitch/` or `platforms/kick/`, not even a type: a contract the engine needs, such as `ChannelPointsPushController` (`core/channelPointsPush.ts`) or `ChatPresenceClient`, is declared in `core/` and implemented by the platform. Platforms import contracts and mechanics from `core/`, never from `background/`, and never from each other. Scheduling, state commits and recovery stay with the engine. `extensions/`, the Twitch Extension provider host, is Twitch code and may use `platforms/twitch/`. `tests/platformBoundary.test.ts` guards this.
- Browser tabs are an extension-only capability (#598). `packages/core/src/core/tabRegistry.ts` (`@lurkloot/core/tabRegistry`) is the engine's side: the tab state and the rules for it (the managed-tab breaker, page-context snapshots and the recovery threshold, integrity captures and waits), with no browser code. `packages/extension/src/core/browserTabs.ts` holds the mechanics (watch tabs, playback priming, ad focus, page-context tabs and in-page fetches, the twitch.tv boot that mints an integrity token) against an injected `BrowserTabApi`, `packages/extension/src/core/tabPorts.ts` (`createExtensionTabPorts`) builds the controller's `tabs` ports from them and the user's tab settings, and `packages/extension/src/core/tabs.ts` binds the rest to the live WXT/browser APIs. `coreBoundary.test.ts` keeps tab mechanics out of core. Tab state (page contexts, the managed-tab breaker, playback priming, ad focus, integrity captures and waiters) lives in a `TabRegistry`, one per controller, never at module level. The extension creates it, binds its tab functions to it with `createBrowserTabs`, and passes it to the controller as `tabRegistry`; a host without tabs gets an empty one from the controller. `tests/tabRegistry.test.ts` checks that two controllers share no tab state (#598). Every tab the engine closes goes through `closeTab` in `browserTabs.ts`, which records a closure origin (`extension-cleanup`, `extension-recovery` or `host-restart`) in the registry before the browser call; `browserTabs.test.ts` fails if any other extension source calls `tabs.remove`. A close can fail while the tab stays open ("Tabs cannot be edited right now"), so code that forgets a managed tab or replaces it goes through `closeOwnedTab`, which tells closed, gone and still-open apart. A still-open tab stays owned, and nothing opens a replacement beside it (#794). New platform behavior reaches these mechanics as an injected function wired per platform in `background.ts`, such as a `PageDocumentInspector`, rather than as a platform or origin branch inside `browserTabs.ts`, `tabPorts.ts` or `tabs.ts`. The Kick bearer in `pageFetchJson` and the twitch.tv integrity boot are older exceptions. `handleTabRemoved` takes that origin, defaulting to `user`, and only a `user` close of the managed watch tab creates a manual-close pause. The tick closes its tab with no lock held, so the removal event can land before it commits. The record outlives the removal event (bounded, since browsers do not reuse tab ids), so a playback report still in flight from a tab the engine closed is dropped as a late result instead of reading as the user watching. The host forwards tab events through `TabEventsPort` (`handleTabRemoved`, `handleTabUpdated`).
- `packages/core/src/platforms/twitch/transport.ts` and `packages/core/src/platforms/kick/transport.ts` (`@lurkloot/core/twitch/transport`, `@lurkloot/core/kick/transport`) hold the cookie-backed background fetchers for Twitch GQL and Kick's API, with no tab state. Each owns its platform's request rules: the GQL headers and error envelope; the Kick Bearer paths and the WAF and challenge errors. `packages/core/src/core/transport.ts` keeps only the cookie port they share. The Twitch fetcher takes an injected request identity (integrity token and client session id, `core/twitchIntegrity.ts`), so the extension replays the page-captured token and tabless hosts send none. The CLI imports only these modules and no tab code; `packages/cli/tests/tabBoundary.test.ts` guards that (#598).
- `entrypoints/twitch.content.ts` and `entrypoints/kick.content.ts` start shared playback telemetry/control on platform pages. Only added or removed subtrees containing a video or ad marker schedule a DOM-driven report (#1377). Media events, explicit requests, visibility and focus events, and the five-second fallback still work independently. Under the platform lock, `manualWatch.ts` compares reports with the last persisted record for that tab. Inactive reports only end an existing watch or clean up stale records. Idle tabs never replace one another in storage. Unchanged active manual watches refresh after 10 seconds (half the expiry window), and managed playback refreshes after 30 seconds when only the live clock or duration advances. Playback and manual-watch transitions commit immediately. Ad focus and own-viewing tracking still receive each applicable report. `playbackTelemetryEvents.test.ts` and `backgroundController/manualWatch.test.ts` cover these bounds.
- `entrypoints/popup/` adapts WXT/browser APIs to the shared React popup UI in `packages/ui`, which talks only to the background controller through runtime messages. `entrypoints/app/` is the app tab: the same UI in the window frame, in an extension page of its own (see "Window frame and the app UI").

The CLI selects its runtime backend once at startup. `packages/cli/src/runtimeStorage.ts`
owns the factory registry and derives the valid `storage` config values from it. A backend
provides separate `DocumentStore` instances for scheduler state, activity,
diagnostics, UI preferences, the accounts Pause all paused, the last update check and Twitch Extension
cooldowns, and a close operation. A shared
`schedulerStore` wraps the state document and normalizes it with `mergeSchedulerState`. The
loop accepts a backend name or one complete injected store. A missing
document reads as undefined. Other failures reach the owner, which handles validation, versioning,
retention and retries. The loop drains writes and closes the host and histories before closing
the backend. The diagnostics export command uses the same backend through a read-only view.
SQLite opens an existing database read-only and treats a missing one as empty without
creating a file. Busy and locked statements retry with bounded asynchronous delays. A new local backend implements
this contract, registers its factory and runs the contract suite in `runtimeStorage.test.ts`.

`jsonStorage.ts` preserves the default JSON paths and state cache. `sqliteStorage.ts` opens
one owner-private database at `<state path>.sqlite` and replaces each named JSON document and
its timestamp in a single statement. SQLite schema version 1 is recorded in `PRAGMA user_version`.
Both the runtime and read-only export reject newer schemas. The two stores remain independent
when switching. Run only one writer per state path and preferences file. Multiple clients can
share one server, but separate processes can overwrite each other's read-modify-write updates.
The editable farming settings and private credential store have separate owners.

A backend also keeps separate documents for each account, returned by `account(id)`: `state`,
`activity`, `diagnostics`, `lane` (Twitch Extension cooldowns) and `seeded`. JSON stores them at
`<state path>.accounts/<id>/<document>.json`, SQLite as rows named `account/<id>/<document>`, still
schema version 1. `openStorage` checks the id before it becomes part of a path or a name, and
`removeAccount(id)` deletes only that account's documents. The documents above it, which hold both
platforms, are called the old ones here.

`seedAccount` (`packages/cli/src/accountSeed.ts`) prepares an account's documents once. The accounts
`twitch` and `kick` get a copy of the old documents, reduced to their platform. Rows without a
platform go to both, and the extension cooldowns to `twitch`. A later account such as `twitch-2`,
and an id that was removed before, start empty. The `seeded` document, `{ version, at, removedAt }`,
is written last for every account. While it is missing the copy is repeated, and once it exists
nothing is copied again; a damaged one, a wrong shape included, only says that the copy finished,
and is written anew. The copies are on the disk before it (`AccountDocuments.flush`): JSON syncs
each file and, where the platform can, the folders, and SQLite's commits are durable by default.
The JSON backend syncs the contents of every later save too (see below).

`removedAt` in the marker is the removal of the id that was known when its documents were begun, and
`documentOwner` compares it with the one the registry has now. Only when they are the same are the
documents the current account's. Times would not tell, because a copy can begin before a removal and
write its marker after it. When the registry's time is not a time, the documents are neither deleted
nor put in a diagnostics export.

An old document that is damaged, too large or from a newer version is left out with a warning that
names the file and the cause, never its text, because a retry would not help. So is an old history
or the cooldowns that cannot be read for a reason that lasts, such as permissions. A failed write, a
failure that may pass, and any failure to read the old state reject and leave the marker missing.
The old state goes through `readOldState` (`packages/cli/src/oldState.ts`), which `diagnostics
export` uses too: it checks the shapes a tick and a snapshot rely on, gives damaged parts their
defaults and names them. Its table has every `SchedulerState` key, so a new field needs a check
before it compiles.

The old documents are only read, so the previous version still finds its history.
`@lurkloot/shared/platformState` splits a scheduler state by platform (`pickPlatformState`) and
joins the parts again (`mergePlatformStates`). Its table names every `SchedulerState` key, so a new
field must be classified before it compiles. The supervisor seeds an account before it creates its
engine, so `run` and `serve` farm from the accounts' own documents only. `diagnostics export` reads
each account's documents, and the old ones only for an account that was never seeded, and for the
names to take out. `runtimeStorage.test.ts`, `accountSeed.test.ts` and the extension's
`platformState.test.ts` guard this.

State and normalized settings are loaded and saved through `packages/extension/src/core/storage.ts` in the extension and through the runtime and settings stores in the CLI. The extension's `storage.ts` keeps a write-through in-memory copy of both documents, so a tick answers its repeated loads from memory and a save is one write. That is sound because the background is their only reader and writer (`storageCache.test.ts` guards it); a change from anywhere else drops the copy through `storage.onChanged`, and a document whose migration or legacy-event import has not landed stays uncached so the next load retries it. The extension stores the scheduler state in parts, described in [Scheduler state in browser storage](#scheduler-state-in-browser-storage). The CLI stores it as a snapshot and the changes since, described in [Snapshots and changes in the CLI](#snapshots-and-changes-in-the-cli). Its JSON adapter reads each account's `state.json` through `cachedStateDocument`, which keeps the text of the version it last read or wrote, keyed by the file's device, inode, size and modification time. A load stats the file and reads it only when that version changed, so a tick's dozen loads read the file at most once, and a second process or a hand edit on the same `--state` is still read on the next load. Every load parses and normalizes the text as `loadState` does, so callers get their own objects and the same result as a fresh read; a failed save drops the cached text. `packages/cli/tests/stateFileCache.test.ts` guards it. Settings already work this way: `serve`'s config-file store reparses `config.json` only when it changed on disk, and `run` holds them in memory. The scheduler stores independent `WatchSession`, campaign, manual-watch, and managed-tab state for `twitch` and `kick`; diagnostics and activity events are emitted through the reporter outside `SchedulerState`. A short-lived Twitch Client-Integrity bundle is stored separately so claim mutations can replay page-issued Twitch headers while the token is valid.

### Scheduler state in browser storage

A steady farm saves the scheduler state about six times a minute, and most saves change some fifty
bytes of it: an auth check, a heartbeat, a viewer count. The campaigns and the kept finished ones make
the whole state hundreds of kilobytes, and megabytes on a large account. So the extension stores it in
parts, and a save writes only the parts whose value changed.
`packages/extension/src/core/schedulerStateLayout.ts` splits and joins them and touches no storage;
`storage.ts` is its only user.

| `storage.local` key | Holds | Written |
| --- | --- | --- |
| `schedulerState` | The kept document: what is lost for good when it is missing, such as `campaignHistory`, `obtainedRewardTimes`, `removedCampaigns` and `watchStreaks`, and the managed tabs | When one of those changes, a few times a day |
| `schedulerState:live` | What farming writes all the time and restores by itself, such as `sessions` and `authHealth`, the managed tabs again, and `campaignSlots`, each platform's campaigns in order | On nearly every save |
| `schedulerState:campaign:<platform>:<slot>` | One campaign, by id. A repeated id gets a suffix | When that campaign changes |

- **A rollback publishes the version before the split, and it reads only `schedulerState`.** So
  everything that cannot be fetched again is there, always current, and nothing that would mislead it is:
  it finds no sessions and no campaigns, as on a new install, and fetches them. It does find the managed
  tabs, which it closes or reuses. `schedulerStateHome` in `packages/core/src/background/platformState.ts`
  places every `SchedulerState` key. Its map is exhaustive, so a new one fails to compile until it is
  placed.
- **A campaign the account earned from can end while nothing runs**, and an older version cannot see the
  campaign keys to keep it. So the kept document's history also has, last, the campaigns that emptying
  the lists would add to it, as a pause does (`recordCampaignHistory`). An older version takes them out
  again as the platform lists them, and this one leaves them out as it loads. They are as of the
  document's last write, and never push a kept campaign over the cap.
- **A document that holds `campaigns` is a whole state**, as every older version writes. It wins over
  the parts, and the first save splits it, in that same single write.
- **A save is one `storage.local.set`**, so it lands whole or not at all. It holds the keys that differ
  from what storage is known to hold: the cached copy, or a fresh read when there is none. What cannot
  be fetched again is all in one document, so no failure can mix it from two saves.
- **Leftover campaign keys are harmless.** Keys a state no longer uses are removed after the write, best
  effort. One that `campaignSlots` does not name is never read, and the next save removes it. A campaign
  that is named but missing is left out, the rest of the state loads, and the next discovery brings it
  back.
- **A state over 4.5 MB stays whole** (`staysWhole`). The extension has no `unlimitedStorage`, so Chrome
  gives it 10 MB. After a rollback the older version writes a whole state and never removes the campaign
  keys, so both have to fit, or Chrome refuses its every save. Firefox has no such limit.
- **The in-page panel reads `schedulerState:live`** for the managed tabs, on every Twitch and Kick page
  load and on each change, so nothing large may go there. While there is none, it reads
  `schedulerState`, which names them too.

### Snapshots and changes in the CLI

The same small saves reach the CLI, a few a minute for each account, and so do the diagnostics, 500 rows
of which a handful are new. Each used to replace its whole document: on a large account 2.4 MB for about
1 KB that had changed. `snapshotDocument` (`packages/cli/src/snapshotDocument.ts`) stores such a document
as two texts, for both backends: a snapshot, and all that changed since.

| Document | Snapshot | Changes since |
| --- | --- | --- |
| Scheduler state | `state.json`, or the row `account/<id>/state` | `state.changes.json`, or `account/<id>/state-changes` |
| Diagnostics | `diagnostics.json`, or `account/<id>/diagnostics` | `diagnostics.changes.json`, or `account/<id>/diagnostics-changes` |

- **Every save is still on the disk before it resolves**, and replaces one of the two texts in one step.
  So a kill at any moment leaves the save before it or that save, as with one text. The folder is synced
  after a new snapshot, so that after a power cut no change is there without it.
- **The change holds the hash of the snapshot it is for.** Whatever else replaced the snapshot (an older
  version, a restored backup, an edit by hand) wins, and the change is a leftover that is ignored. A
  reader that finds the two do not match reads them again, in case the snapshot was replaced in between.
- **A leftover goes before the next snapshot is written**, which could be the very text it is for, such
  as after a reset. It would apply again.
- **A failed read fails the save**, which then changes neither text: the changes may be all there is of the
  latest saves. Only a text that is damaged or over its size limit is replaced.
- **Saves of one document take turns across all handles in the process** (`exclusive`), since each reads
  the snapshot before it writes.
- **A new snapshot is written** once the changes written since come to its size, when it is an hour old,
  and for the state whenever a field changes that `schedulerStateHome` does not call live. An older version
  reads only the snapshot, so after a rollback it has everything that cannot be fetched again, and
  sessions and campaign progress of up to an hour earlier.
- **`jsonChange` compares as `jsonEquivalent` does**: the order of a record's keys means nothing.

### Scheduler admission

The shared controller reserves one active scheduler tick and at most one pending
follow-up per platform, before loading settings or beginning tick diagnostics.
Overlapping callers share the pending result promise. Twitch and Kick have
independent lanes; extension alarms and CLI intervals request each platform
separately. The CLI also shares result observers so repeated intervals cannot
accumulate reporting continuations behind the same pending tick.

Pending triggers merge by their existing selection semantics: `manual_tick`,
`manual_resume`, and `claim_handoff` force selection and bypass backoff; `startup`
forces selection without bypassing backoff. Other user actions, including
settings and automation toggles, retain their persisted mutations through fresh
settings/state loads. Ordinary alarms, discovery signals and `reward_due` do not
override a higher-priority trigger. Equal-priority triggers retain the first reason, while
diagnostics count every merged reason. Valid discovery signals share an already
pending scheduler follow-up instead of requesting another cycle afterward.

Each executed follow-up reloads current settings/state and selects from the
latest committed discovery revision. Disablement discards obsolete pending work;
shutdown and host reset cancel it and abort active ticks. Reset also closes
admission until cleanup finishes. Discovery signal controller/generation checks
remain in force. Tick start/finish timing covers executed work only; separate
diagnostics report merged or discarded trigger counts. Heartbeat admission and
its fixed cadence remain independent of scheduler admission.

### Discovery work

The shared collector evaluates campaign farmability using the refresh's settings
and one timestamp before listing channels. Completed, expired, excluded,
infeasible and statically disallowed campaigns stay in the inventory with empty
channel observations. Claimable rewards and uncertain channel eligibility retain
their existing behavior. This gate uses the same evaluator as selection.

A refresh looks up the channels of no more campaigns than its choice needs. It
takes them in farming order and runs the real selection
(`selectWatchTargetFromSnapshot`, through the collector's `choose`) over what it
has read so far. It ends once that selection watches a campaign without having
asked for one that was not looked up. There is no second rule about which
campaigns matter: the selection sees channels only through
`selectionAdapterFromDiscoverySnapshot`, which reports each question about a
campaign left out, and the first of them comes back as
`SnapshotSelectionResult.needs`. Without `needs`, no answer depended on a
campaign left out, so a refresh that read them all gives the same result.

- It first looks up the watched campaign and those ranked above it, or only the
  top campaign when nothing is watched. Without a choice it goes on with four
  times as many each time, so a refresh that has to read everything takes few
  rounds.
- The selection is asked only after a campaign with a channel that can start:
  before that, channels whose broadcast is not known still count.
- A campaign left out is `skipped` in the snapshot, whose `complete` is then
  false. It has no channels there, and nothing may read that as "no live
  channel": no diagnostic names it, no search backoff starts from it, and no
  older reading of it is kept.
- When a later selection over the held snapshot needs such a campaign, because
  the ranking or the state changed since, the tick does nothing yet, refreshes
  once more and selects again. If that refresh fails, may not run yet
  (`discoveryRejectionWait`), or the tick's own refresh just failed, it chooses
  among the campaigns that were read, as after any failed refresh.
- Everything is still read for a check the user asks for (`manual_tick`), so the
  diagnostics can name every campaign without a channel, while the Watchlist goes
  before Drops, whose channels are read after the campaigns, and by an adapter
  that checks all channels in one batch (`checkChannels`, Kick).

`discoveryChoice.test.ts` compares the selection after such a refresh with the one
after a full refresh in random accounts, field by field, and
`backgroundController/discoveryChoice.test.ts` covers the ticks around it.

An adapter may offer `prepareCampaignChannels`. The collector calls it before
each of those looks, with the campaigns it is about to look up and what was read
before, and hands the result to `listCandidateChannels`, so campaigns that share
a listing or a channel do not ask for it one by one, or twice in a refresh. It
is only an optimisation. What it could not read is left for each campaign's own
lookup, with that lookup's requests and failure handling, so it rejects only for
an abort. Twitch implements it:

- Each game directory is read once per refresh, 20 to a request
  (`fetchGameDirectories`). A game without a usable answer gets its own request,
  once for all its campaigns, which also renews a rejected integrity token.
- The allow-listed channels of all campaigns are read once per refresh, 100 to a
  request, with one `users(logins:)` operation (`readStreamsAhead`). The answers
  go to the per-stream cache described under "Twitch Integration", where each
  campaign finds them, so the refresh's `cache hits` count them. Nothing else
  uses that query: a channel it leaves out, the known-channel probe and single
  checks use `StreamInfo`.

`GroupedReads`, one on `TwitchDiscoveryState` for each of the two, decides when
they may be sent, so that no refresh pays for both ways again and again:

- A game or channel that was left out (no answer, a field missing, an error about
  it) is asked for on its own for ten minutes.
- A refusal (an error that names no channel, a rate limit, any other 4xx status,
  an answer in another shape) stops that kind of request for ten minutes, doubling
  up to an hour with each further refusal, and warns once until it works again. A
  request lost on the way, a server error or a rejected integrity token does the
  same only from the third in a row.
- `users(logins:)` answers are used only once one of them proved right: a batch of
  `StreamInfo` operations has to say the same about up to 20 of its channels, at
  least one of them live, since with every channel offline a wrong answer looks
  right. That holds for six hours. Without a live channel the campaigns ask as
  before, and it is tried again after ten minutes.

`twitchChannelLookupEquivalence.test.ts` refreshes random accounts with and
without the read-ahead, against a Twitch that also refuses, reorders, omits or
misstates grouped answers, and expects the same channels and the same choice.

General campaigns start with directory candidates. With `preferKnownChannels`
enabled, discovery also considers the platform's Watchlist and live follows.
It filters drop exclusions, deduplicates by login, and fills a per-refresh probe
pool in Watchlist order followed by live follows. The pool is capped at 40
logins on Kick and 100 on Twitch. The full fetched follow list still ranks
observed channels. Campaigns with a channel allow list use that list. Disabling
the preference skips follow lookup and expansion. Watchlist checks remain
available.

A game's directory names its busiest channels only, 25 on Twitch, so a smaller
channel can be live, earning and missing from it on every refresh. The watched
channel therefore stays a candidate of its campaign whether the directory names
it or not. Twitch takes directory entries as live without checking them, and the
session's own copy of the channel looks like one. Taken at its word it would hide
a stream that ended or changed game with no push about it until the no-progress
rotation, about five minutes. So a watched channel the directory does not name
has its stream read once per refresh (`readStreams` in
`collectDiscoverySnapshot`). It needs no request when the known-channel pool has
already asked for it, answered or not, and the pool does not ask for it again.

- **Another game** ends the watch at once, as in any stream check.
- **No stream** ends it at the second refresh in a row (`offlineConfirmed`),
  because the directory agrees. One such answer can be wrong, and for a small
  live channel nothing else would contradict it. The row is counted by the
  session's own `offlineChecks`, so it survives a restart. A lower
  `offlineRetryLimit`, or a `stream-down` push, still ends the watch sooner. A
  Watchlist channel or a live follow keeps `offlineRetryLimit`: it is preferred
  again as soon as it reads live, so leaving it wrongly costs two moves.
- **No answer** changes nothing. The read is best effort, like the pool's: no
  single retry and no page read. A 429 on either ends both for the refresh. The
  session counts as live, also right after a refresh that found no stream, so a
  refusal never adds to the row. It ends the row instead: two wrong answers with
  an outage between them could be hours apart. The no-progress rotation remains.

On a host with browser tabs, a heartbeat that lands during the refresh leaves the
counts as they were (`selectionAlreadyCommitted`), so there a stream that ended
can still reach the tab fallback before the second reading counts.

A campaign with an allow list, or with an answer from the language lookup below,
already checks the watched channel by its own rules. So does Kick, which reads
the current channel on every refresh. `unlistedWatch.test.ts` covers all of this
and drives four hours of refreshes on a small channel.

`preferredStreamLanguages` (empty by default, at most three) ranks a campaign's
channels by language after `preferKnownChannels` and before viewer count. The
one list of languages is `@lurkloot/shared/streamLanguages`. Each adapter maps
it to its platform's codes in its own `streamLanguages.ts` and puts what the
platform said on `ChannelCandidate.language`: undefined means nobody has read
it, `other` means it is known not to be a listed language. An unread language
ranks last in selection and never makes the current watch leave.

The busiest-channel listing can miss every channel in a preferred language, so
an adapter may offer `prepareLanguageLookup`. The collector starts one per
refresh, only with languages set, and asks it about three categories at most (a
Twitch campaign of several games is one request and counts as one):
the farmed campaign's, then those of the highest ranked farmable campaigns.
Campaigns of one category share its answer. `LanguageLookupState`, on each
platform's discovery state, holds every answer for ten minutes, "nobody live"
included, and makes the requests one at a time. A failure pauses all lookups of
the platform for ten minutes, doubling up to an hour, and warns once per
streak. Another list of languages ends the pause. It never fails the refresh. Like the other discovery caches it lives in
memory, so a restarted worker asks again.

- **Twitch** makes one anonymous request per category for all languages: 18 an
  hour at most. The game directory does not say which language a stream has, so
  the same request reads it for the listed channels and the current one. A
  current channel in neither list is no longer taken to be live and gets an
  ordinary stream check. A held answer cannot say that a found channel is still
  live: the farmed campaign's then get a stream check. Another campaign of the
  same game keeps the watched channel as a candidate, so a change of campaign
  does not leave it; other found channels wait for the next answer. While a
  progress reading is flat, the farmed campaign also checks its found channels
  for an alternative, up to eight in one batch request. That is about 5 extra
  requests an hour with progress every minute, 30 with progress every two
  minutes and 40 with every three. Campaigns with an allow list need no lookup: the stream checks they
  already make read the language. Only the batches that rank channels ask for
  it, and only while languages are set (`readStreamLanguages`). The single
  checks after a failed batch use the plain query, so a problem with that field
  costs the preference and not the drop.
- **Kick** filters by one language per request. It goes down the user's order
  and stops at the first language with a usable channel or at the one being
  watched, so nothing is asked while the watch is in the best language: 54
  requests an hour at most. A listing that is not full, or that already has a
  channel in the best language, needs none either. For an allow list the same
  requests tell which allowed channels to check first
  (`allowListLanguageLookup`). They add no channel to it, and an allowed
  channel below the 25 busiest of its language stays unread: a check per
  allowed channel would cost more than the preference is worth. A lookup never opens
  a page-context tab: it goes through the adapter's `balanceFetcher`, which uses
  a Kick page only when one is already open.

A found channel is an ordinary candidate afterwards, with the same checks.
Kick's channel page and its stream lists can name different languages for one
stream. What the list said wins, or two such channels would take the watch from
each other. `ChannelCandidate.pageLanguage` keeps what the page said, and when
that changes, the streamer changed their language: the new one counts and the
held answers go.

Stalls on two channels in preferred languages set the preference aside for that
reward (`languagesForReward` in `noProgressHold.ts`). The count comes from the
entries of the no-progress hold below, so it survives a restart and ends with
the reward. A channel that earned during its watch does not count when it
stalls, and once a channel in the language earns, the earlier stalls in that
language stop counting and keep only their holds: platforms report progress
late. One channel that keeps stalling counts once, since its own hold grows. Earning on a channel in another language does not end it, or the next
channel in the preferred one would take the watch at once and stall too.

A campaign that credited nothing is looked up after the others, and its tried channels go last
whatever their language (#1448). When the user asks to leave a channel (#1456), the lookup searches
every preferred language, without the channel being left, and the answer ranks by language too.
`streamLanguages.test.ts` covers the budgets and drives hours of ticks.

Kick's `checkChannels` batch runs ordinary candidates in directory order and
stops that chain at the first valid match. Known directory candidates receive
their own best-effort observations so selection can rank them. Outside channels
must be live in the campaign's category. Three workers process the batch and
share raw API and page responses by URL within the revision, including across
Drops and idle checks. Missing evidence for a known campaign candidate drops
that observation. An HTTP 429 stops new optional requests for the rest of the
revision. Started checks drain and the ordinary directory path keeps its
required-evidence rules. Every idle Watchlist entry requires an observation
even when it is also probed for a campaign. If the idle check cannot obtain
evidence from the shared response or its usual lookup, the refresh fails.
A Kick channel that does not exist is an answer, not missing evidence: when both
the channel API and the channel page return 404, it is observed as offline. The
API's 404 alone is not enough, because Kick sends the same body for a channel
route it does not have.

A Kick account name can also differ from its channel's address: `better_voice`
is at `kick.com/better-voice`, while `liquid_esports` keeps its underscore, and
nothing in the name says which (#1509). So when a name with underscores has no
channel, the adapter asks once more with hyphens, and takes that channel only if
its `user.username` is the name asked for: another account can own the hyphenated
name. Any failure of that extra request leaves the channel offline and never
fails the refresh. `KickChannelAddresses` (`platforms/kick/channelAddress.ts`, on
the shared `KickDiscoveryState`) remembers a confirmed address, so later checks
go straight there; a 404 there forgets it. The address is used only for requests
and links. The candidate keeps the name it was asked by as its `username`, so
the scheduler, the Watchlist and its stored answers still match it, and gets the
address as its `url`, which `channelFromCheck` carries into the watch. The
settings are never rewritten: the engine does not write settings on its own.

Its other names go into the candidate's `aliases` (`kickChannelAliases`): the
address for a name the user typed, the account's name for a channel known by its
address. The directory and every channel check say them, so nothing is guessed
from the spelling. They exist for the blocked list, where the user can have
either name (#1527). `isChannelBlocked` takes the whole candidate and matches any
of its names, with no Kick rule in shared code. Campaign allow lists and followed
channels come with addresses only, so there the check is the first to say the
account's name. That is why a check is compared with the blocked list too:
`firstValidCandidate` passes over such a channel, and `ruledOut` keeps
`checkChannels` from ending a campaign's checks at it.

Twitch batches public stream checks for the known pool once per revision and
reuses them for category checks and idle Watchlist selection. For a regular
Drops campaign, a channel outside the directory or current watch needs a
positive AvailableDrops match (or cached progress-confirmed availability),
even with strict availability turned off. The Drops-enabled directory remains
the ordinary source. For a sitewide campaign, a stream in an allowed campaign
category is sufficient because those campaigns are absent from AvailableDrops.
Optional Twitch batches run sequentially, skip unusable results and single
retries, and stop admitting optional requests after a 429. Idle entries without
usable probe evidence still run through ordinary idle selection. An uncached
AvailableDrops probe runs at most once per channel per revision. Snapshots
keep candidates scoped to their campaign, even when campaigns share a category.

A stream batch Twitch refuses says nothing about its 20 channels, so it is never
turned into 20 single checks and 20 page reads. HTTP 429 ends the refresh's
stream batches at once. A 5xx, a lost connection, an answer that is not a batch,
or a batch of several channels whose every entry failed is repeated once, without
the language field, unless the stream batches ended meanwhile. If the repeat fails
in any of these ways, the batch counts as unanswered, and two of those in a row end
the stream batches as well. The state is `StreamBatchHealth` in the Twitch adapter,
new for each refresh, so the next one asks again.

The channels of a refused batch, and those whose entry failed in an answered one,
are read as follows (`checkUnanswered`):

- The watched channel is asked about alone in every refresh. If neither its check
  nor its page answers (`unanswered`), its last answer stands while its minutes
  rise, a flat reading or two aside. After that it counts as offline.
- Up to 10 other channels a refresh are asked about alone for all campaigns
  together, 4 of them at most for one campaign, and 4 for the Watchlist. Ones last
  seen live go first, and it stops at the first live one. The channels that said
  no wait 10 minutes, so the next refresh goes on further down the list. Where
  each channel is also checked for the campaign (`strictAvailabilityFor`), it
  stops only at one known to offer it, the watched channel included, and live
  channels wait 10 minutes too.
- It does not stop at a channel that is set aside (`setAside`): the one the user
  asked to leave, or one on hold for the campaign. Apart from the watched channel,
  these are asked last. They are still reported, so they can be fallen back on.
- The rest keep their last answer for 10 minutes (`LAST_ANSWER_MAX_AGE_MS`), then
  they are left out. A channel that ended within that time costs the few checks
  it costs when a channel goes offline just after it was picked.
- Once single checks or pages are refused as well, the refresh stops asking them
  (`singlesRefused`, `pagesRefused`), the watched channel aside.
- A channel page does not name the broadcast, which tabless watching needs. A
  channel known to be live only from its page (`broadcastUnknown`) is left out
  while any campaign that was looked up has a channel that can start. A refresh
  does not end at its choice before one has.

`LastStreams` holds these answers. Every answer about a channel is written to it,
offline and missing channels included, through
`TwitchDiscoveryState.rememberStream`, which drops one that a stream-up or
stream-down push overtook. The one exception is a directory listing, which is
written directly, and only when no stream-down push says that the stream has
ended since. It is read only when a check fails, so a refresh without failures
sends and picks the same.

The refresh still completes, because its inventory and progress were read:
failing it would freeze the watched minutes, which rotates a healthy watch, and
count as a failing tick. The campaign's observation is marked `unread` instead,
and an unread campaign is never backed off as having no live channel.
`twitchStreamRefusal.test.ts` bounds the requests and drives three hours of
refusals.

The tabless watcher asks for the channel's stream itself every minute, and that
request is refused too. When it gets no answer (429, 5xx or no connection), the
watcher starts or goes on with the broadcast the channel was last read live with,
from a directory, a stream batch or its own check. `LastStreams` keeps it
for two hours (`KNOWN_BROADCAST_MAX_AGE_MS`) from the last answer that named it,
which a channel page never does. A stream-down push or an answer that
says offline drops it. A sign-in or integrity rejection, any other 4xx and an
error Twitch answered with still fail the heartbeat (`leftUnanswered`). The
heartbeat itself still has to succeed, and a channel that stopped earning is left
by the no-progress limit.

A platform lists its campaigns in a few requests, but each one's channels then
take one or more, and a tick stores the list only with its decision. Where the
stored list is empty (the platform was just switched on, or signed in again) that
left the popup empty for all of it. So `collectDiscoverySnapshot` hands the list
over as soon as it is read, without waiting for the followed channels,
`listedCampaigns` keeps it in memory, and
`withListedCampaigns` lays it over the state a snapshot reply carries: only while
the stored list is empty, the platform is on, its sign-in is healthy and the
account is the one the list was read for, and without the campaigns the user
removed. Nothing is written. Only the actions the popup offers on a listed
campaign read it too: a reward-lane pick, and a removal from Completed, which
stores its record but not the list. So notifications, activity, history, the
toolbar and the next tick see only what a tick stored. A platform just switched on still says `starting`, so
the popup claims nothing about channels yet. A failed refresh keeps the list on
screen until the next one.

Missing Kick inventory or progress, malformed directories, missing required
channel evidence and cancellation leave the last coherent snapshot in place.
On failure, workers stop taking new work and drain active requests.
The collector also drains paired inventory and
followed-channel operations. Strict Kick discovery awaits stale followed-cache
refreshes, including an existing refresh, before cycle-level fetch observation is
consumed. This adds the followed lookup's latency once per five-minute cache
expiry, while fresh-cache reads remain immediate. Kick never retries an HTTP 429
through a different execution context. Discovery diagnostics report duration, inventory count,
campaigns skipped before channel work, candidate checks, and distinct channel
logins checked. Kick's candidate count includes each returned batch check,
including best-effort checks with usable evidence. Twitch's candidate count
includes ordinary selection inputs and known channels admitted to campaigns.
The distinct-login count includes attempted known-channel probes on both
platforms. Twitch reports the shared probe's actual batch requests once per
refresh. Failed attempts without counters report that work metrics are unavailable
rather than reporting zero work. The attribution fields contain only counts;
strict missing-evidence failures use fixed messages. Both extension and CLI run
this collector and the same Kick adapter.

One count is the farmable campaigns left without a channel to watch. "No channel to
watch for" lines name them with their live and checked channels, when the set changes
and every ten minutes, so that the CLI's 500 diagnostics always hold it. The set last
written lives in `createDiscovery`, one per platform, and starts empty with the engine.
Nothing else is written per campaign and refresh, which used to be nine tenths of the
stored log: a Twitch channel selection has its own line, without the counters that are
zero, only when it took two seconds, rejected a channel or had to check its pick again.
AvailableDrops answers that list the campaign share one line per request; every other
answer has its own.

Failed followed-channel lookups on either platform remain best effort and cache
an empty list for the existing five-minute window. The followed-list cache in
each platform's discovery state also records whether it has warned for the
current failure streak. Only the first failure emits a warning, with a fixed
cause class (WAF block, auth, network, or other). The warning treats recognized
Kick challenge responses as WAF blocks and HTTP server errors as other. The
warning reports the lookup outcome independently of the identity probe. A
successful lookup, including an empty list, resets the streak. Twitch replaces
its cache and streak on an account switch. Strict Twitch discovery also waits
for stale refreshes so the refresh's warning reaches the discovery event
collector.

## Background controller ownership and concurrency

This section records how `createBackgroundController` (`packages/core/src/background/`) owns its
state and serializes its work since the v1.15.0 engine refactor (#583): the owned services, their
locks and commit hooks, and the effect handlers each one registers. "Engine ownership at a glance",
under "Settings Model", is the short version.

### Module layout

#592 split the controller by owner without changing behavior. `controller.ts` keeps the public
exports and assembles the modules. Every function body moved unchanged, apart from state accesses,
which now read `<slice>.<field>`.

- `context.ts` defines the mutable state as one slice per owner. `createBackgroundController`
  creates each slice once and passes a module only the slices it uses. The discovery slice is the
  exception: `createDiscovery` builds it, because its lanes refresh through that module.
- `types.ts` declares `ControllerCalls`, every function one module calls in another (or that the
  controller returns). Each module's parameters pick the calls it makes, and its return type picks
  the calls it provides. Modules resolve their calls through `lateBound` once every module exists.
- `constants.ts`, `helpers.ts` and `errors.ts` hold the module-level values that more than one module uses.
  None of them imports a module, and the modules import no sibling except `stateTransaction.ts`
  (for its types and `isRankingOnlyPatch`), `platformState.ts`, and the tick's own helpers
  `tickEffects.ts` and `tickCommit.ts`, so there are no import cycles.
- `stateTransaction.ts` (#585) is the state transaction: it owns the settings, platform and commit
  locks, every settings and scheduler-state commit, and the after-commit hooks. It depends only on
  the storage ports, and `createBackgroundController` creates it before any module.
- `hostPorts.ts` and `jobs.ts` (#593) are the host contract: the grouped ports and declared
  capabilities every module takes instead of flat deps, and the job scheduler port with the job
  table. See "Host ports and jobs" below.
- `tickEffects.ts` and `tickCommit.ts` (#599) are the scheduler tick's effect executor, which the
  owning services fill, and the tick's three-way commit. See "Scheduler tick effects" below.
- `supplementalSources.ts` (#591) owns the supplemental-sources port and registers the
  `selectSupplementalTarget` handler, so the tick never touches that Twitch-only port.

The per-module slices and calls below are where #591's dependency check starts:

| Module | Slices | Calls into | Provides |
| --- | --- | --- | --- |
| `stateTransaction.ts` | its own lock queues and hooks | none | the transaction (#585) |
| `stateCommit.ts` | the transaction | `reporting` | 13 |
| `reporting.ts` | `reportingSlice` | `discovery` | 14 |
| `tickAdmission.ts` | `tickSlice` (with `tickRun`, the tick coordinator), `lifecycleSlice` (read), a commit hook | `claimService`, `discovery`, `discoverySignals`, `reporting`, `stateCommit`, `tickRun` | 18 |
| `tickRun.ts` | `tickSlice` (with `tickAdmission`) | `authHealth`, `channelPoints`, `claimService`, `discovery`, `discoverySignals`, `heartbeat`, `kickRuntime`, `manualWatch`, `reporting`, `stateCommit`, `tickAdmission`, `twitchIntegrity` | 1 |
| `discovery.ts` | its own `discoverySlice`, `lifecycleSlice` (read) | `channelSwitch`, `reporting`, `stateCommit` | 17 |
| `heartbeat.ts` | its own watchers, heartbeat lanes, generation high-water marks and publication leases, and the watch job (#586), `lifecycleSlice` (read) | `discovery`, `reporting`, `stateCommit`, `tickAdmission` | 7 |
| `twitchIntegrity.ts` | its own state (lifecycle generation, persisted token, refresh due, the startup load; #589), `lifecycleSlice` (read), the tab registry's token | `reporting`, `settingsTransitions`, `stateCommit` | 12 |
| `channelPoints.ts` | its own push slot, claim gate and push-claim queue (#590), the second channel's claim gate (#1458), `lifecycleSlice` (read), a commit hook | `channelPointsBalances`, `reporting`, `stateCommit`, `tickAdmission`, `watchStreakLane` | 11 |
| `kickRuntime.ts` | its own challenge claim gate, claim operations and job reschedule queue (#588), `lifecycleSlice` | `reporting`, `stateCommit` | 9 |
| `authHealth.ts` | its own refresh generations (#595) | `discovery`, `discoverySignals`, `reporting`, `stateCommit` | 5 |
| `manualWatch.ts` | the watch-tab effect handlers (#591), `lifecycleSlice` (read) | `discovery`, `reporting`, `stateCommit`, `tickAdmission` | 9 |
| `removedCampaigns.ts` | none | `lifecycle`, `reporting`, `stateCommit` | 1 |
| `supplementalSources.ts` | the supplemental target effect handler (#591) | none | 1 |
| `problemAlerts.ts` | the persisted `problemAlerts` (#1449), `lifecycleSlice` (read), a commit hook | `notifications`, `reporting`, `stateCommit` | 0 |
| `accountProgress.ts` | its own in-flight reads, `lifecycleSlice` (read) | `reporting`, `stateCommit` | 3 |
| `watchlistStatus.ts` | its own in-flight reads and the platforms to read again after them, `lifecycleSlice` (read), a commit hook | `reporting`, `stateCommit`, `tickAdmission` | 3 |
| `channelPointsBalances.ts` | its own in-flight runs, the platforms without balances, the count that tells which balance is newest and the hold after a run that could not be stored (#1455), `lifecycleSlice` (read) | `notifications`, `reporting`, `stateCommit`, `tickAdmission` | 4 |
| `watchStreakLane.ts` | its own in-flight runs, the platform's credited channels, the channels the user is playing (#1272) and the second channel's failures (#1458), `lifecycleSlice` (read) | `channelPoints`, `reporting`, `stateCommit` | 6 |
| `rewardCodes.ts` | its own request queue per platform and the codes being shown (#1454), `lifecycleSlice` (read) | `lifecycle`, `reporting`, `stateCommit` | 5 |
| `claimService.ts` | its own handoffs, the reads of a reward about to be full, waiting reward ids, drop-claim operations, reward claim guards and job reschedule queue (#597), `lifecycleSlice` | `heartbeat`, `lifecycle`, `reporting`, `stateCommit`, `tickAdmission` | 13 |
| `discoverySignals.ts` | `signalSlice`, `lifecycleSlice` (read), a commit hook | `reporting`, `tickAdmission` | 13 |
| `settingsTransitions.ts` | the transaction, `policySlice` (each platform's switch transition and settings-commit participants; Twitch's settings-transition generation is in `twitchIntegrity.ts`), `lifecycleSlice` (read) | `channelPoints`, `claimService`, `discovery`, `discoverySignals`, `kickRuntime`, `lifecycle`, `stateCommit`, `tickAdmission` | 8 |
| `lifecycle.ts` | `lifecycleSlice` | `authHealth`, `channelPoints`, `claimService`, `discovery`, `discoverySignals`, `heartbeat`, `kickRuntime`, `reporting`, `settingsTransitions`, `stateCommit`, `tickAdmission`, `twitchIntegrity` | 9 |
| `channelSwitch.ts` | the press running on each platform and its request id (#1456) | `discovery`, `reporting`, `stateCommit`, `tickAdmission` | 2 |
| `messages.ts` | none: a routing table, one entry per runtime message (#591) | `channelSwitch`, `claimService`, `discovery`, `manualWatch`, `removedCampaigns`, `reporting`, `settingsTransitions`, `tickAdmission` | 1 |

Each module changes only its own state (#591). Where another module needs to change it, the
owner provides a narrow method: tick admission's `trackBackgroundWork`, `suspendTickAdmission`
and `discardStalePendingTick`; discovery's `invalidateDiscoveryLane`, `recordDiscoveryEvent` and
`drainDiscoveryEvents`; discovery signals' `setDiscoverySignalPlatformBlocked` and
`takeAllowedDiscoverySignalRefresh`; settings transitions' `beginTwitchSettingsTransition`. Reads go
through queries too (`discoverySnapshot`, `selectionGeneration`, `platformTickRunning`,
`currentTwitchSettingsTransition`, `settleRouteReports`). The one slice still read directly is
`lifecycleSlice`, for its shutdown and observer flags. `tickSlice` belongs to the tick coordinator,
which is `tickAdmission.ts` and `tickRun.ts` together (#587).
`campaignEvaluationFingerprints` sits in `tickSlice` because only a tick reads it.

The characterization suite is split the same way, into `packages/extension/tests/backgroundController/<owner>.test.ts`,
with shared fixtures in `tests/helpers/backgroundController.ts`. Every test keeps its full name.

### State ownership

Everything below is created once per controller instance. "In memory" means it is lost on an MV3
service-worker restart or a CLI process restart. "Persisted" means it is part of `SchedulerState`
or settings, loaded and saved through the host's storage port (`storage.local` on the extension,
each account's `state.json` in its folder on the CLI).

The CLI's JSON backend syncs each file it saves through `writeJsonAtomically` (`state.json`, the
other account documents, the sidecars and `web-login.json`) before renaming it into place, so a
power cut cannot leave the name with an empty file. Most of these saves do not sync the folder (a
new `state.json` or `diagnostics.json` does), so the latest one can still be lost and the previous version remain: for `web-login.json`, the previous
password or choice, or none after a first setup. Within one process, saves of a `state.json` and the
recovery below take turns across all handles. Separate processes are not coordinated. If an
account's file is still not JSON, a writable store renames it to
`state.json.damaged-<milliseconds>`, logs an error and reads it as missing, so the account starts
from the default state. Other read errors are still errors. A read-only store (reports) and the old
`state.json` from before accounts, which is only copied from, are left as they are.

| State group | Where it lives | Written by | Invalidated by | Commit boundary | Restart | Hosts |
| --- | --- | --- | --- | --- | --- | --- |
| Scheduler state (`sessions`, `authHealth`, `campaigns`, `criticalHealth`, `accountProgress`, backoffs, `campaignHolds`, `lastTickAt`) | Persisted | Ticks, heartbeats, auth, claims, the account-progress job, message handlers | Newer commits for the same platform | The transaction's `commit` / `commitPlatformSnapshot`, merged per platform by `mergePlatformState` (derived from `SCHEDULER_STATE_MERGE`) | Reloaded. `reconcileStartup` runs `staleStartupCleanup` on both hosts | Both |
| Discovery lanes (`discoveryLanes`, `discoveryEvents`) | In memory, one `DiscoverySnapshotLane` per platform | `refreshDiscovery` | Settings saves with the `discovery` effect, auth invalidation, `refreshDiscovery` itself, reset and shutdown | None: a snapshot is published by revision, not stored | Rediscovered on the first tick | Both |
| Selection (`selectionCache`, `selectionRuns`, `pendingSelections`, `selectionGeneration`, `selectionSettingsRevision`) | In memory | `prepareSelection` (before the lock), `reselectUnderLock` (inside it, never through `selectionRuns`) | `invalidateSelection`: every settings save (including ranking-only), auth invalidation, heartbeat results, playback telemetry, reset, shutdown. A running tick's choice is dropped at publication only by a new discovery or a settings save for its platform (`selectionSettingsRevision`) | Consumed inside `runTick`'s platform lock | Recomputed | Both |
| The campaigns a refresh has listed (`listedCampaigns`) | In memory, one list per platform | The refresh, before it looks any channel up | A tick that stores the list, the platform going off, auth invalidation, reset and shutdown. Any other settings save keeps it | None: only `withListedCampaigns` reads it, for a snapshot reply, a reward-lane pick and a removal from Completed | Empty, like the stored list | Both |
| Tick admission (`tickAdmission`, `activeTicks`, `tickBatches`, `backgroundWork`) | In memory | `tick`, `tickInBackground`, `tickAndHandOff` | Disable, reset, shutdown | None | Empty | Both. Extension alarms and CLI intervals request ticks per platform |
| Heartbeat lanes, watchers and publication leases (`heartbeatLanes`, `tablessWatchers`, private to `heartbeat.ts` since #586) | In memory, with the heartbeat cadence persisted in the session | `requestPlatformHeartbeat`, `reserveTablessWatchers` (inside the tick lock) and its `publish` (after the commit), restart recovery, `commitHeartbeatResult` | Session changes, `clearHeartbeatOwnership`, shutdown | `withHeartbeatLane`, which never spans watcher I/O (#586), then a transaction commit **without** the platform lock | `reconcileStartup` releases ownership on both hosts | Both |
| Discovery-signal controllers (`discoverySignalSlots`, one `ObserverSlot` per platform, gated by `lifecycleSlice.observersOpen`; a failed start is stopped and cleared, and the next tick starts a fresh observer) | In memory | The discovery-signal service's `onTickConcluded` hook (after a tick commits, against the committed state; a stop since the commit bumps the slot's epoch, so the observer backs off) | Auth transitions, tab removal, settings, reset, shutdown | None | Recreated by the next tick | Both, when the adapter provides a factory |
| Auth health (`authHealth`; the service's refresh generations) | Health persisted, generations in memory | `probeAuthHealth`, `refreshAuthHealth`, `persistAuthHealth`, `invalidateAuthHealth` | A newer refresh generation | `persistAuthHealth` under the platform lock, then a transaction commit; dependents react from their commit hooks (#595) | Health reloaded, then re-probed | Both. Credentials come from cookies (extension) or the credential store (CLI) |
| Problem alerts (`problemAlerts`: per platform, the last signed-in account, a refusal being timed, and which sign-out and critical failure the user was told about, and the channels that could not deliver it) | Persisted | `problemAlerts.ts`, from its commit hook | An accepted check, a dismissed flag, the platform being switched off | A commit under no platform, like farming sessions | Reloaded, so an alert is not repeated | Both |
| Manual watch (`manualWatch`, `manualWatchTabs`, `manualClosePause`, playback telemetry) | Persisted | `recordPlaybackTelemetry`, `handleTabUpdated`, `handleTabRemoved`, `resumeAfterManualClose` | Tab events, resume, TTL | Platform lock; dependents react from their commit hooks (#596) | Reloaded | Extension only; the CLI has no tabs |
| Settings (the Twitch integrity service's `settingsTransitionGeneration`) | Settings persisted, transition generation in memory | `commitSettings` (every popup write, `updateIdleWatchlist`), `normalizeStartupSettings` | Each settings commit. Its per-platform effect decides: `selection` (ranking-only, or only leaves campaigns out; `isRankingOnlyPatch`) keeps discovery, `discovery` invalidates both | The transaction's settings lock | Reloaded and migrated (schema v7) | Both. A CLI engine has its account's view of an injectable `AccountsSettingsStore`; the default store (`run`) drops saves and applies no patch. `serve` uses the config-file store (`packages/cli/src/settingsStore.ts`, #1000), which applies and saves them |
| Page contexts and Kick recovery evidence | The controller's tab registry (`createTabRegistry`, one per controller; the extension host passes the one its tab mechanics write to), mirrored in persisted `managedPageContextTabs`. Recovery evidence in the extension host (`kickPageContextRecovery`) | The Kick runtime's `releasePageContexts` effect handler (#588), `registerManagedPageContextTabs`, host fetch fallbacks | Release, reset, restart without auto-start, removal of the context's tab (forgotten whoever closed it, without pausing; #588) | Mirrored into `SchedulerState` by the controller and its state transaction. The tab owner records physical opens before inspection. | Hydrated from storage before the first probe or acquisition in a worker | Extension only |
| Claim operations (the claim service's drop-claim operations, waiting reward ids, handoffs and reads of a reward about to be full, the Kick runtime's challenge claim operations, the channel-points service's claim operations, push-claim queue and push observer) and claim guards (the claim service's `RewardClaimGuard`s, the Kick runtime's `KickChallengeClaimGate`, the channel-points `ChannelPointsClaimGate`) | In memory. Claimed rewards are persisted through `campaigns` | Ticks, claim jobs, `claimRewardNow`, `runClaimHandoff`, the push | Disable, auth loss, reset, shutdown, `abortClaimHandoffs` at startup | None for the request: the tick (#599), the drop-claim job and manual claims (#597), the channel-points job and push (#590) and the Kick challenge job (#588) claim with no lock, then commit their result onto the latest state under the platform lock. The guards keep one request per reward, one Kick challenge claim and one channel-points claim in flight across every path | In-flight work is lost; provider inventory is re-read | Both, but manual-watch claim jobs never fire on the CLI |
| Raid joins (`raidJoins`; the channel-points service's join in flight and last raid id) | Record persisted, the rest in memory | The channel-points service, before it sends a join (#1457) | The record keeps the last ten ids. The join in flight is aborted when the raid ends, the watch moves on or the push stops | A transaction commit without the platform lock; the request follows with no lock held | Reloaded, so a raid is not joined twice | Both |
| Twitch integrity (the token, the persisted token, the lifecycle generation) | The integrity service's own state (#589). The token has one in-memory copy, in the tab registry, with the capture waiters and in-flight acquisition; the service is its only writer; the token is also persisted through `saveTwitchIntegrity` | Header capture, refresh, and Twitch's enabled flag from any settings save (#589): a save that disables Twitch cancels a mint in flight and holds off integrity work until it ends, and a serialized reconcile after it follows the stored flag, so a failed save needs no rollback | A newer lifecycle generation, and for persistence a host reset | The service's own lanes, no controller lock (#589): token bookkeeping, then the refresh alarm. A schedule re-checks it owns the lifecycle inside the alarm lane, where a disable's clear also runs | Token reloaded from storage | Extension only |
| Compatibility reporting (`reportedCompatibility`, route reports) and `campaignEvaluationFingerprints` | In memory | Adapter construction, ticks | Never, within a process | None | Reported again | Both |
| Host jobs | The job scheduler port: `browser.alarms` (extension), Node timers (CLI) | `ensureCadenceJobs`, `rescheduleTickJobs`, each service's reconcile and reschedule, integrity scheduling | Settings changes, disable | After the settings lock is released, from the latest stored settings; the integrity alarm has its own lane (#589) | Alarms survive a service-worker restart; the CLI re-ensures its cadence jobs on start | Both; jobs whose capability a host lacks are inert (#593) |
| Twitch Extensions host (`generation`, `knownComplete`, `completedUntil`, `unavailableUntil`, summaries) | In memory in `packages/core/src/extensions/host/host.ts`; deadlines in extension local storage (`twitchExtensionLane`, #594) or CLI per-account `lane` document | The host's reconcile loop | Accepted Twitch state commits and settings commits that affect the lane, through `packages/core/src/extensions/host/commitHook.ts` (#594) | Outside the controller | The memory port restores validated, unexpired deadlines; summaries and sessions are re-acquired | Core implementation, wired in both hosts |

### Locks and queues

All of these are promise chains: `run = previous.then(operation, operation)`.

| Lock | Protects | Notes |
| --- | --- | --- |
| `withSettingsLock` | Settings read-modify-write | Jobs are rescheduled after it is released (#590, #597, #588) |
| `withStateLock(operation, platforms)` / `withPlatformLock` | One platform's scheduler state and in-memory lifecycle | Takes each requested platform in the fixed order Twitch → Kick |
| Commit lock (inside `commit`, `commitPlatformSnapshot`, `readState`) | The global load → merge → save of `SchedulerState` | Private to the transaction; only a storage load and save run under it |
| `withHeartbeatLane(platform)` | One platform's watcher, heartbeat reservations and publication leases | Independent of the platform lock. Holds only in-memory bookkeeping: watchers start and stop outside it (#586) |
| `withTwitchIntegrityAlarmLock` | Creating and clearing the integrity refresh alarm | Taken inside the settings and platform locks |
| Discovery lanes | One refresh per platform, with a coalesced follow-up | Not a lock on state |

Nested acquisition orders found in the code, and none in the reverse direction:
- settings → platform: `runTwitchIntegrityRefresh`, `prepareForHostReset`
- settings → commit: each discovery refresh reads settings and state together (`createDiscoveryLane`)
- platform → commit: `persistPlatformState` and `persistAuthHealth` under `withStateLock`
- platform → heartbeat lane: `runTick` → `reserveTablessWatchers`, in-memory bookkeeping only
- settings or platform → integrity alarm lock

Heartbeat results commit through the transaction without the platform lock. That is what keeps a
due heartbeat independent of a long tick.

### Work performed while a lock is held

None, since #586, and with no exceptions: #584's allowlist of v1.14.0 sites was emptied by the
v1.15.0 issues and deleted in #591. `lockedIo.test.ts` fails if a provider, tab or timer call
appears inside a lock, and the runtime lock tracker fails any guarded port called while one is held.

- **Scheduler tick:** none since #599. Its effects (claims, Kick challenges, channel points, watch
  tabs, page-context release, Twitch Extensions supplemental selection) run between `runTick`'s two
  platform-lock sections, with no lock held. See "Scheduler tick effects" below.
- **`runTick` itself**, before publishing: none. It reserves the tabless watchers inside the lock
  and publishes them first thing after the commit, with no lock held (#586; see "Tabless heartbeat
  coordinator" below). The discovery-signal observers (#587) and the channel-points push (#590) are
  reconciled after the commit, with no lock held. When the selection prepared before the lock
  no longer matches, the tick re-selects inside the lock with `reselectUnderLock`, which evaluates
  straight over the discovery snapshot: it never joins another tick's selection run or goes
  through the testing selection hook, so it is not locked I/O (#587).
  When the prepared selection chose the target already watched, the tick keeps that watch and its
  counts instead (`selectionAlreadyCommitted`). On a host without browser tabs it does so only when
  the snapshot is no newer than the session's last check: a heartbeat that fails in every refresh
  changes the session each time, so a new reading would never be checked and a dead channel never
  left. With browser tabs the same failures end in the tab fallback, which comes first.
- **Heartbeat lane:** none. Restart recovery reserves the lane, starts its watcher with no lane
  held, and publishes it only if the reservation is still the lane's (#586).
- **Claims outside the tick:** none. `claimRewardNow` and the drop-claim job (`runDropClaims`, which
  also refreshes campaigns) claim with no lock held and commit their result onto the latest state
  (#597). The Kick challenge job commits only its poll stamp (#588).
- **Timers under the settings or platform lock:** none. The tick jobs (#593), the channel-points job
  (#590), the drop-claim jobs (#597) and the Kick challenge job (#588) are rescheduled after the
  settings lock is released, from the latest stored settings. The Twitch
  integrity refresh alarm is scheduled on the integrity service's own lane (#589).

Event reporting (`reportBestEffort`, `persistAndReport`) and OS notifications still run inside the
platform locks, but only after the commit that carries them has been accepted (see below). A
notification bound for a notification channel is only queued there, synchronously; the queues are
flushed, which starts the requests, at lock-free points: after the tick's last lock section, after a
claim job's or Kick challenge job's notifications, and after a manual claim (see "Notification
Channels" below). `lockedIo.test.ts` lists the flush, the channel test and the channels' sends as
locked I/O.

### Commits, locks and publication (#585)

`stateTransaction.ts` is the one owner of storage writes. The controller modules commit through it
and never take the commit lock or call `saveState` themselves.

- **Lock order:** settings → Twitch → Kick → heartbeat lane → commit. Acquire in this order only.
  Only a storage load and save run under the commit lock; no lock may be held across provider, tab or
  timer I/O, with no exceptions (#591).
- **No whole-state writes:** nothing saves a state built from an earlier load, even with every
  platform lock held. Heartbeats and removals from Completed commit without the platform locks, so
  such a copy could undo them. A change that spans platforms (a closed tab, the resume after one, a
  dismissed failure prompt, the startup cleanup) is a `commit` whose `mutate` decides from the state
  the commit loads. `backgroundController/heartbeat.test.ts` holds a heartbeat's save open against
  each of them.
- **Commit:** `commit(platforms, guard, mutate)` loads the stored state, checks the guard, applies
  the synchronous `mutate`, and returns `accepted`, `unchanged` (nothing to write, or an equivalent
  state) or `stale`. The guard is the operation's expected generation, as an `AbortSignal` or a
  predicate, so an aborted operation is stale. `commitPlatformSnapshot` merges one platform's part of
  a snapshot the same way, keeping the live page-context registry and a still-current heartbeat
  cadence; `persistPlatformState` and `persistPlatformAndReport` are built on it.
- **Per-platform merge:** `SCHEDULER_STATE_MERGE` (`platformState.ts`) classifies every
  `SchedulerState` key as `platform`, `optionalPlatform`, `newestTimestamp` or `global`, and
  `mergePlatformState` is derived from it. A new key does not compile until it is classified.
- **Campaigns removed from Completed (#1238):** `state.removedCampaigns` records, per platform, the
  id of each campaign the user deleted with `removeCompletedCampaigns`. The platform may report
  such a campaign again, so the transaction runs `dropRemovedCampaigns` (`core/removedCampaigns.ts`) on
  every state it commits: no writer can store one again while it is finished or expired, in the
  stored campaigns or in the campaign history. A record is for the account the campaign belonged to
  where Completed listed it (`completedCampaignOwner` in `campaignFilters.ts`). The whole view
  uses the same owner. The bulk confirmation resets whenever the platform, owner, tab or
  ordered campaign IDs change. The popup sends that owner with each id (`owners`), and the engine records a removal only while it still holds, so a list
  that changed hands since is left alone. A record drops only that account's campaigns: the stored
  ones while the list is that account's (`state.campaignAccounts`), and the kept ones kept under it.
  One without an account (made before records were per account, or while none was known) applies to
  every account, and while no account is known every record applies (`appliesToAccount` and
  `removalsOf`). The popup hides each listed campaign, and the scheduler's inventory diagnostic and
  the no-drops-left notification count, by its own account's records. The account is part of the
  record's id, `"<account>\n<campaign>"` (`accountCampaignKey`): a build before per-account records keys
  records by id alone, so it keeps such a record as one it cannot match rather than merging it into
  one record for every account. A downgrade then shows those campaigns again, and going forward
  again restores each account's records and claims.
  A removal accepts the id of a campaign kept for that account as well as a stored one. One that has
  a reward to earn again is stored, shown in the Queue and farmed, and is dropped once it is over. A
  record keeps the claims of every campaign it drops, chosen by the same test that drops them and
  told apart by claim key, so a record without an account keeps each account's claim. With those of
  the kept campaigns, `rememberedClaims` hands them to `reconcileRefreshedCampaigns`, only the
  signed-in account's and the kept ones only while `keepFinishedCampaigns` is on, because Twitch can
  stop reporting a claim and the campaign would then read as unfinished. The key
  is `global`, since a tick's copy may predate a removal. It is state rather than a setting so that
  neither a settings import nor a reset brings a campaign back: `resetStorage` carries it over, the
  one thing of the state it keeps. Records are never pruned.
- **Campaigns the platform stops reporting:** Twitch reports a campaign only while it runs or while
  the account is part way through it, so one that is finished and over leaves every refresh, and the
  stored list with it. `state.campaignHistory` keeps it: both commit paths run
  `recordCampaignHistory` (`core/campaignHistory.ts`) against the state they replace, before
  `dropRemovedCampaigns`. A campaign that leaves the stored list with a reward obtained, or finished,
  is kept without its channel list, under the account whose list it was (`state.campaignAccounts`,
  else the identity its platform's auth health carried). `campaignAccountId` prefers the platform
  ID. A login-only probe uses `login:<lowercase login>` for campaign records, separate from API
  IDs. A later numeric ID and a login alone are distinct owners because a login can change hands.
  Only claims from the list's owner carry forward, including during tick rebases and stale ticks.
  Discovery snapshots and manual-watch
  claim refreshes carry the account that fetched the list. The platform merge commits that owner
  with the campaigns, even for identical lists. Auth checks, local edits and removals preserve
  ownership. Reusing an earlier snapshot after a failed refresh preserves its original owner.
  Entries are matched by account and campaign id, so another account listing the same campaign
  or later dropping it leaves the first account's entry alone. One stored again under the same
  account (or one kept without an account) is taken out, so
  an account never has a campaign in both. When another account's refresh replaces the list, every
  campaign worth keeping leaves it, even one the new list has too: that copy holds the new account's
  rewards, not the old one's. Which campaigns leave is worked out once per commit
  (`campaignsLeaving`) and reused by the settings check and the recording, and a platform whose list
  is the same array skips it. Both commit paths apply `limitCampaignHistory` after
  `dropRemovedCampaigns` so a deleted campaign cannot evict another entry. Past 100 per
  platform the ones last earned from longest ago are dropped (the latest `obtainedAt`, or the end time). Emptying a platform's list while
  it is signed out or paused keeps its running campaigns too; they show only once over, or while the
  Rewards to farm choices finish them, and such a running one can be removed like a stored one
  (`removeCampaignsFinishedByChoices`, which judges it with the subscription marks applied, as the
  popup does, and records the claims known then, taken from the displayed account's entries,
  since the history may lose the campaign first). The popup adds the kept campaigns that are
  finished or expired, and not of another account, after the stored ones (`campaignsWithHistory` in
  `campaignFilters.ts`). While the stored list has campaigns, its owner determines which
  history appears. With an empty list, the signed-in account takes precedence over the last
  stored owner. With neither known, only entries kept without an account show. An account's own
  entry wins over one without an account for the same campaign. They are judged with the subscription marks applied as the
  stored ones are, so only Completed lists them. Which kept campaigns show can change with the time
  alone, so the ids listed are one of the popup's derivation inputs, and `useCampaignHistoryClock`
  re-renders the popup as a kept campaign ends: an unchanged snapshot keeps its identity, so nothing
  else would. The game map holds the kept campaigns' games too, so Completed names a game no running
  campaign has. The Games view, pins
  and farming read the stored list alone. The key is `global`, since a tick's copy may predate either
  writer, and `platform` in `@lurkloot/shared/platformState`, so a host that farms each account in
  its own engine keeps each account's history in that account's state. A reset clears it.
  `keepFinishedCampaigns` (on by default, one value per account) turns it off. A commit reads
  the settings only when it drops a campaign worth keeping (`hasCampaignsToKeep`) or brings a
  history the stored state does not hold (one built from a copy read before a deletion), so the tick
  baselines' settings loads are unchanged, and keeps nothing while it is off.
  `forgetFinishedCampaigns` deletes the history in its own commit after every settings save while
  the setting is off, so a failed deletion is retried, and at every startup (a hand-edited config).
  The settings transitions run it after the save, and report its failure as a diagnostic: the save
  itself has succeeded by then. The
  read takes no settings lock: a commit racing the switch may keep one more, which `campaignsWithHistory` hides, as it hides every kept campaign while the setting is
  off.
- **When a reward was obtained:** `DropReward.obtainedAt` is the time Lurkloot first stored a reward
  as obtained (claimed, or a marked subscription reward), never the platform's claim time. Each
  refresh stores freshly parsed campaigns without it, and the scheduler empties a platform's
  campaigns while its sign-in is unavailable (a restart checks it again) or it is paused, so the
  times live in their own record, `state.obtainedRewardTimes` (platform, account and campaign
  key, reward id). The previous list's owner receives legacy entries keyed by campaign alone.
  Each refresh reads and clears times only for the owner that supplied the incoming list.
  Campaign and reward IDs are opaque keys, including names inherited from Object.prototype.
  Both commit paths run `stampObtainedRewards` (`core/obtainedRewards.ts`) against the state they
  replace, which fills each reward's `obtainedAt` from the record: a reward keeps its time while it
  stays obtained, a newly obtained one gets the commit's time, and one stored as no longer obtained
  loses it. A campaign missing from the stored list keeps its times; past 500 such campaigns per
  platform the oldest are dropped. Both commit paths filter removed campaigns before counting
  absent records. The key is `global`, since a tick's copy may predate a stamp.
  State stored before the record existed is moved into it from the rewards' own times. The
  Completed list's Finished tab orders by
  `campaignCompletedAt`, the latest time among the rewards that finish a campaign. For a campaign finished only
  by the reward filter, only rewards in farming scope count. Removal is offered for a
  campaign that is over and for one the reward filter finishes while it runs
  (`canRemoveFromCompleted`, which `removeCampaigns` checks against the settings too). The engine
  deletes only one that is over; the other stays stored and is farmed like any other, and the popup
  leaves it out only while Completed would list it (`isRemovedFromCompleted`), so a change of
  choices that leaves it a reward to farm brings it back to the Queue.
  Expired orders by end time
  (`completedTabOrder` in `viewModels.ts`). Both are newest first.
- **Things that already happened (#599):** a claim or a tab change is recorded even after its
  operation was superseded. A watch decision commits only while its selection is current and nothing
  it depended on changed; see "Scheduler tick effects".
- **Settings:** every write is `commitSettings(update)`. `update` computes the patch from the
  settings read once inside the settings lock, and the result carries each touched platform's effect:
  `discovery` or `selection`. Discovery-lane and selection invalidation follow the effect, anything
  unclassified counts as `discovery`, and `saveSettings` and `updateIdleWatchlist` pick their tick
  trigger from it (`settingsTickTrigger`).
- **Publication:** operational activity and notifications are collected with the operation and
  reported only once its commit is accepted or found already stored. A stale commit, a storage failure
  or a cancelled operation publishes none of it (`backgroundController/reporting.test.ts`,
  `claims.test.ts`). Kick transport diagnostics (`kick_fetch_route`, `kick_fetch_summary`,
  `kick_fetch_lifecycle_failed`) are the documented exception: `routeDiagnosticEmitter` reports them
  as they happen, because they describe transport work that happened whether or not its operation
  commits ("route evidence independent of state publication").
- **After-commit hooks:** `controller.onCommit(hook)` registers a hook called once per accepted
  settings or state commit, in registration order, with the committed change (`CommittedChange`).
  Hooks run after the locks guarding the commit are released. A hook that changes state makes its
  own commit, which is queued, never nested. They are a plain ordered list, not an event bus, and do
  not rely on storage change events, which the CLI does not have. Hooks queue per platform: a state
  commit's hooks run in commit order behind earlier commits to the platforms it wrote, and a
  settings commit's behind every platform's, so a Twitch hook that is still stopping an observer
  never holds up Kick. `settleCommitHooks(platforms)` waits for them.
- **Auth transitions (#595)** are commits. The channel-points push (and its job and push claims)
  and the discovery-signal observers stop from their own commit hooks when the commit leaves the
  platform's auth unhealthy. A hook acts on the commit it observes even if auth was restored since,
  so an account change (invalidate, then a healthy recheck for the new viewer) always ends the old
  viewer's work; an observer restarted in between is started again by the next reconcile. No
  dependent needs a synchronous auth answer yet, so the service exposes no readiness query. The host's `invalidateAuthHealth` and `checkAuthHealth`, and a tick
  after its auth refresh, wait for the platform's hooks, so the stops still finish first. The
  auth service does not reference its dependents; it still closes discovery-signal admission
  synchronously on invalidation (`reserveDiscoverySignalAuthRefresh`), which must happen before its
  first await and so cannot wait for a hook. The Twitch Extensions lane (#594) moves onto hooks
  next; #594 replaces the extension host's `storage.onChanged` diffing, and
  its Twitch-cookie `forgetCompletion` wrapper, with a hook on its settings and Twitch state
  changes. Playback clock updates and fresh manual-watch renewals leave the provider
  host alone when authority and target are unchanged. Renewals after expiry, ticks
  and heartbeat results still reconcile (`twitchExtensionCommitHook.test.ts`).
- **Playback control reads** use the optional `StoragePort.loadPlaybackSession` to
  read only status and tab id under the extension storage lock. A cold read still
  migrates state. A warm read never exposes a cache reference or clones the campaigns
  (`storageCache.test.ts`). Other hosts fall back to `loadState`.
- **Manual watch (#596)** is a pure query, `recentManualWatch` / `hasRecentManualWatch` /
  `pausedForManualWatch` in `core/manualWatch.ts`, that the scheduler, the claim jobs, channel
  points and the Twitch Extensions host read; only the manual-watch service writes the records.
  The service refuses telemetry from a tab that was removed, whoever closed it, so a
  late report cannot bring back the manual watch the close ended. Its commits reach dependents through hooks: tick admission ticks a platform whose
  manual watch started or ended, judging both sides at the commit's `committedAt`, and the
  discovery-signal observer stops when a commit takes its session from watching to anything else
  (a manual tab close pausing it). Ad focus on telemetry follows the committed session after the
  lock is released, and is skipped once a host reset or shutdown has closed the observers. The tab
  events and playback telemetry resolve once the platform's hooks have run.
- **Settings reactions (#695)** are hooks too. A settings commit's `CommittedChange` carries the
  saved `patch`, each platform's effect and a `startup` flag. Each service reacts to the save from its
  own hook, after the save:
  - claims abort the claim-only work the settings made ineligible, and a patch that switches a
    platform off ends its post-claim handoff and its reads of a reward about to be full;
  - the Kick runtime and channel points abort their ineligible challenge and channel-points claims;
  - discovery signals follow a patch that switches a platform off or on: blocked and stopped, or
    unblocked.

  Hooks run in registration order, which `createBackgroundController` fixes: heartbeat, channel
  points, the Kick runtime, claims, discovery signals, tick admission, then the host's own hooks
  (the extension's Twitch Extensions hook). The startup reconcile's save (`normalizeStartupSettings`)
  is marked `startup`, and services ignore it: startup is a host event that `lifecycle.ts` brings up
  itself. Shutdown and reset are host events too, so `lifecycle.ts` still calls every service
  directly, as the facade's host-facing wiring.

  `commitSettings` does not wait for these hooks. A commit's hooks wait for every operation queued
  on the settings lock when it committed, so a save that waited for its own hooks would deadlock
  with a caller's next save. The platform switch waits for the platform's hooks once its own
  transition is known to be current, before its follow-up tick, so that tick reconciles the
  observer with the block already lifted.

  These calls stay in the settings lock, before the save is visible, on purpose:
  - **Discovery and selection invalidation** (`invalidateDiscoveryLane`, `invalidateSelection`): a
    tick that reads the new settings must never select from discovery or a selection made under the
    old ones. The same synchronous invalidation runs where auth is invalidated, where a heartbeat
    outcome changes selection (in its commit's `afterSave`) and where playback telemetry changes
    health.
  - **Pending-tick cancellation** (`cancelPendingTick`) for a platform the save left switched off: as
    a hook it could also discard a trigger requested after the save, such as the platform switch's
    own follow-up tick.
  - `markPlatformsStarting` stays with the platform switch (guarded by the switch's transition
    check below), `resumeFarmingAfterManualClose`, and `handleStartup` before the startup resume
    tick. It skips platforms that are disabled, already watching, or held by a manual-close pause.
- **Platform policy (#696).** Settings transitions and tick coordination are platform-neutral: no
  Twitch or Kick decision, which `engineBoundary.test.ts` enforces for `authHealth.ts`,
  `stateTransaction.ts`, `stateCommit.ts`, `tickAdmission.ts`, `tickRun.ts`, `tickCommit.ts`,
  `tickEffects.ts` and `settingsTransitions.ts`. Platform-keyed data (`PLATFORMS` loops, lock and
  lane tables) is allowed. A platform's own service registers its policy in the controller's
  `PlatformPolicySlice`, and only Twitch integrity registers any:
  - **Tick readiness:** before a tick farms Twitch, integrity prepares its token; a platform that
    is not ready is kept out of the tick. Readiness first asks the credentials port: with no
    Twitch session it mints nothing and holds nothing back, so the auth probe reports
    `missing_credentials` on that same tick instead of after a page context times out. A lookup
    that fails, or has not answered within five seconds, is treated as unknown and readiness
    prepares the token as before.
  - **Switch transition:** integrity owns the Twitch switch's transition generation. A later switch,
    shutdown or reset supersedes it, and the switch stops before marking the platform starting or
    ticking once it is not current. A platform with no transition is always current.
  - **Settings-commit participant:** a service that must take part in a settings commit, not only
    react to it. Integrity joins every commit before the lock (holding off its work when the
    caller's intent disables Twitch), again in the lock before the save (holding off when the
    commit disables Twitch), and ends its turn after the settings jobs are rescheduled (or after
    the save failed). It then reconciles its lifecycle and schedule if Twitch's enabled flag
    changed, or if a held disable failed to save, and releases the hold. A hook would run too late
    for the hold, and could not tell which save's hold to release.
- **Tick conclusions (#695).** The discovery-signal observers and the Twitch channel-points push
  follow each tick from their own `onTickConcluded` hooks, not from calls in `tickRun.ts`. A tick
  that commits its decision (accepted, or found already stored) builds a `TickConclusion` under
  its platform lock, with the committed state, its settings and adapters, its signal and each
  observer's epoch as of the commit. It publishes the conclusion once its other follow-ups
  (heartbeat publication, ad focus, the cycle observation) are done. The hooks queue on the
  platform's lane behind every commit hook queued so far, so a stop committed in the meantime runs
  first and bumps the epoch the reconcile then backs off from. A superseded or failed tick
  concludes nothing. A hook starts its reconcile and hands the promise back
  (`TickConclusion.follow`) instead of awaiting it, because an observer opening its socket must not
  hold up later hooks on the lane. The tick waits for those promises, as it waited for the
  reconcilers it used to call itself. Conclusions are a separate registry from `onCommit`: a tick
  whose commit writes nothing still concludes, while an unchanged commit notifies no commit hook.

The test suite enforces the model. The characterization and contract harnesses give the controller
a lock tracker (`tests/helpers/lockTracker.ts`, backed by `AsyncLocalStorage`) and guard every
provider, tab and timer port. A test fails when a lock is taken out of order, a commit nests in a
commit, or a port is called while a lock is held. The lock queues are written with `await` and a
release promise rather than `.then()` chains, so the tracker's `AsyncLocalStorage` context and the
violation's async stack trace follow the operation. `stateTransaction.test.ts`
covers the rules themselves, including an unlisted call site failing and hook ordering.

### Scheduler tick effects (#599)

The scheduler tick decides; it performs nothing. `decidePlatformTick` (`core/scheduler.ts`) is an
async generator per platform. Its inputs are plain values: the state and settings, the committed
discovery (`complete`, or incomplete and possibly `discarded`), the prepared selection, an in-memory
view of the discovery snapshot to select channels from (`selectionAdapterFromDiscoverySnapshot`),
and declared capabilities (tabless, Kick challenges, channel points). It never calls an adapter, a
port or the tab module. Each side effect it needs is yielded as a typed `SchedulerEffect`:

| Effect | Owner and handler |
| --- | --- |
| `claimRewards` | The claim service (#597): `registerRewardClaimEffect`, which runs `claimReadyRewards` (`core/rewardClaims.ts`) with the `RewardClaimGuard`s it shares with the drop-claim job and manual claims |
| `claimChannelPoints` | The channel-points service (#590): `registerChannelPointsClaimEffect` |
| `claimChallenges` | The Kick runtime (#588): `registerKickRuntimeEffects`, which shares its `KickChallengeClaimGate` with the job |
| `openWatchTab`, `stopWatchTab` | Manual watch (#591): `registerWatchTabEffects`, through the host's `WatchTabPort` (`tabs.watch.open` / `stop`). Without the port, opening throws and stopping does nothing |
| `releasePageContexts` | The Kick runtime (#588): through the host's `PageContextPort` (`tabs.pageContexts.release`), or only forgetting the contexts without one |
| `selectSupplementalTarget` | `supplementalSources.ts` (#591): `registerSupplementalTargetEffect`, through the host's supplemental-sources port, for Twitch only |

The yielded effects in order are the tick's plan. It is produced incrementally rather than returned
at once, because later decisions depend on earlier results. A claim can satisfy the next reward's
precondition, which the same tick then selects. A new tab is closed again if the selection went
stale while it opened. A failed effect is thrown back at its `yield`, so the tick's own `catch`
still decides what it means: an authentication error suspends the platform and a watch-tab failure
is a `platform_error` with backoff. `EffectExecutor` (`core/effectExecutor.ts`) maps each effect
type to exactly one handler and throws when a second one registers. `createTickEffectExecutor`
starts empty: each owning service registers its handlers, binding the host ports they use, and the
tick composes them once per controller. No interim handler remains (#591).
`runSchedulerTickEffects` drives the platforms in order, running each yielded effect through the
executor, and reads back the page contexts from the controller's tab registry. Before readiness
or auth can reach a provider, `managedPageContexts.ts` hydrates ownership and synchronizes the
persisted managed-tab breaker. Standalone probes and browser acquisitions use the same preparation
path. The tick updates the breaker mirror only after its state commits.

`runTick` runs a tick in four steps:
1. **Under the platform lock:** read the settings and state, and settle the prepared selections.
2. **With no lock held:** run the tick and its effects. Telemetry, heartbeats, tab events, claims
   and auth transitions commit meanwhile rather than queueing behind the tick.
3. **Under the platform lock again:** rebase the result on the stored state (`rebaseTickState`,
   `tickCommit.ts`), then reconcile watchers and observers and publish, as before.
4. **With no lock held again (#598):** apply ad focus for the committed sessions, and hand the
   cycle's outcome (`TickCycleOutcome`: committed with the platforms whose discovery completed, or
   a persisted failure) to `observeTickCycle`. The Kick runtime (#588) runs page-context recovery
   from it: direct successes count only for a committed cycle whose discovery completed and whose
   session has no error checks. It re-reads the latest state under the platform lock before it
   persists a changed page context. Every tick ends with `endTickCycle`, which drops route evidence
   no committed cycle took, so the tick commit path has no Kick-specific branch. Host reset works the same way: it clears the registry and
   storage under its locks, then closes the tabs the old state held.

The rebase is a three-way merge per platform-owned key:
- a key only another writer changed keeps that writer's value, as if it had run after the tick;
- a key only the tick changed takes the tick's;
- when both changed a key:
  - playback telemetry is re-applied on top of the tick's session when the tick still watches the
    same tab;
  - heartbeat fields stay with the heartbeat's commit;
  - the other writer's claims carry into the tick's inventory;
  - the newest challenge poll stamp wins;
  - critical health keeps the tick's observation and incorporates page-context opens and rejections
    committed during its effects, including the open breadcrumbs and any committed flag. An open
    breaker on either side stays open, and the combined open counts can also trip it. A concurrent
    dismissal supersedes the tick's observation;
  - the live registry supplies managed page-context ownership at publication;
  - anything else is a conflict.

On a conflict, or when the selection went stale, the decision is dropped. `tickEffectFacts` still
records the rewards the tick claimed, its Kick challenge poll stamp (newest wins, #588) and the
managed tab it closed. The opening registry holds the full managed handle until commit or
cleanup. After releasing the lock, the tick forces cleanup of any tab only the discarded decision
opened, even with auto-close off. The release records the open for churn detection. If the tick already closed the tab, the discarded tick records that open instead. A refused close persists as `pendingClose` before the next tick. A conflict also requests a `tick_superseded` follow-up
tick, which re-selects from the discovery already held. An aborted tick (reset, shutdown) discards its decision but still runs tab cleanup.

With the tick unlocked, the claim jobs no longer queue behind it, so every claim path reserves first
and skips while another path holds the reservation: rewards per id (`RewardClaimGuard`: the tick, the
drop-claim job and `claimRewardNow`), and one Kick challenge claim and one channel-points claim at a
time. A channel-points push names one specific claim, so it waits for a running claim instead of
skipping, as it used to wait behind the tick's lock. The channel-points job and push claims take no
lock either (#590): one `ChannelPointsClaimGate` covers the tick, the job and the push, and push
claims run one at a time from their own queue, so a job fire during a tick's claim sends nothing and
Twitch farming never waits on a claim. The [second Watchlist channel](#second-watchlist-channel-1458)
claims through a gate of its own, after the farmed channel's claims. An aborted tick starts no further effect:
`driveEffects` checks the tick's signal before each one. The in-tick `refreshCampaigns` fallback is gone: discovery reaches the tick only through the
committed snapshot lane.

### Claim failure model (#597)

There is no local claim journal: the provider's inventory is the source of truth. Recording a claim
intent before sending would not help, because after a crash the engine still could not tell whether
the request reached the provider.

- **Within one process**, the claim service's `RewardClaimGuard`s allow one request per reward
  across overlapping ticks, manual claims, the drop-claim job and the handoff loop. A reward whose
  claim succeeded stays reserved until its claimer's commit has landed, however that ends (the tick
  releases its rewards when it ends, committed, superseded or aborted), since until then storage
  still shows it claimable to everyone else. Every path sends with no lock held and then commits its
  result onto the latest state:
  `preserveClaimedRewards` keeps a claim another path committed meanwhile, and a manual claim marks
  only its own reward.
- **Cancellation:** disabling claims, a reset or a shutdown aborts the drop-claim job's runs and
  the post-claim handoff, and so does a commit that leaves the platform's authentication unhealthy
  (an after-commit hook). A claim cancelled before it was sent records nothing. A claim the provider
  had already accepted is still committed and published once, except on shutdown or reset, which
  write nothing; the inventory re-read then records it. Ticks are aborted only by shutdown and reset.
- **Across a restart**, the process may have stopped after the provider accepted a claim and before
  the state was saved. On restart the reward is still unclaimed locally and nothing was published
  for it. The next discovery re-reads the provider's inventory before any claim runs. A reward the
  provider reports as claimed is no longer claim-ready, so no request is sent, and it is recorded as
  claimed without publishing activity.
- **If a reward is sent again anyway** (inventory still stale), it depends on the platform:
  - **Twitch:** Twitch answers `DROP_INSTANCE_ALREADY_CLAIMED`, or `ELIGIBLE_FOR_ALL` with the
    drop's id in `dropType` (seen live on 2026-11-02), and `claimReward` treats both as success, so
    the claim publishes its activity and notification once, from the new process.
- **A claim Twitch accepts without granting anything** (#964): for a campaign whose game account is
  not linked, Twitch also answers `ELIGIBLE_FOR_ALL`, but with an empty `dropType.id`, which is the
  signal `claimReward` reads. It ignores `isUserAccountConnected`, which may be false for drops that
  need no game link and still grant. #946 keeps such campaigns from being claimed when the inventory says they are
  unlinked. A campaign known only through `AvailableDrops` has no link state, so it is tried once.
  `claimReward` then returns false with `link_required` guidance, so the claim loop stays quiet, and
  `TwitchDiscoveryState` records the refusal. `isClaimReady` holds the campaign's claims back for
  15 minutes, so a still-unlinked account sends one claim per window, not one per tick. Reward-campaign
  (sitewide) group claims keep their status-only check; their payload has not been observed.
  - **Kick:** Kick's answer to a duplicate claim has not been observed. Since #606 a definitive 4xx
    from `drops/claim` is rethrown from the background transport without a page-tab retry, and
    `claimReward` classifies it as `link_required` only when `campaign.accountLinked === false`;
    otherwise it is a claim failure. Record the observed response here once seen.

### Claiming a reward as it fills up

A poll right after a reward's last minute is luck, and the next reward only starts after the claim. So
the claim service, from a tick hook, works out when the watched reward can be full at the earliest: a
minute before its remaining minutes are over, since platforms report whole minutes. If that is before
the next poll it arms a one-shot job (`lurkloot.reward-due.<platform>`), or starts at once when it is
now. `runRewardDue` then reads the reward's minutes through `PlatformAdapter.readWatchedMinutes`, one
small request that never opens a tab, and asks for one ordinary tick (`reward_due`) once it is full.

- **The tick claims, not the reads.** A refused claim is retried by the polls, as always.
- **Limits.** The post-claim handoff's switch, interval and time limit apply, and both loops share
  `checkUntil`. The time limit starts a minute after the first moment the reward can be full, counted
  from the tick that stored its minutes (`rewardReadsEnd`): a job that runs late gets no more time, and
  a read still open at the limit is aborted. A reward gets its reads once per process. One whose minutes credit nothing has a campaign hold (#1448), which is
  stored, so it gets no more from a worker that keeps restarting either.
- **Failures.** A failed read, or one that does not name the reward, ends the reads until the next
  reward. A platform in backoff is not `watching`, so nothing is read. No read is sent while the
  platform has a tick running or waiting.
- **Stops.** Each read starts from the stored settings and state, so a pause, a manual watch, a claim,
  a switch of reward or a changed setting ends the loop. `abortClaimHandoffs` ends it at once.
- **The tick is no stall reading.** It comes seconds after another reading, so the selection judges the
  session without the last minutes (`judgedSession` in `discovery.ts`, also in the selection's cache
  key): finding them unchanged never counts toward leaving the channel. Finding them higher does end a
  stall, as in any tick.

### Tabless heartbeat coordinator (#586)

`heartbeat.ts` owns each platform's tabless watcher, heartbeat lane, generation high-water mark and
publication lease, and the watch job both hosts fire. No lock is held while a watcher starts, stops
or sends a heartbeat.

- **The watch job's period follows the watchers.** It runs every minute, the health commit cadence.
  While a published watcher has a `sustain` poll (Twitch HLS) it runs every 30 seconds, so a
  suspended service worker still polls between commits; a wake that is not due for a commit runs
  only that poll. The period is re-ensured only when it changes, because ensuring restarts it.
- **A new watch polls once at once.** The first heartbeat of a new context is due a minute after the
  tick that chose it, and the watch job adds up to 30 seconds. So after publishing a watch whose
  session had no matching cadence, the coordinator calls the watcher's `prime` in the background.
  The tick does not wait for it. A context restored with its cadence, by a tick or by restart
  recovery, is not primed, so a worker that keeps dying adds no requests. The poll commits no
  health, sends no minute event and claims no points credit. If it fails, the watcher returns to
  the state `start` left it in, and the first heartbeat runs as if there had been no early poll.

- **Ticks reserve, then publish.** Inside its platform lock, a tick calls `reserveTablessWatchers`.
  That only does in-memory work: it allocates a new context's generation, stamps the cadence on the
  session the tick commits, constructs the watcher (no I/O) and takes a publication lease. After
  the commit, before any other follow-up, the tick publishes: it starts the new watcher, makes it
  the lane's context if the lease is still the lane's, and stops the one it replaced. A tick that
  does not commit, or is aborted, releases the reservation and starts nothing.
- **While a lease is pending**, heartbeats and restart recovery wait for it. A result for the
  context it replaces is stale at once, so it never waits on the tick's commit.
- **Restart recovery** reserves the lane, starts its watcher with no lane held, and publishes it
  only if nothing replaced the reservation meanwhile. A recovery that lost to a tick or to ownership
  cleanup stops its own watcher.
- **Tab fallback.** `fallsBackToTab` is the rule: a host with browser tabs, a session that is not
  tabless-only supplemental, and failures at `tablessFallbackFailureLimit`. When a watch-job
  heartbeat's failing result commits past it, the coordinator's commit hook checks that the context
  still owns the lane and the stored session, then ticks the platform in the background
  (`tabless_fallback`). The tick moves the watch to a tab through the watch-tab port. The job ends
  once the hook has run. A post-claim handoff's immediate heartbeat leaves the fallback to the next
  job or tick, as before.
- **A stream that ended.** A watcher whose platform has nothing else that reports the end of a stream
  sets `streamEnded` when it finds its channel offline (Kick's does; Twitch has its `stream-down`
  push). The coordinator then asks for one tick (`stream_offline`), once per watch and only while
  polls are more than a minute apart. That tick reads the channel itself and counts as one offline
  check, so `offlineRetryLimit` still decides, and a watcher that is wrong or flaps moves nothing.
  It is no reading of a stall: a `stream_offline` tick can come seconds after a poll, so minutes that
  stand still do not count in it (`judgedSession`).
- **Fallback expiry (#884).** The scheduler owns the fallback's lifetime. It stamps
  `tablessFallbackAt` and counts `tablessFallbackAttempts` for the channel. Once the fallback is
  older than `TABLESS_FALLBACK_RETRY_BASE_MS` (10 minutes) doubled per earlier attempt, the next tick
  retries tabless for the same channel with fresh heartbeat counters. The fallback that reaches
  `TABLESS_FALLBACK_MAX_ATTEMPTS` (three) is final, so a tabless watch that keeps failing settles on
  its tab after three opens. A healthy heartbeat, a channel switch or a cleared session resets the
  count. `heartbeat.test.ts` ("tab fallback expiry") drives six hours of failing heartbeats and
  asserts the opens stop.

### Host ports and jobs (#593)

Both hosts build the controller from `BackgroundHostPorts` (`hostPorts.ts`), not from a flat list
of optional hooks:

| Port | Extension | CLI |
| --- | --- | --- |
| `storage` | `browser.storage.local` | JSON or SQLite runtime storage, settings through an injectable `AccountsSettingsStore`, with each account's own: under `run` the config file's, never written; under `serve` the config-file store (`src/settingsStore.ts`, #1000), which saves them to `config.json` (see "CLI settings") |
| `events` | Activity store (IndexedDB), OS notifications, locale catalogs | The logger and bounded activity and diagnostics histories |
| `jobs` | `browser.alarms` (`src/core/jobs.ts`) | Node timers (`src/runtime/jobs.ts`) |
| `adapters` | Browser transports and compatibility resolution | Node transports |
| `credentials` | Cookie observation | The file/env credential store |
| `tabs` (`watch`: `WatchTabPort`, `pageContexts`: `PageContextPort`, which also carries page-context recovery), `tabRegistry` | Browser tabs. Watch tabs are the host's, not `PlatformAdapter`'s (#598) | Absent: every watch is tabless |
| `twitch.integrity` | Page capture | Absent |
| `twitch.supplementalSources` | Twitch Extensions host | Same host, with Node transports and config-based opt-in |
| `notifications` (capability `notificationChannels`, #1214) | Absent: the extensions send to no notification channel | Node's `fetch` |

Each host passes a static `capabilities` object (`EXTENSION_CAPABILITIES`, `CLI_CAPABILITIES`),
written by hand. `createBackgroundController` throws `HostCapabilityMismatchError` when a
capability's ports are present without the capability or the other way round, so a missing port
never switches a feature off silently. A setting that needs a capability the host lacks
(`tablessMode: false` or `pauseOnManualWatch` without browser tabs) is reported once per
controller as an English diagnostic, with no platform, and changes nothing else.

Host-wide flags cannot see a gap in one platform's adapter (the CLI declares `chatPresence`,
but its Kick adapter on the `http` transport has no presence client), so per-platform settings
are also checked against the adapter the tick built (#1090).
`packages/core/src/background/adapterSettings.ts` owns the
table: `ADAPTER_BACKED_SETTINGS` names each per-platform field whose effect needs an adapter
feature some host lacks (`alwaysEnterChat` → chat presence; `channelPointsPushClaim` and
`joinRaids` → the push connection; `watchStreakDefault`, `watchStreakChannels` and
`watchlistSecondChannel` → the watch streak source). Every
candidate must differ from the platform's shared default and still request the feature.
`adapterOffers` reads the feature from the built adapter (`createChatPresenceClient`,
`createChannelPointsPushController`, …). `autoClaimChannelPoints` and `autoClaimChallenges`
also need adapter features, but every real adapter offers them, so they stay out of the
runtime table (controller-test fakes lack them) and the CLI guard maps them itself.
`tickCapabilities` reads the same helper.

After the auth probe, `reportUnsupportedSettings` checks the current tick's built adapters via
`TickAdapterHandle.built`, which constructs none. It remembers only warnings it emitted.
A key supported in an earlier tick can warn when a subsequent adapter lacks its feature.
It warns once per key per controller lifetime, even if support returns and is lost again.
The diagnostic carries its platform, as in “Kick on this host cannot join channel chat, so
platform.kick.alwaysEnterChat has no effect”. The tick owns this warning.

`packages/cli/tests/inertSettings.test.ts` maps every CLI setting to how it takes effect.
For adapter-backed settings the guard uses the production transports and checks every
Twitch sign-in (web, Android, Smart TV) on every transport (`http`, `impersonate`, `impit`, `cycletls`), plus Kick on
each transport. `KNOWN_GAPS` lists each missing feature with its issue and the cases
where it is missing. Narrow a row's cases when support lands for some combinations,
and remove the row when all its cases gain support. The Kick chat gap applies to
`kick/http` (#1099).
The guard fails for unexpected gaps and stale exceptions. It also checks
that changed values requesting a missing feature produce a warning.

Without `browserTabs`, the watch surface is derived rather than configured: the tick passes
`watchTabs: false` in each platform's `PlatformTickCapabilities`, so the scheduler always watches
tabless, and heartbeat failures never fall back to a tab. Neither do a tabless-only supplemental
session's (Twitch Extensions), on any host: the heartbeat coordinator owns both rules
(`fallsBackToTab`), and the scheduler always watches such a session tabless. The scheduler's
no-progress check still rotates a channel whose watch accrues nothing. The CLI accepts a config
that sets `tablessMode` and ignores it with a warning.

The job scheduler port is the only way the engine schedules work. `jobs.ts` documents its
semantics, and both implementations keep them: a minimum period (`MIN_JOB_PERIOD_MINUTES`), ensure
replaces a job and restarts its period, cancel is idempotent, a one-shot job is gone once it fires,
a suspended host fires once on wake rather than once per missed period, and a job can fire again
while its last run is still going, so the services coalesce their own runs (tick admission,
heartbeat lanes). Alarms survive a service-worker restart; Node timers do not, so the CLI
re-ensures its jobs on every start, through the startup reconciliation below.

`BACKGROUND_JOBS` lists every job and the capability it needs. A job whose capability the host
lacks is inert: ensuring it schedules nothing and a fire of it does nothing. On the CLI that covers
the manual-watch claim jobs and Kick challenges (browser tabs) and the integrity refresh (integrity
capture). The one-minute channel-points job runs on both hosts (#590); the CLI used to claim channel
points only at poll cadence. The one-minute account-progress, Watchlist status and
watch-streak jobs run on both hosts too. The
host delivers fires to `controller.runJob(name)`. Since #591 that includes the CLI's tick jobs: it has
no tick driver of its own. A disabled platform's tick cleans up its state, as it always did on the
extension, and logs "Platform disabled" once, when it becomes disabled. The CLI logs subscription
waits from an after-commit hook, and once at startup for waits already stored.

Both hosts run one restart reconciliation, `reconcileStartup`, when their process starts: the
extension on browser startup (inside `handleStartup`), the CLI on every process start before its
first heartbeat and ticks. It aborts claim handoffs, re-ensures the jobs, releases the heartbeat
ownership the previous process held, pauses the sessions it left watching (`runtime_restart`),
releases its tabs, and normalizes the settings. A leftover watch tab that still shows its channel but
that the browser would not close (`WatchTabPort.closeManaged` returns it) goes back into
`managedWatchTabs` and its session, unless another tick has taken a watch tab since. The next tick that
watches in a tab then reuses it instead of opening a second one beside it. A tick that stops the watch
instead (idle, tabless, platform off) retries the close and keeps the handle until it succeeds.
Host reset also restores any surviving managed handles before it admits ticks again. A tab that shows another page is not taken back, because tab ids from before a browser
restart can belong to the user's tabs. It does not resume farming: the extension's
`handleStartup` then marks auto-resuming platforms `starting` before ticking (or refreshes auth
health), and the CLI fires its tick jobs. The
CLI pins `autoStartDropFarming` to true, since it always resumes its enabled platforms and the
reconciliation would otherwise switch them off. Before #593, a CLI restart skipped all of this and
let heartbeat recovery resume the previous watch from its persisted cadence.

### CLI settings (#976, #1322)

In the CLI each account has its own value of some settings, and the rest are shared by every
account. `SETTING_SCOPES` in `packages/shared/src/settingScopes.ts` is the one table that says which:
`account` (`autoClaim`, `priorityMode`, everything in `platform.<p>` and so on), `all`, `extension`
for what the CLI pins, or `old-layout` for `idleWatchlistFallbackOnly`, which is only read from old
configs. `twitchExtensions` belongs to Twitch accounts alone. The table is typed over
`EngineSettings`, so a new engine setting without a scope fails the typecheck, and
`packages/cli/tests/settingScopes.test.ts` checks that every key the CLI accepts has one. There are no
layers: a key an account does not set has the default, never another account's value.

`config.json` has two layouts. With `accounts`, `settings` holds the shared settings and each account
has a flat entry under its id. Without it, the file has the old layout: one `settings` block, whose
per-account values apply to the accounts `twitch` and `kick`, while any other account has the defaults.
Both stay valid. `packages/cli/src/settingsDocument.ts` reads either into one `CliSettingsDocument`
(`CliConfig.document`), and nothing after it depends on the layout. `composeAccountSettings` makes one
account's settings from it, in the shape an engine takes, with the other platform at its defaults and
off. `run`, `serve`, `discover` and `diagnostics export` compose per account.

The CLI settings store, `createAccountsConfigStore` (`packages/cli/src/settingsStore.ts`, #976), is
what `serve` (#975) reads and saves settings with, through the settings hub below. It maps engine
settings back to the CLI schema with `engineToCliSettings`, validates them with the rules
`validate-config` uses, and edits `config.json` through a temporary file in the same directory and a
rename, keeping the file mode, key order, `transport` and `authDir` as written, and the comments except
in the two cases below. A field the CLI schema has no key for is saved only while it holds the value
`toEngineSettings` gives it
(`tablessMode`, the pinned `pauseOnManualWatch` and `autoStartDropFarming`); any other value, or an
extension-only field such as `muteFarmingTabs`, is rejected with `CliSettingsStoreError` and the file is
left untouched. So is a setting the account has no place for: the other platform's, or
`twitchExtensions` on a Kick account.
The store also provides `applyPatch` for the controller's `applySettingsPatch` (#1000): it layers the
patch over the current settings with the shared `overlaySettingsPatch` (the same overlay the
extension's `applySettingsPatch` normalizes), then runs the result through `engineToCliSettings`, so
the patch is checked by the rules a save uses rather than a second copy of them. Where the extension
normalizes silently, the CLI rejects: a value the patch sets must come back from the CLI rules as
given, so a wrong type, an out-of-range number or an unknown choice is `invalid` instead of being
clamped or defaulted. A rejected patch throws inside the settings commit before anything is saved,
and a save that fails leaves the file as it was; the controller has no settings of its own beyond
what `load` returns, so in both cases its settings stay unchanged. `load` re-parses the file only
when its inode, size or modification time changed, so a save or a hand edit is seen on the next
call. `run` never uses the store. `config import` and `auth remove` write the file through the
store's `update`, so every write is atomic, and nothing else writes it once `loadConfig` has created it
from `defaultConfigJsonc()`, in the `accounts` layout. `packages/cli/tests/accountBoundary.test.ts`
guards that.

These commands run beside a `serve`, so the file has several writers in different processes, and an
editor. Two rules keep them from undoing each other
(`packages/cli/tests/settingsStoreRaces.test.ts`):

- **A write never replaces a version of the file it has not read.** Right before the rename, `update`
  checks that the file still has the bytes the change was based on. If not, it runs the change again on
  the new file, a limited number of times, and then rejects with `config_busy`. A `change` given to
  `update` may therefore run more than once. A write that lands in the moment between the check and the
  rename is still lost. There is no lock file, because one left behind by a crash would stop every save.
- **A save names what changed.** `save` takes a patch and not complete settings, so every other value is
  the file's own at that moment, whoever wrote it. The settings hub works the patch out from what the
  engine last loaded.

`auth remove` takes the account off the list first and then deletes its entry. A `serve` that still has
its engine shows that engine the defaults from then on, and stops it at its next look at the list,
within seconds. Nothing the engine saves in between brings the old entry back: a shared setting leaves
the account without one, and a change of its own setting writes that value alone.

`packages/cli/src/settingsTransfer.ts` is the export and import. A full file has the format the
extension shares, which holds one set of settings per platform and one value of each per-account
setting outside `platform`. It is used while every platform has one account and the two agree on
those values. An account's file has its own `kind`, `lurkloot-account-settings`, which the extension
refuses, and holds that account's settings only. Both are parsed by `parseSettingsDocument`, so they
follow the config's rules, and neither carries anything in `UNEXPORTED_SETTING_KEYS`. The accounts
come from `farmAccounts`, whose placeholders let the commands work before the first sign-in
(`packages/cli/tests/settingsTransfer.test.ts`). An entry no account has is kept and gets a warning
from `validate-config`, `run` and `serve`.

A file in the old layout keeps it until a write needs the other one, because an account's own setting
or the set of entries changes. That write moves the per-account keys from `settings` to the entries
`twitch` and `kick` and keeps the file as it was, byte for byte, as `config.json.bak`, or as
`config.json.bak-2` and so on when something else has the name. The copy is on disk before the config is
replaced, and gets its name after, so a conversion that fails or starts over leaves no backup. Only the
owner can read it, whatever it holds: a webhook in a comment or under a key written twice is not among
the parsed settings. The writer logs where the copy is. Three
rules hold for every write: the edited text is parsed back and must give exactly the wanted document,
entries of unknown accounts included; an entry that does not change keeps its text; and a key written
twice counts as its last value, as it does for the parser. The text edits are in
`packages/cli/src/jsoncEdit.ts`, which removes a property together with its own comments only.

Comments are lost in two cases. A setting that moves to `accounts` leaves its comments behind, in the
backup only. A change of a shared setting in an old-layout file that is not in the current schema form
(an older `schemaVersion`, or none) writes every setting in that form, without a backup: the other
comments stay, but those of a renamed or removed key go with it.

An older version refuses a file with `accounts`, so going back to one needs the backup.

`packages/cli/tests/settingsStore.test.ts` guards the round trip for every CLI key in both layouts, the
patch rules, the rejections, the conversion, the atomic write and the run boundary, including a `run`
loop that receives settings messages and never writes the file; `packages/cli/tests/serve.test.ts`
drives each settings message over HTTP. `packages/cli/tests/guideConfigExamples.test.ts` loads every
`config.json` example of the user guide, checks that it fits a file with `accounts`, and saves it.

`createSettingsHub` (`packages/cli/src/runtime/settingsHub.ts`) lets several engines, one per
account, use one settings store, through the supervisor (see "CLI control plane"). The scope table
decides what counts as shared. It keeps these invariants, which
`packages/cli/tests/settingsHub.test.ts` guards:

- **Views.** Each controller gets `view(id, platform)`, which shows that account's settings. A change
  of a setting the account has for itself, a pause included, never reaches another account.
- **A save writes only what its engine changed**, compared with the settings it patched or last
  loaded, so it never puts back another engine's older shared value, or anything another process has
  changed since.
- **One message at a time.** `write` runs a message that may save settings, then gives the changed
  shared keys to every other registered engine through `adopt`. Until an engine saves them, its view
  shows the old values, because `commitSettings` works out its reactions from that difference. The
  adoptions save through the views too, but start no further round, and write nothing of what was
  adopted: it is in the store already, or a later edit has replaced it. An engine that fails to adopt
  is logged by key name, never by value, and loads the new values from then on.
- **One tick request is enough.** A `saveSettings` message with `tickAfterSave` and without
  `tickAfterSavePlatforms` has every other engine adopt with `tickAfterSave` too, also one with
  nothing to adopt. Core then picks each engine's tick reason from what changed for it.
- **No waiting on itself.** A view's loads and saves queue only behind other reads and saves of the
  document, never behind `write`, so an engine can use its store inside a message or an adoption.
  Calling `write` from inside either would wait for itself.
- **No engine keeps the queue.** A message or an adoption holds it for `SETTINGS_TURN_MS` at most, and
  not at all once its engine unregisters. A message that takes longer is still answered. An adoption
  that takes longer is refused when it finally applies its patch, so it cannot undo a later change.

### CLI control plane (#975)

`lurkloot run` and `lurkloot serve` share one loop, `runLoop` (`packages/cli/src/runtime/run.ts`).
`serve` passes a `startHost` hook that starts the HTTP control plane
(`packages/cli/src/runtime/controlPlane.ts`) once every account has an engine or failed to get one,
before startup reconciliation, and the loop closes it first on shutdown; `run` passes none and starts
no server (`packages/cli/tests/runNoServer.test.ts`). The control plane only forwards the popup's
`RuntimeMessage` contract to the engine of the account a request names, behind an explicit
allow-list of messages the CLI host supports.

The loop has three parts:

- **The account engine**, `createAccountEngine` (`packages/cli/src/runtime/accountEngine.ts`), is one
  controller with its jobs, Twitch Extension lane, diagnostics ring, subscription-wait reporter and
  transport. `open` restores diagnostics, `start` runs startup reconciliation and then the first
  jobs, and `stop` runs the teardown below once. `stop` is safe at any point, including during
  `open` or `start`, and nothing starts after it. `stopJobs` stops the timers alone, so the loop can
  close the host while messages are still answered. An engine never assumes it is the only one: it
  registers no process-wide handler, and it leaves the storage behind its documents open.
  During the first tick, snapshots show an enabled account as starting when the previous session
  still carries a restart or disabled pause. The stored pause prevents heartbeats on the old channel.
  Manual and scheduled pauses keep their own status.
  Its controller also ticks the platform the account is not on, switched off in its settings, so
  the engine drops every event about that platform. For the same reason core takes an engine's own
  platform being off for all of farming being off; `disabledReason.ts` turns that `automation_disabled`
  into `platform_disabled` in events, answers and the saved state, also when every platform is off.
- **The supervisor**, `createSupervisor` (`packages/cli/src/runtime/supervisor.ts`), runs one engine per
  account and follows the account list, which it reads again every five seconds and on `reconcile`.
- **`run.ts`** owns what exists once per process: signals, the host, opening and closing storage, and
  the settings hub, with the notification environment laid over the base settings store under it. It
  also builds each engine, with the account's id as its log label and a transport that has that
  account's credentials and platform only. What it built is released when the engine cannot be
  (`packages/cli/tests/runAccounts.test.ts`).

The accounts are `farmAccounts` (see the credential store below): every known one, and for a platform
with none a signed-out `placeholder`, whose id and engine the first sign-in takes over. An account
that signs in the same user as an older one of its platform **repeats** it: it has no engine, one
warning names both, and its sign-in and documents stay. `repeatedAccounts` in `accountRegistry.ts`
is the only rule for that. `auth status`, `discover` and `diagnostics export` apply it to what is
stored, the supervisor to what the checks find as well. `run`, `serve` and `discover` refuse
to start, before any file is created, when the registry cannot be read. `run` and `serve` also
refuse when the transport's library cannot be loaded (`assertTransportLoads`), because an engine
that fails is only tried again, which would make a broken install look like a running one. `run
--once` ticks every account once, and exits 1 when one of them could not. `discover` runs one pass
per account (`packages/cli/src/runtime/discover.ts`). A named pass exits 1 if that account is disabled, missing or a repeat.

The supervisor's invariants, which `packages/cli/tests/supervisor.test.ts` guards:

- **One engine per id.** A failed engine is stopped before its successor is created, 60 seconds
  later. If it cannot stop, the account stays off until Lurkloot restarts and shows as failed, also
  when its id leaves the list and comes back. An id that left the list gets no new engine until the
  old one has stopped. `stop` tries such an engine again with the others, and reports it.
- **One engine per user.** Which accounts may have an engine is worked out again in each pass, from the
  list and from what each account's own checks found. A check that finds another user, or that
  changes whether the sign-in works, asks for a pass. The user found stays known while later checks
  get no answer. The user the file has for an account an `SA_*` variable supplies never counts, and
  neither does one an earlier run found. When an account is removed, a replacement for the same
  platform user waits for its engine to stop and for outstanding manual claims to settle, even if
  the caller stopped waiting. A failed stop blocks takeover. Other users continue.
- **Only a lost sign-in lets the next account take over.** An account loses it when it is signed out or
  refused (`invalid_credentials`), and has it again at the next healthy check. A pause, an outage, a
  block and an engine that fails change nothing.
- **Two accounts of one user do not keep starting and stopping each other.** The first refusal counts at
  once. Each time a refused sign-in turns out to work after all, twice as many refusals in a row are
  needed, with no limit. A new sign-in, or an hour with no refusal since the first healthy check
  after the last one (`REFUSAL_MEMORY_MS`), makes it one again. So the newer account can start
  again and again only if the older one works for an hour in between, and otherwise after 1, 2, 4, 8
  and so on refusals. An account whose checks pass while the work after them is refused keeps
  farming, and the newer one stays off: the sign-in works. The tests drive two hours of ticks
  over this.
- **Accounts do not wait for each other.** Reading the list and matching the engines to it is one
  step without a break, so two passes never overlap. Creating, starting and stopping run per
  account. Documents that cannot be read fail their own account only. Engines of one platform start
  five seconds apart, for load only. A sign-in tick during startup shares that first scheduled tick.
- **A list that cannot be read changes nothing.** Running engines go on, with the credentials they
  last read, and one warning is logged. Only `open` rejects, naming the file, before it has touched
  any document.
- **Documents first.** No engine is created, and nothing is written for an account, before
  `seedAccount` succeeded. What a removed id left is deleted before that, and only while the id has
  no engine. `open`, every engine created and every removal judge by `documentOwner`. A removal time
  alone does not mean that the account is gone, because it stays after a new sign-in or an `SA_*`
  variable brought the id back. Without one, documents are never deleted.
- **One owner per resource.** The supervisor hands each engine its account's documents and its view
  of the settings. `createEngine` builds the rest, the activity history and transport included, and the
  engine's `stop` disposes of it. Whoever opened the storage closes it, after the supervisor's `stop`.
- **A removal can be waited for.** `remove` is for an account that was just taken off the list. It
  resolves once the engine has stopped and the documents are deleted, and rejects when either failed.
  An engine whose account left the list can save no settings any more, even one that will not stop.
- **Settings go through the hub.** `send` wraps the messages that may save settings in
  `SettingsHub.write`, and the engine adopts other accounts' changes as a `saveSettings` message. An
  engine leaves the hub first when it stops, and its unanswered messages reject.
- **The user of an account** comes from its engine's healthy sign-in check and is recorded once per change. A
  failure to save it is tried again with the next check. The adapters stamp a check when it begins, so
  one that began before a new sign-in is ignored.

`stopJobs` and `stop` work as on an engine, so the loop can close its host between them. `stop` ends
every wait, such as the start offset, and stops the engines side by side.

`packages/cli/tests/accountBoundary.test.ts` guards three ownership rules. Only
`accountRemoval.ts` requests removal from the registry. Storage cleanup is separate and can
retry after removal. Only the pause owner writes the remembered account list. The shared UI
can import control plane types, while the app UI owns the HTTP client.

**Pause all** (`packages/cli/src/runtime/pauseAll.ts`) belongs to the loop, like the storage and the
settings hub. It runs one request at a time, and the accounts of a request one after the other, each
with 30 seconds of its own. It switches an account with the `setPlatformEnabled` message the header's
switch sends. It alone writes the `pausedAccounts` document, the accounts it
paused. Placeholders and repeated accounts are left alone. `packages/cli/tests/pauseAll.test.ts`
guards its rules:

- The memory is on the disk before the first account is paused, so neither a crash nor a power cut on
  the way forgets one. Both storage backends sync each write of this document.
- An account leaves the memory when it is seen on and no pause sent to it can still be saved. That ends
  with the message itself, or once its engine has stopped, not with the wait for an answer. The hub
  reports every account it sees on, at each load and save, so no message type or edit of the config
  file has to be listed. That also puts the memory right after a crash, and a write that failed is
  tried again with the next report and before the storage closes.
- Pause all also pauses an account that an earlier Resume all may still switch on, and Resume all
  resumes one that an earlier Pause all may still pause.
- Manually resuming the last remembered account persists its id as `exhaustedBy`. The next Resume all
  consumes that selection without undoing a later manual pause, even across a restart. Removing that
  account or starting a new Pause all clears the selection. With no remaining selection, Resume all resumes
  every signed-in account. If it names only accounts that repeat another, it resumes nothing.
- Whether an account was switched is read from the settings when its message failed, because the save
  may have come first. The account list samples `switchPending` before loading settings so a
  late save during the read cannot make an earlier value look settled.

**The update check** (`packages/cli/src/runtime/updateCheck.ts`, #1452) belongs to the loop too, so there
is one per process whatever the number of accounts, and none for `run --once`. It asks GitHub for the
latest stable release and only tells: a log line, and `update` in `GET /v1/accounts`, which the app
turns into a notice. `packages/cli/tests/updateCheck.test.ts` guards its rules:

- Nothing waits for it. It starts a minute after the loop, on timers that keep no process alive, and
  `close` gives up on a request under way. A failure is one debug line.
- The time of a request is saved in the `updateCheck` document before the request is sent, and the
  next one is due 8 hours after it, whichever process sends it. If the time cannot be saved, there is
  no request, so a container that restarts in a loop cannot ask each time. One recreated without its
  data does ask again, on each start that lasts a minute.
- The document names the last version the log announced apart from the latest one, which can be the
  version that ran before the user went back. It is saved before the line is written, so that a failed
  save does not repeat the line. Only an older release that becomes the latest again is named again.
- The request has no cookie, version, account or install identifier and follows no redirect. Of the
  answer only a tag of the form `vX.Y.Z` counts. The version comes from it, and the link is made from the
  fixed repository address and that version, never copied from the answer.
- `LURKLOOT_UPDATE_CHECK=0` and `"updateCheck": false` each turn it off for the whole run. The
  desktop shell and the Android app set the variable, because they have updaters of their own;
  `desktopBoundary.test.ts` keeps its name the same there.

A release candidate has the version of the release it is for, so it cannot tell that release from itself.

The lane saves a provider switch with a `saveSettings` message from inside
`setTwitchExtensionEnabled`. Engines that share settings pass `SettingsHub.write` as
`saveExtensionSettings`, so that inner save goes through the hub. The outer message must not, or it
would wait for itself. `packages/cli/tests/accountEngine.test.ts` guards the engine's side of this.

The routes live in modules of their own and reach `controlPlane.ts` through its `routes` option. It
keeps the request guard, body handling, dispatch and the checks of a message's shape. A path may hold
`:name` segments, and the first path that matches wins.

| Route | Answered by |
| --- | --- |
| `GET /v1/health` | `controlPlane.ts` |
| `GET /v1/accounts`, `POST /v1/accounts/:id/messages` | `accountRoutes.ts` |
| `POST /v1/accounts/pause-all`, `POST /v1/accounts/resume-all` | `accountRoutes.ts`, through `pauseAll.ts` |
| `POST /v1/accounts/:id/logout`, `DELETE /v1/accounts/:id` | `controlPlaneAuth.ts` |
| `GET`, `POST …/browser-login` | `controlPlaneAuth.ts` |
| `POST`, `GET`, `DELETE …/device-login` | `controlPlaneAuth.ts` |
| `POST …/import` | `controlPlaneAuth.ts` |
| `GET`, `POST /v1/preferences` | `preferences.ts` |

When importing from the extension, the app reads the JSON file and sends its entire
contents to the configured `serve` instance. The platform selection controls which
sign-in the server imports. It does not filter the request body in the browser.
The file can contain both platforms’ credentials, even when adding a single account.

The sign-in routes (`…`) exist below `/v1/accounts/sign-in/:platform`, to add an account (`saveSignIn` with
the target `add`, see below), and below `/v1/accounts/:id/sign-in`, for that account's user only (the
target `account`). `sign-in` can never be an account id. An unknown id is a
404 `unknown_account`, and an account whose engine failed or is not there yet a 503
`account_unavailable`. `GET /v1/accounts` answers either way, with `running: false` for such an account.
It reads one snapshot per account, all at once, and waits 2 seconds for them. An engine that still owes
one is not asked again, and an answer counts only while its engine is the account's. `farming` has the fields
`automationPresentation` (`packages/ui/src/automationStatus.ts`) chooses a state by, so that a client
can give every account the same status as the status strip without fetching its snapshot.
A message that names the other platform is a 400 `invalid_message`, because the engine would ignore it
(`packages/cli/tests/serve.test.ts`).

`accountRoutes.ts` answers activity through the shared history handler, from the account's own history,
and `exportDiagnostics` from its diagnostics ring, before forwarding core messages to its engine.
Log lines from an engine carry its account id as their scope (`[twitch-2]`, `[twitch-2/run]`).
The supervisor logs the account ID and login once per checked user during the run. This line
and the CLI's named alerts go directly to the logger, outside the diagnostic history. `diagnostics export` (`packages/cli/src/runtime/diagnosticsExport.ts`) reads the
accounts the registry and the `SA_*` variables give and writes one report per account, with every
stored username and platform user id replaced by its account id. It cannot remove a percent-encoded
name, or one that nothing stores any more, so the CLI documentation tells the user to check the
report first. The CLI host handles `setTwitchExtensionEnabled` through the lane and submits its
settings patch to the controller through the same config store as other settings.
`testNotificationChannel` goes to the controller like any core message (see "Notification
Channels"). Snapshot replies attach the lane's transient provider summaries. Core stays free of
HTTP.

The app asks each account it shows for a snapshot every five seconds, and more often for a moment after
an action. Nearly all of those answers repeat the one before. So `getSnapshot` answers are tagged
(`SnapshotTagHeader`, `x-lurkloot-snapshot-tag`): serve builds the answer as always, and the tag is a
hash of the bytes it would send. A request that names the same tag gets an empty 204 in their place.
There is no revision to keep in step, so a new snapshot can never pass for the old one, and a tag
outlives a restart when the snapshot does. Only `getSnapshot` has this. The answer to a change is always
the snapshot itself. A client that does not know the header gets every answer whole. It is a header of
ours because `If-None-Match` does not apply to a POST.

A route says whether its answers may be compressed (`compressed` in `ControlPlaneRoute`): the account
list and the messages do. They are gzipped on the thread pool, off the event loop, for a client that
accepts it. The size of a compressed answer can leak a secret in it to somebody who sees the encrypted
traffic and can choose a part of the answer, so a route that answers with a secret beside something
the request sent must not be compressed. The sign-in routes are not, nor is any error body, which can
quote the request. `cache-control: no-store` is on every answer, also a compressed or an empty one.
`packages/cli/tests/serveSnapshots.test.ts` guards all of this, and the bytes that a minute of the
app's polls may transfer.

What a client sees on the wire is typed once, in `@lurkloot/shared/controlPlane`: the accounts and
sign-in answers, the message envelope and the error body with its codes. It holds types only. The
CLI's serializers, the app UI's client and the app UI's fixture are all checked against it, so a
changed field or error code fails the typecheck on each side. HTTP handling and the sign-in flows
stay in the CLI, `fetch` and browser storage in the app UI
(`packages/extension/tests/controlPlaneContract.test.ts`).

The loop has one shutdown. SIGINT, SIGTERM and the loop's optional `stopSignal` (an `AbortSignal`)
all run it. Shutdown stops timers and closes the host first, waiting for it to finish binding if
necessary. The supervisor then stops every engine side by side, and the storage closes after the last
one. Each engine first waits for any startup reconciliation in progress, which can begin a state save
after shutdown starts. Once the controller shuts down, including closing the Hermes socket,
the engine unsubscribes the Twitch Extensions commit hook and closes the lane, including its
drivers, sockets and queued writes. It gives in-flight jobs and detached background work a shared
five-second window to report commits. Watcher cleanup waits for any reserved heartbeat result
commit, including one still reading the latest state before its save. It then closes storage
writes to new requests and waits for accepted state and settings writes to finish, so an alarm
tick still reading state cannot start a save after the drain. It disposes the transport. The
teardown finally block gives disposal reports up to five seconds to settle, then closes the
activity history followed by the diagnostics history even if disposal fails. `--once` and host
startup failure use the same farming teardown.
Once the loop has returned, `run` and `serve` call `endProcessWhenDone`
(`packages/cli/src/endProcess.ts`). Node would otherwise wait in an outage for connections that are
still being opened, which nothing can cancel. It ends the process only when connections, name
lookups, timers and idle standard streams are all that is left. Unwritten output is still waited
for. Anything else that has to outlive the loop must be awaited before it returns, because Node does
not list all of it: not a password being hashed, nor since version 26 a whole file being written.
That is why the loop waits up to five seconds for the requests the closed control plane was still
answering (`settled`), after the engines have stopped and before the storage closes. Short commands
end by themselves, and so does `serve` in the Android app, whose process has to report the stop first.
The host's `ready` hook runs once the loop has taken the host and yielded to I/O for two
event-loop turns, provided shutdown has yet to begin. `serve --exit-with-stdin` (#1023) aborts the
stop signal when stdin ends, closes or fails. A launcher can stop `serve` by closing the pipe,
including on Windows or when the launcher crashes. An already-ended or destroyed input or
file-backed stdin such as `/dev/null` stops the loop before binding. For pipes, the yield gives
pending EOF a chance to arrive. If EOF arrives after the ready line, the subsequent exit with code
0 is normal. Once the loop stops, `serve` stops reading stdin, so an open
pipe does not hold the process. `serve --ready-json` writes one JSON line,
`{"event":"ready","url":…}`, to stdout from that hook, once the control plane listens. A failed
write (the launcher stopped reading) is logged and farming goes on. The URL is the control
plane's `localUrl`, which is also what its log line names. Lurkloot's logger writes to stderr, but
stdout is not exclusive to the ready line, so a
launcher scans stdout line by line for the `"event":"ready"` JSON. With either option, `serve`
attaches a no-op error listener to stdout and stderr when the command starts
(`tolerateClosedReader` in `logger.ts`), so a launcher that closes its readers before stdin cannot
turn a log line into an EPIPE crash midway through shutdown. Both options are off by default and
`run` has neither. `packages/cli/tests/serveLauncher.test.ts` drives them with
injected streams and through the built CLI.

Settings reach the controllers through the loop's `AccountsSettingsStore` seam: `load`, `save` and an
optional `applyPatch`, each for one account. The default, which `run` uses, keeps the CLI's
long-standing behavior (the config file's settings, saves dropped, no patch). `serve` builds the
config-file store from the config path (`serveLoop`'s `configPath`), which validates patches against
the CLI schema, keeps the headless invariants (`pauseOnManualWatch: false`, `autoStartDropFarming: true`) and writes
`config.json` (#1000). The control plane refuses settings messages with `settings_read_only` only
for a store without `applyPatch`. It checks the message fields the controller reads before the
store sees a change (`settingsPatch` is an object, `enabled` a boolean, a watchlist `channel` a
string) and maps `CliSettingsStoreError`: `unrepresentable` and `invalid` give a 400 carrying the
offending settings `paths`, `config_unreadable` and `config_busy` a 503 and `verification_failed` a 500, whose
details go to the log only.

Sign-in over the control plane (#978) has its routes in `packages/cli/src/runtime/controlPlaneAuth.ts`
and what they do in `authFlows.ts` beside it, which runs the CLI's own login modules and adds no
credential path.
The Twitch device-code flow and the Kick TV link share one start/poll shape
(`packages/cli/src/auth/deviceLogin.ts`: a `DeviceLoginFlow` started by `startTwitchDeviceLogin` or
`startKickDeviceLogin`, driven by `waitForDeviceApproval`), and the `auth … device-login` commands
and `serve` both drive that shape. The browser login's parse-validate-replace path is
`completeTwitchBrowserLogin`, used the same way. `serve` keeps one device login per target: an account,
or adding one to a platform. So the sign-ins of several accounts run side by side. A new
start, a browser login or an import for that target, a logout or removal of that account, or shutdown
aborts the old flow's sleep and poll, and it releases the flow's resources (Kick's cycletls process). A start claims the target's slot before it awaits
anything, so racing starts leave one flow, and whatever fails from then on settles it. A poll that
ignores the abort, such as a hung cycletls request, is raced against the signal, so a cancel never
waits on it. A flow aborted after approval saves nothing. A browser login is aborted by the same
events until the moment it stores the sign-in, and then answers 409 `login_cancelled`. A refusal of
`saveSignIn` has a code per reason (`REFUSALS`), and a device login ends as `failed` with that code and its
message. Each login module checks the platform's answer where it reads it. Besides the auth store, the
routes write only the settings of an account they add or remove, through the store `serve` has open. Auth
health stays the probe's: after a change, `serve` has the supervisor read the account list again, so
a new account gets its engine, and then sends that account `tickNow`, and the probe reports the
result. A platform's first account takes over the running engine of its stand-in. When the sign-in switched
the platform on in the file, `serve` also sends that engine `setPlatformEnabled`, because what reacts to
the switch runs for a message and not for a changed file (`packages/cli/tests/serve.test.ts`). The answer waits for neither, and a failure of either is only logged.

The credential store is the CLI's account registry, `packages/cli/src/accountRegistry.ts`, and its file
is `<authDir>/credentials.json`. It keeps these invariants, which
`packages/cli/tests/accountRegistry.test.ts` guards:

- The module is the file's only reader and writer. Everything else names an account by its id.
- A write goes to a temporary file of mode `0600`, which is synced and renamed over the old one. A
  file that is damaged or from a newer version is never written over, and a registry that could not
  be read back is never written. A blank file is an empty registry, as a crash could leave one when
  an earlier version wrote it in place.
- **One writer at a time, across processes.** Every change takes the lock folder
  `credentials.json.lock`, reads the file again, and writes it, all synchronously. The file that is
  renamed over `credentials.json` is the one that holds the lock, so a process that lost the lock
  cannot write. A lock untouched for ten seconds is taken as left by a crash. `takeLock` says why
  that is safe. `retryWhileLocked` waits for the lock without blocking, for twelve seconds at most,
  and then names it. An identity that cannot be recorded waits for the next check instead. Reading
  takes no lock, and neither does a change that changes nothing, so both work in a read-only folder.
  `packages/cli/tests/accountRegistryLock.test.ts` guards this with real processes.
- Every account is farmed, except one that repeats another. `farmAccounts` and `repeatedAccounts` alone
  say which.
- Ids are `twitch` and `kick`, then `twitch-2` and so on. The file remembers the highest number given out
  and the removed ids, so an id is never given to another account. Only an `SA_*` variable brings
  a removed `twitch` or `kick` back.
- The `SA_*` variables apply to the accounts `twitch` and `kick` only. They are layered over what is read
  and never stored, so a sign-in stores only what the platform just issued.
- A sign-in replaces the account's credentials and name whole.

`packages/cli/src/auth/signIn.ts` is the only caller of `signInAccount`
(`packages/cli/tests/accountBoundary.test.ts`). Every way to sign in ends in its `saveSignIn`, whose
rules `packages/cli/tests/signIn.test.ts` guards:

- It finds out who signed in before it stores anything. `createIdentifyUser` asks through the
  adapter's `checkAuthHealth`, on a transport made for that one question, so there is no second way to
  ask a platform. Fifteen seconds without an answer count as none. The Twitch browser sign-in has its
  user from Twitch's token validation and asks nobody.
- The target says which account it may go to: `account` takes only that account's user, `add` takes
  anyone, and `match`, a command that names no account, takes the user's account, else the only one
  whose user is not known, else a new one. A user who already has an account is never added again.
  Without an answer, `match` stores the sign-in only when the platform has no account.
- The stored user of an account an `SA_*` variable supplies counts as not known, since the variable may
  sign in somebody else.
- The account is chosen when the sign-in is stored, not when the flow starts, and again under the
  registry's lock. When the accounts changed in between (`AccountsChangedError`), it chooses again.
- `prepare` runs before an added account is stored, and `discard` undoes it when its id was not used.
  Two sign-ins of one process never prepare the same id. `serve` uses them for the new account's
  settings (`packages/cli/src/newAccountSettings.ts`), so they are there before its engine first reads
  them. If another sign-in has claimed the id, `discard` leaves its settings alone. Otherwise it restores
  only values `prepare` changed and nobody changed since (`packages/cli/tests/newAccountSettings.test.ts`).
- A sign-in that was refused (`SignInRefusedError`) or cancelled stores nothing. No message names a
  platform user id.

A sign-in or logout that cannot use the file stops the `auth` command with the reason, and gives a 500 over
the control plane, with the reason in the log only.

`createAccountTransport` (`packages/cli/src/transport/index.ts`) builds an account's transport.
Twitch's rotated Kasada cookie is saved only while the stored sign-in is the one the transport started
with (`signedInAt`), so a later sign-in never gets the earlier one's cookie. A failure to save it is a
warning (`packages/cli/tests/accountTransport.test.ts`).

A command that takes `--account <id>` accepts only an account of `readAccounts`, and stops before it
starts anything when there is none, or when it belongs to the other platform. `auth import` signs in
to each platform of the file on its own, so one that fails does not stop the other, and exits 1 when
one did. `auth … logout` and the sign-ins name every account by its id, and a sign-in also says the
username.

`--account`, and every list of accounts a command prints, leaves out the placeholder of a platform with no
account. Commands use it only where they worked before the first sign-in: `discover` without
`--account` looks at that platform without a sign-in, `config export` and `config import` treat it
as an account, named or not, since `config.json` can have its settings already, and the config's
entry for it is not reported as unknown. `diagnostics export` covers it when `run` or `serve` has stored anything for it
(`packages/cli/tests/{config,settingsTransfer}.test.ts`).

`auth remove <id>` drops the account's record first and then deletes its documents
(`deleteAccountDocuments`) and its settings in `config.json`. `removeAccountEverywhere`
(`packages/cli/src/accountRemoval.ts`) owns that order and the refusals. It takes the two deletions as
functions and prints nothing: once the account is gone, what could not be deleted is a note in its
result (`packages/cli/tests/accountRemoval.test.ts`). An old-layout file is converted for
that only when it has a setting for the account. A config it cannot write is a warning naming the
entry to delete, since the account is gone by then. For `twitch` and `kick` it names the old documents' files it leaves. It
refuses an account that an `SA_*` variable supplies. When the documents cannot be deleted, or a
running process writes them again, the supervisor deletes them: when it sees that the id left the
list, or the next time it opens that store.

`DELETE /v1/accounts/:id` runs the same `removeAccountEverywhere` inside `serve`. Its deletions go
through what `serve` has open: the supervisor's `remove`, which stops the engine first, and the settings
store's `update`. The answer waits for both, but for the engine and the documents no longer than
`REMOVAL_WAIT_MS` or until `serve` closes. Then it says `incomplete`, and the supervisor finishes the
deletion on its own, with no new engine for the id until then. From its start to its end a removal
refuses sign-ins to that account, so no device login is left behind that nobody can cancel
(`packages/cli/tests/serveAuth.test.ts`).

The store is live for both `run` and `serve`. The transports read credentials through one object at
request time, and `createCredentialRefreshingTransport` (`packages/cli/src/transport/index.ts`)
reloads the store into that object before each adapter is built. It has to run before the adapter,
not in the availability check, because the adapter fixes the Twitch Client-ID when it is built. An
unreadable store keeps the last good credentials, and `createAvailabilityCheck` repeats its last
answer meanwhile, so farming goes on. The web integrity manager belongs to the web session the
process started with. Each mint reads the Kasada
SDK version from the script it decoded and the web client's build id from twitch.tv, and the bundle
keeps that build id and the user agent the mint used so later Twitch GQL requests replay both with
the token. If twitch.tv cannot be read, the mint reuses the last build id it read, or sends none, and
logs a warning. Adapters use it only while the current Twitch client is the web client, so
switching *to* an imported web session still needs a restart.
`packages/cli/tests/credentialRefresh.test.ts` guards the reload at the request level.

The bind is loopback unless `LURKLOOT_SERVE_TOKEN`, `LURKLOOT_SERVE_TRUSTED_NETWORKS` or
`LURKLOOT_SERVE_INSECURE` is set; a token, when set, is required on every request that does not come
from a trusted network or carry a session cookie of the app's own sign-in; a loopback bind refuses non-loopback `Host` headers (DNS rebinding) and foreign
`Origin`s; there are no CORS headers. No response carries a credential value: the controller
never reads one, the sign-in routes answer with presence, source and the Twitch login name only, and
`GET /v1/accounts` is assembled from named fields of the registry's account, the snapshot's auth health, what it is farming
and the credential store's presence reading, never by spreading objects. It names a user by login, never
by the platform's user id. A `getSnapshot` answer is the popup's full snapshot, that user id included.
Other messages that answer with a snapshot, such as `saveSettings`, give that same snapshot behind the
same guards.

The app's own sign-in (`src/runtime/webLogin.ts`) lets a browser in without handing it the token.
It exists only when a token is set and serve has an auth directory. Each install chooses its method
once, for every browser: `password`, or `token`, the token alone pasted into each tab as before;
until someone chooses, `GET /v1/login` reports `method: null` and the page asks. `POST
/v1/login/setup` sets a password, so chooses `password`, for a caller the access check lets in
without one: the token holder, a trusted network, or insecure mode. `POST /v1/login/method` with
`{method: "token"}` chooses the token, for any caller let in; it removes a password, which signs out
every browser, except that a first-visit choice (`firstChoice: true`) is refused with
`password_already_set` where another browser set one meanwhile. `POST /v1/login` checks the
password; `POST /v1/login/password` changes it, with the current password unless the caller holds
the token, which is how a forgotten one is replaced; `POST /v1/logout` clears the cookie. These
answer before the access check, behind the Host and Origin checks. `web-login.json` in the auth
directory keeps the method and, for a password, a scrypt hash (N=2^14, r=8, p=1, 16-byte salt) and
the key that signs session cookies, never the password; no file, or one that does not parse, counts
as nothing chosen, so the token can choose again. With `token` chosen no cookie passes. A session cookie is `<issued>.<HMAC-SHA256>`, `HttpOnly`,
`SameSite=Strict`, and not `Secure`, since serve is plain HTTP. It is named by a random id kept
with the password, not by the port, which every container shares, so two installs on one host keep
apart. It has no expiry or idle timeout: the server re-sends it once it is a week old,
whenever the browser next calls, so the browser's own cookie cap (400 days) is never reached.
Changing the password draws a new signing key, which signs out every browser. Five wrong passwords
from one address, at sign-in or as the current one when changing it, are free; then that address
waits 30 s, doubling to 15 minutes, until a success. Behind a reverse proxy every browser shares the
proxy's address, so they wait together; the token still lets one in. The desktop app's serve has a
token and an auth directory too, but its window is let in by the launch token, asks for that alone if
it is ever refused, and shows no sign-in settings, so no method is ever chosen there.
`packages/cli/tests/serveWebLogin.test.ts` covers it.

Trusted networks (`src/runtime/trustedNetworks.ts`, #1276) only ever widen access. `tokenlessRefusal`
in `controlPlane.ts` decides, from three things: the socket peer's address is in the list, no
forwarding header shows the peer to be a proxy (the header's own address is never believed), and
`Host` is an IP address or a loopback name, since the token is otherwise what stops DNS rebinding on
a non-loopback bind. A refused client gets a 401 when there is a token to ask for. With none it gets
a 403, for the app's files too, so the browser shows the reason rather than an app that cannot load.
Without a token, this machine is trusted as on a loopback bind. The desktop shell drops every
inherited `LURKLOOT_*` variable, so a user's list never opens its `serve`.
`LURKLOOT_SERVE_INSECURE=1` is the user's own choice to drop the access check: `resolveServeBinding`
then ignores the token and the list, and `serve` warns at startup. The `Origin` check and a loopback
bind's `Host` check stay. `packages/cli/tests/serve.test.ts` guards these rules.

### CLI transports and impersonating clients

`config.json`'s `transport` picks how the CLI reaches the platforms. `http` uses Node's own
fetch. `impit` and `cycletls` send Kick, the Kick TV-link sign-in and the Twitch HLS heartbeat
through a library that presents a browser's TLS and HTTP/2 fingerprint, which Kick's Cloudflare
WAF inspects. `impersonate`, the default, names the default library, impit, and is resolved in
`src/transport/index.ts` (`impersonationBackendOf`), never rewritten in `config.json`. Twitch GQL
always uses plain fetch.

Every caller talks to the library through one interface, `ImpersonatingClient`
(`src/transport/impersonation.ts`): a request with method, headers, body, an optional user agent,
redirect mode and abort signal, answered with status, headers, body text and final URL. The Kick
fetcher, the TV-link authenticator and the viewer socket's headers live once in
`src/transport/kick.ts` over that interface, so the 401/403 classification (`kickHttpError`) is the
same on both libraries. The backends are `src/transport/impit.ts` (impit's `chrome124` profile, pinned to `CHROME_UA`'s version and bounded by a 30 s request timeout, in
process, cancellable by the signal) and `src/transport/cycle.ts` (the pinned Chrome 124 JA3/HTTP-2
strings in `common.ts`, through CycleTLS's Go binary, which cannot cancel one request; see "The
CycleTLS binary" below). Every Kick
request sends `CHROME_UA` on either library, and the cycletls backend sends it whenever a caller
names no user agent, so the user agent always matches the JA3; the user agent the viewer socket sends. impit's
defaults are those of a page navigation, so its backend sends each request as a page's `fetch()`
would (cors mode, empty destination, the site relation of the request's Origin) and rewrites its
client hints to describe the user agent sent, or drops them for a non-browser one such as the
Twitch Android app's.

impit is imported only inside its backend, dynamically, so a CLI on cycletls or `http` never loads
impit's native add-on. Nothing imports the cycletls npm package at all.
`packages/cli/tests/impersonationBackends.test.ts` scans the sources to enforce both. `auth kick
device-login` and `serve`'s sign-in route use the configured library (`signInBackendOf`), and
impit under `http`, whose plain fetch the TV-link endpoint can refuse.

### The CycleTLS binary (#1031)

No CycleTLS code runs in the CLI's process. The split dates from when the CLI was Apache-2.0 and
CycleTLS's GPL-3.0 required it; the CLI is now GPL-3.0-or-later, and the split stays as a design
choice: a crash of the binary cannot take the CLI down with it. CycleTLS's Go binary is a separate
program: the CLI starts it and talks to it over its local WebSocket, through Lurkloot's own client, `src/transport/cycleTlsClient.ts`. The client was written from the protocol
the binary speaks (traffic observed between the binary and the npm wrapper 2.0.5, and CycleTLS's
documented request options), not from the wrapper's code; the file's header describes the frames.
A request is one JSON text frame (`requestId` and `options`: URL, method, headers, body, `ja3`,
`http2Fingerprint`, `userAgent`, optional `timeout` and `disableRedirect`, and the fixed
proxy/TLS/protocol defaults). The answer is binary frames tagged with the request id: `response`
(status, final URL, headers), `data` chunks, `end`, or `error` (status and reason, returned as a
response like the wrapper did). `tests/cycleTlsClient.test.ts` compares the frames sent with the
ones the wrapper sent for the same calls (`tests/fixtures/cycletlsWrapperFrames.json`), so the
fingerprint is unchanged, and drives the real binary when the build-time package is installed.

The client owns its process. `startCycleTls` asks the OS for a free loopback port, starts the binary
directly with `WS_PORT` set (no shell, so any path works, spaces and shell characters included), and
connects only to that process: the socket must stay open while the binary is still running a
moment after it connects, so if the port turned out to be taken (the binary then exits) the start
fails, and it never joins an instance it did not start (the wrapper joined anything on port 9119).
A request the binary leaves unanswered is given up after its own timeout plus 30 s (60 s without
one), so the pending map cannot grow. `initCycle` wraps the client in `restartingCycleTls`: when
the binary exits or its socket closes, the next request ends what is left of it and starts a new
one, so a long `run` recovers from a crash instead of failing every request until restarted.
The binary's stdout and stderr are drained into a short tail for start errors, never onto the
CLI's stdout. `close()` sends SIGTERM and SIGKILL after a grace period. As a backstop the client
kills every binary it started on the CLI's `exit`, and on SIGINT, SIGTERM or SIGHUP when nothing
else handles the signal (it then re-raises it with Node's default behavior, and exits with the
signal's code if the process ignores it, as PID 1 in a container does). That listener is prepended,
so it runs before a command's own `process.once` handler removes itself and sees it. `run` and `serve`
handle those signals themselves, `serve --exit-with-stdin` included, and close the client through
the transport's `dispose`. Two CLIs on one machine each run their own binary. The binary itself
listens on every interface, as it did under the wrapper; it is not exposed outside a container.

The binary comes from the `cycletls` npm package, now a build-time dev dependency only.
`scripts/copyCycleTls.mjs` (part of `build`) copies this platform's binary, CycleTLS's `LICENSE`
and a `NOTICE` that names it a separate program and links its exact source commit into
`dist/cycletls/`; `cycleTlsBinaryPath` (`src/runtime/standalone.ts`) finds it beside the bundle,
or beside the executable inside one. `scripts/checkNoGplJavaScript.mjs` fails when a third-party GPL package
(or the `cycletls` package by name) is in a shipped `node_modules`, following pnpm's links, or in a bundle's esbuild metafile; the Docker build runs it on the
image's `node_modules` and `dist/index.mjs`'s metafile, and the executable build runs both checks
on its bundle and archive.

### Standalone CLI executable (#1022)

The release also ships the CLI as a standalone `lurkloot` executable per OS, for users without
Node and as the desktop app's sidecar (#981). `packages/cli/scripts/buildExecutable.mjs` bundles
`src/index.ts` a second time, as CommonJS with every dependency inside but impit (a
single-executable application's main script can only `require` built-ins), and injects it into a
copy of the building Node binary with postject. The build refuses a bundle with third-party GPL code in it.
Both build workflows use Node 24.23.0 on Intel Macs. With 24.24.0 the injected executable's
`__thread_bss` precedes `__thread_data` and dyld aborts before JavaScript starts. The desktop
build runs the macOS sidecar with `--help` before bundling. Advance the Intel pin in both
workflows together after verifying the CLI and installed app on Intel.
The archive puts CycleTLS's Go binary beside the executable in `cycletls/`
(`cycletls`/`cycletls.exe`, its `LICENSE` and `NOTICE`), the same folder the Docker image has in
`dist/cycletls/`, and no cycletls JavaScript. impit's native add-on cannot load from inside
the executable either, so the build aliases `impit` to `src/runtime/impitStandalone.ts` and ships
`impit/`: the package's `package.json` and JavaScript, unmodified, and this platform's add-on
(`impit-node.<platform>.node`, every libc build installed) beside them, where impit's own loader
looks before its binding packages. `loadStandaloneImpit` loads it on the first impit client, under
the same `confineRequires`, and a missing folder is a `MissingImpitError` naming it. Beside them go the app UI (`app/`),
`LICENSE`, `LICENSES/Apache-2.0.txt` (impit's license, and that of parts contributed before the
move to the GPL) and a generated `NOTICE`. The NOTICE describes the CycleTLS binary as a separate program,
links to its exact source commit, and the build rejects an installed version that differs from the
source pin. It also includes the app UI's
license reports. Vite lists the bundled JavaScript packages and the app build adds the CSS and
font licenses from the popup's styles. Both reports go with `dist/app`, including in Docker.

What `node dist/index.mjs` finds beside the bundle or in `node_modules`, the executable finds
beside itself. `packages/cli/src/runtime/standalone.ts` is the one place that decides this: it
answers `undefined` unless `node:sea`'s `isSea()` is true, and then resolves paths from
`dirname(process.execPath)`. `cycleTlsBinaryPath` points at `cycletls/` there, and a missing binary
is a `MissingCycleTlsError` naming it rather than a fallback to some other copy; commands that never
start cycletls run without it. `loadStandaloneImpit` loads impit from `impit/`, and nothing it
requires may come from outside that folder: Node would otherwise look for a missing dependency in
every `node_modules` above the install (`~/Downloads/node_modules`, say). `confineRequires` makes
any resolution from inside the folder to a file outside it fail as `MODULE_NOT_FOUND`.
`defaultAppRoot` (`src/runtime/appAssets.ts`) serves that `app/`. The build machine's paths never
reach the binary. `packages/cli/tests/standalone.test.ts` guards the resolution in both modes, and
`scripts/smokeExecutable.mjs` runs each built archive with no Node on `PATH` in CI. It extracts
archives and copies directory inputs into scratch space so the missing-folder probes can
rename `impit/` and `cycletls/` without changing the supplied build. It makes a Kick request through
each library, checks that `serve` on one library starts with the other's folder gone, and that
`cycletls/` holds only the binary, its `LICENSE` and `NOTICE`.

### Android alpha

[packages/android](../packages/android/README.md) embeds the CLI in a dedicated
Android foreground service process. A JNI thread runs Node once per process.
The activity owns the WebView, so leaving the UI does not end the farming loop.
The service declares specialUse for continuous, user-started watch sessions.
The manifest describes that use. Stop requests the CLI's SIGTERM shutdown.
Only the engine process exits. There is no automatic restart.

The service copies the bundled CLI and app UI to private storage. The CLI owns
all accounts, configuration, platform access and farming state. It serves only
127.0.0.1 on an ephemeral port with a random per-run bearer token. The launcher
adds the token to the ready message in a private file, removed as soon as the
service reads it. A ResultReceiver hands the endpoint to the activity. The
packaged index initializes sessionStorage before the UI starts. External HTTPS
navigation goes to the system browser. The Android shell marks its packaged
index so the menu can offer notification settings and a stop confirmation.
The WebView intercepts only the exact stop, notification and update links after a main-frame
user gesture on the local page. The packaged page can request one JSON document
through the system picker. Only the returned content URI reaches its pending
file input, without persistent storage permission. No JavaScript bridge is exposed.
The service sends a Binder lifetime token before startup. The activity watches
for process death and offers Retry without automatically restarting the service.
The Android build checks ZIP alignment and all packaged ELF LOAD segments for
16 KB compatibility. Only CLI terminal layout uses a simple width function
because the embedded runtime crashes in the ICU segmenter used by yargs.

The APK build selects ordinary HTTP for Kick TV approval and account identity.
It reuses the CLI viewer and realtime sockets, without loading a desktop native
add-on. A rejected HTTP login stops unless Kick returns the known pending
response. The regular CLI keeps its existing transport choices. The smoke test
checks the built UI, access guard, simulated Kick TV approval and identity, and
graceful shutdown without using real accounts.

Local debug, Test and Alpha builds use distinct application IDs. A separate
runner checks the APK identity and version, signs it and verifies the pinned
certificate for that channel. PRs and manual builds use only android-test.
The release PR targets main, while its pull_request_target workflow runs on
the default branch (develop). Only that branch can use android-alpha, with
required maintainer review, so
changing a PR workflow cannot grant its merge ref the Alpha signing key.
Release selection checks the same version code limits as the signer and
AndroidRelease. Candidate publication waits for the attestation job, which
includes the signed APK when the trusted asset list requires it. SHA256SUMS
covers the same candidate assets. The read-only verification job runs the
candidate's asset assertion. The publisher uses trusted code and compares
the staged manifest with the attestation runner's digest. The generated PR's
ready status records that digest, the OCI digest and a backup artifact ID on its head.
The approved publisher checks image availability and restores only digest-preserving
copies. It records the verified identity on the merge commit before promotion. Stable
recovery reads that record independently of later candidate runs. Release
uses the merge's second parent to verify the tag, PR ownership, downloaded
manifest and remote asset digests before promoting those bytes. The Alpha activity checks the public GitHub
latest release on foreground entry at most daily and on demand. Only an
uploaded APK matching the canonical repository, stable tag and filename with a
higher version code is offered. A user tap opens the browser and Android owns
installation and signature enforcement. Neither the engine nor the WebView
receives update metadata, and `start.cjs` switches the CLI's own update check off. The checker records the lookup when it starts,
so backgrounding the activity cannot reset the daily limit. AndroidReleaseTest covers version ordering and asset selection.

The ongoing notification reads the CLI's authenticated account list every
15 seconds on a single worker. Only changed status is posted. Timed progress
comes from the active campaign and reward in the existing snapshot. No extra
platform calls are made. Pause and resume use the same account-wide routes as
the web app. The command timeout scales with the last account count because
the CLI switches accounts sequentially. The notification worker keeps failed
IDs in memory and offers the same action until those accounts reach the target
state without a pending switch or leave the list. The count describes the
previous command. The notification explains that each tap applies a fresh
account-wide command to the current selection. A newer action invalidates
pending status results. The service
stops on an Android timeout and reports a refused start to the activity for
manual retry. JVM tests cover status selection and exercise the native HTTP
client against the packaged CLI.

The same status decides when the phone may sleep. A foreground service keeps
its process, but not the CPU: with the screen off Android suspends it, and Node
timers count only the time awake. `WakePolicy` maps each status to
a partial wake lock that always has a time limit: renewed while an account
watches, released at once when everything is off or signed out, and left to
expire otherwise. While an account is on, an inexact alarm allowed in Doze opens
a 90-second window for the engine's own jobs, so new work is found without
holding the lock. `EngineService` owns the lock and the alarm and only applies
what the policy answers. The alarm's receiver is registered by the running
service, so an alarm never starts the engine. `WakePolicyTest` drives hours of
statuses, a hang and flapping sign-ins through it on a simulated clock.

The app UI uses phone navigation at widths up to 600px or heights up to 500px.
`PHONE_LAYOUT_QUERY` and the drawer styles share that breakpoint, checked by
`packages/app-ui/tests/phoneLayout.test.ts`. Queue, Games, Watchlist and Settings
sit along the bottom on narrow screens and to the side on wider short
screens. When the window is also wide enough for the combined Drops page, both
the bar and drawer show one Drops entry in place of Queue and Games.
The status header opens a full-height drawer from the left (right in RTL).
On short screens the drawer scrolls as a whole, including the Android controls.
A native modal dialog keeps background controls and app notices inert. The account
menu and the drawer’s tooltip scope portal into the dialog. Leaving the phone
layout closes the drawer before returning to the desktop sidebar.
It leaves the desktop sidebar preference untouched. App UI styles also stack
the Queue reward filters on narrow screens, using the same reward grid and
handlers as Settings. The extension does not opt in.

### Desktop app (#1024)

`packages/desktop` is a Tauri 2 shell around the standalone executable above. It is packaging
only: it never farms, never imports `@lurkloot/core`, `@lurkloot/shared`, the CLI's sources or
cycletls, and talks to `serve` only by starting it, reading its ready line and closing its stdin.
`packages/extension/tests/desktopBoundary.test.ts` guards the imports and the package's
dependencies.

```
Lurkloot (Tauri shell, Rust)                     lurkloot serve (sidecar)
 ├─ supervisor ── spawn, stdin pipe ───────────▶ --port 0 --ready-json --exit-with-stdin
 │      ◀── {"event":"ready","url":…} on stdout   --server-preferences --config <app data>/config.json
 │      stdout + stderr ──▶ <app log dir>/serve.log    ├─ farming loop (@lurkloot/core)
 ├─ window ── http://127.0.0.1:<port>/ ────────▶       ├─ control plane + app UI
 │      token in sessionStorage (init script)           └─ cycletls binary (#1031)
 └─ tray: Open, Quit
```

- **UI preferences.** `PreferenceStore` in `@lurkloot/shared/preferences` provides reads,
  key writes and field patches. Extension surfaces use only the named display keys in
  `browser.storage.local`. They share a Web Lock for each object they patch. The app tab
  migrates its old sidebar choice under the lock sidebar saves take, so a second tab's
  migration cannot replace a newer choice. The toolbar reads the tour language separately.
  The web app defaults to per-browser `localStorage`, independent of the runtime backend.
  Each desktop launch gets a fresh port, so the shell requests `--server-preferences`.
  This flag or `"uiPreferences": "server"` enables GET and POST at `/v1/preferences`
  behind the control-plane guards. The session advertises `serverPreferences`. The UI loads
  preferences after authentication and before mounting the frame. A failed load shows a
  notice and uses defaults while allowing future saves. Only desktop defaults to an expanded
  sidebar at every width. The access token stays in session storage.
  The version 1 document stores `sidebar`, `language`, `platform`, `appearance`,
  `collapsedSections`, `platformSwitch` and `dismissedUpdate` as native JSON values. The server validates edits, serializes writes
  and merges individual theme and section fields. It omits unknown keys from responses,
  preserves them on disk and refuses to overwrite a newer document version.
  The Streaks tab's view, `watchStreakView`, is stored the same way and merged field by field.
- **Sidecar.** The whole executable folder ships as the app's `sidecar/` resource, not as a
  Tauri `externalBin`, so `app/`, `impit/` and `cycletls/` stay beside `lurkloot` as the
  executable expects. `packages/desktop/scripts/prepareSidecar.mjs` builds it with the CLI's
  `build:executable` script and copies it to `src-tauri/sidecar/`. The supervisor
  (`src-tauri/src/sidecar.rs`) knows nothing about Tauri. It reads both of serve's output streams
  for its whole life into `serve.log` (truncated per launch, moved to `serve.log.1` at 8 MiB),
  so a full pipe never stalls farming, and takes the first stdout line that parses as a ready event with a plain-HTTP
  loopback URL (`ready.rs`). A start with no ready line in 60 s, or an exit, restarts serve after
  1 s, doubling to at most 60 s. The count starts again once a serve ran 60 s past ready. After
  three failures in a row the window shows the shell's status page with an error and comes
  back from the tray; it goes on retrying.
- **Environment.** serve runs with the shell's environment minus every `LURKLOOT_*` and `SA_*`
  variable, so a CLI user's shell cannot point it at another token or credential override.
  Then `LURKLOOT_SERVE_TOKEN` (32 random bytes, fresh for each app launch and kept across
  restarts within it) is added. The token never appears
  on a command line or in a log. `LURKLOOT_UPDATE_CHECK=0` is added too: the shell has its own
  updater, so serve must not check for a version or show its notice.
- **Token.** A main-frame initialization script writes the token to sessionStorage under the
  app UI's `lurkloot.app.serveToken` key, before the page loads, on plain-HTTP loopback origins
  only. The window never asks for it, and nothing else on the machine can use the API.
- **Navigation.** The window loads only the running serve's origin and the shell's own status
  page (`shell/`, served from Tauri's own origin, read from the window rather than hard-coded:
  it differs on Windows). `window.open`, `target="_blank"` and navigations to any other http(s)
  address open in the system browser; anything else is refused (`navigation.rs`). The shell
  calls `tauri_plugin_opener::open_url` directly from Rust. Registering the plugin would intercept
  `target="_blank"` clicks and invoke a command the page cannot use. Restarting
  serve gives it a new port, which becomes the only allowed serve origin. Remote pages get no
  Tauri commands (no capabilities are granted).
- **Twitch sign-in window (#1026).** In the desktop app Twitch's browser sign-in needs no paste.
  The main window's initialization script also defines `window.lurklootDesktop`
  (`{ twitchSignInWindow: true }`), and the app UI's Twitch card then shows one **Sign in to
  Twitch** button (`packages/app-ui/src/desktopHost.ts`). It opens the sign-in link marked with
  `#lurkloot-sign-in-window`. The fragment carries a random request ID and optionally one
  Twitch ID in `account` (sign in again) or `copy-from` (add with starting settings). The shell
  rejects invalid IDs, unknown fields and conflicting targets. It keeps the original target through
  window destruction and completion. A different request closes the old window and waits its turn.
  The shell catches the link in `on_new_window`, takes the link from
  serve's `GET /v1/accounts/sign-in/twitch/browser-login` itself (never the page's), adds a fresh
  `state`, and opens it in a second, incognito window with no token script, whose web data is
  discarded when it closes. That window may load any https page and `about:blank` frames, since
  Twitch's sign-in spans several hosts. Every navigation to the redirect URI,
  `https://www.twitch.tv/` exactly, is stopped (`twitch_sign_in.rs`). Only an answer that carries
  the sign-in's `state` back is kept; the shell closes the window and posts that one address to
  serve's `POST` route, the one the paste flow uses, over loopback HTTP with the launch token and
  no proxy (`serve_api.rs`). The main window is told the outcome with a `lurkloot:twitch-sign-in`
  event keyed by request ID. The UI uses serve's account ID and outcome directly. Only an
  `other_user` refusal can include the other login. The event
  never carries the token or the address. An answer the web view hid (no fragment) or one without
  this sign-in's `state` is not posted, and the app UI switches to the paste steps, whose unmarked
  link opens in the system browser. In a plain browser there is no signal and nothing changes.
  Checked on WebKitGTK: the navigation handler sees the fragment after a 302 and after a script
  redirect, Twitch's login page renders in the private window and carries `state` through, and
  nothing from it reaches the app-data folder. `src-tauri/tests/sign_in_redirect.rs` repeats the
  redirect checks with a made-up token in the real web view on all three systems (WebKitGTK,
  WebView2, WKWebView; CI: `build-desktop.yml`). The paste fallback covers a web view that hides
  the fragment.
- **Data.** `config.json` lives in the OS's app-data folder for the bundle identifier
  `name.jamezrin.lurkloot`. Beside it, serve keeps `auth/` and either the JSON documents (including
  `state.json.accounts/`, `state.json.paused-accounts.json` and `config.json.preferences.json`) or `state.json.sqlite`. The identifier
  fixes that path, so it must never change (#1028 updates keep it).
- **Window and tray.** Closing the window hides it and farming continues; the tray has Open and
  Quit, plus Pause all and Resume all. The latter two POST to serve off the main thread with the
  launch token. Only serve owns the list of accounts to resume. A failed request or partial
  failure is logged without account details. On Linux the tray counts as present only while a StatusNotifierWatcher owns its name on
  the session bus (`tray.rs`), checked at start and again on each close; without one, closing
  the window quits instead. A second launch
  focuses the running window (the single-instance plugin). On macOS the Dock icon shows only while
  a window is open (`dock.rs`): every path that shows or hides a window records it with
  `set_window_open`, and the app's activation policy follows.
- **Updates (#1028).** `updates.rs` and `tauri-plugin-updater`, from Rust only: no capability gives
  the page its commands.
  - **Checks:** a found update is announced, never installed. The tray item and the window get
    `UPDATE_EVENT`, re-sent on every page load. The install starts only from the tray item or from
    the app UI opening the `INSTALL_UPDATE_FRAGMENT` link, which the shell catches like the
    sign-in link.
  - **Install:** it checks the manifest again, then downloads, then stops serve as Quit does
    (`begin_shutdown`). `shutdown_done` stays false until the installer returns, so no other way out
    ends the app halfway through. Only the main window, on serve's own page, can reach `open_link`.
    The sign-in window's links go to the system browser, and a `lib.rs` test pins that.
    The latest notice is also kept on the window (`UPDATE_PROPERTY`) for an app UI that mounts after
    the event.
  - **Signatures:** they are checked against the configured key and bound to their version.
    `tests/updater_key.rs` fails if the configured key stops matching the release key.
  - **Publishing:** only the production job signs. `latest.json` comes only from the stable
    release (`releases/latest`), so candidates never feed the updater.
  - **Tests:** `desktopBoundary.test.ts` keeps the event, fragment and link the same in the shell
    and the app UI.
- **Launch at startup (#1027).** This is a shell setting, not a farming one. The tray's check item
  writes `desktop.json` in the app's config folder (`shell_settings.rs`), which serve never reads.
  It also registers or removes this user's startup entry (`autostart.rs`):
  - Windows: the HKCU Run value, never HKLM or `StartupApproved`.
  - macOS: a LaunchAgent plist written with XML escaping.
  - Linux: an XDG autostart entry with its `Exec` path quoted to the Desktop Entry spec.

  No plugin is involved, so the page has no command for it. The entry passes `--autostart`. A
  launch with it builds the main window hidden when a registered tray host exists, and shown
  otherwise. A launch never writes the entry, so an OS-side opt-out stands. A failed toggle
  leaves the check and `desktop.json` showing the OS's real state.
- **Quit.** Every way out (tray Quit, the last window closed without a tray, the OS's quit)
  goes through one path: hide the window, close serve's stdin, wait up to 20 s for it to save
  and exit, then kill its process tree and exit. serve runs in its own process group on Linux
  and macOS and in a job object on Windows (taskkill's tree kill when the job cannot be set up),
  so a kill takes its cycletls helper with it. On macOS, Cmd+Q, the Dock's Quit and logging out
  end the app without asking first, so the shell stops serve in Tauri's last `Exit` event and
  waits there. When the shell crashes, the OS closes serve's
  stdin pipe and serve saves and exits on its own; the job has no kill-on-close limit, so that
  holds on Windows too. Every exit's status goes to `serve.log`.
- **macOS smoke test.** After uploading the installers, `build-desktop-installers.yml` runs
  `scripts/smokeMacos.mjs` on the Mac that built the `.dmg`. It installs the app and exercises
  the window, tray, login item and quitting. Failures block direct PR and manual builds.
  Candidate builds warn on failure and upload logs for review.
- **Tests.** `cargo test` in `packages/desktop/src-tauri` covers the ready-line parser, the
  navigation rules, the token script, the sign-in redirect matcher and its `state` check, the shell
  settings file and the startup-launch rules, the
  calls to serve against a stand-in (only the address is posted), and the supervisor against a stand-in serve (ready URL,
  stdin-close shutdown, killing a tree that will not stop, restart and failure counting). The
  `build-desktop` CI workflow runs it with clippy on Linux, macOS and Windows.
- **Mac release builds.** Direct CLI and installer builds defer to a promotion only when
  `native-handoff.yml` sees identical Git trees and a matching admission status for the push.
  Superseding a preview leaves its final prerelease write protected during normal cancellation. Release cuts
  and their generated candidates remain serialized. Each Mac produces both the CLI archive and the desktop sidecar from one native
  build. Same-version candidates queue across PRs, and a generated release PR reserves its version.
  The candidate gate identifies its PR, exact head, label and version for `retry-macos.yml`. That
  workflow executes only default-branch code and checks the current PR, run, allocation
  annotations and candidate status before requesting a bounded failed-job retry.
- **Installers (#1025).** `build-desktop-installers.yml` bundles the shell with the standalone
  executable built on the same runner, one leg per `desktopInstallerTargets` entry in
  `scripts/release/pipeline.mjs`, and checks the sidecar is inside each installer. The candidate
  publishes them as release assets like the CLI archives. Windows also gets a portable zip, the
  compiled executable beside its sidecar folder and a `portable.txt` marker that turns the updater
  off (`updates::is_portable`); `desktopBoundary.test.ts` keeps the marker's name the same in the
  shell and the packer. They are unsigned; macOS is ad-hoc
  signed. The app's version is the root manifest's: `tauri.conf.json` reads it by path and
  `scripts/release.mjs` writes it into the crate, failing `check` when the two differ.
  `desktopBoundary.test.ts`, which runs in `pnpm check` on every pull request, also keeps the
  names the shell repeats from TypeScript in step: the sessionStorage key, `LURKLOOT_SERVE_TOKEN`,
  `LURKLOOT_UPDATE_CHECK`, serve's flags, the ready line, and the sign-in window's host signal, event, link fragment, route
  and redirect URI.

### Characterization coverage

v1.15.0 extractions must keep these tests passing without editing their assertions, except in a PR
labelled `behavior-change`. `controllerContract.test.ts` runs its cases once per declared host
capability set (`EXTENSION_CAPABILITIES` and `CLI_CAPABILITIES`, through
`tests/helpers/controllerContract.ts`), against fake ports. The extension set runs the extension's
real browser-tabs ports (`createExtensionTabPorts`) against a fake browser tab API
(`tests/helpers/fakeBrowser.ts`), so the wiring between the tab mechanics and the controller is
tested too (#598).

| Invariant | Where it is tested |
| --- | --- |
| One active tick and one shared follow-up per platform; Twitch and Kick progress independently | `controllerContract.test.ts` (both hosts); `backgroundController/tickAdmission.test.ts` ("coalesces same-platform ticks…", "admits one Twitch tick and one follow-up…"); `backgroundController/stateCommit.test.ts` (the "lets Kick … while Twitch …" cases) |
| `ranking_changed` re-selects without rediscovery, unless it asks for a campaign that the last refresh left out, and loses to any trigger that needs fresh discovery | `controllerContract.test.ts`; `backgroundController/settingsTransitions.test.ts` ("reordering what is farmed") |
| A refresh looks up no more campaigns than its choice needs, the choice is the one a full refresh gives, and a campaign left out never counts as one without a channel | `discoveryChoice.test.ts` (random accounts); `backgroundController/discoveryChoice.test.ts`; `twitchCampaignChannels.test.ts` ("asks for no more campaigns than its choice takes") |
| Excluding or unpicking campaigns re-selects from the held discovery, without a request; anything that can bring a campaign back rediscovers | `backgroundController/campaignExclusion.test.ts`; `stateTransaction.test.ts` |
| `ranking_changed` rediscovers when the held discovery is older than the poll interval plus `HELD_DISCOVERY_GRACE_MS` | `backgroundController/campaignExclusion.test.ts` |
| A choice made from the settings before a save is never published after it, so a campaign excluded while its tab opens is not recorded, and the save's own tick chooses again | `backgroundController/campaignExclusion.test.ts` ("never records the campaign when it is excluded while its tab opens") |
| Cancelled work publishes no state or activity | `controllerContract.test.ts` (shutdown); `backgroundController/lifecycle.test.ts` ("aborts in-flight scheduler work…"); `backgroundController/reporting.test.ts` ("route evidence independent of state publication") |
| Stale discovery, selection and heartbeat work cannot overwrite newer state | `backgroundController/heartbeat.test.ts` ("rejects a stale heartbeat…", "persists discovery after a due heartbeat invalidates a blocked snapshot selection", "does not let a stale … removal …") |
| Without browser tabs, a heartbeat that lands during the discovery refresh decides nothing that one landing before it would not; with them, failing heartbeats still reach the tab fallback | `backgroundController/stalledWatch.test.ts` |
| Heartbeat due time is independent of ticks | `backgroundController/heartbeat.test.ts` ("tabless heartbeat cadence", "lets Kick heartbeat and persist while Twitch heartbeat is still pending") |
| A new watch is polled once at once, without a heartbeat, a minute event or a trace when it fails; a restored one is not | `backgroundController/heartbeat.test.ts` and `twitchHlsHeartbeat.test.ts` ("the early poll of a new watch") |
| Tabless watchers start, beat and stop with no lock held; a tick commits before its watcher starts, and a reservation that does not commit, or a restart recovery that lost to one, starts nothing it keeps (#586) | `controllerContract.test.ts` ("starts, beats and stops tabless watchers with no lock held", both hosts); `backgroundController/heartbeat.test.ts` ("commits a tick while a restart recovery's watcher start is blocked…", "releases its reservation when the tick does not commit…", "starts nothing when shutdown lands…") |
| Manual managed-tab closure | `backgroundController/manualWatch.test.ts` ("manual-watch event transitions", "clears manual watch activity when the source tab is closed") |
| Twitch farming tab quality: never in a tab Lurkloot did not open, never while the user looks, nothing stored, and a bounded number of attempts on a missing, broken or stubborn player | `twitchFarmingQuality.test.ts`; `playbackTelemetryEvents.test.ts` ("flags of a farming page"); `backgroundController/manualWatch.test.ts` ("tells a tab whether Lurkloot opened it"); `browserTabs.test.ts` ("records that") |
| Service-worker restart | `backgroundController/lifecycle.test.ts` (the startup cleanup cases); `backgroundController/heartbeat.test.ts` ("serializes service-worker restart recovery…"); `controllerContract.test.ts` (extension host) |
| CLI process restart: the same reconciliation as the extension (#593) | `controllerContract.test.ts` (both hosts, "process restart"); `packages/cli/tests/run.test.ts` ("pauses the previous process's watch at startup…") |
| Job registration: the CLI registers its tick and heartbeat jobs and the one-minute channel-points job (#590); inert jobs are never scheduled or run | `controllerContract.test.ts` ("jobs") |
| Duplicate and late job fires coalesce; no job runs after shutdown | `controllerContract.test.ts` ("jobs") |
| Job scheduler semantics on each host | `hostPorts.test.ts` (`browser.alarms`); `packages/cli/tests/jobs.test.ts` (Node timers) |
| Declared capabilities match the ports; unsupported settings are reported once | `hostPorts.test.ts`; `controllerContract.test.ts` ("capabilities") |
| A changed per-platform setting that requests a missing adapter feature warns once per key, including after support is lost; the CLI guard checks effects and known gaps per transport and sign-in (#1090) | `adapterSettings.test.ts`; `backgroundController/chatPresence.test.ts`; `packages/cli/tests/inertSettings.test.ts` |
| Without browser tabs every watch is tabless and heartbeat failures never fall back to a tab | `controllerContract.test.ts` ("watch surface") |
| A watch tab left from before a restart that will not close stays owned: no second tab opens beside it over hours of ticks that keep watching (a tick that stops the watch and fails to close it is not covered), and an id that now shows another page is not taken back | `controllerContract.test.ts` ("a watch tab left over from before a restart", extension host); `browserTabs.test.ts` |
| Only a user close of the watch tab pauses; the extension's own closes (finished campaign, restart) do not, and late playback from a closed tab is ignored | `controllerContract.test.ts` ("browser tabs", extension host) |
| Runtime backends isolate documents, replace them atomically, distinguish missing data from errors and survive reopening | `packages/cli/tests/runtimeStorage.test.ts`, `packages/cli/scripts/smokeExecutable.mjs` |
| The preference API preserves unknown stored keys and serializes object patches across clients | `packages/cli/tests/preferences.test.ts`, `packages/app-ui/tests/app.test.tsx` |
| Extension surfaces order sidebar migration and saves under one lock | `preferenceStore.test.ts` |
| The Diagnostics list, with a search word or without, reads the history once (a search once per pause in typing), then only the newest rows, stops within a slice, goes on after a lost answer, never says “no match” or “no diagnostics” early, and lists what a scan of everything lists | `diagnosticReader.test.ts`, `popupActivitySearchRequests.test.tsx`; `activityStorage.test.ts` (`scanLimit`) |
| Activity recovered after a storage outage keeps full session totals, and an invalid snapshot is replaced | `packages/cli/tests/activityStore.test.ts` |
| The CLI's `state.json` save is atomic | `packages/cli/tests/storage.test.ts` |
| The CLI's state and diagnostics survive a kill at any step of a save, the last of several saves at once wins, an older version finds what cannot be fetched again in the snapshot, and changes for another snapshot are ignored and never come back | `packages/cli/tests/snapshotDocument.test.ts`, `packages/cli/tests/jsonChange.test.ts` |
| The CLI's `state.json` is synced before the rename, a damaged one is kept aside without stopping the account, and recovery never moves aside a save made by another handle in the process | `packages/cli/tests/stateDurability.test.ts` |
| The CLI's activity history is bounded, survives a restart, clears, keeps no diagnostics, and is answered over `serve` | `packages/cli/tests/activityStore.test.ts`, `packages/cli/tests/serveActivity.test.ts`, `packages/cli/tests/serve.test.ts` ("control plane message allow-list") |
| An open Diagnostics list stays bounded over thousands of polls, never drops a row the user loaded, sees or has selected, marks the gap it leaves, and reads dropped rows back without a gap or a duplicate | `diagnosticList.test.ts`; `popupActivityPollSharing.test.tsx` |
| The popup reads the stored settings and state verbatim, once a list of campaigns is stored | `controllerContract.test.ts` ("runtime snapshot") |
| The first list of campaigns is shown before any channel lookup answers, and nothing is stored, reported or notified from it; it goes with the account, the platform switch and the worker | `backgroundController/listedCampaigns.test.ts` |
| Campaign ranking and #571's selection rules (mid-reward takeover, favourites, discarded refresh hold, just-armed watch) | `ranking.test.ts`, `rankingSettings.test.ts`, `scheduler.test.ts`, `watchSourceScheduler.test.ts` |
| `updateIdleWatchlist` keeps a concurrent popup change | `backgroundController/settingsTransitions.test.ts` ("Watchlist changes from the page") |
| Supplemental lane: tabless only, released on completion or manual pause | `supplementalWatch.test.ts`, `twitchExtensionHost.test.ts` |
| Supplemental lane: restore completion for the same viewer, including after a transient lookup failure | `twitchExtensionHost.test.ts`; `packages/cli/tests/twitchExtensions.test.ts` |
| The scheduler tick decides from plain inputs and names its effects; one handler per effect type | `schedulerEffects.test.ts` |
| A tick's effects run with no lock held; concurrent telemetry is kept, a contradicting writer drops the decision but not the claims or tabs it produced, and an overlapping claim is requested once (#599) | `backgroundController/tickEffects.test.ts`; `tickCommit.test.ts` |
| No I/O while a lock is held, with no exceptions (#591) | `lockedIo.test.ts` (source scan); `tests/helpers/lockTracker.ts` (runtime, every harness) |
| No import cycles between engine modules, no Twitch/Kick branches in the facade, no browser-tab code outside the extension (#591) | `engineBoundary.test.ts` |
| Lock order, nested commits, commit results, hooks and settings effects | `stateTransaction.test.ts`; `backgroundController/stateCommit.test.ts` ("calls after-commit hooks…") |
| Every `SchedulerState` key merges per platform or is global | `platformState.test.ts` |
| The extension's state saves write only the changed parts (bytes bounded on a 200-campaign state), and storage holds the last saved state through failed writes and removals, restarts, foreign changes and an older version | `storageCache.test.ts` ("scheduler state in parts"), `storageMigration.test.ts` ("whole scheduler state") |
| A rollback loses nothing: an older version that starts from `schedulerState` alone ends with the same kept campaigns, reward times and removals as from a whole state, over random histories, and so does the version that comes back after it | `storageMigration.test.ts` ("after a rollback") |
| Channel points balances: at most one read per channel an hour, one at a time and five a run, on both platforms and for a Watchlist past its limit; hours of refused or failed reads end in one request per hold; no tab is opened, closed or navigated for one; an older answer never replaces a newer balance; another account's balances are never kept (#1455) | `backgroundController/channelPointsBalances.test.ts`; `browserTabs.test.ts` ("existing page context only"); `backgroundEntrypoint.test.ts`; `coreBoundary.test.ts` (one writer, no platform names) |
| Raids: one join per raid across repeats, reconnects and restarts, only for the watched channel, and a refusal that never retries, opens a page or reaches a session through hours of ticks (#1457) | `twitchRaidIntegrity.test.ts`; `backgroundController/channelPoints.test.ts` ("raids"); `twitchChannelPointsPush.test.ts` ("raid topic"); `coreBoundary.test.ts` (one writer) |
| Watch streaks: never two events on a channel within 55 seconds nor three channels in a minute, across restarts, manual watching and tab mode; a channel that never credits stops; another account's list is never used; the heartbeat's points yield and come back (#1272) | `watchStreaks.test.ts`; `watchCreditSlots.test.ts`; `keptWatchStreaks.test.ts` (the choice and the rows); `backgroundController/watchStreakLane.test.ts`; `twitchWatchStreaks.test.ts`; `watchStreakHistory.test.tsx`; `twitchChannelPointsPush.test.ts` ("watch-streak payouts") |
| The second Watchlist channel: nothing is sent with the option off; its event is never the third channel in 115 seconds, across switches and restarts in the middle of a minute; a due streak takes the place at once; a day of failures touches no session, auth health or backoff; its bonus is claimed after the farmed channel's and opens no page (#1458) | `backgroundController/secondChannel.test.ts`; `secondChannel.test.ts` (the choice and the stored record); `watchCreditSlots.test.ts` ("a spare place"); `adapters.test.ts` (a claim renews no token and is only for the channel watched) |
| Reward codes: a code appears only in the answer to `revealRewardCode`; reads stay bounded and quiet over days of refusals; one reminder per code across restarts; nothing outlives an account switch (#1454) | `backgroundController/rewardCodes.test.ts`; `twitchRewardCodes.test.ts`; `rewardCodesPopup.test.tsx`; `coreBoundary.test.ts` |

## Runtime Messages

The popup and content scripts do not call adapters directly. They send typed runtime messages from `@lurkloot/shared/messages`:

- Popup messages: `getSnapshot`, `saveSettings`, `setPlatformEnabled`, `setAutomation`, `tickNow`, `switchChannel`, `claimReward`, `revealRewardCode` and `markRewardCodeRedeemed`.
- Content-script messages: `getPlaybackControl`, `playbackTelemetry`, `getTabId` and `updateIdleWatchlist`.

The extension's dispatcher checks the sender before any handler runs. `src/core/messageSenders.ts` tells the popup and the app tab (`page`), the in-page panel (`panel`) and everything else (`content`) apart by the document address the browser reports, and names the senders of every message type. Only `page` may export credentials or diagnostics, or reset the extension. A content script's `updateIdleWatchlist` is answered without the snapshot other senders get. The check sits in the background because hiding an action in the panel's adapter does not stop that document from sending the message, and a content script shares its process with the page. A new message type does not compile until its senders are named, and a new extension page counts as `content` until it is added. `activityMessages.test.ts` guards this.

`getPlaybackControl` is intentionally gated in the background controller. A content script may only control page video elements when its sender tab is the current watch tab for that platform. This prevents normal user-opened Twitch/Kick tabs from being modified.

Its answer also says whether Lurkloot opened the asking tab itself (`ownTab`) and whether Lurkloot is what has it in front right now (`broughtToFront`). `ownTab` is true from the opening registry on, so it already holds on a new tab's first load, before the tick commits the session and `managed` turns true. It is never true for a tab of the user's that farming borrowed. `broughtToFront` comes from `frontedWatchTabs` in the tab registry, which playback priming and ad focus set only when the tab was not in front already. `isUnattended` (`src/core/unattendedTab.ts`) combines the two with the page's own visibility: a farming page that plays for nobody. A background that does not answer counts as attended. So does a page the user clicked or typed in, until its next load, and one whose video plays in picture-in-picture, which Firefox does not report to pages.

## Settings Model

`mergeSettings` in `@lurkloot/shared/settings` is the source of truth for defaults and persisted-setting normalization. It fills missing keys from `DEFAULT_SETTINGS`, clamps numeric values, normalizes channel/category/campaign lists, and removes duplicate list entries. Legacy shapes are handled beforehand by the migration registry (see [Settings Migrations](#settings-migrations)); the legacy inputs it still reads are `idleWatchlistFallbackOnly`, which decides `watchSourcePriority` for a platform block without one, and the pre-schema-10 watchlist keys it falls back to.

Important setting groups:

- Global automation: `autoStartDropFarming` and per-platform `enabled`. Farming is active while any platform is enabled; there is no master switch.
- Farming behavior: `autoClaim`, `platform.twitch.autoClaimChannelPoints`, `priorityMode`, and per platform `campaignPins`, `excludedCampaignIds`, `campaignMode`, `pickedCampaignIds`, `rewardFilter`, `skippedRewards` and `unlinkedCampaigns`.
- Platform preferences: `platform[platform].watchSourcePriority`, `platform[platform].watchlistChannels`, `platform[platform].excludedChannels`, `platform[platform].categoryMode`, `platform[platform].categories`, `platform[platform].favouriteCategories`, and `platform[platform].blockedCategories`.

`campaignMode` is `"all"` or `"picked"`. In `picked`, `evaluateCampaignFarming`
rejects an open campaign missing from `pickedCampaignIds` with `not_picked`. That
check comes last, so a campaign shows it only when picking it would make it
farmable, and an exclusion always wins over a pick. `all` ignores the picks and
keeps them. Hosts change the mode, the picks and the exclusions only through the
patches in `@lurkloot/shared/campaignPicks`, which keep a campaign from being both
picked and excluded and pick the pinned and started campaigns when the mode is
switched on.

`categoryMode` is `"all"` or `"include"`, and one stored `categories` list serves
both: `all` farms everything and leaves the list inactive, `include` farms only
the listed categories (an empty list farms nothing). Neither mode ranks —
position in the list has no scheduling meaning — and switching mode never
rewrites the array, so returning to `include` restores the selection the user
had. `blockedCategories` is the single denylist and applies in both modes;
`favouriteCategories` is the only way a category affects order, and it ranks
rather than filters. `campaignPassesCategoryFilter`, `isCampaignCategoryBlocked`
and `favouriteCategoryIndex` in `@lurkloot/shared/categories` answer all three
questions, so farming eligibility, the popup's sections, scheduler rejection
reasons and ranking cannot disagree.

### Engine ownership at a glance

The background engine (`@lurkloot/core`, `background/`) is a set of owned services behind a thin
facade (#583, #591). "Background controller ownership and concurrency" above has the detail.

- **Ownership.** `controller.ts` only composes the services and routes host entry points. Each
  service (tick coordination, heartbeat, auth health, manual watch, claims, Twitch integrity,
  channel points, the Kick runtime, supplemental sources) changes only its own state. Others use
  its queries, or react to its commits and to tick conclusions through their own hooks (#695). The
  calls that must stay in the committing operation, such as selection invalidation before a
  settings save is visible, are listed under "Settings reactions". Host events (startup, shutdown,
  reset) are wired directly in `lifecycle.ts`. Each scheduler effect type has exactly one handler,
  registered by its owner.
- **Concurrency (#585).** One transaction owns every storage write. Locks are taken in the order
  settings → Twitch → Kick → heartbeat lane → commit, and no lock is ever held across provider,
  tab or timer I/O. Stale or cancelled work publishes neither state nor activity.
- **Claims (#597).** A claim is sent with no lock held and committed onto the latest state. A
  reward stays reserved until that commit lands. Sign-in loss ends claim work, and a claim the
  provider accepted before an abort is still recorded.
- **Hosts.** Both hosts construct the controller from the same host ports and run the same jobs and
  startup reconciliation and declare supplemental sources. The extension also declares browser
  tabs and Twitch integrity capture. The CLI always watches tablessly, and jobs that need
  browser capabilities are inert there.

### Campaign ranking

`rankCampaigns` in `@lurkloot/shared/ranking` is the only campaign order in the
product. The scheduler picks from it, the keep-watching comparison reads it, and
the popup's Queue renders it, so the rank on a card is the position the engine
acts on. Four tiers, in order:

1. `platform[platform].campaignPins` — an ordered, sparse list of the
   platform's campaign ids the user placed by hand (one list for both platforms
   before schema 11, #930). Dragging a card, or typing a rank, pins that one
   campaign; everything else keeps the tier it had. Every Queue pin control
   (drag, rank, unpin, Unpin all and its count) acts only on the pins of the
   open platform's live campaigns (`platformPins` / `replacePlatformPins`,
   #922). Every other id in the list keeps its slot: a finished campaign's, one
   discovery did not report this time, so it ranks where it did when it comes
   back, and one migration 11 copied in from the other platform.
2. `platform[platform].favouriteCategories` — campaigns of starred games, in the
   user's order. A new star goes last; the Games view reorders favourites the
   way the Queue reorders pins, by dragging or typing a number (#847). A
   standing preference that survives campaign churn, so next season's campaign
   of a starred game is already high. A blocked favourite keeps its star and its
   slot in the array but takes no number (`rankedFavouriteCategories`), and
   reordering moves a favourite into a shown neighbour's slot, so hidden ones
   stay where they were.
3. `priorityMode` — one live strategy (`ending_soonest` or
   `lowest_availability`), then name, then id. When the platform's
   `rewardFilter.kindOrder` is set (#1189), `rewardOrderKind` goes before the
   strategy: the best kind, in that order, among the rewards the campaign's
   filter farms that the engine would work toward now (`isRewardAvailableToEarn`
   and not `insufficient_time`). In tier 2 it only breaks ties within one
   favourite game, and campaigns of different platforms are never compared by
   it. An opened card lists every kind among the campaign's rewards in that
   order (`campaignRewardKinds`, which can start with a kind it has no reward
   left to earn of) and marks `rewardOrderKind` there. Its "why this rank" line
   comes from the ranking itself: `rankRules` takes a list in `rankCampaigns`'
   order and names, for each campaign, the rule that placed it (`RankRule`).
   Both compare the same `RankKey`s with `compareRankKeys`, so the line cannot
   drift from the order. A pinned or favourite campaign gets its tier. Any
   other gets the most significant comparison that sets it above a campaign
   below it in its tier, which is the one with the last campaign of the tier,
   since the list is sorted by those comparisons in turn: a lift by
   `endingBeforeDailyRewards` (below), the open once-a-day window, the reward type, then the strategy's channel count or end date. The
   last of a tier, or one only its name sets apart, gets the strategy's own
   rule. The popup asks for the Queue's campaigns only (`queueRankRules`), so a
   card is compared with the cards below it, and the view carries `rankRule`.
   The popup caches views by campaign order and rule as well as snapshot inputs,
   since a repeat window can change the reason without changing the order.
4. With a platform's `unlinkedCampaigns` set to `"last"`, its unlinked campaigns
   (`isCampaignUnlinked`) that tiers 1 and 2 did not place, by the same
   strategy. The tier is assigned after the pin and favourite checks, so a pin
   or a starred game keeps its rank whatever the link state. The scheduler
   walks this order, so an unlinked campaign is farmed only once no linked one
   above it has a channel, and it gives way, mid-reward, as soon as one does,
   as any lower-ranked watch does.

Inside tiers 2–4, a campaign with an open repeat window (`hasOpenRepeatWindow`)
goes ahead of the strategy (#1118). That is a reward earned once per window,
such as a Twitch reward-campaign group earned one hour a day on six days, that
the user's reward filter farms, whose window is open now and which still has
grants to earn. A missed window cannot be made up, and each window needs little
time, so the campaign's end date is the wrong urgency for it: by end date the
GTA VI campaign ranked 56th and was never reached. Once the window's grant is
in, the parser sets `availableFrom` to the next window, the reward is no longer
available to earn, and the campaign falls back to its strategy position until
then. Pin order is never changed. `rankCampaigns` takes `now`, so the order is
a function of time; `ranking.test.ts` and `twitchRewardCampaigns.test.ts`
cover the climb, the fall back after a grant, the filter, and the tiers.

With Twitch's `endingBeforeDailyRewards` on (off by default), a campaign about
to end can go ahead of those windows (`liftedBeforeDailyRewards`). Per group, a
tier or in tier 2 one favourite game, it sums the watch time the other
campaigns' open windows still need today (the longest open repeat reward of
each). A campaign goes first when some reward it farms is `feasible` now but
`insufficient_time` after that wait, judged with `deadlineSafetyMarginMinutes`.
A reward behind prerequisites counts with the whole chain (`minutesToEarn`): the
longest chain of unmet prerequisites, then its own time, as
`orderRewardsByRequirement` times them. Prerequisites count whatever the reward
filter, since `rewardsInFarmingScope` farms every reward a farmed one waits on;
each step must meet its own deadline after its prerequisites, both when checking
whether the chain is possible now and whether it can wait. The safety margin
applies to each deadline without adding watch time to the chain. Only
campaigns `evaluateCampaignFarming` would farm count or move, so the popup,
which ranks Skipped campaigns too, keeps the scheduler's order. Being lifted is
its own comparison, `ending_before_daily`, just before the open window, so the
card's reason names it. It is a check per campaign, not a schedule, so two
lifted campaigns still order by kind and strategy.

Eligibility is always decided before ranking (`evaluateCampaignFarming`), so a
pin can never rescue a campaign an exclusion, a block or a class filter refused.
The one place a campaign's ranking group feeds eligibility is the reward kinds
the user chose for that group (#932, below): pinning or starring never makes a
campaign farmable by itself, only the group's own kinds do.
Which campaigns are farmed at all is eligibility, not a mode: a strategy is
always in effect. Each platform's `unlinkedCampaigns` is
`include`, `skip` or `last`; only `skip` is eligibility (`unlinked_campaigns_disabled`,
which a pin does not lift), and `last` is ranking only. The Queue's Rewards to
farm menu and Settings edit it with the same `UnlinkedCampaignsField`, and the
Skipped row's fix sets it to `last`. Each platform's `rewardFilter`
(`{ kinds, subscriptions }`, edited from the Queue's Rewards to farm menu and
Settings) is eligibility too. `kinds` is any of `item`, `badge`, `emote`
(Twitch supports all three, Kick only `item`; `PLATFORM_REWARD_KINDS`), an
empty list farms nothing from its group, and a benefit with no type counts as
`item`.
A benefit's type (`RewardBenefit.type`) is LurkLoot's own vocabulary,
`RewardBenefitType`: `badge`, `emote`, `code` (redeemed on the game's site from
the platform's drops inventory), `item` (delivered into the game), `pool` and
`unknown` (`REWARD_BENEFIT_TYPES`). A platform's own type names stop at its
parser, which maps them onto it and anything new onto `unknown`
(`twitchBenefitType`); Kick reports none. Shared code such as `isBadgeReward`,
`isCodeReward` and `rewardKinds` reads only `benefits`, and
`rewardBenefitTypes.test.ts` fails if a platform's field or type name appears
outside the platform modules. Campaigns stored in the older Twitch-shaped form
(`distributionType` on each benefit, `benefitType` on the reward) are converted
once on load by `normalizeStoredCampaigns`, inside `mergeSchedulerState`, so
nothing else reads that shape. A code reward's alert says where the code waits
(#1073).
`pinnedKinds` and `favouriteKinds` (#932) choose the kinds for pinned campaigns
and for campaigns of a favourite game; `kinds` is every other campaign's. A
campaign's group is its ranking tier (`campaignRewardGroup`): a pinned campaign
of a favourite game is pinned, and an unlinked one farmed last is one of the
rest. `campaignRewardFilter` is the only way to read the filter for one
campaign; every eligibility, scope and active-reward check goes through it.
Farming only pins is the favourite and other groups farming nothing; it
replaced the `farmPinnedOnly` switch (migration 12). An unpinned campaign whose
own group farms nothing is judged by the pinned kinds (`farmingRewardFilter`),
the group a pin would move it into, so `not_pinned` still names exactly the
campaigns a pin would start farming (#731), for the engine and the popup alike;
the Queue card words its skip from the same filter, and says the group farms
nothing when even a pin would not farm it. A filter saved without the group
lists normalizes them to `kinds`, so nothing changes until the user edits a
group. Because a pin or a star can then move a campaign onto other kinds,
`isRankingOnlyPatch` treats a pin as ranking-only only while the pinned kinds
match both other groups, and a star only while the favourite kinds match the
rest; an empty group is skipped by discovery before any channel work, as
pinned-only was. The Queue menu and Settings edit the groups as one grid
(`RewardKindsGrid`), Kick's included, which keeps one kind ticked across the
grid so something is always farmed. Each grid heading ticks its whole column
or row, or unticks it when all of it is ticked (`toggleRewardGroup`,
`toggleRewardKind`, #934); a toggle that would empty the grid is disabled.
The Queue's menu button always reads "Rewards to farm" and only marks, with
its accent and a dot, that something differs from the defaults: no short label
can say what the grid and the other questions hold.
`subscriptions` is `include`, `skip` or `only`. A reward matches when any of its
kinds is selected and it passes the subscription mode; a marked subscription
reward passes `skip` and
still counts under `only`. Only matching rewards and the rewards they wait on
are targeted (`rewardsInFarmingScope`): a campaign with none is skipped with
`reward_type_filtered`, carrying `filteredBy` to say which part of the filter
excluded it, and one whose matching rewards are earned with
`reward_types_obtained`.
`skippedRewards` (#1459) leaves out single rewards by the same rule, not by a
second filter beside it: `campaignRewardFilter` adds the campaign's skipped
reward ids to the filter it returns, so scope, ranking, the active reward,
`completedByRewardFilter` and the popup all follow. A card's reward count,
watch time and next reward leave skipped rewards out too (`countedRewards` in
`viewModels.ts`). A skipped reward a wanted
one waits on therefore stays in scope. Skips are keyed by campaign and reward
id, never by benefit, since several rewards can grant one benefit.
`campaignFilterMiss` ignores them, so its reasons stay about the types, and a
campaign with only skipped rewards of the farmed types left is skipped with
`rewards_skipped`. Hosts change the list only through the patches in
`@lurkloot/shared/skippedRewards`. Each entry records when its campaign ends:
`prepareSettingsCommit` updates that end from the listed campaign, and drops the
entries 30 days past it whose campaign neither the stored list nor the
finished-campaign history has (`refreshSkippedRewards`). It does so with every
settings save and at startup, never on a tick: only a save can add a skip, so
the list cannot grow between them, and `lurkloot run`, which drops every save,
has nothing to repeat. The rule errs on the late side, because a campaign can be
extended and one refresh can miss it: while a platform's stored list is empty,
as after a lost sign-in, none of its skips change, and a failed read of the
scheduler state is reported and leaves the settings save to go through without
this step. What remains is an extension that no save or startup saw, followed 30
days after the old end by a list that has other campaigns but not this one. It
changes the settings object
`applySettingsPatch` returned rather than a copy, since the CLI's settings hub
knows that object by identity. The list is also capped (`MAX_SKIPPED_REWARDS`).
The no-drops-left alert, the Watchlist's subscription-only suppression and the
CLI's subscription-wait log judge the same rewards (`farmedRewards`). The alert
marks a platform running out, so both sides of that change are judged by the
current settings: a choice that leaves nothing to farm sends it when it stops a
watch, not when the platform was idle already.
Claiming is not narrowed by either. Only a pin counts as an explicit override for keep-watching — a
favourite ranks what is picked next but never abandons earned progress.
- Tab/playback behavior: `tablessMode`, `muteFarmingTabs`, `keepFarmingVideosUnmuted`, `pauseOnManualWatch`, `autoCloseFinishedDrops`, `offlineRetryLimit`.
- Notifications: `notifyRewardEarned`, `notifyRewardEarnedFavouritesOnly`, `notifyNoDropsLeft`, `notifyChannelPointGoals`, `notifyProblems`, and the `notifications` channel block (CLI hosts only; see "Notification Channels").

The popup normalizes snapshots before rendering and normalizes patches before saving, so older stored settings get current defaults before they drive UI toggles.

## Settings Migrations

`packages/shared/src/settingsSchema.ts` is the only place legacy settings shapes
are transformed. Both hosts call `migrateSettings(raw)` on the raw persisted
payload and pass the result to normalization (`mergeSettings` in the extension,
`parseCliSettings` in the CLI, which `parseSettingsDocument` runs per account). Migration and normalization are deliberately
separate: clamping and defaulting would erase the raw property information the
deprecation diagnostics depend on.

A stored document carries a reserved `schemaVersion`; an unversioned document is
version 0. `migrateSettings` applies every migration from the stored version up
to `CURRENT_SETTINGS_SCHEMA_VERSION`, returning the migrated payload, a `changed`
flag, and structured diagnostics. A version newer than this build supports, or
one that is not a non-negative integer, throws `UnsupportedSettingsVersionError`.

A diagnostic names only a path the input document contains. Migrations chain, so
a later one can report a key an earlier one wrote in the same run (migration 9
renaming the `farmUnlinkedCampaigns` migration 8 copied onto each platform);
`migrateSettings` drops those, and the earlier diagnostic names where the value
ends up once every migration has run. A value moved onto both platforms has no
single `replacement` and lists both in `replacements`. The "migration
diagnostics" tests in `settingsMigrations.test.ts` hold every legacy fixture to
this: each path is in the input, and each replacement is in the output.

Extension storage is upgraded automatically: `loadSettings` writes the canonical
envelope once when `changed` is true, under the settings lock. It reads through
`readStoredSettings` (`packages/extension/src/core/storedSettings.ts`), which
handles the two documents `migrateSettings` refuses. One from a newer build — a
downgrade, or a worktree build copied over the loaded one — is read best-effort
and never written back on load, so the newer build can still open it until the
next save. That save, which may need no user action (startup normalization, a
provider losing its permission), writes this build's version and drops the
properties it does not know. This trades the newer document's extra properties
for an extension that keeps working. Throwing instead left every settings read failing, the popup stuck loading
and the factory reset, which saves settings on its way, unable to run. A
malformed version was never written by any build, so it is migrated from version
0 and written back. The in-page panel's content script reads two keys raw,
because the migrations would double its bundle. After startup it derives panel
visibility from storage change values and retains only the setting and tab ownership
flags. The panel defaults to off and respects saved preferences. When disabled
or managed, it removes its UI, page listeners, observers and pending layout timer.
The storage subscription stays active so the panel can return without a reload
(`inPageMenu.test.ts`). A connected nav button relies on resize and detachment notifications instead
of reading layout on unrelated DOM updates. See `inPagePanel.test.ts`.

Reading the CLI's JSONC file never rewrites it, so its diagnostics surface as startup
warnings that repeat until the user edits the file, or `serve` or `config import` saves
a change to it, and a newer version stops it at startup. Warnings print the
diagnostic's message when it has no single replacement. The CLI also drops two keys that are still valid in the extension
but meaningless headless, `tablessMode` and `enabledLogLevels`, with warnings of
its own; those are host rules rather than shape migrations, so they stay out of
the shared registry.

A settings file import without a `schemaVersion` is unversioned, version 0.

To add version N+1:

1. Increment `CURRENT_SETTINGS_SCHEMA_VERSION`.
2. Add exactly one pure `N` → `N+1` entry to `MIGRATIONS`. It receives a deep
   clone it owns outright, so it may mutate that object freely, but it must not
   reach outside it or log.
3. Emit a diagnostic for every deprecated or removed property it recognizes,
   with the full dotted path and the replacement path when one exists.
4. When an old and a current representation coexist, the current one wins and
   the deprecated one still produces a diagnostic. Migrations never inspect
   value types, so a wrong-typed current value is left for normalization to
   default rather than falling back to the legacy value.
5. Add fixtures to `packages/extension/tests/settingsMigrations.test.ts` for
   version N input, mixed old/current input, and the fully migrated output.
6. Update `defaultConfigJsonc()` in `packages/cli/src/config.ts` when public
   property names change. A per-account setting goes into both entries there.

Released migrations are never edited except to fix a data-loss defect. A later
semantic change gets a new version and a new migration.

Migration 1 consolidates every legacy shape that predates the registry: the Idle
Watchlist rename, the pre-split top-level channel-points toggle, and the
`verboseLogging` rename.

Migration 2 replaces the old `campaignVisibility` record, which in every shipped
release was display-only — it decided what the popup's Drops list showed and
never affected farming. The new split puts two settings on opposite sides of the
engine/extension boundary. Both have since been removed, so this describes the
shape version 2 introduced: `EngineSettings.farmingEligibility`
(`farmUnlinkedCampaigns`, `farmSubscriptionCampaigns`; both replaced per
platform by migration 8, and the unlinked switch by `unlinkedCampaigns` in
migration 9), which the scheduler and CLI honoured, and `ExtensionSettings.dropsListFilter`
(`showUpcoming`/`showExpired`/`showFinished`/`showExcluded`), a popup-only view
preference the CLI rejected as extension-only. Farming eligibility and list
visibility were independent: hiding a campaign from the Drops list never stops it
being farmed, and skipping a campaign class never hides it.

The migration carries over only the four lifecycle display keys into
`dropsListFilter`. It deliberately does NOT derive `farmingEligibility` from the
old record: `campaignVisibility.notLinked` and `.subscription` were list-display
preferences that never meant anything about farming, so mapping them into the new
farming gates would silently reduce farming for anyone who had merely hidden
those campaigns. Both farming flags therefore default to on and are never derived
from the old setting, so farming behaviour is unchanged for every profile. A
profile that had hidden unlinked or subscription campaigns from its list will see
them reappear in the Drops list, because those campaigns are farmed and the tool
guarantees anything it farms is visible.

Migration 7 collapses the old ranking stack into the pins/favourites/strategy
model and retires the display filter it grew alongside. `campaignPriorities`
(a dense id→number map) becomes the ordered `campaignPins` list, highest value
first; `priorityMode: "priority_list_only"` becomes the `farmPinnedOnly` switch
with the mode falling back to `ending_soonest`; a platform's
`categoryMode: "exclude"` becomes `"all"` plus `blockedCategories`, the single
denylist; and `dropsListFilter` is dropped, because the popup now groups
campaigns into Queue, Skipped, Upcoming and Completed rather than hiding classes
of them. Nothing here narrows farming: the same campaigns stay eligible, in the
order the user's own placements imply.

Migration 8 moves the global farming switches onto each platform. The global
`farmingEligibility` and `farmPinnedOnly`, and `platform.<p>.farmRewardTypes`,
are removed in favour of `platform.<p>.rewardFilter`, `farmPinnedOnly` and
`farmUnlinkedCampaigns`.

`farmRewardTypes` came from the Queue's tabs in 1.18.0, a multi-select that
farmed a reward matching *any* selected tab, while a `rewardFilter` farms one
matching its kinds *and* its subscription mode. A selection the filter can
express maps exactly: `badge` alone becomes `kinds: ["badge"]`,
`no_subscription` alone `subscriptions: "skip"`, `subscription` alone `"only"`,
and both subscription tabs, or none, keep the default. A `badge` tab together
with a subscription tab has no exact filter, so it gets none and farms every
reward: the mapping may widen farming but never narrows it. (1.18.1 and 1.19.0
mapped such a union to the intersection, so picking every tab farmed badges
only; installs that ran that build were already rewritten and cannot be
recovered, but 1.18.0 installs and CLI configs, which migrate on every start,
now get the widening mapping.) Kick ignores a `badge` tab, as 1.18.0's
normalizer did. A global `farmSubscriptionCampaigns: false` becomes `"skip"`
unless the old tabs already chose a mode, the global `farmUnlinkedCampaigns` and `farmPinnedOnly` are copied
to both platforms, and a current per-platform key always wins over a legacy one.
Each move reports a deprecation diagnostic.

Migration 9 turns each platform's `farmUnlinkedCampaigns` boolean into
`unlinkedCampaigns`: `true` becomes `"include"` and `false` `"skip"`, so
farming is unchanged; the third option, `"last"`, is only ever chosen by the
user. A current `unlinkedCampaigns` wins, and any other legacy value moves
across as it is for normalization, or the CLI's validation, to judge.

Migration 10 renames the Idle Watchlist to the Watchlist: each platform's
`idleWatchlistChannels` and `idleWatchlistStreakChannels` become
`watchlistChannels` and `watchlistStreakChannels`, and `idle_watchlist` in a
stored `watchSourcePriority` becomes `watchlist` in the same place. A document
that reaches normalization unmigrated keeps its data too: `mergeSettings` falls
back to the old channel keys and `normalizeWatchSourcePriority` reads the old
source id. Sessions and activity history stored before the rename may still
carry `idle_watchlist_selected`, `higher_priority_idle_watchlist` or
`keeping_idle_watchlist`; `currentReasonCode` (`@lurkloot/shared/events`) maps
them, applied by `mergeSchedulerState` and the popup's stop-reason labels. The
tabless heartbeat cadence key keeps `idle_watchlist`, so a persisted cadence
still matches.

Migration 11 moves the top-level `campaignPins` and `excludedCampaignIds` onto
each platform (#930). A stored campaign id names no platform, and each
platform's API chooses its own opaque ids, so the migration cannot sort them:
it copies each list onto both platforms. An id only ever matches a campaign of
its own platform, so the copy on the other one is inert, and nothing the user
pinned or excluded is lost. A current per-platform list wins over the shared
one. The Queue's pin controls only act on the open platform's live campaigns, so
an inert copy never shows or counts; Settings → Forget excluded campaigns counts
distinct ids across both lists and clears both. A pin save is now scoped to its
platform (`settingsPatchEffects`), and is ranking-only unless pinning changes
the campaign's reward kinds. A diagnostic for a v6 `campaignPriorities` map, which
migration 7 turned into `campaignPins`, names both platform paths.

Migration 12 makes reward kinds a choice per Queue group (#932) and folds
`farmPinnedOnly` into it. Two readings change, so both are rewritten while the
old meaning is known: an empty kinds list stored before it meant every kind and
becomes every kind (it now means none), and `farmPinnedOnly: true` becomes
empty `favouriteKinds` and `kinds`, the pins keeping the kinds the platform
farmed. A current `pinnedKinds` wins. `false` and any other value only report
the key. Migration 8's diagnostic for a top-level `farmPinnedOnly` follows the
value on to the reward kinds (`finalReplacements` chains spread replacements).
An older build reads an empty list as every kind, so a downgrade farms more,
never less.

Migration 14 takes watch streaks out of the watch order (#1272).
`watchlistStreakChannels` becomes `watchStreakChannels` with the default
`picked`, keeping only the channels that were still on the Watchlist, so an
update changes nobody's streaks. `watch_streaks` leaves a stored
`watchSourcePriority` and the other sources keep their order. The budget, the
retry delay and the tries tuned a watch that could fail to play; they are
removed with a diagnostic, because nothing plays now.

## Scheduler Flow

Each scheduler tick runs enabled platforms independently:

1. Pause and clean up the platform if recent manual watch activity is detected, global automation is disabled, or that platform is disabled.
2. Inside the [daily watch pause](#daily-watch-pause-1162) window, stop the watch, then skip the platform while it is in exponential backoff after repeated platform errors.
3. Take the campaigns from the committed discovery snapshot and merge progress. The tick never discovers campaigns itself.
4. Auto-claim claimable rewards when enabled. Inside the daily watch pause window the tick ends here and starts no watch. [Watch streaks](#watch-streaks-897-1272) are kept by their own job, outside this flow.
5. Select the first eligible source in the platform's normalized `watchSourcePriority`, preserving campaign and channel ranking within each source. See [watch-source selection policy](watch-source-priority.md).
6. Decide whether to keep the current target by checking channel liveness/category and recent playback or heartbeat telemetry.
7. Use tabless watching when enabled and supported, or open, reuse, retarget, or stop the watch tab through the adapter.
8. Claim channel points when enabled and supported by the adapter.
9. Persist sessions, campaigns, managed-tab registrations, and backoff state, then publish activity records through the host event sink.

Steps 1–8 decide and name their side effects; the tick's effect executor performs them with no lock held, and step 9 rebases the result on whatever else committed meanwhile. See [Scheduler tick effects](#scheduler-tick-effects-599).

Campaign ordering is shared across platforms and lives in one function,
`rankCampaigns` (see [Campaign ranking](#campaign-ranking)): pinned campaigns in
pin order, then campaigns of favourite games in the user's order, then the single live
strategy, then name and id, and last the unlinked campaigns of a platform set to
farm them last. Channel ordering within the selected campaign is also shared.
Allow-listed channels rank first. With `preferKnownChannels` (on by default),
Watchlist channels rank ahead of live follows, and live follows rank ahead of
other channels. `preferredStreamLanguages` breaks ties, then viewer count. Per-platform blocked channels
(`excludedChannels`) are never watched: they filter campaign, supplemental
provider and idle Watchlist candidates, stop a watch already on one, and keep
watch streaks off them. The streak job reloads settings after fetching the list
so a channel blocked during discovery receives no watch event. `isChannelBlocked` in `@lurkloot/shared/blockedChannels`
is the one check, by any name the channel has (`ChannelCandidate.aliases`), so a
caller that has the channel passes it whole; only a watch the user starts ignores it. The per-platform
`unlinkedCampaigns` (`skip` only), `rewardFilter`, and `blockedCategories`
narrow eligibility before ranking.

The same channel ranking holds while a drop is farmed (#1209). When a channel
of a better rank, a preferred stream language included, is observed live for the campaign being farmed, the current
watch moves to it (`higher_priority_watchlist` for a Watchlist channel,
`target_changed` for a follow or a language). The fast path that keeps the top campaign
without a search first looks for such a channel in the selection view
(`preferredChannelLiveForCampaign`), and `shouldKeepWatching` stops a same-campaign
watch for one (`preferredChannelRanking`). Only a strictly better rank moves the
watch, so two channels of one rank never trade places, and drop progress, which
belongs to the account, is kept. As in selection, the allow list outranks
preference: a known channel outside it never takes over from an allow-listed
one. Both read the discovery snapshot, so the
takeover adds no provider requests. `scheduler.test.ts` ("known channels take
over the drop being farmed") covers both paths and Kick-style batched discovery.

A known channel that earns nothing would take the watch straight back after
the no-progress rotation (#400) moved it away, so the session records a
*no-progress hold* (`WatchSession.noProgressChannels`):

- **Owner.** The scheduler writes the record once per tick
  (`nextNoProgressChannels`). The scheduler and discovery read it only through
  `packages/core/src/core/noProgressHold.ts`, so they agree on its scope and on
  when a hold has expired.
- **Scope.** One campaign and reward. The record keeps that scope through an
  idle stretch, such as every channel going offline, and is dropped once a
  different reward is farmed.
- **Creation.** Only a move creates a hold: the channel the rotation leaves.
  A stalled channel the rotation stays on, because nothing else qualified,
  gets none.
- **Length.** 30 minutes, doubling with each further stall on the same channel
  for the same reward, up to four hours (`noProgressHoldMs`). It expires because a stall is only
  `offlineRetryLimit` flat progress readings (three by default) and platforms
  report progress late, so a channel that earns can be marked too. It grows
  because a campaign can earn on fewer channels than its allow list says, for
  example one restricted only in its description, and retrying such a channel
  every half hour costs minutes each time.
- **Release.** An entry goes once its reward earns a minute while that channel
  is watched, even when the watch moves away on the same tick.
- **Selection.** `preferredChannelRanking` never hands a held channel the watch,
  and full selection ranks it last for that reward, as it ranks the channel
  that just stalled. Both stay reachable as a last resort, so selection still
  falls back to them when no other channel qualifies.
- **Discovery.** Kick's batch, and the plain per-channel loop, stop a
  campaign's ordinary candidates at the first live match, and the current
  channel comes first. Once a progress reading comes back flat,
  `collectDiscoverySnapshot` still checks the current channel but lets the
  chain continue past it, and it checks held channels last. Without this an
  alternative was never observed, and selection could only fall back to the
  channel it was leaving or to one on hold. The current channel must stay
  observed: offline detection reads its liveness, and the selection view
  reads an unobserved current channel as live. The extra checks happen only
  for the farmed campaign while its progress is flat or a hold is active.
  `discoverySnapshot.test.ts` ("channels the no-progress rotation leaves")
  covers this.

A campaign can credit nothing on any of its channels. Rotating channels never
leaves it, so it would keep every campaign below it from being farmed (#1448).
The scheduler therefore keeps a *campaign hold* per campaign
(`SchedulerState.campaignHolds`, `CampaignHold`):

- **Owner.** `decidePlatformTick` writes the records once per tick
  (`updateCampaignHolds`, over `nextCampaignHolds` in
  `packages/core/src/core/campaignHolds.ts`). The engine and the popup read
  when a campaign is set aside through `campaignsSetAside` in
  `@lurkloot/shared/campaignHolds`, so they agree on it. The records are part
  of the state and not of the session: `noProgressChannels` goes once another
  reward is farmed, and these must outlive that and a restart.
- **Scope.** One campaign, the reward being earned, and the account that
  watched.
- **Evidence.** The watch time between two good readings with no rise between
  them, whichever channels it was on (`withUncredited`). Each check adds the
  time that was really watched (`uncreditedWatch`): the channel live, and the
  heartbeat or the playback healthy. It waits in `uncheckedMs` until a good
  reading decides about it, so checks that cannot read the progress delay the
  evidence and never prevent it. A channel can stall on such a check, and the
  hold then starts on the evidence of the good readings before it: waiting for a
  stall on a good reading could take forever. The time runs to the end of each
  check, so a channel search after the reading counts too. That does not add up:
  over a whole round it is one search at most. One reading answers for five
  minutes at most, because a longer gap can hide a computer that slept or a
  platform that was down. A pause and a sign-out never count. Watchlist
  sessions, supplemental sources and rewards that watching does not advance have
  no reading, so they never have a record. This is not a failure:
  `criticalHealth` does not read it.
- **Readings that are not good.** An adapter that could not read the farmed
  campaign's progress says so with `DropCampaign.progressUnread`: on Twitch when
  the read of the running session fails or has no minutes, and for a reward
  campaign when no drops tray listed it in that refresh; on Kick when the
  progress request fails (a refresh that has to be complete fails instead). A
  failed refresh and a tick that reuses an older snapshot are not good readings
  either. Twitch answering that no drop is being earned is one: that is what it
  has to say on a channel that credits nothing. So is Twitch naming a drop of
  another campaign.
- **Lower readings.** A reading below the highest one so far
  (`CampaignHold.watched`, per reward) comes from the slower inventory, which
  can stand still for a while as the campaign earns. The time behind it counts
  for a third, so it takes 54 minutes instead of 18. The evidence starts over at
  the first lower reading, and whenever the lower readings rise themselves
  (`lowerMinutes`). A reading that only alternates between the two sources is no
  rise. Every retry with a lower reading takes as long, not only the first round.
- **Setting aside.** `selectWatchTarget` decides it when a channel stalls, so
  the same tick moves on. It takes 18 minutes of evidence
  (`CAMPAIGN_HOLD_MIN_UNCREDITED_MS`), well past the few minutes by which
  platforms report late, and three channels tried, or every live one if there
  are fewer. With a check a minute that is minute 20, and it stays within the
  hour when only one check in four can read the progress. A longer Scheduler
  interval takes longer, because one reading answers for five minutes at most:
  60, 120 or 180 minutes over three channels with a check every 5, 10 or 15
  minutes. When the farmed campaign is not at the top of the ranking, as when
  the one above it has no live channel, a full selection runs every tick and
  passes over a stalled channel only once the campaign is in doubt
  (`campaignDoubted`): the 18 minutes are there or it was set aside before.
  Until then late progress changes nothing.
- **Length.** Like a channel's hold: 30 minutes, then twice as long each time,
  up to four hours. The campaign is never skipped for good.
- **Selection.** `rankForWatching` puts campaigns set aside after all the
  others. They stay in the list, so when nothing else can be farmed one is
  still watched, as before, and Drops never yields to a source below it because
  of a hold. The startup search, which selects from the first campaigns it has
  read, leaves them out until every campaign was read.
- **Next round.** Once a campaign is in doubt, the channels already tried go
  last in selection and in discovery (`triedChannels`), the one tried longest
  ago first, so a campaign with many channels goes on where it stopped instead
  of starting over. Both go by the records `currentCampaignHolds` keeps:
  discovery can stop at the first live channel, and selection cannot choose one
  that it left out.
- **Release.** `currentCampaignHolds` drops a record when the reading of any
  reward of the campaign rises above the highest one seen, which is a credited
  minute, when its reward is claimed, expired or gone, and when a repeating
  reward starts a new window (less than half of the highest reading, while it is
  a watch reward: one that no drops tray lists has no minutes). The user pinning
  the campaign, or moving its pin above another, ends the hold at once. The top
  pin cannot move up, so it has to be unpinned and pinned again. A campaign that
  cannot be farmed for a while, or that refreshes miss before it ends, keeps its
  record: a gap is no reason to try it sooner. Without an end date the record
  outlives the last watch or hold by a day.
- **Outages.** When a platform credits nobody, campaigns are set aside one
  after another. A hold is marked `maybeOutage` until a campaign on that
  platform is credited. If two or more are marked when that happens, their
  holds end at once, so the user's order is back within minutes. That happens
  once per campaign (`retriedEarly`) until it is credited itself, and its count
  of holds stays, so campaigns that really credit nothing do not keep ending
  each other's holds. A single campaign set aside waits its hold out, because
  that looks the same as a campaign that credits nothing. So does a campaign
  that used up its early retry, as when a minute is credited in the middle of
  an outage.
- **Limits.** Progress that a platform reported in jumps of 20 minutes or more
  would look like no credit, and the campaign would be set aside again and
  again while others can be farmed. No reward has been seen to report that
  slowly. Five minutes or more of failed reads followed by 15 minutes without a
  rise can set a paying campaign aside once. A campaign that is never watched for five checks in a row, because a
  source above Drops keeps interrupting it, never stalls on a channel, so it is
  not set aside.
- **Reporting.** Each hold emits one `campaign_set_aside` activity event. The
  campaign's Queue card says until when it is set aside, or, while it is farmed
  because nothing else can be, that watching it earns nothing.

A managed tab is reused across these switches, so holds never open tabs in a
loop. `campaignHolds.test.ts` drives this for up to 48 hours of ticks,
`campaignHoldProgressReads.test.ts` does it with the real adapters reading the
progress, and `backgroundController/campaignHolds.test.ts` through the whole
tick.

### Switching channel by hand

**Switch channel** in the status strip moves the drop being farmed to another
channel (#1456). Nothing but the platform's tick starts or moves a watch, so the
button only leaves a request for it:

- **Request.** `switchChannel` names the channel the user saw. `channelSwitch.ts`
  puts `WatchSession.channelSwitch = { id, from, campaignId, rewardId }` on the
  session, so the request is for one drop on one channel, runs the
  platform's tick at once (trigger `channel_switch`) and replies with what came
  of it. If the watch has already left that channel, for another client's press
  say, nothing more happens. A press while one is running for the same channel
  gets that one's answer, and so does one within ten seconds of "no other
  channel", as long as the same drop is still watched there.
- **Lifetime.** The `id` belongs to one press, and only the process that took the
  press knows it (`runningSwitchId`, in memory). Discovery and selection see the
  request only while that press waits (`requestedSession` in `discovery.ts`).
  The request stays on the session until a selection has evaluated it
  (`SnapshotSelectionResult.channelSwitch` is set). A tick that was already
  running when the user pressed selects from an older state and says nothing about
  it, so it leaves the request for the press's own tick. A press runs three ticks
  at most. When it ends without an answer, the request is withdrawn. When the
  process dies first, the request stays in storage, but the next process ignores
  it and its first tick removes it. Either way it never moves the watch later on.
- **Discovery.** Discovery normally stops at the channel being watched, so with a
  request it looks past it and marks the snapshot with the request's id
  (`switchId`). Only that snapshot can answer. One collected before the press, or
  for an earlier one, says nothing about other channels now. A refresh that failed
  gives the answer `failed`, never "no other channel". So does one that found no
  other channel but could not check one that may be (a best-effort check that
  failed, `uncheckedAlternatives` in the refresh metrics). `failed` is not
  repeated without a search.
- **Selection.** `answerChannelSwitch` in `scheduler.ts` runs after the ordinary
  selection. A reward that finished, a campaign that ended and a higher-ranked
  campaign are handled as on any tick, and the drop that follows is not moved: the
  answer is `not_watching`. Only the drop the request names, while it would stay
  on that channel, is moved, by the ordinary channel ranking without the channel being
  left and those on hold for the reward. As in every selection, channels the
  campaign was already watched on without credit (`triedChannels`) go last. If
  none remains, the watch goes on
  untouched.
- **No evidence.** This tick comes seconds after another one, so minutes that did
  not move are not a reading. `shouldKeepWatching` leaves `offlineChecks`,
  `playbackChecks`, `noProgressChecks` and the minutes baseline as they were, and
  never calls the channel stalled, and `uncreditedWatch` adds nothing to the
  campaign hold's evidence. A channel confirmed offline, or one that left
  the category, is still left as usual.
- **Hold.** The channel that is left gets the no-progress hold's shortest length,
  30 minutes. It adds no stall, so it does not lengthen a later hold, and it is
  not evidence that the channel earns nothing. So once no other channel is live,
  the channels the user left (`stalls: 0`) are tried before the one that stalls
  now and those that stalled earlier, whatever their viewers
  (`heldLoginGroups` in `noProgressHold.ts`, used by selection and discovery
  alike). A drop moved to a channel that does not pay goes back at the first
  stall. The reason code is `channel_switched`.
- **Tabs.** The tick reuses the managed tab, as for any change of channel. A move
  can still open one, when the old tab is gone or the new channel cannot be
  watched without it. `hasRoomForExtraTick` in `criticalHealth.ts` therefore
  reads the churn detector's own evidence and refuses a press unless a watch tab
  and a page context both still fit under its limit. It counts the tab that was
  already open, every reward and rejected page contexts, so presses alone cannot
  trip the detector. With `criticalFailurePromptEnabled` off the scheduler ignores
  the detector, and so does a press.

`backgroundController/channelSwitch.test.ts`, `discoverySnapshot.test.ts` ("a
request to leave the current channel") and `scheduler.test.ts` cover this.
`channelSwitchPopup.test.tsx` covers the button. It shows only for a drop
(`canSwitchChannel`), and not when the campaign is limited to one channel.

For exactly how a campaign's farmability (`campaignFarmable`, feeding `isEligible`) and the popup list it lands in (`campaignSection`) are decided — and why they deliberately diverge on reward timing — see [`campaign-farmability-visibility.md`](campaign-farmability-visibility.md).

## Same-Origin Fetching

In the extension, most platform calls go through the page-context fetch helpers in `packages/extension/src/core/browserTabs.ts`, bound to the browser by `packages/extension/src/core/tabs.ts`. They find or open a temporary tab on the platform origin, then execute `fetch` in the page `MAIN` world. This keeps requests inside the browser's normal logged-in session and any page clearance context.

For Kick, `pageFetchJson` reads `session_token` from the Kick page context and adds it as a bearer token for `web.kick.com` API calls. For Twitch, GraphQL requests use Twitch's public web client id and normal browser credentials unless a public channel check explicitly passes `credentials: "omit"`. Twitch claim mutations also replay a short-lived Client-Integrity bundle captured from page-origin Twitch GraphQL traffic. When Twitch rejects a token the extension's own page context minted within the last five minutes, a second such rejection holds every mint (readiness, proactive refresh and rejection recovery) instead of opening another twitch.tv tab for another rejected token (#1003). The hold is a stop, not a backoff: it lifts only when a tab the extension did not open supplies a new token (the registry records every tab it creates, watch tabs and page contexts alike, in `extensionCreatedTabs`), or when the integrity lifecycle restarts (Twitch turned off, a host reset, shutdown). While it holds, tick readiness lets Twitch through without a fresh token rather than holding it out, so the tick keeps farming on its fallbacks instead of stopping once the held token ages out. The hold is in memory, so a service-worker restart allows one more short episode. The rule lives in `tabRegistry.ts` (`noteTwitchIntegrityRejected`), and `twitchIntegrityMintHold.test.ts` drives three hours of rejected ticks and asserts the opens end. Only a request that also carries `Authorization` is captured: a signed-out page sends Client-Integrity for an anonymous session, which no authenticated request can use (`integrityFromHeaders`).

Temporary page-context tabs are reference-counted per origin and removed after the fetches complete when the extension created them. Existing user tabs reused for page-context fetches are not closed.

Every page-context fetch takes only a page with the extension's own cookies (`sharesExtensionCookies`, #1484): one in a private window or a Firefox container can be signed in to another account, whose campaigns would be read and rewards claimed. A managed context without them is closed and replaced. A tab opens in the front window by default, so when that may be private, `pageContextWindow` names a normal one, and with only private windows open the request fails without opening a tab. Where Firefox always uses private browsing the extension runs there too (`extension.inIncognitoContext`), and those pages are the ones that share its cookies.

A request that only fills in a display must not open a tab. With `PageFetchOptions.existingContextOnly`, `pageFetchJson` runs in a page context that is already open and usable and otherwise throws `ManagedPageContextBlockedError`; it never opens, closes, navigates or takes ownership of a tab, and its answers are no page-context recovery evidence. Kick's channel points balances are read this way (#1455).

Kick may retain an extension-owned page-context tab when its service-worker fetch is rejected. One extension-host tracker receives successful route callbacks from every Kick fetcher, including the controller-lifetime tabless watcher, and drains only after scheduler state persists; residual evidence is discarded on every uncommitted tick exit. A fallback always resets recovery immediately, including on an incomplete cycle; only a complete, error-free direct cycle advances it once, regardless of request count. After the configurable number of consecutive direct cycles (three by default, 1–10 in Advanced settings), the extension verifies and closes that exact managed tab. Unreadable ownership is retained for a safe retry. While recovery closes a tab, the owner keeps tracking it and prevents a fallback from opening a replacement until closure is confirmed. The counter is persisted with scheduler state so service-worker restarts do not reset or resurrect ownership. The engine drives recovery through the host's `PageContextPort` (#598): `recover(platform, { countBackgroundSuccess }, emit)` after a committed cycle, and `discardRecoveryEvidence(platform)` on an uncommitted exit. The extension's port (`createExtensionTabPorts`) holds the tracker, applies the configured threshold and runs the registry's recovery rule. The CLI has no browser page-context tabs and does not expose this setting.

## Platform Origins and the Socket Host

`platformRequestPrivacy.test.ts` checks both background auth probes for product identifiers
and browser identity overrides, and limits platform header rules to Origin.

The extension never presents its own `chrome-extension://` or `moz-extension://` origin to Twitch or Kick (#792). Chrome attaches it to every non-GET request and every WebSocket handshake, whatever the fetch mode, so the browser rewrites it instead.

- **HTTP.** `packages/extension/src/core/platformRequestOrigin.ts` installs dynamic declarativeNetRequest rules at every background start. They set `Origin: https://www.twitch.tv` on the extension's own non-GET requests to `twitch.tv`, `ttvnw.net`, `twitchcdn.net` and `live-video.net`, and `Origin: https://kick.com` on `kick.com`. Granted GET/HEAD requests carry no Origin and are left alone.
- **Sockets on Chrome.** Chrome never applies declarativeNetRequest to a socket the service worker opens, but it does apply it to one opened by a document or a worker that document spawns, as long as the extension holds the host's `wss://` permission. So every platform socket — Twitch Hermes and chat IRC, Kick realtime (Centrifugo or Pusher) and Kick's viewer socket — opens in one offscreen document, the socket host (`entrypoints/socketHost/`, reason `WORKERS`), inside a dedicated Worker (`src/core/socketHostWorker.ts`). Two more rules, limited to `websocket` requests from the extension, set the same Origins on `twitch.tv`, `kick.com` and `pusher.com`.
  - The service worker gets a `WebSocketFactory` (`src/core/socketHostFactory.ts`) whose sockets talk to the host over one runtime port named `socket-host`. The port is accepted only from the host document's own URL, never from a tab.
  - The host opens only the URLs in `src/core/socketProfiles.ts`. Each profile drops what its client never reads before it crosses the port: IRC keeps the commands chat presence handles (`TWITCH_IRC_CLIENT_COMMANDS`); Kick realtime keeps protocol frames and `drops_*` channels. Busy chats therefore never wake the worker.
  - While any socket is open, the host sends a keepalive every 20 s, so the worker stays as alive as its own socket traffic used to keep it. When the port drops, the host closes every socket and the clients' reconnect logic takes over. The document closes 10 s after its last socket.
- **Sockets on Firefox.** Firefox has no offscreen document, and its declarativeNetRequest skips the background page's sockets, so a blocking `webRequest.onBeforeSendHeaders` listener (`src/core/platformSocketOrigin.ts`, `webRequestBlocking`) sets the same Origins. It touches only sockets whose `originUrl` is the extension itself.
- **Twitch's answers on Firefox.** Firefox writes the answer to every POST to its disk cache, where no later request can match it, and Twitch sends no `Cache-Control` with its GraphQL answers. So on Firefox one session rule (`src/core/twitchAnswerStorage.ts`) sets `Cache-Control: no-store` on the answers to the extension's own POSTs to `gql.twitch.tv`. It changes no request: `cache: "no-store"` on the fetch would add `Cache-Control: no-cache` and `Pragma: no-cache` to it. Chrome never stores the answer to a POST, so it has no such rule.
- **Fail closed.** `src/core/socketAdmission.ts` admits a socket only once its Origin can be set — the rules are installed (Chrome) or the listener is registered (Firefox) — and its `wss://` host permission is granted. Otherwise the socket closes with 1006, one English diagnostic says why, and the client's backoff retries.

- **Twitch Extension providers (#798).** A provider with its own socket backend declares `backendSocketOrigin` in `packages/core/src/extensions/registry.ts` (Fortnite today). It is optional, requested in the same prompt as `backendOrigin` and required with it (`twitchExtensionProviderOrigins`). Its socket opens in the socket host like the platforms' sockets, under a websocket-only rule (ids from 9105) that presents the provider's extension frame origin, `https://<extension-id>.ext-twitch.tv`. On Firefox the same `webRequest` listener covers it. The Fortnite profile forwards every frame, because its driver reads them all.

Core asks a `WebSocketFactory` to open a URL. The CLI passes Node `ws` sockets,
which set their headers directly:

- **CLI Hermes (#1084).** `packages/cli/src/transport/twitchHermes.ts` builds the Twitch push socket for both CLI transports. It permits only `wss://hermes.twitch.tv` URLs without userinfo and sets only `Origin: https://www.twitch.tv`. An error listener absorbs Node's socket error before the close event. The adapter's socket close resolves on that event. The `ws` two-second close timeout destroys the connection if the peer stays silent. Controller shutdown awaits this close for one-shot runs, signals and stdin EOF. `twitchHermes.test.ts` checks the URL allow-list and upgrade headers. `runHermes.test.ts` drives shutdown against a local peer that ignores close.
- **CLI Twitch chat IRC.** The CLI passes a plain `ws` socket as its own
  `chatWebSocketFactory`. IRC needs no Origin header.
- **CLI Kick.** The chat socket uses the same realtime endpoint allow-list as the
  extension and sets only `Origin: https://kick.com` in the handshake options.
  The viewer and Pusher discovery sockets retain their existing handshake.

## Twitch Integration

`TwitchAdapter` uses Twitch GraphQL at `https://gql.twitch.tv/gql` with persisted query hashes and the public Twitch web client id.

- Campaign discovery calls `Inventory` and `ViewerDropsDashboard`, then fetches campaign details for active/upcoming connected campaigns.
- Progress refresh re-reads `Inventory`; while watching, it also queries `DropCurrentSessionContext` to update the current reward's watched minutes.
- The claim history in `Inventory` (`gameEventDrops`, `earnedDropRewards`) lists every drop the account ever got, and only a claim changes it. With inventory v2, a refresh that only a timer asked for (`AdapterOperationOptions.routine`, set for the `alarm` trigger alone) sends `progressQuery`, the part of the inline query for the campaigns in progress, and `TwitchClaimHistory` (`inventory/claimHistory.ts`, on `TwitchDiscoveryState`) joins the answer with the last full one. `twitchClaimHistory.test.ts` enforces the rules, among them that over random account lives the campaigns equal those of full reads.
  - Only each `self` part comes from the short answer. The stored query selects other fields than the inline text (no end dates, sized box art), so a campaign keeps the shape the full answer gave it.
  - A short answer counts only if it is the same account and lists the same campaigns, drops and claims as the last full answer, with no fewer minutes and nothing else about a campaign changed. Otherwise the same refresh reads everything. The first short answer after a full one has no earlier short one to compare with, so there only the terms of each drop (minutes, subscriptions, prerequisites, benefits) are compared, where both answers name them.
  - Every read is full for 5 minutes after a claim (our own counts from when it is sent), after a campaign left the list or was changed, and at the start: a claim can be late in the history. It is also full after 30 minutes, after more than 3 minutes without an answer, while the farmed campaign is not in progress (it may be finished), while a drop waits for one whose claim only the history shows, and with fewer than 50 entries of history.
  - What stays late is a reward granted without a trace in the campaigns in progress, such as a subscription reward Twitch lists without a `self`: it shows as claimed after up to 30 minutes, or on a manual check. It is never farmed for longer than one refresh.
  - A short read that is lost or rejected fails the refresh as a full one does, with no second request. A refused, broken or contradicted one is followed by a full read. The second failure in a row pauses short reads for 30 minutes, doubling up to a day, with one diagnostic.
  - Inventory v1 always reads in full: without earned rewards, benefit ownership decides about campaigns in progress too.
- Reward order: Twitch sends a campaign's `timeBasedDrops` in no fixed order, but the popup's reward list, its "Next reward" and the scheduler's watch target (`activeReward`) all read `campaign.rewards` in order. The Twitch parser uses `orderRewardsByRequirement` in `shared/src/rewards.ts` on parse and after merging progress into cached details. Applying or removing a subscription mark runs the same ordering when it changes a reward’s watch requirement. The order is watch tiers by the minute of watching at which each can be claimed (its own minutes after its preconditions'), then subscription and action tiers by `requiredSubs`. Ties keep Twitch's order. Circular prerequisites sort after reachable watch tiers and keep their order across refreshes. `parsers.test.ts` ("Twitch reward order") enforces it.
- Candidate discovery prefers campaign allowed-channel data. If none exists, it queries `GameDirectory` with the DropsEnabled tag and sorts by viewer count. An allow list Twitch reports with `allow.isEnabled: false` counts as none.
- Twitch opts into groups of three independent candidate listings per discovery lane. Each group settles before ordered selection, so directory requests do not overlap stream-check batches. Most of those listings come from `prepareCampaignChannels` ("Discovery work"), which reads two batches at a time, first the directories and then the streams. A failed listing stops the scan and fails the refresh, unless a campaign ranked above it already was the choice, including a directory HTTP 429 within a multi-category lookup. Other adapters default to one listing at a time.
- Twitch keeps up to 8,192 successful stream observations per discovery state for allow-listed channels (30 seconds live, up to 150 seconds offline). A login Twitch answers with a null user (deleted or renamed) is kept until the next refresh starts, so campaigns that share it ask once, on a slow connection too, and the next refresh notices if it is back. The first offline observation expires after 30, 90 or 150 seconds by channel ID. Further offline readings last 150 seconds so the three groups stay apart on a one-minute cadence. Each campaign recomputes category and eligibility. Playback notices invalidate that channel and fence outstanding writes. Identity changes replace the cache. Explicit checks and active broadcast observations bypass it.
- Followed channels come from an inline `FollowedLiveChannels` query (`currentUser.followedLiveUsers`), cached for 5 minutes in `TwitchDiscoveryState` (injected, so the cache survives the extension reconstructing `TwitchAdapter` every tick). A tick never blocks on this: a cached value, even a stale one, is returned immediately and refreshed in the background; only the very first lookup ever (nothing cached yet) awaits the request. A signed-out session or a failed lookup answers with an empty list, and selection falls back to viewer count.
- Channel validation calls `StreamInfo` with an inline public query and anonymous credentials to avoid logged-in integrity-token failures. For live category matches, it briefly caches `DropsHighlightService_AvailableDrops` results to confirm the selected campaign; unavailable or malformed confirmation data falls back to the live/category result. If a single `StreamInfo` check fails, validation falls back to parsing channel page HTML; a refused batch does not (see [Discovery work](#discovery-work)).
- Special Events (`509663`) and IRL (`509672`) campaigns with an allow list skip the category match (#784): their participating channels stream their own category. The watch still reports the category the channel is actually streaming. Without an allow list, the streamed category must match as usual.
- Reward claiming calls `DropsPage_ClaimDropRewards`.
- The codes of finished reward campaigns are read apart from everything here: see [Reward codes](#reward-codes-1454).
- Reward campaigns (#904) are campaigns that Twitch lists apart from drop campaigns. Some are sitewide, such as the Pokémon badge events; others belong to one game, such as Fallout 76's code rewards (#1073). `packages/core/src/platforms/twitch/rewardCampaigns.ts` owns their queries and parsing, and they join the normal Drops queue as `DropCampaign`s with `sitewide` taken from Twitch's `isSitewide`. The adapter remembers which campaigns are reward campaigns (`TwitchRewardCampaignCache.isRewardCampaign`), and claims their groups by the drops tray's statuses whether or not they are sitewide.
  - Discovery: an inline `rewardCampaignsAvailableToUser` query lists them, keeping the watch-based ones, sitewide or not. Each campaign's structure comes from an inline `dropsCampaign(id)` query: reward groups, their `categories`, and repeat and lane config. A campaign whose groups name no category earns in the game the listing gives it, which also supplies its `gameName`, box art and directory slug. The persisted dashboard query is left alone, because the CLI's integrity check replays it.
  - Progress: per-user progress (`self`) comes only from a channel's drops tray (`channelDropCampaignsProgress`). The farmed campaign's progress is read from the watched channel on every refresh. Every other campaign is read from live channels in its categories, at most every few minutes. A sitewide campaign is listed by any channel's tray, so one channel per category is read. Each campaign due gets a fair share of the per-refresh probe limit, so a campaign with many categories, or one no tray ever lists, cannot starve another.
  - Participating channels (#1073): a reward campaign that is not sitewide, such as a game's code reward, runs only on channels whose tray lists it; the top Drops-enabled stream of its game may run a different drop. Every tray read records which reward campaigns it listed (`rememberTray`): a listing counts for five minutes, its absence for an hour, so the search for a participating channel works down the game's directory instead of re-reading its top streams. Discovery reads channels known to list the campaign first, then the game's top 30 Drops-enabled streams, skipping channels whose recent tray did not list it. Channel selection and the watched channel's re-check treat the tray as the campaign's availability check, in place of `AvailableDrops`, which never lists reward campaigns, whatever the strict-availability setting: at most four unread trays per selection, and a channel left unread is not selected. A failed tray read rejects a candidate but leaves an existing watch alone (#400).
  - Named channels (#1530): a reward group can name the channels it counts on (`progressCriteria.channels`), such as one streamer's Minecraft reward. When every watch group of a campaign names the same ones, they become its `allowedChannels`, and it is farmed on those channels only, like a drop with an allow list. It is never treated as sitewide, so the tray is always its availability check. Groups that name different channels, or a mix of named and unnamed, do not fit one allow list: those that name channels stay action rewards.
    - Normally selection reads the live channel’s tray. When a lane needs choosing first, discovery checks one named channel per probe window, rotating through them within the shared probe budget. Only live channels cost a tray read. A tray that does not list the campaign is asked again after five minutes, not an hour, as the stream may have only just started.
    - While its progress is unread, the campaign is farmable and waits for its channel. Before a channel is selected, its latest tray must report a group with something left to earn, excluding claimable groups (`hasGroupLeftToEarn`), so a finished campaign is never watched.
    - Once every watch group has been read, the last progress stands in however old it is, so a finished campaign stays finished while the streamer is offline. A repeating reward has no `claimKey` while its progress is unread: the first grant's key would mark it claimed.
  - Fail-closed rule: a group whose progress nobody has reported is never watched, so a finished group cannot be watched for ever. It is an action reward, except in a campaign that waits for a named channel, where the check above comes before the watch.
  - Caching: the listing, structures, progress, equipped lanes and category slugs are cached on `TwitchDiscoveryState.rewardCampaigns`, which an account switch replaces.
  - Backoff: every read is backed off whatever its outcome. A listing or structure read that fails, or a campaign that no probed tray lists, is tried again only after its freshness window, so a persistent failure costs a bounded number of requests, not one per tick. A campaign a tray lists counts as answered even where some of its groups carry no `self`.
  - Failure isolation: a failure anywhere in reward discovery never fails the refresh or reaches auth health. The drop path has already proven the session, so the last reward campaigns stand in.
  - Probe order: a campaign is marked probed only once a probe actually ran for it. A campaign the per-refresh probe limit skipped goes first on the next refresh, rather than being starved by one that keeps using up the limit.
  - Lane reads: a failed read keeps the last known lanes and is retried after 30 seconds, doubling up to the listing window while it keeps failing. Equipping a lane bumps a generation, so a lane read that started before the pick cannot put the old lane back.
  - Account switches: a refresh writes only into the cache it captured when it started, so a read in flight for the previous account cannot fill the new account's cache. `adapter.selectRewardLane` is provider I/O, and the lock guards in the tests forbid it under a state lock.
  - Unknown statuses: a group status this code does not know is never farmed, and is reported once.
  - Lane choices: a track gates only when it offers at least two lanes. A campaign waiting for a lane stays eligible, so it is listed under Action required with the picker rather than hidden as having no rewards.
  - Rewards: each reward group is one `DropReward`. A group earned once per window carries `repeat`, and its `claimKey` names the grant (`user#campaign#group#grant`). `preserveClaimedRewards` records a keyed claim under its key alone, so claiming today's grant never marks tomorrow's claimed. While a group waits for its next window, `availableFrom` is that time, and the engine's `reward_not_started` rule keeps it unfarmed until then.
  - Categories: a campaign with `categories` matches a stream in any of them. It is blocked only when every one of them is blocked. The scheduler and the discovery lane pass `campaignForWatching` (the allowed categories only) to every channel lookup and check. The per-channel `AvailableDrops` confirmation is skipped, because a sitewide campaign is never listed there.
  - Claims and lanes: a reward group is claimed with `dropInstanceID = user#campaign#group`, and success follows the drops tray's statuses. Groups on a track's lanes earn only on the equipped lane (`trackSelections`). The popup's lane picker sends `selectRewardLane`, which calls `setTrackSelection`. The background answers `{ selected }` as soon as the platform has, then ticks only that platform in the background with `manual_tick`, which forces its re-selection and bypasses backoff; the refresh starts only after the lane changed. The popup shows the pick from the click until the campaign reports the lane equipped (or, once taken, for at most two minutes), and on `selected: false` or a failed request goes back to the equipped lane and says the pick failed. Like Twitch's own Swap list, the picker offers only lanes with a group the drops tray reports `IN_PROGRESS`, and a campaign with none waits on nothing. An account with no badge to evolve gets no progress on any evolution group, so it is offered no lane. Lane ids are opaque and nothing names the badge a lane evolves, so the picker also says a line needs that badge.
- Channel points claiming uses live Hermes `claim-available` when the advanced setting is on; `ChannelPointsContext` remains the alarm fallback.
- Every CLI Twitch sign-in attempts Hermes (#1084, #1101) with its effective Client-ID and OAuth token through the shared Origin-only socket factory. Each CLI adapter carries an opaque in-memory credential revision, stable across builds for the same login. The observer slot revokes old callbacks and drains the previous socket before replacing it on a revision change. The push controller suspends itself after three consecutive upgrade, authentication or points-topic failures and retries after 5, 10, 20 and then every 30 minutes; a confirmed points subscription clears the suspension. The channel-points service owns the diagnostic: debug level by default, and one warning per observer when an active push-claim setting differs from its default. The one-minute claim job takes over while push claiming is inactive, and watch streaks go on without payouts. This signal never writes auth health, and the extension has no suspension: it retries after 1, 2, 4 and then up to every 30 seconds. `runHermes.test.ts` exercises credential reload, three hours of timed refusals, diagnostic levels, claim polling, and payouts after recovery. Live acceptance per sign-in is unverified: while watching a Twitch channel, the debug line `Twitch channel-points push subscribed to community-points-user-v1.<id>` confirms it.
- A confirmed Hermes subscription does not reset that backoff by itself. As for Twitch chat and Kick realtime, the connection must hold for 60 seconds (`STABLE_CONNECTION_MS` in `core/webSocket.ts`); without this, one that is confirmed and then dropped reconnects every second or two for as long as that lasts. Here the time the connection held also counts towards the wait, down to one second. So repeated short connections open at most about two sockets a minute, while one that a proxy cuts every 45 seconds is still back a second later. A connection whose points subscription was confirmed never counts towards the CLI's suspension, however short it was, because it delivers events while it is up. While the points topic is wanted, a confirmed playback or raid topic alone does not exempt it.
- The points topic is followed while live-event claiming is on or any watch streak is kept. `claimsSubscribed` is true only when a claim owner's topic is confirmed, so a streak-only subscription never suppresses claim polling. Its events also carry the account's balance on the channel, which goes to the balance service (see "Channel Points Balances"); a balance alone never follows the topic.
- The same Hermes connection follows the watched channel's `video-playback-by-id.<channelId>` topic while LurkLoot watches a Twitch channel, whether or not live-event claiming is on (#759). Only `stream-down` and `stream-up` are read. A `stream-down` schedules a Twitch tick 60 s later, because Twitch's stream query still reports a just-ended stream as live for several seconds. Its offline check then carries `offlineConfirmed`, and the watch ends without waiting for `offlineRetryLimit`. A `stream-up` cancels both the scheduled tick and the confirmation.
- With `joinRaids` on (off by default, #1457), the same connection follows the watched channel's `raid.<channelId>` topic. That makes at most four topics: the account's channel points and the watched channel's playback, raid and extension topics. With the setting off, nothing is subscribed and no request is sent. A settings save adds or drops the topic on the open connection.
  - The channel: only the one LurkLoot itself is watching (`raidChannelId`). A manual watch that pauses farming, the daily pause, an unhealthy sign-in and a disabled Twitch all leave none. The rule is read again from storage when a raid arrives, because the topic can outlive the watch by a moment. Channels kept only for a watch streak are not followed.
  - Timing: the first `raid_update_v2` joins at once. Waiting for the end of the countdown would lose the raid to a sleeping service worker or a dropped socket, while a raid cancelled after joining needs nothing more. `raid_go_v2` and `raid_cancel_v2` only abort a join still on its way. A stopped connection or a watch that moved on aborts it too.
  - Once per raid: updates repeat through the countdown. `raidJoins.twitch` keeps the last ten raid ids and is saved before the request, so neither a reconnect nor a restart joins twice. The settings and the watch are read again after the save, so a raid switched off or paused meanwhile sends nothing. A restart between the save and the request loses that raid. If the save fails, nothing is sent.
  - The request: the adapter's `joinRaid` sends the persisted `JoinRaid` mutation with the integrity token already held, and never retries it itself. The shared GQL transport still replays any request once when Twitch answers with a transient error such as `service timeout`, so one raid can send the same join twice; the raid id is the same both times. It never calls `ensureIntegrity`, so a raid never opens a twitch.tv page, never counts as a rejected mint and never puts minting on hold for claims (`twitchRaidIntegrity.test.ts`). With no token held on the web client, or a token Twitch rejects, the raid is logged and dropped. The held token stays as it is. Clients that need no token (the CLI's Android and TV sign-ins) send without one.
  - Failures: a refusal is one warning. It runs outside the tick and opens no page, so it reaches no session, backoff, critical health or auth health. When Twitch no longer knows the persisted query, one warning says so, the topic is dropped and no raid is tried until the controller is created again.
  - Live events missing: a refused raid topic is one warning per push controller, then debug. While the connection itself is down, raids are missed. The CLI warns once, after three failed attempts. The extension retries at most 30 seconds apart and reports it only at debug level.
  - The watch: joining never moves it. When the source goes offline, the playback topic and the offline checks end the watch as usual. In tab mode Twitch's own page may follow the raid by itself. LurkLoot reads the managed tab's address only on a tick, and a tick that still watches the source sends the same tab back to it (`openPinnedMutedTabWithBrowser`).
  - Unverified: whether Twitch pays the bonus to a viewer without a player on the raided channel, whether Hermes accepts the topic, the payload, the query hash, and the shape of a `JoinRaid` refusal.
- While a Twitch Extension provider with `broadcastRefreshEvents` is the tabless watch source (NoPixelV), the same connection follows that extension's `channel-ext-v1.<channelId>-<extensionId>-broadcast` topic (#757). It subscribes as an `extension` subscription carrying the provider session's JWT (`supplementalSources.broadcastToken`), because Hermes refuses the topic as plain `pubsub`. Only message event names are read. One of the provider's refresh events (`cards.giveaway.started`, `cards.giveaway.ended`) calls the host's `supplementalSources.refreshNow`, which refreshes the provider's live session on that channel at once. A refused broadcast topic, like a refused playback topic, leaves the connection and the claims topic up.
- Tabless watching requests Twitch HLS playlist and media-segment headers while the selected stream is live. The watch alarm records health once a minute. Between those checks the watcher polls every 10 seconds with the broadcast and viewer the last check resolved, so the polls add no `StreamInfo` lookups. A new watch gets one early poll with a lookup of its own (`prime`), so it requests segments within seconds instead of after its first health check; the 10-second polls then reuse that lookup. A failed early poll is not repeated: it leaves no token retry behind, never forces an integrity refresh, and the first health check starts clean. A failed `PlaybackAccessToken` request is retried after a minute, doubling up to ten minutes while it keeps failing, so neither the polls nor an integrity rejection can loop. Once a minute the watcher also sends a `minute-watched` event through GraphQL `sendSpadeEvents`, as twitch.tv does. That event earns passive channel points, but it does not credit drops; only the segment requests do (`docs/spikes/twitch-watch-crediting.md`). The July 2026 profile and the Spade or GraphQL heartbeat remain selectable and send only their own minute-watched beacon.
- The video CDN (`https://*.ttvnw.net/*`) is a required host permission, granted at install like Twitch and Kick, so turning Twitch on never prompts for it.
- Further platform hosts outside `*.twitch.tv` / `*.kick.com` are also required at install: Twitch's static CDN (`https://*.jtvnw.net/*`), Twitch CDN (`https://*.twitchcdn.net/*`, including Kasada for CLI credential export), Amazon IVS (`https://*.live-video.net/*`, Kick livestream playback and Twitch player device-config), and Twitch Extensions (`https://*.ext-twitch.tv/*`). They avoid a later privilege escalation when farming or UI paths need them.

### Rejected farming requests (#1482)

A platform can reject farming requests as signed out or blocked while its sign-in check passes.
Auth health cannot show that, because the check rewrites it on every tick. So the failure belongs to
critical health: a refresh or tick that ends in an auth rejection counts as failing, and about 45
minutes of it flags the platform and sends the `farming_stopped` alert. One rejected refresh leaves
auth health as it is. When the sign-in really is gone, the next check says so, the platform is
suspended and the count starts over.

`discovery.ts` also spaces the refreshes out after such a rejection: 1, 2, 4 minutes and so on, up to
30 (`nextRetryAfter`). `discoveryRejectionWait` is read by `runTick`, which skips the refresh and
keeps the failed attempt as the lane's last one, so the ticks between still count as failing. Farming
goes on from an older snapshot if there is one. A refresh that gets through or fails in another way
ends the wait, as does anything that invalidates the lane, such as new credentials in the browser. A
manual refresh, which `serve` also sends after a sign-in, a resume, a channel switch and dismissing the
failure prompt do not wait. A separate `lurkloot auth` command cannot end a running engine's wait. The wait is in memory, so a restarted worker tries at once.
`rejectedFarmingRequests.test.ts` drives eight hours of rejected ticks.

## Kick Integration

`KickAdapter` uses Kick JSON APIs. Native fetch (the CLI's `http` transport and
the extension background) and the CLI's impersonated Kick fetcher share `kickHttpError`. A non-empty,
non-JSON 401 or 403 becomes a `KickWafBlockedError` with `challenge: true`, the
HTTP status and a fixed message. JSON credential rejections and empty 401 or
403 responses map to `authentication_rejected`. JSON security-policy blocks
map to `security_policy_blocked` and retain their safe reference.

When the identity probe receives an HTTP challenge it reports unavailable
(`request_challenged`, a platform-neutral reason). The scheduler records a
platform API failure with code `request_challenged` in critical health and
applies the usual exponential backoff. The identity probe owns auth health.
Scheduled ticks defer the probe until the committed retry deadline. A fresh
controller probes immediately on its first tick, and explicit auth checks can
probe immediately. A successful probe lets discovery and farming resume.

An HTML 401 or 403 in the service worker takes the existing extension
fallback. The tab owner can reuse a usable Kick context or open a managed
one. If the in-page fetch (`pageFetchJson`) receives a non-empty, non-JSON
401 or 403, it returns a challenge marker with the status. Kick's extension
wiring supplies `kickHttpChallenge` as `PageFetchOptions.challengeError` so
the identity probe can classify that result as `request_challenged`. Other
callers can receive a plain `http_error` through the default mapping.
The browser tab owner reports each new managed page context to the controller at
creation, before document inspection or page fetch. This persists a churn timestamp
even when the operation is an auth probe, the document is rejected, or the scheduler
decision is superseded. Activity events remain presentation data. Ownership is
registered before inspection and cleared after a confirmed close or tab removal. A
temporary tab is stored with cleanup pending so a fresh worker can clean it up
before replacing it. A retained tab is re-inspected before reuse.

The shared breaker counts five managed opens in ten minutes. Five newly opened
page contexts rejected by document inspection or an in-page HTTP challenge in
three hours also open it. This covers retries near the 30-minute backoff cap,
which fall outside the short window. Both sets of timestamps survive worker
restarts. A reused tab adds no open or rejection from a new acquisition. A saved
open breaker blocks new tabs on the first probe while still allowing reuse.
The controller updates the live breaker after accounting commits and after the
tick prunes expired evidence, so standalone probes in the same worker respect
both transitions. When the breaker or pending tab cleanup blocks Kick's fallback,
the adapter preserves the original service-worker failure for auth classification.
A tab opened while the connection is down is not evidence of a loop (#1536). When the
background request got no answer at all (`isKickRequestUnanswered`) and the new tab cannot
be inspected, as with the browser's own error page, the owner closes it, reports
`network_error` and holds that origin in `TabRegistry.unreachablePages`. The open still
counts toward the shared breaker, but not as a rejection. While held, a request that got no
answer opens no other tab, so an outage of any length opens one. `observeOriginAnswer`
lifts the hold on the first background answer from that origin, an error status included.
The hold is saved as `criticalHealth[platform].unreachablePage`, survives a worker restart
and a dismissed prompt, and applies with the critical-failure prompt turned off. If the
background request was answered and only the tab is uninspectable, the tab counts as rejected.
The tab owner holds the acquisition entry while it closes a temporary or discarded
context. Releasing a retained context frees the entry immediately.

- Campaign discovery fetches `https://web.kick.com/api/v1/drops/campaigns`.
- Progress refresh fetches `https://web.kick.com/api/v1/drops/progress`.
- Candidate discovery prefers campaign allowed-channel data. Otherwise it queries `https://web.kick.com/api/v1/livestreams` with `category_id`, sorted by viewer count.
- Followed channels come from `https://kick.com/api/v1/user/livestreams`, which Kick itself filters to the account's live follows (no pagination of the full follow list), cached for five minutes in `KickDiscoveryState`. Strict discovery awaits stale refreshes to keep fetch lifecycle observation inside its cycle; standalone callers can still read stale values immediately. A signed-out session or a failed lookup answers with an empty list, and selection falls back to viewer count.
- Channel validation calls `https://kick.com/api/v2/channels/{username}/info`, uncached, and checks live state plus category id. The watcher reads the same route: without `/info` Kick also reports a stream that is geo-blocked for the viewer as live. If that fails, it falls back to parsing channel page HTML.
- Channel points come from `https://kick.com/api/v2/channels/{username}/points`, which answers 401 without a session, so `needsKickSessionBearer` covers it. See "Channel Points Balances".
- Reward claiming posts to `https://web.kick.com/api/v1/drops/claim` with campaign, reward, and claim identifiers.
- Tabless watching exchanges the Kick session for a viewer WebSocket token, opens Kick's viewer socket, and sends watch livestream events while the channel remains live. The watcher does not check the category: the scheduler's per-tick `checkChannel` owns that (#883). It keeps the web client's cadence (#756): `channel_handshake` every 15 s and `ping` every 30 s on their own timers, plus one `tracking.user.watch.livestream` at connect and then once per interval. The interval comes from Kick's `/api/internal/settings/global` (120 s in October 2026), cached for 10 minutes, clamped to 30–300 s, and 120 s when unreadable. While offline, the socket can stay open but tracking pauses. It resumes immediately when the stream returns, even with the same broadcast id. Each tracking event carries the stream's `vod_id` from `/api/v2/channels/<slug>/info` when Kick reports one. That route is read with `cache: "no-store"`, because Kick serves it with `max-age=14400` and a cached copy would hide a new livestream id or an offline stream. A watch stays healthy while a tracking event went out within two intervals plus 30 s. A failed connection is reported by one tick and retried by the next, and the channel is re-read while it is offline, so the CLI recovers without a tab to fall back to.

## Watch Tabs

Watch tabs are a host capability, not part of `PlatformAdapter` (#598). The controller calls the host's `WatchTabPort`, which the extension implements with the shared `openPinnedMutedTabWithBrowser` and `stopWatchTabWithBrowser` helpers; the CLI has none, so it only watches tabless.

Watch-tab preparation:

- Reuses a registered extension-managed tab when possible.
- Reuses a user tab only when the current session was already using a non-managed user tab.
- Retargets stale/wrong URLs to the selected channel.
- Pins the tab and applies browser-level tab muting according to `muteFarmingTabs`.
- Briefly activates newly created, retargeted, missing-telemetry, stale-telemetry, or unhealthy-playback tabs when `keepFarmingVideosUnmuted` is enabled, then restores the previously active tab. This primes players that defer loading until foregrounded.
- Stores extension-managed tab ids in scheduler state so stale managed tabs can be cleaned up without closing arbitrary matching user tabs.
- Does not open a replacement while a stale managed tab it could not close is still open; the tick fails into the platform backoff instead.
- Checks what the tab rendered when the platform supplies a `PageDocumentInspector` (Kick's `inspectKickDocument` in `src/core/kickPageDocument.ts`, wired per platform in `background.ts`; #794). Kick can serve its security-policy JSON in place of the channel page. The host attempts to close a new tab that fails inspection immediately. If `closeOwnedTab` reports it still open, the error carries its managed handle in `unclosedTab`. Either way the port throws `UnusableWatchTabError` (`@lurkloot/core/watchTabError`).

The scheduler treats `UnusableWatchTabError` as a platform error, not an authentication failure: the auth probe takes a different route and would report healthy on the next tick, reopening the tab every minute. It stops the rejected tab under the host's close policy, so the retry loads a fresh page, takes the exponential platform backoff, and counts a tab it opened only to reject toward the managed-tab breaker. The backoff spaces those opens too far apart to reach the churn limit, so a rejection that never lifts would reopen a tab every 30 minutes forever. Once the sustained failure flags the platform (`no_progress`, about 45 minutes in), the next rejected open calls `holdManagedTabBreaker`. The platform then stays parked until the user dismisses the prompt. With the critical-failure prompt turned off there is no breaker, and the platform keeps retrying at the backoff cap.

When a managed watch tab is manually closed, `background.ts` notifies the controller, which triggers a fresh scheduler tick if automation is running.

Stopping behavior depends on ownership and settings:

- Extension-managed watch tabs are closed when `autoCloseFinishedDrops` allows it.
- A refused close keeps both the session tab ID and the managed handle across pauses, sign-out, idle decisions and switches to tabless watching. The next stop retries the same tab. A resumed tab watch can reuse it.
- Failed preparation, including browser configuration errors, counts as a managed open. A failed close marks the handle `pendingClose`. For a reused tab the handle follows the attempted destination. A cleanup tick blocks a replacement tab and preserves the failed heartbeat history, fallback mode and failure evidence so alternating refused and successful closes cannot reset the breaker. Tabless watching can proceed during cleanup. Leftover tabs have no playback or ad-focus authority, and closing one by hand leaves a tabless watch running.
- A failed handoff keeps the session handle while the browser still reports the tab open. A user tab stays user-owned.
- Reused user tabs are unmuted, unpinned, and left open.

## Watch streaks (#897, #1272)

Twitch watch streaks are kept in the background, beside whatever is being farmed. They are not a
watch source: the scheduler knows nothing about them, and a tick never writes their state.
`background/watchStreakLane.ts` owns the feature. The rules it applies are pure, in
`core/watchStreaks.ts`, and the credited channels are in `core/watchCreditSlots.ts`. None of the
three names a platform. The lane also gives a place no streak needs to a
[second Watchlist channel](#second-watchlist-channel-1458). Kick's daily streak is kept by claiming a reward, so it is
[account progress](#account-progress) instead.

- **Seam.** An adapter with watch streaks has the optional `watchStreaks`, a `WatchStreakSource`.
  It reads the account's list (`read`), finds live channels that have no streak yet
  (`findStreams`), sends one watch event (`sendEvent`) and states the platform's `limits`: how many
  channels it credits at once, and after how many events a streak may already count. The optional
  `findFollows` says which listed channels the account follows, for the popup's filter only. The
  source reports facts. The lane decides what is due, when to retry and what is confirmed.
- **Twitch's source.** `read` asks `batchGetWatchStreaks` twice, for `ALL` and for `NEEDS_PROGRESS`,
  which marks an entry `due`, and skips rows it cannot read. `findStreams` uses the anonymous
  `StreamInfo` batch. `sendEvent` sends the signed-in web player's `minute-watched` through
  `sendSpadeEvents`. `findFollows` asks `users(ids:)` for `self.follower`, at most 100 channels a
  request and 500 in all. It is a request of its own because any error in a GQL answer fails the
  whole request, and a follow lookup must never cost the list. All are plain requests, not `gqlWithIntegrityRetry`: a background request must
  never open a twitch.tv tab for a new token.
- **The job.** `lurkloot.watch-streaks` wakes every minute on every host, never inside a tick. A run
  needs an enabled platform and a healthy sign-in that names its account. It holds no lock during a
  request, commits under the platform lock, and takes an abort generation before it loads anything,
  so a run that straddles a shutdown or a host reset writes nothing. `lurkloot run --once` does not
  run it.
- **The list.** `state.watchStreakLists` holds one `WatchStreakList` per platform: the account, the
  attempt stamp `checkedAt`, `fetchedAt` and the entries. It is read every 5 minutes, and every
  minute while a channel that has sent enough events waits for its confirmation. Kept Watchlist
  channels without a streak are added to it while they are live, with a count of zero. A failed read
  keeps the last entries, which are used for 15 minutes after they were fetched. Then streaks stop
  and the popup says so. Another account's list is dropped, and an answer for another account is
  discarded. The popup hides the list as it hides channel points balances (`signedInAccountOnly`).
- **Follows.** After a read, entries carry `followed` where it is known. All of them are looked up
  again once `followsCheckedAt` is 15 minutes old, and in between only channels new to the list.
  A failed lookup is a debug diagnostic and keeps what the stored list knew. Nothing that decides
  which streak is kept reads it.
- **Which streaks are kept.** `keepsWatchStreak` (`@lurkloot/shared/watchStreaks`) is the one
  answer for the engine, the popup and the CLI: a click (`watchStreakChannels`,
  `watchStreakIgnoredChannels`) wins over `watchStreakDefault` (`picked`, `watchlist` or `all`).
- **What is due.** A kept channel that is live and that the platform marks due, or that has no
  streak yet. Lurkloot never works this out from broadcast ids, so a stream of 30 hours and a
  restart within 30 minutes need no rule of their own. A streak part way through a round goes
  first, then the highest count, then Watchlist order.
- **Credited channels.** Twitch credits two at a time, and `WatchCreditSlots` is the one record of
  what was sent. The lane reserves places for its streaks each run. The tabless heartbeat asks
  `watchCreditGate` before its own points event and skips it when refused; its segment requests,
  which credit drops, are never held back. A watch tab that is playing takes a place, and so does
  each channel the user plays themselves (`noteUserWatch`, kept in memory for 90 seconds). A
  reservation lapses after 150 seconds, so a lane that stops cannot hold the heartbeat's points
  back. The ledger is in memory and starts from the stored send times, so a restarted worker never
  sends a channel's minute twice. The older minute-watched heartbeats (`spade`, GraphQL) are the
  watch itself, so they do not ask.
- **One attempt.** `state.watchStreaks` stores the latest attempt per account and channel. Each
  minute adds one event, stored before it is sent, so a worker that dies in between sends too few
  rather than too many. When the channel is the one being watched, that watch's own minute counts and
  nothing extra is sent. A round is 15 events, then a 30-minute rest, and after three rounds the
  attempt ends as `not_confirmed` once 10 minutes pass without a confirmation. New tries need a new
  broadcast, a newer `achievedAt`, or 24 hours since the first one. A stream that disappears from
  the list for one read leaves the attempt where it was, so it never gets fresh tries that way.
- **Confirmation.** A count or `achievedAt` that moved on the list ends the attempt as `credited`,
  including a first streak of 1, which pays nothing. A `WATCH_STREAK` payout on the Hermes connection
  only confirms sooner: the channel-points service passes it to `recordWatchStreakPayout`, which
  checks the account and the attempt against the latest state. An answer of 204 proves nothing. A
  streak that counts long after Lurkloot's last event was somebody else's watch, so its attempt ends
  with no outcome.
- **When it does not run.** The platform is off or signed out, the
  [daily pause](#daily-watch-pause-1162) applies, farming is paused because the watch tab was
  closed, or the user is watching and `pauseOnManualWatch` is on.
- **Failures.** A failed read or event is a debug diagnostic: never an auth status, a platform error
  or a backoff. A rejected event counts as a try. So a channel that never credits gets at most 45
  events per broadcast and day, and nothing here opens a tab.
- **Day history.** `WatchStreakState.history` keeps one outcome per channel and local day (`credited`
  or `missed`) for 84 days, folded in when an attempt ends. A credited day never turns back into a
  miss. The helpers the popup draws it with are in `@lurkloot/shared/watchStreakHistory`. It is
  Lurkloot's own record. The counts in the rows are the platform's. The tracker orders its channel
  strips by run or by name; the choice is a UI preference (`popup:watchStreakHistorySort`, the
  document's `watchStreakHistorySort`), not a setting, so it survives closing the popup.
- **Popup.** `watchStreakRows` joins the list with the Watchlist and gives each row its status. There
  are no rows for another account's list, or for one older than 15 minutes. `viewWatchStreakRows`
  applies the Streaks tab's view: only followed channels (a channel not known to be followed is
  left out), and the order, the rows' own or the highest count first. The view is a UI preference
  (`popup:watchStreakView`), not a setting.
- **Streaks a channel switched off.** Twitch lets a channel turn watch streaks off and still pays
  the watch streak's channel point bonus, so the history credits days while the platform's count
  stays at 0. `watchStreaksOff` reads a row with no count and at least two credited days as such a
  channel, and the row says so in place of "No streak yet". A streak that ended is not one, whether
  Twitch keeps it at 0 with its last `countedAt` or drops it from the list: only credited days after
  both the platform's last count and the history's last missed day count, and the newest must be
  within a week (`WATCH_STREAKS_OFF_RECENT_DAYS`), since a break after an old credit can go unseen.
- **One writer.** Both state keys merge as `global`, so a tick that started before a run never
  restores the older copy.

`coreBoundary.test.ts` guards that only the lane writes the state, that the three modules name no
platform, that the scheduler does not mention streaks, and that no streak request retries integrity.
`backgroundController/watchStreakLane.test.ts` drives a channel that never credits over days,
restarts, manual watching and tab mode. Keeping a streak from a CLI sign-in has not been verified
live; reading the list has, for all three.

## Second Watchlist channel (#1458)

Twitch credits two channels at a time, and a drop uses one of them. With
`platform.twitch.watchlistSecondChannel` on (off by default, per account), a place that nothing else
needs goes to a live Watchlist channel for its channel points. Like streaks, this is no watch source:
the scheduler does not know about it, and the farmed channel is chosen and watched as if it were off.

- **Owner.** The watch streak lane (`background/watchStreakLane.ts`), since it already owns the
  credited places. It runs after the streaks of the same minute and sends one event through
  `WatchStreakSource.sendEvent`. It opens no tab and asks for no video, in tab mode too. The choice is
  pure, in `core/secondChannel.ts`, and no file names a platform.
- **When a place is spare.** `WatchCreditSlots.claimSpare` grants a place only when at most one other
  channel has taken one in the last 115 seconds (`WATCH_CREDIT_SETTLE_MS`). It counts the farmed
  channel, the reserved streaks, the channels the user plays, and everything the ledger sent.
  Whatever cannot be known leaves the place empty: for 115 seconds after the runtime starts, since
  what the user plays is only in memory, and for 115 seconds after the farmed channel changes.
- **It never holds anything back.** `claim`, which the farmed channel and the streaks use, does not
  count a spare channel. A streak that becomes due takes the place in the same run. The one overlap
  is a channel with an event of its own seconds ago: farmed right after being the second channel, it
  waits until 55 seconds have passed since that event.
- **What is guaranteed.** The second channel's event is never the third channel in 115 seconds, and
  without its events there are never three in a minute, as with the option off. Three in one minute
  do happen when another channel takes over just after its event: farmed at 0 s, second at 10 s, new
  farmed channel at 20 s. The newcomer is then the latest, and the second channel stays silent for
  115 seconds. That Twitch credits the two channels it heard from last is an assumption. Nobody has
  measured which two it counts.
- **When it runs.** Only while the session is `watching` a channel, so it is always a second one.
  It stops in the same cases as [streaks](#watch-streaks-897-1272) (`farmingPaused`, signed out). The
  farmed channel may itself come from the Watchlist. The next live one then gets the second place.
- **Which channel.** The first in Watchlist order that is live, is not farmed or played by the user,
  is not blocked and has not turned channel points off (`nextSecondChannel`). It keeps the place for at
  least 15 events, because points are paid every five minutes of watching and a change costs about
  two empty minutes. Then the order decides again. It moves on at once when the channel goes offline
  or stops being allowed. A break of 10 minutes ends the stay; a shorter one, such as a restart, does
  not.
- **Liveness costs no request.** It comes from [`watchlistStatus`](#watchlist-status), which is read
  every 5 minutes anyway and is trusted for 10. A channel that went offline can therefore get a few
  events too many. They earn nothing. After a sleep of under 10 minutes the lane may also run before a
  stream the user plays has reported again, which can cost one event.
- **State.** `state.secondChannels` holds one `SecondChannelWatch` per platform: the account, the
  channel, the events attempted in this stay and the last attempt's time. Only the lane writes it,
  before each event, on the state the choice was made from, so a failed event counts too. It merges
  as `global`. After a restart it seeds the ledger, where only a channel's newest event counts, so a
  minute is never sent twice.
- **Turning it off.** The lane reads the setting once a run, so an event being prepared at that moment
  may still go out. A claim waiting or under way is aborted.
- **Bonus.** With **Auto-claim channel points** on, the channel-points service claims it
  (`claimSecondChannelPoints`). It looks after the first event of a stay and then every 5th, or every
  15th while Hermes confirms the claims topic, which announces this channel's bonuses as well. The
  claims have a gate of their own that waits for the farmed channel's claim and never delays it. They
  use `bestEffort`: the integrity token already held, no renewal and no page. The GQL transport still
  repeats a request once after a transient error, or with the full query when Twitch does not know the
  stored one. Without a valid token the bonus is missed until the next look. A look claims nothing
  when Twitch answers for another channel id, and an announced bonus is dropped when the connection
  that announced it has been replaced. An announced bonus waits for a claim under way on this
  channel, which can predate it, while a look skips. After waiting, nothing is claimed when the
  channel has been blocked or has become the farmed one.
- **Requests.** Per hour on one channel: 60 events, 12 looks and about 4 claims; with Hermes, 60, 4
  and 4. Each new stay looks once more. In the worst case, a new channel every two minutes, that is 30
  looks, but then also only 30 events. None with the option off, and none while nothing is farmed.
- **Failures.** A failed event or claim is a debug diagnostic, and a bonus Twitch refuses
  (`CLAIM_NOT_AVAILABLE`) is not logged: never an auth status, a platform error,
  a backoff or a critical failure. Three failed events in a row stop it for 30 minutes. The count is
  only in memory, so a restart ends the rest and allows three more failures, after the 115 silent
  seconds. A runtime restarted at the worst moments, every four minutes, fails about 45 times an hour,
  which is still less than the 60 events of a working channel.
- **Showing it.** Earned points arrive on Hermes and are recorded per channel, so Activity needs
  nothing new. `channelIdentity` takes the name from `watchlistStatus` instead of asking for it. The
  Watchlist marks the channel **Also watching** while `secondChannelWatched`
  (`@lurkloot/shared/secondChannel`) says its last event was attempted under 150 seconds ago, so the
  label can outlast the place by that long and also shows while events fail.
- **Known limit.** The extension sees the user's own watching only in the browser it runs in, and the
  hosts that run the CLI see none of it. A third channel then competes for the two places. The guide
  says so. Credit for ordinary points on a second channel beside a farmed drop, over hours, has not
  been verified on a live account.

## Reward codes (#1454)

Some Twitch reward campaigns give a code to redeem on the game's site. Lurkloot lists the codes the
account has, shows one when the user asks, and reminds them once before an unredeemed one expires.
`background/rewardCodes.ts` owns the feature and is the only writer of `state.rewardCodes`. Its
rules are pure, in `core/rewardCodes.ts` and, for what the popup needs too,
`@lurkloot/shared/rewardCodes`. None of them names a platform.

- **The code is never kept.** It is a bearer value: whoever has it can redeem it. State holds the
  reward, the game, the expiry date, the redeem link and the user's marks, and no type there has a
  place for a code. The seam makes the difference: `RewardCodeSource.check` answers whether there
  is a code and until when, and only `reveal` answers with it. `revealRewardCode` passes that answer
  to the popup and stores nothing, and the popup keeps it in the row's component until the view
  closes. The message is `POPUP_UI` only, answers for codes already found for the account signed in,
  and `serve` sends it with `cache-control: no-store` like every answer.
- **For the list that was shown.** `revealRewardCode` and `markRewardCodeRedeemed` carry the
  `accountId` of the list on screen, since the account can change before the next snapshot. A request
  without it, or for another account than the stored list's, is refused. A reveal needs a healthy
  sign-in as that account before the platform is asked and again before the code is answered; a mark
  is compared inside its commit.
- **Where one could leak.** State and its CLI copies, the snapshot, activity, diagnostics, both
  exports, the failure report, the settings export, the console, OS notifications, channel posts and
  their keys, and a redeem link that carries the code. Requests drop the transport's own diagnostics,
  since an error can quote the answer, a failure is reported without its text, and a link that may hold the
  code is dropped: it is decoded until it no longer changes and compared by its letters and digits, and
  one that cannot be decoded is dropped too. `backgroundController/rewardCodes.test.ts` runs the real Twitch adapter against
  answers and errors that carry a code and looks for it in every one of these.
- **Twitch's source** (`platforms/twitch/rewardCodes.ts`). `list` reads `inventory.earnedDropRewards`
  with an inline query, as Twitch's own drops inventory page does (#1543); the older
  `completedRewardCampaigns` is no longer read by that page, nor here. Every drop the account claimed
  is in it, so only entries of the `CODE` type that are `CLAIMED` or `FULFILLED` are listed, each
  marked `hasCode`. It is read 100 at a time, up to five pages, and a page that is refused, or that
  names no way to the next one, fails the whole list, since a list cut short would hide the codes
  missing from it. `check` and `reveal` ask the persisted `RewardCodeModal`, by the campaign's id and
  the item's, not the entry's own. An expiry date that answer lacks comes from the list, also when the
  list gives it only after the code was found. Twitch answers `server error` for a reward that has no
  code, so that exact message counts as no code, and so does an empty value. Anything else, an
  integrity rejection, a dropped query or an answer without a usable value included, is `unavailable`.
  All are plain requests, not `gqlWithIntegrityRetry`: none may open a tab or refresh a token.
- **The job.** `lurkloot.reward-codes` wakes every minute on every host, never inside a tick, and
  mostly only compares stamps. The inventory is read every 6 hours, and every 15 minutes for an hour
  after code rewards were obtained, until the campaign has as many codes found since. A read asks about at most 10 rewards,
  one request at a time per platform, each with a 20 s limit. The attempt is stamped before the first
  request, so storage that fails causes no reads. `lurkloot run --once` does not run the job.
- **Which rewards are asked about.** `list.records` holds only the codes found; `list.progress` holds
  a small entry for every reward asked about or ruled out, so giving up on one is remembered without
  a record. A "no code" answer may only be early, or a platform in trouble, so the questions spread
  out: a reward nothing is known of gets five over at least 11 days. One that the inventory
  (`hasCode`) or its stored campaign says gives a code is asked about for the first reads and then
  daily, for about two months, and answers in its first hour do not count. One that gives only badges
  or emotes is never asked about, nor is a code whose date in the inventory has passed. Rewards just
  earned go first, then those known to give a code, then the others, the least recently asked first,
  and last those the platform refused, since a refusal ends the read. Progress is bounded at 500
  rewards: when it is full, only rewards just earned or known to give a code are added, so a long
  inventory still settles. A code without an expiry date is asked about a few times more, for its
  date.
- **A refusal is quiet.** A read that is not answered ends there and is tried again after 30 minutes,
  doubling to 6 hours. It is a debug line, never an auth status, a platform error, a backoff or an
  entry for the critical-failure detector. The popup says so only when a finished reward came with a
  code.
- **The reminder.** One per code, 24 hours before it expires, or after half the time left when it was
  found later than that. It needs no request, so an outage or a platform switched off does not hold it
  back; a signed-out account does. `remindedAt` is committed before `notify`, so a restart can lose a
  reminder but not repeat it. The settings are read right before each one. It is a `code_expiring`
  notification under `notifyRewardEarned`, and says the reward, the game and the date. A code without
  an expiry date gets none. A code the user wants no alert about (`wantsRewardAlert`) is passed over
  without being marked and without using up the run's limit, so it is still reminded about if its game
  is starred in time. Its game is matched by the categories of its campaign, copied onto the record
  when the inventory is read (`withCampaignCategories`): the inventory gives no category ids, names no
  game for a campaign that spans several, and the campaign may be gone by the reminder.
- **Per account.** A list names its account. Another healthy account's first read replaces it, marks
  included, and while nobody or somebody else is signed in the popup shows none of it. While the
  sign-in cannot be checked (`unavailable`) the last list stays and takes marks, but no code is asked
  for. A reward the
  inventory stops listing is hidden, and its marks are kept for 30 days or until the code expires, so
  one incomplete answer does not bring a redeemed code back. At most 200 codes are
  kept, those still to redeem first, by one rule for a listing and for a code just found.
- **One writer.** The key merges as `global`, so a tick that started before a mark never restores the
  older copy.

Not verified live: whether each kind of sign-in is answered (the browser's web session, and the CLI's
browser, code and imported ones). One that is refused shows no codes and says so.

### Loot and Completed search

`earnedLoot` projects claimed rewards from the same visible campaigns as the Queue and Completed,
including retained campaigns. A manual subscription mark alone does not qualify. Campaign removal
and account selection apply before the projection, so there is no second store to clear or reconcile.

Completed search filters displayed campaigns and rewards by their public names. A filtered view
offers no bulk removal. Loot associates a usable code record with a reward only when the campaign
owner, campaign ID and reward ID match. The row uses the same on-demand reveal as Reward codes.
Search never needs the redeemable value and never triggers a reveal.

## Tabless Watch

Tabless watching is the default (`tablessMode: true`). When it is on, or the host has no browser tabs, supported adapters create a `TablessWatchController` instead of opening a watch tab. Twitch's default web heartbeat requests HLS segment headers. Older minute-watched heartbeats stay selectable. Kick maintains a viewer WebSocket and sends watch livestream events. The one-minute watch alarm records heartbeat health in the platform session. A browser host falls back to a visible muted tab after repeated failures, and that tab plays stream video. The headless CLI keeps retrying tabless heartbeats because it cannot open a tab.

## Daily Watch Pause (#1162)

One optional daily window, `EngineSettings.watchPauseSchedule` (`enabled`, `start`, `end` as
24-hour `"HH:MM"`, and an IANA `timeZone`), during which every host stops its managed watches on
Twitch and Kick and starts none. It is off by default. The rules live in
`@lurkloot/shared/watchPauseSchedule`, pure functions of the schedule and an instant, so the
engine, the popup and the CLI read the same answer.

- **Validation.** `watchPauseScheduleIssues` names an unreadable time, equal start and end, and an
  unknown zone. `normalizeWatchPauseSchedule` (every host's merge) falls back to defaults and
  switches a schedule with any issue off, so the engine never runs one. The popup editor
  (`packages/ui/src/watchPauseSettings.tsx`) saves only a valid draft and shows the issue; the CLI
  config rejects one with an error naming the field. A settings import that switches off a pause the
  file had on returns `watchPauseTurnedOff` from `parseSettingsImportPayload`, and the popup says so
  beside the import button (#1494).
- **Windows.** Each window belongs to the local date it starts on. A start after the end crosses
  midnight and ends on the next date. The start is inclusive and the end exclusive.
- **Daylight saving.** Times are wall-clock times in the zone. A time the clock skips (spring
  forward) resolves to the first instant after the gap, the moment the clock jumps. A time the
  clock repeats (fall back) resolves to its first occurrence, so a window that ends in the
  repeated hour ends the first time the clock reads its end and does not pause again on the
  repeat. On a transition night a window can run up to an hour shorter or longer in elapsed time,
  never runs twice and never flaps. A window whose start and end both fall in one gap is empty
  that night. `packages/extension/tests/watchPauseSchedule.test.ts` pins each case in
  Europe/Madrid.
- **Owner: the scheduler tick.** `decidePlatformTick` reads `pausedBySchedule`
  (`core/watchPause.ts`) once per platform tick. Inside the window it stops the watch right after
  the manual-pause and disabled gates, before the auth challenge, the error backoff and the
  farming work, any of which can end the tick early: none of them may leave a stream playing into
  the window. The tick then still runs Kick challenge claims and reward claims, and ends before
  watch streaks and selection with the session `paused`, reason code `scheduled_pause`. A
  platform in backoff keeps its backoff state instead, without the watch. Page contexts stay
  open, because discovery and claims still use them. Manual close pauses, manual watching and a
  disabled platform are checked first, so they keep their own state and reason.
- **Closing the tab.** The pause asks `stopWatchTab` with `closeManagedTab`, so a tab the
  extension opened closes even with `autoCloseFinishedDrops` off: handing it back to the user
  would unmute a stream inside the window, and the resume would open a second tab beside it. The
  user's own reused tab is still only released. `WatchTabPort.stop` reports `still_open` when a
  managed close fails and the tab is still there (`closeOwnedTab` in `browserTabs.ts`). The tick
  then keeps the session's `tabId` and the managed watch tab, so every paused tick retries the
  close and the resume hands the tab to `openWatchTab`, which closes it before it opens a
  replacement. No tab opens while paused, so a close that keeps failing only retries the close. The verdict derives from settings and the clock alone and nothing persists
  it, so the first tick past the end resumes with nothing to clear, and a restart or a host that
  slept through a boundary reads the right answer on its next tick. The heartbeat coordinator,
  chat presence and the Twitch Extensions host treat the window like a manual pause, so none of
  them keep a watch alive between the boundary and the tick.
- **Boundary job** (`background/watchPause.ts`). `lurkloot.watch-pause` is a one-shot job armed
  for the next boundary plus one second, never more than 15 minutes out: Node timers stop while
  the machine sleeps, and the cap bounds how late a wake can be. Each run re-arms, then ticks the
  enabled platforms whose session disagrees with the window (paused by it after it ended, or
  anything else while it applies). It keeps no state, so the same check runs on install and
  startup (`ensureAlarm`, `reconcileStartup`, which only arm it), after every settings commit
  (`rescheduleSettingsJobs`), and on each fire. A disabled schedule cancels the job.
  `tests/backgroundController/watchPause.test.ts` drives startup inside a window, a settings save,
  sleeping through boundaries, manual pauses, two days of ticks, a backoff and an auth challenge
  inside the window, auto-close off, and four hours of failing closes.
- **Display.** The popup status line shows `scheduled_pause` as the daily pause with its resume
  time, computed from the settings; activity records the stop as `farming_stopped` with reason
  `scheduled_pause`.

## Notification Channels (#1214)

The CLI hosts (`run`, `serve` and its app, Docker, the desktop app) can send the alerts
`notifyRewardEarned`, `notifyNoDropsLeft`, `notifyChannelPointGoals` and `notifyProblems` emit to notification channels besides
the host's own notification port: Discord (a channel webhook), ntfy, Telegram (a bot) and a JSON
webhook (#1450). There are no separate toggles per channel: reward earned, a manual claim, a Kick
challenge reward, a [reward code about to expire](#reward-codes-1454), no drops left and the problem alerts (see "Problem alerts") reach every configured channel
exactly when they reach the host's own notification port. The extensions
declare no `notificationChannels` capability and pass no `notifications` port, show no channel
settings, and their manifests and store listings are unchanged; a configured channel stored there
is reported once as unsupported (`notifications.<id>`).

`notifyRewardEarnedFavouritesOnly` (off by default) narrows every alert under `notifyRewardEarned`,
on the host's own port and on the channels alike. `wantsRewardAlert` (`background/helpers.ts`)
decides, and each place that raises such an alert asks it: an earned reward, a manual claim, a Kick
challenge and a reward code's reminder. A favourite is what
`favouriteCategoryIndex` ranks as one: a starred game that is not blocked, never a pin. A challenge
has no game, so it is never one.

A channel has two halves, a spec (config) and an adapter (sending), joined by its id:

- **Spec.** `@lurkloot/shared/notificationChannels` registers one `NotificationChannelSpec` per
  id in `NOTIFICATION_CHANNELS`: the defaults, the fields (each `secret`, or `plain` for a value
  that opens nothing by itself such as a Telegram chat ID, with a max length, placeholder,
  optional `env` variable and literal `invalidKey`; `optional` when the channel works without it),
  the literal locale keys for its title, description, refused credentials and refused destination,
  a strict `parse` that returns the canonical config or `{ field, message }` issues that never
  quote the value, `isConfigured`, and a `secretPattern` the diagnostics redaction drops.
  `ownServer` marks a channel whose server the user picks. Settings nest per channel,
  `EngineSettings.notifications: { discord: { webhookUrl } }`; `parseNotificationSettings` rejects
  an unknown channel or field and `normalizeNotificationSettings` keeps what parses. Every secret
  field is a credential: `UNEXPORTED_SETTING_KEYS` keeps the whole block out of settings exports
  and imports, `notificationSecrets` feeds the diagnostics secret list, `validate-config` masks the
  fields, and CLI errors name the setting, never the value. The address of a user's own server has
  no pattern to redact by, so `serveLoop` also adds the secrets of every settings load to the
  diagnostics secret list, for one saved after the start.
- **A secret stays with its server.** A secret that goes to an address the user enters names that
  address's field in `sentTo` (the ntfy access token), and the spec's `destination` gives the
  server, its origin. When a patch changes a channel's destination, or clears it, and does not set
  that secret itself, `withoutMovedSecrets` removes it. The control plane never sends a stored
  secret back, so this is what keeps whoever can edit the address from having the token sent to a
  server of their own. `applyCliSettingsPatch` (`packages/cli/src/settingsStore.ts`), which every
  settings change `serve` takes goes through, is the one place that applies it; the UI only says
  that it happened. The settings hub writes a changed channel as a whole, so an address is never
  saved beside a token it was not set with. The host cannot see an address whose save failed, or
  is still queued: `NotificationChannelSettings` keeps that address in its field, says that it was
  not saved, and sends it along with a token typed beside it, never the token alone. One limit
  stays: settings have no revision a save could name, so when another client moves the address
  after this one last read it, a token typed here goes to the new address.
- **Adapter.** `packages/core/src/notifications/` holds the contract (`types.ts`), the adapters
  (`adapters/<id>.ts`) and the registry (`registry.ts`, typed so each id has exactly one
  adapter). `NotificationAdapter.configure(settings)` is synchronous and pure: it parses its own
  block through the spec and returns `{ ok: false, reason: "not_configured" | "invalid_config" }`
  or a `ConfiguredChannel`, an `identity` (the setup the unauthorized latch is keyed on) and
  `notify(notification, { fetch, signal })`. `notify` gets the notification as a typed
  `EngineNotification` (a union discriminated on `type`, with the reward details on the reward
  types) and answers a `NotificationDeliveryOutcome`. It never retries, pauses or dedupes; the
  owner does. An outcome's kind decides what the owner does next; its optional `problem`
  (`access`, `destination` or `redirect`) is only for the user, and says what to check.
- **Request and content.** Every adapter sends through `postNotification` (`request.ts`): a JSON
  POST with no credentials or referrer, an 8 s timeout, and `redirect: "manual"`, since a
  followed redirect would take the alert, and a token in a header or in the address, to a server
  the user did not enter. A redirect is `unavailable` with the problem `redirect`. Errors are
  classified by name only, because a message can quote the URL, and an answer is read only when an
  adapter asks for it, up to 64 KB. No status or body text reaches the user besides the status
  number. `notificationContent` (`content.ts`) turns an alert into clamped parts by what it
  carries, never by its `type`, so a new type of alert needs no change in any channel.
- **Owner.** `packages/core/src/background/notifications.ts`, the only reader of the
  `notifications` port's `fetch`. Before the first await, `notify` reads the optional `accountName`
  from the host once for both the local alert and channel delivery. The CLI supplies the current
  account's login, or nothing when the sign-in may be somebody else's by now. The extension omits
  the function, so there the name an alert brings itself counts, which only problem alerts do. Each engine has its own deduplication keys, so two
  accounts earning the same reward both send alerts. `notify` calls the host first, then queues
  the alert, synchronously and lock-safely, for each configured channel; `flushNotifications`
  drains each channel as its own tracked background work, so a slow channel never holds up
  another, and no tick or claim awaits it. Bounds, per channel: a queue of 10, 30 requests per 10
  minutes, a 10-minute sliding dedupe per alert key, one retry for a 429 whose Retry-After is at
  most 5 s (otherwise a pause of Retry-After clamped to 60 s–1 h), one retry after 2 s for a 5xx,
  network error or timeout, then an outage pause of 60 s that doubles to at most 1 h and resets on
  the next delivery. An `unauthorized` outcome latches the channel off until its identity changes
  or a test succeeds. Notifications dropped by any bound are reported as one English diagnostic
  per channel and flush, named by the adapter's label. Shutdown and host reset abort deliveries in
  flight. A dedupe key is held only for an alert that is queued or was requested: one dropped
  before any request (a pause, a full queue, the request limit, a reset) gives its key back, so
  the tick that raises it again sends it. A standing alert, one raised with a
  `stillWanted` function, is about something that can end. The owner asks that function before every
  request, the first and the second attempt alike, and does not send on `later` or `obsolete`. It
  knows nothing about the reason. Such an alert is raised once, so the owner keeps which channels
  still owe it (`undeliveredNotification`) for its raiser to send again
  (`resendNotification`); only the problem alerts are.
- **Test.** `testNotificationChannel` with a `channel` id (a `CoreRuntimeMessage`, on the CLI
  control plane's allow-list, which answers 400 `invalid_message` for an unknown id) sends a
  fixed test message past the dedupe, any pause and the latch, but within the request limit (it
  answers `rate_limited` once that is spent), and answers `NotificationTestResult`: `{ ok: true }`
  or `{ ok: false, reason, status?, problem? }`. A channel with a server of the user's choice lets
  whoever controls the control plane send this fixed message to any address the host can reach,
  its own network included, and learn the status, the problem, a 429's wait (`retryAfterSeconds`),
  and a refused connection (`network`) from one that got no answer (`timeout`), which the time the
  answer takes would tell anyway. It never answers with what the server said.
- **CLI environment.** A spec field with an `env` variable (Discord's
  `LURKLOOT_DISCORD_WEBHOOK_URL`) can be set from the environment (`packages/cli/src/notificationEnv.ts`).
  It is validated at startup and wins over `config.json`: `withNotificationEnvOverride` lays it
  over the settings store, so loads report it, saves keep the file's value, and a patch that would
  change or clear it is `unrepresentable` (400). A `sentTo` secret and its address come from the
  same place: the secret's variable alone is refused at startup, and the address's variable alone
  leaves the secret blank and read-only, whatever `config.json` has. `notificationConfigWarnings`
  names such an unused token, and a channel that is only partly set up. `GET /v1/accounts` lists only the field names per
  channel (`notificationChannels.<id>.environmentFields`), which the app passes to the popup as
  `hostManagedNotificationFields`.
- **Control plane.** No answer of `lurkloot serve` carries a secret field, wherever it is stored
  (#1349): `config.json`, the environment or a save from the app. The account engine's answer
  wrapper (`accountEngine.ts`) resets every `kind: "secret"` field to its default
  (`withoutNotificationSecrets`) and names the ones that hold a value in the snapshot's
  `storedNotificationSecrets` (`storedNotificationSecrets`). Settings are saved as patches, so a
  save that leaves the field out keeps it, a new value replaces it and `""` removes it. Send test
  loads the stored setup itself and needs no value from the app.
- **UI.** The settings registry adds `general.notifications.<id>` for each channel, guarded by
  the `notificationChannels` capability. `NotificationChannelSettings` draws it from the spec: an
  input per field, masked when it is secret (read-only when host-managed; a stored field the host
  did not send shows `STORED_SECRET_MASK`, which is never saved), validated through `parse`, saved
  on blur or Enter as a patch of the changed field only, and one Send test button for the saved
  setup with the result inline; the app's toast skips it. The result's `problem` picks the copy
  that says what to fix, then its reason, with copy of its own for an `ownServer` channel. A
  snapshot that arrives while another field is being edited leaves that field's draft alone.

Discord specifically (`packages/shared/src/notificationChannels/discord.ts`,
`packages/core/src/notifications/adapters/discord.ts`): the URL must be `https://` on
`discord.com`, `discordapp.com`, `canary.discord.com` or `ptb.discord.com`, path
`/api[/vN]/webhooks/<id>/<token>`, optional numeric `thread_id`, and is stored as the canonical
`https://discord.com/api/webhooks/<id>/<token>`. The adapter builds a Components V2 message (one
container in the platform's brand color, Discord's own for the test message; a heading of the
platform and title, the text, and a small line with the account name, game and "Ends"/"Ended" and a relative
timestamp of the campaign's end; the drop's image as a thumbnail, else the game's box art, with
"drop · game" as its alt text) with `allowed_mentions` empty and every Markdown character escaped,
and posts it to the webhook. A 401 or
404 is `unauthorized`; a 403 is `unavailable`, because Discord's edge answers it for a temporary
block of the host's address, which must back off and recover instead of latching the channel off.

The others (#1450), each in `packages/shared/src/notificationChannels/<id>.ts` and
`packages/core/src/notifications/adapters/<id>.ts`:

- **ntfy** takes a topic URL (`<origin>/<topic>`; a server is always at the root of its host, and
  ntfy.sh is always read as https) and an optional access token, and publishes as JSON to the origin with the token as a bearer
  header. A 401, a 403 with an ntfy error code and a topic name it refuses latch the channel off.
  Any other 403, and a 404, can come from a proxy in front of the server, so they back off. A 2xx
  that is not a published message is not a delivery.
- **Telegram** calls `sendMessage` on `api.telegram.org` with the token in the path, so no part of
  the URL leaves the adapter. It sends no `parse_mode`, splits mentions with an invisible
  character and turns link previews off. A 400 that names the chat, and a 403, are a refused
  destination; a 401 or 404 is a refused token. The wait of a 429 is in the body.
- **JSON webhook** posts `{ version: 1, type, platform?, account?, title, text }` (`WebhookBody`) to
  any http or https address. The body and the `NotificationType` names are public and documented
  in the user guide: a field or type may be added, and a rename or removal needs a new version. A
  401 or 410 latches the channel off; a 403, 404 or 405 backs off, because the user's own server
  may only be starting.

To add a channel: its config type and spec in `packages/shared/src/notificationChannels/<id>.ts`,
its id in `NotificationChannelId` and its entry in `NotificationSettings` and
`NOTIFICATION_CHANNELS`; its adapter in `packages/core/src/notifications/adapters/<id>.ts` and its
entry in the adapter registry; its title, description, refused-setup and invalid-field locale keys
in all 18 catalogs; the subpath exports of both packages; and its place in `defaultConfigJsonc`,
`compose.yaml`, the CLI README and the guide's notifications page. The owner, the reporting, the control plane, the CLI environment handling and
the settings UI need no change; `coreBoundary.test.ts` checks that the owner, the notification
types, the shared request and content and the reporting never name a channel, that every adapter
sends through `postNotification`, and that none chooses by an alert's type.

`packages/extension/tests/notificationChannels.test.ts` and `notificationChannelSpecs.test.ts` cover
the specs, the settings block and `withoutMovedSecrets`; `notificationRequest.test.ts` the shared
request; `discordAdapterMessage.test.ts`, `discordAdapterDelivery.test.ts`, `ntfyAdapter.test.ts`,
`telegramAdapter.test.ts` and `webhookAdapter.test.ts` the adapters;
`backgroundController/notifications.test.ts` the owner's bounds through a fake adapter and
Discord's parity through the controller; `notificationChannelSettingsView.test.tsx` the settings
view, with a fake two-field channel; `packages/cli/tests/notifications.test.ts` the config, the
environment, the store, and a token that must not follow its address, from the message to the
next request of every account.

### Problem alerts (#1449)

`notifyProblems` (on by default) covers two alerts: `sign_in_needed` and `farming_stopped`. Neither
has a detector of its own. `packages/core/src/core/problemAlerts.ts` is a pure function from an
accepted commit's auth health and `criticalHealth` flag to an alert, and
`packages/core/src/background/problemAlerts.ts` runs it from an after-commit hook. So every writer of
those states is covered (the auth probe, the page-context accounting) and a rolled-back tick alerts
about nothing. A tick's own rejection writes auth health too, but never leads to a sign-in alert while
the checks pass, since the next accepted check clears it. If the rejections last, the failure
detector flags them and the alert is `farming_stopped` (see "Rejected farming requests"). It is the only writer of `SchedulerState.problemAlerts`.

- **What means "sign in again".** `invalid_credentials` on every host. `missing_credentials` only
  where the credentials port sets `platformRemovesCredentials`: a browser cookie that is gone was
  ended by the site, while in the CLI only the user's own sign-out removes a credential, which
  clears the record instead. `unavailable` (network, outage, challenge, unreadable credential),
  `blocked` and `checking` say nothing either way: they neither start, reset nor confirm a sign-out.
- **Kick.** Its identity endpoint answers a token it no longer accepts with `200 {}`, the same as a
  request that lost its credentials, so that body alone stays `unavailable`. `KickAdapter` then asks
  the followed-live endpoint, without the page-tab fallback, and only its 401 means
  `invalid_credentials`. A 403 identity answer that does not say `Unauthenticated` is settled the
  same way, since Kick's edge may have refused the request.
- **Start.** Two refused checks at least `SIGN_OUT_SETTLE_MS` (10 minutes) apart with no accepted
  one between them, for an account a check once found signed in. An account that never was has no
  `account` in its record and never alerts. With no record yet (an install that just updated), the
  last check or `campaignAccounts` tells that there was a sign-in. `campaignAccounts` outlives a
  sign-out, so it counts only for `invalid_credentials`. A browser install that updates after its
  cookie disappeared is therefore not told: the cookie does not show who ended the session. The
  first refusal is taken from auth health once the next check does not contradict it, so a platform
  whose checks pass while its other requests are rejected costs no extra saves.
- **End.** An accepted check from another account ends the problem at once, and one from the same
  account once it has been accepted for 10 minutes. Refused again sooner, it is a relapse, and
  alerts only after `SIGN_OUT_RELAPSE_MS` (6 hours). A platform that keeps changing its answer
  therefore costs one alert, not one per turn, and a sign-in lost for good is still reported.
- **Farming stopped.** Once per `flaggedAt` of a flagged `criticalHealth`; dismissing it makes the
  next flag a new one. With `criticalFailurePromptEnabled` off a flag counts as told, since no view
  shows it either. A flag that predates the record is not reported.
- **Both at once.** Only the sign-in alert is sent, because signing in is what the user can do. A
  flag raised while a refusal is still being timed waits: it is covered by the sign-in alert, or
  sent once the sign-in is accepted again.
- **Switches.** A platform that is off alerts about nothing and restarts a refusal that was still
  being timed. With `notifyProblems` off, problems are recorded as told, so turning it on does not
  report an old one.
- **Failed delivery.** A notification channel that fails to deliver it, or drops it, owes it until
  it is delivered or the service refuses it for good. While the problem stands, the commit hook
  sends it again to the channels that owe it, and to nothing else, a minute after the failure and
  then twice as long each time, up to an hour. A sign-in alert is resent only on a commit that
  brings a new refusal, so never on the old answer after a restart or a switch-on.
- **Still wanted.** `problemRelevance` answers the owner's `stillWanted` from the stored state and
  settings before every request, first deliveries included: a sign-in alert needs a refusal that
  still stands, a farming-stopped alert its flag, and the sign-in alert covers the latter here just
  as when it is raised. Turning `notifyProblems` off (or `criticalFailurePromptEnabled`, for farming
  stopped) withdraws what is queued or owed, also if it is turned on again. If the user changed the
  channel's setup meanwhile, such as the webhook address, an owed alert goes to the new one.
  `undelivered` in the record mirrors what is owed. It is written when that changes, not per try, so
  a restart during the outage still sends the alert.
- **Restart.** The record is saved before the alert is sent. A process that stops between the two,
  or before the next commit after a first failed delivery, loses that alert instead of repeating it.
  One that stops between a late delivery and the next commit repeats it on that channel. Each CLI
  account has its own state, so its own record.

The alert carries its localized text, `platform` and the account's login, never a status, an error or
a credential. Adapters read only the fields common to all alerts, so a new adapter needs nothing for
these types. `backgroundController/problemAlerts.test.ts` drives hours of ticks through each rule.

## Account Progress

A platform may track the viewer's own progress (Kick: the global viewer level and the daily
streak). The shared abstraction is only "this platform has account progress to show beside its
switch"; it says nothing about levels or streaks, so a platform that adds something with other
semantics adds its own shape instead of bending a common one.

- **Model** (`@lurkloot/shared/models`): `PlatformAccountProgress` is a union tagged by `platform`,
  one member per platform that has progress (today only `KickAccountProgress`). `state.accountProgress`
  holds one `AccountProgressPoll` per platform: the attempt stamp `lastCheckedAt`, and the last good
  read `progress` with its `fetchedAt`. It is persisted, merged as `optionalPlatform`.
- **Adapter**: the optional `fetchAccountProgress`. Kick's (`platforms/kick/accountProgress.ts`)
  reads `web.kick.com/api/v1/gamification/user/level`, then, together, the signed-in user's own
  `/gamification/streak?window_size=7` and `/gamification/challenges`. The streak carries Kick's
  day window (`claimed`, `recharged`, `pending` for today, `future`, `missing`), padded with
  upcoming days to seven as kick.com pads it, the recharge balance, whether the run is breaking (the
  day before today's pending one is `missing`, across both windows, kick.com's rule) and, when Kick
  offers a recharge now, the days it would restore. The challenge with `contributes_to_streak` is
  the daily reward whose claim keeps the streak; its watch minutes and claim show today's state.
  Lurkloot never spends a recharge: that stays a user action on kick.com. A failed streak or
  challenge read keeps the level; an unreadable level reads nothing.
- **Job, never the tick** (`background/accountProgress.ts`): `lurkloot.account-progress` wakes every
  minute on every host, so no tick waits on a platform's progress endpoint. A wake only compares
  the stored stamp; a platform is read when it is enabled, signed in and its 10-minute stamp is due
  (`accountProgressPollDue`), independent of `autoClaimChallenges` and of manual watching. One read
  per platform is in flight at a time. The read holds no lock; its result is committed onto the
  latest state under the platform lock, moving the stamp on every attempt and keeping the last good
  read until a new one lands. It is display only: a failure is a debug diagnostic, never an auth
  status, a platform error or backoff. Shutdown and host reset abort a read before it commits. A
  disabled or signed-out platform is not read, so its last read stays as it was.
- **Popup**: `StatusStrip` has an `accountProgress` slot beside the switch. `AccountProgressSlot`
  (`packages/ui/src/accountProgress.tsx`) picks the view from a map keyed by the progress's own
  `platform` tag, and shows nothing while the platform is signed out or in the narrow (under
  560px) layout, where the strip has no room beside the watching lines, source chip and switch. The Kick view
  (`kickAccountProgress.tsx`) draws its own badge (no Kick assets) with the level in the
  digits-only "Archivo Condensed Digits" face, declared in `packages/ui/src/fonts.css` and the site's
  `global.css`. The badge shows the streak (its flame grey until today's reward is claimed) and any
  recharges; hovering or pressing it opens a card with the exact XP, the streak's week and today's
  daily-reward state.

## Watchlist Status

The Watchlist shows a live badge on every live channel, not only the one being watched (#1124).

- **Model** (`@lurkloot/shared/models`): `state.watchlistStatus` holds one `WatchlistStatusPoll` per
  platform: the attempt stamp `lastCheckedAt` and, per lowercase login still in the Watchlist, a
  `WatchlistChannelStatusEntry` with its own `checkedAt`, the last answer (`status`, `fetchedAt`) and
  the channel's last known profile picture (`imageUrl`). Persisted, merged as `optionalPlatform`.
  On Twitch a live answer also carries `channelId` and `stream` (the broadcast and its category),
  which a watch event has to name. Drop and Watchlist farming never read any of it. The watch streak
  lane reads `pointsEnabled`, for channels still in the Watchlist (`channelPointsOff`), and picks the
  [second Watchlist channel](#second-watchlist-channel-1458) from the live answers.
- **Adapter**: the optional `fetchWatchlistStatus(logins)`. A channel the platform did not answer
  for is left out, never reported offline. Twitch sends the anonymous `StreamInfo` batch discovery
  uses for known channels (`batchStreamInfoChecks` in probe mode: 20 channels a request, no
  per-channel fallback, stopped by a 429), so a full Watchlist costs two requests. Kick has no batch
  lookup, so it goes through `checkChannels` as best-effort requests: one `api/v2/channels/<slug>`
  each, three at a time, stopped by a 429. Both answers carry the channel's profile picture at no
  extra cost: Twitch's `StreamInfo` asks for `profileImageURL(width: 70)`, the same size as the
  watch-streak avatars, and Kick's channel response names its owner's `user.profile_pic`. Only an
  https URL is kept (`safeHttpsUrl`), in `watchlistStatusFromCheck`. Kick also says `notFound` when it
  confirmed that no channel has the name, and gives the channel's page (`url`) when its address is not
  the name in the Watchlist (`KickChannelAddresses`). Its `aliases` let the row show **Blocked** when
  the blocked list has the channel under another name. Twitch says none of these.
- **Job, never the tick** (`background/watchlistStatus.ts`): `lurkloot.watchlist-status` wakes every
  minute on every host. A platform is read when it is enabled, has Watchlist channels, and either its
  5-minute stamp is due or a Watchlist channel has no entry yet. A due read asks about every channel;
  between them only the channels without an entry are asked about, and the stamp stays where it was,
  so adding a channel neither repeats nor postpones the read of the rest. Every channel asked about
  gets an entry on every attempt, answered or not, so a failing channel waits for the interval like
  the rest.
- **At once after a save**: a settings commit that adds a channel to an enabled platform's Watchlist,
  or turns on a platform that has one, starts the same read from the service's own commit hook, for
  that platform only. The save and the other hooks never wait for it (`trackBackgroundWork`), and a
  failure is only a debug diagnostic. There is still one read per platform at a time: a commit that
  finds one out marks the platform (`readAgain`), and one more read follows for every channel still
  without an entry. Only a commit marks it, so an answer that cannot be stored never starts a loop.
  An import is one commit, so it costs one read. The job's fire covers what the hook could not, such
  as a service worker stopped in between.
- **Storing a read**: `nextWatchlistStatusPoll` keeps an unanswered channel's last answer while it
  is under 10 minutes old and then drops it, so the row shows no badge rather than a stale one, and
  prunes channels no longer in the Watchlist. The picture is kept apart from the answer, on the entry: it never goes
  stale, so it stays until a newer answer brings another or the channel leaves the Watchlist. The age limit and its check live in `@lurkloot/shared/watchlistStatus`.
  Like account progress, it holds no lock while reading, commits under the platform lock, and a
  failure is only a debug diagnostic. Every abort (shutdown, host reset) moves an abort
  generation that a poll captures before it loads settings and state; a poll whose loads, read or
  commit straddle an abort, or that runs while a reset holds `observersOpen` closed, neither reads
  nor commits.
- **Popup**: `streamerItemFromFallback` (`packages/ui/src/viewModels.ts`) prefers the watched session's
  own numbers for the channel being watched, and otherwise the stored answer while
  `freshWatchlistStatus` still accepts it, so a platform turned off does not leave its last answers
  up as live. A channel without an entry, which nobody has asked about, reads **Checking** rather
  than **Offline**, or nothing while its platform is off. An unchanged snapshot keeps its identity
  and does not re-render the popup, so `useWatchlistStatusNow`
  (`packages/ui/src/watchlistStatusClock.ts`) re-renders it when the earliest answer with a badge expires
  (`nextWatchlistStatusExpiry`). A fresh `notFound` answer shows **Not found**, expires the same way,
  and leaves the row's name without a link; otherwise the name links to the answer's `url`, or to the
  page its name gives. The row's avatar is the entry's picture whatever
  the answer's age, then the watched channel's own `profileImageUrl`, then the initials; the popup
  checks it is https again. A Streaks row the platform's streak list sent no picture for, such as a
  Watchlist channel without a streak, takes the entry's picture too (`withWatchlistPictures`).
  Duplicate Watchlist entries are found by login (the row id), never by display name.
- **Channel points off**: the optional adapter `fetchChannelPointsEnabled(logins)` says whether each
  channel has channel points on. Twitch sends `WatchlistChannelPoints`, an anonymous inline
  `users(logins:)` query for `channel.communityPointsSettings.isEnabled`, 100 logins a request, apart
  from the `StreamInfo` read so a failure never costs a live badge; only a read where every batch
  failed rejects. Kick has none. The read is given up after 20 seconds, since the live answers are
  stored after it. Settings are loaded again just before it, so a channel removed or a platform
  turned off during the live read is not asked about. The same job asks only for channels whose
  `pointsCheckedAt` is missing or 6 hours old (`watchlistPointsDue`, `WATCHLIST_POINTS_CHECK_INTERVAL_MS`), stamps every
  channel it asked, answered or not, and keeps `pointsEnabled` on the entry like the picture: it
  never goes stale and an unanswered ask leaves it as it was. The popup turns `pointsEnabled: false`
  into a **Points off** pill on the Watchlist row (`streamerItemFromFallback`) and on the channel's
  Streaks row (`withWatchlistPictures`), where it replaces the row's status and its text says no
  streak can be kept there. The watch streak lane sends nothing for such a channel
  (`channelPointsOff` in `keepStreaks`), since it pays no streak bonus. Both ask only while the
  channel is in the Watchlist: a stored answer outlives a removal until the next read prunes it, and
  a removed channel's streak is kept again as its flame says. The Watchlist still watches it when it
  is live.

## Channel Points Balances

Each Watchlist row shows the account's channel points on that channel, on Twitch and Kick (#1455).
The balance service compares committed before/after balances for the same account. With
`notifyChannelPointGoals` on (one setting for both platforms), a crossing from below the target raises one
`channel_point_goal_reached` notification after the state lock is released. The stored balance
is the baseline across restarts. A first read, settings edit or failed read cannot raise an alert.

- **Model** (`@lurkloot/shared/models`): `state.channelPointsBalances` holds one
  `ChannelPointsBalances` per platform: the `accountId` it belongs to, an optional `retryAt`, and per
  lowercase login a `ChannelPointsBalanceEntry`. An entry has `checkedAt` (last asked), and either
  `points` or `noPoints` with `fetchedAt` (when that was read). Zero is a balance. A failed read
  moves only `checkedAt`, so an entry whose two stamps differ is an old balance. Persisted, and
  merged as `global`: a tick keeps the stored value, and the service writes it in commits of its own.
  Channels that left the Watchlist and balances of another account are dropped (`keptBalances`);
  while nobody is known to be signed in they stay stored, but the popup hides them
  (`signedInAccountOnly`). It hides them too while auth is `checking`, which only a changed
  credential sets: the next probe may find another account. If that probe ends `unavailable`, it
  names no account, and the last account's balances show until a later one does.
- **What arrives anyway comes first.** On Twitch, the bonus chest check already asks for the
  channel's points context, and the live points events carry the balance after every gain and spend.
  Both hand it over (`ChannelPointsClaimOptions.onBalance`, `ChannelPointsPushOwners.onBalance`) to
  what `channelPointsBalanceReceiver` made, which returns at once, so no claim or event waits on the
  store. Both name the account, and a balance of any other account is ignored. An event names its
  channel by id alone, so entries keep `channelId`. An unchanged balance is stamped again only every
  30 minutes, so the minutely check costs two writes an hour. While that check runs and its answer
  carries the balance, the watched channel is not due for a read. That depends on Twitch answering its
  stored `ChannelPointsContext` query: the inline fallback asks for neither the balance nor the
  account, and then the channel is read by the job like any other.
- **The newest question wins.** Answers can overtake each other, so a balance counts from when it was
  asked for, and a live event's from when it arrived. The service numbers those moments itself and
  drops a balance older than the one it has. The clock is not used for this, as it can move back.
- **Adapter**: the optional `fetchChannelPointsBalance(login)` answers `balance`, `none` or `refused`,
  and rejects on an ordinary failure. Twitch sends `WatchlistPointsBalance`, a small query of its own
  (the claim check's context carries the whole rewards menu), as a plain attempt: no integrity mint,
  no page fallback. Signed out, Twitch answers it with nulls that look like a channel without points,
  so an answer without `currentUser` is a failure. Kick reads
  `https://kick.com/api/v2/channels/<slug>/points` with the session Bearer. A 404, or an answer
  without points, is `none`, so a channel that does not exist costs the others nothing. Kick's answer
  names no account, so it is stored for the account the last auth probe found. A read that lands
  after the user switched Kick accounts and before the next probe can therefore put the new account's
  balance under the old one. It is dropped once a probe has seen the new account.
- **Job, never the tick** (`background/channelPointsBalances.ts`, the only writer):
  `lurkloot.channel-points-balances` wakes every minute on every host and usually only compares
  stamps. A channel is due while it was never read, and otherwise an hour after the last ask
  (`CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS`). The longest unasked goes first. A stamp later than now
  counts as missing, so a clock that moves back costs one round of reads. A run asks one channel at a
  time, five at most, each given up after 20 seconds, and looks again at the settings, the sign-in and
  the pause between two. Turning the platform off does not abort the one request that is out; no
  other follows it.
  Nothing is asked while the platform is off, not signed in, or in the daily watch pause, nor for a
  channel whose points are known to be off (`channelPointsOff`). It holds no lock while reading, and
  an abort generation covers shutdown and host reset as for the Watchlist status.
- **Cost**: one request per Watchlist channel an hour on each platform, so 5 for five channels and 30
  for a full Watchlist (`IDLE_WATCHLIST_LIMIT`), and never more than five a minute. A channel whose
  first read failed is asked again when the hold below ends, which adds at most six requests an hour
  for all such channels together.
- **A failure stays here.** It is a debug diagnostic, never an auth status, a platform error, a
  backoff or critical-failure evidence. It ends the run and sets `retryAt`, which survives a worker
  restart: 10 minutes after an ordinary failure, an hour after a refusal (a security block, a
  challenge, a rejected sign-in or a rate limit), which is about the client and would be the next
  channel's answer too. A platform that keeps refusing gets one request an hour, one that keeps
  failing six. A run that could not be stored holds the platform for an hour in memory.
- **No tab for a balance.** The extension gives the Kick adapter a `balanceFetcher` of its own: the
  service-worker fetch, then a Kick page that is already open (`existingContextOnly`, see
  "Same-Origin Fetching"), and otherwise the refusal. It leaves the recovery counter alone. The CLI
  has no tabs, so its ordinary Kick fetcher is used.
- **Popup**: `watchlistPointsView` (`packages/ui/src/viewModels.ts`) turns the entry into `unread`,
  `none` or a balance (`channelPointsBalanceView`, `@lurkloot/shared/channelPointsBalances`), and
  `ChannelPointsBalance` in `idleWatchlist.tsx` shows it in the row. A balance shows its age when the
  last read failed or is two hours old. `useChannelPointsBalanceClock` re-renders when an age starts
  to show or moves on by a minute, since an unchanged or missing snapshot does not. A row that says **Points off** shows no balance, and an
  unread one shows nothing while the platform is off or not signed in, as nothing is about to read it.

### Watchlist points goals

Each platform holds `channelPointGoals` by normalized Watchlist login in its own account settings.
A settings patch replaces the map. Both hosts discard non-positive or unsafe integers and entries
outside the Watchlist. The UI compares targets with the existing balance read; a goal never spends
points or starts another read.

With `deprioritizeCompletedGoals`, `watchlistGoalOrder` places reached goals last within the
signed-in account's list, preserving order within each group. Discovery checks candidates in that
order, as do the scheduler and the second-channel lane (subject to its minimum stay). The scheduler
keeps a reached Watchlist choice as a fallback while checking lower sources. Drop eligibility,
streaks and the saved list are unchanged.

## Chat Presence

Some rewards need the account in the watched channel's chat: NoPixelV credits daily watch time from the channel's chatter list (#683). `background/chatPresence.ts` keeps one `ChatPresenceClient` per platform in an `ObserverSlot` and reconciles it after each tick commit and settings save, against the committed session only (`chatPresenceDecision` in `core/chatPresence.ts`). Presence is wanted while a platform watches **tablessly** with healthy auth and no manual pause, and either `platform.<p>.alwaysEnterChat` is on or the watching Twitch Extension provider declares `needsChatPresence`. Tab watches never use it: the page joins chat itself. A commit that leaves auth unhealthy or ends the watch stops it before any await. Presence never affects heartbeat health, rotation or tab fallback; its status is attached to snapshots as `state.chatPresence` and never persisted.

The Twitch client (`platforms/twitch/chatPresence.ts`) speaks IRC exactly as the web client does: `CAP REQ :twitch.tv/tags twitch.tv/commands`, `PASS`, `NICK`, `USER`, `JOIN`, switching with `JOIN` then `PART` on one socket. It answers `PING`, follows `RECONNECT`, blocks on an auth `NOTICE` without retrying (a credential change, a settings save or a restart replaces a blocked client; a tick keeps it), drops and retries a connection whose room is not confirmed within 30 s or whose idle `PING` goes unanswered for 10 s, and sends an idle `PING` after 20 s so Chromium keeps the MV3 worker alive on quiet channels. It never sends a chat message. Both hosts declare the `chatPresence` capability. The CLI gives the Twitch adapter a `chatWebSocketFactory` and its stored token, so it joins chat independently of Hermes. An IRC login rejection (a device-login token without chat access, for instance) blocks the client with `reason: "auth"` and is not retried. Any platform whose adapter offers no presence client warns once that `alwaysEnterChat` has no effect, from the tick's unsupported-settings report (`adapterSettings.ts`, #1090) including Kick on the CLI's `http` transport (#1099). See docs/superpowers/specs/2026-10-05-chat-presence-design.md.

On the CLI's impersonating transports (`impersonate`, `impit`, `cycletls`), the Kick adapter offers
`createChatPresenceClient` and asks for the transport-owned realtime connection
only when the controller starts chat presence. The connection is reused across
adapters and negotiates and authenticates through the existing `PageFetcher`.
Drop discovery keeps its own Pusher-only connection pending a live check that
discovery signals arrive over the negotiated realtime connection. The presence
observer releases its subscription on shutdown, and transport disposal also
stops the realtime connection before closing the impersonating client. The CLI tests cover
socket cleanup on SIGTERM, stdin EOF and `run --once`.

## Playback Telemetry and Control

Content scripts run on all Twitch/Kick pages, but only the current watch tab is authorized to mutate video state or update farming playback health. Non-managed tabs send passive telemetry only so the background can detect manual watching when `pauseOnManualWatch` is enabled.

Every five seconds, and after visibility/focus/player mutations, the content script asks the background for `PlaybackControl`:

- If `managed` is false, it reports passive telemetry and does not change page video state.
- If `managed` is true and `keepVideosUnmuted` is true, it removes page-level video muting, sets nonzero video volume, attempts `video.play()`, and listens for later `volumechange`/`pause` events so platform player state changes can be corrected. The content script suppresses the `volumechange`/`pause` events its own mutations trigger to avoid a self-feeding control loop.
- Some browsers (notably Firefox) refuse to unmute media in a tab that has had no user gesture and pause the element instead. The content script only attempts to unmute once the document reports sticky user activation (`navigator.userActivation.hasBeenActive`), so a background watch tab stays muted-but-playing without logging warnings. As a safety net, if an unmute is still blocked it re-mutes and replays the video so playback keeps progressing (counted in blocked playback count); watch time is credited even while muted.
- It reports telemetry including video count, muted/unmuted video count, playing video count, blocked playback count, document visibility, ready state, current time, and duration.

The scheduler treats playback as healthy when recent telemetry shows at least one video and at least one playing video — muted or not, since the browser may keep a background video muted. The browser tab can still be muted; the platform-visible page video state is intentionally separate from browser tab audio output.

Repeated offline, category mismatch, unhealthy playback checks, or unhealthy tabless heartbeats cause the scheduler to switch channels or fall back according to `offlineRetryLimit`. An offline check that a Twitch `stream-down` push agrees with switches at once (`ChannelCheck.offlineConfirmed`), as does the second in a row on a watched channel the game directory does not name ([Discovery work](#discovery-work)).

### Farming tab quality

A farming tab plays a stream for nobody, so it asks for the lowest quality while it is unattended (`isUnattended`, see [Runtime Messages](#runtime-messages)). Each platform does this in its own module, and a tab that Lurkloot does not own is never changed.

The platforms' localStorage keys are shared with the user's own tabs and are never written.

**Twitch** (`src/core/twitchFarmingQuality.ts`, in the MAIN world beside the keep-alive): the shared content script sets `data-sm-unattended` on `<html>` from the same answer as `data-sm-keepalive`. While it is set and a video plays, the script calls `setQuality` on the page's own player, which it finds in React's tree above the video. When the flag goes, it calls it again with the quality from before, or turns automatic quality back on, unless the user has picked another one meanwhile. That happens within half a second of the window gaining focus, and otherwise with the next five-second report. It picks the video quality with the lowest bitrate, never audio only. A page's player gets 15 failed attempts in all. One that goes back up gets five corrections, and five more after ten quiet minutes. If the player stores the choice in Twitch's own keys, the script has the player go back to the quality from before, which stores that one, and stops for that page. It looks for that four times in the first five seconds and then with every report; a `storage` event means that another tab stored the value, and is not the player's doing. The quality is also given back when the page goes away. In Firefox the content script that sets the flag is destroyed with the extension, while this one stays: a tab in sight whose flag nobody has confirmed for 3 seconds (12 when Lurkloot itself had it in front) drops the flag and gets its quality back.

## Toolbar Status

The toolbar icon and its tooltip summarise the whole extension (#900).
`deriveToolbarView` in `packages/extension/src/core/toolbarStatus.ts` is a pure
function of settings and `SchedulerState`, with no platform branches. It ranks
problem > watching > paused > idle > off across the enabled platforms:

- **problem:** auth is `missing_credentials`, `invalid_credentials` or `blocked`, or `criticalHealth` is `flagged`.
- **watching:** a session that is `watching`.
- **paused:** a manual-close pause, or a session that is `paused` (when no other enabled platform is watching).
- **off:** no platform is enabled.

Auth `checking`/`unavailable` and session `error` are not problems. They are
transient or per-channel backoff, so they would make the icon flap.

The icon follows the controller's accepted commits through one `onCommit` hook
in `entrypoints/background.ts`. It is re-applied from storage on every worker
wake, because the browser restores the manifest icon on restart, and after a
reset, which bypasses commits. Nothing else calls `setIcon` or `setTitle`.
`toolbarStatus.test.ts` asserts the ranking, guards that no other module writes
the icon, and checks that every status ships its icons. The variants in `public/icon/status/` are rendered from
`public/icon/source.svg` by `scripts/render-status-icons.mjs`.

A browser-disabled extension runs no code, so the icon cannot report that case.
The browser greys out the icon itself.

## Popup and Manual Actions

The popup is a controller UI, not a platform client. It requests snapshots and sends setting/action messages to the background controller. Manual reward claims are routed through the platform adapter so state updates, notifications, and event logging stay consistent with automated claims.

The popup is a workspace: a rail carries the platform switch and one entry per
destination — Queue, Completed, Games, Watchlist, Extensions (Twitch only),
Activity, Settings — with the now-farming strip above all of them. Platform and
destination are independent axes; a destination that exists on one platform only
falls back to the Queue when the platform changes under it.

`campaignSection` in `@lurkloot/shared/campaignFilters` puts every campaign in
exactly one list — queue, skipped, upcoming, completed or expired — so a campaign
is never missing from the popup and never in two places. With the display-only
`completedByRewardFilter` setting, a campaign whose farmed rewards are all
obtained counts as completed too (see
[`campaign-farmability-visibility.md`](campaign-farmability-visibility.md)).
The Queue groups its
rows by ranking tier, and Skipped rows carry the reason the engine gave plus the
single action that resolves it. Changes that can affect the active scheduler
target can request a targeted tick for the affected platform.

### Rate nudge store

The rate nudge links to the store the running build was installed from. The
host names it in `PopupAdapter.reviewStore`: both extension adapters, the
toolbar popup and the in-page panel, pass `EXTENSION_REVIEW_STORE` from
`packages/extension/src/core/reviewStore.ts` (`"firefox-add-ons"` in the
Firefox build, `"chrome-web-store"` otherwise), the site demo omits it and gets the Chrome Web Store, and `null` hides the
nudge for a host no store distributes. `reviewStoreLink` in
`rateNudge.logic.ts` maps the store to its reviews URL and the message that
names it (`rateNudgeBody` or `rateNudgeBodyFirefox`); `rateNudge.test.ts`
pins the mapping. `@lurkloot/ui` never inspects the browser itself.

The [Ko-fi invitation](assets/kofi-invitation.png) shares the popup notice slot with updates, store reviews
and GitHub stars. All three take priority. After 14 days, an extension user
can see the invitation on a fresh opening. Following its link or dismissing it
sets the extension-only `kofiNudgeDismissed` preference. No payment information
is requested or tracked.

### Popup message catalogs

The popup's `t` (`createTranslator` in `packages/ui/src/translator.ts`)
asks the host's `getMessage` first while the language follows the browser,
then the chosen language's catalog, then the English catalog. The English
catalog is loaded only when `needsFallbackCatalog` says so: a host whose
`getMessage` already answers in English for a key the browser's locale lacks
sets `PopupAdapter.getMessageFallsBackToEnglish`, and the popup then skips that
load while the language follows the browser, since its arrival would only
re-render every translated string. Both extension adapters set it, because
`browser.i18n` falls back to the manifest's `default_locale` (en), whose
`_locales/en` is the same `en.json`. The app UI and the site demo have no
browser i18n and leave it unset, and a chosen language loads the English
catalog on every host. It is an adapter field rather than a host capability
because a host that declares no capabilities gets the extension's, and the
site demo is such a host. `popupFallbackCatalog.test.tsx` pins both sides.

### Host capabilities (#977)

A host of `@lurkloot/ui` says what it supports through the optional
`PopupAdapter.hostCapabilities`, a `PopupHostCapabilities` from
`packages/ui/src/hostCapabilities.ts`. Omitting it means
`DEFAULT_HOST_CAPABILITIES`, every flag true, which is the extension; the
toolbar popup and the site demo declare nothing. A host that declares the
object has to set every flag, so a new flag is a type error there rather
than a control it silently shows. The app UI over the headless CLI (#979)
declares `language`, `twitchExtensions`, `activityHistory`, `notificationChannels` and
`accountSettings` (`CLI_HOST_CAPABILITIES` in `packages/app-ui/src/adapter.ts`).

- `tabs`: the Farming tabs group (tabless, auto-close, mute, keep videos
  unmuted, ad focus), pause on manual watch, the tabless fallback limit and
  Kick page-context recovery.
- `twitchExtensions`: the Twitch Extension providers' rail entries and views, their
  settings section, and their rows in the watch order and its "place" text.
- `credentialExport`: Settings → Export credentials.
- `notificationChannels`: each notification channel's settings and its Send
  test action (#1214). False in `DEFAULT_HOST_CAPABILITIES`, unlike the other
  flags: the extensions send to no notification channel, so only the app UI
  declares it.
- `accountSettings`: the Settings page's switch between the viewed account and
  all accounts (#1322, "Settings page scopes" below). Also false by default, since
  the extensions have one value of each setting.
- `extensionPreferences`: start on browser launch, the Queue's tips banner and
  its setting, the popup size, the in-page panel, diagnostic logging (and with it the Activity
  log's diagnostics stream, which a host without the preference never shows,
  whatever the merged settings default to), and the rate, GitHub star and Ko-fi nudges.
- `language`: the language setting. Split from `extensionPreferences` because
  the app UI keeps a language of its own (in the UI preference store, since the CLI
  config cannot hold `languageOverride`) without the extension's preferences.
- `activityHistory`: the Activity log's fetches, sessions, clear and export,
  and the critical-failure report's activity prefetch. Both hosts keep a
  history (the CLI since #1088). A host without one gets
  `ActivityHostSummary` (`activitySummary.tsx`) instead: a note saying so, the
  last check and each platform's status from the snapshot.

A control that depends on a missing capability is left out, not disabled.
Settings entries name their capability as `requires` in
`settingsRegistry.tsx`, and `buildSettingsRegistry` drops them, and any group
they empty, before search sees the tree. The rest read the flags from
`HostCapabilitiesContext`, which `Popup.tsx` provides from the adapter. A
view a host cannot show resolves to the Queue (`viewForHost`). A hidden watch
source keeps its place in the saved `watchSourcePriority`; only the list leaves
it out, and moving a row swaps it with its listed neighbour.
`tests/popupHostCapabilities.test.tsx` guards both the default and a CLI-like
host.

### Settings page scopes (#1322)

Every entry of `settingsRegistry.tsx` has a required `scope`: `account` for a
setting each account has its own value of, `all` for one they share. An entry
that edits an engine setting takes it from `SETTING_SCOPES` through `scopeOf`, so
the page and the CLI cannot disagree. Rows without an engine setting, such as the
language and the theme, are `all`, and so are a host's own groups. `settingsRegistry.test.ts` edits every row and
compares its scope with where `splitSettingsPatch` sends the patch.

On a host with `accountSettings`, `Popup.tsx` gives `SettingsView` the
`viewedAccount`, and the title row gets a switch between it and All accounts.
`settingsInScope` picks the entries of the scope shown and leaves out the other
platform's account altogether. The page opens on the account, or on the scope that
has the group it was opened for, the account first. The choice lives in the view,
which mounts anew with each visit, so it is never stored. A search covers both
scopes, with one card per group and scope, each labelled with whose settings it
holds. The switch then shows neither as chosen, and picking one leaves the search.
A description that lists a whole section or group is left out where the scope has
only part of it. Twitch Extensions are drawn outside the registry and follow the account that
owns them (`accountSettingOwner`). A row that edits both platforms at once, such as
Forget excluded campaigns, must keep to `accountPlatform` when the registry has one.
The page's last section, in `settingsActions.tsx`, offers such a host "Reset
settings" for the scope shown, or for each scope in a search. `resetPatch` in
`accountSettings.ts` builds the edit from `SETTING_SCOPES` and the defaults, so a new
setting is reset without being listed, and it is saved like any other edit. It leaves
out an account's `enabled`, so farming stays on or off, and the notification fields
the host sets itself, which the host refuses to change. `settingsStore.test.ts` runs it
through the CLI's store with every key changed, and checks that the other account
keeps its settings. Other hosts get the whole registry on one page, with no switch, no
labels and no such reset.
`packages/app-ui/tests/settingsScope.test.tsx` covers the page, and
`popupHostCapabilities.test.tsx` that the extension's frames have none of it.

### Built-in themes

The popup UI owns the theme registry, picker and document styling in `src/themes/`.
The host adapter stores only `popup:appearance` (mode, one built-in ID per
scheme and the popup size, below). This keeps appearance local to the extension or app and outside engine
settings, settings backups and the CLI config. Unknown or mismatched IDs fall
back independently to the corresponding Lurkloot theme. Only the bundled registry
supplies colors and decoration names. Stored values never become CSS.
The provider marks the document root so portalled menus inherit the theme.
Store previews and the site's read-only excerpts omit the provider and follow the
system scheme. The site's previews sit in a shadow root, where the `dark` variant
cannot match `:host`, so `styles.css` gives `:host` its dark tokens from the media
query alone.

The same value holds `popupScale`, the size of the extension's popup (#1424): one of
`POPUP_SCALES` in `@lurkloot/shared/preferences`, read through `popupScaleOf`, which
turns anything else into 1. `ThemeProvider` puts it on the document as
`--popup-scale`, and `popup.css`, imported only by the toolbar popup and the in-page
panel's document, turns it into the page's zoom and the compact frame's width and
height. Browsers cap a toolbar popup at 800x600, so there a larger scale leaves less
room inside, and the rail's entries scroll while Activity and Settings stay pinned
below them; the panel's iframe grows with the scale up to the browser window, measured
from where it opens, so it never passes the window's edges (`inPagePanel.ts`, which
follows changes to the stored value). An open panel's own popup follows a change
made in the toolbar popup through the store's optional `watchStorage`, which the
extension's documents offer; `ThemeProvider` keeps its own unsaved fields over what
it hears. Only `Popup` without a window frame or a `themeRoot` is scalable
(`usePopupScalable`): the app tab, which the browser zooms, and a popup drawn inside
a page have no such setting.

The site's interactive demo does offer themes. It passes `Popup` a `themeRoot`: an
element inside the shadow root, marked `data-theme-root`, that carries the theme
in place of the document. The page keeps its own `data-theme`, which the guide
relies on. `usePortalContainer` puts menus under that element so they match, and
the page loads `themeFonts.css` because `@font-face` is ignored in a shadow root.

Immersive themes use bundled SVG scenes and fonts. The theme root's
`data-decoration` scopes styles to the selected theme. Picker samples use
`data-art` to preview each scene independently. The three progress components
share `data-ui="progress-track"` and `data-ui="progress-fill"` while each
retains its own timing, marker positions and accessibility semantics.
For decorations named `scene-<id>`, `collection.css` binds the same local
`scenes/<id>.svg`, frame edges and progress fill to the preview and active
theme. Theme-specific selectors stay within the popup. New artwork
must be self-contained, with no external references.
The navigation owns the scene. Its links scroll above a separate footer
so the background stays continuous behind the sidebar toggle.

[Theme picker](assets/theme-picker.webp) · [Vice City](assets/vice-city.webp) ·
[Overworld](assets/overworld.webp) · [Wasteland](assets/wasteland.webp) ·
[Night City](assets/night-city.webp) · [The Lands Between](assets/lands-between.webp) ·
[Radiant in the window frame](assets/radiant.webp)

### Window frame and the app UI (#979)

`Popup.tsx` holds the runtime and the views, and draws them in one of two frames that take the same
`FrameProps` (`frame.tsx`): `CompactFrame` (`compactFrame.tsx`) for the toolbar popup, the in-page
panel, the site demo and the tour, and `WindowFrame` (`windowFrame.tsx`) for the extension's app tab
and the serve app. Sizes, the header, the sidebar, the account switcher and Open in tab belong to the
frame that has them; `Popup.tsx` only picks the frame, and reads from `useWindowFrameLayout` whether
the drops and Watchlist views are combined. What one host alone has stays out of `@lurkloot/ui`:
Accounts, serve sign-in and the HTTP adapter in `app-ui`, extension messaging, browser sign-in and
tabs in `extension`. `tests/windowFrameHosts.test.ts` guards this.

`Popup` takes an optional `windowFrame` (`PopupWindowFrame` in `windowFrame.tsx`). Without it the frame
is the popup's fixed 720x600 one, its class kept in `POPUP_FRAME_CLASS`, which
`tests/popupWindowFrame.test.tsx` holds the extension popup to. With it the same frame fills the
window (`data-frame="window"`), and the host can add destinations of its own (`PopupHostView`:
an id, a label key, an icon and a render function) after Activity and Settings in the rail. A host
view renders inside the frame's providers, so it reads the frame's translator and runtime; choosing
any built-in view closes it. `signInView` names the host view the status line's Sign in action
opens (`SignInActionContext`), instead of the platform's sign-in page, which only signs in a
browser session.

The window frame has a shell of its own around the same views (`windowShell.tsx`). A header
(`WindowHeader`) runs across the content: the status strip (`StatusStrip` with `inHeader`) first,
next to the logo, with the platform's farming switch at its far end. It is the same in every host;
what only one host has goes in the sidebar. The farming switch is `RunSwitch` (`controls.tsx`),
play and pause in one track at the end of the strip, as in the popup. In both frames Refresh sits
with what it refreshes, beside the title of the drops views and beside Activity's last check, and
the other views have none. The rail becomes a sidebar
(`WorkspaceRail`'s `sidebar`), which the user collapses to icons or expands to labels. In a host
with no accounts its platform switch is the popup rail's own (`PlatformRail`), in the same
place: under the brand row and above the entries, whose counts and presence it decides. Collapsed, it stacks the two status dots, named by
tooltips. It defaults to expanded from `COMBINED_DROPS_MEDIA_QUERY` and collapsed below it.
The user's choice is kept under `SIDEBAR_STORAGE_KEY` in the host's `storage`. The popup's rail
still collapses by container query (`RailMode` "auto"), and every rail and strip prop is optional,
so the popup's DOM is unchanged.

`PopupWindowFrame.accounts` is how a host with accounts of its own lists them: `entries`, the id
`selected`, what picking and adding one do, and the host `view` that manages them. With it the sidebar
shows `AccountSwitcher` (`accountSwitcher.tsx`) under the brand row, in place of that view's own entry
and of the platform switch, since picking an account picks its platform. Closed, it names the account
shown with its platform and status, and an amber mark says that another account needs the user. Its menu
groups all accounts by platform; only they scroll, so **Add account** and **Manage accounts** stay in
reach. Adding opens `view` first and then tells the host (`onAdd`). With no entries the button itself does
that. `onSelect` answers whether there is anything to show of the account; if not, as for one that repeats
another, the frame opens `view`. A host leaves the signed-out stand-in of a platform with no account out of `entries`, so it is never
shown as an account.

`accountEntry` (`accountStatus.ts`) turns an `AccountView` of `GET /v1/accounts` into an entry. The status
comes from `automationPresentation`, the status strip's own mapping, shortened, so the two cannot
disagree. An account that repeats another is told apart first, because it has no engine. `needsUser` is for
what only the user can end: a refused sign-in, a critical failure, a repeated account. An account the user
turned off waits for nobody, unless it repeats another. The engine never checks the sign-in of an account
that is off, so `signInStatus` goes by the saved sign-in where the last check is older than it.
`accountActivity` says what an account is doing in a sentence. `tests/accountStatus.test.ts` and
`packages/app-ui/tests/switcher.test.tsx` guard these.

A host's own view gets a `PopupHostViewFrame` when it renders: `openView` goes to the drops or the settings,
and `accountsChanged` reads a fresh snapshot together with its settings. The popup keeps the settings it
holds through an ordinary poll, so without it the header's play and pause would still show what a page
of the host has changed.

The user can keep the platform switch as well, under the account switcher: General → Appearance offers
**Show the Twitch and Kick switch** only in a frame with `accounts`. It is a UI preference
(`PLATFORM_SWITCH_KEY`, `platformSwitch` in the preferences document), off by default, read by
`usePlatformSwitchPreference` and passed to `WorkspaceRail` as `platformSwitch`.

A host whose platforms can have several accounts passes the one it shows as
`PopupWindowFrame.selection` (`key` and `platform`). The popup then shows that platform, stores no
platform of its own, and hands a pick on the platform switch to `onPlatformChange`. Two things can change,
and each takes its own state with it:

- **What is on screen** (every change of `selection.key`, also to the other platform): activity,
  sessions, the diagnostics request, and a Clear, armed or running. A Clear that ends later does
  nothing unless its account is on screen then (`clearActivityHistory`).
- **Which account a platform shows** (`startAccountVisit`, when it is not the one last shown there):
  picks and presses under way. A look at the other platform alone takes none of them back, unless the
  account was replaced meanwhile. A message keeps the visits of when it was sent, and its late answer
  or end counts only for the same visit.

When `selection` changes to an account the snapshot is not of, the popup also drops the snapshot. The view
gives way to a loading line, which also ends the state of its own components. The sidebar and an
open host view stay. `PopupAdapter.knownSnapshot` is what the host last heard of the new account, so
one seen before shows at once while the popup asks again. An answer about another account, or one
without a key from an earlier visit, is left alone (`isForShownAccount`). The first answer of the new
account brings its settings too, unlike a later poll. One that cannot say what they are now is not the
first: that of an account with no engine, or one a Twitch Extension's toggle overtook. Edits still saving stay
queued for the account they were made for. The other platform's account, when the snapshot already
has it, is the ordinary change of platform. The extension passes no `selection`, and none of this
runs there. `packages/app-ui/tests/switching.test.tsx` guards it, and `rewardLaneOptimistic.test.tsx`
the reward lanes.

In the window frame a view's title row and body share one column capped at 64rem
(`WINDOW_CONTENT_CLASS`), so a wide screen gets a margin rather than stretched rows; campaign lists
stay a single column, as in the popup. Every page's column starts at the sidebar's edge rather than
being centred, so the title stays put as the page changes, and the title row has one height on
every page; when a view's controls do not fit beside the title they wrap onto a row of their own.
The sidebar's brand row and the header are the same height (60px) while the header's status fits
on one row, so their borders meet in one line; a call to action that wraps makes the header grow. In the sidebar the Watchlist sits under Drops with no heading, and the ways out
(inventory, guide) close the list below the app's own pages.

The window frame reads one type size up from the popup. Components size text with five named
steps, `text-micro`, `text-meta`, `text-body`, `text-label` and `text-title`, which resolve
through `--fs-*` in `styles.css`. The popup's values are its compact sizes. While it draws the
window frame, `useWindowFrameLayout` marks the root element `data-frame="window"`, and `:root[data-frame="window"]`
takes the window's larger values, so menus and tooltips portalled to the body follow too (an
attribute, not `:root:has()`, so the toolbar popup pays for no DOM-watching root selector). The
mark is counted, so it stays while any window frame in the document is drawn. Each frame's own
`main` carries `data-frame` too (`"popup"` or `"window"`) and resets the steps, so a compact popup
in a document a window frame marked keeps its sizes; only its portalled menus read the window's.
Window-only styles match the frame's `group/frame`, never the root. In a window frame the reward
tiles wrap onto more lines instead of scrolling sideways. `tests/popupTypeScale.test.ts` keeps raw
`text-[Npx]` sizes up to the largest step, and `text-xs`, out of the components, and holds each
window step larger than the popup's. Every single-choice switch (Segmented, the Settings choices, the
Activity tabs, the header's platform switch) shares `SEGMENT_TRACK_CLASS` and
`SEGMENT_OPTION_CLASS` from `controls.tsx`, so the chosen option is always filled with ink. With `combineDropViews` (the app UI sets it) and a viewport
of at least 1280px (`COMBINED_DROPS_MEDIA_QUERY`), Completed and Games leave the rail. The Queue,
Games and Completed become cards on one Drops page (`CombinedDropsPage` in `combinedDrops.tsx`,
up to 120rem wide), and the rail's one drops entry is named Drops. With room for them (the page's
container from 92rem, kept below its width just past each of `window.css`'s zoom steps so widening
never restacks it) the three cards stand side by side; narrower, the Queue
takes the larger share and Games and Completed stack beside it. A narrower window keeps the popup's three views, and resizing switches between the two:
a window widened on Completed or Games lands on the combined page at that section, and narrowed
again lands on the Queue.

The combined page fills the window, which does not scroll: the platform panel drops its
`data-scroll-panel` and each card's body scrolls on its own, each a `data-scroll-panel`, so
`scrollIntoPanel` moves the one holding its target. The campaigns outside the queue (action
required, skipped, upcoming) stay in view at the foot of the Queue card: `QueuePanel` portals them
into the `NotInQueueSlotContext` element the page provides, which takes no room when empty and
scrolls on its own past 45% of the card; without a slot they follow the queue, as in the popup.
Stacked, a Games or Completed card is only as tall as its content, and the two share the height
when both overflow. `changeView` maps a request for either view to the Queue and focuses its card,
counting requests so asking again while on the page focuses it again. Each card body is its own
`@container`, so rows lay out for the card's width. Games and Completed each get their card
header's toolbar slot (`ViewToolbarSlotContext`), so their controls sit in their card rather than
the page's title row. `tests/popupWindowFrame.test.tsx` covers both frames.

From the same viewport a window frame also lays the Watchlist out as cards: `IdleWatchlistPanel` with
`cards` draws Channels beside Streaks, each scrolling on its own, instead of behind the tab switch
that the popup and narrower windows keep. Both columns are the page's height whatever they hold, so
adding a channel moves nothing around it. In the Streaks column the history is a card of its own
under Streaks (`WatchStreakHistoryPageCard`), whenever the tab would draw it, and takes at most half
the column, so the rows and the calendar each scroll by themselves. Each card keeps room for its
body under its header (Streaks `min-h-48`, the history `min-h-32`); a window too short for both
scrolls the column instead, so the history is never cut off. The rows drop the height cap
that keeps the history close under them in the tab, so the Streaks card's body is their one
scroll. The add field and the watch order sit in the Channels
card's `lead`, above its scroll panel, so only the list scrolls. The Streaks card's `lead` holds
"Keep streaks on" and, once there are rows, the filter and order controls
(`WatchStreakListControls`), so they stay in view while the rows scroll; the panel reads the view
once (`useWatchStreakView`) and hands it to both, and reads nothing without streak support. An empty
list centers its prompt in that panel. Kick keeps no streaks, so it has the same Channels card,
in the same place and at the same width, with nothing beside it: a page's layout must not depend on
the platform shown. Both combined pages draw their cards with `PageCard` (`pageCard.tsx`) and share
the 120rem cap.

Nor may it depend on the host. Every window frame page, the extension's app tab and the app UI
alike, imports `@lurkloot/ui/window.css`, which zooms the page on monitors from 2200px and
3000px wide. How the zoom is applied is in `zoom.css`, shared with the popup's `popup.css`. It keeps a dragged row under the pointer while zoomed. The zoom sits on the host's
`#root`, never on `body`: Base UI places menus and tooltips, portalled to `body`, with lengths
measured on screen, and a zoomed ancestor would multiply those again. Each `Positioner` therefore
carries `FLOATING_POSITIONER_CLASS` (`portal.ts`), through which only its content is zoomed, and a
popup divides `--anchor-width` and `--available-*` by `--window-zoom`. Code that turns a
`getBoundingClientRect` distance into a scroll offset or a CSS length divides it by the zoom too, as
`scrollIntoPanel` does. `tests/windowFrameHosts.test.ts` holds both hosts to it. The body's font is set outside any cascade layer, because Chrome gives
extension pages an unlayered stylesheet that puts body in the system font at 75%.

Until its first snapshot arrives a window frame shows `WindowLoading` (`windowLoading.tsx`): the
mark and one line, centred on the whole page. The app UI shows the same page while it connects to
serve. The toolbar popup keeps `PopupLoadingShell`, whose fixed 720x600 is what sizes the popup's
window, so it must not be drawn in a window frame.

While any CSS animation runs, the browser draws the window 60 times a second, even for a dot of six
pixels or something that is covered. An endless animation is therefore only for work the user waits
for, and goes when that ends. The mark turns while a window loads, but not behind the app UI's
sign-in dialog, which can stay open for days. The dot beside a running Twitch extension
(`lurk-live-dot`) pulses three times when it appears and then stays lit.
`tests/endlessAnimations.test.ts` reads the sources of every host and lists the endless ones allowed.

The extension hosts the window frame too, in its app tab (#1237): `entrypoints/app/` builds to the
unlisted page `app.html`, which is neither in the manifest nor web-accessible. It mounts `Popup` on
`createExtensionPageAdapter` (`src/core/extensionPageAdapter.ts`), the adapter the toolbar popup is
built on, so it has the extension's host capabilities and every action, and never imports
`@lurkloot/app-ui`. Its frame is `appTabWindowFrame` in `src/core/appTab.ts`: `combineDropViews`,
the sidebar choice in `browser.storage.local`, and no host views. The extension signs in with the
browser's own sessions, so there is no Accounts view, no `signInView` (the status line's Sign in
opens the platform's sign-in page, as in the popup) and no `accounts` (no account switcher). The
toolbar popup reaches it through the optional `PopupAdapter.openInTab`, which only its adapter
(`entrypoints/popup/app.tsx`) sets; the popup frame then shows Open in tab beside the Lurkloot name
in the rail, and a window frame never does. `openAppTab` focuses an open app tab, and its window,
found by URL through the `tabs` permission, and opens one only when none is open. The first-run tour
stays the toolbar popup's: the app tab's adapter has no onboarding hooks. `tests/appTab.test.ts`,
`tests/extensionPageAdapter.test.ts` and the "open in tab" cases in
`tests/popupWindowFrame.test.tsx` guard this.

`packages/app-ui` is the window frame's host for `lurkloot serve`. One client (`src/api.ts`) makes every request,
same-origin and relative (`/v1/...`): the popup adapter (`src/adapter.ts`) sends each
`RuntimeMessage` through the account router, and the Accounts page (`src/accounts/`) drives the routes of each
account. The app polls `GET /v1/accounts` every five seconds and after a change of what an account is
doing, since a snapshot says nothing of the accounts that are not shown. The switcher and the Accounts
page both show that one list (`latest` and `subscribe` of `src/auth.ts`). A newer version of the CLI
comes with that list (`update`). `App.tsx` shows it in the corner of the app's notices until it is
dismissed, and keeps the dismissed version as a UI preference (`DISMISSED_UPDATE_KEY`). On a 401 `unauthorized` the client asks the user to
sign in once, through one shared prompt however many requests are waiting (`SignInDialog` in
`src/signIn.tsx`). With nothing chosen it first asks how: a password (the access token and a new
one) or the access token (recorded for every browser); with a password chosen it asks for that;
with the token chosen, or where serve offers no sign-in, for the token alone, which it keeps in
`sessionStorage` and sends as `Authorization: Bearer` (a refused token is cleared and asked for
again). Every request is
sent with `credentials: "same-origin"`, so the session cookie rides along. Another 401, such as
`wrong_password`, is the caller's to show and never opens the prompt. Settings carries a
**Sign-in for this page** group after Appearance (`signInSettingsGroup`, passed as the window
frame's `settingsGroups`, which the shared registry places and searches like its own): the method,
switching to a password by setting one and to the token after a warning; changing the password; and
signing this browser out. In the desktop app's window (`DESKTOP_HOST_PROPERTY`), let in by its launch
token, the group is not shown and the prompt asks for the token alone (`tokenOnly`), as before. Typed errors become
`ControlPlaneError`s; the app shows a refused settings change with its `paths`, and a lost
connection as one warning rather than per request. The Accounts page has a row for each account. What is done there goes to the
id of the row, whichever account the app shows, and never to another account after a 404: the row is gone
with the next list, and nothing is said. One row is open at a time, kept by id, so a question or a
half-done sign-in is never put to the account that takes its place in the list. A sign-in is asked for by
`credential.source` (the local store) and not by auth health alone, which is stale for an account that is
off. For the same reason the refusal of a sign-in that was replaced on the page stops counting until a later
check (`accountSeen`). What can end after the page was closed is kept by `src/auth.ts`, not by the page:
**Pause all** and **Resume all** with the accounts they could not change (`switchedAll`), the removed
accounts with data left behind (`leftovers`), and the device logins started or cancelled here, which a
list asked for before that does not undo. A failure stays until it is dismissed or no longer holds. **Add account**
(`AddAccount`) chooses a platform and the settings to start with, and then shows the same ways to sign in
(`SignInMethods`), with the choice disabled so that what is sent is what is shown. It opens by itself when
there is no account at all, when nobody is signed in to the platform on screen, and for a device login
that still waits. Each opened form is told from the next: an answer closes or changes only the form it was
sent from, and one that comes after it was closed is told of on the row of its account, without moving the
user to it. An added account is shown, and its row opened, unless the user picked another one meanwhile.
While a code waits for approval the form shows nothing but that code, and it closes only once serve has
answered the cancel, as the code could be approved otherwise with the form gone. serve does not say which
settings a login was started with, so one this form did not start leads back to the first step when it ends
without an account. `useDeviceLogin` follows a login for the form and for the rows: its end may come from a
poll, from the list or from a cancel that was too late, and is told once.
`packages/app-ui/tests/accounts.test.tsx`, `addAccount.test.tsx` and `auth.test.ts` guard this. The adapter keeps UI-only preferences in
browser `localStorage` or the selected runtime store and takes `languageOverride` out of every settings save, putting it back on every
snapshot. The pasted Twitch address lives only in an uncontrolled input that is cleared before the
request is sent. The app never stores or shows a token. In development Vite proxies `/v1` to a
running serve unchanged (its `Host` stays the loopback dev origin and matches `Origin`, so serve's
checks pass), or answers it from `fixture/controlPlane.ts`, which the app-ui tests also run
against.

The account router (`src/accountRouting.ts`) joins the accounts' engines into the one snapshot the
views expect. The app remembers which account is in view for each platform. Which one is
`src/viewedAccount.ts`'s to say: the one the user chose there, or without a choice, or once that one is
gone, the one shown until now, else the platform's first that farms, else its first, else its
placeholder. An account that repeats another has no engine, so the one it repeats shows instead. An
account nobody chose stays on screen until it is gone, the chosen one is back or the user chooses, so
a sign-in in another window moves nobody; the app remembers it for this visit and never stores it as
a choice. The choice is of this client alone: it is
kept in the UI preferences (`SELECTED_ACCOUNT_KEY`, `account` in the preferences document) in place of
the platform, no other open window follows it, and it starts, stops and changes no farming. Only the
user changes the stored choice. "The platform's account" below is the one shown. The router's `ROUTES`
table says where each message type goes, and a new type does not compile without an entry:

| Message | Goes to | Answer |
| --- | --- | --- |
| `getSnapshot`, `tickNow` | The account of each platform | One merged snapshot |
| A message that names a platform, activity queries included | That platform's account | A snapshot is merged with the other account's last one; anything else is unchanged |
| `saveSettings` | Each account's own settings to it, in order: its `platform.<p>` block and, for the account of `accountPlatform`, the per-account keys. Shared keys go once, with the first of these, or without one to the account that is to tick, else the first running one, those shown before the rest | Merged snapshot |
| `clearActivity` | The account of the platform it names, which is how the app sends it; without one, that of each platform | Fails if one does |
| `testNotificationChannel` | The first running account, those shown before the rest | Unchanged |
| `setTwitchExtensionEnabled` | Twitch | Unchanged |

`SETTING_SCOPES` says which keys an account has its own value of (see "CLI settings").
`twitchExtensions` always goes to Twitch, and a save of any other per-account key without an
`accountPlatform` is refused before anything is sent. `accountPlatform` is for the router alone and
never reaches serve.

In a merged snapshot the state comes from `mergePlatformStates`, each `platform.<p>` block from its
own account, because an engine shows the other platform off and at its defaults, and the shared
settings from the newest snapshot of either. `accountSettings` has each account's own values of the
per-account keys. The router keeps the last answer of every account by its id, and takes those of the
accounts shown when it joins them. So an answer that comes after another account was chosen is kept
for its own account and shows nowhere else. `settings` has a value for them too, but of whichever account answered last, so
readers of an account's values use `accountSettings`. An account that never answered shows the
defaults, with `enabled` from `GET /v1/accounts`; the other account's values say nothing about it.
`accountKeys` says which account each platform's data is of, and leaves out a platform whose data is
of none. The key is the router's own (the account's id), and the popup only compares and returns it.
The extension neither sends `accountPlatform` nor answers `accountSettings` or `accountKeys`
(`tests/controlPlaneContract.test.ts`).

**A change goes to the account that was on screen when the user acted, or to none.** A platform can get
another account while the app is open (`auth remove` and a new sign-in, in another program), also while
a save waits in the popup's queue. So the popup hands `send` the `accountKeys` it showed, with every
message that changes or deletes something of an account (`sendChange` and `updateSettings` in
`Popup.tsx`; `FOR_SHOWN_ACCOUNT` in the router), and the router sends to that id whatever the list
says. serve answers `unknown_account` when the account is gone. The change then fails with the usual
notice, and the popup reads a new snapshot. Without a key for the platform nothing is sent at all.
The reads of one account's history (`getActivity`, `getActivitySessions`, `exportDiagnostics`) are
bound to the account on screen in the same way. Other messages that only read follow the platform to
its new account, and so do `tickNow` and a save of shared
settings alone, which no single account owns. An id is never given to another account, so a first
sign-in, which keeps the id of the signed-out stand-in, changes nothing here.

The popup asks for a snapshot every five seconds, and for the activity while that is open. The app reads
its list of accounts as often. All of these polls run through `pollWhileVisible`
(`packages/ui/src/pollWhileVisible.ts`). While nobody can see the page they ask for nothing: the desktop
app's window waits in the tray for days, and a web view need not slow its timers there. A page shown again
after a turn was left out asks at once, so what was on screen when it was hidden stays only until that
answer comes. Two turns are never closer than five seconds, however often the page is hidden and shown.
Nothing else may depend on a poll of a hidden page: alerts, the tray and farming belong to the host. What
a page loads when it opens it loads hidden too, because Chromium's toolbar popup opens as hidden for a
moment and the desktop app can start in the tray. The app's reads of a waiting sign-in
(`useDeviceLogin.ts`) go on while it is hidden, as the user approves that somewhere else.
`packages/extension/tests/popupHiddenPolls.test.tsx` and `packages/app-ui/tests/hiddenPage.test.tsx` hide
every view for an hour and fail on any request, so a new poll has to go through `pollWhileVisible` too.

Whether a page is hidden is up to the system (`document.visibilityState`). Hiding the desktop window hides
the page on Linux and macOS. On Windows, wry leaves the web view's `IsVisible` on when the window is hidden,
so the page may count as visible in the tray and then polls as before.

Over a slow link the requests would pile up, each making the next one slower. So on a host whose reads
always end (`PopupAdapter.readsAlwaysEnd`, the app alone), a tick asks nothing while the last request of its kind
is awaited (`createPollGuard` in `packages/ui/src/pollGuard.ts`). Only the tick waits: another account,
a change or a view just opened asks at once. The extension makes no such promise, so there every tick
asks, and one lost answer costs one poll. `packages/extension/tests/popupPollGuard.test.tsx` guards
both.

Most actions are answered as soon as they are saved, and the check that shows their result ends a second
or three later. So the popup also looks after an action: eight more snapshots within seven seconds
(`createQuickPolls` in `packages/ui/src/quickPolls.ts`). Every action goes through `sendAction` in
`Popup.tsx`, and `engineWorkOf` tells from the message alone whether looks follow it. It lists every
`RuntimeMessage`, so a new one has to say. A save counts when it asks for a check (`tickAfterSave`), so a
change of the theme has no looks. `tickNow` answers only when both platforms are done, so there the looks
come before the answer and end with it: they show the platform that is done first.

The looks end at a fixed time, not when the result is there, because a snapshot does not say that it is:
a check that changes nothing is not stored, and one that began before the action can still store its own.
One series runs at a time, and the next action starts it over. A look is left out while any snapshot is
awaited, on the extension too, since the five-second poll makes up for it, and while the popup is hidden.
None is taken in a preview, after the popup is closed or after another account was chosen.

Looks make it likelier that a snapshot is on its way while the user clicks. None of them may undo what the
click shows: settings and presses still waiting for their answer are drawn over every snapshot, and a poll
sent before an action was answered, or before one already shown, is dropped (`snapshotOrderRef`).
`packages/extension/tests/popupQuickPolls.test.tsx` and `packages/app-ui/tests/quickPolls.test.tsx` guard
all this, the number of requests included.

The popup keeps its settings through a poll, but not when the keys changed (`showsSameAccounts`): then
it takes the new account's, without the edits still waiting for the old one, and an armed reset is
disarmed. An edit of the old account's lists would otherwise overwrite the new one's.
`packages/app-ui/tests/replacedAccount.test.tsx` guards this.

The popup's views read the viewed account's settings through `settingsOf`, and `withSettingsEdit`
shows an edit before serve answers (`packages/ui/src/accountSettings.ts`). An edit, its message and
its replay over a later snapshot all belong to the platform on screen when it was made, so a slow or
failed save never shows on the other account. Twitch Extensions are Twitch's on either view; the
router and the views share that rule (`accountSettingOwner`). Without `accountSettings` `settingsOf`
returns the snapshot's `settings` itself, and no message changes (`accountSettings.test.ts` and
`popupAccountSettings.test.tsx` in `packages/extension/tests/`).

The app keeps the last snapshot of each account with its tag (`createAccountPost` in
`src/adapter.ts`, `RepeatedRead` in `src/api.ts`), and sends the tag along with every `getSnapshot`. On a
204 the client returns the snapshot it held when it sent that request, not the one it holds by the
time the answer comes. To the router that is an answer like any other, so what follows applies to it.
`packages/cli/tests/serveSnapshotsDifferential.test.ts` drives two tabs through random changes, account
switches, restarts, sign-ins and lost or late answers, and compares what they show with a whole answer
after every step.

The app's reads end because `fetchPatiently` (`src/patientFetch.ts`) sends the list of accounts, a
snapshot and the activity again when no byte came for 5 seconds. It cancels the silent request first,
which closes its connection: a browser opens only six to a server, and silent ones would take them all.
Only silence counts, so a slow download is never cut. The limit doubles up to a minute while the
silence lasts, and an answer that takes long to begin raises it for the next ones. A change is never
cancelled or sent twice. An account has one `getSnapshot` open at most: a new one cancels the one
before, whose caller is given the newer answer.

Requests overlap, and a snapshot that may predate a change answered meanwhile, by any account,
never replaces what that change answered: a late poll is dropped, and any other late answer is
followed by a fresh `getSnapshot`. So is a late poll when a change failed since the last snapshot,
because that change may have been saved.

What the router last heard of an account can also be old without anything overtaking it: nobody asks an
account that is off screen, and `setTwitchExtensionEnabled` answers without a snapshot. The router
marks both (`outdatedSince`). Until a request sent later is answered, a late poll of that account is
not dropped, and a joined snapshot asks it first (`joined`). So a snapshot the popup gets has every
change answered before it, except for an account that cannot answer.

If a fresh `getSnapshot` fails, the late answer is shown only when
no newer snapshot came meanwhile. No setting is sent twice, as the second request could undo what
another client saved in between. When a save asks both accounts to tick, its request leaves out
`tickAfterSavePlatforms`, and serve's settings hub has the other engine tick. A save of per-account
keys without shared ones ticks only the accounts it changes, unless it names others; one of
`platform` blocks alone ticks both. When the shared keys go with Twitch's request and Kick has one
of its own, Kick is asked to tick twice, so that it still reacts to the shared change if its own
request fails. A tick named only for an account that the save sends nothing to is lost, and no
caller does that. A save that fails halfway is reported, and the next snapshot shows what was
stored. An activity query without a
platform is refused, since a cursor belongs to one history. An account that answers
`account_unavailable`, or fails to read its own snapshot (`internal_error` to `getSnapshot`; a
failed `tickNow` is reported), keeps its last campaigns and shows `authHealth` `unavailable` in the
app only; one not asked yet shows `checking`; nothing stores it, and the next answer replaces it. A snapshot fails only
when serve cannot be reached, and `tickNow` also when neither account runs. With no account at all it is the defaults, with both
platforms off. Messages use the account list last read
(`knownAccounts` in `src/auth.ts`). It is read again after a 404 `unknown_account` to a message that
may follow the platform, followed by one retry, after an `account_unavailable` that can mean the
account now repeats another one, and whenever the app polls it or something
changes on the Accounts page. `tests/accountRouting.test.ts` guards all of this, and `tests/fixture.test.ts` keeps the fixture
refusing what serve refuses.

`serve` hosts the built bundle itself (#980). The CLI build (`pnpm build:cli`) builds the app UI
and copies it to `packages/cli/dist/app`, beside `dist/index.mjs`, and the Docker image does the
same. `defaultAppRoot` in `packages/cli/src/runtime/appAssets.ts` finds it there, and the control
plane answers every path outside `/v1` from it: GET and HEAD only, with content types, a
content-security policy that keeps the page to its own origin (images aside), no framing, and the
page revalidated while hashed `assets/` are cached for good. A path is decoded once, any dot segment,
backslash or NUL is refused, and the resolved file must sit under the root. A directory is never
listed: an extensionless path that names no file gets `index.html` (the SPA fallback), and a missing
file is a 404. The app's files need no bearer token, because the page has to load before it can
ask for one, but they keep the loopback Host check against DNS rebinding. `/v1` stays the API's,
so an unknown endpoint is still a JSON 404. A CLI built without the bundle serves the control plane
alone. `packages/cli/tests/serveApp.test.ts` covers the fallback, the traversal refusals, the
token split and the compressed copies below.

Its text files (scripts, styles, SVG) are compressed by the build, never per request.
`scripts/copyAppUi.mjs`, which fills `dist/app`, writes a `.br` (brotli) and a `.gz` beside each one
of 1 KB or more. The Docker image, the standalone executable's `app/` and the desktop sidecar all
come from that folder, so all of them carry the copies, about 2 MB in total. `acceptedCodings` reads `Accept-Encoding`, and serve streams the copy the client
prefers from disk with the original's type, caching and security headers, `Content-Encoding` and
that copy's `Content-Length`. The original goes out when the client takes neither, or a copy is
missing. Every text answer carries `Vary: Accept-Encoding`. A request for a `.br` or `.gz` path is a
404: the copies are a way to send a file, not files of their own. Both formats earn their place.
Chromium and Firefox offer brotli over https (a reverse proxy, Tailscale Serve) and on localhost,
but only gzip over plain http on a LAN.

### Onboarding tour

A fresh install, and a first update for someone who was never offered it, shows
a guided tour over the toolbar popup. Whether it is still owed is one
`pendingOnboarding` value in `storage.local` (`"new"` or `"returning"`, the
`OnboardingAudience` type from `@lurkloot/ui`; anything else reads as
none), owned by `packages/extension/src/core/onboarding.ts`. A second key,
`onboardingOffered`, records that the tour has been armed for this profile.
`armOnboardingForLifecycle(reason)` runs first in the `onInstalled` handler in
`entrypoints/background.ts`: `install` sets `"new"` and the marker; `update`
sets `"returning"` and the marker only when the marker is absent; every other
reason (`chrome_update`, `shared_module_update`) does nothing. Both keys go in
one `storage.local.set`. `resetStorage` writes `"new"` and the marker in the
same `set` as the defaults, so a factory reset re-arms the tour as a new
install and is never followed by a "returning" offer. Finishing or skipping
the tour removes only `pendingOnboarding`; the marker stays, so an upgrader is
offered the tour once. The returning audience differs only in the welcome
card copy (`tourWelcomeReturning*`); steps and the done card are shared.

The value is deliberately not an `ExtensionSettings` field. Settings are
exported, imported and shared with the CLI, and settings normalization fills a
missing field with its default, which does not fit a one-time offer.

`PopupAdapter` exposes the flag through two optional hooks,
`getPendingOnboarding` and `dismissPendingOnboarding`. Only the toolbar popup
adapter (`entrypoints/popup/app.tsx`) implements them. The site demo, the
screenshot and promo renderers and the in-page panel omit them, so the tour
never appears there.

`Popup` in `packages/ui/src/Popup.tsx` is a thin wrapper that decides
whether the tour runs. While it does, the wrapper mounts `PopupFrame` on a
memoized `createDemoPopupAdapter({ scenario: "tour" })` in preview mode. The
real adapter is never handed to the frame during the tour, so the tour cannot
write real settings or send runtime messages. When the tour ends the real
frame mounts fresh. The wrapper also wraps `resetExtension` so that a reset
inside the popup brings the tour back immediately. The overlay is
`onboardingTour.tsx`; the steps, reducer and placement maths are
`onboardingTour.logic.ts`, and the frame elements the tour points at carry
`data-tour` attributes. A step about a view names it as `railView`, and the
overlay then lights that view's rail entry (`[data-tour="rail"]
button[data-view=…]`) beside the main target: the frame is split at the rail's
measured edge, each side drawing its own one-hole scrim, and the card is
placed in `placementFrame`, the part of the frame beside the rail, so it never
covers the rail's cut-out.

`tests/onboarding.test.ts` and `tests/storageMigration.test.ts` guard the flag,
`tests/onboardingTourLogic.test.ts` the steps and reducer,
`tests/popupTourFrame.test.tsx` and `tests/onboardingTour.test.tsx` the frame
and overlay, and `tests/popupDemoTour.test.ts` the demo scenario.

## Activity and diagnostics

The controller emits causally ordered batches of typed activity and diagnostic records through a host-provided reporter. Farming starts, stops with a stable reason, successful claims, and actionable interruptions are activity; request, playback, tab, and scheduler detail is diagnostic. Unchanged periodic decisions are not emitted repeatedly. Hosts format and retain these records at that reporter boundary rather than reconstructing prose from scheduler state.

Activity records are structured (`code` plus `data`) and localized by the host at render time. Diagnostic records carry a literal English `message` and are never translated, in any locale, because they are the surface a user pastes into a bug report and a maintainer greps: `packages/core` imports no message catalog, and the popup renders a diagnostic body verbatim. Only activity entries and OS notification copy are localized, the latter through the `translate` callback the host injects into the controller. The extension's background reads that callback's catalog from the packaged `_locales/<locale>/messages.json` (`src/core/packagedCatalog.ts`), never from `@lurkloot/locales`: the background is bundled as one file, so that package's per-locale dynamic imports would be inlined, and every service-worker start would load all of them. `packagedCatalog.test.ts` guards it.

Every activity event therefore also emits a diagnostic mirror. `packages/core/src/core/activityDiagnostics.ts` wraps the controller's event collector — the one choke point all engine emitters funnel through — and restates each activity event in English with the context the localized sentence drops: campaign and reward ids, raw reason codes, claim method, session detail. Emit sites do not hand-write a matching diagnostic.

Each host keeps activity in a bounded store it owns and answers the popup's `getActivity`, `getActivitySessions` and `clearActivity` from it. What a history is lives once, in `packages/shared/src/activityHistory.ts`: the retention (30 days of activity, 7 of diagnostics), the per-category record budget, the stored record format, `foldActivityBatch` (the session fold, including ending a session left open when the platform starts its next one), page selection and its cursor, the message handler and the reporter that filters a batch. The backends only map that onto their storage: IndexedDB in the extension (`packages/extension/src/core/activityStorage.ts`), one JSON file in the CLI. Core never owns the history (`coreBoundary.test.ts`). Normal activity is always retained. The extension stores diagnostics and their mirrors in IndexedDB when diagnostic logging is enabled. The CLI retains diagnostic rows in a separate ring for export. Each category has its own record budget, so mirrors never evict activity history. Activity store failures are isolated from farming state mutations.

The Diagnostics list can have to read the whole history, which on the extension is up to a day of rows, tens of thousands of them: a search for a word that few rows have, and also the plain list of a platform that few rows belong to. So the popup asks for it in slices (`packages/ui/src/diagnosticReader.ts`, the only reader of that list): `getActivity` with a `scanLimit` reads that many records at most and answers `partial` with a cursor at the last one it read, and the popup sends the next request from there until the page is full or the history ends. A platform with many rows fills its page with the first request. Nothing about the list is kept in the background. A page that nobody waits for any more (another word, view or platform, a closed popup) therefore ends with the slice it is at, and one whose worker was stopped goes on from the last slice. A search is asked for once typing pauses. The popup shows rows as they come, and says that it searches or loads until the page is complete, so “no match” and “no diagnostics” always mean that the whole history was read. After that a poll reads one slice from the top: rows are only ever added there, apart from those a long check stores late. It reads further when the slice does not reach back to ten minutes before the last poll, as after a while in a frozen tab, and when a check stored more than a page of rows: then it reads on to a row it has, or to as many rows as an open list keeps. So no row is missed in between, and “Load more” goes on below the list instead of through it. “Load more” reads in slices too. A host with a short history may ignore `scanLimit` and answer with the whole page, as the CLI does. The Activity category has at most 2,000 records and a day's more, so its list still reads them all.

The popup shows one category at a time. The activity/diagnostics switch selects a view rather than interleaving both, since the mirror means a merged list would state everything twice.

An open Diagnostics list is bounded, because diagnostics arrive by the thousand an hour and every shown row stays in the page. `applyActivityPage` (`packages/ui/src/activity.logic.ts`) keeps the newest 2,000 rows that polls brought and drops the oldest above that. "Load more" holds every row then on the list, so what the user loaded never leaves; only rows polled after it count towards the limit. The list is held the same way when a row about to leave is within a screen of the visible part or in a text selection (`diagnosticRowsInUse` in `activity.tsx`), so a reader never sees one go. Where rows are missing above held ones, an English line in the list says so, and "Copy loaded" copies it. Dropped rows stay in the history. The stream's cursor always sits above every row the list lacks, so "Load more" reads them back, which is why the list sorts with the history's own `compareActivityRecords` and makes its cursor with the history's codec. The Activity timeline has no limit.

The CLI's output is already English, so it logs mirrored diagnostics at `debug` — their ids and reason codes stay available under `--log debug` without repeating each activity line at its own level. It formats each activity variant directly, passes diagnostic messages through, and routes each batch in its original order through the existing `--log`-filtered stderr logger. Log retention belongs to Docker, systemd, Loki, or another external collector; `state.json` never contains event data, and legacy event fields disappear after the state is loaded and saved.

The CLI reporter queues each batch for the activity store and sends the batch to the logger. Both
`run` and `serve` use `packages/cli/src/activityStore.ts`. JSON uses `activity.json` in the
account's folder, `<state path>.accounts/<id>/`. SQLite stores the same snapshot in the
`account/<id>/activity` document and recent diagnostics in `account/<id>/diagnostics`. The store
retains structured timeline events and session summaries. Both backends use the shared batch filter
and stored event conversion. Stored timeline rows keep stable interruption reasons and details. The
shared diagnostic redactor replaces credential-shaped detail text and caps details at 1,024
characters. HTTPS activity links keep their query parameters and anchors with embedded credentials
removed. Activity follows the shared 30-day and 2,000-record limits. Session summaries keep open
sessions and recent ended sessions within the 200-per-platform response limit.

The CLI serializes in-memory mutations and writes compact snapshots through the selected store.
Batches coalesce within a 30-second write interval. A failed write keeps the live history available.
After a failed initial read, activity keeps a bounded timeline and complete session totals for the
new events, and adds both to the stored history once a read succeeds (`mergeSessionDelta`). Timeline
retention never lowers a session total. A snapshot that is oversized or not valid history counts as
empty, so the next write replaces it. Diagnostics combine the live ring with the previous records.
Neither history overwrites unread data on shutdown. With JSON, each account's histories are
`activity.json` and `diagnostics.json` in its folder, the latter with the rows since in
`diagnostics.changes.json` ([Snapshots and changes in the CLI](#snapshots-and-changes-in-the-cli)). `stateSidecarPath` in
`packages/cli/src/storage.ts`, which appends `.activity.json` or `.diagnostics.json` to the full
state filename, names the previous version's files, which `seedAccount` and an export of an account
not yet copied still read. Both use `readSidecar` with a 4 MiB limit and the same atomic JSON
writer. An unsupported activity file version leaves the disk snapshot intact and keeps new history
in memory.
The same store answers the three activity messages in `serve`. Clear joins the initial
load and any previous write, then atomically saves an empty history before acknowledging
the request. Clear fails if the disk snapshot uses an unsupported version.
`activityStore.test.ts` exercises the shared limits, coalescing, sanitization and atomic
clearing. `serveActivity.test.ts` covers restart, claims over HTTP, a claim whose state
write finishes after controller shutdown starts, and both sidecars flushing on SIGTERM
and stdin EOF when disposal fails.

### Diagnostics export (#1089)

`@lurkloot/shared/diagnostics` builds the text report for the extension download and both
CLI export paths. It reuses the critical-failure report's named settings and health fields,
selects diagnostic rows, and redacts credential-shaped text and (when supplied by the CLI)
known secret values, including the encoded and wire forms of Kick session tokens.
Reports carry session status and start time, without raw session
objects, auth payloads, user lists or event metadata. The extension's activity message
handler projects the IndexedDB rows before returning them, and the popup supplies the
environment and snapshot for the file.

The CLI reporter also sends diagnostics to the host-owned ring in `runtime/diagnostics.ts`
before stderr filtering. It projects and redacts rows before retention, caps the ring at
500 entries and caps the length of each message. Startup restores that bounded history
from the sidecar after reapplying current redaction. One writer coalesces compact atomic
snapshots in each account's own storage at least five seconds apart during farming. An
unref'd timer publishes pending rows at the end of that interval, including when no new
batch arrives. Writes run outside the controller's locks and the reporter does not wait
for them. A failed snapshot leaves the previous file intact and keeps the buffer dirty for
retry. Shutdown cancels the timer and flushes pending rows.

The `serve` host answers `exportDiagnostics` with the live ring and the controller's snapshot,
under the same HTTP authorization as other messages. The standalone command reads the
redacted sidecar plus the existing config and persisted state, including when no server
is running. Both reports label their diagnostic source, and the standalone report uses the
sidecar modification time from the same file handle as the rows. There is no added engine
message or state writer. CLI diagnostics tests guard
the ring, file bounds, and redaction. The serve tests exercise export dispatch and access
control over HTTP.

### Activity sessions and reward kinds

Activity is a summary of what each farming session obtained, not an append-only log. A farming session runs from a platform's farming being enabled until it is disabled, across restarts. `SchedulerState.farmingSessions` holds the open session per platform and has exactly two writers, both in `packages/core/src/background/farmingSessions.ts`: the reconcile that runs first in every settings commit's follow-up jobs, and the one at startup. It commits as global state under no platform, so per-platform commit hooks do not wake for it. Signing out, a manual-watch pause, backoff or a parked platform do not end a session; they appear as status rows inside it.

`reportBestEffort`, the one choke point every reported event passes, stamps each activity event that has a platform with `sessionId`: the open session's id, or the last closed session's when the event was emitted before a disable and reported after it, or `null` when the platform had none. Events with no platform are left unstamped. Twitch Extension driver events are published through `controller.reportEvents` for the same reason.

Rewards come in two shapes, declared in `@lurkloot/shared/rewardEvents` and `farmingSessions`:

- **Listed** rewards are one row each. Drops keep `reward_claimed`, whose consumers drive state and notifications. Everything else uses `reward_obtained` with a `kind` (`ListedRewardKind`) and general fields: `source`, `name`, `imageUrl` (https only, `safeHttpsUrl`), `amount`, `rarity`, `channel`, `itemId`, `details`.
- **Tallied** rewards are summed per key per session and never stored as rows. Today that is `points_earned` (Twitch channel points, keyed by channel, with a per-reason breakdown); it skips the diagnostic mirror because the push already logs each gain at debug.

A new reward type or Twitch Extension provider emits `reward_obtained` with a new `ListedRewardKind` member. The popup's registry (`packages/ui/src/activityRewards.ts`) maps each kind to a layout; a kind without one is drawn by the generic row from the general fields, so a provider needs no popup change to show up.

The extension's activity database (version 3) adds a `sessions` store. `append` folds every stamped event into its session summary with the pure `foldSessionEvent` reducer inside the same readwrite transaction that stores the rows, so concurrent batches each fold onto the latest record. Summaries keep tallies and per-kind reward counters, so a collapsed past session shows correct totals before its rows are paged in. Sessions ended more than 30 days ago are pruned with the rest of the activity; an open session never is. The popup reads them with `getActivitySessions` and groups rows by local day, then by `sessionId`: each day lists its sessions (under the day they started), an "Outside a session" block for rows stamped `null`, and the rows stored before sessions existed, all drawn through the same reward rows. Kick reports no card name, so the Kick adapter reads one from the card art's file name (`<Name>_<Rarity>_card_<hash>`) when it matches exactly; art stored under a bare UUID gets the rarity title instead. Tab open and close (`page_context_*`) activity is stored only as its diagnostic mirror (`isActivityTimelineEvent`).

Once a day, the first `append` that finds the prune due waits for it. An account can hold 260,000 diagnostic rows by then, and farming waits for the append, so the prune deletes by key range: it reads the ids of the rows that stay (at most the record budget per category, plus every row of a category this version does not know) and deletes the gaps between them, in one readwrite transaction on the event store. An append is therefore stored before the prune reads or after it commits, never in a gap that is being deleted, and a prune that fails or is cut off when the browser stops the worker leaves every row in place. The attempt is recorded in the `meta` store first, so the next try waits an hour instead of starting with every append or every worker start (`activityStoragePrune.test.ts`).

Kick fetch diagnostics keep individual initial-route, fallback, recovery, and
lifecycle-update-failure evidence. Unchanged successes use fixed counters for
`kick.com`, `web.kick.com`, `websockets.kick.com`, and one unknown-host bucket,
split into background/page routes. Drained auth, discovery, scheduler, manual
action, and watcher operations flush a `kick_fetch_summary` diagnostic with
numeric counts and an English message usable in exports and CLI debug logs.
No URL path, query value, arbitrary host, header, credential, or payload is kept.
The last announced route lives in host-owned `KickDiscoveryState`, so adapter
reconstruction does not repeat it; restarting the runtime begins a new history.
Counters are fetcher-local; a flush requested while a request or lifecycle
callback is active defers one summary until all active work settles. They never
consume page-context recovery observations:
successful HTTP counts also describe failed scheduler operations and must not be
interpreted as committed recovery cycles. The controller reports these transport
diagnostics independently of auth-generation and scheduler-publication gates,
including late completions after an auth deadline. Closed operational collectors
and tick handles discard late activity. Each collector or tick adapter handle
settles only its own diagnostic reporting promises, so a stalled Kick report
cannot block Twitch discovery or heartbeat transmission. A controller-wide
registry is drained only by explicit background-work settling. These report sets
track emitted diagnostics, not unfinished transport requests. Activity-event mirroring
and operational publication rules remain unchanged. CLI `discover --log debug`
also constructs its adapters with an emitter and flushes/reports its discovery
diagnostics before disposing the transport.

The Activity view's statistics read the selected platform's saved session summaries.
`farmingStatistics` (`@lurkloot/shared/farmingSessions`) counts each session ID once and uses elapsed
session time, including idle time, for the hourly rate. The host's session retention and history
reset determine coverage, so the view says which sessions it counts.

## Tabless Twitch Extension rewards

The host factory and its ports are exported from `@lurkloot/core/extensions/host` (#1086). Core owns the lane, commit hook, permission policy, session lifecycle and provider drivers. The extension's background entrypoint supplies the settings and state access, permission checks, lane memory, viewer login, event publication and tick requests. The shared driver factory reads provider settings per session and maps rewards and diagnostics to the session-scoped event publisher. The extension supplies the HTTP fetcher (NoPixelV and Alienware Arena, and the host's fetch for a provider's own channel page) and the Fortnite socket factory. Native grants, local storage, cookie reads, socket admission and the browser manifest stay in the extension.

**Retired providers.** A provider whose Twitch extension is gone is listed in `RETIRED_TWITCH_EXTENSION_PROVIDERS` (`@lurkloot/shared/watchSources`); Fortnite since 2026-12-08, when Twitch removed its extension and its backend host stopped resolving. It stays in the registry with its code, settings, optional permissions, socket profile and Origin rules, and keeps its place in the watch order. Core asks `twitchExtensionProviderAvailable` before it acts: the lane never discovers or selects it, the runtime never starts its driver, `reconcile` stops it without writing the user's `enabled`, and `enable` refuses it without requesting a grant. The CLI starts no host for it, and the popup hides its rail entry, view, settings card and watch-order row (`watchSourceShown`, `viewForHost`). Deleting the entry brings it back with the user's saved choice. `twitchExtensionRetirement.test.ts` guards this; tests of multi-provider behavior un-retire it with a `vi.mock`.

Both hosts inject the same supplemental target selector into the scheduler. After platform, authentication, exclusion and manual-pause gates, an enabled/granted provider can select a live channel independently of drop campaigns. Directory scans and active-installation reads are bounded, batched and cached. The platform's configured watch-source order controls selection and preemption. Completion or unavailability releases the lane with bounded reprobes. See [source-priority decisions](watch-source-priority.md).

Supplemental sessions carry their own watch identity and `tablessOnly` marker. Their heartbeat does not require invented campaign/reward IDs, and neither heartbeat failures nor ambiguous ordinary campaign discovery may cause tab fallback. Instead, once a failing heartbeat result reaches `tablessFallbackFailureLimit`, the lane's commit hook cools that provider's channel for five minutes, like an unavailable report, so the next selection moves to another channel or source. A failed due reprobe consumes its turn, and further failures never renew an active cooldown (#594). Ordinary drop sessions retain their existing watch-mode policy.

The GQL session source takes a Client-ID from its host and delegates authentication to the supplied transport. The extension passes the Twitch adapter's existing web Client-ID and its normal authenticated background fetcher. Privileged provider drivers send channel-scoped viewer authorization directly to their own optional backends. JWTs and vendor session/device properties remain in memory; only validated bounded outcomes and counters reach transient popup snapshots. Provider sessions are not restored after a worker restart. The lane's completion and cooldown deadlines are (#594): the host stores them under `twitchExtensionLane` whenever they change, as provider ids, epoch deadlines and channel logins only, and restores them on the next start after validating each entry and dropping expired ones. Without that, an MV3 worker that is stopped between alarms would forget a finished provider and probe it again on every wake. The memory is tied to the signed-in Twitch login, read from Twitch's `login` cookie (a username, not a credential). It is restored only for the same login, and a change of Twitch's auth cookie stops the providers at once but forgets what the lane learned only if the login changed: Twitch re-sets that cookie on ordinary page loads. A restore never brings back what the host has already cleared (an account change, a disable, an ordinary invalidation), and reset clears the key with the rest of local storage. Disable, revocation, logout, channel changes and manual pause invalidate authority and cancel resources, including late results. Every report and every piece of driver activity (a pack opened, a giveaway joined, a sprite captured, each reported as `reward_obtained`, and a takeover started, logged as a diagnostic) is published through the provider's runtime session, which drops it once the session is no longer the provider's current one or was aborted. Each of those transitions stops or replaces the session first, so the lane meets #585's rule that stale work publishes nothing, without going through the controller's commits (#594). The lane follows the controller's accepted commits through an after-commit hook, not storage events or alarms. A change to its authority (Twitch enabled, a provider's settings, auth, the session's status or channel, a manual pause or watch) stops the providers synchronously, then a reconcile brings them back in line. The hook never waits on that reconcile, so a Twitch tick or auth refresh that settles its commit hooks never waits on provider session reads. Reconciles run one at a time. A tabless-only session commits a heartbeat result every minute, which keeps the driver refresh and session renewal cadence the every-alarm reconcile used to give.

The CLI binds the shared lane in `runtime/accountEngine.ts` (#1087). A provider's `enabled` setting
authorizes contact with its backend. `serve` validates provider toggles and persists them to
`config.json`. The CLI uses Node fetch for NoPixelV and the existing Twitch chat observer when
NoPixelV holds the watch slot. Fortnite uses Node `ws` for its declared
`backendSocketOrigin` and fixed handler path, with no URL userinfo or redirects. The handshake
sets only the provider frame's `Origin`. The socket port consumes late errors and waits for
close with a two-second close timeout on shutdown. The CLI wires the optional Hermes broadcast
ports, `supplementalSources.refreshNow` and `broadcastToken`, to the lane as the extension does
(#1105). The lane supplies the JWT once it has a provider session. For any sign-in,
the Hermes connection subscribes to the watching provider's broadcast topic with
that JWT and refreshes the provider on its refresh events. The once-a-minute provider
refresh continues if Twitch refuses the connection or the broadcast topic.

Both CLI transports match GQL Client-ID to the effective credential and resolve the viewer login
through Twitch's identity query. The lane starts when a configured provider is needed or a provider
is enabled explicitly. A disable with no active lane saves the setting directly. If the viewer
lookup fails, the shared host defers provider selection and memory writes and retries on a later
tick. It keeps previously learned completion until the lookup confirms a different account or
sign-out. An explicit non-web client refusal parks that provider for the lifetime of the credential
revision. The lane emits one English warning, yields to other watch sources and leaves auth health
to the regular probe. Reloading credentials aborts stale provider sessions and discovery, then
permits a new probe. The CLI stores cooldowns in the SQLite `account/<id>/lane` document or the
atomic JSON file `lane.json` in the account's folder. The previous version's `twitch-extension-lane`
row or file is copied once by `seedAccount`. Both backends limit cooldown reads and writes to 8 KiB.
Core validates provider and channel keys and expiry, and restores only deadlines belonging to the
authenticated login. The CLI lane and socket tests cover selection, NoPixelV chat and pack logging,
restart, refusal across hours of ticks, socket admission and shutdown.

NoPixelV uses its normal REST watchtime/giveaway protocol. Fortnite uses its normal socket handshake, versioned state reads and sprite capture commands; authoritative participant increments confirm captures, and actual server reward state determines completion. Optional takeovers require separate opt-in, server eligibility and ownership confirmation. Alienware Arena (#1075) sends the Arena Rewards Tracker's one request, a `GET /twitch/extensions/track` a minute with the extension JWT and channel id in headers and no cookies, and reports the `state` it answers. See [provider details and live acceptance](twitch-extensions/foundation.md).

**Discovery beyond categories.** A provider is found through up to three sources, each declared in its registry entry: `discoveryCategoryIds` (Twitch categories, NoPixelV and Fortnite), `discoveryTeams` (live members of Twitch teams, through GQL) and `discoveryDirectoryUrl` (a public page of the provider's own, read through the host's injected `fetch` port, without cookies). Alienware Arena's streamers play every game, so it has no category: it reads the `alienwarehive` and `alienwarenexus` teams and Arena's `/twitch/live` page. From that page `twitchLoginsInText` takes only `twitch.tv/<login>` links, wherever they appear, and nothing about the layout. Every login from a team or the page goes through one Twitch check (`ExtensionLoginCandidates`): the channel must be live and have the provider's extension installed and active. So a changed page can only find fewer channels, never a wrong one, and the site's own nav link to its offline channel drops out. Each source fails on its own; discovery fails only when every source failed (see "When a provider is down"). The page may redirect to a regional host (`www.` to `eu.`), which is followed only within the provider's own site, and the backend grant (`https://*.alienwarearena.com/*`) covers it. Team members are tried first, since Arena's teams are its 2x streamers. `alienwareDiscovery.test.ts` covers this.

**Daily caps.** A provider with `dailyCompletion` (Alienware Arena) resets its cap once a day. When the lane watches it go from farming to complete, the completion holds until the next UTC midnight (at least half an hour), instead of reprobing every half hour all day. Arena does not say when its day resets, so a cap seen at first look, after midnight or after a restart, keeps the usual half-hour reprobe: a later reset costs at most half an hour rather than a day. `alienwareHost.test.ts` covers this.

**When a provider is down.** Two rules keep a failing provider from holding the tick or the watch. `twitchExtensionOutage.test.ts` covers both.

- *Channel lookups end.* The tick waits for a provider's lookup, so every request in it has a time limit. The Twitch queries (`host/transport.ts`) and the provider's own page (`discovery.ts`) each get the 15 seconds of `withHeartbeatTimeout`, body included; the drivers' own requests get 20 seconds and never run inside a tick. A failed lookup waits five minutes like a finished one, and the next provider or source gets its turn in the same tick. Only a channel that is earning at that moment is kept, since it needs no list. A page that keeps failing is left alone for 5 and then 10 minutes while Twitch's lists are still read every time. Ten minutes is a trade: a page that hangs all day makes about five ticks an hour 15 seconds longer, and a longer pause would hide the channels only the page lists for that much longer after it recovers. While nothing else uses the watch there is nothing to protect, so the page is asked at every lookup.
- *A provider that fails everywhere rests.* A report of `error` or `unavailable` cools the channel for five minutes. That alone does not free the watch: with enough live channels the lane would walk round them for ever. `host/providerRest.ts` remembers which channels failed for the service's own reasons (`transport-error`, `provider-error`, `auth-required`, `compatibility-error`) since the provider last worked. Channels that have not failed are tried first, then the one that failed longest ago. When every live channel has failed, at least three of them, the provider rests for five minutes and the watch goes to the sources below it. After a rest two channels are probed: the best guess, and the one that failed longest ago, so every channel gets its turn. The best guess is the channel that last worked or, when that one is offline, any that did not already fail while the service worked. If both fail it rests again, for ten minutes, and so on until the service is back. A failed probe asks for the next tick at once (`requestTick`, at most twice per rest), because the next poll can be an hour away. So a recovered provider is noticed at most about ten minutes later than without rests, however long the outage was. It can take a few rests only when Lurkloot started during the outage, so nothing is known about the channels, and many of them are broken in their own right. A channel that has not failed is tried even during a rest, so a provider with one working channel never rests, however many of its channels are broken. While nothing uses the watch, a rest would leave it to nobody: the lane then goes on trying the channels in turn, and leaves every other tick to the sources below, so a recovery is noticed as fast as without rests. A farming or complete report, or an answer about the channel that only a working service gives (`channel-ineligible`, `channel-not-connected`, `phase-closed`), clears all of it. `not-installed` and `identity-required` say nothing about the service and do not count.

During a rest the provider runs only on a channel the lane chose for it, its popup status stays "Temporarily unavailable", and a diagnostic marks the start and the end. The rest is kept in memory only: an outage is a guess about now, unlike a reached cap, which is a fact about the account. A restart therefore costs one round of the live channels and never holds back a provider that recovered meanwhile. Switching the provider off, and a change of account or sign-in client, clear it. Ordinary invalidations do not.

## Store listing tooling

Two halves keep the Chrome Web Store listing in step with the repository. It is operator tooling,
never shipped in the extension and never run in CI, because it needs a person signed in to Google.

- **Generators** (`packages/extension/scripts/store/`) are specific to Lurkloot: they photograph the
  built popup, copy `store-descriptions/*.txt` and make the promo tiles, and write the results into a
  **bundle** directory (`artifacts/store/`, ignored by git). `store:generate` builds once and runs
  every generator in one process. They are the only code that knows the listing languages
  (`lurkloot.mjs`) or what a screenshot shows.
- **[`cws-listing-sync`](https://github.com/jamezrin/cws-listing-sync)** is generic: it reads a bundle and drives the
  Developer Dashboard to match it, then reads the dashboard back. It knows nothing about Lurkloot.

The bundle layout is the contract between them
([cws-listing-sync README](https://github.com/jamezrin/cws-listing-sync#the-bundle)). The rules that keep it a contract:

- **Generators use the published API.** `storeGenerateBoundary.test.ts` pins the library
  API and allows imports only through `cws-listing-sync` and `cws-listing-sync/cli`.
- **A wrapper supplies options, not behaviour.** `scripts/store/cli.mjs` gives `store-sync` the bundle
  directory, the command to rerun, the version the checkout is at and the Chrome profile name. The
  one Lurkloot-specific guard, that `store-descriptions/` still matches the bundle's copies, is a
  `checks` hook the sync calls, not code in it.
- **A state belongs to the code that writes it.** `bundle.json` is written only by `stampBundle`,
  and producers never hand-write it, so a file nobody stamped is never uploaded. `sync-state.json` is
  written only by a sync, only after a readback against a fresh load of the dashboard has passed, and
  a producer replacing its sections never touches it. A sync trusts it only while the local file
  hashes and the dashboard's thumbnail ids both still match.
- **One owner per side effect.** The dashboard driver is the only code that touches the page,
  `browser.mjs` the only code that starts or leaves Chrome, and a generator replaces only the
  sections it generated.
- **Artwork is tied to the build it shows.** Each section is stamped with the version read from the
  built `manifest.json`, never from tags. A sync refuses artwork from another version than the
  checkout's, from different versions in one run, or from a dirty tree.
- **Locators are tested against the real page.** The standalone repository
  holds sanitized snapshots and `storeSyncContract.test.ts` runs every locator against them, not only
  against hand-built pages.

The screenshot camera belongs to `StoreArtwork` and its scoped `storeArtwork.css`, not to
product components. It can omit surrounding chrome and enlarge real demo UI, but must not
change runtime state or normal popup layout. The opening story shows the whole popup at
actual size; the others crop it with scoped camera styles or use editorial artwork.
Localized headings fit after bundled fonts load; the screenshot generator waits for that fit,
and rejects overflowing copy, clipped subjects or an out-of-canvas focus region.

`storeArtwork.tsx` imports that stylesheet itself, so it loads with the lazy artwork chunk and
before the artwork is drawn. Keep it out of the shared `styles.css`: its `:has()` rules match
nothing in an ordinary popup, but while they shipped there Chromium restyled the whole popup each
time a node was added or removed. `popupStoreArtworkSplit.test.ts` guards that.

## Firefox Add-ons sources

Firefox Add-ons reviewers rebuild the add-on from `lurkloot-X.Y.Z-firefox-sources.zip` and reject
it when the result differs from the uploaded add-on. The rules that keep the rebuild exact:

- **The archive is the workspace.** `zip` in `packages/extension/wxt.config.ts` roots it at the
  repository, so it carries every package the add-on bundles, the lockfile and
  [BUILDING.md](../BUILDING.md). Packages the add-on does not bundle keep only their
  `package.json`, which the frozen lockfile needs.
- **The archive is an allowlist.** WXT does not read `.gitignore`, so a local zip of the repository
  root would pick up untracked files such as the CLI's `auth/credentials.json`. `includeSources`,
  which WXT globs in place of every file under the root, names each build input;
  `sourcesArchive.test.ts` pins it.
- **The build reads only what the archive carries.** Nothing in the build may depend on files the
  archive leaves out. Tailwind's automatic source detection did: it scanned the extension's tests
  and store scripts for class names. The popup stylesheet turns detection off and scans only
  `packages/ui/src`; `popupStylesheet.test.ts` pins that.
- **Proved on every build.** `scripts/check-firefox-sources.sh` rebuilds from the archive in an
  empty directory and compares the output with the add-on zip file by file. The build workflow runs
  it after the release zips are normalized.
- **No markup injection.** Bundled code builds DOM nodes rather than assigning markup strings, which
  review flags. `noMarkupInjection.test.ts` covers every bundled package.

## Release credential boundaries

Only the trusted checkout selects the package manager and dependencies for the CRX signer.
The trusted base must pin pnpm in `package.json` before candidate signing is enabled.
The signing job reads the key from `preview`. Web Store publication reads its service
account from `production`. Nested reusable workflows declare and pass the CRX and Android Alpha
secret names, because a called job sees an environment secret only then (#1466). The callers run
without an environment and hold no values; only the approved signing job resolves them.

After publication, `verify-sync` merges the two branch tips locally and runs `pnpm verify`
without the synchronization App token. A fresh, production-approved runner reconstructs
the merge using the workflow commit's tooling. It compares both tips and the Git tree ID
with the verified values before pushing. A no-op sync also checks both branch tips.
If `develop` already contains `main`, `verify-sync` records the tips and returns without merging or
running `pnpm verify`, so a successful job there does not mean the tree was verified.
Merge timestamps may differ. The push runner
never installs dependencies or runs scripts from the merged tree. See
[release recovery](../RELEASING.md#recovery) if either branch advances.
