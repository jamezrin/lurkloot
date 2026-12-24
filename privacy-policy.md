# Lurkloot Privacy Policy

Last updated: December 24, 2026

Lurkloot does not send user data to the developer or analytics services, and does not sell user data. It contacts platforms and opt-in reward providers only to perform the requested farming actions. The CLI, desktop app and Android alpha also check GitHub for new versions, and can send alerts to Discord, ntfy, Telegram or a webhook the user sets up.

## Local Storage

The extension stores its settings, scheduler state, campaign progress, managed-tab identifiers, and a compact diagnostic event log locally in the user's browser using extension storage. It also stores a short-lived Twitch "Client-Integrity" token bundle so it can replay the same page-issued headers Twitch requires when claiming a drop; this bundle expires and is refreshed from the user's own Twitch page traffic. All of this data remains on the user's device and is not sent to the developer or to any third-party or analytics service.

The diagnostic event log records the extension's own activity — campaign and reward names and ids, channel names, managed-tab identifiers, reason codes and timings — so a problem can be diagnosed after the fact. It is bounded and pruned automatically, it never contains passwords, cookies or session tokens, and it can be turned off or cleared at any time in the extension. The extension never uploads it. The activity view offers a "Copy log" button that places its contents on the user's clipboard; where the user then pastes it is entirely the user's choice.

The desktop app and CLI store Twitch and Kick sign-ins on the device running Lurkloot. Each account has its own settings, progress, activity and diagnostics. When a user imports a sign-in through the web app, the browser sends the contents of the entire credentials file to the CLI instance serving that page. It imports only the selected platform’s sign-in. Removing an account deletes its local sign-in first. Lurkloot then tries to delete its settings and stored data. If either step fails, Lurkloot warns the user and some data may remain in the current store. Files left by older versions and user-made backups can still contain account data.

The Android alpha runs the CLI on the phone. It keeps sign-ins and account data in private app files with Android backup disabled. It does not separately encrypt sign-ins with Android Keystore. The farming notification can show the current channel and progress on the lock screen, depending on the phone's notification settings.

## Platform Access

Lurkloot accesses Twitch and Kick only to provide its core drops-farming functionality: detecting campaigns, checking progress, sending tabless watch heartbeats or managing visible muted watch tabs, and claiming eligible rewards. It also has access to Twitch's video CDN (`ttvnw.net`): when the HLS watch heartbeat is selected, tabless watching requests playlist and media-segment headers from that CDN so progress can advance; it does not download or play the video. It may also contact Twitch's static CDN (`jtvnw.net`) for campaign and channel artwork, Twitch CDN (`twitchcdn.net`, including Kasada) for related first-party services and an explicit CLI credential export, Amazon IVS (`live-video.net`) for Kick livestream and Twitch player media infrastructure, and Twitch Extensions hosts (`ext-twitch.tv`) for extension-adjacent farming surfaces. The extension acts entirely within the user's existing logged-in browser session.

To authorize requests inside that session, the extension reads certain session values on the user's own device:

- On Twitch, it reads the `auth-token` and `unique_id` cookies and attaches them to Twitch's own API (`gql.twitch.tv`) requests, exactly as the Twitch web client does. It also captures the short-lived `Client-Integrity` token that the user's logged-in Twitch page already sends, and replays it when claiming drops.
- On Kick, it reads the `session_token` from the Kick page context and uses it as a bearer token for Kick's own API (`web.kick.com`).

These values are used only to talk to each platform's own API as the logged-in user. The extension never asks for the user's password. These platform session values are not sent to the developer, analytics services, or optional reward providers. The Kick session token is not persisted; the Twitch integrity bundle is stored only transiently and expires.

The one exception is **Settings → Export credentials**, which exists so the user can sign in to Lurkloot’s desktop app or command-line version. Only after the user starts the export and confirms it does the extension read the Twitch `auth-token` and `unique_id` cookies, Twitch's Kasada session cookie (`KP_UIDz-ssn`, from `k.twitchcdn.net`) and the Kick `session_token`, and save them as a JSON file on the user's device. The extension never sends that file anywhere. Anyone holding it can use those sessions, so the user should keep it private and never attach it to a bug report.

## Optional Twitch Reward Providers

NoPixelV and Alienware Arena support are off by default. Enabling either requires an optional permission for its site: `nopixel.streamingtoolsmith.com` for NoPixelV and `alienwarearena.com` for Alienware Arena. The extension contacts the enabled provider directly to check reward progress and perform earning actions. For Alienware Arena, it also reads Arena's public list of live streamers, without Arena cookies.

Fortnite support is paused because Twitch removed the Fortnite extension. While it is paused, the extension does not contact Fortnite's service, even if the user had enabled it before.

Twitch issues an extension-scoped viewer authorization for the selected channel. The extension sends that authorization to the corresponding provider, as the provider's normal Twitch client does. Depending on account linkage, the provider can identify the viewer and update its reward records. Twitch/Kick login cookies are not sent to these providers. Provider authorizations and vendor device/session properties remain in memory; they are never persisted, exported, logged or included in popup messages. Disabling a provider, revoking access or losing the Twitch session stops its transport.

Lurkloot does not operate a relay or collect provider activity remotely. Each platform/provider handles requests under its own privacy policy.

## Desktop App and CLI Updates

The desktop app checks GitHub for a new version shortly after it starts and every few hours, and downloads an update from there only when the user chooses to install it. These requests carry no account details, settings or farming activity. As with any web request, GitHub sees the IP address they come from, and GitHub's own privacy policy applies. The user can turn the checks off in the app's tray menu. The portable Windows version does not check for updates.

While it runs, the headless command-line version (CLI) asks GitHub for the latest release up to three times a day, so that its log and web app can say when a newer version is out. It never downloads or installs one. The request contains no account details, settings, farming activity, cookies or identifier of the installation, and not which version is running. As with any web request, GitHub sees the IP address it comes from, and GitHub's own privacy policy applies. The time of the last request and the versions it found are kept with the user's other Lurkloot data. Where that data does not survive a restart, such as in a container without a volume, it asks again after each start. The user can turn the check off with `"updateCheck": false` in `config.json` or `LURKLOOT_UPDATE_CHECK=0` in the environment, and then no request is sent. The browser extension never makes this request.

## Android App Updates

The signed Android alpha checks GitHub for the latest release when you open the app, at most once a day automatically. You can also check from the menu. The request sends no account details, settings or farming activity. GitHub sees your IP address. If you choose to download an update, the app opens the APK link in your browser. Android asks before installing it.

## Alerts to Other Services (CLI, Desktop and Android)

The browser extension sends no alerts to other services. The headless command-line version, which the desktop app also runs, can send reward and "no drops left" alerts to a Discord channel, an ntfy topic, a Telegram chat or a web address of the user's choice, but only to the ones the user sets up in its configuration, its environment or the app.

Each message carries the alert's title and text (the reward, campaign or platform it is about), the platform and, when known, the Twitch or Kick username, which is visible to anyone who can read the messages there. On Discord, ntfy and Telegram, a drop reward alert also carries the game and when the campaign ends. On Discord and ntfy, reward and Kick daily challenge alerts also carry an image URL. The web address receives none of those additions. No alert includes credentials, settings or diagnostics.

Discord's, Telegram's and ntfy.sh's own privacy policies apply to the messages they receive. A server of the user's own, or a web address the user enters, handles them as its operator decides. On ntfy.sh, anyone who knows the name of an unprotected topic can read its messages.

The addresses and tokens the user enters for this are sent only to the service they belong to, as part of each request. Otherwise they stay on the user's machine: they are left out of settings exports and diagnostic reports.

## Remote Code

The extension does not use remote code. All extension code is included in the installed extension package.

## Contact

For privacy questions about Lurkloot, contact the developer at jaime@jamezrin.name.
