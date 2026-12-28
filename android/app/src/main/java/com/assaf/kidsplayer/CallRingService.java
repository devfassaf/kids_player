package com.assaf.kidsplayer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONException;

/**
 * v1.3.2 — THE RING OF AN INCOMING VIDEO CALL WHILE THE APP IS CLOSED (docs/REMOTE_CONTROL.md §14.4).
 *
 * A parent calls this tablet. The relay's call wake ({k:'wake', c:'call'}) reaches a closed app, and
 * KidsMessagingService starts this service. It puts up a full-screen notification (the child answers by
 * tapping it, and the app opens) and rings the call's own melody on the media stream: the same tune and
 * the same length as the in-app ring (calllogic.js CALL_RING_NOTES and CALL_RING_MS; test/call-ring.test.mjs
 * compares both tables). The app's own ring takes over once the app is on the screen:
 * KidsNativePlugin.callRingStop stops this service then, and so does every end of the call.
 *
 * It holds NO key, reads NO mailbox and judges nothing about the call's content: it sounds a ring for a wake
 * that said there is one. A start while the app is on the screen does nothing (appVisible), because the app's
 * own ring rings then. A start for a call from a device that is not a parent's does nothing either while the
 * tablet is under a lock: the lock windows the app keeps (setLockWindows, v1.3.2) are the one thing it reads
 * about a call. A refused start falls back to the plain wake notification, so a refusal costs the sound and
 * never the attention, when the person allowed notifications for the app (POST_NOTIFICATIONS). Without that
 * permission the melody still plays, and the notification that would show the call is suppressed (N1).
 *
 * It is NOT sticky and has NO boot receiver. Its foreground notification is ongoing, has a content intent
 * to the app (the child's way to answer) and makes no sound of its own: the melody is the sound, played on
 * the media stream, so the parent's volume ceiling applies to it.
 */
public class CallRingService extends Service {

    static final String ACTION_START = "com.assaf.kidsplayer.action.CALL_RING";
    static final String CHANNEL_ID = "kp_call";
    static final int NOTIFICATION_ID = 7302;
    /** The ring's own length: the in-app ring's (calllogic.js CALL_RING_MS). */
    static final long RING_MS = 40_000L;
    /** How often the parent's ceiling is re-applied while the melody sounds (N5): a volume press made during the ring cannot exceed it. */
    static final long RECLAMP_MS = 500L;
    static final int SAMPLE_RATE = 22050;
    /** The parent's ceiling, kept natively so that a ring sounding with the app closed respects it (setVolumePolicy writes it). */
    static final String AUDIO_PREFS = "kp_audio";
    static final String KEY_CEILING = "ceiling";
    /** The tablet's own calls switch, kept natively so that a call's wake rings nothing while calls are off (setCallsOn writes it). */
    static final String CALL_PREFS = "kp_call_switch";
    static final String KEY_ON = "on";
    /**
     * The tablet's lock windows, pushed by the app (KidsNativePlugin.setCallLock, v1.3.2): a JSON array of [from, until]
     * pairs in absolute ms, kept here so that a call from a device that is not a parent's is refused under a lock while
     * the app is CLOSED. The app writes the whole list each time it changes; the ring only reads it.
     */
    private static final String KEY_LOCK = "lockWindows";
    /** The melody's peak, as a fraction of full scale: the in-app ring's gain (ui/sound.js playCallRing). */
    private static final double GAIN = 0.22;
    private static final int ATTACK_MS = 10;
    private static final int RELEASE_MS = 30;

    /**
     * One cycle of the melody (calllogic.js CALL_RING_NOTES): {hz, ms} per note, hz 0 a rest. KEEP IN STEP
     * with the JS table. test/call-ring.test.mjs compares the two, so a change to one fails the other.
     */
    static final double[][] NOTES = {
        {523.25, 120}, {659.25, 120}, {783.99, 120}, {1046.5, 360}, {783.99, 120}, {659.25, 120}, {0, 500}
    };

    /** True while the app is on the screen (MainActivity onResume / onPause): then the app's own ring rings, not this one. */
    private static volatile boolean appVisible = false;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable finish = new Runnable() {
        @Override
        public void run() {
            stopSelf();
        }
    };
    private AudioTrack track;
    /** Re-applies the parent's ceiling while the melody sounds (N5). It stops re-posting once the track is gone. */
    private final Runnable reclamp = new Runnable() {
        @Override public void run() {
            if (track == null) return;
            try {
                clampToCeiling((AudioManager) getSystemService(Context.AUDIO_SERVICE));
            } catch (Throwable ignored) {
                // a refused volume change is retried on the next run; a throw here would end the whole process (v1.3.2 review, A7)
            }
            handler.postDelayed(this, RECLAMP_MS);
        }
    };

    static void noteAppVisible(boolean visible) {
        appVisible = visible;
    }

    /**
     * Starts the ring for a call's wake, unless the app is on the screen, calls are switched off here, or the tablet is
     * under a lock a call from a device that is not a parent's may not break (the lock windows, v1.3.2). A parent's call
     * rings under a lock too: that is the parent's own way to reach the child. Never throws.
     */
    static void start(Context ctx, boolean fromParent) {
        if (ctx == null || appVisible || !callsOn(ctx)) return;
        if (!fromParent && lockedAgainstCalls(ctx, System.currentTimeMillis())) return;
        try {
            Intent i = new Intent(ctx, CallRingService.class).setAction(ACTION_START);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable refused) {
            // refused (an OEM background policy): the plain wake still puts the app in front of the child
            RemoteControlService.postWake(ctx);
        }
    }

    /** Ends the ring now. stopService, never startService: it is allowed from the background (v1.0.98). Never throws. */
    static void stop(Context ctx) {
        if (ctx == null) return;
        try { ctx.stopService(new Intent(ctx, CallRingService.class)); } catch (Throwable ignored) {}
    }

    /** Whether calls are on here. Read by start(): a device that was never told reads ON, the switch's default. Never throws. */
    static boolean callsOn(Context ctx) {
        try {
            return ctx.getSharedPreferences(CALL_PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ON, true);
        } catch (Throwable ignored) {
            return true;
        }
    }

    /** Writes the calls switch (KidsNativePlugin.setCallRinging, pushed by the app at boot and on every change). Never throws. */
    static void setCallsOn(Context ctx, boolean on) {
        if (ctx == null) return;
        try {
            ctx.getSharedPreferences(CALL_PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ON, on).apply();
        } catch (Throwable ignored) {}
    }

    /**
     * Stores the lock windows the app pushed (KidsNativePlugin.setCallLock, v1.3.2): a JSON array of [from, until] pairs in
     * absolute ms, where a lock that holds until released has the largest integer JSON reads exactly as its until. A value
     * that is not that array is refused BEFORE anything is kept, so the store never holds one the ring cannot read.
     */
    static void setLockWindows(Context ctx, String json) throws JSONException {
        JSONArray windows = new JSONArray(json); // a value that is not an array is refused before anything is kept
        for (int i = 0; i < windows.length(); i++) {
            JSONArray w = windows.getJSONArray(i);
            if (w.length() != 2) throw new JSONException("a window is a [from, until] pair");
            w.getLong(0); // a number each, read the way lockedAgainstCalls reads them: a value that is not one is refused here, never kept
            w.getLong(1);
        }
        ctx.getSharedPreferences(CALL_PREFS, Context.MODE_PRIVATE).edit().putString(KEY_LOCK, json).apply();
    }

    /**
     * Whether a stored lock window holds {@code now}: [from, until), absolute ms. No stored windows is no lock. A store this
     * ring cannot read holds, so a call fails closed. Never throws.
     */
    static boolean lockedAgainstCalls(Context ctx, long now) {
        String json;
        try {
            json = ctx.getSharedPreferences(CALL_PREFS, Context.MODE_PRIVATE).getString(KEY_LOCK, null);
        } catch (Throwable unreadable) {
            return true;
        }
        if (json == null) return false;
        try {
            JSONArray windows = new JSONArray(json);
            for (int i = 0; i < windows.length(); i++) {
                JSONArray w = windows.getJSONArray(i);
                if (now >= w.getLong(0) && now < w.getLong(1)) return true;
            }
            return false;
        } catch (JSONException unreadable) {
            return true;
        }
    }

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
            // no foreground to hold: the plain wake takes the attention instead, and the ring ends here
            stopForegroundCompat();
            try { RemoteControlService.postWake(this); } catch (Throwable ignored) {} // best-effort here (N6): the ring ends either way
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            play();
        } catch (Throwable ignored) {
            // no sound this time: the notification still says what is happening
        }
        handler.removeCallbacks(finish);
        handler.postDelayed(finish, RING_MS);
        return START_NOT_STICKY;
    }

    /** A swipe from recents ends the ring, as the other services do since v1.0.97 (the zombie rule). */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        handler.removeCallbacks(finish);
        releaseTrack();
        stopForegroundCompat();
        stopSelf();
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(finish);
        releaseTrack();
        stopForegroundCompat();
        super.onDestroy();
    }

    /** Plays the melody on a loop until the service ends. The volume is lowered to the parent's ceiling first. */
    private void play() {
        releaseTrack();
        AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        clampToCeiling(am); // unconditional: a missing audio service clamps nothing, it never skips the clamp by a branch
        short[] pcm = melody();
        AudioTrack t = new AudioTrack(AudioManager.STREAM_MUSIC, SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_16BIT, pcm.length * 2, AudioTrack.MODE_STATIC);
        // every way out that did not start the track releases it (N7): an unreleased track holds native memory
        boolean playing = false;
        try {
            if (t.getState() != AudioTrack.STATE_INITIALIZED) return;
            t.write(pcm, 0, pcm.length);
            t.setLoopPoints(0, pcm.length - 1, -1);
            t.play();
            playing = true;
        } finally {
            if (!playing) t.release();
        }
        track = t;
        handler.removeCallbacks(reclamp);
        handler.postDelayed(reclamp, RECLAMP_MS);
    }

    /** Lowers the music volume to the parent's ceiling. It never raises the volume: the ceiling only lowers. */
    private void clampToCeiling(AudioManager am) {
        if (am == null) return;
        int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        if (max <= 0) return;
        int pct = getSharedPreferences(AUDIO_PREFS, Context.MODE_PRIVATE).getInt(KEY_CEILING, 100);
        int steps = KidsNativePlugin.percentToSteps(pct, max);
        if (am.getStreamVolume(AudioManager.STREAM_MUSIC) > steps) {
            am.setStreamVolume(AudioManager.STREAM_MUSIC, steps, 0);
        }
    }

    private void releaseTrack() {
        handler.removeCallbacks(reclamp); // no re-clamp of a track that is gone (N5)
        AudioTrack t = track;
        track = null;
        if (t == null) return;
        try { t.stop(); } catch (Throwable ignored) {}
        try { t.release(); } catch (Throwable ignored) {}
    }

    /**
     * One cycle of the melody as 16-bit mono PCM. Each note is a triangle wave under the in-app ring's
     * envelope (a short attack, a hold, a short release); a rest is silence.
     */
    static short[] melody() {
        int total = 0;
        for (double[] n : NOTES) total += samples(n[1]);
        short[] pcm = new short[total];
        int attack = samples(ATTACK_MS);
        int release = samples(RELEASE_MS);
        int at = 0;
        for (double[] n : NOTES) {
            int len = samples(n[1]);
            if (n[0] > 0) {
                for (int i = 0; i < len; i++) {
                    double phase = (double) i * n[0] / SAMPLE_RATE;
                    double tri = 4.0 * Math.abs(phase - Math.floor(phase + 0.5)) - 1.0;
                    double env = 1.0;
                    if (i < attack) env = (double) i / attack;
                    else if (i >= len - release) env = (double) (len - i) / release;
                    pcm[at + i] = (short) Math.round(tri * env * GAIN * Short.MAX_VALUE);
                }
            }
            at += len;
        }
        return pcm;
    }

    private static int samples(double ms) {
        return (int) Math.round(ms * SAMPLE_RATE / 1000.0);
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
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("שיחה נכנסת")
            .setContentText("ההורה מתקשר")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            // CATEGORY_CALL: this IS a call, and the full-screen intent below is the call's screen.
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setContentIntent(pi)
            .setFullScreenIntent(pi, true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "שיחות", NotificationManager.IMPORTANCE_HIGH);
        // The melody is the sound. The channel makes none of its own: a channel sound plays on the
        // notification stream, which is outside the parent's ceiling.
        ch.setSound(null, null);
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[] {0, 600, 400});
        nm.createNotificationChannel(ch);
    }
}
