---
title: Sign in to the CLI
description: The ways to sign the CLI in to Twitch and Kick, and which one to pick.
sidebar:
  order: 5
---

The CLI cannot use a browser's session, so it signs in once on its own and keeps that sign-in in its data folder. You can sign in from the **Accounts** page of [its web app](/guide/headless/app), or with the commands below.

Commands are shown as `lurkloot …`. With Docker, run them as `docker run --rm -it -v "$PWD/data:/data" ghcr.io/jamezrin/lurkloot-cli:latest auth …`, or `docker compose run --rm lurkloot auth …`.

You can sign in to several accounts on a platform, and Lurkloot farms them all. Run a sign-in command again as another user, and it adds an account. Run it as a user who is already there, and it renews that account's sign-in. Either way it says which account it was. Open the link in a private window if your browser is still signed in as someone else.

Use [one data folder for all accounts](/guide/accounts/multiple-accounts#in-the-cli). The environment variables `SA_TWITCH_AUTH_TOKEN` and `SA_KICK_SESSION_TOKEN` supply only `twitch` and `kick`, respectively. Sign in to additional accounts with the commands below.

## Twitch

| Method | Sees every campaign? | How |
| --- | --- | --- |
| [Sign in with your browser](#sign-in-with-your-browser) (recommended) | Yes | Sign in on a page in any browser and paste back an address. |
| [Import from the extension](#import-from-the-extension) | Yes | Export a file from the extension, import it in the CLI. |
| [Sign in with a code](#sign-in-with-a-code) | No, only campaigns you have started | Enter a code on Twitch's activation page. |

### Sign in with your browser

```bash
lurkloot auth twitch browser-login
```

1. Open the link it prints, in any browser, and sign in to Twitch.
2. Twitch sends you to an address starting with `https://www.twitch.tv/#access_token=`. Copy the whole address from the address bar.
3. Paste it at the prompt.

Twitch sometimes removes the `#access_token` part from the address bar almost at once. If that happens, open your browser's developer tools on the **Network** tab and turn on **Preserve log** before you sign in. Then filter for `access_token` and copy the `location` header of the `id.twitch.tv` request.

### Sign in with a code

```bash
lurkloot auth twitch device-login
```

It prints a link and a code. Open the link on any device, enter the code and approve. No browser is needed on the server.

Twitch only lets this sign-in see campaigns you have already started. The CLI finds others by looking at live channels of up to four games from your [Games list](/guide/choosing/games), so it misses campaigns whose channels are offline. Use it only if browser sign-in is not an option.

## Kick

```bash
lurkloot auth kick device-login
```

It prints a `kick.com/tv/login` link and a 6-digit code. Open the link *on your phone*, where it opens in the Kick app you are signed in to, and confirm the code. The link does not work in a computer's browser.

## Import from the extension

This brings over the Twitch and Kick sign-ins from your browser.

1. In the extension, open Settings → **Export credentials** and confirm. If your browser asks for one more site permission, allow it. Without it, the Twitch part cannot be imported.
2. If you use the CLI's web app, open its **Accounts** page, choose **Import from the extension** for the platform you want, then **Choose file**, and go to the last step. The web app sends the entire file to your CLI server, which imports one platform at a time. Only do this on a server you trust.
3. Otherwise, copy the file to the CLI's machine. With Docker, put it in the `data` folder, because the container only sees that folder.
4. Run `lurkloot auth import <file>`. With Docker, the path is the one inside the container, for example `auth import /data/lurkloot-credentials.json`.
5. The command says how each platform went. If one was refused, the other is still imported.
6. Delete the file. Anyone who has it can use your accounts.

A Twitch sign-in imported this way depends on a check Twitch runs on its website, and Twitch changes that check from time to time. When it fails several times in a row, the log says so and suggests the browser sign-in, and the campaign list stops updating until you [sign in with your browser](#sign-in-with-your-browser).

## Sign in to one account again

When a sign-in has expired, sign in again with the same command. To make sure it goes to the right account, add `--account` with the account's id from `lurkloot auth status`:

```bash
lurkloot auth twitch browser-login --account twitch-2
```

If Lurkloot knows the account’s user and someone else signs in, nothing is saved and the command tells you who it was. For an older account whose user is still unknown, the new sign-in replaces the stored one. `--account` works with every sign-in command. With `auth import`, it imports only the platform of that account.

## Checking and signing out

See what is signed in:

```bash
lurkloot auth status
```

It lists each account with its id (`twitch` and `kick` for the first ones, then `twitch-2` and so on), its platform and its username. It also shows which sign-in values are stored, where the sign-in comes from (`stored`, or `environment` for the variables below) and a status. The username is missing if Lurkloot has not learned it yet, or if a variable below signs the account in. `repeats` marks an account that is the same user as another one. Lurkloot farms only the other one.

Sign out of Twitch (use `kick` instead of `twitch` for Kick):

```bash
lurkloot auth twitch logout
```

With several accounts on that platform, say which one, for example `--account twitch-2`. Without it, the command lists their ids and signs nobody out.

To drop an account together with its settings and the progress and history stored for it, use its id from `auth status`:

```bash
lurkloot auth remove twitch
```

The command removes the sign-in first. If it warns that it could not delete settings or stored data, those may remain on disk. It refuses to remove an account signed in through an environment variable.

If you used an older version of the CLI, the files it left in the data folder are not deleted. They can still hold this account's history and user id. The command names the ones it finds, and you can delete them yourself.

If you set `SA_TWITCH_AUTH_TOKEN` or `SA_KICK_SESSION_TOKEN` as environment variables, those win over whatever is stored. Remove them to use a sign-in made here. If another stored account is the same user as the variable signs in, Lurkloot farms that user only once.

## If the sign-in file is damaged

The sign-ins are kept in `credentials.json` in the CLI's data folder. If Lurkloot cannot read that file, `run` and `serve` stop when they start and name it, and signing in is refused. Lurkloot never writes over a file it cannot read. Restore the file from a copy, or move it away and sign in again.

An older version of the CLI cannot read the file this version writes. If you go back to an older version, sign in again.
