<p align="center">
  <img src="docs/assets/readme/logo.png" width="96" height="96" alt="">
</p>

<h1 align="center">Lurkloot</h1>

<p align="center">
  The Swiss Army knife for Twitch and Kick drops.<br>
  Pick your games. Lurkloot finds live channels, switches when progress stalls and claims your rewards.
</p>

<p align="center">
  <a href="https://lurkloot.jamezrin.com">Website</a>
  ·
  <a href="https://lurkloot.jamezrin.com/guide">User guide</a>
  ·
  <a href="https://chromewebstore.google.com/detail/lurkloot/aobaackpofkghaejdnnmpmeaiaoibhdn">Chrome Web Store</a>
  ·
  <a href="https://addons.mozilla.org/firefox/addon/lurkloot/">Firefox Add-ons</a>
  ·
  <a href="https://lurkloot.jamezrin.com/changelog">Changelog</a>
  ·
  <a href="https://ko-fi.com/jamezrin">Support via Ko-fi</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/popup-dark.png">
    <img src="docs/assets/readme/popup-light.png" width="720" alt="Lurkloot popup showing the queue while a drop is in progress, with reward cards and a watch timer">
  </picture>
</p>

Free and open source. Run it in your browser, on your desktop, on a server or on your phone.

- **[Browser extension](#install-the-extension)** for Chrome, Edge, Brave, Opera, Vivaldi and Firefox. The easiest place to start.
- **[Desktop app](#the-desktop-app)** for Windows, macOS and Linux, in beta. It farms from the tray, with no browser open.
- **[CLI and web app](#run-it-without-a-browser)**, in beta, with Docker or as a standalone program, for a server or a NAS.
- **[Android app](packages/android/README.md)**, in alpha. Farm Twitch drops or test Kick TV linking on your phone without Termux or a separate computer. Look for `lurkloot-android-<version>.apk` in the [latest release](https://github.com/jamezrin/lurkloot/releases/latest).

The desktop app and CLI can [farm several accounts at once](https://lurkloot.jamezrin.com/guide/accounts/multiple-accounts). Choose a username at the top of the sidebar to see that account’s queue and activity. Switching views leaves the others running. Each account has its own Watchlist and game preferences. Notifications and the daily pause apply to all accounts. The extension uses one Twitch and one Kick sign-in per browser profile.

## What it farms

**Twitch**

- Drops
- Reward campaigns, such as badge events and game codes
- Subscriber badges
- Channel points
- Watch streaks
- Watchlist
- NoPixel and Alienware Arena, through their Twitch channel extensions

**Kick**

- Drops
- Daily rewards and your daily streak
- Watchlist

Each platform has its own switch, games, order, and channel list. Turn on one, or both.

## How it works

You sign in to Twitch or Kick as usual, enable the platform, and leave Lurkloot running. It detects what you can still earn, picks a live channel that counts toward it, and switches on its own when the stream goes offline, the reward finishes, or a better target becomes available.

Most watching happens in the background, with no stream video and no video ads. If a watch cannot continue that way, Lurkloot opens a muted tab for that channel. That tab plays the stream, so a platform ad can run there.

The popup is one workspace for both platforms. The queue shows what is being farmed. Pin campaigns and drag them into order, rank favourite games, limit farming to chosen categories, block categories and channels, and choose which types of reward to farm and in what order. Finished campaigns stay listed under Completed. Open Lurkloot in a full browser tab when you want more room.

When no drop, extension, or other reward is eligible, the Watchlist takes over. Add the channels you want watched, and Lurkloot picks one that is live. On Kick, that watch time also counts toward your profile level and badges. Twitch watch streaks run in the background alongside your drops, for the channels you choose.

## Optional extras

Set a [daily watch pause](https://lurkloot.jamezrin.com/guide/settings/daily-pause) to stop watching at the same time each day, while rewards are still claimed. Pick from more than 25 [themes](https://lurkloot.jamezrin.com/guide/settings/themes), with separate choices for light and dark. The desktop app and CLI can also [send alerts](https://lurkloot.jamezrin.com/guide/settings/notifications) to Discord, ntfy, Telegram or a JSON webhook of your own.

NoPixel earns daily packs and can join giveaways. Alienware Arena earns Arena points, once your Twitch account is linked to it. Each stays off until you enable it in the popup, and enabling it asks the browser for access to that extension's site. Fortnite support is paused because Twitch removed its extension. Drop campaigns are still watched first unless you change the order.

## Compared with other miners

[TwitchDropsMiner](https://github.com/DevilXD/TwitchDropsMiner) is the usual desktop alternative. Around it are forks, rewrites in Go or Rust, command-line tools, and websites you host yourself with Docker. Starting those means a language runtime, a terminal, or a server.

Lurkloot is easier to set up. It installs from the Chrome Web Store or Firefox Add-ons into the browser you already use, and it uses the session you are already signed in with. Twitch and Kick share one popup. A beta desktop app and a beta CLI with a Docker image run the same engine without a browser when you want that instead.

## Install the extension

1. Install Lurkloot from the [Chrome Web Store](https://chromewebstore.google.com/detail/lurkloot/aobaackpofkghaejdnnmpmeaiaoibhdn) for Chrome, Edge, Brave, Opera, and Vivaldi, or from [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/lurkloot/) for Firefox 140 or newer on the desktop.
2. Sign in to Twitch, Kick, or both in that browser.
3. Open the Lurkloot popup and enable the platforms you want.

Farming starts on its own. Leave the browser running.

If something does not work in your browser, please [report what you find](https://github.com/jamezrin/lurkloot/issues/new?template=bug_report.yml).

To try a pre-release build, see [Installing a pre-release build](docs/install-prerelease.md).

## Run it without a browser

The CLI and Docker image are in beta. Twitch drop claiming from the CLI alone is not fully verified yet. They run the same farming engine on a server, a NAS, or any machine that can run a container. There is no browser window and no stream video. The published image is multi-architecture (`amd64` and `arm64`): [`ghcr.io/jamezrin/lurkloot-cli`](https://github.com/jamezrin/lurkloot/pkgs/container/lurkloot-cli).

Sign in once, then leave the container running. For Twitch, sign in through a browser and paste back the address Twitch sends you to:

```bash
docker run --rm -it -v "$PWD/data:/data" \
  ghcr.io/jamezrin/lurkloot-cli:latest auth twitch browser-login
```

That login sees every drop campaign. `auth twitch device-login` needs no browser, but Twitch only lets it see campaigns you have already started, so it finds the rest only on live channels of your chosen games. Kick login on the same image is `auth kick device-login`. Signing in, settings, and the command that keeps farming in the background are in the user guide's [CLI pages](https://lurkloot.jamezrin.com/guide/headless/overview).

Without Docker, each [GitHub release](https://github.com/jamezrin/lurkloot/releases/latest) also has the CLI as a standalone `lurkloot` executable for Linux (x64, arm64), macOS (Apple Silicon, Intel) and Windows (x64), which needs no Node installed. Unpack the `lurkloot-cli-*` archive for your system and run `lurkloot` from it; the user guide's [Run the CLI as a program](https://lurkloot.jamezrin.com/guide/headless/executable) covers the first run.

The CLI farms Twitch and Kick, and can also earn [NoPixel](https://lurkloot.jamezrin.com/guide/farming/nopixel) and [Alienware Arena](https://lurkloot.jamezrin.com/guide/farming/alienware-arena) rewards.

### The app

`lurkloot serve` farms like the CLI's `run` and also serves the Lurkloot app, at an address you open in your browser. It has the same views as the extension popup, in a full window, with a page to sign in to Twitch and Kick. Its Activity view keeps your farming history across restarts. To save a diagnostics report for a bug, see [Report a problem](https://lurkloot.jamezrin.com/guide/troubleshooting/report-a-problem#from-the-cli). With Docker, use the [compose file](packages/cli/compose.yaml):

```bash
mkdir lurkloot && cd lurkloot
curl -fsSLO https://raw.githubusercontent.com/jamezrin/lurkloot/main/packages/cli/compose.yaml
echo "LURKLOOT_SERVE_TOKEN=$(openssl rand -hex 32)" > .env
docker compose up -d
```

Open http://127.0.0.1:8420 and use the token from `.env` to [set a password or sign in with the token per tab](https://lurkloot.jamezrin.com/guide/headless/app#signing-in). The port is reachable from this machine only. Opening it from another machine safely is covered in [The CLI web app](https://lurkloot.jamezrin.com/guide/headless/app#opening-it-from-another-machine).

### The desktop app

The desktop app is the same app in a window of its own, with the CLI inside it, so it needs no terminal or Docker. It keeps farming from the tray when you close the window; on a Linux desktop with no tray, closing the window quits. Each [GitHub release](https://github.com/jamezrin/lurkloot/releases/latest) has its installers: `lurkloot-desktop-*-windows-x64-setup.exe` or `.msi` for Windows (or the `-portable.zip` to run it without installing), `.dmg` for macOS (Apple Silicon, Intel), and `.AppImage` or `.deb` for Linux (x64, arm64). They are not signed with a Windows or Apple developer certificate yet, so the first launch needs one extra step; the user guide's [Install the desktop app](https://lurkloot.jamezrin.com/guide/desktop/install) shows it for each system. The macOS beta has been [tested on Apple silicon](https://github.com/jamezrin/lurkloot/issues/1284). Reports from Intel Mac users are welcome.

## Your account stays yours

The extension uses the Twitch and Kick sessions already in your browser. It does not ask for your password, and it does not send your activity to a Lurkloot server. There is no Lurkloot account and no telemetry. The only way session data leaves the extension is Settings → Export credentials, which you run yourself to sign in to the desktop app or CLI. Keep the file private and delete it after importing the sign-ins you need. Details are in the [privacy policy](https://lurkloot.jamezrin.com/privacy).

## Help

The [user guide](https://lurkloot.jamezrin.com/guide) explains every feature and setting, and has a troubleshooting section for the usual problems. If something is still wrong, [open a bug report](https://github.com/jamezrin/lurkloot/issues/new?template=bug_report.yml). Include your browser, the platform, and what you expected to happen. Leave out passwords, cookies, and session tokens.

Ideas belong in a [feature request](https://github.com/jamezrin/lurkloot/issues/new?template=feature_request.yml).

## AI

Lurkloot is maintained by one person, using the best frontier models and workflows written for this repository. The models write most of the code. The maintainer owns the architecture, the design, and the product decisions. An issue or a pull request has to come from a person who has read it, checked it, and can discuss it. Low-effort and fully automated submissions are not welcome.

## Contributing

Bug reports, translations, documentation, and code are welcome. Pick the guide for the change you have in mind:

| Guide | Use it for |
| --- | --- |
| [Contributing](CONTRIBUTING.md) | Repository setup, branch and commit conventions, and the checks a pull request should pass |
| [Architecture](docs/architecture.md) | How the extension, farming engine, popup, and CLI fit together |
| [Translations](docs/translations.md) | Correcting a locale catalog |
| [CLI reference](packages/cli/README.md) | Building the CLI, its control plane API, and how it stores state |
| [Releasing](RELEASING.md) | How versions are cut and published |

Copyright © 2026 Jaime Martínez Rincón and contributors.

Lurkloot is free software, licensed under the [GNU General Public License](LICENSE), version 3 or (at your option) any later version (`GPL-3.0-or-later`). It comes without any warranty.

Earlier releases were published under the Apache License 2.0 and stay available under it; the `LICENSE` file in each release says which one applies. Contributions made under that license before the change keep its terms, and [its text](LICENSES/Apache-2.0.txt) ships with Lurkloot.

## Disclaimer

Lurkloot is an independent project. It is not affiliated with, endorsed by, or sponsored by Twitch, Kick, Epic Games, NoPixel, or Alienware. Platform behavior and terms can change, and automating viewing may be restricted by those terms. Use Lurkloot at your own discretion.
