---
title: Rewards to farm
description: Choose which kinds of reward Lurkloot farms, separately for pinned campaigns, favourite games and everything else, and skip single rewards.
sidebar:
  order: 3
support:
  extension: "yes"
  cli: "yes"
---

**Rewards to farm** is the filter menu at the top of the Queue. The same setting is in Settings for each platform. It decides which rewards Lurkloot spends time on. A campaign with nothing that matches moves to **Skipped**.

To choose the campaigns themselves, use the switch at the top of the Queue. See [Farm only the campaigns you pick](/guide/choosing/campaign-order#farm-only-the-campaigns-you-pick).

On a phone, scroll down inside **Rewards to farm** for subscription options (when available), campaigns without a linked account and the reset button.

When you have changed anything from the defaults, the button is highlighted with a dot.

## Reward types

On Twitch, a reward is one of **Badges**, **Emotes** or **In-game items**. Kick only has in-game items. A reward is farmed if any part of it matches.

The types are a grid with one row for each type, badges first, and three columns, one for each group in the Queue:

- **Pinned campaigns**
- **Favourite games**
- **Other campaigns**

Tick the types you want for each group. Click a heading to tick or untick a whole row or column. At least one box always stays ticked.

Some examples:

- **Only in-game items, everywhere:** untick the Badges and Emotes rows.
- **Only farm what I pin:** untick the Favourite games and Other campaigns columns. Campaigns you have not pinned then say *Pin it to farm it*.
- **Badges only from my favourite games:** tick Badges in the Favourite games column only.

If a reward you chose needs another reward first, such as a badge you left unticked, Lurkloot farms that one too. Lurkloot stops working on a campaign once the rewards you chose from it are earned. It still claims anything else from that campaign that becomes ready.

## Reward type order

The grid decides *what* is farmed. To also decide *which first*, turn on **Order by reward type** under the grid. Each row then gets up and down arrows: the higher a type is, the sooner campaigns offering it are farmed.

- **Badges first:** leave the default order, badges, emotes, in-game items. Badge drops are farmed before loot, even in categories you never starred.
- **Loot first:** move In-game items to the top.

Pinned campaigns keep your order, and favourite games keep theirs. See [Campaign order](/guide/choosing/campaign-order#reward-type-order) for how it fits with the rest. Kick only has in-game items, so it has no reward type order.

## Subscription rewards

- **Include** (default): rewards that need a subscription are farmed with the rest.
- **Skip**: they are left out.
- **Only**: only they are farmed.

See [Subscription rewards](/guide/farming/subscription-rewards).

## Skip one reward

To leave out a single reward, open its campaign and press **Skip** on the reward. It then says **Skipped**, and **Undo** in the same place brings it back. Only that reward is skipped, whatever its type. The rest of the campaign is farmed as before, and its watch time and reward count no longer include the skipped one. Rewards of a type you don't farm still count there.

You can skip the reward being farmed: Lurkloot moves on to the next one you want, and the progress you have is kept. Rewards that are earned, or of a type you don't farm, have no **Skip** button.

- **It becomes ready anyway:** watch time often counts for several rewards at once. A skipped reward that gets finished this way is still claimed.
- **Another reward needs it first:** Lurkloot still farms it, and the reward says so.
- **Only skipped rewards are left:** the campaign leaves the Queue. It moves to **Skipped**, where **Undo skips** brings all its rewards back, or to **Completed** if [you list finished campaigns that way](#campaigns-you-are-done-with).

Lurkloot forgets a skip about a month after its campaign ends, once the campaign is no longer listed.

## Campaigns without a linked account

**Include**, **Skip** or **Farm last**. See [Linked game accounts](/guide/choosing/linked-accounts).

## Campaigns you are done with

A campaign moves to **Completed** once every one of its rewards is claimed. If you leave out some of its rewards, such as one that needs a subscription or one you skipped, it never gets there: it stays in **Skipped** while it runs, then under **Expired**.

To list it under **Completed** once you have every reward you chose, turn on **Finish campaigns by Rewards to farm** in Settings, under **Drops**. It only changes where the campaign is listed, not what Lurkloot farms or claims. A campaign with no rewards that match your choices is not listed as finished.

## In the CLI

The CLI's app (`lurkloot serve`) has the same controls. To set it in [`config.json`](/guide/headless/config) instead:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": {
      "rewardFilter": {
        "pinnedKinds": ["item", "badge", "emote"],
        "favouriteKinds": ["item", "badge"],
        "kinds": ["item", "badge"],
        "subscriptions": "include",
        "kindOrder": ["badge", "emote", "item"]
      },
      "unlinkedCampaigns": "last"
    }
  }
}
```

This farms everything from pinned campaigns, and items and badges from favourite games and everything else. Outside your pins, campaigns with a badge to earn go first, then those with only items. Campaigns without a linked account are farmed last.

To list campaigns under **Completed** once you have every reward you chose:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": { "completedByRewardFilter": true },
    "kick": { "completedByRewardFilter": true }
  }
}
```

- The three columns are `pinnedKinds` (Pinned campaigns), `favouriteKinds` (Favourite games) and `kinds` (Other campaigns).
- The types are `"item"`, `"badge"` and `"emote"`. Kick only has `"item"`. An empty list, `[]`, farms nothing from that column.
- `kindOrder` turns on **Order by reward type**, in the order listed. Leave it out to keep it off.
- `subscriptions` is `"include"`, `"skip"` or `"only"`.
- `unlinkedCampaigns` is `"include"`, `"skip"` or `"last"` (Farm last).

Rewards you skip one by one are saved per account in `skippedRewards`:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": {
      "skippedRewards": [
        { "campaignId": "campaign-id", "rewardId": "reward-id", "endsAt": "2027-01-31T18:00:00Z" }
      ]
    }
  }
}
```

Twitch and Kick do not show those IDs, so skip from the app rather than by hand. `endsAt` is when the campaign ends. Lurkloot fills it in and updates it if the campaign is extended.

For Kick, use the same keys under `"kick"` instead of `"twitch"`.

## Starting over

**Reset to all rewards** puts the filter back to its defaults, with **Order by reward type** off.
