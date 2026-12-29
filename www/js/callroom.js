// callroom.js — a video call among up to four of the family's devices (v1.3.2, docs/REMOTE_CONTROL.md §14.4).
//
// A ROOM IS A MESH: this device keeps one pair controller (callsession.js) per device it talks to, so four devices make
// six pairs. This module owns those controllers and decides only what is ROOM-LEVEL:
//   - who may join: callroomlogic.judgeJoin — every ring waits for the child's tap, a member's ring for this room included
//     (V5, decided 28.12.2026); a full room refuses a member's ring, and a device in another room refuses every ring;
//   - who dials whom after a join: the CALLER of a pair that goes live sends its roster (its other live pairs) to the new
//     peer; the new peer dials every listed device it is not connected to yet (callroomlogic.dialsFor, deduped by id);
//   - one camera for every pair (createLensShare): the first pair to open the lens opens it, the last to close closes it;
//   - the device's microphone (in-call mute): a parent's mute, this device's own mute, and a request to speak;
//   - the look (filter, tint, overlay, avatar) and the quality bubble (peek.js's media reports both);
//   - the rest break: ends THIS device's pairs with the reason 'rest' and nothing else — the other devices stay in the call.
//
// Every effect is injected (deps), so node drives the whole room with fakes (test/callroom.test.mjs). This file names no
// capture API and does not import peek.js: app.js builds the media and hands it in.
//
// THE RULES IT KEEPS (each pinned by test/callroom.test.mjs):
//   - the room's id is the session of its first pair; a device is in at most one room at a time;
//   - one camera: the lens opens once for the first pair and closes once, with the last;
//   - a dial is refused while a ring card of this device is still unanswered, and a ring while one is being judged;
//   - the mute is the device's microphone for every pair: it reaches the peers as a data message, and only this device's
//     OWN tap unmutes it (setLocalMuted(false)) — a remote unmute never reaches this module (calllogic refuses it);
//   - TOTAL: junk deps or junk arguments are a refusal, never a throw.

import { createCallSession } from './callsession.js';
import { readCallValue, readChatText, readReaction, judgeCancel } from './calllogic.js';
import { lookOf, CALL_LOOK_DEFAULT, effectiveLook } from './callfx.js';
import {
  ROSTER_MAX, ASK_MS, isRoomId, isDeviceId, judgeJoin, canInvite, dialsFor, makeRoster, readRoster,
  readMuteState, readAsk, roomBannerText, askOpen, roomStateOf
} from './callroomlogic.js';

/** A roster that could not be sent yet (the data channel is not open yet) is sent again this often, this many times. */
export const ROSTER_RETRY_MS = 500;
export const ROSTER_TRIES = 6;

const LIVE_ONLY = Object.freeze(['live']);
const IN_CALL = Object.freeze(['live', 'connecting']);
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

function readRoomDeps(d) {
  try {
    if (!isObj(d)) return null;
    const media = d.media;
    const sig = d.sig;
    const clock = d.clock;
    const ui = d.ui;
    if (!isObj(media) || !isFn(media.openLens) || !isFn(media.closeLens) || !isFn(media.createPeer)) return null;
    if (!isObj(sig) || !isFn(sig.put) || !isFn(sig.get) || !isFn(sig.remove)) return null;
    if (!isFn(d.send)) return null;
    if (!isObj(clock) || !isFn(clock.now) || !isFn(clock.setTimeout) || !isFn(clock.clearTimeout)) return null;
    if (!isObj(ui) || !['showRing', 'hideRing', 'showCall', 'hideCall', 'setBanner'].every((k) => isFn(ui[k]))) return null;
    return {
      media, sig, clock, ui,
      send: d.send,
      log: isFn(d.log) ? d.log : () => {},
      status: isFn(d.status) ? d.status : () => ({}),
      selfName: isFn(d.selfName) ? d.selfName : () => '',
      selfId: isFn(d.selfId) ? d.selfId : () => null,
      random: isFn(d.random) ? d.random : undefined,
      wakeFor: isFn(d.wakeFor) ? d.wakeFor : null,
      locked: isFn(d.locked) ? d.locked : null,
      // v1.3.2 (review B7): the calls switches (device and profile) as the app reads them. Absent ⇒ no roster dial (fail closed)
      mayDial: isFn(d.mayDial) ? d.mayDial : null
    };
  } catch {
    return null;
  }
}

/**
 * One camera for every pair (v1.3.2): the first open opens the lens, the last close closes it. The media's calls run
 * one after another (a chain), so a close is never overtaken by the open it belongs to. A stream that arrives after
 * the last close is the media's to stop (peek.js). → { open() → Promise<stream|null>, close() }
 * `beforeOpen` (v1.3.2, review finding 4) runs before a FRESH open — the first open of an epoch, the one that calls the media's
 * openLens: peek.js forgets the microphone's mute when the lens closes, so the room re-applies its own mute there.
 */
export function createLensShare(media, beforeOpen = null) {
  let refs = 0;
  let epoch = null;
  let queue = Promise.resolve();
  return {
    open() {
      refs += 1;
      if (!epoch) {
        const e = {};
        e.promise = queue.then(() => safeAsync(() => {
          if (isFn(beforeOpen)) safe(() => beforeOpen()); // a throwing hook must not keep the lens closed
          return media.openLens(null);
        }, null)).then((s) => s || null);
        epoch = e;
        queue = e.promise.then(() => undefined, () => undefined);
      }
      return epoch.promise;
    },
    close() {
      if (refs === 0) return;
      refs -= 1;
      if (refs === 0 && epoch) {
        epoch = null;
        queue = queue.then(() => safeAsync(() => media.closeLens(), undefined));
      }
    }
  };
}

/**
 * @returns { ring(from, value) → judge code | null, dial({deviceId, name}), accept(), decline(), hangup(reason),
 *            cancelRing(session, from) → judge code | null, mute(session) → code | null, setLocalMuted(on),
 *            ask(), leaveForRest(), setLook(partial), setFilter(name), sendChat(text), sendReaction(emoji),
 *            snapshot(), isActive(), roomId(), look() }
 */
export function createCallRoom(rawDeps) {
  const deps = readRoomDeps(rawDeps);
  if (!deps) return refusedRoom();
  // v1.3.2 (review finding 4): a lens that opens while the room is muted opens with its microphone muted (peek.js forgets the
  // mute when a lens closes, and a pair still in the room keeps the room muted)
  const share = createLensShare(deps.media, () => { if (muted && isFn(deps.media.setMuted)) safe(() => deps.media.setMuted(true)); });
  /** peer device id → { peerId, role, room, ctrl, ended, settled, muted, askedAt, askTimer } */
  const pairs = new Map();
  let roomId = null;      // the room's session id, or null when this device is in no call
  let muted = false;      // this device's microphone, in-call
  let bubble = '';        // the quality bubble (callquality's approved sentence) or ''
  let look = { ...CALL_LOOK_DEFAULT };
  // the device's call-effects switch (WANTS.fx, v1.3.2, callfx.effectiveLook): false = no effect of any kind reaches the picture,
  // no reaction is sent and no quality bubble is shown. The child's look is kept, and comes back with the switch.
  let effects = true;
  // true only while `effects` is false AND that OFF comes from a boot read that failed (callfx.fxUnreadAtBoot): no parent chose it,
  // so the call's screen says so (calllogic.effectsOffLine). A parent's own OFF, or any ON, keeps it false.
  let effectsUnread = false;
  let lastReason = null;

  const now = () => {
    const t = safe(() => deps.clock.now(), 0);
    return typeof t === 'number' && Number.isFinite(t) ? t : 0;
  };
  const callUi = (k, ...a) => { if (isFn(prop(deps.ui, k))) safe(() => deps.ui[k](...a)); };
  const stateOf = (r) => {
    const s = safe(() => r.ctrl.snapshot().state, 'idle');
    return typeof s === 'string' ? s : 'idle';
  };
  const activeRecs = (exclude = null) => [...pairs.values()]
    .filter((r) => r !== exclude && !r.ended && stateOf(r) !== 'idle' && stateOf(r) !== 'ended');
  const inCallRecs = () => activeRecs().filter((r) => IN_CALL.includes(stateOf(r)));
  const liveRecs = () => activeRecs().filter((r) => LIVE_ONLY.includes(stateOf(r)));
  const ringingRec = () => [...pairs.values()]
    .find((r) => !r.ended && r.role === 'callee' && stateOf(r) === 'ringing-in') || null;

  function memberIds() {
    const ids = [];
    const self = safe(() => deps.selfId(), null);
    if (isDeviceId(self)) ids.push(self);
    for (const r of pairs.values()) if (!r.ended && isDeviceId(r.peerId)) ids.push(r.peerId);
    return ids;
  }

  /** A ring of this device that is judged or unanswered, or a dial of this device to another call in flight. */
  function busyForRing(ringRoom) {
    for (const r of pairs.values()) {
      if (r.ended || r.settled) continue;
      if (r.role === 'callee') return true;
      if (roomId !== ringRoom) return true;
    }
    return false;
  }

  /** This device is under a lock now (app.js: any lock — the rest break, a phone's lock, a folder or site lock). SYNCHRONOUS
   *  (see dial): a reader that throws reads as locked; no reader at all (a room without one) reads as not locked. */
  function lockedNow() {
    if (!isFn(deps.locked)) return false;
    return safe(() => deps.locked() === true, true);
  }

  function roomView(exclude = null) {
    const list = activeRecs(exclude);
    const state = roomStateOf(list.map(stateOf));
    if (state === 'idle') {
      return {
        state: 'idle', roomId: null, count: 0, bubble: '', muted: false, look: { ...look }, effects, effectsUnread, canAdd: false,
        banner: '', elapsedMs: 0, peerName: '', role: null, members: [], reason: lastReason
      };
    }
    const lead = list.find((r) => stateOf(r) === 'live') || list.find((r) => IN_CALL.includes(stateOf(r))) || list[0];
    const leadSnap = lead ? lead.ctrl.snapshot() : null;
    const count = 1 + list.filter((r) => IN_CALL.includes(stateOf(r))).length;
    return {
      state,
      roomId,
      count,
      bubble,
      muted,
      look: { ...look },
      effects,
      effectsUnread,
      banner: [leadSnap ? leadSnap.banner : '', roomBannerText(count)].filter(Boolean).join(' · '),
      elapsedMs: leadSnap ? leadSnap.elapsedMs : 0,
      peerName: lead ? safe(() => lead.ctrl.snapshot().peerName, '') : '',
      role: lead ? lead.role : null,
      members: list.map((r) => ({
        id: r.peerId,
        name: safe(() => r.ctrl.snapshot().peerName, ''),
        state: stateOf(r),
        muted: r.muted === true,
        asking: askOpen(r.askedAt, now())
      })),
      canAdd: canInvite(memberIds(), []),
      reason: lastReason
    };
  }

  /** The call screen follows the room: a ring card owns the screen and the video hold until it is answered. An idle room
   *  takes its banner down too: the banner is the room's own line (the pairs' setBanner is a no-op), so when a call ends
   *  by itself nothing else clears "מתקשר…" or "מתחבר…". */
  function renderRoom(hideIfIdle, exclude = null) {
    const snap = roomView(exclude);
    if (snap.state === 'idle') {
      callUi('setBanner', '');
      if (hideIfIdle) callUi('hideCall');
      return;
    }
    if (snap.state === 'ringing-in') return;
    callUi('setBanner', snap.banner);
    callUi('showCall', snap);
  }

  function clearAskTimer(rec) {
    if (rec.askTimer !== null && rec.askTimer !== undefined) safe(() => deps.clock.clearTimeout(rec.askTimer));
    rec.askTimer = null;
  }
  function scheduleAskClear(rec, at) {
    clearAskTimer(rec);
    rec.askedAt = at;
    rec.askTimer = safe(() => deps.clock.setTimeout(() => {
      rec.askTimer = null;
      rec.askedAt = 0;
      if (activeRecs().length) renderRoom(false);
    }, ASK_MS), null);
  }

  /** The screens of ONE pair: its ring and its call go through the room, so the room decides what shows. */
  function pairUi(rec) {
    return {
      showRing: (info) => callUi('showRing', { ...(isObj(info) ? info : {}), peerId: rec.peerId }),
      hideRing: () => callUi('hideRing'),
      showCall: () => renderRoom(false),
      hideCall: () => renderRoom(true, rec),
      setBanner: () => {},
      attachLocal: (s) => callUi('attachLocal', s),
      // v1.3.2 (browser check of the call screen): a stream that arrives after the room's last paint would leave its tile with no
      // name, no words and no mute button until the next paint, so the stream repaints the room at once
      attachRemote: (s) => { callUi('attachRemote', s, rec.peerId); renderRoom(false); },
      addChat: (m) => callUi('addChat', { ...(isObj(m) ? m : {}), peerId: rec.peerId }),
      // v1.4.0 (decision of 29.12.2026): an OFF device shows no reaction from the other side either, the same as none of its own
      showReaction: (e, mine) => { if (effects) callUi('showReaction', e, mine); },
      stopNativeRing: () => callUi('stopNativeRing')
    };
  }

  function makePair(peerId, role) {
    const rec = { peerId, role, room: null, ctrl: null, ended: false, settled: false, muted: false, askedAt: 0, askTimer: null };
    rec.ctrl = createCallSession({
      media: {
        openLens: () => share.open(),
        closeLens: () => share.close(),
        createPeer: () => deps.media.createPeer(),
        // v1.3.2 (review finding 3): the session applies ITS filter ('none') to every new peer link. The room owns the look,
        // so the lens gets the room's look again — never the session's 'none' (applyFilter prefers this method). The look is
        // the EFFECTIVE one: the plain picture while the device's effects are off.
        setFilterCss: () => { pushLook(); return true; }
      },
      sig: deps.sig,
      send: (to, type, value) => deps.send(to, type, value),
      clock: deps.clock,
      log: deps.log,
      ui: pairUi(rec),
      status: deps.status,
      selfName: deps.selfName,
      random: deps.random,
      wakeFor: deps.wakeFor,
      onData: (from, m) => onPairData(rec, m),
      onLive: (who, r) => onPairLive(rec, r),
      onEnd: (who, why) => onPairEnd(rec, why)
    });
    pairs.set(peerId, rec);
    return rec;
  }

  function dropPair(rec) {
    rec.ended = true;
    clearAskTimer(rec);
    if (pairs.get(rec.peerId) === rec) pairs.delete(rec.peerId);
  }

  function onPairLive(rec, role) {
    rec.settled = true;
    if (muted) safe(() => rec.ctrl.sendData({ k: 'mute', on: true }));
    if (role === 'caller') sendRoster(rec.peerId, 0);
    renderRoom(false);
  }

  /** The room ends with its last active pair: its id, this device's mute (the media's too) and the bubble go with it. */
  function settleEmptyRoom() {
    if (activeRecs().length > 0) return;
    if (muted) safe(() => { if (isFn(deps.media.setMuted)) deps.media.setMuted(false); });
    roomId = null;
    muted = false;
    bubble = '';
  }

  function onPairEnd(rec, why) {
    rec.ended = true;
    clearAskTimer(rec);
    if (pairs.get(rec.peerId) === rec) pairs.delete(rec.peerId);
    lastReason = typeof why === 'string' ? why : null;
    settleEmptyRoom();
    renderRoom(true);
  }

  /** The caller of a pair that went live tells the new peer which of its OTHER live devices are in the room. */
  function sendRoster(to, attempt) {
    const rec = pairs.get(to);
    if (!rec || rec.ended || roomId === null) return;
    const others = liveRecs().filter((r) => r.peerId !== to)
      .map((r) => ({ id: r.peerId, name: safe(() => r.ctrl.snapshot().peerName, '') }));
    if (others.length === 0) return;
    const msg = makeRoster(roomId, others.slice(0, ROSTER_MAX));
    if (!msg) return;
    if (safe(() => rec.ctrl.sendData(msg), false) === true) return;
    if (attempt < ROSTER_TRIES) safe(() => deps.clock.setTimeout(() => sendRoster(to, attempt + 1), ROSTER_RETRY_MS));
  }

  /** The roster a joiner receives: dial every listed device it is not connected to (or dialing) yet, in this room. */
  function onRoster(value) {
    if (roomId === null || value.room !== roomId) return;
    // v1.3.2 (review B7): while the device's or the profile's calls switch refuses calls, a roster dials nobody (fail closed)
    if (safe(() => (deps.mayDial ? deps.mayDial() : false) === true, false) !== true) return;
    const dials = dialsFor({ self: safe(() => deps.selfId(), null), roster: value.peers, members: memberIds(), pending: [] });
    for (const d of dials) void dial({ deviceId: d.id, name: d.name }).catch(() => {});
  }

  function onPairData(rec, m) {
    const kind = prop(m, 'k');
    if (kind === 'mute') {
      const r = readMuteState(m);
      if (r.ok === true) { rec.muted = r.on === true; renderRoom(false); }
      return;
    }
    if (kind === 'ask') {
      if (readAsk(m)) { scheduleAskClear(rec, now()); renderRoom(false); }
      return;
    }
    if (kind === 'roster') {
      const r = readRoster(m);
      if (r.ok === true) onRoster(r.value);
    }
  }

  /** A ring from device `from`: judged against the room, then by its own pair. → null (the card is up) or the code the
   *  caller reads. Every ring waits for the child's tap, a member's included (V5, decided 28.12.2026). */
  async function ring(from, value) {
    const v = readCallValue({
      action: 'ring', session: prop(value, 'session'), name: prop(value, 'name'), room: prop(value, 'room')
    });
    if (!v.ok || !isDeviceId(from)) return 'bad';
    // the facts are read first (they may be asynchronous: the permission is), and the room is read AFTER them, so a
    // ring that began meanwhile is busy (the same order callsession keeps for its own ring)
    const st = (await safeAsync(() => deps.status(), null)) || {};
    if (pairs.has(from) && !pairs.get(from).ended) return 'busy';
    const judged = judgeJoin({
      ringRoom: v.value.room,
      myRoom: roomId,
      busy: prop(st, 'busy') === true || busyForRing(v.value.room),
      members: memberIds()
    });
    if (judged !== 'ring') return judged; // 'bad', 'busy' or 'room-full'
    const rec = makePair(from, 'callee');
    rec.room = v.value.room;
    const refused = await rec.ctrl.ringIn({ session: v.value.session, name: v.value.name, room: v.value.room, from });
    if (refused !== null) { dropPair(rec); return refused; }
    // the card is up, and the child's tap is the answer: accept settles the pair and joins this device to the room. The
    // ring returns at once, so a slow tablet's lens or answer never holds the caller's command (C1).
    return null;
  }

  /** The child tapped ACCEPT on the ring card: the pair answers, and this device is in the room it named. */
  async function accept() {
    const rec = ringingRec();
    if (!rec) return { ok: false, code: 'no-ring' };
    const r = await rec.ctrl.accept();
    rec.settled = true;
    if (r && r.ok === true && roomId === null) roomId = rec.room;
    return r;
  }

  async function decline() {
    const rec = ringingRec();
    if (!rec) return { ok: false, code: 'no-ring' };
    rec.settled = true;
    return rec.ctrl.decline();
  }

  /** The caller withdrew its ring: only the ring of THAT device, and only while it rings here. */
  function cancelRing(session, from) {
    const rec = ringingRec();
    const ringing = !!rec && rec.peerId === from && safe(() => rec.ctrl.snapshot().session, null) === session;
    if (judgeCancel({ ringing }) !== null) return 'no-ring'; // calllogic's rule: an answer only while this ring is pending
    rec.settled = true;
    return rec.ctrl.cancelRing(session);
  }

  /** Call a device: into this device's room when it is in one (the ring names the room), else a new room. */
  async function dial(arg) {
    const deviceId = prop(arg, 'deviceId');
    if (!isDeviceId(deviceId)) return { ok: false, code: 'bad' };
    // a locked device dials no one (any lock — review finding 2): refused before any pair, session or ring exists
    if (lockedNow()) return { ok: false, code: 'locked' };
    const old = pairs.get(deviceId);
    if (old && !old.ended) return { ok: false, code: 'call-busy' };
    if ([...pairs.values()].some((r) => !r.ended && r.role === 'callee' && !r.settled)) return { ok: false, code: 'call-busy' };
    if (roomId !== null && !canInvite(memberIds(), [])) return { ok: false, code: 'room-full' };
    const rec = makePair(deviceId, 'caller');
    rec.room = roomId;
    // the call's dial is synchronous up to its first wait, so a fresh call's session (its room's id) exists at once:
    // the room knows its id while the ring is still out, which is when a second dial must already join this room
    const pending = rec.ctrl.dial({ deviceId, name: prop(arg, 'name'), room: roomId });
    if (roomId === null) {
      const fresh = safe(() => rec.ctrl.snapshot().session, null);
      if (isRoomId(fresh)) { roomId = fresh; rec.room = fresh; }
    }
    const r = await pending;
    if (!r || r.ok !== true) {
      if (!rec.ended && stateOf(rec) === 'idle') dropPair(rec);
      settleEmptyRoom();
      return r && typeof r === 'object' ? r : { ok: false, code: 'error' };
    }
    return r;
  }

  /** End THIS device's calls, every pair of them, for `reason` (the calls' own reasons: hangup, background, rest…). */
  async function hangup(reason = 'hangup') {
    const list = activeRecs();
    if (list.length === 0) return { ok: false, code: 'idle' };
    for (const rec of list) await safeAsync(() => rec.ctrl.hangup(reason), null);
    return { ok: true, code: 'ok' };
  }

  /** The rest break on THIS device: only this device leaves (a parent's call that rings under the lock is not ended). */
  function leaveForRest() {
    return hangup('rest');
  }

  /** A parent's mute of this device: named by the room's id, or by the session of one of its live calls (the caller
   *  judged the sender is a parent). → null, or 'no-call' when this device is in no call of that name. */
  function mute(session) {
    const live = inCallRecs();
    const named = live.length > 0 && (session === roomId || live.some((r) => safe(() => r.ctrl.snapshot().session, null) === session));
    if (!named) return 'no-call';
    setLocalMuted(true);
    return null;
  }

  /** The device's microphone, for every pair: the child's own tap, or a parent's mute (through mute()). */
  function setLocalMuted(on) {
    if (typeof on !== 'boolean') return false;
    muted = on;
    safe(() => { if (isFn(deps.media.setMuted)) deps.media.setMuted(on); });
    for (const rec of liveRecs()) safe(() => rec.ctrl.sendData({ k: 'mute', on }));
    renderRoom(false);
    return true;
  }

  /** A request to speak: only while this device is muted, and only to the devices that are live with it. */
  function ask() {
    if (muted !== true) return false;
    let sent = false;
    for (const rec of liveRecs()) if (safe(() => rec.ctrl.sendData({ k: 'ask' }), false) === true) sent = true;
    return sent;
  }

  /** A parent's mute of ONE member, from the parent's own screen (the member's tile). The member's call is named by its session:
   *  the judge on its side takes a mute only from a parent's device, and only for a call of its own. → { ok, code }. */
  async function muteMember(peerId) {
    const rec = pairs.get(peerId);
    if (!isDeviceId(peerId) || !rec || rec.ended || !IN_CALL.includes(stateOf(rec))) return { ok: false, code: 'no-call' };
    const session = safe(() => rec.ctrl.snapshot().session, null);
    if (!isRoomId(session)) return { ok: false, code: 'no-call' };
    const r = await safeAsync(() => deps.send(peerId, 'call', { action: 'mute', session }), null);
    if (r && typeof r === 'object' && r.ok === true) return { ok: true, code: 'ok' };
    return { ok: false, code: r && typeof r === 'object' && typeof r.code === 'string' ? r.code : 'error' };
  }

  /** The look the picture gets NOW: the child's, or the plain picture while the device's effects are off (effectiveLook). */
  function pushLook() {
    safe(() => { if (isFn(deps.media.setLook)) deps.media.setLook(effectiveLook(look, effects)); });
  }

  function setLook(partial) {
    look = lookOf({ ...look, ...(isObj(partial) ? partial : {}) });
    pushLook();
    return { ...look };
  }

  /** The device's call-effects switch (WANTS.fx). Off: the picture drops every effect AT ONCE, mid-call too (the call goes on),
   *  no reaction is sent from here, and the quality bubble goes. On: the child's look comes back. → the state now.
   *  `unread` (true only from a boot read that failed, never from a parent): the OFF says so on the call's screen. */
  function setEffects(on, unread) {
    effects = on !== false;
    effectsUnread = !effects && unread === true;
    pushLook();
    bubble = qualityBubble();
    if (activeRecs().length) renderRoom(false);
    return effects;
  }

  function setFilter(name) {
    setLook({ filter: name });
    return true;
  }

  function sendChat(text) {
    const t = readChatText(text);
    if (!t) return false;
    let sent = false;
    for (const rec of liveRecs()) if (safe(() => rec.ctrl.sendData({ k: 'chat', text: t }), false) === true) sent = true;
    if (sent) callUi('addChat', { mine: true, text: t });
    return sent;
  }

  function sendReaction(emoji) {
    const e = readReaction(emoji);
    if (!e || !effects) return false; // while the device's effects are off no reaction is sent (and none is shown here)
    let sent = false;
    for (const rec of liveRecs()) if (safe(() => rec.ctrl.sendData({ k: 'react', e }), false) === true) sent = true;
    if (sent) callUi('showReaction', e, true);
    return sent;
  }

  const qualityBubble = () => safe(() => {
    if (!effects) return ''; // no quality bubble while the device's effects are off: a line about the picture would be about a picture no effect touches
    const q = deps.media.quality();
    return isObj(q) && typeof q.bubble === 'string' ? q.bubble : '';
  }, '');
  bubble = qualityBubble();
  safe(() => {
    if (isFn(deps.media.onQuality)) {
      deps.media.onQuality(() => {
        bubble = qualityBubble();
        if (activeRecs().length) renderRoom(false);
      });
    }
  });

  return Object.freeze({
    ring, dial, accept, decline, hangup, cancelRing, mute, muteMember, setLocalMuted, ask, leaveForRest,
    setLook, setFilter, setEffects, sendChat, sendReaction,
    snapshot: () => roomView(null),
    isActive: () => activeRecs().length > 0,
    roomId: () => roomId,
    look: () => ({ ...look })
  });
}

/** The room a junk set of deps gets: every entry point is a refusal, none throws. */
function refusedRoom() {
  const idle = () => ({
    state: 'idle', roomId: null, count: 0, bubble: '', muted: false, look: { ...CALL_LOOK_DEFAULT }, effects: true, effectsUnread: false,
    banner: '', elapsedMs: 0, peerName: '', role: null, members: [], reason: null, canAdd: false
  });
  return Object.freeze({
    ring: async () => 'bad',
    dial: async () => ({ ok: false, code: 'error' }),
    accept: async () => ({ ok: false, code: 'no-ring' }),
    decline: async () => ({ ok: false, code: 'no-ring' }),
    hangup: async () => ({ ok: false, code: 'idle' }),
    cancelRing: () => 'no-ring',
    mute: () => 'no-call',
    muteMember: async () => ({ ok: false, code: 'no-call' }),
    setLocalMuted: () => false,
    ask: () => false,
    leaveForRest: async () => ({ ok: false, code: 'idle' }),
    setLook: () => ({ ...CALL_LOOK_DEFAULT }),
    setFilter: () => false,
    setEffects: () => false,
    sendChat: () => false,
    sendReaction: () => false,
    snapshot: idle,
    isActive: () => false,
    roomId: () => null,
    look: () => ({ ...CALL_LOOK_DEFAULT })
  });
}
