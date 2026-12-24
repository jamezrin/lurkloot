---
title: Run the CLI with Docker
description: Start Lurkloot in Docker, with or without its web app, and keep it running.
sidebar:
  order: 2
---

The image is `ghcr.io/jamezrin/lurkloot-cli`, for `amd64` and `arm64`. Everything it keeps (settings, sign-in, progress and history) goes in the folder you mount at `/data`.

## With the web app (recommended)

This runs `lurkloot serve` with Docker Compose, so you can manage Lurkloot from a browser page.

```bash
mkdir lurkloot && cd lurkloot
curl -fsSLO https://raw.githubusercontent.com/jamezrin/lurkloot/main/packages/cli/compose.yaml
echo "LURKLOOT_SERVE_TOKEN=$(openssl rand -hex 32)" > .env
docker compose up -d
```

Open `http://127.0.0.1:8420` on the same machine. The first time, it asks how you want to sign in: with a password you create, or with the access token, the value after `LURKLOOT_SERVE_TOKEN=` in `.env`, in each new tab. See [Signing in](/guide/headless/app#signing-in). Then sign in to Twitch and Kick from the **Accounts** page: click **Add an account** at the top of the sidebar. See [The CLI web app](/guide/headless/app).

Your data is in `./data`.

If you mount your own folder, mount the whole folder at `/data`, not only the sign-in file. Lurkloot replaces that file each time it changes, which a single mounted file does not allow.

To open it from your other devices, see [Opening it from another machine](/guide/headless/app#opening-it-from-another-machine). Two more variables for `.env` decide who needs the token:

- `LURKLOOT_SERVE_TRUSTED_NETWORKS` lists devices that do not need it. See [Skipping the token on your own network](/guide/headless/app#skipping-the-token-on-your-own-network).
- `LURKLOOT_SERVE_INSECURE=1` removes the check for everyone. Read [Turning the check off](/guide/headless/app#turning-the-check-off) before you use it.

## Alerts

To send alerts to Discord, ntfy, Telegram or your own webhook, add the [variables of that service](/guide/settings/notifications#in-the-cli) as lines in `.env`, then run `docker compose up -d` again. For Discord:

```bash
LURKLOOT_DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/…
```

If you downloaded `compose.yaml` before Lurkloot could send to ntfy, Telegram or a webhook, add the lines for the services you use under `environment:` in yours:

```yaml
    environment:
      LURKLOOT_NTFY_TOPIC_URL: ${LURKLOOT_NTFY_TOPIC_URL:-}
      LURKLOOT_NTFY_ACCESS_TOKEN: ${LURKLOOT_NTFY_ACCESS_TOKEN:-}
      LURKLOOT_TELEGRAM_BOT_TOKEN: ${LURKLOOT_TELEGRAM_BOT_TOKEN:-}
      LURKLOOT_TELEGRAM_CHAT_ID: ${LURKLOOT_TELEGRAM_CHAT_ID:-}
      LURKLOOT_WEBHOOK_URL: ${LURKLOOT_WEBHOOK_URL:-}
```

You can download the current `compose.yaml` instead, but keep a copy of yours first: downloading replaces the file and loses edits such as ports, volumes or a pinned version. You can also set everything in the web app instead. See [Send alerts to other apps](/guide/settings/notifications).

To stop Lurkloot from [checking for new versions](/guide/headless/config#checking-for-new-versions), add `LURKLOOT_UPDATE_CHECK=0` there the same way. A `compose.yaml` from before this setting does not pass it on. With one, add `LURKLOOT_UPDATE_CHECK: "0"` under `environment:` in that file instead.

## Without the web app

Sign in first:

```bash
docker run --rm -it -v "$PWD/data:/data" ghcr.io/jamezrin/lurkloot-cli:latest auth twitch browser-login
docker run --rm -it -v "$PWD/data:/data" ghcr.io/jamezrin/lurkloot-cli:latest auth kick device-login
```

Then start it in the background:

```bash
docker run -d --name lurkloot --restart unless-stopped \
  -v "$PWD/data:/data" ghcr.io/jamezrin/lurkloot-cli:latest
```

The first command creates `data/config.json` with every setting and a comment on each. See [Sign in to the CLI](/guide/headless/sign-in) and [CLI settings](/guide/headless/config).

## Watching what it does

```bash
docker compose logs -f
```

Without Compose, use `docker logs -f lurkloot`.

## Updating

Lurkloot [tells you when a newer version is out](/guide/headless/overview#new-versions). To get it:

```bash
docker compose pull && docker compose up -d
```

Without Compose, pull the image, then remove and start the container again with the same `-v` folder. Your settings and sign-in are kept. The first start of a new version copies your progress and history into a folder for each account and leaves the old files as they were. If you go back to 1.x, it reads the local progress and history from before the upgrade. It cannot read later changes saved by 2.0. Sign in again and, if needed, [put your old `config.json` back](/guide/headless/config#an-older-file).

## Choosing a version

The part after the colon in the image name, the tag, decides which version you get:

| Tag | What you get |
| --- | --- |
| `latest` or `main` | The newest release. Use this unless you have a reason not to. |
| `v2` | The newest 2.x release. It never moves to version 3. |
| `v2.0` | The newest 2.0.x release, so only fixes. |
| `v2.0.0` | That release, and nothing newer. |
| `latest-rc` | The newest release candidate: the next release while it is still being tested. |
| `v2.0.0-rc` | The candidate for that release. |
| `develop` | The newest development build. It changes often and can break. |

With Compose, change the tag in the `image:` line of `compose.yaml`, then update as above.

Tags without the `v`, such as `1.25.0`, `1.25` and `1`, stop at version 1.25. If you use one, switch to `latest` or to a tag from the table to keep getting updates.

## More than one account

Keep one container, one port and the same `/data` folder. Choose **Add account** in the [web app](/guide/accounts/multiple-accounts#in-the-desktop-app), or run the sign-in command again as a different user. For example, with Compose, run

```bash
docker compose run --rm lurkloot auth twitch browser-login
docker compose run --rm lurkloot auth status
```

For Kick, replace `auth twitch browser-login` with `auth kick device-login`. Without Compose, repeat the [sign-in command above](#without-the-web-app) with the same volume. The running container picks up the new account.

All accounts share the connection. Twitch and Kick can see this and may take action against the accounts.
