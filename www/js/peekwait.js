// peekwait.js — the parent's wait for a peek's clip: the phone's half of the feedback (docs/REMOTE_CONTROL.md §14.2).
//
// Once the tablet accepts a peek, the phone waits for the tablet's mark (PEEK_CLIP: 'ready' or 'failed') in that peek's
// mailbox. The mark is read, removed and reported through onDone: 'ready', 'failed', or 'expired' once PEEK_WAIT_MS of the
// app's own live time have passed AND the mailbox was read and held no mark. The waits are stored in this device's
// preferences, so a wait the app was closed in is taken up again at the next start, and answered there.
//
// TIME. A wait counts the app's live time on a MONOTONIC clock (mono) and stores what it has spent. No wall-clock stamp is
// kept or compared: a change of the device's clock moves nothing, and two runs of the app are never compared by the clock.
// A read that failed says nothing about the clip, so a wait expires only after a read that found no mark.
//
// Imports peeklogic.js only. Every I/O is handed in. It names no capture API: the one capture module is peek.js.

import {
  PEEK_CLIP, PEEK_WAIT_POLL_MS, PEEK_WAIT_SAVE_MS, PEEK_WAIT_MAX, PEEK_WAIT_MAX_STEP_MS, isPeekSession, peekWaitVerdict, readPeekWaits, peekWaitsText
} from './peeklogic.js';

/**
 * deps (every one is optional; the defaults answer "nothing yet"):
 *   load() → the stored text · save(text) → boolean · sigGet(session, k) → { ok, value } · sigRemove(session, k)
 *   mono() → a monotonic reading in ms · setTimer(fn, ms)
 *   onState()             — the newest wait changed: a repaint
 *   onDone(kind, session) — a wait ended with an answer for the parent: 'ready' | 'failed' | 'expired'
 */
export function createPeekWait(deps = {}) {
  const load = deps.load || (async () => null);
  const save = deps.save || (async () => false);
  const sigGet = deps.sigGet || (async () => ({ ok: false }));
  const sigRemove = deps.sigRemove || (() => {});
  const mono = deps.mono || (() => 0);
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const onState = deps.onState || (() => {});
  const onDone = deps.onDone || (() => {});

  let waits = [];       // [{ session, spent }], oldest first
  let latest = null;    // { session, kind } — the newest wait, for the parent's live box
  let started = false;  // resume() has read the stored waits: until then nothing is saved, which would overwrite them
  let resuming = null;  // the one read of the stored waits
  let scheduled = false;
  let last = null;      // the monotonic reading at the last tick; null while no wait is open
  let sinceSave = 0;    // time spent since the list was last written

  const attempt = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };
  const quiet = (fn) => { try { fn(); } catch { /* a listener must never stop a wait */ } };

  /** Writes the waits once the stored ones are read. A store that refuses the write loses them at the next start, and nothing else. */
  function persist() {
    if (!started) return;
    sinceSave = 0;
    void attempt(() => save(peekWaitsText(waits)), false);
  }

  function schedule() {
    if (scheduled || waits.length === 0) return;
    if (last === null) last = mono();
    scheduled = true;
    setTimer(tick, PEEK_WAIT_POLL_MS);
  }

  /** A wait is over. Its mark is removed on EVERY outcome, the expired one too, so a mark that landed in the last moment
   *  is not left behind; the list is written; the parent is told once. */
  function settle(w, kind) {
    waits = waits.filter((x) => x !== w);
    // the newest wait owns the live box's line: an older wait ending does not replace a newer wait's line
    if (!latest || latest.session === w.session) latest = { session: w.session, kind };
    quiet(() => sigRemove(w.session, PEEK_CLIP));
    persist();
    quiet(() => onState());
    quiet(() => onDone(kind, w.session));
  }

  async function tick() {
    scheduled = false;
    const now = mono();
    // a monotonic step: never negative, and never longer than PEEK_WAIT_MAX_STEP_MS — a longer gap was not live time
    const dt = last === null ? 0 : Math.min(Math.max(0, now - last), PEEK_WAIT_MAX_STEP_MS);
    last = now;
    for (const w of waits) w.spent += dt;
    sinceSave += dt;
    for (const w of waits.slice()) {
      const got = await attempt(() => sigGet(w.session, PEEK_CLIP), null);
      // 'noise' is a read that REACHED the mailbox and found nothing that opens under its own name (a key that changed, junk):
      // no mark, and it counts as a read — otherwise such a node would hold its wait open for ever
      const read = !!got && (got.ok === true || got.error === 'noise');
      const verdict = peekWaitVerdict({ mark: got && got.ok === true ? got.value : undefined, read, spent: w.spent });
      if (verdict !== 'wait' && waits.includes(w)) settle(w, verdict);
    }
    if (waits.length === 0) { last = null; return; }
    if (sinceSave >= PEEK_WAIT_SAVE_MS) persist();
    schedule();
  }

  /** The tablet accepted a peek: its clip's wait begins, at nothing spent. → false for a session no wait can name. */
  function begin(session) {
    if (!isPeekSession(session)) return false;
    waits = [...waits.filter((w) => w.session !== session), { session, spent: 0 }].slice(-PEEK_WAIT_MAX);
    latest = { session, kind: 'waiting' };
    persist();
    quiet(() => onState());
    schedule();
    return true;
  }

  /** Once per process, at the start: the stored waits are taken up again. A wait begun before the read stays, and is
   *  listed after the stored ones. */
  function resume() {
    if (!resuming) {
      resuming = (async () => {
        const stored = readPeekWaits(await attempt(() => load(), null));
        started = true;
        const open = new Set(waits.map((w) => w.session));
        waits = [...stored.filter((w) => !open.has(w.session)), ...waits].slice(-PEEK_WAIT_MAX);
        if (waits.length > 0 && latest === null) latest = { session: waits[waits.length - 1].session, kind: 'waiting' };
        persist();
        if (waits.length > 0) { quiet(() => onState()); schedule(); }
      })();
    }
    return resuming;
  }

  return {
    begin,
    resume,
    /** The newest wait for the parent's live box: { session, kind } with kind 'waiting' | 'ready' | 'failed' | 'expired', or null. */
    state: () => (latest ? { ...latest } : null),
    /** How many waits are open (for the tests and the wiring). */
    open: () => waits.length
  };
}
