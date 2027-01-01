---
title: Send alerts to Discord, ntfy, Telegram or a webhook
description: Have the desktop app or the CLI send reward, no-drops and problem alerts to Discord, ntfy, Telegram or an address of your own.
sidebar:
  label: Alerts to other apps
  order: 6
support:
  extension: "no"
  cli: "yes"
  note: Only the desktop app and the CLI send alerts to other apps. The browser extension shows desktop notifications instead.
---

The [desktop app and the CLI](/guide/getting-started/ways-to-run) have no desktop notifications, but they can send their alerts to other places: a [Discord channel](#discord), an [ntfy topic](#ntfy), a [Telegram chat](#telegram), or [an address of your own](#json-webhook). All of them are off until you set them up, and you can use several at once.

They send the same alerts the **Notifications** settings turn on:

| Alert | When |
| --- | --- |
| **Reward earned** | A drop reward is ready, or has been claimed for you, including one you claimed from the app and a Kick daily challenge reward. Also once when a [reward code](/guide/farming/twitch-reward-campaigns#code-rewards) you have not marked as redeemed is about to expire, if Twitch gives its expiry date. |
| **No drops left** | Every active campaign on a platform is used up. When you farm [only the campaigns you pick](/guide/choosing/campaign-order#farm-only-the-campaigns-you-pick), only those count. |
| **Notify when a points goal is reached** | A [Watchlist balance reaches its goal](/guide/farming/watchlist#set-a-channel-points-goal), on Twitch or Kick. |
| **Problems** | An account needs to sign in again, or farming on a platform keeps failing. |

Each alert names the platform and, when known, the username of the account it is about. For a reward, Discord, ntfy and Telegram also show the game and when the campaign ends, when they are known. Discord adds the reward's picture, or the game's box art when the reward has none. So does ntfy, but only its Android app shows it, and only when it is a JPEG or PNG. An alert about a reward code shows the game and when the code expires, never the code itself. Turning an alert off under **Notifications** stops it everywhere.

## Only your favourite games

To hear only about the games you care about, turn on **Only favourite games** under **Reward earned**. Reward alerts, reward code reminders included, are then limited to [games you starred](/guide/choosing/games#star-a-game) and have not blocked. Pinning a campaign does not count as starring its game. Kick daily challenge rewards belong to no game, so they send no alert while it is on. If you have not starred any game, you get no reward alerts at all. The other alerts are sent as before.

## When something needs you

Problem alerts are useful where nobody has the app open, such as a server:

- *Sign-in needed*: Twitch or Kick has refused the account's sign-in for about ten minutes. Sign in to that account again under **Accounts** in the app, or [from the command line](/guide/headless/sign-in). A network failure or an outage does not raise it, and neither does signing an account out yourself.
- *Farming stopped working*: Lurkloot kept failing on that platform for a long time. Open the app, or read the log, to see what went wrong.

Each problem is sent once, even if Lurkloot restarts. If a service could not take it, Lurkloot tries that service again while the problem lasts: after a minute at first, then less and less often, down to about once an hour. *Sign-in needed* also waits until Twitch or Kick has refused the sign-in once more, so it can take longer while they cannot be reached. Turning off **Problems** drops an alert that is still waiting. If the account is signed out and farming fails too, only *Sign-in needed* is sent.

## Set one up in the app

In the [desktop app](/guide/desktop/using) or the CLI's [web app](/guide/headless/app), find **Notifications** in Settings and fill in the fields of the service you want. A field is saved once its value is valid. To turn a service off, clear its address (for ntfy, that is **Topic URL**), or either field of the Telegram bot. Clearing only ntfy's access token leaves ntfy on.

The app never shows a saved address or token again, even one from `config.json`: the field stays masked, and you can paste a new value over it. The Telegram chat ID is the exception, because it opens nothing without the bot's token.

**Send test** sends a test message with the saved setup and says what to check if it does not get through. If a service answers that the setup no longer works, such as a deleted Discord webhook or a revoked token, Lurkloot stops using it until you change it or a test succeeds.

## Discord

In Discord, you need permission to manage the channel's webhooks:

1. Open the channel's settings, then *Integrations* › *Webhooks*.
2. Create a webhook, give it a name and picture if you like, and copy its URL. It starts with `https://discord.com/api/webhooks/`.
3. Paste the URL into **Discord webhook**.

Anyone who has the URL can post to that channel, so treat it like a password. If it leaks, delete the webhook in Discord and create a new one.

## ntfy

[ntfy](https://ntfy.sh) sends notifications to your phone or computer. Use the public server, ntfy.sh, or one of your own.

1. Pick a topic name and subscribe to it in the ntfy app.
2. Paste the topic's URL into **Topic URL**, for example `https://ntfy.sh/my-topic`.
3. If the topic is protected, create an access token in your ntfy account and paste it into **Access token (only if the topic needs one)**.

On ntfy.sh, anyone who knows the name of an open topic can read it and post to it. Your alerts can hold your Twitch or Kick username, so pick a long name nobody would guess, or protect the topic.

An access token only goes to the server you saved it for. When you change the topic's URL to another server, Lurkloot removes the saved token and says so. Enter the new server's token if it needs one. Changing only the topic's name keeps the token. A token sent to an `http://` address can be read by others on that network, so use `https://` when your server has it.

## Telegram

1. In Telegram, write to [@BotFather](https://t.me/BotFather), send `/newbot` and follow the steps. Copy the token it gives you into **Bot token**.
2. Send your new bot any message, or add it to the group that should get the alerts. A bot cannot write to you first.
3. Find the ID of that chat: open `https://api.telegram.org/bot<token>/getUpdates` in your browser, with your bot's token in place of `<token>`, and look for `"chat":{"id":`. The ID of a group starts with a minus sign.
4. Enter it into **Chat ID**. For a public channel where the bot is an administrator, its `@name` works too.

Anyone who has the token can control the bot, so treat it like a password. If it leaks, ask @BotFather for a new one with `/revoke`.

## JSON webhook

**JSON webhook** sends each alert as JSON to any `http://` or `https://` address, for your own automation: Home Assistant, n8n, Node-RED or a script. Paste the address with everything it needs in it, such as a key at the end.

Each alert is one `POST` request with a body like this:

```json
{
  "version": 1,
  "type": "reward_claimed",
  "platform": "twitch",
  "account": "nightowl",
  "title": "Reward claimed",
  "text": "Golden Hat from Winter Campaign"
}
```

| Field | What it holds |
| --- | --- |
| `version` | `1`. It only changes if a field is renamed or removed, or comes to mean something else. New fields can appear without a new version. |
| `type` | What happened: `reward_earned` (a reward is ready), `reward_claimed`, `challenge_reward` (a Kick daily challenge), `code_expiring` (a reward code is about to expire), `no_drops_left`, `channel_point_goal_reached`, `sign_in_needed` (an account needs to sign in again), `farming_stopped` (farming on a platform keeps failing), or `test` from **Send test**. Later versions of Lurkloot can add more, so ignore the ones you do not know. |
| `platform` | `twitch` or `kick`. Left out of a test. |
| `account` | The account's username. Left out when Lurkloot does not know it. |
| `title` and `text` | The alert in words. Show them, but do not compare them: the wording can change. |

Any answer from 200 to 299 counts as received. If the answer never arrives, Lurkloot sends the alert once more, so the same one can reach you twice.

## Using your own server

The address can be on your own network, such as `http://192.168.1.20:8123/…`. It has to work from where Lurkloot runs. In Docker, `localhost` is the container itself, so use the address of the machine or the name of the other container.

Enter the final address. Lurkloot does not follow redirects, so that an alert or a token never ends up on another server. If your server sends `http://` on to `https://`, enter the `https://` one.

With `http://`, anyone on the way can read the alerts and the token. Use it only inside a network you trust.

## In the CLI

The settings are under `notifications` in [`config.json`](/guide/headless/config), and the alerts are `notifyRewardEarned`, `notifyNoDropsLeft`, `notifyChannelPointGoals` and `notifyProblems`. `notifyRewardEarnedFavouritesOnly` limits the first to each account's [`favouriteCategories`](/guide/choosing/games#in-the-cli). Fill in only the services you use:

```jsonc title="config.json"
{
  "settings": {
    "notifyRewardEarned": true,
    "notifyRewardEarnedFavouritesOnly": false,
    "notifyNoDropsLeft": true,
    "notifyChannelPointGoals": true,
    "notifyProblems": true,
    "notifications": {
      "discord": {
        "webhookUrl": "https://discord.com/api/webhooks/123456789012345678/your-webhook-token"
      },
      "ntfy": {
        "topicUrl": "https://ntfy.sh/my-topic",
        // Only for a protected topic.
        "accessToken": "tk_0123456789abcdefghijklmnopqrs"
      },
      "telegram": {
        "botToken": "123456789:your-bot-token-from-botfather-goes-here",
        "chatId": "123456789"
      },
      "webhook": {
        "url": "https://example.com/lurkloot?key=your-key"
      }
    }
  }
}
```

The CLI refuses to start with a value that cannot be right, and says what is wrong without printing it.

To keep these values out of `config.json`, set environment variables instead, for example in [Docker's `.env` file](/guide/headless/docker#alerts):

| Variable | Setting |
| --- | --- |
| `LURKLOOT_DISCORD_WEBHOOK_URL` | `discord.webhookUrl` |
| `LURKLOOT_NTFY_TOPIC_URL` | `ntfy.topicUrl` |
| `LURKLOOT_NTFY_ACCESS_TOKEN` | `ntfy.accessToken` |
| `LURKLOOT_TELEGRAM_BOT_TOKEN` | `telegram.botToken` |
| `LURKLOOT_TELEGRAM_CHAT_ID` | `telegram.chatId` |
| `LURKLOOT_WEBHOOK_URL` | `webhook.url` |

A variable takes precedence over `config.json` and is never written to it. While it is set, the app shows the field as read-only, and **Send test** still works. The ntfy access token has to come from the same place as the topic's URL: if you set `LURKLOOT_NTFY_TOPIC_URL`, a token in `config.json` is not used.

## What stays private

- **Export settings** and `lurkloot config export` leave these settings out, and importing settings keeps the ones you have.
- `lurkloot validate-config` masks the addresses and tokens, and diagnostic reports leave them out.
- Each one is only sent to the service it belongs to.
- Anyone who can read the channel, topic or chat can see the usernames in alerts. Sign-in credentials and settings stay private.

## When a service limits messages

Each account can send up to 30 messages in 10 minutes to each service. If two accounts earn the same drop, each sends its own alert. Lurkloot skips repeat alerts for the same drop on the same account for 10 minutes. Kick daily challenge alerts are the exception: each claim is its own alert, so two matching ones can be sent within 10 minutes.

If a service asks Lurkloot to slow down for five seconds or less on the first try, it waits and sends the same alert once more, unless that would go over the 30-message limit, in which case the alert is dropped. An alert is tried at most twice: a slow-down answer to the second try is not retried, and pauses sending like a longer wait does. If the service asks for a longer wait, that alert is not sent and sending pauses for at least a minute. If it cannot be reached, sending pauses as well. Reward and no-drops alerts raised during a pause are dropped rather than sent late in a burst. Problem alerts are kept and [tried again](#when-something-needs-you). One service being down does not hold up the others. The CLI's log says when any of this happens.
