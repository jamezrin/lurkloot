---
title: Back up, move and reset
description: Export your settings, load them in another browser, or start Lurkloot over from scratch.
sidebar:
  order: 4
support:
  extension: "yes"
  cli: "partial"
  note: The CLI keeps its settings in config.json. Copy that file to back it up. For the desktop app, copy its whole folder.
---

## Export and import settings

Under **Import / export settings** in Settings:

- **Export settings** saves all your settings to a file: platforms, games, pins, Watchlists, filters and the rest.
- **Import settings** loads a file and replaces your current settings with it.

Use it to back up your setup, or to copy it to another browser or [another browser profile](/guide/accounts/multiple-accounts). The file never contains your Twitch or Kick login. It leaves out your [theme](/guide/settings/themes) too, so pick that again in the other browser.

## In the desktop app

The desktop app has no export button. It keeps your farming settings, progress and sign-ins in [one folder of your user account](/guide/desktop/using#your-settings-and-sign-ins). To back it up or move to another computer, quit Lurkloot and copy that whole folder. Then check *Launch at startup* and *Check for updates automatically* in the tray menu, since a copy may not bring those two choices with it. Keep the copy private: anyone who has it can use your accounts.

## In the CLI

Copy `config.json`, or save the settings to a file and load them somewhere else:

```bash
lurkloot config export --out lurkloot-settings.json
lurkloot config import lurkloot-settings.json
```

A copy of `config.json` includes the addresses and tokens for your [alerts to other apps](/guide/settings/notifications), such as a Discord webhook, if you set them there, so keep it private. The exported file leaves them out, and an import keeps the ones already set. An import replaces the other settings in `config.json` and keeps your comments, except in [an older file](/guide/headless/config#an-older-file). Stop the CLI first. Extension-only settings are refused, so a file exported from the extension may not load as it is.

To save or load the settings of one account only, add `--account` with its ID from `lurkloot auth status`, such as `twitch` or `twitch-2`:

```bash
lurkloot config export --account twitch --out twitch-settings.json
lurkloot config import twitch-settings.json --account twitch
```

Other accounts and shared settings stay as they are. The extension cannot load this file.

A file with everything has room for one value of **Campaign priority**, **Auto-claim drops**, **Skip rewards that cannot be completed**, **Prefer followed and Watchlist channels** and **Deadline safety margin**. If you have several accounts on a platform or your accounts differ in one of those settings, the export asks you to name an account. Export each one, or copy `config.json`.

## Reset Lurkloot

**Reset Lurkloot** erases all of Lurkloot's settings, farming progress and activity history, as if you had just installed it. It stops farming and closes the tabs Lurkloot opened. Your Twitch and Kick accounts stay signed in. Campaigns you removed from **Completed** stay removed. Finished campaigns that Twitch or Kick no longer lists leave **Completed**.

This cannot be undone. Export your settings first if you might want them back.

The desktop app and the CLI's app have **Reset settings** instead. It puts settings back to their defaults and keeps your progress and history. See [Settings for one account or all](/guide/headless/app#settings-for-one-account-or-all).

## Export credentials

**Export credentials** is only for signing in to the [CLI](/guide/headless/sign-in#import-from-the-extension) or the [desktop app](/guide/desktop/using#sign-in). It is a different thing from exporting settings: it saves your Twitch and Kick sign-ins to a file, so that anyone who has the file can act as you on those sites. See [Privacy and account safety](/guide/accounts/privacy).
