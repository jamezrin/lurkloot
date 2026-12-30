# @lurkloot/app-ui

The full-window app UI for `lurkloot serve`: the extension popup's own views
(Queue, Completed, Games, Watchlist, Activity, Settings) in a window-sized
frame, plus an Accounts page for signing in and for managing each account, all over the CLI's HTTP control
plane. A header across the window holds what is being farmed and the farming
switch. The sidebar starts with the account shown, whose menu lists all accounts with
their status and opens Accounts. The sidebar collapses to icons and
remembers the choice. In a
window at least 1280px wide, Queue, Games and Completed are cards on one Drops
page, side by side when there is room; a narrower window keeps the popup's
separate views. It is a static bundle; nothing in it farms.

## What it talks to

Every request goes to the same origin, under `/v1`
([control plane reference](../cli/README.md#control-plane-serve)):

- `GET /v1/accounts`: the accounts, their sign-in state and what each is doing.
- `POST /v1/accounts/<id>/messages`: the popup's `RuntimeMessage`s. Each account
  has its own engine for its platform, so the app sends a message to the account
  it is about and joins the answers into one snapshot. A setting that each
  account has for itself goes to the account it was changed for, and a shared
  one is sent once. The snapshot is polled every five seconds, and more often
  just after an action, as the popup does, and not at all while the page is
  hidden. Start and stop farming is the status
  strip's switch (`setAutomation`). Settings changes are saved to the CLI's
  `config.json`.
- `/v1/accounts/<id>/sign-in/...` for an account, `/v1/accounts/sign-in/...`
  to add one, `DELETE /v1/accounts/<id>`, `pause-all`, `resume-all` and `/v1/accounts/<id>/logout`: Twitch browser
  sign-in (recommended), Twitch device code, Kick TV link (a QR code to scan in
  the Kick phone app), import of the extension's credentials file, sign-out.

A platform can have several accounts, and the app shows one of them at a time. It
remembers the one viewed last, on this client only; serve farms them all whichever
it is. **Add account** in the sidebar menu opens the Accounts page. The form takes the platform and the settings to
start with, the defaults or a copy of another account's, and then shows the ways
to sign in. The account it adds becomes the one shown, unless another was picked
meanwhile.

The Settings page has a switch between the account shown and All accounts. It
opens on the account, a search covers both, and Reset settings acts on the one
chosen.

The app shows CLI farming settings, including controls and live status for
NoPixelV and Alienware Arena. Activity pages through the CLI's history kept by
`run` and `serve`, groups events by farming session, and can clear the history.
The CLI offers recent diagnostics through its separate export.

The host chooses how to store UI preferences.

- The browser defaults to `localStorage`. The desktop app and a CLI configured with
  `"uiPreferences": "server"` advertise `serverPreferences` on the session. After authentication,
  the app loads `/v1/preferences` before mounting the frame and sends only changed keys.
  See [runtime storage](../cli/README.md#runtime-storage).
- Both keep the access token in `sessionStorage` only.

The app never stores or shows a Twitch or Kick token. The pasted Twitch
address is cleared from the input as soon as it is sent.

## Running it in development

Start a serve, then the app with a dev proxy in front of it. Serve keeps
running, so start the app in a second terminal:

```bash
# terminal 1
pnpm build:cli
pnpm cli serve                # http://127.0.0.1:8420
```

```bash
# terminal 2
pnpm dev:app                  # http://127.0.0.1:5173
```

Open http://127.0.0.1:5173. Vite forwards `/v1` to serve unchanged, so the
page and the API share an origin and serve's Host and Origin checks pass.
Point it at another serve with `LURKLOOT_SERVE_URL`:

```bash
LURKLOOT_SERVE_URL=http://127.0.0.1:8431 pnpm dev:app
```

If serve was started with `LURKLOOT_SERVE_TOKEN`, the app asks for the token
on its first request and keeps it for the tab.

To work on the UI without a CLI, Twitch or Kick:

```bash
pnpm dev:app:fixture
```

That answers `/v1` from `fixture/controlPlane.ts`: the popup's demo campaigns
and a simulated sign-in that stores nothing. It starts with two Twitch accounts,
one of which has to sign in again, and one Kick account. Set
`LURKLOOT_FIXTURE_ACCOUNTS=none` to start with none, and `LURKLOOT_FIXTURE_TOKEN`
to make the fixture require a bearer token too. `LURKLOOT_FIXTURE_UPDATE=9.1.0`
shows the notice that a newer version is out. The top of the file says how to
sign in as somebody else, or be refused.

## Building

```bash
pnpm build:app                # packages/app-ui/dist
```

The bundle uses relative asset paths. `pnpm build:cli` builds it and copies it
to `packages/cli/dist/app`, where `lurkloot serve` serves it at `/` (see the
[CLI README](../cli/README.md#the-app)). The Docker image ships it the same way. That copy step
also compresses each text file, and serve sends the compressed copy.

## Tests

```bash
pnpm --filter @lurkloot/app-ui test
```

The tests run the adapter, the token prompt, polling, the Accounts flows and
the capability gating against the fixture control plane, which account each
setting is shown for and saved to, and that nothing of one account shows under
another while the user switches.
