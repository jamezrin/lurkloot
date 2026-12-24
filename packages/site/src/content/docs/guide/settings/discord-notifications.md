---
title: Discord notifications
description: Have the desktop app or the CLI post reward, no-drops and problem alerts to a Discord channel.
sidebar:
  order: 6
support:
  extension: "no"
  cli: "yes"
  note: Only the desktop app and the CLI post to Discord. The browser extension shows desktop notifications instead.
---

The [desktop app and the CLI](/guide/getting-started/ways-to-run) have no desktop notifications, but they can post their alerts to a Discord channel through a webhook. It is off until you add one.

They post the same alerts the **Notifications** settings turn on:

| Alert | When |
| --- | --- |
| **Reward earned** | A drop reward is ready, or has been claimed for you, including one you claimed from the app and a Kick daily challenge reward. |
| **No drops left** | Every active campaign on a platform is used up. When you farm [only the campaigns you pick](/guide/choosing/campaign-order#farm-only-the-campaigns-you-pick), only those count. |
| **Problems** | An account needs to sign in again, or farming on a platform keeps failing. |

Each alert shows the platform’s color and, when known, the username of the account it is about. A drop reward alert shows the reward, plus, when they are known, its picture (or the game's box art when the reward has none), the game, and when the campaign ends. A Kick daily challenge alert shows the card won, with its picture when there is one, and no game or campaign end. No-drops and problem alerts leave out the reward, picture, game and campaign end. Turning an alert off under **Notifications** stops it on Discord too.

## When something needs you

Problem alerts are useful where nobody has the app open, such as a server:

- *Sign-in needed*: Twitch or Kick has refused the account's sign-in for about ten minutes. Sign in to that account again under **Accounts** in the app, or [from the command line](/guide/headless/sign-in). A network failure or an outage does not raise it, and neither does signing an account out yourself.
- *Farming stopped working*: Lurkloot kept failing on that platform for a long time. Open the app, or read the log, to see what went wrong.

Each problem is posted once, even if Lurkloot restarts. If it could not be posted, Lurkloot tries again while the problem lasts: after a minute at first, then less and less often, down to about once an hour. *Sign-in needed* also waits until Twitch or Kick has refused the sign-in once more, so it can take longer while they cannot be reached. Turning off **Problems** drops an alert that is still waiting. If the account is signed out and farming fails too, only *Sign-in needed* is posted.

## Get a webhook URL

In Discord, you need permission to manage the channel's webhooks:

1. Open the channel's settings, then *Integrations* › *Webhooks*.
2. Create a webhook, give it a name and picture if you like, and copy its URL. It starts with `https://discord.com/api/webhooks/`.

Anyone who has the URL can post to that channel, so treat it like a password. If it leaks, delete the webhook in Discord and create a new one.

## Add it in the app

In the [desktop app](/guide/desktop/using) or the CLI's [web app](/guide/headless/app), under **Notifications** in Settings, paste the URL into **Discord webhook**. It is saved once it is a valid webhook URL; clear the field to turn Discord off. The app never shows the saved URL again, even one from `config.json`: the field stays masked, and you can paste a new URL over it to replace it.

**Send test** posts a test message to the channel and says whether Discord accepted it. If Discord answers that the webhook no longer exists, Lurkloot stops posting to it until you change the URL or a test succeeds.

## In config.json

The setting is `webhookUrl` under `notifications.discord`, and the alerts are `notifyRewardEarned`, `notifyNoDropsLeft` and `notifyProblems`, in [`config.json`](/guide/headless/config):

```jsonc title="config.json"
{
  "settings": {
    "notifyRewardEarned": true,
    "notifyNoDropsLeft": true,
    "notifyProblems": true,
    "notifications": {
      "discord": {
        "webhookUrl": "https://discord.com/api/webhooks/123456789012345678/your-webhook-token"
      }
    }
  }
}
```

The CLI refuses to start with a URL that is not a Discord webhook, and says what is wrong without printing the URL.

To keep the URL out of `config.json`, set the `LURKLOOT_DISCORD_WEBHOOK_URL` environment variable instead, for example in [Docker's `.env` file](/guide/headless/docker). It takes precedence over `config.json` and is never written to it. While it is set, the app shows the field as read-only, and **Send test** still works.

## What stays private

- **Export settings** and `lurkloot config export` leave the webhook out, and importing settings keeps the one you have.
- `lurkloot validate-config` masks it, and diagnostic reports leave it out.
- Anyone who can read the Discord channel can see the usernames in alerts. Sign-in credentials and settings stay private.

## When Discord limits messages

Each account can post up to 30 messages in 10 minutes. If two accounts earn the same drop, each sends its own alert. Lurkloot skips repeat alerts for the same drop on the same account for 10 minutes. Kick daily challenge alerts are the exception: each claim is its own alert, so two matching ones can be posted within 10 minutes.

If Discord asks Lurkloot to slow down for five seconds or less on the first try, it waits and sends the same alert once more, unless that would go over the 30-message limit, in which case the alert is dropped. An alert is tried at most twice: a slow-down answer to the second try is not retried, and pauses posting like a longer wait does. If Discord asks for a longer wait, that alert is not sent and posting pauses for at least a minute. If Discord cannot be reached, posting pauses as well. Reward and no-drops alerts raised during a pause are dropped rather than sent late in a burst. Problem alerts are kept and [tried again](#when-something-needs-you). The CLI's log says when that happens.
