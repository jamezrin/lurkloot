---
title: Channels and chat
description: Prefer channels you know, move a drop to another channel, block channels you don't want to support, and choose whether to appear in chat.
sidebar:
  order: 6
support:
  extension: "yes"
  cli: "yes"
  note: The CLI has Switch channel in its app (lurkloot serve). Joining Kick chat from the CLI needs its default connection setting.
---

## Prefer followed and Watchlist channels

When a drop can be earned on several channels, Lurkloot normally picks the one with the most viewers. With **Prefer followed and Watchlist channels** on (the default), it picks a channel from your Watchlist first, then one you follow, then the rest.

This also applies while a drop is being farmed. If a Watchlist channel, or a channel you follow, goes live in the same game while Lurkloot farms that drop on a channel you don't know, Lurkloot moves to your channel. The drop keeps its progress, because progress belongs to your account, not to the channel.

There is one exception. If the drop stopped making progress on one of your channels and Lurkloot moved it elsewhere, that channel waits 30 minutes before it can take the drop back. Each time it fails again on the same reward, the wait doubles, up to 4 hours. Once the drop makes progress on it again, or Lurkloot moves on to the next reward, the wait is cleared. If no other channel is live for the drop, Lurkloot still uses your channel.

Turn it off to always go by viewer count.

## Switch to another channel

If you don't want a drop farmed on the channel Lurkloot picked, press **Switch channel** in the status strip, beside the channel being watched. Lurkloot looks for another live channel that counts for the drop and moves there. The drop keeps its progress and its place in the Queue.

- For the next 30 minutes, Lurkloot picks other channels for that reward before the one you left. If none of them can be watched, or the ones it tried make no progress, it goes back to the one you left. While the channel you are on can still be watched, pressing the button does not take you back there during that time.
- If no other channel is live for the drop, or the others are still waiting, Lurkloot says so and stays where it is. If it could not check every channel, it asks you to try again.
- If Lurkloot had to open too many tabs recently, it asks you to try again later. The desktop app and the CLI open no tabs, so you never see this there.

The button shows only while a drop is being farmed, not for a Watchlist channel, a watch streak or a Twitch extension. It is also hidden when the campaign counts on one channel only.

## Blocked channels

Add a channel to **Blocked channels**, in each platform's settings, and Lurkloot never watches it. That covers drops, Twitch extension rewards, your [Watchlist](/guide/farming/watchlist) and [watch streaks](/guide/farming/watch-streaks). A channel Lurkloot watches gets your viewership, which can count toward what the platform pays its streamer, so a channel you would not support gets none of it.

- If Lurkloot is watching a channel when you block it, it moves to another channel at its next check.
- A blocked channel in your Watchlist stays in the list with a **Blocked** label, and Lurkloot skips it.
- A stream you open yourself still plays. The list only stops Lurkloot from choosing the channel.

## Strict campaign availability (Twitch)

Twitch does not always list a campaign on every channel that counts toward it, so Lurkloot also uses channels that stream the campaign's game. **Strict campaign availability** limits it to the channels Twitch lists. This is off by default, because it can leave drops unfarmed.

## Always enter channel chat

Off by default. Turn on **Always enter channel chat** to join the chat of each channel Lurkloot watches in the background. You then appear in the chat's viewer list, where streamers and moderators can see you. Lurkloot never sends a message.

[NoPixel](/guide/farming/nopixel) joins chat whatever this setting says, because it only counts watch time for viewers in chat.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls, **Switch channel** included. To set the options in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": {
      "preferKnownChannels": true,
      "excludedChannels": ["somechannel"],
      "strictCampaignAvailability": false,
      "alwaysEnterChat": false
    },
    "kick": {
      "preferKnownChannels": true,
      "excludedChannels": ["otherchannel"]
    }
  }
}
```

Each account has its own values. `strictCampaignAvailability` is only for Twitch. Channel names are written without `@`.
