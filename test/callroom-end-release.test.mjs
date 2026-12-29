// callroom-end-release.test.mjs — a call's END leaves nothing behind on either device, whatever ended it. The room
// (callroom.js) over two devices and one address with no device at it, on one mailbox and one fake clock. Each lens is a
// set of fake tracks that the media stops when the share closes it; each peer link records its close. Pinned here, on
// every end path: the top banner ("מתקשר…", "מתחבר…") is cleared once the room is idle (it used to stay up after a call
// that ended by itself), the call screen and the ring card are down, every camera and microphone track is stopped, and
// every peer link is closed. Also pinned: a camera that opens AFTER the call ended is stopped at once. The real WebRTC
// stack and the device's own indicator are device items (docs/TESTING.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallRoom } from '../www/js/callroom.js';
import { CALL_RING_MS } from '../www/js/calllogic.js';
import { CALL_POLL_MS, CALL_LIVE_POLL_MS } from '../www/js/callsession.js';

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

function fakeClock() {
  let t = 1000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => { const i = ++seq; timers.set(i, { at: t + ms, fn }); return i; },
    clearTimeout: (i) => { timers.delete(i); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [i, x] of timers) if (x.at <= end && (!next || x.at < next[1].at || (x.at === next[1].at && i < next[0]))) next = [i, x];
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
        await flush();
      }
      t = end;
      await flush();
    }
  };
}

/** A deterministic bit stream (xorshift32), one per device. */
function prng(seed) {
  let x = (seed * 2654435761) >>> 0 || 1;
  return (n) => Uint8Array.from({ length: n }, () => {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    return x & 255;
  });
}

const A = 'd' + 'a'.repeat(19);
const B = 'd' + 'b'.repeat(19);
const ABSENT = 'd' + 'e'.repeat(19); // no device answers at this address: "no tablet available"
const STATUS = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true };

function world() {
  const clock = fakeClock();
  const store = new Map();
  const offers = new Map();
  const devices = new Map();
  let offerSeq = 0;
  const sig = {
    async put(s, k, v) { store.set(s + '/' + k, JSON.parse(JSON.stringify(v))); return { ok: true }; },
    async get(s, k) { return { ok: true, value: store.get(s + '/' + k) }; },
    remove(s, k) { store.delete(s + '/' + k); }
  };
  /** The route of a `call` command: the target's room judges it, and its code is the answer (no device → no-ack). */
  async function send(from, to, type, value) {
    const dev = devices.get(to);
    if (!dev || type !== 'call' || !value || typeof value !== 'object') return { ok: false, code: 'no-ack' };
    if (value.action === 'ring') {
      const code = await dev.room.ring(from, value);
      return code ? { ok: false, code } : { ok: true, code: 'ok' };
    }
    if (value.action === 'cancel') {
      const code = dev.room.cancelRing(value.session, from);
      return code ? { ok: false, code } : { ok: true, code: 'ok' };
    }
    return { ok: false, code: 'bad' };
  }
  /** A peer link: the caller's offer is registered, the callee's answer links it, and both connect when the answer is read. */
  function makePeer(dev) {
    const p = {
      owner: dev.id, closed: false, other: null, up: false, connectedCbs: [],
      async offer() { await flush(); const sdp = 'offer#' + (++offerSeq); offers.set(sdp, p); return sdp; },
      async answer(sdp) {
        await flush();
        const caller = offers.get(sdp);
        if (!caller) throw new Error('no offer ' + sdp);
        caller.other = p;
        p.other = caller;
        return 'answer:' + sdp;
      },
      async acceptAnswer(sdp) {
        await flush();
        if (!p.other || typeof sdp !== 'string' || !sdp.startsWith('answer:')) throw new Error('bad answer');
        p.connect();
        p.other.connect();
      },
      onConnected(cb) { p.connectedCbs.push(cb); },
      onClosed() {},
      onRemoteStream() {},
      onMessage() {},
      send() { return true; },
      close() { p.closed = true; },
      setFilterCss() { return true; },
      connect() { if (p.up) return; p.up = true; for (const f of p.connectedCbs) f(); }
    };
    return p;
  }
  function add(id) {
    const dev = {
      id, room: null, banner: '', showing: false, ringing: false,
      lens: null, tracks: [], peers: [], holdCamera: false, refuseCamera: false, releaseCamera: null
    };
    const ui = {
      setBanner: (t) => { dev.banner = t; },
      showCall: () => { dev.showing = true; },
      hideCall: () => { dev.showing = false; },
      showRing: () => { dev.ringing = true; },
      hideRing: () => { dev.ringing = false; },
      attachLocal() {}, attachRemote() {}, addChat() {}, showReaction() {}, stopNativeRing() {}
    };
    const media = {
      openLens() {
        if (dev.refuseCamera) return Promise.reject(new Error('NotAllowedError'));
        const open = () => {
          const s = { tracks: [{ kind: 'video', live: true, stop() { this.live = false; } }, { kind: 'audio', live: true, stop() { this.live = false; } }] };
          dev.tracks.push(...s.tracks);
          dev.lens = s;
          return s;
        };
        if (dev.holdCamera) return new Promise((resolve) => { dev.releaseCamera = () => resolve(open()); });
        return Promise.resolve(open());
      },
      closeLens() {
        if (dev.lens) for (const t of dev.lens.tracks) t.stop();
        dev.lens = null;
      },
      createPeer() { const p = makePeer(dev); dev.peers.push(p); return p; },
      setMuted() {}, setLook() {}, setFilterCss() { return true; },
      quality: () => ({ level: 0, bubble: '', why: null }), onQuality() {}
    };
    dev.room = createCallRoom({
      media,
      sig,
      send: (to, type, value) => send(id, to, type, value),
      clock: { now: () => clock.now(), setTimeout: (fn, ms) => clock.setTimeout(fn, ms), clearTimeout: (i) => clock.clearTimeout(i) },
      log: () => {},
      ui,
      status: async () => STATUS,
      wakeFor: null,
      selfName: () => 'Dev-' + id.slice(-1),
      selfId: () => id,
      random: prng(id.charCodeAt(1)),
      mayDial: () => true,
      locked: () => false
    });
    devices.set(id, dev);
    return dev;
  }
  return { clock, add };
}

/** Nothing of the call is left on this device: the room is idle, the screens are down, the media is released. */
function assertEnded(dev, label) {
  assert.equal(dev.room.isActive(), false, label + ': the room is idle');
  assert.equal(dev.banner, '', label + ': the top banner is cleared (it kept "מתקשר…" before the fix)');
  assert.equal(dev.showing, false, label + ': the call screen is hidden');
  assert.equal(dev.ringing, false, label + ': no ring card is up');
  assert.deepEqual(dev.tracks.filter((t) => t.live).map((t) => t.kind), [], label + ': no camera or microphone track is live');
  assert.equal(dev.lens, null, label + ': no lens is held');
  assert.equal(dev.peers.filter((p) => !p.closed).length, 0, label + ': no peer link is open');
}

test('no tablet at that address: the call ends, the banner clears, the camera is released', async () => {
  const w = world();
  const a = w.add(A);
  const r = await a.room.dial({ deviceId: ABSENT, name: 'nobody' });
  await w.clock.advance(20000);
  assert.equal(r.ok, false);
  assertEnded(a, 'caller');
});

test('the caller hangs up while the callee still rings: both ends are clean', async () => {
  const w = world();
  const a = w.add(A);
  const b = w.add(B);
  await a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(1500);
  assert.equal(b.ringing, true, 'the callee shows its ring card first');
  await a.room.hangup('hangup');
  await w.clock.advance(5000);
  assertEnded(a, 'caller');
  assertEnded(b, 'callee');
});

test('nobody answers: both sides time out and are clean', async () => {
  const w = world();
  const a = w.add(A);
  const b = w.add(B);
  await a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(CALL_RING_MS + 2000);
  assertEnded(a, 'caller');
  assertEnded(b, 'callee');
});

test('the callee declines: both sides are clean', async () => {
  const w = world();
  const a = w.add(A);
  const b = w.add(B);
  await a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(1500);
  await b.room.decline();
  await w.clock.advance(CALL_POLL_MS * 4);
  assertEnded(a, 'caller');
  assertEnded(b, 'callee');
});

test('a connected call ended by the caller: both sides are clean', async () => {
  const w = world();
  const a = w.add(A);
  const b = w.add(B);
  await a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(1500);
  await b.room.accept();
  await w.clock.advance(CALL_POLL_MS * 2);
  assert.equal(a.room.snapshot().state, 'live', 'the call is live before the hang-up');
  await a.room.hangup('hangup');
  await w.clock.advance(CALL_LIVE_POLL_MS * 3);
  assertEnded(a, 'caller');
  assertEnded(b, 'callee');
});

test('a connected call ended by the callee: both sides are clean', async () => {
  const w = world();
  const a = w.add(A);
  const b = w.add(B);
  await a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(1500);
  await b.room.accept();
  await w.clock.advance(CALL_POLL_MS * 2);
  assert.equal(a.room.snapshot().state, 'live', 'the call is live before the hang-up');
  await b.room.hangup('hangup');
  await w.clock.advance(CALL_LIVE_POLL_MS * 3);
  assertEnded(a, 'caller');
  assertEnded(b, 'callee');
});

test('the caller hangs up while its camera is still opening: the late camera is stopped at once', async () => {
  const w = world();
  const a = w.add(A);
  const b = w.add(B);
  a.holdCamera = true;
  const pending = a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(10);
  await a.room.hangup('hangup');
  assert.equal(a.room.isActive(), false, 'the call has ended while the camera is still opening');
  a.releaseCamera();
  await pending;
  await w.clock.advance(100);
  assertEnded(a, 'caller');
  assertEnded(b, 'callee');
});

test('a refused camera at the dial: the call ends clean', async () => {
  const w = world();
  const a = w.add(A);
  a.refuseCamera = true;
  const r = await a.room.dial({ deviceId: B, name: 'Dev-b' });
  await w.clock.advance(1000);
  assert.equal(r.ok, false);
  assertEnded(a, 'caller');
});
