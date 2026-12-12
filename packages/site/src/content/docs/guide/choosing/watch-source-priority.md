---
title: Watch-source priority
description: Decide whether drops, watch streaks, Twitch extension rewards or your Watchlist come first.
sidebar:
  order: 5
support:
  extension: "yes"
  cli: "yes"
---

Lurkloot can watch for several reasons, called *sources*. **Watch-source priority**, in each platform's settings, decides which one wins when more than one has something to watch.

## The sources

| Source | Platform | Default place |
| --- | --- | --- |
| [Watch streaks](/guide/farming/watch-streaks) | Twitch | 1st |
| Drops | Twitch and Kick | 2nd on Twitch, 1st on Kick |
| [NoPixelV](/guide/farming/nopixel) | Twitch | 3rd |
| [Fortnite](/guide/farming/fortnite) (paused) | Twitch | 4th, hidden |
| [Alienware Arena](/guide/farming/alienware-arena) | Twitch | 5th |
| [Watchlist](/guide/farming/watchlist) | Twitch and Kick | Last |

## How it decides

The first source in the list that has something to watch right now is watched. A source that is switched off or has nothing live is skipped.

A higher source takes over as soon as it has something, even in the middle of a drop. For example, with the default order, a streak channel going live interrupts a drop for up to the **Watch streak budget** (15 minutes unless you change it, 5–60 in Advanced settings), then the drop carries on.

## Changing the order

Use the up and down buttons next to each source. **Reset priority** puts back the defaults. The change applies within a minute.

Common changes:

- **Watchlist first.** Move **Watchlist** above **Drops** to watch your own channels whenever one is live, and farm drops only when none is.
- **Drops over streaks.** Move **Watch streaks** below **Drops** so streaks never interrupt a drop. A streak channel is then only watched when no drop is.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "settings": {
    "platform": {
      "twitch": {
        "watchSourcePriority": ["drops", "watch_streaks", "nopixel", "fortnite", "alienware", "watchlist"]
      },
      "kick": {
        "watchSourcePriority": ["watchlist", "drops"]
      }
    }
  }
}
```

The sources are `"watch_streaks"`, `"drops"`, `"nopixel"`, `"fortnite"`, `"alienware"` and `"watchlist"`. Kick only has `"drops"` and `"watchlist"`. List every source the platform has.
