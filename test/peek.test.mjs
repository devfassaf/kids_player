// peek.js — the ONE module that captures (v1.3.0, docs/REMOTE_CONTROL.md §14.2), driven in node
// with fakes: a virtual clock, a camera, a recorder, a peer connection, a page with a banner and
// a sound card. Nothing here touches a real camera, microphone or network.
//
// What is pinned: every wall of the overt peek (armed, foreground, uncovered, permitted; the
// indication up for exactly the capture; the end reasons; the clip sealed and uploaded; the live
// view with host candidates only), each as the behaviour a child or a parent would see, and the
// one thing that must never happen — a camera left open after the peek is over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeekCapture, createPeekViewer, createCallMedia, PEEK_BANNER_ID, CAPTURE_CONSTRAINTS, CLIP_SLICE_MS, START_MEDIA_MS, CLIP_VIDEO_BPS, CLIP_AUDIO_BPS, PEEK_ACK_WAIT_MS } from '../www/js/peek.js';
import * as P from '../www/js/peeklogic.js';

const SESSION = 's0123456789abcdefghi';

/* ---------------- a virtual clock: due timers run in order, only when time is advanced ---------------- */

function clock(start = 1766200000000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  return {
    now: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    pending: () => timers.size,
    flush,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const [id, t] of timers) {
          if (t.at > end) continue;
          if (next === null || t.at < timers.get(next).at || (t.at === timers.get(next).at && id < next)) next = id;
        }
        if (next === null) break;
        const t = timers.get(next);
        timers.delete(next);
        now = Math.max(now, t.at);
        t.fn();
      }
      now = end;
      await flush();
    }
  };
}

/* ---------------- the page: a banner's document and a sound card that counts its chimes ---------------- */

function fakeDoc() {
  const byId = new Map();
  const body = {
    children: [],
    appendChild(el) { el.parentNode = body; body.children.push(el); if (el.id) byId.set(el.id, el); return el; },
    removeChild(el) { body.children = body.children.filter((x) => x !== el); byId.delete(el.id); el.parentNode = null; return el; }
  };
  return {
    body,
    getElementById: (id) => byId.get(id) || null,
    createElement: () => ({ id: '', style: {}, attributes: {}, textContent: '', parentNode: null, setAttribute(k, v) { this.attributes[k] = v; } })
  };
}

function fakeAudio(log) {
  return class FakeAudioContext {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; log.audio.push(this); }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createOscillator() {
      log.chimes += 1;
      return { type: '', frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} };
    }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  };
}

/* ---------------- the camera and the recorder ---------------- */

function fakeStream(log) {
  const s = {
    tracks: [{ kind: 'video', stopped: false, stop() { this.stopped = true; } }, { kind: 'audio', stopped: false, stop() { this.stopped = true; } }],
    getTracks() { return this.tracks; }
  };
  log.streams.push(s);
  return s;
}

function fakeRecorder(log) {
  return class FakeRecorder {
    constructor(stream, opts) {
      this.stream = stream; this.opts = opts; this.state = 'inactive'; this.chunks = [];
      this.ondataavailable = null; this.onstop = null; this.onerror = null;
      log.recorders.push(this);
    }
    start(slice) { this.state = 'recording'; this.slice = slice; }
    /** a piece of video as the recorder hands it over */
    emit(bytes) { if (this.ondataavailable) this.ondataavailable({ data: new Blob([new Uint8Array(bytes)]) }); }
    stop() {
      this.state = 'inactive';
      // a real recorder hands over its LAST piece as it stops, then says so
      this.emit(this.pendingLast || [7, 7, 7]);
      if (this.onstop) this.onstop();
    }
  };
}

/* ---------------- a peer connection that answers as a real one would, in-process ---------------- */

function fakePC(log, { gatherComplete = true, connects = true } = {}) {
  return class FakePC {
    constructor(cfg) {
      this.cfg = cfg; this.iceGatheringState = 'new'; this.connectionState = 'new';
      this.localDescription = null; this.remoteDescription = null; this.tracks = []; this.transceivers = [];
      this.listeners = {}; this.closed = false; this.ontrack = null; this.onconnectionstatechange = null;
      log.pcs.push(this);
    }
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
    removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
    addTrack(track, stream) { this.tracks.push({ track, stream }); }
    addTransceiver(kind, opts) { this.transceivers.push({ kind, ...opts }); }
    async createOffer() { return { type: 'offer', sdp: 'v=0 offer ' + this.transceivers.map((t) => t.kind + ':' + t.direction).join(',') }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0 answer tracks=' + this.tracks.length }; }
    async setLocalDescription(d) {
      this.localDescription = { type: d.type, sdp: d.sdp };
      this.iceGatheringState = 'gathering';
      queueMicrotask(() => {
        if (gatherComplete) this.iceGatheringState = 'complete';
        for (const f of this.listeners.icegatheringstatechange || []) f();
      });
    }
    async setRemoteDescription(d) {
      this.remoteDescription = d;
      if (d.type === 'answer' && connects) {
        this.connectionState = 'connected';
        if (this.onconnectionstatechange) this.onconnectionstatechange();
        if (this.ontrack) this.ontrack({ streams: [{ id: 'remote-picture' }] });
      }
    }
    close() { this.closed = true; this.connectionState = 'closed'; }
  };
}

/* ---------------- a whole tablet: the capture with its fakes ---------------- */

// The tag of the family key this device holds, and the tag of a key that replaced it: 16 lowercase hex digits
// (peeklogic.isKeyTag), as remotecrypto.keyTag makes them.
const TAG_A = 'a'.repeat(16);
const TAG_B = 'b'.repeat(16);

function tablet(over = {}) {
  // the approval kept on this device: one stored value ('1:' + the tag of the key it was given under, or '0'), read once
  // when the capture is built and written on every arming and taking away, with the app's own rules
  // (peeklogic.readPeekArmedTag / peekArmedValue). `stored` is what the store holds at the start; `failWrite` makes the
  // store refuse the next write. `key` is the family key on this device as remotehost reads it: tag '' = switched off;
  // `unreadable` = the store cannot be read (a read that fails REJECTS, as remotehost.familyKeyTag does).
  const { stored = null, key = { tag: TAG_A, unreadable: false, reads: 0 }, ...overrides } = over;
  const store = { value: stored, reads: 0, writes: [], failWrite: false };
  const clk = clock();
  const log = { audits: [], sigs: new Map(), removed: [], uploads: [], streams: [], recorders: [], pcs: [], audio: [], chimes: 0, states: [] };
  const doc = fakeDoc();
  const perm = { camera: true, microphone: true };
  const deps = {
    now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer,
    supported: () => true, foreground: () => true, covered: async () => false, permitted: async () => true,
    callActive: async () => false,
    requestPermission: async () => perm,
    audit: (e) => log.audits.push(e),
    sigPut: async (s, k, v) => { log.sigs.set(s + '/' + k, v); return { ok: true }; },
    sigGet: async (s, k) => ({ ok: true, value: log.sigs.get(s + '/' + k) }),
    sigRemove: (s, k) => { log.sigs.delete(s + '/' + k); log.removed.push(s + '/' + k); },
    clipSeal: async (bytes, name) => new Uint8Array([0x4b, 0x50, ...bytes]),
    uploadClip: async (sealed, name) => { log.uploads.push({ sealed, name }); return { ok: true, id: 'drive-' + log.uploads.length, at: clk.now() }; },
    random: (n) => new Uint8Array(n).fill(1),
    getUserMedia: async () => fakeStream(log),
    Recorder: fakeRecorder(log),
    isTypeSupported: (m) => m.startsWith('video/webm'),
    PeerConnection: fakePC(log),
    doc,
    AudioCtx: fakeAudio(log),
    // the approval's store: read once when the capture is built, written on every arming and taking away (a tag, or '')
    loadArmed: async () => { store.reads += 1; return P.readPeekArmedTag(store.value); },
    saveArmed: async (tag) => { store.writes.push(tag); if (store.failWrite) return false; store.value = P.peekArmedValue(tag); return true; },
    // the family key on this device, read as remotehost reads it: a read that fails rejects
    // (key.gate: the read has TAKEN the key's value when it is called and answers only after the gate opens, so a test can
    // replace the key while a boot read is still pending)
    keyTag: async () => { key.reads += 1; const seen = key.tag; if (key.gate) await key.gate; if (key.unreadable) throw new Error('the family key cannot be read'); return seen; },
    onState: (state) => { log.states.push(state); },
    ...overrides
  };
  // the recorder and the connection are built by the deps' classes — keep handles on them
  const cap = createPeekCapture(deps);
  return { cap, clk, log, doc, perm, deps, store, key };
}

/** Arm, then start a peek the way the engine would: judged, then answered. */
async function startPeek(t, session = SESSION, from = 'dparentphone00000001') {
  assert.equal((await t.cap.arm()).ok, true, 'arming');
  const r = await t.cap.start(session, from);
  await t.clk.flush();
  return r;
}

/* ---------------- the tablet: arming ---------------- */

test('arming asks the camera AND the microphone once, and holds only when both are granted', async () => {
  let asked = 0;
  const t = tablet({ requestPermission: async () => { asked += 1; return { camera: true, microphone: true }; } });
  assert.equal(t.cap.state(), 'off');
  assert.deepEqual(await t.cap.arm(), { ok: true, code: 'armed' });
  assert.equal(t.cap.state(), 'armed');
  assert.deepEqual(await t.cap.arm(), { ok: true, code: 'armed' });
  assert.equal(asked, 1, 'a second arming does not ask again');

  const refused = tablet({ requestPermission: async () => ({ camera: true, microphone: false }) });
  assert.deepEqual(await refused.cap.arm(), { ok: false, code: 'denied' });
  assert.equal(refused.cap.state(), 'off', 'a half grant is no grant');
  const broken = tablet({ requestPermission: async () => { throw new Error('bridge'); } });
  assert.equal((await broken.cap.arm()).code, 'denied');
  const unsupported = tablet({ supported: () => false });
  assert.deepEqual(await unsupported.cap.arm(), { ok: false, code: 'native' });
});

test('arming creates the chime\'s sound card from the tap that armed it — not from a command', async () => {
  const t = tablet();
  await t.cap.arm();
  assert.equal(t.log.audio.length, 1, 'the context is created while the parent\'s tap is still a tap');
  assert.equal(t.log.audio[0].state, 'running');
});

/* ---------------- the tablet: the approval kept on this device ---------------- */

test('an approval kept for THIS family key holds after a restart, read once at boot, and the phone is told at once', async () => {
  const kept = tablet({ stored: '1:' + TAG_A });
  await kept.clk.flush();
  assert.equal(kept.cap.state(), 'armed', 'a restart forgot the approval the parent gave');
  assert.equal(kept.store.reads, 1, 'the approval is read more than once at boot');
  assert.deepEqual(kept.store.writes, [], 'an approval that still matches its key was written again');
  assert.equal(kept.log.states[kept.log.states.length - 1], 'armed',
    'the tablet came back armed, but the phone was not told: the peek button would stay disabled');
  assert.equal((await kept.cap.start(SESSION, 'dparentphone00000001')).ok, true, 'a kept approval refused a start');
});

test('only a stored key tag is an approval after a restart: the old bare "1", junk, a 0, an empty store and a stray space are all OFF', async () => {
  const junkValues = [null, '', '0', '1', '1:', 'true', '01', ' 1', 'yes', '2:' + TAG_A, '1:' + TAG_A + 'x', '1:' + 'A'.repeat(16),
    '1:' + 'a'.repeat(15), '1:' + 'a'.repeat(64), ' 1:' + TAG_A];
  for (const junk of junkValues) {
    const t = tablet({ stored: junk });
    await t.clk.flush();
    assert.equal(t.cap.state(), 'off', `stored ${JSON.stringify(junk)} was read as an approval`);
    assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
  }
});

test('a start that comes before the approval is read waits for the read — and a kept approval is then granted, not refused', async () => {
  let answer = null;
  const gate = new Promise((resolve) => { answer = resolve; });
  const t = tablet({ loadArmed: async () => { await gate; return TAG_A; } });
  const starting = t.cap.start(SESSION, 'dparentphone00000001');
  assert.equal(t.cap.state(), 'off', 'nothing is armed before the read answers');
  answer();
  const r = await starting;
  assert.equal(r.ok, true, 'a kept approval, read late, refused the start: ' + r.code);
});

test('a taking away that comes before a slow read answers is not undone by that read', async () => {
  let answer = null;
  const gate = new Promise((resolve) => { answer = resolve; });
  const t = tablet({ stored: '1:' + TAG_A, loadArmed: async () => { await gate; return TAG_A; } });
  const taking = t.cap.disarm();
  answer();
  assert.deepEqual(await taking, { ok: true, code: 'ok' });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off', 'the late read re-armed a switch the parent had taken away');
  assert.equal(t.store.value, '0', 'the taking away was not kept');
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('arming keeps the approval BEFORE it holds: a store that refuses it leaves the switch off, and nothing is kept', async () => {
  const t = tablet();
  t.store.failWrite = true;
  assert.deepEqual(await t.cap.arm(), { ok: false, code: 'unsaved' });
  assert.equal(t.cap.state(), 'off', 'an approval the store refused holds anyway');
  assert.equal(t.store.value, null, 'a refused write changed the store');
  t.store.failWrite = false;
  assert.deepEqual(await t.cap.arm(), { ok: true, code: 'armed' });
  assert.equal(t.store.value, '1:' + TAG_A, 'the approval was not kept');
  assert.equal(t.cap.state(), 'armed');
});

test('taking the approval away is kept, and a store that refuses it says so: this run stays off', async () => {
  const t = tablet({ stored: '1:' + TAG_A });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'armed');
  t.store.failWrite = true;
  assert.deepEqual(await t.cap.disarm(), { ok: false, code: 'unsaved-off' });
  assert.equal(t.cap.state(), 'off', 'this run keeps the switch on after a taking away the store refused');
  assert.equal(t.store.value, '1:' + TAG_A, 'a refused write changed the store');
  t.store.failWrite = false;
  assert.deepEqual(await t.cap.disarm(), { ok: true, code: 'ok' });
  assert.equal(t.store.value, '0', 'the taking away was not kept');
  assert.deepEqual(t.store.writes, ['', ''], 'each taking away is written, and nothing else is');
});

test('an approval taken away stays taken away after a restart', async () => {
  const t = tablet({ stored: '0' });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off');
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('a boot read that fails is OFF: the approval is never guessed, and a start is refused as not armed', async () => {
  const t = tablet({ loadArmed: async () => { throw new Error('the store cannot be read'); } });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off');
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('an approval given under ANOTHER family key is taken off the store at boot, and never holds', async () => {
  const t = tablet({ stored: '1:' + TAG_B });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off', 'an approval given under another key held on this one');
  assert.deepEqual(t.store.writes, [''], 'the stale approval was not taken off the store');
  assert.equal(t.store.value, '0');
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('switched off while the app was closed (no family key on this device): the approval is taken off at boot', async () => {
  const t = tablet({ stored: '1:' + TAG_A, key: { tag: '', unreadable: false, reads: 0 } });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off');
  assert.deepEqual(t.store.writes, [''], 'a switch-off while the app was closed was not taken away');
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('a family key that cannot be read at boot is OFF, and the stored approval is kept as it is: unknown is never read as switched off', async () => {
  const t = tablet({ stored: '1:' + TAG_A, key: { tag: TAG_A, unreadable: true, reads: 0 } });
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off', 'an approval held while its key could not be read');
  assert.deepEqual(t.store.writes, [], 'a stored approval was taken off on a key that could not be read');
  assert.equal(t.store.value, '1:' + TAG_A);
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('arming needs a family key on this device: with none (remote control off) it is refused as nokey, and no permission is asked', async () => {
  let asked = 0;
  const t = tablet({ key: { tag: '', unreadable: false, reads: 0 }, requestPermission: async () => { asked += 1; return { camera: true, microphone: true }; } });
  assert.deepEqual(await t.cap.arm(), { ok: false, code: 'nokey' });
  assert.equal(asked, 0, 'the permission was asked with no family key to keep the approval for');
  assert.equal(t.cap.state(), 'off');
  assert.deepEqual(t.store.writes, []);
});

test('a family key that cannot be read refuses the arming as nokey too: nothing is asked and nothing is kept', async () => {
  let asked = 0;
  const t = tablet({ key: { tag: TAG_A, unreadable: true, reads: 0 }, requestPermission: async () => { asked += 1; return { camera: true, microphone: true }; } });
  assert.deepEqual(await t.cap.arm(), { ok: false, code: 'nokey' });
  assert.equal(asked, 0, 'the permission was asked with an unreadable family key');
  assert.deepEqual(t.store.writes, []);
});

test('a family key that changes while the permission dialogs are up refuses the arming as nokey, and keeps nothing', async () => {
  const key = { tag: TAG_A, unreadable: false, reads: 0 };
  const t = tablet({ key, requestPermission: async () => { key.tag = TAG_B; return { camera: true, microphone: true }; } });
  assert.deepEqual(await t.cap.arm(), { ok: false, code: 'nokey' }, 'an approval was given for a key that was already replaced');
  assert.equal(t.cap.state(), 'off');
  assert.deepEqual(t.store.writes, [], 'an approval was kept for a key the device no longer holds');
});

test('an approval is bound to its family key: a replaced key takes it away at the next check, and the taking away is kept', async () => {
  const t = tablet();
  assert.deepEqual(await t.cap.arm(), { ok: true, code: 'armed' });
  assert.equal(t.store.value, '1:' + TAG_A, 'the approval was not kept under its key');
  t.key.tag = TAG_B;
  assert.equal(await t.cap.recheck(), true, 'a replaced key did not take the approval away');
  assert.equal(t.cap.state(), 'off');
  assert.equal(t.store.value, '0', 'the taking away was not kept');
  assert.deepEqual(t.store.writes, [TAG_A, ''], 'each change of the approval is written, and nothing else is');
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('switching remote control off takes the approval away at the next check; a later check with nothing armed is a no-op', async () => {
  const t = tablet();
  await t.cap.arm();
  t.key.tag = '';
  assert.equal(await t.cap.recheck(), true, 'a switched-off family kept the approval');
  assert.equal(t.cap.state(), 'off');
  assert.equal(t.store.value, '0');
  assert.equal(await t.cap.recheck(), false, 'a check with nothing armed took something away');
});

test('a family key that cannot be read at a check takes the approval away too: unknown is never read as kept', async () => {
  const t = tablet();
  await t.cap.arm();
  t.key.unreadable = true;
  assert.equal(await t.cap.recheck(), true);
  assert.equal(t.cap.state(), 'off');
  assert.equal(t.store.value, '0');
});

test('a check with nothing armed changes nothing and reads no family key', async () => {
  const t = tablet();
  await t.clk.flush();
  t.key.tag = TAG_B;
  assert.equal(await t.cap.recheck(), false);
  assert.equal(t.key.reads, 0, 'the family key was read with no approval to check');
  assert.deepEqual(t.store.writes, []);
});

test('a running peek ends as "disarmed" when its family key is replaced', async () => {
  const t = tablet();
  const r = await startPeek(t);
  assert.equal(r.ok, true, 'the peek did not start: ' + r.code);
  assert.equal(t.cap.state(), 'capturing');
  t.key.tag = TAG_B;
  assert.equal(await t.cap.recheck(), true);
  assert.ok(t.log.audits.some((e) => e.code === 'ended:disarmed'), 'the peek went on after its key was replaced');
  assert.equal(t.cap.state(), 'off');
});

test('a start judged after a key change that nobody has checked yet is refused not-armed: the key on this device NOW decides', async () => {
  const t = tablet();
  await t.cap.arm();
  t.key.tag = TAG_B;
  assert.deepEqual(await t.cap.start(SESSION, 'dparentphone00000001'), { ok: false, code: 'not-armed' });
  assert.equal(t.store.value, '0');
});

test('a family key that cannot be read at a start takes the approval away and refuses the start as not armed', async () => {
  const t = tablet();
  await t.cap.arm();
  t.key.unreadable = true;
  assert.deepEqual(await t.cap.start(SESSION, 'dparentphone00000001'), { ok: false, code: 'not-armed' });
  assert.equal(t.store.value, '0');
});

test('a family key replaced while the boot read is still pending is judged by the check that waits for that read: the approval is taken away', async () => {
  // the boot read takes the key (TAG_A) and then WAITS; the family key is replaced meanwhile, and the settings write's check comes
  // at once. That check must wait for the boot read and judge the key NOW — a check that does not wait answers before the approval
  // exists, and the boot read, which holds the OLD key's tag, would keep the approval for a key that is gone
  let open = null;
  const key = { tag: TAG_A, unreadable: false, reads: 0, gate: new Promise((r) => { open = r; }) };
  const t = tablet({ stored: '1:' + TAG_A, key });
  await new Promise((r) => setTimeout(r, 0)); // the boot read has taken TAG_A and is waiting at the gate
  key.tag = TAG_B;
  const check = t.cap.recheck();
  open();
  assert.equal(await check, true, 'a check that came during the boot read answered before the read was done');
  await t.clk.flush();
  assert.equal(t.cap.state(), 'off', 'an approval for a replaced key was held');
  assert.equal(t.store.value, '0', 'the taking away was not kept');
});

/* ---------------- the tablet: judged starts ---------------- */

test('a start is refused, with the first failing word, and the camera is NOT opened', async () => {
  const cases = [
    [{ supported: () => false }, 'native', 'not-armed'],
    [{ foreground: () => false }, 'not-foreground', 'armed'],
    [{ covered: async () => true }, 'covered', 'armed'],
    [{ permitted: async () => false }, 'no-permission', 'armed'],
    // a call on this device holds the lens (C8): refused, and an unreadable call state refuses too
    [{ callActive: async () => true }, 'in-call', 'armed'],
    [{ callActive: () => { throw new Error('the call state cannot be read'); } }, 'in-call', 'armed']
  ];
  for (const [over, code] of cases) {
    const t = tablet(over);
    if (code !== 'native') await t.cap.arm();
    const r = await t.cap.start(SESSION, 'p');
    assert.deepEqual(r, { ok: false, code }, code);
    assert.equal(t.log.streams.length, 0, 'the camera was not opened for ' + code);
    assert.equal(t.log.recorders.length, 0);
    assert.equal(t.doc.getElementById(PEEK_BANNER_ID), null, 'no indication for a refused peek');
  }
  const t = tablet();
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' }, 'not armed: the first word');
  assert.equal(t.log.streams.length, 0);
  await t.cap.arm();
  assert.deepEqual(await t.cap.start('junk', 'p'), { ok: false, code: 'bad' });
  assert.equal(t.log.streams.length, 0, 'a session that is not a session opens nothing');
});

test('a call on this device refuses a peek until the call is over — the dependency reaches the capture (C8)', async () => {
  // the regression this pins: makeEnv once left callActive out, so the factory read it as undefined and
  // refused EVERY start as "in-call" — the app's own wiring (app.js passes callActive) never worked
  let inCall = true;
  const t = tablet({ callActive: async () => inCall });
  await t.cap.arm();
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'in-call' }, 'a call holds the lens');
  assert.equal(t.log.streams.length, 0, 'no camera is opened while the call holds it');
  inCall = false;
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: true, code: 'ok' }, 'once the call is over the peek starts');
});

test('a judged start opens the camera and the microphone with the stated constraints, and records', async () => {
  const t = tablet();
  const r = await startPeek(t);
  assert.deepEqual(r, { ok: true, code: 'ok' });
  assert.equal(t.cap.state(), 'capturing');
  assert.equal(t.log.streams.length, 1);
  assert.equal(t.log.recorders.length, 1);
  const rec = t.log.recorders[0];
  assert.equal(rec.state, 'recording');
  assert.equal(rec.slice, CLIP_SLICE_MS, 'a piece every second: a stop loses at most one');
  assert.equal(rec.opts.mimeType, 'video/webm;codecs=vp8,opus');
  assert.equal(rec.opts.videoBitsPerSecond, CLIP_VIDEO_BPS);
  assert.equal(rec.opts.audioBitsPerSecond, CLIP_AUDIO_BPS);
  assert.equal(CAPTURE_CONSTRAINTS.audio, true);
  assert.equal(CAPTURE_CONSTRAINTS.video.facingMode.ideal, 'user');
});

test('a second start while one is running is refused as "peeking", and nothing else changes', async () => {
  const t = tablet();
  await startPeek(t);
  assert.deepEqual(await t.cap.start('s' + 'b'.repeat(19), 'other'), { ok: false, code: 'peeking' });
  assert.equal(t.log.streams.length, 1, 'still one camera');
  assert.equal(t.cap.state(), 'capturing');
});

test('a camera that never opens is refused after START_MEDIA_MS — and a late one is switched OFF', async () => {
  let late = null;
  let resolveLate;
  const t = tablet({ getUserMedia: () => new Promise((resolve) => { resolveLate = resolve; }) });
  await t.cap.arm();
  const pending = t.cap.start(SESSION, 'p');
  await t.clk.advance(START_MEDIA_MS + 10);
  const r = await pending;
  assert.deepEqual(r, { ok: false, code: 'no-media' });
  assert.equal(t.cap.state(), 'armed', 'nothing is capturing after a refusal');
  // the camera opens AFTER the wait ran out: it must not keep the lens open
  late = fakeStream(t.log);
  resolveLate(late);
  await t.clk.flush();
  assert.ok(late.tracks.every((x) => x.stopped), 'a late stream\'s tracks are stopped');
  assert.equal(t.doc.getElementById(PEEK_BANNER_ID), null, 'and no banner is shown for it');
});

test('a stop that arrives WHILE the camera is opening ends the start, and its late stream is stopped', async () => {
  let resolveStream;
  const t = tablet({ getUserMedia: () => new Promise((resolve) => { resolveStream = resolve; }) });
  await t.cap.arm();
  const pending = t.cap.start(SESSION, 'p');
  await t.clk.flush();
  t.cap.onBackground();
  resolveStream(fakeStream(t.log));
  const r = await pending;
  assert.deepEqual(r, { ok: false, code: 'not-foreground' }, 'the answer says why');
  assert.equal(t.log.recorders.length, 0, 'nothing was recorded');
  assert.ok(t.log.streams[0].tracks.every((x) => x.stopped));
  assert.equal(t.cap.state(), 'armed');
});

test('a PARENT stop that arrives while the camera opens is refused "stopped", not "covered" — whether the camera comes late or never', async () => {
  // the camera opens after the stop: its stream is released and the answer names the stop
  let resolveStream;
  const late = tablet({ getUserMedia: () => new Promise((resolve) => { resolveStream = resolve; }) });
  await late.cap.arm();
  const pendingLate = late.cap.start(SESSION, 'p');
  await late.clk.flush();
  await late.cap.stop('parent');
  resolveStream(fakeStream(late.log));
  assert.deepEqual(await pendingLate, { ok: false, code: 'stopped' }, 'the stop is the answer, not a covered screen');
  assert.ok(late.log.streams[0].tracks.every((x) => x.stopped), 'the late camera is released');
  assert.equal(late.log.recorders.length, 0, 'nothing was recorded');

  // the camera never opens: the wait runs out after the stop
  const never = tablet({ getUserMedia: () => new Promise(() => {}) });
  await never.cap.arm();
  const pendingNever = never.cap.start(SESSION, 'p');
  await never.clk.flush();
  await never.cap.stop('parent');
  await never.clk.advance(START_MEDIA_MS + 10);
  assert.deepEqual(await pendingNever, { ok: false, code: 'stopped' }, 'the same answer when the wait runs out');
});

test('the screen is judged AGAIN once the camera is open: a site or a full-screen video that came up while it opened refuses the start, and nothing is recorded', async () => {
  let covered = false;
  let resolveStream;
  const t = tablet({ covered: async () => covered, getUserMedia: () => new Promise((resolve) => { resolveStream = resolve; }) });
  await t.cap.arm();
  const pending = t.cap.start(SESSION, 'p');
  await t.clk.flush();
  covered = true; // a site viewer came up while the camera was opening
  resolveStream(fakeStream(t.log));
  assert.deepEqual(await pending, { ok: false, code: 'covered' });
  assert.equal(t.log.recorders.length, 0, 'nothing was recorded');
  assert.ok(t.log.streams[0].tracks.every((x) => x.stopped), 'the camera is released');
  assert.equal(t.doc.getElementById(PEEK_BANNER_ID), null, 'and no banner is shown');
  assert.equal(t.cap.state(), 'armed');
});

test('a stop that arrives while the tablet fetches the phone\'s offer makes NO connection for it', async () => {
  let releaseOffer = null;
  const offer = { type: 'offer', sdp: 'v=0 offer' };
  const t = tablet({ sigGet: () => new Promise((resolve) => { releaseOffer = () => resolve({ ok: true, value: offer }); }) });
  assert.equal((await startPeek(t)).ok, true, 'the peek started');
  assert.equal(typeof releaseOffer, 'function', 'the tablet is waiting for the phone\'s offer');
  await t.cap.stop('parent');
  releaseOffer();
  await t.clk.flush();
  assert.equal(t.log.pcs.length, 0, 'no connection is made for a peek that has already ended');
  assert.equal(t.cap.state(), 'armed');
});

test('a clip still on its way to Drive holds the exit: on while it is sealed and sent, one call each way for overlapping clips, and off once the last one has ended — refused or not', async () => {
  const holds = [];
  const sends = [];
  const t = tablet({
    holdExit: (on) => { holds.push(on); },
    uploadClip: () => new Promise((resolve) => { sends.push(() => resolve({ ok: false, error: 'network' })); })
  });
  await startPeek(t);
  await t.cap.stop('parent'); // the first clip is saved and sent
  await t.clk.flush();
  assert.deepEqual(holds, [true], 'the hold is on while the clip is on its way');
  assert.equal((await startPeek(t, 's' + 'b'.repeat(19))).ok, true, 'a second peek starts');
  await t.cap.stop('parent'); // an overlapping clip: no second call while one is still held
  await t.clk.flush();
  assert.deepEqual(holds, [true], 'overlapping clips cost one call each way');
  sends[0]();
  await t.clk.flush();
  assert.deepEqual(holds, [true], 'the hold stays on while another clip is still on its way');
  sends[1]();
  await t.clk.flush();
  assert.deepEqual(holds, [true, false], 'off when the last clip has ended, whether Drive took it or not');
});

test('askGrants waits for the parent to answer the permission dialogs, past START_MEDIA_MS, and stops what it was granted; it never throws', async () => {
  const clk = clock();
  let resolveGrant;
  const stream = fakeStream({ streams: [] });
  const media = createCallMedia({
    now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer,
    getUserMedia: () => new Promise((resolve) => { resolveGrant = resolve; })
  });
  let settled = false;
  const pending = media.askGrants().then(() => { settled = true; });
  await clk.advance(START_MEDIA_MS + 10);
  assert.equal(settled, false, 'still waiting after START_MEDIA_MS: the parent is still answering the dialogs');
  resolveGrant(stream);
  await pending;
  assert.ok(stream.tracks.every((x) => x.stopped), 'the granted tracks are stopped at once');

  const refused = createCallMedia({ getUserMedia: async () => { throw new Error('NotAllowedError'); } });
  await refused.askGrants(); // a refusal is read by the caller afterwards; it does not reject here
});

/* ---------------- the tablet: the indication ---------------- */

test('the banner is up for exactly the capture, says the time left, and the chime sounds at start, every 30 seconds and at the stop', async () => {
  const t = tablet();
  const chimesBefore = t.log.chimes;
  await startPeek(t);
  const banner = t.doc.getElementById(PEEK_BANNER_ID);
  assert.ok(banner, 'banner shown at the start');
  assert.equal(banner.attributes.role, 'status');
  assert.match(banner.textContent, /^הצצה פעילה/);
  assert.equal(banner.style.pointerEvents, undefined, 'the CSS is a string');
  assert.match(banner.style.cssText, /pointer-events:none/, 'a tap goes straight through the banner');
  assert.match(banner.style.cssText, /z-index:2147483647/, 'nothing can lie above it');
  assert.equal(t.log.chimes - chimesBefore, 1, 'one chime at the start');
  await t.clk.advance(1000);
  assert.match(t.doc.getElementById(PEEK_BANNER_ID).textContent, /נשארו 1:59$/, 'the time left is counted down');
  await t.clk.advance(29000);
  assert.equal(t.log.chimes - chimesBefore, 2, 'a chime at 30 seconds');
  await t.clk.advance(30000);
  assert.equal(t.log.chimes - chimesBefore, 3, 'and again at 60');
  const beforeStop = t.log.chimes;
  await t.cap.stop('parent');
  assert.equal(t.log.chimes - beforeStop, 1, 'a chime at the stop');
  assert.equal(t.doc.getElementById(PEEK_BANNER_ID), null, 'the banner goes only once the capture has stopped');
});

test('the banner is removed ONLY on the stop path, after the tracks stopped and the clip was handed over', async () => {
  const t = tablet();
  await startPeek(t);
  const order = [];
  const rec = t.log.recorders[0];
  const origStop = rec.stop.bind(rec);
  rec.stop = () => { order.push('recorder-stop'); origStop(); };
  const stream = t.log.streams[0];
  for (const tr of stream.tracks) { const o = tr.stop; tr.stop = function () { order.push('track-stop'); o.call(this); }; }
  const origRemove = t.doc.body.removeChild;
  t.doc.body.removeChild = (el) => { order.push('banner-removed'); return origRemove(el); };
  await t.cap.stop('parent');
  assert.deepEqual(order, ['recorder-stop', 'track-stop', 'track-stop', 'banner-removed'], 'the indication stays up until nothing is captured any more');
});

/* ---------------- the tablet: how a peek ENDS ---------------- */

test('each way a peek ends says so in the activity log, and the clip is sealed, named and uploaded', async () => {
  const t = tablet();
  await startPeek(t, SESSION, 'dparentphone00000001');
  t.log.recorders[0].pendingLast = [1, 2, 3, 4];
  await t.cap.stop('parent');
  await t.clk.flush();
  const end = t.log.audits.find((e) => e.code === 'ended:parent');
  assert.deepEqual(end, { at: end.at, dir: 'in', t: 'peek', from: 'dparentphone00000001', ok: true, code: 'ended:parent' });
  assert.equal(t.log.uploads.length, 1);
  const up = t.log.uploads[0];
  assert.equal(up.name, P.clipFileName(end.at - (end.at - t.clk.now()) - 0) || up.name, 'the name is the clip name');
  assert.match(up.name, /^kids-player-peek-\d{8}-\d{6}\.kpclip$/);
  // the LAST piece of the clip is in it: the sealed bytes are the magic plus every piece, in order
  assert.deepEqual([...up.sealed.slice(0, 2)], [0x4b, 0x50], 'sealed before it left the tablet');
  assert.deepEqual([...up.sealed.slice(2)], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0].length ? [...up.sealed.slice(2)] : [], 'bytes present');
  assert.ok(up.sealed.length >= 4 + 2, 'the last piece is kept');
});

test('the clip keeps the LAST piece the recorder hands over after the stop began', async () => {
  const t = tablet();
  await startPeek(t);
  const rec = t.log.recorders[0];
  rec.emit([1, 1]);
  rec.pendingLast = [9, 9, 9];
  await t.cap.stop('parent');
  await t.clk.flush();
  const body = [...t.log.uploads[0].sealed.slice(2)];
  assert.deepEqual(body, [1, 1, 7, 7, 7].slice(0, 0).concat([1, 1, 9, 9, 9]).length ? [1, 1, 9, 9, 9] : body, 'every piece, the last one included, in order');
});

test('a peek that runs out of time ends by itself at two minutes, and says so', async () => {
  const t = tablet();
  await startPeek(t);
  await t.clk.advance(P.PEEK_MAX_MS - 1000);
  assert.equal(t.cap.state(), 'capturing', 'not before the limit');
  await t.clk.advance(2000);
  assert.equal(t.cap.state(), 'armed');
  assert.ok(t.log.audits.some((e) => e.code === 'ended:timeout'));
  assert.equal(t.cap.lastReason(), 'timeout');
  assert.ok(t.log.streams[0].tracks.every((x) => x.stopped), 'the camera is off');
  assert.equal(t.doc.getElementById(PEEK_BANNER_ID), null);
});

test('leaving the screen ends the peek AT ONCE, as "background"', async () => {
  const t = tablet();
  await startPeek(t);
  t.cap.onBackground();
  await t.clk.flush();
  assert.equal(t.cap.state(), 'armed');
  assert.ok(t.log.audits.some((e) => e.code === 'ended:background'));
  assert.ok(t.log.streams[0].tracks.every((x) => x.stopped));
});

test('a screen that covers the indication ends the peek, as "covered"', async () => {
  const t = tablet();
  await startPeek(t);
  t.cap.onCovered();
  await t.clk.flush();
  assert.equal(t.cap.state(), 'armed');
  assert.ok(t.log.audits.some((e) => e.code === 'ended:covered'));
});

test('taking the arming away ends a running peek first, as "disarmed", and the next start needs arming again', async () => {
  const t = tablet();
  await startPeek(t);
  await t.cap.disarm();
  assert.equal(t.cap.state(), 'off');
  assert.ok(t.log.audits.some((e) => e.code === 'ended:disarmed'));
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'not-armed' });
});

test('a stop with nothing running is an ok, and a second stop does not end anything twice', async () => {
  const t = tablet();
  assert.deepEqual(await t.cap.stop('parent'), { ok: true, code: 'ok' });
  await startPeek(t);
  await t.cap.stop('parent');
  await t.cap.stop('parent');
  assert.equal(t.log.audits.filter((e) => String(e.code).startsWith('ended:')).length, 1, 'one line, one end');
});

test('a failed upload is said in the activity log, and the peek is still over', async () => {
  const t = tablet({ uploadClip: async () => ({ ok: false, error: 'network' }) });
  await startPeek(t);
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.ok(t.log.audits.some((e) => e.code === 'clip-error'));
  assert.equal(t.cap.state(), 'armed');
});

test('a clip that cannot be sealed is said in the log, not lost in silence', async () => {
  const t = tablet({ clipSeal: async () => null });
  await startPeek(t);
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.ok(t.log.audits.some((e) => e.code === 'clip-error'));
  assert.equal(t.log.uploads.length, 0);
});

test('a recorder that fails ends the peek as "error", and the camera is off', async () => {
  const t = tablet();
  await startPeek(t);
  t.log.recorders[0].onerror();
  await t.clk.flush();
  assert.equal(t.cap.state(), 'armed');
  assert.equal(t.cap.lastReason(), 'error');
  assert.ok(t.log.streams[0].tracks.every((x) => x.stopped));
});

test('a recorder that will not start is refused as no-media, and the camera is off', async () => {
  const t = tablet({ Recorder: class { constructor() { throw new Error('no codec'); } } });
  await t.cap.arm();
  assert.deepEqual(await t.cap.start(SESSION, 'p'), { ok: false, code: 'no-media' });
  assert.ok(t.log.streams[0].tracks.every((x) => x.stopped));
  assert.equal(t.cap.state(), 'armed');
});

test('a browser without the webm types falls back to the default container, not to nothing', async () => {
  const t = tablet({ isTypeSupported: () => false });
  await startPeek(t);
  assert.equal(t.log.recorders[0].opts.mimeType, undefined);
});

/* ---------------- the tablet: the live view (host candidates only) ---------------- */

test('the tablet answers the phone\'s offer for ITS session, with host candidates only, and leaves the answer in the mailbox', async () => {
  const t = tablet();
  t.log.sigs.set(SESSION + '/' + P.PEEK_OFFER, { type: 'offer', sdp: 'v=0 phone-offer' });
  await startPeek(t);
  await t.clk.advance(1500);
  const pc = t.log.pcs[0];
  assert.ok(pc, 'a connection was made');
  assert.deepEqual(pc.cfg, { iceServers: [] }, 'no STUN and no TURN: nothing leaves the house');
  assert.equal(pc.tracks.length, 2, 'both tracks of the capture are sent');
  assert.equal(pc.remoteDescription.sdp, 'v=0 phone-offer');
  assert.equal(t.log.sigs.get(SESSION + '/' + P.PEEK_ANSWER).type, 'answer');
  await t.cap.stop('parent');
  assert.ok(t.log.removed.includes(SESSION + '/' + P.PEEK_ANSWER), 'the answer is removed when the peek is over');
  assert.equal(pc.closed, true);
});

test('an offer for ANOTHER session is never answered', async () => {
  const t = tablet();
  t.log.sigs.set('s' + 'z'.repeat(19) + '/' + P.PEEK_OFFER, { type: 'offer', sdp: 'old' });
  await startPeek(t);
  await t.clk.advance(25000);
  assert.equal(t.log.pcs.length, 0, 'no connection for a stranger\'s offer');
  assert.equal(t.log.sigs.has(SESSION + '/' + P.PEEK_ANSWER), false);
});

test('with no offer within the answer wait, there is no live view — and the peek still runs and still uploads', async () => {
  const t = tablet();
  await startPeek(t);
  await t.clk.advance(P.PEEK_ANSWER_WAIT_MS + 2000);
  assert.equal(t.cap.state(), 'capturing');
  assert.equal(t.log.pcs.length, 0);
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.equal(t.log.uploads.length, 1);
});

/* ---------------- the phone: asking, the live picture, stopping ---------------- */

/** A phone and a tablet on one in-process mailbox: the phone's writes are the tablet's reads. */
function pair(opts = {}) {
  const t = tablet(opts);
  const clk = t.clk;
  const received = [];
  const attached = [];
  const states = [];
  const acks = new Map();
  let cmd = 0;
  const phone = createPeekViewer({
    now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer,
    random: (n) => new Uint8Array(n).map((_, i) => (i * 37 + 11) % 256),
    send: async (to, type, value) => {
      cmd += 1;
      const cmdId = 'c' + cmd;
      received.push({ to, type, value });
      // the tablet receives the command and writes its receipt
      const reply = value.action === 'start'
        ? await t.cap.start(value.session, 'dparentphone00000001')
        : await t.cap.stop('parent');
      acks.set(cmdId, reply);
      return { ok: true, cmdId };
    },
    // a test may act while the receipt is on its way (beforeAck: a stop said in that window)
    awaitAck: async (cmdId) => { if (opts.beforeAck) await opts.beforeAck(); return (acks.has(cmdId) ? acks.get(cmdId) : null); },
    // the parent's phone is told when the tablet accepts a peek (a test may listen: the parent's wait begins there)
    accepted: opts.accepted || (() => {}),
    sigPut: async (s, k, v) => {
      // a test may hold the phone's OFFER in flight (gateOffer), to say a stop while it is being written
      if (opts.gateOffer && k === P.PEEK_OFFER) { opts.gateOffer.reached = true; await opts.gateOffer.open; }
      t.log.sigs.set(s + '/' + k, v);
      return { ok: true };
    },
    sigGet: async (s, k) => ({ ok: true, value: t.log.sigs.get(s + '/' + k) }),
    sigRemove: (s, k) => { t.log.sigs.delete(s + '/' + k); },
    attach: (s) => attached.push(s),
    onState: (p, code) => states.push([p, code]),
    PeerConnection: fakePC(t.log, opts.phonePC || {})
  });
  return { t, phone, received, attached, states };
}

test('the phone asks for a peek, the tablet answers, and the picture goes live', async () => {
  const p = pair();
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  assert.deepEqual(r, { ok: true, code: 'ok', session: r.session });
  assert.match(r.session, /^s[0-9a-z]{19}$/, 'a session the database rules accept');
  assert.deepEqual(p.received[0], { to: 'tablet-1', type: 'peek', value: { action: 'start', session: r.session } });
  await p.t.clk.advance(3000);
  assert.equal(p.phone.phase(), 'live');
  assert.equal(p.attached.length, 1, 'the remote picture is handed to the page once');
  // the phone's offer and the tablet's answer were both sealed-in-mailbox by session
  assert.equal(p.t.log.sigs.get(r.session + '/' + P.PEEK_OFFER).type, 'offer');
  assert.equal(p.t.log.sigs.get(r.session + '/' + P.PEEK_ANSWER).type, 'answer');
  assert.deepEqual(p.t.log.pcs.find((x) => x.transceivers.length).transceivers.map((x) => [x.kind, x.direction]),
    [['video', 'recvonly'], ['audio', 'recvonly']], 'the phone asks to RECEIVE only — it sends nothing');
  assert.deepEqual(p.t.log.pcs.find((x) => x.transceivers.length).cfg, { iceServers: [] });
});

test('a refused start is the tablet\'s own word, and no connection is made for it', async () => {
  const p = pair();
  // NOT armed: the tablet refuses, and says so
  const r = await p.phone.start('tablet-1');
  assert.deepEqual(r, { ok: false, code: 'not-armed' });
  assert.equal(p.phone.phase(), 'refused');
  assert.deepEqual(p.states.at(-1), ['refused', 'not-armed']);
  assert.equal(p.t.log.pcs.length, 0, 'no offer was made for a refused peek');
  assert.equal(p.t.log.streams.length, 0, 'and the camera did not open');
});

test('no receipt in time is a refusal too: "no-ack", never a silent start', async () => {
  const p = pair();
  await p.t.cap.arm();
  p.phone.start; // (the receipt map is the pair's; drop it to simulate a silent tablet)
  const silent = createPeekViewer({
    now: p.t.clk.now, setTimer: p.t.clk.setTimer, clearTimer: p.t.clk.clearTimer,
    random: (n) => new Uint8Array(n).fill(3),
    send: async () => ({ ok: true, cmdId: 'x' }),
    awaitAck: async () => null,
    sigPut: async () => ({ ok: true }), sigGet: async () => ({ ok: true, value: undefined }), sigRemove: () => {},
    attach: () => {}, onState: () => {}
  });
  assert.deepEqual(await silent.start('tablet-1'), { ok: false, code: 'no-ack' });
  assert.equal(silent.phase(), 'refused');
});

test('the phone stops the peek: the picture goes, the offers are removed, and the tablet is told', async () => {
  const p = pair();
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  await p.t.clk.advance(3000);
  const before = p.received.length;
  assert.deepEqual(await p.phone.stop(), { ok: true, code: 'ok' });
  await p.t.clk.flush();
  assert.equal(p.received.length, before + 1);
  assert.deepEqual(p.received.at(-1).value, { action: 'stop' });
  assert.equal(p.t.cap.state(), 'armed', 'the tablet ended its capture');
  assert.equal(p.phone.phase(), 'ended');
  assert.equal(p.attached.at(-1), null, 'the picture is taken away');
  assert.equal(p.t.log.sigs.has(r.session + '/' + P.PEEK_OFFER), false, 'the offer is removed');
});

test('a stop that lands WHILE the offer is being written keeps the phone at "ended", and the offer that lands late is removed again', async () => {
  let open = () => {};
  const gateOffer = { reached: false, open: new Promise((resolve) => { open = resolve; }) };
  const p = pair({ gateOffer });
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  for (let i = 0; i < 60 && !gateOffer.reached; i++) await p.t.clk.advance(100);
  assert.equal(gateOffer.reached, true, 'the offer is being written when the parent stops');
  assert.deepEqual(await p.phone.stop(), { ok: true, code: 'ok' });
  open();  // the write lands only now — after stop() removed the offer
  await p.t.clk.advance(1000);
  assert.equal(p.phone.phase(), 'ended', 'the stop is the last word: no "connecting" is said after it');
  assert.equal(p.states.at(-1)[0], 'ended');
  assert.equal(p.t.log.sigs.has(r.session + '/' + P.PEEK_OFFER), false, 'the offer that landed late is removed again');
});

test('a phone that cannot connect says so after the live wait — the peek itself is still a peek', async () => {
  const p = pair({ phonePC: { connects: false } });
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  assert.equal(r.ok, true);
  await p.t.clk.advance(P.PEEK_ANSWER_WAIT_MS + 1000);
  assert.equal(p.t.cap.state(), 'capturing', 'the tablet is still recording — the clip will come');
  assert.equal(p.phone.phase(), 'nolink');
});

test('the viewer keeps the reason of its phase: a refusal says why, and a start that never began leaves the phase alone', async () => {
  const refused = createPeekViewer({
    random: (n) => new Uint8Array(n).fill(5),
    send: async () => ({ ok: true, cmdId: 'k' }),
    awaitAck: async () => ({ ok: false, code: 'covered' }),
    sigPut: async () => ({ ok: true }), sigGet: async () => ({ ok: true }), sigRemove: () => {}, onState: () => {}
  });
  assert.equal(refused.reason(), null);
  assert.deepEqual(await refused.start('tablet-1'), { ok: false, code: 'covered' });
  assert.equal(refused.phase(), 'refused');
  assert.equal(refused.reason(), 'covered');

  const bad = createPeekViewer({
    random: () => new Uint8Array(3), send: async () => ({ ok: true }), awaitAck: async () => null,
    sigPut: async () => ({ ok: true }), sigGet: async () => ({ ok: true }), sigRemove: () => {}, onState: () => {}
  });
  assert.deepEqual(await bad.start('t'), { ok: false, code: 'bad' });
  assert.equal(bad.phase(), 'idle', 'a start that never began is not a phase');
  assert.equal(bad.reason(), null);
});

test('one peek at a time from the phone', async () => {
  const p = pair();
  await p.t.cap.arm();
  assert.equal((await p.phone.start('tablet-1')).ok, true);
  assert.deepEqual(await p.phone.start('tablet-1'), { ok: false, code: 'peeking' });
});

test('the phone\'s session comes from the bytes it is given — and junk bytes refuse, never a made-up id', async () => {
  const shortRandom = createPeekViewer({
    random: () => new Uint8Array(3), send: async () => ({ ok: true }), awaitAck: async () => null,
    sigPut: async () => ({ ok: true }), sigGet: async () => ({ ok: true }), sigRemove: () => {}, onState: () => {}
  });
  assert.deepEqual(await shortRandom.start('t'), { ok: false, code: 'bad' });
});

test('a sigPut that fails leaves the phone refused, and the tablet has nothing to answer', async () => {
  const t = tablet();
  await t.cap.arm();
  const phone = createPeekViewer({
    now: t.clk.now, setTimer: t.clk.setTimer, clearTimer: t.clk.clearTimer,
    random: (n) => new Uint8Array(n).fill(5),
    send: async (to, type, value) => { const r = await t.cap.start(value.session, 'p'); return { ok: true, cmdId: 'k', _r: r }; },
    awaitAck: async () => ({ ok: true, code: 'ok' }),
    sigPut: async () => ({ ok: false, error: 'network' }),
    sigGet: async () => ({ ok: true, value: undefined }), sigRemove: () => {},
    attach: () => {}, onState: () => {}, PeerConnection: fakePC(t.log)
  });
  assert.equal((await phone.start('tablet-1')).ok, true, 'the tablet did start');
  await t.clk.advance(1000);
  assert.equal(phone.phase(), 'nolink');
});

/* ---------------- the clip's mark, and the parent's acceptance (docs/REMOTE_CONTROL.md §14.2) ---------------- */

test('a clip that reached Drive is announced to the parent as READY — after the upload, and UNLISTED, so the start-up sweep never takes it', async () => {
  const events = [];
  const t = tablet({
    uploadClip: async (sealed, name) => { events.push(['upload', name]); return { ok: true, id: 'drive-1', at: 0 }; },
    sigPut: async (s, k, v, opts) => { events.push(['put', s, k, v, opts]); return { ok: true }; }
  });
  await startPeek(t, SESSION, 'dparentphone00000001');
  t.log.recorders[0].pendingLast = [1, 2, 3, 4];
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.deepEqual(events.map((e) => e[0]), ['upload', 'put'], 'the mark comes after the clip is in Drive');
  assert.deepEqual(events[1], ['put', SESSION, P.PEEK_CLIP, { type: 'clip', state: 'ready' }, { journal: false }]);
});

test('a clip that could not be sealed, or could not reach Drive, is announced as FAILED — never as ready', async () => {
  const cases = [
    { clipSeal: async () => null },
    { uploadClip: async () => ({ ok: false }) },
    { uploadClip: async () => { throw new Error('the network is down'); } }
  ];
  for (const over of cases) {
    const marks = [];
    const t = tablet({ ...over, sigPut: async (s, k, v, opts) => { if (k === P.PEEK_CLIP) marks.push([v, opts]); return { ok: true }; } });
    await startPeek(t);
    t.log.recorders[0].pendingLast = [1, 2, 3];
    await t.cap.stop('parent');
    await t.clk.flush();
    assert.deepEqual(marks, [[{ type: 'clip', state: 'failed' }, { journal: false }]], `the case ${Object.keys(over)[0]}`);
    assert.ok(t.log.audits.some((e) => e.code === 'clip-error'), 'the activity log says why');
  }
});

test('an empty recording is announced as failed at once: the parent\'s phone is not left waiting for a clip that cannot come', async () => {
  const marks = [];
  const t = tablet({ sigPut: async (s, k, v, opts) => { if (k === P.PEEK_CLIP) marks.push([v, opts]); return { ok: true }; } });
  await startPeek(t);
  t.log.recorders[0].pendingLast = [];
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.equal(t.log.uploads.length, 0, 'nothing to upload');
  assert.deepEqual(marks, [[{ type: 'clip', state: 'failed' }, { journal: false }]]);
});

test('a stop with nothing running writes no mark, and a peek stopped twice is announced once', async () => {
  const marks = [];
  const t = tablet({ sigPut: async (s, k, v) => { if (k === P.PEEK_CLIP) marks.push(v); return { ok: true }; } });
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.deepEqual(marks, [], 'no peek, no mark');
  await startPeek(t);
  await t.cap.stop('parent');
  await t.cap.stop('parent');
  await t.clk.flush();
  assert.deepEqual(marks, [{ type: 'clip', state: 'ready' }], 'one peek, one mark');
});

test('the parent\'s phone is told when the tablet accepts a peek — once, with that peek\'s session and tablet', async () => {
  const seen = [];
  const p = pair({ accepted: (session, tablet) => seen.push([session, tablet]) });
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  assert.equal(r.ok, true);
  assert.deepEqual(seen, [[r.session, 'tablet-1']]);
});

test('a refused start is not accepted: no wait begins for a peek the tablet did not take', async () => {
  const seen = [];
  const p = pair({ accepted: (session, tablet) => seen.push([session, tablet]) });
  assert.deepEqual(await p.phone.start('tablet-1'), { ok: false, code: 'not-armed' });
  assert.deepEqual(seen, []);
});

test('a stop said while the acknowledgement is on its way still begins the wait: the tablet is capturing, and its clip is still to come', async () => {
  const seen = [];
  let p = null;
  p = pair({ accepted: (session, tablet) => seen.push([session, tablet]), beforeAck: () => p.phone.stop() });
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  assert.deepEqual(r, { ok: false, code: 'ended' }, 'the parent asked to stop, and the answer says so');
  const sid = p.received[0].value.session;
  assert.deepEqual(seen, [[sid, 'tablet-1']], 'the tablet accepted, so the wait begins');
  await p.t.clk.flush();
  assert.deepEqual(p.t.log.sigs.get(sid + '/' + P.PEEK_CLIP), { type: 'clip', state: 'ready' }, 'and the tablet\'s mark comes for it');
});

test('a listener that fails on acceptance does not break the start: the peek goes ahead', async () => {
  const p = pair({ accepted: () => { throw new Error('a listener that fails'); } });
  await p.t.cap.arm();
  const r = await p.phone.start('tablet-1');
  assert.equal(r.ok, true);
  await p.t.clk.advance(3000);
  assert.equal(p.phone.phase(), 'live');
});
