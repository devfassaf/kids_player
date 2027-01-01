// peek.js — THE ONE MODULE THAT CAPTURES (v1.3.0, the overt peek: docs/REMOTE_CONTROL.md §14.2).
//
// THE RULE THIS FILE EXISTS UNDER. The app may not be able to watch or listen to a child. A
// peek is the single exception the parent and the family approved, and it has four walls, each
// in code here and each pinned by test/peek.test.mjs and test/remote-wiring.test.mjs:
//   1. it starts ONLY on a tablet the parent armed on THAT device (behind the parent code, and
//      kept in that device's own preferences until the parent takes it away — a restart of the
//      app does not undo it, and switching remote control off or replacing the family key takes
//      it away), while the app is the one on the screen, with the
//      camera and the microphone already granted and nothing covering the indication
//      (peeklogic.judgePeek — the order of its refusals is the answer the parent reads);
//   2. the indication is on for EXACTLY as long as anything is captured: a red banner across
//      the whole top of the screen (it never takes a tap) and a two-tone chime at the start,
//      every 30 seconds, and at the stop. Nothing in the app hides it; only the stop path removes
//      it, and only after the capture has stopped;
//   3. it ends by itself: at two minutes, when the app leaves the screen, when another screen
//      covers it (the site viewer, a full-screen video), when the parent says so, or when the
//      arming is taken away;
//   4. what it records is a SEALED clip (remotecrypto.sealBytes) in the family's own Drive, and
//      the live view is a direct connection on the home network with NO relay and NO stun
//      server (iceServers: []), so neither leaves the house.
//
// THIS FILE IS THE ONLY ONE THAT NAMES A CAPTURE API (getUserMedia, MediaRecorder, the peer
// connection). The no-capture guard in test/remote-wiring.test.mjs is reshaped to admit exactly
// this file, and no other. The pure rules live in peeklogic.js (imports nothing); the engine's
// signalling and sealing live in remote.js; the Drive door in drivemedia.js. Everything this
// module touches is INJECTED, so node drives it with fakes (test/peek.test.mjs) — the defaults
// are the page's own APIs and are only reached when the page provides them.
//
// THREE FACES, ONE MODULE:
//   createPeekCapture — the TABLET: arms, starts, stops, records, answers the parent's offer.
//   createPeekViewer  — the PARENT'S PHONE: asks for a peek, offers, plays the live view.
//   createCallMedia   — EITHER SIDE of a live call: the lens, the outgoing filter canvas and the
//                       peer link. It decides nothing — callsession.js (handed this through deps,
//                       never importing it) says when the lens opens: only after a person's tap.

import {
  PEEK_MAX_MS, PEEK_CHIME_EVERY_MS, PEEK_ANSWER_WAIT_MS, PEEK_GATHER_MAX_MS, PEEK_OFFER, PEEK_ANSWER, PEEK_POLL_MS,
  judgePeek, indicatorPlan, clipFileName, isPeekSession, newPeekSession, PEEK_CLIP, peekClipMark
} from './peeklogic.js';
import { CALL_STATS_MS, startQuality, nextQuality, readSample, mergeSamples, senderPlanOf, featureBubble, pictureMode } from './callquality.js';
import { CALL_LOOK_DEFAULT, lookOf, filterCss, drawAvatar, drawTint, drawOverlay } from './callfx.js';

/** The banner's element id. The stop path is the only code that removes it. */
export const PEEK_BANNER_ID = 'peek-banner';
/** Inline, so no stylesheet can move, hide or un-layer it. Pointer events pass straight through. */
const BANNER_CSS = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;margin:0;padding:8px 12px;'
  + 'background:#c62828;color:#fff;font:700 16px/1.4 system-ui,sans-serif;text-align:center;pointer-events:none;';

/** The camera and microphone asked for: a clip a parent can read on a phone, at a size a
 *  tablet can record for two minutes without a fan. */
export const CAPTURE_CONSTRAINTS = Object.freeze({
  video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 15 } },
  audio: true
});
export const CLIP_VIDEO_BPS = 400000;
export const CLIP_AUDIO_BPS = 64000;
/** How often the recorder hands over a piece: a stop loses at most one second of a clip. */
export const CLIP_SLICE_MS = 1000;
/** How long the camera may take to open before the peek is refused (a sheet on the child's
 *  screen would be the first thing the child sees of it — there is none to wait for). */
export const START_MEDIA_MS = 8000;
/** How long a stop may wait for the recorder to hand over its last piece. */
export const RECORDER_STOP_MS = 4000;
/** How long the parent's phone waits for the tablet's receipt of its start command. It must outlast
 *  the tablet's own worst case — the camera may take START_MEDIA_MS, and the engine answers any
 *  handler that outlives its 10 s budget as "slow" — or a camera that opened slowly would read on the
 *  phone as "no answer", a refusal the tablet never made, while the banner was already up. */
export const PEEK_ACK_WAIT_MS = 12000;
/** How long the phone waits for the live connection to come up before it says "no live link". */
export const PEEK_LIVE_WAIT_MS = 15000;

const MIME_CHOICES = ['video/webm;codecs=vp8,opus', 'video/webm'];

/**
 * The refusal for a start that a stop ended while the camera was opening, as the tablet's word for
 * that stop. A parent's stop or a disarm is 'stopped' (the peek was stopped before it started), which
 * the phone reads from ACK_CODES. The remaining reasons fall into the same word.
 */
function refusalAfterStop(reason) {
  if (reason === 'background') return 'not-foreground';
  if (reason === 'covered') return 'covered';
  return 'stopped';
}

const safeCall = async (fn, fallback) => {
  try { return await fn(); } catch { return fallback; }
};

/**
 * Race a promise against a timer that rejects — the one bound a capture start has. A value
 * that arrives AFTER the timer gave up is handed to `onLate` (the camera it opened is switched
 * off there): a late stream must never be the one that keeps the lens open.
 */
function withTimeout(env, promise, ms, onLate = () => {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const id = env.setTimer(() => {
      if (settled) return;
      settled = true;
      reject(new Error('timeout'));
    }, ms);
    Promise.resolve(promise).then(
      (v) => {
        env.clearTimer(id);
        if (settled) { try { onLate(v); } catch { /* nothing else to do with it */ } return; }
        settled = true;
        resolve(v);
      },
      (e) => {
        env.clearTimer(id);
        if (settled) return;
        settled = true;
        reject(e);
      }
    );
  });
}

function defaultSupported() {
  const nav = globalThis.navigator;
  return !!(nav && nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function'
    && typeof globalThis.MediaRecorder === 'function' && typeof globalThis.RTCPeerConnection === 'function');
}

function defaultRandom(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/**
 * The arming's one question. The system's camera and microphone dialogs appear on THIS device while
 * the parent holds the switch; the outcome is then READ from the system (readGrants), never taken
 * from the request — a refused or cancelled request is still an answer, and the read says which.
 * Nothing here keeps a lens open: the tracks are stopped at once.
 */
async function askForGrants(readGrants) {
  try {
    const s = await globalThis.navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    if (s && typeof s.getTracks === 'function') for (const t of s.getTracks()) t.stop();
  } catch { /* refused, cancelled, or no page support: the read below says what the system holds */ }
  try {
    const g = typeof readGrants === 'function' ? await readGrants() : null;
    return { camera: !!g && g.camera === true, microphone: !!g && g.microphone === true };
  } catch { return { camera: false, microphone: false }; }
}

/** Common env for both faces: every page API defaulted lazily, so importing this file in node
 *  touches nothing. */
function makeEnv(deps) {
  return {
    supported: deps.supported || defaultSupported,
    foreground: deps.foreground || (() => true),
    covered: deps.covered || (async () => true),
    // a call on this device holds the lens (C8). The dependency MUST be copied here: the factory builds
    // its env from this list only, so a dep left out is undefined, and startPeek's safe read then refuses
    // EVERY peek as "in-call" in the app. Fail-closed, as covered is
    callActive: deps.callActive || (async () => true),
    permitted: deps.permitted || (async () => false),
    // the approval kept on THIS device (peeklogic.PEEK_ARMED_PREF): the tag of the family key it was given under, read once at
    // boot and written on every change; keyTag() is the tag of the key on this device NOW. Left out, the approval reads as NOT
    // armed, nothing is kept, and no key ever matches — no approval is guessed, and none is kept without a store.
    loadArmed: deps.loadArmed || (async () => ''),
    saveArmed: deps.saveArmed || (async () => false),
    keyTag: deps.keyTag || (async () => ''),
    requestPermission: deps.requestPermission || (() => askForGrants(deps.readGrants)),
    audit: deps.audit || (() => {}),
    sigPut: deps.sigPut || (async () => ({ ok: false, error: 'unwired' })),
    sigGet: deps.sigGet || (async () => ({ ok: false, error: 'unwired' })),
    sigRemove: deps.sigRemove || (() => {}),
    clipSeal: deps.clipSeal || (async () => null),
    uploadClip: deps.uploadClip || (async () => ({ ok: false, error: 'unwired' })),
    holdExit: deps.holdExit || (() => {}),
    random: deps.random || defaultRandom,
    now: deps.now || (() => Date.now()),
    setTimer: deps.setTimer || ((fn, ms) => setTimeout(fn, ms)),
    clearTimer: deps.clearTimer || ((id) => clearTimeout(id)),
    getUserMedia: deps.getUserMedia || ((c) => globalThis.navigator.mediaDevices.getUserMedia(c)),
    Recorder: deps.Recorder || globalThis.MediaRecorder,
    isTypeSupported: deps.isTypeSupported || ((m) => globalThis.MediaRecorder.isTypeSupported(m)),
    PeerConnection: deps.PeerConnection || globalThis.RTCPeerConnection,
    // the ICE servers of a CALL's peer link, handed in by app.js from the family's switch (callstun.js). Absent = none
    iceServers: deps.iceServers || null,
    doc: deps.doc || globalThis.document,
    AudioCtx: deps.AudioCtx || globalThis.AudioContext || globalThis.webkitAudioContext,
    attach: deps.attach || (() => {}),
    send: deps.send || (async () => ({ ok: false, error: 'unwired' })),
    awaitAck: deps.awaitAck || (async () => null),
    // the parent's phone is told that the tablet accepted a peek (peekwait.js starts the wait for its clip). Absent = nothing is told
    accepted: deps.accepted || (() => {}),
    onState: deps.onState || (() => {})
  };
}

/** Wait until the connection has gathered its candidates, or `ms` pass — whichever is first. */
function gathered(env, pc, ms) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    let id = null;
    const done = () => {
      if (id !== null) env.clearTimer(id);
      if (typeof pc.removeEventListener === 'function') pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === 'complete') done(); };
    pc.addEventListener('icegatheringstatechange', onState);
    id = env.setTimer(done, ms);
  });
}

const sleep = (env, ms) => new Promise((resolve) => { env.setTimer(resolve, ms); });

/* ---------------------------------------------------------------------------------------
 * THE TABLET — capture
 * ------------------------------------------------------------------------------------- */

/**
 * @param deps  supported() · foreground() · covered() · permitted() · requestPermission()
 *              · loadArmed() · saveArmed(on) · audit(entry) · sigPut / sigGet / sigRemove (the engine's signalling)
 *              · clipSeal(bytes, name) · uploadClip(sealed, name) · random(n) · now()
 *              · setTimer / clearTimer · getUserMedia(c) · Recorder · isTypeSupported(m)
 *              · PeerConnection · doc · AudioCtx
 * @returns { state, lastReason, arm, disarm, start, stop, onBackground, onCovered }
 */
export function createPeekCapture(deps = {}) {
  const env = makeEnv(deps);
  let armedTag = ''; // the tag of the family key the approval was given under; '' = not armed (see armedKnown)
  /** The running peek, or null: { session, from, startedAt, stopping, reason, chunks, mime,
   *  recorder, stream, pc, timers: { max, tick, chime } }. */
  let cap = null;
  let lastWhy = null;
  let audio = null;

  // THE APPROVAL KEPT ON THIS DEVICE belongs to ONE family key: what is kept is that key's tag (peeklogic.PEEK_ARMED_PREF,
  // through deps.loadArmed), and it holds only while the key on this device still has that tag. It is read ONCE, here, and
  // every entry point waits for that read before it judges or changes anything: until it answers nothing is armed (a start
  // that comes first is refused, never granted), and a late answer can never undo a switch the parent has just taken away.
  // A tag that is no longer the key's — switched off or replaced while the app was closed — is taken off the store here.
  // A key that cannot be read is "not armed" and nothing is written: unknown is never taken for "switched off" (fail closed).
  const armedKnown = (async () => {
    const stored = await safeCall(() => env.loadArmed(), '');
    if (stored === '') return; // nothing is kept: nothing to check, and the family key is not read at all
    let now = null;
    try { now = await env.keyTag(); } catch { return; }
    if (typeof now !== 'string') return;
    if (stored === now) { armedTag = now; publish(); return; }
    await safeCall(() => env.saveArmed(''), false); // the stored tag is not this device's key's: taken off the store
  })();

  /** The tag of the family key on this device NOW, or '' when there is none or it cannot be read: no approval is judged on that. */
  async function keyTagNow() {
    try { const t = await env.keyTag(); return typeof t === 'string' ? t : ''; } catch { return ''; }
  }

  const state = () => (cap ? 'capturing' : (armedTag !== '' ? 'armed' : 'off'));
  const lastReason = () => lastWhy;

  /** The page hears the tablet's state each time it changes (the status the phone reads). A listener
   *  that throws changes nothing: the capture never waits on it. */
  function publish() {
    try { env.onState(state(), lastWhy); } catch { /* a listener must not break the capture */ }
  }

  /* ---------------- sound: the chime ---------------- */

  function audioContext() {
    if (audio) return audio;
    if (!env.AudioCtx) return null;
    try { audio = new env.AudioCtx(); } catch { audio = null; }
    return audio;
  }

  /** Create the context inside a TAP (arming is one): a WebView lets sound start on its own
   *  only from a context a gesture made. A failed unlock is not a failed peek — the banner is
   *  the indication that must show, the chime is what the child hears in addition. */
  function unlockChime() {
    const ctx = audioContext();
    if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume().catch(() => {});
  }

  function chime() {
    const ctx = audioContext();
    if (!ctx) return;
    try {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume().catch(() => {});
      const t0 = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, t0);
      osc.frequency.setValueAtTime(660, t0 + 0.22);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.35, t0 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.5);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.55);
    } catch { /* a silent chime is not a missing banner */ }
  }

  /* ---------------- sight: the banner ---------------- */

  function showBanner(text) {
    const doc = env.doc;
    if (!doc || !doc.body) return;
    let el = doc.getElementById(PEEK_BANNER_ID);
    if (!el) {
      el = doc.createElement('div');
      el.id = PEEK_BANNER_ID;
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.style.cssText = BANNER_CSS;
      doc.body.appendChild(el);
    }
    el.textContent = text;
  }

  /** The ONLY removal of the banner, and it runs only after the capture has stopped. */
  function hideBanner() {
    const doc = env.doc;
    const el = doc && typeof doc.getElementById === 'function' ? doc.getElementById(PEEK_BANNER_ID) : null;
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  /* ---------------- the capture ---------------- */

  function pickMime() {
    for (const m of MIME_CHOICES) {
      try { if (env.isTypeSupported && env.isTypeSupported(m)) return m; } catch { /* next */ }
    }
    return '';
  }

  function stopTracks(stream) {
    try {
      if (stream && typeof stream.getTracks === 'function') for (const t of stream.getTracks()) t.stop();
    } catch { /* a track that will not stop is still not recording once its stream is dropped */ }
  }

  function clearTimers(c) {
    for (const k of Object.keys(c.timers)) {
      if (c.timers[k] !== null) env.clearTimer(c.timers[k]);
      c.timers[k] = null;
    }
  }

  /** The banner's text, once a second, and the chime every PEEK_CHIME_EVERY_MS. */
  function startIndication(c) {
    const paint = () => {
      const left = PEEK_MAX_MS - (env.now() - c.startedAt);
      showBanner(indicatorPlan({ capturing: true, msLeft: left }).text);
    };
    paint();
    chime();
    const tick = () => {
      if (cap !== c || c.stopping) return;
      paint();
      c.timers.tick = env.setTimer(tick, 1000);
    };
    c.timers.tick = env.setTimer(tick, 1000);
    const beep = () => {
      if (cap !== c || c.stopping) return;
      chime();
      c.timers.chime = env.setTimer(beep, PEEK_CHIME_EVERY_MS);
    };
    c.timers.chime = env.setTimer(beep, PEEK_CHIME_EVERY_MS);
  }

  /** Hand the last piece over and stop the recorder → the clip (a Blob) or null. */
  function stopRecorder(c) {
    const rec = c.recorder;
    const clip = () => (c.chunks.length ? new Blob(c.chunks, { type: c.mime || 'video/webm' }) : null);
    if (!rec) return Promise.resolve(clip());
    return new Promise((resolve) => {
      let done = false;
      let guard = null;
      const finishNow = () => {
        if (done) return;
        done = true;
        if (guard !== null) env.clearTimer(guard);
        resolve(clip());
      };
      rec.onstop = finishNow;
      guard = env.setTimer(finishNow, RECORDER_STOP_MS);
      try {
        if (rec.state === 'inactive') finishNow();
        else rec.stop();
      } catch { finishNow(); }
    });
  }

  /** Clips on their way to Drive (being sealed or sent). The tablet's exit waits for them: a close
   *  that ends the process mid-upload loses the clip. The hold is on while any is in flight, and it
   *  is told only at the two edges (0 → 1 and 1 → 0), so overlapping clips cost one call each way. */
  let clipsInFlight = 0;
  function holdFor(delta) {
    clipsInFlight = Math.max(0, clipsInFlight + delta);
    if ((delta > 0 && clipsInFlight === 1) || (delta < 0 && clipsInFlight === 0)) {
      try { Promise.resolve(env.holdExit(clipsInFlight > 0)).catch(() => {}); } catch { /* no bridge: nothing to hold */ }
    }
  }

  /** The outcome the parent's phone waits for: 'ready' once the clip is in Drive, 'failed' when it could not be saved. It is written
   *  UNLISTED (sigPut's opts.journal): the phone removes it when it reads it, and this device's start-up sweep must never take it
   *  first — a phone that was away would then be told the clip never arrived. Never throws. */
  async function markClip(c, state) {
    await safeCall(() => env.sigPut(c.session, PEEK_CLIP, peekClipMark(state), { journal: false }), { ok: false });
  }

  /** Seal the clip under its file name and put it in the family's Drive. Never throws, and the
   *  only word it leaves is in the activity log, and only when it failed. */
  async function saveClip(c, blob) {
    const name = clipFileName(c.startedAt);
    const failed = () => env.audit({ at: env.now(), dir: 'in', t: 'peek', from: c.from, ok: false, code: 'clip-error' });
    holdFor(+1);
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const sealed = await env.clipSeal(bytes, name);
      if (!sealed) { failed(); await markClip(c, 'failed'); return; }
      const r = await env.uploadClip(sealed, name);
      if (!r || r.ok !== true) { failed(); await markClip(c, 'failed'); return; }
      await markClip(c, 'ready');
    } catch { failed(); await markClip(c, 'failed'); } finally { holdFor(-1); }
  }

  /** The tablet's half of the live view: wait for the phone's offer for THIS session, answer
   *  it with host candidates only, and leave the answer in the mailbox. Bounded; any failure
   *  is "no live view" and the clip still arrives. */
  async function answerOffer(c) {
    const deadline = env.now() + PEEK_ANSWER_WAIT_MS;
    while (cap === c && !c.stopping && env.now() < deadline) {
      const got = await safeCall(() => env.sigGet(c.session, PEEK_OFFER), null);
      // the peek may have ended while the offer was being fetched: no connection is made for it
      if (cap !== c || c.stopping) return;
      if (got && got.ok === true && got.value && got.value.type === 'offer' && typeof got.value.sdp === 'string') {
        await answerWith(c, got.value.sdp);
        return;
      }
      await sleep(env, PEEK_POLL_MS);
    }
  }

  async function answerWith(c, offerSdp) {
    if (typeof env.PeerConnection !== 'function') return;
    let pc = null;
    try {
      pc = new env.PeerConnection({ iceServers: [] });
      c.pc = pc;
      for (const t of c.stream.getTracks()) pc.addTrack(t, c.stream);
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(env, pc, PEEK_GATHER_MAX_MS);
      if (cap !== c || c.stopping) return;
      await env.sigPut(c.session, PEEK_ANSWER, { type: 'answer', sdp: pc.localDescription.sdp });
    } catch { /* no live view for this peek — the clip still goes up */ }
  }

  /**
   * End the running peek. The ORDER is the safety: the chime sounds while the microphone is
   * still on (the clip has it), the recorder is handed its last piece, the tracks stop, and
   * ONLY THEN is the banner removed — so the indication is up for every moment anything is
   * captured. Idempotent; → { ok: true }.
   */
  async function finish(c, reason) {
    if (!c || c.stopping) return { ok: true, code: 'ok' };
    c.stopping = true;
    c.reason = reason;
    lastWhy = reason;
    clearTimers(c);
    chime();
    try { if (c.pc) c.pc.close(); } catch { /* closed already */ }
    env.sigRemove(c.session, PEEK_ANSWER);
    const blob = await stopRecorder(c);
    stopTracks(c.stream);
    if (cap === c) cap = null;
    publish();
    hideBanner();
    env.audit({ at: env.now(), dir: 'in', t: 'peek', from: c.from, ok: true, code: 'ended:' + reason });
    if (blob) saveClip(c, blob); // not awaited: the upload has its own bounds; a Blob here is never empty (the chunks are > 0 bytes)
    else markClip(c, 'failed');                    // nothing was recorded: the parent's phone is told, not left waiting
    return { ok: true, code: 'ok' };
  }

  /** The parent's or the tablet's "stop": a stop with nothing running is an ok. */
  async function stop(reason = 'parent') {
    return finish(cap, reason);
  }

  /** Arm the peek on THIS device: asks the camera and the microphone once, keeps the approval — for the family key that is
   *  on this device when the parent presses it — in the device's own preferences, then holds. No key on this device, or a
   *  key that changed while the dialogs were up, is no approval: nothing is kept. An approval the store refuses is no
   *  approval: nothing is armed. */
  async function arm() {
    if (!(await safeCall(() => env.supported(), false))) return { ok: false, code: 'native' };
    await armedKnown;
    if (armedTag !== '') return { ok: true, code: 'armed' };
    const tag = await keyTagNow();
    if (tag === '') return { ok: false, code: 'nokey' };
    unlockChime();
    let p = null;
    try { p = await env.requestPermission(); } catch { p = null; }
    if (!p || p.camera !== true || p.microphone !== true) return { ok: false, code: 'denied' };
    if ((await keyTagNow()) !== tag) return { ok: false, code: 'nokey' };
    if ((await safeCall(() => env.saveArmed(tag), false)) !== true) return { ok: false, code: 'unsaved' };
    armedTag = tag;
    publish();
    return { ok: true, code: 'armed' };
  }

  /** Take the approval away: a running peek ends first ('disarmed'), then the taking away is kept. A store that
   *  refuses it says so — this run is off either way, but the approval still kept would hold after a restart. */
  async function disarm() {
    await armedKnown;
    armedTag = '';
    if (cap) await finish(cap, 'disarmed');
    const kept = (await safeCall(() => env.saveArmed(''), false)) === true;
    publish();
    return kept ? { ok: true, code: 'ok' } : { ok: false, code: 'unsaved-off' };
  }

  /** The family key on this device may have changed — switched off, replaced, or brought by a pull — or cannot be read now.
   *  app.js calls this on every settings write, and startPeek calls it before a start is judged. An approval for a key that
   *  is no longer the one here is taken away as a taking away: a running peek ends 'disarmed'. Not armed: nothing to check,
   *  and no key is read. → whether the approval was taken away. */
  async function recheck() {
    await armedKnown;
    if (armedTag === '') return false;
    if ((await keyTagNow()) === armedTag) return false;
    await disarm();
    return true;
  }

  /** The app left the screen (background, screen off, picture-in-picture): the peek ends. */
  function onBackground() {
    if (cap) void finish(cap, 'background');
  }

  /** Another screen covers the indication (the site viewer, a full-screen video): it ends. */
  function onCovered() {
    if (cap) void finish(cap, 'covered');
  }

  /**
   * A parent's start, judged here (peeklogic.judgePeek — the first failing condition is the
   * answer). → { ok, code } and the capture is running when ok. The camera is opened inside
   * the same call, so the receipt says what happened, not what was meant to.
   */
  async function startPeek(session, from = null) {
    if (!isPeekSession(session)) return { ok: false, code: 'bad' };
    await armedKnown; // the approval kept on this device is read before a start is judged: a start that came first waits
    await recheck(); // ...and it is still for the family key that is on this device NOW, not the one seen at the last settings write
    const verdict = judgePeek({
      action: 'start',
      supported: (await safeCall(() => env.supported(), false)) === true,
      armed: armedTag !== '',
      foreground: (await safeCall(() => env.foreground(), false)) === true,
      capturing: cap !== null,
      covered: (await safeCall(() => env.covered(), true)) !== false,
      // a call on this device holds the lens: a peek beside it would be a second camera (C8). An unknown
      // answer counts as "in a call", as covered does: the refusal is the safe one
      callActive: (await safeCall(() => env.callActive(), true)) !== false,
      permitted: (await safeCall(() => env.permitted(), false)) === true
    });
    if (!verdict.ok) return { ok: false, code: verdict.code };
    if (cap !== null) return { ok: false, code: 'peeking' }; // a second start raced the first

    const c = {
      session, from: typeof from === 'string' ? from : null, startedAt: env.now(), stopping: false, reason: null,
      chunks: [], mime: '', recorder: null, stream: null, pc: null, timers: { max: null, tick: null, chime: null }
    };
    cap = c;
    lastWhy = null;

    let stream = null;
    try {
      stream = await withTimeout(env, env.getUserMedia(CAPTURE_CONSTRAINTS), START_MEDIA_MS, (late) => stopTracks(late));
    } catch { stream = null; }
    if (!stream) {
      stopTracks(stream);
      if (cap === c) cap = null;
      return { ok: false, code: c.stopping ? refusalAfterStop(c.reason) : 'no-media' };
    }
    c.stream = stream;
    // The screen is judged AGAIN here, once the camera is open and before anything is recorded or shown:
    // a site viewer (its native view lies over the app before its flag is set) or a full-screen video may
    // have come up while the camera opened, after judgePeek had passed the screen.
    const covered = (await safeCall(() => env.covered(), true)) !== false;
    if (c.stopping) {
      // a stop (or the app leaving the screen) came while the camera was opening
      stopTracks(stream);
      return { ok: false, code: refusalAfterStop(c.reason) };
    }
    if (covered) {
      stopTracks(stream);
      if (cap === c) cap = null;
      return { ok: false, code: 'covered' };
    }

    let rec = null;
    try {
      c.mime = pickMime();
      rec = new env.Recorder(stream, { ...(c.mime ? { mimeType: c.mime } : {}), videoBitsPerSecond: CLIP_VIDEO_BPS, audioBitsPerSecond: CLIP_AUDIO_BPS });
      // every piece is kept — the recorder's LAST piece comes after the stop has begun
      rec.ondataavailable = (e) => { if (e && e.data && e.data.size > 0) c.chunks.push(e.data); };
      rec.onerror = () => { void finish(c, 'error'); };
      rec.start(CLIP_SLICE_MS);
    } catch { rec = null; }
    if (!rec) {
      stopTracks(stream);
      if (cap === c) cap = null;
      return { ok: false, code: 'no-media' };
    }
    c.recorder = rec;

    // the indication goes up BEFORE anything else is awaited, and the peek ends by itself
    startIndication(c);
    c.timers.max = env.setTimer(() => { void finish(c, 'timeout'); }, PEEK_MAX_MS);
    void answerOffer(c);
    return { ok: true, code: 'ok' };
  }

  /** A parent's start, and the page is told how it went (a refusal changes nothing, and says so). */
  async function start(session, from = null) {
    const r = await startPeek(session, from);
    publish();
    return r;
  }

  return { state, lastReason, arm, disarm, recheck, start, stop, onBackground, onCovered, unlockChime: () => unlockChime() };
}

/* ---------------------------------------------------------------------------------------
 * THE PARENT'S PHONE — the live view
 * ------------------------------------------------------------------------------------- */

/**
 * @param deps  send(to, type, value) · awaitAck(cmdId, ms) · sigPut / sigGet / sigRemove
 *              · attach(stream | null) — where the live picture goes · onState(phase, code)
 *              · random(n) · now() · setTimer / clearTimer · PeerConnection
 * @returns { start(tabletId), stop(), phase(), session() }
 *
 * PHASES: idle → starting → connecting → live | nolink, and → ended (stopped by the parent)
 *         or → refused (the tablet said no; `code` is the tablet's own word).
 * The live view is an OPTION: a start that the tablet accepted is a peek whatever the
 * connection does, and the clip arrives in Drive either way.
 */
export function createPeekViewer(deps = {}) {
  const env = makeEnv(deps);
  let link = null;
  let current = 'idle';

  let why = null; // the reason the current phase carries (a refusal's code, a link's failure)
  const phase = () => current;
  const reason = () => why;
  const session = () => (link ? link.session : null);

  function setPhase(p, code = null) {
    current = p;
    why = code;
    try { env.onState(p, code); } catch { /* a listener must not break the exchange */ }
  }

  function dropLink(l) {
    if (link === l) link = null;
  }

  /** The picture is live once the connection says so; otherwise, after PEEK_LIVE_WAIT_MS, there is
   *  no live link (the clip still arrives). */
  async function awaitConnected(l, pc) {
    const until = env.now() + PEEK_LIVE_WAIT_MS;
    while (!l.stopped && env.now() < until) {
      if (pc.connectionState === 'connected') { setPhase('live'); return; }
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') break;
      await sleep(env, PEEK_POLL_MS);
    }
    if (!l.stopped && current !== 'live') setPhase('nolink', 'timeout');
  }

  /** The offer → the tablet's answer → the picture. Runs in the background of start(). */
  async function negotiate(l) {
    let pc = null;
    try {
      pc = new env.PeerConnection({ iceServers: [] });
      l.pc = pc;
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      pc.ontrack = (e) => {
        const s = e && e.streams && e.streams[0] ? e.streams[0] : null;
        if (s && !l.stopped) env.attach(s);
      };
      pc.onconnectionstatechange = () => {
        if (l.stopped) return;
        if (pc.connectionState === 'connected') setPhase('live');
        else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') setPhase('nolink');
      };
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(env, pc, PEEK_GATHER_MAX_MS);
      if (l.stopped) return;
      const put = await env.sigPut(l.session, PEEK_OFFER, { type: 'offer', sdp: pc.localDescription.sdp });
      // A stop that was said while the offer was on its way (v1.3.1, review item 12): stop() has already removed
      // the offer, so the one that just landed is removed again, and no phase is said after the stop.
      if (l.stopped) { env.sigRemove(l.session, PEEK_OFFER); return; }
      if (!put || put.ok !== true) { setPhase('nolink', 'write'); return; }
      setPhase('connecting');
      const deadline = env.now() + PEEK_LIVE_WAIT_MS;
      while (!l.stopped && env.now() < deadline) {
        const got = await safeCall(() => env.sigGet(l.session, PEEK_ANSWER), null);
        if (got && got.ok === true && got.value && got.value.type === 'answer' && typeof got.value.sdp === 'string') {
          await pc.setRemoteDescription({ type: 'answer', sdp: got.value.sdp });
          await awaitConnected(l, pc);
          return;
        }
        await sleep(env, PEEK_POLL_MS);
      }
      if (!l.stopped) setPhase('nolink', 'timeout');
    } catch {
      if (!l.stopped) setPhase('nolink', 'error');
    }
  }

  /** Ask a tablet for a peek. → { ok, code, session } — ok means the tablet is capturing. */
  async function start(tabletId) {
    if (link) return { ok: false, code: 'peeking' };
    const sid = newPeekSession(env.random(19));
    if (!sid) return { ok: false, code: 'bad' };
    const l = { tabletId, session: sid, pc: null, stopped: false };
    link = l;
    setPhase('starting');
    const sent = await safeCall(() => env.send(tabletId, 'peek', { action: 'start', session: sid }), { ok: false });
    if (!sent || sent.ok !== true) { dropLink(l); setPhase('refused', 'write'); return { ok: false, code: 'write' }; }
    const ack = await safeCall(() => env.awaitAck(sent.cmdId, PEEK_ACK_WAIT_MS), null);
    if (!ack) { dropLink(l); setPhase('refused', 'no-ack'); return { ok: false, code: 'no-ack' }; }
    if (ack.ok !== true) { dropLink(l); setPhase('refused', ack.code || 'error'); return { ok: false, code: ack.code || 'error' }; }
    // The tablet is capturing from here on: the parent's wait for the clip begins — and it begins even when a stop was said
    // while the acknowledgement was on its way, because the tablet ends this peek itself and its clip is still to come.
    try { env.accepted(sid, tabletId); } catch { /* a listener must not break the exchange */ }
    if (l.stopped) return { ok: false, code: 'ended' };
    void negotiate(l);
    return { ok: true, code: 'ok', session: sid };
  }

  /** The parent's stop: the picture goes, the offers are removed, and the tablet is told. */
  async function stop() {
    const l = link;
    if (!l) return { ok: true, code: 'idle' };
    l.stopped = true;
    link = null;
    const told = safeCall(() => env.send(l.tabletId, 'peek', { action: 'stop' }), { ok: false });
    try { if (l.pc) l.pc.close(); } catch { /* closed already */ }
    try { env.attach(null); } catch { /* the picture is gone either way */ }
    env.sigRemove(l.session, PEEK_OFFER);
    env.sigRemove(l.session, PEEK_ANSWER);
    setPhase('ended');
    const r = await told;
    return { ok: !!(r && r.ok), code: 'ok' };
  }

  return { start, stop, phase, reason, session };
}

/* ---------------------------------------------------------------------------------------
 * THE LIVE CALL — the media half (v1.3.0, docs/REMOTE_CONTROL.md §14.3 Phase 3)
 * ------------------------------------------------------------------------------------- */

/** The camera and microphone a call asks for: the peek's picture, and a voice with the
 *  browser's own echo and noise handling (two devices in one room hear each other). */
export const CALL_CONSTRAINTS = Object.freeze({
  video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 15 } },
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
});
/** Non-trickle signalling: the offer and the answer travel once, with every candidate in them.
 *  Host candidates come in well under a second; this bounds a WebView that never says complete. */
export const CALL_GATHER_MAX_MS = 5000;
/** The outgoing picture's frame rate when it is drawn through the filter canvas. */
export const CALL_FPS = 15;
/** A connection that says "disconnected" may come back (a Wi-Fi blip); it is gone after this. */
export const CALL_DISCONNECT_GRACE_MS = 5000;
/** The biggest data-channel message read (a chat line is at most 300 code points). */
const CALL_MSG_MAX = 4096;

/**
 * The media of a live call: the lens (the camera and the microphone), the OUTGOING picture — the filter, the tint,
 * the emoji overlay and the symbol avatar, or the camera as it is — the microphone's switch, the quality policy and the
 * peer links. Its caller is callsession.js (through deps: that module may not import this one), which decides WHEN the
 * lens opens; the room (callroom.js) decides who is in a call and whether the microphone is muted. Nothing here decides
 * anything about the call; every page API is injected, defaulted lazily.
 *
 * @returns { supported, openLens(constraints?), closeLens(), setFilterCss(css), setLook(look), setMuted(on), quality(),
 *            onQuality(cb), filterActive(), createPeer(), askGrants() }
 *
 * THE PICTURE is pictureMode's word (callquality.js). An AVATAR replaces the camera: the camera is switched OFF and the
 * canvas draws the symbol, and an avatar is never shed. The FILTER, tint and overlay are drawn on the camera's frames, and
 * the quality policy may shed that drawing, after which the camera AS IT IS is sent. Where the platform has no ctx.filter or
 * no canvas stream, the raw camera track is sent — and an avatar there is BLACK: the camera is never sent behind an avatar.
 * The camera's own indicator stays on while the lens is open; that is the call, not the avatar.
 *
 * THE MICROPHONE is a track switch (`enabled`): the mic stays open and the far side hears silence. A mute is in-call only:
 * closing the lens forgets it.
 *
 * THE QUALITY POLICY reads every peer link's statistics every CALL_STATS_MS (getStats), takes one step with the pure
 * nextQuality, and applies the level: the picture (replaceTrack) and the sender's limits (setParameters). The WORST link
 * decides (mergeSamples), because one outgoing picture is sent to every peer.
 */
export function createCallMedia(deps = {}) {
  const env = makeEnv(deps && typeof deps === 'object' ? deps : {});
  let lens = null; // { raw, out, video, canvas, ctx, sendCanvas, w, h, timer, drawing }
  let gen = 0; // bumped by every close: an open that resolves after a close is stopped at once
  let probed = null; // null = not probed; true/false = ctx.filter works and the canvas streams
  let css = 'none'; // the filter's CSS, from look.filter
  let look = CALL_LOOK_DEFAULT; // the child's look: filter, tint, overlay, avatar (callfx's ids)
  let muted = false; // in-call only: forgotten when the lens closes
  let qstate = startQuality(); // { level, bad, good, why }
  let statsTimer = null;
  let ticking = false;
  const peers = new Set(); // { pc, video: the video RTCRtpSender or null, sent: the track it carries now }
  const listeners = [];

  function supported() {
    const nav = globalThis.navigator;
    const gum = deps && typeof deps.getUserMedia === 'function'
      ? true : !!(nav && nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function');
    return gum && typeof env.PeerConnection === 'function';
  }

  /** ONE probe per media object: does this WebView honour a canvas filter and stream a canvas? */
  function canFilter() {
    if (probed !== null) return probed;
    probed = false;
    try {
      const doc = env.doc;
      const c = doc && typeof doc.createElement === 'function' ? doc.createElement('canvas') : null;
      const x = c && typeof c.getContext === 'function' ? c.getContext('2d') : null;
      if (x && typeof x.filter === 'string' && typeof c.captureStream === 'function') {
        x.filter = 'grayscale(1)';
        probed = x.filter === 'grayscale(1)';
      }
    } catch { probed = false; }
    return probed;
  }

  function stopTrack(t) {
    try { if (t && typeof t.stop === 'function') t.stop(); } catch { /* already stopped */ }
  }

  function stopAll(stream) {
    try {
      if (stream && typeof stream.getTracks === 'function') for (const t of stream.getTracks()) stopTrack(t);
    } catch { /* a dropped stream records nothing */ }
  }

  /** The tracks of one kind of a stream (a stream that knows only getTracks is read too). */
  function tracksOf(stream, kind) {
    try {
      if (!stream) return [];
      if (kind === 'video' && typeof stream.getVideoTracks === 'function') return stream.getVideoTracks();
      if (kind === 'audio' && typeof stream.getAudioTracks === 'function') return stream.getAudioTracks();
      if (typeof stream.getTracks === 'function') return stream.getTracks().filter((t) => !!t && t.kind === kind);
    } catch { /* unreadable: no track */ }
    return [];
  }

  /** Whether the child chose a drawn look: the filter, the tint or the overlay (the avatar is not among them). */
  function wantsFilter() {
    if (look.avatar !== 'none') return false; // an avatar replaces the picture: the filter is not drawn at all
    return look.filter !== 'none' || look.tint !== 'none' || look.overlay !== 'none';
  }

  /** The picture the call sends now: pictureMode of the look, the quality level and this device's canvas. */
  function modeNow() {
    return pictureMode({ avatar: look.avatar, level: qstate.level, canvasPath: !!(lens && lens.canvas) });
  }

  /** Whether the canvas draws the picture in this mode: the avatar, or the camera through the filter. */
  function drawingNow(m) {
    return (m === 'avatar' || m === 'filtered') && !!(lens && lens.canvas && lens.sendCanvas);
  }

  /** The video track the links send now: the canvas's when it draws, else the camera's own track. */
  function sendVideoNow() {
    const l = lens;
    if (!l) return null;
    return drawingNow(modeNow()) ? l.sendCanvas : (tracksOf(l.raw, 'video')[0] || null);
  }

  /** One frame: the avatar over the whole picture, or the camera through the filter, then the tint and the overlay. */
  function paintFrame(l) {
    const ctx = l.ctx;
    const m = modeNow();
    if (m === 'avatar') {
      ctx.filter = 'none';
      drawAvatar(ctx, look.avatar, l.w, l.h);
      return;
    }
    if (m !== 'filtered' || l.video.readyState < 2) return; // no frame yet: the last one stays on the canvas
    ctx.filter = css;
    ctx.drawImage(l.video, 0, 0, l.w, l.h);
    ctx.filter = 'none'; // the tint and the overlay are laid over the picture, not filtered with it
    drawTint(ctx, look.tint, l.w, l.h);
    drawOverlay(ctx, look.overlay, l.w, l.h);
  }

  /** The draw loop: one frame every 1000 / CALL_FPS ms while the canvas draws. A frame that fails is a frame skipped. */
  function startDraw(l) {
    if (l.timer !== null) return;
    const frame = () => {
      l.timer = null;
      if (lens !== l || !l.drawing) return;
      try { paintFrame(l); } catch { /* a frame skipped */ }
      if (lens === l && l.drawing) l.timer = env.setTimer(frame, Math.round(1000 / CALL_FPS));
    };
    l.timer = env.setTimer(frame, 0);
  }

  function stopDraw(l) {
    l.drawing = false;
    if (l.timer !== null) {
      env.clearTimer(l.timer);
      l.timer = null;
    }
  }

  /** Measures the link's video track again: the replaced track is the one the peer receives from now on. */
  function swapVideo(r, track) {
    if (!r || r.sent === track) return;
    r.sent = track;
    const s = r.video;
    if (!s || typeof s.replaceTrack !== 'function') return;
    try { Promise.resolve(s.replaceTrack(track)).catch(() => {}); } catch { /* a link that has closed keeps what it has */ }
  }

  /**
   * Decides the outgoing picture again: the camera's switch, the draw loop, the preview's track and every link's video
   * track. Called whenever the look, the quality level or the lens changes. Total: with no lens it does nothing.
   */
  function applyMode() {
    const l = lens;
    if (!l) return;
    const m = modeNow();
    const drawing = drawingNow(m);
    const cam = tracksOf(l.raw, 'video')[0] || null;
    if (cam) cam.enabled = m !== 'avatar' && m !== 'blank';
    l.drawing = drawing;
    if (drawing) startDraw(l); else stopDraw(l);
    const sendV = drawing ? l.sendCanvas : cam;
    if (l.out !== l.raw) {
      // the preview shows the stream that is sent: exactly one video track, the one the links carry
      const cur = tracksOf(l.out, 'video')[0] || null;
      if (cur !== sendV) {
        try {
          if (cur) l.out.removeTrack(cur);
          if (sendV) l.out.addTrack(sendV);
        } catch { /* a stream that refuses the swap keeps the track it has */ }
      }
    }
    for (const r of peers) swapVideo(r, sendV);
  }

  /** The sender's limits for the current level, on the one video encoding of a link. A link that refuses keeps its own. */
  async function applyPlanTo(r) {
    const s = r ? r.video : null;
    if (!s || typeof s.getParameters !== 'function' || typeof s.setParameters !== 'function') return;
    const plan = senderPlanOf(qstate.level);
    try {
      const params = s.getParameters();
      if (!params || typeof params !== 'object') return;
      if (!Array.isArray(params.encodings) || params.encodings.length === 0) params.encodings = [{}];
      const enc = params.encodings[0];
      enc.scaleResolutionDownBy = plan.scale;
      enc.maxFramerate = plan.maxFps;
      if (plan.maxBitrate > 0) enc.maxBitrate = plan.maxBitrate;
      else delete enc.maxBitrate;
      params.degradationPreference = 'balanced';
      await s.setParameters(params);
    } catch { /* a link that refuses the limit keeps the encoding it has */ }
  }

  function applyPlanToAll() {
    for (const r of peers) applyPlanTo(r);
  }

  /** The canvas pipeline around a raw camera stream, or the raw stream itself (no canvas here). */
  function build(raw) {
    const plain = { raw, out: raw, video: null, canvas: null, ctx: null, sendCanvas: null, w: 0, h: 0, timer: null, drawing: false };
    if (!canFilter()) return plain; // no ctx.filter here: the raw camera track is sent as it is
    try {
      const doc = env.doc;
      const vt = tracksOf(raw, 'video')[0];
      const s = vt && typeof vt.getSettings === 'function' ? vt.getSettings() : {};
      const w = s && s.width > 0 ? s.width : 640;
      const h = s && s.height > 0 ? s.height : 480;
      const video = doc.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = raw;
      const p = typeof video.play === 'function' ? video.play() : null;
      if (p && typeof p.catch === 'function') p.catch(() => {});
      const canvas = doc.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      const out = canvas.captureStream(CALL_FPS);
      const sendCanvas = tracksOf(out, 'video')[0] || null;
      if (!sendCanvas || !ctx) throw new Error('no canvas track');
      for (const t of tracksOf(raw, 'audio')) out.addTrack(t);
      return { raw, out, video, canvas, ctx, sendCanvas, w, h, timer: null, drawing: false };
    } catch {
      // the canvas path broke halfway: send the camera as it is
      return plain;
    }
  }

  /** Open the lens → the OUTGOING stream (the canvas's when the platform can draw, else the camera). Rejects on refusal,
   *  on a camera slower than START_MEDIA_MS, or when a close came while it was opening. */
  async function openLens(constraints) {
    if (lens) return lens.out;
    const my = ++gen;
    const raw = await withTimeout(env, env.getUserMedia(constraints || CALL_CONSTRAINTS), START_MEDIA_MS, (late) => stopAll(late));
    if (my !== gen || !raw || typeof raw.getTracks !== 'function') {
      stopAll(raw);
      throw new Error('closed');
    }
    lens = build(raw);
    qstate = startQuality();
    applyMode();
    for (const t of tracksOf(lens.raw, 'audio')) t.enabled = !muted;
    scheduleStats();
    return lens.out;
  }

  /** Close the lens: the draw loop, the canvas's track, the camera and the microphone, and the quality's clock. Also cancels
   *  an open still in flight. Idempotent; → whether a lens was open. The microphone's mute is forgotten with it. */
  function closeLens() {
    gen++;
    const l = lens;
    lens = null;
    muted = false;
    qstate = startQuality();
    if (statsTimer !== null) {
      env.clearTimer(statsTimer);
      statsTimer = null;
    }
    for (const r of peers) r.sent = null;
    if (!l) return false;
    stopDraw(l);
    if (l.out !== l.raw) stopAll(l.out);
    stopTrack(l.sendCanvas);
    stopAll(l.raw);
    try { if (l.video) l.video.srcObject = null; } catch { /* already detached */ }
    return true;
  }

  /**
   * The call's arming question (the same question as the peek's askForGrants): the WebView asks for
   * the camera and the microphone, and the tracks it opened are stopped at once. NOT bounded by
   * START_MEDIA_MS: the parent answering Android's permission dialogs is not a camera that is slow to
   * open, and a bound here refused a grant the parent had just given. Never throws; the caller reads
   * what the system holds afterwards.
   */
  async function askGrants() {
    try { stopAll(await env.getUserMedia(CALL_CONSTRAINTS)); } catch { /* refused or cancelled: the read says what the system holds */ }
  }

  function setFilterCss(next) {
    css = typeof next === 'string' && next ? next : 'none';
    return canFilter();
  }

  /** The child's look: the filter, the tint, the overlay and the avatar (callfx's ids; junk is the default look). Applied at
   *  once on an open lens. → the look now. */
  function setLook(next) {
    look = lookOf(next);
    css = filterCss(look.filter);
    applyMode();
    notify();
    return look;
  }

  /** The microphone: `true` turns the outgoing audio OFF (the mic stays open, the far side hears silence), `false` turns it on.
   *  Anything that is not a boolean changes nothing. → the state now. */
  function setMuted(on) {
    if (typeof on !== 'boolean') return muted;
    muted = on;
    if (lens) for (const t of tracksOf(lens.raw, 'audio')) t.enabled = !muted;
    return muted;
  }

  /** What the call's screen reads: the quality level, the picture as it is sent, the child's sentence when a feature the
   *  child chose is off because of the quality (an avatar never gets one), and the reason of the last step down. */
  function quality() {
    return {
      level: qstate.level,
      mode: modeNow(),
      bubble: featureBubble(qstate.level, { stickers: false, filter: wantsFilter() }),
      why: qstate.why
    };
  }

  /** A listener of the quality state: told after every level change and every look change. A listener never breaks the policy. */
  function onQuality(cb) {
    if (typeof cb === 'function') listeners.push(cb);
  }

  function notify() {
    if (listeners.length === 0) return;
    const q = quality();
    for (const f of listeners) {
      try { f(q); } catch { /* a listener never breaks the policy */ }
    }
  }

  function scheduleStats() {
    if (statsTimer !== null || !lens) return;
    statsTimer = env.setTimer(tickStats, CALL_STATS_MS);
  }

  /** One quality step: read every link, decide with the pure policy, apply a changed level, and schedule the next step.
   *  Never throws, and the clock goes on whatever a link does. */
  async function tickStats() {
    statsTimer = null;
    if (!lens || ticking) {
      scheduleStats();
      return;
    }
    ticking = true;
    const my = gen;
    try {
      const list = [];
      for (const r of [...peers]) {
        const pc = r.pc;
        if (!pc || typeof pc.getStats !== 'function') continue;
        try {
          const report = await withTimeout(env, pc.getStats(), CALL_STATS_MS);
          const rows = [];
          if (report && typeof report.forEach === 'function') report.forEach((row) => rows.push(row));
          list.push(readSample(rows));
        } catch { /* an unreadable link gives no sample */ }
      }
      if (my === gen && lens) {
        const step = nextQuality(qstate, mergeSamples(list));
        const before = qstate.level;
        qstate = { level: step.level, bad: step.bad, good: step.good, why: step.why };
        if (step.level !== before) {
          applyMode();
          applyPlanToAll();
          notify();
        }
      }
    } finally {
      ticking = false;
      scheduleStats();
    }
  }

  const filterActive = () => !!lens && lens.out !== lens.raw;

  /** The ICE servers of a CALL's peer link: what the caller's dependency offers, and only STUN. With no dependency,
   *  or with the family's switch OFF, that is none (host candidates: the home network). A TURN server is refused
   *  here as well as in callstun.js: it would carry the media, and the approved experiment never does. Total. */
  function callServers() {
    try {
      const s = typeof env.iceServers === 'function' ? env.iceServers() : [];
      if (!Array.isArray(s)) return [];
      return s.filter((x) => x && typeof x.urls === 'string' && /^stun:/.test(x.urls));
    } catch { return []; }
  }

  /**
   * One peer link over the open lens. Host candidates only by default (iceServers: []): the call works on the home
   * network and nowhere else. With the family's experiment switch ON (callstun.js, through deps.iceServers) the one
   * public STUN server is added, so each device can learn its public address; the media still goes directly between
   * the two devices. The chat and the reactions share ONE negotiated data channel (id 0 on both sides), so neither
   * side has to wait for the other to announce it. The link carries the picture the mode says now, and the sender's
   * limits of the quality level are applied when it connects.
   */
  function createPeer() {
    const pc = new env.PeerConnection({ iceServers: callServers() });
    const rec = { pc, video: null, sent: null };
    const stream = lens ? lens.out : null;
    if (stream) {
      const sendV = sendVideoNow();
      if (sendV) {
        rec.video = pc.addTrack(sendV, stream) || null;
        rec.sent = sendV;
      }
      for (const t of tracksOf(stream, 'audio')) pc.addTrack(t, stream);
    }
    const dc = pc.createDataChannel('call', { negotiated: true, id: 0, ordered: true });
    const cbs = { connected: [], closed: [], remote: [], message: [] };
    const fire = (k, v) => { for (const f of cbs[k]) { try { f(v); } catch { /* a listener never breaks the link */ } } };
    let wasConnected = false;
    let ended = false;
    let grace = null;
    peers.add(rec);
    const close = (why) => {
      if (ended) return;
      ended = true;
      peers.delete(rec);
      if (grace !== null) env.clearTimer(grace);
      fire('closed', why);
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        if (grace !== null) { env.clearTimer(grace); grace = null; }
        if (!wasConnected) {
          wasConnected = true;
          if (qstate.level > 0) applyPlanTo(rec);
          fire('connected');
        }
      } else if (s === 'failed') close('error');
      else if (s === 'closed') close('gone');
      else if (s === 'disconnected' && grace === null) {
        grace = env.setTimer(() => { grace = null; if (pc.connectionState !== 'connected') close('gone'); }, CALL_DISCONNECT_GRACE_MS);
      }
    };
    pc.ontrack = (e) => {
      const s = e && e.streams && e.streams[0] ? e.streams[0] : null;
      if (s) fire('remote', s);
    };
    dc.onmessage = (e) => {
      const d = e ? e.data : null;
      if (typeof d !== 'string' || d.length > CALL_MSG_MAX) return;
      let v = null;
      try { v = JSON.parse(d); } catch { return; }
      if (v && typeof v === 'object') fire('message', v);
    };
    // the other side's data channel closing is the other side GONE, at once: a call ended by a hang-up or
    // by a closed app says so here, instead of waiting for ICE to give up (C6). Reported once, like every close
    dc.onclose = () => close('gone');
    const sdpOf = () => (pc.localDescription && typeof pc.localDescription.sdp === 'string' ? pc.localDescription.sdp : '');
    return {
      async offer() {
        await pc.setLocalDescription(await pc.createOffer());
        await gathered(env, pc, CALL_GATHER_MAX_MS);
        return sdpOf();
      },
      async answer(offerSdp) {
        await pc.setRemoteDescription({ type: 'offer', sdp: String(offerSdp) });
        await pc.setLocalDescription(await pc.createAnswer());
        await gathered(env, pc, CALL_GATHER_MAX_MS);
        return sdpOf();
      },
      async acceptAnswer(answerSdp) {
        await pc.setRemoteDescription({ type: 'answer', sdp: String(answerSdp) });
      },
      onConnected(cb) { if (typeof cb === 'function') cbs.connected.push(cb); },
      onClosed(cb) { if (typeof cb === 'function') cbs.closed.push(cb); },
      onRemoteStream(cb) { if (typeof cb === 'function') cbs.remote.push(cb); },
      onMessage(cb) { if (typeof cb === 'function') cbs.message.push(cb); },
      send(obj) {
        try {
          if (dc.readyState !== 'open') return false;
          dc.send(JSON.stringify(obj));
          return true;
        } catch { return false; }
      },
      setFilterCss,
      close() {
        ended = true;
        peers.delete(rec);
        if (grace !== null) { env.clearTimer(grace); grace = null; }
        try { dc.close(); } catch { /* closed already */ }
        try { pc.close(); } catch { /* closed already */ }
      }
    };
  }

  return { supported, openLens, closeLens, setFilterCss, setLook, setMuted, quality, onQuality, filterActive, createPeer, askGrants };
}
