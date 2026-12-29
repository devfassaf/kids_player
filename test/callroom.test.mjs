// callroom.test.mjs — the group call's controller (callroom.js, docs/REMOTE_CONTROL.md §14.4) over an in-process mesh of
// up to five devices. The pairs are the REAL callsession controllers; the mailbox is one shared Map, the clock is one
// fake clock, and every effect (the camera, the peer link, the route of a ring, the screens) is a fake. Pinned here: who
// may join and who dials whom after a join, one camera for every pair, the mute and the request to speak, the rest break,
// the look and the quality bubble, and every refusal. The real media is a device item (docs/TESTING.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallRoom, createLensShare } from '../www/js/callroom.js';
import { ASK_MS } from '../www/js/callroomlogic.js';
import { QUALITY_BUBBLE } from '../www/js/callquality.js';
import { CALL_EMOJI } from '../www/js/calllogic.js';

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

const DEV_IDS = ['a', 'b', 'c', 'e', 'f'].map((ch) => 'd' + ch.repeat(19));
const SESSION = 's' + 'z'.repeat(19);
const SESSION_RE = /^s[0-9a-z]{19}$/;

/** A deterministic bit stream (xorshift32): each device, and each call of one device, draws different bytes. */
function prng(seed) {
  let x = (seed * 2654435761) >>> 0 || 1;
  return (n) => Uint8Array.from({ length: n }, () => {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    return x & 255;
  });
}

/** A mesh of devices, one room each, on one mailbox and one clock. */
function mesh(names) {
  const clock = fakeClock();
  const store = new Map();
  const offers = new Map();
  const byId = new Map();
  let offerSeq = 0;
  const sig = {
    async put(s, k, v) { store.set(s + '/' + k, JSON.parse(JSON.stringify(v))); return { ok: true }; },
    async get(s, k) { return { ok: true, value: store.get(s + '/' + k) }; },
    remove(s, k) { store.delete(s + '/' + k); }
  };
  /** The route of a `call` command, as the engine delivers it: the target's room judges it, the answer is its code. */
  async function route(from, to, type, value) {
    const dev = byId.get(to);
    if (!dev || type !== 'call' || !value || typeof value !== 'object') return { ok: false, code: 'not-found' };
    if (value.action === 'ring') {
      const code = await dev.room.ring(from, value);
      dev.ringed = (dev.ringed || 0) + 1; // C1: how many rings this device's room has answered (the room object is frozen)
      dev.ringedFrom = { ...(dev.ringedFrom || {}), [from]: ((dev.ringedFrom || {})[from] || 0) + 1 }; // … and from whom: the C1 test reads the ring one device sends
      return code ? { ok: false, code } : { ok: true, code: 'ok' };
    }
    if (value.action === 'cancel') {
      const code = dev.room.cancelRing(value.session, from);
      return code ? { ok: false, code } : { ok: true, code: 'ok' };
    }
    if (value.action === 'mute') {
      // the member's room takes the mute by its session (the same call a local tap makes); the parent-only judgment is
      // app.js's remoteCallCommand, pinned by test/callgroup-wiring.test.mjs, not the rig's
      const code = dev.room.mute(value.session);
      return code ? { ok: false, code } : { ok: true, code: 'ok' };
    }
    return { ok: false, code: 'bad' };
  }
  /** A data-channel peer: its offer is registered, its answer links it to the caller's peer, and both connect on the answer. */
  function makePeer(dev) {
    const cbs = { connected: [], closed: [], remote: [], message: [] };
    let connected = false;
    const p = {
      owner: dev, other: null, closes: 0, filters: [],
      async offer() {
        await flush();
        const sdp = 'offer#' + (++offerSeq);
        offers.set(sdp, p);
        return sdp;
      },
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
      onConnected(cb) { cbs.connected.push(cb); },
      onClosed(cb) { cbs.closed.push(cb); },
      onRemoteStream(cb) { cbs.remote.push(cb); },
      onMessage(cb) { cbs.message.push(cb); },
      send(m) {
        // a refused send (the test's own knob) is not delivered, and says so
        if (dev.failSends > 0) { dev.failSends--; return false; }
        if (p.other) p.other.deliver(m);
        return true;
      },
      close() { p.closes++; },
      // the room's look reaches the lens through the media (callroom.js setFilterCss); a link that is told a filter records it
      setFilterCss(css) { p.filters.push(css); },
      connect() { if (connected) return; connected = true; for (const f of cbs.connected) f(); },
      // a stream of the other device arrives on this link (the pair's onRemoteStream, callsession.js)
      emitRemote(s) { for (const f of cbs.remote) f(s); },
      deliver(m) { for (const f of cbs.message) f(m); }
    };
    return p;
  }
  const until = async (cond, what) => {
    for (let i = 0; i < 200 && !cond(); i++) await clock.advance(250);
    assert.ok(cond(), 'never happened: ' + what);
  };
  const devs = names.map((name, i) => {
    const id = DEV_IDS[i];
    const dev = {
      name, id, opens: 0, closes: 0, bubble: '', failSends: 0, mutes: [], sent: [], looks: [], allPeers: [], log: [], qualityCb: null,
      locked: false,
      status: { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true }
    };
    const rec = (k) => (...a) => { dev.log.push([k, ...a]); };
    const ui = {
      setBanner: rec('setBanner'), showCall: rec('showCall'), hideCall: rec('hideCall'),
      showRing: rec('showRing'), hideRing: rec('hideRing'), attachLocal: rec('attachLocal'),
      attachRemote: rec('attachRemote'), addChat: rec('addChat'), showReaction: rec('showReaction'), stopNativeRing: rec('stopNativeRing')
    };
    dev.media = {
      openLens: async () => { dev.opens++; return { id: 'stream-' + name }; },
      closeLens: () => { dev.closes++; },
      createPeer: () => { const p = makePeer(dev); dev.allPeers.push(p); return p; },
      setMuted: (on) => { dev.mutes.push(on); },
      setLook: (look) => { dev.looks.push(look); },
      quality: () => ({ level: 0, bubble: dev.bubble, why: null }),
      onQuality: (cb) => { dev.qualityCb = cb; }
    };
    dev.room = createCallRoom({
      media: dev.media,
      sig,
      clock,
      ui,
      send: (to, type, value) => { dev.sent.push({ to, type, value }); return route(id, to, type, value); },
      log: () => {},
      status: () => dev.status,
      selfName: () => name,
      selfId: () => id,
      random: prng(i + 1),
      locked: () => dev.locked === true,
      // v1.3.2 (review B7): a device whose calls switch is OFF dials no roster; ON by default, as the app starts with it on
      mayDial: () => dev.mayDial !== false
    });
    byId.set(id, dev);
    return dev;
  });
  return { clock, devs, store, until };
}

/** Whether `x` shows `y` as a live member of its room. */
const linked = (x, y) => x.room.snapshot().members.some((mm) => mm.id === y.id && mm.state === 'live');
const allLive = (list) => list.every((x) => list.every((y) => x === y || linked(x, y)));
const count = (dev, k) => dev.log.filter((e) => e[0] === k).length;

/** a dials b (a 1:1 ring), b taps to answer, and the pair goes live on both sides. */
async function call1to1(m, a, b) {
  const shown = count(b, 'showRing');
  const d = await a.room.dial({ deviceId: b.id, name: b.name });
  assert.equal(d.ok, true, 'the ring reaches ' + b.name + ': ' + d.code);
  await m.until(() => count(b, 'showRing') === shown + 1, b.name + ' shows the card');
  const r = await b.room.accept();
  assert.equal(r.ok, true, b.name + ' accepts: ' + r.code);
  await m.until(() => linked(a, b) && linked(b, a), a.name + '-' + b.name + ' live');
}

/** a member's child taps the card of a dial from `joiner` (decided 28.12.2026: every ring waits for a tap, a member's
 *  included). `shown` is the member's card count BEFORE the join: the roster dial may already have rung it. */
async function memberTaps(m, member, joiner, shown) {
  await m.until(() => count(member, 'showRing') >= shown + 1, member.name + ' shows the card of ' + joiner.name);
  const r = await member.room.accept();
  assert.equal(r.ok, true, member.name + ' answers ' + joiner.name + ': ' + r.code);
  await m.until(() => linked(member, joiner) && linked(joiner, member), member.name + '-' + joiner.name + ' live');
}

/** a member invites a device: the device's child taps the join, and the pair goes live. Then the device dials every other
 *  live member (its roster), and each of those members taps its card; `roster: false` stops after the join. */
async function invite(m, member, joiner, { roster = true } = {}) {
  const others = m.devs.filter((d) => d !== member && d !== joiner && linked(member, d));
  const before = others.map((o) => count(o, 'showRing'));
  const shown = count(joiner, 'showRing');
  const d = await member.room.dial({ deviceId: joiner.id, name: joiner.name });
  assert.equal(d.ok, true, 'invite ' + joiner.name + ': ' + d.code);
  await m.until(() => count(joiner, 'showRing') === shown + 1, joiner.name + ' shows the join card');
  const r = await joiner.room.accept();
  assert.equal(r.ok, true, joiner.name + ' answers the join: ' + r.code);
  await m.until(() => linked(member, joiner) && linked(joiner, member), member.name + '-' + joiner.name + ' live');
  if (roster) for (let i = 0; i < others.length; i++) await memberTaps(m, others[i], joiner, before[i]);
}

test('a 1:1 call: one tap answers the ring, the room is the caller\'s session, both sides go live', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  assert.match(A.room.roomId(), SESSION_RE);
  assert.equal(B.room.roomId(), A.room.roomId());
  assert.equal(A.room.snapshot().state, 'live');
  assert.equal(B.room.snapshot().state, 'live');
  assert.equal(A.room.snapshot().peerName, 'B', 'the caller names its peer');
  assert.equal(B.room.snapshot().peerName, 'A', 'the callee names the caller');
  assert.equal(A.room.snapshot().count, 2);
  assert.equal(A.opens, 1);
  assert.equal(B.opens, 1);
  assert.equal(count(B, 'showRing'), 1);
  assert.equal(A.room.snapshot().banner.includes('מכשירים'), false, 'two devices say nothing of a count');
});

test('a remote stream repaints the room at once, so the member whose stream arrives is named on that paint (v1.3.2)', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  const link = A.allPeers.find((p) => p.other && p.other.owner === B);
  assert.ok(link, 'A holds its link to B');
  const attached = count(A, 'attachRemote');
  const painted = count(A, 'showCall');
  link.emitRemote({ id: 'stream-of-b' });
  assert.equal(count(A, 'attachRemote'), attached + 1, 'the stream reaches its tile');
  assert.equal(count(A, 'showCall'), painted + 1, 'the stream repaints the room once, so no later paint is needed');
  const snap = A.log.filter((e) => e[0] === 'showCall').at(-1)[1];
  assert.ok(snap.members.some((mm) => mm.id === B.id && mm.name === 'B'), 'the repaint names B in its tile');
});

test('a third device joins: its join and its roster are each answered by a tap, a member\'s included (V5)', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three devices all linked');
  assert.equal(count(B, 'showRing'), 2, 'B shows its own card for the roster dial from C: a member\'s ring waits for a tap too');
  assert.equal(B.opens, 1, 'B opens its camera once, for every pair it has');
  assert.equal(C.room.roomId(), A.room.roomId());
  for (const d of [A, B, C]) assert.equal(d.room.snapshot().count, 3);
});

test('B7: a joiner whose calls switch is OFF dials no roster — the join itself stands, and the far member is never reached; ON, the same join completes the mesh', async () => {
  const off = mesh(['A', 'B', 'C']);
  const [A1, B1, C1] = off.devs;
  await call1to1(off, A1, B1);
  C1.mayDial = false;
  await invite(off, A1, C1, { roster: false });
  await off.until(() => linked(A1, C1) && linked(C1, A1), 'A-C live: the join itself is not refused');
  // ten virtual seconds: a roster dial that the gate let through would have completed inside them
  for (let i = 0; i < 40; i++) await off.clock.advance(250);
  assert.equal(linked(C1, B1), false, 'a joiner whose switch is OFF dials nobody on the roster');
  assert.equal(linked(B1, C1), false, 'and B1 never sees a live pair with it');
  assert.equal(count(B1, 'showRing'), 1, 'and B1 is never rung by C1: its one card is the call with A1');

  // the control: the same join, the switch ON, completes the mesh — so the OFF result above is the gate, not a slow network
  const on = mesh(['A', 'B', 'C']);
  const [A2, B2, C2] = on.devs;
  await call1to1(on, A2, B2);
  await invite(on, A2, C2);
  await on.until(() => allLive([A2, B2, C2]), 'the control: with the switch ON the roster completes the mesh');
});

test('C1: a ring returns at once — a slow ICE gathering on a member never holds the joiner\'s ring, and the pair goes live when the tap finishes', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  // B's answer to C waits for its ICE gathering, which is slow on a cheap tablet: the gate is released by the test
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const realCreate = B.media.createPeer;
  B.media.createPeer = () => {
    const p = realCreate();
    const realAnswer = p.answer;
    p.answer = async (sdp) => { await gate; return realAnswer.call(p, sdp); };
    return p;
  };
  // the join goes through, and the roster makes C ring B. The ring is the one under test: route counts a ring only after
  // room.ring RETURNED, so B's count from C going up proves the ring came back while B's tap still waits for the gathering
  await invite(m, A, C, { roster: false });
  await m.until(() => ((B.ringedFrom || {})[C.id] || 0) >= 1, 'C\'s ring to B returned while B\'s answer waits for its gathering');
  const tapped = B.room.accept();
  assert.equal(linked(B, C), false, 'the pair is not live yet: B\'s answer still waits for its gathering');
  release();
  const r = await tapped;
  assert.equal(r.ok, true, 'B answers once its gathering finishes: ' + r.code);
  await m.until(() => linked(B, C) && linked(C, B), 'B-C live once the gathering finishes');
});

test('a fourth device completes the full mesh; a fifth is refused room-full, and never rung', async () => {
  const m = mesh(['A', 'B', 'C', 'D', 'E']);
  const [A, B, C, D, E] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'triangle');
  await invite(m, A, D);
  await m.until(() => allLive([A, B, C, D]), 'full mesh of four');
  for (const x of [A, B, C, D]) assert.equal(x.room.snapshot().count, 4);
  assert.match(A.room.snapshot().banner, /החדר מלא/);
  assert.equal(await B.room.ring(E.id, { action: 'ring', session: SESSION, name: 'E', room: A.room.roomId() }), 'room-full');
  assert.deepEqual(await A.room.dial({ deviceId: E.id, name: 'E' }), { ok: false, code: 'room-full' });
  assert.equal(count(E, 'showRing'), 0, 'a refused device never shows a card');
});

test('a device in another call refuses a ring of a call it is not in (busy)', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  assert.deepEqual(await C.room.dial({ deviceId: A.id, name: 'A' }), { ok: false, code: 'busy' });
  assert.equal(C.room.snapshot().state, 'idle');
  assert.equal(count(A, 'showRing'), 0);
});

test('a card that is up refuses a dial (call-busy) and another ring (busy)', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  const first = await C.room.dial({ deviceId: B.id, name: 'B' });
  assert.equal(first.ok, true);
  await m.until(() => count(B, 'showRing') === 1, 'B shows the card');
  assert.deepEqual(await B.room.dial({ deviceId: C.id, name: 'C' }), { ok: false, code: 'call-busy' });
  assert.deepEqual(await A.room.dial({ deviceId: B.id, name: 'B' }), { ok: false, code: 'busy' });
  assert.equal(B.room.snapshot().state, 'ringing-in');
});

test('a dial to a device already in the call is refused (call-busy); a bad room or sender is refused (bad)', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  assert.deepEqual(await A.room.dial({ deviceId: B.id, name: 'B' }), { ok: false, code: 'call-busy' });
  assert.equal(await B.room.ring(A.id, { action: 'ring', session: SESSION, name: 'A', room: 'bogus' }), 'bad');
  assert.equal(await B.room.ring('nope', { action: 'ring', session: SESSION, name: 'A' }), 'bad');
});

test('a locked device dials no one: refused (locked) before a pair, a session or a ring exists; once the lock lifts the dial goes', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  A.locked = true;
  const sent = A.sent.length;
  assert.deepEqual(await A.room.dial({ deviceId: B.id, name: 'B' }), { ok: false, code: 'locked' });
  assert.equal(A.sent.length, sent, 'no call command left the locked device');
  assert.equal(A.room.snapshot().state, 'idle', 'no pair was made');
  assert.equal(count(B, 'showRing'), 0, 'nothing rang on B');
  A.locked = false;
  const d = await A.room.dial({ deviceId: B.id, name: 'B' });
  assert.equal(d.ok, true, 'the dial goes once the lock lifts: ' + d.code);
  await m.until(() => count(B, 'showRing') === 1, 'B shows the card');
});

test('a lock reader that throws locks the dial: it fails closed', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  Object.defineProperty(A, 'locked', { get() { throw new Error('the lock cannot be read'); } });
  assert.deepEqual(await A.room.dial({ deviceId: B.id, name: 'B' }), { ok: false, code: 'locked' });
  assert.equal(A.room.snapshot().state, 'idle');
  assert.equal(count(B, 'showRing'), 0);
});

test('a locked joiner dials nobody on the roster: it joins, and sends no ring to a member it was not yet linked to', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  C.locked = true;
  await invite(m, A, C, { roster: false });
  await m.clock.advance(2000);
  assert.equal(C.sent.some((s) => s.to === B.id && s.type === 'call'), false, 'the locked joiner sent no ring to B');
  assert.equal(linked(C, B), false, 'and it is not linked to B');
});

test('the room\'s look survives a new peer link: the lens is given the room\'s filter again, and no link is told "none"', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  A.room.setFilter('sepia');
  await call1to1(m, A, B);
  assert.ok(A.allPeers.length >= 1, 'A made a peer link');
  assert.equal(A.looks.at(-1).filter, 'sepia', 'the lens shows the room\'s filter once the link is wired');
  for (const p of A.allPeers) assert.equal(p.filters.includes('none'), false, 'no link was told "none"');
});

test('a fresh lens runs the mute hook before its open, and a lens that is already open runs none', async () => {
  const calls = [];
  const media = {
    openLens: async () => { calls.push('open'); return { id: 's' }; },
    closeLens: () => { calls.push('close'); }
  };
  let muted = true;
  const share = createLensShare(media, () => { calls.push(muted ? 'hook:muted' : 'hook:open'); });
  await share.open();
  await share.open(); // a second pair on the same lens: no fresh open, so no hook
  share.close();
  share.close(); // the last close closes the lens
  await share.open();
  assert.deepEqual(calls, ['hook:muted', 'open', 'close', 'hook:muted', 'open']);
});

test('a throwing mute hook does not keep the lens closed', async () => {
  const media = { openLens: async () => ({ id: 's' }), closeLens: () => {} };
  const share = createLensShare(media, () => { throw new Error('boom'); });
  assert.deepEqual(await share.open(), { id: 's' });
});

test('the rest break ends this device\'s calls only: the others go on with each other', async () => {
  const m = mesh(['A', 'B', 'C', 'D']);
  const [A, B, C, D] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'triangle');
  await invite(m, A, D);
  await m.until(() => allLive([A, B, C, D]), 'four');
  await D.room.leaveForRest();
  await m.until(() => D.room.snapshot().state === 'idle' && !linked(A, D) && !linked(B, D) && !linked(C, D), 'D left');
  assert.equal(D.closes, 1, 'the camera closes once, with the last pair of D');
  assert.ok(count(D, 'hideCall') >= 1, 'D\'s own call screen goes');
  assert.ok(linked(A, B) && linked(A, C) && linked(B, C), 'the three others stay linked');
  for (const x of [A, B, C]) assert.equal(x.room.snapshot().count, 3);
  assert.match(A.room.snapshot().banner, /בשיחה: 3 מכשירים/);
});

test('a background hang-up ends every call of the device, and the others see it leave', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  await C.room.hangup('background');
  await m.until(() => C.room.snapshot().state === 'idle' && !linked(A, C) && !linked(B, C), 'C left');
  assert.ok(linked(A, B) && linked(B, A), 'A and B are still in the call');
  assert.equal(A.room.snapshot().count, 2);
});

test('a parent mutes a child: every device sees it muted; the child\'s own tap unmutes it', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  assert.equal(B.room.mute(A.room.roomId()), null);
  assert.equal(B.room.snapshot().muted, true);
  assert.deepEqual(B.mutes, [true]);
  const mutedAt = (x) => x.room.snapshot().members.find((mm) => mm.id === B.id)?.muted === true;
  await m.until(() => mutedAt(A) && mutedAt(C), 'A and C see B muted');
  assert.equal(B.room.setLocalMuted(false), true);
  assert.deepEqual(B.mutes, [true, false]);
  await m.until(() => !mutedAt(A) && !mutedAt(C), 'A and C see B unmuted by its own tap');
});

test('v1.3.2 (group screen): a parent\'s mute names ONE member\'s call; a device that is no member is refused; canAdd says whether a device fits', async () => {
  const m = mesh(['A', 'B', 'C', 'e']);
  const [A, B, C, E] = m.devs;
  assert.equal(A.room.snapshot().canAdd, false, 'an idle device has no room to add a device to');
  await call1to1(m, A, B);
  assert.equal(A.room.snapshot().canAdd, true, 'two in the call: a third device fits');
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  assert.equal(A.room.snapshot().canAdd, true, 'three in the call: a fourth still fits');
  await invite(m, A, E);
  await m.until(() => allLive([A, B, C, E]), 'four');
  assert.equal(A.room.snapshot().canAdd, false, 'four in the call: the room is full');
  // the parent's mute reaches B under A's session with B, and only B is muted
  assert.deepEqual(await A.room.muteMember(B.id), { ok: true, code: 'ok' });
  assert.equal(B.room.snapshot().muted, true, 'the named member is muted');
  assert.equal(C.room.snapshot().muted, false, 'the others are not');
  assert.equal(E.room.snapshot().muted, false, 'the others are not');
  await m.until(() => A.room.snapshot().members.find((mm) => mm.id === B.id)?.muted === true, 'A sees B muted');
  assert.deepEqual(await A.room.muteMember('d' + 'x'.repeat(19)), { ok: false, code: 'no-call' }, 'a device that is no member is no call');
  assert.deepEqual(await A.room.muteMember('junk'), { ok: false, code: 'no-call' }, 'junk is no call');
  assert.equal(B.room.setLocalMuted(false), true, 'the member\'s own tap unmutes it');
});

test('a member who left the call is not muted: the parent is told no-call, and no mute leaves the device', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  await C.room.leaveForRest();
  await m.until(() => A.room.snapshot().count === 2, 'A counts two once C has left');
  assert.deepEqual(await A.room.muteMember(C.id), { ok: false, code: 'no-call' });
  assert.equal(A.sent.filter((x) => x.type === 'call' && x.value && x.value.action === 'mute').length, 0, 'no mute left A for C');
  assert.equal(C.mutes.includes(true), false, 'and C\'s microphone was not muted');
});

test('a device still ringing is in no call yet: a parent\'s mute is refused and nothing is sent; the ring ends with the child\'s decline', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  A.room.dial({ deviceId: C.id, name: 'C' });
  await m.until(() => count(C, 'showRing') === 1, 'C shows the join card');
  assert.deepEqual(await A.room.muteMember(C.id), { ok: false, code: 'no-call' }, 'a ringing device is in no call');
  assert.equal(A.sent.filter((x) => x.type === 'call' && x.value && x.value.action === 'mute').length, 0, 'no mute left A for it');
  assert.equal(C.mutes.includes(true), false, 'and its microphone was not muted');
  await C.room.decline();
  await m.until(() => C.room.snapshot().state === 'idle', 'C\'s card goes with its decline');
  assert.equal(linked(A, C), false, 'C is in no call with A');
  assert.equal(A.room.snapshot().count, 2, 'the call with B is untouched');
});

test('a mute can only name a call that exists, and nothing in the room can unmute a child but its own tap', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  assert.equal(B.room.mute(SESSION), 'no-call', 'no call: no mute');
  await call1to1(m, A, B);
  assert.equal(B.room.mute('s' + 'q'.repeat(19)), 'no-call', 'a session that is not this call');
  assert.equal(B.room.snapshot().muted, false);
  assert.equal(typeof B.room.unmute, 'undefined', 'there is no remote unmute');
  assert.equal(B.room.mute(B.room.roomId()), null);
  assert.equal(B.room.snapshot().muted, true);
  assert.equal(B.room.mute(B.room.roomId()), null, 'a second mute is harmless');
  assert.equal(B.room.snapshot().muted, true, 'and the mute holds: nothing above unmutes');
});

test('a request to speak: only while muted, and it closes by itself after ASK_MS', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  assert.equal(B.room.ask(), false, 'not muted: nothing to ask for');
  B.room.setLocalMuted(true);
  assert.equal(B.room.ask(), true);
  const asking = () => A.room.snapshot().members.find((mm) => mm.id === B.id)?.asking === true;
  await m.until(asking, 'A sees the request');
  await m.clock.advance(ASK_MS + 1000);
  assert.equal(asking(), false, 'the request closed by itself');
});

test('the mute ends with the room: the media is unmuted, and the room forgets its id', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  B.room.setLocalMuted(true);
  await A.room.hangup();
  await m.until(() => B.room.roomId() === null && B.room.snapshot().state === 'idle', 'B left the room');
  assert.equal(B.room.snapshot().muted, false);
  assert.equal(B.mutes[B.mutes.length - 1], false, 'the media is unmuted for the next call');
  assert.equal(A.room.roomId(), null);
});

test('chat reaches every live peer once; the sender shows its own line once', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  assert.equal(A.room.sendChat('שלום'), true);
  await m.until(() => [B, C].every((x) => x.log.some((e) => e[0] === 'addChat' && e[1].text === 'שלום' && e[1].mine === false)), 'both peers read it');
  assert.equal(A.log.filter((e) => e[0] === 'addChat' && e[1].mine === true && e[1].text === 'שלום').length, 1);
  assert.equal(B.log.filter((e) => e[0] === 'addChat' && e[1].text === 'שלום').length, 1, 'once per device');
  assert.equal(A.room.sendChat('   '), false, 'an empty line is not sent');
});

test('v1.3.2 and v1.4.0 (effects switch): a device whose effects are OFF sends no reaction and shows none, its own or a peer reaction; back on, a peer reaction shows again', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  await m.until(() => allLive([A, B]), 'both live');
  A.room.setEffects(false);
  assert.equal(A.room.sendReaction(CALL_EMOJI[0]), false, 'the reaction of a device whose effects are off is refused');
  assert.equal(B.log.some((e) => e[0] === 'showReaction'), false, 'so nothing reached the peer');
  assert.equal(A.log.some((e) => e[0] === 'showReaction'), false, 'and nothing is shown on A for it either');
  assert.equal(B.room.sendReaction(CALL_EMOJI[0]), true, 'B, whose effects are on, sends its reaction');
  assert.equal(B.room.sendChat('after'), true, 'B sends a line AFTER its reaction: one link, in order, so the line on A means the reaction was judged first');
  await m.until(() => A.log.some((e) => e[0] === 'addChat' && e[1].text === 'after'), 'the line after the reaction reached A');
  assert.equal(A.log.some((e) => e[0] === 'showReaction'), false, 'the peer reaction is NOT shown on A, whose effects are off (v1.4.0: one switch for every add-on)');
  assert.equal(B.log.filter((e) => e[0] === 'showReaction' && e[2] === true).length, 1, 'B shows its own reaction once');
  A.room.setEffects(true);
  assert.equal(B.room.sendReaction(CALL_EMOJI[0]), true, 'back on, B sends its reaction again');
  await m.until(() => A.log.some((e) => e[0] === 'showReaction' && e[1] === CALL_EMOJI[0] && e[2] === false), 'back on, a peer reaction shows on A');
  assert.equal(A.room.sendReaction(CALL_EMOJI[0]), true, 'back on, A sends again');
});

test('the quality bubble is the media\'s, and it reaches the call screen when the media says it changed', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await call1to1(m, A, B);
  assert.equal(A.room.snapshot().bubble, '');
  A.bubble = QUALITY_BUBBLE;
  A.qualityCb();
  assert.equal(A.room.snapshot().bubble, QUALITY_BUBBLE);
  const lastShown = [...A.log].reverse().find((e) => e[0] === 'showCall');
  assert.equal(lastShown[1].bubble, QUALITY_BUBBLE, 'the call screen carries the sentence');
  A.bubble = '';
  A.qualityCb();
  assert.equal(A.room.snapshot().bubble, '');
});

test('the look reaches the one camera, merges with the look already set, and drops junk', async () => {
  const m = mesh(['A']);
  const [A] = m.devs;
  A.room.setFilter('sepia');
  assert.equal(A.room.look().filter, 'sepia');
  assert.equal(A.looks.at(-1).filter, 'sepia');
  A.room.setLook({ avatar: 'kippah' });
  assert.equal(A.room.look().avatar, 'kippah');
  assert.equal(A.room.look().filter, 'sepia', 'a change of the avatar keeps the filter');
  A.room.setFilter('nope');
  assert.equal(A.room.look().filter, 'none', 'an unknown filter is the default');
  A.room.setLook({ evil: 1, tint: 'nope' });
  assert.equal(Object.hasOwn(A.room.look(), 'evil'), false);
  assert.equal(A.room.look().tint, 'none');
});

test('a roster that names a device already in the call adds no second link; a junk roster is ignored', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  const toC = A.allPeers.find((p) => p.other && p.other.owner === C);
  assert.ok(toC, 'A holds its link to C');
  toC.send({ k: 'roster', room: A.room.roomId(), peers: [{ id: B.id, name: 'B' }] });
  toC.send({ k: 'roster', room: 'junk', peers: [{ id: 'd' + 'x'.repeat(19), name: 'x' }] });
  await m.clock.advance(2000);
  assert.equal(C.allPeers.length, 2, 'C dialed nothing new');
  assert.equal(C.room.snapshot().count, 3);
});

test('a roster the data channel refuses is sent again, and the mesh still completes', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  A.failSends = 2;
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'the mesh completes after the retries');
  assert.equal(A.failSends, 0, 'the two refused sends were retried, and the third went');
});

test('a roster that is never delivered is retried a bounded number of times, and the mesh stays a line', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  A.failSends = 1000;
  await invite(m, A, C, { roster: false });
  await m.clock.advance(60 * 1000);
  assert.equal(A.failSends, 1000 - 7, 'one send and six retries, then it gives up');
  assert.equal(C.allPeers.length, 1, 'C never dialed B');
  assert.equal(linked(B, C), false);
});

test('a declined card tells the caller, which goes idle with the reason', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  const d = await A.room.dial({ deviceId: B.id, name: 'B' });
  assert.equal(d.ok, true);
  await m.until(() => count(B, 'showRing') === 1, 'B shows the card');
  assert.deepEqual(await B.room.decline(), { ok: true, code: 'ok' });
  await m.until(() => A.room.snapshot().state === 'idle', 'A learns of the decline');
  assert.equal(A.room.snapshot().reason, 'declined');
  assert.equal(B.room.snapshot().state, 'idle');
});

test('a withdrawn ring: the caller\'s hang-up cancels the card on the callee', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  await A.room.dial({ deviceId: B.id, name: 'B' });
  await m.until(() => count(B, 'showRing') === 1, 'B shows the card');
  await A.room.hangup();
  await m.until(() => B.room.snapshot().state === 'idle', 'the card is withdrawn');
  assert.ok(count(B, 'hideRing') >= 1);
  assert.equal(B.room.snapshot().reason, 'cancelled');
});

test('isActive: a pair that rings or is live makes the call active; once every pair has ended it is not', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  assert.equal(A.room.isActive(), false, 'no call: not active');
  await A.room.dial({ deviceId: B.id, name: 'B' });
  assert.equal(A.room.isActive(), true, 'the caller rings out');
  await m.until(() => count(B, 'showRing') === 1, 'B shows the card');
  assert.equal(B.room.isActive(), true, 'the callee rings in');
  assert.deepEqual(await B.room.decline(), { ok: true, code: 'ok' });
  await m.until(() => !A.room.isActive(), 'A learns of the decline');
  assert.equal(B.room.isActive(), false, 'a declined call is not active');
});

test('accept, decline, cancel and hang-up with nothing up are refused, never thrown', async () => {
  const m = mesh(['A']);
  const [A] = m.devs;
  assert.deepEqual(await A.room.accept(), { ok: false, code: 'no-ring' });
  assert.deepEqual(await A.room.decline(), { ok: false, code: 'no-ring' });
  assert.equal(A.room.cancelRing(SESSION, DEV_IDS[1]), 'no-ring');
  assert.deepEqual(await A.room.hangup(), { ok: false, code: 'idle' });
});

test('a device that is busy in the app refuses a ring (busy)', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  B.status.busy = true;
  assert.deepEqual(await A.room.dial({ deviceId: B.id, name: 'B' }), { ok: false, code: 'busy' });
  assert.equal(count(B, 'showRing'), 0);
});

test('the lens is one camera for every pair: opened once, closed once with the last pair', async () => {
  const media = { opens: 0, closes: 0, openLens: async () => { media.opens++; return { id: 'stream' }; }, closeLens: () => { media.closes++; } };
  const share = createLensShare(media);
  const a = share.open();
  const b = share.open();
  const c = share.open();
  const [sa, sb, sc] = await Promise.all([a, b, c]);
  assert.equal(media.opens, 1, 'one camera for three pairs');
  assert.equal(sa, sb);
  assert.equal(sb, sc);
  share.close();
  share.close();
  await flush();
  assert.equal(media.closes, 0, 'one pair is still in the call');
  share.close();
  await flush();
  assert.equal(media.closes, 1);
  assert.equal(media.opens, 1);
});

test('a close that comes while the camera is still opening waits for the open, then closes it', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const media = { opens: 0, closes: 0, openLens: async () => { media.opens++; await gate; return { id: 'stream' }; }, closeLens: () => { media.closes++; } };
  const share = createLensShare(media);
  const p = share.open();
  share.close();
  await flush();
  assert.equal(media.closes, 0, 'not closed under an open that has not finished');
  release();
  assert.ok(await p);
  await flush();
  assert.equal(media.closes, 1);
});

test('a reopen after the last close waits for that close, then opens the camera again', async () => {
  const media = { opens: 0, closes: 0, openLens: async () => { media.opens++; return { id: 'stream' }; }, closeLens: () => { media.closes++; } };
  const share = createLensShare(media);
  assert.ok(await share.open());
  share.close();
  assert.ok(await share.open());
  await flush();
  assert.equal(media.opens, 2);
  assert.equal(media.closes, 1);
  share.close();
  await flush();
  assert.equal(media.closes, 2);
});

test('a close with nothing open does nothing: the count never goes below zero', async () => {
  const media = { opens: 0, closes: 0, openLens: async () => { media.opens++; return { id: 'stream' }; }, closeLens: () => { media.closes++; } };
  const share = createLensShare(media);
  share.close();
  await flush();
  assert.equal(media.closes, 0);
  assert.ok(await share.open());
  share.close();
  await flush();
  assert.equal(media.closes, 1);
});

test('a ring refused on the callee stops that tablet\'s native ring: the room forwards the pair\'s hook', async () => {
  const m = mesh(['A', 'B']);
  const [A, B] = m.devs;
  B.status.permitted = false;
  assert.deepEqual(await A.room.dial({ deviceId: B.id, name: 'B' }), { ok: false, code: 'no-permission' });
  assert.equal(count(B, 'stopNativeRing'), 1, 'the native ring of the refused tablet is stopped');
  assert.equal(B.room.snapshot().state, 'idle');
});

test('a withdrawal names its own ring: a device that did not ring, or another session, cancels nothing', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await A.room.dial({ deviceId: B.id, name: 'B' });
  await m.until(() => count(B, 'showRing') === 1, 'B shows the card');
  const session = A.room.roomId();
  assert.equal(B.room.cancelRing(session, C.id), 'no-ring', 'a withdrawal from a device that did not ring is refused');
  assert.equal(B.room.cancelRing(SESSION, A.id), 'no-ring', 'a withdrawal for another session is refused');
  assert.equal(B.room.snapshot().state, 'ringing-in', 'the card is still up after both refusals');
  assert.equal(count(B, 'hideRing'), 0, 'nothing was hidden by a refused withdrawal');
  assert.equal(B.room.cancelRing(session, A.id), null, 'the caller\'s own withdrawal is answered ok');
  await m.until(() => B.room.snapshot().state === 'idle', 'the card is withdrawn');
});

test('v1.3.2: a profile switched OFF ends every call of its device at once, and the others see it leave — the rest stay up', async () => {
  const m = mesh(['A', 'B', 'C']);
  const [A, B, C] = m.devs;
  await call1to1(m, A, B);
  await invite(m, A, C);
  await m.until(() => allLive([A, B, C]), 'three');
  await C.room.hangup('profile-off');
  await m.until(() => C.room.snapshot().state === 'idle' && !linked(A, C) && !linked(B, C), 'C left');
  assert.ok(linked(A, B) && linked(B, A), 'A and B are still in the call');
  assert.equal(A.room.snapshot().count, 2);
});
