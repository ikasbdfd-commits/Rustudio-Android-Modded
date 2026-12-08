package com.logosforgestudios.rustudio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

/**
 * Foreground Service that keeps rustudio's built-in MCP server reachable while
 * the app is in the background (src/android/mcp_keepalive.rs starts it exactly
 * while the server listens).
 *
 * The person writes to an AI app on the same phone while it builds the game in
 * rustudio, so rustudio spends that whole time in the background. Without this
 * service Android freezes the process (cached-apps freezer), Doze cuts its
 * sockets and OEM power managers kill it, and the AI client loses the
 * connection. Here:
 *  - the foreground service (type dataSync) keeps the process alive and
 *    unfrozen, with an ongoing notification;
 *  - a partial wake lock keeps the CPU running with the screen off, so the
 *    MCP connection threads and the editor's loop keep answering;
 *  - a Wi-Fi lock keeps Wi-Fi from dropping to power-save mode (the public
 *    tunnel's sockets otherwise stall).
 *
 * Every call is guarded: missing notification permission or an OEM background
 * restriction never crashes the process.
 */
public class McpKeepAliveService extends Service {
    public static final String ACTION_START =
            "com.logosforgestudios.rustudio.action.MCP_KEEPALIVE_START";
    public static final String ACTION_STOP =
            "com.logosforgestudios.rustudio.action.MCP_KEEPALIVE_STOP";

    private static final String TAG = "RustudioMcp";
    private static final String CHANNEL_ID = "rustudio_mcp_keepalive";
    private static final String CHANNEL_NAME = "PortStudio MCP server";
    private static final String CHANNEL_DESC =
            "Keeps the MCP connection to your AI app open while PortStudio is in the background";
    private static final int NOTIFICATION_ID = 0x52534d43;

    private PowerManager.WakeLock wakeLock = null;
    private WifiManager.WifiLock wifiLock = null;

    @Override
    public void onCreate() {
        super.onCreate();
        ensureNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            releaseLocks();
            stopForegroundSafe();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!startForegroundSafe()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        acquireLocks();
        // Not sticky: without the editor process there is no server to keep.
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        releaseLocks();
        stopForegroundSafe();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // Android 14+ (API 34) callback; omit @Override so android-33 javac compiles cleanly.
    public void onTimeout(int startId) {
        releaseLocks();
        stopForegroundSafe();
        stopSelf();
    }

    // Android 15+ (API 35) callback; omit @Override so android-33 javac compiles cleanly.
    public void onTimeout(int startId, int fgsType) {
        releaseLocks();
        stopForegroundSafe();
        stopSelf();
    }

    private void acquireLocks() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rustudio:mcp");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Throwable t) {
            Log.w(TAG, "MCP keepalive: no wake lock", t);
        }
        try {
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    int mode = Build.VERSION.SDK_INT >= 29
                            ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                            : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                    wifiLock = wm.createWifiLock(mode, "rustudio:mcp");
                    wifiLock.setReferenceCounted(false);
                }
            }
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (Throwable t) {
            Log.w(TAG, "MCP keepalive: no Wi-Fi lock", t);
        }
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {
        }
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Throwable ignored) {
        }
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) {
            return;
        }
        try {
            NotificationManager nm =
                    (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription(CHANNEL_DESC);
            channel.setShowBadge(false);
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.enableLights(false);
            nm.createNotificationChannel(channel);
        } catch (Throwable t) {
            Log.w(TAG, "Failed to create the MCP notification channel", t);
        }
    }

    private Notification buildNotification() {
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID);
        int icon = android.R.drawable.stat_notify_sync;
        try {
            if (getApplicationInfo() != null && getApplicationInfo().icon != 0) {
                icon = getApplicationInfo().icon;
            }
        } catch (Throwable ignored) {
        }
        builder.setSmallIcon(icon)
                .setContentTitle("PortStudio MCP is on")
                .setContentText("Your AI app can keep building while PortStudio is in the background")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PUBLIC);
        try {
            Intent launch = new Intent(this, RustudioActivity.class);
            launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(this, 1, launch, piFlags);
            if (pi != null) {
                builder.setContentIntent(pi);
            }
        } catch (Throwable ignored) {
        }
        return builder.build();
    }

    private boolean startForegroundSafe() {
        try {
            ensureNotificationChannel();
            Notification notification = buildNotification();
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "Unable to promote McpKeepAliveService to foreground", t);
            return false;
        }
    }

    private void stopForegroundSafe() {
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Throwable ignored) {
        }
    }
}
