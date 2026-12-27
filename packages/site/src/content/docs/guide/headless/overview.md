---
title: What the CLI is
description: Lurkloot without a browser, for a server, a NAS or an always-on PC. What it can do and what it cannot.
sidebar:
  order: 1
---

The Lurkloot CLI is the same farming engine as the extension, without the browser. You start it once on a machine that stays on, and it keeps farming Twitch and Kick by itself. It is in *beta*.

One instance can [farm several accounts at once](/guide/accounts/multiple-accounts#in-the-cli). Run `lurkloot auth status` to see their IDs. To check just one account’s campaigns, use its ID, for example `lurkloot discover --account twitch-2`.

## Ways to run it

- **[Docker](/guide/headless/docker)**: the easiest on a server or NAS. Works on `amd64` and `arm64`.
- **[A standalone program](/guide/headless/executable)** for Linux, macOS or Windows, with nothing else to install.

If you want it on your own computer rather than a server, the [desktop app](/guide/desktop/install) is the same thing in a window of its own, farming from the tray.

Docker and the program can run as `lurkloot run`, which just farms, or `lurkloot serve`, which also gives you [a web page to control it](/guide/headless/app).

## Commands

| Command | What it does |
| --- | --- |
| `lurkloot run` | Farms until you stop it. This is what the Docker image runs by default. |
| `lurkloot serve` | Farms like `run`, and serves [the web app](/guide/headless/app). |
| `lurkloot run --once` | Checks campaigns once, claims anything ready, and exits. |
| `lurkloot discover` | Counts the campaigns it can see and lists the first 20, then exits. Handy to check a sign-in. |
| `lurkloot auth …` | Signs in, checks and signs out. See [Sign in to the CLI](/guide/headless/sign-in). |
| `lurkloot validate-config` | Checks `config.json` and prints the settings it will use. See [CLI settings](/guide/headless/config). |
| `lurkloot config export --out <file>` / `config import <file>` | Saves the settings to a file, or loads them from one. See [Back up, move and reset](/guide/settings/backup-and-reset#in-the-cli). |
| `lurkloot diagnostics export` | Saves a report for a bug report. See [Report a problem](/guide/troubleshooting/report-a-problem#from-the-cli). |

Add `--help` to any command to see its options. With Docker, put the command after the image name, for example `docker run --rm -it -v "$PWD/data:/data" ghcr.io/jamezrin/lurkloot-cli:latest discover`.

## How it differs from the extension

- **It signs in with its own login.** It does not use a browser's session. See [Sign in to the CLI](/guide/headless/sign-in).
- **It always watches in the background.** There is no video, no tab and no ads. If background watching stops counting, it keeps retrying rather than opening a tab.
- **Campaign discovery depends on the Twitch sign-in.** Browser sign-in and imported credentials see every campaign. Code sign-in only sees campaigns you have already started, plus those it finds on live channels of the games you list.
- **No desktop notifications.** Claims and other events go to its log, and to Activity in its app. It can send reward, no-drops and problem alerts to Discord, ntfy, Telegram or an address of your own: see [Send alerts to other apps](/guide/settings/notifications).
- **Some settings do not exist.** Anything about tabs, pausing while you watch, and auto-start. See [All settings](/guide/settings/reference).

The full list is in [Ways to run Lurkloot](/guide/getting-started/ways-to-run).

## New versions

Lurkloot tells you when a newer version is out, but never installs it for you. `lurkloot run` and `lurkloot serve` write a line in their log, once for each version. [The web app](/guide/headless/app) also shows a small notice, where **View changes** opens what is new. Close the notice, and it stays away in that browser until the next version.

To update:

- **Docker:** pull the new image and start the container again. See [Updating](/guide/headless/docker#updating).
- **The program:** unpack the new version and start it from the same folder as before. See [Updating](/guide/headless/executable#updating).

To find out, Lurkloot asks GitHub for the latest release, up to three times a day. If its data folder is not kept, as in a container without a volume, it asks again after each start. The request does not say who you are or which version you have, but GitHub sees your IP address, as any website does. Release candidates are never offered. To stop it, see [Checking for new versions](/guide/headless/config#checking-for-new-versions).

## What is not fully tested yet

- Claiming Twitch drops from the CLI alone, on a live account.
- Twitch's live connection (instant channel-point claims) with code and browser sign-ins.
- Keeping [watch streaks](/guide/farming/watch-streaks). Seeing your streaks works with every sign-in, but Twitch counting a stream the CLI watched for one has not been confirmed.
- [Earning points on a second channel](/guide/farming/watchlist#points-on-a-second-channel) of your Watchlist.
- NoPixel with sign-ins other than credentials imported from the extension.

If you try one of these, a [bug report](/guide/troubleshooting/report-a-problem), or a note that it worked, helps.
