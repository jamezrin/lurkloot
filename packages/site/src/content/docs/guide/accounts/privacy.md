---
title: Privacy and account safety
description: What Lurkloot can see, what it never does, and what to keep in mind about your accounts.
sidebar:
  order: 2
---

## What Lurkloot uses

The extension uses the Twitch and Kick sessions already signed in to your browser. That is how it can see your drops and claim them.

- It never asks for your password.
- There is no Lurkloot account, no Lurkloot server and no analytics. Your settings, progress and activity stay in your browser.
- It does not save your Twitch [reward codes](/guide/farming/twitch-reward-campaigns#code-rewards). It asks Twitch for one when you press **Show code**, and only shows it to you.
- It talks to Twitch and Kick directly. When you turn on [NoPixel](/guide/farming/nopixel) or [Alienware Arena](/guide/farming/alienware-arena), it also talks to that extension's own service, and only after your browser asks you for permission. That service gets the same viewer pass a Twitch extension normally gets. Depending on how your accounts are linked, it can tell who you are and update your rewards there. It never gets your Twitch or Kick login. For Alienware Arena, Lurkloot also reads Arena's public list of live streamers, without your Arena cookies.

The desktop app also checks GitHub for updates, which you can turn off in its tray menu. See [Updates](/guide/desktop/using#updates). So does the CLI, and you can [turn that off](/guide/headless/config#checking-for-new-versions) too.

The CLI and the desktop app can also send your reward, no-drops and problem alerts to Discord, ntfy, Telegram or an address of your own, but only to what you set up yourself. Anyone who can read them there can see the account username when Lurkloot knows it. See [Send alerts to other apps](/guide/settings/notifications#what-stays-private).

The [privacy policy](/privacy) has the full details.

## Exporting your sign-ins

**Settings → Export credentials** saves your Twitch and Kick sign-ins to a file, to sign in to the [desktop app](/guide/desktop/using#sign-in) or [CLI](/guide/headless/sign-in#import-from-the-extension). Only you can start it, and Lurkloot asks you to confirm first.

When you import through the web app, the whole file goes to the server running your CLI, even if you choose just one platform. Only import it on a server you trust.

Treat that file like a password. Anyone who has it can use your Twitch and Kick accounts. Do not share it, upload it or attach it to a bug report. Delete it once you have imported the sign-ins you need.

**Export settings** is different: it never contains your login. It does contain your Watchlist, games and other preferences, so look through it before you share it.

## What others can see

- Streamers see you as a viewer of their stream, like any viewer.
- Only when you turn on **Always enter channel chat**, or use NoPixel, does your name appear in the chat's viewer list. Lurkloot never sends a chat message.

## Platform rules

Lurkloot is an independent project, not made or approved by Twitch, Kick, Epic Games, NoPixel or Alienware. Platform rules can change, and automated watching may go against them. Use it at your own discretion.
