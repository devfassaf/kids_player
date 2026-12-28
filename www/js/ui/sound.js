// ui/sound.js — the gift-unwrap jingle (F9), since v1.2.0 the "find the tablet" siren and, since
// v1.3.2, the incoming call's ring. Web Audio SYNTHESIS, not a bundled file:
// the project deliberately ships zero binary assets, and file decode via the
// https://localhost scheme has real failure modes for a decorative sound.
// The AudioContext is created lazily INSIDE the tap handler (autoplay policy) and
// resumed on app-foreground (Android suspends it). Everything try/catch — a silent
// unwrap is fine; a thrown error is not.

import { onAppResume } from '../platform.js';
import { callRingPlan } from '../calllogic.js';

let ctx = null;
let resumeHooked = false;

function ensureCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  if (!resumeHooked) {
    resumeHooked = true;
    onAppResume(() => { try { if (ctx && ctx.state === 'suspended') ctx.resume(); } catch {} });
  }
  return ctx;
}

/** C5-E5-G5-C6 triangle arpeggio + a soft sparkle of high-passed noise. ~0.6s. */
export function playUnwrap() {
  try {
    const c = ensureCtx();
    if (!c) return;
    const master = c.createGain();
    master.gain.value = 0.25;
    master.connect(c.destination);
    const t0 = c.currentTime;

    [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      const at = t0 + i * 0.09;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.9, at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, at + 0.19);
      osc.connect(g).connect(master);
      osc.start(at);
      osc.stop(at + 0.22);
    });

    const len = Math.floor(c.sampleRate * 0.15);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const noise = c.createBufferSource();
    noise.buffer = buf;
    const hp = c.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 3000;
    const ng = c.createGain();
    ng.gain.value = 0.08;
    noise.connect(hp).connect(ng).connect(master);
    noise.start(t0 + 0.05);
  } catch { /* decorative */ }
}

/* ---------------- "find the tablet" (v1.2.0) ---------------- */
// A parent's phone asks this tablet to make itself heard (remote control, the `ring`
// command). A two-tone siren rather than a pleasant chime, on purpose: it has to be found
// under a cushion, in another room, over a cartoon.
//
// THE WHOLE SOUND IS SCHEDULED UP FRONT on the audio clock — every tone change and the stop —
// so it keeps time and ENDS BY ITSELF even if this page's timers are throttled or the code
// that started it never runs again. A siren that needs a second call to fall silent is a
// siren that can get stuck on.
let ring = null; // { osc, gain } of the siren sounding now

/** Sound the siren for `ms` (bounded 1..60 s). → true when a tone was actually started. */
export function playRing(ms = 10000) {
  stopRing();
  try {
    const c = ensureCtx();
    if (!c) return false;
    const total = Math.min(60, Math.max(1, (Number(ms) || 0) / 1000));
    const gain = c.createGain();
    gain.gain.value = 0.85;
    gain.connect(c.destination);
    const osc = c.createOscillator();
    osc.type = 'square';
    const t0 = c.currentTime;
    for (let t = 0, i = 0; t < total; t += 0.45, i++) osc.frequency.setValueAtTime(i % 2 ? 660 : 990, t0 + t);
    osc.connect(gain);
    osc.onended = () => {
      try { gain.disconnect(); } catch {}
      if (ring && ring.osc === osc) ring = null;
    };
    osc.start(t0);
    osc.stop(t0 + total);
    ring = { osc, gain };
    return true;
  } catch { ring = null; return false; }
}

/** Silence the siren now. Safe to call when nothing sounds. */
export function stopRing() {
  const r = ring;
  ring = null;
  if (!r) return;
  try { r.osc.stop(); } catch {}
  try { r.gain.disconnect(); } catch {}
}

// v1.3.2 — the incoming call's ring: the tune the tablet's native ring also plays (calllogic.CALL_RING_NOTES),
// as triangle notes scheduled up front, so it ENDS BY ITSELF when its ring time is up (the siren's rule). It
// plays on the media stream, which is where the parent's volume ceiling applies.
let callRing = null; // { nodes } of the call's ring sounding now

/** Sound a call's ring for ringMs (the plan is capped at the ring's own length). → true when a note was started. */
export function playCallRing(ringMs) {
  stopCallRing();
  try {
    const c = ensureCtx();
    if (!c) return false;
    const t0 = c.currentTime + 0.05;
    const nodes = [];
    let span = 0; // the ring's own length in ms: its last note or rest ends here (callRingSounding reads it)
    // no Number() here: callRingPlan is total and already answers an empty plan for anything but a positive number,
    // so a string or an object is silence, the same as the pure rule says (a coercion would sound '40000')
    for (const n of callRingPlan(ringMs)) {
      span = Math.max(span, n.at + n.ms);
      if (!(n.hz > 0)) continue; // a rest
      const osc = c.createOscillator();
      const gain = c.createGain();
      const s = t0 + n.at / 1000;
      const e = s + n.ms / 1000;
      osc.type = 'triangle';
      osc.frequency.value = n.hz;
      gain.gain.setValueAtTime(0, s);
      gain.gain.linearRampToValueAtTime(0.22, s + 0.01);
      gain.gain.setValueAtTime(0.22, Math.max(s + 0.01, e - 0.03));
      gain.gain.linearRampToValueAtTime(0, e);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(s);
      osc.stop(e + 0.02);
      nodes.push(osc, gain);
    }
    callRing = { nodes, until: Date.now() + span };
    return nodes.length > 0;
  } catch { callRing = null; return false; }
}

/**
 * Whether a call's ring is sounding now: its notes are still due. A ring ends by itself (its notes are scheduled up
 * front), so a ring that has played its whole length is NOT sounding. The self-check reads this before it rings, so
 * that a test never silences a real call ring (A5). It creates no audio context: it only reads the record.
 */
export function callRingSounding() {
  return callRing !== null && Date.now() < callRing.until;
}

/** Silence the call's ring now. Safe to call when nothing sounds. */
export function stopCallRing() {
  const r = callRing;
  callRing = null;
  if (!r) return;
  for (const n of r.nodes) {
    try { if (typeof n.stop === 'function') n.stop(); } catch {}
    try { n.disconnect(); } catch {}
  }
}
