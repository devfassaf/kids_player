// call-ring-glue.test.mjs — the call ring's two JavaScript halves that node CAN run (v1.3.2, docs/REMOTE_CONTROL.md
// §14.4): the platform wrappers that ask the native side for the ring and stop it (platform.js), and the sound that
// the app's own ring makes (ui/sound.js playCallRing / stopCallRing) over a fake AudioContext. The plan itself is
// pinned in call-ring-rules.test.mjs; these pin what the glue DOES with it.
//
// The fake records what it is asked to schedule, so a note's frequency, its start, its scheduled stop and the stop
// of a ring that is replaced are all observed rather than guessed. window is set BEFORE sound.js is imported, because
// sound.js reads window.AudioContext when a ring starts and platform.js reads window.Capacitor on every call.
import { test } from 'node:test';
import assert from 'node:assert/strict';

class FakeParam {
  constructor(value) { this.value = value; this.events = []; }
  setValueAtTime(v, t) { this.events.push(['set', v, t]); return this; }
  linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); return this; }
}
class FakeNode {
  constructor() { this.disconnected = false; }
  connect(d) { return d; }
  disconnect() { this.disconnected = true; }
}
class FakeOscillator extends FakeNode {
  constructor() { super(); this.type = 'sine'; this.frequency = new FakeParam(440); this.startedAt = null; this.scheduledStop = null; this.stoppedNow = false; }
  start(t) { this.startedAt = t; }
  // stop() with no time is an immediate stop (stopCallRing); stop(t) is the scheduled end playCallRing sets
  stop(t) { if (t === undefined) this.stoppedNow = true; else this.scheduledStop = t; }
}
class FakeGain extends FakeNode {
  constructor() { super(); this.gain = new FakeParam(1); }
}
class FakeAudioContext {
  static instances = [];
  constructor() {
    this.currentTime = 100;
    this.state = 'running';
    this.destination = new FakeNode();
    this.oscillators = [];
    this.gains = [];
    FakeAudioContext.instances.push(this);
  }
  createOscillator() { const o = new FakeOscillator(); this.oscillators.push(o); return o; }
  createGain() { const g = new FakeGain(); this.gains.push(g); return g; }
  resume() { return Promise.resolve(); }
}

globalThis.window = { AudioContext: FakeAudioContext, Capacitor: { Plugins: { App: { addListener() {} } } } };
const sound = await import('../www/js/ui/sound.js');
const platform = await import('../www/js/platform.js');
const { callRingPlan, CALL_RING_MS } = await import('../www/js/calllogic.js');

/** Ring for ringMs and return what that ring added: its oscillators and gains, and whether it sounded. */
function ring(ringMs) {
  const before = FakeAudioContext.instances[0];
  const oBase = before ? before.oscillators.length : 0;
  const gBase = before ? before.gains.length : 0;
  const ok = sound.playCallRing(ringMs);
  const c = FakeAudioContext.instances[0];
  return {
    ok,
    c,
    oscs: c ? c.oscillators.slice(oBase) : [],
    gains: c ? c.gains.slice(gBase) : []
  };
}

test('a call ring plays one triangle note per sounding note of its plan, at the plan\'s own times and tune (v1.3.2)', () => {
  const { ok, c, oscs } = ring(40000);
  const plan = callRingPlan(40000).filter((n) => n.hz > 0);
  assert.equal(ok, true, 'the ring reported that nothing sounded');
  assert.equal(oscs.length, plan.length, 'a note is missing, or a rest was sounded');
  oscs.forEach((o, i) => {
    assert.equal(o.type, 'triangle', 'the ring is not the triangle tune');
    assert.equal(o.frequency.value, plan[i].hz, `note ${i} has the wrong pitch`);
    assert.equal(o.startedAt, c.currentTime + 0.05 + plan[i].at / 1000, `note ${i} does not start at its place in the plan`);
  });
});

test('the call ring ends by itself: no note is scheduled past its ring length (v1.3.2)', () => {
  const { c, oscs } = ring(40000);
  const end = c.currentTime + 0.05 + CALL_RING_MS / 1000;
  for (const o of oscs) {
    assert.ok(o.scheduledStop <= end + 0.02 + 1e-9, `a note is scheduled to stop at ${o.scheduledStop}, past the ring's end ${end}`);
  }
  assert.ok(Math.max(...oscs.map((o) => o.scheduledStop)) >= end - 1e-6, 'the ring stops before its own length');
});

test('a short ring is cut to its length, the last note included (v1.3.2)', () => {
  const { c, oscs } = ring(200);
  assert.equal(oscs.length, 2, 'a 200 ms ring does not play its two notes');
  assert.equal(oscs[1].startedAt, c.currentTime + 0.05 + 0.12);
  assert.ok(Math.abs(oscs[1].scheduledStop - (c.currentTime + 0.05 + 0.2 + 0.02)) < 1e-9,
    'the second note runs past the 200 ms ring');
});

test('callRingSounding (A5): a call ring is sounding while its own notes are due; it ends by itself, a stop ends it, and nothing started is not sounding', () => {
  sound.stopCallRing();
  assert.equal(sound.callRingSounding(), false, 'nothing rings at the start');
  const plan = callRingPlan(CALL_RING_MS);
  const span = Math.max(...plan.map((n) => n.at + n.ms));
  const realNow = Date.now;
  let t = 1_800_000_000_000;
  Date.now = () => t;
  try {
    assert.equal(sound.playCallRing(CALL_RING_MS), true);
    assert.equal(sound.callRingSounding(), true, 'the ring is sounding now');
    t += span - 1;
    assert.equal(sound.callRingSounding(), true, 'and it is still sounding until its last note is due');
    t += 1;
    assert.equal(sound.callRingSounding(), false, 'a ring that has played its whole length is not sounding');
    assert.equal(sound.playCallRing(CALL_RING_MS), true);
    sound.stopCallRing();
    assert.equal(sound.callRingSounding(), false, 'a stopped ring is not sounding');
    assert.equal(sound.playCallRing(0), false, 'an empty plan sounds nothing');
    assert.equal(sound.callRingSounding(), false, 'and nothing is sounding after it');
  } finally { Date.now = realNow; sound.stopCallRing(); }
});

test('stopCallRing silences every note still sounding and disconnects it; a second stop is safe (v1.3.2)', () => {
  const { oscs, gains } = ring(40000);
  assert.ok(oscs.length > 0);
  sound.stopCallRing();
  for (const o of oscs) {
    assert.equal(o.stoppedNow, true, 'a note keeps sounding after stopCallRing');
    assert.equal(o.disconnected, true, 'a note stays connected to the speakers');
  }
  for (const g of gains) assert.equal(g.disconnected, true, 'a gain stays connected to the speakers');
  assert.doesNotThrow(() => sound.stopCallRing());
});

test('a new call ring silences the one sounding: no old note keeps going under it (v1.3.2)', () => {
  const first = ring(40000);
  const second = ring(5000);
  assert.ok(first.oscs.length > 0);
  for (const o of first.oscs) assert.equal(o.stoppedNow, true, 'an old note keeps sounding under the new ring');
  assert.ok(second.oscs.length > 0, 'the new ring did not sound');
});

test('a ring length that cannot be read sounds nothing and says so, and throws nothing (v1.3.2)', () => {
  for (const junk of [undefined, null, 0, -5, NaN, '40000']) {
    const { ok, oscs } = ring(junk);
    assert.equal(ok, false, `${String(junk)} sounded`);
    assert.equal(oscs.length, 0, `${String(junk)} created notes`);
  }
});

test('a device with no audio context stays silent and reports so, and nothing throws (v1.3.2)', () => {
  const saved = globalThis.window.AudioContext;
  globalThis.window.AudioContext = undefined;
  try {
    assert.equal(sound.playCallRing(40000), false);
  } finally {
    globalThis.window.AudioContext = saved;
  }
});

/** Install the native plugins the call ring's wrappers may reach. The App stub keeps onAppResume off document. */
function plugins(p) {
  globalThis.window.Capacitor = { Plugins: { App: { addListener() {} }, ...p } };
}

test('remoteWakeApp("call") asks the native side for the call\'s own ring, and every other kind for the plain wake (v1.3.2)', async () => {
  const seen = [];
  plugins({ KidsNative: { remoteWake: async (o) => { seen.push(o); } } });
  assert.equal(await platform.remoteWakeApp('call'), true);
  assert.equal(await platform.remoteWakeApp('screen'), true);
  assert.equal(await platform.remoteWakeApp(), true);
  assert.equal(await platform.remoteWakeApp('call', true), true);
  assert.deepEqual(seen, [{ kind: 'call', parent: false }, {}, {}, { kind: 'call', parent: true }],
    "a call's wake names its sender's parent flag, and only a parent's device sends parent: true (v1.3.2)");
});

test('remoteWakeApp answers false, and throws nothing, when the native side is missing or fails (v1.3.2)', async () => {
  plugins({});
  assert.equal(await platform.remoteWakeApp('call'), false);
  plugins({ KidsNative: { remoteWake: async () => { throw new Error('no service'); } } });
  assert.equal(await platform.remoteWakeApp('call'), false);
});

test('callRingStop asks the native side to stop the call\'s ring, and answers false where it cannot (v1.3.2)', async () => {
  let stops = 0;
  plugins({ KidsNative: { callRingStop: async () => { stops += 1; } } });
  assert.equal(await platform.callRingStop(), true);
  assert.equal(stops, 1, 'the native ring was not asked to stop');
  plugins({ KidsNative: {} });
  assert.equal(await platform.callRingStop(), false);
  plugins({ KidsNative: { callRingStop: async () => { throw new Error('gone'); } } });
  assert.equal(await platform.callRingStop(), false);
});

test('setCallRinging pushes the calls switch: an explicit off as off, any other value as on, and it answers false where it cannot (v1.3.2)', async () => {
  const seen = [];
  plugins({ KidsNative: { setCallRinging: async (o) => { seen.push(o); } } });
  assert.equal(await platform.setCallRinging(false), true);
  assert.equal(await platform.setCallRinging(true), true);
  assert.equal(await platform.setCallRinging(undefined), true);
  assert.deepEqual(seen, [{ on: false }, { on: true }, { on: true }],
    'a value that is not an explicit off must read as ON: the switch defaults to on, and a silent tablet is the failure to avoid');
  plugins({ KidsNative: {} });
  assert.equal(await platform.setCallRinging(true), false);
  plugins({ KidsNative: { setCallRinging: async () => { throw new Error('gone'); } } });
  assert.equal(await platform.setCallRinging(true), false);
});

test('setCallLock hands the windows to the native ring as one JSON string under the key the ring reads, and answers false where it cannot (v1.3.2)', async () => {
  const seen = [];
  plugins({ KidsNative: { setCallLock: async (o) => { seen.push(o); } } });
  assert.equal(await platform.setCallLock([[1, 2], [3, 4]]), true);
  assert.equal(await platform.setCallLock([]), true);
  // v1.3.2 (review B8): a value that is not a list of windows never reaches the plugin — "[]" would clear every lock in the native store
  assert.equal(await platform.setCallLock(null), false);
  assert.equal(await platform.setCallLock('[]'), false);
  assert.equal(await platform.setCallLock({ windows: [] }), false);
  assert.deepEqual(seen, [{ windows: '[[1,2],[3,4]]' }, { windows: '[]' }],
    'the windows must travel under the key the native plugin reads ("windows"): any other key reads as "[]", which clears every lock');
  plugins({ KidsNative: {} });
  assert.equal(await platform.setCallLock([]), false);
  plugins({ KidsNative: { setCallLock: async () => { throw new Error('gone'); } } });
  assert.equal(await platform.setCallLock([]), false);
});
