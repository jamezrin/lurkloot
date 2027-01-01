# LurkLoot for Android (alpha)

The APK runs the CLI and its app UI on the phone. No Termux, separate server,
or desktop connection is needed. It uses the CLI's HTTP transport for Twitch
and experimental Kick support. For Kick, sign in to the official Kick app,
choose **Add an account** → **Kick** → **Sign in to Kick** → **Get a code**
and tap **Open link**. Confirm the matching code in Kick and return to LurkLoot.
Never share the QR code or link. Kick may reject requests. Live approval and
reward credit still need testing. File import and downloads are untested.

## Before a production release

- Review the origin and build process of the bundled Node runtime. Verify every
  native library and the packaged APK on both 4 KB and 16 KB page devices.
- Test live Twitch sign-in, reward progress and battery use on physical ARM64
  phones using the screen-off test below. Include an overnight run and recovery
  after network loss or Android stopping the service.
- Verify Kick TV approval, reconnects, progress and claims with a test account.
  Check file import and downloads on the phone.
- Review local sign-in protection and notification privacy. Decide whether to
  add Keystore encryption before asking people to use their main accounts.
- Test Alpha upgrades on a disposable emulator with test accounts. Snapshot
  it before installing a candidate over stable. If the candidate is abandoned,
  restore the snapshot or install a corrected Alpha with the same or higher
  version code. The older stable APK may be a downgrade. Uninstalling clears data.
- Verify an upgrade between published APKs. Keep any future production package
  and key separate from the Alpha. Review the service declaration if targeting Play.

## Download and update

Open the [latest GitHub release](https://github.com/jamezrin/lurkloot/releases/latest)
and download `lurkloot-android-<version>.apk`. Releases before Android support
have no APK. Until the first release, use the test build below.

The signed Alpha checks the latest stable release when brought to the foreground
at most once a day. Choose **Check for updates** in the menu to check now.
Choose **Download APK** to open the file in your browser. Open the download and
choose **Update**. The app never installs packages itself. Test and local debug builds
have different package IDs and omit the checker.

## Download a test build

Sign in to GitHub and open the latest successful **Android test APK** run in the
[PR checks](https://github.com/jamezrin/lurkloot/pull/1378/checks). Download
**lurkloot.apk** from the **sign** job summary within 14 days. The unsigned
intermediate artifact is for CI only.

**LurkLoot Test** installs alongside **LurkLoot Alpha**. Keep Alpha installed
to preserve its accounts and settings, including earlier PR installs labelled
Alpha. Stop Alpha before farming the same account in Test. Sign in once in
Test, then choose **Update** for a build with the same or a higher base version.
For example, Android cannot replace 1.26.0-test.10 with 1.25.0-test.20. The
run number only changes the display name. Keep Test installed and wait for a
compatible build to preserve its data. Uninstalling clears it. Use a test account and
install only builds whose changes you trust. PR authors can change Test builds.

## Signing for maintainers

| Build | Application ID | Environment | Key alias |
| --- | --- | --- | --- |
| Release candidate and stable | `com.jamezrin.lurkloot.alpha` | `android-alpha` | `alpha` |
| Same-repository PR and manual | `com.jamezrin.lurkloot.test` | `android-test` | `test` |

Restrict the Alpha environment to the default branch (`develop`) with required
maintainer review. GitHub runs `pull_request_target` there even when the release
PR targets `main`. Inspect the candidate commit and workflow before approving.
Never allow PR merge refs into that environment. Keep the keys in
their respective environment secrets only. See [release setup](../../RELEASING.md#android-alpha).
Back up both PKCS#12 keys and passwords securely. Losing a key breaks updates
for that channel. Forks build without signing.

The signing job has no checkout and verifies the ID, version and certificate.
Version codes use `major * 1000000 + minor * 1000 + patch`. Test version names
end in `-test.<run number>`. Certificate SHA-256 fingerprints are

- Alpha — `34ffd556a3472d08a1c08e2fbb19e405a42018ebde083e7ac6a83058cae0e453`
- Test — `d03fff8acc98dfb1fd52ba3376cc6a11a12bcf3b2be67337bb283fc8c7e11229`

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
Android 10+ on ARM64 and x86-64 with a recent System WebView. The build
checks the packaged libraries for 16 KB ELF and ZIP alignment. To repeat
the check on a downloaded build, run `bash packages/android/check-pages.sh path/to/lurkloot.apk`
from the repository root.

The build downloads the pinned [digidem Node mobile runtime](https://github.com/digidem/nodejs-mobile/releases/tag/v24.20.0-0)
and verifies its SHA-256. This third-party native binary has not been audited.
The build runs smoke.mjs against a temporary copy of the bundled CLI with
a simulated Kick TV approval and account check. It verifies the local APK signature. Keep build/debug.p12 for local
upgrades. This is a test key with a public password. Use these builds only for testing.

## Background controls

Open LurkLoot and allow notifications. To change permission later, open the
menu at the top left and tap **Notifications**.
Expand the farming notification for controls. Tap the notification to return
to the app. Leaving the app keeps the service running.

- The notification reports the first active channel, its platform and the
  number of other watches. For timed rewards it shows reported minutes and a
  progress bar for that channel. With several accounts, the expanded
  notification lists each one by platform (a second account on a platform is
  numbered, never named by its login) with its channel and reward minutes, or
  what it is doing.
  Status refreshes every 15 seconds while Android lets the process run.
- **Pause all** uses the CLI's account switches. **Resume all** restores
  the accounts paused together, or starts signed-in accounts when no selection
  is saved. Pausing keeps the service running. A partial result keeps the
  remaining count visible. Tapping the action again runs a new command on
  the current selection. Use **Accounts** for individual changes.
- **Stop** in the notification ends the service. You can also choose
  **Stop LurkLoot** in the menu and confirm. Reopen the app to start it
  again. Swiping the notification away leaves the service running.
- If Android stops background work, open LurkLoot and tap **Retry** when
  available.

## Screen-off test

1. Open LurkLoot Alpha and allow notifications. Opening the app starts the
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

For a longer test, leave the phone unplugged and locked for more than six
hours. Check the Activity timeline and Twitch inventory after unlocking.

The sideloaded Alpha declares a [specialUse foreground service](https://developer.android.com/develop/background-work/services/fgs/service-types#special-use)
for continuous, user-started watch sessions. The [six-hour data sync limit](https://developer.android.com/develop/background-work/services/fgs/timeout)
does not apply to this type. Google Play would review the declared use case
before distribution. Android can still suspend network access during
[Doze](https://developer.android.com/training/monitoring-device-state/doze-standby).
There is no boot receiver or automatic restart. Uninterrupted
operation is not guaranteed.

### When the phone may sleep

With the screen off and no charger, Android suspends the CPU within seconds. A
foreground service does not prevent that, and every Node timer stops with the
CPU, watch heartbeats included. The service therefore holds one partial wake
lock (`WAKE_LOCK`, granted at install without a prompt) while an account is
watching a channel. `WakePolicy.java` decides, from the status the
service reads every 15 seconds:

| State | Wake lock |
| --- | --- |
| Starting, or just resumed or signed in | 3 minutes. Resuming or signing in again within 10 minutes gets no new hold |
| An account is watching | 5 minutes, renewed by every status |
| On, but nothing to watch, a scheduled pause, a failure or a refused sign-in | Ends at its time limit. Then 90 seconds for each alarm, to look again |
| Status cannot be read | The same, unless every account was off or without a sign-in before. Then no alarm is set |
| Every account off or without a sign-in | Released at once, no alarm |
| Stopped or killed | Ends with the process |

Each hold has a time limit, so a hang cannot drain the battery. The alarm is
inexact and allowed in Doze. It is set 10 minutes ahead and usually arrives
within 20, but Android promises no limit, least of all in Doze. It needs no
permission and cannot restart a stopped engine. The cost is that the CPU does
not suspend while farming. It idles most of that time. There is no Wi-Fi lock
and no request to ignore battery optimization. The screen stays off.

Google Play's [Android vitals](https://developer.android.com/topic/performance/vitals/excessive-wakelock)
call more than two hours of partial wake lock a day excessive, and an app's
visibility there can suffer from it. The APK is not on Google Play today.

## Phone layout

On narrow screens the bottom bar opens Queue, Games, Watchlist and Settings.
Tap the menu at the top left to open the drawer with accounts, Completed, Activity
and service controls. Choose a page, tap the X or tap outside to close it. Your desktop sidebar preference stays intact.

<img src="screenshots/drawer.png" width="300" alt="Navigation drawer over the queue" />
<img src="screenshots/settings.png" width="300" alt="Phone settings with campaign priority below its description" />
<img src="screenshots/rewards.png" width="300" alt="Rewards to farm with the options below the full-width grid" />
