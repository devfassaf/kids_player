// callsession.js — one live call, start to end, driven in node with fakes for every effect
// (media, signalling, the command, the clock, the screens). The media path itself (a real lens,
// a real peer link) is a device item; what is pinned here is the ORDER and the CONSENT:
// the caller's offer is in the mailbox before anybody is rung, the callee's lens opens only
// after ACCEPT, every ending closes the lens exactly once and says why, and the state only
// ever moves the way calllogic.nextCallState says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallSession, CALL_POLL_MS, CALL_LIVE_POLL_MS } from '../www/js/callsession.js';
import {
  CALL_RING_MS, CALL_CONNECT_MS, CALL_MAX_MS, CALL_REACH_MS, CALL_WAKE_WAIT_MS, CALL_OFFER, CALL_ANSWER, CALL_HANGUP,
  nextCallState, callBannerText, callLogLine
} from '../www/js/calllogic.js';
import { createCallMedia, CALL_CONSTRAINTS, CALL_GATHER_MAX_MS } from '../www/js/peek.js';

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
/** Waits, a macrotask at a time, until a condition holds. A session's chain of awaits can be longer than one flush (the offer's own gathering is one more), so a fixed flush may end before it: this one ends when the condition holds, and fails if it never does. */
const until = async (cond, what) => {
  for (let i = 0; i < 200 && !cond(); i++) await flush();
  assert.ok(cond(), 'never happened: ' + what);
};

function fakeClock() {
  let t = 1000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => { const i = ++seq; timers.set(i, { at: t + ms, fn }); return i; },
    clearTimeout: (i) => { timers.delete(i); },
    async advance(ms) {
      const until = t + ms;
      for (;;) {
        let next = null;
        for (const [i, x] of timers) if (x.at <= until && (!next || x.at < next[1].at || (x.at === next[1].at && i < next[0]))) next = [i, x];
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
        await flush();
      }
      t = until;
      await flush();
    }
  };
}

function fakePeer(events, side, o = {}) {
  const cbs = { connected: [], closed: [], remote: [], message: [] };
  const p = {
    sent: [], closes: 0, gotOffer: null, gotAnswer: null,
    async offer() {
      await flush();
      if (o.offerFails) throw new Error('offer');
      events.push('gathered:offer');
      return 'v=0 offer ' + side;
    },
    async answer(sdp) {
      p.gotOffer = sdp;
      await flush();
      events.push('gathered:answer');
      return 'v=0 answer ' + side;
    },
    async acceptAnswer(sdp) {
      if (o.acceptFails) throw new Error('bad answer');
      p.gotAnswer = sdp;
    },
    onConnected(cb) { cbs.connected.push(cb); },
    onClosed(cb) { cbs.closed.push(cb); },
    onRemoteStream(cb) { cbs.remote.push(cb); },
    onMessage(cb) { cbs.message.push(cb); },
    send(m) { p.sent.push(m); if (p.other) p.other.deliver(m); return true; },
    close() { p.closes++; },
    // test handles
    connect() { for (const f of cbs.connected) f(); },
    drop(why) { for (const f of cbs.closed) f(why); },
    deliver(m) { for (const f of cbs.message) f(m); },
    stream(s) { for (const f of cbs.remote) f(s); }
  };
  return p;
}

/** One device: a session over fakes. `shared` = the mailbox two rigs share. */
function rig(o = {}) {
  const events = o.events || [];
  const clock = o.clock || fakeClock();
  const store = o.store || new Map();
  const tag = o.tag || 'A';
  const sig = {
    puts: [],
    async put(s, k, v) {
      events.push(tag + ' put:' + k);
      sig.puts.push({ s, k, v });
      if (o.failPut && o.failPut(k)) return { ok: false, error: 'http' };
      store.set(s + '/' + k, JSON.parse(JSON.stringify(v)));
      return { ok: true };
    },
    async get(s, k) {
      if (o.failGet && o.failGet(k)) return { ok: false, error: 'http' };
      return { ok: true, value: store.get(s + '/' + k) };
    },
    remove(s, k) { events.push(tag + ' remove:' + k); store.delete(s + '/' + k); }
  };
  let lensGate = null;
  const media = {
    opens: 0, closes: 0, peers: [], filters: [],
    async openLens() {
      media.opens++;
      events.push(tag + ' openLens');
      if (lensGate) await lensGate;
      if (o.lensFails) throw new Error('denied');
      return { id: 'stream-' + tag };
    },
    closeLens() { media.closes++; events.push(tag + ' closeLens'); },
    createPeer() { const p = fakePeer(events, tag, o.peer || {}); media.peers.push(p); return p; },
    setFilterCss(css) { media.filters.push(css); }
  };
  const ui = { log: [], banner: '' };
  for (const k of ['showRing', 'hideRing', 'showCall', 'hideCall', 'attachLocal', 'attachRemote', 'addChat', 'showReaction', 'stopNativeRing']) {
    ui[k] = (...a) => { ui.log.push([k, ...a]); };
  }
  ui.setBanner = (t) => { ui.banner = t; ui.log.push(['setBanner', t]); };
  const sent = [];
  const send = async (to, type, value) => {
    events.push(tag + ' send:' + value.action);
    sent.push({ to, type, value });
    return o.reply ? o.reply(to, type, value) : { ok: true, code: 'ok' };
  };
  const logs = [];
  // v1.3.2: videoOn is the profile's own switch — a fixture is a profile that may ring
  const status = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true, ...(o.status || {}) };
  const s = createCallSession({
    media, sig, send, clock, ui,
    log: (l) => logs.push(l),
    status: () => status,
    wakeFor: o.wakeFor,
    selfName: o.selfName || 'הטאבלט של נועה',
    random: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (o.seed || 1)) & 255)
  });
  return {
    s, events, clock, store, media, sig, ui, sent, logs, status,
    holdLens() { let open; lensGate = new Promise((r) => { open = r; }); return () => { lensGate = null; open(); }; }
  };
}

const DEV = 'd' + 'a'.repeat(19);
const SID = 's' + 'b'.repeat(19);
const ALL_TRANSITIONS = [];
const keep = (r) => { ALL_TRANSITIONS.push(r.s.snapshot().transitions); return r; };

/** A caller and a callee on one mailbox and one clock; the ring command reaches ringIn. */
function pair(o = {}) {
  const events = [];
  const clock = fakeClock();
  const store = new Map();
  let callee = null;
  const caller = rig({
    tag: 'A', events, clock, store, ...(o.caller || {}),
    reply: async (to, type, value) => {
      if (value.action === 'ring') { const code = await callee.s.ringIn(value); return code ? { ok: false, code } : { ok: true, code: 'ok' }; }
      const code = callee.s.cancelRing(value.session);
      return code ? { ok: false, code } : { ok: true, code: 'ok' };
    }
  });
  callee = rig({ tag: 'B', events, clock, store, ...(o.callee || {}) });
  return { caller, callee, events, clock, store };
}

async function liveCall(o) {
  const t = pair(o);
  const d = await t.caller.s.dial({ deviceId: DEV, name: 'אמא' });
  assert.equal(d.ok, true);
  assert.equal(t.callee.s.snapshot().state, 'ringing-in');
  const a = await t.callee.s.accept();
  assert.equal(a.ok, true);
  await t.clock.advance(CALL_POLL_MS);
  assert.equal(t.caller.s.snapshot().state, 'connecting');
  const pa = t.caller.media.peers[0];
  const pb = t.callee.media.peers[0];
  pa.other = pb;
  pb.other = pa;
  pa.connect();
  pb.connect();
  assert.equal(t.caller.s.snapshot().state, 'live');
  assert.equal(t.callee.s.snapshot().state, 'live');
  t.session = d.session;
  return t;
}

test('the caller: lens, then a GATHERED offer, then the offer in the mailbox — and only then the ring', async () => {
  const r = keep(rig());
  const d = await r.s.dial({ deviceId: DEV, name: 'סבתא' });
  assert.equal(d.ok, true);
  assert.match(d.session, /^s[0-9a-z]{19}$/, 'a session the database rules accept');
  const at = (e) => r.events.indexOf(e);
  assert.ok(at('A openLens') >= 0 && at('A openLens') < at('gathered:offer'), 'the lens opens on the caller\'s own tap, before the offer');
  assert.ok(at('gathered:offer') < at('A put:' + CALL_OFFER), 'the offer is written only after ICE gathering completed');
  assert.ok(at('A put:' + CALL_OFFER) < at('A send:ring'), 'the ring is sent only after the offer is in the mailbox');
  assert.deepEqual(r.sent[0], { to: DEV, type: 'call', value: { action: 'ring', session: d.session, name: 'הטאבלט של נועה' } });
  assert.deepEqual(r.store.get(d.session + '/' + CALL_OFFER), { type: 'offer', sdp: 'v=0 offer A' });
  assert.equal(r.s.snapshot().state, 'ringing-out');
  assert.equal(r.ui.banner, callBannerText('ringing-out', 0));
  assert.ok(r.logs.includes(callLogLine('started', { name: 'סבתא' })));
});

test('an offer that cannot be written — or made — rings NOBODY, and the lens closes once', async () => {
  const r = keep(rig({ failPut: (k) => k === CALL_OFFER }));
  const d = await r.s.dial({ deviceId: DEV, name: 'x' });
  assert.deepEqual(d, { ok: false, code: 'write' });
  assert.equal(r.s.snapshot().reason, 'write', 'the end reason names the failure, not a generic error (C12)');
  assert.equal(r.sent.length, 0, 'nothing was rung');
  assert.equal(r.media.closes, 1);
  assert.equal(r.s.snapshot().state, 'idle');
  assert.equal(r.sig.puts.filter((p) => p.k === CALL_HANGUP).length, 0, 'nobody to tell');

  const r2 = keep(rig({ peer: { offerFails: true } }));
  const d2 = await r2.s.dial({ deviceId: DEV, name: 'x' });
  assert.equal(d2.ok, false);
  assert.equal(r2.sent.length, 0);
  assert.equal(r2.sig.puts.length, 0, 'no offer was written');
  assert.equal(r2.media.closes, 1);

  const r3 = keep(rig({ lensFails: true }));
  const d3 = await r3.s.dial({ deviceId: DEV, name: 'x' });
  assert.deepEqual(d3, { ok: false, code: 'no-media' });
  assert.equal(r3.s.snapshot().reason, 'no-media', 'the end reason names the failure (C12)');
  assert.equal(r3.sent.length, 0);
  assert.equal(r3.media.closes, 1);
});

test('C12: a lens that will not open at ACCEPT ends the call as "no-media", and the caller reads that reason', async () => {
  const r = keep(rig({ lensFails: true }));
  r.store.set(SID + '/' + CALL_OFFER, { type: 'offer', sdp: 'v=0 offer A' });
  assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), null);
  assert.deepEqual(await r.s.accept(), { ok: false, code: 'no-media' });
  assert.equal(r.s.snapshot().reason, 'no-media', 'the reason is the failure, not a generic error');
  assert.equal(r.s.snapshot().state, 'idle');
  assert.deepEqual(r.store.get(SID + '/' + CALL_HANGUP), { reason: 'no-media' }, 'the caller is told why, through the mailbox');
});

test('C1: a screen that covers the app ends a call with ITS reason, "covered" — the other side is told, a ringing callee is cancelled', async () => {
  const r = keep(rig());
  const d = await r.s.dial({ deviceId: DEV, name: 'x' });
  assert.equal(d.ok, true);
  assert.equal(r.s.snapshot().state, 'ringing-out');
  assert.deepEqual(await r.s.hangup('covered'), { ok: true, code: 'ok' });
  assert.equal(r.s.snapshot().reason, 'covered', 'the reason is the covering screen, not a plain hang-up');
  assert.equal(r.s.snapshot().state, 'idle');
  assert.deepEqual(r.store.get(d.session + '/' + CALL_HANGUP), { reason: 'covered' }, 'the callee reads why it was ended');
  assert.equal(r.sent.filter((s) => s.value.action === 'cancel').length, 1, 'a ringing callee is cancelled');
  assert.equal(r.media.closes, 1, 'the lens closes once');
  // a reason that is not one of the local ones is still the plain hang-up, never an invented one
  const r2 = keep(rig());
  await r2.s.dial({ deviceId: DEV, name: 'x' });
  await r2.s.hangup('made-up');
  assert.equal(r2.s.snapshot().reason, 'cancelled', 'an unknown reason is the plain hang-up (a hang-up while ringing out is a cancel), never an invented one');
});

test('C6: a live call reads the mailbox for the other side\'s hang-up, even when its link never reports a close', async () => {
  const t = await liveCall();
  // the other side ends the call through the mailbox, and its link close never reaches this side
  t.store.set(t.session + '/' + CALL_HANGUP, { reason: 'hangup' });
  await t.clock.advance(CALL_LIVE_POLL_MS);
  assert.equal(t.caller.s.snapshot().reason, 'peer-gone', 'the live call ended by the mailbox');
  assert.equal(t.caller.s.snapshot().state, 'idle');
  assert.equal(t.store.has(t.session + '/' + CALL_HANGUP), false, 'the side that read the hang-up removes it');
  assert.equal(t.caller.media.peers[0].closes, 1, 'the link is closed once');
});

test('v1.3.1 (review item 8): a hang-up this side wrote is removed after two of the slowest poll cycles, even when the other side never reads it', async () => {
  const t = await liveCall();
  // the other side is AWAY: its polls see nothing in the mailbox, so it never reads the hang-up (and never removes it)
  const peerGet = t.callee.sig.get;
  t.callee.sig.get = async (s, k) => (k === CALL_HANGUP ? { ok: true, value: undefined } : peerGet(s, k));
  // this side ends the call
  assert.deepEqual(await t.caller.s.hangup('hangup'), { ok: true, code: 'ok' });
  assert.deepEqual(t.store.get(t.session + '/' + CALL_HANGUP), { reason: 'hangup' }, 'the hang-up is written for the peer');
  // the peer has its window to read it: two cycles of the slowest poll it can be on
  await t.clock.advance(2 * CALL_LIVE_POLL_MS - 1);
  assert.equal(t.store.has(t.session + '/' + CALL_HANGUP), true, 'still there while the peer may read it');
  await t.clock.advance(1);
  assert.equal(t.store.has(t.session + '/' + CALL_HANGUP), false, 'then removed: no hang-up is left in the mailbox');
  assert.ok(t.caller.events.includes('A remove:' + CALL_HANGUP), 'this side removed the node it wrote');
});

test('C6: a live call that nobody ends is read at CALL_LIVE_POLL_MS — not every second — and stays live', async () => {
  const t = await liveCall();
  let reads = 0;
  const get = t.caller.sig.get;
  t.caller.sig.get = async (s, k) => { if (k === CALL_HANGUP) reads++; return get(s, k); };
  await t.clock.advance(CALL_LIVE_POLL_MS * 3);
  assert.equal(t.caller.s.snapshot().state, 'live', 'nothing ended the call');
  assert.ok(reads >= 2 && reads <= 4, `read ${reads} times in three live intervals`);
});

test('C6: the other side\'s data channel closing ends the link at once — reported as gone, and once', async () => {
  const m = mediaRig();
  const peer = m.media.createPeer();
  const why = [];
  peer.onClosed((w) => why.push(w));
  const pc = m.made.pcs[m.made.pcs.length - 1];
  assert.equal(typeof pc.dc.onclose, 'function', 'the data channel reports its close');
  pc.dc.onclose();
  assert.deepEqual(why, ['gone']);
  pc.dc.onclose();
  assert.deepEqual(why, ['gone'], 'reported once, like every close of the link');
});

test('the callee\'s refusal is the command\'s answer, and the caller ends with it', async () => {
  const r = keep(rig({ reply: () => ({ ok: false, code: 'call-off' }) }));
  const d = await r.s.dial({ deviceId: DEV, name: 'x' });
  assert.deepEqual(d, { ok: false, code: 'call-off' });
  assert.equal(r.s.snapshot().reason, 'call-off');
  assert.equal(r.media.closes, 1);
  assert.equal(r.sent.filter((s) => s.value.action === 'cancel').length, 0, 'a refused ring is not cancelled');
});

test('C3: a ring that got no receipt (or any answer but the callee\'s own refusal) ends like a withdrawal — the hang-up is written and the ring cancelled', async () => {
  for (const code of ['no-ack', 'write', 'slow', 'error', 'background', 'expired']) {
    const r = keep(rig({ reply: () => ({ ok: false, code }) }));
    const d = await r.s.dial({ deviceId: DEV, name: 'x' });
    assert.deepEqual(d, { ok: false, code }, code);
    assert.equal(r.sent.filter((s) => s.value.action === 'cancel').length, 1, code + ': the cancel went out');
    const session = r.sent[0].value.session;
    assert.deepEqual(r.store.get(session + '/' + CALL_HANGUP), { reason: code }, code + ': the callee is told through the mailbox');
    assert.equal(r.media.closes, 1, code + ': the lens closed once');
    assert.equal(r.s.snapshot().reason, code, code);
    assert.equal(r.s.snapshot().state, 'idle', code);
  }
});

test('C3: the callee\'s OWN refusal is the answer — nothing is written to the mailbox and nothing is cancelled', async () => {
  for (const code of ['native', 'call-off', 'not-foreground', 'call-busy', 'no-permission', 'locked', 'parent-screen', 'busy', 'unsupported', 'bad']) {
    const r = keep(rig({ reply: () => ({ ok: false, code }) }));
    assert.deepEqual(await r.s.dial({ deviceId: DEV, name: 'x' }), { ok: false, code }, code);
    assert.equal(r.sent.filter((s) => s.value.action === 'cancel').length, 0, code + ': not cancelled');
    assert.equal(r.sig.puts.filter((p) => p.k === CALL_HANGUP).length, 0, code + ': nothing was said to the callee');
    assert.equal(r.media.closes, 1, code + ': the lens closed once');
  }
});

test('C3: a late ring whose caller has already hung up is never accepted as a live call', async () => {
  // the caller ended before the ring reached this tablet: its hang-up is in the mailbox
  const r = keep(rig());
  r.store.set(SID + '/' + CALL_HANGUP, { reason: 'hangup' });
  assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), null, 'the ring is judged like any other');
  await r.clock.advance(0); // its first look in the mailbox
  assert.equal(r.s.snapshot().state, 'idle', 'the ring is gone before anybody could accept it');
  assert.equal(r.s.snapshot().reason, 'peer-gone', 'a caller who hung up has departed');
  assert.deepEqual(await r.s.accept(), { ok: false, code: 'no-ring' });
  assert.equal(r.media.opens, 0, 'no lens was ever opened for it');
});

test('C3: a late ring whose caller has taken its offer back is ended at its first look too', async () => {
  const r = keep(rig());
  // no offer and no hang-up node: the caller withdrew, and its offer is gone
  assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), null);
  await r.clock.advance(0);
  assert.equal(r.s.snapshot().state, 'idle');
  assert.equal(r.s.snapshot().reason, 'cancelled');
  assert.deepEqual(await r.s.accept(), { ok: false, code: 'no-ring' });
  assert.equal(r.media.opens, 0);
});

test('C3: a look in the mailbox that FAILS decides nothing — the ring stays up', async () => {
  const r = keep(rig({ failGet: () => true }));
  assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), null);
  await r.clock.advance(CALL_POLL_MS * 3);
  assert.equal(r.s.snapshot().state, 'ringing-in', 'a network failure is not a departure');
});

test('C7: the permission is read AGAIN at the tap — a grant revoked since the ring opens no lens, and the call ends', async () => {
  const r = keep(rig());
  r.store.set(SID + '/' + CALL_OFFER, { type: 'offer', sdp: 'v=0 offer A' });
  assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), null);
  r.status.permitted = false; // revoked on the parent's side, after the ring came up
  assert.deepEqual(await r.s.accept(), { ok: false, code: 'no-permission' });
  assert.equal(r.media.opens, 0, 'no lens: Android\'s prompt never comes up in front of the child');
  assert.equal(r.media.closes, 0, 'nothing was opened, so nothing closes');
  assert.equal(r.s.snapshot().reason, 'no-permission');
  assert.equal(r.s.snapshot().state, 'idle');
});

test('the callee judges first (judgeRing), and opens NO lens before ACCEPT', async () => {
  const cases = [
    [{ on: false }, 'call-off'], [{ native: true }, 'native'], [{ hasCamera: false }, 'native'],
    [{ foreground: false }, 'not-foreground'], [{ busy: true }, 'call-busy'], [{ permitted: false }, 'no-permission'],
    // v1.3.2: the profile's own switch OFF refuses the ring, before anything rings or opens (no lens)
    [{ videoOn: false }, 'video-off']
  ];
  for (const [status, code] of cases) {
    const r = rig({ status });
    assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), code);
    assert.equal(r.s.snapshot().state, 'idle');
    assert.equal(r.ui.log.filter((l) => l[0] === 'showRing').length, 0);
  }
  const r = keep(rig());
  // a caller rings only after its offer is in the mailbox (dial's order), so the callee finds it there
  r.store.set(SID + '/' + CALL_OFFER, { type: 'offer', sdp: 'v=0 offer A' });
  assert.equal(await r.s.ringIn({ session: 'nope', name: 'x' }), 'bad');
  assert.equal(await r.s.ringIn({ session: SID, name: 'אבא' }), null);
  assert.equal(r.s.snapshot().state, 'ringing-in');
  assert.equal(await r.s.ringIn({ session: 's' + 'c'.repeat(19), name: 'y' }), 'call-busy', 'a second ring while one rings');
  const shown = r.ui.log.find((l) => l[0] === 'showRing');
  assert.equal(shown[1].name, 'אבא');
  assert.equal(shown[1].ringMs, CALL_RING_MS);
  await r.clock.advance(CALL_RING_MS - 1);
  assert.equal(r.media.opens, 0, 'a ring opens no lens — not while it rings, not ever without the tap');
  assert.equal(r.events.filter((e) => /put:/.test(e)).length, 0, 'nothing is written before the tap');
  r.store.set(SID + '/' + CALL_OFFER, { type: 'offer', sdp: 'v=0 offer A' });
  const a = await r.s.accept();
  assert.equal(a.ok, true);
  assert.equal(r.media.opens, 1);
  assert.equal(r.media.peers[0].gotOffer, 'v=0 offer A');
  const at = (e) => r.events.indexOf(e);
  assert.ok(at('A openLens') < at('gathered:answer') && at('gathered:answer') < at('A put:' + CALL_ANSWER), 'lens, gathered answer, then the answer in the mailbox');
  assert.equal(r.s.snapshot().state, 'connecting');
  assert.ok(r.logs.includes(callLogLine('ring-in', { name: 'אבא' })));
  assert.ok(r.logs.includes(callLogLine('accepted', {})));
});

test('a ring nobody answers ends after CALL_RING_MS on both sides (timeout)', async () => {
  const t = pair();
  await t.caller.s.dial({ deviceId: DEV, name: 'x' });
  assert.equal(t.callee.s.snapshot().state, 'ringing-in');
  await t.clock.advance(CALL_RING_MS);
  keep(t.caller);
  keep(t.callee);
  assert.equal(t.caller.s.snapshot().reason, 'timeout');
  // THE ORDER (v1.3.2): the callee's ring starts at its receipt, and the caller's only at the ack that follows it,
  // so the callee's own timer runs out first and both ends time out; the caller's withdrawal finds nothing ringing
  assert.equal(t.callee.s.snapshot().reason, 'timeout');
  assert.equal(t.caller.sent.filter((s) => s.value.action === 'cancel').length, 1, 'the caller withdrew its ring');
  assert.equal(t.callee.media.opens, 0);
  assert.equal(t.callee.media.closes, 0, 'the callee never had a lens to close');
  assert.equal(t.caller.media.closes, 1);
  assert.equal(t.caller.ui.banner, '');
  // a callee alone (the withdrawal lost on the way) ends by its own timer
  const r = keep(rig());
  r.store.set(SID + '/' + CALL_OFFER, { type: 'offer', sdp: 'v=0 offer A' });
  await r.s.ringIn({ session: SID, name: 'x' });
  await r.clock.advance(CALL_RING_MS - 1);
  assert.equal(r.s.snapshot().state, 'ringing-in');
  await r.clock.advance(1);
  assert.equal(r.s.snapshot().reason, 'timeout');
  assert.deepEqual(r.store.get(SID + '/' + CALL_HANGUP), { reason: 'timeout' });
  assert.equal(r.media.opens + r.media.closes, 0);
});

test('a ring no tablet has taken gives up after CALL_REACH_MS, not after the ring length (v1.3.2)', async () => {
  // the send itself waits: a closed tablet is being woken and brought online, which the reach window covers.
  // Only the RING waits: the withdrawal that the timeout sends must not replace the ring's resolver.
  const clock = fakeClock();
  let answer = null;
  const caller = rig({ tag: 'A', clock, reply: (to, type, value) => (value.action === 'ring' ? new Promise((r) => { answer = r; }) : { ok: true, code: 'ok' }) });
  const dialing = caller.s.dial({ deviceId: DEV, name: 'x' });
  await until(() => answer !== null, 'the ring was sent');
  assert.equal(caller.s.snapshot().state, 'ringing-out');
  await clock.advance(CALL_REACH_MS - 1);
  assert.equal(caller.s.snapshot().reason, null, 'still waiting for the tablet inside the reach window');
  await clock.advance(1);
  assert.equal(caller.s.snapshot().reason, 'timeout', 'a ring nobody took ends at the reach window');
  answer({ ok: false, code: 'unavailable' });
  assert.equal((await dialing).ok, false);
});

test('a ring the tablet took at 60 s still rings CALL_RING_MS from the moment it was taken (v1.3.2)', async () => {
  const clock = fakeClock();
  let answer = null;
  const caller = rig({ tag: 'A', clock, reply: () => new Promise((r) => { answer = r; }) });
  const dialing = caller.s.dial({ deviceId: DEV, name: 'x' });
  await flush();
  await clock.advance(60000);
  answer({ ok: true, code: 'ok' });
  assert.equal((await dialing).ok, true);
  assert.equal(caller.s.snapshot().state, 'ringing-out');
  await clock.advance(CALL_RING_MS - 1);
  assert.equal(caller.s.snapshot().reason, null, 'the taken ring rings its full length');
  await clock.advance(1);
  assert.equal(caller.s.snapshot().reason, 'timeout');
});

test('a tablet that is online but off the screen is woken ONCE for its ring, and the ring is asked again (v1.3.2)', async () => {
  const wakes = [];
  const t = pair({
    callee: { status: { foreground: false } },
    caller: {
      wakeFor: async (deviceId) => { wakes.push(deviceId); t.callee.status.foreground = true; return { ok: true, code: 'ok' }; }
    }
  });
  const dialing = t.caller.s.dial({ deviceId: DEV, name: 'אמא' });
  await until(() => wakes.length === 1, 'the refused ring asked for its wake');
  // one more turn, so the wait for the retry is on the clock before the test moves the clock
  await flush();
  assert.deepEqual(wakes, [DEV], 'the tablet is woken for its ring');
  assert.equal(t.callee.s.snapshot().state, 'idle', 'the first ring was refused, so nothing rang');
  await t.clock.advance(CALL_WAKE_WAIT_MS);
  const d = await dialing;
  assert.equal(d.ok, true, 'the ring is asked again once the wake had time to bring the app up');
  assert.equal(t.callee.s.snapshot().state, 'ringing-in');
  assert.equal(t.caller.sent.filter((s) => s.value.action === 'ring').length, 2, 'one refused ring and one retry');
  assert.deepEqual(wakes, [DEV], 'one wake, never a second one for the same ring');
});

test("a refused ring with no wake to retry on ends with the tablet's reason, and nothing is asked again (v1.3.2)", async () => {
  const t = pair({
    callee: { status: { foreground: false } },
    caller: { wakeFor: async () => ({ ok: false, code: 'unavailable' }) }
  });
  const d = await t.caller.s.dial({ deviceId: DEV, name: 'x' });
  assert.equal(d.ok, false);
  assert.equal(d.code, 'not-foreground');
  assert.equal(t.caller.sent.filter((s) => s.value.action === 'ring').length, 1, 'no second ring without a wake');
});

test('a refused ring stops a native ring a wake began, EXCEPT an off-screen refusal, which is the ring the wake is for (v1.3.2)', async () => {
  const offer = { type: 'offer', sdp: 'v=0 offer A' };
  const busy = rig({ status: { busy: true } });
  busy.store.set(SID + '/' + CALL_OFFER, offer);
  assert.equal(await busy.s.ringIn({ session: SID, name: 'x' }), 'call-busy');
  assert.equal(busy.ui.log.filter((l) => l[0] === 'stopNativeRing').length, 1, 'a final refusal stops the native ring');
  const dark = rig({ status: { foreground: false } });
  dark.store.set(SID + '/' + CALL_OFFER, offer);
  assert.equal(await dark.s.ringIn({ session: SID, name: 'x' }), 'not-foreground');
  assert.equal(dark.ui.log.filter((l) => l[0] === 'stopNativeRing').length, 0, 'the off-screen refusal leaves the native ring sounding');
});

test('a call that does not connect within CALL_CONNECT_MS ends (timeout), lens closed once', async () => {
  const t = pair();
  await t.caller.s.dial({ deviceId: DEV, name: 'x' });
  await t.callee.s.accept();
  await t.clock.advance(CALL_POLL_MS);
  assert.equal(t.caller.s.snapshot().state, 'connecting');
  assert.equal(t.caller.media.peers[0].gotAnswer, 'v=0 answer B', 'the caller applied the callee\'s answer');
  await t.clock.advance(CALL_CONNECT_MS);
  keep(t.caller);
  keep(t.callee);
  // the callee's wait began first (at its tap): it gives up, and the caller reads that it left
  assert.equal(t.callee.s.snapshot().reason, 'timeout');
  assert.equal(t.caller.s.snapshot().reason, 'peer-gone');
  assert.equal(t.caller.media.closes, 1);
  assert.equal(t.callee.media.closes, 1);
  // a caller alone ends by its own connect timer
  const r = keep(rig());
  const d = await r.s.dial({ deviceId: DEV, name: 'x' });
  await flush(); // the first look in the mailbox, started by dial, is over
  r.store.set(d.session + '/' + CALL_ANSWER, { type: 'answer', sdp: 'v=0 answer' });
  await r.clock.advance(CALL_POLL_MS);
  assert.equal(r.s.snapshot().state, 'connecting');
  await r.clock.advance(CALL_CONNECT_MS - 1);
  assert.equal(r.s.snapshot().state, 'connecting');
  await r.clock.advance(1);
  assert.equal(r.s.snapshot().reason, 'timeout');
  assert.equal(r.media.closes, 1);
});

test('the whole call: ring, accept, live, chat and a reaction, hang-up — the path is nextCallState\'s', async () => {
  const t = await liveCall();
  const { caller, callee } = t;
  assert.equal(callee.ui.banner, callBannerText('live', 0));
  await t.clock.advance(5000);
  assert.equal(caller.ui.banner, callBannerText('live', 5000), 'the banner counts the call');
  assert.equal(caller.s.sendChat('  שלום!  '), true);
  assert.deepEqual(callee.ui.log.filter((l) => l[0] === 'addChat').pop(), ['addChat', { mine: false, text: 'שלום!' }]);
  assert.equal(callee.s.sendReaction('\u{1F44D}'), true);
  assert.deepEqual(caller.ui.log.filter((l) => l[0] === 'showReaction').pop(), ['showReaction', '\u{1F44D}', false]);
  assert.equal(callee.s.sendReaction('💩'), false, 'only the bar\'s reactions');
  assert.equal(caller.s.sendChat(''), false);
  caller.s.setFilter('bw');
  assert.equal(caller.media.filters.pop(), 'grayscale(1)');
  caller.s.setFilter('nope');
  assert.equal(caller.media.filters.pop(), 'none');

  await caller.s.hangup('hangup');
  assert.equal(caller.s.snapshot().reason, 'hangup');
  assert.deepEqual(t.store.get(t.session + '/' + CALL_HANGUP), { reason: 'hangup' }, 'the other side is told through the mailbox');
  // the callee learns it from the link (the peer's close) — or from the mailbox
  callee.media.peers[0].drop('gone');
  keep(caller);
  keep(callee);
  assert.equal(callee.s.snapshot().reason, 'peer-gone');
  assert.equal(caller.media.closes, 1);
  assert.equal(callee.media.closes, 1);
  assert.deepEqual(caller.s.snapshot().transitions.map((x) => x[2]), ['ringing-out', 'connecting', 'live', 'ended', 'idle']);
  assert.deepEqual(callee.s.snapshot().transitions.map((x) => x[2]), ['ringing-in', 'connecting', 'live', 'ended', 'idle']);
  assert.ok(caller.logs.includes(callLogLine('ended', { reason: 'hangup' })));
  assert.equal(caller.ui.banner, '');
});

test('decline: the callee says no, the caller reads "declined" from the mailbox — no lens on the callee', async () => {
  const t = pair();
  await t.caller.s.dial({ deviceId: DEV, name: 'x' });
  const r = await t.callee.s.decline();
  assert.equal(r.ok, true);
  await t.clock.advance(CALL_POLL_MS);
  keep(t.caller);
  keep(t.callee);
  assert.equal(t.callee.s.snapshot().reason, 'declined');
  assert.equal(t.caller.s.snapshot().reason, 'declined');
  assert.equal(t.callee.media.opens + t.callee.media.closes, 0);
  assert.equal(t.caller.media.closes, 1);
  assert.equal(t.caller.sent.filter((s) => s.value.action === 'cancel').length, 0, 'a declined call is not cancelled back');
  assert.equal(await t.callee.s.accept().then((x) => x.code), 'no-ring', 'nothing left to accept');
});

test('cancel: the caller withdraws its ring; the callee judges it (judgeCancel)', async () => {
  const t = pair();
  const d = await t.caller.s.dial({ deviceId: DEV, name: 'x' });
  assert.equal(t.callee.s.cancelRing('s' + 'z'.repeat(19)), 'no-ring', 'another session\'s cancel');
  await t.caller.s.hangup(); // BACK while it rings = withdraw
  keep(t.caller);
  keep(t.callee);
  assert.equal(t.caller.s.snapshot().reason, 'cancelled');
  assert.deepEqual(t.caller.sent.pop().value, { action: 'cancel', session: d.session });
  assert.equal(t.callee.s.snapshot().reason, 'cancelled');
  assert.equal(t.callee.media.opens, 0);
  assert.equal(t.caller.media.closes, 1);
  assert.equal(t.callee.s.cancelRing(d.session), 'no-ring', 'a cancel with no ring');
});

test('background, off, error, peer gone and the cap each end the call with their reason — the lens closed exactly once', async () => {
  for (const [how, reason, theySaidIt] of [
    [(t) => t.caller.s.hangup('background'), 'background', false],
    [(t) => t.caller.s.hangup('off'), 'off', false],
    [(t) => t.caller.media.peers[0].drop('error'), 'error', false],
    [(t) => t.caller.media.peers[0].drop('gone'), 'peer-gone', false],
    [(t) => t.caller.s.onSignal('hangup', { reason: 'hangup' }), 'peer-gone', true],
    [(t) => t.clock.advance(CALL_MAX_MS), 'cap', false]
  ]) {
    const t = await liveCall();
    await how(t);
    await flush();
    keep(t.caller);
    assert.equal(t.caller.s.snapshot().reason, reason);
    assert.equal(t.caller.s.snapshot().state, 'idle');
    assert.equal(t.caller.media.closes, 1, reason + ': the lens closes once');
    // a second ending, and the link dying after it, change nothing
    await t.caller.s.hangup();
    t.caller.media.peers[0].drop('gone');
    assert.equal(t.caller.media.closes, 1, reason + ': and never twice');
    assert.equal(t.caller.s.snapshot().reason, reason);
    const told = t.caller.sig.puts.filter((p) => p.k === CALL_HANGUP).map((p) => p.v.reason);
    assert.deepEqual(told, theySaidIt ? [] : [reason], 'the other side is told — unless it said it');
  }
  // while ringing and while connecting, too
  const t1 = pair();
  await t1.caller.s.dial({ deviceId: DEV, name: 'x' });
  await t1.callee.s.hangup('background');
  keep(t1.callee);
  assert.equal(t1.callee.s.snapshot().reason, 'background');
  await t1.clock.advance(CALL_POLL_MS);
  keep(t1.caller);
  assert.equal(t1.caller.s.snapshot().reason, 'peer-gone');
  const t2 = pair();
  await t2.caller.s.dial({ deviceId: DEV, name: 'x' });
  await t2.callee.s.accept();
  await t2.callee.s.hangup('off');
  keep(t2.callee);
  assert.equal(t2.callee.s.snapshot().reason, 'off');
  assert.equal(t2.callee.media.closes, 1);
  // a hang-up while connecting: the call ends, and says "hangup" (the table has that event there now)
  const t3 = pair();
  await t3.caller.s.dial({ deviceId: DEV, name: 'x' });
  await t3.callee.s.accept();
  await t3.callee.s.hangup();
  keep(t3.callee);
  assert.equal(t3.callee.s.snapshot().reason, 'hangup');
  assert.equal(t3.callee.media.closes, 1);
  // an answer that will not apply is an error
  const t4 = pair({ caller: { peer: { acceptFails: true } } });
  await t4.caller.s.dial({ deviceId: DEV, name: 'x' });
  await t4.callee.s.accept();
  await t4.clock.advance(CALL_POLL_MS);
  keep(t4.caller);
  assert.equal(t4.caller.s.snapshot().reason, 'error');
  assert.equal(t4.caller.media.closes, 1);
});

test('an end that comes while the callee\'s camera is still opening closes it — once — and nothing attaches after', async () => {
  const r = keep(rig());
  r.store.set(SID + '/' + CALL_OFFER, { type: 'offer', sdp: 'v=0' });
  await r.s.ringIn({ session: SID, name: 'x' });
  const release = r.holdLens();
  const pending = r.s.accept();
  await flush();
  assert.equal(r.media.opens, 1);
  await r.s.hangup('background');
  assert.equal(r.media.closes, 1, 'closed while opening');
  release();
  const a = await pending;
  assert.equal(a.ok, false);
  assert.equal(r.media.closes, 1);
  assert.equal(r.ui.log.filter((l) => l[0] === 'attachLocal').length, 0);
  assert.equal(r.media.peers.length, 0, 'no link was made');
});

test('TOTAL: junk deps are a refusal, never a throw', async () => {
  const evil = new Proxy({}, { get() { throw new Error('getter'); } });
  const good = rig();
  const partials = [
    undefined, null, 0, 42, 'x', [], {}, evil, () => {},
    { media: {}, sig: {}, send: () => {}, clock: {}, ui: {} },
    { media: { openLens() {}, closeLens() {}, createPeer() {} }, sig: { put() {}, get() {}, remove() {} }, send: 5, clock: { now() {}, setTimeout() {}, clearTimeout() {} }, ui: {} }
  ];
  for (const d of partials) {
    const s = createCallSession(d);
    assert.deepEqual(await s.dial({ deviceId: DEV, name: 'x' }), { ok: false, code: 'error' });
    assert.equal(await s.ringIn({ session: SID, name: 'x' }), 'native');
    assert.equal((await s.accept()).ok, false);
    assert.equal((await s.decline()).ok, false);
    assert.equal((await s.hangup('hangup')).ok, false);
    assert.equal(s.cancelRing(SID), 'no-ring');
    assert.equal(s.onSignal('answer', {}), false);
    assert.equal(s.sendChat('hi'), false);
    assert.equal(s.snapshot().state, 'idle');
  }
  // junk arguments to a good session
  const s = good.s;
  for (const junk of [undefined, null, 7, 'x', [], {}, evil, { deviceId: 5 }, { deviceId: 'D'.repeat(20) }]) {
    assert.equal((await s.dial(junk)).ok, false);
    assert.equal(await s.ringIn(junk), 'bad');
    assert.equal(s.cancelRing(junk), 'no-ring');
    assert.equal(s.onSignal(junk, junk), false);
    assert.equal(s.sendChat(junk), false);
    assert.equal(s.sendReaction(junk), false);
    assert.equal(s.setFilter(junk), true);
  }
  assert.equal(good.media.opens, 0);
  // effects that THROW do not break the call's bookkeeping
  const clock = fakeClock();
  const boom = () => { throw new Error('boom'); };
  const s2 = createCallSession({
    media: { openLens: boom, closeLens: boom, createPeer: boom },
    sig: { put: boom, get: boom, remove: boom },
    send: boom, clock, log: boom,
    ui: { showRing: boom, hideRing: boom, showCall: boom, hideCall: boom, setBanner: boom },
    status: boom, random: boom
  });
  assert.deepEqual(await s2.dial({ deviceId: DEV, name: 'x' }), { ok: false, code: 'error' }, 'no randomness, no session');
  assert.equal(await s2.ringIn({ session: SID, name: 'x' }), 'call-off', 'a status that throws is no arming');
  assert.equal(s2.snapshot().state, 'idle');
});

test('every transition any scenario above took is exactly what nextCallState says, and they chain', () => {
  assert.ok(ALL_TRANSITIONS.length >= 20, 'the scenarios above recorded their paths');
  let seen = 0;
  for (const path of ALL_TRANSITIONS) {
    let at = 'idle';
    for (const [from, ev, to] of path) {
      assert.equal(from, at, 'a transition starts where the last one ended');
      assert.equal(nextCallState(from, ev), to, `${from} --${ev}--> ${to}`);
      at = to;
      seen++;
    }
    assert.equal(at, 'idle', 'every finished call is back at idle');
  }
  assert.ok(seen > 60);
});

/* ---------------- the media half: peek.js createCallMedia (the one capture module) ---------------- */


function fakeTrack(kind) { return { kind, stopped: 0, stop() { this.stopped++; }, getSettings: () => ({ width: 320, height: 240 }) }; }
function fakeStream(tracks) {
  return {
    tracks,
    getTracks() { return this.tracks.slice(); },
    getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); },
    getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); },
    addTrack(t) { this.tracks.push(t); }
  };
}
function mediaRig(o = {}) {
  const clock = fakeClock();
  const made = { canvases: [], pcs: [], asked: [] };
  const doc = {
    createElement(tag) {
      if (tag === 'canvas') {
        const ctx = { filter: o.noFilter ? undefined : 'none', draws: 0, filterAtDraw: null, drawImage() { this.draws++; this.filterAtDraw = this.filter; } };
        const c = { ctx, getContext: () => ctx, captureStream: o.noStream ? undefined : () => fakeStream([fakeTrack('video')]) };
        made.canvases.push(c);
        return c;
      }
      return { readyState: 4, play: () => Promise.resolve(), srcObject: null };
    }
  };
  class PC {
    constructor(cfg) { this.cfg = cfg; this.tracks = []; this.iceGatheringState = 'new'; this.listeners = []; made.pcs.push(this); }
    addTrack(t) { this.tracks.push(t); }
    createDataChannel(label, opts) { this.dc = { label, opts, readyState: 'open', sent: [], send(x) { this.sent.push(x); }, close() {} }; return this.dc; }
    async createOffer() { return { type: 'offer', sdp: 'o' }; }
    async setLocalDescription(d) {
      this.localDescription = { sdp: 'v=0 no-candidates' };
      this.iceGatheringState = 'gathering';
      clock.setTimeout(() => {
        this.localDescription = { sdp: 'v=0 with-candidates' };
        this.iceGatheringState = 'complete';
        for (const f of this.listeners) f();
      }, 300);
      return d;
    }
    addEventListener(_e, f) { this.listeners.push(f); }
    removeEventListener() {}
    close() { this.closed = true; }
  }
  let gate = null;
  const raw = fakeStream([fakeTrack('video'), fakeTrack('audio')]);
  const media = createCallMedia({
    doc, PeerConnection: PC, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    getUserMedia: async (c) => { made.asked.push(c); if (gate) await gate; return raw; }
  });
  return { media, clock, made, raw, hold() { let r; gate = new Promise((x) => { r = x; }); return () => { gate = null; r(); }; } };
}

test('createCallMedia: the filter is drawn on the OUTGOING picture; without ctx.filter the raw camera is sent', async () => {
  const m = mediaRig();
  const out = await m.media.openLens(null);
  assert.deepEqual(m.made.asked[0], CALL_CONSTRAINTS);
  assert.notEqual(out, m.raw, 'the canvas stream is what is sent');
  assert.equal(out.getAudioTracks()[0], m.raw.getAudioTracks()[0], 'the microphone rides along');
  assert.equal(m.media.filterActive(), true);
  m.media.setFilterCss('grayscale(1)');
  await m.clock.advance(200);
  const ctx = m.made.canvases[m.made.canvases.length - 1].ctx;
  assert.ok(ctx.draws > 0);
  assert.equal(ctx.filterAtDraw, 'grayscale(1)', 'the camera picture is drawn through the filter (the tint and the overlay are not, pinned in callmedia.test.mjs)');
  assert.equal(m.media.closeLens(), true);
  assert.ok(m.raw.tracks.every((t) => t.stopped >= 1), 'camera and microphone stopped');
  assert.equal(m.media.closeLens(), false, 'idempotent');

  const n = mediaRig({ noFilter: true });
  assert.equal(await n.media.openLens(null), n.raw, 'no ctx.filter: the raw camera track is sent');
  assert.equal(n.media.filterActive(), false);
  const k = mediaRig({ noStream: true });
  assert.equal(await k.media.openLens(null), k.raw, 'no canvas stream: the raw camera track is sent');
});

test('createCallMedia: a close while the camera opens stops the late stream; the link is host-only and non-trickle', async () => {
  const m = mediaRig();
  const release = m.hold();
  const p = m.media.openLens(null);
  m.media.closeLens();
  release();
  await assert.rejects(p);
  assert.ok(m.raw.tracks.every((t) => t.stopped >= 1), 'the stream that arrived after the close was stopped');

  const q = mediaRig();
  await q.media.openLens(null);
  const peer = q.media.createPeer();
  const pc = q.made.pcs[0];
  assert.deepEqual(pc.cfg, { iceServers: [] }, 'no STUN, no TURN: the home network only');
  assert.equal(pc.tracks.length, 2);
  assert.deepEqual(pc.dc.opts, { negotiated: true, id: 0, ordered: true });
  let sdp = null;
  const offered = peer.offer().then((s) => { sdp = s; });
  await flush();
  assert.equal(sdp, null, 'the offer waits for ICE gathering');
  await q.clock.advance(300);
  await offered;
  assert.equal(sdp, 'v=0 with-candidates', 'the offer carries every candidate (non-trickle)');
  assert.ok(CALL_GATHER_MAX_MS > 300);
  assert.equal(peer.send({ k: 'chat', text: 'hi' }), true);
  assert.equal(pc.dc.sent[0], '{"k":"chat","text":"hi"}');
});

test('v1.3.2: a profile switched OFF ends a live call and a ringing one with its own reason; the lens closes once; the other side is told', async () => {
  const t = await liveCall();
  await t.caller.s.hangup('profile-off');
  await flush();
  keep(t.caller);
  assert.equal(t.caller.s.snapshot().reason, 'profile-off');
  assert.equal(t.caller.s.snapshot().state, 'idle');
  assert.equal(t.caller.media.closes, 1, 'the lens closes once');
  assert.deepEqual(t.caller.sig.puts.filter((p) => p.k === CALL_HANGUP).map((p) => p.v.reason), ['profile-off'], 'the other side is told why');
  const r = pair();
  await r.caller.s.dial({ deviceId: DEV, name: 'x' });
  await r.callee.s.hangup('profile-off');
  keep(r.callee);
  assert.equal(r.callee.s.snapshot().reason, 'profile-off');
  assert.equal(r.callee.s.snapshot().state, 'idle');
  assert.equal(r.callee.media.opens, 0, 'a ring that was never answered opens no lens');
  await r.clock.advance(CALL_POLL_MS);
  keep(r.caller);
  assert.equal(r.caller.s.snapshot().reason, 'peer-gone');
});
