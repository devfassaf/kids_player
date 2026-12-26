// locationsession.js — the location read's three flows, driven against fakes for every dep.
// What is pinned: the judge before any read (and in its order); one sealed upload per read,
// named by pointFileName and tagged LOC_TAG; no upload and no 'done' on a refusal or failure;
// no two reads at once; a history built only from LOC_TAG point files that open, newest first,
// and a failed list reported as an error; a sweep that never names the backup, removes nothing
// when the backup's id cannot be read, keeps what it cannot age, and is bounded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLocationPoint, listLocationHistory, sweepLocationPoints, HISTORY_MAX } from '../www/js/locationsession.js';
import { LOC_TAG, LOC_PREFIX, LOC_KEEP_MS, LOC_SWEEP_MAX, pointFileName, LOCATE_REFUSAL_TEXT } from '../www/js/locationlogic.js';

const T0 = Date.UTC(2026, 11, 25, 9, 0, 0);
const FIX = { lat: 32.0853, lon: 34.7818, acc: 12, at: T0 - 5000, src: 'gps' };
const BACKUP = '1BackupBackupBackupBackupBackup00';
const te = new TextEncoder();
const td = new TextDecoder();

/** A reversible fake seal that binds the name, so openSealed(other name) fails like AES-GCM's AAD. */
const fakeSeal = (name, bytes) => te.encode('SEAL|' + name + '|' + td.decode(bytes));
const fakeOpen = (name, bytes) => {
  const s = td.decode(bytes);
  const head = 'SEAL|' + name + '|';
  return s.startsWith(head) ? JSON.parse(s.slice(head.length)) : null;
};

function tabletDeps(over = {}) {
  const log = { banners: [], uploads: [], reads: 0, permitted: 0 };
  const deps = {
    native: () => false,
    armed: () => true,
    foreground: () => true,
    permitted: () => { log.permitted += 1; return true; },
    covered: () => false,
    deviceName: () => 'הטאבלט של נועם',
    readFix: async () => { log.reads += 1; return { ...FIX }; },
    rand: () => 'abc123xy',
    seal: async (name, bytes) => fakeSeal(name, bytes),
    uploadSealed: async (x) => { log.uploads.push(x); return { ok: true, id: '1Up', at: T0 }; },
    banner: (k) => { log.banners.push(k); },
    ...over
  };
  return { deps, log };
}

test('the judge runs before any read, in its order: native, not-armed, not-foreground, no-permission, covered', async () => {
  const cases = [
    [{ native: () => true, armed: () => false, foreground: () => false, permitted: () => false }, 'native'],
    [{ armed: () => false, foreground: () => false, permitted: () => false }, 'not-armed'],
    [{ armed: () => 'yes', foreground: () => false }, 'not-armed'],
    [{ foreground: () => false, permitted: () => false }, 'not-foreground'],
    [{ permitted: () => false }, 'no-permission'],
    [{ permitted: () => { throw new Error('bridge'); } }, 'no-permission'],
    [{ armed: () => { throw new Error('x'); } }, 'not-armed'],
    [{ permitted: () => false, covered: () => true }, 'no-permission'],
    [{ covered: () => true }, 'covered'],
    // only an answer of exactly false lets the read happen: unknown is "covered"
    [{ covered: () => 'no' }, 'covered'],
    [{ covered: () => { throw new Error('dom'); } }, 'covered'],
    [{ covered: undefined }, 'covered']
  ];
  for (const [over, code] of cases) {
    const { deps, log } = tabletDeps(over);
    assert.deepEqual(await readLocationPoint(deps), { ok: false, code }, code);
    assert.equal(log.reads, 0, 'no fix is read on a refusal: ' + code);
    assert.equal(log.uploads.length, 0, 'nothing uploaded: ' + code);
    assert.deepEqual(log.banners, [], 'no banner on a refusal: ' + code);
  }
});

test('a read uploads exactly ONE sealed file named by pointFileName and tagged LOC_TAG, with the banner read then done', async () => {
  const { deps, log } = tabletDeps();
  const r = await readLocationPoint(deps);
  assert.deepEqual(r, { ok: true, at: FIX.at });
  assert.equal(log.reads, 1);
  assert.equal(log.uploads.length, 1);
  const up = log.uploads[0];
  const name = pointFileName({ at: FIX.at, token: 'abc123xy' });
  assert.equal(up.name, name);
  assert.equal(up.tag, LOC_TAG);
  assert.equal(up.prefix, LOC_PREFIX);
  assert.ok(up.bytes instanceof Uint8Array);
  assert.deepEqual(fakeOpen(name, up.bytes), { v: 1, lat: FIX.lat, lon: FIX.lon, acc: 12, at: FIX.at, src: 'gps', dev: 'הטאבלט של נועם' }, 'the sealed bytes are the point record (with the device\'s name), sealed under its name');
  assert.equal(td.decode(up.bytes).startsWith('SEAL|'), true, 'what goes up is what seal() returned, never the plaintext');
  assert.deepEqual(log.banners, ['read', 'done']);
});

test('a refused or failed read uploads NOTHING and shows no done', async () => {
  const fails = [
    [{ readFix: async () => { throw Object.assign(new Error('t'), { code: 'timeout' }); } }, 'timeout'],
    [{ readFix: async () => { throw { code: 'disabled' }; } }, 'disabled'],
    [{ readFix: async () => { throw { code: 'no-permission' }; } }, 'no-permission'],
    [{ readFix: async () => { throw { code: 'busy' }; } }, 'error'],
    [{ readFix: async () => { throw null; } }, 'error'],
    [{ readFix: async () => ({ lat: 'x', lon: 1, at: T0 }) }, 'error'],
    [{ rand: () => 'BAD TOKEN' }, 'error'],
    [{ rand: () => { throw new Error('rng'); } }, 'error'],
    [{ seal: async () => null }, 'error'],
    [{ seal: async () => new Uint8Array(0) }, 'error'],
    [{ seal: async () => { throw new Error('nocrypto'); } }, 'error'],
    [{ uploadSealed: async () => ({ ok: false, error: 'network' }) }, 'error'],
    [{ uploadSealed: async () => { throw new Error('x'); } }, 'error'],
    [{ uploadSealed: async () => 'ok' }, 'error']
  ];
  for (const [over, code] of fails) {
    const { deps, log } = tabletDeps(over);
    const r = await readLocationPoint(deps);
    assert.deepEqual(r, { ok: false, code }, JSON.stringify(Object.keys(over)) + ' ' + code);
    assert.ok(Object.prototype.hasOwnProperty.call(LOCATE_REFUSAL_TEXT, r.code), 'every code has the parent\'s sentence');
    // (an overridden uploadSealed is the fake that failed; every other failure must not reach it)
    if (!over.uploadSealed) assert.equal(log.uploads.length, 0, 'nothing uploaded');
    assert.equal(log.banners.includes('done'), false, 'no done on a failure');
    assert.deepEqual(log.banners, ['read', 'off'], 'the read banner is taken down');
  }
});

test('an overlapping second read is refused as busy, and the first one still completes; the guard is released after', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { deps, log } = tabletDeps({ readFix: async () => { log.reads += 1; await gate; return { ...FIX }; } });
  const first = readLocationPoint(deps);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await readLocationPoint(deps), { ok: false, code: 'busy' }, 'a second press reads "busy", never the generic error');
  release();
  assert.deepEqual(await first, { ok: true, at: FIX.at });
  assert.equal(log.reads, 1, 'never two reads in flight');
  assert.equal(log.uploads.length, 1);
  const again = tabletDeps();
  assert.equal((await readLocationPoint(again.deps)).ok, true, 'the guard was released');
  const thrown = tabletDeps({ banner: () => { throw new Error('dom'); } });
  assert.equal((await readLocationPoint(thrown.deps)).ok, true, 'a throwing banner neither fails the read nor sticks the guard');
  assert.equal((await readLocationPoint(tabletDeps().deps)).ok, true);
});

test('junk deps never throw', async () => {
  for (const d of [undefined, null, 7, 'x', [], {}]) {
    assert.deepEqual(await readLocationPoint(d), { ok: false, code: 'not-armed' });
    assert.deepEqual(await listLocationHistory(d), { ok: false, code: 'list', rows: [] });
    assert.deepEqual(await sweepLocationPoints(d), { ok: false, code: 'protected', removed: 0 });
  }
});

/* ---------------- the phone's history ---------------- */

const pointFile = (at, token, id, createdAt = at + 1000) => ({ id, name: pointFileName({ at, token }), createdAt });

function phoneDeps(files, over = {}) {
  const store = new Map();
  const log = { downloads: [], listArgs: [] };
  for (const f of files) {
    const at = Number(/-(\d+)-/.exec(f.name)?.[1]);
    store.set(f.id, fakeSeal(f.name, te.encode(JSON.stringify({ v: 1, lat: 31.5, lon: 34.5, acc: 20, at, src: 'network' }))));
  }
  const deps = {
    listSealed: async (q) => { log.listArgs.push(q); return files; },
    downloadSealed: async (id) => { log.downloads.push(id); return store.get(id); },
    openSealed: async (name, bytes) => fakeOpen(name, bytes),
    utcOffsetMin: () => 120,
    ...over
  };
  return { deps, log, store };
}

test('the history lists only LOC_TAG point files, newest first, and skips a file that fails to open', async () => {
  const a = pointFile(T0 - 3 * 3600000, 'aaaaaa', '1A');
  const b = pointFile(T0 - 1 * 3600000, 'bbbbbb', '1B');
  const c = pointFile(T0 - 2 * 3600000, 'cccccc', '1C');
  const stranger = { id: '1S', name: 'kids-player-peek-x.kpclip', createdAt: T0 };
  const { deps, log, store } = phoneDeps([a, b, c, stranger]);
  store.set('1C', fakeSeal('some-other-name', te.encode('{}'))); // sealed under another name: does not open
  const r = await listLocationHistory(deps);
  assert.equal(r.ok, true);
  assert.deepEqual(log.listArgs, [{ tag: LOC_TAG, prefix: LOC_PREFIX }], 'listed by the location tag only');
  assert.deepEqual(r.rows.map((x) => x.at), [b.createdAt - 1000, a.createdAt - 1000], 'newest first, the unopenable one skipped');
  assert.equal(r.skipped, 1);
  assert.equal(log.downloads.includes('1S'), false, 'a file that is not a point name is never downloaded');
  assert.equal(r.rows[0].text, '25.12.2026 10:00', 'the phone\'s offset is applied (UTC 08:00 + 120 min)');
});

test('a download that fails, a point whose time differs from its name, and junk bytes are skipped, never shown', async () => {
  const a = pointFile(T0 - 1000, 'aaaaaa', '1A');
  const b = pointFile(T0 - 2000, 'bbbbbb', '1B');
  const c = pointFile(T0 - 3000, 'cccccc', '1C');
  const d = pointFile(T0 - 4000, 'dddddd', '1D');
  const { deps, store } = phoneDeps([a, b, c, d], {
    downloadSealed: async (id) => { if (id === '1A') throw new Error('net'); if (id === '1B') return 'junk'; return store.get(id); }
  });
  store.set('1C', fakeSeal(c.name, te.encode(JSON.stringify({ v: 1, lat: 1, lon: 1, acc: 1, at: T0 - 999999, src: 'gps' }))));
  const r = await listLocationHistory(deps);
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => x.at), [T0 - 4000]);
  assert.equal(r.skipped, 3);
});

test('a failed list is an ERROR, never an empty history', async () => {
  for (const listSealed of [async () => { throw new Error('401'); }, async () => null, async () => ({ files: [] })]) {
    const { deps } = phoneDeps([], { listSealed });
    assert.deepEqual(await listLocationHistory(deps), { ok: false, code: 'list', rows: [] });
  }
  const empty = phoneDeps([]);
  assert.deepEqual(await listLocationHistory(empty.deps), { ok: true, rows: [], skipped: 0 }, 'a list that was READ and is empty is the honest "no points"');
});

test('the history downloads at most the newest 60', async () => {
  const files = [];
  for (let i = 0; i < 75; i++) files.push(pointFile(T0 - i * 60000, 'tok' + String(i).padStart(3, '0'), '1F' + i));
  const { deps, log } = phoneDeps(files.slice().reverse());
  const r = await listLocationHistory(deps);
  assert.equal(HISTORY_MAX, 60);
  assert.equal(log.downloads.length, 60);
  assert.equal(r.rows.length, 60);
  assert.equal(r.rows[0].at, T0, 'the newest is kept');
  assert.equal(log.downloads.includes('1F74'), false, 'the oldest beyond 60 is not fetched');
});

/* ---------------- the launch sweep ---------------- */

function sweepDeps(files, over = {}) {
  const log = { deleted: [], listArgs: [] };
  const deps = {
    protectedIds: async () => [BACKUP],
    listSealed: async (q) => { log.listArgs.push(q); return files; },
    deleteSealed: async (id) => { log.deleted.push(id); return { ok: true }; },
    now: () => T0,
    ...over
  };
  return { deps, log };
}
const old = (id, token, ageMs = LOC_KEEP_MS + 60000) => ({ id, name: pointFileName({ at: T0 - ageMs - 5000, token }), createdAt: T0 - ageMs });

test('the sweep never names the protected id, lists by LOC_TAG only, and deletes old points', async () => {
  const files = [old('1Old1', 'aaaaaa'), old(BACKUP, 'bbbbbb'), old('1Old2', 'cccccc', LOC_KEEP_MS + 120000)];
  const { deps, log } = sweepDeps(files);
  const r = await sweepLocationPoints(deps);
  assert.deepEqual(r, { ok: true, removed: 2 });
  assert.deepEqual(log.listArgs, [{ tag: LOC_TAG, prefix: LOC_PREFIX, oldestFirst: true }], 'oldest first: the due points are reached');
  assert.deepEqual(log.deleted, ['1Old2', '1Old1'], 'oldest first');
  assert.equal(log.deleted.includes(BACKUP), false, 'the backup is never named, whatever its name says');
});

test('a throwing (or junk) protectedIds removes NOTHING — and the list is not even read', async () => {
  for (const protectedIds of [async () => { throw new Error('unreadable'); }, async () => null, async () => 'x', async () => [BACKUP, 7]]) {
    const { deps, log } = sweepDeps([old('1Old1', 'aaaaaa')], { protectedIds });
    const r = await sweepLocationPoints(deps);
    assert.equal(r.ok, false);
    assert.equal(r.removed, 0);
    assert.deepEqual(log.deleted, []);
  }
});

test('a failed list or an unreadable clock removes nothing', async () => {
  for (const over of [{ listSealed: async () => { throw new Error('x'); } }, { listSealed: async () => null }, { now: () => NaN }, { now: () => { throw new Error('c'); } }]) {
    const { deps, log } = sweepDeps([old('1Old1', 'aaaaaa')], over);
    const r = await sweepLocationPoints(deps);
    assert.equal(r.ok, false);
    assert.deepEqual(log.deleted, []);
  }
});

test('a file with no createdAt is kept; a file exactly LOC_KEEP_MS old is kept; one a millisecond older goes', async () => {
  const noStamp = { id: '1NoStamp', name: pointFileName({ at: T0 - LOC_KEEP_MS * 3, token: 'aaaaaa' }), createdAt: null };
  const noField = { id: '1NoField', name: pointFileName({ at: T0 - LOC_KEEP_MS * 3, token: 'bbbbbb' }) };
  const exact = { id: '1Exact', name: pointFileName({ at: T0 - LOC_KEEP_MS - 10, token: 'cccccc' }), createdAt: T0 - LOC_KEEP_MS };
  const older = { id: '1Older', name: pointFileName({ at: T0 - LOC_KEEP_MS - 10, token: 'dddddd' }), createdAt: T0 - LOC_KEEP_MS - 1 };
  const { deps, log } = sweepDeps([noStamp, noField, exact, older]);
  assert.deepEqual(await sweepLocationPoints(deps), { ok: true, removed: 1 });
  assert.deepEqual(log.deleted, ['1Older']);
});

test('the sweep deletes at most LOC_SWEEP_MAX, and a thrown delete stops it', async () => {
  const files = [];
  for (let i = 0; i < LOC_SWEEP_MAX + 10; i++) files.push(old('1Many' + i, 'tok' + String(i).padStart(3, '0'), LOC_KEEP_MS + 1000 * (i + 1)));
  const { deps, log } = sweepDeps(files);
  const r = await sweepLocationPoints(deps);
  assert.equal(log.deleted.length, LOC_SWEEP_MAX);
  assert.equal(r.removed, LOC_SWEEP_MAX);

  let n = 0;
  const stop = sweepDeps(files, { deleteSealed: async () => { n += 1; if (n === 3) throw new Error('offline'); return { ok: true }; } });
  assert.deepEqual(await sweepLocationPoints(stop.deps), { ok: true, removed: 2 });
  assert.equal(n, 3, 'nothing is tried after a delete threw');
  const refused = sweepDeps(files.slice(0, 3), { deleteSealed: async () => ({ ok: false, error: 'refused' }) });
  assert.deepEqual(await sweepLocationPoints(refused.deps), { ok: true, removed: 0 }, 'a refused delete is not counted');
});

/* ---------------- the review's fixes (v1.3.0): budget, queued save, server clock, device name ---------------- */

test('a fix that does not come within the read wait is a timeout: nothing uploaded, the banner taken down', { timeout: 5000 }, async () => {
  const { deps, log } = tabletDeps({ readWaitMs: () => 20, readFix: () => new Promise(() => {}) });
  assert.deepEqual(await readLocationPoint(deps), { ok: false, code: 'timeout' });
  assert.equal(log.uploads.length, 0);
  assert.deepEqual(log.banners, ['read', 'off']);
  assert.equal((await readLocationPoint(tabletDeps().deps)).ok, true, 'the guard was released');
});

test('a wait asked for may only be SHORTER than the default', async () => {
  // a dep that asks for a longer wait is ignored: the slow fix is still bounded (by the short one here)
  const { deps } = tabletDeps({ readWaitMs: () => 999999, uploadWaitMs: () => 20, readFix: async () => ({ ...FIX }) });
  assert.deepEqual(await readLocationPoint(deps), { ok: true, at: FIX.at });
});

test('a save slower than the upload wait answers queued, finishes after the answer, logs its outcome, and holds a second press as busy', { timeout: 5000 }, async () => {
  let finish;
  const slow = new Promise((r) => { finish = r; });
  const logged = [];
  const { deps, log } = tabletDeps({
    uploadWaitMs: () => 20,
    uploadSealed: async (x) => { log.uploads.push(x); return slow; },
    log: (e) => { logged.push(e); }
  });
  assert.deepEqual(await readLocationPoint(deps), { ok: false, code: 'queued' }, 'the answer does not wait for Drive');
  assert.deepEqual(log.banners, ['read'], 'the banner stays up while the save runs');
  assert.deepEqual(await readLocationPoint(tabletDeps().deps), { ok: false, code: 'busy' }, 'a press during the save is busy');
  finish({ ok: true, id: '1Up' });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(log.banners, ['read', 'done']);
  assert.deepEqual(logged, [{ ok: true, at: FIX.at }], 'the outcome is written to the tablet\'s own log');
  assert.equal((await readLocationPoint(tabletDeps().deps)).ok, true, 'the guard is released once the save ended');

  // a late save that FAILS: the banner leaves, the log says so
  let fail;
  const slowFail = new Promise((r) => { fail = r; });
  const bad = [];
  const t2 = tabletDeps({ uploadWaitMs: () => 20, uploadSealed: async () => slowFail, log: (e) => { bad.push(e); } });
  assert.deepEqual(await readLocationPoint(t2.deps), { ok: false, code: 'queued' });
  fail({ ok: false, error: 'network' });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(t2.log.banners, ['read', 'off']);
  assert.deepEqual(bad, [{ ok: false, at: FIX.at }]);
});

test('the point carries the device\'s name, clipped; a missing or junk name leaves it out', async () => {
  for (const [deviceName, want] of [[() => 'x'.repeat(60), 'x'.repeat(40)], [() => 7, undefined], [() => { throw new Error('no engine'); }, undefined], [undefined, undefined]]) {
    const { deps, log } = tabletDeps({ deviceName });
    assert.equal((await readLocationPoint(deps)).ok, true);
    const rec = fakeOpen(log.uploads[0].name, log.uploads[0].bytes);
    assert.equal(rec.dev, want);
  }
});

test('an unmeasured server clock (now null) deletes nothing and lists nothing', async () => {
  for (const now of [() => null, () => undefined, undefined]) {
    const { deps, log } = sweepDeps([old('1Old1', 'aaaaaa')], { now });
    assert.deepEqual(await sweepLocationPoints(deps), { ok: false, code: 'clock', removed: 0 });
    assert.deepEqual(log.deleted, []);
    assert.deepEqual(log.listArgs, [], 'nothing is even listed before the clock is known');
  }
});

test('more than 100 old points: the sweep reaches the oldest and never names the backup', async () => {
  const files = [old(BACKUP, 'zzzzzz', LOC_KEEP_MS * 5)];
  for (let i = 0; i < 150; i++) files.push(old('1Pt' + String(i).padStart(3, '0'), 'tok' + String(i).padStart(3, '0'), LOC_KEEP_MS + 1000 * (i + 1)));
  const { deps, log } = sweepDeps(files);
  const r = await sweepLocationPoints(deps);
  assert.equal(r.removed, LOC_SWEEP_MAX);
  assert.equal(log.deleted.includes(BACKUP), false);
  assert.deepEqual(log.deleted.slice(0, 3), ['1Pt149', '1Pt148', '1Pt147'], 'oldest first');
});
