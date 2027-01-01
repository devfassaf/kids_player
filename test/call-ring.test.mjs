// call-ring.test.mjs — the RING of an incoming video call while the app is CLOSED (v1.3.2,
// docs/REMOTE_CONTROL.md §14.4). CallRingService is Java, and no node test can run it, so these guards
// pin what it has to be: the melody it rings is the in-app ring's, note for note and as long; the
// level it plays at is the tablet's own (no ceiling and no clamp: the child's own volume buttons move it);
// a call's wake reaches it and no other wake does; the app's own screen silences it; a refused
// start still tells the child; the ring ends by itself, on a swipe and on destroy; and the names the JS
// calls exist in the plugin. The rules are remote-native.test.mjs's: comment-stripped source,
// brace-balanced method bodies, order read at one depth, and every assertion proven RED on a planted
// regression before it was trusted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALL_RING_MS, CALL_RING_NOTES } from '../www/js/calllogic.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
/** How many times a GLOBAL regex matches. */
const count = (s, re) => (s.match(re) || []).length;

const JAVA = 'android/app/src/main/java/com/assaf/kidsplayer/';
const RING = stripComments(read(JAVA + 'CallRingService.java'));
const SERVICE = stripComments(read(JAVA + 'RemoteControlService.java'));
const MESSAGING = stripComments(read(JAVA + 'KidsMessagingService.java'));
const PLUGIN = stripComments(read(JAVA + 'KidsNativePlugin.java'));
const ACTIVITY = stripComments(read(JAVA + 'MainActivity.java'));
const MANIFEST = read('android/app/src/main/AndroidManifest.xml').replace(/<!--[\s\S]*?-->/g, '');
const PLATFORM = read('www/js/platform.js');

/** The `{ … }` block that opens at the first `{` at or after `at`, brace-balanced. */
function block(src, at) {
  let i = src.indexOf('{', at);
  if (i < 0) return '';
  const start = i;
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(start, i + 1); }
  }
  return src.slice(start);
}

/**
 * The body of the ONE method declared with `sig`. A missing anchor fails as "lost the anchor" (an
 * unchecked indexOf answers -1, and the guard then reports a regression that is not there), and a
 * DUPLICATE declaration fails too: a guard reading the first of two overloads says nothing about the
 * one that runs.
 */
function method(code, sig, where) {
  const at = code.indexOf(sig);
  assert.ok(at >= 0, `${where}: lost the "${sig}" anchor — re-anchor this guard`);
  assert.equal(code.indexOf(sig, at + 1), -1, `${where}: "${sig}" is declared twice — which one runs?`);
  return block(code, at + sig.length);
}

/** Brace depth at `idx` inside a body (the body's own opening brace makes it 1). */
function depthAt(body, idx) {
  let d = 0;
  for (let i = 0; i < idx; i++) {
    if (body[i] === '{') d++;
    else if (body[i] === '}') d--;
  }
  return d;
}

/** True when nothing stands between the end of the previous statement and `idx`. */
const ownStatement = (body, idx) => /[{};,]$/.test(body.slice(0, idx).trimEnd());

/**
 * Each step [label, pattern, depth] must exist, come AFTER the one before it, be a statement of its OWN,
 * and sit at its pinned brace depth (the body's own brace is 1): a step can be neither conditioned from in
 * front nor wrapped into, or lifted out of, a branch.
 */
function inOrder(where, body, steps, why) {
  let prev = -1;
  let prevLabel = null;
  for (const [label, pat, depth] of steps) {
    const i = typeof pat === 'string' ? body.indexOf(pat) : body.search(pat);
    assert.ok(i >= 0, `${where}: ${label} is gone — ${why}`);
    if (prevLabel) assert.ok(i > prev, `${where}: ${label} moved above ${prevLabel} — ${why}`);
    assert.ok(ownStatement(body, i),
      `${where}: ${label} is no longer a statement of its own (a condition stands in front of it) — ${why}`);
    assert.equal(depthAt(body, i), depth,
      `${where}: ${label} changed depth (nested into a branch, or lifted out of one) — ${why}`);
    prev = i;
    prevLabel = label;
  }
}

/* ---------------- the melody and its length ---------------- */

test('the melody the service rings is the in-app ring, note for note, and its length is the in-app ring\'s (v1.3.2)', () => {
  const table = /static final double\[\]\[\] NOTES = \{([\s\S]*?)\};/.exec(RING);
  assert.ok(table, 'the note table is gone — re-anchor this guard');
  const notes = [...table[1].matchAll(/\{\s*([\d.]+)\s*,\s*(\d+)\s*\}/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.deepEqual(notes, CALL_RING_NOTES.map((n) => [n.hz, n.ms]),
    'the service rings a different tune than the in-app ring (calllogic.js CALL_RING_NOTES)');
  const ring = /static final long RING_MS = ([\d_]+)L;/.exec(RING);
  assert.ok(ring, 'RING_MS is gone');
  assert.equal(Number(ring[1].replace(/_/g, '')), CALL_RING_MS,
    'the service rings for a different length than the in-app ring (calllogic.js CALL_RING_MS)');
});

test('the ring ends by its own timer after RING_MS, and the timer does the stopping (v1.3.2)', () => {
  const sc = method(RING, 'public int onStartCommand(Intent intent, int flags, int startId)', 'CallRingService.java');
  inOrder('onStartCommand', sc, [
    ['the foreground', 'startForegroundCompat(buildNotification());', 2],
    ['the melody', 'play();', 2],
    ['the end timer', /handler\.postDelayed\(finish, RING_MS\);/, 1],
    ['the answer', /return START_NOT_STICKY;\s*\}$/, 1]
  ], 'the ring would sound for ever, or start without its foreground notification');
  assert.match(RING, /private final Runnable finish = new Runnable\(\) \{\s*@Override\s*public void run\(\) \{\s*stopSelf\(\);\s*\}\s*\};/,
    'the end timer no longer stops the service');
});

/* ---------------- the channel and the sound ---------------- */

test('the ring channel is kp_call at high importance and makes no sound of its own: the melody is the sound (v1.3.2)', () => {
  assert.match(RING, /static final String CHANNEL_ID = "kp_call";/, 'the ring\'s channel id changed');
  const ch = method(RING, 'private void ensureChannel()', 'CallRingService.java');
  assert.match(ch, /new NotificationChannel\(CHANNEL_ID, "[^"]+", NotificationManager\.IMPORTANCE_HIGH\)/,
    'the call channel is not high importance — a heads-up call would not show');
  assert.match(ch, /ch\.setSound\(null, null\);/,
    'the channel makes its own sound: a channel sound plays on the notification stream, which is not the media stream the melody plays on');
});

test('the melody plays on the MEDIA stream at the tablet\'s own level: the track is built on STREAM_MUSIC and started once it is initialised (v1.3.2, unreleased: no ceiling)', () => {
  const play = method(RING, 'private void play()', 'CallRingService.java');
  inOrder('play', play, [
    ['the track', 'AudioTrack t = new AudioTrack(AudioManager.STREAM_MUSIC,', 1],
    // the start sits inside the try that releases a track which never started (N7): one level deeper, and still
    // unconditional — the try is no branch, so the melody starts whenever the track initialised
    ['the start', 't.play();', 2]
  ], 'the melody would sound on another stream, or not at all');
  assert.doesNotMatch(play, /clampToCeiling|AUDIO_PREFS|KEY_CEILING|setStreamVolume|getStreamVolume/,
    'play() touches the level — the child\'s own volume buttons own it, and nothing else may move it');
  assert.equal(count(RING, /new AudioTrack\(/g), 1, 'the service builds a second audio track — one ring at a time');
});

/* ---------------- the level: the child's own buttons, never a ceiling (unreleased) ---------------- */

test('the ring keeps NO ceiling and writes NO volume: no store to read one from, no clamp, no re-clamp, and the stream is the tablet\'s own (unreleased)', () => {
  assert.doesNotMatch(RING, /AUDIO_PREFS|KEY_CEILING|clampToCeiling|reclamp|RECLAMP_MS|kp_audio|ceiling/i,
    'the ring still carries a ceiling — it would push the child\'s own volume buttons back');
  assert.equal(count(RING, /setStreamVolume\(|getStreamVolume\(|setStreamMaxVolume\(/g), 0,
    'the ring reads or writes the stream level — the level is the tablet\'s own now');
});

/* ---------------- the start, the stop and the refusals ---------------- */

test('start() is silent while the app is on the screen or calls are off here, and a refused start still puts the wake in front of the child (v1.3.2)', () => {
  assert.match(RING, /private static volatile boolean appVisible = false;/, 'the on-screen flag is no longer volatile and false at start');
  const start = method(RING, 'static void start(Context ctx, boolean fromParent)', 'CallRingService.java');
  assert.match(start, /^\{\s*if \(ctx == null \|\| appVisible \|\| !callsOn\(ctx\)\) return;\s*if \(!fromParent && lockedAgainstCalls\(ctx, System\.currentTimeMillis\(\)\)\) return;/,
    'a call sounds its ring while the app is on the screen, or while calls are switched off here — the wake of a switched-off tablet must ring nothing');
  assert.match(start, /catch \(Throwable \w+\) \{\s*RemoteControlService\.postWake\(ctx\);\s*\}/,
    'a refused start has no fallback: the child would never be told the call is coming');
  const note = method(RING, 'static void noteAppVisible(boolean visible)', 'CallRingService.java');
  assert.match(note, /^\{\s*appVisible = visible;\s*\}$/, 'the on-screen flag is not simply what the activity reports');
});

test('the calls switch is kept natively, defaults ON, and turning it off silences a ring already sounding (v1.3.2)', () => {
  // the switch is read where start() reads it, and written where the app pushes it
  const callsOn = method(RING, 'static boolean callsOn(Context ctx)', 'CallRingService.java');
  assert.match(callsOn, /getBoolean\(KEY_ON, true\)/,
    'a device that was never told reads calls OFF: the switch defaults to ON, and a fresh install would be silent');
  assert.match(callsOn, /catch \(Throwable \w+\) \{\s*return true;\s*\}/,
    'an unreadable switch silences the ring: the fail direction for a call is go-ahead, as everywhere else in the remote control');
  const setOn = method(RING, 'static void setCallsOn(Context ctx, boolean on)', 'CallRingService.java');
  assert.match(setOn, /putBoolean\(KEY_ON, on\)/, 'the switch the plugin pushes is not the one callsOn reads');
  const plugin = method(PLUGIN, 'public void setCallRinging(PluginCall call)', 'KidsNativePlugin.java');
  assert.match(plugin, /call\.getBoolean\("on", true\)/, 'the plugin does not read the switch the app pushes');
  assert.match(plugin, /CallRingService\.setCallsOn\(getContext\(\), on\);/, 'the plugin does not write the switch');
  assert.match(plugin, /if \(!on\) CallRingService\.stop\(getContext\(\)\);/,
    'turning calls off does not silence a ring that is already sounding');
});

test('stop() only ever STOPS: a start from a finishing background caller is refused by Android (v1.3.2)', () => {
  const stop = method(RING, 'static void stop(Context ctx)', 'CallRingService.java');
  assert.match(stop, /ctx\.stopService\(new Intent\(ctx, CallRingService\.class\)\);/, 'stop no longer stops the service');
  assert.doesNotMatch(stop, /startService|startForegroundService/,
    'stop starts something — a background caller may not start a service (the v1.0.98 rule)');
});

test('the ring is torn down on a swipe from recents and on destroy: the track is released and the notification goes (v1.3.2)', () => {
  // both bodies are straight-line code at the method's own level (depth 1)
  const tr = method(RING, 'public void onTaskRemoved(Intent rootIntent)', 'CallRingService.java');
  inOrder('onTaskRemoved', tr, [
    ['the timer', 'handler.removeCallbacks(finish);', 1],
    ['the track', 'releaseTrack();', 1],
    ['the notification', 'stopForegroundCompat();', 1],
    ['the stop', 'stopSelf();', 1]
  ], 'a swiped-away ring keeps sounding, or keeps its notification');
  const od = method(RING, 'public void onDestroy()', 'CallRingService.java');
  inOrder('onDestroy', od, [
    ['the timer', 'handler.removeCallbacks(finish);', 1],
    ['the track', 'releaseTrack();', 1],
    ['the notification', 'stopForegroundCompat();', 1],
    ['the super', 'super.onDestroy();', 1]
  ], 'a destroyed ring keeps its track');
});

test('the foreground start names its type on API 34+, and the ring\'s notification is the call\'s own screen (v1.3.2)', () => {
  const fg = method(RING, 'private void startForegroundCompat(Notification n)', 'CallRingService.java');
  assert.match(fg, /if \(Build\.VERSION\.SDK_INT >= 34\) \{\s*startForeground\(NOTIFICATION_ID, n, ServiceInfo\.FOREGROUND_SERVICE_TYPE_SPECIAL_USE\);\s*\}/,
    'the foreground start does not name the specialUse type on API 34+ — Android 14 refuses it');
  const n = method(RING, 'private Notification buildNotification()', 'CallRingService.java');
  assert.match(n, /\.setCategory\(NotificationCompat\.CATEGORY_CALL\)/, 'the ring is not a call category');
  assert.match(n, /\.setFullScreenIntent\(pi, true\)/, 'the call has no full-screen intent: the child would have to find it');
  assert.match(n, /\.setContentIntent\(pi\)/, 'tapping the call does not open the app');
  assert.doesNotMatch(n, /setSound\(/, 'the notification sounds by itself — the melody is the sound');
  const ringId = /static final int NOTIFICATION_ID = (\d+);/.exec(RING);
  assert.ok(ringId, 'the ring\'s notification id is gone');
  assert.notEqual(Number(ringId[1]), 7301, 'the ring shares the plain wake\'s notification id — one replaces the other');
  assert.notEqual(Number(ringId[1]), 4712, 'the ring shares the permanent service\'s notification id');
  assert.match(SERVICE, /static final int WAKE_NOTIFICATION_ID = 7301;/, 'the plain wake\'s id moved — re-check the ring\'s id against it');
});

test('N4: a start re-arms the one finish timer — the old one is removed before the new one is posted, never stacked (v1.3.2)', () => {
  const start = method(RING, 'public int onStartCommand(Intent intent, int flags, int startId)', 'CallRingService.java');
  inOrder('onStartCommand', start, [
    ['the old timer', 'handler.removeCallbacks(finish);', 1],
    ['the new timer', 'handler.postDelayed(finish, RING_MS);', 1]
  ], 'a second start would stack two timers, and the first would end the second ring early');
});

test('N6: a refused start\'s wake is best-effort — inside its own try, so the ring ends and the service returns anyway (v1.3.2)', () => {
  const start = method(RING, 'public int onStartCommand(Intent intent, int flags, int startId)', 'CallRingService.java');
  const at = start.indexOf('catch (Throwable refused)');
  assert.ok(at > 0, 'the refused-start catch is gone');
  const handlerBody = block(start, at);
  assert.match(handlerBody, /try \{ RemoteControlService\.postWake\(this\); \} catch \(Throwable ignored\) \{\}/,
    'the wake is not inside its own try: a throw here would skip stopSelf() and leave the service running');
  inOrder('the refused start', handlerBody, [
    ['the wake', 'try { RemoteControlService.postWake(this); }', 1],
    ['the stop', 'stopSelf();', 1],
    ['the return', 'return START_NOT_STICKY;', 1]
  ], 'the ring does not end after a refused wake');
});

test('N7: play() releases a track that never started on every way out, not only the not-initialized one (v1.3.2)', () => {
  const play = method(RING, 'private void play()', 'CallRingService.java');
  inOrder('play', play, [
    ['the flag', 'boolean playing = false;', 1],
    ['the attempt', 'try {', 1],
    ['the release', /finally \{\s*if \(!playing\) t\.release\(\);\s*\}/, 1]
  ], 'a track that does not start is left unreleased');
  assert.match(play, /playing = true;\s*\}\s*finally/, 'the flag is set only after the track plays');
  assert.match(play, /if \(t\.getState\(\) != AudioTrack\.STATE_INITIALIZED\) return;/,
    'the not-initialized path is a return inside the try, so the finally releases the track');
});

/* ---------------- who starts it ---------------- */

test('KidsMessagingService rings a PARENT\'s call wake, ignores a child\'s call wake, and posts every other wake; the k=="wake" gate still comes first (v1.3.2)', () => {
  const body = method(MESSAGING, 'public void onMessageReceived(RemoteMessage message)', 'KidsMessagingService.java');
  inOrder('onMessageReceived', body, [
    ['the wake gate', /if \(data == null \|\| !"wake"\.equals\(data\.get\("k"\)\)\) return;/, 2],
    ['the call route', /if \("call"\.equals\(data\.get\("c"\)\)\) \{\s*if \("parent"\.equals\(data\.get\("p"\)\)\) CallRingService\.start\(this, true\);\s*return;\s*\}/, 2],
    ['the plain wake', 'postWake();', 2]
  ], 'a wake that is not a wake would ring, or a call\'s wake would post the plain notification');
});

test('remoteWake rings a call\'s wake and posts every other one; callRingStop is a plugin method that stops the ring (v1.3.2)', () => {
  const rw = method(PLUGIN, 'public void remoteWake(PluginCall call)', 'KidsNativePlugin.java');
  assert.match(rw, /if \("call"\.equals\(call\.getString\("kind"\)\)\) CallRingService\.start\(c, call\.getBoolean\("parent", false\)\);\s*else RemoteControlService\.postWake\(c\);/,
    'the plugin\'s wake does not route a call\'s kind to the ring');
  assert.match(PLUGIN, /@PluginMethod\s*public void callRingStop\(PluginCall call\)/,
    'callRingStop is not a @PluginMethod — Capacitor does not expose it, and the ring would never stop when the app takes it over');
  const crs = method(PLUGIN, 'public void callRingStop(PluginCall call)', 'KidsNativePlugin.java');
  assert.match(crs, /CallRingService\.stop\(getContext\(\)\);/, 'callRingStop does not stop the ring');
});

test('the JS calls only names the plugin really exposes: remoteWake and callRingStop (v1.3.2)', () => {
  assert.match(PLATFORM, /kids\.callRingStop\(/, 'platform.js no longer calls the plugin\'s callRingStop');
  assert.match(PLATFORM, /kids\.remoteWake\(/, 'platform.js no longer calls the plugin\'s remoteWake');
  assert.match(PLUGIN, /@PluginMethod\s*public void remoteWake\(PluginCall call\)/, 'remoteWake is not a @PluginMethod');
  assert.match(PLATFORM, /kids\.setCallLock\(/, 'platform.js no longer pushes the call lock windows to the plugin');
  assert.match(PLUGIN, /@PluginMethod\s*public void setCallLock\(PluginCall call\)/, 'setCallLock is not a @PluginMethod: the windows would never reach the ring');
});

test('the lock windows are a JSON array of [from, until] pairs the app pushes, and the ring reads them: a window is [from, until), no windows is no lock, and a value it cannot read holds (v1.3.2)', () => {
  assert.match(RING, /private static final String KEY_LOCK = "lockWindows";/, 'the windows are not kept under one named key the store and the reader share');
  assert.match(RING, /import org\.json\.JSONArray;/, 'JSONArray is not imported');
  assert.match(RING, /import org\.json\.JSONException;/, 'JSONException is not imported');
  const set = method(RING, 'static void setLockWindows(Context ctx, String json)', 'CallRingService.java');
  const checked = set.indexOf('new JSONArray(json);');
  const stored = set.indexOf('putString(KEY_LOCK, json)');
  assert.ok(checked >= 0 && stored > checked,
    'the windows are stored before they are read: a value that is not an array would be kept for every call');
  assert.match(set, /JSONArray w = windows\.getJSONArray\(i\);\s*if \(w\.length\(\) != 2\) throw new JSONException\(/,
    'a window that is not a [from, until] pair is kept: the ring would read it as a lock it cannot read, and hold every call on it');
  assert.match(set, /w\.getLong\(0\);\s*w\.getLong\(1\);/,
    'a window whose ends are not numbers is kept, and the ring would hold on it: the store refuses what the ring cannot read (v1.3.2 review, F8)');
  const locked = method(RING, 'static boolean lockedAgainstCalls(Context ctx, long now)', 'CallRingService.java');
  assert.match(locked, /getString\(KEY_LOCK, null\)/, 'the ring does not read the windows the app stores');
  assert.match(locked, /if \(json == null\) return false;/, 'a fresh install with no windows would hold every call');
  assert.match(locked, /now >= \w+\.getLong\(0\) && now < \w+\.getLong\(1\)/, 'a window is not [from, until): its end must be out, its start in');
  assert.match(locked, /catch \(JSONException \w+\) \{\s*return true;/,
    'a value the ring cannot read does not hold the tablet: a call must fail closed');
});

test('setCallLock validates the windows, stores them, and rejects what it cannot store (v1.3.2)', () => {
  const body = method(PLUGIN, 'public void setCallLock(PluginCall call)', 'KidsNativePlugin.java');
  assert.match(body, /CallRingService\.setLockWindows\(getContext\(\), call\.getString\("windows", "\[\]"\)\);/,
    'the windows are not handed to the ring\'s store');
  assert.match(body, /call\.resolve\(\);/, 'a stored window is not answered');
  assert.match(body, /catch \(Throwable \w+\) \{\s*call\.reject\(/, 'a window that was not stored is answered as stored');
});

test('the activity tells the ring when the app is on the screen: true on resume, false on pause (v1.3.2)', () => {
  const res = method(ACTIVITY, 'public void onResume()', 'MainActivity.java');
  inOrder('onResume', res, [
    ['super', 'super.onResume();', 1],
    ['the visible flag', 'CallRingService.noteAppVisible(true);', 1]
  ], 'a call would ring over an app the child is looking at, or stay silent after the app left the screen');
  const pau = method(ACTIVITY, 'public void onPause()', 'MainActivity.java');
  assert.match(pau, /^\{\s*CallRingService\.noteAppVisible\(false\);/,
    'the app is off the screen and the flag still says it is on — a call would be silent');
  assert.equal(count(ACTIVITY, /CallRingService\.noteAppVisible\(/g), 2, 'the activity reports the screen somewhere besides resume and pause');
});

/* ---------------- the manifest ---------------- */

test('the ring service is declared ONCE: specialUse, not exported, its subtype named, and no receiver of its own (v1.3.2)', () => {
  const decl = MANIFEST.match(/<service\b[^>]*android:name="\.CallRingService"[\s\S]*?<\/service>/g) || [];
  assert.equal(decl.length, 1, 'the CallRingService declaration is missing or doubled');
  assert.match(decl[0], /android:foregroundServiceType="specialUse"/,
    'the ring service must declare specialUse — Android 14 refuses a foreground start without a type');
  assert.match(decl[0], /android:exported="false"/, 'the ring service is exported — any app could start a ring');
  assert.match(decl[0], /<property\s+android:name="android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"\s+android:value="[^"]+"\s*\/>/,
    'the specialUse subtype is missing — Android 14 refuses the service');
  assert.doesNotMatch(MANIFEST, /BOOT_COMPLETED/, 'a boot receiver — a ring is never started by a reboot');
});
