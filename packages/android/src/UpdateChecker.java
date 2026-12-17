package com.jamezrin.lurkloot;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.widget.Toast;
import java.io.IOException;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;

// Owned by the visible activity. No alarm, background service or install permission.
final class UpdateChecker {
    private final Activity activity;
    private final SharedPreferences preferences;
    private final PackageInfo installed;
    private boolean checking;
    private boolean manual;
    private boolean visible;

    UpdateChecker(Activity activity) {
        this.activity = activity;
        preferences = activity.getSharedPreferences("updates", Context.MODE_PRIVATE);
        try {
            installed = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    void onStart() {
        visible = true;
        long elapsed = System.currentTimeMillis() - preferences.getLong("lastCheck", 0);
        if (elapsed < 0 || elapsed >= TimeUnit.DAYS.toMillis(1)) check(false);
    }

    void onStop() {
        visible = false;
    }

    void check(boolean requested) {
        if (requested) {
            manual = true;
            message("Checking for updates…");
        }
        if (checking) return;
        checking = true;
        // Reserve today's lookup before rotation or backgrounding can detach the UI.
        preferences.edit().putLong("lastCheck", System.currentTimeMillis()).apply();
        new Thread(() -> {
            try {
                AndroidRelease next = AndroidRelease.latest(installed.getLongVersionCode());
                activity.runOnUiThread(() -> complete(next, false));
            } catch (IOException | JSONException | IllegalArgumentException error) {
                activity.runOnUiThread(() -> complete(null, true));
            }
        }, "release-check").start();
    }

    private void complete(AndroidRelease release, boolean failed) {
        checking = false;
        boolean requested = manual;
        manual = false;
        if (!visible || activity.isFinishing() || activity.isDestroyed()) return;
        if (failed) {
            if (requested) message("Could not check GitHub for updates. Try again later.");
        } else if (release == null) {
            if (requested) message("No newer Android release found. Installed " + installed.versionName);
        } else {
            new AlertDialog.Builder(activity)
                .setTitle("LurkLoot " + release.version + " is available")
                .setMessage("Installed " + installed.versionName
                    + ". Download the signed APK from GitHub, then open it and choose Update to keep your accounts and settings.")
                .setNegativeButton("Later", null)
                .setPositiveButton("Download APK", (dialog, which) -> {
                    try {
                        activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(release.url)));
                    } catch (ActivityNotFoundException error) {
                        message("Install a browser to download the update.");
                    }
                }).show();
        }
    }

    private void message(String text) {
        Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
    }
}
