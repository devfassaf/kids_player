// platform.js — the v1.0.93 halves of the links list's copy and share that node can run.
//
// The two field bugs behind "📨 שליחה כטקסט does nothing" were both in this seam: the
// export's file path arrived PERCENT-ENCODED (a Hebrew profile name in the file name), so
// the native share could not find the file; and the native share "succeeded" over a pinned
// screen where Android refuses every new window. The native halves are device-only; what
// the JS side decides about their answers is pinned here.
//
// platform.js reads `window.Capacitor.Plugins` on EVERY call (plugin()), so a stub installed
// after import is seen — each test installs exactly the plugins it means to exist.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const plat = await import('../www/js/platform.js');

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
function withNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}
function withPlugins(plugins) {
  globalThis.window = { Capacitor: { Plugins: plugins } };
}
afterEach(() => {
  delete globalThis.window;
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
  else delete globalThis.navigator;
  delete globalThis.document;
});

test('fileUriToPath decodes the percent-encoded Hebrew file name Filesystem hands back (v1.0.93)', () => {
  // Uri.fromFile(file).toString() encodes every non-ASCII character; `new File()` on the
  // encoded string never exists. This is the whole reason the export's share sheet never opened.
  const enc = 'file:///storage/emulated/0/Android/data/com.assaf.kidsplayer/files/exports/kids-player-links-%D7%A0%D7%95%D7%A2%D7%9D-2026-10-05.txt';
  assert.equal(plat.fileUriToPath(enc),
    '/storage/emulated/0/Android/data/com.assaf.kidsplayer/files/exports/kids-player-links-נועם-2026-10-05.txt');
  assert.equal(plat.fileUriToPath('file:///a/b/plain.txt'), '/a/b/plain.txt');
  assert.equal(plat.fileUriToPath('/already/a/path.txt'), '/already/a/path.txt');
  // a malformed escape keeps the raw string rather than throwing
  assert.equal(plat.fileUriToPath('file:///a/%E0%A4%A.txt'), '/a/%E0%A4%A.txt');
  assert.equal(plat.fileUriToPath(''), null);
  assert.equal(plat.fileUriToPath(null), null);
});

test('copyText prefers the NATIVE clipboard, and passes the text through untouched (v1.0.93)', async () => {
  const calls = [];
  withPlugins({ KidsNative: { copyText: async (o) => { calls.push(o); } } });
  withNavigator({ clipboard: { writeText: async () => { throw new Error('must not be reached'); } } });
  assert.equal(await plat.copyText('א\nb', 'רשימה'), 'native');
  assert.deepEqual(calls, [{ text: 'א\nb', label: 'רשימה' }]);
});

test('copyText falls through native → browser clipboard → nothing, and never throws (v1.0.93)', async () => {
  // native refused (an APK built before the method, or a clip too large for the system)
  withPlugins({ KidsNative: { copyText: async () => { throw new Error('copy-failed'); } } });
  let written = null;
  withNavigator({ clipboard: { writeText: async (t) => { written = t; } } });
  assert.equal(await plat.copyText('list'), 'web');
  assert.equal(written, 'list');
  // the browser API refuses too, and there is no document for the legacy path
  withNavigator({ clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } });
  assert.equal(await plat.copyText('list'), 'none');
  // no plugin at all, no clipboard API
  delete globalThis.window;
  withNavigator({});
  assert.equal(await plat.copyText('list'), 'none');
  // nothing to copy is not a success
  assert.equal(await plat.copyText(''), 'none');
  assert.equal(await plat.copyText(null), 'none');
});

test('copyText uses the legacy execCommand path when the async API is missing (v1.0.93)', async () => {
  withNavigator({});
  let removed = false;
  let selected = false;
  const ta = { setAttribute() {}, style: {}, select() { selected = true; }, remove() { removed = true; } };
  globalThis.document = {
    body: { appendChild() {} },
    createElement: () => ta,
    execCommand: (cmd) => cmd === 'copy'
  };
  assert.equal(await plat.copyText('list'), 'legacy');
  assert.equal(ta.value, 'list');
  assert.ok(selected, 'the textarea must be selected before the copy');
  assert.ok(removed, 'the helper textarea must not be left in the page');
  globalThis.document.execCommand = () => false;
  assert.equal(await plat.copyText('list'), 'none', 'a refused execCommand is not a copy');
});

test('a share refused under the KIOSK LOCK is told apart from any other failure (v1.0.93)', async () => {
  // Capacitor rejects with { message, code } — the native side answers code LOCKED
  const locked = Object.assign(new Error('locked'), { code: 'LOCKED' });
  withPlugins({ KidsNative: { shareFile: async () => { throw locked; } } });
  assert.equal(await plat.shareFile('/x.txt'), 'locked');
  withPlugins({ KidsNative: { shareFile: async () => { throw new Error('share-file-failed: boom'); } } });
  assert.equal(await plat.shareFile('/x.txt'), 'none');
  withPlugins({ KidsNative: { shareFile: async () => {} } });
  assert.equal(await plat.shareFile('/x.txt'), 'native');
  assert.equal(await plat.shareFile(''), 'none');
});

test('shareText under the kiosk lock COPIES instead of announcing a window that never opens (v1.0.93)', async () => {
  const copied = [];
  withPlugins({
    KidsNative: {
      shareText: async () => { throw Object.assign(new Error('locked'), { code: 'LOCKED' }); },
      copyText: async (o) => { copied.push(o.text); }
    }
  });
  withNavigator({ share: async () => { throw new Error('must not be reached'); } });
  assert.equal(await plat.shareText('הודעה', 'נושא'), 'clipboard');
  assert.deepEqual(copied, ['הודעה']);
  // and when even the copy fails, it says so
  withPlugins({
    KidsNative: {
      shareText: async () => { throw Object.assign(new Error('locked'), { code: 'LOCKED' }); },
      copyText: async () => { throw new Error('no'); }
    }
  });
  withNavigator({});
  assert.equal(await plat.shareText('הודעה'), 'none');
  // an ordinary success is untouched
  withPlugins({ KidsNative: { shareText: async () => {} } });
  assert.equal(await plat.shareText('הודעה'), 'native');
});

/* ---------------- the overt peek's permission read (v1.3.0) ---------------- */
// mediaPermissions READS the camera and microphone grants and asks for neither: the peek asks
// through the WebView, where the parent sees the system's dialog on the tablet, and reads the
// outcome here. A refusal is the safe direction, so every doubt answers false for BOTH grants.

test('mediaPermissions answers the two grants and refuses on every doubt, with its own ok (v1.3.0; S2)', async () => {
  const none = { camera: false, microphone: false };
  const nobridge = { ...none, ok: false, error: 'nobridge' };
  const failed = { ...none, ok: false, error: 'failed' };
  withPlugins({});
  assert.deepEqual(await plat.mediaPermissions(), nobridge, 'no bridge');
  withPlugins({ KidsNative: {} });
  assert.deepEqual(await plat.mediaPermissions(), nobridge, 'a build without the method');
  withPlugins({ KidsNative: { mediaPermissions: async () => { throw new Error('bridge gone'); } } });
  assert.deepEqual(await plat.mediaPermissions(), failed, 'an async throw');
  withPlugins({ KidsNative: { mediaPermissions: () => { throw new Error('sync'); } } });
  assert.deepEqual(await plat.mediaPermissions(), failed, 'a synchronous throw');
  for (const junk of [null, 'yes', 1, [], { camera: 'true', microphone: 1 }, { camera: true }]) {
    withPlugins({ KidsNative: { mediaPermissions: async () => junk } });
    assert.deepEqual(await plat.mediaPermissions(), failed, `junk ${JSON.stringify(junk)}`);
  }
  // the two grants are read SEPARATELY: a camera without a microphone is not the peek's grant
  withPlugins({ KidsNative: { mediaPermissions: async () => ({ camera: true, microphone: false }) } });
  assert.deepEqual(await plat.mediaPermissions(), { camera: true, microphone: false, ok: true });
  withPlugins({ KidsNative: { mediaPermissions: async () => ({ camera: true, microphone: true }) } });
  assert.deepEqual(await plat.mediaPermissions(), { camera: true, microphone: true, ok: true });
  withPlugins({ KidsNative: { mediaPermissions: async () => ({ camera: false, microphone: false }) } });
  assert.deepEqual(await plat.mediaPermissions(), { ...none, ok: true }, 'a read that ran and found no grant is an answer, not a failure');
});

test('mediaPermissions crosses the bridge with NO argument — it can only read (v1.3.0)', async () => {
  let args = null;
  withPlugins({ KidsNative: { mediaPermissions: async (...a) => { args = a; return { camera: false, microphone: false }; } } });
  await plat.mediaPermissions();
  assert.deepEqual(args, [], 'an argument across the bridge is a request in disguise');
});

/* ---------------- remote control: device levers (v1.2.0) ---------------- */
// The six wrappers over KidsNativePlugin's v1.2.0 block. A remote command lands on a
// child's tablet with no adult in front of it, so every one of them is pinned on the same
// four things: the SANITIZED argument that crosses the bridge, a missing bridge answering
// the status quo, a throwing bridge answering the status quo, and junk input.
//
// `kids(spy)` builds a KidsNative stub whose methods record their argument — the tests
// assert on WHAT CROSSED THE BRIDGE, because Capacitor's getInt() answers its default for
// anything that is not a whole number and the native side would silently do something else.
const boom = () => { throw new Error('bridge down'); };          // a SYNCHRONOUS throw
const reject = async () => { throw new Error('bridge rejected'); }; // a rejected promise
/** Everything that is not a number: each of these coerces to 0 or NaN under Number(). */
const NOT_A_NUMBER = [null, undefined, '', '   ', 'abc', NaN, Infinity, -Infinity, true, false, {}, [], [7]];

test('deviceStatus hands back the native status object, and null for everything else (v1.2.0)', async () => {
  const status = {
    volume: 40, volumeMax: 60, volumeKeysLocked: true, volumeFixed: false, brightness: -1,
    battery: 81, charging: true, model: 'SM-T290', manufacturer: 'samsung', sdk: 30
  };
  let calls = 0;
  withPlugins({ KidsNative: { getDeviceStatus: async () => { calls += 1; return status; } } });
  assert.deepEqual(await plat.deviceStatus(), status);
  assert.equal(calls, 1);
  // an answer that is not an object is not a status — never hand the caller a string to index
  for (const junk of [null, undefined, 'ok', 7, true, [status]]) {
    withPlugins({ KidsNative: { getDeviceStatus: async () => junk } });
    assert.equal(await plat.deviceStatus(), null, `a ${JSON.stringify(junk)} answer read as a status`);
  }
  // a bridge that throws or rejects, an APK built before the method, and no bridge at all
  for (const bad of [boom, reject]) {
    withPlugins({ KidsNative: { getDeviceStatus: bad } });
    assert.equal(await plat.deviceStatus(), null);
  }
  withPlugins({ KidsNative: {} });
  assert.equal(await plat.deviceStatus(), null);
  withPlugins({});
  assert.equal(await plat.deviceStatus(), null);
  delete globalThis.window;
  assert.equal(await plat.deviceStatus(), null);
});

test('setDeviceVolume sends a whole 0..100 percent and answers the volume the device reports (v1.2.0)', async () => {
  const sent = [];
  withPlugins({ KidsNative: { setVolume: async (o) => { sent.push(o); return { volume: 47 }; } } });
  // the device's answer is what comes back — under a ceiling it differs from what was asked
  assert.equal(await plat.setDeviceVolume(80), 47);
  assert.equal(await plat.setDeviceVolume(42.6), 47);   // rounded: getInt() refuses a fraction
  assert.equal(await plat.setDeviceVolume('55'), 47);   // a numeric string is a number
  assert.equal(await plat.setDeviceVolume(140), 47);    // clamped, not refused
  assert.equal(await plat.setDeviceVolume(-5), 47);
  assert.equal(await plat.setDeviceVolume(0), 47);      // a real zero IS a request for silence
  assert.deepEqual(sent, [
    { percent: 80, force: false }, { percent: 43, force: false }, { percent: 55, force: false },
    { percent: 100, force: false }, { percent: 0, force: false }, { percent: 0, force: false }
  ]);
  // zero is a legitimate answer from the device too — it must not be read as "no answer"
  withPlugins({ KidsNative: { setVolume: async () => ({ volume: 0 }) } });
  assert.equal(await plat.setDeviceVolume(0), 0);
});

test('setDeviceVolume forces only on a literal true — the ceiling override is never an accident (v1.2.0)', async () => {
  const sent = [];
  withPlugins({ KidsNative: { setVolume: async (o) => { sent.push(o.force); return { volume: 100 }; } } });
  await plat.setDeviceVolume(100, { force: true });
  for (const notTrue of [{ force: 1 }, { force: 'true' }, { force: {} }, {}, undefined, null, 'force', 1]) {
    // null and non-objects must not REJECT either (a destructured parameter would)
    assert.equal(await plat.setDeviceVolume(100, notTrue), 100);
  }
  assert.deepEqual(sent, [true, false, false, false, false, false, false, false, false]);
});

test('setDeviceVolume changes NOTHING for junk, and never throws (v1.2.0)', async () => {
  let calls = 0;
  withPlugins({ KidsNative: { setVolume: async () => { calls += 1; return { volume: 0 }; } } });
  for (const junk of NOT_A_NUMBER) {
    // Number(null) === 0: read naively, a missing percent would MUTE the child's tablet
    assert.equal(await plat.setDeviceVolume(junk), null, `${String(junk)} was read as a volume`);
  }
  assert.equal(calls, 0, 'a junk percent reached the bridge');
  // the bridge fails, or answers something that is not a volume
  for (const bad of [boom, reject, async () => null, async () => ({}), async () => ({ volume: '40' }),
    async () => ({ volume: NaN })]) {
    withPlugins({ KidsNative: { setVolume: bad } });
    assert.equal(await plat.setDeviceVolume(50), null);
  }
  withPlugins({ KidsNative: {} });
  assert.equal(await plat.setDeviceVolume(50), null);
  delete globalThis.window;
  assert.equal(await plat.setDeviceVolume(50), null);
});

test('setVolumePolicy: junk and missing fields mean NO policy — never a mute, never a lock (v1.2.0)', async () => {
  const sent = [];
  const echo = async (o) => { sent.push(o); return { volume: 30, volumeMax: o.max, volumeKeysLocked: o.lockKeys }; };
  withPlugins({ KidsNative: { setVolumePolicy: echo } });
  // a real policy crosses whole and comes back as the device holds it
  assert.deepEqual(await plat.setVolumePolicy({ max: 40.4, lockKeys: true }),
    { volume: 30, volumeMax: 40, volumeKeysLocked: true });
  assert.deepEqual(sent.pop(), { max: 40, lockKeys: true });
  // 0 is a real ceiling (the parent's "mute"), and a finite overshoot is clamped
  await plat.setVolumePolicy({ max: 0 });
  assert.deepEqual(sent.pop(), { max: 0, lockKeys: false });
  await plat.setVolumePolicy({ max: 250 });
  assert.deepEqual(sent.pop(), { max: 100, lockKeys: false });
  await plat.setVolumePolicy({ max: '60', lockKeys: false });
  assert.deepEqual(sent.pop(), { max: 60, lockKeys: false });
  // the buttons can be locked with no ceiling at all
  await plat.setVolumePolicy({ lockKeys: true });
  assert.deepEqual(sent.pop(), { max: 100, lockKeys: true });
  // every junk ceiling is NO ceiling (100) — a corrupted call must not silence a tablet
  for (const junk of NOT_A_NUMBER) {
    await plat.setVolumePolicy({ max: junk });
    assert.deepEqual(sent.pop(), { max: 100, lockKeys: false }, `a ${String(junk)} ceiling limited the tablet`);
  }
  // only a literal true locks the buttons
  for (const notTrue of [1, 'true', 'yes', {}, [], null, undefined]) {
    await plat.setVolumePolicy({ max: 50, lockKeys: notTrue });
    assert.deepEqual(sent.pop(), { max: 50, lockKeys: false }, `lockKeys ${String(notTrue)} locked the buttons`);
  }
  // null and a non-object are "no policy" — and none of them rejects
  for (const nothing of [null, 'policy', 7, []]) {
    await plat.setVolumePolicy(nothing);
    assert.deepEqual(sent.pop(), { max: 100, lockKeys: false }, `${JSON.stringify(nothing)} was read as a policy`);
  }
  // …and so is no argument at all (the parameter's own default must be "no policy" too)
  await plat.setVolumePolicy();
  assert.deepEqual(sent.pop(), { max: 100, lockKeys: false }, 'a bare call set a policy');
});

test('setVolumePolicy answers null when the device did not take it, and never throws (v1.2.0)', async () => {
  for (const bad of [boom, reject, async () => null, async () => 'ok']) {
    withPlugins({ KidsNative: { setVolumePolicy: bad } });
    assert.equal(await plat.setVolumePolicy({ max: 40 }), null);
  }
  // a partial answer is not padded with invented numbers: unknown stays unknown, and the
  // lock is true only when the device says exactly that
  withPlugins({ KidsNative: { setVolumePolicy: async () => ({ volumeMax: '40', volumeKeysLocked: 1 }) } });
  assert.deepEqual(await plat.setVolumePolicy({ max: 40, lockKeys: true }),
    { volume: null, volumeMax: null, volumeKeysLocked: false });
  withPlugins({ KidsNative: {} });
  assert.equal(await plat.setVolumePolicy({ max: 40 }), null);
  delete globalThis.window;
  assert.equal(await plat.setVolumePolicy({ max: 40 }), null);
});

test('setScreenBrightness dims to a whole 1..100, and everything else hands the screen back (v1.2.0)', async () => {
  const sent = [];
  withPlugins({ KidsNative: { setBrightness: async (o) => { sent.push(o); return { brightness: o.percent }; } } });
  assert.equal(await plat.setScreenBrightness(35.4), true);
  assert.equal(await plat.setScreenBrightness(1), true);
  assert.equal(await plat.setScreenBrightness(0.6), true);   // rounds UP into the range
  assert.equal(await plat.setScreenBrightness(250), true);   // clamped to full
  assert.equal(await plat.setScreenBrightness('20'), true);
  assert.deepEqual(sent.splice(0), [{ percent: 35 }, { percent: 1 }, { percent: 1 }, { percent: 100 }, { percent: 20 }]);
  // -1 is the documented "follow the system"; 0 and every negative mean the same — "dim to
  // zero" must never be a black screen in a child's hands
  for (const off of [-1, 0, 0.4, -20, '-1', '0']) {
    assert.equal(await plat.setScreenBrightness(off), true);
    assert.deepEqual(sent.pop(), { percent: -1 }, `${String(off)} did not hand the screen back`);
  }
  // …and so does junk: the one unsafe reading of a bad value is a screen left dark
  for (const junk of NOT_A_NUMBER) {
    assert.equal(await plat.setScreenBrightness(junk), true);
    assert.deepEqual(sent.pop(), { percent: -1 }, `${String(junk)} was read as a brightness`);
  }
});

test('setScreenBrightness says true only when the device applied what was asked (v1.2.0)', async () => {
  // the device echoes what it applied; a different value, or none, is not "applied"
  for (const bad of [boom, reject, async () => null, async () => ({}), async () => ({ brightness: 50 }),
    async () => ({ brightness: '35' })]) {
    withPlugins({ KidsNative: { setBrightness: bad } });
    assert.equal(await plat.setScreenBrightness(35), false);
  }
  withPlugins({ KidsNative: {} });
  assert.equal(await plat.setScreenBrightness(35), false);
  delete globalThis.window;
  assert.equal(await plat.setScreenBrightness(35), false);
});

test('speakText is true ONLY when the engine accepted the message (v1.2.0)', async () => {
  const sent = [];
  withPlugins({ KidsNative: { speak: async (o) => { sent.push(o); return { ok: true }; } } });
  assert.equal(await plat.speakText('  בואי לאכול  '), true);
  assert.deepEqual(sent.splice(0), [{ text: 'בואי לאכול' }]);
  // "said" on the parent's phone must never mean "probably said": every native refusal —
  // and every answer that merely LOOKS truthy — is false
  for (const answer of [{ ok: false, reason: 'no-voice' }, { ok: false, reason: 'no-engine' }, { ok: 'true' },
    { ok: 1 }, {}, null, undefined, 'ok']) {
    withPlugins({ KidsNative: { speak: async () => answer } });
    assert.equal(await plat.speakText('שלום'), false, `${JSON.stringify(answer)} read as spoken`);
  }
  for (const bad of [boom, reject]) {
    withPlugins({ KidsNative: { speak: bad } });
    assert.equal(await plat.speakText('שלום'), false);
  }
  withPlugins({ KidsNative: {} });
  assert.equal(await plat.speakText('שלום'), false);
  delete globalThis.window;
  assert.equal(await plat.speakText('שלום'), false);
});

test('speakText sends nothing for an empty message, and caps a long one without splitting a character (v1.2.0)', async () => {
  const sent = [];
  withPlugins({ KidsNative: { speak: async (o) => { sent.push(o.text); return { ok: true }; } } });
  for (const empty of ['', '   ', '\n\t', null, undefined, 42, {}, ['שלום']]) {
    assert.equal(await plat.speakText(empty), false, `${JSON.stringify(empty)} was spoken`);
  }
  assert.deepEqual(sent, [], 'an empty message reached the bridge');
  // the cap (500, the native SPEAK_MAX_CHARS). A message exactly AT it is whole…
  await plat.speakText('ב'.repeat(500));
  assert.equal(sent.pop().length, 500, 'a message exactly at the cap was cut');
  // …and a megabyte must not cross the bridge
  await plat.speakText('א'.repeat(1200));
  assert.equal(sent.pop(), 'א'.repeat(500), 'a long message was not cut to the cap');
  // a surrogate pair straddling the cut is dropped WHOLE — half of one is read out as a
  // replacement character (and is not valid text to hand an engine at all)
  await plat.speakText('ג'.repeat(499) + '😀' + 'ד'.repeat(50));
  const cut = sent.pop();
  assert.doesNotMatch(cut, /[\ud800-\udbff]$/, 'the cut left half a surrogate pair');
  assert.equal(cut, 'ג'.repeat(499), 'the cut dropped more than the one straddling pair');
  // …while a pair that ENDS exactly at the cap is whole and stays
  await plat.speakText('ה'.repeat(498) + '😀' + 'ו'.repeat(50));
  assert.equal(sent.pop(), 'ה'.repeat(498) + '😀');
});

test('stopSpeaking reaches the engine and never throws, with or without a bridge (v1.2.0)', async () => {
  let stops = 0;
  withPlugins({ KidsNative: { stopSpeaking: async () => { stops += 1; } } });
  assert.equal(await plat.stopSpeaking(), undefined);
  assert.equal(stops, 1);
  for (const bad of [boom, reject]) {
    withPlugins({ KidsNative: { stopSpeaking: bad } });
    assert.equal(await plat.stopSpeaking(), undefined);
  }
  withPlugins({ KidsNative: {} });
  assert.equal(await plat.stopSpeaking(), undefined);
  delete globalThis.window;
  assert.equal(await plat.stopSpeaking(), undefined);
});

test('the device levers resolve the bridge on EVERY call — a plugin that appears later is seen (v1.2.0)', async () => {
  // platform.js is imported once, long before Capacitor finishes registering plugins; a
  // wrapper that cached "no bridge" at import would be dead for the whole session.
  delete globalThis.window;
  assert.equal(await plat.deviceStatus(), null);
  assert.equal(await plat.setScreenBrightness(40), false);
  withPlugins({
    KidsNative: {
      getDeviceStatus: async () => ({ volume: 10 }),
      setBrightness: async (o) => ({ brightness: o.percent })
    }
  });
  assert.deepEqual(await plat.deviceStatus(), { volume: 10 });
  assert.equal(await plat.setScreenBrightness(40), true);
});

/* ---------------- Phase 2: screen-off, location, the wake (v1.3.0) ---------------- */
// Eight wrappers over KidsNativePlugin's Phase 2 block. Each is pinned on the same things as
// the levers above: a missing bridge, an older APK without the method, a throwing bridge (sync
// and async) and junk all answer the status quo; a genuine answer comes through.
const NO_BRIDGE = [
  () => withPlugins({}),
  () => withPlugins({ KidsNative: {} }),
  () => { delete globalThis.window; }
];
async function statusQuo(name, fallback) {
  for (const setup of NO_BRIDGE) {
    setup();
    assert.deepEqual(await plat[name](), fallback, `${name}: no bridge`);
  }
  for (const fn of [boom, reject]) {
    withPlugins({ KidsNative: { [name]: fn } });
    assert.deepEqual(await plat[name](), fallback, `${name}: a throwing bridge`);
  }
}

// The reads that carry their own ok (S2): a call that never ran is ok:false with the reason; a call that ran is ok:true.
async function statusQuoOk(name, fallback) {
  for (const setup of NO_BRIDGE) {
    setup();
    assert.deepEqual(await plat[name](), { ...fallback, ok: false, error: 'nobridge' }, `${name}: no bridge`);
  }
  for (const fn of [boom, reject]) {
    withPlugins({ KidsNative: { [name]: fn } });
    assert.deepEqual(await plat[name](), { ...fallback, ok: false, error: 'failed' }, `${name}: a throwing bridge`);
  }
}

test('adminStatus answers active only for a literal true, and says whether it could read (v1.3.0; S2)', async () => {
  await statusQuoOk('adminStatus', { active: false });
  for (const junk of [null, 'yes', 1, [], { active: 'true' }, { active: 1 }]) {
    withPlugins({ KidsNative: { adminStatus: async () => junk } });
    assert.deepEqual(await plat.adminStatus(), { active: false, ok: false, error: 'failed' }, `junk ${JSON.stringify(junk)}`);
  }
  withPlugins({ KidsNative: { adminStatus: async () => ({ active: true }) } });
  assert.deepEqual(await plat.adminStatus(), { active: true, ok: true });
  withPlugins({ KidsNative: { adminStatus: async () => ({ active: false }) } });
  assert.deepEqual(await plat.adminStatus(), { active: false, ok: true }, 'a read that ran and found the admin off is an answer');
});

test('adminRequest says started only when the system screen was opened (v1.3.0)', async () => {
  await statusQuo('adminRequest', { started: false });
  withPlugins({ KidsNative: { adminRequest: async () => ({ started: 'yes' }) } });
  assert.deepEqual(await plat.adminRequest(), { started: false });
  let args = null;
  withPlugins({ KidsNative: { adminRequest: async (...a) => { args = a; return { started: true }; } } });
  assert.deepEqual(await plat.adminRequest(), { started: true });
  assert.deepEqual(args, [], 'nothing crosses the bridge: the explanation is fixed natively');
});

test('setExitHold tells the device to hold its PiP close, is off for anything but a literal true, and says nothing without a bridge', async () => {
  assert.equal(await plat.setExitHold(true), false, 'no bridge: nothing to hold, and no error');
  let sent = null;
  withPlugins({ KidsNative: { setExitHold: async (o) => { sent = o; } } });
  assert.equal(await plat.setExitHold(true), true);
  assert.deepEqual(sent, { on: true });
  assert.equal(await plat.setExitHold(1), true);
  assert.deepEqual(sent, { on: false }, 'only a literal true holds');
  withPlugins({ KidsNative: { setExitHold: async () => { throw new Error('boom'); } } });
  assert.equal(await plat.setExitHold(true), false, 'a refused call is not an error to the capture');
});

test('adminRequest says WHY a pinned screen refused it: a LOCKED rejection reads error "locked", any other failure stays the plain refusal', async () => {
  withPlugins({ KidsNative: { adminRequest: async () => { throw Object.assign(new Error('locked'), { code: 'LOCKED' }); } } });
  assert.deepEqual(await plat.adminRequest(), { started: false, error: 'locked' }, 'the native code');
  withPlugins({ KidsNative: { adminRequest: async () => { throw new Error('locked'); } } });
  assert.deepEqual(await plat.adminRequest(), { started: false, error: 'locked' }, 'the native message');
  withPlugins({ KidsNative: { adminRequest: async () => { throw Object.assign(new Error('FAILED'), { code: 'FAILED' }); } } });
  assert.deepEqual(await plat.adminRequest(), { started: false }, 'any other failure is not "locked"');
});

test('screenOff: ok only for a literal ok, noadmin by default and for the native noadmin refusal (v1.3.0)', async () => {
  for (const setup of NO_BRIDGE) {
    setup();
    assert.deepEqual(await plat.screenOff(), { ok: false, error: 'noadmin' });
  }
  withPlugins({ KidsNative: { screenOff: async () => { const e = new Error('noadmin'); e.code = 'noadmin'; throw e; } } });
  assert.deepEqual(await plat.screenOff(), { ok: false, error: 'noadmin' });
  // any other failure is not taken for "no admin" — the phone must not tell a parent to activate what is active
  for (const fn of [boom, reject]) {
    withPlugins({ KidsNative: { screenOff: fn } });
    assert.deepEqual(await plat.screenOff(), { ok: false, error: 'failed' });
  }
  withPlugins({ KidsNative: { screenOff: async () => ({ ok: 'true' }) } });
  assert.deepEqual(await plat.screenOff(), { ok: false, error: 'failed' });
  withPlugins({ KidsNative: { screenOff: async () => ({ ok: true }) } });
  assert.deepEqual(await plat.screenOff(), { ok: true });
});

test('locationPermission reads the grant and says whether it could (v1.3.0; S2)', async () => {
  await statusQuoOk('locationPermission', { granted: false });
  for (const junk of [null, 'yes', 1, [], { granted: 'true' }]) {
    withPlugins({ KidsNative: { locationPermission: async () => junk } });
    assert.deepEqual(await plat.locationPermission(), { granted: false, ok: false, error: 'failed' }, `junk ${JSON.stringify(junk)}`);
  }
  withPlugins({ KidsNative: { locationPermission: async () => ({ granted: true }) } });
  assert.deepEqual(await plat.locationPermission(), { granted: true, ok: true });
  withPlugins({ KidsNative: { locationPermission: async () => ({ granted: false }) } });
  assert.deepEqual(await plat.locationPermission(), { granted: false, ok: true }, 'a read that ran and found no grant is an answer');
});

test('locationRequest answers granted only for a literal true (v1.3.0)', async () => {
  await statusQuo('locationRequest', { granted: false });
  for (const junk of [null, 'yes', 1, [], { granted: 'true' }]) {
    withPlugins({ KidsNative: { locationRequest: async () => junk } });
    assert.deepEqual(await plat.locationRequest(), { granted: false }, `junk ${JSON.stringify(junk)}`);
  }
  withPlugins({ KidsNative: { locationRequest: async () => ({ granted: true }) } });
  assert.deepEqual(await plat.locationRequest(), { granted: true });
});

// A refusal carries its code through (review item 7): a parent must read "location services are
// off" or "no fix in time", not the generic error. Any other rejection is { error: 'error' }.
test('locationRead hands back a sane fix, the native refusal\'s code, and null for every junk answer (v1.3.0)', async () => {
  for (const setup of NO_BRIDGE) { setup(); assert.equal(await plat.locationRead(), null, 'no bridge'); }
  for (const fn of [boom, reject]) {
    withPlugins({ KidsNative: { locationRead: fn } });
    assert.deepEqual(await plat.locationRead(), { error: 'error' }, 'a throwing bridge is the generic error, never a fix');
  }
  for (const code of ['no-permission', 'disabled', 'timeout']) {
    withPlugins({ KidsNative: { locationRead: async () => { const e = new Error(code); e.code = code; throw e; } } });
    assert.deepEqual(await plat.locationRead(), { error: code }, code);
  }
  for (const thrown of [new Error('boom'), null, 'x', { code: 'constructor' }, { code: 7 }]) {
    withPlugins({ KidsNative: { locationRead: async () => { throw thrown; } } });
    assert.deepEqual(await plat.locationRead(), { error: 'error' }, String(thrown));
  }
  for (const junk of [null, 'here', 7, [], {}, { lat: '32', lon: 34 }, { lat: NaN, lon: 34 }, { lat: 91, lon: 34 }, { lat: 32, lon: -181 }]) {
    withPlugins({ KidsNative: { locationRead: async () => junk } });
    assert.equal(await plat.locationRead(), null, `junk ${JSON.stringify(junk)}`);
  }
  const fix = { lat: 32.08, lon: 34.78, acc: 12.5, at: 1766650000000, src: 'last' };
  withPlugins({ KidsNative: { locationRead: async () => fix } });
  assert.deepEqual(await plat.locationRead(), fix);
  // a fix without accuracy keeps the place and says the accuracy is unknown
  withPlugins({ KidsNative: { locationRead: async () => ({ lat: 1, lon: 2, acc: null, at: 'x', src: 5 }) } });
  assert.deepEqual(await plat.locationRead(), { lat: 1, lon: 2, acc: null, at: null, src: '' });
});

test('fcmToken hands back a non-empty token string, and null otherwise (v1.3.0)', async () => {
  await statusQuo('fcmToken', null);
  for (const junk of [null, 'tok', {}, { token: '' }, { token: 7 }]) {
    withPlugins({ KidsNative: { fcmToken: async () => junk } });
    assert.equal(await plat.fcmToken(), null, `junk ${JSON.stringify(junk)}`);
  }
  withPlugins({ KidsNative: { fcmToken: async () => { const e = new Error('unavailable'); e.code = 'unavailable'; throw e; } } });
  assert.equal(await plat.fcmToken(), null);
  withPlugins({ KidsNative: { fcmToken: async () => ({ token: 'abc:123' }) } });
  assert.equal(await plat.fcmToken(), 'abc:123');
});

test('fcmTokenRead answers the token with its own ok: no token yet is an answer, a failed call is not (S2)', async () => {
  for (const setup of NO_BRIDGE) {
    setup();
    assert.deepEqual(await plat.fcmTokenRead(), { token: null, ok: false, error: 'nobridge' }, 'no bridge');
  }
  for (const fn of [boom, reject]) {
    withPlugins({ KidsNative: { fcmToken: fn } });
    assert.deepEqual(await plat.fcmTokenRead(), { token: null, ok: false, error: 'failed' }, 'a throwing bridge');
  }
  withPlugins({ KidsNative: { fcmToken: async () => { const e = new Error('unavailable'); e.code = 'unavailable'; throw e; } } });
  assert.deepEqual(await plat.fcmTokenRead(), { token: null, ok: true }, 'the native side has no token yet: that is an answer');
  for (const junk of [null, 'tok', 7, []]) {
    withPlugins({ KidsNative: { fcmToken: async () => junk } });
    assert.deepEqual(await plat.fcmTokenRead(), { token: null, ok: false, error: 'failed' }, `junk ${JSON.stringify(junk)}`);
  }
  for (const answer of [{}, { token: '' }, { token: 7 }]) {
    withPlugins({ KidsNative: { fcmToken: async () => answer } });
    assert.deepEqual(await plat.fcmTokenRead(), { token: null, ok: true }, `an answer without a token ${JSON.stringify(answer)}`);
  }
  withPlugins({ KidsNative: { fcmToken: async () => ({ token: 'abc:123' }) } });
  assert.deepEqual(await plat.fcmTokenRead(), { token: 'abc:123', ok: true });
});

test('notificationsRead says whether the grant could be read, and never asks (S2)', async () => {
  for (const setup of NO_BRIDGE) {
    setup();
    assert.deepEqual(await plat.notificationsRead(), { granted: null, ok: false, error: 'nobridge' }, 'no bridge');
  }
  withPlugins({ KidsNative: { notificationsGranted: async () => { throw new Error('bridge'); } } });
  assert.deepEqual(await plat.notificationsRead(), { granted: null, ok: false, error: 'failed' }, 'a failed read');
  for (const junk of [null, 'true', 1, {}, { granted: 1 }]) {
    withPlugins({ KidsNative: { notificationsGranted: async () => junk } });
    assert.deepEqual(await plat.notificationsRead(), { granted: null, ok: false, error: 'failed' }, `junk ${JSON.stringify(junk)}`);
  }
  withPlugins({ KidsNative: { notificationsGranted: async () => ({ granted: false }) } });
  assert.deepEqual(await plat.notificationsRead(), { granted: false, ok: true });
  withPlugins({ KidsNative: { notificationsGranted: async () => ({ granted: true }) } });
  assert.deepEqual(await plat.notificationsRead(), { granted: true, ok: true });
});

test('notifyPermission answers granted only for a literal true (v1.3.0)', async () => {
  await statusQuo('notifyPermission', { granted: false });
  withPlugins({ KidsNative: { notifyPermission: async () => ({ granted: 1 }) } });
  assert.deepEqual(await plat.notifyPermission(), { granted: false });
  withPlugins({ KidsNative: { notifyPermission: async () => ({ granted: true }) } });
  assert.deepEqual(await plat.notifyPermission(), { granted: true });
});

test('notificationsGranted reads the grant and never asks: only a literal boolean is an answer (v1.3.1)', async () => {
  await statusQuo('notificationsGranted', null);
  for (const junk of [null, 'true', 1, {}, { granted: 1 }, { granted: 'yes' }]) {
    withPlugins({ KidsNative: { notificationsGranted: async () => junk } });
    assert.equal(await plat.notificationsGranted(), null, `junk ${JSON.stringify(junk)}`);
  }
  withPlugins({ KidsNative: { notificationsGranted: async () => ({ granted: false }) } });
  assert.equal(await plat.notificationsGranted(), false);
  withPlugins({ KidsNative: { notificationsGranted: async () => ({ granted: true }) } });
  assert.equal(await plat.notificationsGranted(), true);
  withPlugins({ KidsNative: { notificationsGranted: async () => { throw new Error('bridge'); } } });
  assert.equal(await plat.notificationsGranted(), null, 'a failed read is unknown, never a grant');
  let asked = 0;
  withPlugins({ KidsNative: {
    notificationsGranted: async () => ({ granted: false }),
    notifyPermission: async () => { asked++; return { granted: true }; }
  } });
  await plat.notificationsGranted();
  assert.equal(asked, 0, 'reading the grant never shows the system prompt');
});
