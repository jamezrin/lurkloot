---
title: Install the desktop app
description: Download the Lurkloot desktop app for Windows, macOS or Linux and get past the unsigned-app warning on its first launch.
sidebar:
  order: 1
---

The desktop app is the CLI's [web app](/guide/headless/app) in a window of its own, with the CLI inside it. It farms like `lurkloot serve`, keeps going from [the tray](/guide/desktop/using#keep-it-in-the-tray) when you close the window, and needs no terminal. It is in *beta*, and on macOS it is an *untested beta*: automated checks run on every build, but nobody has used it on a real Mac yet.

## Download it

Each [GitHub release](https://github.com/jamezrin/lurkloot/releases/latest) has an installer for each system:

| System | Download |
| --- | --- |
| Windows | `lurkloot-desktop-<version>-windows-x64-setup.exe`, or the `.msi`, or the `-portable.zip` to run without installing |
| macOS (Apple Silicon), untested | `lurkloot-desktop-<version>-macos-arm64.dmg` |
| macOS (Intel), untested | `lurkloot-desktop-<version>-macos-x64.dmg` |
| Linux (x64) | `lurkloot-desktop-<version>-linux-x64.AppImage`, or the `.deb` |
| Linux (arm64) | `lurkloot-desktop-<version>-linux-arm64.AppImage`, or the `.deb` |

`SHA256SUMS` in the same release lists each file's checksum.

## The first launch

The installers are not signed with a Windows or Apple developer certificate yet, so both systems warn about them once. After that the app starts normally.

### Windows

1. Run the `-setup.exe` (or the `.msi`).
2. If Windows shows *Windows protected your PC*, select *More info*, then *Run anyway*.
3. Start Lurkloot from the Start menu.

To run it without installing, unzip the `-portable.zip` anywhere you like, such as a USB drive, and run `Lurkloot.exe` from the `Lurkloot` folder. It needs the Microsoft Edge WebView2 Runtime, which Windows 11 and most Windows 10 computers already have. If Lurkloot does not start, install the *Evergreen Bootstrapper* from [Microsoft's WebView2 page](https://developer.microsoft.com/microsoft-edge/webview2/) and try again. The portable copy does not update itself (see [Updates](/guide/desktop/using#updates)).

### macOS

The macOS app is an untested beta, so expect rough edges. If you have a Mac, [help test it](#helping-test-the-macos-app). If something does not work, [open a bug report](https://github.com/jamezrin/lurkloot/issues/new?template=bug_report.yml). The [browser extension](/guide/getting-started/install) and [Docker](/guide/headless/docker) both work on a Mac without it.

1. Open the `.dmg` and drag Lurkloot to Applications.
2. Open Lurkloot. macOS says it cannot check the app for malicious software. Select *Done*.
3. Open *System Settings → Privacy & Security*, scroll to the message about Lurkloot, and select *Open Anyway*. Confirm with your password.

#### Helping test the macOS app

The macOS app has only been through automated checks, so a report from a real Mac is worth a lot.
If you have one, comment on [issue #1284](https://github.com/jamezrin/lurkloot/issues/1284) with
what worked and what did not. Any one of these helps:

- getting past the warning above, and whether these steps match what you see;
- signing in to Twitch, and to Kick;
- farming a drop with the window closed, and seeing it claimed;
- turning on *Launch at startup*, restarting the Mac, and finding Lurkloot in the menu bar with
  no window open and no Dock icon;
- quitting with Cmd+Q and opening it again, with your sign-ins and settings still there;
- an overnight run, including while the Mac sleeps;
- an update, choosing *Update ready: restart to install* and keeping your sign-ins.

Include your macOS version, whether the Mac is Apple Silicon or Intel, a screenshot if something
looks wrong, and the log at `~/Library/Logs/name.jamezrin.lurkloot/serve.log` if something failed.
Read the log before you post it, and leave out anything you would rather not share. Never post
passwords or tokens, or the files in `~/Library/Application Support/name.jamezrin.lurkloot/`, which
hold your sign-ins.

### Linux

- **AppImage:** make it executable and run it: `chmod +x lurkloot-desktop-*.AppImage`, then `./lurkloot-desktop-<version>-linux-x64.AppImage`.
- **On Debian, Ubuntu and similar:** `sudo apt install ./lurkloot-desktop-<version>-linux-x64.deb`, then start Lurkloot from your applications menu.

## Next step

[Use the desktop app](/guide/desktop/using): sign in, keep it farming from the tray, and get updates.

## Uninstall it

- **Windows:** *Settings → Apps → Installed apps*, then Lurkloot, then *Uninstall*. For the portable zip, turn off *Launch at startup* if you turned it on, quit Lurkloot and delete its folder.
- **macOS:** quit Lurkloot from the tray and move it from Applications to the Bin.
- **Linux:** delete the AppImage, or `sudo apt remove lurkloot`.

Uninstalling leaves your [settings folder](/guide/desktop/using#your-settings-and-sign-ins). Delete it too to remove your settings and sign-ins.
