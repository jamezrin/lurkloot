---
title: Kick daily challenges and level
description: Claim Kick's daily challenge rewards and keep track of your viewer level and daily streak.
sidebar:
  order: 8
support:
  extension: "yes"
  cli: "yes"
---

## Daily challenges

Kick sets daily challenges with a watch-time goal. When you meet the goal, there is a reward to claim. Anything Lurkloot watches on Kick counts toward the goal: drops, or your Watchlist.

With **Auto-claim daily challenges** on (the default), Lurkloot claims the reward as soon as the goal is met. If notifications are on, you get *Challenge reward claimed*.

The setting is in Settings, in the Kick section.

## Level and daily streak

On Kick, the status strip shows a small badge with your viewer level, how close you are to the next one, your daily streak and any streak recharges you hold. It refreshes about every 10 minutes. It is hidden when you are signed out, or when the popup is too narrow to fit it.

Kick keeps your streak going on each day you claim its daily reward, which takes some watch time. With **Auto-claim daily challenges** on, Lurkloot claims it for you. The streak's flame stays grey until today's reward is claimed.

Hover over the badge, or click it, to see:

- your exact XP toward the next level;
- your streak's week, with the days you kept, the days a recharge restored, today, and the days still ahead;
- how many minutes you have watched toward today's reward, or that it is already claimed.

If you miss a day, Kick lets you spend a recharge to save the streak. Lurkloot never spends one for you: the card tells you when one can save your streak, and you use it on Kick.

## Keeping it going when there are no drops

Kick watch time only counts while Lurkloot is watching something. Add a few channels to your Kick [Watchlist](/guide/farming/watchlist), so it keeps watching when no drop campaigns are running.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "settings": {
    "platform": {
      "kick": {
        "autoClaimChallenges": true,
        "watchlistChannels": ["kickchannel"]
      }
    }
  }
}
```

