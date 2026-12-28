// callfx.js — what a live call's picture may show (docs/REMOTE_CONTROL.md §14.4).
//
// What is pinned here: the five filters (the same table calllogic re-exports), the tints and the emoji overlays, the
// symbol avatars (every one a shape in a 100 × 100 square, none a face), the look's reader (total, and a look the
// catalog's shape admits is always a name this build draws), and the drawing: an avatar covers the WHOLE picture
// first, and a context that throws is a skipped frame, never an exception.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as F from '../www/js/callfx.js';
import * as C from '../www/js/calllogic.js';

const throwing = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } });
const getterThrows = Object.defineProperty({}, 'filter', { get() { throw new Error('boom'); }, enumerable: true });
const JUNK = [null, undefined, NaN, 0, 7, -1, Infinity, '', 'x', [], [1, 2], {}, true, false, throwing, getterThrows, () => 1, Symbol('s')];

/** A canvas context that records what it is asked to draw; with `fail`, every drawing call throws. */
function fakeCtx({ fail = false } = {}) {
  const calls = [];
  const ctx = {
    calls,
    set fillStyle(v) { calls.push(['fillStyle', v]); },
    set strokeStyle(v) { calls.push(['strokeStyle', v]); },
    set lineWidth(v) { calls.push(['lineWidth', v]); },
    set font(v) { calls.push(['font', v]); }
  };
  for (const m of ['fillRect', 'beginPath', 'ellipse', 'fill', 'moveTo', 'lineTo', 'closePath', 'stroke', 'fillText']) {
    ctx[m] = (...a) => {
      if (fail) throw new Error('boom');
      calls.push([m, ...a]);
    };
  }
  return ctx;
}

test('the module imports nothing and names no capture API', () => {
  const src = readFileSync(new URL('../www/js/callfx.js', import.meta.url), 'utf8');
  assert.deepEqual([...src.matchAll(/^\s*import\b/gm)], []);
  for (const name of ['getUserMedia', 'MediaRecorder', 'RTCPeerConnection', 'captureStream', 'enumerateDevices', 'geolocation', 'ImageCapture']) {
    assert.ok(!src.includes(name), name);
  }
});

test('the five filters are the same table calllogic re-exports, in order, frozen', () => {
  assert.deepEqual(Object.keys(F.CALL_FILTERS), ['none', 'bw', 'sepia', 'warm', 'soft']);
  assert.equal(C.CALL_FILTERS, F.CALL_FILTERS, 'one table, not a copy');
  assert.equal(C.filterCss, F.filterCss);
  assert.ok(Object.isFrozen(F.CALL_FILTERS));
  for (const k of Object.keys(F.CALL_FILTERS)) assert.ok(Object.isFrozen(F.CALL_FILTERS[k]), k);
  assert.equal(F.filterCss('bw'), 'grayscale(1)');
  assert.equal(F.filterCss('none'), 'none');
  for (const j of [...JUNK, 'toString', '__proto__', 'BW']) assert.equal(F.filterCss(j), 'none', String(typeof j));
});

test('the tints are none, rose and sky; none lays no colour; the others are translucent', () => {
  assert.deepEqual(Object.keys(F.CALL_TINTS), ['none', 'rose', 'sky']);
  assert.ok(Object.isFrozen(F.CALL_TINTS));
  assert.equal(F.CALL_TINTS.none.rgba, '');
  for (const k of ['rose', 'sky']) assert.match(F.CALL_TINTS[k].rgba, /^rgba\(\d+, \d+, \d+, 0\.2\d?\)$/, k);
  assert.deepEqual(F.CALL_TINT_IDS, ['none', 'rose', 'sky']);
});

test('the overlays are none and four EMOJI glyphs — never a letter, never a word', () => {
  assert.deepEqual(Object.keys(F.CALL_OVERLAYS), ['none', 'star', 'heart', 'moon', 'candle']);
  assert.equal(F.CALL_OVERLAYS.none.glyph, '');
  for (const k of ['star', 'heart', 'moon', 'candle']) {
    assert.match(F.CALL_OVERLAYS[k].glyph, /^\p{Extended_Pictographic}/u, k);
  }
  assert.ok(Object.isFrozen(F.CALL_OVERLAYS));
  assert.deepEqual(F.CALL_OVERLAY_IDS, ['none', 'star', 'heart', 'moon', 'candle']);
});

test('the avatars: none, four boys\' symbols, four girls\' symbols — Hebrew labels, frozen, in that order', () => {
  assert.deepEqual(Object.keys(F.CALL_AVATARS), ['none', 'kippah', 'tzitzit', 'torah', 'tefillin', 'candles', 'challah', 'tehillim', 'modest']);
  assert.deepEqual(Object.keys(F.CALL_AVATARS).map((k) => F.CALL_AVATARS[k].label), ['בלי אווטאר', 'כיפה', 'ציצית', 'ספר תורה', 'תפילין', 'נרות שבת', 'כיסוי חלה', 'ספר תהילים', 'אישה צנועה']);
  assert.ok(Object.isFrozen(F.CALL_AVATARS));
  for (const k of Object.keys(F.CALL_AVATARS)) {
    assert.ok(Object.isFrozen(F.CALL_AVATARS[k]) && Object.isFrozen(F.CALL_AVATARS[k].ops), k);
  }
  assert.deepEqual(F.CALL_AVATAR_IDS, Object.keys(F.CALL_AVATARS));
  const group = (g) => Object.keys(F.CALL_AVATARS).filter((k) => F.CALL_AVATARS[k].group === g);
  assert.deepEqual(group('boys'), ['kippah', 'tzitzit', 'torah', 'tefillin']);
  assert.deepEqual(group('girls'), ['candles', 'challah', 'tehillim', 'modest']);
});

test('no avatar draws a FACE: every operation is a plain shape inside the 100 × 100 square, and none is a feature', () => {
  const TYPES = new Set(['rect', 'ell', 'poly', 'line']);
  for (const [name, a] of Object.entries(F.CALL_AVATARS)) {
    assert.ok(a.ops.length <= 12, name + ' stays a symbol, not a portrait');
    for (const op of a.ops) {
      assert.ok(TYPES.has(op.t), name + ': ' + op.t);
      const xs = op.t === 'poly' || op.t === 'line' ? op.p.filter((_, i) => i % 2 === 0) : [op.x ?? op.p?.[0]];
      const ys = op.t === 'poly' || op.t === 'line' ? op.p.filter((_, i) => i % 2 === 1) : [op.y ?? op.p?.[1]];
      for (const v of [...xs, ...ys]) assert.ok(Number.isFinite(v) && v >= 0 && v <= 100, name + ' coordinate ' + v);
      assert.match(op.c, /^#[0-9a-f]{6}$/i, name);
    }
  }
  // the girls' figure is a covered head and a long garment: its head is a shape with no eyes or mouth drawn on it
  assert.equal(F.CALL_AVATARS.modest.ops.filter((o) => o.t === 'line').length, 0);
});

test('a look is read from its saved form: an unknown name is the default, junk is the default', () => {
  assert.deepEqual(F.lookOf(null), F.CALL_LOOK_DEFAULT);
  assert.deepEqual(F.lookOf({ filter: 'sepia', tint: 'nope', overlay: 'star', avatar: 'kippah' }), { filter: 'sepia', tint: 'none', overlay: 'star', avatar: 'kippah' });
  assert.deepEqual(F.lookOf({ filter: 'toString', avatar: '__proto__' }), F.CALL_LOOK_DEFAULT);
  for (const j of JUNK) assert.deepEqual(F.lookOf(j), F.CALL_LOOK_DEFAULT, String(typeof j));
  assert.ok(Object.isFrozen(F.CALL_LOOK_DEFAULT));
});

test('readLookValue: a filter or an avatar by its own name, nothing else', () => {
  assert.deepEqual(F.readLookValue({ what: 'filter', id: 'sepia' }), { ok: true, value: { what: 'filter', id: 'sepia' } });
  assert.deepEqual(F.readLookValue({ what: 'avatar', id: 'modest' }), { ok: true, value: { what: 'avatar', id: 'modest' } });
  assert.deepEqual(F.readLookValue({ what: 'avatar', id: 'none' }), { ok: true, value: { what: 'avatar', id: 'none' } }, 'none is a real choice: back to the camera is not, but no picture is');
  for (const bad of [{ what: 'filter', id: 'kippah' }, { what: 'avatar', id: 'sepia' }, { what: 'tint', id: 'rose' }, { what: 'filter' }, { id: 'sepia' }, { what: 'filter', id: 7 }, { what: 'avatar', id: 'Kippah' }]) {
    assert.deepEqual(F.readLookValue(bad), { ok: false }, JSON.stringify(bad));
  }
  for (const j of JUNK) assert.deepEqual(F.readLookValue(j), { ok: false });
});

test('the look id shape the catalog admits covers every filter and avatar name', () => {
  for (const name of [...Object.keys(F.CALL_FILTERS), ...Object.keys(F.CALL_AVATARS)]) {
    assert.match(name, F.LOOK_ID_RE, name);
  }
});

test('drawAvatar covers the WHOLE picture first, then paints the symbol; none and unknown names paint nothing', () => {
  const ctx = fakeCtx();
  assert.equal(F.drawAvatar(ctx, 'kippah', 200, 200), true);
  assert.deepEqual(ctx.calls[0], ['fillStyle', F.CALL_AVATARS.kippah.bg]);
  assert.deepEqual(ctx.calls[1], ['fillRect', 0, 0, 200, 200], 'the symbol replaces the camera picture: the background is the whole frame');
  assert.ok(ctx.calls.some((c) => c[0] === 'ellipse'), 'the kippah has its dome');
  for (const id of ['none', 'nope', 'toString', '']) {
    const c = fakeCtx();
    assert.equal(F.drawAvatar(c, id, 200, 200), false, id);
    assert.equal(c.calls.length, 0, 'nothing is drawn for ' + id);
  }
  for (const j of JUNK) assert.equal(F.drawAvatar(fakeCtx(), j, 200, 200), false, String(typeof j));
});

test('drawAvatar scales the 100-square to the picture, so a wide picture is not squashed by its own symbols', () => {
  const ctx = fakeCtx();
  F.drawAvatar(ctx, 'tzitzit', 400, 200);
  const rect = ctx.calls.find((c) => c[0] === 'fillRect' && c[1] === 0 && c[2] === 0 && c[3] === 400);
  assert.ok(rect, 'the background is the whole 400 × 200 picture');
  const ops = ctx.calls.filter((c) => c[0] === 'fillRect' && c[1] !== 0);
  assert.ok(ops.length > 0);
  assert.equal(ops[0][1], 28 * 4, 'x scales by w/100');
  assert.equal(ops[0][2], 24 * 2, 'y scales by h/100');
});

test('drawTint lays the colour over the whole picture; none lays nothing', () => {
  const ctx = fakeCtx();
  assert.equal(F.drawTint(ctx, 'rose', 320, 240), true);
  assert.deepEqual(ctx.calls, [['fillStyle', F.CALL_TINTS.rose.rgba], ['fillRect', 0, 0, 320, 240]]);
  const none = fakeCtx();
  assert.equal(F.drawTint(none, 'none', 320, 240), false);
  assert.equal(none.calls.length, 0);
  for (const j of JUNK) assert.equal(F.drawTint(fakeCtx(), j, 1, 1), false);
});

test('drawOverlay paints the glyph in the top-left corner at a size that follows the picture', () => {
  const ctx = fakeCtx();
  assert.equal(F.drawOverlay(ctx, 'star', 200, 100), true);
  assert.deepEqual(ctx.calls, [['font', '14px sans-serif'], ['fillText', F.CALL_OVERLAYS.star.glyph, 8, 16]]);
  assert.equal(F.drawOverlay(fakeCtx(), 'none', 200, 100), false);
  assert.equal(F.drawOverlay(fakeCtx(), 'nope', 200, 100), false);
});

test('a context that throws is a skipped frame, never an exception', () => {
  const bad = fakeCtx({ fail: true });
  assert.equal(F.drawAvatar(bad, 'kippah', 200, 200), false);
  assert.equal(F.drawTint(bad, 'rose', 200, 200), false);
  assert.equal(F.drawOverlay(bad, 'star', 200, 200), false);
});
