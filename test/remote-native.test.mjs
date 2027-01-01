// remote-native.test.mjs — the NATIVE half of the remote control (v1.2.0), pinned at source level.
//
// A parent's phone steers a child's tablet: a one-time volume level, the window's brightness,
// the battery, and a spoken message (the volume is never held: no ceiling, no lock on the buttons). All of it is Java
// (KidsNativePlugin's v1.2.0 block, one line in MainActivity.dispatchKeyEvent and a
// <queries> entry in the manifest), and NO node test can execute a line of it — so the
// WIRING is the invariant, exactly as for the kiosk key guard (v1.0.95) and PiP (v1.0.76).
//
// The rules these guards follow, each one a trap this repo has already fallen into:
//   - COMMENT-STRIPPED source throughout. The comments in these files EXPLAIN the rules, in
//     the rules' own words, and a guard that fires on its explanation proves nothing.
//   - BRACE-BALANCED method bodies, never a character window: a window is a guess about
//     distance, and the next method's body is always one refactor away from satisfying it.
//   - ORDER IS READ AT THE SAME DEPTH, and a refusal must RETURN: "the check exists" and
//     "the check stops what follows" are different facts.
//   - BOTH COPIES. native-reference/ is the rebuild copy; a rule that lives in one of them
//     is a rebuild that silently loses it.
//   - Every assertion below was proven RED on a planted regression before it was trusted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIM_MIN_PCT } from '../www/js/remotelogic.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const stripXmlComments = (x) => x.replace(/<!--[\s\S]*?-->/g, '');
/** How many times a GLOBAL regex matches. */
const count = (s, re) => (s.match(re) || []).length;

const JAVA = 'android/app/src/main/java/com/assaf/kidsplayer/';
const PAIRS = [
  [JAVA + 'KidsNativePlugin.java', 'native-reference/KidsNativePlugin.java'],
  [JAVA + 'MainActivity.java', 'native-reference/MainActivity.java'],
  ['android/app/src/main/AndroidManifest.xml', 'native-reference/AndroidManifest.xml'],
  // v1.3.0: the two files the permanent service and the blank-page viewer changed. Both were unpinned
  // (native-reference/KidsWebPlugin.java still carried the timer pause); now every such file is pinned.
  [JAVA + 'KidsWebPlugin.java', 'native-reference/KidsWebPlugin.java'],
  [JAVA + 'RemoteControlService.java', 'native-reference/RemoteControlService.java'],
  // v1.3.2: the call's wake routes to the ring, and the ring is a service of its own (docs/REMOTE_CONTROL.md §14.4).
  // Appended, so the indexes above (PLUGIN_COPIES, ACTIVITY_COPIES, MANIFEST_COPIES) do not move.
  [JAVA + 'KidsMessagingService.java', 'native-reference/KidsMessagingService.java'],
  [JAVA + 'CallRingService.java', 'native-reference/CallRingService.java']
];
const PLUGIN_COPIES = PAIRS[0];
const ACTIVITY_COPIES = PAIRS[1];
const MANIFEST_COPIES = PAIRS[2];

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
 * The body of the ONE method declared with `sig`. A missing anchor fails as "lost the
 * anchor" (an unchecked indexOf answers -1 and the guard then reports a regression that is
 * not there), and a DUPLICATE declaration fails too — a guard reading the first of two
 * overloads says nothing about the one that runs.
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

/** True when nothing stands between the end of the previous statement and `idx`. A step
 *  behind an `if (…)` or an `else` runs when THAT says so, whatever its own text promises
 *  (the `if (false)` trap: the statement is still there, still in order, and dead). */
const ownStatement = (body, idx) => /[{};,]$/.test(body.slice(0, idx).trimEnd());

/**
 * Each step [label, pattern, depth] must exist, come AFTER the one before it, be a statement
 * of its OWN, and sit at its pinned brace depth (the body's own brace is 1) — so a step can
 * be neither conditioned from in front nor wrapped into (or lifted out of) a branch.
 * -> { label: index }
 */
function inOrder(where, body, steps, why) {
  const at = {};
  let prev = -1;
  let prevLabel = null;
  for (const [label, pat, depth] of steps) {
    const i = typeof pat === 'string' ? body.indexOf(pat) : body.search(pat);
    assert.ok(i >= 0, `${where}: ${label} is gone — ${why}`);
    if (prevLabel) assert.ok(i > prev, `${where}: ${label} moved above ${prevLabel} — ${why}`);
    assert.ok(ownStatement(body, i),
      `${where}: ${label} is no longer a statement of its own (a condition, or another expression, stands in front of it) — ${why}`);
    assert.equal(depthAt(body, i), depth,
      `${where}: ${label} changed depth (nested into a branch, or lifted out of one) — ${why}`);
    prev = i;
    prevLabel = label;
    at[label] = i;
  }
  return at;
}

/** A body that is ONE try whose catch-all ends the method with exactly `tail`. */
function assertTotal(where, body, tail, why) {
  assert.match(body, /^\{\s*try\s*\{/, `${where}: something runs outside the try — ${why}`);
  const end = new RegExp('\\}\\s*catch\\s*\\(\\s*Throwable \\w+\\s*\\)\\s*\\{\\s*' + tail + '\\s*\\}\\s*\\}$');
  assert.match(body, end, `${where}: the catch-all no longer ends the method the safe way — ${why}`);
}

/**
 * A Java method of plain int arithmetic, RUN. `int x =` reads `let x =`, and Java's integer
 * division — the one thing in these bodies that JS computes differently — is truncated;
 * comparisons, `&&`/`||`, `Math.max`/`Math.min` and `return` mean the same in both. Whatever
 * this cannot run faithfully is REFUSED, loudly: a guard that quietly skips a line it cannot
 * execute proves nothing about that line.
 */
function javaIntFn(where, body, params) {
  let js = body.replace(/\bint\s+(\w+)\s*=/g, 'let $1 =');
  const divisions = count(js, /\//g);
  js = js.replace(/\(([^()]*)\)\s*\/\s*(\w+)/g, 'Math.trunc(($1) / $2)');
  assert.equal(count(js, /Math\.trunc\(/g), divisions,
    `${where}: a division this guard cannot run as integer arithmetic — write it "(…) / x", or teach the guard`);
  assert.doesNotMatch(js, /\b(?:int|long|float|double|new|for|while|switch)\b|\d[fFdDlL]\b|["'\[\]%]|\+\+|--/,
    `${where}: more than plain int arithmetic — this guard cannot run it, so it cannot vouch for it`);
  return new Function(...params, js);
}

const plugins = PLUGIN_COPIES.map((f) => ({ f, plug: stripComments(read(f)) }));
const activities = ACTIVITY_COPIES.map((f) => ({ f, main: stripComments(read(f)) }));
const manifests = MANIFEST_COPIES.map((f) => ({ f, xml: stripXmlComments(read(f)) }));

/* ---------------- the pairs ---------------- */

test('the native files this feature touches are byte-identical to their rebuild copies (v1.2.0, v1.3.0, v1.3.2)', () => {
  for (const [live, ref] of PAIRS) {
    assert.ok(readFileSync(join(ROOT, live)).equals(readFileSync(join(ROOT, ref))),
      `${live} and ${ref} drifted — native-reference is the rebuild copy, and a rule in one of them is a rule a rebuild loses`);
  }
});

/* ---------------- the volume buttons ---------------- */

test('dispatchKeyEvent consumes NO volume key: the kiosk gate is its only swallow, and the volume keys reach the system (unreleased: the volume is never held)', () => {
  for (const { f, main } of activities) {
    const dke = method(main, 'public boolean dispatchKeyEvent(android.view.KeyEvent event)', f);
    // no volume policy in the door: a volume key is the system's, whatever the child's volume is set to
    assert.doesNotMatch(dke, /volumeKeyBlocked|volumeKeysLocked|volumeMaxPct|KEYCODE_VOLUME/,
      `${f}: dispatchKeyEvent decides a volume key — the child's own buttons must always move the volume`);
    const gate = dke.indexOf('if (KidsNativePlugin.keyGuardArmed(this)');
    assert.ok(gate >= 0, `${f}: lost the kiosk gate anchor — re-anchor this guard`);
    // an order pin is only worth something at ONE depth: nested in another branch the gate
    // would run for no key at all
    assert.equal(depthAt(dke, gate), 1, `${f}: the kiosk gate is no longer a top-level statement of dispatchKeyEvent`);
    assert.ok(ownStatement(dke, gate), `${f}: the kiosk gate hangs on a condition in front of it`);
    assert.doesNotMatch(dke.slice(0, gate), /\breturn\b/,
      `${f}: something returns before the kiosk gate — a key can leave by that door`);
    // …and the v1.0.95 guard is exactly what it was: same condition, a body that only
    // consumes, and allowed keys still reaching the app
    assert.match(dke, /if \(KidsNativePlugin\.keyGuardArmed\(this\)\s*&&\s*!KidsNativePlugin\.keyAllowedUnderGuard\(event\)\)\s*\{/,
      `${f}: the kiosk gate's condition changed — it must stay exactly as v1.0.95 left it`);
    assert.match(block(dke, gate), /^\{\s*return true;\s*\}$/, `${f}: the kiosk branch no longer just consumes the key`);
    assert.match(dke, /return super\.dispatchKeyEvent\(event\);\s*\}$/,
      `${f}: allowed keys no longer reach the app as the method's last word`);
    // ONE consume: the kiosk's. A second `return true` is a rule nobody reviewed
    assert.equal(count(dke, /return true;/g), 1, `${f}: dispatchKeyEvent consumes on a rule this guard does not know`);
  }
  // the kiosk whitelist still passes volume keys, and decides no volume policy
  for (const { f, plug } of plugins) {
    const allow = method(plug, 'static boolean keyAllowedUnderGuard(android.view.KeyEvent e)', f);
    assert.match(allow, /KEYCODE_VOLUME_UP[\s\S]*?KEYCODE_VOLUME_DOWN[\s\S]*?KEYCODE_VOLUME_MUTE/,
      `${f}: the kiosk whitelist dropped a volume key — volume would go dead under the exit lock`);
    assert.doesNotMatch(allow, /volumeKeysLocked|volumeMaxPct|volumeKeyBlocked/,
      `${f}: the kiosk whitelist started deciding a volume policy`);
  }
});


/* ---------------- the percent mapping: the level is one-time, never a ceiling (unreleased) ---------------- */

test('ONE percent→steps mapping, flooring, never silent for a positive percent, and every user goes through it (v1.2.0)', () => {
  for (const { f, plug } of plugins) {
    const map = method(plug, 'static int percentToSteps(int pct, int maxSteps)', f);
    assert.match(map, /if\s*\(\s*maxSteps <= 0\s*\|\|\s*pct <= 0\s*\)\s*return 0;/,
      `${f}: 0% is no longer step 0 — "mute" stops meaning silence`);
    assert.match(map, /if\s*\(\s*pct >= 100\s*\)\s*return maxSteps;/, `${f}: 100% is no longer the stream's own maximum`);
    // int * int / int FLOORS: a percent must never buy more than it says (40% of 15 is 6) —
    // and the floor is itself floored at ONE step. 5% of 15 steps is 0.75: a positive
    // percent that lands on index 0 is a MUTED tablet nobody asked for, and a spoken message
    // under it says nothing (review finding — the first version floored to silence)
    assert.match(map, /return Math\.max\(1, \(maxSteps \* pct\) \/ 100\);/,
      `${f}: the mapping no longer floors, or a positive percent can land on silence again`);
    assert.doesNotMatch(map, /Math\.(round|ceil)|100f|100\.0/,
      `${f}: the mapping rounds — 40% of 15 steps becomes 7, which is 47%`);
    assert.equal(count(map, /\breturn\b/g), 3, `${f}: the mapping grew a rule this guard does not know`);
    // …and nobody does the arithmetic by hand: the setter is the only writer, and the one
    // caller. Two mappings that round differently would let a press land on a step the
    // phone is not shown.
    const sv = method(plug, 'public void setVolume(PluginCall call)', f);
    assert.match(sv, /percentToSteps\(/, `${f}: setVolume no longer maps through percentToSteps`);
    assert.doesNotMatch(sv, /\/\s*100/, `${f}: setVolume does its own percent arithmetic — a second mapping`);
    assert.equal(count(plug, /\bpercentToSteps\(/g), 2,
      `${f}: percentToSteps has a caller this guard does not know (its definition, and the setter)`);
  }
});


test('the percent the phone is SHOWN maps back to the index it came from: the inverse mapping rounds UP, and the status and the setter answer both come through it (v1.2.0)', () => {
  for (const { f, plug } of plugins) {
    // percentToSteps FLOORS (the test above), so its inverse has to CEIL. Rounded, step 2 of
    // 15 reads "13%" and 13% floors back to step 1: "put the volume back where it was" after
    // a ring walked the stream down a step, and step 1 of 30 came back MUTED. ceil(100·s/M)
    // in integer arithmetic returns to the same index for EVERY stream of up to 100 steps
    // (run in the mirror test below) and reads 0 only for index 0.
    const inv = method(plug, 'private static int stepsToPercent(int steps, int maxSteps)', f);
    assert.match(inv, /return \(steps \* 100 \+ maxSteps - 1\) \/ maxSteps;/,
      `${f}: the shown percent is no longer the CEILING of the index — sent back, it lands a step lower`);
    assert.doesNotMatch(inv, /Math\.(round|floor)|100f|100\.0/,
      `${f}: the shown percent is rounded on some path — a restored volume walks down a step`);
    // "0%" must mean silence and nothing else: a stream that is still audible never reads muted
    assert.match(inv, /if\s*\(\s*maxSteps <= 0\s*\|\|\s*steps <= 0\s*\)\s*return 0;/, `${f}: 0% no longer means index 0 exactly`);
    assert.match(inv, /if\s*\(\s*steps >= maxSteps\s*\)\s*return 100;/,
      `${f}: an index at (or past) the maximum no longer reads exactly 100%`);
    assert.equal(count(inv, /\breturn\b/g), 3, `${f}: the inverse mapping grew a rule this guard does not know`);
    // …and BOTH numbers the phone is shown come through this one inverse: the status and the
    // setter's answer, so the two can never disagree about the same stream
    const cur = method(plug, 'private static int currentVolumePercent(Context ctx)', f);
    assert.match(cur, /return stepsToPercent\(am\.getStreamVolume\(MUSIC\), am\.getStreamMaxVolume\(MUSIC\)\);/,
      `${f}: the status volume no longer comes through stepsToPercent`);
    const sv = method(plug, 'public void setVolume(PluginCall call)', f);
    assert.match(sv, /ret\.put\("volume", stepsToPercent\(am\.getStreamVolume\(MUSIC\), max\)\);/,
      `${f}: the setter's answer no longer comes through stepsToPercent`);
    assert.equal(count(plug, /\bstepsToPercent\(/g), 3,
      `${f}: stepsToPercent has a caller this guard does not know (its definition, the status and the setter)`);
    assert.doesNotMatch(plug, /reportedPercent|volumeMaxPct/, `${f}: a ceiling is shown in place of the stream's own level`);
    // an UNREADABLE stream is -1, never 0: 0 is a real level, and the siren puts back the
    // level it found — "0" for unknown had it mute the tablet on its way out
    assert.match(cur, /if\s*\(\s*am == null\s*\)\s*return -1;/, `${f}: a missing audio service no longer reads as "unknown"`);
    assert.match(cur, /catch\s*\(\s*Throwable \w+\s*\)\s*\{\s*return -1;\s*\}\s*\}$/,
      `${f}: a stream that throws no longer reads as "unknown"`);
    assert.doesNotMatch(cur, /return 0;/, `${f}: an unreadable stream is reported as MUTED again`);
  }
});


test('the two mappings, EXECUTED: round trip, no silent positive percent, and no step shown above its own percent (v1.2.0)', () => {
  for (const { f, plug } of plugins) {
    // The two Java bodies THEMSELVES, run — not a copy of them. (A version of this test first
    // mirrored the expressions by hand: it then passed whatever the Java said.) The two tests
    // above pin the expressions character by character; THIS proves what they DO, over every
    // stream of up to 100 steps.
    const p2s = javaIntFn(f + ' percentToSteps',
      method(plug, 'static int percentToSteps(int pct, int maxSteps)', f), ['pct', 'maxSteps']);
    const s2p = javaIntFn(f + ' stepsToPercent',
      method(plug, 'private static int stepsToPercent(int steps, int maxSteps)', f), ['steps', 'maxSteps']);
    // (`if (…) assert.fail` and not `assert.ok(…, \`…\`)`: half a million messages would be
    // built for nothing on the way)
    for (let max = 1; max <= 100; max++) {
      if (p2s(0, max) !== 0) assert.fail(`${f}: 0% is not silence on a ${max}-step stream`);
      for (let pct = 1; pct <= 100; pct++) {
        if (!(p2s(pct, max) >= 1)) assert.fail(`${f}: ${pct}% is SILENCE on a ${max}-step stream`);
        if (!(p2s(pct, max) <= Math.max(1, (max * pct) / 100))) assert.fail(`${f}: ${pct}% buys more than it says on a ${max}-step stream`);
      }
      for (let steps = 0; steps <= max; steps++) {
        if (p2s(s2p(steps, max), max) !== steps) assert.fail(`${f}: step ${steps} of ${max} does not survive the round trip`);
        const shown = s2p(steps, max);
        if (!(shown >= 0 && shown <= 100)) assert.fail(`${f}: step ${steps} of ${max} is shown as ${shown}%`);
      }
    }
  }
});


test('setVolume is a ONE-TIME set: the percent is read strictly, junk changes nothing, the stream is written once, and the answer is the stream read back (unreleased)', () => {
  for (const { f, plug } of plugins) {
    const sv = method(plug, 'public void setVolume(PluginCall call)', f);
    inOrder(f + ' setVolume', sv, [
      ['the percent read', /Integer pct = call\.getInt\("percent"\);/, 1],
      // junk REJECTS before any audio call: a corrupted command is not a request for silence
      ['the junk refusal', /if\s*\(\s*pct == null\s*\|\|\s*pct < 0\s*\|\|\s*pct > 100\s*\)\s*\{\s*call\.reject\("bad-percent"\);\s*return;\s*\}/, 1],
      ['the audio manager', 'android.media.AudioManager am = audioManager(getContext());', 2],
      ['the maximum', 'int max = am.getStreamMaxVolume(MUSIC);', 2],
      ['the write', 'am.setStreamVolume(MUSIC, percentToSteps(pct, max), 0);', 2],
      ['the answer', /ret\.put\("volume", stepsToPercent\(am\.getStreamVolume\(MUSIC\), max\)\);/, 2]
    ], 'the volume a phone sets is no longer a one-time set');
    // nothing that could hold the level after the write: no force, no ceiling, no lock, no timer
    assert.doesNotMatch(sv, /\bforce\b|volumeMaxPct|volumeKeysLocked|volumeHeldSteps|scheduleForceExpiry|VOLUME_FORCE|enforce|reportedPercent/,
      `${f}: setVolume holds the level after the write — a parent's volume must stay the child's to move`);
    assert.equal(count(sv, /setStreamVolume\(/g), 1, `${f}: setVolume writes the stream twice`);
    // it ALWAYS answers: a native call that never settles leaves the phone's command pending for ever
    assert.match(sv, /;\s*call\.resolve\(ret\);\s*\}\s*catch\s*\(\s*Throwable (\w+)\s*\)\s*\{\s*call\.reject\("volume-failed: " \+ \1\.getMessage\(\)\);\s*\}\s*\}$/,
      `${f}: setVolume no longer always answers — success resolves, anything thrown rejects`);
  }
});

test('KidsNativePlugin holds NO volume policy: no setVolumePolicy, no enforcement, no lock, no route watch, no volume receiver, no ceiling store (unreleased: the volume is never held)', () => {
  for (const { f, plug } of plugins) {
    assert.doesNotMatch(plug, /setVolumePolicy|enforceVolume|volumeKeysLocked|volumeKeyBlocked|volumeMaxPct|volumeHeldSteps|syncRouteWatch|AudioDeviceCallback|RouteWatch|KEY_CEILING|AUDIO_PREFS|kp_audio|VOLUME_FORCE|scheduleForceExpiry|reportedPercent|VOLUME_CHANGED|volume-changed|holdRetry/,
      `${f}: the plugin holds a volume level again — a ceiling or a button lock would fight the child's own buttons`);
    assert.equal(count(plug, /\bsetStreamVolume\(/g), 1, `${f}: the plugin writes the stream somewhere besides its one one-time set`);
  }
});


test('MainActivity.onResume re-asserts NOTHING about the volume: a level that moved while the app was away is the child\'s to move (unreleased)', () => {
  for (const { f, main } of activities) {
    const res = method(main, 'public void onResume()', f);
    assert.doesNotMatch(res, /KidsNativePlugin\.(enforce|setVolume)|[Vv]olume/,
      `${f}: onResume re-applies a volume policy — the child's own buttons would be undone on every return`);
    inOrder(f + ' onResume', res, [
      ['super', 'super.onResume();', 1],
      ['the ring\'s screen flag', 'CallRingService.noteAppVisible(true);', 1],
      ['the PiP hook', 'KidsNativePlugin.onPipActivityResumed();', 1]
    ], 'the resume lost its own work');
  }
});


/* ---------------- status ---------------- */

test('getDeviceStatus answers the live facts and never rejects: no ceiling and no lock in the status, the sticky battery, nothing held (unreleased)', () => {
  for (const { f, plug } of plugins) {
    const gds = method(plug, 'public void getDeviceStatus(PluginCall call)', f);
    for (const key of ['volume', 'volumeFixed', 'brightness', 'battery', 'charging', 'model', 'manufacturer', 'sdk']) {
      assert.ok(gds.includes(`ret.put("${key}",`), `${f}: the status lost "${key}"`);
    }
    assert.doesNotMatch(gds, /volumeMax|volumeKeysLocked|enforce|policy/i,
      `${f}: the status still carries a volume policy — the phone would show a ceiling nobody set`);
    // the volume is the stream's own level, through the one mapping; brightness is this window's
    assert.ok(gds.includes('ret.put("volume", currentVolumePercent(ctx));'), `${f}: the status volume no longer comes from currentVolumePercent`);
    assert.ok(gds.includes('ret.put("brightness", brightnessPct);'), `${f}: the status brightness no longer comes from brightnessPct`);
    // a sticky broadcast read with NO receiver — no registration to leak, no permission
    assert.match(gds, /ctx\.registerReceiver\(null,\s*new android\.content\.IntentFilter\(Intent\.ACTION_BATTERY_CHANGED\)\)/,
      `${f}: the battery is no longer read from the sticky broadcast`);
    assert.match(gds, /int battery = -1;/, `${f}: an unreadable battery no longer says "unknown"`);
    assert.match(gds, /charging = b\.getIntExtra\(android\.os\.BatteryManager\.EXTRA_PLUGGED, 0\) != 0;/,
      `${f}: "charging" is no longer "plugged into anything"`);
    // one unreadable fact must not take the whole answer down
    assert.doesNotMatch(gds, /call\.reject\(/, `${f}: getDeviceStatus can reject — a status with one hole is still a status`);
    // …as a statement of its own: `if (x) call.resolve(ret); }` ends in the same characters
    assert.match(gds, /[;}]\s*call\.resolve\(ret\);\s*\}$/, `${f}: getDeviceStatus no longer ends by answering`);
  }
});


/* ---------------- brightness ---------------- */

test('setBrightness writes the WINDOW attribute on the UI thread, and hands the screen back for -1 and junk (v1.2.0)', () => {
  for (const { f, plug } of plugins) {
    const sb = method(plug, 'public void setBrightness(PluginCall call)', f);
    assert.match(sb, /Integer arg = call\.getInt\("percent", -1\);/, `${f}: a missing percent no longer means "follow the system"`);
    // everything that is not a whole 1..100 is -1: the one unsafe reading of junk is a dark
    // screen. And a real request is floored IN THE NUMBER, so what is remembered and
    // reported is what the window was given — a 1% window is black on many panels, and the
    // screen a parent needs in order to undo it (the parent code) is under that window
    assert.match(sb, /final int pct = \(arg == null \|\| arg < 1 \|\| arg > 100\) \? -1 : Math\.max\(BRIGHTNESS_MIN_PCT, arg\);/,
      `${f}: junk is no longer read as "follow the system", or a request is no longer floored`);
    const floor = /private static final int BRIGHTNESS_MIN_PCT = (\d+);/.exec(plug);
    assert.ok(floor && Number(floor[1]) >= 5 && Number(floor[1]) <= 20,
      `${f}: the dimmest a remote may make the window is ${floor && floor[1]}% — below 5 a tablet looks switched off`);
    // …and it is the SAME number the JS side floors a request at before it crosses the
    // bridge. The wrapper answers "applied" only for exactly what it asked: two floors that
    // differ turn every request between them into "not done" over a window that WAS dimmed
    assert.equal(Number(floor[1]), DIM_MIN_PCT,
      `${f}: the native dim floor (${floor[1]}%) and remotelogic.DIM_MIN_PCT (${DIM_MIN_PCT}%) are two different numbers`);
    // an exception thrown out of a plugin method is rethrown by the bridge and kills the app
    assert.match(sb, /if\s*\(\s*a == null\s*\)\s*\{\s*call\.reject\("no-activity"\);\s*return;\s*\}/,
      `${f}: a missing activity no longer stops setBrightness — the next line throws on the bridge thread`);
    const ui = block(sb, sb.indexOf('a.runOnUiThread('));
    assert.ok(sb.indexOf('a.runOnUiThread(') >= 0 && ui, `${f}: setBrightness no longer hops to the UI thread`);
    inOrder(f + ' setBrightness (UI thread)', ui, [
      ['the window attributes', /WindowManager\.LayoutParams lp = a\.getWindow\(\)\.getAttributes\(\);/, 2],
      // -1 = BRIGHTNESS_OVERRIDE_NONE; otherwise the (already floored) percent as a fraction
      ['the brightness', /lp\.screenBrightness = pct < 0\s*\?\s*WindowManager\.LayoutParams\.BRIGHTNESS_OVERRIDE_NONE\s*:\s*pct \/ 100f;/, 2],
      ['the apply', 'a.getWindow().setAttributes(lp);', 2],
      // remembered only once it WAS applied — the status must not report a dim that failed
      ['the remembered value', 'brightnessPct = pct;', 2],
      ['the answer', 'ret.put("brightness", pct);', 2]
    ], 'the dim would not reach the window, or would be reported without having happened');
    assert.match(ui, /;\s*call\.resolve\(ret\);\s*\}\s*catch\s*\(\s*Throwable (\w+)\s*\)\s*\{\s*call\.reject\("brightness-failed: " \+ \1\.getMessage\(\)\);\s*\}\s*\}$/,
      `${f}: setBrightness no longer always answers — success resolves, anything thrown rejects`);
    // the permission-free promise: this window's attribute, never the system setting
    assert.doesNotMatch(plug, /Settings\.System|SCREEN_BRIGHTNESS|WRITE_SETTINGS/,
      `${f}: the plugin reaches for the SYSTEM brightness — that is a special-access permission this app does not hold`);
    // a new bridge is a new window, and a window starts on the system's brightness
    assert.match(plug, /private static volatile int brightnessPct = -1;/, `${f}: the remembered brightness no longer starts at "system"`);
    assert.match(method(plug, 'public void load()', f), /brightnessPct = -1;/,
      `${f}: a recreated window still reports the brightness of the one that died`);
  }
});

/* ---------------- the voice ---------------- */

test('speak never answers ok without an initialised engine, a Hebrew voice and an accepted utterance (v1.2.0)', () => {
  for (const { f, plug } of plugins) {
    const speakNow = method(plug, 'private void speakNow(PluginCall call, String text)', f);
    // ONE place may say ok:true, and it is the last line of the one door to the engine
    const okTrue = /resolveSpoken\(\s*[\w.]+\s*,\s*true\b/g;
    assert.equal(count(plug, okTrue), 1, `${f}: ok:true is answered in ${count(plug, okTrue)} places — exactly one may`);
    assert.equal(count(speakNow, okTrue), 1, `${f}: ok:true is answered outside speakNow`);
    assert.equal(count(plug, /\.speak\(/g), 1, `${f}: a message is handed to the engine somewhere other than speakNow`);
    const at = inOrder(f + ' speakNow', speakNow, [
      ['the engine-ready check', /if\s*\(\s*engine == null\s*\|\|\s*!ttsReady\s*\)/, 2],
      ['the Hebrew-voice check', /if\s*\(\s*!selectHebrew\(engine\)\s*\)/, 2],
      ['the utterance', /int queued = engine\.speak\(text, android\.speech\.tts\.TextToSpeech\.QUEUE_FLUSH, params, "[\w-]+"\);/, 2],
      ['the ok', /if\s*\(\s*queued == android\.speech\.tts\.TextToSpeech\.SUCCESS\s*\)\s*resolveSpoken\(call, true, null\);/, 2]
    ], '"said" on the parent\'s phone would mean "probably said"');
    // a refusal that does not RETURN is a comment: the code below it still speaks and says ok
    assert.match(block(speakNow, at['the engine-ready check']), /^\{\s*resolveSpoken\(call, false, "no-engine"\);\s*return;\s*\}$/,
      `${f}: a missing engine no longer stops speakNow`);
    assert.match(block(speakNow, at['the Hebrew-voice check']), /^\{\s*resolveSpoken\(call, false, "no-voice"\);\s*return;\s*\}$/,
      `${f}: a missing Hebrew voice no longer stops speakNow — the engine would read Hebrew with an English voice and report success`);
    assert.match(speakNow, /else resolveSpoken\(call, false, "speak-failed"\);/, `${f}: a refused utterance is no longer reported`);
    assertTotal(f + ' speakNow', speakNow, 'resolveSpoken\\(call, false, "speak-failed"\\);', 'a thrown engine call must still answer the caller');
    // the answer helper passes its verdict through — it cannot upgrade a false
    assert.match(method(plug, 'private static void resolveSpoken(PluginCall call, boolean ok, String reason)', f),
      /ret\.put\("ok", ok\);/, `${f}: resolveSpoken no longer reports the verdict it was given`);
    // on the MUSIC stream, so the voice sits at the level the child hears a video at
    assert.match(speakNow, /params\.putInt\(android\.speech\.tts\.TextToSpeech\.Engine\.KEY_PARAM_STREAM, MUSIC\);/,
      `${f}: the voice left the media stream — it would no longer sit at the level the child hears a video at`);
    assert.match(plug, /private static final int MUSIC = android\.media\.AudioManager\.STREAM_MUSIC;/,
      `${f}: MUSIC is no longer the media stream`);

    // "ready" is set only past a SUCCESS that returns otherwise — and in exactly that one place
    const init = method(plug, 'private void onTtsInit(android.speech.tts.TextToSpeech engine, int status)', f);
    const initAt = inOrder(f + ' onTtsInit', init, [
      // a dropped engine's late answer must not mark the CURRENT one ready
      ['the stale-engine exit', /if\s*\(\s*engine == null\s*\|\|\s*engine != tts\s*\)\s*return;/, 1],
      ['the failed-init exit', /if\s*\(\s*status != android\.speech\.tts\.TextToSpeech\.SUCCESS\s*\)/, 1],
      ['ready', 'ttsReady = true;', 1]
    ], 'an engine that failed to initialise would be marked ready, or a good one never');
    assert.equal(count(plug, /\bttsReady = true\b/g), 1, `${f}: the engine is marked ready somewhere other than its init answer`);
    assert.match(block(init, initAt['the failed-init exit']), /^\{\s*failTts\(engine\);\s*return;\s*\}$/,
      `${f}: a failed init no longer stops onTtsInit — the engine is marked ready anyway`);

    // Hebrew under both of its names, newest first, and only an explicit "available" counts
    const heb = method(plug, 'private static boolean selectHebrew(android.speech.tts.TextToSpeech engine)', f);
    inOrder(f + ' selectHebrew', heb, [
      ['"he"', 'new java.util.Locale("he", "IL")', 2],
      ['"iw"', 'new java.util.Locale("iw", "IL")', 2],
      ['the availability test', /if\s*\(\s*engine\.setLanguage\(loc\) >= android\.speech\.tts\.TextToSpeech\.LANG_AVAILABLE\s*\)\s*return true;/, 3]
    ], 'a tablet with a Hebrew voice would be told it has none (or the reverse)');
    assert.equal(count(heb, /return true;/g), 1, `${f}: selectHebrew says yes on a second, unchecked path`);
    assert.match(heb, /return false;\s*\}$/, `${f}: selectHebrew no longer ends in "no voice"`);
  }
});

test('the engine is lazy, forgets its failures, stops on stopSpeaking and is shut down with the bridge (v1.2.0)', () => {
  for (const { f, plug } of plugins) {
    const speak = method(plug, 'public void speak(PluginCall call)', f);
    inOrder(f + ' speak', speak, [
      ['the clip', /final String text = clipSpeech\(call\.getString\("text"\)\);/, 1],
      // an empty message is refused BEFORE the main-thread hop and before any engine exists
      ['the empty refusal', /if\s*\(\s*text\.isEmpty\(\)\s*\)\s*\{\s*resolveSpoken\(call, false, "empty"\);\s*return;\s*\}/, 1],
      ['the main-thread hop', 'MAIN.post(', 1],
      // a call already on its way when the bridge died must not bind a fresh engine
      ['the destroyed-plugin refusal', /if\s*\(\s*ttsClosed\s*\)\s*\{\s*resolveSpoken\(call, false, "no-engine"\);\s*return;\s*\}/, 2],
      ['the ready path', /if\s*\(\s*tts != null && ttsReady\s*\)\s*\{\s*speakNow\(call, text\);\s*return;\s*\}/, 2],
      // a message that arrives while the engine is binding WAITS for it instead of failing
      ['the wait', 'ttsWaiting.add(new Utterance(call, text));', 2],
      ['the bind', 'startTts();', 3]
    ], 'a message is answered before the engine could be asked');
    // one engine at a time: a message that arrives DURING the bind waits for that bind…
    assert.match(speak, /ttsWaiting\.add\(new Utterance\(call, text\)\);\s*if\s*\(\s*tts != null\s*\)\s*return;/,
      `${f}: a second message during the bind starts a second engine`);
    // …and a bind that throws answers the message it was started for
    assert.match(speak, /try\s*\{\s*startTts\(\);\s*\}\s*catch\s*\(\s*Throwable \w+\s*\)\s*\{\s*failTts\(tts\);\s*\}/,
      `${f}: a refused bind leaves its message unanswered`);

    // LAZY: constructed in exactly one place, and the plugin's load() is not it
    assert.equal(count(plug, /new android\.speech\.tts\.TextToSpeech\(/g), 1, `${f}: the engine is constructed in more than one place`);
    assert.doesNotMatch(method(plug, 'public void load()', f), /startTts|TextToSpeech/,
      `${f}: the engine is bound at launch — every family pays for a voice most never use`);
    const start = method(plug, 'private void startTts()', f);
    assert.match(start, /new android\.speech\.tts\.TextToSpeech\(getContext\(\)\.getApplicationContext\(\),/,
      `${f}: the engine holds the activity instead of the application`);
    // onInit can fire INSIDE the constructor, before the field is assigned: its answer is POSTED
    assert.match(start, /status -> MAIN\.post\(\(\) -> onTtsInit\(box\[0\], status\)\)/,
      `${f}: the init answer is handled inline — a synchronous failure is compared against an engine not stored yet`);
    // an engine that never answers must not leave the parent's message pending for ever
    assert.match(start, /MAIN\.postDelayed\(\(\) -> \{ if \(tts == box\[0\] && !ttsReady\) failTts\(box\[0\]\); \},\s*TTS_INIT_TIMEOUT_MS\);/,
      `${f}: a silent engine leaves every waiting message unanswered`);
    // the init answer and the timeout both compare against `tts`: an engine that is bound
    // but not REMEMBERED is "stale" to both, and nothing ever answers
    assert.match(start, /status -> MAIN\.post\(\(\) -> onTtsInit\(box\[0\], status\)\)\);\s*tts = box\[0\];/,
      `${f}: the engine that was bound is not the one remembered — its answer is dropped as stale and every message waits for ever`);
    const initMs = /private static final long TTS_INIT_TIMEOUT_MS = (\d+)L;/.exec(plug);
    assert.ok(initMs, `${f}: the engine's init timeout lost its constant`);
    // a cold engine needs seconds to bind; a parent must not wait a minute to be told "no engine"
    assert.ok(Number(initMs[1]) >= 3000 && Number(initMs[1]) <= 30000,
      `${f}: the engine's init timeout is ${initMs[1]} ms — it must cover a cold bind and stay short`);
    assert.match(method(plug, 'private java.util.ArrayList<Utterance> drainWaiting()', f),
      /new java\.util\.ArrayList<>\(ttsWaiting\);\s*ttsWaiting\.clear\(\);\s*return out;\s*\}$/,
      `${f}: a drained message stays queued — one the parent cancelled is spoken when the engine arrives`);

    // a failure is NOT cached: the engine is dropped, so the next message binds again
    const fail = method(plug, 'private void failTts(android.speech.tts.TextToSpeech engine)', f);
    inOrder(f + ' failTts', fail, [
      ['the current-engine check', /if\s*\(\s*engine != tts\s*\)\s*return;/, 1],
      ['the drop', 'tts = null;', 1],
      ['the shutdown', /if\s*\(\s*engine != null\s*\)\s*engine\.shutdown\(\);/, 2],
      ['the answers', /for\s*\(\s*Utterance u : drainWaiting\(\)\s*\)\s*resolveSpoken\(u\.call, false, "no-engine"\);/, 1]
    ], 'a failed engine would be kept, or its waiting messages left unanswered');

    // several messages queued behind one bind: only the newest is spoken, the rest are TOLD
    const init = method(plug, 'private void onTtsInit(android.speech.tts.TextToSpeech engine, int status)', f);
    assert.match(init, /if\s*\(\s*i == waiting\.size\(\) - 1\s*\)\s*speakNow\(u\.call, u\.text\);\s*else resolveSpoken\(u\.call, false, "superseded"\);/,
      `${f}: messages flushed by a newer one are answered ok`);

    const stop = method(plug, 'public void stopSpeaking(PluginCall call)', f);
    // all engine state lives on the main thread: the stop is read from INSIDE the hop's own braces
    const stopHopAt = stop.indexOf('MAIN.post(');
    assert.ok(stopHopAt >= 0, `${f}: stopSpeaking no longer hops to the main thread — the waiting list is touched from two threads`);
    const stopHop = block(stop, stopHopAt);
    assert.match(stopHop, /if\s*\(\s*tts != null\s*\)\s*tts\.stop\(\);/, `${f}: stopSpeaking no longer stops the utterance (inside its main-thread hop)`);
    // a message still waiting for the engine must not start talking AFTER the parent cancelled
    assert.match(stopHop, /resolveSpoken\(u\.call, false, "stopped"\)/, `${f}: a waiting message survives stopSpeaking`);
    assert.match(stop, /[;}]\s*call\.resolve\(\);\s*\}$/, `${f}: stopSpeaking no longer always answers`);

    // the binding is a service connection: released when the bridge goes away
    assert.match(plug, /@Override\s+protected void handleOnDestroy\(\)/, `${f}: the destroy hook is not an override — Capacitor never calls it`);
    const destroy = method(plug, 'protected void handleOnDestroy()', f);
    inOrder(f + ' handleOnDestroy', destroy, [
      ['the closed flag', 'ttsClosed = true;', 2],
      ['the shutdown', 'engine.shutdown();', 3],
      ['super', 'super.handleOnDestroy();', 1]
    ], 'the speech engine leaks its service connection');

    // the seatbelt cap, and never half a surrogate pair
    assert.match(method(plug, 'private static String clipSpeech(String raw)', f),
      /if\s*\(\s*Character\.isHighSurrogate\(t\.charAt\(end - 1\)\)\s*\)\s*end--;/,
      `${f}: the cap can cut a surrogate pair in half`);
    const javaCap = /private static final int SPEAK_MAX_CHARS = (\d+);/.exec(plug);
    const jsCap = /const SPEAK_MAX_CHARS = (\d+);/.exec(stripComments(read('www/js/platform.js')));
    assert.ok(javaCap && jsCap, `${f}: the spoken-message cap lost its constant on one side`);
    assert.equal(javaCap[1], jsCap[1], `${f}: the Java cap (${javaCap[1]}) and platform.js's (${jsCap[1]}) disagree`);
  }
});

/* ---------------- the manifest ---------------- */

test('the overt peek reads the camera and microphone grants and asks for neither, in both copies (v1.3.0)', () => {
  for (const { f, plug } of plugins) {
    const body = method(plug, 'public void mediaPermissions(PluginCall call)', f);
    // it READS each grant through the compat call (minSdk 22: Context.checkSelfPermission is API 23)
    assert.match(body, /ContextCompat\.checkSelfPermission\(ctx, Manifest\.permission\.CAMERA\)\s*==\s*PackageManager\.PERMISSION_GRANTED/,
      `${f}: the camera grant is not read`);
    assert.match(body, /ContextCompat\.checkSelfPermission\(ctx, Manifest\.permission\.RECORD_AUDIO\)\s*==\s*PackageManager\.PERMISSION_GRANTED/,
      `${f}: the microphone grant is not read`);
    // it ASKS for nothing and never REJECTS: a refusal is an answer of false, never a failed call
    assert.doesNotMatch(body, /request|ForAlias|reject\(/, `${f}: mediaPermissions asks for a grant or rejects the call`);
    assert.match(body, /ret\.put\("camera", camera\);\s*ret\.put\("microphone", microphone\);\s*call\.resolve\(ret\);/,
      `${f}: the answer is not { camera, microphone }`);
  }
});

test('both manifests declare the TTS and camera-app <queries> actions, nothing else, and exactly THIRTEEN permissions (six from v1.2.0, the overt peek\'s three, Phase 2\'s two location grants, the wake\'s full-screen grant and the permanent service\'s specialUse grant from v1.3.0)', () => {
  // the overt peek's three are the ONLY additions since v1.2.0, and they are named here so that a
  // fourth can never slip in beside them unreviewed (docs/REMOTE_CONTROL.md §14.2)
  // v1.3.0 Phase 2 (docs/REMOTE_CONTROL.md §14.3) DELIBERATELY added ACCESS_COARSE_LOCATION and
  // ACCESS_FINE_LOCATION for the on-demand location read (foreground only: no BACKGROUND grant).
  // The wake's notification rides on POST_NOTIFICATIONS, declared since v1.0.63; its full-screen
  // intent needs USE_FULL_SCREEN_INTENT on Android 14+ (a special app access the user allows).
  const THIRTEEN = ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'CAMERA', 'FOREGROUND_SERVICE',
    'FOREGROUND_SERVICE_MEDIA_PLAYBACK', 'FOREGROUND_SERVICE_SPECIAL_USE', 'INTERNET', 'MODIFY_AUDIO_SETTINGS',
    'POST_NOTIFICATIONS', 'RECORD_AUDIO', 'REORDER_TASKS', 'REQUEST_INSTALL_PACKAGES',
    'USE_FULL_SCREEN_INTENT'];
  for (const { f, xml } of manifests) {
    // What this app may SEE of other packages — each entry there for one named reason.
    const blocks = xml.match(/<queries>[\s\S]*?<\/queries>/g) || [];
    const ENTRY = /<intent>\s*<action\s+android:name="([^"]+)"\s*\/>\s*<\/intent>/g;
    const seen = blocks.flatMap((b) => [...b.matchAll(ENTRY)].map((m) => m[1]));
    // Without this entry a targetSdk-30+ app cannot SEE the speech engine's service: the
    // bind finds nothing and init answers ERROR on every Android 11+ device.
    assert.ok(seen.includes('android.intent.action.TTS_SERVICE'),
      `${f}: the TTS <queries> entry is gone — the spoken message silently never plays on Android 11+`);
    const q = xml.indexOf('<queries>');
    // a child of <manifest>, not of <application> (where it is not a package-visibility
    // declaration at all)
    const appOpen = xml.indexOf('<application');
    const appClose = xml.indexOf('</application>');
    assert.ok(appOpen >= 0 && appClose > appOpen, `${f}: lost the <application> anchors — re-anchor this guard`);
    assert.ok(q < appOpen || q > appClose, `${f}: <queries> moved inside <application> — it declares nothing there`);
    // "צילום סרטון" hands the parent the PHONE'S OWN camera app (index.html's one `capture`
    // input), and the WebView opens it only if it can see an app answering this action:
    // without the entry the button quietly becomes a file picker on Android 11+.
    assert.ok(seen.includes('android.media.action.VIDEO_CAPTURE'),
      `${f}: the camera-app <queries> entry is gone — "צילום סרטון" silently opens the file picker on Android 11+`);
    // …and NOTHING else: no third action, no <package>, no <provider>, no second element.
    // What an app can see of the other apps on a child's device is part of its privacy surface.
    assert.deepEqual(seen, ['android.intent.action.TTS_SERVICE', 'android.media.action.VIDEO_CAPTURE'],
      `${f}: the app asks to see something new of other packages — that belongs in a review`);
    assert.equal(blocks.length, 1, `${f}: a second <queries> element appeared`);
    assert.equal(blocks[0].replace(ENTRY, '').replace(/<\/?queries>|\s/g, ''), '',
      `${f}: <queries> holds something besides its two actions`);
    // …the permissions are the THIRTEEN named above, and no more: a permission is the one thing this
    // feature may not add without a review. \b also catches <uses-permission-sdk-23>.
    const names = (xml.match(/<uses-permission\b[^>]*>/g) || [])
      .map((tag) => (/android:name="android\.permission\.([A-Z_]+)"/.exec(tag) || [])[1] || tag).sort();
    assert.deepEqual(names, THIRTEEN,
      `${f}: the declared permissions changed — only a review may add one (docs/REMOTE_CONTROL.md §14.2)`);
  }
  // …and the plugin asks Capacitor for nothing new either
  for (const { f, plug } of plugins) {
    // v1.3.0 Phase 2: a SECOND alias, deliberately — LOC, the location grant locationRequest asks for.
    assert.equal(count(plug, /@Permission\(/g), 2, `${f}: the plugin declares a new runtime permission alias`);
    // v1.3.0: the plugin names FIVE runtime permissions — the notification prompt it always had, the
    // overt peek's camera and microphone (mediaPermissions only READS them and never requests), and
    // Phase 2's fine and coarse location (asked through the LOC alias, read by hasLocationGrant).
    const named = [...new Set([...plug.matchAll(/Manifest\.permission\.([A-Z_]+)/g)].map((m) => m[1]))].sort();
    assert.deepEqual(named, ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'CAMERA', 'POST_NOTIFICATIONS', 'RECORD_AUDIO'],
      `${f}: the plugin names a permission beyond those five — a new runtime prompt belongs in a review`);
    assert.doesNotMatch(plug, /ACCESS_BACKGROUND_LOCATION/, `${f}: a background location grant — the app is never a silent locator`);
    assert.match(plug, /@CapacitorPlugin\(name = "KidsNative"/, `${f}: the plugin's bridge name changed — every platform.js wrapper is dead`);
  }
});

/* ---------------- the bridge contract ---------------- */

/** The body of an exported async wrapper. The parameter list is balanced FIRST: a default
 *  like `opts = {}` carries braces of its own, and the first `{` after the name is not the body. */
function wrapper(code, name) {
  const sig = `export async function ${name}(`;
  const at = code.indexOf(sig);
  assert.ok(at >= 0, `platform.js: lost the ${name} wrapper — re-anchor this guard`);
  let i = at + sig.length - 1;
  let depth = 0;
  for (; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) break;
  }
  return block(code, i);
}

test('every device-lever wrapper and its native method agree on name, argument keys and answer keys (v1.2.0)', () => {
  // Nothing executes the bridge in a test: a method renamed on ONE side rejects at runtime
  // as "not implemented", the wrapper swallows it by design, and the feature is silently
  // "not available on this device" for every family. The two files are held to one table.
  const CONTRACT = [
    { js: 'deviceStatus', native: 'getDeviceStatus', args: {}, answers: [] },
    { js: 'setDeviceVolume', native: 'setVolume', args: { percent: 'getInt' }, answers: ['volume'] },
    { js: 'setScreenBrightness', native: 'setBrightness', args: { percent: 'getInt' }, answers: ['brightness'] },
    { js: 'speakText', native: 'speak', args: { text: 'getString' }, answers: [] },
    { js: 'stopSpeaking', native: 'stopSpeaking', args: {}, answers: [] },
    { js: 'setExitHold', native: 'setExitHold', args: { on: 'getBoolean' }, answers: [] }
  ];
  const platform = stripComments(read('www/js/platform.js'));
  for (const c of CONTRACT) {
    const fn = wrapper(platform, c.js);
    // resolved on EVERY call (never cached at import), and gated on the method existing
    assert.match(fn, /const kids = plugin\('KidsNative'\);/, `platform.${c.js} no longer resolves the bridge per call`);
    assert.ok(fn.includes(`if (!kids || !kids.${c.native}) return`),
      `platform.${c.js} no longer checks that KidsNative.${c.native} exists — an older APK throws instead of answering "unavailable"`);
    const callAt = fn.indexOf(`await kids.${c.native}(`);
    assert.ok(callAt >= 0, `platform.${c.js} no longer calls KidsNative.${c.native}`);
    assert.ok(/\btry\s*\{/.test(fn.slice(0, callAt)) && /\bcatch\b/.test(fn.slice(callAt)),
      `platform.${c.js} calls the bridge outside a try — a rejected call becomes an unhandled rejection`);
    // the argument keys that cross the bridge are exactly the ones the Java reads
    const keys = Object.keys(c.args);
    const sentArgs = fn.slice(callAt + `await kids.${c.native}(`.length).trimStart();
    if (keys.length) {
      assert.ok(sentArgs.startsWith('{'), `platform.${c.js} no longer sends an options object`);
      const sent = block(sentArgs, 0).slice(1, -1).split(',').map((p) => p.split(':')[0].trim()).sort();
      assert.deepEqual(sent, [...keys].sort(), `platform.${c.js} sends different keys than KidsNative.${c.native} reads`);
    } else {
      assert.ok(sentArgs.startsWith(')'), `platform.${c.js} sends arguments KidsNative.${c.native} does not read`);
    }
    for (const key of c.answers) {
      assert.match(fn, new RegExp(`\\br\\.${key}\\b`), `platform.${c.js} no longer reads "${key}" from the native answer`);
    }
    for (const { f, plug } of plugins) {
      assert.match(plug, new RegExp(`@PluginMethod\\s+public void ${c.native}\\(PluginCall call\\)`),
        `${f}: ${c.native} is not a @PluginMethod — the bridge cannot reach it`);
      const body = method(plug, `public void ${c.native}(PluginCall call)`, f);
      for (const [key, getter] of Object.entries(c.args)) {
        assert.ok(body.includes(`call.${getter}("${key}"`), `${f}: ${c.native} no longer reads "${key}" with ${getter}`);
      }
      for (const key of c.answers) {
        assert.ok(body.includes(`ret.put("${key}",`), `${f}: ${c.native} no longer answers "${key}"`);
      }
    }
  }
  // the one answer that is not put by its own method: speak's verdict goes through
  // resolveSpoken, and the wrapper accepts nothing but a literal true
  assert.match(wrapper(platform, 'speakText'), /\.ok === true/, 'platform.speakText accepts something other than ok === true');
});

/* ---------------- v1.3.0 Phase 2: screen-off, location, the wake ---------------- */

test('Phase 2\'s new native files are byte-identical to their rebuild copies (v1.3.0)', () => {
  for (const [a, b] of [
    [JAVA + 'KidsAdminReceiver.java', 'native-reference/KidsAdminReceiver.java'],
    [JAVA + 'KidsMessagingService.java', 'native-reference/KidsMessagingService.java'],
    ['android/app/src/main/res/xml/device_admin.xml', 'native-reference/device_admin.xml']
  ]) {
    assert.equal(read(a), read(b), `${a} and ${b} drifted — native-reference is the rebuild copy`);
  }
});

test('the device admin holds ONE policy, force-lock, and screenOff only ever locks (v1.3.0)', () => {
  const xml = stripXmlComments(read('android/app/src/main/res/xml/device_admin.xml'));
  const policies = [...xml.replace(/<\/?uses-policies>|<\/?device-admin>|<\?xml[^>]*\?>/g, '').matchAll(/<([a-z-]+)\s*\/>/g)].map((m) => m[1]);
  assert.deepEqual(policies, ['force-lock'], 'the device admin asks for a policy beyond force-lock — no wipe, no password rules');
  for (const { f, xml: m } of manifests) {
    assert.match(m, /android:name="\.KidsAdminReceiver"\s+android:permission="android\.permission\.BIND_DEVICE_ADMIN"/,
      `${f}: the admin receiver is not guarded by BIND_DEVICE_ADMIN`);
    assert.match(m, /android:resource="@xml\/device_admin"/, `${f}: the admin receiver lost its policy file`);
    assert.match(m, /android:name="\.KidsMessagingService"\s+android:exported="false"/, `${f}: the messaging service is exported`);
  }
  for (const { f, plug } of plugins) {
    const off = method(plug, 'public void screenOff(PluginCall call)', f);
    assert.ok(off.indexOf('if (!adminActive())') >= 0 && off.indexOf('if (!adminActive())') < off.indexOf('lockNow()'),
      `${f}: screenOff locks without checking the admin first`);
    assert.doesNotMatch(plug, /wipeData|resetPassword|setPasswordQuality|setCameraDisabled/, `${f}: a device-admin power beyond lockNow`);
    for (const sig of ['public void adminRequest(PluginCall call)', 'public void screenOff(PluginCall call)', 'public void locationRead(PluginCall call)']) {
      assert.doesNotMatch(method(plug, sig, f), /stopLockTask/, `${f}: ${sig} unpins — that raises the keyguard`);
    }
    const req = method(plug, 'public void adminRequest(PluginCall call)', f);
    assert.ok(req.indexOf('refuseUnderLockTask(call)') >= 0 && req.indexOf('refuseUnderLockTask(call)') < req.indexOf('startActivity('),
      `${f}: adminRequest opens a window over a pinned screen`);
    assert.match(req, /noteLegitLeave\(\)/, `${f}: adminRequest does not note the legit leave — the TV watchdog would fight it`);
  }
});

test('locationRead settles its call once and leaves no callback behind (v1.3.0)', () => {
  for (const { f, plug } of plugins) {
    const body = method(plug, 'public void locationRead(PluginCall call)', f);
    assert.ok(body.indexOf('if (!hasLocationGrant())') < body.indexOf('getSystemService'), `${f}: the grant is not checked first`);
    assert.match(body, /LOC_FRESH_MS/, `${f}: a cached fix is no longer accepted`);
    assert.match(body, /requestSingleUpdate\(provider, listener, android\.os\.Looper\.getMainLooper\(\)\)/, `${f}: the single update left the main looper`);
    // v1.3.0 review: every enabled provider is asked (network first: an indoor tablet answers in about
    // a second), each with its OWN listener (one listener's second request replaces its first)
    assert.match(body, /if \(netOn\) providers\.add\(NET\);\s*if \(gpsOn\) providers\.add\(GPS\);/, `${f}: a provider that is on is not asked`);
    assert.doesNotMatch(body, /gpsOn \? GPS : NET/, `${f}: GPS alone is asked while GPS is on`);
    assert.match(body, /for \(final String asked : providers\) \{\s*listeners\.add\(new android\.location\.LocationListener\(\)/, `${f}: providers share one listener`);
    // a refusal keeps its code: call.reject(code, code), never the one-argument form
    assert.doesNotMatch(body, /call\.reject\([^,()]*\);/, `${f}: a rejection without its code`);
    // one provider that throws must not refuse the read while another can answer: each request has
    // its own catch, and the read is refused only when none was made (v1.3.0 review)
    assert.match(body, /try \{\s*lm\.requestSingleUpdate\(provider, listener, android\.os\.Looper\.getMainLooper\(\)\);\s*asked\+\+;\s*\} catch \(Throwable t\) \{\s*if \(firstCode == null\) firstCode =/,
      `${f}: a provider's failure is not caught on its own`);
    assert.match(body, /if \(asked > 0\) \{ h\.postDelayed\(timeout\[0\], LOC_TIMEOUT_MS\); return; \}/, `${f}: the read is refused while a provider was asked`);
    assert.match(body, /postDelayed\(timeout\[0\], LOC_TIMEOUT_MS\)/, `${f}: the read has no timeout`);
    // every settle goes through the one flag, and each path that settles removes what is still armed
    assert.ok(count(body, /settled\.compareAndSet\(false, true\)/g) === 3, `${f}: a settle path that skips the once-only flag`);
    assert.match(body, /h\.removeCallbacks\(timeout\[0\]\)/, `${f}: a fix leaves the timeout armed`);
    assert.ok(count(body, /lm\.removeUpdates\(/g) === 3, `${f}: a settle path leaves the listener registered`);
  }
});

test('a PiP close waits for a clip still on its way (bounded from the X), and a return to the foreground voids a close that has not ended the process (both copies)', () => {
  for (const { f, plug } of plugins) {
    // the hold: a volatile flag the JS sets (default off), read by the close and by nothing else
    assert.match(plug, /private static volatile boolean exitHold\b/, `${f}: the clip hold is not a volatile flag`);
    const set = method(plug, 'public void setExitHold(PluginCall call)', f);
    assert.ok(set.includes('exitHold = call.getBoolean("on", false);'), `${f}: setExitHold no longer sets the hold from "on", off by default`);
    assert.match(plug, /EXIT_HOLD_MAX_MS = 30_000L/, `${f}: the hold is no longer bounded at 30 s from the X`);
    const close = method(plug, 'private static void closeDismissedPip(Activity a)', f);
    assert.ok(close.includes('exitHold &&') && close.includes('EXIT_HOLD_MAX_MS'), `${f}: the close does not wait for a clip, bounded`);
    assert.ok(close.indexOf('exitHold &&') < close.indexOf('a.finishAndRemoveTask();'), `${f}: the hold is checked AFTER the finish`);
    assert.ok(close.includes('generation != pipGeneration'), `${f}: the finish does not check the generation its close was scheduled under`);
    assert.ok(close.indexOf('generation != pipGeneration') < close.indexOf('a.finishAndRemoveTask();'),
      `${f}: the generation is checked AFTER the finish — a relaunch in the window would still be finished`);
    assert.match(close, /pipExitHandler\.postDelayed\(\(\) -> System\.exit\(0\), PIP_CLOSE_KILL_MS\)/,
      `${f}: the process exit is no longer a cancellable handler's`);
    // a return to the foreground voids the close: the count moves, and a scheduled exit is cancelled
    const resumed = method(plug, 'static void onPipActivityResumed()', f);
    assert.ok(resumed.includes('pipGeneration++;'), `${f}: a return to the foreground no longer voids the PiP close`);
    assert.ok(resumed.includes('pipExitHandler.removeCallbacksAndMessages(null)'), `${f}: a return to the foreground no longer cancels the scheduled process exit`);
  }
});

test('the wake: only k == wake raises the notification, and nothing in the service can throw out (v1.3.0)', () => {
  const svc = stripComments(read(JAVA + 'KidsMessagingService.java'));
  const recv = method(svc, 'public void onMessageReceived(RemoteMessage message)', 'KidsMessagingService.java');
  assert.match(recv, /if \(data == null \|\| !"wake"\.equals\(data\.get\("k"\)\)\) return;/, 'a message other than the wake is acted on');
  assert.match(recv, /catch \(Throwable ignored\)/, 'onMessageReceived can throw out of the callback');
  assert.match(method(svc, 'public void onNewToken(String token)', 'KidsMessagingService.java'), /catch \(Throwable ignored\)/,
    'onNewToken can throw out of the callback');
  assert.match(svc, /PendingIntent\.FLAG_IMMUTABLE/, 'the wake\'s PendingIntent is mutable');
  assert.match(svc, /setFullScreenIntent\(pi, true\)/, 'the wake lost its full-screen intent');
  assert.doesNotMatch(svc, /startActivity\(/, 'the service opens the app by itself — only the notification may');
  // the wake is a parent's request, not a phone call: CATEGORY_CALL is for calls
  assert.doesNotMatch(svc, /CATEGORY_CALL/, 'the wake is filed as a phone call (CATEGORY_CALL)');
  assert.match(svc, /\.setCategory\(NotificationCompat\.CATEGORY_MESSAGE\)/, 'the wake lost its notification category');
  // Firebase stays optional at build time
  const gradle = read('android/app/build.gradle');
  assert.match(gradle, /com\.google\.firebase:firebase-messaging:/, 'the messaging library is gone');
  assert.doesNotMatch(gradle.replace(/try \{[\s\S]*?\} catch\(Exception e\) \{[\s\S]*?\}/, ''), /apply plugin: 'com\.google\.gms\.google-services'/,
    'the google-services plugin is applied unconditionally — a build without google-services.json would fail');
});

test("a call's wake rings ONLY when a parent's device sent it: a child's call wake rings nothing (v1.3.2, B2)", () => {
  const svc = stripComments(read(JAVA + 'KidsMessagingService.java'));
  const recv = method(svc, 'public void onMessageReceived(RemoteMessage message)', 'KidsMessagingService.java');
  assert.match(recv, /if \("call"\.equals\(data\.get\("c"\)\)\) \{\s*if \("parent"\.equals\(data\.get\("p"\)\)\) CallRingService\.start\(this, true\);\s*return;\s*\}/,
    "a call wake without the parent's label can ring, or the call branch falls through to the plain wake");
  assert.doesNotMatch(recv, /CallRingService\.start\(this, "parent"/, "the label is passed as the ring's parent flag: a child's call would ring under no lock");
  assert.doesNotMatch(recv, /CallRingService\.start\(this, false\)/, "a child's call is started");
});

test('USE_FULL_SCREEN_INTENT is declared exactly once, and the service calls setFullScreenIntent only with it (v1.3.0)', () => {
  const svc = stripComments(read(JAVA + 'KidsMessagingService.java'));
  const calls = count(svc, /setFullScreenIntent\(/g);
  for (const { f, xml } of manifests) {
    const declared = count(xml, /<uses-permission\b[^>]*android:name="android\.permission\.USE_FULL_SCREEN_INTENT"/g);
    assert.equal(declared, 1, `${f}: USE_FULL_SCREEN_INTENT is declared ${declared} times, not once`);
    // the service's full-screen call and the grant travel together: one without the other is a
    // dead permission or a wake that silently degrades on Android 14+
    assert.equal(calls, declared, `${f}: setFullScreenIntent is called ${calls} times against ${declared} declaration(s) of its permission`);
  }
});

test('the native read is bounded at the JS LOC_NATIVE_TIMEOUT_MS, well under the engine\'s 10 s answer (v1.3.0 review)', async () => {
  const { LOC_NATIVE_TIMEOUT_MS } = await import('../www/js/locationlogic.js');
  for (const { f, plug } of plugins) {
    const m = plug.match(/private static final long LOC_TIMEOUT_MS = ([\d_]+)L;/);
    assert.ok(m, `${f}: LOC_TIMEOUT_MS not found`);
    assert.equal(Number(m[1].replace(/_/g, '')), LOC_NATIVE_TIMEOUT_MS, `${f}: the native wait is not the JS bound`);
  }
});

/* ---------------- the permanent service (v1.3.0, docs/REMOTE_CONTROL.md §8.2) ---------------- */

test('the permanent service is declared ONCE: specialUse, not exported, its subtype named, its permission declared, and no boot receiver', () => {
  for (const { f, xml } of manifests) {
    const decl = xml.match(/<service\b[^>]*android:name="\.RemoteControlService"[\s\S]*?<\/service>/g) || [];
    assert.equal(decl.length, 1, `${f}: the RemoteControlService declaration is missing or doubled`);
    assert.match(decl[0], /android:foregroundServiceType="specialUse"/,
      `${f}: the service must declare specialUse — Android 14 refuses a foreground start without a type`);
    assert.match(decl[0], /android:exported="false"/, `${f}: the service must not be exported`);
    assert.match(decl[0], /<property\s+android:name="android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"\s+android:value="[^"]+"\s*\/>/,
      `${f}: the specialUse subtype is missing — Android 14 refuses the service`);
    assert.match(xml, /<uses-permission android:name="android\.permission\.FOREGROUND_SERVICE_SPECIAL_USE" \/>/,
      `${f}: the specialUse permission is missing`);
    assert.doesNotMatch(xml, /BOOT_COMPLETED/,
      `${f}: a boot receiver — the silent verbs wait for the app after a reboot, by design`);
  }
});

test('the wake notification alerts once per wake: a re-post while it is up is silent, so a second press does not sound again (F5)', () => {
  const src = stripComments(read(JAVA + 'RemoteControlService.java'));
  assert.match(method(src, 'static void postWake(', 'RemoteControlService.java'), /\.setOnlyAlertOnce\(true\)/,
    'every wake re-posts the same notification with its alert on: a second press would sound again');
});

test('RemoteControlService: a foreground start names its type on API 34+, it is never sticky, a swipe and a destroy both take it down, and its notification opens nothing', () => {
  const src = stripComments(read(JAVA + 'RemoteControlService.java'));
  assert.doesNotMatch(src, /\bSTART_STICKY\b/, 'the service is never sticky: a dead one is not brought back without the screen');
  assert.match(method(src, 'public int onStartCommand(', 'RemoteControlService.java'), /return START_NOT_STICKY;/);
  assert.match(method(src, 'private void startForegroundCompat(', 'RemoteControlService.java'),
    /SDK_INT >= 34[\s\S]*?FOREGROUND_SERVICE_TYPE_SPECIAL_USE/, 'API 34+ must name the specialUse type');
  for (const sig of ['public void onTaskRemoved(', 'public void onDestroy(']) {
    const body = method(src, sig, 'RemoteControlService.java');
    assert.match(body, /removeCallbacks\(beat\)/, `${sig}: the heartbeat must stop`);
    assert.match(body, /stopForegroundCompat\(\)/, `${sig}: the notification must come down`);
  }
  assert.match(method(src, 'public void onTaskRemoved(', 'RemoteControlService.java'), /stopSelf\(\)/,
    'a swipe from recents ends the service — the zombie rule (v1.0.97)');
  const notif = method(src, 'private Notification buildNotification(', 'RemoteControlService.java');
  assert.doesNotMatch(notif, /setContentIntent|setContentAction|setDeleteIntent|setFullScreenIntent|setSound|setVibrate/,
    'the ongoing notification opens nothing and makes no sound: a tap must not open the app (the containment rule)');
  assert.match(notif, /setContentTitle\("שליטה מרחוק פעילה"\)/, 'the title is the whole notification');
  assert.doesNotMatch(notif, /setContentText\(/, 'no status line (decided 26.12)');
  const chan = method(src, 'private void ensureChannel(', 'RemoteControlService.java');
  assert.match(chan, /IMPORTANCE_LOW/, 'a silent channel');
  assert.match(chan, /setSound\(null, null\)/, 'no sound');
  assert.match(chan, /enableVibration\(false\)/, 'no vibration');
  assert.match(src, /BEAT_MS = 25_000L/, 'the heartbeat period is pinned, inside the 50 s online window');
});

test('the wake is ONE notification: the same channel and id as KidsMessagingService, and its only intent opens MainActivity', () => {
  const svc = stripComments(read(JAVA + 'RemoteControlService.java'));
  const fcm = stripComments(read(JAVA + 'KidsMessagingService.java'));
  assert.match(svc, /WAKE_CHANNEL_ID = "kp_wake"/);
  assert.match(fcm, /CHANNEL = "kp_wake"/, 'the FCM wake and this one share ONE channel');
  assert.match(svc, /WAKE_NOTIFICATION_ID = 7301/);
  assert.match(fcm, /NOTIFY_ID = 7301/, 'and ONE id: one wake replaces the other');
  const wake = method(svc, 'static void postWake(', 'RemoteControlService.java');
  assert.match(wake, /new Intent\(ctx, MainActivity\.class\)/, 'the wake opens MainActivity');
  assert.doesNotMatch(wake, /new Intent\((?!ctx, MainActivity\.class\))/, 'and no other intent');
  assert.match(wake, /setFullScreenIntent\(pi, true\)/);
  assert.match(wake, /FLAG_IMMUTABLE/, 'an immutable PendingIntent');
});

test('MainActivity stops the permanent service on destroy, UNCONDITIONALLY (the engine dies with its WebView), and before super.onDestroy()', () => {
  for (const { f, main } of activities) {
    const body = method(main, 'public void onDestroy(', f);
    const at = body.search(/try\s*\{\s*stopService\(new Intent\(this, RemoteControlService\.class\)\);\s*\}\s*catch\s*\(Throwable \w+\)\s*\{\s*\}/);
    assert.ok(at >= 0, `${f}: the service stop is gone, or is no longer a bare try of its own`);
    assert.equal(depthAt(body, at), 1, `${f}: the stop sits inside a branch — behind a condition it would survive the destroy that needs it`);
    assert.ok(ownStatement(body, at), `${f}: something stands in front of the stop`);
    assert.ok(at < body.indexOf('super.onDestroy()'), `${f}: the stop must run before super.onDestroy()`);
  }
});

test('KidsNativePlugin: the service starts as a FOREGROUND start that answers whether it held, stops from anywhere, and the beat reaches JS through the one instance', () => {
  for (const { f, plug } of plugins) {
    const start = method(plug, 'public void startRemoteService(', f);
    assert.match(start, /SDK_INT >= 26\)\s*a\.startForegroundService\(i\);/, `${f}: the start must be a foreground start on API 26+`);
    assert.match(start, /catch \(Throwable \w+\)/, `${f}: a refused start is caught — it must never crash the app`);
    assert.match(start, /o\.put\("started", started\);/, `${f}: the answer must say whether the start held`);
    assert.match(method(plug, 'public void stopRemoteService(', f), /stopService\(new Intent\(c, RemoteControlService\.class\)\)/,
      `${f}: the stop is not reachable`);
    // v1.3.2: a call's kind rings (call-ring.test.mjs pins that branch); every other kind is the plain wake, as before
    assert.match(method(plug, 'public void remoteWake(', f), /else RemoteControlService\.postWake\(c\);/, `${f}: the wake does not post`);
    const beat = method(plug, 'static void emitRemoteBeat(', f);
    assert.match(beat, /KidsNativePlugin p = instance;/, `${f}: the beat must reach the one instance`);
    assert.match(beat, /p\.notifyListeners\("remoteBeat", new JSObject\(\)\)/, `${f}: the beat is one plain event, with no retained backlog`);
  }
});

test('KidsWebPlugin: the viewer leaves the screen as a BLANK page (no pauseTimers, fullscreen left first, the address kept, the same page reopened, the history cleared)', () => {
  const src = stripComments(read(JAVA + 'KidsWebPlugin.java'));
  assert.doesNotMatch(src, /\b(?:pauseTimers|resumeTimers)\b/,
    'WebView.pauseTimers() is process-wide: it would freeze the engine the permanent service keeps alive');
  const back = method(src, 'private void blankForBackground(', 'KidsWebPlugin.java');
  inOrder('KidsWebPlugin.java', back, [
    ['the fullscreen is left first', 'exitFullscreen();', 1],
    ['the address is kept', 'pausedUrl = (url', 2],
    ['the view is paused', 'web.onPause();', 2],
    ['the page goes blank', 'web.loadUrl("about:blank");', 2]
  ], 'the blank page replaces the timer pause');
  assert.match(method(src, 'static void onActivityPause(', 'KidsWebPlugin.java'), /instance\.blankForBackground\(\);/,
    'the pause blanks the viewer');
  assert.match(method(src, 'static void onActivityResume(', 'KidsWebPlugin.java'), /instance\.web\.onResume\(\);\s*instance\.reopenAfterBlank\(\);/,
    'the resume reopens the same page, after the view is back');
  assert.match(method(src, 'private void reopenAfterBlank(', 'KidsWebPlugin.java'), /if \(!parentMode && !allowed\(Uri\.parse\(url\)\)\) return;/,
    'a site the parent has since taken away stays away: only parent mode reopens unrestricted');
  assert.match(src, /if \(restoreAfterBlank && url != null && !url\.startsWith\("about:"\)\) \{\s*restoreAfterBlank = false;\s*view\.clearHistory\(\);/,
    'the reopened page is the history\'s only entry: the blank page is not one Back press away');
  const forced = method(src, 'private void forceClose(', 'KidsWebPlugin.java');
  for (const reset of ['blanked = false;', 'pausedUrl = "";', 'restoreAfterBlank = false;']) {
    assert.ok(forced.includes(reset), `forceClose must reset the blank-page state: ${reset}`);
  }
});
