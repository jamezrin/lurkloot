---
title: CLI settings
description: Where the CLI keeps its settings, how to change them, and how they differ from the extension's.
sidebar:
  order: 7
---

The CLI keeps its settings in `config.json`, in its data folder (`/data` in Docker). The first command you run creates it, listing every setting with its default and a comment on the important ones.

## Changing settings

- **From the web app:** with `lurkloot serve`, change them in Settings, as in the extension. They are saved to `config.json` at once, and your comments in the file are kept, except in [an older file](#an-older-file).
- **By editing the file:** stop the CLI, edit `config.json`, and start it again. Comments (`//`) and trailing commas are allowed.

Check a hand-edited file with `lurkloot validate-config`. It prints the settings the CLI will use, names a setting it does not accept, and says where one in the wrong place belongs.

## Settings for each account

Each account has an entry under `accounts`, including [additional accounts on the same platform](/guide/accounts/multiple-accounts#in-the-cli). What applies to every account goes under `settings`. This is a complete `config.json`: it checks campaigns every 5 minutes, keeps one channel on the Twitch Watchlist and does not farm Kick.

```jsonc title="config.json"
{
  // For every account
  "settings": {
    "pollIntervalMinutes": 5
  },
  // For one account each
  "accounts": {
    "twitch": {
      "watchlistChannels": ["somechannel"]
    },
    "kick": {
      "enabled": false
    }
  }
}
```

Run `lurkloot auth status` to find the IDs. The first accounts are `twitch` and `kick`, followed by `twitch-2`, `kick-2` and so on. Adding an entry to the file does not sign in an account. Anything you leave out uses its default.

These go under `settings`. Everything else belongs to an account:

- `pollIntervalMinutes` and `offlineRetryLimit`
- `postClaimHandoff`, `postClaimHandoffIntervalSeconds` and `postClaimHandoffMaxSeconds`
- `notifyRewardEarned`, `notifyRewardEarnedFavouritesOnly`, `notifyNoDropsLeft`, `notifyChannelPointGoals`, `notifyProblems`, `notifications` and `criticalFailurePromptEnabled`
- `watchPauseSchedule`
- `compatibility`

[All settings](/guide/settings/reference) says what each one does.

## An older file

If your `config.json` is from an older version, you do not need to change it. It has no `accounts`: each platform's settings are under `platform` instead, and the account settings apply to `twitch` and `kick`. Additional accounts start with defaults.

```jsonc title="config.json"
{
  "settings": {
    "autoClaim": true,
    "platform": {
      "twitch": {
        "watchlistChannels": ["somechannel"]
      },
      "kick": {
        "enabled": false
      }
    }
  }
}
```

The examples in this guide are for a file with `accounts`. To use one in an older file, put what it has in `twitch` or `kick` into the one of the same name under `platform`. Nine settings go straight under `settings` instead: `autoClaim`, `priorityMode`, `preferKnownChannels`, `preferredStreamLanguages`, `completedByRewardFilter`, `keepFinishedCampaigns`, `skipUnfinishableRewards`, `deadlineSafetyMarginMinutes` and `twitchExtensions`.

Lurkloot moves the settings to `accounts` for you the first time you change something of one account in the app, even just starting or stopping its farming. `lurkloot config import` and `lurkloot auth remove` can do it too. Your old file is first copied to `config.json.bak`, or to `config.json.bak-2` if you already have one. The log says where.

If you wrote comments of your own in an older file, they stay, except those next to a setting that moves or has a new name.

An older version of the CLI cannot read a file with `accounts`. To go back to one, stop the CLI and put that copy back as `config.json`. It does not have the changes you made since. If there is no such copy, move `config.json` away, and the older version creates a new one.

## Runtime storage

The desktop app and CLI save farming progress, activity history and recent diagnostics in JSON files by default. To use one SQLite database, quit the app or stop the CLI, add `storage` alongside `settings` in your existing file, then restart.

```jsonc title="config.json"
{
  "storage": "sqlite"
}
```

The database is called `state.json.sqlite` by default. Use `"storage": "json"` to return to JSON files. Each choice keeps its own data. Switching back brings back the progress and history you left there. Your farming settings stay in `config.json` and your sign-ins stay in the `auth` folder.

The desktop app saves its theme, sidebar and other display choices with the selected storage. The CLI web app remembers them separately in each browser by default, with either JSON or SQLite. To share them across browsers connected to the same CLI, add this setting alongside `storage` and restart the CLI.

```jsonc title="config.json"
{
  "uiPreferences": "server"
}
```

The CLI starts with its own preferences and leaves each browser's choices untouched. Set `"uiPreferences": "browser"` to return to them.

Run only one desktop app or CLI at a time against the same data folder. Two running copies can overwrite each other's changes.

## Checking for new versions

`lurkloot run` and `lurkloot serve` ask GitHub up to three times a day [whether a newer version is out](/guide/headless/overview#new-versions). To turn that off, add `updateCheck` alongside `settings` and restart the CLI. It then sends no such request, and tells you about no new version.

```jsonc title="config.json"
{
  "updateCheck": false
}
```

Or set the `LURKLOOT_UPDATE_CHECK=0` environment variable, which works whatever the file says.

If the CLI can only reach the internet through a proxy, set in `HTTPS_PROXY`, the check needs `NODE_USE_ENV_PROXY=1` as well. Without it, the check goes around the proxy, fails, and you are told of no new version. If you do not want to set it, turn the check off.

The desktop app does not use this setting: it has [its own updates](/guide/desktop/using#updates).

## Differences from the extension

- **Both platforms start switched on.** Turn one off with `"enabled": false` in its account.
- **Extension-only settings are refused,** with an error naming them. These are the tab settings, pause while watching, auto-start, language and diagnostic logs. So you cannot simply paste the extension's settings into `config.json`.
- **Your sign-in is never in `config.json`.** It is kept separately in the `auth` folder. The only secrets the file can hold are the addresses and tokens for [alerts to other apps](/guide/settings/notifications), such as a Discord webhook. You can set those as [environment variables](/guide/settings/notifications#in-the-cli) instead.
- **How much the log shows:** set it with `--log debug|info|warn|error` on the command line, not in the file.

## Connection setting

`"transport"` at the top of the file is `"impersonate"` by default, which reaches both Twitch and Kick. `"impit"` and `"cycletls"` also reach both: they pick the library that gets the CLI past Kick's protection by name, and `"cycletls"` is the one older versions used, if `"impersonate"` stops working for you. `"http"` is lighter but Kick can block it, so only use it for Twitch-only setups.
