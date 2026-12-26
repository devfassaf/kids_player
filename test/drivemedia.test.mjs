// drivemedia.js — Drive I/O for "a recorded message from the parent" (v1.2.0), driven
// against an in-memory Drive. No socket is opened: the module's `fetch` is injected, and
// the fake answers the five calls the module makes with the shapes Google documents.
//
// What is pinned here is what goes on the wire and what never does:
//   - a recording is uploaded tagged as a recording and NOTHING else (never as the backup);
//   - the bytes travel only to Drive's own endpoints, under a token nobody was asked for;
//   - a file is fetched only after Drive itself said it is a recording, and only whole;
//   - the sweep deletes old recordings — and never the backup, never a young file, and
//     nothing at all when it could not learn which file the backup is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeDriveMedia, readSealedKinds, INFO_TIMEOUT_MS, CALL_TIMEOUT_MS } from '../www/js/drivemedia.js';
import {
  MEDIA_MAX_BYTES, MEDIA_ONE_REQUEST_MAX, MEDIA_KEEP_MS, MEDIA_SWEEP_MAX, MEDIA_ANSWER_WAIT_MS, MEDIA_TRANSFER_BASE_MS,
  MEDIA_NAME_PREFIX, MEDIA_TAG_KEY, MEDIA_TAG_VALUE, sweepQuery, mediaTransferTimeoutMs
} from '../www/js/medialogic.js';

const T0 = Date.UTC(2026, 11, 23, 10, 15, 30);
const iso = (ms) => new Date(ms).toISOString();
const BACKUP = '1BackupBackupBackupBackupBackup00';
const BOUNDARY = 'kp' + 'ab12'.repeat(8);
const tick = () => new Promise((r) => setImmediate(r));
/** What `p` settled to, or PENDING if it has not by the next turn — a broken rule then
 *  FAILS its test instead of hanging the whole run on a promise nobody resolves. */
const PENDING = Symbol('pending');
const soon = (p) => Promise.race([p, tick().then(() => PENDING)]);

function bytesOf(n, seed = 7) {
  const b = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x & 0xff; }
  return b;
}
const sameBytes = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const clip = (n = 4096, name = 'VID_20261223_101530.mp4', type = 'video/mp4') => new File([bytesOf(n)], name, { type });

/** An in-memory Drive: just enough of files.create / get / list / delete to be honest. */
function fakeDrive() {
  const store = new Map();
  const sessions = new Map();
  const calls = [];
  let seq = 0;
  const d = {
    store, calls, token: 'tok-1', clock: T0, sessionHeader: 'ok', stamp: true, intercept: null, listExtra: [],
    put(rec) {
      const r = { trashed: false, createdTime: iso(d.clock), bytes: bytesOf(64), mimeType: 'video/mp4', ...rec };
      store.set(r.id, r);
      return r;
    }
  };
  const json = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json; charset=UTF-8', ...headers }
  });
  const created = (meta, bytes) => {
    const id = '1NewFile' + String(++seq).padStart(4, '0') + 'aaaaaaaaaaaaaaaaaaaaa';
    const rec = d.put({ id, name: meta.name, mimeType: meta.mimeType, appProperties: meta.appProperties, bytes });
    // `stamp: false` — the new file described DRIVE's own way, with no creation time: what the
    // last answer of an upload session may be, whatever `fields` the session was opened with
    return json(200, d.stamp === false ? { kind: 'drive#file', id, name: meta.name, mimeType: meta.mimeType } : { id, createdTime: rec.createdTime });
  };

  d.fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const rec = { method: init.method, url, host: u.host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: { ...(init.headers || {}) }, body: init.body, init };
    calls.push(rec);
    if (d.intercept) { const r = await d.intercept(rec); if (r) return r; }
    if (u.origin !== 'https://www.googleapis.com') throw new TypeError('fetch failed');
    if (rec.headers.Authorization !== 'Bearer tok-1') return json(401, { error: { code: 401, message: 'Invalid Credentials' } });

    if (u.pathname === '/upload/drive/v3/files' && init.method === 'POST' && rec.query.uploadType === 'multipart') {
      const m = /^multipart\/related; boundary=([A-Za-z0-9]+)$/.exec(rec.headers['Content-Type'] || '');
      if (!m) return json(400, { error: { message: 'bad content type' } });
      const raw = Buffer.from(await init.body.arrayBuffer());
      const text = raw.toString('latin1');
      const open = '--' + m[1] + '\r\n';
      const close = '\r\n--' + m[1] + '--';
      if (!text.startsWith(open) || !text.endsWith(close)) return json(400, { error: { message: 'bad multipart' } });
      const second = text.indexOf('\r\n' + open, open.length);
      const part1 = text.slice(open.length, second);
      const part2Start = second + 2 + open.length;
      const p1 = part1.indexOf('\r\n\r\n');
      const p2 = text.indexOf('\r\n\r\n', part2Start);
      const meta = JSON.parse(Buffer.from(part1.slice(p1 + 4), 'latin1').toString('utf8'));
      rec.parts = { metaHeaders: part1.slice(0, p1), mediaHeaders: text.slice(part2Start, p2), meta };
      // Drive answers 404 for a parent it no longer has: a folder deleted, or moved to the trash, in Drive
      const gone = (meta.parents || []).find((p) => !store.has(p) || store.get(p).trashed);
      if (gone) return json(404, { error: { message: `File not found: ${gone}.` } });
      return created(meta, new Uint8Array(raw.subarray(p2 + 4, raw.length - close.length)));
    }
    if (u.pathname === '/upload/drive/v3/files' && init.method === 'POST' && rec.query.uploadType === 'resumable') {
      const meta = JSON.parse(init.body);
      const sid = 'sess' + (++seq);
      sessions.set(sid, meta);
      const loc = d.sessionHeader === 'evil'
        ? 'https://evil.example/upload/drive/v3/files?uploadType=resumable&upload_id=' + sid
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=' + sid;
      return new Response(null, { status: 200, headers: d.sessionHeader === 'none' ? {} : { Location: loc } });
    }
    if (u.pathname === '/upload/drive/v3/files' && init.method === 'PUT' && sessions.has(rec.query.upload_id)) {
      const meta = sessions.get(rec.query.upload_id);
      sessions.delete(rec.query.upload_id);
      return created(meta, new Uint8Array(await init.body.arrayBuffer()));
    }
    if (u.pathname === '/drive/v3/files' && init.method === 'POST') {
      // a folder, made from its metadata alone (clipFolder's own shape)
      const meta = JSON.parse(init.body);
      const id = '1Folder' + String(++seq).padStart(4, '0') + 'aaaaaaaaaaaaaaaaaaaa';
      d.put({ id, name: meta.name, mimeType: meta.mimeType, appProperties: meta.appProperties, bytes: new Uint8Array(0) });
      return json(200, { id });
    }
    if (u.pathname === '/drive/v3/files' && init.method === 'GET' && /kpPeek/.test(rec.query.q || '')) {
      // the overt peek's clips and its folder: the two queries peeklogic builds, never the message sweep's
      const folder = /kpPeekFolder/.test(rec.query.q);
      const hits = [...store.values()]
        .filter((f) => !f.trashed && (folder
          ? f.mimeType === 'application/vnd.google-apps.folder' && f.appProperties && f.appProperties.kpPeekFolder === '1'
          : f.mimeType !== 'application/vnd.google-apps.folder' && f.appProperties && f.appProperties.kpPeek === '1'))
        .sort((a, b) => Date.parse(b.createdTime) - Date.parse(a.createdTime));
      return json(200, { files: hits.map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, createdTime: f.createdTime, appProperties: f.appProperties, size: String(f.bytes.length) })) });
    }
    if (u.pathname === '/drive/v3/files' && init.method === 'GET') {
      const m = /^appProperties has \{ key='kpMsg' and value='1' \} and trashed = false and createdTime < '([^']+)'$/.exec(rec.query.q || '');
      if (!m) return json(400, { error: { message: 'Invalid Value' } });
      const before = Date.parse(m[1]);
      const hits = [...store.values()]
        .filter((f) => f.appProperties && f.appProperties.kpMsg === '1' && !f.trashed && Date.parse(f.createdTime) < before)
        .sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime));
      const row = (f) => (f && typeof f === 'object' ? { id: f.id, name: f.name, createdTime: f.createdTime, appProperties: f.appProperties } : f);
      return json(200, { files: [...hits, ...d.listExtra].map(row) });
    }
    const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (one) {
      const f = store.get(one[1]);
      if (init.method === 'DELETE') {
        if (!f) return json(404, { error: { message: 'File not found' } });
        store.delete(f.id);
        return new Response(null, { status: 204 });
      }
      if (init.method === 'GET') {
        if (!f) return json(404, { error: { message: 'File not found' } });
        if (rec.query.alt === 'media') return new Response(f.bytes, { status: 200, headers: { 'Content-Type': f.transferType || f.mimeType } });
        if (rec.query.fields === 'id,createdTime') return json(200, { id: f.id, createdTime: f.createdTime });
        return json(200, { id: f.id, name: f.name, mimeType: f.mimeType, size: String(f.bytes.length), trashed: f.trashed, appProperties: f.appProperties });
      }
    }
    return json(404, { error: { message: 'no such route' } });
  };
  return d;
}

function setup(deps = {}) {
  const drive = fakeDrive();
  const timers = [];
  const dropped = [];
  const dm = makeDriveMedia({
    fetchFn: drive.fetchFn,
    getToken: async () => drive.token,
    dropToken: () => { dropped.push(1); },
    protectedIds: async () => [BACKUP],
    now: () => T0,
    boundary: () => BOUNDARY,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    ...deps
  });
  return { drive, dm, timers, dropped };
}

const recording = (id, ageMs, over = {}) => ({
  id, name: MEDIA_NAME_PREFIX + 'video-old.mp4', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }, createdTime: iso(T0 - ageMs), ...over
});

test('the module imports only the pure rules, names no capture API, no proxy and not the backup\'s tag', () => {
  const src = readFileSync(fileURLToPath(new URL('../www/js/drivemedia.js', import.meta.url)), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  const imports = [...code.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(imports, ['./medialogic.js', './peeklogic.js'], 'everything else is injected — that is what lets node run it (peeklogic.js: the overt peek\'s pure rules, which import nothing)');
  assert.equal(/getUserMedia|mediaDevices|MediaRecorder|getDisplayMedia|ImageCapture|RTCPeerConnection|geolocation/.test(src), false);
  assert.equal(/corsproxy|allorigins|httpRequest|platform\.js/.test(code), false, 'a recording never leaves through a proxy or the native bridge');
  assert.equal(/kpApp|kpKind/.test(code), false, 'this module cannot tag, or search for, the family\'s backup');
  assert.equal(/console\./.test(code), false);
  const hosts = [...code.matchAll(/https?:\/\/[^\s'"`/]+/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(hosts)], ['https://www.googleapis.com'], 'one host, and it is Google\'s');
  assert.equal(/interactive/.test(code), false, 'whether a person may be ASKED is not this module\'s to decide: it only receives a token');
});

test('the waits fit the engine: the tablet\'s answer never rides on a slow Drive', () => {
  const remote = readFileSync(fileURLToPath(new URL('../www/js/remote.js', import.meta.url)), 'utf8');
  const m = /const HANDLER_TIMEOUT_MS = (\d+) \* 1000;/.exec(remote);
  assert.ok(m, 'the engine\'s handler ceiling moved — find it again');
  const ceiling = Number(m[1]) * 1000;
  assert.ok(INFO_TIMEOUT_MS + MEDIA_ANSWER_WAIT_MS + 2000 <= ceiling,
    'asking Drive and waiting for the recording must leave the handler two seconds to show the card and answer');
  assert.ok(INFO_TIMEOUT_MS < CALL_TIMEOUT_MS && CALL_TIMEOUT_MS < MEDIA_TRANSFER_BASE_MS,
    'a question is shorter than a small call, and a small call shorter than any transfer');
});

test('⚠ a token that never arrives hangs nothing: every wait for one is bounded', async () => {
  // The token comes from a native authorization with no timeout of its own, and a silent
  // request joins one already under way — a consent screen a parent left open. The wait
  // for it used to be unbounded: the tablet's answer waited with it, and the phone's
  // "send" button slept for ever (review finding).
  const never = () => new Promise(() => {});

  // the tablet's question: ONE deadline, and it covers the token
  const a = setup({ getToken: never });
  const p = a.dm.info(ID);
  await tick();
  assert.deepEqual(a.timers.map((t) => t.ms), [INFO_TIMEOUT_MS], 'only the deadline is armed: nothing is asked of Drive without a token');
  a.timers[0].fn();
  assert.deepEqual(await soon(p), { state: 'unreadable' }, '"could not ask" — the parent is told to try again, never that the recording is missing');
  assert.equal(a.drive.calls.length, 0);
  assert.equal(a.timers[0].cleared, true);

  // the phone's upload: "no line", said — not a button asleep for ever
  const b = setup({ getToken: never });
  const q = b.dm.upload(clip());
  await tick();
  assert.deepEqual(b.timers.map((t) => t.ms), [CALL_TIMEOUT_MS]);
  assert.equal(await soon(q), PENDING, 'the wait ends when its time is up, not before');
  b.timers[0].fn();
  assert.deepEqual(await soon(q), { ok: false, error: 'network' }, 'not "this device is not connected": it is, and nobody answered');
  assert.equal(b.drive.calls.length, 0, 'the recording did not leave the phone');
  assert.equal(b.timers[0].cleared, true);

  // the tablet's download, and the phone's sweep
  const c = setup({ getToken: never });
  const r = c.dm.download({ id: ID, size: 10, mime: 'video/mp4' });
  await tick();
  assert.deepEqual(c.timers.map((t) => t.ms), [CALL_TIMEOUT_MS]);
  c.timers[0].fn();
  assert.deepEqual(await soon(r), { ok: false });
  assert.equal(c.drive.calls.length, 0);
  const d = setup({ getToken: never });
  d.drive.put(recording('1OldRecording000000000000000000001', 3 * MEDIA_KEEP_MS));
  const s = d.dm.sweep(T0);
  await tick();
  assert.deepEqual(d.timers.map((t) => t.ms), [CALL_TIMEOUT_MS]);
  d.timers[0].fn();
  assert.equal(await soon(s), 0);
  assert.equal(d.drive.calls.length, 0);
  assert.equal(d.drive.store.size, 1, 'nothing was removed');
});

test('info: a token that arrives late is INSIDE the one deadline — the question is not given a fresh wait after it', async () => {
  let give;
  const { drive, dm, timers } = setup({ getToken: () => new Promise((resolve) => { give = resolve; }) });
  drive.put({ id: ID, appProperties: { kpMsg: '1' }, bytes: bytesOf(64) });
  drive.intercept = (rec) => new Promise((_, reject) => rec.init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const p = dm.info(ID);
  await tick();
  give('tok-1'); // the token arrives, late…
  await tick();
  assert.equal(drive.calls.length, 1, 'the question is asked with it');
  assert.deepEqual(timers.map((t) => [t.ms, t.cleared]), [[INFO_TIMEOUT_MS, false], [INFO_TIMEOUT_MS, false]],
    'the deadline over both, and the question\'s own timer inside it');
  timers[0].fn(); // …and the DEADLINE passes while Drive is still silent
  assert.deepEqual(await soon(p), { state: 'unreadable' }, 'the tablet\'s answer does not wait for the question\'s own timer as well');
  assert.equal(timers[0].cleared, true);
});

test('upload (small): ONE request — the metadata tags a recording and nothing else, the bytes are untouched', async () => {
  const { drive, dm, timers, dropped } = setup();
  const file = clip(300 * 1024 + 13);
  const r = await dm.upload(file);
  assert.equal(drive.calls.length, 1);
  const c = drive.calls[0];
  assert.equal(c.method, 'POST');
  assert.equal(c.url, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,createdTime');
  assert.deepEqual(c.headers, { Authorization: 'Bearer tok-1', 'Content-Type': 'multipart/related; boundary=' + BOUNDARY });
  assert.equal(c.init.credentials, 'omit');
  assert.equal(c.init.cache, 'no-store', 'the family\'s recording is not left in the WebView\'s HTTP cache');
  assert.equal(c.init.referrerPolicy, 'no-referrer');
  assert.deepEqual(c.parts.meta, {
    name: MEDIA_NAME_PREFIX + 'video-20261223-101530.mp4', mimeType: 'video/mp4', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }
  });
  assert.equal(c.parts.metaHeaders, 'Content-Type: application/json; charset=UTF-8');
  assert.equal(c.parts.mediaHeaders, 'Content-Type: video/mp4');
  const stored = drive.store.get(r.id);
  assert.ok(sameBytes(stored.bytes, new Uint8Array(await file.arrayBuffer())), 'byte for byte');
  assert.deepEqual(r, { ok: true, id: stored.id, at: T0 }, 'what the phone needs back: the id to send, and Drive\'s stamp to sweep by');
  assert.deepEqual(timers.map((t) => [t.ms, t.cleared]), [[CALL_TIMEOUT_MS, true], [mediaTransferTimeoutMs(file.size), true]],
    'the token is waited for like a small call, the transfer for as long as its size needs — and no timer outlives the upload');
  assert.ok(c.init.redirect === undefined || c.init.redirect === 'follow', 'a transfer may be answered with a redirect: it must be followed');
  assert.equal(dropped.length, 0);
});

test('upload: the name keeps the file\'s own extension, and the type is the one that was JUDGED — not whatever the picker said', async () => {
  // a picker that names no type at all (Android's often does not): the extension decides —
  // for the tag Drive keeps AND for the media part
  const a = setup();
  assert.equal((await a.dm.upload(new File([bytesOf(900)], 'REC0001.MOV', { type: '' }))).ok, true);
  assert.deepEqual(a.drive.calls[0].parts.meta, {
    name: MEDIA_NAME_PREFIX + 'video-20261223-101530.mov', mimeType: 'video/quicktime', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }
  });
  assert.equal(a.drive.calls[0].parts.mediaHeaders, 'Content-Type: video/quicktime');
  // a type that carries parameters travels clean, and the extension is the FILE's, not a default
  const b = setup();
  assert.equal((await b.dm.upload(new File([bytesOf(900)], 'voice.webm', { type: 'audio/webm;codecs=opus' }))).ok, true);
  assert.deepEqual(b.drive.calls[0].parts.meta, {
    name: MEDIA_NAME_PREFIX + 'audio-20261223-101530.webm', mimeType: 'audio/webm', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }
  });
  assert.equal(b.drive.calls[0].parts.mediaHeaders, 'Content-Type: audio/webm');
  // …on the session route too
  const c = setup();
  assert.equal((await c.dm.upload(new File([bytesOf(MEDIA_ONE_REQUEST_MAX + 1)], 'long.mkv', { type: '' }))).ok, true);
  assert.deepEqual(JSON.parse(c.drive.calls[0].body), {
    name: MEDIA_NAME_PREFIX + 'video-20261223-101530.mkv', mimeType: 'video/x-matroska', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }
  });
  assert.equal(c.drive.calls[1].headers['Content-Type'], 'video/x-matroska');
});

test('built with nothing of its own, the door uses the page\'s clock and the platform\'s randomness', async (t) => {
  const build = () => {
    const drive = fakeDrive();
    return { drive, dm: makeDriveMedia({ fetchFn: drive.fetchFn, getToken: async () => drive.token, protectedIds: async () => [BACKUP] }) };
  };
  const boundaryOf = (call) => /^multipart\/related; boundary=(.+)$/.exec(call.headers['Content-Type'])[1];

  // the clock: a recording is named by the moment it was sent
  const a = build();
  const before = Date.now();
  const up = await a.dm.upload(clip());
  const after = Date.now();
  assert.equal(up.ok, true);
  const m = /^kids-player-message-video-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.mp4$/.exec(a.drive.store.get(up.id).name);
  assert.ok(m, 'named as a recording');
  const named = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  assert.ok(named > before - 1000 && named <= after, 'the name carries NOW, to the second');

  // the boundary: fresh for every upload and unguessable — 16 random bytes, two hex digits each
  assert.equal((await a.dm.upload(clip())).ok, true);
  const [b1, b2] = a.drive.calls.map(boundaryOf);
  assert.match(b1, /^[0-9a-f]{32}$/);
  assert.match(b2, /^[0-9a-f]{32}$/);
  assert.notEqual(b1, b2, 'a boundary is never used twice');
  // …every byte of it from the platform's own random source, and a small byte is still two digits
  t.mock.method(globalThis.crypto, 'getRandomValues', (buf) => { buf.fill(0x0a); return buf; });
  const c = build();
  assert.equal((await c.dm.upload(clip())).ok, true);
  assert.equal(boundaryOf(c.drive.calls[0]), '0a'.repeat(16));
});

test('built with no timers of its own, the door uses the page\'s: armed for the wait that was asked, cleared once answered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // armed for the time asked: a token nobody hands over is waited for CALL_TIMEOUT_MS — not a moment less
  const a = fakeDrive();
  const slow = makeDriveMedia({ fetchFn: a.fetchFn, getToken: () => new Promise(() => {}), protectedIds: async () => [BACKUP] });
  const p = slow.upload(clip());
  await tick();
  t.mock.timers.tick(CALL_TIMEOUT_MS - 1);
  assert.equal(await soon(p), PENDING);
  t.mock.timers.tick(1);
  assert.deepEqual(await soon(p), { ok: false, error: 'network' });
  assert.equal(a.calls.length, 0);
  // cleared once answered: a timer that outlived its call would CUT it when its time came
  const b = fakeDrive();
  b.put({ id: ID, appProperties: { kpMsg: '1' }, bytes: bytesOf(64) });
  const dm = makeDriveMedia({ fetchFn: b.fetchFn, getToken: async () => b.token, protectedIds: async () => [BACKUP] });
  assert.equal((await dm.info(ID)).state, 'ok');
  t.mock.timers.tick(INFO_TIMEOUT_MS + CALL_TIMEOUT_MS);
  assert.equal(b.calls[0].init.signal.aborted, false);
});

test('upload: exactly Drive\'s one-request size still goes in one request; one byte more opens a session', async () => {
  const a = setup();
  await a.dm.upload(clip(MEDIA_ONE_REQUEST_MAX));
  assert.deepEqual(a.drive.calls.map((c) => c.query.uploadType), ['multipart']);
  const b = setup();
  const file = clip(MEDIA_ONE_REQUEST_MAX + 1, 'note.m4a', 'audio/mp4');
  const r = await b.dm.upload(file);
  assert.deepEqual(b.drive.calls.map((c) => [c.method, c.query.uploadType]), [['POST', 'resumable'], ['PUT', 'resumable']]);
  const [open, put] = b.drive.calls;
  assert.equal(open.url, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,createdTime');
  assert.deepEqual(open.headers, { Authorization: 'Bearer tok-1', 'Content-Type': 'application/json; charset=UTF-8' });
  assert.deepEqual(JSON.parse(open.body), {
    name: MEDIA_NAME_PREFIX + 'audio-20261223-101530.m4a', mimeType: 'audio/mp4', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }
  });
  assert.equal(put.headers['Content-Type'], 'audio/mp4');
  assert.equal(put.body, file, 'the File itself is the body: it is streamed, never read into a string');
  assert.ok(sameBytes(b.drive.store.get(r.id).bytes, new Uint8Array(await file.arrayBuffer())));
  assert.deepEqual(r, { ok: true, id: r.id, at: T0 });
  assert.deepEqual(b.timers.map((t) => t.ms), [CALL_TIMEOUT_MS, CALL_TIMEOUT_MS, mediaTransferTimeoutMs(MEDIA_ONE_REQUEST_MAX + 1)],
    'the token and the opening of a session are small calls; the bytes are the transfer, timed by their size');
  assert.ok(mediaTransferTimeoutMs(MEDIA_ONE_REQUEST_MAX + 1) < mediaTransferTimeoutMs(MEDIA_MAX_BYTES));
});

test('upload (large): an answer that came without Drive\'s stamp is ASKED for it — the sweep has no other clock', async () => {
  // The last answer of an upload session describes the file; whether it carries the fields
  // the session was OPENED with is Drive's to decide. Without the stamp the sweep removes
  // nothing — and most videos are large, so nothing would ever be swept (review finding).
  const { drive, dm } = setup();
  drive.stamp = false;
  const r = await dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1));
  assert.deepEqual(drive.calls.map((c) => [c.method, c.query.uploadType || c.path]),
    [['POST', 'resumable'], ['PUT', 'resumable'], ['GET', '/drive/v3/files/' + r.id]]);
  assert.equal(drive.calls[2].url, `https://www.googleapis.com/drive/v3/files/${r.id}?fields=id,createdTime`);
  assert.deepEqual(drive.calls[2].headers, { Authorization: 'Bearer tok-1' });
  assert.deepEqual(r, { ok: true, id: r.id, at: T0 }, 'the moment DRIVE stamped, read back');

  // the one-request route is asked the same way
  const small = setup();
  small.drive.stamp = false;
  const s = await small.dm.upload(clip());
  assert.equal(s.at, T0);
  assert.deepEqual(small.drive.calls.map((c) => c.method), ['POST', 'GET']);

  // an answer that HAS the stamp asks nothing more
  const has = setup();
  await has.dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1));
  assert.deepEqual(has.drive.calls.map((c) => c.method), ['POST', 'PUT']);

  // the stamp could not be read: the recording IS uploaded — just with no clock to sweep by
  for (const answer of [() => new Response('{}', { status: 500 }), () => { throw new TypeError('fetch failed'); },
    () => new Response(JSON.stringify({ id: '1SomeOtherFile0000000000000000001', createdTime: iso(T0) }), { status: 200 }),
    () => new Response(JSON.stringify({ id: 'x' }), { status: 200 })]) {
    const no = setup();
    no.drive.stamp = false;
    no.drive.intercept = (rec) => (rec.method === 'GET' ? answer() : null);
    const up = await no.dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1));
    assert.deepEqual(up, { ok: true, id: up.id, at: null });
    assert.equal(no.drive.store.has(up.id), true);
  }
});

test('upload (large): a session Drive did not OPEN is never sent to — even when the refusal carries an address', async () => {
  const { drive, dm } = setup();
  drive.intercept = (rec) => (rec.method === 'POST' && rec.query.uploadType === 'resumable'
    ? new Response('{}', { status: 500, headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ghost' } }) : null);
  const r = await dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1));
  assert.deepEqual(drive.calls.map((c) => [c.method, c.query.uploadType]), [['POST', 'resumable'], ['POST', 'multipart']],
    'the bytes are sent to an address that came with a refusal');
  assert.equal(r.ok, true);
});

test('upload (large): a session address that cannot be read costs a slower upload, not the feature', async () => {
  const { drive, dm } = setup();
  drive.sessionHeader = 'none'; // a WebView that is not shown the Location header
  const file = clip(MEDIA_ONE_REQUEST_MAX + 100);
  const r = await dm.upload(file);
  assert.deepEqual(drive.calls.map((c) => [c.method, c.query.uploadType]), [['POST', 'resumable'], ['POST', 'multipart']]);
  assert.equal(r.ok, true);
  assert.ok(sameBytes(drive.store.get(r.id).bytes, new Uint8Array(await file.arrayBuffer())));
});

test('upload (large): the bytes are NEVER sent to a session address that is not Drive\'s', async () => {
  const { drive, dm } = setup();
  drive.sessionHeader = 'evil';
  const r = await dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 100));
  assert.equal(drive.calls.some((c) => c.host !== 'www.googleapis.com'), false, 'no request left for another host');
  assert.deepEqual(drive.calls.map((c) => [c.method, c.query.uploadType]), [['POST', 'resumable'], ['POST', 'multipart']]);
  assert.equal(r.ok, true);
});

test('upload (large): a dead token or a full Drive is said at once — the file is not sent to hear it again', async () => {
  const a = setup();
  a.drive.token = 'tok-dead';
  assert.deepEqual(await a.dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1)), { ok: false, error: 'auth' });
  assert.equal(a.drive.calls.length, 1, 'only the session was asked for');
  assert.equal(a.dropped.length, 1, 'and the dead token is dropped, so the next press re-authorizes');

  const b = setup();
  b.drive.intercept = (rec) => (rec.query.uploadType === 'resumable'
    ? new Response(JSON.stringify({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }), { status: 403 }) : null);
  assert.deepEqual(await b.dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1)), { ok: false, error: 'quota' });
  assert.equal(b.drive.calls.length, 1);
  assert.equal(b.dropped.length, 0, 'a full Drive is not a dead token');

  // …any OTHER failure to open a session is not yet a failed upload
  const c = setup();
  c.drive.intercept = (rec) => (rec.method === 'POST' && rec.query.uploadType === 'resumable' ? new Response('nope', { status: 500 }) : null);
  assert.equal((await c.dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1))).ok, true);
  const d = setup();
  d.drive.intercept = (rec) => { if (rec.query.uploadType === 'resumable') throw new TypeError('fetch failed'); return null; };
  assert.equal((await d.dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1))).ok, true, 'a refused preflight on the session call falls back too');
});

test('upload (large): a session whose transfer failed is a failed upload — the file is not sent a second time', async () => {
  const { drive, dm } = setup();
  drive.intercept = (rec) => { if (rec.method === 'PUT') throw new TypeError('fetch failed'); return null; };
  assert.deepEqual(await dm.upload(clip(MEDIA_ONE_REQUEST_MAX + 1)), { ok: false, error: 'network' });
  assert.deepEqual(drive.calls.map((c) => c.method), ['POST', 'PUT']);
  assert.equal(drive.store.size, 0);
});

test('upload: what may not be sent is refused BEFORE anything leaves the device', async () => {
  const { drive, dm } = setup();
  assert.deepEqual(await dm.upload(new File([bytesOf(10)], 'photo.jpg', { type: 'image/jpeg' })), { ok: false, error: 'type' });
  assert.deepEqual(await dm.upload(new File([], 'empty.mp4', { type: 'video/mp4' })), { ok: false, error: 'empty' });
  assert.deepEqual(await dm.upload({ name: 'huge.mp4', type: 'video/mp4', size: MEDIA_MAX_BYTES + 1 }), { ok: false, error: 'size' });
  assert.deepEqual(await dm.upload(null), { ok: false, error: 'type' });
  assert.equal(drive.calls.length, 0);
});

test('upload: no token — or a token source that throws — is "not connected", and nothing is asked of Drive', async () => {
  for (const getToken of [async () => null, async () => '', async () => 42, async () => { throw new Error('plugin'); }, () => { throw new Error('sync'); }]) {
    const { drive, dm } = setup({ getToken });
    assert.deepEqual(await dm.upload(clip()), { ok: false, error: 'no-token' });
    assert.equal(drive.calls.length, 0);
  }
});

test('upload: each way Drive can say no', async () => {
  const a = setup();
  a.drive.token = 'tok-dead';
  assert.deepEqual(await a.dm.upload(clip()), { ok: false, error: 'auth' });
  assert.equal(a.dropped.length, 1);
  const b = setup();
  b.drive.intercept = () => { throw new TypeError('fetch failed'); };
  assert.deepEqual(await b.dm.upload(clip()), { ok: false, error: 'network' });
  const c = setup();
  c.drive.intercept = () => new Response('<html>busy</html>', { status: 503 });
  assert.deepEqual(await c.dm.upload(clip()), { ok: false, error: 'refused' });
  const d = setup();
  d.drive.intercept = () => new Response('<html>sign in</html>', { status: 200 });
  assert.deepEqual(await d.dm.upload(clip()), { ok: false, error: 'refused' }, 'a 200 that is not Drive\'s answer is not an upload');
  const e = setup({ boundary: () => 'bad boundary' });
  assert.deepEqual(await e.dm.upload(clip()), { ok: false, error: 'refused' });
  assert.equal(e.drive.calls.length, 0, 'a boundary that cannot be written into a header sends nothing');
  const f = setup({ dropToken: () => { throw new Error('hook'); } });
  f.drive.token = 'tok-dead';
  assert.deepEqual(await f.dm.upload(clip()), { ok: false, error: 'auth' }, 'a hook that throws is not the upload\'s failure');
  const h = setup({ dropToken: undefined });
  h.drive.token = 'tok-dead';
  assert.deepEqual(await h.dm.upload(clip()), { ok: false, error: 'auth' }, '…and neither is a hook that was never given');
  // a RATE limit is a 403 whose message speaks of a "quota": it is not "no room in the family's Drive"
  const g = setup();
  g.drive.intercept = () => new Response(JSON.stringify({
    error: { code: 403, message: 'User Rate Limit Exceeded. Rate of requests for user exceed configured project quota.', errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded' }] }
  }), { status: 403 });
  assert.deepEqual(await g.dm.upload(clip()), { ok: false, error: 'refused' });
  assert.equal(g.dropped.length, 0);
});

test('a call that never answers is cut by its timer — and a body that stalls half-way is cut too', async () => {
  const a = setup();
  a.drive.intercept = (rec) => new Promise((_, reject) => rec.init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const p = a.dm.info('1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
  await tick();
  assert.deepEqual(a.timers.map((t) => t.ms), [INFO_TIMEOUT_MS, INFO_TIMEOUT_MS], 'the deadline over the token and the question — and the question\'s own timer inside it');
  assert.equal(a.drive.calls[0].init.signal.aborted, false);
  a.timers[1].fn(); // the question's own timer CUTS the request (the deadline alone only stops waiting for it)
  assert.equal(a.drive.calls[0].init.signal.aborted, true);
  assert.deepEqual(await soon(p), { state: 'unreadable' }, 'no answer is "could not ask" — never "not there"');
  assert.ok(a.timers.every((t) => t.cleared), 'no timer outlives the question');

  const b = setup();
  b.drive.put({ id: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345', appProperties: { kpMsg: '1' }, bytes: bytesOf(5000) });
  b.drive.intercept = (rec) => {
    if (rec.query.alt !== 'media') return null;
    return new Response(new ReadableStream({
      start(ctl) {
        ctl.enqueue(bytesOf(100)); // headers and a first chunk arrive… and then nothing
        rec.init.signal.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError')));
      }
    }), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
  };
  const q = b.dm.download({ id: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345', size: 5000, mime: 'video/mp4' });
  await tick(); await tick();
  assert.deepEqual(b.timers.map((t) => [t.ms, t.cleared]), [[CALL_TIMEOUT_MS, true], [mediaTransferTimeoutMs(5000), false]],
    'the token\'s wait is over; the transfer\'s timer — as long as 5000 bytes need — is still armed while the body is on its way');
  b.timers[1].fn();
  assert.deepEqual(await q, { ok: false });
});

/* ---------------- the overt peek's clips (v1.3.0): the same Drive door, the clip queries ---------------- */
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const CLIP_NAME = (tag) => `kids-player-peek-${tag}.kpclip`;
const clipRec = (id, tag, createdMs, bytes = bytesOf(10)) => ({
  id, name: CLIP_NAME(tag), mimeType: 'application/octet-stream', appProperties: { kpPeek: '1' }, createdTime: iso(createdMs), bytes
});

test('a clip goes up as sealed bytes, tagged and named, into ONE clip folder that is reused — anything else is refused before the network', async () => {
  const { drive, dm } = setup({ folderMime: FOLDER_MIME });
  assert.deepEqual(await dm.uploadClip('not bytes', CLIP_NAME('a')), { ok: false, error: 'empty' });
  assert.deepEqual(await dm.uploadClip(new Uint8Array(0), CLIP_NAME('a')), { ok: false, error: 'empty' });
  assert.deepEqual(await dm.uploadClip(bytesOf(64), 'VID_20261223_101530.mp4'), { ok: false, error: 'refused' });
  assert.equal(drive.calls.length, 0, 'nothing refused reached the network');

  const sealed = bytesOf(900, 3);
  const first = await dm.uploadClip(sealed, CLIP_NAME('20261223T101530'));
  assert.equal(first.ok, true, JSON.stringify(first));
  const stored = drive.store.get(first.id);
  assert.equal(stored.mimeType, 'application/octet-stream', 'the clip is an opaque file, never a video');
  assert.deepEqual(stored.appProperties, { kpPeek: '1' }, 'the clip carries the clip tag');
  assert.ok(sameBytes(stored.bytes, sealed), 'the sealed bytes go up as they were given');

  const folders = [...drive.store.values()].filter((f) => f.mimeType === FOLDER_MIME);
  assert.equal(folders.length, 1, 'the clip folder was made');
  const upload = drive.calls.filter((c) => c.query.uploadType === 'multipart').pop();
  assert.deepEqual(upload.parts.meta.parents, [folders[0].id], 'the clip is filed in that folder');

  await dm.uploadClip(bytesOf(10, 9), CLIP_NAME('b'));
  assert.equal([...drive.store.values()].filter((f) => f.mimeType === FOLDER_MIME).length, 1, 'the folder is reused, never made twice');
});

test('a clip folder deleted in Drive is found again, and the clip goes into the folder that is there now — not refused on every later clip', async () => {
  const { drive, dm } = setup({ folderMime: FOLDER_MIME });
  assert.equal((await dm.uploadClip(bytesOf(900, 3), CLIP_NAME('20261223T101530'))).ok, true);
  const [old] = [...drive.store.values()].filter((f) => f.mimeType === FOLDER_MIME);
  old.trashed = true; // the family deletes the folder in Drive: it sits in the trash there
  const second = await dm.uploadClip(bytesOf(10, 9), CLIP_NAME('b'));
  assert.equal(second.ok, true, 'the clip is not refused for a folder that is gone: ' + JSON.stringify(second));
  const live = [...drive.store.values()].filter((f) => f.mimeType === FOLDER_MIME && !f.trashed);
  assert.equal(live.length, 1, 'one live clip folder, made again');
  const upload = drive.calls.filter((c) => c.query.uploadType === 'multipart').pop();
  assert.deepEqual(upload.parts.meta.parents, [live[0].id], 'the clip is filed in the folder that is there now');
  assert.equal((await dm.uploadClip(bytesOf(10, 8), CLIP_NAME('c'))).ok, true, 'and the next clip goes up too');
});

test('a clip refused for any reason but a missing folder is NOT sent again: one request, and no second folder', async () => {
  const { drive, dm } = setup({ folderMime: FOLDER_MIME });
  drive.intercept = async (rec) => (rec.method === 'POST' && rec.query.uploadType === 'multipart'
    ? new Response(JSON.stringify({ error: { message: 'Backend Error' } }), { status: 500, headers: { 'Content-Type': 'application/json' } })
    : null);
  assert.deepEqual(await dm.uploadClip(bytesOf(64), CLIP_NAME('x')), { ok: false, error: 'refused' });
  assert.equal(drive.calls.filter((c) => c.query.uploadType === 'multipart').length, 1, 'one attempt, not two');
  assert.equal([...drive.store.values()].filter((f) => f.mimeType === FOLDER_MIME).length, 1, 'and no second folder was made');
});

test('the clips list is what Drive keeps under the clip tag, newest first — and a file that only looks like a clip is not one', async () => {
  const { drive, dm } = setup({ folderMime: FOLDER_MIME });
  drive.put(clipRec('1ClipOldaaaaaaaaaaaaaaaaaaaa', 'old', T0 - 3 * 86400000));
  drive.put(clipRec('1ClipNewaaaaaaaaaaaaaaaaaaaa', 'new', T0 - 3600000, bytesOf(200)));
  // tagged, but not named as a clip: never listed
  drive.put({ id: '1NotAClipaaaaaaaaaaaaaaaaaaa', name: 'VID_1.mp4', mimeType: 'video/mp4', appProperties: { kpPeek: '1' }, createdTime: iso(T0 - 60000), bytes: bytesOf(5) });
  // a recording of the parent's: a different tag, so never a clip
  drive.put({ id: '1MessageAaaaaaaaaaaaaaaaaaaa', name: CLIP_NAME('m'), mimeType: 'video/mp4', appProperties: { kpMsg: '1' }, createdTime: iso(T0 - 60000), bytes: bytesOf(5) });
  const r = await dm.listClips();
  assert.equal(r.ok, true);
  assert.deepEqual(r.files.map((f) => f.name), [CLIP_NAME('new'), CLIP_NAME('old')]);
  assert.equal(r.files[0].id, '1ClipNewaaaaaaaaaaaaaaaaaaaa');
  assert.equal(r.files[0].size, 200, 'the size Drive listed is the one the list keeps');
});

test('a clip comes back only as the bytes Drive kept, and only at the size listed — a non-Drive id never reaches the network', async () => {
  const { drive, dm } = setup({ folderMime: FOLDER_MIME });
  const id = '1ClipDownaaaaaaaaaaaaaaaaaaaa';
  const bytes = bytesOf(321, 5);
  drive.put(clipRec(id, 'down', T0, bytes));
  const got = await dm.downloadClip({ id, size: 321 });
  assert.equal(got.ok, true);
  assert.ok(sameBytes(got.bytes, bytes));
  assert.equal((await dm.downloadClip({ id, size: 320 })).ok, false, 'a size Drive did not list is not the clip');
  const before = drive.calls.length;
  assert.equal((await dm.downloadClip({ id: '../evil', size: 1 })).ok, false);
  assert.equal((await dm.downloadClip(null)).ok, false);
  assert.equal(drive.calls.length, before, 'a non-Drive id never reaches the network');
});

test('the sweep removes clips past their keep period by DRIVE\'s stamp — never the backup, never a recording — and nothing at all when the backup cannot be read', async () => {
  const OLD = '1SweepOldaaaaaaaaaaaaaaaaaaaaa';
  const NEW = '1SweepNewaaaaaaaaaaaaaaaaaaaaa';
  const MSG = '1SweepMsgaaaaaaaaaaaaaaaaaaaaa';
  const { drive, dm } = setup({ folderMime: FOLDER_MIME });
  drive.put(clipRec(OLD, 'o', T0 - KEPT_MS - 1000));
  drive.put(clipRec(NEW, 'n', T0 - KEPT_MS + 60000));
  // the backup is named like a clip and tagged like one: protectedIds is what keeps it
  drive.put(clipRec(BACKUP, 'backup', T0 - KEPT_MS - 5000));
  drive.put({ id: MSG, name: CLIP_NAME('m'), mimeType: 'video/mp4', appProperties: { kpMsg: '1' }, createdTime: iso(T0 - KEPT_MS - 5000), bytes: bytesOf(10) });

  assert.equal(await dm.sweepClips(T0), 1, 'one clip is past its keep period');
  assert.equal(drive.store.has(OLD), false);
  assert.equal(drive.store.has(NEW), true, 'a clip inside its keep period stays');
  assert.equal(drive.store.has(BACKUP), true, 'the backup is never removed');
  assert.equal(drive.store.has(MSG), true, 'a recording is never a clip');

  const blind = setup({ folderMime: FOLDER_MIME, protectedIds: async () => { throw new Error('unreadable'); } });
  blind.drive.put(clipRec(OLD, 'o', T0 - KEPT_MS - 1000));
  assert.equal(await blind.dm.sweepClips(T0), 0, 'an unreadable backup id removes nothing');
  assert.equal(blind.drive.store.has(OLD), true);
});

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';

test('info: asks Drive what the file IS before anything is fetched — and never with an id that is not one', async () => {
  const { drive, dm, timers } = setup();
  drive.put({ id: ID, name: MEDIA_NAME_PREFIX + 'video-x.mp4', appProperties: { kpMsg: '1' }, bytes: bytesOf(2048) });
  assert.deepEqual(await dm.info(ID), { state: 'ok', info: { id: ID, kind: 'video', mime: 'video/mp4', size: 2048 } });
  assert.equal(drive.calls.length, 1);
  assert.equal(drive.calls[0].method, 'GET');
  assert.equal(drive.calls[0].url, `https://www.googleapis.com/drive/v3/files/${ID}?fields=id,mimeType,size,trashed,appProperties`);
  assert.deepEqual(drive.calls[0].headers, { Authorization: 'Bearer tok-1' });
  assert.equal(drive.calls[0].body, undefined);
  assert.deepEqual(timers.map((t) => [t.ms, t.cleared]), [[INFO_TIMEOUT_MS, true], [INFO_TIMEOUT_MS, true]],
    'ONE deadline over the token and the question, the question\'s own timer inside it — and neither outlives the answer');

  for (const bad of ['../about', ID + '?alt=media', ID + '/permissions', 'short', '', null, undefined, 7, {}]) {
    const s = setup();
    assert.deepEqual(await s.dm.info(bad), { state: 'foreign' }, JSON.stringify(bad));
    assert.equal(s.drive.calls.length, 0, 'not sent: ' + JSON.stringify(bad));
  }
  assert.deepEqual(await dm.info('1NoSuchFileNoSuchFileNoSuchFile00'), { state: 'absent' });
  drive.put({ id: BACKUP, name: 'kids-player-db.json', mimeType: 'application/json', appProperties: { kpApp: 'kids-player', kpKind: 'db' } });
  assert.deepEqual(await dm.info(BACKUP), { state: 'foreign' }, 'the family\'s backup is not something a command can hand to a player');
  drive.store.get(ID).trashed = true;
  assert.deepEqual(await dm.info(ID), { state: 'absent' });

  const off = setup({ getToken: async () => null });
  assert.deepEqual(await off.dm.info(ID), { state: 'no-token' });
  assert.equal(off.drive.calls.length, 0);
  const dead = setup();
  dead.drive.token = 'tok-dead';
  assert.deepEqual(await dead.dm.info(ID), { state: 'unreadable' });
  assert.equal(dead.dropped.length, 1);
});

test('download: the whole file, under the type Drive holds for it — or nothing', async () => {
  const { drive, dm } = setup();
  const bytes = bytesOf(70000, 3);
  drive.put({ id: ID, appProperties: { kpMsg: '1' }, bytes, transferType: 'application/octet-stream' });
  const inf = (await dm.info(ID)).info;
  const got = await dm.download(inf);
  assert.equal(got.ok, true);
  assert.ok(sameBytes(new Uint8Array(await got.blob.arrayBuffer()), bytes));
  assert.equal(got.blob.type, 'video/mp4', 'the player is told the type Drive holds, not the transfer\'s label');
  const media = drive.calls[drive.calls.length - 1];
  assert.equal(media.url, `https://www.googleapis.com/drive/v3/files/${ID}?alt=media`);
  assert.deepEqual(media.headers, { Authorization: 'Bearer tok-1' });
  assert.equal(media.init.cache, 'no-store');
  assert.ok(media.init.redirect === undefined || media.init.redirect === 'follow', 'Drive may answer a download with a redirect: it must be followed');

  // a blob already labelled right is handed over as it is
  drive.store.get(ID).transferType = undefined;
  assert.equal((await dm.download(inf)).blob.type, 'video/mp4');

  // a body of another size is a cut transfer (or another file): never played
  assert.deepEqual(await dm.download({ ...inf, size: inf.size + 1 }), { ok: false });
  assert.deepEqual(await dm.download({ ...inf, size: inf.size - 1 }), { ok: false });
  assert.deepEqual(await dm.download({ ...inf, id: '1NoSuchFileNoSuchFileNoSuchFile00' }), { ok: false });
  drive.store.get(ID).bytes = new Uint8Array(0);
  assert.deepEqual(await dm.download({ ...inf, size: undefined }), { ok: false }, 'no size to hold the body to: nothing is played');
  const before = drive.calls.length;
  for (const bad of [null, undefined, 'x', {}, { id: '../x', size: 3 }, { id: ID + '?alt=media', size: 3 }]) assert.deepEqual(await dm.download(bad), { ok: false });
  assert.equal(drive.calls.length, before, 'a bad id is never sent');
  const off = setup({ getToken: async () => null });
  assert.deepEqual(await off.dm.download(inf), { ok: false });
  assert.equal(off.drive.calls.length, 0);
  const cut = setup();
  cut.drive.intercept = () => { throw new TypeError('fetch failed'); };
  assert.deepEqual(await cut.dm.download(inf), { ok: false });
  // only a 200 is the file. A refusal has a body too — and it is never the recording, not
  // even when it is exactly as long as the recording should be and labelled like one
  for (const status of [206, 403, 404, 500]) {
    const no = setup();
    no.drive.intercept = (rec) => (rec.query.alt === 'media' ? new Response(bytesOf(inf.size, 9), { status, headers: { 'Content-Type': inf.mime } }) : null);
    assert.deepEqual(await no.dm.download(inf), { ok: false }, String(status));
    assert.equal(no.drive.calls.length, 1);
  }
});

test('download: the caller can give a transfer UP — it ends at once, not when its last byte (or its timer) arrives', async () => {
  // a card closed while its recording was on its way: up to 64 MB must not go on coming
  const stalled = (rec) => {
    if (rec.query.alt !== 'media') return null;
    return new Response(new ReadableStream({
      start(ctl) {
        ctl.enqueue(bytesOf(100)); // headers and a first chunk… the rest is on its way
        rec.init.signal.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError')));
      }
    }), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
  };
  const inf = { id: ID, size: 5000, mime: 'video/mp4' };

  // given up while the BODY is being read
  const a = setup();
  a.drive.put({ id: ID, appProperties: { kpMsg: '1' }, bytes: bytesOf(5000) });
  a.drive.intercept = stalled;
  const stopA = new AbortController();
  const p = a.dm.download(inf, { signal: stopA.signal });
  await tick(); await tick();
  assert.equal(a.drive.calls[0].init.signal.aborted, false, 'the transfer is under way');
  stopA.abort();
  assert.equal(a.drive.calls[0].init.signal.aborted, true, 'the request goes on after its caller gave it up');
  assert.deepEqual(await soon(p), { ok: false }, 'a transfer that was given up is not a recording');
  assert.equal(a.timers[1].cleared, true, 'and its timer is not left armed');

  // given up BEFORE the request went out (while the token was being asked for): the
  // request is born cancelled
  const b = setup();
  b.drive.put({ id: ID, appProperties: { kpMsg: '1' }, bytes: bytesOf(5000) });
  b.drive.intercept = (rec) => (rec.init.signal.aborted ? Promise.reject(new DOMException('aborted', 'AbortError')) : stalled(rec));
  const stopB = new AbortController();
  stopB.abort();
  assert.deepEqual(await soon(b.dm.download(inf, { signal: stopB.signal })), { ok: false });
  assert.equal(b.drive.calls[0].init.signal.aborted, true);

  // …and a signal nobody fires changes nothing — nor does one fired after the file arrived
  const c = setup();
  c.drive.put({ id: ID, appProperties: { kpMsg: '1' }, bytes: bytesOf(5000) });
  const stopC = new AbortController();
  const got = await c.dm.download(inf, { signal: stopC.signal });
  assert.equal(got.ok, true);
  stopC.abort();
  assert.equal(got.blob.size, 5000);
  // the questions and the upload take no such signal: a card's "never mind" stops ITS
  // download and nothing else
  assert.equal((await c.dm.info(ID)).state, 'ok');
});

test('the round trip: what one device uploads is what another plays', async () => {
  const { drive, dm } = setup();
  for (const file of [clip(12345), clip(MEDIA_ONE_REQUEST_MAX + 4321, 'voice.ogg', 'audio/ogg')]) {
    const up = await dm.upload(file);
    assert.equal(up.ok, true);
    const got = await dm.info(up.id);
    assert.equal(got.state, 'ok');
    assert.equal(got.info.kind, file.type.split('/')[0]);
    assert.equal(got.info.size, file.size);
    const down = await dm.download(got.info);
    assert.ok(sameBytes(new Uint8Array(await down.blob.arrayBuffer()), new Uint8Array(await file.arrayBuffer())));
    assert.equal(down.blob.type, file.type);
  }
  assert.equal(drive.store.size, 2);
});

test('⚠ sweep: old recordings go — the backup, the young and the untagged stay', async () => {
  const { drive, dm } = setup();
  const old1 = drive.put(recording('1OldRecording000000000000000000001', 3 * MEDIA_KEEP_MS));
  const old2 = drive.put(recording('1OldRecording000000000000000000002', 2 * MEDIA_KEEP_MS));
  const young = drive.put(recording('1YoungRecording0000000000000000001', MEDIA_KEEP_MS - 60000));
  const edge = drive.put(recording('1EdgeRecording00000000000000000001', MEDIA_KEEP_MS)); // exactly a day: stays
  const backup = drive.put({ id: BACKUP, name: 'kids-player-db.json', mimeType: 'application/json', appProperties: { kpApp: 'kids-player', kpKind: 'db' }, createdTime: iso(T0 - 400 * MEDIA_KEEP_MS) });
  const other = drive.put({ id: '1SomebodysVideo0000000000000000001', name: 'holiday.mp4', appProperties: {}, createdTime: iso(T0 - 50 * MEDIA_KEEP_MS) });
  const up = await dm.upload(clip());
  assert.equal(await dm.sweep(up.at), 2);
  assert.deepEqual([...drive.store.keys()].sort(), [backup.id, edge.id, other.id, young.id, up.id].sort());
  assert.equal(drive.store.has(old1.id) || drive.store.has(old2.id), false);
  const list = drive.calls.find((c) => c.method === 'GET' && c.path === '/drive/v3/files');
  assert.equal(list.query.q, sweepQuery(T0 - MEDIA_KEEP_MS), 'the list is asked by the recordings\' own tag, before Drive\'s own stamp minus a day');
  assert.equal(list.query.orderBy, 'createdTime', 'oldest first: a long list loses its young end, never its old one');
  assert.equal(list.query.fields, 'files(id,name,createdTime,appProperties)');
  assert.equal(list.query.spaces, 'drive');
  assert.equal(list.query.pageSize, '100', 'one page, and a full one: the oldest hundred are what a pass can see');
  assert.equal(list.url, 'https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(sweepQuery(T0 - MEDIA_KEEP_MS))
    + '&spaces=drive&orderBy=createdTime&pageSize=100&fields=files(id,name,createdTime,appProperties)',
    'the question travels ENCODED: it holds spaces, quotes and a "<" that are not a URL\'s to carry bare');
  const dels = drive.calls.filter((c) => c.method === 'DELETE');
  assert.deepEqual(dels.map((c) => c.url), [old1.id, old2.id].map((id) => 'https://www.googleapis.com/drive/v3/files/' + id), 'oldest first');
  assert.equal(await dm.sweep(up.at), 0, 'and a second pass finds nothing');
});

test('⚠ sweep: even a list that NAMES the backup cannot make it delete the backup', async () => {
  const { drive, dm } = setup();
  const backup = drive.put({ id: BACKUP, name: 'kids-player-db.json', mimeType: 'application/json', appProperties: { kpApp: 'kids-player', kpKind: 'db' }, createdTime: iso(T0 - 400 * MEDIA_KEEP_MS) });
  const old = drive.put(recording('1OldRecording000000000000000000001', 3 * MEDIA_KEEP_MS));
  // a search answer no real Drive would give: the backup itself, the backup dressed as a
  // recording, a recording under the backup's id, a young file, a file with no time
  const dressed = drive.put({ id: '1Dressed00000000000000000000000001', name: MEDIA_NAME_PREFIX + 'x.mp4', appProperties: { kpMsg: '1', kpApp: 'kids-player' }, createdTime: iso(T0 - 9 * MEDIA_KEEP_MS) });
  const noName = drive.put({ id: '1NoName000000000000000000000000001', name: 'kids-player-db.json', appProperties: { kpMsg: '1' }, createdTime: iso(T0 - 9 * MEDIA_KEEP_MS) });
  drive.listExtra = [
    backup, dressed, noName,
    { id: BACKUP, name: MEDIA_NAME_PREFIX + 'video-x.mp4', appProperties: { kpMsg: '1' }, createdTime: iso(T0 - 9 * MEDIA_KEEP_MS) },
    { id: '1Young0000000000000000000000000001', name: MEDIA_NAME_PREFIX + 'y.mp4', appProperties: { kpMsg: '1' }, createdTime: iso(T0) },
    // an hour old: older than the upload, younger than a day — the plan measures from the same cutoff the question asked with
    { id: '1HourOld00000000000000000000000001', name: MEDIA_NAME_PREFIX + 'h.mp4', appProperties: { kpMsg: '1' }, createdTime: iso(T0 - 60 * 60 * 1000) },
    { id: '1NoTime000000000000000000000000001', name: MEDIA_NAME_PREFIX + 'z.mp4', appProperties: { kpMsg: '1' } },
    null, 'junk'
  ];
  drive.store.delete(noName.id); drive.store.set(noName.id, { ...noName, appProperties: {} }); // not in the honest part of the list
  drive.store.delete(dressed.id); drive.store.set(dressed.id, { ...dressed, appProperties: { kpApp: 'kids-player' } });
  assert.equal(await dm.sweep(T0), 1);
  assert.deepEqual(drive.calls.filter((c) => c.method === 'DELETE').map((c) => c.path), ['/drive/v3/files/' + old.id]);
  assert.equal(drive.store.has(BACKUP), true);
  assert.equal(drive.store.has(dressed.id), true);
  assert.equal(drive.store.has(noName.id), true);
});

test('⚠ sweep: it removes NOTHING when it cannot learn which file is the backup, or what time it is', async () => {
  const seed = (drive) => drive.put(recording('1OldRecording000000000000000000001', 3 * MEDIA_KEEP_MS));
  for (const protectedIds of [async () => { throw new Error('IndexedDB is unreadable'); }, () => { throw new Error('sync'); }, async () => null, async () => undefined, async () => 'x', async () => ({})]) {
    let asked = 0;
    const { drive, dm } = setup({ protectedIds, getToken: async () => { asked += 1; return 'tok-1'; } });
    seed(drive);
    assert.equal(await dm.sweep(T0), 0);
    assert.equal(drive.calls.length, 0, 'not even the list is asked for');
    assert.equal(asked, 0, '…and nobody is asked for a token: NOTHING happens');
    assert.equal(drive.store.size, 1);
  }
  // an empty list is a real answer ("this device knows no backup") — the other conditions stand
  const none = setup({ protectedIds: async () => [] });
  seed(none.drive);
  assert.equal(await none.dm.sweep(T0), 1);
  // no trustworthy clock: Drive did not stamp our upload
  for (const noClock of [null, undefined, NaN, 0, 'now']) {
    let asked = 0;
    const { drive, dm } = setup({ getToken: async () => { asked += 1; return 'tok-1'; } });
    seed(drive);
    assert.equal(await dm.sweep(noClock), 0, String(noClock));
    assert.equal(drive.calls.length, 0);
    assert.equal(asked, 0);
  }
  const off = setup({ getToken: async () => null });
  seed(off.drive);
  assert.equal(await off.dm.sweep(T0), 0);
  assert.equal(off.drive.calls.length, 0);
});

test('sweep: a list it could not read removes nothing; a dead line stops it; only a real removal is counted', async () => {
  const many = (drive, n) => { for (let i = 0; i < n; i++) drive.put(recording('1Old' + String(i).padStart(30, '0'), (3 + i) * MEDIA_KEEP_MS)); };
  // a refusal that CARRIES a list is still a refusal: nothing in it is acted on
  const listed = JSON.stringify({ files: [0, 1, 2].map((i) => recording('1Old' + String(i).padStart(30, '0'), (3 + i) * MEDIA_KEEP_MS)) });
  for (const answer of [() => new Response('<html>', { status: 200 }), () => new Response('{"files":null}', { status: 200 }), () => new Response('{}', { status: 500 }),
    () => new Response(listed, { status: 500 }), () => new Response(listed, { status: 403 }), () => { throw new TypeError('fetch failed'); }]) {
    const { drive, dm } = setup();
    many(drive, 3);
    drive.intercept = (rec) => (rec.method === 'GET' ? answer() : null);
    assert.equal(await dm.sweep(T0), 0);
    assert.equal(drive.calls.filter((c) => c.method === 'DELETE').length, 0);
  }
  // the line dies on the second removal: the third is not attempted
  const a = setup();
  many(a.drive, 4);
  let n = 0;
  a.drive.intercept = (rec) => { if (rec.method === 'DELETE' && ++n === 2) throw new TypeError('fetch failed'); return null; };
  assert.equal(await a.dm.sweep(T0), 1);
  assert.equal(a.drive.calls.filter((c) => c.method === 'DELETE').length, 2);
  // the token dies: same
  const b = setup();
  many(b.drive, 4);
  let m = 0;
  b.drive.intercept = (rec) => (rec.method === 'DELETE' && ++m === 2 ? new Response('{}', { status: 401 }) : null);
  assert.equal(await b.dm.sweep(T0), 1);
  assert.equal(b.drive.calls.filter((c) => c.method === 'DELETE').length, 2);
  assert.equal(b.dropped.length, 1);
  // a file somebody else already removed (404) is not counted, and does not stop the rest
  const c = setup();
  many(c.drive, 3);
  let k = 0;
  c.drive.intercept = (rec) => (rec.method === 'DELETE' && ++k === 1 ? new Response('{}', { status: 404 }) : null);
  assert.equal(await c.dm.sweep(T0), 2);
  // capped per pass
  const d = setup();
  many(d.drive, MEDIA_SWEEP_MAX + 5);
  assert.equal(await d.dm.sweep(T0), MEDIA_SWEEP_MAX);
  assert.equal(d.drive.store.size, 5);
  assert.ok(d.timers.every((t) => t.cleared && t.ms === CALL_TIMEOUT_MS), 'list and removals are small calls');
});

/* ---------------- sealed files of another kind (the location point): the same door ---------------- */
const LOC = { tag: 'kpLoc', prefix: 'kids-player-loc-' };
const KINDS = { sealedKinds: { kpLoc: 'kids-player-loc-' } };
const LOC_NAME = (at, tok = 'abc123') => `kids-player-loc-${at}-${tok}.kploc`;
const locRec = (id, at, createdMs, over = {}) => ({
  id, name: LOC_NAME(at), mimeType: 'application/octet-stream', appProperties: { kpLoc: '1' }, createdTime: iso(createdMs), bytes: bytesOf(40), ...over
});
/** The fake Drive answers the location list query (only that one) from its store, newest first. */
function withLocList(drive, extra = []) {
  drive.intercept = async (rec) => {
    if (rec.path !== '/drive/v3/files' || rec.method !== 'GET' || !/kpLoc/.test(rec.query.q || '')) return null;
    rec.locList = true;
    if (rec.query.q !== "appProperties has { key='kpLoc' and value='1' } and trashed = false") return new Response('{}', { status: 400 });
    const hits = [...drive.store.values()].filter((f) => !f.trashed && f.appProperties && f.appProperties.kpLoc === '1')
      .map((f) => ({ id: f.id, name: f.name, createdTime: f.createdTime, size: String(f.bytes.length), appProperties: f.appProperties }));
    return new Response(JSON.stringify({ files: [...hits, ...extra] }), { status: 200 });
  };
}

test('a sealed point goes up as opaque bytes, tagged with its kind\'s tag ONLY, in one request — an unknown kind, a foreign name or bad bytes never reach the network', async () => {
  const { drive, dm } = setup(KINDS);
  for (const bad of [
    { ...LOC, tag: 'kpApp' }, { ...LOC, tag: 'kpMsg' }, { ...LOC, tag: 'kpPeek', prefix: 'kids-player-peek-' },
    { ...LOC, prefix: 'kids-player-' }, {}, null
  ]) assert.deepEqual(await dm.uploadSealedFile({ ...(bad || {}), name: LOC_NAME(T0), bytes: bytesOf(10) }), { ok: false, error: 'refused' }, JSON.stringify(bad));
  assert.deepEqual(await dm.uploadSealedFile({ ...LOC, name: 'kids-player-db.json', bytes: bytesOf(10) }), { ok: false, error: 'refused' });
  assert.deepEqual(await dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0) + '/x', bytes: bytesOf(10) }), { ok: false, error: 'refused' });
  assert.deepEqual(await dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0), bytes: new Uint8Array(0) }), { ok: false, error: 'empty' });
  assert.deepEqual(await dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0), bytes: 'text' }), { ok: false, error: 'empty' });
  assert.deepEqual(await dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0), bytes: bytesOf(64 * 1024 + 1) }), { ok: false, error: 'size' });
  assert.deepEqual(await dm.uploadSealedFile(), { ok: false, error: 'refused' });
  assert.equal(drive.calls.length, 0, 'nothing refused reached the network');

  const sealed = bytesOf(300, 4);
  const r = await dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0), bytes: sealed });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.at, T0, 'Drive\'s own stamp');
  const stored = drive.store.get(r.id);
  assert.deepEqual(stored.appProperties, { kpLoc: '1' }, 'the one tag, never the backup\'s, a recording\'s or a clip\'s');
  assert.equal(stored.mimeType, 'application/octet-stream');
  assert.ok(sameBytes(stored.bytes, sealed));
  assert.equal(drive.calls.length, 1, 'one request');
  const up = drive.calls[0];
  assert.equal(up.query.uploadType, 'multipart');
  assert.equal(up.parts.meta.parents, undefined, 'a point is not filed in the clips folder');
  assert.match(up.parts.mediaHeaders, /^Content-Type: application\/octet-stream$/);

  const off = setup({ ...KINDS, getToken: async () => null });
  assert.deepEqual(await off.dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0), bytes: sealed }), { ok: false, error: 'no-token' });
});

test('the sealed list is the kind\'s tag only, newest first with Drive\'s stamp — the backup, a clip or a file with any other property never passes — and a failed list is never an empty one', async () => {
  const { drive, dm } = setup(KINDS);
  drive.put(locRec('1LocOldaaaaaaaaaaaaaaaaaaaaa', T0 - 9000, T0 - 86400000));
  drive.put(locRec('1LocNewaaaaaaaaaaaaaaaaaaaaa', T0 - 1000, T0 - 3600000));
  // the backup named like a point and tagged like one too — it carries its own tags, so it is not one
  drive.put(locRec(BACKUP, T0 - 5000, T0 - 7200000, { appProperties: { kpLoc: '1', kpApp: 'kids-player', kpKind: 'db' } }));
  drive.put(locRec('1LocNamedWrongaaaaaaaaaaaaaa', T0, T0, { name: 'kids-player-peek-x.kpclip' }));
  withLocList(drive, [{ id: '1NoStampaaaaaaaaaaaaaaaaaaaa', name: LOC_NAME(T0 - 3), appProperties: { kpLoc: '1' } }]);
  const r = await dm.listSealedFiles(LOC);
  assert.equal(r.ok, true);
  assert.deepEqual(r.files.map((f) => [f.id, f.createdAt]), [
    ['1LocNewaaaaaaaaaaaaaaaaaaaaa', T0 - 3600000], ['1LocOldaaaaaaaaaaaaaaaaaaaaa', T0 - 86400000], ['1NoStampaaaaaaaaaaaaaaaaaaaa', null]
  ]);
  assert.equal(r.files[0].size, 40);
  const call = drive.calls.find((c) => c.locList);
  assert.equal(call.query.orderBy, 'createdTime desc');

  assert.deepEqual(await dm.listSealedFiles({ tag: 'kpApp', prefix: 'kids-player-loc-' }), { ok: false, files: [] });
  const broken = setup(KINDS);
  broken.drive.intercept = async () => new Response('<html>', { status: 200 });
  assert.deepEqual(await broken.dm.listSealedFiles(LOC), { ok: false, files: [] }, 'an unreadable answer is not an empty list');
  const dead = setup(KINDS);
  dead.drive.token = 'tok-dead';
  assert.deepEqual(await dead.dm.listSealedFiles(LOC), { ok: false, files: [] });
});

/** A paged, oldest-first kpLoc list: pages of `size` in Drive's createdTime order, a nextPageToken
 *  while more remain (`pages` counts the requests). */
function withPagedLocList(drive, size = 100) {
  drive.pages = 0;
  drive.intercept = async (rec) => {
    if (rec.path !== '/drive/v3/files' || rec.method !== 'GET' || !/kpLoc/.test(rec.query.q || '')) return null;
    rec.locList = true;
    drive.pages += 1;
    if (rec.query.orderBy !== 'createdTime') return new Response('{}', { status: 400 });
    if (!/nextPageToken/.test(rec.query.fields || '')) return new Response('{}', { status: 400 });
    const all = [...drive.store.values()].filter((f) => !f.trashed && f.appProperties && f.appProperties.kpLoc === '1')
      .sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime))
      .map((f) => ({ id: f.id, name: f.name, createdTime: f.createdTime, size: String(f.bytes.length), appProperties: f.appProperties }));
    const from = rec.query.pageToken ? Number(rec.query.pageToken.slice(1)) : 0;
    const files = all.slice(from, from + size);
    const body = { files };
    if (from + size < all.length) body.nextPageToken = 'p' + (from + size);
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

test('the sweep\'s list (oldestFirst) reads OLDEST first, paged, at most 5 pages of 100 — more than 100 old points are reached, and the backup is never in a delete', async () => {
  const { sweepLocationPoints } = await import('../www/js/locationsession.js');
  const { LOC_KEEP_MS, LOC_SWEEP_MAX } = await import('../www/js/locationlogic.js');
  const { drive, dm } = setup(KINDS);
  const id = (i) => ('1LocPt' + String(i).padStart(4, '0')).padEnd(28, 'a');
  // 130 recent points (newest-first, a page of 100 holds ONLY these), then 120 old ones
  for (let i = 0; i < 130; i++) drive.put(locRec(id(i), T0 - 1000 * i, T0 - 60000 * (i + 1)));
  for (let i = 130; i < 250; i++) drive.put(locRec(id(i), T0 - LOC_KEEP_MS - 1000 * i, T0 - LOC_KEEP_MS - 60000 * i));
  // the backup, older than all, tagged like a point too — it carries its own tags, so it is not one
  drive.put(locRec(BACKUP, T0 - LOC_KEEP_MS * 3, T0 - LOC_KEEP_MS * 3, { appProperties: { kpLoc: '1', kpApp: 'kids-player', kpKind: 'db' } }));
  withPagedLocList(drive);

  const listed = await dm.listSealedFiles({ ...LOC, oldestFirst: true });
  assert.equal(listed.ok, true);
  assert.equal(drive.pages, 3, 'every page up to the last');
  assert.equal(listed.files.length, 250);
  assert.equal(listed.files[0].id, id(249), 'the oldest first');
  assert.equal(listed.files.some((f) => f.id === BACKUP), false);

  const r = await sweepLocationPoints({
    protectedIds: async () => [BACKUP],
    listSealed: async (args) => { const x = await dm.listSealedFiles(args); if (!x.ok) throw new Error('list'); return x.files; },
    deleteSealed: (fid) => dm.deleteSealedFile({ ...LOC, id: fid }),
    now: () => T0
  });
  assert.deepEqual(r, { ok: true, removed: LOC_SWEEP_MAX });
  const dels = drive.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);
  const due = [];
  for (let i = 249; i > 249 - LOC_SWEEP_MAX; i--) due.push('/drive/v3/files/' + id(i));
  assert.deepEqual(dels, due, 'the OLDEST due points, oldest first — none of them in a newest-first page of 100');
  assert.ok(drive.store.has(id(0)), 'a recent point stays');
  assert.equal(drive.calls.some((c) => c.method !== 'GET' && c.path.includes(BACKUP)), false, 'the backup is never in a delete');
  assert.ok(drive.store.has(BACKUP));

  // the bound: never more than 5 pages, however many there are
  const many = setup(KINDS);
  for (let i = 0; i < 40; i++) many.drive.put(locRec(id(i), T0 - 1000 * i, T0 - 60000 * (i + 1)));
  withPagedLocList(many.drive, 5);
  const capped = await many.dm.listSealedFiles({ ...LOC, oldestFirst: true });
  assert.equal(many.drive.pages, 5);
  assert.equal(capped.files.length, 25);
  // a page that fails fails the whole list: never a partial one
  const half = setup(KINDS);
  for (let i = 0; i < 150; i++) half.drive.put(locRec(id(i), T0 - 1000 * i, T0 - 60000 * (i + 1)));
  withPagedLocList(half.drive);
  const inner = half.drive.intercept;
  half.drive.intercept = async (rec) => (rec.query && rec.query.pageToken ? new Response('{}', { status: 500 }) : inner(rec));
  assert.deepEqual(await half.dm.listSealedFiles({ ...LOC, oldestFirst: true }), { ok: false, files: [] });
  // the default stays the phone's history: one page, newest first
  const plain = setup(KINDS);
  withPagedLocList(plain.drive);
  await plain.dm.listSealedFiles(LOC);
  assert.equal(plain.drive.calls.find((c) => c.locList).query.orderBy, 'createdTime desc');
});

test('a sealed file comes back whole or not at all; a delete asks Drive what the id IS and refuses anything but the kind — the backup above all', async () => {
  const { drive, dm } = setup(KINDS);
  const id = '1LocDownaaaaaaaaaaaaaaaaaaaa';
  drive.put(locRec(id, T0, T0));
  const got = await dm.downloadSealedFile({ id, size: 40 });
  assert.equal(got.ok, true);
  assert.ok(sameBytes(got.bytes, drive.store.get(id).bytes));
  assert.equal((await dm.downloadSealedFile({ id, size: 39 })).ok, false);
  assert.equal((await dm.downloadSealedFile({ id: '../x' })).ok, false);

  drive.put(locRec(BACKUP, T0, T0, { appProperties: { kpLoc: '1', kpApp: 'kids-player', kpKind: 'db' } }));
  const clipId = '1ClipNotLocaaaaaaaaaaaaaaaaa';
  drive.put(locRec(clipId, T0, T0, { appProperties: { kpPeek: '1' } }));
  const before = drive.calls.length;
  assert.deepEqual(await dm.deleteSealedFile({ ...LOC, id: '../x' }), { ok: false, error: 'refused' });
  assert.deepEqual(await dm.deleteSealedFile({ tag: 'kpPeek', prefix: 'kids-player-peek-', id: clipId }), { ok: false, error: 'refused' });
  assert.equal(drive.calls.length, before, 'refused before the network');
  assert.deepEqual(await dm.deleteSealedFile({ ...LOC, id: BACKUP }), { ok: false, error: 'refused' });
  assert.deepEqual(await dm.deleteSealedFile({ ...LOC, id: clipId }), { ok: false, error: 'refused' });
  assert.equal(drive.store.has(BACKUP), true, 'the backup is never deleted, whatever a plan said');
  assert.equal(drive.store.has(clipId), true);
  assert.equal(drive.calls.filter((c) => c.method === 'DELETE').length, 0);
  assert.deepEqual(await dm.deleteSealedFile({ ...LOC, id }), { ok: true });
  assert.equal(drive.store.has(id), false);
  assert.deepEqual(await dm.deleteSealedFile({ ...LOC, id }), { ok: false, error: 'refused' }, 'a file that is gone is not deleted twice');
});

test('the sealed kinds are a closed table handed in once: a kind may not reuse a recording\'s or a clip\'s tag or prefix, and a door built without one touches nothing', async () => {
  assert.deepEqual(readSealedKinds({ kpLoc: 'kids-player-loc-' }), { kpLoc: 'kids-player-loc-' });
  assert.ok(Object.isFrozen(readSealedKinds({ kpLoc: 'kids-player-loc-' })));
  for (const bad of [
    { kpMsg: 'kids-player-loc-' }, { kpPeek: 'kids-player-loc-' }, { kpPeekFolder: 'kids-player-loc-' },
    { kpLoc: 'kids-player-message-' }, { kpLoc: 'kids-player-peek-' }, { kpLoc: 'kids-player-' },
    { kpLoc: 'loc-' }, { kpLoc: 7 }, { 'kp Loc': 'kids-player-loc-' }, { loc: 'kids-player-loc-' }
  ]) assert.deepEqual(readSealedKinds(bad), {}, JSON.stringify(bad));
  assert.deepEqual(readSealedKinds({ kpLoc: 'kids-player-loc-', kpLoc2: 'kids-player-loc-' }), { kpLoc: 'kids-player-loc-' }, 'one prefix, one kind');
  for (const junk of [null, undefined, 'x', [], 7]) assert.deepEqual(readSealedKinds(junk), {});

  const { drive, dm } = setup();
  assert.deepEqual(await dm.uploadSealedFile({ ...LOC, name: LOC_NAME(T0), bytes: bytesOf(10) }), { ok: false, error: 'refused' });
  assert.deepEqual(await dm.listSealedFiles(LOC), { ok: false, files: [] });
  assert.deepEqual(await dm.deleteSealedFile({ ...LOC, id: '1LocDownaaaaaaaaaaaaaaaaaaaa' }), { ok: false, error: 'refused' });
  assert.equal(drive.calls.length, 0, 'a door with no kinds sends nothing');
});
