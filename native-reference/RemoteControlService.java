package com.assaf.kidsplayer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import androidx.core.app.NotificationCompat;

/**
 * v1.3.0 — the PERMANENT remote-control service (docs/REMOTE_CONTROL.md §8.2).
 *
 * A controlled device (a child's tablet, switched on for remote control) must answer a parent's
 * silent verbs — the volume, the screen — while its screen is dark. The WebView holds the engine,
 * and Android stops a backgrounded process; this service holds the PROCESS, so the WebView and the
 * engine in it keep running. There is still ONE engine: this class never talks to the family's
 * database, never decrypts anything and never holds a key. It does three things only:
 *
 *   • keeps the process alive while the switch is on, with one SILENT notification whose only line
 *     is its title (foreground service type specialUse, declared in the manifest);
 *   • emits a HEARTBEAT to JS on the native clock (a Handler): a WebView's own timers may be throttled
 *     by the system while the screen is dark, and a status the parent's phone reads as stale is a
 *     device it takes for offline;
 *   • posts the WAKE — the same full-screen notification the relay's FCM message posts — when a
 *     parent's command needs the screen (postWake, called by KidsNativePlugin.remoteWake).
 *
 * It is started ONLY from the screen (KidsNativePlugin.startRemoteService, called by JS while the app
 * is on screen: Android refuses a background start), stopped on the switch-off, on a swipe from
 * recents (onTaskRemoved, as PlaybackService does since v1.0.97), and when the activity is destroyed
 * (MainActivity.onDestroy: the WebView that holds the engine dies with it). It is NOT sticky and has
 * NO boot receiver: after a reboot the silent verbs wait for the app to be opened or woken.
 *
 * ⚠️ NO CONTENT INTENT on its notification: a tap that opened the app would be a second door onto a
 * screen the child is not using — the containment rule of PlaybackService (v1.0.56).
 */
public class RemoteControlService extends Service {

    static final String ACTION_START = "com.assaf.kidsplayer.action.REMOTE_START";
    static final String CHANNEL_ID = "kids_remote";
    static final int NOTIFICATION_ID = 4712;
    /** The heartbeat's period, well inside the 50 s window in which the parent's phone reads a device as online. */
    static final long BEAT_MS = 25_000L;

    /** The wake's channel and id: the ones KidsMessagingService posts on, so one wake replaces the other. */
    static final String WAKE_CHANNEL_ID = "kp_wake";
    static final int WAKE_NOTIFICATION_ID = 7301;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable beat = new Runnable() {
        @Override
        public void run() {
            try { KidsNativePlugin.emitRemoteBeat(); } catch (Throwable ignored) {}
            handler.postDelayed(this, BEAT_MS);
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            ensureChannel();
            startForegroundCompat(buildNotification());
        } catch (Throwable refused) {
            // Refused (a missing grant, an OEM policy): there is no foreground to hold, so end here.
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        handler.removeCallbacks(beat);
        handler.post(beat); // the first beat at once: the watchers see the device again straight away
        return START_NOT_STICKY;
    }

    /**
     * A swipe from recents ends the service, as PlaybackService does since v1.0.97: the notification
     * and the heartbeat do not outlive the task that owned them (the zombie rule).
     */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        handler.removeCallbacks(beat);
        stopForegroundCompat();
        stopSelf();
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(beat);
        stopForegroundCompat();
        super.onDestroy();
    }

    private void startForegroundCompat(Notification n) {
        // API 34+ names the type (a subset of what the manifest declares). Below 34 the type does not
        // exist, and the untyped call is the one the platform takes.
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= 24) stopForeground(Service.STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (Throwable ignored) {}
    }

    private Notification buildNotification() {
        // The title only (decided 26.12: no status line). No content intent, no action, no sound.
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("שליטה מרחוק פעילה")
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "שליטה מרחוק", NotificationManager.IMPORTANCE_LOW);
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    /**
     * The app is put on the screen for a command that waits for it (v1.3.0): the same full-screen wake
     * KidsMessagingService posts for the relay's FCM message, on the same channel and id, so one wake
     * replaces the other. Best effort: a refused notification costs the wake, never the command, which
     * waits in the mailbox until the child opens the app.
     */
    static void postWake(Context ctx) {
        if (ctx == null) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel(WAKE_CHANNEL_ID, "KidsPlayer", NotificationManager.IMPORTANCE_HIGH));
        }
        Intent open = new Intent(ctx, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, open, flags);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, WAKE_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("KidsPlayer")
            .setContentText("ההורה מחכה לחיבור")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(pi)
            .setFullScreenIntent(pi, true)
            .setAutoCancel(true)
            // a re-post while the notification is up is silent: one alert per wake, not one per press (F5)
            .setOnlyAlertOnce(true);
        nm.notify(WAKE_NOTIFICATION_ID, b.build());
    }
}
