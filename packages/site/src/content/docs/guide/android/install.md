---
title: Try Lurkloot on Android
description: Install and update the signed APK, sign in to Twitch and control farming from your phone.
sidebar:
  order: 1
---

The Android alpha farms Twitch drops on the phone itself. You can turn off your computer. You don't need Termux, Docker or a separate server.

Use a test account. The app keeps your sign-in in private files on your phone with backups disabled, without extra encryption through Android Keystore. Kick support is experimental. Live approval and drop progress still need testing.

## Check your phone

You'll need Android 10 or later, a 64-bit ARM or x86 device and an up-to-date Android System WebView. The APK is built for both 4 KB and 16 KB memory pages.

## Install the signed APK

1. Open the [latest GitHub release](https://github.com/jamezrin/lurkloot/releases/latest) on your phone.
2. Under *Assets*, download `lurkloot-android-<version>.apk`. Older releases may have no APK. You don't need a GitHub account for release downloads.
3. Open the APK on your phone and follow the installation prompts. If Android asks, allow the app you used to open the APK to install it. You can turn that permission back off afterwards.
4. Open *LurkLoot Alpha* and allow notifications. The notification means the app is running, even before you sign in.

## Start farming

Stop any other copy of Lurkloot farming the same account. Choose **Sign in to Twitch** and follow the browser prompts. Paste the full redirect address only into Lurkloot, then clear your clipboard. That address contains your sign-in.

If you already exported your sign-in from the extension, use **Import from the extension** and tap **Choose file**. Select the JSON file in Android’s document picker. Delete the file after importing it.

Use **Queue** to see what's farming and **Games** to choose priorities. Tap the menu at the top left to open your accounts and **Activity**. Choose a page, tap the X or tap outside the menu to close it. Turn the phone sideways and the bar of pages moves to the side, so more of each page fits on the screen.

### Try Kick

1. Sign in to the official Kick app on your phone.
2. In Lurkloot, open the menu at the top left and choose **Add an account** → **Kick** → **Sign in to Kick**.
3. Under **Link with a TV code**, tap **Get a code**, then **Open link**. Confirm the matching code in Kick. You can also scan the QR code with another phone signed in to Kick. Keep the link and code private.
4. Return to Lurkloot and check **Queue**. If Kick rejects the connection, cancel the sign-in and check **Activity**. Use the browser extension if you need a more established option.

## Leave the phone locked

Expand the notification to see the active channel and progress. Its title and progress name the platform, such as Kick. With more than one account, the expanded notification lists each one with what it is watching or doing. Use *Pause all* and *Resume all* for a break. If only some accounts change, the notification shows how many are still pending. Tapping *Pause all* or *Resume all* again uses the current selection and may affect other accounts, including ones you just enabled. Open **Accounts** to change one account at a time.

Swiping the notification away leaves the app running. To end the session, tap *Stop* in the notification or *Stop LurkLoot* in the menu. Reopen the app to start again.

While an account is watching a stream, Lurkloot keeps your phone awake behind the locked screen so the minutes keep counting. The screen stays off. This uses more battery than a phone that is asleep, so plug it in for a long session. When there is nothing to watch, your phone can sleep, and Lurkloot looks again about every 10 to 20 minutes, or later if Android holds it back. It may start a new stream that much later than on a computer. Your phone sleeps as usual after you tap *Pause all* or *Stop*.

Some phones still interrupt farming to save battery. Before relying on it overnight, compare your [Twitch inventory](https://www.twitch.tv/drops/inventory) before and after half an hour with the phone locked and unplugged. If progress stalls, reopen the app, tap *Retry* if offered and check **Activity**. After restarting your phone, open the app again.

## Test builds

*LurkLoot Test* from a pull request installs alongside *LurkLoot Alpha*. Keep Alpha installed to preserve your accounts. Stop it before trying the same account in Test. Sign in once in Test. If an earlier test download was labelled *LurkLoot Alpha*, use the release APK to update that installation.

To keep Test accounts and settings, choose a build with the same or a higher version before `-test`. For example, 1.25.0-test.20 cannot replace 1.26.0-test.10, even though its run number is higher. Leave Test installed and wait for a compatible build. Uninstalling deletes its data.

## Update without signing in again

When you open the signed Alpha, it checks GitHub for a newer release up to once a day. To check now, open the menu at the top left and tap *Check for updates*. Test builds and GitHub prereleases do not trigger an update prompt.

Tap *Download APK* to download the update in your browser, or *Later* to keep farming. Open the downloaded APK and choose **Update**. This keeps your accounts and settings. Uninstalling clears them. If you have the original proof of concept, stop it first and sign in once in *LurkLoot Alpha*. The two apps store their data separately.
