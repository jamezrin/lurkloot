---
title: Twitch watch streaks
description: Keep your Twitch watch streaks going in the background, while your drops keep farming.
sidebar:
  order: 7
support:
  extension: "yes"
  cli: "partial"
  note: The CLI runs the same thing, but keeping a streak has not been confirmed on Twitch for every CLI sign-in.
---

Twitch rewards you for watching a channel's streams regularly, with a watch streak and bonus channel points. Lurkloot can keep those streaks going for you in the background. It does not stop your drops, and it opens no extra tab.

## Choosing the streaks

Open **Watchlist** on Twitch and switch to the **Streaks** tab. It lists the streaks you already have on Twitch, with Twitch's own count, plus the channels in your [Watchlist](/guide/farming/watchlist). Press the flame beside a channel to keep its streak, and press it again to stop.

**Keep streaks on** decides which flames start out on:

| Choice | Streaks Lurkloot keeps |
| --- | --- |
| **Channels I pick** | Only the ones whose flame you turn on. This is the default. |
| **Watchlist channels** | Every channel in your Watchlist. |
| **All channels** | Every streak you have on Twitch, and every channel in your Watchlist. |

A flame you press yourself stays as you set it, whatever you choose here. The same setting is in Settings, under the Twitch section.

To start a streak on a channel where you have none, add the channel to your Watchlist and turn on its flame. The flame is also next to each channel on the **Channels** tab. In a wide window, such as a browser tab opened with **Open in tab**, both sit side by side.

## How it works

- When a channel you keep goes live and Twitch has not counted the stream yet, Lurkloot watches it in the background until Twitch counts it. That usually takes about five minutes.
- Twitch counts at most two channels at a time. With more than two waiting, the longest streaks go first. A stream Lurkloot plays in a tab takes one of the two places, and so does one you watch yourself.
- If Twitch does not count a stream after 15 minutes, Lurkloot waits half an hour and tries again, up to three times. A new stream starts over.
- While two other streaks are being kept, the channel Lurkloot is farming may earn no channel points for watching. Its drop keeps going.

## What the labels mean

| Label | Meaning |
| --- | --- |
| **Keeping now** | Lurkloot is watching the stream for its streak. |
| **Due** | The channel is live and Twitch has not counted this stream yet. |
| **Counted** | Twitch counted the latest stream. |
| **Offline** | Nothing to do until the channel goes live. |
| **Not confirmed** | Lurkloot used all its tries and Twitch did not count the stream. |

## Streak history

Below the list, the **Watch streaks** card shows what Lurkloot did:

- A calendar of the last 12 weeks. Each square is a day, and the brighter it is, the more streaks Twitch counted that day while Lurkloot was keeping them. Today has an outline.
- Three numbers beside it: how many were counted in those 12 weeks, how many days in a row ending today had at least one, and the longest such run.
- A row for each channel from the last 14 days: orange when the streak was counted, red when it was not. The flame number at the end is how many of its days in a row were counted. Days the channel did not stream do not break it.

Hover a square to see its date. Days older than 12 weeks drop off.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "settings": {
    "platform": {
      "twitch": {
        "watchStreakDefault": "watchlist",
        "watchStreakChannels": ["notinmywatchlist"],
        "watchStreakIgnoredChannels": ["secondchoice"]
      }
    }
  }
}
```

`watchStreakDefault` is **Keep streaks on**: `"picked"`, `"watchlist"` or `"all"`. The other two are the flames you turn on and off yourself.

## Things to know

- Streaks are not kept during the [daily pause](/guide/settings/daily-pause), while farming is paused, or while you watch Twitch yourself with **Pause when watching manually** on.
- If Twitch's list cannot be read, the tab says so and streaks wait until it can.
- Your streak on Twitch and the numbers in the history can differ. Twitch counts every stream you watched anywhere; the history counts only what Lurkloot kept.
- Kick has its own daily streak, kept by claiming its daily reward, which any Kick watching counts toward. See [Kick daily challenges and level](/guide/farming/kick-challenges).
