---
title: CLI settings
description: Where the CLI keeps its settings, how to change them, and how they differ from the extension's.
sidebar:
  order: 7
---

The CLI keeps its settings in `config.json`, in its data folder (`/data` in Docker). The first command you run creates it, listing every setting with its default and a comment on the important ones.

## Changing settings

- **From the web app:** with `lurkloot serve`, change them in Settings, as in the extension. They are saved to `config.json` at once, and comments and layout in the file are kept.
- **By editing the file:** stop the CLI, edit `config.json`, and start it again. Comments (`//`) and trailing commas are allowed.

Check a hand-edited file with `lurkloot validate-config`. It prints the settings the CLI will use, or names the setting it does not accept.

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

## Differences from the extension

- **Both platforms start switched on.** Turn one off with `"enabled": false` under `platform.twitch` or `platform.kick`.
- **Extension-only settings are refused,** with an error naming them. These are the tab settings, pause while watching, auto-start, language and diagnostic logs. So you cannot simply paste the extension's settings into `config.json`.
- **Your sign-in is never in `config.json`.** It is kept separately in the `auth` folder. The one secret the file can hold is an optional [Discord webhook](/guide/settings/discord-notifications), which you can set as the `LURKLOOT_DISCORD_WEBHOOK_URL` environment variable instead.
- **How much the log shows:** set it with `--log debug|info|warn|error` on the command line, not in the file.

## A minimal example

This is a complete `config.json`: it farms Twitch only and keeps one channel on the Watchlist. Anything you leave out uses its default.

```json title="config.json"
{
  "settings": {
    "platform": {
      "twitch": {
        "enabled": true,
        "watchlistChannels": ["somechannel"]
      },
      "kick": {
        "enabled": false
      }
    }
  }
}
```

The setting names match the extension's: see [All settings](/guide/settings/reference) for what each one does.

## Connection setting

`"transport"` at the top of the file is `"impersonate"` by default, which reaches both Twitch and Kick. `"impit"` and `"cycletls"` also reach both: they pick the library that gets the CLI past Kick's protection by name, and `"cycletls"` is the one older versions used, if `"impersonate"` stops working for you. `"http"` is lighter but Kick can block it, so only use it for Twitch-only setups.
