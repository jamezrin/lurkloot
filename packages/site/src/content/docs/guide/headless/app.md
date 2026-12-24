---
title: The CLI web app
description: Manage the CLI from a browser page with the same views as the extension popup.
sidebar:
  order: 6
---

`lurkloot serve` farms like `lurkloot run`, and also serves a web page with the views you know from the extension popup: Queue, Completed, Games, Watchlist, Extensions, Activity and Settings. It adds an **Accounts** page to sign in to Twitch and Kick: click **Add an account** at the top of the sidebar, or the account there and then **Manage accounts** once you have one. The same menu lists your accounts with what each is doing, and shows the one you pick. Looking at another account never stops or starts farming. An amber dot means that an account you are not looking at needs you, for example to sign in again. To keep a switch between Twitch and Kick in the sidebar as well, turn on **Show the Twitch and Kick switch** in Settings.

On a phone, the bottom bar opens **Queue**, **Games**, **Watchlist** and **Settings**. The menu at the top left opens your accounts, **Completed**, **Activity** and the other pages. Choose a page, tap the X or tap outside the menu to close it. This leaves your desktop sidebar preference unchanged.

Changes you make there are saved to the CLI's `config.json` straight away, and apply without a restart.

When a newer version is out, a small notice says so. See [New versions](/guide/headless/overview#new-versions).

## Opening it

Start `lurkloot serve`, or the Docker Compose setup in [Run the CLI with Docker](/guide/headless/docker), and open `http://127.0.0.1:8420/` on the same machine.

If an access token is set (`LURKLOOT_SERVE_TOKEN`, which the Docker Compose setup sets), the page asks you to sign in.

## Signing in

The first time, the page asks how you want to sign in. The choice is for every browser that opens this Lurkloot:

- **Create a password for sign-in.** Paste the access token once and choose a password (8 to 256 characters). From then on the page asks for the password only, and a browser stays signed in until you sign out. There is no time limit and nothing to renew.
- **Use the access token for sign-in.** The page asks for the access token, as it did before passwords existed. It keeps the token for that browser tab only, so each new tab asks again.

To change your choice later, open **Settings**, choose **All accounts** and find **Sign-in for this page**, after **Appearance**:

- **Sign-in method** switches between **Password** and **Access token**. Switching to a password asks for the new one. Switching to the access token removes the password and signs out every browser.
- **Change password** sets a new one, and signs out every other browser. Signed in with the access token? Leave the current password empty.
- **Sign out of this browser** ends the sign-in here.

With a password:

- Forgot it? Choose **Use the access token instead**, paste the token, then set a new password in **Settings** without the old one.
- After five wrong passwords, the page makes you wait before the next try, longer each time, up to 15 minutes.

On a [trusted network](#skipping-the-token-on-your-own-network), the page lets you in without asking. To sign in from other devices with a password, choose **Password** under **Sign-in method**.

The choice, and the password as a scrypt hash (never the password itself), are kept in `web-login.json`, in the folder that holds the CLI's sign-ins (`./data/auth` with Docker). Delete that file to start over: the page then asks how you want to sign in again.

The access token still works as before for scripts, which send it as `Authorization: Bearer`, and the desktop app uses it without asking. Without a token there is nothing to sign in to, and the page does not ask.

## Manage accounts

Open the account menu at the top of the sidebar and choose **Manage accounts**. Each row shows what that account is doing. Use its switch to pause or resume just that account. To [add another account](/guide/accounts/multiple-accounts#in-the-desktop-app), choose **Add account**.

- **Sign in again** renews the selected account. If you sign in as someone else, Lurkloot keeps the original sign-in.
- **Remove** deletes the local sign-in first. If you see a cleanup warning, some settings, progress or history may remain on the device running Lurkloot. It leaves the account on Twitch or Kick intact.
- **Pause all** remembers which accounts were running, even across a restart. **Resume all** starts those accounts again. If you resume the last remembered account by hand and then pause it again, the next *Resume all* leaves it paused and clears the selection. With no selection, *Resume all* starts every signed-in account.

## Settings for one account or all

Each Twitch or Kick account has its own settings. At the top of Settings, choose whose you are changing:

- **Your username,** or Twitch or Kick if Lurkloot does not know it yet: the account you are viewing. These are the settings for choosing and claiming drops, its Watchlist and game lists, and Twitch extensions. To edit another account, switch to it in the sidebar.
- **All accounts:** what every account shares, such as notifications and the daily pause.

Searching looks in both, and each result says whose setting it is.

**Reset settings**, at the bottom of the page, puts back the defaults of what you chose at the top: one account, or what all accounts share. Resetting an account clears its Watchlist, game lists, and pinned and excluded campaigns, but leaves its farming on or off. Resetting **All accounts** clears where your alerts are sent too, such as a Discord webhook, but leaves each account's own settings, the language and the theme alone.

## What is different from the popup

- No tab settings, no auto-start and no in-page panel. The CLI has no browser.
- The app remembers language and appearance per browser by default. You can [share these choices across browsers](/guide/headless/config#runtime-storage).
- Activity has no Diagnostics tab. To save diagnostics for a bug report, see [Report a problem](/guide/troubleshooting/report-a-problem#from-the-cli).

## Opening it from another machine

By default the app only answers on the machine it runs on. To reach it from elsewhere:

- An access token is required, unless you [trust your own network](#skipping-the-token-on-your-own-network). `serve` will not listen on other addresses without one of the two, unless you [turn the check off](#turning-the-check-off). Set the token in `LURKLOOT_SERVE_TOKEN` (at least 16 characters).
- Start it with `--host 0.0.0.0` (or the address the proxy connects to), plus the token. Docker already does this. Left on its default address, `serve` turns away requests that arrive under another name, so the app will not load through a proxy.
- Put it behind a reverse proxy that serves HTTPS, such as Caddy or Traefik, so the token and your password are never sent in the clear. With nginx, add `proxy_set_header Host $http_host;`.
- Keep the plain HTTP port itself closed to other machines, for example with a firewall, so the only way in is through the proxy.

Do not expose it to the internet without HTTPS and a token. Anyone who can use it can change your settings and sign-ins, and see your Twitch reward codes.

## Skipping the token on your own network

List the devices that need no token in `LURKLOOT_SERVE_TRUSTED_NETWORKS`, as addresses or ranges separated by commas:

```bash
LURKLOOT_SERVE_TRUSTED_NETWORKS="192.168.1.0/24" lurkloot serve --host 0.0.0.0
```

Then open the app by the machine's IP address, such as `http://192.168.1.10:8420/`.

Every device in that range can change your settings, sign you in or out, and see and redeem your Twitch [reward codes](/guide/farming/twitch-reward-campaigns#code-rewards), so only list a network where you trust everyone. Over plain `http://`, a code you show also crosses the network unencrypted. To see codes from another device, use a reverse proxy with HTTPS.

- Use the IP address, not a name such as `nas.local`. Under a name the app still needs the token.
- Through a reverse proxy the app still needs the token. Do not list the proxy's own address.
- Set a token as well if you also open the app from elsewhere. Devices outside the list are asked for it, or turned away if there is none.

With Docker Compose, add the variable as a line in `.env` next to the token. Your `compose.yaml` passes it on only if `environment:` has this line, so add it there if it is missing:

```yaml
    environment:
      LURKLOOT_SERVE_TRUSTED_NETWORKS: ${LURKLOOT_SERVE_TRUSTED_NETWORKS:-}
```

You can download the current `compose.yaml` instead, which has the line, but keep a copy of yours first: downloading replaces the file and loses edits such as ports, volumes or a pinned version. Either way, change `"127.0.0.1:8420:8420"` to `"8420:8420"` under `ports:`, then run `docker compose up -d` again. If the app still asks for the token, Docker is hiding your devices' addresses, which Docker Desktop and rootless Docker can do. Keep using the token there: listing Docker's own address would let in everyone who can reach the port.

## Turning the check off

To need no token from anyone, set `LURKLOOT_SERVE_INSECURE=1`:

```bash
LURKLOOT_SERVE_INSECURE=1 lurkloot serve --host 0.0.0.0
```

The app then also opens under a name such as `nas.local`, and through a reverse proxy. Any token or list of trusted devices you set is ignored.

Anyone who can reach that address can change your settings, sign you in or out, and see and redeem your Twitch reward codes, and a harmful web page you visit may be able to as well. List your own network instead if you can. Use this only when something else controls who gets in, such as a proxy with its own sign-in, and never open the port to the internet.

With Docker Compose, add the line to `.env` and change the port as described above.
