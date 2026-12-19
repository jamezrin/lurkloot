---
title: Farm on more than one account
description: Add Twitch and Kick accounts in the desktop app, CLI or Docker, or set up separate browser profiles for the extension.
sidebar:
  order: 1
support:
  extension: "yes"
  cli: "yes"
  note: Use a browser profile for each extra account in the extension. The desktop app and CLI farm several accounts together.
---

The desktop app and CLI can farm several Twitch and Kick accounts at once. In the extension, each browser profile can farm one Twitch account and one Kick account.

Twitch and Kick can see when accounts share a connection and may take action against them. Lurkloot does nothing to hide this.

## In the desktop app

These steps also work in the [CLI web app](/guide/headless/app).

1. Click your username at the top of the sidebar and choose **Add account**. If this is your first account, choose **Add an account**.
2. Pick Twitch or Kick. Choose **Start with the defaults** or copy settings from another account on that platform. Later changes to one account do not affect the copy.
3. Sign in as the other user. If your browser signs in as the first user automatically, open the sign-in link in a private window. Signing in as a user you already added renews that sign-in.

Choose a username in the sidebar menu to see that account’s drops, Watchlist and activity. The others keep farming. Choose **Manage accounts** to [pause, renew or remove an account](/guide/headless/app#manage-accounts).

After a restart, **Starting** means Lurkloot is checking campaigns and looking for a stream. Each account can finish at a different time. You don’t need to press play. When Drops come first, Lurkloot can start watching the highest-priority campaign with a live stream while it checks the rest of the queue.

## In the CLI

Run the sign-in command again for each new user in the same data folder. For example, to add a second Twitch account and check its ID, run

```bash
lurkloot auth twitch browser-login
lurkloot auth status
```

For Kick, use `lurkloot auth kick device-login`. One `lurkloot run` or `lurkloot serve` farms all enabled accounts. With [Docker](/guide/headless/docker#more-than-one-account), keep them in the same container.

Use the IDs from `auth status` in [your settings file](/guide/headless/config#settings-for-each-account). For example, these two accounts have separate Watchlists and share a five-minute polling interval.

```jsonc title="config.json"
{
  "settings": { "pollIntervalMinutes": 5 },
  "accounts": {
    "twitch": { "watchlistChannels": ["firstchannel"] },
    "twitch-2": { "watchlistChannels": ["secondchannel"] }
  }
}
```

## In the extension

1. Create a new browser profile. In Chrome, click your profile picture in the top-right corner, then **Add**. Edge, Brave and the other Chromium browsers have the same option in their profile menu.
2. In the new profile, [install Lurkloot](/guide/getting-started/install) again.
3. Sign in to the other Twitch or Kick account in that profile.
4. Open the Lurkloot popup in that profile and switch on the platform.

Repeat for each extra account. Keep a window from each profile open, or that profile stops farming.

### What each profile keeps

- Each profile has its own settings, queue and Activity. There is no single view across them.
- To copy your settings from one profile to another, use **Export settings** in one profile and import the file in the other. The file never contains your Twitch or Kick login.
- Every profile that is farming plays by the same rules as the first one, including muted tabs that open when a stream must actually play.
