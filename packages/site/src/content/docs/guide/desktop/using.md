---
title: Use the desktop app
description: Sign in, keep Lurkloot farming from the tray, start it with your computer, and install updates.
sidebar:
  order: 2
---

The desktop app has the views you know from the extension's popup, in the [larger window](/guide/popup/larger-window): **Queue**, **Games**, **Watchlist**, **Extensions**, **Activity** and **Settings** all work the same.

Click a channel name in **Watchlist** to open its Twitch or Kick page in your default browser. Lurkloot stays on the same view.

The sidebar starts expanded. Choose **Collapse sidebar** at the bottom to show just the icons. When you quit and reopen the app, it remembers how you left the sidebar, along with your [theme](/guide/settings/themes), language, the account you viewed last and **Show the Twitch and Kick switch**.

In Settings, choose at the top whether you are changing the account you are viewing or **All accounts**. See [Settings for one account or all](/guide/headless/app#settings-for-one-account-or-all).

You can [choose JSON files or a SQLite database](/guide/headless/config#runtime-storage) for these preferences, your farming progress and history.

## Sign in

Click **Add an account** at the top of the sidebar, or the account there and then **Manage accounts** once you have one.

- **Twitch:** choose **Sign in to Twitch**. Twitch's own sign-in page opens in a separate window, which closes by itself when you are done. There is nothing to paste.
- **Kick:** the app shows a QR code and a 6-digit code. Scan the QR code with a phone where you are signed in to the Kick app, and confirm the code there.

When [adding another account](/guide/accounts/multiple-accounts#in-the-desktop-app), you can start with the default settings or copy settings from another account on the same platform. To renew a sign-in, open that account and choose **Sign in again**. If you choose a different Twitch account while a sign-in window is open, Lurkloot closes the first window and opens a new one.

For Twitch you can also choose **Sign in with a code**, but that sign-in does not [see every campaign](/guide/headless/sign-in#sign-in-with-a-code).

If you have the Lurkloot extension, you can use its sign-ins instead, for either platform. Choose **Import from the extension**, then **Choose file**, and pick the file you saved with [**Export credentials**](/guide/settings/backup-and-reset#export-credentials). Delete the file afterwards, because anyone who has it can use your accounts.

## Keep it in the tray

Closing the window keeps Lurkloot farming. Choose *Pause all* from the tray to pause every running account. *Resume all* restarts the accounts remembered by *Pause all*. If you resume the last remembered account by hand and then pause it again, the next *Resume all* leaves it paused and clears the selection. With no selection, *Resume all* starts every signed-in account.

Choose *Open Lurkloot* to return to the window or *Quit* to exit. On a Linux desktop with no tray, closing the window quits. On a Mac, the tray is the menu bar, and Lurkloot is in the Dock only while its window is open.

## Start it with your computer

Tick *Launch at startup* in the tray menu to start Lurkloot when you sign in to your computer. It is off until you tick it. Lurkloot then farms from the tray, without opening its window, until you choose *Open Lurkloot*. If your desktop has no tray, the window opens instead.

If you turn it off in your system's own startup settings (*Task Manager → Startup apps* on Windows, *System Settings → General → Login Items* on macOS), Lurkloot leaves it off.

## Get alerts in other apps

The desktop app has no desktop notifications. It can tell you on Discord, ntfy or Telegram, or through your own webhook, when a reward is earned, there is nothing left to farm, or an account needs to sign in again: see [Send alerts to other apps](/guide/settings/notifications).

## Your settings and sign-ins

They are kept in your user folder, so they survive reinstalling and updating:

| System | Folder |
| --- | --- |
| Windows | `%APPDATA%\name.jamezrin.lurkloot\` |
| macOS | `~/Library/Application Support/name.jamezrin.lurkloot/` |
| Linux | `~/.local/share/name.jamezrin.lurkloot/` |

## Updates

Lurkloot checks for a new version when it starts and every few hours. It never restarts by itself. When an update is ready, the tray shows *Update ready: restart to install* with the new version, and the window shows **Restart to update**. Choose either when it suits you: Lurkloot stops farming, saves, installs the update and starts again, with your settings and sign-ins kept.

Each update is signed, and Lurkloot refuses one whose signature does not match. To stop checking, untick *Check for updates automatically* in the tray. If you installed the `.deb`, Linux asks for your password to install an update.

The Windows portable zip never updates itself and has no *Check for updates automatically* in its tray. To update it, quit Lurkloot, then replace the `Lurkloot` folder with the one from the new release's `-portable.zip`. Your settings and sign-ins are in your user folder, not in the `Lurkloot` folder, so they are kept.
