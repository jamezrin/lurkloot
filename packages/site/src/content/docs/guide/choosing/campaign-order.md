---
title: Campaign order
description: Pin campaigns, star games and pick a rule for the rest, so Lurkloot farms what you care about first.
sidebar:
  order: 1
support:
  extension: "yes"
  cli: "yes"
---

Lurkloot farms one campaign per platform at a time: the highest one in the [Queue](/guide/popup/queue) that has a live channel. The order has three layers.

To choose which campaigns are farmed at all, see [Farm only the campaigns you pick](#farm-only-the-campaigns-you-pick).

## 1. Pinned campaigns

Drag a campaign card to a new place, or type a rank, and it is pinned there. Pinned campaigns always come first, in your order. **Unpin all** clears them.

Pins stay put when a campaign is briefly missing. If Twitch or Kick stops listing it for a while, it comes back in the same place.

## 2. Favourite games

Star a game in **Games**, and its campaigns come right after the pinned ones. Favourites are ordered among themselves the same way as pins: drag them, or type a number.

Stars are long-lived: next season's campaign for a game you starred is already near the top when it starts.

## 3. Then by

Everything else follows the rule you pick on the **Then by** divider in the Queue, or under **Campaign priority** in Settings.

One exception: if [campaigns without a linked account](/guide/choosing/linked-accounts) are set to **Farm last**, those come after every linked campaign, even one that ends later. The rule below still orders campaigns within each of the two groups.

- **Ending soonest** (default): campaigns that end first are farmed first, so fewer run out before you finish them.
- **Low availability first**: campaigns with the fewest channels to watch go first, while you can still find one. Campaigns with as many channels as each other go by end date, and the card says *Ends sooner than those below*.

## Reward type order

To farm some reward types before others, turn on **Order by reward type** under [Rewards to farm](/guide/choosing/rewards-to-farm#reward-type-order) and put the types in the order you want. Campaigns then go first by the best type they offer, and the Then by rule orders campaigns with the same type. When a campaign's type is what put it above the ones below it, and not a [reward earned once a day](#rewards-earned-once-a-day), its **Why this rank** says *Reward type prioritised*, and an arrow marks that type under **Reward types**.

Say you put badges first. A badge drop in a new event category you never starred is farmed before in-game loot that ends sooner. Once its badge is claimed, that campaign goes back to its usual place.

Only rewards you can earn right now count. A badge that needs a subscription or has not started yet does not move its campaign up, and neither does one that cannot be finished in time while **Skip rewards that cannot be completed** is on.

The reward type order never moves a campaign above your pinned ones. Among favourite games, your game order still comes first: the reward type order only decides between campaigns of the same game.

## Rewards earned once a day

Some Twitch campaigns give a reward once a day, such as a badge for an hour of watching on each of six days. A day you miss is gone for good, so while today's reward can still be earned, that campaign goes ahead of the others in its layer, whatever its end date. Its **Why this rank** then says *Today's reward can still be earned*. Once today's reward is in, it goes back to its usual place until the next day opens. This never moves a campaign above your pinned ones, and it only applies to rewards you farm under [Rewards to farm](/guide/choosing/rewards-to-farm).

A campaign about to end can still lose out this way. To give it the time it needs, turn on **Put campaigns about to end before daily rewards** under Twitch's [Rewards to farm](/guide/choosing/rewards-to-farm). It is off by default. When it is on, Lurkloot adds up the watching today's rewards still need in that layer. If a campaign could finish a reward now but not after that wait, it goes ahead of them, and its **Why this rank** says *Waiting for today's daily rewards would leave too little time*. The daily rewards follow while their day is open. When there is time for both, today's rewards still go first.

A reward that waits on another one, such as a badge that unlocks after a short in-game item, counts with the time for both, even when you don't farm that type of reward: Lurkloot farms the first one to reach the second. The check uses the safety margin of **Skip rewards that cannot be completed**.

## Farm only the campaigns you pick

Lurkloot normally farms every campaign it finds, except the ones you exclude. To choose them yourself, set **Campaigns to farm** to **Only ones I pick**, at the top of the [Rewards to farm](/guide/choosing/rewards-to-farm) menu or in Settings. Twitch and Kick each have their own choice.

Nothing is farmed until you press **Farm** on its card. Campaigns you have not chosen wait under **Not picked** in the Queue. Press the button again to stop farming one.

- Switching it on picks the campaigns you pinned and the ones you have started, so work under way carries on.
- Picking a campaign does not change its place in the order. Pin it to farm it first.
- An excluded campaign is never farmed. Pressing **Farm** on it includes it again, and excluding a campaign takes back your pick.
- Your other choices still apply. A picked campaign can still be skipped, for example because its game is blocked.
- A pick is for that campaign only. To farm every new campaign of a game, set Games to **Only selected** instead. See [Games and categories](/guide/choosing/games).
- Watching a channel can still move forward a campaign you did not pick, if the channel counts for both.

Set it back to **All campaigns** to farm everything again. Lurkloot remembers your picks and exclusions.

## When the order changes mid-campaign

Lurkloot does not drop progress lightly. If it is part-way through a reward and a campaign further up becomes watchable:

- A **pinned** campaign above takes over straight away.
- A favourite or a campaign under Then by waits until the current reward is earned.

## In the CLI

The CLI's app (`lurkloot serve`) has the same Queue: drag campaigns, star games and pick **Then by** there. In [`config.json`](/guide/headless/config), each account has its own rule:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": { "priorityMode": "lowest_availability" },
    "kick": { "priorityMode": "ending_soonest" }
  }
}
```

It is `"ending_soonest"` (Ending soonest) or `"lowest_availability"` (Low availability first). A Twitch account also takes `"endingBeforeDailyRewards": true` to put campaigns about to end before daily rewards. The reward type order is part of each account's `rewardFilter`: see [Rewards to farm](/guide/choosing/rewards-to-farm#in-the-cli).

Pins are saved per account in `campaignPins`, and excluded campaigns in `excludedCampaignIds`, as lists of campaign IDs. Twitch and Kick do not show those IDs, so pin and exclude from the app rather than by hand. Favourite games are in `favouriteCategories`: see [Games and categories](/guide/choosing/games#in-the-cli).

To farm only the campaigns you pick, set `campaignMode`:

```jsonc title="config.json"
{
  "accounts": {
    "twitch": { "campaignMode": "picked" }
  }
}
```

It is `"all"` (All campaigns, the default) or `"picked"` (Only ones I pick). Your picks are saved in `pickedCampaignIds`, also as campaign IDs, so pick from the app. Changing the mode in the file picks nothing for you: only switching it in the app picks your pinned and started campaigns.

## What the order cannot do

The order only decides *which first*. It never makes a campaign farmable. A campaign that is excluded, not picked, blocked, outside your [Rewards to farm](/guide/choosing/rewards-to-farm) or waiting for a subscription stays in **Not picked**, **Skipped** or **Action required**, wherever you pin it.
