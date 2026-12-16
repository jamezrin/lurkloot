package com.jamezrin.lurkloot;

import android.app.Activity;
import android.app.NotificationManager;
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
    private TextView status;
    private Button stop;
    private boolean running;
    private final ResultReceiver receiver = new ResultReceiver(new Handler(Looper.getMainLooper())) {
        @Override protected void onReceiveResult(int code, Bundle endpoint) {
            if (isFinishing() || isDestroyed()) return;
            if (code == EngineService.READY) showApp(endpoint.getString("url"), endpoint.getString("token"));
            else if (code == EngineService.STOPPED) finish();
            else failed(code == EngineService.LIMITED);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        status = new TextView(this);
        status.setPadding((int) (16 * getResources().getDisplayMetrics().density), 0, 0, 0);
        status.setText("Starting LurkLoot…");
        status.setGravity(Gravity.CENTER_VERTICAL);
        status.setMinHeight((int) (48 * getResources().getDisplayMetrics().density));
        bar.addView(status, new LinearLayout.LayoutParams(0, -2, 1));
        stop = new Button(this);
        stop.setAllCaps(false);
        stop.setText("Stop");
        stop.setOnClickListener(v -> {
            if (!running) {
                connect();
                return;
            }
            startService(new Intent(this, EngineService.class).setAction("stop"));
            finish();
        });
        bar.addView(stop);
        layout.addView(bar);
        web = new WebView(this);
        web.setBackgroundColor(0xff0c0c0f);
        bar.setBackgroundColor(0xff16161a);
        stop.setBackgroundColor(0xff27272a);
        stop.setTextColor(0xffeeeeff);
        layout.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
        // A foreground service can be refused during a cold launch before
        // Android has actually made this activity visible.
        layout.post(this::connect);
    }

    private void connect() {
        if (isFinishing() || isDestroyed()) return;
        stop.setEnabled(false);
        status.setText("Starting LurkLoot…");
        try {
            startForegroundService(new Intent(this, EngineService.class).putExtra("client", receiver));
        } catch (IllegalStateException refused) {
            failed(true);
        }
    }

    private void failed(boolean limited) {
        running = false;
        status.setOnClickListener(null);
        web.setVisibility(View.GONE);
        web.loadUrl("about:blank");
        status.setText(limited
            ? "Android limited background farming. Retry with LurkLoot open."
            : "Could not connect to the farming engine.");
        stop.setText("Retry");
        stop.setEnabled(true);
    }

    @Override protected void onResume() {
        super.onResume();
        if (running) updateStatus();
    }

    private void updateStatus() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        boolean enabled = manager.areNotificationsEnabled()
            && manager.getNotificationChannel("engine") != null
            && manager.getNotificationChannel("engine").getImportance() != NotificationManager.IMPORTANCE_NONE;
        status.setText(enabled ? "LurkLoot  ·  Service running" : "Enable farming notifications");
        status.setOnClickListener(enabled ? null : v -> startActivity(
            new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())));
        status.setClickable(!enabled);
    }

    private void showApp(String url, String token) {
        running = true;
        web.setVisibility(View.VISIBLE);
        stop.setText("Stop");
        stop.setEnabled(true);
        updateStatus();
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (target.toString().startsWith(url)) return false;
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
            String init = "<script>sessionStorage.setItem('lurkloot.app.serveToken','" + token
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
        web.destroy();
        super.onDestroy();
    }
}
