---
title: Twitch channel points
description: Earn channel points and claim bonus chests on every Twitch channel Lurkloot watches.
sidebar:
  order: 3
support:
  extension: "yes"
  cli: "yes"
  note: In the CLI, instant claiming and joining raids depend on Twitch accepting its live connection. Without it, bonuses are checked once a minute.
---

Every Twitch channel Lurkloot watches earns you that channel's channel points, whether it is watching for a drop, a Watchlist channel or a Twitch extension reward. On top of the points for watching, Lurkloot claims the bonus chest whenever one appears.

## Settings

These are in Settings under the Twitch section:

| Setting | Default | What it does |
| --- | --- | --- |
| **Auto-claim channel points** | On | Claims the bonus chest on the channel being watched. |
| **Claim channel points from live events** | On | Claims the bonus as soon as Twitch offers it. Turn this off and Lurkloot checks once a minute instead. |
| **Join raids** | Off | Joins the raid when the channel being watched raids another one. See [Raids](#raids). |
| **Earn points on a second channel** | Off | Also watches a live Watchlist channel for its points. See [Points on a second channel](/guide/farming/watchlist#points-on-a-second-channel). |

## Raids

A raid is when a streamer sends their viewers on to another channel. With **Join raids** on, Lurkloot joins each raid of the channel it is watching, once.

- Lurkloot stays on the channel it was watching and does not move to the raided one because of the raid, since that channel may not count for your drop. When the first channel goes offline, Lurkloot picks what to watch next as it always does.
- Twitch decides whether joining a raid gives you bonus points. It may want you to be watching the raided channel, so do not count on them. If they arrive, **Activity** shows them under *Raid*.
- Only the channel Lurkloot is watching counts. Channels it visits just to keep a watch streak do not, and nothing is joined during the daily pause or while you are watching Twitch yourself and Lurkloot is paused for it.
- Raids are announced on Twitch's live connection. A raid is missed while that connection is down, or when Twitch turns the request down. Lurkloot does not try again and never opens a tab for it.

## Seeing what you earned

**Activity** shows your farming sessions with the points each one earned, split by reason: *Watching*, *Bonus*, *Streak* (from [watch streaks](/guide/farming/watch-streaks)) and *Raid*.

Your [Watchlist](/guide/farming/watchlist#your-channel-points-balance) shows how many points you have on each of its channels.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": {
      "autoClaimChannelPoints": true,
      "channelPointsPushClaim": true,
      "joinRaids": true,
      "watchlistSecondChannel": true
    }
  }
}
```

`channelPointsPushClaim` is **Claim channel points from live events**, `joinRaids` is **Join raids**, and `watchlistSecondChannel` is **Earn points on a second channel**. The last two are off unless you turn them on.

## Things to know

- Points are earned only on channels Lurkloot is actually watching. To earn on your favourite channels when there are no drops, add them to your [Watchlist](/guide/farming/watchlist). To earn on one of them while a drop is being farmed, turn on **Earn points on a second channel** too.
- Twitch counts two channels at a time. While Lurkloot keeps two [watch streaks](/guide/farming/watch-streaks) on other channels, the channel it is watching may earn no points for a few minutes.
- This page is about Twitch. Kick channels can have channel points of their own. Your Watchlist shows how many you have there, but Lurkloot does not manage them, and Kick has no bonus chest to claim.
