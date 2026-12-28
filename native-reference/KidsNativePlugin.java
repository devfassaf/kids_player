package com.assaf.kidsplayer;

// Kids Player — the single custom native surface, six features:
//   1) keepAwake/allowSleep (F7): window-level FLAG_KEEP_SCREEN_ON. Needs NO permission
//      (not even WAKE_LOCK), survives the fullscreen custom-view swap, and is auto-scoped
//      to window visibility so background/resume need zero handling.
//   2) Share-intent inbox (F12b): MainActivity.handleShareIntent() enqueues into a STATIC
//      inbox (a share can arrive during super.onCreate(), long before JS boots), then
//      notifyListeners with retainUntilConsumed=true. JS boot order: addListener FIRST,
//      then getPendingShares() to drain. Double delivery is harmless (key dedupe in JS).
//   3) APK self-update installer (F14): FileProvider URI + ACTION_VIEW. Deliberately no
//      resolveActivity() — API 30+ package visibility returns null without <queries>,
//      a phantom failure.
//   4) exitApp (v1.0.4): finishAndRemoveTask + delayed process kill — App.exitApp()
//      only finish()es, which reads as "minimize" on real devices.
//   5) shareText (v1.0.5): the OS share sheet (ACTION_SEND chooser) — used by the
//      parent screen's "share the app" button; no plugin dependency needed.
//   6) Device credential (v1.0.26): BiometricPrompt with BIOMETRIC_WEAK |
//      DEVICE_CREDENTIAL — the FAST path back in for a parent who forgot the app's
//      code. Reports instead of throwing; the 24-hour wait in recovery.js is the
//      floor under it, because a child's tablet often has no lock screen at all.
//   7) copyText (v1.0.93): ClipboardManager.setPrimaryClip — the links list's
//      "📋 העתקת הרשימה". No permission, no new window (so it works under the kiosk
//      lock, where every share sheet is silently refused), and a failure is reported.
//   8) Remote-control device levers (v1.2.0): the media volume + a parent's ceiling over
//      it and a lock on the volume buttons, this window's brightness, the battery, and a
//      TextToSpeech voice for a message to a child who cannot read. Foreground-only and
//      permission-free; JS owns the protocol, this side only reaches the device.
//
// Canonical copy: native-reference/KidsNativePlugin.java — keep both in sync.

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.pm.PackageManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.view.WindowManager;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.util.ArrayDeque;

// v1.0.64 — POST_NOTIFICATIONS is declared here so Capacitor can REQUEST it. Declaring it
// in the manifest alone is not enough on Android 13+: it is a runtime permission, DENIED by
// default, and v1.0.63 shipped without ever asking — so the background-playback service
// started (the audio kept playing) and its notification was silently suppressed. Reported
// from a device: "השיר המשיך אבל לא הופיע כפתור".
// v1.3.0 — the second alias, LOC: the on-demand location read (docs/REMOTE_CONTROL.md §14.3).
// Asked only from locationRequest, which JS calls on the device itself; never at launch.
@CapacitorPlugin(name = "KidsNative", permissions = {
    @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = KidsNativePlugin.NOTIF),
    @Permission(strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION },
        alias = KidsNativePlugin.LOC)
})
public class KidsNativePlugin extends Plugin {

    /* ---------------- keep screen on (F7) ---------------- */

    @PluginMethod
    public void keepAwake(PluginCall call) { setKeepScreenOn(true); call.resolve(); }

    @PluginMethod
    public void allowSleep(PluginCall call) { setKeepScreenOn(false); call.resolve(); }

    private void setKeepScreenOn(boolean on) {
        Activity a = getActivity();
        if (a == null) return;
        a.runOnUiThread(() -> {
            if (on) a.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else a.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }

    /* ---------------- fullscreen orientation (v1.0.54) ---------------- */

    /**
     * v1.0.54 — a fullscreen video plays LANDSCAPE, always (user request: like YouTube).
     * The WebView cannot override the SYSTEM rotation lock; only an activity-level
     * request can, and it is exactly what YouTube itself does on fullscreen entry.
     * 'landscape' = SENSOR_LANDSCAPE (both ways of holding the device); anything else
     * restores UNSPECIFIED — back to the system's own rule, so leaving fullscreen on a
     * rotation-locked phone returns to portrait like every other app. configChanges in
     * the manifest already includes orientation|screenSize, so the request rotates the
     * live WebView without recreating the activity.
     */
    @PluginMethod
    public void setOrientation(PluginCall call) {
        String mode = call.getString("mode", "auto");
        Activity a = getActivity();
        if (a != null) {
            a.runOnUiThread(() -> {
                try {
                    a.setRequestedOrientation("landscape".equals(mode)
                            ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                            : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                } catch (Exception ignored) { /* never take the player down over rotation */ }
            });
        }
        call.resolve();
    }

    /* ---------------- TV detection (v1.0.9) ---------------- */

    /** Are we on Android TV / Google TV? Drives the 10-foot layout + D-pad focus mode. */
    @PluginMethod
    public void isTv(PluginCall call) {
        android.app.UiModeManager ui =
                (android.app.UiModeManager) getContext().getSystemService(Context.UI_MODE_SERVICE);
        boolean tv = ui != null
                && ui.getCurrentModeType() == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION;
        JSObject ret = new JSObject();
        ret.put("value", tv);
        call.resolve(ret);
    }

    /* ---------------- is a call happening? (v1.0.57) ---------------- */

    /**
     * The audio mode, as one lower-case word. This is how the app knows a video was
     * interrupted by a CALL and not by the child, the power button or a home tap — the
     * user's decision was "calls only", and the lifecycle alone cannot tell them apart.
     *
     * AudioManager.getMode() and NOT TelephonyManager: it needs NO PERMISSION (READ_PHONE_STATE
     * is a runtime permission on a child's tablet, and asking for it to resume a video would be
     * absurd), and it catches VoIP too — WhatsApp, Messenger and the rest report
     * MODE_IN_COMMUNICATION, which a telephony listener never sees.
     *
     * Polled rather than pushed on purpose: OnModeChangedListener is API 31+, and this app
     * runs on much older tablets. The poll is one in-process getter, and JS only runs it
     * around a paused video.
     *
     * An unknown or unreadable state answers "unknown", never "normal": the JS side treats
     * unknown as "no evidence of a call", so a device that cannot answer simply never
     * auto-resumes — the same direction the browser takes.
     */
    @PluginMethod
    public void audioMode(PluginCall call) {
        String mode = "unknown";
        try {
            android.media.AudioManager am =
                    (android.media.AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                int m = am.getMode();
                if (m == android.media.AudioManager.MODE_NORMAL) mode = "normal";
                else if (m == android.media.AudioManager.MODE_RINGTONE) mode = "ringtone";
                else if (m == android.media.AudioManager.MODE_IN_CALL) mode = "in_call";
                else if (m == android.media.AudioManager.MODE_IN_COMMUNICATION) mode = "in_communication";
                else mode = "other";
            }
        } catch (Exception ignored) { }
        JSObject ret = new JSObject();
        ret.put("value", mode);
        call.resolve(ret);
    }

    /* ---------------- open a link outside the app (v1.0.14) ---------------- */

    /**
     * Hands an https link to the system browser. The in-app WebView deliberately
     * blocks external navigation and popups (child safety), so parent-facing links
     * (donation pages) can only leave through an explicit intent like this one.
     * Refuses anything that isn't http(s) — no intent:// or file:// smuggling.
     */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("bad-url");
            return;
        }
        try {
            noteLegitLeave(); // v1.0.95: the browser is a deliberate way out — not a leak
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("no-browser");
        }
    }

    /* ---------------- exit lock via screen pinning (v1.0.11) ---------------- */
    // Android does NOT let apps intercept the HOME button — the sanctioned kiosk
    // mechanism is lock-task ("screen pinning"): home/recents/back are contained by
    // the OS. Without device-owner provisioning the FIRST startLockTask shows a
    // one-time system confirmation; our own stopLockTask() (parent-PIN gated in JS)
    // exits it without device credentials.

    /**
     * v1.0.36: pin/unpin are NOT idempotent at the OS level, so every caller must check
     * first. stopLockTask() on many devices shows the DEVICE keyguard ("lock device when
     * unpinning" is a system setting we cannot read or change) — a redundant unpin locked
     * the whole TABLET mid-profile-switch (field report). startLockTask() while already
     * pinned re-runs the pinning ceremony on some OEMs. This is the one gate for both.
     */
    private boolean inLockTask() { return inLockTaskStatic(getContext()); }

    /** v1.0.76: static twin, so the PiP hooks (no plugin instance in hand) read the SAME gate. */
    static boolean inLockTaskStatic(Context ctx) {
        try {
            android.app.ActivityManager am =
                    (android.app.ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            return am != null
                    && am.getLockTaskModeState() != android.app.ActivityManager.LOCK_TASK_MODE_NONE;
        } catch (Exception ignored) { return false; }
    }

    @PluginMethod
    public void lockTask(PluginCall call) {
        Activity a = getActivity();
        if (a == null) { call.reject("no-activity"); return; }
        if (inLockTask()) { call.resolve(); return; } // already pinned — never re-pin
        a.runOnUiThread(() -> {
            try { a.startLockTask(); call.resolve(); }
            catch (Exception e) { call.reject("lock-failed: " + e.getMessage()); }
        });
    }

    @PluginMethod
    public void unlockTask(PluginCall call) {
        Activity a = getActivity();
        if (a == null) { call.reject("no-activity"); return; }
        if (!inLockTask()) { call.resolve(); return; } // not pinned — never poke the keyguard
        a.runOnUiThread(() -> {
            try { a.stopLockTask(); } catch (Exception ignored) {}
            call.resolve();
        });
    }

    @PluginMethod
    public void isTaskLocked(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("value", inLockTask());
        call.resolve(ret);
    }

    /* ---------------- TV kiosk key guard (v1.0.95) ---------------- */
    // The remote's dedicated app buttons (YouTube/Netflix/Prime) walk a child straight out
    // of the app even with the exit lock on: most TV devices have no screen-pinning setting,
    // so startLockTask() silently never engages there, and some firmwares launch the target
    // app below Android entirely (field report 2026-11-03). Two best-effort layers, both
    // armed ONLY by the synced exitLock setting (pushed from JS — the setPipState shape,
    // because the OS pin state is NOT the setting on a TV) AND only on a TV:
    //   1) MainActivity.dispatchKeyEvent swallows every key that is not on the whitelist
    //      (keyAllowedUnderGuard) — catches remotes whose app buttons arrive as KeyEvents,
    //      and starves the system's unhandled-key fallback that launches apps on others.
    //   2) MainActivity.onStop calls maybeReclaimForeground: the app lost the foreground
    //      with the guard armed and no legitimate departure flagged — pull the task back
    //      (REORDER_TASKS, a normal install-time permission).
    // KNOWN BOUNDS, stated rather than papered over: a firmware that handles the button
    // below Android delivers no key event, and Android 12+ background-activity-launch
    // enforcement may refuse the re-front — the real proof is the device checklist.

    private static volatile boolean kioskGuardOn = false;
    private static volatile long legitLeaveAt = 0L;
    private static final long LEGIT_LEAVE_WINDOW_MS = 15000;

    /** A deliberate way OUT is about to open (share chooser, installer, browser, the Google
        consent, a system file picker) — the watchdog must not yank the user back from it. */
    static void noteLegitLeave() { legitLeaveAt = android.os.SystemClock.uptimeMillis(); }

    /** The JS twin of noteLegitLeave, for departures that never cross this plugin — the
        file pickers open through a DOM input element straight into a system activity. */
    @PluginMethod
    public void allowLeave(PluginCall call) { noteLegitLeave(); call.resolve(); }

    /** JS pushes the exitLock SETTING here (applyExitLock, the settings toggle, the boot
        arm). SystemClock-based and volatile for the same reason the PiP statics are: the
        key filter and the stop hook read it synchronously, with no bridge in reach. */
    @PluginMethod
    public void setKioskGuard(PluginCall call) {
        kioskGuardOn = Boolean.TRUE.equals(call.getBoolean("on", false));
        call.resolve();
    }

    /** Static twin of the isTv @PluginMethod — the key filter runs per key press and has no
        plugin instance in hand. Cached: the UI mode type is stable for the process's life. */
    private static volatile int tvModeCached = -1; // -1 unknown, 0 no, 1 yes
    static boolean isTvStatic(Context ctx) {
        if (tvModeCached >= 0) return tvModeCached == 1;
        try {
            android.app.UiModeManager ui =
                    (android.app.UiModeManager) ctx.getSystemService(Context.UI_MODE_SERVICE);
            tvModeCached = (ui != null
                    && ui.getCurrentModeType() == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION)
                    ? 1 : 0;
        } catch (Exception ignored) { tvModeCached = 0; }
        return tvModeCached == 1;
    }

    static boolean keyGuardArmed(Context ctx) { return kioskGuardOn && isTvStatic(ctx); }

    /**
     * The whitelist. Everything the app itself consumes keeps flowing — D-pad + OK (the
     * whole TV UI, ui/dpad.js), BACK (nav.handleBack), any key that TYPES a character
     * (the PIN digits and the parent screen's text fields; an app-launch key carries no
     * unicode char), the media keys (the MediaSession owns them, v1.0.88/92), and VOLUME,
     * which must reach the SYSTEM untouched. Everything else — the vendor app-shortcut
     * range (Netflix 181/190/193…, one Sony code shared by several apps), APP_SWITCH,
     * SEARCH/ASSIST, GUIDE/TV/SETTINGS and every unknown OEM code — is swallowed while
     * the guard is armed, so neither the WebView nor the system fallback ever acts on it.
     */
    static boolean keyAllowedUnderGuard(android.view.KeyEvent e) {
        int c = e.getKeyCode();
        if (c >= android.view.KeyEvent.KEYCODE_DPAD_UP
                && c <= android.view.KeyEvent.KEYCODE_DPAD_CENTER) return true; // 19–23
        if (c == android.view.KeyEvent.KEYCODE_BACK
                || c == android.view.KeyEvent.KEYCODE_ENTER
                || c == android.view.KeyEvent.KEYCODE_NUMPAD_ENTER) return true;
        if (c == android.view.KeyEvent.KEYCODE_VOLUME_UP
                || c == android.view.KeyEvent.KEYCODE_VOLUME_DOWN
                || c == android.view.KeyEvent.KEYCODE_VOLUME_MUTE) return true;
        if (c == android.view.KeyEvent.KEYCODE_HEADSETHOOK
                || (c >= android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                        && c <= android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) // 85–90
                || c == android.view.KeyEvent.KEYCODE_MEDIA_PLAY
                || c == android.view.KeyEvent.KEYCODE_MEDIA_PAUSE) return true;
        try { if (e.getUnicodeChar() != 0) return true; } catch (Exception ignored) { }
        return false;
    }

    /**
     * Layer 2 — the re-front watchdog, called from MainActivity.onStop AFTER super (the
     * v1.0.76 PiP bookkeeping is order-pinned to run first). Fires only when the guard is
     * armed, the activity is not finishing (exitApp flags a legit leave anyway), PiP is not
     * the reason the activity stopped, and nothing legitimate opened a way out in the last
     * LEGIT_LEAVE_WINDOW_MS. Tries again once, half a second later — some launchers land
     * their own task a beat after ours stops. TOTAL: a watchdog must never crash onStop.
     */
    static void maybeReclaimForeground(Activity a) {
        try {
            if (!keyGuardArmed(a)) return;
            if (a.isFinishing()) return;
            if (Build.VERSION.SDK_INT >= 24 && a.isInPictureInPictureMode()) return;
            long since = android.os.SystemClock.uptimeMillis() - legitLeaveAt;
            if (legitLeaveAt > 0 && since < LEGIT_LEAVE_WINDOW_MS) return;
            reclaimTask(a);
            new android.os.Handler(android.os.Looper.getMainLooper())
                    .postDelayed(() -> { try { reclaimTask(a); } catch (Throwable ignored) { } }, 500);
        } catch (Throwable ignored) { }
    }

    private static void reclaimTask(Activity a) {
        try {
            android.app.ActivityManager am =
                    (android.app.ActivityManager) a.getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null) { am.moveTaskToFront(a.getTaskId(), 0); return; }
        } catch (Throwable ignored) { }
        try {
            Intent i = new Intent(a, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
            a.startActivity(i);
        } catch (Throwable ignored) { }
    }

    /* ---------------- real exit (v1.0.4) ---------------- */

    /**
     * App.exitApp() only calls activity.finish(): the task stays in recents and on some
     * launchers the app just minimizes. finishAndRemoveTask() removes the whole task;
     * the delayed System.exit ensures the process dies even if a plugin holds it alive.
     */
    /**
     * The JS's clip hold (platform.setExitHold): while a peek clip is on its way to Drive, a PiP close
     * waits for it (closeDismissedPip). The flag is read by the close and by nothing else.
     */
    @PluginMethod
    public void setExitHold(PluginCall call) {
        exitHold = call.getBoolean("on", false);
        call.resolve();
    }

    @PluginMethod
    public void exitApp(PluginCall call) {
        call.resolve(); // resolve first — the webview is about to die
        noteLegitLeave(); // v1.0.95: a PIN-gated exit must not be yanked back by the guard
        Activity a = getActivity();
        if (a == null) { System.exit(0); return; }
        a.runOnUiThread(() -> {
            try { a.stopLockTask(); } catch (Exception ignored) {} // pinned task can't finish
            a.finishAndRemoveTask();
            new android.os.Handler(android.os.Looper.getMainLooper())
                    .postDelayed(() -> System.exit(0), 250);
        });
    }

    /* ---------------- share sheet (v1.0.5) ---------------- */

    /**
     * v1.0.93 — the share chooser CANNOT appear over a pinned screen (the kiosk lock):
     * Android silently drops a new task over lock-task mode, so startActivity "succeeds",
     * nothing is shown, and the JS side used to announce "a share window opened". Refuse
     * first, with a code the JS side reads, so it can say why — and offer the copy instead.
     * Never unpin to share: stopLockTask raises the device keyguard (v1.0.36).
     */
    private boolean refuseUnderLockTask(PluginCall call) {
        if (!inLockTask()) return false;
        call.reject("locked", "LOCKED");
        return true;
    }

    /** Opens the system share chooser with plain text (link + explanation). */
    @PluginMethod
    public void shareText(PluginCall call) {
        String text = call.getString("text");
        if (text == null || text.isEmpty()) { call.reject("no-text"); return; }
        if (refuseUnderLockTask(call)) return;
        noteLegitLeave(); // v1.0.95: the chooser is a deliberate way out
        String subject = call.getString("subject");
        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/plain");
            send.putExtra(Intent.EXTRA_TEXT, text);
            if (subject != null && !subject.isEmpty()) send.putExtra(Intent.EXTRA_SUBJECT, subject);
            Intent chooser = Intent.createChooser(send, null);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve();
        } catch (Exception e) {
            call.reject("share-failed: " + e.getMessage());
        }
    }

    /**
     * v1.0.38 — the system share chooser on a FILE (the links export).
     *
     * shareText cannot do this: it is text/plain + EXTRA_TEXT and rejects an empty body.
     * The URI must come from our FileProvider (authority <applicationId>.fileprovider,
     * declared in the manifest) — handing out a raw file:// URI throws FileUriExposedException
     * on API 24+ — and the receiving app needs FLAG_GRANT_READ_URI_PERMISSION or it opens an
     * empty document. res/xml/file_paths.xml must contain an <external-files-path> entry
     * covering exports/, or getUriForFile throws IllegalArgumentException for this path.
     */
    @PluginMethod
    public void shareFile(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) { call.reject("no-path"); return; }
        String mimeType = call.getString("mimeType");
        if (mimeType == null || mimeType.isEmpty()) mimeType = "text/plain";
        String subject = call.getString("subject");
        if (refuseUnderLockTask(call)) return;
        noteLegitLeave(); // v1.0.95: the chooser is a deliberate way out
        try {
            File f = new File(path);
            // v1.0.93 — a PERCENT-ENCODED path (Filesystem.writeFile answers
            // Uri.fromFile(..).toString(), which encodes the Hebrew profile name in the export's
            // file name) never exists as typed. The JS side decodes it now; this is the backstop
            // for an older JS bundle, and the reason the share sheet never opened in the field.
            if (!f.exists()) f = new File(Uri.decode(path));
            if (!f.exists()) { call.reject("no-file"); return; }
            Context ctx = getContext();
            Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", f);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mimeType);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            if (subject != null && !subject.isEmpty()) send.putExtra(Intent.EXTRA_SUBJECT, subject);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, null);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            ctx.startActivity(chooser);
            call.resolve();
        } catch (Exception e) {
            // Every failure here is recoverable by the JS side (it falls back to sharing the
            // list as text, then the clipboard), so reject rather than crash.
            call.reject("share-file-failed: " + e.getMessage());
        }
    }

    /* ---------------- clipboard (v1.0.93) ---------------- */

    /**
     * Put plain text on the system clipboard (the links list's "📋 העתקת הרשימה").
     *
     * Native rather than navigator.clipboard: it needs no permission, works on every
     * WebView version, and — unlike a share sheet — opens no window, so the kiosk lock
     * cannot swallow it. On the UI thread because getSystemService(CLIPBOARD_SERVICE) needs a
     * Looper on the oldest supported APIs. A clip too large for the system throws
     * (TransactionTooLargeException, rethrown from the system server) and is REPORTED, so the
     * JS side shows the list to copy by hand instead of claiming it was copied.
     * Never reads the clipboard back: on Android 12+ that pops a "pasted from your clipboard"
     * toast over the parent's screen.
     */
    @PluginMethod
    public void copyText(PluginCall call) {
        String text = call.getString("text");
        if (text == null || text.isEmpty()) { call.reject("no-text"); return; }
        String label = call.getString("label");
        final String clipLabel = label == null ? "" : label;
        final Activity a = getActivity();
        if (a == null) { call.reject("no-activity"); return; }
        a.runOnUiThread(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) a.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null) { call.reject("no-clipboard"); return; }
                cm.setPrimaryClip(ClipData.newPlainText(clipLabel, text));
                call.resolve();
            } catch (Exception e) {
                call.reject("copy-failed: " + e.getMessage());
            }
        });
    }

    /* ---------------- notification permission (v1.0.64) ---------------- */

    static final String NOTIF = "notifications";

    /**
     * v1.0.64 — ask for POST_NOTIFICATIONS, and answer whether it is granted.
     *
     * Called from JS at the ONE moment it makes sense: when a parent switches background
     * playback ON. Asking at launch would be a prompt with no context on a child's tablet;
     * asking when the screen goes off would be a dialog nobody is there to see.
     *
     * Below API 33 there is no such permission and the answer is always "granted" — the
     * notification simply shows.
     */
    @PluginMethod
    public void ensureNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33) { resolveGranted(call, true); return; }
        if (getPermissionState(NOTIF) == PermissionState.GRANTED) { resolveGranted(call, true); return; }
        requestPermissionForAlias(NOTIF, call, "notifPermCallback");
    }

    @PermissionCallback
    private void notifPermCallback(PluginCall call) {
        resolveGranted(call, getPermissionState(NOTIF) == PermissionState.GRANTED);
    }

    private void resolveGranted(PluginCall call, boolean granted) {
        JSObject o = new JSObject();
        o.put("granted", granted);
        call.resolve(o);
    }

    /** v1.3.0 — the wake's notification prompt; the same alias and answer as above. */
    @PluginMethod
    public void notifyPermission(PluginCall call) { ensureNotificationPermission(call); }

    /**
     * v1.3.1 (plan item 9) — is the notification grant held RIGHT NOW? A READ: it never asks (the prompt is
     * ensureNotificationPermission, pressed by a parent on this device's own switch-on). The remote tab shows
     * its notifications row from this answer. Below API 33 there is no such permission: granted.
     */
    @PluginMethod
    public void notificationsGranted(PluginCall call) {
        resolveGranted(call, Build.VERSION.SDK_INT < 33 || getPermissionState(NOTIF) == PermissionState.GRANTED);
    }

    /* ---------------- v1.3.0 Phase 2: device-admin screen-off ---------------- */
    // ONE policy (res/xml/device_admin.xml: force-lock). A person activates it on the device,
    // through the system's own screen; the app never confirms it. No wipe, no password policy.
    // Never stopLockTask here: unpinning raises the keyguard (v1.0.36).

    private android.content.ComponentName adminComponent() {
        return new android.content.ComponentName(getContext(), KidsAdminReceiver.class);
    }

    private boolean adminActive() {
        try {
            android.app.admin.DevicePolicyManager dpm = (android.app.admin.DevicePolicyManager)
                getContext().getSystemService(Context.DEVICE_POLICY_SERVICE);
            return dpm != null && dpm.isAdminActive(adminComponent());
        } catch (Throwable t) { return false; }
    }

    @PluginMethod
    public void adminStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("active", adminActive());
        call.resolve(ret);
    }

    @PluginMethod
    public void adminRequest(PluginCall call) {
        Activity a = getActivity();
        if (a == null) { call.reject("no-activity"); return; }
        if (refuseUnderLockTask(call)) return;
        noteLegitLeave(); // the system's activation screen is a deliberate way out
        try {
            Intent i = new Intent(android.app.admin.DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                .putExtra(android.app.admin.DevicePolicyManager.EXTRA_DEVICE_ADMIN, adminComponent())
                .putExtra(android.app.admin.DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                    "מאפשר להורה לכבות את המסך מרחוק. אפשר לבטל בכל רגע מההגדרות.");
            a.startActivity(i);
            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject("failed", "FAILED");
        }
    }

    @PluginMethod
    public void screenOff(PluginCall call) {
        if (!adminActive()) { call.reject("noadmin", "noadmin"); return; }
        try {
            android.app.admin.DevicePolicyManager dpm = (android.app.admin.DevicePolicyManager)
                getContext().getSystemService(Context.DEVICE_POLICY_SERVICE);
            dpm.lockNow();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject("noadmin", "noadmin");
        }
    }

    /* ---------------- v1.3.0 Phase 2: on-demand location read ---------------- */
    // Overt and opt-in on the device: the grant is asked on the tablet itself, and a read
    // happens only when called. Foreground grants only — no ACCESS_BACKGROUND_LOCATION.

    static final String LOC = "location";
    private static final long LOC_FRESH_MS = 120_000L;
    private static final long LOC_TIMEOUT_MS = 6_000L; // JS LOC_NATIVE_TIMEOUT_MS: under the engine's 10 s answer

    private boolean hasLocationGrant() {
        try {
            Context ctx = getContext();
            return androidx.core.content.ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED
                || androidx.core.content.ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable t) { return false; }
    }

    @PluginMethod
    public void locationPermission(PluginCall call) { resolveGranted(call, hasLocationGrant()); }

    @PluginMethod
    public void locationRequest(PluginCall call) {
        if (hasLocationGrant()) { resolveGranted(call, true); return; }
        requestPermissionForAlias(LOC, call, "locPermCallback");
    }

    @PermissionCallback
    private void locPermCallback(PluginCall call) {
        // fine OR coarse: Android 12's "approximate" grant is a grant
        resolveGranted(call, hasLocationGrant());
    }

    private static long locationAgeMs(android.location.Location l) {
        long nanos = l.getElapsedRealtimeNanos();
        if (nanos > 0) return (android.os.SystemClock.elapsedRealtimeNanos() - nanos) / 1_000_000L;
        return System.currentTimeMillis() - l.getTime();
    }

    @android.annotation.SuppressLint("MissingPermission")
    private static android.location.Location lastKnown(android.location.LocationManager lm, String provider) {
        try { return lm.getLastKnownLocation(provider); } catch (Throwable t) { return null; }
    }

    private static boolean providerOn(android.location.LocationManager lm, String provider) {
        try { return lm.isProviderEnabled(provider); } catch (Throwable t) { return false; }
    }

    private static void resolveLocation(PluginCall call, android.location.Location l, String src) {
        JSObject ret = new JSObject();
        ret.put("lat", l.getLatitude());
        ret.put("lon", l.getLongitude());
        ret.put("acc", l.hasAccuracy() ? (Object) (double) l.getAccuracy() : org.json.JSONObject.NULL);
        ret.put("at", l.getTime());
        ret.put("src", src);
        call.resolve(ret);
    }

    @android.annotation.SuppressLint("MissingPermission")
    @PluginMethod
    public void locationRead(PluginCall call) {
        if (!hasLocationGrant()) { call.reject("no-permission", "no-permission"); return; }
        final android.location.LocationManager lm;
        try {
            lm = (android.location.LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        } catch (Throwable t) { call.reject("disabled", "disabled"); return; }
        if (lm == null) { call.reject("disabled", "disabled"); return; }
        final String GPS = android.location.LocationManager.GPS_PROVIDER;
        final String NET = android.location.LocationManager.NETWORK_PROVIDER;
        boolean gpsOn = providerOn(lm, GPS);
        boolean netOn = providerOn(lm, NET);
        if (!gpsOn && !netOn) { call.reject("disabled", "disabled"); return; }

        android.location.Location a = lastKnown(lm, GPS);
        android.location.Location b = lastKnown(lm, NET);
        android.location.Location best = a;
        if (b != null && (best == null || locationAgeMs(b) < locationAgeMs(best))) best = b;
        if (best != null && locationAgeMs(best) < LOC_FRESH_MS) { resolveLocation(call, best, "last"); return; }

        // EVERY enabled provider is asked, and the first fix settles the call: indoors the network
        // answers in about a second while GPS may never get a fix
        final java.util.List<String> providers = new java.util.ArrayList<>();
        if (netOn) providers.add(NET);
        if (gpsOn) providers.add(GPS);
        final java.util.concurrent.atomic.AtomicBoolean settled = new java.util.concurrent.atomic.AtomicBoolean(false);
        final android.os.Handler h = new android.os.Handler(android.os.Looper.getMainLooper());
        final Runnable[] timeout = new Runnable[1];
        // ONE listener per provider: a second request for the same listener replaces the first (API 30+)
        final java.util.List<android.location.LocationListener> listeners = new java.util.ArrayList<>();
        for (final String asked : providers) {
            listeners.add(new android.location.LocationListener() {
                @Override public void onLocationChanged(android.location.Location l) {
                    if (l == null || !settled.compareAndSet(false, true)) return;
                    h.removeCallbacks(timeout[0]);
                    for (android.location.LocationListener x : listeners) { try { lm.removeUpdates(x); } catch (Throwable ignored) {} }
                    resolveLocation(call, l, asked);
                }
                // implemented for API < 30, where these are abstract
                @Override public void onStatusChanged(String p, int status, android.os.Bundle extras) {}
                @Override public void onProviderEnabled(String p) {}
                @Override public void onProviderDisabled(String p) {}
            });
        }
        timeout[0] = () -> {
            if (!settled.compareAndSet(false, true)) return;
            for (android.location.LocationListener x : listeners) { try { lm.removeUpdates(x); } catch (Throwable ignored) {} }
            call.reject("timeout", "timeout");
        };
        h.post(() -> {
            if (settled.get()) return;
            // each provider is asked on its own: one that throws does not stop another that can answer;
            // the read is refused only when EVERY request failed, with the first failure's code
            String firstCode = null;
            int asked = 0;
            for (int i = 0; i < providers.size(); i++) {
                String provider = providers.get(i);
                android.location.LocationListener listener = listeners.get(i);
                try {
                    lm.requestSingleUpdate(provider, listener, android.os.Looper.getMainLooper());
                    asked++;
                } catch (Throwable t) {
                    if (firstCode == null) firstCode = t instanceof SecurityException ? "no-permission" : "disabled";
                }
            }
            if (asked > 0) { h.postDelayed(timeout[0], LOC_TIMEOUT_MS); return; }
            if (!settled.compareAndSet(false, true)) return;
            for (android.location.LocationListener x : listeners) { try { lm.removeUpdates(x); } catch (Throwable ignored) {} }
            String code = firstCode != null ? firstCode : "disabled";
            call.reject(code, code);
        });
    }

    /* ---------------- v1.3.0 Phase 2: the wake's FCM token ---------------- */
    // Firebase is optional at build time. Without google-services.json Firebase never
    // initialises and getInstance() throws IllegalStateException: fall back to a token a
    // previous build stored (KidsMessagingService.onNewToken), else 'unavailable'.

    private String storedFcmToken() {
        try {
            return getContext().getSharedPreferences(KidsMessagingService.PREFS, Context.MODE_PRIVATE)
                .getString(KidsMessagingService.KEY_TOKEN, null);
        } catch (Throwable t) { return null; }
    }

    private void resolveFcmFallback(PluginCall call, java.util.concurrent.atomic.AtomicBoolean settled) {
        if (!settled.compareAndSet(false, true)) return;
        String stored = storedFcmToken();
        if (stored == null || stored.isEmpty()) { call.reject("unavailable", "unavailable"); return; }
        JSObject ret = new JSObject();
        ret.put("token", stored);
        call.resolve(ret);
    }

    @PluginMethod
    public void fcmToken(PluginCall call) {
        final java.util.concurrent.atomic.AtomicBoolean settled = new java.util.concurrent.atomic.AtomicBoolean(false);
        try {
            com.google.firebase.messaging.FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
                String t = null;
                try { if (task.isSuccessful()) t = task.getResult(); } catch (Throwable ignored) {}
                if (t == null || t.isEmpty()) { resolveFcmFallback(call, settled); return; }
                if (!settled.compareAndSet(false, true)) return;
                try {
                    getContext().getSharedPreferences(KidsMessagingService.PREFS, Context.MODE_PRIVATE)
                        .edit().putString(KidsMessagingService.KEY_TOKEN, t).apply();
                } catch (Throwable ignored) {}
                JSObject ret = new JSObject();
                ret.put("token", t);
                call.resolve(ret);
            });
        } catch (Throwable t) {
            resolveFcmFallback(call, settled);
        }
    }

    /* ---------------- background playback (v1.0.63) ---------------- */

    /**
     * v1.0.63 — keep playing when the app goes to the background (user request), for the
     * family's OWN audio/video files only. JS decides everything about WHAT plays; this
     * pair only runs the foreground service that lets Android keep it playing.
     *
     * ⚠️ CALLED WHILE THE APP IS STILL FOREGROUND. Since API 31 a backgrounded app may not
     * start a foreground service at all, so JS starts this when an eligible video begins
     * playing — not when the screen goes off, which is already too late.
     */
    @PluginMethod
    public void startBackgroundPlayback(PluginCall call) {
        Activity a = getActivity();
        if (a == null) { call.resolve(); return; }
        Intent i = new Intent(a, PlaybackService.class)
            .setAction(PlaybackService.ACTION_START)
            .putExtra("title", call.getString("title", ""))
            // v1.0.65 — the folder's name, shown as the "artist" line on a car display and
            // on the lock-screen widget. A song with no context is the one thing a driver
            // glancing at the screen cannot use.
            .putExtra("subtitle", call.getString("subtitle", ""))
            .putExtra("artB64", call.getString("artB64", ""))
            .putExtra("posMs", call.getInt("posMs", 0).longValue())
            .putExtra("durMs", call.getInt("durMs", 0).longValue())
            .putExtra("playing", call.getBoolean("playing", Boolean.TRUE));
        try {
            if (Build.VERSION.SDK_INT >= 26) a.startForegroundService(i);
            else a.startService(i);
        } catch (Throwable ignored) {
            // An OEM or a policy may refuse. Never crash a child's player over it: the
            // video simply pauses on background, exactly as it did before this feature.
        }
        call.resolve();
    }

    @PluginMethod
    public void stopBackgroundPlayback(PluginCall call) {
        Activity a = getActivity();
        if (a != null) {
            try { a.startService(new Intent(a, PlaybackService.class).setAction(PlaybackService.ACTION_STOP)); }
            catch (Throwable ignored) {}
        }
        call.resolve();
    }

    /* ---------------- the permanent remote-control service (v1.3.0) ---------------- */
    //
    // docs/REMOTE_CONTROL.md §8.2. JS decides WHEN (only while the app is on screen, and only for a
    // controlled, paired device); these methods do the one thing only the OS can do. The service holds
    // the process, the heartbeat is the native clock, and the wake is the same full-screen notification
    // the relay's FCM message posts.

    /** Start the service. Refused from the background on Android 12+, which JS knows — it asks from the screen only. */
    @PluginMethod
    public void startRemoteService(PluginCall call) {
        boolean started = false;
        Activity a = getActivity();
        if (a != null) {
            try {
                Intent i = new Intent(a, RemoteControlService.class).setAction(RemoteControlService.ACTION_START);
                if (Build.VERSION.SDK_INT >= 26) a.startForegroundService(i);
                else a.startService(i);
                started = true;
            } catch (Throwable ignored) {
                // Refused — a background start, or a grant that is missing. Nothing is crashed over it:
                // JS keeps the device as reachable as it was before, and asks again on the next screen-on.
            }
        }
        JSObject o = new JSObject();
        o.put("started", started);
        call.resolve(o);
    }

    /** Stop the service. Always permitted, from anywhere (including a finishing activity). */
    @PluginMethod
    public void stopRemoteService(PluginCall call) {
        Context c = getContext();
        if (c != null) {
            try { c.stopService(new Intent(c, RemoteControlService.class)); } catch (Throwable ignored) {}
        }
        call.resolve();
    }

    /**
     * Put the app on the screen for a command that waits for it: one full-screen wake notification. {kind: 'call'}
     * (v1.3.2) is a waiting RING: the tablet rings it with the call's own melody (CallRingService), as the relay's
     * call wake does. Any other kind is the plain wake.
     */
    @PluginMethod
    public void remoteWake(PluginCall call) {
        try {
            Context c = getContext();
            if ("call".equals(call.getString("kind"))) CallRingService.start(c, call.getBoolean("parent", false));
            else RemoteControlService.postWake(c);
        } catch (Throwable ignored) {}
        call.resolve();
    }

    /** Stop a call's ring: the app has taken the ring over, or the call is over (v1.3.2). Always permitted. */
    @PluginMethod
    public void callRingStop(PluginCall call) {
        try { CallRingService.stop(getContext()); } catch (Throwable ignored) {}
        call.resolve();
    }

    /** The calls switch, pushed by the app at boot and whenever a parent changes it. While it is off a call's wake rings nothing, and turning it off silences a ring that is sounding (v1.3.2). */
    @PluginMethod
    public void setCallRinging(PluginCall call) {
        try {
            boolean on = call.getBoolean("on", true);
            CallRingService.setCallsOn(getContext(), on);
            if (!on) CallRingService.stop(getContext());
        } catch (Throwable ignored) {}
        call.resolve();
    }

    /**
     * The call lock windows the app pushes (v1.3.2, docs/REMOTE_CONTROL.md §14.5): CallRingService keeps them, so a call from
     * a device that is not a parent's is refused under a lock while the app is CLOSED too. A value the store cannot keep is
     * rejected; the app then sends the windows again on its next push, and keeps none of them as sent.
     */
    @PluginMethod
    public void setCallLock(PluginCall call) {
        try {
            CallRingService.setLockWindows(getContext(), call.getString("windows", "[]"));
            call.resolve();
        } catch (Throwable bad) {
            call.reject("the lock windows were not stored");
        }
    }

    /** The service's heartbeat, delivered to JS as one plain event (no retained backlog: a late beat is stale). */
    static void emitRemoteBeat() {
        KidsNativePlugin p = instance;
        if (p == null) return;
        p.notifyListeners("remoteBeat", new JSObject());
    }

    /**
     * A notification button. RETAINED until consumed, like a share intent: the WebView may
     * be frozen when the parent taps ⏭ with the screen off, and a dropped command is a
     * button that does nothing.
     *
     * v1.0.97 — every command carries its EMIT STAMP (`at`, wall clock — the same clock as
     * JS Date.now()). The retained channel outlives a page-life, and a 'pause' a zombie
     * session emitted around a task removal used to land in the NEXT launch, pause the
     * boot-resumed video and get crowned a PERSON's pause. JS drops commands born before
     * its own page; a retained tap delivered minutes later IN THE SAME LIFE (a frozen
     * WebView, screen off) still runs, which is this channel's whole design promise.
     */
    public static void emitPlaybackCommand(String action) {
        KidsNativePlugin p = instance;
        if (p == null) return;
        JSObject o = new JSObject();
        o.put("action", action == null ? "" : action);
        o.put("at", System.currentTimeMillis());
        p.notifyListeners("playbackCommand", o, true);
    }

    /* ---------------- picture-in-picture (v1.0.76) ---------------- */
    //
    // HOME shrinks a playing video into Android's own floating window (user request,
    // opt-in per profile). JS PUSHES the decision ahead of time (setPipState) because
    // onUserLeaveHint is synchronous and cannot ask the bridge — the v1.0.63
    // bgPlayEnabled cached-decision shape, one layer down. MainActivity forwards its
    // lifecycle moments here so the logic lives in ONE file across both java copies.
    //
    // The window's X and expand affordances are ANDROID'S OWN; only ⏮/⏯/⏭ are ours
    // (RemoteActions). Their taps arrive as broadcasts and ride the EXISTING
    // playbackCommand channel — the same retained-until-consumed path the notification's
    // buttons use, so a command tapped while the WebView is busy is never lost.

    private static volatile boolean pipEligible = false;
    private static volatile boolean pipPlaying = false;
    private static volatile boolean pipActive = false;
    private static volatile long pipExitAt = 0L;

    private static final String PIP_PREV = "com.assaf.kidsplayer.PIP_PREV";
    private static final String PIP_TOGGLE = "com.assaf.kidsplayer.PIP_TOGGLE";
    private static final String PIP_NEXT = "com.assaf.kidsplayer.PIP_NEXT";

    /** Can this device PiP at all? API 26+ AND the system feature (not every tablet has it). */
    @PluginMethod
    public void pipSupported(PluginCall call) {
        boolean ok = Build.VERSION.SDK_INT >= 26 && hasPipFeature(getContext());
        JSObject ret = new JSObject();
        ret.put("value", ok);
        call.resolve(ret);
    }

    /**
     * The cached decision + the real play state (the state drives the ⏯ icon — the
     * v1.0.74 rule: the icon follows what the player REPORTED, never what was asked for).
     * Re-applying the params also live-updates an already-open window.
     */
    @PluginMethod
    public void setPipState(PluginCall call) {
        pipEligible = Boolean.TRUE.equals(call.getBoolean("eligible", false));
        pipPlaying = Boolean.TRUE.equals(call.getBoolean("playing", false));
        Activity a = getActivity();
        if (a != null) a.runOnUiThread(() -> applyPipParams(a));
        call.resolve();
    }

    private static boolean hasPipFeature(Context ctx) {
        try {
            return ctx.getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
        } catch (Throwable ignored) { return false; }
    }

    /** setPictureInPictureParams: arms auto-enter (API 31+) AND refreshes a live window. */
    static void applyPipParams(Activity a) {
        if (Build.VERSION.SDK_INT < 26 || !hasPipFeature(a)) return;
        try { a.setPictureInPictureParams(buildPipParams(a)); }
        catch (Throwable ignored) { /* never take the player down over a window param */ }
    }

    @androidx.annotation.RequiresApi(26)
    private static android.app.PictureInPictureParams buildPipParams(Activity a) {
        android.app.PictureInPictureParams.Builder b = new android.app.PictureInPictureParams.Builder();
        // 16:9 always — the library is long-form by doctrine (Shorts are excluded), and an
        // audio file's music scene renders at whatever shape the window gives it.
        b.setAspectRatio(new android.util.Rational(16, 9));
        java.util.List<android.app.RemoteAction> actions = new java.util.ArrayList<>();
        actions.add(pipAction(a, 1, R.drawable.ic_pip_prev, "הקודם", PIP_PREV));
        actions.add(pipAction(a, 2, pipPlaying ? R.drawable.ic_pip_pause : R.drawable.ic_pip_play,
                pipPlaying ? "השהיה" : "ניגון", PIP_TOGGLE));
        actions.add(pipAction(a, 3, R.drawable.ic_pip_next, "הבא", PIP_NEXT));
        b.setActions(actions);
        // API 31+: the system enters PiP by itself on the home GESTURE — smoother than the
        // onUserLeaveHint fallback, which still covers 26–30 and 3-button navigation.
        // Never under screen pinning: the kiosk's whole point is that HOME goes nowhere.
        if (Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(pipEligible && !inLockTaskStatic(a));
        return b.build();
    }

    @androidx.annotation.RequiresApi(26)
    private static android.app.RemoteAction pipAction(Activity a, int req, int icon, String title, String action) {
        // EXPLICIT (v1.3.1, review item 13): the button names its own receiver, which the manifest
        // declares android:exported="false". The old form was an implicit broadcast, and below API 33
        // its context-registered receiver was reachable from any app: a stranger could skip the track.
        Intent i = new Intent(action).setClass(a, PipActionReceiver.class);
        android.app.PendingIntent pi = android.app.PendingIntent.getBroadcast(a, req, i,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
        return new android.app.RemoteAction(
                android.graphics.drawable.Icon.createWithResource(a, icon), title, title, pi);
    }

    /** The HOME press (26–30 / 3-button nav): enter the floating window if JS armed it.
     *  On 31+ auto-enter usually beat us here and the redundant call is a harmless no-op. */
    static void maybeEnterPip(Activity a) {
        if (Build.VERSION.SDK_INT < 26 || !pipEligible || !hasPipFeature(a)) return;
        // The OS refuses PiP under screen pinning anyway; refusing here keeps the kiosk
        // decision explicit rather than an OS side effect (and skips a pointless throw).
        if (inLockTaskStatic(a)) return;
        try { a.enterPictureInPictureMode(buildPipParams(a)); }
        catch (Throwable ignored) { /* a refused window = an ordinary backgrounding */ }
    }

    /**
     * MainActivity.onPictureInPictureModeChanged → here. ORDER IS THE CONTRACT: Android
     * fires this BEFORE the onPause that PiP entry causes, and bridge events keep their
     * order — so JS learns "this pause is a shrink, not a backgrounding" before the
     * appStateChange that would otherwise pause the video (the v1.0.32 handler).
     */
    static void onPipModeChanged(Activity a, boolean isIn) {
        pipActive = isIn;
        if (!isIn) pipExitAt = android.os.SystemClock.uptimeMillis();
        KidsNativePlugin p = instance;
        if (p != null) {
            JSObject o = new JSObject();
            o.put("active", isIn);
            p.notifyListeners("pipChanged", o, true);
        }
    }

    /** MainActivity.onResume → here: an EXPAND back into the full app (pip → resumed). The app being
     *  back on screen voids a PiP close that has not ended the process yet: the close checks the count
     *  it was scheduled under, and a process exit already scheduled is cancelled. */
    static void onPipActivityResumed() {
        pipExitAt = 0L;
        pipGeneration++;
        if (pipExitHandler != null) { pipExitHandler.removeCallbacksAndMessages(null); pipExitHandler = null; }
    }

    /**
     * MainActivity.onStop → here. Two shapes mean "the floating window is no longer
     * visible", and JS must bank the spot and fall silent (its onPipHidden door):
     *   - the screen went off OVER the window (onStop arrives with pipActive still true);
     *   - the window was DISMISSED with its X (pipChanged(false), then onStop with no
     *     onResume in between — an EXPAND resumes instead of stopping, which is the tell).
     * No appStateChange fires for either: the activity already paused when PiP began.
     */
    static void onPipActivityStopped(Activity a) {
        boolean dismissed = !pipActive && pipExitAt > 0
                && android.os.SystemClock.uptimeMillis() - pipExitAt < 2000L;
        if (!pipActive && !dismissed) return;
        pipExitAt = 0L;
        // v1.3.0 — the X closes the APP (closeDismissedPip). Decided here, natively: the JS
        // handler below still runs and banks the playhead before the finish lands.
        if (dismissed) closeDismissedPip(a);
        KidsNativePlugin p = instance;
        if (p != null) {
            JSObject o = new JSObject();
            o.put("dismissed", dismissed);
            p.notifyListeners("pipHidden", o, true);
        }
    }

    /** v1.3.0 — the delay between the X and the finish: long enough for the JS pipHidden
     *  handler to bank the playhead (its writes are asynchronous), short enough to read as
     *  a close. */
    private static final long PIP_CLOSE_FINISH_MS = 350L;
    /** …and between the finish and the process exit: the finishing WebView must be torn down
     *  before the process dies. */
    private static final long PIP_CLOSE_KILL_MS = 1500L;
    /** A clip still on its way to Drive (JS: platform.setExitHold) holds the close: polled every
     *  EXIT_HOLD_POLL_MS, and never longer than EXIT_HOLD_MAX_MS from the X. */
    private static final long EXIT_HOLD_POLL_MS = 250L;
    private static final long EXIT_HOLD_MAX_MS = 30_000L;
    private static volatile boolean exitHold = false;
    /** Bumped by every return to the foreground: a PiP close scheduled before the bump is void. */
    private static int pipGeneration = 0;
    /** The process exit a PiP close has scheduled, so a return to the foreground can cancel it. */
    private static android.os.Handler pipExitHandler = null;

    /**
     * v1.3.0 — THE PiP WINDOW'S X CLOSES THE APP. Before, the X only backgrounded it: the
     * media notification stayed, and the next launch reopened a paused video (field reports
     * on v1.0.97–v1.1.1). The decision is native and does not wait for JS: the JS exitApp
     * route was tried in v1.0.99 and regressed (a leftover floating layer on the warm
     * reopen), so the close here is the finish-and-kill of exitApp, reached directly.
     *   - noteLegitLeave(): the re-front watchdog must not pull the app back over its own close;
     *   - finishAndRemoveTask(): the activity destroys, and MainActivity.onDestroy's isFinishing
     *     gate stops PlaybackService, so the media notification goes with it;
     *   - System.exit after a delay: the next launch is a COLD start, and no warm layer survives.
     * Never under screen pinning: a pinned task cannot finish, and stopLockTask would raise the
     * keyguard (v1.0.36). PiP itself is refused under pinning, so this is a belt, not a path.
     */
    private static void closeDismissedPip(Activity a) {
        try {
            if (a == null || inLockTaskStatic(a)) return;
            noteLegitLeave();
            final int generation = pipGeneration;
            final long asked = android.os.SystemClock.uptimeMillis();
            final android.os.Handler close = new android.os.Handler(android.os.Looper.getMainLooper());
            close.postDelayed(new Runnable() {
                @Override public void run() {
                    try {
                        if (generation != pipGeneration) return; // the app came back on screen first: this close is void
                        if (exitHold && android.os.SystemClock.uptimeMillis() - asked < EXIT_HOLD_MAX_MS) {
                            close.postDelayed(this, EXIT_HOLD_POLL_MS); // a clip is still on its way to Drive
                            return;
                        }
                        a.finishAndRemoveTask();
                        pipExitHandler = new android.os.Handler(android.os.Looper.getMainLooper());
                        pipExitHandler.postDelayed(() -> System.exit(0), PIP_CLOSE_KILL_MS);
                    } catch (Throwable ignored) { }
                }
            }, PIP_CLOSE_FINISH_MS);
        } catch (Throwable ignored) { }
    }

    /**
     * The PiP window's three buttons (v1.3.1, review item 13). The manifest declares this receiver
     * with android:exported="false" and no intent filter, so only this app's own PendingIntents reach
     * it, on every API level: no other app can send the action and skip the child's track. A tap with
     * no plugin loaded does nothing, as emitPlaybackCommand does for any command.
     */
    public static final class PipActionReceiver extends android.content.BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            String act = intent == null ? null : intent.getAction();
            if (PIP_PREV.equals(act)) emitPlaybackCommand("prev");
            else if (PIP_NEXT.equals(act)) emitPlaybackCommand("next");
            else if (PIP_TOGGLE.equals(act)) emitPlaybackCommand("toggle");
        }
    }

    /* ---------------- remote control: device levers (v1.2.0) ---------------- */
    //
    // A parent's phone steers this tablet (docs/REMOTE_CONTROL.md). JS owns the whole
    // protocol — who may command, what a command means, when it is too late to obey — and
    // this block is only the DEVICE facts and levers a WebView cannot reach by itself: the
    // media volume and a ceiling over it, this window's brightness, the battery, and a voice
    // for a message to a child who cannot read yet.
    //
    // PERMISSION-FREE, each by construction rather than by restraint:
    //   - STREAM_MUSIC is the stream the volume keys already move — any app may set it;
    //   - the brightness is THIS WINDOW's attribute, never the system setting (that one is
    //     WRITE_SETTINGS, a special-access permission this app deliberately does not hold),
    //     so it ends with the window;
    //   - the battery is a sticky broadcast anyone may read;
    //   - TextToSpeech needs only a <queries> entry to SEE the engine (API 30+ package
    //     visibility) — a declaration, not a permission.
    //
    // HOW FAR EACH ONE REACHES, said plainly — the first version of this comment claimed
    // "foreground-only by construction", and the review showed that was not true:
    //   - the volume policy is held for as long as this PROCESS lives, not only while the
    //     activity is in front: its receiver sits on the application context, so a ceiling
    //     still clamps the system slider while a video floats or plays with the screen off.
    //     When the process dies the policy is gone until the next launch pushes it again;
    //   - the brightness follows this WINDOW, and our own picture-in-picture window is
    //     still this window: a dimmed screen can stay dimmed while the video floats over
    //     the launcher (a device checklist item — docs/TESTING.md).
    //
    // The volume POLICY is pushed from JS into statics — the setKioskGuard / setPipState
    // shape, and for the same reason: MainActivity.dispatchKeyEvent and the volume-changed
    // receiver read it synchronously, with no bridge in reach. The statics outlive a page
    // reload inside one process ON PURPOSE (a limit must not lapse because the WebView
    // restarted), which is why JS pushes the policy on every boot — "no policy" included.
    //
    // EVERY FAILURE ANSWERS THE STATUS QUO. A broken guard must not eat a key, a junk policy
    // must not mute or lock a tablet nobody limited, and a missing voice says so instead of
    // letting the parent believe the child heard the message.

    private static final int MUSIC = android.media.AudioManager.STREAM_MUSIC;

    /** The main thread: the delayed re-clamp below, and every TextToSpeech step further down. */
    private static final android.os.Handler MAIN =
            new android.os.Handler(android.os.Looper.getMainLooper());

    /** The parent's ceiling, a percent of the stream's range. 100 = no ceiling. */
    private static volatile int volumeMaxPct = 100;
    /** The parent locked the tablet's volume BUTTONS (the phone can still set the level). */
    private static volatile boolean volumeKeysLocked = false;
    /**
     * The stream index a button lock HOLDS, or -1 for "nothing held". Consuming the keys
     * (volumeKeyBlocked) only stops the buttons this ACTIVITY is handed — and it is handed
     * none of them while a video floats in picture-in-picture, plays with the screen off,
     * on an Android TV whose system keeps the volume keys to itself, or when the level is
     * moved by the system slider or a Bluetooth headset. So a lock also freezes the LEVEL:
     * whatever moves it, enforceVolumePolicy puts it back. Frozen lazily — the first
     * enforcement after the lock arrives freezes what the ceiling left standing — and
     * moved only by the phone (setVolume), the one hand a button lock leaves free.
     */
    private static volatile int volumeHeldSteps = -1;
    /**
     * "Find the tablet" must ring at FULL volume, ceiling or not — and the two things that
     * hold the ceiling (the receiver below, and the enforcement inside every status read)
     * would pull a forced level straight back down. Until this instant they stand down.
     * BOUNDED ON PURPOSE: an override of a parental limit that lasts until somebody
     * remembers to cancel it is a limit one JS exception can lose for good. The next
     * ordinary setVolume ends it early; the clock ends it regardless, and
     * scheduleForceExpiry brings the CEILING back at that moment even if no key is pressed
     * and no status is read. It only has to outlast the longest ring the protocol allows
     * (60 s — remotelogic COMMANDS.ring).
     */
    private static volatile long volumeForceUntil = 0L;
    private static final long VOLUME_FORCE_HOLD_MS = 2 * 60 * 1000L;

    private static android.media.AudioManager audioManager(Context ctx) {
        return (android.media.AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
    }

    /**
     * THE percent → stream-index mapping. ONE helper, used by the ceiling, the setter and
     * the key guard, so the three can never disagree about where "40%" is — two mappings
     * that round differently would let a key press land one step above the cap that the
     * enforcement then pulls back: a volume that visibly fights itself.
     * FLOOR, never round: a percent must not buy MORE than it says (40% of 15 steps is 6;
     * 7 would be 47%). 0% is index 0 — "mute" has to mean silence — and ONLY 0% is: a
     * positive percent smaller than one step (5% of 15 steps floors to 0) is the lowest
     * AUDIBLE step, never silence. A parent who asked for a quiet ceiling did not ask for a
     * mute tablet, and a spoken message under such a ceiling would say nothing at all.
     */
    static int percentToSteps(int pct, int maxSteps) {
        if (maxSteps <= 0 || pct <= 0) return 0;
        if (pct >= 100) return maxSteps;
        return Math.max(1, (maxSteps * pct) / 100);
    }

    /**
     * A stream index as a percent of the stream's range — what the phone shows, and the
     * EXACT INVERSE of the floor above: CEILING, never round. Handing this number back to
     * percentToSteps lands on the same index for every stream of up to 100 steps, so
     * "put the volume back where it was" after a ring — or a parent re-sending the level
     * the phone shows — cannot walk the stream down. Rounded, step 2 of 15 read "13%" and
     * 13% floored back to step 1; step 1 of 30 read "3%" and came back MUTED.
     * 0 only for index 0, 100 only for the maximum. (Past 100 steps a percent is coarser
     * than the stream, and the round trip may land a step or two higher — under 1% of the
     * range.) What the phone is actually SHOWN goes through reportedPercent below.
     */
    private static int stepsToPercent(int steps, int maxSteps) {
        if (maxSteps <= 0 || steps <= 0) return 0;
        if (steps >= maxSteps) return 100;
        return (steps * 100 + maxSteps - 1) / maxSteps;
    }

    /**
     * The percent the PHONE is shown for a stream index: the inverse mapping, except that a
     * stream sitting inside the ceiling never reads ABOVE it. The one way it could is the
     * one-step minimum in percentToSteps — a 5% ceiling on a 15-step stream holds step 1,
     * which the inverse reads as 7% — and "7% under a 5% ceiling" on a parent's screen
     * looks like a limit that failed. The ceiling's own number maps back to that same
     * step, so showing it loses nothing.
     */
    private static int reportedPercent(int steps, int maxSteps) {
        int pct = stepsToPercent(steps, maxSteps);
        int ceiling = volumeMaxPct;
        if (steps > 0 && ceiling < 100 && steps <= percentToSteps(ceiling, maxSteps)) return Math.min(pct, ceiling);
        return pct;
    }

    /**
     * STREAM_MUSIC right now, 0..100 — or -1 when the stream cannot be read. NOT 0: 0 is a
     * real level ("muted"), and the siren puts back the level it found — an unreadable
     * stream reported as 0 would have it MUTE the tablet on its way out. Total.
     */
    private static int currentVolumePercent(Context ctx) {
        try {
            android.media.AudioManager am = audioManager(ctx);
            if (am == null) return -1;
            return reportedPercent(am.getStreamVolume(MUSIC), am.getStreamMaxVolume(MUSIC));
        } catch (Throwable ignored) { return -1; }
    }

    /**
     * Pull the stream back DOWN to the ceiling — and never anything else: no ceiling, a
     * stream already under it, or a forced ring still in progress all leave the volume
     * exactly where it is. The lower-only half of enforceVolumePolicy below, which is what
     * every caller goes through.
     * TOTAL — it runs inside a broadcast, where a throw is an app crash.
     */
    static void enforceVolumeCeiling(Context ctx) {
        try {
            int pct = volumeMaxPct;
            if (pct >= 100) return;
            if (android.os.SystemClock.elapsedRealtime() < volumeForceUntil) return;
            android.media.AudioManager am = audioManager(ctx);
            if (am == null) return;
            int cap = percentToSteps(pct, am.getStreamMaxVolume(MUSIC));
            // flags 0: no system volume panel — the correction must not draw over the video
            if (am.getStreamVolume(MUSIC) > cap) am.setStreamVolume(MUSIC, cap, 0);
        } catch (Throwable ignored) { }
    }

    /**
     * Putting a HELD level back is the one correction something else can answer: another
     * limiter app, or a headset that syncs a level of its own, would turn two corrections
     * into a loop at broadcast speed. So it has a budget — VOLUME_HOLD_FIXES per window —
     * and past it ONE trailing pass is booked for the end of the window instead: the level
     * is still put back, just never at the other side's pace. (The ceiling's lower-only
     * clamp is not budgeted: a limit is not something to give up under pressure.)
     * Called only from inside enforceVolumePolicy, i.e. under its lock.
     */
    private static final int VOLUME_HOLD_FIXES = 40;
    private static final long VOLUME_HOLD_WINDOW_MS = 2000L;
    private static long volumeHoldWindowAt = 0L;
    private static int volumeHoldFixes = 0;
    private static boolean volumeHoldRetryBooked = false;

    private static boolean holdBudgetLeft(Context ctx) {
        long now = android.os.SystemClock.elapsedRealtime();
        if (now - volumeHoldWindowAt >= VOLUME_HOLD_WINDOW_MS) { volumeHoldWindowAt = now; volumeHoldFixes = 0; }
        if (volumeHoldFixes < VOLUME_HOLD_FIXES) { volumeHoldFixes++; return true; }
        if (!volumeHoldRetryBooked) {
            volumeHoldRetryBooked = true;
            final Context app = ctx.getApplicationContext();
            MAIN.postDelayed(() -> holdRetry(app), VOLUME_HOLD_WINDOW_MS);
        }
        return false;
    }

    private static synchronized void holdRetry(Context app) {
        volumeHoldRetryBooked = false;
        enforceVolumePolicy(app);
    }

    /**
     * THE enforcement — the ceiling, then the hold. Everything that can notice the level
     * moved comes through here: the volume-changed receiver, a change in the audio
     * devices, the activity coming forward, every status read, the policy push itself, and
     * the timer that ends a forced ring.
     *   1. the ceiling — lower-only (enforceVolumeCeiling);
     *   2. the hold — while the buttons are locked the level is the parent's, so a level
     *      that moved is put back, up or down. A lock with nothing frozen yet (or frozen
     *      above a ceiling that came down since) freezes what step 1 left standing.
     * A forced ring stands both down, and when its hold runs out this is what brings the
     * level back: to the ceiling, and to the frozen level when there is one.
     * A level the system REFUSES (safe-volume with headphones, a vendor's own limiter) is
     * not fought: what it left standing becomes the held level.
     * synchronized: the bridge thread and the main thread both come through here, and a
     * freeze must not interleave with a restore. TOTAL — it runs inside a broadcast.
     */
    static synchronized void enforceVolumePolicy(Context ctx) {
        enforceVolumeCeiling(ctx);
        try {
            if (!volumeKeysLocked) return;
            if (android.os.SystemClock.elapsedRealtime() < volumeForceUntil) return;
            android.media.AudioManager am = audioManager(ctx);
            if (am == null) return;
            int cap = percentToSteps(volumeMaxPct, am.getStreamMaxVolume(MUSIC));
            int cur = am.getStreamVolume(MUSIC);
            int held = volumeHeldSteps;
            if (held < 0 || held > cap) { volumeHeldSteps = Math.min(cur, cap); return; }
            if (cur == held || !holdBudgetLeft(ctx)) return;
            // flags 0: no system volume panel — the correction must not draw over the video
            am.setStreamVolume(MUSIC, held, 0);
            int left = am.getStreamVolume(MUSIC);
            if (left != held) volumeHeldSteps = Math.min(left, cap);
        } catch (Throwable ignored) { }
    }

    /**
     * A forced level is re-clamped when its hold runs out — by a timer, not by luck. The
     * hold only makes the enforcement STAND DOWN; with nothing scheduled, a ring whose JS
     * died halfway would leave the tablet at full volume until the next volume event.
     * +250ms, and the two clocks differ in the safe direction: the Handler's stops in deep
     * sleep and the hold's does not, so the hold is always OVER when this runs (and a tablet
     * that slept through it is re-clamped by MainActivity.onResume the moment it wakes).
     * A later forced call posts its own; this one then finds the newer hold live and does
     * nothing.
     */
    private static void scheduleForceExpiry(Context ctx) {
        try {
            final Context app = ctx.getApplicationContext();
            MAIN.postDelayed(() -> enforceVolumePolicy(app), VOLUME_FORCE_HOLD_MS + 250L);
        } catch (Throwable ignored) { }
    }

    /**
     * The system broadcasts every volume change, and a drag on the SYSTEM slider never
     * passes dispatchKeyEvent — this receiver is the only thing that sees it. The action
     * is a literal because AudioManager's own constant for it is hidden from the SDK: the
     * string IS the API. Registered only while a POLICY exists — a ceiling or a button lock
     * (no policy = no receiver = zero cost) — and on the APPLICATION context: the policy is
     * a static that outlives an activity, and a receiver registered on an activity dies —
     * or leaks — with it.
     */
    private static final String VOLUME_CHANGED = "android.media.VOLUME_CHANGED_ACTION";
    private static android.content.BroadcastReceiver volumeReceiver = null;

    private static synchronized void syncVolumeReceiver(Context ctx) {
        try {
            Context app = ctx.getApplicationContext();
            boolean want = volumeMaxPct < 100 || volumeKeysLocked;
            if (want && volumeReceiver == null) {
                android.content.BroadcastReceiver r = new android.content.BroadcastReceiver() {
                    @Override
                    public void onReceive(Context context, Intent intent) {
                        enforceVolumePolicy(context);
                    }
                };
                android.content.IntentFilter f = new android.content.IntentFilter(VOLUME_CHANGED);
                // The export-flag rule: API 33+ wants the flag said out loud.
                // NOT_EXPORTED still receives this broadcast — the system itself sends it.
                if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(r, f, Context.RECEIVER_NOT_EXPORTED);
                else app.registerReceiver(r, f);
                volumeReceiver = r;
            } else if (!want && volumeReceiver != null) {
                android.content.BroadcastReceiver r = volumeReceiver;
                volumeReceiver = null;
                app.unregisterReceiver(r);
            }
        } catch (Throwable ignored) {
            // A refused registration costs the INSTANT correction only: the key guard never
            // needed it, and a change of audio device, the activity coming forward and every
            // status read re-assert the policy.
        }
    }

    /**
     * A level is PER OUTPUT: plugging headphones in, or a Bluetooth speaker connecting,
     * swaps the stream to that output's own remembered index — and no volume-changed
     * broadcast is promised for it. So while a policy exists, a change in the set of audio
     * devices re-asserts it: at once, and twice more shortly after (the route follows the
     * device list by a moment, and the first look can still read the old output).
     * API 23+ — the callback class does not exist below it, which is why every reference to
     * it lives in a class of its own: a device on API 22 never has to resolve it. There,
     * MainActivity.onResume and the next volume event are the belt.
     */
    private static Object routeWatch = null;
    private static final long[] ROUTE_SETTLE_MS = { 0L, 700L, 2500L };

    private static void reassertSoon(Context app) {
        try {
            for (long delay : ROUTE_SETTLE_MS) MAIN.postDelayed(() -> enforceVolumePolicy(app), delay);
        } catch (Throwable ignored) { }
    }

    private static final class RouteWatch extends android.media.AudioDeviceCallback {
        private final Context app;
        private RouteWatch(Context app) { this.app = app; }
        @Override
        public void onAudioDevicesAdded(android.media.AudioDeviceInfo[] added) { reassertSoon(app); }
        @Override
        public void onAudioDevicesRemoved(android.media.AudioDeviceInfo[] removed) { reassertSoon(app); }
        static Object attach(android.media.AudioManager am, Context app) {
            RouteWatch w = new RouteWatch(app);
            am.registerAudioDeviceCallback(w, MAIN);
            return w;
        }
        static void detach(android.media.AudioManager am, Object w) {
            am.unregisterAudioDeviceCallback((RouteWatch) w);
        }
    }

    private static synchronized void syncRouteWatch(Context ctx) {
        try {
            if (Build.VERSION.SDK_INT < 23) return;
            Context app = ctx.getApplicationContext();
            android.media.AudioManager am = audioManager(app);
            if (am == null) return;
            boolean want = volumeMaxPct < 100 || volumeKeysLocked;
            if (want && routeWatch == null) {
                routeWatch = RouteWatch.attach(am, app);
            } else if (!want && routeWatch != null) {
                Object w = routeWatch;
                routeWatch = null;
                RouteWatch.detach(am, w);
            }
        } catch (Throwable ignored) {
            // No watch = the pre-23 belt: onResume and the next volume event.
        }
    }

    /**
     * MainActivity.dispatchKeyEvent asks this FIRST, for every key. True = consume it.
     * Blocked: all three volume keys while the parent locked the buttons; and VOLUME_UP
     * alone while a ceiling exists and the stream already sits at (or above) it — DOWN and
     * MUTE stay free under a mere ceiling, because turning it down is never what the parent
     * forbade. Stopping the key is what keeps a ceiling QUIET: without it every press
     * would raise the stream, pop the system panel, and be pulled back a moment later.
     * A FIXED-VOLUME device (a TV box whose volume belongs to the television) is exempt
     * from the ceiling rule: its stream always reads "full", so the rule would swallow
     * every VOLUME_UP for ever while DOWN still worked — a remote that can only make the
     * television quieter. The button lock is not exempted here, but JS no longer pushes one
     * to such a device (remotelogic.fixedVolumeRefuses answers "not supported"): the level
     * behind those keys is the television's, and nothing in this file can hold it.
     * Any other key answers false after ONE comparison chain (this runs per key press, a
     * held D-pad included). TOTAL: a guard that throws must not become a dead keyboard.
     */
    static boolean volumeKeyBlocked(Context ctx, android.view.KeyEvent e) {
        try {
            int c = e.getKeyCode();
            if (c != android.view.KeyEvent.KEYCODE_VOLUME_UP
                    && c != android.view.KeyEvent.KEYCODE_VOLUME_DOWN
                    && c != android.view.KeyEvent.KEYCODE_VOLUME_MUTE) return false;
            if (volumeKeysLocked) return true;
            int pct = volumeMaxPct;
            if (c != android.view.KeyEvent.KEYCODE_VOLUME_UP || pct >= 100) return false;
            android.media.AudioManager am = audioManager(ctx);
            if (am == null || am.isVolumeFixed()) return false;
            return am.getStreamVolume(MUSIC) >= percentToSteps(pct, am.getStreamMaxVolume(MUSIC));
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * What the parent's phone shows about this tablet -> { volume, volumeMax,
     * volumeKeysLocked, volumeFixed, brightness, battery, charging, model, manufacturer,
     * sdk }. Never rejects: each fact fails to its own "unknown" (battery -1, volume -1)
     * instead of taking the whole answer down — a status with one hole is still a status.
     * volumeFixed = this device's volume is not Android's to move (a TV box behind a
     * television): the slider and the ceiling do nothing there, and the phone should be
     * able to say so instead of showing a control that silently fails.
     *
     * The policy is RE-ASSERTED before the volume is read, so the number reported is the
     * one the policy left standing. This is NOT a steady poll and nothing may lean on it as
     * one: JS reads the status while a parent's screen is watching this device, on coming
     * forward and on going back. What holds the policy is the receiver, the audio-device
     * watch and MainActivity.onResume.
     */
    @PluginMethod
    public void getDeviceStatus(PluginCall call) {
        JSObject ret = new JSObject();
        Context ctx = getContext();
        enforceVolumePolicy(ctx);
        ret.put("volume", currentVolumePercent(ctx));
        ret.put("volumeMax", volumeMaxPct);
        ret.put("volumeKeysLocked", volumeKeysLocked);
        boolean volumeFixed = false;
        try {
            android.media.AudioManager am = audioManager(ctx);
            volumeFixed = am != null && am.isVolumeFixed();
        } catch (Throwable ignored) { }
        ret.put("volumeFixed", volumeFixed);
        ret.put("brightness", brightnessPct);
        int battery = -1;
        boolean charging = false;
        try {
            // A sticky broadcast: registering NO receiver simply returns the last one sent.
            Intent b = ctx.registerReceiver(null,
                    new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b != null) {
                int level = b.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1);
                int scale = b.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, -1);
                // A TV box reports a battery that is not there; a made-up "0%" would read as
                // a tablet about to die. Not present = unknown.
                boolean present = b.getBooleanExtra(android.os.BatteryManager.EXTRA_PRESENT, true);
                if (present && level >= 0 && scale > 0) {
                    battery = Math.max(0, Math.min(100, Math.round(level * 100f / scale)));
                }
                charging = b.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0) != 0;
            }
        } catch (Throwable ignored) { }
        ret.put("battery", battery);
        ret.put("charging", charging);
        ret.put("model", Build.MODEL == null ? "" : Build.MODEL);
        ret.put("manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
        ret.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    /**
     * v1.3.0 — the camera and microphone grants the SYSTEM holds right now: READ, never asked for.
     * The overt peek (docs/REMOTE_CONTROL.md §14.2) asks for them through the WebView, where the
     * parent sees the system's own dialog on this tablet, and reads the outcome here before it
     * arms. → { camera, microphone }, each a boolean. Any failure answers false for both: the
     * peek then refuses to arm, which is the one direction that is always safe. Never rejects.
     * ContextCompat, not Context.checkSelfPermission: minSdkVersion is 22 and the latter is API 23.
     */
    @PluginMethod
    public void mediaPermissions(PluginCall call) {
        JSObject ret = new JSObject();
        boolean camera = false;
        boolean microphone = false;
        try {
            Context ctx = getContext();
            camera = androidx.core.content.ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA)
                    == PackageManager.PERMISSION_GRANTED;
            microphone = androidx.core.content.ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) { }
        ret.put("camera", camera);
        ret.put("microphone", microphone);
        call.resolve(ret);
    }

    /**
     * Set the media volume -> { volume } (what the stream actually is afterwards).
     * CLAMPED TO THE CEILING unless `force` is explicitly true — and force exists for one
     * caller only, "find the tablet", which must be heard from under a sofa cushion
     * whatever the ceiling says. A forced level arms volumeForceUntil so the enforcement
     * does not undo it a moment later; any ordinary call disarms it again.
     * A missing or out-of-range percent changes NOTHING and rejects: JS sanitizes before
     * the bridge, so junk arriving here is a corrupted call, not a request for silence.
     */
    @PluginMethod
    public void setVolume(PluginCall call) {
        Integer pct = call.getInt("percent");
        if (pct == null || pct < 0 || pct > 100) { call.reject("bad-percent"); return; }
        boolean force = Boolean.TRUE.equals(call.getBoolean("force", false));
        try {
            android.media.AudioManager am = audioManager(getContext());
            if (am == null) { call.reject("no-audio"); return; }
            int max = am.getStreamMaxVolume(MUSIC);
            int target = percentToSteps(pct, max);
            if (!force) target = Math.min(target, percentToSteps(volumeMaxPct, max));
            // Armed (or disarmed) BEFORE the stream moves: the change fires the receiver.
            volumeForceUntil = force
                    ? android.os.SystemClock.elapsedRealtime() + VOLUME_FORCE_HOLD_MS : 0L;
            // …and for the same reason the level a button lock HOLDS moves first: the phone
            // is the one hand a lock leaves free, and the receiver must find the new level
            // already frozen or it puts the old one back. A forced ring freezes nothing —
            // when it ends, the level held before it is what returns.
            if (!force && volumeKeysLocked) volumeHeldSteps = target;
            // flags 0: no system volume panel over the child's video
            am.setStreamVolume(MUSIC, target, 0);
            if (force) scheduleForceExpiry(getContext());
            JSObject ret = new JSObject();
            ret.put("volume", reportedPercent(am.getStreamVolume(MUSIC), max));
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject("volume-failed: " + t.getMessage());
        }
    }

    /**
     * The parent's standing policy -> { volume, volumeMax, volumeKeysLocked }.
     * { max: 100, lockKeys: false } is "no policy", and it is also what EVERY junk or
     * missing field falls back to: a ceiling that is not an integer 0..100 is no ceiling,
     * a lock that is not literally true is no lock. The direction is deliberate — a
     * corrupted call must never mute or lock a tablet nobody limited, while a real limit
     * that failed to arrive is re-pushed by JS on its next pass.
     * Applied at once: the receiver and the audio-device watch are registered (or
     * dropped), a stream above the new ceiling comes down now rather than at the child's
     * next key press, and a new button lock freezes the level it finds.
     */
    @PluginMethod
    public void setVolumePolicy(PluginCall call) {
        try {
            Integer max = call.getInt("max", 100);
            volumeMaxPct = (max == null || max < 0 || max > 100) ? 100 : max;
            // The ceiling is also kept where a call's ring can read it while the app is closed (CallRingService, v1.3.2):
            // the JS that pushes it is not running then. This is the only writer; CallRingService only reads it.
            Context ceilingCtx = getContext();
            if (ceilingCtx != null) {
                ceilingCtx.getSharedPreferences(CallRingService.AUDIO_PREFS, Context.MODE_PRIVATE)
                    .edit().putInt(CallRingService.KEY_CEILING, volumeMaxPct).apply();
            }
            volumeKeysLocked = Boolean.TRUE.equals(call.getBoolean("lockKeys", false));
            // No lock = nothing held. A lock that is ALREADY holding keeps its level: JS
            // re-pushes the policy on every boot, and a re-push must not re-freeze whatever
            // the stream happens to read at that instant (a ring in progress, for one).
            if (!volumeKeysLocked) volumeHeldSteps = -1;
            Context ctx = getContext();
            syncVolumeReceiver(ctx);
            syncRouteWatch(ctx);
            enforceVolumePolicy(ctx);
            JSObject ret = new JSObject();
            ret.put("volume", currentVolumePercent(ctx));
            ret.put("volumeMax", volumeMaxPct);
            ret.put("volumeKeysLocked", volumeKeysLocked);
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject("policy-failed: " + t.getMessage());
        }
    }

    /** What this window was last told, BRIGHTNESS_MIN_PCT..100. -1 = following the system —
        which is also where every NEW window starts, so load() resets it with the bridge. */
    private static volatile int brightnessPct = -1;
    /** The dimmest a remote may make this window. remotelogic's WANTS.dim.read floors at the
        same number, so the phone never remembers a value the tablet did not apply. */
    private static final int BRIGHTNESS_MIN_PCT = 5;

    /**
     * Dim (or restore) THIS APP'S window -> { brightness }. 1..100 overrides the system
     * for as long as this window is on screen; -1 hands the screen back to the system
     * (BRIGHTNESS_OVERRIDE_NONE) — and so does anything that is not an integer 1..100,
     * because the only safe reading of junk is "leave the screen as the system has it".
     * Floored at BRIGHTNESS_MIN_PCT: a window brightness near 0 is a BLACK screen on many
     * panels, a child holding a tablet that looks switched off is not what "dim" means —
     * and the screen a parent needs in order to undo it (the parent code) is under this
     * same window. The floor is applied to the NUMBER, so what is remembered and reported
     * is what the window was actually given.
     * On the UI thread — a window's attributes belong to it.
     */
    @PluginMethod
    public void setBrightness(PluginCall call) {
        Integer arg = call.getInt("percent", -1);
        final int pct = (arg == null || arg < 1 || arg > 100) ? -1 : Math.max(BRIGHTNESS_MIN_PCT, arg);
        final Activity a = getActivity();
        if (a == null) { call.reject("no-activity"); return; }
        a.runOnUiThread(() -> {
            try {
                WindowManager.LayoutParams lp = a.getWindow().getAttributes();
                lp.screenBrightness = pct < 0
                        ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                        : pct / 100f;
                a.getWindow().setAttributes(lp);
                brightnessPct = pct;
                JSObject ret = new JSObject();
                ret.put("brightness", pct);
                call.resolve(ret);
            } catch (Throwable t) {
                call.reject("brightness-failed: " + t.getMessage());
            }
        });
    }

    /* ----- a voice for a message: TextToSpeech (v1.2.0) ----- */
    // The parent's message pops up on the tablet and a child of five cannot read it, so the
    // tablet says it. LAZY: the engine is bound on the first message, never at launch — a
    // family that sends none pays nothing. Binding is asynchronous, so a message that
    // arrives before the engine is ready WAITS for it instead of failing.
    //
    // All engine state below lives on the MAIN thread (speak/stop hop there, the engine
    // answers there, Capacitor destroys plugins there): no locks, and every waiting call
    // leaves the list before it is answered, so none can be resolved twice.
    //
    // { ok: true } means exactly one thing: an initialised engine WITH a Hebrew voice
    // accepted the utterance. Anything short of that is ok:false with its reason, because
    // "said" on the parent's phone must never mean "probably said".

    private static final int SPEAK_MAX_CHARS = 500;
    private static final long TTS_INIT_TIMEOUT_MS = 10000L;

    private static final class Utterance {
        final PluginCall call;
        final String text;
        Utterance(PluginCall call, String text) { this.call = call; this.text = text; }
    }

    private android.speech.tts.TextToSpeech tts = null;
    private boolean ttsReady = false;
    /** Set by handleOnDestroy: a call that was already on its way to the main thread when
        the bridge died must not bind a fresh engine to a plugin nobody will ever destroy. */
    private boolean ttsClosed = false;
    private final java.util.ArrayList<Utterance> ttsWaiting = new java.util.ArrayList<>();

    /** Say `text` in Hebrew -> { ok, reason? }. Never rejects — "no voice on this tablet"
        is an ordinary answer here, not an error. Reasons: empty · no-engine · no-voice ·
        speak-failed · superseded · stopped. */
    @PluginMethod
    public void speak(PluginCall call) {
        final String text = clipSpeech(call.getString("text"));
        if (text.isEmpty()) { resolveSpoken(call, false, "empty"); return; }
        MAIN.post(() -> {
            if (ttsClosed) { resolveSpoken(call, false, "no-engine"); return; }
            if (tts != null && ttsReady) { speakNow(call, text); return; }
            ttsWaiting.add(new Utterance(call, text));
            if (tts != null) return; // already binding — its answer drains the list
            try {
                startTts();
            } catch (Throwable t) {
                failTts(tts); // answers this call too — it is already in the waiting list
            }
        });
    }

    /** Cut whatever is being said. A message still WAITING for the engine is answered
        "stopped" rather than left to start talking after the parent cancelled it. */
    @PluginMethod
    public void stopSpeaking(PluginCall call) {
        MAIN.post(() -> {
            try {
                for (Utterance u : drainWaiting()) resolveSpoken(u.call, false, "stopped");
                if (tts != null) tts.stop();
            } catch (Throwable ignored) { }
        });
        call.resolve();
    }

    private void startTts() {
        ttsReady = false;
        final android.speech.tts.TextToSpeech[] box = new android.speech.tts.TextToSpeech[1];
        // onInit can fire INSIDE the constructor (no engine to bind to) — before `box` is
        // filled. Posting the answer puts it after this method on the same thread, so the
        // engine it is about is always the one already stored in `tts`.
        box[0] = new android.speech.tts.TextToSpeech(getContext().getApplicationContext(),
                status -> MAIN.post(() -> onTtsInit(box[0], status)));
        tts = box[0];
        // An engine that never answers must not leave the parent's message pending for ever.
        MAIN.postDelayed(() -> { if (tts == box[0] && !ttsReady) failTts(box[0]); },
                TTS_INIT_TIMEOUT_MS);
    }

    private void onTtsInit(android.speech.tts.TextToSpeech engine, int status) {
        if (engine == null || engine != tts) return; // a dropped engine's late answer
        if (status != android.speech.tts.TextToSpeech.SUCCESS) { failTts(engine); return; }
        ttsReady = true;
        // Several messages may have queued while the engine was binding. QUEUE_FLUSH would
        // cut each one off with the next before a syllable was heard, so only the NEWEST is
        // spoken — and the rest are told the truth rather than "ok".
        java.util.ArrayList<Utterance> waiting = drainWaiting();
        for (int i = 0; i < waiting.size(); i++) {
            Utterance u = waiting.get(i);
            if (i == waiting.size() - 1) speakNow(u.call, u.text);
            else resolveSpoken(u.call, false, "superseded");
        }
    }

    /** No engine: none installed, the bind was refused, or it never answered. The failure
        is NOT cached — the engine is dropped, so the next message binds again, and a parent
        who installs a voice does not have to restart the app to use it. */
    private void failTts(android.speech.tts.TextToSpeech engine) {
        if (engine != tts) return; // not the current engine: its waiters were answered long ago
        tts = null;
        ttsReady = false;
        try { if (engine != null) engine.shutdown(); } catch (Throwable ignored) { }
        for (Utterance u : drainWaiting()) resolveSpoken(u.call, false, "no-engine");
    }

    private java.util.ArrayList<Utterance> drainWaiting() {
        java.util.ArrayList<Utterance> out = new java.util.ArrayList<>(ttsWaiting);
        ttsWaiting.clear();
        return out;
    }

    /** The one place a message is handed to the engine — and the ONLY place that may answer
        ok:true. In order: the engine is ready, a Hebrew voice is selected, the engine took
        the utterance. QUEUE_FLUSH: a newer message replaces one still being read — two
        voices talking over each other help nobody. On the MUSIC stream, said explicitly, so
        the parent's volume ceiling covers the voice exactly as it covers a video. */
    private void speakNow(PluginCall call, String text) {
        try {
            android.speech.tts.TextToSpeech engine = tts;
            if (engine == null || !ttsReady) { resolveSpoken(call, false, "no-engine"); return; }
            if (!selectHebrew(engine)) { resolveSpoken(call, false, "no-voice"); return; }
            android.os.Bundle params = new android.os.Bundle();
            params.putInt(android.speech.tts.TextToSpeech.Engine.KEY_PARAM_STREAM, MUSIC);
            int queued = engine.speak(text, android.speech.tts.TextToSpeech.QUEUE_FLUSH, params, "kids-say");
            if (queued == android.speech.tts.TextToSpeech.SUCCESS) resolveSpoken(call, true, null);
            else resolveSpoken(call, false, "speak-failed");
        } catch (Throwable t) {
            resolveSpoken(call, false, "speak-failed");
        }
    }

    /**
     * Hebrew, under both of its names: "he" is the current ISO code and "iw" the one Java
     * itself used for decades. Which spelling a given Android version and engine normalise
     * to is not ours to bet on, so both are asked, newest first.
     * Asked on EVERY message rather than once at init: a voice the parent downloads in the
     * engine's settings becomes usable without restarting the app. Only an explicit
     * "available" counts — missing data and not-supported are both no voice.
     */
    private static boolean selectHebrew(android.speech.tts.TextToSpeech engine) {
        java.util.Locale[] hebrew = {
            new java.util.Locale("he", "IL"),
            new java.util.Locale("iw", "IL")
        };
        for (java.util.Locale loc : hebrew) {
            try {
                if (engine.setLanguage(loc) >= android.speech.tts.TextToSpeech.LANG_AVAILABLE) return true;
            } catch (Throwable ignored) { }
        }
        return false;
    }

    /** Trimmed and capped. The cap is a seatbelt (JS clips first): an engine handed a
        megabyte of text may stall for minutes. Never cuts a surrogate pair in half — the
        lone half would be read out as a replacement character. */
    private static String clipSpeech(String raw) {
        if (raw == null) return "";
        String t = raw.trim();
        if (t.length() <= SPEAK_MAX_CHARS) return t;
        int end = SPEAK_MAX_CHARS;
        if (Character.isHighSurrogate(t.charAt(end - 1))) end--;
        return t.substring(0, end).trim();
    }

    private static void resolveSpoken(PluginCall call, boolean ok, String reason) {
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        if (reason != null) ret.put("reason", reason);
        call.resolve(ret);
    }

    /* ---------------- share-intent inbox (F12b) ---------------- */

    private static final ArrayDeque<JSObject> INBOX = new ArrayDeque<>();
    private static KidsNativePlugin instance;

    @Override
    public void load() {
        instance = this;
        // v1.2.0 — a new bridge is a new WINDOW, and a window starts on the system's
        // brightness: the value JS last pushed belonged to the window that died. (The
        // volume policy is NOT reset here — it is about the device, not the window.)
        brightnessPct = -1;
    }

    /**
     * v1.2.0 — the bridge is going away (the activity is being destroyed): release the
     * TextToSpeech binding. It holds a service connection; left bound it is reported as
     * leaked and keeps the engine tied to a plugin nobody can reach any more. Messages
     * still waiting are dropped unanswered — the page that asked died with the WebView.
     */
    @Override
    protected void handleOnDestroy() {
        // v1.3.1 (review item 12): the static reference kept this plugin, its bridge and the destroyed activity
        // reachable for the life of the process. Only THIS instance is released: a newer activity may already have
        // loaded its own plugin (load() sets it).
        if (instance == this) instance = null;
        try {
            ttsClosed = true;
            ttsWaiting.clear();
            ttsReady = false;
            android.speech.tts.TextToSpeech engine = tts;
            tts = null;
            if (engine != null) { engine.stop(); engine.shutdown(); }
        } catch (Throwable ignored) { }
        super.handleOnDestroy();
    }

    /** Called from MainActivity for both cold-start and warm onNewIntent deliveries. */
    public static void enqueueShare(String text, String subject) {
        JSObject o = new JSObject();
        o.put("text", text == null ? "" : text);
        o.put("subject", subject == null ? "" : subject);
        o.put("at", System.currentTimeMillis());
        synchronized (INBOX) {
            while (INBOX.size() >= 20) INBOX.pollFirst();
            INBOX.addLast(o);
        }
        KidsNativePlugin p = instance;
        if (p != null) p.notifyListeners("shareReceived", o, true); // retained until consumed
    }

    @PluginMethod
    public void getPendingShares(PluginCall call) {
        JSArray shares = new JSArray();
        synchronized (INBOX) {
            while (!INBOX.isEmpty()) shares.put(INBOX.pollFirst());
        }
        JSObject ret = new JSObject();
        ret.put("shares", shares);
        call.resolve(ret);
    }

    /* ---------------- APK self-update installer (F14) ---------------- */

    /** Advisory only — returns stale false in-process right after the user grants it. */
    @PluginMethod
    public void canInstallPackages(PluginCall call) {
        boolean ok = Build.VERSION.SDK_INT < 26
                || getContext().getPackageManager().canRequestPackageInstalls();
        JSObject ret = new JSObject();
        ret.put("value", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        try {
            noteLegitLeave(); // v1.0.95: the settings screen is a deliberate way out
            Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("no-settings");
        }
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) { call.reject("no-path"); return; }
        // v1.0.36: a PINNED task cannot start the system installer — Android silently
        // refuses new tasks over lock-task mode, so with the kiosk lock ON the update
        // button did nothing (field report). Unpin first, defensively, exactly like
        // exitApp() below: the flow is parent-PIN-gated in JS, and the JS side re-arms
        // the pin on resume when the install is cancelled. The unpin and the installer
        // launch ride ONE UI-thread hop, or the intent could race ahead of the unpin.
        Activity a = getActivity();
        if (a != null && inLockTask()) {
            a.runOnUiThread(() -> {
                try { a.stopLockTask(); } catch (Exception ignored) {}
                startInstaller(call, path);
            });
            return;
        }
        startInstaller(call, path);
    }

    private void startInstaller(PluginCall call, String path) {
        Context ctx = getContext();
        try {
            noteLegitLeave(); // v1.0.95: the system installer is a deliberate way out
            File apk = new File(path);
            if (!apk.exists()) { call.reject("file-missing"); return; }
            Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apk);
            Intent i = new Intent(Intent.ACTION_VIEW); // ACTION_INSTALL_PACKAGE is deprecated since API 29
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            call.resolve();
        } catch (IllegalArgumentException e) {
            call.reject("fileprovider-path-not-configured"); // the #1 misconfig — name it clearly
        } catch (android.content.ActivityNotFoundException e) {
            call.reject("no-installer");
        } catch (Exception e) {
            call.reject("install-failed: " + e.getMessage());
        }
    }

    /* ---------------- device credential (v1.0.26, parent-code recovery) ---------------- */
    // The FAST path back in when a parent forgets the code: fingerprint, or the device's
    // own lock PIN/pattern/password. It proves "an adult who administers this device" —
    // which is the only identity claim this app can honestly check offline.
    //
    // The 24-hour wait in recovery.js is the FLOOR under this and must stay: a child's
    // tablet frequently has no lock screen at all, Android TV never does, and the prompt
    // can legitimately be unavailable. Every failure here therefore reports rather than
    // throws, and the JS side falls back to the wait — a broken prompt must never become
    // either an open door or a locked one.
    //
    // BIOMETRIC_WEAK (not STRONG) is deliberate: we are gating a UI screen, not unwrapping
    // a crypto key, and STRONG needlessly excludes perfectly good face/fingerprint sensors.
    // DEVICE_CREDENTIAL is what makes it work on a device with nothing enrolled. When
    // DEVICE_CREDENTIAL is allowed, setNegativeButtonText MUST NOT be set (the library
    // throws) — the credential fallback IS the negative button.

    private static int authenticators() {
        return androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
                | androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL;
    }

    /** Can this device prove an adult is present? -> { available, reason }. Never rejects. */
    @PluginMethod
    public void canDeviceAuth(PluginCall call) {
        JSObject ret = new JSObject();
        String reason = "unknown";
        boolean ok = false;
        try {
            int status = androidx.biometric.BiometricManager.from(getContext())
                    .canAuthenticate(authenticators());
            switch (status) {
                case androidx.biometric.BiometricManager.BIOMETRIC_SUCCESS:
                    ok = true; reason = "ok"; break;
                case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED:
                    // No lock screen and no biometric — the common children's-tablet case,
                    // and exactly why the wait exists.
                    reason = "none-enrolled"; break;
                case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE:
                    reason = "no-hardware"; break;
                case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE:
                    reason = "hw-unavailable"; break;
                default:
                    reason = "unsupported-" + status; break;
            }
        } catch (Throwable t) {
            // A missing class or an API-level quirk must read as "use the wait", never crash.
            reason = "error";
        }
        ret.put("available", ok);
        ret.put("reason", reason);
        call.resolve(ret);
    }

    /**
     * Show the prompt. Resolves { ok, reason } — it does NOT reject, because "the parent
     * cancelled" is an ordinary outcome here, not an error.
     */
    @PluginMethod
    public void deviceAuth(PluginCall call) {
        final String title = call.getString("title", "אימות הורה");
        final String subtitle = call.getString("subtitle", "");
        noteLegitLeave(); // v1.0.95: the device-credential fallback can open a system activity
        Activity a = getActivity();
        if (!(a instanceof androidx.fragment.app.FragmentActivity)) {
            // BridgeActivity is an AppCompatActivity, so this cannot happen today — but a
            // silent ClassCastException here would look exactly like "the fingerprint
            // reader is broken" to a locked-out parent.
            resolveAuth(call, false, "no-fragment-activity");
            return;
        }
        final androidx.fragment.app.FragmentActivity fa = (androidx.fragment.app.FragmentActivity) a;
        fa.runOnUiThread(() -> {
            try {
                androidx.biometric.BiometricPrompt prompt = new androidx.biometric.BiometricPrompt(
                        fa,
                        androidx.core.content.ContextCompat.getMainExecutor(fa),
                        new androidx.biometric.BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(
                                    androidx.biometric.BiometricPrompt.AuthenticationResult result) {
                                resolveAuth(call, true, "ok");
                            }
                            @Override
                            public void onAuthenticationError(int code, CharSequence msg) {
                                // Includes the user cancelling and the "too many attempts"
                                // lockout. Both mean: fall back to the wait.
                                resolveAuth(call, false, "error-" + code);
                            }
                            // onAuthenticationFailed = one bad finger; the prompt stays up
                            // and the user may retry, so it is deliberately not terminal.
                        });

                androidx.biometric.BiometricPrompt.PromptInfo.Builder b =
                        new androidx.biometric.BiometricPrompt.PromptInfo.Builder()
                                .setTitle(title)
                                .setAllowedAuthenticators(authenticators());
                if (subtitle != null && !subtitle.isEmpty()) b.setSubtitle(subtitle);
                prompt.authenticate(b.build());
            } catch (Throwable t) {
                resolveAuth(call, false, "prompt-failed");
            }
        });
    }

    /** One resolve per call — a prompt can report twice, and Capacitor would throw. */
    private void resolveAuth(PluginCall call, boolean ok, String reason) {
        synchronized (authLock) {
            if (authSettled.contains(call.getCallbackId())) return;
            authSettled.add(call.getCallbackId());
        }
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        ret.put("reason", reason);
        call.resolve(ret);
    }

    private final Object authLock = new Object();
    private final java.util.Set<String> authSettled = new java.util.HashSet<>();
}
