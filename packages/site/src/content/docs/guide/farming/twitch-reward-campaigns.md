---
title: Twitch reward campaigns
description: Reward campaigns, such as badge events and game codes, and how to pick the lane you are earning.
sidebar:
  order: 4
support:
  extension: "yes"
  cli: "yes"
  note: In the CLI, pick lanes and see your codes from its app.
---

Besides game drops, Twitch runs reward campaigns, which its drops page lists under *Open Reward Campaigns*. Some are sitewide, such as badge events: watching any channel in the campaign's categories counts. Others belong to one game, such as a game's code rewards: only that game's channels taking part in the campaign count, so Lurkloot watches one Twitch confirms is taking part. A campaign can also count on one streamer's channel only. Its card then names the channel, and Lurkloot farms it when that streamer is live. Lurkloot puts them all in the same [Queue](/guide/popup/queue) as drops and farms them the same way. Campaigns that need a subscription are left out.

## Code rewards

Some game reward campaigns give you a code to redeem on the game's own site. Lurkloot farms the watch time and, with **Reward earned** notifications on, tells you when the code is ready. Redeeming it on the game's site is up to you.

Open **Completed** → **Loot** to find a code on the reward that earned it. You can also find codes under **Reward codes** above **Finished** and **Expired**, even after the campaign leaves your list. A new one usually appears within a few hours of Twitch having it ready.

- **Show code** asks Twitch for the code and shows it. **Copy code** then copies it.
- **Redeem** opens the page where you redeem it, when Twitch gives one.
- **Mark as redeemed** hides the code from **Reward codes**. It stays dimmed on the reward in **Loot**, where you can undo the mark. To bring it back, press **Show redeemed** and then **Mark as not redeemed**. This is only a note for you: Lurkloot cannot tell whether a code was used.

With **Reward earned** on, you also get one reminder about a day before a code you have not marked expires. If Lurkloot only finds the code later than that, the reminder comes sooner. A code Twitch gives no expiry date for gets no reminder.

Anyone who has a code can redeem it, so Lurkloot does not save it. It asks Twitch each time you press **Show code**, and the code is never in a notification, in Activity or in an exported log.

Codes and your marks belong to the Twitch account they were earned with. If you sign in to another Twitch account, Lurkloot starts over with that account's codes and forgets the marks of the first.

If a code is missing, Twitch may not show it to Lurkloot. When it shows none at all and you have finished a code reward, **Completed** says so. Find your codes under *Rewards* at the bottom of your Twitch Drops Inventory instead, marked as a code. Farming goes on as usual.

## Rewards that repeat

Some of these campaigns pay out once per day, or once per period. Lurkloot claims today's reward, then waits until the next one opens before farming the campaign again.

## Lanes

Some badge campaigns have more than one *lane*: several badges you can evolve, of which you earn one at a time. Twitch only gives you progress on the lane you have equipped.

When a campaign needs a choice, it shows under **Action required** with a picker, **Pick a lane to earn**. Choose one, and Lurkloot equips it on Twitch and farms it. The lane you are on is marked **Equipped**. Your pick shows as equipped straight away. If Twitch refuses it, the picker goes back to the lane you had and says **Couldn't equip that lane.**

A lane only evolves a badge you already own. If you do not have that badge, watching earns nothing on that lane, so the picker only offers lanes where Twitch reports progress for you.

## In the CLI

The [CLI's app](/guide/headless/app) and the desktop app list your codes the same way. Whether Twitch shows them can depend on [how you signed in](/guide/headless/sign-in). The reminder can go to [Discord, ntfy, Telegram or an address of your own](/guide/settings/notifications), and follows the same setting as the other reward alerts:

```jsonc title="config.json"
{
  "settings": {
    "notifyRewardEarned": true
  }
}
```

## Things to know

- A campaign that counts on certain channels waits in the Queue until one of them is live. Lurkloot farms your other campaigns in the meantime.
- A campaign whose progress Twitch never reports is left alone. Lurkloot cannot tell when it is finished, so it does not risk watching it forever.
- These campaigns follow your [Games](/guide/choosing/games) settings like any other. One is only blocked if every category it counts in is blocked.
