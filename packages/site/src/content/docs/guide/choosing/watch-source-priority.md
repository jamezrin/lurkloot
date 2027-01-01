---
title: Watch-source priority
description: Decide whether drops, Twitch extension rewards or your Watchlist come first.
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
| Drops | Twitch and Kick | 1st |
| [NoPixelV](/guide/farming/nopixel) | Twitch | 2nd |
| [Fortnite](/guide/farming/fortnite) (paused) | Twitch | 3rd, hidden |
| [Alienware Arena](/guide/farming/alienware-arena) | Twitch | 4th |
| [Watchlist](/guide/farming/watchlist) | Twitch and Kick | Last |

## How it decides

The first source in the list that has something to watch right now is watched. A source that is switched off or has nothing live is skipped.

With **Watch channels at their goal last** on, channels that have reached their [points goal](/guide/farming/watchlist#set-a-channel-points-goal) wait until all other sources run out of work. Otherwise, a higher source takes over as soon as it has something, even in the middle of a drop. For example, with **Watchlist** first, a Watchlist channel going live interrupts a drop, and the drop carries on when no Watchlist channel is live.

[Watch streaks](/guide/farming/watch-streaks) are not in this list. Lurkloot keeps them in the background, whatever it is watching.

## Changing the order

Use the up and down buttons next to each source. **Reset priority** puts back the defaults. The change applies within a minute.

Common changes:

- **Watchlist first.** Move **Watchlist** above **Drops** to watch your own channels whenever one is live, and farm drops only when none is.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": {
      "watchSourcePriority": ["drops", "nopixel", "fortnite", "alienware", "watchlist"]
    },
    "kick": {
      "watchSourcePriority": ["watchlist", "drops"]
    }
  }
}
```

The sources are `"drops"`, `"nopixel"`, `"fortnite"`, `"alienware"` and `"watchlist"`. Kick only has `"drops"` and `"watchlist"`. List every source the platform has.
