---
title: Alienware Arena
description: Earn Alienware Arena points (ARP) for watching its Twitch streamers, up to the daily cap.
sidebar:
  order: 11
support:
  extension: "yes"
  cli: "yes"
  note: Not yet tested over a full day with a real account.
---

Alienware Arena pays Arena points (ARP) to viewers who watch its approved Twitch streamers while they are live, up to a daily cap. Its streamers run a Twitch extension called the Arena Rewards Tracker. Lurkloot can earn those points for you, without opening the stream.

## Before you start

You set these up once, on Alienware Arena and on Twitch:

1. In your Alienware Arena account settings, link your Twitch account.
2. Open any Arena streamer's page on Twitch while they are live. In the streamer's About section, find the Arena Rewards Tracker panel and grant it permission.

Until both are done, the popup says *Link your extension account*. **Account setup** opens Arena's own setup steps.

## Turning it on

1. Open the Twitch platform in the popup, then **Settings**, and find **Twitch extensions**.
2. Switch on **Alienware Arena**. Your browser asks for permission to reach Alienware Arena's site. Allow it.

It is off until you turn it on. Once it is on, **Alienware Arena** is listed under **Extensions** in the sidebar.

## What it does

- Finds a live Arena streamer whose channel has the tracker, and watches it in the background.
- Shows today's points toward the cap, for example *Today: 3.2/15 ARP*.
- Once the cap is reached (*Daily cap reached*), it stops watching for Arena until the next day, and lets other sources take over.

It finds streamers from Arena's list of who is live and from Arena's Twitch teams. A streamer only counts once Twitch confirms they are live with the tracker installed.

## In the CLI

The CLI's app (`lurkloot serve`) has the same switch. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": {
      "twitchExtensions": {
        "alienware": {
          "enabled": true
        }
      }
    }
  }
}
```

The CLI does not need to ask for permission first. Link your accounts in a browser as above.

## Things to know

- **Rates differ by streamer.** Arena pays some of its streamers' viewers twice as fast as others. Lurkloot tries Arena's own teams first, where the faster ones usually are.
- **Order against drops.** By default, drops come first, then the Twitch extensions, then your Watchlist. Change it in [Watch-source priority](/guide/choosing/watch-source-priority).
- **No tab fallback.** Alienware Arena is always watched in the background. If a channel stops working, Lurkloot rests it for a few minutes and tries another channel or another source.
- **When Arena is down.** If none of the live channels work, the popup says *Temporarily unavailable*. Lurkloot lets your other sources take over and tries Arena again every 5 to 10 minutes.
- Blocked channels and pausing while you watch apply here too.
