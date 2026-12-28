// callmedia.test.mjs — the outgoing picture of a call and its quality policy (v1.3.2, docs/REMOTE_CONTROL.md §14.4),
// driven in node with fakes: a virtual clock, a camera, a canvas with a recording 2D context, and peer links whose
// statistics and senders are scripted. Nothing here touches a camera, a microphone, a network or a WebRTC stack.
//
// What is pinned, each as the behaviour a child or a parent would see: the microphone switch (a parent's mute, forgotten
// when the lens closes); an avatar that replaces the camera and is never shed; the filter drawn on the picture and not on
// the tint or the overlay; the quality policy that sheds the drawing a level at a time, tells every link its limits, and
// restores the drawing after a whole streak of good samples; and a link that never answers, or cannot be read, that
// neither stops the clock nor moves the level.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallMedia } from '../www/js/peek.js';
import { CALL_STATS_MS, QUALITY_BUBBLE, QUALITY_UP_SAMPLES, QUALITY_LEVELS, QUALITY_MAX } from '../www/js/callquality.js';
import { CALL_AVATARS, CALL_TINTS, CALL_OVERLAYS, filterCss } from '../www/js/callfx.js';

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

/* ---------------- the camera, the canvas and its 2D context ---------------- */

function fakeTrack(kind) {
  return { kind, enabled: true, stopped: 0, stop() { this.stopped++; }, getSettings: () => ({ width: 640, height: 480 }) };
}

function fakeStream(tracks) {
  return {
    tracks,
    getTracks() { return this.tracks.slice(); },
    getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); },
    getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); },
    addTrack(t) { if (!this.tracks.includes(t)) this.tracks.push(t); },
    removeTrack(t) { this.tracks = this.tracks.filter((x) => x !== t); }
  };
}

/** A 2D context that records every drawing call with the filter in force when it was made. */
function fakeCtx() {
  return {
    filter: 'none', fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, font: '', ops: [],
    drawImage(v, x, y, w, h) { this.ops.push({ op: 'drawImage', filter: this.filter, w, h }); },
    fillRect(x, y, w, h) { this.ops.push({ op: 'fillRect', filter: this.filter, fill: this.fillStyle, x, y, w, h }); },
    fillText(text) { this.ops.push({ op: 'fillText', filter: this.filter, text }); },
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, ellipse() {}, fill() {}, stroke() {}
  };
}

function fakeDoc(rig, { canvas = true } = {}) {
  return {
    createElement(tag) {
      if (tag === 'canvas') {
        if (!canvas) return { getContext: () => null }; // no 2D context and no canvas stream: the raw camera is sent
        const ctx = fakeCtx();
        const c = {
          width: 0,
          height: 0,
          getContext: () => ctx,
          captureStream() {
            rig.lastCtx = ctx;
            const s = fakeStream([fakeTrack('video')]);
            rig.captured.push(s);
            return s;
          }
        };
        rig.canvases.push(c);
        return c;
      }
      return { readyState: 4, play: () => Promise.resolve(), srcObject: null, muted: false, playsInline: false };
    }
  };
}

/* ---------------- a peer link: senders, statistics the test scripts, and the close ---------------- */

const CALM_ROWS = [
  { type: 'outbound-rtp', kind: 'video', qualityLimitationReason: 'none', framesPerSecond: 15, frameHeight: 480 },
  { type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.05 }
];
const CPU_ROWS = [{ type: 'outbound-rtp', kind: 'video', qualityLimitationReason: 'cpu', framesPerSecond: 8, frameHeight: 360 }];

function fakeSender(track) {
  return {
    track,
    params: { encodings: [{}] },
    setCount: 0,
    replaced: [],
    getParameters() { return this.params; },
    setParameters(p) { this.params = p; this.setCount++; return Promise.resolve(); },
    replaceTrack(t) { this.track = t; this.replaced.push(t); return Promise.resolve(); }
  };
}

function fakePeer(rig) {
  const pc = {
    connectionState: 'new',
    senders: [],
    closed: 0,
    getStatsCalls: 0,
    rows: CALM_ROWS, // what getStats reports; null = unreadable (rejects)
    hang: false, // true = getStats never answers
    onconnectionstatechange: null,
    ontrack: null,
    localDescription: null,
    addTrack(track) {
      const s = fakeSender(track);
      pc.senders.push(s);
      return s;
    },
    createDataChannel() { return { readyState: 'open', send() {}, close() {} }; },
    getStats() {
      pc.getStatsCalls++;
      rig.statsCalls++;
      if (pc.hang) return new Promise(() => {});
      if (pc.rows === null) return Promise.reject(new Error('no statistics'));
      return Promise.resolve(new Map(pc.rows.map((row, i) => [i, row])));
    },
    close() { pc.closed++; pc.connectionState = 'closed'; }
  };
  rig.pcs.push(pc);
  return pc;
}

/** A media object over the fakes, and every fake it made, for the test to read. */
function rig(o = {}) {
  const clk = clock();
  const r = { clk, pcs: [], canvases: [], captured: [], raws: [], statsCalls: 0, lastCtx: null };
  r.media = createCallMedia({
    now: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    doc: fakeDoc(r, o),
    getUserMedia: async () => {
      const raw = fakeStream([fakeTrack('video'), fakeTrack('audio')]);
      r.raws.push(raw);
      return raw;
    },
    PeerConnection: function PeerConnection() { return fakePeer(r); }
  });
  return r;
}

/* ---------------- the microphone ---------------- */

test('the microphone switch: a mute turns the outgoing audio off and leaves the camera; junk changes nothing; closing the lens forgets it', async () => {
  const r = rig();
  await r.media.openLens(null);
  const raw = r.raws[0];
  const [mic] = raw.getAudioTracks();
  const [cam] = raw.getVideoTracks();
  assert.equal(r.media.setMuted(true), true);
  assert.equal(mic.enabled, false, 'the far side hears silence');
  assert.equal(cam.enabled, true, 'a mute is not a camera switch');
  assert.equal(r.media.setMuted('yes'), true, 'a value that is not a boolean is no change');
  assert.equal(mic.enabled, false);
  r.media.setMuted(false);
  assert.equal(mic.enabled, true, 'the local tap on the child\'s own device turns it back on');
  r.media.setMuted(true);
  r.media.closeLens();
  assert.ok(mic.stopped >= 1, 'closing stops the microphone like every other track');
  await r.media.openLens(null);
  assert.equal(r.raws[1].getAudioTracks()[0].enabled, true, 'a new call is not muted: a mute is in-call only');
});

test('a mute set before the lens opens holds from its first sample', async () => {
  const r = rig();
  assert.equal(r.media.setMuted(true), true, 'remembered while no lens is open');
  await r.media.openLens(null);
  assert.equal(r.raws[0].getAudioTracks()[0].enabled, false);
});

/* ---------------- the outgoing picture ---------------- */

test('an avatar replaces the camera: the camera is switched off, the canvas draws the symbol, and the link carries the canvas', async () => {
  const r = rig();
  await r.media.openLens(null);
  const cam = r.raws[0].getVideoTracks()[0];
  const canvasTrack = r.captured[0].getVideoTracks()[0];
  r.media.createPeer();
  const sender = r.pcs[0].senders[0];
  assert.equal(sender.track, canvasTrack, 'the picture is the canvas from the first frame');
  r.media.setLook({ avatar: 'kippah' });
  assert.equal(cam.enabled, false, 'the camera is switched off: it is never sent behind the symbol');
  await r.clk.advance(100);
  const ops = r.lastCtx.ops;
  assert.ok(ops.some((o) => o.op === 'fillRect' && o.fill === CALL_AVATARS.kippah.bg && o.w === 640 && o.h === 480),
    'the symbol is painted over the whole picture');
  assert.equal(ops.some((o) => o.op === 'drawImage'), false, 'the camera picture is not drawn');
  assert.equal(sender.track, canvasTrack, 'the link keeps sending the canvas');
  assert.equal(sender.replaced.length, 0, 'the same track: nothing is replaced');
});

test('taking the avatar off gives the camera back, drawn through the filter', async () => {
  const r = rig();
  await r.media.openLens(null);
  const cam = r.raws[0].getVideoTracks()[0];
  r.media.setLook({ avatar: 'tefillin' });
  await r.clk.advance(100);
  r.media.setLook({ avatar: 'none', filter: 'bw' });
  assert.equal(cam.enabled, true, 'the camera is back');
  const before = r.lastCtx.ops.length;
  await r.clk.advance(100);
  const drawn = r.lastCtx.ops.slice(before).find((o) => o.op === 'drawImage');
  assert.ok(drawn, 'the camera picture is drawn again');
  assert.equal(drawn.filter, filterCss('bw'), 'through the chosen filter');
});

test('the filter is drawn on the camera picture; the tint and the overlay are laid over it and are not filtered', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.setLook({ filter: 'bw', tint: 'rose', overlay: 'star' });
  await r.clk.advance(100);
  const ops = r.lastCtx.ops;
  const di = ops.findIndex((o) => o.op === 'drawImage');
  assert.ok(di >= 0, 'the camera picture is drawn');
  assert.equal(ops[di].filter, filterCss('bw'), 'through the black-and-white filter');
  const tint = ops.find((o, i) => i > di && o.op === 'fillRect');
  assert.ok(tint, 'the tint is laid over the picture');
  assert.equal(tint.filter, 'none', 'the tint is not filtered with the picture');
  assert.equal(tint.fill, CALL_TINTS.rose.rgba);
  const glyph = ops.find((o, i) => i > di && o.op === 'fillText');
  assert.ok(glyph, 'the overlay is laid over the picture');
  assert.equal(glyph.text, CALL_OVERLAYS.star.glyph);
  assert.equal(glyph.filter, 'none', 'the overlay is not filtered with the picture');
});

test('a device with no canvas: an avatar is BLACK — the camera is switched off and is the track the link carries', async () => {
  const r = rig({ canvas: false });
  await r.media.openLens(null);
  const cam = r.raws[0].getVideoTracks()[0];
  r.media.setLook({ avatar: 'kippah' });
  assert.equal(cam.enabled, false, 'the camera is switched off');
  r.media.createPeer();
  assert.equal(r.pcs[0].senders[0].track, cam, 'the link carries the switched-off camera: black, never the face');
  assert.equal(r.captured.length, 0, 'no canvas stream was made on this device');
  assert.equal(r.media.quality().mode, 'blank');
});

/* ---------------- the quality policy ---------------- */

test('CPU-limited samples shed the drawing after two bad steps: the camera as it is is sent to the link and the preview, and the link is told', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.setLook({ filter: 'bw' });
  r.media.createPeer();
  const pc = r.pcs[0];
  const canvasTrack = r.captured[0].getVideoTracks()[0];
  const cam = r.raws[0].getVideoTracks()[0];
  pc.rows = CPU_ROWS;
  await r.clk.advance(CALL_STATS_MS * 2 + 1);
  assert.equal(r.media.quality().level, 1, 'two bad samples: one step');
  assert.equal(pc.senders[0].track, canvasTrack, 'step one keeps the picture: stickers are the first to go, and this device has none');
  await r.clk.advance(CALL_STATS_MS * 2);
  assert.equal(r.media.quality().level, 2, 'two more: the drawing goes');
  assert.equal(pc.senders[0].track, cam, 'the camera as it is is sent');
  assert.equal(r.captured[0].getVideoTracks()[0], cam, 'the preview shows the picture that is sent');
  assert.equal(r.media.quality().bubble, QUALITY_BUBBLE, 'the child reads the approved sentence');
  const before = r.lastCtx.ops.length;
  await r.clk.advance(300);
  assert.equal(r.lastCtx.ops.slice(before).some((o) => o.op === 'drawImage'), false, 'the canvas stops drawing the picture');
  assert.equal(cam.enabled, true, 'the camera stays on');
});

test('the sender limits follow the level, and a link that connects later gets the limits in force when it connects', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.createPeer();
  const pc = r.pcs[0];
  const enc = (p) => p.senders[0].params.encodings[0];
  pc.rows = CPU_ROWS;
  await r.clk.advance(CALL_STATS_MS * 6 + 1);
  assert.equal(r.media.quality().level, 3);
  assert.equal(enc(pc).scaleResolutionDownBy, QUALITY_LEVELS[3].scale);
  assert.equal(enc(pc).maxFramerate, QUALITY_LEVELS[3].maxFps);
  assert.equal('maxBitrate' in enc(pc), false, 'no bitrate cap at level 3');
  await r.clk.advance(CALL_STATS_MS * 4);
  assert.equal(r.media.quality().level, 5);
  assert.equal(enc(pc).maxBitrate, QUALITY_LEVELS[5].maxBitrate, 'the bitrate cap comes in at level 5');

  r.media.createPeer();
  const late = r.pcs[1];
  assert.equal(enc(late).maxBitrate, undefined, 'a new link starts at the encoding the browser gives it');
  late.connectionState = 'connected';
  late.onconnectionstatechange();
  await r.clk.flush();
  assert.equal(enc(late).maxBitrate, QUALITY_LEVELS[5].maxBitrate, 'and is given the limits when it connects');
  assert.equal(enc(late).scaleResolutionDownBy, QUALITY_LEVELS[5].scale);
});

test('a shed drawing comes back after a whole streak of good samples, one level at a time', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.setLook({ filter: 'bw' });
  r.media.createPeer();
  const pc = r.pcs[0];
  const canvasTrack = r.captured[0].getVideoTracks()[0];
  pc.rows = CPU_ROWS;
  await r.clk.advance(CALL_STATS_MS * 4 + 1);
  assert.equal(r.media.quality().level, 2);
  pc.rows = CALM_ROWS;
  await r.clk.advance(CALL_STATS_MS * (QUALITY_UP_SAMPLES - 1) + 1);
  assert.equal(r.media.quality().level, 2, 'nine good samples are not yet a streak');
  await r.clk.advance(CALL_STATS_MS);
  assert.equal(r.media.quality().level, 1, 'the tenth steps the level back up');
  assert.equal(pc.senders[0].track, canvasTrack, 'the drawing is sent again');
  assert.equal(r.media.quality().bubble, '', 'and the sentence goes with it');
});

test('an avatar is never shed: at the most shed level the symbol is still what is sent, and no sentence is read', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.setLook({ avatar: 'kippah', filter: 'bw' });
  r.media.createPeer();
  const pc = r.pcs[0];
  const canvasTrack = r.captured[0].getVideoTracks()[0];
  pc.rows = CPU_ROWS;
  await r.clk.advance(CALL_STATS_MS * (2 * QUALITY_MAX) + 1);
  assert.equal(r.media.quality().level, QUALITY_MAX);
  assert.equal(r.media.quality().mode, 'avatar');
  assert.equal(pc.senders[0].track, canvasTrack, 'the symbol is what is sent');
  assert.equal(r.raws[0].getVideoTracks()[0].enabled, false, 'the camera stays off');
  assert.equal(r.media.quality().bubble, '', 'an avatar hides the filter it replaces, so the sentence is not about it');
});

test('the listener hears every level change, with the picture as it is now and the sentence when a chosen look is shed', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.setLook({ tint: 'rose' });
  const heard = [];
  r.media.onQuality((q) => heard.push(q));
  r.media.createPeer();
  r.pcs[0].rows = CPU_ROWS;
  await r.clk.advance(CALL_STATS_MS * 4 + 1);
  assert.deepEqual(heard.map((q) => q.level), [1, 2]);
  assert.equal(heard[1].mode, 'raw');
  assert.equal(heard[1].bubble, QUALITY_BUBBLE);
  assert.equal(heard[0].bubble, '', 'level 1 sheds nothing the child can see');
});

test('a link that never answers keeps the clock going and moves nothing; an unreadable link gives no sample either', async () => {
  const r = rig();
  await r.media.openLens(null);
  r.media.createPeer();
  const pc = r.pcs[0];
  pc.hang = true;
  await r.clk.advance(CALL_STATS_MS * 3 + 1);
  assert.ok(pc.getStatsCalls >= 2, 'the clock asked again after each timeout');
  assert.equal(r.media.quality().level, 0, 'no answer is no sample: the level does not move');
  pc.hang = false;
  pc.rows = null;
  await r.clk.advance(CALL_STATS_MS * 5 + 1);
  assert.equal(r.media.quality().level, 0, 'an unreadable link gives no sample either');
});

test('a closed link is no longer read, and closing the lens stops the clock for good', async () => {
  const r = rig();
  await r.media.openLens(null);
  const peer = r.media.createPeer();
  const closed = r.pcs[0];
  peer.close();
  const readsOfClosed = closed.getStatsCalls;
  r.media.createPeer();
  const open = r.pcs[1];
  await r.clk.advance(CALL_STATS_MS * 3 + 1);
  assert.equal(closed.getStatsCalls, readsOfClosed, 'a closed link is not read again');
  assert.ok(open.getStatsCalls >= 1, 'the open link is read');
  r.media.closeLens();
  const readsOfOpen = open.getStatsCalls;
  await r.clk.advance(CALL_STATS_MS * 3 + 1);
  assert.equal(open.getStatsCalls, readsOfOpen, 'no clock without a lens');
  assert.equal(r.clk.pending(), 0, 'no timer is left behind');
  assert.equal(r.media.quality().level, 0, 'the level goes back to full quality with the lens');
});

test('junk in a look or a statistics row changes nothing', async () => {
  const r = rig();
  await r.media.openLens(null);
  const cam = r.raws[0].getVideoTracks()[0];
  r.media.setLook({ avatar: 'nope', filter: 42 });
  assert.equal(cam.enabled, true, 'an unknown avatar is no avatar: the camera stays on');
  assert.equal(r.media.quality().mode, 'filtered');
  r.media.setLook('junk');
  assert.equal(r.media.quality().mode, 'filtered');
  r.media.createPeer();
  r.pcs[0].rows = [{ type: 'outbound-rtp', kind: 'video', framesPerSecond: 'many' }, null, 7];
  await r.clk.advance(CALL_STATS_MS * 6 + 1);
  assert.equal(r.media.quality().level, 0, 'a row without a verdict is no step');
});
