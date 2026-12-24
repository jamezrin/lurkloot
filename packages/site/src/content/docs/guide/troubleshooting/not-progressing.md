---
title: A drop is not progressing
description: What to check when the watch time on a drop does not go up.
sidebar:
  order: 1
---

First, give it a few minutes. Twitch and Kick update progress in steps, and the campaign card catches up on the next refresh. Your inventory page on Twitch or Kick shows the platform's own number.

If it still does not move, go through these.

## Is Lurkloot actually watching it?

Look at the status strip. It shows what is being watched right now.

- **Nothing, or a different campaign.** Something higher in the [Queue](/guide/popup/queue) is being farmed, or this campaign is under **Skipped** or **Action required**. Its card says why.
- **Paused.** You are watching a stream yourself, or you closed Lurkloot's tab. See [Background watching](/guide/settings/background-watching#watching-a-stream-yourself).
- **Signed out.** See [Sign-in and access problems](/guide/troubleshooting/sign-in).

## Is the computer awake?

The extension only works while your browser is open and the computer is awake. The desktop app and the CLI need no browser, but their computer has to stay awake too. The desktop app farms while its icon is in the tray: if you chose *Quit*, start it again. A sleeping laptop farms nothing. Progress carries on when it wakes up.

## Does the channel count?

A drop only counts on channels taking part in the campaign. By default, Lurkloot checks every minute and moves on after three checks find the channel offline or streaming another game. It also moves on when the same number of checks in a row show no new progress, because some channels do not count even when they look right. For a while after that, Lurkloot prefers other channels for that reward. It still goes back to the channel if it is the only one that qualifies. See [Prefer followed and Watchlist channels](/guide/choosing/channels#prefer-followed-and-watchlist-channels). You don't have to wait for the three checks: press [**Switch channel**](/guide/choosing/channels#switch-to-another-channel) in the status strip to move the drop yourself.

If you think a channel should count and it does not, try turning on **Strict campaign availability** (Twitch), which uses only the channels Twitch lists.

## Does the campaign count at all?

Sometimes a campaign counts no watch time on any channel. Lurkloot sets it aside and farms the next one when both of these are true:

- About 20 minutes of watching earned nothing. It takes longer when Twitch or Kick often fails to say how far the drop is, or if you raised the **Scheduler interval**: with a check every 5 minutes, about an hour.
- That was on at least three of its channels, or on all of its live channels if there are fewer than three.

Its card in the Queue says until when, and Activity gets an entry. A problem on Twitch's or Kick's side can cause this too, even for a campaign that normally counts.

- The first wait is 30 minutes. Then Lurkloot tries the campaign again, starting with channels it has not tried yet. Each time that earns nothing, the wait doubles, up to 4 hours. It never gives up on a campaign.
- As soon as the campaign earns a minute, it is back in its usual place.
- If several campaigns were set aside in a row, Lurkloot tries them again early as soon as any campaign earns a minute, because Twitch or Kick was probably the problem. It does this once for each campaign. After that, the campaign waits until the time on its card, unless it earns a minute itself.
- If nothing else can be farmed, Lurkloot keeps trying it instead of waiting, and its card says so.
- To try it again right away, pin it, or drag its pin above another one. If it is already your top pin, unpin it, wait a few seconds and pin it again.

If you see this on a campaign that counts when you watch it yourself, please [report it](/guide/troubleshooting/report-a-problem).

## Is background watching counting?

If background watching stops counting, the extension opens the stream in a muted tab after 5 failed checks. The desktop app and the CLI have no tabs to fall back to, so there it keeps trying without one. If you see a tab open, that is it working. Leave the tab open.

If it never counts, even in a tab, turn off **Tabless low-resource mode** so Lurkloot always uses a tab, and see whether that helps. Mention it in a [bug report](/guide/troubleshooting/report-a-problem).

## Does the reward need something else?

- **A linked game account.** Many campaigns only pay out once your game account is connected. See [Linked game accounts](/guide/choosing/linked-accounts).
- **A subscription.** See [Subscription rewards](/guide/farming/subscription-rewards).
- **An earlier reward first.** Some campaigns unlock rewards in order.

## Kick only

Kick sometimes refuses the extension's background connection. Lurkloot then opens a Kick page in a tab to work through. If Kick refuses your browser entirely, see [Sign-in and access problems](/guide/troubleshooting/sign-in).
