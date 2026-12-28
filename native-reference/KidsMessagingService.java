package com.assaf.kidsplayer;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * v1.3.0 — the WAKE (docs/REMOTE_CONTROL.md §14.3, Phase 2). Best effort.
 *
 * The family's own Apps Script relay sends a CONTENT-FREE data message: { k: 'wake' }. It
 * carries no command. The only thing this service does with it is put up a notification that
 * opens the app; the opened app reads its mailbox and judges what it finds exactly as it
 * always does. Every other message is ignored.
 *
 * v1.3.2: a call's wake carries one more word, { k: 'wake', c: 'call' }. It still carries no
 * command: it asks for the call's ring (CallRingService) instead of the plain notification.
 *
 * Firebase is OPTIONAL at build time (google-services.json is gitignored and the plugin is
 * applied only when the file exists). Without it Firebase never initialises, no token is
 * minted and this service is never called.
 *
 * ⚠️ A messaging callback must never crash the process: everything is inside try/catch(Throwable).
 */
public class KidsMessagingService extends FirebaseMessagingService {

    static final String PREFS = "kp_fcm";
    static final String KEY_TOKEN = "token";
    static final String CHANNEL = "kp_wake";
    private static final int NOTIFY_ID = 7301;

    @Override
    public void onNewToken(String token) {
        try {
            if (token == null || token.isEmpty()) return;
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_TOKEN, token).apply();
        } catch (Throwable ignored) {}
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        try {
            if (message == null) return;
            Map<String, String> data = message.getData();
            if (data == null || !"wake".equals(data.get("k"))) return;
            // a call's wake (v1.3.2, docs/REMOTE_CONTROL.md §14.4): the tablet rings the call with its own melody.
            // Only a PARENT's call rings (B2): `p: "parent"` says the sender is a parent's device, and a call wake without it rings
            // nothing — a child's call never rings a closed device. Under a lock only a parent's call rings (§14.5).
            // CallRingService falls back to the plain wake if it cannot ring.
            if ("call".equals(data.get("c"))) {
                if ("parent".equals(data.get("p"))) CallRingService.start(this, true);
                return;
            }
            postWake();
        } catch (Throwable ignored) {}
    }

    private void postWake() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "KidsPlayer", NotificationManager.IMPORTANCE_HIGH);
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("KidsPlayer")
            .setContentText("ההורה מחכה לחיבור")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            // CATEGORY_MESSAGE, not CATEGORY_CALL: the wake is a parent's request, not a phone
            // call, and Android's full-screen behaviour depends on USE_FULL_SCREEN_INTENT, not
            // on the category.
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(pi)
            .setFullScreenIntent(pi, true)
            .setAutoCancel(true);
        nm.notify(NOTIFY_ID, b.build());
    }
}
