# Watch Streaks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep Twitch watch streaks in the background on the channels the user picks, from Twitch's own streak list plus the Watchlist, without ever taking the watch from a Drop.

**Architecture:** A core service, the streak lane, runs on its own one-minute job. It reads Twitch's streak list through the adapter, picks due channels and sends one minute-watched a minute for each. A small in-memory ledger holds the platform's limit of credited channels (two on Twitch) and is shared with the tabless heartbeat. The scheduler's `watch_streaks` source and its accrual code are deleted.

**Tech Stack:** TypeScript (strict, ESM), pnpm workspace, Vitest, React popup, WXT, Astro/Starlight guide.

**Spec:** `docs/superpowers/specs/2026-12-12-watch-streaks-design.md`

## Global Constraints

- `@lurkloot/core` imports no WXT or browser globals. The lane and ledger name no platform; Twitch code stays in `platforms/twitch/`.
- At most **2** Twitch channels send a minute-watched in any 60 s. The number comes from the Twitch adapter, not from shared code. One channel never sends twice within **55 s**.
- List read every **5 min**, or every minute once a running channel has sent `limits.confirmAfterEvents` events (**4** on Twitch). A list older than **15 min** is not used.
- A round is **15** events, then **30 min** rest, at most **3** rounds. Tries reset on a new broadcast, a newer `achievedAt`, or **24 h** after the first try.
- **One writer.** Only the lane writes the streak list and the attempts. Other services hand it what they saw. Both state keys merge as `"global"`, so a tick that started earlier can never put back an old copy.
- **The seam.** Twitch code reports facts through `WatchStreakSource`: the list, live streams, whether a send was accepted, and `limits`. The lane decides what is due, when to send, when to retry and what is confirmed. The lane, the rules and the ledger contain no platform name and no `platform ===` branch, and keep their data per platform.
- **Commits** go through `transaction.commit(platforms, guard, mutate)`, with the rules applied to the latest stored state inside `mutate`. No lock is held during a request.
- **No tabs.** List reads and watch events use the plain GQL transport, never `gqlWithIntegrityRetry`, which can open a twitch.tv tab to get a new token.
- A `204` is never treated as proof. A list or event failure is a debug diagnostic, never an auth status, platform error or backoff.
- Default is `"picked"`. A click always wins. An update must not change which channels are kept.
- Diagnostics are English literals. Other locales are translated by an inexpensive subagent per locale (CLAUDE.md), never by the implementer.
- No new permission. Never log a token, or store or commit user ids from live runs.
- Two pull requests into `develop`: **PR A** = Tasks 2–3, **PR B** = Tasks 4–11. Task 1 gates both. Between Tasks 4 and 7 the PR B branch keeps no streaks, so it merges only as a whole.

## Review Focus

1. **The flame goes off while its streak is running:** no event goes out after the next job run. (Task 7)
2. **The computer sleeps for hours mid-streak:** on wake there is one event, not a burst, and an ended broadcast is dropped. (Task 7)
3. **The channel being farmed is itself due:** it is not sent twice a minute, and its streak is still confirmed. (Tasks 6, 7)
4. **"All channels" with 100 streaks due:** resting and failed channels give up their slot, so every channel gets a turn. (Task 5)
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

- [x] **Step 1: Write a service-worker script.** It is pasted into the extension's service-worker console. It reads the token with `chrome.cookies.get({ url: "https://www.twitch.tv", name: "auth-token" })`, reads the streak list including `expiresAt`, then sends one minute-watched a minute for one due channel and re-reads the list each minute. It opens no socket and never prints the token. A higher `value` is the pass signal.
- [x] **Step 2: Run with Twitch off in Lurkloot.** Pass: the list loads and `value` rises within 10 events.
- [x] **Step 3: Run again while Lurkloot farms a Drop tablessly on another channel.** Pass: `value` rises, and Drop minutes grow by at least 9 in 10 minutes.
- [x] **Step 4: Run again while Lurkloot farms in tab mode.** Pass: `value` rises beside the playing tab.
- [x] **Step 5: Read the list with each CLI sign-in** (browser login, web with integrity, imported credentials). Record which ones return a list.
- [x] **Step 6: Compare `expiresAt`** for streaks at risk and not at risk with the 24 hours after the missed stream ended.
- [x] **Step 7: Record the results** without names, ids or balances, and commit: `docs(twitch): record watch streak checks from the extension`.

**Decide before going on:**
- Step 2 or 3 fails: stop and take it back to the maintainer.
- Step 4 fails: in Task 7 a playing tab takes 2 slots instead of 1.
- Step 6 shows `expiresAt` is not the deadline: in Task 5 drop the first sort key and its test line.

**Result (2026-12-12): every gate passed.** The table is in the spike doc, on #1280.
- The streak counted after 3 or 4 events with Twitch off, beside a tabless watch, beside a tabless Drop and beside a Drop in a tab. Drop minutes grew by 9 in 10.1 minutes both times.
- A playing tab takes one slot.
- Browser login and device login both return the list. An imported web credential was not run on its own; it uses the same client and kind of token as the service worker, without integrity.
- `expiresAt` was empty on all 47 streaks, so it is neither stored nor used for the order.

---

## PR A: Read Twitch's list

### Task 2: Read and store the streak list

**Files:**
- Create: `packages/core/src/platforms/twitch/watchStreaks.ts`, `packages/core/src/background/watchStreakLane.ts`
- Modify: `packages/shared/src/models.ts`, `packages/core/src/platforms/adapter.ts`, `packages/core/src/platforms/twitch/index.ts`, `packages/core/src/background/{platformState,constants,jobs,types,controller,lifecycle}.ts`
- Test: `packages/extension/tests/twitchWatchStreaks.test.ts`, `packages/extension/tests/backgroundController/watchStreakLane.test.ts`

**Interfaces:**
- Produces, in `@lurkloot/shared/models`:
```ts
export interface WatchStreakStream { broadcastId: string; startedAt?: string; gameId?: string; gameName?: string }
export interface WatchStreakEntry {
  channelId: string; login: string; displayName?: string; imageUrl?: string;
  count: number; countedAt?: string;
  due: boolean;               // the platform says it still needs a watch
  stream?: WatchStreakStream; // present while live
}
export interface WatchStreakList { accountId: string; checkedAt: string; fetchedAt?: string; entries: WatchStreakEntry[] }
// SchedulerState gains its own key, merged as "global":
// watchStreakLists?: Partial<Record<Platform, WatchStreakList>>
```
- Produces, on `PlatformAdapter`, one optional capability, so a platform has all of it or none:
```ts
watchStreaks?: WatchStreakSource;
export interface WatchStreakSource {
  // Rejects when nothing could be read.
  read(options?: AdapterOperationOptions): Promise<{ accountId: string; entries: WatchStreakEntry[] }>;
}
```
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
  await expect(adapter.watchStreaks!.read()).rejects.toThrow("Twitch returned no watch streaks");
it("sends the request authenticated and asks for ALL and NEEDS_PROGRESS", ...)
it("never asks for a new integrity token when the read is rejected", ...)       // ensureIntegrity not called
```

- [ ] **Step 2: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/twitchWatchStreaks.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the query, parser and adapter method.** Use the `BatchGetWatchStreaks` query from the spike doc plus `currentUser { id }`, `stream { id createdAt game { id name } }` and `owner { id login profileImageURL(width: 70) }`. Send it inline through the plain `gql` transport, once per filter. Lowercase logins.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Write the failing job tests,** using `harness` as `watchlistStatus.test.ts` does

```ts
it("is ensured with the cadence jobs, every minute", ...)
it("stores the list and reads again only after five minutes", ...)            // fetch called 1x at +4 min, 2x at +5 min
it("keeps the last good entries when a read fails", ...)                      // entries kept, fetchedAt unchanged, checkedAt moved, one debug diagnostic
it("does not read while Twitch is off or signed out", ...)
it("drops a list that belongs to another account", ...)                       // authHealth.accountId changes -> list undefined until the next read
it("does not commit a read that finishes after shutdown or a host reset", ...)
it("never runs inside a tick and holds no tick while reading", ...)
it("keeps the new list when a tick that started before the read commits after it", ...)
```

- [ ] **Step 6: Implement the service,** following `background/watchlistStatus.ts` for single flight and abort generation, committing as the constraints say, and wire it where that service is wired in `jobs.ts`, `types.ts`, `controller.ts` and `lifecycle.ts`. Discard a read whose `accountId` differs from `authHealth.accountId`.
- [ ] **Step 7: Run** both files plus `tests/backgroundController` and `tests/coreBoundary.test.ts`. Expected: PASS.
- [ ] **Step 8: Commit** `feat(twitch): read the account's watch streaks`.

### Task 3: Show the real count, then open PR A

**Files:**
- Modify: `packages/popup-ui/src/watchStreakHistory.tsx`, `packages/popup-ui/src/Popup.tsx`, `packages/popup-ui/src/demo.ts`, `packages/locales/messages/*.json`, `docs/architecture.md`, `packages/site/src/content/docs/guide/farming/watch-streaks.md`
- Test: `packages/extension/tests/watchStreakHistory.test.tsx`

**Interfaces:**
- Consumes: `state.watchStreakLists.twitch` (Task 2).
- Produces: `IdleWatchlistStreaks` gains `counts: Readonly<Record<string, number>>`, keyed by lowercase login. Locale key `watchStreakCount` = "Twitch streak: $1".

- [ ] **Step 1: Write the failing tests:** `"shows Twitch's count on a maintained channel"` finds `[data-watch-streak-count]` with text `4`; `"shows no count for a channel Twitch does not list"` finds none.
- [ ] **Step 2: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/watchStreakHistory.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the count beside the channel name in `ChannelStrip`, with `watchStreakCount` as its label, and add demo data.
- [ ] **Step 4: Update** the architecture doc (list model, job, failure rule) and the guide. The guide must no longer say Lurkloot cannot know the count. Have the locales translated.
- [ ] **Step 5: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(popup): show Twitch's streak count`. Review the diff against CLAUDE.md "Architecture Rules", then open PR A with a popup screenshot.

---

## PR B: The streak lane

Branch from `develop` after PR A merges. The old way goes first, so the new rules never share types or state with it.

### Task 4: Settings, migration and removal of the old way

**Files:**
- Create: `packages/shared/src/watchStreaks.ts`
- Modify: `packages/shared/src/{models,settings,settingsSchema,watchSources}.ts`, `packages/core/src/core/{scheduler,watchStreaks,defaults}.ts`, `packages/core/src/background/{discovery,tickEffects,adapterSettings,channelPoints,platformState}.ts`, `packages/cli/src/{settings,config}.ts`, `packages/popup-ui/src/{shell,watchSourcePriority,settingsRegistry,watchStreakHistory,Popup}.tsx`
- Test: `packages/extension/tests/keptWatchStreaks.test.ts`, `packages/extension/tests/{settingsMigrations,watchSourceSettings,adapterSettings,settingsRegistry}.test.ts`, the scheduler tests, `packages/cli/tests/{settingsStore,watchSourcePriority,inertSettings}.test.ts`

**Interfaces:**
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
- Produces: `platform.twitch.watchStreakDefault`, `.watchStreakChannels`, `.watchStreakIgnoredChannels`; `watchStreakChoiceFor(settings: EngineSettings, platform: Platform): WatchStreakChoice | undefined` (undefined on Kick); `CURRENT_SETTINGS_SCHEMA_VERSION = 14`; `AdapterFeature` gains `"watchStreaks"`.

- [ ] **Step 1: Write the failing tests**

```ts
// keptWatchStreaks.test.ts: every default against every click
it.each([
  ["picked", {}, false], ["watchlist", {}, false], ["watchlist", { inWatchlist: true }, true], ["all", {}, true],
  ["picked", { on: true }, true], ["all", { off: true }, false], ["all", { on: true, off: true }, false],
])("%s with %o keeps: %s", ...)
it("ignores case and stray spaces in logins", ...)
it("keeps a click when the channel leaves the Watchlist", ...)

// migration and settings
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
- [ ] **Step 3: Implement** the helpers, migration 14 and the settings. The flames save through `setWatchStreakKept`; the tab keeps its current layout until Task 8.
- [ ] **Step 4: Delete** the `watch_streaks` source id, `chooseWatchStreakDecision`, `IdleWatchlistStreakPlan` and its parameters, `observeWatchStreaks`, accrual, `openWatchStreakAttempt`, the push credit handler, `mergeWatchStreakState` with its `"watchStreaks"` merge kind (the key becomes `"global"`), `orderIdleWatchlist`'s streak ordering, the tuning type with its rows and messages, and `WatchStreakState.observing`, `.rows` and `.observerAvailable`. Delete the tests that only covered them.
- [ ] **Step 5: Run** `pnpm typecheck && pnpm test && pnpm knip`. Expected: PASS, with `git grep -n "watch_streaks"` showing only the migration and its tests.
- [ ] **Step 6: Commit** `refactor(streaks): separate streaks from the watch order`.

### Task 5: Attempt rules

**Files:**
- Modify: `packages/shared/src/models.ts`, `packages/core/src/core/watchStreaks.ts`
- Test: `packages/extension/tests/watchStreaks.test.ts`

**Interfaces:**
- Consumes: `WatchStreakEntry`, `WatchStreakList` (Task 2); `WatchStreakChoice`, `keepsWatchStreak` (Task 4).
- Produces, in `core/watchStreaks.ts`. `WatchStreakAttempt` keeps its identity, `outcome`, `startedAt`, `updatedAt` and `completedAt`, loses `watchedMs`, `unhealthyChecks` and `failedRounds`, and gains `startCount: number; startCountedAt?: string; sent: number; rounds: number; lastSentAt?: string; retryAt?: string`:
```ts
export function dueWatchStreaks(list: WatchStreakList, choice: WatchStreakChoice, attempts: readonly WatchStreakAttempt[], now: number): WatchStreakEntry[];
export function recordWatchEvent(state: WatchStreakState, entry: WatchStreakEntry, accountId: string, now: number): WatchStreakState;
// Confirms or ends attempts from a new list; returns the ones that just ended.
export function settleWatchStreaks(state: WatchStreakState, list: WatchStreakList, choice: WatchStreakChoice, now: number): { state: WatchStreakState; ended: WatchStreakAttempt[] };
export function recordWatchStreakCredit(state: WatchStreakState, seen: { accountId: string; channelId: string; at: number }): { state: WatchStreakState; attempt: WatchStreakAttempt } | undefined;
```
  Keep `pruneWatchStreaks` and the history helpers. Stored attempts in the old shape are folded into history and dropped.

- [ ] **Step 1: Write the failing tests**

```ts
it("orders by highest count, then new Watchlist channels in their order", ...)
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

- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement.** Constants live in `core/watchStreaks.ts`: `WATCH_STREAK_ROUND_EVENTS = 15`, `WATCH_STREAK_REST_MS = 30 * 60_000`, `WATCH_STREAK_MAX_ROUNDS = 3`, `WATCH_STREAK_RETRY_RESET_MS = 24 * 60 * 60_000`, `WATCH_STREAK_MIN_GAP_MS = 55_000`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add the rules for background watch streaks`.

### Task 6: Credited-channel slots

**Files:**
- Create: `packages/core/src/core/watchCreditSlots.ts`
- Modify: `packages/core/src/platforms/adapter.ts`, `packages/core/src/platforms/twitch/index.ts`, `packages/core/src/platforms/twitch/heartbeat/{types,hls}.ts`, `packages/core/src/background/{heartbeat,types}.ts`
- Test: `packages/extension/tests/watchCreditSlots.test.ts`, the existing HLS heartbeat test file

**Interfaces:**
- Produces:
```ts
export class WatchCreditSlots {
  // Records the send when allowed. A reserved channel goes ahead of any other.
  claim(channelId: string, options: { capacity: number; now: number }): boolean;
  seed(sends: ReadonlyArray<{ channelId: string; at: number }>): void;
  // Whether someone claimed this channel in the last 60 s.
  covered(channelId: string, now: number): boolean;
  // Channels that go first. Lapses after WATCH_CREDIT_RESERVATION_MS unless renewed.
  reserve(channelIds: readonly string[], now: number): void;
  // Refuses everyone until seed() runs, or WATCH_CREDIT_RESERVATION_MS passes.
  holdUntilSeeded(now: number): void;
}
export const WATCH_CREDIT_RESERVATION_MS = 150_000;
```
- Produces: `WatchStreakSource.limits: { creditedChannels: number; confirmAfterEvents: number }`, which is `{ creditedChannels: 2, confirmAfterEvents: 4 }` on Twitch. One `WatchCreditSlots` exists per platform.
- Produces: `createTablessWatcher?(options?: { mayCreditPoints?: (channelId: string) => boolean }): TablessWatchController`; `TwitchHeartbeatContext.mayCreditPoints?: () => boolean`; controller call `mayCreditPoints(platform: Platform, channelId: string): boolean`. It claims from the ledger, or returns `true` when the platform has no `watchStreaks`.

- [ ] **Step 1: Write the failing tests**

```ts
it("refuses a third channel within 60 seconds and allows it after", ...)
it("refuses the same channel within 55 seconds", ...)
it("refuses an unreserved channel while two others are reserved", ...)
it("allows a reserved channel that is also the one being watched, once a minute", ...)
it("counts seeded sends after a restart", ...)
it("refuses every claim while held, until seeded or the hold lapses", ...)
it("lets the heartbeat earn points again when a reservation is not renewed", ...)   // a lane that stops cannot silence points
// HLS heartbeat
it("requests segments but sends no minute-watched while points are refused", ...)   // tick ok: true, HEADs sent, no SendEvents
it("sends again on the next poll after points are allowed", ...)                    // a refusal does not use up the 59 s interval
it("sends as before when no gate is given", ...)
```

- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** The HLS strategy checks the gate before it stamps `lastTelemetryAt`. Both `createTablessWatcher` calls in `background/heartbeat.ts` pass the gate.
- [ ] **Step 4: Run** again with `tests/backgroundController/heartbeat.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): share the platform's credited channels`.

### Task 7: The lane

**Files:**
- Modify: `packages/core/src/background/{watchStreakLane,channelPoints,types,controller}.ts`, `packages/core/src/platforms/adapter.ts`, `packages/core/src/platforms/twitch/index.ts`
- Test: `packages/extension/tests/backgroundController/{watchStreakLane,channelPoints}.test.ts`, `packages/extension/tests/{twitchWatchStreaks,coreBoundary}.test.ts`

**Interfaces:**
- Consumes: Task 5's rules, `WatchCreditSlots` (Task 6), `watchStreakChoiceFor` (Task 4).
- Produces, on `WatchStreakSource`:
```ts
// One minute-watched. Rejects when the platform does not accept it.
sendEvent(entry: WatchStreakEntry, accountId: string, options?: AdapterOperationOptions): Promise<void>;
// Which of these logins are live. Offline and unanswered logins are left out.
findStreams(logins: readonly string[], options?: AdapterOperationOptions): Promise<WatchStreakLiveChannel[]>;
export interface WatchStreakLiveChannel { channelId: string; login: string; displayName?: string; stream: WatchStreakStream }
```
- Produces: controller call `recordWatchStreakPayout(platform: Platform, notice: WatchStreakNotice): Promise<void>`, owned by the lane. `channelPoints.ts` passes each push to it and writes no streak state.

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
it("counts a rejected event as a try and does not throw", ...)
it("stores each send before making it, so a restart never repeats one", ...)
it("still sends for a watched channel whose heartbeat earns no points", ...)   // the legacy gql-v1 heartbeat claims no slot
it("runs for whichever platform's adapter has a source, with that source's limits", ...)   // a fake Kick source with creditedChannels 1
it("keeps a payout, a new list and a cleared attempt when an older tick commits last", ...)
// coreBoundary.test.ts
it("names no platform in the streak lane, rules and ledger", ...)       // no "twitch" or "kick" string literal in the three files
it("writes streak state only from the lane", ...)                       // no other background or scheduler file assigns watchStreaks or watchStreakLists
// channelPoints.test.ts
it("follows the points topic while any streak is kept", ...)
it("ends the attempt on a WATCH_STREAK push without requesting a tick", ...)
// twitchWatchStreaks.test.ts
it("sends a minute-watched with player site, and rejects a status other than 204", ...)
it("returns only live channels with a channel id and broadcast id", ...)
```

- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement the adapter methods** with `buildSpadeInput` and `batchStreamInfoChecks` in probe mode. The lane, not the adapter, turns a live channel with no streak into an entry with `count: 0` and `due: true`.
- [ ] **Step 4: Implement the lane.** One run:
  1. For each platform whose adapter has a `watchStreaks` source: load settings and state. Skip it if paused, with nothing reserved.
  2. Read the list if it is due and commit it with `settleWatchStreaks`.
  3. Work out capacity: `limits.creditedChannels`, less one for a playing tab and one for the user's own watching.
  4. Reserve the first channels of `dueWatchStreaks` that fit. Skip sending for one the heartbeat already claimed (`covered`), but record its minute.
  5. For the others: claim a slot, commit `recordWatchEvent`, then send.

  `ensureWatchStreakJob` holds the ledger, and the first run seeds it from stored `lastSentAt`, paused or not. `run --once` never ensures the job, so nothing is held there. Emit the existing `watch_streak_ended` activity for each ended attempt, once its commit is accepted.
- [ ] **Step 5: Run** again with the whole `tests/backgroundController` folder. Expected: PASS.
- [ ] **Step 6: Commit** `feat(twitch): keep watch streaks in the background`.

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
- [ ] **Step 3: Implement.** The setting is a `Segmented` at the top of the tab, then the rows, then the history card. Each row reuses `WatchStreakToggle`. Flames save through `setWatchStreakKept`. The popup offers the tab when `watchStreakChoiceFor(settings, platform)` is defined, replacing its `platform === "twitch"` check.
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
