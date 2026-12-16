# LurkLoot for Android (alpha)

The APK runs the CLI and its app UI on the phone. No Termux, separate server,
or desktop connection is needed. It targets Twitch through the CLI's HTTP
transport. Kick remains visible in the shared UI, but its device login requires
impit, which this APK does not ship. File import and downloads are untested.

## Download a test build

Sign in to GitHub and open the **Android test APK** check on the pull request.
Open the workflow run summary and download **lurkloot.apk**. The download
expires after 14 days. Each run creates a fresh signing key. To switch builds,
uninstall the previous APK first, which clears accounts and settings.

## Build and install

Use Linux x86-64, JDK 21, Node 24, pnpm, curl, zip and unzip. Install Android
SDK platform 36, Build Tools 36.0.0, NDK 27.3.13750724 and platform-tools.
Set ANDROID_HOME if the SDK is outside ~/Android/Sdk. From the repository root run

```sh
pnpm install --frozen-lockfile
pnpm --filter @lurkloot/android build:apk
adb install -r packages/android/build/lurkloot.apk
```

You can also transfer the APK to your phone and open it there. It supports
Android 10+ on ARM64 and x86-64 with a recent System WebView. Use a 4 KB
page-size device for the experiment. The bundled libnode has 4 KB alignment.

The build downloads the pinned [AtFlun Node mobile runtime](https://github.com/AtFlun/nodejs-mobile/releases/tag/v24.19.0)
and verifies its SHA-256. This third-party native binary has not been audited.
The build runs smoke.mjs against a temporary copy of the bundled CLI with
empty accounts and verifies the APK signature. Keep build/debug.p12 for local
upgrades. This is a test key with a public password. Use these builds only for testing.

## Background controls

Open LurkLoot and allow notifications. If notifications are disabled, tap
**Enable farming notifications** in the top bar to open Android settings.
Expand the farming notification for controls. Tap the notification to return
to the app. Leaving the app keeps the service running.

- The notification reports the first active channel and the number of other
  watches. For timed rewards it shows reported minutes and a progress bar.
  Status refreshes every 15 seconds while Android lets the process run.
- **Pause all** uses the CLI's account switches. **Resume all** restores
  the accounts paused together, or starts signed-in accounts when no selection
  is saved. Pausing keeps the service running and uses background time.
- **Stop** ends the service. Reopen the app to start it again. Android may
  let you swipe the notification away, which leaves the service running.
- If Android stops background work, open LurkLoot and tap **Retry** when
  available. Android's time limit still applies.

## Screen-off test

1. Open LurkLoot and allow notifications. Opening the app starts the
   service. The notification indicates the service is running, even if signed out.
2. Use **Sign in to Twitch** and follow the browser flow. Paste the redirect
   address only in LurkLoot and clear your clipboard afterward. Use a test
   account. The embedded CLI stores its credentials in private app files with
   backups disabled. There is no additional Android Keystore encryption.
3. Choose an active campaign and confirm progress while the screen is on.
   Record the progress in Twitch's inventory, battery level and time.
4. Unplug the phone, lock it for 30–60 minutes, then compare inventory progress
   and battery level. Check Activity for interruptions. Repeat on mobile data
   if needed. Avoid running another farmer on that account during the test.
5. Use **Stop** in the notification or app to end the session. Reopen to start
   again. Settings persist. Uninstalling clears the local CLI store.

The foreground service uses [dataSync](https://developer.android.com/develop/background-work/services/fgs/timeout).
On Android 15+ its background allowance is six hours per 24 hours, reset when
the app returns to the foreground. Android can also suspend networking in
[Doze](https://developer.android.com/training/monitoring-device-state/doze-standby).
There is no wake lock, boot receiver or automatic restart. This experiment
cannot establish uninterrupted 24/7 operation.

## Phone layout

On narrow screens the sidebar opens over the page. Select a destination or
tap outside the menu to close it. Your desktop sidebar preference stays intact.

<img src="screenshots/drawer.png" width="300" alt="Navigation drawer over the queue" />
<img src="screenshots/settings.png" width="300" alt="Phone settings with campaign priority below its description" />
