---
title: Channels and chat
description: Prefer channels you know or streams in your languages, move a drop to another channel, block channels, and choose whether to appear in chat.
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

Turn it off to go by viewer count, or by your [preferred stream languages](#preferred-stream-languages) first if you set any.

## Preferred stream languages

The busiest channel for a drop is often in English. If you would rather support streamers in your own language, choose up to three languages under **Preferred stream languages**, best first. Lurkloot then picks a channel in this order:

1. A channel from your Watchlist, then one you follow, while **Prefer followed and Watchlist channels** is on.
2. A channel that streams in your first language, then your second, then your third.
3. The channel with the most viewers.

It is only a preference. When no channel in your languages is live for the drop, Lurkloot picks as if the list were empty. A drop limited to certain channels stays on those channels, and your languages only decide between them.

This also applies while a drop is being farmed, and the same exception as above holds. If a channel in a language higher on your list goes live for the drop, Lurkloot moves to it and the drop keeps its progress. With **Prefer followed and Watchlist channels** on, it does not leave a channel you know for one you don't. It can take about ten minutes to notice a channel that is not among the biggest ones.

Sometimes the channels in your languages do not count for a drop. When the drop has stopped on two of them, and has made no progress on another channel in the same language since, Lurkloot ignores your languages for the rest of that reward, so the drop is not held up. They count again from the next reward.

To change the order, pick a language that is already in another place, and the two trade places. To remove one, choose **None**.

The language is the one the streamer set for their channel, so it can be wrong. Some languages in the list exist only on Kick, such as Hebrew and Persian, or only on Twitch, such as American Sign Language. A language the platform does not have changes nothing there.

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
- Some Kick channels have an underscore in their name and a hyphen in their link. You can block them by either one.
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
      "preferredStreamLanguages": ["fr", "es"],
      "excludedChannels": ["somechannel"],
      "strictCampaignAvailability": false,
      "alwaysEnterChat": false
    },
    "kick": {
      "preferKnownChannels": true,
      "preferredStreamLanguages": ["fr"],
      "excludedChannels": ["otherchannel"]
    }
  }
}
```

Each account has its own values. `strictCampaignAvailability` is only for Twitch. Channel names are written without `@`. Languages are codes such as `en`, `fr` or `pt`, best first. A code Lurkloot does not know is an error that lists the ones it accepts.
