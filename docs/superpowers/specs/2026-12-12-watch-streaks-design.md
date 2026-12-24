# Watch Streaks as their own feature

Issue: [#1272](https://github.com/jamezrin/lurkloot/issues/1272). Evidence:
`docs/spikes/twitch-watch-crediting.md` ("Watch streaks", added by #1280) and Twitch's
[Watch Streaks help page](https://help.twitch.tv/s/article/recover-watch-streaks).

Items marked **(call)** were chosen by the author, not by the maintainer.

## Why

Keeping a Twitch streak takes over the one watch slot today, so Drops stop for up to 15 minutes per
channel, and only Watchlist channels can have one. Live tests showed that a GQL `minute-watched` a
minute keeps a streak with no playback, on two channels at once, in about 4 to 5 minutes. Twitch
also has a list of the viewer's streaks that says which are still due.

## Goals

- Streaks never interrupt Drops or any other watch, and run when nothing is being farmed.
- The user says which channels to keep a streak on, and which not, from one list: the streaks
  Twitch reports plus the Watchlist.
- A Watchlist channel with no streak can have one started.
- The popup shows Twitch's real streak count.

## Not in scope

- Saving a streak with clips, stories or VODs.
- Watch Streak emote crates.
- Kick's daily streak, which is unrelated.

It has failed if a Drop loses progress because of a streak, if an update starts streaks the user did
not ask for, or if a channel Twitch never credits is retried forever.

## What the user sees

### The list

The **Streaks** tab stays beside the Watchlist's **Channels** tab **(call)**. Its rows are Twitch's
streaks plus every Watchlist channel not among them. Each row shows the channel, Twitch's count (or
"no streak yet"), a status and a flame. Flame on: Lurkloot keeps this streak. Flame off: it does not.
The flame on the Channels tab is the same switch.

| Status | When |
|---|---|
| Keeping now | Lurkloot is sending watch events for it |
| Due | Live, and Twitch has not counted this stream yet |
| Counted | Twitch counted the current or latest stream |
| Offline | Nothing to do |
| Not confirmed | All tries were used without Twitch counting it |

Order **(call)**: keeping now, due, then the rest by streak count. The flame does not move a row.

### The setting

**Keep streaks on** decides the flame of every channel the user has not clicked:

| Choice | Flame by default |
|---|---|
| **Channels I pick** (default) | Off |
| **Watchlist channels** | On for Watchlist channels, off for the rest |
| **All channels** | On |

A click always wins over the setting and survives changing it. Removing a channel from the Watchlist
does not clear its click.

### History

The 12-week history card stays. A day counts as kept when Twitch counted the streak, including
streaks of 1, which pay nothing and used to read as "Not confirmed". The note under it that says it
is not Twitch's own count stays true of the calendar only.

## Settings

Under `platform.twitch`, using logins so the CLI's file stays readable:

| Key | Type | Default |
|---|---|---|
| `watchStreakDefault` | `"picked" \| "watchlist" \| "all"` | `"picked"` |
| `watchStreakChannels` | logins turned on by hand | `[]` |
| `watchStreakIgnoredChannels` | logins turned off by hand | `[]` |

A login in both lists is off. A shared helper answers "is this streak kept?" for the engine, popup
and CLI.

One settings migration:

- `watchlistStreakChannels` becomes `watchStreakChannels`, with the default `"picked"`, so nobody's
  kept channels change.
- `watch_streaks` leaves `watchSourcePriority`. The other sources keep their order.
- `watchStreakBudgetMinutes`, `watchStreakRetryCooldownMinutes` and `watchStreakMaxRounds` are
  removed with diagnostics **(call)**. They tuned a watch that could fail to play, and nothing plays
  now.

## How it works

### Owner and platform seam

- `packages/core/src/background/watchStreakLane.ts` owns streaks: the list, which channels run, their
  attempts and the outcome. Pure rules stay in `packages/core/src/core/watchStreaks.ts`.
- The Twitch adapter offers one optional streak source: it reads the list, finds live streams, sends
  one minute-watched, and says how many channels the platform credits at once. The lane names no
  platform. An adapter without the source has no streaks. The source reports facts and
  limits; the lane decides what is due, when to retry and what is confirmed.
- Kick's daily streak does not use this source. It is kept by claiming a reward, not by watching a
  channel, so it stays a separate feature.
- The lane is the only writer of the list and the attempts. The push connection hands it payouts. A
  tick never writes them, so an older tick cannot restore an old copy.
- Its requests never open a tab to renew an integrity token.
- It runs on its own one-minute job, never inside the tick, and holds no lock while a request is out.
  It follows `background/watchlistStatus.ts` for single-flight reads, commits and aborts.
- The scheduler loses the `watch_streaks` source and everything that accrues or plans for it.

### Reading the list

- `batchGetWatchStreaks` is read with `ALL` and `NEEDS_PROGRESS` every 5 minutes, and every minute
  from a channel's fourth event until it is confirmed. The query also asks for the stream's game,
  which the event carries.
- Kept Watchlist channels that are not in `ALL` have no streak. The same read checks whether they
  are live, through the existing anonymous stream batch, to get their channel, broadcast and game.
- The last good list is used for 15 minutes after a failed read. After that, streaks stop and the
  tab says they are unavailable. A failure is a diagnostic only, never an auth status or a platform
  error. There is no second way to decide what is due **(call)**.
- The list belongs to one account. It is dropped when the signed-in account changes.

### What is due

A kept channel is due when it is live and either Twitch lists it under `NEEDS_PROGRESS` or it has no
streak yet. Lurkloot never works this out from broadcast ids. That handles the two cases where a
broadcast is not a stream: channels live for over 24 hours, where each 24 hours counts, and restarts
within 30 minutes, which count once.

Order: the highest count first, then Watchlist channels with no streak in Watchlist order. Twitch's
`expiresAt` is not used: it was empty on every streak we have read.

### The two slots

Twitch credits at most two channels at a time. The lane is the only owner of that limit:

- It starts with two. A tab Lurkloot is playing takes one. The user's own watching takes one when
  **Pause on manual watch** is off.
- Due streaks take what is left. The tabless heartbeat's own minute-watched, which only earns
  passive points, is sent only while a slot is free. The heartbeat asks before each one, and a lane
  that stops running cannot hold its points back for more than 150 seconds. Its
  segment requests, which earn Drop progress, never stop.
- If the channel being watched tablessly is itself a due, kept streak, and its heartbeat sends points
  events, those keep it. It
  uses one slot and the lane sends nothing extra for it.
- A streak that has started keeps its slot until it ends. It loses it only if the number of slots
  drops.

### One attempt

- One event a minute, and never two within 55 seconds, including after a worker restart. A `204`
  proves nothing.
- It succeeds when a `WATCH_STREAK` push names the channel, or when a list read shows a later
  `achievedAt` or a higher `value` than at the start.
- It stops after 15 events without success and rests for 30 minutes. After three such rounds it ends
  as not confirmed. Tries start again when the broadcast changes, when `achievedAt` moves, or 24 hours
  after the first try. So a channel that never credits gets at most 45 events a day per broadcast.
- It ends at once when the stream ends or the flame goes off.
- Attempts are stored with the scheduler state, so a restart neither forgets nor repeats them.

### When streaks do not run

Twitch is turned off or signed out, the daily watch pause applies, farming is paused because the user
closed the watch tab **(call)**, or the user is watching and **Pause on manual watch** is on.

Streaks work in both tabless and tab mode, because they open no tab **(call)**.

## Hosts

The extension and the CLI run the same lane. `lurkloot run --once` does not run it **(call)**. No new
permission is needed: the requests go to `gql.twitch.tv`, as today.

## Check first

Done on 2026-12-12. 1 to 4 passed; for 5, no streak had a date. The results are in the spike doc.

1. The list and the events work from the extension's service worker.
2. A streak counts while the tabless heartbeat farms a Drop, and Drop progress keeps its pace.
3. The list works with each CLI sign-in. One that fails shows streaks as unavailable.
4. A playing tab takes exactly one slot, so one streak beside it still counts.
5. What `expiresAt` holds for a streak at risk. If it is not the deadline, order by count only.

If 1 or 2 fails, stop and revisit this design. If 4 fails, tab mode does not run streaks while a tab
plays.

## Changed while building

- One attempt is stored per account and channel, the latest. Its outcome goes into the day history.
- An attempt stays in place when its stream ends or its flame goes off, and only stops being due. A
  stream that flickers out of the list therefore never gets fresh tries.
- "Not confirmed" is written 10 minutes after the last event, so the last round can still count.
- A streak that counts long after Lurkloot's last event was watched by someone else. The attempt ends
  without an outcome.
- The user's own watching takes a slot whether or not **Pause on manual watch** is on. With it on,
  streaks stop anyway.
- A streak part way through a round goes before a longer one that has not started.
- The minute-watched heartbeats from before the HLS one are the watch itself, so they do not give way.
- Push payouts are optional. Without them the list confirms.

## Delivery

1. **Checks.** Run the list above and add the results to the spike doc.
2. **Read the list.** Adapter method, stored list, and real counts in the Streaks tab. Streaks are
   still kept the old way.
3. **The lane.** Lane, slots, settings and migration, the new flames and setting, and removal of the
   watch source. These ship together, so no release keeps streaks two ways.

Each step updates `docs/architecture.md`. Step 3 also updates the guide (watch streaks, watch-source
priority, Watchlist, settings reference and the CLI example), `docs/watch-source-priority.md`,
`packages/cli/README.md`, and every locale.

## Tests that must exist

- Drop selection and progress are the same with and without due streaks.
- Never more than two channels send events in a minute, across restarts, manual watching and tab mode.
- The heartbeat's points event stops while two streaks run and resumes afterwards.
- A channel that is never credited stops within the limits above, over days of fake time.
- A stream live for 30 hours is kept twice. A restart within 30 minutes is kept once.
- A streak going to 1 with no payout reads as counted.
- An account change never credits or shows the previous account's streaks.
- The migration keeps exactly the channels that were kept before.
- The flame helper covers all three defaults, with clicks in both directions.
