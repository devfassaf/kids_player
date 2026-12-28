// callquality.js — the quality policy of a live video call's OUTGOING picture (docs/REMOTE_CONTROL.md
// §14.4). PURE: imports nothing and names no browser API. peek.js reads the peer links' statistics
// report (every CALL_STATS_MS) and applies the level it is handed (the sender's parameters, the track);
// every DECISION is here and node-tested in test/callquality.test.mjs.
//
// THE POLICY, as approved on 27.12.2026:
//   - continuity over resolution and frame rate: a call that keeps moving matters more than a sharp one;
//   - the shed order is fixed: face stickers first, then the filter's canvas drawing (the raw camera is sent),
//     then resolution and frame rate, then the bitrate; AUDIO IS NEVER SHED (no level below touches it);
//   - a level moves ONE step at a time, and only on a run of samples (hysteresis): down after
//     QUALITY_DOWN_SAMPLES bad samples in a row, up only after QUALITY_UP_SAMPLES good ones in a row.
//
// THE NUMBERS ARE ESTIMATES. Every threshold marked TUNE is to be measured on a real pair of devices
// (docs/TESTING.md, "Call quality (v1.3.2)"); nothing here has run on a device yet.
//
// Every export is TOTAL: junk in gives the safe default out, never an exception.

/** How often the peer links' statistics are read (TUNE: 2 s, as approved). */
export const CALL_STATS_MS = 2000;
/** A round trip above this is a bad sample (TUNE). */
export const QUALITY_RTT_BAD_MS = 400;
/** A round trip at or below this is a good sample (TUNE). Between the two: neither, and the streaks reset. */
export const QUALITY_RTT_OK_MS = 250;
/** Packet loss above this, in percent, is a bad sample (TUNE). */
export const QUALITY_LOSS_BAD_PCT = 5;
/** Packet loss at or below this, in percent, is a good sample (TUNE). */
export const QUALITY_LOSS_OK_PCT = 2;
/** Bad samples in a row before ONE step down (TUNE: 2 × 2 s ≈ 4 s). */
export const QUALITY_DOWN_SAMPLES = 2;
/** Good samples in a row before ONE step up (TUNE: 10 × 2 s = 20 s). */
export const QUALITY_UP_SAMPLES = 10;
/** The frame rate a call starts at (the camera's and the canvas's, calls' CALL_FPS in peek.js). */
export const QUALITY_FULL_FPS = 15;

/**
 * The levels, from full (0) to the most shed (QUALITY_MAX). `stickers`/`filter`: true = the feature WORKS at
 * this level; `scale` (resolution divisor), `maxFps` and `maxBitrate` (bits per second, 0 = no cap) are the
 * sender's limits. The steps: 1 stickers off · 2 filter drawing off · 3–4 resolution and frame rate ·
 * 5–6 the bitrate cap on top of them. Frozen: a level is a product decision.
 */
export const QUALITY_LEVELS = Object.freeze([
  Object.freeze({ stickers: true, filter: true, scale: 1, maxFps: 15, maxBitrate: 0 }),
  Object.freeze({ stickers: false, filter: true, scale: 1, maxFps: 15, maxBitrate: 0 }),
  Object.freeze({ stickers: false, filter: false, scale: 1, maxFps: 15, maxBitrate: 0 }),
  Object.freeze({ stickers: false, filter: false, scale: 1.5, maxFps: 12, maxBitrate: 0 }),
  Object.freeze({ stickers: false, filter: false, scale: 2, maxFps: 10, maxBitrate: 0 }),
  Object.freeze({ stickers: false, filter: false, scale: 2, maxFps: 10, maxBitrate: 300000 }),
  Object.freeze({ stickers: false, filter: false, scale: 2.5, maxFps: 8, maxBitrate: 150000 })
]);
/** The most shed level. */
export const QUALITY_MAX = QUALITY_LEVELS.length - 1;

/**
 * The sentence a child reads when a feature is off because the call's quality dropped, as approved on 27.12.2026
 * (the apostrophe is the ASCII one, as in the approved wording).
 */
export const QUALITY_BUBBLE = "הפיצ'ר לא זמין עכשיו, כי השיחה ירדה באיכות. כשהיא תתייצב, הוא יחזור.";

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

/** One property; a throwing getter reads as undefined. */
function prop(o, k) {
  try { return o[k]; } catch { return undefined; }
}

/** A finite number, or null. */
function num(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

/** An integer level in 0..QUALITY_MAX; anything else is 0 (full quality). */
export function levelOf(x) {
  const n = num(x);
  return n === null ? 0 : Math.min(QUALITY_MAX, Math.max(0, Math.floor(n)));
}

/**
 * One sample from a peer link's statistics rows (the values of an RTCStatsReport, as plain objects).
 * Reads only: the outbound VIDEO stream's limitation reason, frame rate and height; the nominated
 * candidate pair's round trip (seconds in the report, milliseconds out); the remote side's
 * fraction lost of our video. A row that is missing leaves its field null, and a sample with
 * NO field at all is `known: false` — it neither counts as good nor as bad.
 * → { known, cpu, bandwidth, rttMs, lossPct, fps, height }
 */
export function readSample(rows) {
  const out = { known: false, cpu: false, bandwidth: false, rttMs: null, lossPct: null, fps: null, height: null };
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (!isObj(r)) continue;
    const type = prop(r, 'type');
    const kind = prop(r, 'kind') !== undefined ? prop(r, 'kind') : prop(r, 'mediaType');
    if (type === 'outbound-rtp' && kind === 'video') {
      const why = prop(r, 'qualityLimitationReason');
      if (why === 'cpu') out.cpu = true;
      if (why === 'bandwidth') out.bandwidth = true;
      const fps = num(prop(r, 'framesPerSecond'));
      if (fps !== null) out.fps = fps;
      const h = num(prop(r, 'frameHeight'));
      if (h !== null) out.height = h;
      out.known = true;
    } else if (type === 'candidate-pair' && (prop(r, 'nominated') === true || prop(r, 'selected') === true)) {
      const rtt = num(prop(r, 'currentRoundTripTime'));
      if (rtt !== null && rtt >= 0) { out.rttMs = rtt * 1000; out.known = true; }
    } else if (type === 'remote-inbound-rtp' && kind === 'video') {
      const frac = num(prop(r, 'fractionLost'));
      if (frac !== null && frac >= 0 && frac <= 1) { out.lossPct = frac * 100; out.known = true; }
    }
  }
  return out;
}

/**
 * The WORST of several samples (one per peer link: a mesh has N-1 of them): any limitation counts, the highest
 * round trip and loss, the lowest frame rate and height. Unknown samples are skipped; none known → known: false.
 */
export function mergeSamples(list) {
  const out = { known: false, cpu: false, bandwidth: false, rttMs: null, lossPct: null, fps: null, height: null };
  if (!Array.isArray(list)) return out;
  for (const s of list) {
    if (!isObj(s) || prop(s, 'known') !== true) continue;
    out.known = true;
    if (prop(s, 'cpu') === true) out.cpu = true;
    if (prop(s, 'bandwidth') === true) out.bandwidth = true;
    const rtt = num(prop(s, 'rttMs'));
    if (rtt !== null) out.rttMs = out.rttMs === null ? rtt : Math.max(out.rttMs, rtt);
    const loss = num(prop(s, 'lossPct'));
    if (loss !== null) out.lossPct = out.lossPct === null ? loss : Math.max(out.lossPct, loss);
    const fps = num(prop(s, 'fps'));
    if (fps !== null) out.fps = out.fps === null ? fps : Math.min(out.fps, fps);
    const h = num(prop(s, 'height'));
    if (h !== null) out.height = out.height === null ? h : Math.min(out.height, h);
  }
  return out;
}

/** The policy's state: the level and the two streaks. Junk becomes the start state. */
export function startQuality() {
  return { level: 0, bad: 0, good: 0, why: '' };
}

function stateOf(p) {
  if (!isObj(p)) return startQuality();
  const bad = num(prop(p, 'bad'));
  const good = num(prop(p, 'good'));
  return {
    level: levelOf(prop(p, 'level')),
    bad: bad === null ? 0 : Math.max(0, Math.floor(bad)),
    good: good === null ? 0 : Math.max(0, Math.floor(good)),
    why: typeof prop(p, 'why') === 'string' ? prop(p, 'why') : ''
  };
}

/**
 * ONE policy step. → { level, bad, good, why, changed }. `why` names what made the sample bad ('cpu',
 * 'bandwidth', 'rtt', 'loss') and is '' for a good or a grey sample. An unknown sample changes nothing.
 * A grey sample (between the OK and the BAD thresholds) holds the level and resets both streaks.
 */
export function nextQuality(prev, sample) {
  const p = stateOf(prev);
  const s = isObj(sample) ? sample : readSample(null);
  if (prop(s, 'known') !== true) return { ...p, changed: false };
  const cpu = prop(s, 'cpu') === true;
  const bw = prop(s, 'bandwidth') === true;
  const rtt = num(prop(s, 'rttMs'));
  const loss = num(prop(s, 'lossPct'));
  const badWhy = cpu ? 'cpu' : bw ? 'bandwidth' : rtt !== null && rtt > QUALITY_RTT_BAD_MS ? 'rtt'
    : loss !== null && loss > QUALITY_LOSS_BAD_PCT ? 'loss' : '';
  if (badWhy) {
    const bad = p.bad + 1;
    if (bad >= QUALITY_DOWN_SAMPLES && p.level < QUALITY_MAX) {
      return { level: p.level + 1, bad: 0, good: 0, why: badWhy, changed: true };
    }
    return { level: p.level, bad: Math.min(bad, QUALITY_DOWN_SAMPLES), good: 0, why: badWhy, changed: false };
  }
  const good = !cpu && !bw && (rtt === null || rtt <= QUALITY_RTT_OK_MS) && (loss === null || loss <= QUALITY_LOSS_OK_PCT);
  if (good) {
    const g = p.good + 1;
    if (g >= QUALITY_UP_SAMPLES && p.level > 0) {
      return { level: p.level - 1, bad: 0, good: 0, why: '', changed: true };
    }
    return { level: p.level, bad: 0, good: Math.min(g, QUALITY_UP_SAMPLES), why: '', changed: false };
  }
  return { level: p.level, bad: 0, good: 0, why: '', changed: false };
}

/** What a level sheds: `stickers` and `filter` are TRUE when that feature is off at this level. */
export function shedOf(level) {
  const l = QUALITY_LEVELS[levelOf(level)];
  return { stickers: !l.stickers, filter: !l.filter };
}

/** The sender's limits at a level: { scale, maxFps, maxBitrate } (maxBitrate 0 = no cap). */
export function senderPlanOf(level) {
  const l = QUALITY_LEVELS[levelOf(level)];
  return { scale: l.scale, maxFps: l.maxFps, maxBitrate: l.maxBitrate };
}

/**
 * The child's sentence, when a feature the child chose is off because of the quality. `wanted` says which
 * features are chosen: { stickers, filter } — `filter` covers the filter, the tint and the overlay (all are
 * canvas drawings). An AVATAR is never shed (it replaces the picture, so the camera's picture must not come
 * back when the quality drops), and it never gets this sentence. → QUALITY_BUBBLE or ''.
 */
export function featureBubble(level, wanted) {
  const w = isObj(wanted) ? wanted : {};
  const shed = shedOf(level);
  if ((prop(w, 'stickers') === true && shed.stickers) || (prop(w, 'filter') === true && shed.filter)) return QUALITY_BUBBLE;
  return '';
}

/**
 * The picture a call sends, as one word:
 *   'avatar'   — the drawn symbol REPLACES the camera: the canvas draws it, and the camera is not sent;
 *   'filtered' — the canvas: the filter, the tint and the overlay are drawn on the camera's frames;
 *   'raw'      — the camera as it is: no canvas on this device, or the quality has shed the drawing;
 *   'blank'    — an avatar was chosen but this device has no canvas to draw it: the camera is switched OFF, so
 *                the far side sees black. A camera the child asked to hide is never sent.
 * `canvasPath` is true when the canvas pipeline exists. Total: junk is the camera as it is.
 */
export function pictureMode(arg) {
  const a = isObj(arg) ? arg : {};
  const canvas = prop(a, 'canvasPath') === true;
  const avatar = prop(a, 'avatar');
  if (typeof avatar === 'string' && avatar !== 'none' && avatar !== '') return canvas ? 'avatar' : 'blank';
  if (!canvas) return 'raw';
  return shedOf(prop(a, 'level')).filter ? 'raw' : 'filtered';
}
