package com.jamezrin.lurkloot;

import android.app.*;
import android.content.*;
import android.os.*;
import java.io.*;
import java.nio.file.Files;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

public final class EngineService extends Service {
    private static native int runNode(String script);
    private final Handler main = new Handler(Looper.getMainLooper());
    private ResultReceiver client;
    private Bundle endpoint;
    private boolean started, stopping;
    // onTimeout must stop the service immediately. A new service instance
    // can still arrive in this process while the old Node thread flushes.
    private static boolean retiring;
    private File ready;

    @Override public IBinder onBind(Intent intent) { return null; }

    static final int READY = 0, STOPPED = 1, FAILED = 2, LIMITED = 3, CONNECTING = 4;
    private final Binder lifetime = new Binder();
    private static final int NOTIFICATION = 1;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private ControlPlane plane;
    private int result = FAILED;
    private FarmingStatus last;
    private int revision;
    private final Runnable poll = () -> refresh("");
    private final WakePolicy policy = new WakePolicy();
    private PowerManager.WakeLock awake;
    private PendingIntent check;
    private final BroadcastReceiver alarm = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (!stopping) stayAwake(policy.alarmFired(SystemClock.elapsedRealtime()));
        }
    };

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        if (retiring) {
            ResultReceiver next = intent.getParcelableExtra("client");
            if (next != null) next.send(FAILED, null);
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        if (action != null) {
            // A stale notification must never start a fresh farming session.
            if (!started || action.equals("stop")) shutdown(STOPPED);
            else if (!stopping && last != null && !action.isEmpty() && action.equals(last.action)) refresh(action);
            return START_NOT_STICKY;
        }
        client = intent.getParcelableExtra("client");
        Bundle connection = new Bundle();
        connection.putBinder("lifetime", lifetime);
        client.send(CONNECTING, connection);
        if (stopping) client.send(result, null);
        else if (endpoint != null) client.send(READY, endpoint);
        else if (!started) {
            started = true;
            getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel("engine", "Farming", NotificationManager.IMPORTANCE_LOW));
            try {
                startForeground(NOTIFICATION, notification(FarmingStatus.message(
                    "Starting LurkLoot", "Connecting to the farming engine")));
            } catch (IllegalStateException refused) {
                // A background start can still be refused if the activity
                // lost visibility before the service was promoted.
                shutdown(LIMITED);
                return START_NOT_STICKY;
            }
            getSystemService(NotificationManager.class).cancel(2);
            prepareAwake();
            stayAwake(policy.started(SystemClock.elapsedRealtime()));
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

    private Notification.Action button(String text, String action) {
        Intent command = new Intent(this, EngineService.class).setAction(action);
        PendingIntent pending = PendingIntent.getService(this, 0, command, PendingIntent.FLAG_IMMUTABLE);
        Notification.Action.Builder button = new Notification.Action.Builder(null, text, pending);
        if (Build.VERSION.SDK_INT >= 31) button.setAuthenticationRequired(true);
        return button.build();
    }

    private Notification notification(FarmingStatus status) {
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, "engine")
            .setSmallIcon(R.drawable.notification).setContentTitle(status.title)
            .setContentText(status.detail).setContentIntent(open)
            .setStyle(expanded(status))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setCategory(Notification.CATEGORY_SERVICE).setOnlyAlertOnce(true)
            .setOngoing(true).setShowWhen(false);
        if (Build.VERSION.SDK_INT >= 31)
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        if (status.progress >= 0) builder.setProgress(100, status.progress, false);
        if (!status.action.isEmpty())
            builder.addAction(button(status.action.equals("pause-all") ? "Pause all" : "Resume all", status.action));
        return builder.addAction(button("Stop", "stop")).build();
    }

    // With several accounts, expanding the notification lists each one by its
    // platform, so it is clear which account the progress bar is for.
    private static Notification.Style expanded(FarmingStatus status) {
        if (status.lines.isEmpty()) return new Notification.BigTextStyle().bigText(status.detail);
        Notification.InboxStyle inbox = new Notification.InboxStyle();
        for (String line : status.lines) inbox.addLine(line);
        return inbox;
    }

    private void prepareAwake() {
        awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LurkLoot:farming");
        awake.setReferenceCounted(false);
        // Registered here and not in the manifest, so an alarm that outlives
        // the engine finds nobody and cannot start it again.
        Intent intent = new Intent(getPackageName() + ".CHECK").setPackage(getPackageName());
        check = PendingIntent.getBroadcast(this, 0, intent, PendingIntent.FLAG_IMMUTABLE);
        IntentFilter filter = new IntentFilter(intent.getAction());
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(alarm, filter, RECEIVER_NOT_EXPORTED);
        else registerReceiver(alarm, filter);
    }

    private void stayAwake(long time) {
        if (time == WakePolicy.RELEASE) awake.release();
        else if (time != WakePolicy.KEEP) awake.acquire(time);
        AlarmManager alarms = getSystemService(AlarmManager.class);
        switch (policy.alarm()) {
            // Inexact, so it needs no permission, and still delivered in Doze.
            case SET: alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + WakePolicy.CHECK_EVERY, check); break;
            case CANCEL: alarms.cancel(check); break;
            default:
        }
    }

    private void publish(FarmingStatus status) {
        if (status.sameAs(last)) return;
        last = status;
        getSystemService(NotificationManager.class).notify(NOTIFICATION, notification(status));
    }

    private void refresh(String action) {
        main.removeCallbacks(poll);
        int request = ++revision;
        if (!action.isEmpty()) publish(FarmingStatus.message("Updating accounts", "Please wait…"));
        worker.execute(() -> {
            try {
                deliver(request, plane.read(action));
            } catch (IOException | JSONException error) {
                deliver(request, FarmingStatus.message("Status unavailable", "Tap to check LurkLoot"));
            }
        });
    }

    private void deliver(int request, FarmingStatus status) {
        main.post(() -> {
            if (stopping || request != revision) return;
            publish(status);
            stayAwake(policy.read(SystemClock.elapsedRealtime(), status.work));
            main.postDelayed(poll, 15000);
        });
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
            plane = new ControlPlane(url, token);
            client.send(READY, endpoint);
            refresh("");
        } catch (Exception error) {
            shutdown(FAILED);
        }
    }

    @Override public void onTimeout(int startId, int type) { shutdown(LIMITED); }

    private void shutdown(int reason) {
        if (stopping) return;
        stopping = true;
        retiring = true;
        result = reason;
        main.removeCallbacks(poll);
        worker.shutdownNow();
        if (awake != null) {
            getSystemService(AlarmManager.class).cancel(check);
            // Time for the engine to save. The lock ends with this process.
            awake.acquire(20000);
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        if (reason == LIMITED) {
            stopSelf();
            // Leave a normal, dismissible explanation once Android stops us.
            Notification stopped = new Notification.Builder(this, "engine")
                .setSmallIcon(R.drawable.notification).setContentTitle("Background farming stopped")
                .setContentText("Open LurkLoot to retry when Android allows it.")
                .setContentIntent(PendingIntent.getActivity(this, 0,
                    new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE))
                .setAutoCancel(true).build();
            getSystemService(NotificationManager.class).notify(2, stopped);
        }
        if (endpoint == null) finishEngine();
        else {
            // The CLI handles SIGTERM and flushes state before node::Start returns.
            android.os.Process.sendSignal(android.os.Process.myPid(), 15);
            main.postDelayed(this::finishEngine, 15000);
        }
    }

    private void finishEngine() {
        if (client != null) client.send(result, null);
        stopSelf();
        android.os.Process.killProcess(android.os.Process.myPid());
    }
}
