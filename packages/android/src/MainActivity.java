package com.jamezrin.lurkloot;

import android.app.Activity;
import android.app.AlertDialog;
import android.provider.Settings;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.*;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.*;

public final class MainActivity extends Activity {
    private WebView web;
    private UpdateChecker updates;
    private TextView status;
    private Button retry;
    private LinearLayout loading;
    private final Handler main = new Handler(Looper.getMainLooper());
    private IBinder engine;
    private IBinder.DeathRecipient death;
    private final ResultReceiver receiver = new ResultReceiver(main) {
        @Override protected void onReceiveResult(int code, Bundle endpoint) {
            if (isFinishing() || isDestroyed()) return;
            if (code == EngineService.CONNECTING) monitor(endpoint.getBinder("lifetime"));
            else if (code == EngineService.READY) {
                if (engine != null) showApp(endpoint.getString("url"), endpoint.getString("token"));
            }
            else if (code == EngineService.STOPPED) finish();
            else failed(code == EngineService.LIMITED);
        }
    };

    // Android can reclaim the separate Node process without a final result.
    // Observe its lifetime without binding the service or restarting it.
    private void monitor(IBinder lifetime) {
        disconnect();
        engine = lifetime;
        death = () -> main.post(() -> {
            if (engine == lifetime && !isFinishing() && !isDestroyed()) failed(false);
        });
        try {
            lifetime.linkToDeath(death, 0);
        } catch (RemoteException gone) {
            engine = null;
            death = null;
            failed(false);
        }
    }

    private void disconnect() {
        if (engine != null) engine.unlinkToDeath(death, 0);
        engine = null;
        death = null;
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        // A debug install has a separate package and cannot update in place.
        if ("com.jamezrin.lurkloot.alpha".equals(getPackageName())) updates = new UpdateChecker(this);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        loading = new LinearLayout(this);
        loading.setOrientation(LinearLayout.VERTICAL);
        loading.setGravity(Gravity.CENTER);
        int padding = (int) (24 * getResources().getDisplayMetrics().density);
        loading.setPadding(padding, padding, padding, padding);
        status = new TextView(this);
        status.setText("Starting LurkLoot…");
        status.setGravity(Gravity.CENTER);
        status.setPadding(0, 0, 0, padding);
        loading.addView(status);
        retry = new Button(this);
        retry.setText("Retry");
        retry.setVisibility(View.GONE);
        retry.setOnClickListener(v -> connect());
        loading.addView(retry);
        layout.addView(loading, new LinearLayout.LayoutParams(-1, -1));
        web = new WebView(this);
        web.setVisibility(View.GONE);
        web.setBackgroundColor(0xff0c0c0f);
        layout.setBackgroundColor(0xff0c0c0f);
        layout.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
        // A foreground service can be refused during a cold launch before
        // Android has actually made this activity visible.
        layout.post(this::connect);
    }

    @Override protected void onStart() {
        super.onStart();
        if (updates != null) updates.onStart();
    }

    @Override protected void onStop() {
        if (updates != null) updates.onStop();
        super.onStop();
    }

    private void connect() {
        if (isFinishing() || isDestroyed()) return;
        retry.setVisibility(View.GONE);
        status.setText("Starting LurkLoot…");
        try {
            startForegroundService(new Intent(this, EngineService.class).putExtra("client", receiver));
        } catch (IllegalStateException refused) {
            failed(true);
        }
    }

    private void failed(boolean limited) {
        disconnect();
        loading.setVisibility(View.VISIBLE);
        web.setVisibility(View.GONE);
        web.loadUrl("about:blank");
        status.setText(limited
            ? "Android limited background farming. Retry with LurkLoot open."
            : "Could not connect to the farming engine.");
        retry.setVisibility(View.VISIBLE);
    }

    private void confirmStop() {
        new AlertDialog.Builder(this)
            .setTitle("Stop LurkLoot?")
            .setMessage("Farming will stop for all accounts until you reopen the app.")
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton("Stop", (dialog, which) -> {
                startService(new Intent(this, EngineService.class).setAction("stop"));
                finish();
            }).show();
    }

    private void showApp(String url, String token) {
        loading.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                // Only an explicit tap in our page may open native controls.
                String address = target.toString();
                if (address.equals(url + "android/stop") || address.equals(url + "android/notifications")
                        || address.equals(url + "android/updates")) {
                    if (request.isForMainFrame() && request.hasGesture() && url.equals(view.getUrl())) {
                        if (address.endsWith("/stop")) confirmStop();
                        else if (address.endsWith("/updates")) {
                            if (updates != null) updates.check(true);
                        } else startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
                    }
                    return true;
                }
                if (address.startsWith(url)) return false;
                if (request.isForMainFrame() && "https".equals(target.getScheme())) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, target));
                    } catch (ActivityNotFoundException error) {
                        Toast.makeText(MainActivity.this, "Install a browser to sign in", Toast.LENGTH_LONG).show();
                    }
                }
                return true;
            }
        });
        // Bootstrap only the index shipped in this APK. No JavaScript bridge
        // and no credential in browser history or the server's request logs.
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(getAssets().open("app/index.html")))) {
            String html = String.join("\n", reader.lines().toArray(String[]::new));
            String init = "<meta name=\"lurkloot-android\" content=\"Stop LurkLoot\""
                + (updates == null ? "" : " data-updates=\"Check for updates\"") + ">"
                + "<script>sessionStorage.setItem('lurkloot.app.serveToken','" + token
                + "');document.currentScript.remove()</script>"
                + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; "
                + "style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; "
                + "object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'\">";
            web.loadDataWithBaseURL(url, html.replace("<head>", "<head>" + init), "text/html", "UTF-8", url);
        } catch (IOException error) {
            failed(false);
        }
    }

    @Override protected void onDestroy() {
        disconnect();
        web.destroy();
        super.onDestroy();
    }
}
