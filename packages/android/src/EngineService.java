package com.jamezrin.lurkloot;

import android.app.*;
import android.content.Intent;
import android.os.*;
import java.io.*;
import java.nio.file.Files;
import org.json.JSONObject;

public final class EngineService extends Service {
    private static native int runNode(String script);
    private final Handler main = new Handler(Looper.getMainLooper());
    private ResultReceiver client;
    private Bundle endpoint;
    private boolean started, stopping;
    private File ready;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        if ("stop".equals(intent.getAction())) {
            shutdown();
            return START_NOT_STICKY;
        }
        client = intent.getParcelableExtra("client");
        if (stopping) client.send(1, null);
        else if (endpoint != null) client.send(0, endpoint);
        else if (!started) {
            started = true;
            getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel("engine", "Farming", NotificationManager.IMPORTANCE_LOW));
            PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            PendingIntent stop = PendingIntent.getService(this, 0,
                new Intent(this, EngineService.class).setAction("stop"), PendingIntent.FLAG_IMMUTABLE);
            startForeground(1, new Notification.Builder(this, "engine")
                .setSmallIcon(R.drawable.notification).setContentTitle("LurkLoot is running")
                .setContentText("Tap to check farming progress").setContentIntent(open)
                .setOngoing(true).addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .build());
            ready = new File(getFilesDir(), "ready.json");
            if (ready.exists() && !ready.delete()) {
                finishEngine();
                return START_NOT_STICKY;
            }
            new Thread(null, this::launch, "lurkloot", 8 * 1024 * 1024).start();
            checkReady(300);
        }
        return START_NOT_STICKY;
    }

    private void copy(String name) throws IOException {
        File target = new File(getFilesDir(), name);
        String[] children = getAssets().list(name);
        if (children.length > 0) {
            target.mkdirs();
            for (String child : children) copy(name + "/" + child);
        } else {
            try (InputStream input = getAssets().open(name);
                 OutputStream output = new FileOutputStream(target)) {
                byte[] buffer = new byte[32768];
                int n;
                while ((n = input.read(buffer)) != -1) output.write(buffer, 0, n);
            }
        }
    }

    private void launch() {
        try {
            System.loadLibrary("engine");
            copy("cli.cjs");
            copy("start.cjs");
            copy("app");
            runNode(new File(getFilesDir(), "start.cjs").getAbsolutePath());
        } catch (IOException | LinkageError error) {
            android.util.Log.e("LurkLoot", "Cannot start embedded runtime", error);
        } finally {
            main.post(this::finishEngine);
        }
    }

    private void checkReady(int remaining) {
        if (stopping) return;
        if (!ready.exists()) {
            if (remaining == 0) finishEngine();
            else main.postDelayed(() -> checkReady(remaining - 1), 100);
            return;
        }
        try {
            JSONObject data = new JSONObject(new String(Files.readAllBytes(ready.toPath())));
            Files.delete(ready.toPath());
            String url = data.getString("url");
            String token = data.getString("token");
            if (!url.matches("http://127[.]0[.]0[.]1:[0-9]+/") || !token.matches("[a-f0-9]{64}"))
                throw new IOException("Invalid engine endpoint");
            endpoint = new Bundle();
            endpoint.putString("url", url);
            endpoint.putString("token", token);
            client.send(0, endpoint);
        } catch (Exception error) {
            shutdown();
        }
    }

    @Override public void onTimeout(int startId, int type) { shutdown(); }

    private void shutdown() {
        if (stopping) return;
        stopping = true;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
        if (endpoint == null) finishEngine();
        else {
            // The CLI handles SIGTERM and flushes state before node::Start returns.
            android.os.Process.sendSignal(android.os.Process.myPid(), 15);
            main.postDelayed(this::finishEngine, 15000);
        }
    }

    private void finishEngine() {
        if (client != null) client.send(stopping ? 1 : 2, null);
        stopSelf();
        android.os.Process.killProcess(android.os.Process.myPid());
    }
}
