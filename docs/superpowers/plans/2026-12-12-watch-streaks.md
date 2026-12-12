# Watch Streaks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep Twitch watch streaks in the background on the channels the user picks, from Twitch's own streak list plus the Watchlist, without ever taking the watch from a Drop.

**Architecture:** A core service, the streak lane, runs on its own one-minute job. It reads Twitch's streak list through the adapter, picks due channels and sends one minute-watched a minute for each. A small in-memory ledger holds Twitch's limit of two credited channels and is shared with the tabless heartbeat. The scheduler's `watch_streaks` source and its accrual code are deleted.

**Tech Stack:** TypeScript (strict, ESM), pnpm workspace, Vitest, React popup, WXT, Astro/Starlight guide.

**Spec:** `docs/superpowers/specs/2026-12-12-watch-streaks-design.md`

## Global Constraints

- `@lurkloot/core` imports no WXT or browser globals. The lane and ledger name no platform; Twitch code stays in `platforms/twitch/`.
- At most **2** channels send a minute-watched in any 60 s. One channel never sends twice within **55 s**.
- List read every **5 min**, or every minute once a running channel has sent **4** events. A list older than **15 min** is not used.
- A round is **15** events, then **30 min** rest, at most **3** rounds. Tries reset on a new broadcast, a newer `achievedAt`, or **24 h** after the first try.
- A `204` is never treated as proof. A list or event failure is a debug diagnostic, never an auth status, platform error or backoff.
- Default is `"picked"`. A click always wins. An update must not change which channels are kept.
- Diagnostics are English literals. Other locales are translated by an inexpensive subagent per locale (CLAUDE.md), never by the implementer.
- No new permission. Never log a token, or store or commit user ids from live runs.
- Two pull requests into `develop`: **PR A** = Tasks 2–3, **PR B** = Tasks 4–11. Task 1 gates both.

## Review Focus

1. **The flame goes off while its streak is running:** no event goes out after the next job run. (Task 6)
2. **The computer sleeps for hours mid-streak:** on wake there is one event, not a burst, and an ended broadcast is dropped. (Task 6)
3. **The channel being farmed is itself due:** it is not sent twice a minute, and its streak is still confirmed. (Tasks 5, 6)
4. **"All channels" with 100 streaks due:** resting and failed channels give up their slot, so every channel gets a turn. (Task 4)
5. **A listed channel was deleted or its owner is null:** that row is skipped and the rest of the list still works. (Task 2)

## File Map

| File | Responsibility |
|---|---|
| `packages/shared/src/watchStreaks.ts` (new) | Is a streak kept; the rows and statuses the popup shows |
| `packages/shared/src/models.ts`, `settings.ts`, `settingsSchema.ts`, `watchSources.ts` | Types, settings, migration 14, source removal |
| `packages/core/src/platforms/twitch/watchStreaks.ts` (new) | Streak-list query and parser |
| `packages/core/src/core/watchStreaks.ts` (rewritten) | Pure attempt, due-order and merge rules |
| `packages/core/src/core/watchCreditSlots.ts` (new) | The two-channel ledger |
| `packages/core/src/background/watchStreakLane.ts` (new) | The job: read, plan, send, commit |
| `packages/popup-ui/src/watchStreakHistory.tsx` | Streaks tab: list, flames, setting, history card |

---

### Task 1: Live checks (gate)

Needs the maintainer's signed-in browser. Scripts are throwaway: keep them in the scratchpad and never commit them.

**Files:**
- Modify: `docs/spikes/twitch-watch-crediting.md` ("Not yet verified" in "Watch streaks"). Rebase on `develop` after #1280 merges.

- [ ] **Step 1: Write a service-worker script.** It is pasted into the extension's service-worker console. It reads the token with `chrome.cookies.get({ url: "https://www.twitch.tv", name: "auth-token" })`, reads the streak list including `expiresAt`, then sends one minute-watched a minute for one due channel and re-reads the list each minute. It opens no socket and never prints the token. A higher `value` is the pass signal.
- [ ] **Step 2: Run with Twitch off in Lurkloot.** Pass: the list loads and `value` rises within 10 events.
- [ ] **Step 3: Run again while Lurkloot farms a Drop tablessly on another channel.** Pass: `value` rises, and Drop minutes grow by at least 9 in 10 minutes.
- [ ] **Step 4: Run again while Lurkloot farms in tab mode.** Pass: `value` rises beside the playing tab.
- [ ] **Step 5: Read the list with each CLI sign-in** (browser login, web with integrity, imported credentials). Record which ones return a list.
- [ ] **Step 6: Compare `expiresAt`** for streaks at risk and not at risk with the 24 hours after the missed stream ended.
- [ ] **Step 7: Record the results** without names, ids or balances, and commit: `docs(twitch): record watch streak checks from the extension`.

**Decide before going on:**
- Step 2 or 3 fails: stop and take it back to the maintainer.
- Step 4 fails: in Task 6 a playing tab takes 2 slots instead of 1.
- Step 6 shows `expiresAt` is not the deadline: in Task 4 drop the first sort key and its test line.

---

## PR A: Read Twitch's list

### Task 2: Read and store the streak list

**Files:**
- Create: `packages/core/src/platforms/twitch/watchStreaks.ts`, `packages/core/src/background/watchStreakLane.ts`
- Modify: `packages/shared/src/models.ts`, `packages/core/src/platforms/adapter.ts`, `packages/core/src/platforms/twitch/index.ts`, `packages/core/src/core/watchStreaks.ts` (merge), `packages/core/src/background/{constants,jobs,types,controller,lifecycle}.ts`
- Test: `packages/extension/tests/twitchWatchStreaks.test.ts`, `packages/extension/tests/backgroundController/watchStreakLane.test.ts`, `packages/extension/tests/watchStreaks.test.ts`

**Interfaces:**
- Produces, in `@lurkloot/shared/models`:
```ts
export interface WatchStreakStream { broadcastId: string; startedAt?: string; gameId?: string; gameName?: string }
export interface WatchStreakEntry {
  channelId: string; login: string; displayName?: string; imageUrl?: string;
  count: number; countedAt?: string; expiresAt?: string;
  due: boolean;               // Twitch lists it under NEEDS_PROGRESS
  stream?: WatchStreakStream; // present while live
}
export interface WatchStreakList { accountId: string; checkedAt: string; fetchedAt?: string; entries: WatchStreakEntry[] }
// WatchStreakState gains: list?: WatchStreakList
```
- Produces, on `PlatformAdapter`: `fetchWatchStreaks?(options?: AdapterOperationOptions): Promise<{ accountId: string; entries: WatchStreakEntry[] }>`. Rejects when nothing could be read.
- Produces: `parseTwitchWatchStreaks(all: unknown, due: unknown): WatchStreakEntry[]`; `WATCH_STREAK_ALARM_NAME = "lurkloot.watch-streaks"`; controller calls `ensureWatchStreakJob(): Promise<void>`, `runWatchStreaks(): Promise<void>`, `abortWatchStreaks(reason: string): void`.

- [ ] **Step 1: Write the failing parser and adapter tests**

```ts
it("marks only NEEDS_PROGRESS channels as due and keeps the count", ...)
  // ALL: A value "4" live, B value "1" offline. NEEDS_PROGRESS: A.
  expect(entries.find((e) => e.login === "a")).toMatchObject({ count: 4, due: true, stream: { broadcastId: "900", gameId: "5" } });
  expect(entries.find((e) => e.login === "b")).toMatchObject({ count: 1, due: false });
  expect(entries.find((e) => e.login === "b")).not.toHaveProperty("stream");
it("skips a row with no channel, no owner or an unreadable count", ...)
  expect(entries.map((e) => e.login)).toEqual(["a"]);
it("keeps a due channel that ALL leaves out", ...)          // login present, due true
it("rejects when Twitch returns a null list or no current user", ...)
  await expect(adapter.fetchWatchStreaks!()).rejects.toThrow("Twitch returned no watch streaks");
it("sends the request authenticated and asks for ALL and NEEDS_PROGRESS", ...)
```

- [ ] **Step 2: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/twitchWatchStreaks.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the query, parser and adapter method.** Use the `BatchGetWatchStreaks` query from the spike doc plus `currentUser { id }`, `stream { id createdAt game { id name } }` and `owner { id login profileImageURL(width: 70) }`. Send it inline through `gqlWithIntegrityRetry`, once per filter. Lowercase logins.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Write the failing job and merge tests,** using `harness` as `watchlistStatus.test.ts` does

```ts
it("is ensured with the cadence jobs, every minute", ...)
it("stores the list and reads again only after five minutes", ...)            // fetch called 1x at +4 min, 2x at +5 min
it("keeps the last good entries when a read fails", ...)                      // entries kept, fetchedAt unchanged, checkedAt moved, one debug diagnostic
it("does not read while Twitch is off or signed out", ...)
it("drops a list that belongs to another account", ...)                       // authHealth.accountId changes -> list undefined until the next read
it("does not commit a read that finishes after shutdown or a host reset", ...)
it("never runs inside a tick and holds no tick while reading", ...)
// watchStreaks.test.ts
it("keeps the list with the newer checkedAt when states merge", ...)          // mergeWatchStreakState, both argument orders
```

- [ ] **Step 6: Implement the service,** following `background/watchlistStatus.ts` for single flight, abort generation and commits, and wire it where that service is wired in `jobs.ts`, `types.ts`, `controller.ts` and `lifecycle.ts`. Discard a read whose `accountId` differs from `authHealth.accountId`.
- [ ] **Step 7: Run** both files plus `tests/backgroundController` and `tests/coreBoundary.test.ts`. Expected: PASS.
- [ ] **Step 8: Commit** `feat(twitch): read the account's watch streaks`.

### Task 3: Show the real count, then open PR A

**Files:**
- Modify: `packages/popup-ui/src/watchStreakHistory.tsx`, `packages/popup-ui/src/Popup.tsx`, `packages/popup-ui/src/demo.ts`, `packages/locales/messages/*.json`, `docs/architecture.md`, `packages/site/src/content/docs/guide/farming/watch-streaks.md`
- Test: `packages/extension/tests/watchStreakHistory.test.tsx`

**Interfaces:**
- Consumes: `state.watchStreaks.twitch.list` (Task 2).
- Produces: `IdleWatchlistStreaks` gains `counts: Readonly<Record<string, number>>`, keyed by lowercase login. Locale key `watchStreakCount` = "Twitch streak: $1".

- [ ] **Step 1: Write the failing tests:** `"shows Twitch's count on a maintained channel"` finds `[data-watch-streak-count]` with text `4`; `"shows no count for a channel Twitch does not list"` finds none.
- [ ] **Step 2: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/watchStreakHistory.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the count beside the channel name in `ChannelStrip`, with `watchStreakCount` as its label, and add demo data.
- [ ] **Step 4: Update** the architecture doc (list model, job, failure rule) and the guide. The guide must no longer say Lurkloot cannot know the count. Have the locales translated.
- [ ] **Step 5: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(popup): show Twitch's streak count`. Review the diff against CLAUDE.md "Architecture Rules", then open PR A with a popup screenshot.

---

## PR B: The streak lane

Branch from `develop` after PR A merges. Tasks 4–8 leave the old source working or removed together, so do not release between them.

### Task 4: Pure rules

**Files:**
- Create: `packages/shared/src/watchStreaks.ts`
- Modify: `packages/shared/src/models.ts`, `packages/core/src/core/watchStreaks.ts`
- Test: `packages/extension/tests/watchStreaks.test.ts`, `packages/extension/tests/keptWatchStreaks.test.ts`

**Interfaces:**
- Consumes: `WatchStreakEntry`, `WatchStreakList` (Task 2).
- Produces, in `@lurkloot/shared/watchStreaks`:
```ts
export type WatchStreakDefault = "picked" | "watchlist" | "all";
export interface WatchStreakChoice {
  watchStreakDefault: WatchStreakDefault; watchStreakChannels: readonly string[];
  watchStreakIgnoredChannels: readonly string[]; watchlistChannels: readonly string[];
}
export function keepsWatchStreak(choice: WatchStreakChoice, login: string): boolean;
// The patch one flame click makes: the login ends up in exactly one list.
export function setWatchStreakKept(choice: WatchStreakChoice, login: string, kept: boolean):
  Pick<WatchStreakChoice, "watchStreakChannels" | "watchStreakIgnoredChannels">;
```
- Produces, in `core/watchStreaks.ts`. `WatchStreakAttempt` keeps its identity, `outcome`, `startedAt`, `updatedAt` and `completedAt`, loses `watchedMs`, `unhealthyChecks` and `failedRounds`, and gains `startCount: number; startCountedAt?: string; sent: number; rounds: number; lastSentAt?: string; retryAt?: string`:
```ts
export function dueWatchStreaks(list: WatchStreakList, choice: WatchStreakChoice, attempts: readonly WatchStreakAttempt[], now: number): WatchStreakEntry[];
export function recordWatchEvent(state: WatchStreakState, entry: WatchStreakEntry, accountId: string, now: number): WatchStreakState;
// Confirms or ends attempts from a new list; returns the ones that just ended.
export function settleWatchStreaks(state: WatchStreakState, list: WatchStreakList, choice: WatchStreakChoice, now: number): { state: WatchStreakState; ended: WatchStreakAttempt[] };
export function recordWatchStreakCredit(state: WatchStreakState, seen: { accountId: string; channelId: string; at: number }): { state: WatchStreakState; attempt: WatchStreakAttempt } | undefined;
```
  Keep `pruneWatchStreaks`, `mergeWatchStreakState` and the history helpers. Stored attempts in the old shape are folded into history and dropped.

- [ ] **Step 1: Write the failing tests**

```ts
// keptWatchStreaks.test.ts: every default against every click
it.each([
  ["picked", {}, false], ["watchlist", {}, false], ["watchlist", { inWatchlist: true }, true], ["all", {}, true],
  ["picked", { on: true }, true], ["all", { off: true }, false], ["all", { on: true, off: true }, false],
])("%s with %o keeps: %s", ...)
it("ignores case and stray spaces in logins", ...)
it("keeps a click when the channel leaves the Watchlist", ...)

// watchStreaks.test.ts
it("orders by soonest expiry, then highest count, then new Watchlist channels in their order", ...)
it("leaves out channels that are offline, not due, not kept or resting", ...)
it("puts a running channel first so it keeps its slot", ...)
it("ends as credited when the count rises or achievedAt moves past the start", ...)
it("ends as credited when a streak starts at 1 with no payout", ...)                   // not listed -> value 1
it("rests 30 minutes after 15 events and fails after 3 rounds", ...)                  // outcome not_confirmed, sent 45
it("tries again on a new broadcast, on a newer achievedAt, and 24 hours after the first try", ...)
it("sends at most 45 events in 24 hours to a channel that is never credited", ...)    // drive 72 h of minutes: 135 in all
it("gives every one of 100 due channels a turn while two never credit", ...)
it("drops a pending attempt, with no outcome, when its stream ends or its flame goes off", ...)
it("folds attempts stored in the old shape into history", ...)
it("never matches a payout or a list from another account", ...)
```

- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.** Constants live in `core/watchStreaks.ts`: `WATCH_STREAK_ROUND_EVENTS = 15`, `WATCH_STREAK_REST_MS = 30 * 60_000`, `WATCH_STREAK_MAX_ROUNDS = 3`, `WATCH_STREAK_RETRY_RESET_MS = 24 * 60 * 60_000`, `WATCH_STREAK_MIN_GAP_MS = 55_000`. Leave the old accrual exports for Task 7 to delete.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add the rules for background watch streaks`.

### Task 5: The two slots

**Files:**
- Create: `packages/core/src/core/watchCreditSlots.ts`
- Modify: `packages/core/src/platforms/adapter.ts`, `packages/core/src/platforms/twitch/index.ts`, `packages/core/src/platforms/twitch/heartbeat/{types,hls}.ts`, `packages/core/src/background/{heartbeat,types}.ts`
- Test: `packages/extension/tests/watchCreditSlots.test.ts`, the existing HLS heartbeat test file

**Interfaces:**
- Produces:
```ts
export const WATCH_CREDIT_CHANNELS = 2;
export class WatchCreditSlots {
  // Records the send when allowed. `reserved`: channels that go ahead of this one.
  claim(channelId: string, options: { capacity: number; reserved?: readonly string[]; now: number }): boolean;
  seed(sends: ReadonlyArray<{ channelId: string; at: number }>): void;
}
```
- Produces: `createTablessWatcher?(options?: { mayCreditPoints?: (channelId: string) => boolean }): TablessWatchController`; `TwitchHeartbeatContext.mayCreditPoints?: () => boolean`; controller call `mayCreditPoints(platform: Platform, channelId: string): boolean`, which returns `true` until Task 6 replaces it.

- [ ] **Step 1: Write the failing tests**

```ts
it("refuses a third channel within 60 seconds and allows it after", ...)
it("refuses the same channel within 55 seconds", ...)
it("refuses an unreserved channel while two others are reserved", ...)
it("allows a reserved channel that is also the one being watched, once a minute", ...)
it("counts seeded sends after a restart", ...)
// HLS heartbeat
it("requests segments but sends no minute-watched while points are refused", ...)   // tick ok: true, HEADs sent, no SendEvents
it("sends again on the next poll after points are allowed", ...)                    // a refusal does not use up the 59 s interval
it("sends as before when no gate is given", ...)
```

- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** The HLS strategy checks the gate before it stamps `lastTelemetryAt`. Both `createTablessWatcher` calls in `background/heartbeat.ts` pass the gate.
- [ ] **Step 4: Run** again with `tests/backgroundController/heartbeat.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): share Twitch's two credited channels`.

### Task 6: The lane

**Files:**
- Modify: `packages/core/src/background/{watchStreakLane,channelPoints,types,controller}.ts`, `packages/core/src/platforms/adapter.ts`, `packages/core/src/platforms/twitch/index.ts`
- Test: `packages/extension/tests/backgroundController/{watchStreakLane,channelPoints}.test.ts`, `packages/extension/tests/twitchWatchStreaks.test.ts`

**Interfaces:**
- Consumes: Task 4's rules, `WatchCreditSlots` (Task 5).
- Produces, on `PlatformAdapter`:
```ts
// One minute-watched. Rejects when the platform does not accept it.
sendWatchEvent?(entry: WatchStreakEntry, accountId: string, options?: AdapterOperationOptions): Promise<void>;
// Live streams of these logins, for Watchlist channels with no streak. Unanswered logins are left out.
fetchStreakStreams?(logins: readonly string[], options?: AdapterOperationOptions): Promise<WatchStreakEntry[]>;
```
- Until Task 7 adds the settings, the lane reads `watchStreakDefault: "picked"` and `watchStreakChannels` from `watchlistStreakChannels`.

- [ ] **Step 1: Write the failing tests** (harness, fake timers, one job run a minute)

```ts
it("sends one event a minute to two due channels and starts the third when one is credited", ...)
it("never has three channels sending in any 60 seconds", ...)   // it.each: tabless Drop, restart mid-streak, manual watch, tab mode
it("leaves the Drop session, its progress and its selection unchanged", ...)
it("stops the heartbeat's points event while two streaks run and allows it afterwards", ...)
it("sends nothing extra for a due channel the heartbeat already watches, and still confirms it", ...)
it("starts a streak on a kept Watchlist channel Twitch does not list", ...)
it("reads the list every minute after the fourth event, until confirmed", ...)
it("sends no event after the flame goes off", ...)
it("sends one event after waking from six hours of sleep, and none if the stream ended", ...)
it("keeps a 30-hour stream twice and a restart within 30 minutes once", ...)
it("uses one slot beside a playing tab or the user's own watching, and none beside both", ...)
it.each(["Twitch off", "signed out", "daily pause", "farming tab closed by the user", "manual watch with pause on"])("sends nothing: %s", ...)
it("stops when the list is older than 15 minutes", ...)
it("treats a rejected event as unsent and does not throw", ...)
// channelPoints.test.ts
it("follows the points topic while any streak is kept", ...)
it("ends the attempt on a WATCH_STREAK push without requesting a tick", ...)
// twitchWatchStreaks.test.ts
it("sends a minute-watched with player site, and rejects a status other than 204", ...)
it("returns only live channels with a channel id and broadcast id", ...)
```

- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement the adapter methods** with `buildSpadeInput` and `batchStreamInfoChecks` in probe mode. Entries from the second have `count: 0` and `due: true`.
- [ ] **Step 4: Implement the lane.** One run: load settings and state; return if paused; read the list if due; `settleWatchStreaks`; work out capacity; claim a slot and send for each of `dueWatchStreaks` in order; commit. `mayCreditPoints` uses the same ledger, with the running channels reserved, and is `false` until the first run has seeded it. Hosts without the lane's job, such as `run --once`, and platforms without streaks always get `true`. Emit the existing `watch_streak_ended` activity for each ended attempt.
- [ ] **Step 5: Run** again with the whole `tests/backgroundController` folder. Expected: PASS.
- [ ] **Step 6: Commit** `feat(twitch): keep watch streaks in the background`.

### Task 7: Settings, migration and removal of the watch source

**Files:**
- Modify: `packages/shared/src/{models,settings,settingsSchema,watchSources}.ts`, `packages/core/src/core/{scheduler,watchStreaks,defaults}.ts`, `packages/core/src/background/{discovery,tickEffects,adapterSettings,watchStreakLane,channelPoints}.ts`, `packages/cli/src/{settings,config}.ts`, `packages/popup-ui/src/{shell,watchSourcePriority,settingsRegistry,watchStreakHistory}.tsx`
- Test: `packages/extension/tests/{settingsMigrations,watchSourceSettings,adapterSettings,settingsRegistry}.test.ts`, the scheduler tests, `packages/cli/tests/{settingsStore,watchSourcePriority,inertSettings}.test.ts`

**Interfaces:**
- Produces: `platform.twitch.watchStreakDefault`, `.watchStreakChannels`, `.watchStreakIgnoredChannels`; `watchStreakChoiceFor(settings: EngineSettings, platform: Platform): WatchStreakChoice | undefined` (undefined on Kick); `CURRENT_SETTINGS_SCHEMA_VERSION = 14`; `AdapterFeature` gains `"watchStreaks"`.

- [ ] **Step 1: Write the failing tests**

```ts
it("moves watchlistStreakChannels to watchStreakChannels and keeps the same channels", ...)
  // v13 { watchlistChannels: ["a","b"], watchlistStreakChannels: ["a"] } -> kept: a only; default "picked"
it("drops watch_streaks from a saved order and keeps the rest in place", ...)
it("removes the budget, retry and tries settings with one diagnostic each", ...)
it("lets a current watchStreakChannels win over the old key", ...)
it("normalizes the lists: lowercase, unique, and ignored wins over picked", ...)
it("rejects an unknown watchStreakDefault in the CLI config, naming the field", ...)
it("warns that streak settings have no effect on an adapter without them", ...)
// scheduler
it("selects the same Drop whether or not streaks are kept", ...)
it("watches a kept Watchlist channel as an ordinary row", ...)
```

- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** migration 14 and the settings, and switch the lane to `watchStreakChoiceFor`.
- [ ] **Step 4: Delete** the `watch_streaks` source id, `chooseWatchStreakDecision`, `IdleWatchlistStreakPlan` and its parameters, `observeWatchStreaks`, accrual, `openWatchStreakAttempt`, `orderIdleWatchlist`'s streak ordering, the tuning type with its rows and messages, and `WatchStreakState.observing`, `.rows` and `.observerAvailable`. Delete the tests that only covered them.
- [ ] **Step 5: Run** `pnpm typecheck && pnpm test && pnpm knip`. Expected: PASS, with `git grep -n "watch_streaks"` showing only the migration and its tests.
- [ ] **Step 6: Commit** `feat(settings): choose which watch streaks to keep`.

### Task 8: The Streaks tab

**Files:**
- Modify: `packages/shared/src/watchStreaks.ts`, `packages/popup-ui/src/{watchStreakHistory,idleWatchlist,Popup,settingsRegistry}.tsx`, `packages/popup-ui/src/demo.ts`, `packages/locales/messages/*.json`
- Test: `packages/extension/tests/{watchStreakHistory,idleWatchlistView,settingsView}.test.tsx`, `packages/extension/tests/keptWatchStreaks.test.ts`

**Interfaces:**
- Produces:
```ts
export type WatchStreakRowStatus = "keeping" | "due" | "counted" | "offline" | "not_confirmed";
export interface WatchStreakRow { login: string; displayName?: string; imageUrl?: string; count: number; kept: boolean; status: WatchStreakRowStatus }
// undefined when the list is missing or older than 15 minutes
export function watchStreakRows(state: WatchStreakState | undefined, choice: WatchStreakChoice, now: number): WatchStreakRow[] | undefined;
```

English copy:

| Key | Text |
|---|---|
| `watchStreakDefaultTitle` | Keep streaks on |
| `watchStreakDefaultPicked` / `Watchlist` / `All` | Channels I pick / Watchlist channels / All channels |
| `watchStreakDefaultDescription` | Which flames start out on. A channel you switch yourself stays as you set it. |
| `watchStreakKeeping` / `Due` / `Counted` / `Offline` / `NotConfirmed` | Keeping now / Due / Counted / Offline / Not confirmed |
| `watchStreakNew` | No streak yet |
| `watchStreaksUnavailable` | Twitch's streak list can't be read right now, so streaks are paused. |
| `watchStreaksHint` | Streaks are kept in the background. Your Drops keep farming. |

- [ ] **Step 1: Write the failing tests**

```ts
it("lists Twitch's streaks and the Watchlist channels without one", ...)     // a Watchlist channel not in the list -> count 0, "No streak yet"
it("orders keeping, due, then the rest by count, and does not move a row on a click", ...)
it("shows counted for a streak of 1 that paid nothing", ...)
it.each(["picked", "watchlist", "all"])("shows each flame as the engine reads it: %s", ...)
it("turns a flame off under All channels and keeps it off after the default changes", ...)
it("shares one switch between the Channels and Streaks tabs", ...)
it("says streaks are unavailable when the list is stale", ...)
it("shows the setting in the Streaks tab and in Settings with the same value", ...)
it("shows a list of 100 streaks without hiding the setting", ...)            // the list scrolls; the setting stays in view
```

- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** The setting is a `Segmented` at the top of the tab, then the rows, then the history card. Each row reuses `WatchStreakToggle`. Flames save through `setWatchStreakKept`.
- [ ] **Step 4: Have the locales translated,** remove the unused keys, and run `pnpm locales:check`. Expected: PASS.
- [ ] **Step 5: Look at** the narrow popup and the wide window, light and dark, with demo data. Keep screenshots for the PR.
- [ ] **Step 6: Run** the tests again. Expected: PASS. **Commit** `feat(popup): choose streaks from Twitch's list`.

### Task 9: CLI

**Files:**
- Modify: `packages/cli/src/{config,events}.ts`, `packages/cli/README.md`
- Test: `packages/cli/tests/runtime.test.ts`, `packages/cli/tests/inertSettings.test.ts`

- [ ] **Step 1: Write the failing tests:** `"runs the streak job while farming"`, `"does not run it with --once, and the heartbeat still sends its points event"`, `"writes the three streak settings in the default config"`, `"reports unavailable streaks once, not every minute"`.
- [ ] **Step 2: Run** `pnpm --filter @lurkloot/cli test`. Expected: FAIL.
- [ ] **Step 3: Implement,** and update the README for the new keys and the sign-ins that passed Task 1.
- [ ] **Step 4: Run** again. Expected: PASS. **Commit** `feat(cli): keep watch streaks in the background`.

### Task 10: Docs and guide

**Files:**
- Modify: `docs/architecture.md`, `docs/watch-source-priority.md`, and under `packages/site/src/content/docs/guide/`: `farming/watch-streaks.md`, `farming/watchlist.mdx`, `farming/channel-points.md`, `choosing/watch-source-priority.md`, `settings/reference.mdx`, `getting-started/first-run.md`, `headless/overview.md`, `popup/tour.mdx`

- [ ] **Step 1: Rewrite** "Watch-streak maintenance" in the architecture doc around the lane, the list and the slots. Add the job and the two owners to the module and state tables.
- [ ] **Step 2: Rewrite the guide page** in plain language: the list, flames, the default, starting a new streak, what each status means, and that the Drop channel can miss a few passive points. Give a `config.json` example with the three new keys. Remove `watch_streaks` from every order shown. Set `support.cli` from Task 1's result.
- [ ] **Step 3: Run** `pnpm --filter @lurkloot/site test`, `pnpm --filter @lurkloot/cli exec vitest run tests/guideConfigExamples.test.ts` and `pnpm build:site`. Expected: PASS.
- [ ] **Step 4: Commit** `docs: describe background watch streaks`.

### Task 11: Try it live, then open PR B

- [ ] **Step 1: Run** `pnpm verify`. Expected: PASS.
- [ ] **Step 2: Ask the maintainer to test.** Build, then copy the output to the main checkout as CLAUDE.md describes ("Testing a Worktree Build in the Browser"). Back up their settings with Export settings first, because migration 14 rewrites them.
- [ ] **Step 3: Check with them:** previously kept channels are still the only flames on; a due streak goes up while a Drop farms; Drop progress keeps its pace; a new streak starts on a Watchlist channel; the diagnostics show no more than two channels a minute.
- [ ] **Step 4: Review** the diff against CLAUDE.md "Architecture Rules" and open PR B with screenshots and `Closes #1272`. List emote crates as still unverified.
