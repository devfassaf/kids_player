// locationlogic.js — the pure rules of the one-shot location read (v1.3.0, docs/REMOTE_CONTROL.md §14.3).
//
// What is pinned here: what a stored point is (and what is refused), the point file's name, when a
// tablet may read its position and WHICH refusal it gives first, what the parent and the child read,
// and which Drive files the retention sweep may DELETE — the one destructive rule of the feature,
// which must never name the backup. Every export is fed junk: each must answer, never throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as G from '../www/js/locationlogic.js';

const T0 = 1766200000000;
const DAY = 24 * 60 * 60 * 1000;
const TOKEN = 'abc123xyz0';

const throwing = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); } });
const getterBomb = Object.defineProperties({}, Object.fromEntries(
  ['lat', 'lon', 'at', 'acc', 'src', 'token', 'native', 'armed', 'foreground', 'permitted', 'lastAt', 'now',
    'files', 'keepMs', 'max', 'protectedIds', 'limit', 'utcOffsetMin', 'id', 'name', 'createdAt']
    .map((k) => [k, { get() { throw new Error('boom ' + k); }, enumerable: true }])));
const JUNK = [null, undefined, NaN, Infinity, -Infinity, 0, 1, '', 'x', '42', [], [1, 2], {}, true, false, () => 1, getterBomb, throwing];

const pt = (o = {}) => ({ lat: 32.0853, lon: 34.7818, acc: 12, at: T0, src: 'gps', ...o });

test('constants: the tag, prefix, extension, windows and sources', () => {
  assert.equal(G.LOC_TAG, 'kpLoc');
  assert.equal(G.LOC_PREFIX, 'kids-player-loc-');
  assert.equal(G.LOC_EXT, '.kploc');
  assert.equal(G.LOC_KEEP_MS, 30 * DAY);
  assert.equal(G.LOC_SWEEP_MAX, 25);
  assert.equal(G.LOC_FRESH_MS, 120000);
  assert.deepEqual([...G.LOC_SOURCES], ['gps', 'network', 'last']);
  assert.ok(Object.isFrozen(G.LOC_SOURCES));
  assert.ok(Object.isFrozen(G.LOCATE_REFUSAL_TEXT));
});

test('the tag and prefix differ from every tag and prefix of the recordings, the backup and the peek', () => {
  const src = ['medialogic.js', 'drivemedia.js', 'peeklogic.js']
    .map((f) => readFileSync(new URL('../www/js/' + f, import.meta.url), 'utf8')).join('\n');
  const tags = new Set(src.match(/'kp[A-Za-z]+'/g).map((s) => s.slice(1, -1)));
  for (const t of ['kpMsg', 'kpApp', 'kpKind', 'kpPeek', 'kpPeekFolder']) assert.ok(tags.has(t), 'found ' + t);
  for (const t of tags) assert.notEqual(G.LOC_TAG, t);
  const prefixes = src.match(/'kids-player-[a-z]+-'/g).map((s) => s.slice(1, -1));
  assert.ok(prefixes.includes('kids-player-message-') && prefixes.includes('kids-player-peek-'));
  for (const p of prefixes) {
    assert.notEqual(G.LOC_PREFIX, p);
    assert.ok(!G.LOC_PREFIX.startsWith(p) && !p.startsWith(G.LOC_PREFIX), p);
  }
  assert.ok(!src.includes(G.LOC_EXT), 'the extension is our own');
});

test('pointRecord: valid points, rounding, clamping, defaults, and only its own fields', () => {
  assert.deepEqual(G.pointRecord(pt({ extra: 'x', id: 7 })), { v: 1, lat: 32.0853, lon: 34.7818, acc: 12, at: T0, src: 'gps' });
  const r = G.pointRecord(pt({ lat: 32.12345678, lon: -34.98765432 }));
  assert.equal(r.lat, 32.123457);
  assert.equal(r.lon, -34.987654);
  // boundaries
  assert.equal(G.pointRecord(pt({ lat: 90 })).lat, 90);
  assert.equal(G.pointRecord(pt({ lat: -90 })).lat, -90);
  assert.equal(G.pointRecord(pt({ lat: 90.0000001 })), null);
  assert.equal(G.pointRecord(pt({ lat: -90.0000001 })), null);
  assert.equal(G.pointRecord(pt({ lon: -180 })).lon, -180);
  assert.equal(G.pointRecord(pt({ lon: 180 })).lon, 180);
  assert.equal(G.pointRecord(pt({ lon: 180.0000001 })), null);
  assert.equal(G.pointRecord(pt({ lon: -180.0000001 })), null);
  for (const bad of [NaN, Infinity, '32', null, undefined]) {
    assert.equal(G.pointRecord(pt({ lat: bad })), null, 'lat ' + String(bad));
    assert.equal(G.pointRecord(pt({ lon: bad })), null, 'lon ' + String(bad));
  }
  // time
  assert.equal(G.pointRecord(pt({ at: 0 })), null);
  assert.equal(G.pointRecord(pt({ at: -1 })), null);
  assert.equal(G.pointRecord(pt({ at: 1.5 })), null);
  assert.equal(G.pointRecord(pt({ at: String(T0) })), null);
  assert.equal(G.pointRecord(pt({ at: Infinity })), null);
  assert.equal(G.pointRecord(pt({ at: 1 })).at, 1);
  // accuracy
  assert.equal(G.pointRecord(pt({ acc: 0 })).acc, 0);
  assert.equal(G.pointRecord(pt({ acc: -5 })).acc, 0);
  assert.equal(G.pointRecord(pt({ acc: 1e9 })).acc, 100000);
  assert.equal(G.pointRecord(pt({ acc: NaN })).acc, 100000);
  assert.equal(G.pointRecord(pt({ acc: undefined })).acc, 100000);
  assert.equal(G.pointRecord(pt({ acc: '12' })).acc, 100000);
  // source
  for (const s of G.LOC_SOURCES) assert.equal(G.pointRecord(pt({ src: s })).src, s);
  for (const s of ['wifi', '', null, 1, 'GPS']) assert.equal(G.pointRecord(pt({ src: s })).src, 'gps');
  // -0 never survives
  assert.ok(Object.is(G.pointRecord(pt({ lat: -0, lon: -0.0000001 })).lat, 0));
  assert.ok(Object.is(G.pointRecord(pt({ lon: -0.0000001 })).lon, 0));
  // junk
  for (const j of JUNK) assert.equal(G.pointRecord(j), null);
  assert.equal(G.pointRecord(Object.defineProperty(pt(), 'acc', { get() { throw new Error('x'); } })).acc, 100000);
});

test('pointFileName and pointFileOk: the name shape, both ways', () => {
  const name = G.pointFileName({ at: T0, token: TOKEN });
  assert.equal(name, 'kids-player-loc-' + T0 + '-' + TOKEN + '.kploc');
  assert.equal(G.pointFileOk(name), true);
  assert.equal(G.pointFileName({ at: T0, token: 'abcdef' }), G.LOC_PREFIX + T0 + '-abcdef' + G.LOC_EXT);
  assert.ok(G.pointFileName({ at: T0, token: 'a'.repeat(16) }));
  for (const tok of ['abcde', 'a'.repeat(17), 'ABCDEF', 'abc-def', 'abc def', '', null, 123456, undefined]) {
    assert.equal(G.pointFileName({ at: T0, token: tok }), null, String(tok));
  }
  for (const at of [0, -1, 1.5, NaN, Infinity, String(T0), null]) {
    assert.equal(G.pointFileName({ at, token: TOKEN }), null, String(at));
  }
  for (const j of JUNK) assert.equal(G.pointFileName(j), null);

  for (const bad of [
    'kids-player-loc-' + T0 + '-ABCDEF.kploc', 'kids-player-loc-' + T0 + '-abc.kploc',
    'kids-player-loc-' + T0 + '-' + TOKEN + '.kplocx', 'kids-player-loc-' + T0 + '-' + TOKEN + '.json',
    'kids-player-loc--' + TOKEN + '.kploc', 'kids-player-loc-12a-' + TOKEN + '.kploc',
    'kids-player-loc-0-' + TOKEN + '.kploc', 'x' + name, name + ' ', 'kids-player-peek-' + T0 + '-' + TOKEN + '.kploc',
    'kids-player-message-audio-1.m4a', 'kids-player-db.json', 'kids-player-loc-' + T0 + '-' + TOKEN + '.kploc/x'
  ]) assert.equal(G.pointFileOk(bad), false, bad);
  for (const j of JUNK) assert.equal(G.pointFileOk(j), false);
});

test('judgeLocate: the order, the first failure wins, strict booleans', () => {
  const ok = { native: false, armed: true, foreground: true, permitted: true, covered: false };
  assert.equal(G.judgeLocate(ok), null);
  assert.equal(G.judgeLocate({ armed: true, foreground: true, permitted: true, covered: false }), null, 'native absent is fine');
  // the order: each failure masks every later one
  assert.equal(G.judgeLocate({ native: true, armed: false, foreground: false, permitted: false }), 'native');
  assert.equal(G.judgeLocate({ ...ok, native: true }), 'native');
  assert.equal(G.judgeLocate({ native: false, armed: false, foreground: false, permitted: false }), 'not-armed');
  assert.equal(G.judgeLocate({ ...ok, foreground: false, permitted: false }), 'not-foreground');
  assert.equal(G.judgeLocate({ ...ok, permitted: false, covered: true }), 'no-permission');
  assert.equal(G.judgeLocate({ ...ok, covered: true }), 'covered', 'a covered banner is the LAST refusal');
  assert.equal(G.judgeLocate({ ...ok, covered: undefined }), 'covered', 'an unknown answer is "covered"');
  // a call in progress is answered as covered: it is refused as covered, after every earlier refusal
  const inCall = { ...ok, covered: true };
  assert.equal(G.judgeLocate(inCall), 'covered');
  assert.equal(G.judgeLocate({ ...inCall, foreground: false }), 'not-foreground');
  assert.match(G.LOCATE_REFUSAL_TEXT.covered, /שיחה/, 'the sentence names a call as a cause');
  // strict: truthy is not true
  for (const v of [1, 'true', {}, [], 'yes']) {
    assert.equal(G.judgeLocate({ ...ok, armed: v }), 'not-armed');
    assert.equal(G.judgeLocate({ ...ok, foreground: v }), 'not-foreground');
    assert.equal(G.judgeLocate({ ...ok, permitted: v }), 'no-permission');
    assert.equal(G.judgeLocate({ ...ok, native: v }), null, 'only native === true refuses');
    assert.equal(G.judgeLocate({ ...ok, covered: v }), 'covered', 'only covered === false passes');
  }
  for (const j of JUNK) assert.notEqual(G.judgeLocate(j), null, 'junk never allows a read');
  assert.equal(G.judgeLocate(getterBomb), 'not-armed');
});

test('the refusal sentences', () => {
  const want = {
    'native': 'במכשיר הזה אין מיקום',
    'not-armed': 'איתור המיקום כבוי במכשיר שהתבקש',
    'not-foreground': 'המכשיר לא פתוח כרגע',
    'no-permission': 'אין הרשאת מיקום במכשיר שהתבקש',
    'covered': 'משהו מכסה את האפליקציה במכשיר (שיחה, סרטון במסך מלא או אתר פתוח) — נסו שוב כשייסגר',
    'busy': 'המכשיר כבר קורא את המיקום — נסו שוב בעוד רגע',
    'queued': 'המיקום נקרא, והשמירה בדרייב עדיין נמשכת — הוא יופיע בהיסטוריה כשתסתיים',
    'timeout': 'לא התקבל מיקום בזמן — ייתכן שהמכשיר בתוך מבנה; נסו שוב',
    'disabled': 'שירותי המיקום כבויים במכשיר — צריך להדליק אותם בהגדרות המכשיר',
    'error': 'לא הצלחנו לקרוא את המיקום'
  };
  assert.deepEqual({ ...G.LOCATE_REFUSAL_TEXT }, want);
  for (const [k, v] of Object.entries(want)) assert.equal(G.locateRefusalText(k), v);
  for (const j of [...JUNK, 'toString', '__proto__', 'constructor', 'ok']) {
    assert.equal(G.locateRefusalText(j), 'לא הצלחנו לקרוא את המיקום');
  }
  // every code the judge can give has a sentence
  for (const c of ['native', 'not-armed', 'not-foreground', 'no-permission', 'covered']) assert.ok(Object.hasOwn(G.LOCATE_REFUSAL_TEXT, c));
});

test('useLastFix: fresh only, and a future-stamped fix is never reused', () => {
  assert.equal(G.useLastFix({ lastAt: T0, now: T0 + 1 }), true);
  assert.equal(G.useLastFix({ lastAt: T0, now: T0 + 119999 }), true);
  assert.equal(G.useLastFix({ lastAt: T0, now: T0 + 120000 }), false, 'exactly LOC_FRESH_MS is stale');
  assert.equal(G.useLastFix({ lastAt: T0, now: T0 }), false, 'age 0 is not > 0');
  assert.equal(G.useLastFix({ lastAt: T0 + 4999, now: T0 }), false, 'a future fix is never reused');
  assert.equal(G.useLastFix({ lastAt: T0 + 5000, now: T0 }), false);
  assert.equal(G.useLastFix({ lastAt: T0 + 60000, now: T0 }), false);
  for (const bad of [NaN, Infinity, String(T0), null, undefined]) {
    assert.equal(G.useLastFix({ lastAt: bad, now: T0 }), false);
    assert.equal(G.useLastFix({ lastAt: T0, now: bad }), false);
  }
  for (const j of JUNK) assert.equal(G.useLastFix(j), false);
});

test('locateRetentionPlan: deletes only old point files, never protected ids, fails toward keeping', () => {
  const now = T0 + 100 * DAY;
  const f = (id, ageMs, name) => ({ id, name: name ?? G.pointFileName({ at: T0, token: 'tok' + id.padStart(4, '0') }), createdAt: now - ageMs });
  const files = [
    f('a', 31 * DAY),
    f('b', 29 * DAY),
    f('c', 40 * DAY),
    f('backup', 90 * DAY),
    f('notours', 90 * DAY, 'kids-player-db.json'),
    f('clip', 90 * DAY, 'kids-player-peek-20261201-101010.kpclip'),
    { id: 'nostamp', name: G.pointFileName({ at: T0, token: 'nostamp1' }), createdAt: null },
    { id: 'strstamp', name: G.pointFileName({ at: T0, token: 'strstamp' }), createdAt: String(now - 90 * DAY) },
    { id: '', name: G.pointFileName({ at: T0, token: 'emptyid1' }), createdAt: now - 90 * DAY },
    { id: 5, name: G.pointFileName({ at: T0, token: 'numberid' }), createdAt: now - 90 * DAY },
    null, 'x', getterBomb
  ];
  const plan = G.locateRetentionPlan({ files, now, protectedIds: ['backup'] });
  assert.deepEqual(plan, { delete: ['c', 'a'] }, 'oldest first, nothing else');
  // protected ids never appear, whatever their name and age
  assert.ok(!G.locateRetentionPlan({ files, now, protectedIds: ['backup', 'a'] }).delete.includes('a'));
  assert.ok(G.locateRetentionPlan({ files, now }).delete.includes('backup'), 'default protectedIds = []');
  // exactly keepMs old is KEPT; a millisecond older is deleted
  const edge = [f('exact', 30 * DAY), f('older', 30 * DAY + 1)];
  assert.deepEqual(G.locateRetentionPlan({ files: edge, now }).delete, ['older']);
  assert.deepEqual(G.locateRetentionPlan({ files: [f('x', 2 * DAY)], now, keepMs: DAY }).delete, ['x']);
  // max
  const many = Array.from({ length: 40 }, (_, i) => f('id' + i, 31 * DAY + i));
  assert.equal(G.locateRetentionPlan({ files: many, now }).delete.length, G.LOC_SWEEP_MAX);
  assert.equal(G.locateRetentionPlan({ files: many, now, max: 3 }).delete.length, 3);
  assert.deepEqual(G.locateRetentionPlan({ files: many, now, max: 2 }).delete, ['id39', 'id38']);
  assert.equal(G.locateRetentionPlan({ files: many, now, max: NaN }).delete.length, G.LOC_SWEEP_MAX);
  // fail toward keeping
  assert.deepEqual(G.locateRetentionPlan({ files, now: NaN }), { delete: [] });
  assert.deepEqual(G.locateRetentionPlan({ files, now, keepMs: NaN }), { delete: [] });
  assert.deepEqual(G.locateRetentionPlan({ files, now, protectedIds: 'backup' }), { delete: [] });
  assert.deepEqual(G.locateRetentionPlan({ files, now, protectedIds: null }), { delete: [] });
  assert.deepEqual(G.locateRetentionPlan({ files: 'x', now }), { delete: [] });
  for (const j of JUNK) assert.deepEqual(G.locateRetentionPlan(j), { delete: [] });
  assert.deepEqual(G.locateRetentionPlan({ files: [throwing, getterBomb], now }), { delete: [] });
});

test('historyRows: valid only, newest first, deduplicated, limited, local text', () => {
  const at1 = Date.UTC(2026, 11, 25, 22, 30);
  const rows = G.historyRows([
    pt({ at: at1 - 60000 }),
    pt({ at: at1 }),
    pt({ at: at1, lat: 32.08530000001 }), // the same point after rounding
    pt({ at: at1, lat: 31 }),             // same time, another place: kept
    pt({ lat: 91, at: at1 + 1 }),         // invalid: skipped
    null, 'x', getterBomb
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.at), [at1, at1, at1 - 60000]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['acc', 'at', 'dev', 'lat', 'lon', 'mapUrl', 'src', 'text']);
  assert.equal(rows[0].dev, '', 'a point without a name (an older one) reads as no name');
  assert.equal(rows[0].text, '25.12.2026 22:30');
  assert.equal(rows[0].mapUrl, 'https://www.google.com/maps?q=32.085300,34.781800');
  // the offset shifts the text across midnight and the year
  assert.equal(G.historyRows([pt({ at: at1 })], { utcOffsetMin: 120 })[0].text, '26.12.2026 00:30');
  assert.equal(G.historyRows([pt({ at: Date.UTC(2026, 11, 31, 23, 5) })], { utcOffsetMin: 60 })[0].text, '01.01.2027 00:05');
  assert.equal(G.historyRows([pt({ at: Date.UTC(2026, 0, 1, 1, 0) })], { utcOffsetMin: -180 })[0].text, '31.12.2025 22:00');
  for (const off of [NaN, Infinity, '120', null]) {
    assert.equal(G.historyRows([pt({ at: at1 })], { utcOffsetMin: off })[0].text, '25.12.2026 22:30');
  }
  // limit clamping
  const many = Array.from({ length: 600 }, (_, i) => pt({ at: T0 + i * 1000 }));
  assert.equal(G.historyRows(many).length, 200);
  assert.equal(G.historyRows(many, { limit: 5 }).length, 5);
  assert.equal(G.historyRows(many, { limit: 0 }).length, 1);
  assert.equal(G.historyRows(many, { limit: -3 }).length, 1);
  assert.equal(G.historyRows(many, { limit: 10000 }).length, 500);
  assert.equal(G.historyRows(many, { limit: NaN }).length, 200);
  assert.equal(G.historyRows(many, { limit: 2.9 }).length, 2);
  assert.equal(G.historyRows(many, { limit: 1 })[0].at, T0 + 599000, 'the newest survives the limit');
  // junk
  for (const j of JUNK) {
    assert.deepEqual(G.historyRows(j), []);
    assert.doesNotThrow(() => G.historyRows([pt()], j));
  }
  assert.equal(G.historyRows([pt()], throwing).length, 1);
});

test('mapUrl: https only, valid coordinates only', () => {
  assert.equal(G.mapUrl(32.0853, 34.7818), 'https://www.google.com/maps?q=32.085300,34.781800');
  assert.equal(G.mapUrl(-90, -180), 'https://www.google.com/maps?q=-90.000000,-180.000000');
  assert.ok(G.mapUrl(1, 2).startsWith('https://'));
  for (const [a, b] of [[91, 0], [0, 181], [NaN, 0], [0, Infinity], ['32', '34'], [null, null], [undefined, 0]]) {
    assert.equal(G.mapUrl(a, b), '');
  }
  for (const j of JUNK.filter((x) => typeof x !== 'number' || !Number.isFinite(x))) assert.equal(G.mapUrl(j, j), '');
});

test('the banner and the accuracy line', () => {
  assert.equal(G.locationBannerText('read'), 'המכשיר קורא את המיקום עכשיו — ההורים ביקשו');
  assert.equal(G.locationBannerText('done'), 'המיקום נשמר בדרייב המשפחתי');
  for (const j of [...JUNK, 'READ', 'error']) assert.equal(G.locationBannerText(j), '');

  assert.equal(G.formatAccuracy(0), 'דיוק ±0 מטר');
  assert.equal(G.formatAccuracy(12.4), 'דיוק ±12 מטר');
  assert.equal(G.formatAccuracy(12.5), 'דיוק ±13 מטר');
  assert.equal(G.formatAccuracy(99999), 'דיוק ±99999 מטר');
  assert.equal(G.formatAccuracy(100000), 'דיוק לא ידוע', 'the unknown value');
  assert.equal(G.formatAccuracy(-1), 'דיוק לא ידוע');
  for (const j of JUNK.filter((x) => typeof x !== 'number' || !Number.isFinite(x))) assert.equal(G.formatAccuracy(j), 'דיוק לא ידוע');
  // a junk accuracy in a point is unknown end to end
  assert.equal(G.formatAccuracy(G.pointRecord(pt({ acc: NaN })).acc), 'דיוק לא ידוע');
});

test('the module imports nothing and names no capture API', () => {
  const src = readFileSync(new URL('../www/js/locationlogic.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /^\s*import\b/m);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  assert.doesNotMatch(src, /getUserMedia|mediaDevices|MediaRecorder|getDisplayMedia|ImageCapture|RTCPeerConnection|geolocation|watchPosition|getCurrentPosition/);
});

test('the device name: pointRecord carries dev (clipped to 40, control characters out), an older point without it still opens, historyRows hands it on', () => {
  assert.equal(G.LOC_DEV_MAX, 40);
  assert.deepEqual(G.pointRecord(pt({ dev: '  הטאבלט\nשל נועם ' })), { v: 1, lat: 32.0853, lon: 34.7818, acc: 12, at: T0, src: 'gps', dev: 'הטאבלט של נועם' });
  assert.equal(G.pointRecord(pt({ dev: 'א'.repeat(55) })).dev, 'א'.repeat(40));
  for (const junk of [undefined, null, 7, {}, '', '   ', '\u0000']) {
    assert.equal(Object.hasOwn(G.pointRecord(pt({ dev: junk })), 'dev'), false, JSON.stringify(junk));
  }
  // an older point (no dev) still decodes and lists
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, lat: 32.0853, lon: 34.7818, acc: 12, at: T0, src: 'gps' }));
  assert.deepEqual(G.decodePoint(bytes), { v: 1, lat: 32.0853, lon: 34.7818, acc: 12, at: T0, src: 'gps' });
  assert.equal(G.decodePoint(G.encodePoint(pt({ dev: 'X' }))).dev, 'X', 'the name survives the round trip');
  const rows = G.historyRows([pt({ at: T0, dev: 'טאבלט' }), pt({ at: T0 - 1000 })]);
  assert.deepEqual(rows.map((r) => r.dev), ['טאבלט', '']);
});

test('the locate budget: read + upload wait stay inside the engine\'s 10 s handler timeout', () => {
  assert.equal(G.LOC_NATIVE_TIMEOUT_MS, 6000);
  assert.ok(G.LOC_READ_WAIT_MS > G.LOC_NATIVE_TIMEOUT_MS, 'the JS bound covers a bridge that never answers, after the native one');
  assert.ok(G.LOC_READ_WAIT_MS + G.LOC_UPLOAD_WAIT_MS <= 9000, 'at least a second left for the judge, the seal and the answer');
});
