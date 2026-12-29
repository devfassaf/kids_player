// sound-release.test.mjs — the shared audio context of ui/sound.js is released once nothing sounds, and the next sound
// resumes it. A running AudioContext keeps the device's audio output open even while it is silent, so the call's end
// suspends it; the siren and the gift jingle are never cut; a sound that starts while the release is still pending is
// not lost to it; a siren that ends by itself releases the output too; and the app's own resume does not wake a context
// that was released on purpose. Web Audio is a fake (the device's output is a device item, docs/TESTING.md). The fake
// applies suspend and resume IN ORDER, the way the browser's control queue does.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const created = [];
class FakeAudioContext {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.sampleRate = 44100;
    this.destination = {};
    this.suspends = 0;
    this.resumes = 0;
    this.oscillators = [];
    this.queue = Promise.resolve();
    created.push(this);
  }
  suspend() { this.suspends += 1; this.queue = this.queue.then(() => { this.state = 'suspended'; }); return this.queue; }
  resume() { this.resumes += 1; this.queue = this.queue.then(() => { this.state = 'running'; }); return this.queue; }
  createGain() {
    return { gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() { return this; }, disconnect() {} };
  }
  createOscillator() {
    const o = { type: 'sine', frequency: { value: 0, setValueAtTime() {} }, connect() { return this; }, disconnect() {}, start() {}, stop() {}, onended: null };
    this.oscillators.push(o);
    return o;
  }
  createBuffer(_channels, length) { return { getChannelData: () => new Float32Array(length) }; }
  createBufferSource() { return { buffer: null, connect() { return this; }, start() {} }; }
  createBiquadFilter() { return { type: '', frequency: { value: 0 }, connect() { return this; } }; }
}

// platform.js reads these at import time (the app's resume listener is the document's visibility change)
const listeners = [];
globalThis.window = { AudioContext: FakeAudioContext, addEventListener() {} };
globalThis.document = { hidden: false, addEventListener(type, fn) { if (type === 'visibilitychange') listeners.push(fn); } };

/** A fresh copy of the module per test: each one creates its own context, so the tests do not share state. */
let loads = 0;
async function load() {
  loads += 1;
  return import(new URL('../www/js/ui/sound.js?case=' + loads, import.meta.url).href);
}
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const lastContext = () => created[created.length - 1];

test('a call ends: the shared audio context is suspended once nothing sounds', async () => {
  const s = await load();
  s.playCallRing(40000);
  const c = lastContext();
  s.stopCallRing();
  await flush();
  assert.equal(c.suspends, 1);
  assert.equal(c.state, 'suspended');
});

test("a call's end releases a context that an earlier sound left running", async () => {
  const s = await load();
  s.playUnwrap();
  const c = lastContext();
  await new Promise((r) => setTimeout(r, 1100)); // the gift jingle is over
  s.stopCallRing();
  await flush();
  assert.equal(c.state, 'suspended');
});

test('the next sound resumes a released context', async () => {
  const s = await load();
  s.playCallRing(40000);
  const c = lastContext();
  s.stopCallRing();
  await flush();
  assert.equal(c.state, 'suspended');
  s.playRing(1000);
  await flush();
  assert.equal(c.state, 'running');
  assert.ok(c.resumes >= 1, 'the siren resumed the context');
  s.stopRing();
});

test('a sound that starts while the release is still pending is not lost to it', async () => {
  const s = await load();
  s.playCallRing(40000);
  const c = lastContext();
  s.stopCallRing(); // the suspend is queued, not yet applied
  s.playUnwrap(); // its resume must queue AFTER that suspend
  await flush();
  assert.equal(c.state, 'running');
});

test('a call ring started and ended at once still ends suspended, behind the resume it queued', async () => {
  const s = await load();
  s.playCallRing(40000);
  const c = lastContext();
  s.stopCallRing();
  await flush();
  assert.equal(c.state, 'suspended');
  s.playCallRing(40000); // a resume is queued, not yet applied: the context still reads 'suspended'
  s.stopCallRing(); // ...and the release is queued behind it
  await flush();
  assert.equal(c.state, 'suspended');
});

test('the siren still sounding: a call end does not suspend the context', async () => {
  const s = await load();
  s.playRing(5000);
  const c = lastContext();
  s.playCallRing(40000);
  s.stopCallRing();
  await flush();
  assert.equal(c.suspends, 0);
  assert.equal(c.state, 'running');
  s.stopRing();
});

test('a call ring still due: the siren ending by itself does not suspend the context', async () => {
  const s = await load();
  s.playCallRing(40000);
  const c = lastContext();
  s.playRing(1000);
  const siren = c.oscillators[c.oscillators.length - 1];
  siren.onended(); // the siren's own end, while the call's ring is still due
  await flush();
  assert.equal(c.suspends, 0, 'the call ring is not cut by the siren ending');
  assert.equal(c.state, 'running');
  s.stopCallRing();
});

test('a gift jingle still due: the release waits for it, and then runs', async () => {
  const s = await load();
  s.playUnwrap();
  s.playCallRing(40000);
  const c = lastContext();
  s.stopCallRing();
  await flush();
  assert.equal(c.suspends, 0, 'the jingle is not cut');
  await new Promise((r) => setTimeout(r, 1200));
  await flush();
  assert.equal(c.suspends, 1, 'the release runs once the jingle is over');
  assert.equal(c.state, 'suspended');
});

test('the siren ends by itself: the context is released once nothing else sounds', async () => {
  const s = await load();
  s.playRing(1000);
  const c = lastContext();
  const osc = c.oscillators[c.oscillators.length - 1];
  assert.equal(c.state, 'running');
  osc.onended(); // the audio clock reports the siren's own end
  await flush();
  assert.equal(c.state, 'suspended');
});

test("the parent's stop of the siren releases the output too", async () => {
  const s = await load();
  s.playRing(5000);
  const c = lastContext();
  s.stopRing();
  await flush();
  assert.equal(c.state, 'suspended');
});

test('the app resume does not wake a released context; the next sound does', async () => {
  const s = await load();
  s.playCallRing(40000);
  const c = lastContext();
  s.stopCallRing();
  await flush();
  assert.equal(c.state, 'suspended');
  globalThis.document.hidden = false;
  for (const fn of listeners) fn();
  await flush();
  assert.equal(c.state, 'suspended', 'a released context stays released on the app resume');
  s.playUnwrap();
  await flush();
  assert.equal(c.state, 'running');
});
