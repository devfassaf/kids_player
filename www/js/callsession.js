// callsession.js — ONE live video call between two of the family's devices, start to end
// (v1.3.0, docs/REMOTE_CONTROL.md §14.3 Phase 3).
//
// This module is the call's CONTROLLER: it orders the steps, keeps the timers and moves the
// state — every decision it takes is calllogic.js's (the only import), and every effect is
// INJECTED (deps), so node drives the whole call with fakes (test/callsession.test.mjs).
// It names no page API at all: the lens and the peer link are the capture module's
// (peek.js createCallMedia), handed in by app.js as deps.media — this file may not import it.
//
// THE RULES IT KEEPS (each pinned by a test):
//   - The CALLER's own tap is its consent: its lens opens at once. It makes the offer, waits for
//     ICE gathering to complete (non-trickle, host candidates only), writes the SEALED offer to
//     sig/<session>/calloffer — and only then rings. An offer that cannot be written rings nobody.
//   - The CALLEE judges a ring first (calllogic.judgeRing); its refusal is the command's answer.
//     NO lens opens on the callee before the child taps ACCEPT on the ring card, a group call's join included (V5,
//     28.12.2026). The ring is answered at once and the accept waits for the tap, so the joiner's ring is never held by
//     the member's ICE gathering (C1).
//   - Every way a call ends (decline, cancel, hang-up, background, off, error, the other side
//     gone, the cap, a ring or a connect that timed out) closes the lens EXACTLY once, and the
//     other side is told through sig/<session>/callhangup ({ reason }) unless it was the one
//     that ended it.
//   - The state moves ONLY through calllogic.nextCallState.
//   - TOTAL: junk deps or junk arguments are a refusal, never a throw.
//
// deps:
//   media  { openLens(constraints) → Promise<stream>, closeLens(), createPeer() → peer,
//            setFilterCss?(css) }
//          peer { offer() → sdp, answer(offerSdp) → sdp, acceptAnswer(sdp), onConnected(cb),
//                 onClosed(cb('error' | 'gone')), onRemoteStream?(cb), onMessage?(cb), send(obj),
//                 setFilterCss?(css), close() }
//   sig    { put(session, k, value) → {ok}, get(session, k) → {ok, value}, remove(session, k) }
//   send(deviceId, type, value) → Promise<{ ok, code }> — the command AND its answer (the callee's
//          judge code on a refusal)
//   clock  { now(), setTimeout(fn, ms), clearTimeout(id) }
//   log(line)                       — an activity-log line (calllogic.callLogLine)
//   ui     { showRing(info), hideRing(), showCall(snapshot), hideCall(), setBanner(text),
//            attachLocal?(stream), attachRemote?(stream), addChat?({mine, text}),
//            showReaction?(emoji, mine) }
//   status?() → { native, on, videoOn, hasCamera, foreground, busy, permitted } — the callee's facts for judgeRing (v1.3.2: videoOn = the profile's own switch)
//   selfName?  — this device's name (a string or a function), carried in the ring
//   random?(n) → n random bytes (the session id); defaults to the page's crypto
//   onData?(peerId, m) — v1.3.2: a data message that is neither chat nor a reaction (the room's roster, mute, ask)
//   onLive?(peerId, role) — the link went live; onEnd?(peerId, reason) — the call ended (after its state reset)

import {
  CALL_OFFER, CALL_ANSWER, CALL_HANGUP, CALL_RING_MS, CALL_CONNECT_MS, CALL_MAX_MS, CALL_REACH_MS, CALL_WAKE_WAIT_MS,
  CALL_FILTERS, filterCss, readCallValue, judgeRing, judgeCancel, nextCallState, callBannerText,
  callLogLine, readChatText, readReaction, refusedByCallee
} from './calllogic.js';

/** How often a side looks in the mailbox for the answer or a hang-up while the call is not live. */
export const CALL_POLL_MS = 1000;

/** While the call IS live the mailbox is still read for the other side's hang-up, this often: the peer
 *  link's own close is the fast path, and this is what ends a live call whose close never arrives (C6). */
export const CALL_LIVE_POLL_MS = 4000;

const DEVICE_RE = /^d[0-9a-z]{19}$/;
const SESSION_RE = /^s[0-9a-z]{19}$/;
const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';
const PATH_MAX = 64;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const isFn = (f) => typeof f === 'function';

function prop(o, k) {
  try { return o == null ? undefined : o[k]; } catch { return undefined; }
}
function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}
async function safeAsync(fn, fallback) {
  try { return await fn(); } catch { return fallback; }
}

/** The reasons a call may be ended with from outside (BACK, the lifecycle, the calls switch turned off,
 *  and a screen that covers the app — a site viewer or a fullscreen video, whose screen hides the call: C1). */
const LOCAL_REASONS = Object.freeze(['hangup', 'background', 'off', 'error', 'timeout', 'covered', 'rest', 'profile-off']);

/**
 * Which transition event ends a call for a given reason, tried in order: the reason's own events
 * first, then the general ones. The table (calllogic) has no `error` while RINGING; there the first
 * general event that ends the call stands in, and the REASON (what both logs and both banners say)
 * stays the true one.
 */
const END_EVENTS = Object.freeze({
  hangup: ['hangup'],
  declined: ['decline'],
  cancelled: ['cancel'],
  timeout: ['timeout'],
  error: ['error'],
  background: ['background'],
  off: ['off'],
  'peer-gone': ['peer-gone'],
  cap: ['cap'],
  'call-busy': ['decline'],
  'call-off': ['decline'],
  native: ['decline'],
  'not-foreground': ['decline'],
  covered: ['hangup'],
  rest: ['hangup'],
  // v1.3.2: the profile's switch went OFF: it ends a ringing or a live call the way the calls switch does ('off')
  'profile-off': ['off'],
  // a callee's refusal under the profile's switch: the caller's ring is declined
  'video-off': ['decline']
});
const END_FALLBACK = Object.freeze(['error', 'cancel', 'decline', 'timeout', 'background']);

function endEventFor(state, reason) {
  const own = hasOwn(END_EVENTS, reason) ? END_EVENTS[reason] : [];
  for (const ev of [...own, ...END_FALLBACK]) if (nextCallState(state, ev) === 'ended') return ev;
  return null;
}

function readDeps(d) {
  try {
    if (!isObj(d)) return null;
    const media = d.media;
    const sig = d.sig;
    const clock = d.clock;
    const ui = d.ui;
    const send = d.send;
    if (!isObj(media) || !isFn(media.openLens) || !isFn(media.closeLens) || !isFn(media.createPeer)) return null;
    if (!isObj(sig) || !isFn(sig.put) || !isFn(sig.get) || !isFn(sig.remove)) return null;
    if (!isFn(send)) return null;
    if (!isObj(clock) || !isFn(clock.now) || !isFn(clock.setTimeout) || !isFn(clock.clearTimeout)) return null;
    if (!isObj(ui) || !['showRing', 'hideRing', 'showCall', 'hideCall', 'setBanner'].every((k) => isFn(ui[k]))) return null;
    const selfName = d.selfName;
    return {
      media, sig, send, clock, ui,
      // v1.3.2: one wake for a tablet that refused a ring as 'not-foreground' (optional: without it no retry is made)
      wakeFor: isFn(d.wakeFor) ? d.wakeFor : null,
      log: isFn(d.log) ? d.log : () => {},
      // v1.3.2: the room's hook for the data a pair receives that is not chat or a reaction (roster, mute, ask)
      onData: isFn(d.onData) ? d.onData : null,
      // v1.3.2: the room's hooks — a pair went live (its peer and role), a pair ended (its peer and why)
      onLive: isFn(d.onLive) ? d.onLive : null,
      onEnd: isFn(d.onEnd) ? d.onEnd : null,
      status: isFn(d.status) ? d.status : () => ({}),
      selfName: isFn(selfName) ? selfName : () => selfName,
      random: isFn(d.random) ? d.random : (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))
    };
  } catch {
    return null;
  }
}

function clipName(x) {
  // readCallValue clips a name exactly as the command catalog does
  const v = readCallValue({ action: 'ring', session: 's0000000000000000000', name: x });
  return v.ok ? v.value.name : '';
}

const IDLE_SNAPSHOT = Object.freeze({
  state: 'idle', role: null, session: null, peerId: null, peerName: '', reason: null,
  elapsedMs: 0, filter: 'none', banner: '', transitions: []
});

/** The session a junk set of deps gets: every entry point is a refusal, none throws. */
function refusedSession() {
  const no = { ok: false, code: 'error' };
  return Object.freeze({
    dial: async () => no,
    ringIn: async () => 'native',
    accept: async () => no,
    decline: async () => no,
    hangup: async () => no,
    cancelRing: () => 'no-ring',
    onSignal: () => false,
    sendChat: () => false,
    sendReaction: () => false,
    setFilter: () => false,
    sendData: () => false,
    snapshot: () => ({ ...IDLE_SNAPSHOT, transitions: [] })
  });
}

/**
 * @returns { dial({deviceId, name}), ringIn({session, name}) → judge code | null, accept(),
 *            decline(), hangup(reason), cancelRing(session) → judge code | null,
 *            onSignal(kind, payload), sendChat(text), sendReaction(emoji), setFilter(name),
 *            snapshot() }
 */
export function createCallSession(rawDeps) {
  const deps = readDeps(rawDeps);
  if (!deps) return refusedSession();
  const { media, sig, send, clock, ui } = deps;

  let state = 'idle';
  /** The call in progress, or null: { role, session, peerId, peerName, ended, reason, rung,
   *  lensWanted, peer, startedAt, liveAt, filter, timers }. */
  let call = null;
  let lastReason = null;
  let filter = 'none';
  const transitions = [];

  const now = () => {
    const t = safe(() => clock.now(), 0);
    return typeof t === 'number' && Number.isFinite(t) ? t : 0;
  };
  const log = (line) => { if (line) safe(() => deps.log(line)); };
  const uiCall = (k, ...a) => { if (isFn(prop(ui, k))) safe(() => ui[k](...a)); };
  const live = (c) => !!c && call === c && !c.ended;

  /** THE ONE PLACE THE STATE MOVES. → whether it moved. */
  function move(ev) {
    const from = state;
    const to = nextCallState(from, ev);
    if (to === from) return false;
    state = to;
    transitions.push([from, ev, to]);
    if (transitions.length > PATH_MAX) transitions.shift();
    return true;
  }

  /** A pause on the clock. Never rejects: a clock that throws ends the pause at once. */
  function pause(ms) {
    return new Promise((resolve) => { try { clock.setTimeout(resolve, ms); } catch { resolve(); } });
  }

  function setT(c, key, fn, ms) {
    clearT(c, key);
    c.timers[key] = safe(() => clock.setTimeout(() => {
      c.timers[key] = null;
      if (live(c)) fn();
    }, ms), null);
  }
  function clearT(c, key) {
    if (c.timers[key] !== null && c.timers[key] !== undefined) safe(() => clock.clearTimeout(c.timers[key]));
    c.timers[key] = null;
  }

  function newSession() {
    const b = safe(() => deps.random(19), null);
    if (!b || typeof b.length !== 'number' || b.length < 19) return null;
    let s = 's';
    for (let i = 0; i < 19; i++) {
      const n = Number(b[i]);
      if (!Number.isFinite(n)) return null;
      s += BASE36[Math.abs(Math.floor(n)) % 36];
    }
    return SESSION_RE.test(s) ? s : null;
  }

  function newCall(role, session, peerId, peerName) {
    return {
      role, session, peerId, peerName, ended: false, reason: null, rung: false, lensWanted: false,
      peer: null, startedAt: now(), liveAt: 0,
      timers: { ring: null, connect: null, cap: null, tick: null, poll: null }
    };
  }

  function snapshot() {
    const c = call;
    const elapsedMs = c && state === 'live' && c.liveAt ? Math.max(0, now() - c.liveAt) : 0;
    return {
      state,
      role: c ? c.role : null,
      session: c ? c.session : null,
      peerId: c ? c.peerId : null,
      peerName: c ? c.peerName : '',
      reason: lastReason,
      elapsedMs,
      filter,
      banner: callBannerText(state, elapsedMs),
      transitions: transitions.map((t) => t.slice())
    };
  }

  /** The banner follows the state (calllogic.callBannerText; '' hides it), and the call screen
   *  is up in every state where a lens may be on. */
  function paint() {
    const snap = snapshot();
    uiCall('setBanner', snap.banner);
    if (state === 'ringing-out' || state === 'connecting' || state === 'live') uiCall('showCall', snap);
  }

  /**
   * END the call. Idempotent per call. The order: the state moves, every timer stops, the peer
   * link closes, the lens closes (once — and only if this side ever asked for it), the other
   * side is told, the screens and the banner go, the log is written, and the state resets.
   * opts.fromPeer: the other side ended it (its hang-up, its cancel, its refusal) — not echoed.
   * opts.quiet: nobody was ever rung — nothing to tell.
   */
  function end(c, reason, opts = {}) {
    if (!live(c)) return false;
    const was = state;
    let r = typeof reason === 'string' ? reason : 'error';
    if (r === 'hangup' && was === 'ringing-out') r = 'cancelled';
    if (r === 'hangup' && was === 'ringing-in') r = 'declined';
    c.ended = true;
    c.reason = r;
    const ev = endEventFor(was, r);
    if (ev) move(ev);
    for (const k of Object.keys(c.timers)) clearT(c, k);
    if (c.peer) safe(() => c.peer.close());
    if (c.lensWanted) {
      c.lensWanted = false;
      safe(() => media.closeLens());
    }
    if (!opts.fromPeer && !opts.quiet) {
      void safeAsync(() => sig.put(c.session, CALL_HANGUP, { reason: r }), null);
      // v1.3.1 (review item 8): the hang-up this side wrote is removed after two of the slowest poll cycles, so the
      // peer can read it. A side that is closed before then leaves the node in the device's signalling journal,
      // and the next start sweeps it (remote.js sweepSignalling).
      safe(() => clock.setTimeout(() => { safe(() => sig.remove(c.session, CALL_HANGUP)); }, 2 * CALL_LIVE_POLL_MS));
      if (c.role === 'caller' && was === 'ringing-out' && c.rung) {
        void safeAsync(() => send(c.peerId, 'call', { action: 'cancel', session: c.session }), null);
      }
    }
    // each side removes what it wrote, and the side that READ a hang-up removes that too
    safe(() => sig.remove(c.session, c.role === 'caller' ? CALL_OFFER : CALL_ANSWER));
    if (opts.fromPeer) safe(() => sig.remove(c.session, CALL_HANGUP));
    uiCall('hideRing');
    uiCall('hideCall');
    uiCall('setBanner', '');
    log(callLogLine('ended', { reason: r }));
    lastReason = r;
    call = null;
    move('reset');
    // v1.3.2: the room learns that this pair is over (its peer and why) — after the state has been reset
    if (deps.onEnd) safe(() => deps.onEnd(c.peerId, r));
    return true;
  }

  function onPeerHangup(c, v) {
    if (!live(c)) return false;
    const said = prop(v, 'reason');
    let r = 'peer-gone';
    if (said === 'declined' || said === 'cancelled') r = said;
    else if (said === 'timeout' && (state === 'ringing-out' || state === 'ringing-in')) r = 'timeout';
    return end(c, r, { fromPeer: true });
  }

  function onMessage(c, m) {
    if (!live(c) || !isObj(m)) return;
    const t = prop(m, 'k');
    // v1.3.2: the room's data (roster, mute, ask) is taken while the link is connecting as well: the caller's first
    // message goes out the moment ITS side is up, which can be a moment before this side reads its own link as live
    if (t !== 'chat' && t !== 'react') {
      if (state === 'live' || state === 'connecting') safe(() => deps.onData && deps.onData(c.peerId, m));
      return;
    }
    if (state !== 'live') return;
    if (t === 'chat') {
      const text = readChatText(prop(m, 'text'));
      if (text) uiCall('addChat', { mine: false, text });
    } else if (t === 'react') {
      const e = readReaction(prop(m, 'e'));
      if (e) uiCall('showReaction', e, false);
    }
  }

  function onConnected(c) {
    if (!live(c) || !move('connected')) return;
    clearT(c, 'connect');
    // the mailbox poll is NOT stopped here: it goes on at CALL_LIVE_POLL_MS, watching for the other
    // side's hang-up (C6); its next tick reads the new state and slows down by itself
    c.liveAt = now();
    setT(c, 'cap', () => { end(c, 'cap'); }, CALL_MAX_MS);
    const tick = () => {
      paint();
      setT(c, 'tick', tick, 1000);
    };
    tick();
    if (deps.onLive) safe(() => deps.onLive(c.peerId, c.role));
  }

  /** The peer link's events, wired once per call. */
  function wirePeer(c) {
    const p = c.peer;
    safe(() => p.onConnected(() => onConnected(c)));
    safe(() => p.onClosed((why) => { end(c, why === 'error' ? 'error' : 'peer-gone'); }));
    if (isFn(prop(p, 'onRemoteStream'))) safe(() => p.onRemoteStream((s) => { if (live(c)) uiCall('attachRemote', s); }));
    if (isFn(prop(p, 'onMessage'))) safe(() => p.onMessage((m) => onMessage(c, m)));
    applyFilter(c);
  }

  function applyFilter(c) {
    const css = filterCss(filter);
    if (isFn(prop(media, 'setFilterCss'))) safe(() => media.setFilterCss(css));
    else if (c && c.peer && isFn(prop(c.peer, 'setFilterCss'))) safe(() => c.peer.setFilterCss(css));
  }

  const isSdp = (v, type) => isObj(v) && prop(v, 'type') === type && typeof prop(v, 'sdp') === 'string' && prop(v, 'sdp').length > 0;

  /** The caller learns the callee's answer. */
  async function onAnswer(c, sdp) {
    if (!live(c) || c.role !== 'caller' || !move('answer-in')) return false;
    clearT(c, 'ring');
    setT(c, 'connect', () => { end(c, 'timeout'); }, CALL_CONNECT_MS);
    paint();
    try {
      await c.peer.acceptAnswer(sdp);
    } catch {
      end(c, 'error');
      return false;
    }
    return true;
  }

  /** Each side looks in the mailbox: the caller for the answer while it rings out, a callee that
   *  rings for the caller's offer — a ring that reached this tablet late, after its caller had gone,
   *  is ended here and never accepted — and BOTH for a hang-up, for as long as the call lasts. Before
   *  the call is live that look is every CALL_POLL_MS; once live, every CALL_LIVE_POLL_MS, so a
   *  hang-up whose link close never arrives still ends the call (C6). */
  async function poll(c) {
    if (!live(c)) return;
    if (c.role === 'caller' && state === 'ringing-out') {
      const a = await safeAsync(() => sig.get(c.session, CALL_ANSWER), null);
      if (live(c) && state === 'ringing-out' && prop(a, 'ok') === true && isSdp(prop(a, 'value'), 'answer')) {
        await onAnswer(c, a.value.sdp);
      }
    }
    if (live(c)) {
      const h = await safeAsync(() => sig.get(c.session, CALL_HANGUP), null);
      if (live(c) && prop(h, 'ok') === true && isObj(prop(h, 'value'))) {
        onPeerHangup(c, h.value);
        return;
      }
    }
    if (live(c) && c.role === 'callee' && state === 'ringing-in') {
      const o = await safeAsync(() => sig.get(c.session, CALL_OFFER), null);
      // the caller takes its offer back when it ends: an offer that was read and is absent means it has gone
      if (live(c) && state === 'ringing-in' && prop(o, 'ok') === true && prop(o, 'value') === undefined) {
        end(c, 'cancelled', { fromPeer: true });
        return;
      }
    }
    if (live(c)) setT(c, 'poll', () => { void poll(c); }, state === 'live' ? CALL_LIVE_POLL_MS : CALL_POLL_MS);
  }

  /** Open this side's lens. The flag is set BEFORE the await, so an end that comes while the
   *  camera is opening closes it (the media stops a stream that arrives after its close). */
  async function openLens(c) {
    c.lensWanted = true;
    let stream = null;
    try { stream = await media.openLens(null); } catch { stream = null; }
    if (live(c) && stream) uiCall('attachLocal', stream);
    return stream;
  }

  /* ---------------- the caller ---------------- */

  /** Call a device of the family: { deviceId, name } (name = the callee's, for this screen). */
  async function dial(arg) {
    const deviceId = prop(arg, 'deviceId');
    if (typeof deviceId !== 'string' || !DEVICE_RE.test(deviceId)) return { ok: false, code: 'bad' };
    if (call || state !== 'idle') return { ok: false, code: 'call-busy' };
    const session = newSession();
    if (!session) return { ok: false, code: 'error' };
    const peerName = clipName(prop(arg, 'name'));
    const c = newCall('caller', session, deviceId, peerName);
    call = c;
    move('dial');
    paint();
    log(callLogLine('started', { name: peerName }));

    // this device's own tap is its consent: the lens opens at once
    const stream = await openLens(c);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (!stream) { end(c, 'no-media', { quiet: true }); return { ok: false, code: 'no-media' }; }

    let sdp = null;
    try {
      c.peer = media.createPeer();
      wirePeer(c);
      sdp = await c.peer.offer(); // resolves once ICE gathering is complete
    } catch { sdp = null; }
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (typeof sdp !== 'string' || !sdp) { end(c, 'error', { quiet: true }); return { ok: false, code: 'error' }; }

    const put = await safeAsync(() => sig.put(session, CALL_OFFER, { type: 'offer', sdp }), null);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    // an offer that is not in the mailbox rings nobody
    if (prop(put, 'ok') !== true) { end(c, 'write', { quiet: true }); return { ok: false, code: 'write' }; }

    // THE REACH WINDOW (v1.3.2): until the tablet has taken the ring. A closed tablet is woken first and needs
    // seconds to come up, so the ring's own CALL_RING_MS starts only once it has been taken (below)
    setT(c, 'ring', () => { end(c, 'timeout'); }, CALL_REACH_MS);
    c.rung = true;
    const selfName = clipName(safe(() => deps.selfName(), ''));
    // v1.3.2: a dial INTO an existing room carries the room's id; a 1:1 call omits it (the call is its own room)
    const room = prop(arg, 'room');
    const joinRoom = typeof room === 'string' && SESSION_RE.test(room) && room !== session ? room : null;
    const ringValue = joinRoom ? { action: 'ring', session, name: selfName, room: joinRoom } : { action: 'ring', session, name: selfName };
    let sent = await safeAsync(() => send(deviceId, 'call', ringValue), null);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    // ONLINE but not on the screen: one wake brings the app up, and the ring is asked once more after a wait
    if (prop(sent, 'ok') !== true && prop(sent, 'code') === 'not-foreground' && isFn(deps.wakeFor)) {
      const woke = await safeAsync(() => deps.wakeFor(deviceId), null);
      if (prop(woke, 'ok') === true) {
        await pause(CALL_WAKE_WAIT_MS);
        if (!live(c)) return { ok: false, code: c.reason || 'error' };
        sent = await safeAsync(() => send(deviceId, 'call', ringValue), null);
        if (!live(c)) return { ok: false, code: c.reason || 'error' };
      }
    }
    if (prop(sent, 'ok') !== true) {
      const said = prop(sent, 'code');
      const code = typeof said === 'string' && said && said !== 'ok' ? said : 'error';
      // only the callee's OWN refusal means that nothing rang. Any other answer (no receipt, a failed
      // write, a slow handler) may have left a ring up there: it ends like a withdrawal, so the hang-up
      // is written and the ring is cancelled (C3)
      end(c, code, { fromPeer: refusedByCallee(code) });
      return { ok: false, code };
    }
    // the tablet holds the ring now: its 40 seconds start here, as they start there (ringIn)
    clearT(c, 'ring');
    setT(c, 'ring', () => { end(c, 'timeout'); }, CALL_RING_MS);
    void poll(c);
    return { ok: true, code: 'ok', session };
  }

  /* ---------------- the callee ---------------- */

  /** A ring arrived ({ session, name }): judged here. → null (the ring card is up) or the code
   *  the caller reads. The facts are read first (status may be asynchronous: the permission is), and
   *  the call's own state is read AFTER them, so a call that began meanwhile is busy. */
  async function ringIn(arg) {
    const v = readCallValue({ action: 'ring', session: prop(arg, 'session'), name: prop(arg, 'name'), room: prop(arg, 'room') });
    if (!v.ok) return 'bad';
    // v1.3.2: the caller's device id — the room judges a join by it, and it is the call's peer. Junk is none.
    const from = prop(arg, 'from');
    const peer = typeof from === 'string' && DEVICE_RE.test(from) ? from : null;
    const st = await safeAsync(() => deps.status(), null);
    const code = judgeRing({
      native: prop(st, 'native'),
      on: prop(st, 'on'),
      videoOn: prop(st, 'videoOn'),
      hasCamera: prop(st, 'hasCamera'),
      foreground: prop(st, 'foreground'),
      busy: call !== null || state !== 'idle' || prop(st, 'busy') === true,
      permitted: prop(st, 'permitted')
    });
    // a native ring a wake began is stopped when the ring is refused for good. 'not-foreground' is the one refusal
    // that leaves it sounding: that ring IS the attention the wake was sent for, and the caller's retry follows it (v1.3.2)
    if (code) { if (code !== 'not-foreground') uiCall('stopNativeRing'); return code; }
    const c = newCall('callee', v.value.session, peer, v.value.name);
    call = c;
    move('ring-in');
    // every ring shows its card, a group call's join included: the child's tap is the answer (V5, decided 28.12.2026)
    uiCall('showRing', { name: c.peerName, session: c.session, ringMs: CALL_RING_MS, until: now() + CALL_RING_MS });
    paint();
    log(callLogLine('ring-in', { name: c.peerName }));
    setT(c, 'ring', () => { end(c, 'timeout'); }, CALL_RING_MS);
    // the FIRST look in the mailbox is at once: the caller's offer and hang-up are checked before the
    // child can take the ring for a call that has already gone (C3)
    setT(c, 'poll', () => { void poll(c); }, 0);
    return null;
  }

  /** The callee's accept: its lens opens here, when the child taps ACCEPT on the ring card (a group call's join included: V5). */
  async function accept() {
    const c = call;
    if (!c || c.role !== 'callee' || state !== 'ringing-in') return { ok: false, code: 'no-ring' };
    if (!move('accept')) return { ok: false, code: 'no-ring' };
    clearT(c, 'ring');
    uiCall('hideRing');
    setT(c, 'connect', () => { end(c, 'timeout'); }, CALL_CONNECT_MS);
    paint();
    log(callLogLine('accepted', {}));

    // the permission is read AGAIN at the tap: a grant revoked since the ring must not open Android's
    // prompt in front of the child (C7)
    const facts = await safeAsync(() => deps.status(), null);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (prop(facts, 'permitted') !== true) { end(c, 'no-permission'); return { ok: false, code: 'no-permission' }; }

    const stream = await openLens(c);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (!stream) { end(c, 'no-media'); return { ok: false, code: 'no-media' }; }

    const got = await safeAsync(() => sig.get(c.session, CALL_OFFER), null);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (prop(got, 'ok') !== true || !isSdp(prop(got, 'value'), 'offer')) { end(c, 'error'); return { ok: false, code: 'error' }; }

    let sdp = null;
    try {
      c.peer = media.createPeer();
      wirePeer(c);
      sdp = await c.peer.answer(got.value.sdp); // resolves once ICE gathering is complete
    } catch { sdp = null; }
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (typeof sdp !== 'string' || !sdp) { end(c, 'error'); return { ok: false, code: 'error' }; }

    const put = await safeAsync(() => sig.put(c.session, CALL_ANSWER, { type: 'answer', sdp }), null);
    if (!live(c)) return { ok: false, code: c.reason || 'error' };
    if (prop(put, 'ok') !== true) { end(c, 'error'); return { ok: false, code: 'write' }; }
    return { ok: true, code: 'ok' };
  }

  async function decline() {
    const c = call;
    if (!c || c.role !== 'callee' || state !== 'ringing-in') return { ok: false, code: 'no-ring' };
    end(c, 'declined');
    return { ok: true, code: 'ok' };
  }

  /** The caller withdrew its ring (the `call` command's `cancel`), judged by calllogic.judgeCancel. */
  function cancelRing(session) {
    const c = call;
    const code = judgeCancel({ ringing: !!c && c.role === 'callee' && state === 'ringing-in' && c.session === session });
    if (code) return code;
    end(c, 'cancelled', { fromPeer: true });
    return null;
  }

  /* ---------------- either side ---------------- */

  /** End the call from this side: BACK or the hang-up button ('hangup'), the app leaving the
   *  screen ('background'), the calls switch turned off ('off'), a screen covering the app ('covered'). */
  async function hangup(reason = 'hangup') {
    const c = call;
    if (!c) return { ok: false, code: 'idle' };
    const r = typeof reason === 'string' && LOCAL_REASONS.includes(reason) ? reason : 'hangup';
    end(c, r);
    return { ok: true, code: 'ok' };
  }

  /** A signalling node the app read for this call: 'answer' ({type, sdp}) or 'hangup' ({reason}). */
  function onSignal(kind, payload) {
    const c = call;
    if (!live(c)) return false;
    if (kind === 'answer' && c.role === 'caller' && state === 'ringing-out' && isSdp(payload, 'answer')) {
      void onAnswer(c, payload.sdp);
      return true;
    }
    if (kind === 'hangup' && isObj(payload)) return onPeerHangup(c, payload);
    return false;
  }

  function sendChat(text) {
    const c = call;
    const t = readChatText(text);
    if (!live(c) || state !== 'live' || !t || !c.peer) return false;
    const ok = safe(() => c.peer.send({ k: 'chat', text: t }), false) === true;
    if (ok) uiCall('addChat', { mine: true, text: t });
    return ok;
  }

  function sendReaction(emoji) {
    const c = call;
    const e = readReaction(emoji);
    if (!live(c) || state !== 'live' || !e || !c.peer) return false;
    const ok = safe(() => c.peer.send({ k: 'react', e }), false) === true;
    if (ok) uiCall('showReaction', e, true);
    return ok;
  }

  /** A filter for the OUTGOING picture (a CALL_FILTERS name; anything else is 'none'). */
  function setFilter(name) {
    filter = typeof name === 'string' && hasOwn(CALL_FILTERS, name) ? name : 'none';
    applyFilter(call);
    return true;
  }

  /** A message on this pair's data channel (v1.3.2: the room's roster, mute and ask). → whether it was sent. */
  function sendData(obj) {
    const c = call;
    if (!live(c) || state !== 'live' || !c.peer) return false;
    return safe(() => c.peer.send(obj), false) === true;
  }

  return { dial, ringIn, accept, decline, hangup, cancelRing, onSignal, sendChat, sendReaction, sendData, setFilter, snapshot };
}

