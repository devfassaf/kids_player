// medialogic.js — the pure half of "a recorded message from the parent" (v1.2.0).
//
// What is pinned here: which file a parent may send, what goes into the family's Drive
// with it, which file a tablet will agree to PLAY because a command named it, what each
// answer of Drive means — and, above all, which files the retention sweep may DELETE in
// the Drive that also holds the family's backup. Every reader is fed junk as well as the
// happy value: half of these run on what a server answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as M from '../www/js/medialogic.js';
import {
  MEDIA_MAX_BYTES, MEDIA_ONE_REQUEST_MAX, MEDIA_KEEP_MS, MEDIA_SWEEP_MAX, MEDIA_ANSWER_WAIT_MS, MEDIA_DECODE_WAIT_MS,
  MEDIA_TRANSFER_BASE_MS, MEDIA_TRANSFER_FLOOR_BPS, mediaTransferTimeoutMs,
  MEDIA_NAME_PREFIX, MEDIA_TAG_KEY, MEDIA_TAG_VALUE,
  isDriveId, mediaKind, mediaMime, mediaAccept, mediaSizeText, mediaSendRefusal, mediaChosenText, mediaKeptAfterSend, mediaCardFocus,
  mediaFileName, mediaMetadata, multipartEnds, isUploadSession, readUploadResult, mediaErrorText,
  readMediaInfo, mediaRefusal, mediaFirstAnswer, mediaLoadedPhase, mediaShownKind, mediaCardView, mediaPhaseOn,
  sweepCutoff, sweepQuery, readSweepList, retentionPlan
} from '../www/js/medialogic.js';
import { COMMANDS, ACK_CODES, makeCommand, refusalText } from '../www/js/remotelogic.js';
import { deriveFamily, newFamilyKey, seal, PAD_BLOCK } from '../www/js/remotecrypto.js';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345'; // the shape of a real Drive id (33 chars)
const ID2 = '1ZyXwVuTsRqPoNmLkJiHgFeDcBa987654';
const BACKUP = '1BackupBackupBackupBackupBackup00';
const T0 = Date.UTC(2026, 11, 23, 10, 15, 30);
const iso = (ms) => new Date(ms).toISOString();
const video = (over = {}) => ({ name: 'VID_20261223_101530.mp4', type: 'video/mp4', size: 3 * 1024 * 1024, ...over });
const rec = (over = {}) => ({
  id: ID, name: MEDIA_NAME_PREFIX + 'video-20261220-080000.mp4', createdTime: iso(T0 - 3 * MEDIA_KEEP_MS),
  appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }, ...over
});

test('the module imports nothing — every rule in it runs in node, and none of them can reach a device', () => {
  const src = readFileSync(fileURLToPath(new URL('../www/js/medialogic.js', import.meta.url)), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bimport\b/.test(code), false, 'medialogic.js must stay import-free');
  assert.equal(/\bfetch\(|document\.|window\.|navigator\./.test(code), false, 'and must not touch the page');
});

test('the limits agree with each other, and a recording does not carry the backup\'s tag', () => {
  assert.ok(MEDIA_ONE_REQUEST_MAX < MEDIA_MAX_BYTES, 'a file can be past the one-request size and still be sendable');
  assert.equal(MEDIA_ONE_REQUEST_MAX, 5 * 1024 * 1024, 'Drive\'s own guidance for a one-request upload');
  assert.equal(MEDIA_KEEP_MS, 24 * 60 * 60 * 1000);
  assert.ok(MEDIA_SWEEP_MAX >= 1 && MEDIA_SWEEP_MAX <= 100, 'one page of the list, at most');
  assert.ok(MEDIA_ANSWER_WAIT_MS >= 1000);
  // a player that says nothing about bytes it already holds is given longer than the phone
  // is made to wait for its answer — and not for ever: the card must end up with a button
  assert.ok(MEDIA_DECODE_WAIT_MS > MEDIA_ANSWER_WAIT_MS, 'the silent-player wait is the longer of the two');
  assert.ok(MEDIA_DECODE_WAIT_MS <= 60 * 1000, 'a card never waits for a silent player for minutes');
  // the backup is FOUND by searching for kpApp: a recording that carried it would be in that search
  assert.notEqual(MEDIA_TAG_KEY, 'kpApp');
  assert.notEqual(MEDIA_TAG_KEY, 'kpKind');
  assert.ok(!'kids-player-db.json'.startsWith(MEDIA_NAME_PREFIX), 'the backup\'s name is not a recording\'s name');
  // the tag and the name are a WIRE FORMAT: what a tablet on one version reads on a file a
  // phone on another version uploaded, and what the sweep finds last week's recordings by
  assert.equal(MEDIA_TAG_KEY, 'kpMsg');
  assert.equal(MEDIA_TAG_VALUE, '1');
  assert.equal(MEDIA_NAME_PREFIX, 'kids-player-message-');
});

test('isDriveId: only what can sit in a URL path as one segment', () => {
  for (const ok of [ID, ID2, 'a'.repeat(10), 'A_b-9'.repeat(20)]) assert.equal(isDriveId(ok), true, ok);
  for (const bad of [
    '', 'short', 'a'.repeat(9), 'a'.repeat(101), ID + '/x', '../' + ID, ID + '?alt=media', ID + '#', ID + ' ', ' ' + ID,
    ID + '\n', ID.slice(0, 12) + '.' + ID.slice(12), ID.slice(0, 12) + '%2F' + ID.slice(12), null, undefined, 42, {}, [ID]
  ]) assert.equal(isDriveId(bad), false, JSON.stringify(bad));
});

test('the `media` command and the Drive layer agree on what a file id is', () => {
  const read = (file) => COMMANDS.media.read({ file, auto: true }).ok;
  const same = [
    ID, ID2, 'a'.repeat(10), 'a'.repeat(100), 'A_b-9'.repeat(20), 'a-b_c-d_e-f', '-'.repeat(10), '_'.repeat(10), '0123456789',
    'a'.repeat(9), 'a'.repeat(101), ID + '/x', '../' + ID, ID + '?x', '', ' ' + ID, ID + '\n', 'x\n' + ID, ID + '\n' + ID,
    ID.slice(0, 12) + '.' + ID.slice(12), 1234567890123, [ID], { toString: () => ID }, null, undefined
  ];
  for (const s of same) assert.equal(read(s), isDriveId(s), 'the two checks disagree on ' + JSON.stringify(s));
  assert.equal(same.filter((s) => isDriveId(s)).length, 9, 'the samples must hold both kinds, or agreeing on them proves nothing');
  assert.deepEqual(COMMANDS.media.read({ file: ID, auto: true }), { ok: true, value: { file: ID, auto: true } });
  assert.deepEqual(COMMANDS.media.read({ file: ID }), { ok: true, value: { file: ID, auto: false } }, 'playing at once is asked for, never assumed');
  assert.deepEqual(COMMANDS.media.read({ file: ID, auto: 'yes' }).value, { file: ID, auto: false });
  assert.deepEqual(COMMANDS.media.read({ file: ID, auto: true, url: 'https://evil.example/x.mp4', kind: 'video' }).value, { file: ID, auto: true },
    'nothing but the name and the one switch travels: a command cannot point a tablet at an address');
  for (const junk of [null, undefined, 'x', 7, [], {}, { file: 7 }, { file: null }, { url: 'https://x' }]) assert.equal(COMMANDS.media.read(junk).ok, false);
  assert.equal(COMMANDS.media.ttl, COMMANDS.say.ttl, 'a recorded message lives as long as a written one');
  assert.equal(COMMANDS.media.dedup, 0, 'every send is a NEW file, so no window could join two sends — and the list of windows must not promise one');
});

test('the longest `media` command still seals into ONE padding block — its size does not give it away', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  const cmd = makeCommand('media', { file: 'a'.repeat(100), auto: false }, { at: 1766200000000, from: 'dparentphone00000001', dedupSec: 3600 });
  assert.ok(cmd);
  assert.ok(new TextEncoder().encode(JSON.stringify(cmd)).length <= PAD_BLOCK, 'the plaintext fits one block');
  const short = await seal(encKey, 'a', makeCommand('pause', null, { at: 1766200000000, from: 'dparentphone00000001' }));
  assert.equal((await seal(encKey, 'a', cmd)).c.length, short.c.length);
});

test('mediaKind / mediaMime: the file\'s TYPE decides, its extension only when the type says nothing', () => {
  assert.equal(mediaKind('video/mp4', 'x.mp4'), 'video');
  assert.equal(mediaKind('audio/mpeg', 'x.mp3'), 'audio');
  assert.equal(mediaKind('VIDEO/MP4; codecs="avc1"', ''), 'video', 'parameters and case are not the type');
  assert.equal(mediaMime('VIDEO/MP4; codecs="avc1"', ''), 'video/mp4');
  assert.equal(mediaKind('application/ogg', 'x.ogg'), 'audio');
  assert.equal(mediaMime('application/ogg', 'x.ogg'), 'audio/ogg');
  // a picker that does not know the file: '' or octet-stream — then, and only then, the name
  for (const blank of ['', 'application/octet-stream', null, undefined, 7]) {
    assert.equal(mediaKind(blank, 'clip.MOV'), 'video', String(blank));
    assert.equal(mediaMime(blank, 'clip.MOV'), 'video/quicktime', String(blank));
    assert.equal(mediaKind(blank, 'note.m4a'), 'audio');
    assert.equal(mediaMime(blank, 'note.m4a'), 'audio/mp4');
    assert.equal(mediaKind(blank, 'notes.txt'), null);
    assert.equal(mediaMime(blank, 'notes.txt'), null);
    assert.equal(mediaKind(blank, 'mp4'), null, 'a name that IS an extension has none');
    assert.equal(mediaKind(blank, '.mp4'), null, '…with a dot in front of it or without');
    assert.equal(mediaKind(blank, 'clip.'), null);
    assert.equal(mediaKind(blank, ''), null);
    assert.equal(mediaKind(blank, 'holiday.2026.mp4'), 'video', 'the LAST dot is the extension');
    assert.equal(mediaMime(blank, 'holiday.2026.mp4'), 'video/mp4');
    assert.equal(mediaKind(blank, 'constructor'), null);
    // inherited names are not extensions (lower-case ones: the extension is lower-cased first)
    for (const inherited of ['x.constructor', 'x.__proto__', 'x.toString']) {
      assert.equal(mediaKind(blank, inherited), null, inherited);
      assert.equal(mediaMime(blank, inherited), null, inherited);
    }
  }
  // a name is a string, or it is no name
  for (const notName of [['clip.mp4'], { toString: () => 'clip.mp4' }, 7, null, undefined]) {
    assert.equal(mediaKind('', notName), null);
    assert.equal(mediaMime('', notName), null);
  }
  // padding around the type is not the type
  assert.equal(mediaMime('  audio/webm ;codecs=opus', ''), 'audio/webm');
  assert.equal(mediaKind('  audio/webm ;codecs=opus', ''), 'audio');
  // a REAL type that is not media wins over a media-looking name
  for (const other of ['image/jpeg', 'application/pdf', 'text/html', 'application/json']) {
    assert.equal(mediaKind(other, 'holiday.mp4'), null, other);
    assert.equal(mediaMime(other, 'holiday.mp4'), null, other);
  }
  // a type is written into a request HEADER: nothing that could break out of one is a type
  for (const bad of ['video/mp4\r\nX-Evil: 1', 'X-Evil: 1\r\nvideo/mp4', 'x-video/mp4', 'application/video/mp4', 'video/', 'video/ mp4', 'video/mp4 x', 'audio/' + 'a'.repeat(80)]) {
    assert.equal(mediaMime(bad, 'x.bin'), null, JSON.stringify(bad));
    assert.equal(mediaKind(bad, 'x.bin'), null, JSON.stringify(bad));
  }
});

test('the extension table: what a file the picker could not name a type for is taken for, and the type it is uploaded under', () => {
  const table = {
    mp4: ['video', 'video/mp4'], m4v: ['video', 'video/mp4'], mov: ['video', 'video/quicktime'], webm: ['video', 'video/webm'],
    mkv: ['video', 'video/x-matroska'], '3gp': ['video', 'video/3gpp'],
    m4a: ['audio', 'audio/mp4'], mp3: ['audio', 'audio/mpeg'], aac: ['audio', 'audio/aac'], ogg: ['audio', 'audio/ogg'],
    oga: ['audio', 'audio/ogg'], opus: ['audio', 'audio/ogg'], wav: ['audio', 'audio/wav'], amr: ['audio', 'audio/amr'],
    '3ga': ['audio', 'audio/3gpp'], flac: ['audio', 'audio/flac']
  };
  for (const [ext, [kind, mime]] of Object.entries(table)) {
    for (const name of ['rec.' + ext, 'REC.' + ext.toUpperCase()]) {
      assert.equal(mediaKind('', name), kind, name);
      assert.equal(mediaMime('', name), mime, name);
    }
    assert.ok(mime.startsWith(kind + '/'), ext + ': the type it travels under says what it is');
    assert.deepEqual(mediaAccept({ name: 'rec.' + ext, type: 'application/octet-stream', size: 5 }), { ok: true, kind, mime, size: 5 });
    assert.ok(mediaFileName(kind, T0, 'rec.' + ext).endsWith('.' + ext), ext + ' keeps its extension in Drive');
  }
  // what is not in the table is not sent on its name alone
  for (const ext of ['txt', 'jpg', 'png', 'pdf', 'html', 'json', 'exe', 'apk', 'zip']) {
    assert.equal(mediaKind('', 'file.' + ext), null, ext);
    assert.equal(mediaMime('', 'file.' + ext), null, ext);
  }
});

test('mediaAccept: a video or a recording, not empty, not past the limit', () => {
  assert.deepEqual(mediaAccept(video()), { ok: true, kind: 'video', mime: 'video/mp4', size: 3 * 1024 * 1024 });
  assert.deepEqual(mediaAccept({ name: 'note.m4a', type: '', size: 10.9 }), { ok: true, kind: 'audio', mime: 'audio/mp4', size: 10 });
  assert.deepEqual(mediaAccept(video({ size: MEDIA_MAX_BYTES })).ok, true, 'exactly the limit is inside it');
  assert.deepEqual(mediaAccept(video({ size: MEDIA_MAX_BYTES + 1 })), { ok: false, error: 'size' });
  for (const empty of [0, -1, NaN, null, undefined, 'x', Infinity]) assert.deepEqual(mediaAccept(video({ size: empty })), { ok: false, error: 'empty' }, String(empty));
  assert.deepEqual(mediaAccept({ name: 'a.jpg', type: 'image/jpeg', size: 10 }), { ok: false, error: 'type' });
  assert.deepEqual(mediaAccept({ name: 'a.jpg', type: 'image/jpeg', size: 0 }), { ok: false, error: 'type' }, 'what it IS is said before how large');
  for (const junk of [null, undefined, 'file', 7, []]) assert.deepEqual(mediaAccept(junk), { ok: false, error: 'type' });
});

test('mediaSendRefusal: the press goes ahead only with a sendable file AND a device that is there', () => {
  assert.equal(mediaSendRefusal({ file: video(), online: true }), null);
  assert.equal(mediaSendRefusal({ file: null, online: true }), 'none');
  assert.equal(mediaSendRefusal({ online: true }), 'none');
  assert.equal(mediaSendRefusal(), 'none');
  assert.equal(mediaSendRefusal({ file: video({ size: MEDIA_MAX_BYTES + 1 }), online: true }), 'size');
  assert.equal(mediaSendRefusal({ file: video({ type: 'image/png', name: 'a.png' }), online: false }), 'type', 'the file is said first: it is the thing the parent can fix');
  assert.equal(mediaSendRefusal({ file: video(), online: false }), 'offline');
  for (const notTrue of [undefined, null, 1, 'true', {}]) assert.equal(mediaSendRefusal({ file: video(), online: notTrue }), 'offline', 'only a real "connected" uploads');
});

test('mediaKeptAfterSend: the sent recording leaves — and one chosen while it was on its way is never dropped unsent', () => {
  const a = video({ name: 'a.mp4' });
  const b = video({ name: 'b.mp4' });
  assert.equal(mediaKeptAfterSend({ sent: true, sentFile: a, chosen: a }), null, 'sent: the next press must not send it again');
  assert.equal(mediaKeptAfterSend({ sent: false, sentFile: a, chosen: a }), a, 'not sent: it stays chosen, and the line under the buttons says why');
  // ⚠ the review's finding: the parent chose ANOTHER recording while the first was uploading
  assert.equal(mediaKeptAfterSend({ sent: true, sentFile: a, chosen: b }), b, 'the first went through — and the second was dropped unsent');
  assert.equal(mediaKeptAfterSend({ sent: false, sentFile: a, chosen: b }), b, 'the first failed — the line must name the one that IS chosen');
  // the device's card was rebuilt meanwhile (its line says nothing is chosen): nothing is put back behind it
  assert.equal(mediaKeptAfterSend({ sent: false, sentFile: a, chosen: null }), null);
  assert.equal(mediaKeptAfterSend({ sent: true, sentFile: a, chosen: null }), null);
  // only a real "sent" lets a recording go
  for (const notTrue of [undefined, null, 1, 'true', {}]) assert.equal(mediaKeptAfterSend({ sent: notTrue, sentFile: a, chosen: a }), a, String(notTrue));
  assert.equal(mediaKeptAfterSend(), null);
  assert.equal(mediaKeptAfterSend({}), null);
});

test('mediaTransferTimeoutMs: a transfer is given the time its SIZE needs on a slow line — not one fixed wait', () => {
  assert.equal(MEDIA_TRANSFER_BASE_MS, 2 * 60 * 1000);
  assert.equal(MEDIA_TRANSFER_FLOOR_BPS, 64 * 1024);
  assert.equal(mediaTransferTimeoutMs(64 * 1024), MEDIA_TRANSFER_BASE_MS + 1000, 'one second of the slow line');
  assert.equal(mediaTransferTimeoutMs(1), MEDIA_TRANSFER_BASE_MS + 1, 'rounded UP: never a wait shorter than the line needs');
  // ⚠ the review's finding: a full-size recording on a 1 Mbit/s uplink takes ~9 minutes —
  // a fixed five cut it, and a cut upload starts again from nothing
  const full = mediaTransferTimeoutMs(MEDIA_MAX_BYTES);
  assert.ok(full >= (MEDIA_MAX_BYTES / (125 * 1000)) * 1000, 'a full-size recording must fit a 1 Mbit/s line');
  assert.ok(full <= 30 * 60 * 1000, '…and a transfer that STALLS is still cut within half an hour');
  assert.ok(mediaTransferTimeoutMs(MEDIA_ONE_REQUEST_MAX) < full, 'a small recording is not made to wait as long as a large one');
  assert.equal(mediaTransferTimeoutMs(MEDIA_MAX_BYTES * 10), full, 'a size past the limit is given the limit\'s wait — the bound stays a bound');
  // a size nobody can read gets the LONGEST wait: too long delays bad news, too short cuts
  // a recording that was arriving
  for (const junk of [undefined, null, '', '1000', NaN, 0, -5, Infinity, true, {}]) assert.equal(mediaTransferTimeoutMs(junk), full, String(junk));
});

test('the sentences: every reason has one, an unknown reason has the generic one, none is a raw code', () => {
  const keys = ['type', 'empty', 'size', 'no-token', 'auth', 'quota', 'network', 'offline', 'none'];
  const seen = new Set();
  for (const k of keys) {
    const t = mediaErrorText(k);
    assert.ok(/[֐-׿]/.test(t), k + ' is said in Hebrew');
    assert.equal(t.includes(k), false, 'the code itself is never shown: ' + k);
    assert.equal(seen.has(t), false, 'two reasons must not read the same: ' + k);
    seen.add(t);
  }
  const generic = mediaErrorText('refused');
  assert.equal(seen.has(generic), false);
  for (const junk of [undefined, null, '', 'toString', 'constructor', 7, {}]) assert.equal(mediaErrorText(junk), generic, String(junk));
  assert.ok(mediaErrorText('size').includes('64MB'), 'the limit the parent is told is the limit that is enforced');
  assert.equal(MEDIA_MAX_BYTES, 64 * 1024 * 1024);
});

test('mediaSizeText and mediaChosenText: what the parent reads under the picker', () => {
  assert.equal(mediaSizeText(640 * 1024), '640KB');
  assert.equal(mediaSizeText(1), '1KB', 'never "0KB" for a file that has bytes');
  assert.equal(mediaSizeText(1024 * 1024), '1MB');
  assert.equal(mediaSizeText(3.44 * 1024 * 1024), '3.4MB');
  for (const junk of [0, -5, NaN, null, undefined, 'x']) assert.equal(mediaSizeText(junk), '');
  const v = mediaChosenText(video());
  assert.equal(v.kind, '');
  assert.ok(v.text.includes('סרטון') && v.text.includes('3MB'));
  const a = mediaChosenText({ name: 'n.m4a', type: 'audio/mp4', size: 2048 });
  assert.ok(a.text.includes('הקלטת קול') && a.text.includes('2KB'));
  assert.deepEqual(mediaChosenText(video({ size: MEDIA_MAX_BYTES + 1 })), { text: mediaErrorText('size'), kind: 'err' });
  assert.deepEqual(mediaChosenText(null), { text: mediaErrorText('type'), kind: 'err' });
});

test('mediaFileName / mediaMetadata: a recording is named for what it is, and tagged as a recording ONLY', () => {
  assert.equal(mediaFileName('video', T0, 'VID_1.mp4'), MEDIA_NAME_PREFIX + 'video-20261223-101530.mp4');
  assert.equal(mediaFileName('audio', T0, 'note.M4A'), MEDIA_NAME_PREFIX + 'audio-20261223-101530.m4a');
  assert.equal(mediaFileName('video', T0, 'x.exe'), MEDIA_NAME_PREFIX + 'video-20261223-101530.mp4', 'an unknown extension is not copied');
  assert.equal(mediaFileName('audio', T0, ''), MEDIA_NAME_PREFIX + 'audio-20261223-101530.m4a');
  assert.equal(mediaFileName('video', T0, '../../etc/passwd'), MEDIA_NAME_PREFIX + 'video-20261223-101530.mp4', 'nothing of the phone\'s file name travels');
  assert.equal(mediaFileName('weird', T0, 'a.mp3'), MEDIA_NAME_PREFIX + 'audio-20261223-101530.mp3', 'anything that is not a video is filed as audio');
  for (const junk of [NaN, null, undefined, 'x', -5, 0]) assert.equal(mediaFileName('video', junk, 'a.mp4'), MEDIA_NAME_PREFIX + 'video-19700101-000000.mp4', String(junk));
  const meta = mediaMetadata({ kind: 'video', mime: 'video/mp4', name: 'VID_1.mp4', at: T0 });
  assert.deepEqual(meta, {
    name: MEDIA_NAME_PREFIX + 'video-20261223-101530.mp4', mimeType: 'video/mp4', appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }
  });
  assert.deepEqual(Object.keys(meta.appProperties), [MEDIA_TAG_KEY], 'no kpApp, no kpKind: the backup search must never see a recording');
  assert.ok(meta.name.startsWith(MEDIA_NAME_PREFIX));
});

test('multipartEnds: the opaque type is the SEALED clip\'s alone — a recording is still a video or an audio, whatever the caller says', () => {
  const meta = { name: 'kids-player-peek-x.kpclip' };
  const b = 'kp' + '0123456789abcdef'.repeat(2);
  assert.equal(M.OPAQUE_MIME, 'application/octet-stream');
  assert.ok(M.multipartEnds(meta, M.OPAQUE_MIME, b, { opaque: true }), 'sealed bytes go up as the opaque type');
  assert.equal(M.multipartEnds(meta, M.OPAQUE_MIME, b), null, 'a recording (no option) is never the opaque type');
  assert.equal(M.multipartEnds(meta, M.OPAQUE_MIME, b, { opaque: false }), null);
  assert.equal(M.multipartEnds(meta, M.OPAQUE_MIME, b, { opaque: 'yes' }), null, 'only a literal true opens the rule');
  assert.equal(M.multipartEnds(meta, 'video/mp4', b, { opaque: true }), null, 'sealed bytes are never sent as a video');
  assert.match(M.multipartEnds(meta, 'video/mp4', b, null).contentType, /^multipart\/related; boundary=/, 'junk options read as none');
});

test('multipartEnds: the two text ends of a one-request upload — and no header can be forged through them', () => {
  const meta = { name: 'n', mimeType: 'video/mp4', appProperties: { kpMsg: '1' } };
  const b = 'kp' + '0123456789abcdef'.repeat(2);
  const e = multipartEnds(meta, 'video/mp4', b);
  assert.equal(e.contentType, 'multipart/related; boundary=' + b);
  assert.equal(e.head, `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: video/mp4\r\n\r\n`);
  assert.equal(e.tail, `\r\n--${b}--`);
  for (const bad of ['short', 'a'.repeat(61), b + '\r\n', b + ' x', 'kp-' + 'a'.repeat(20), '', null, 7, [b], { toString: () => b }]) {
    assert.equal(multipartEnds(meta, 'video/mp4', bad), null, 'boundary ' + JSON.stringify(bad));
  }
  for (const bad of ['video/mp4\r\nX: 1', 'X: 1\r\nvideo/mp4', 'x-video/mp4', 'video/mp4;x', 'video/mp4; codecs=avc1', 'text/html', '', null, 'video/', ['video/mp4'], { toString: () => 'video/mp4' }]) {
    assert.equal(multipartEnds(meta, bad, b), null, 'type ' + JSON.stringify(bad));
  }
  assert.ok(multipartEnds(meta, 'audio/ogg', b).head.endsWith(`\r\n--${b}\r\nContent-Type: audio/ogg\r\n\r\n`), 'the media part carries the type it was GIVEN');
  for (const bad of [null, 'meta', 7, []]) assert.equal(multipartEnds(bad, 'video/mp4', b), null);
});

test('isUploadSession: the bytes go only to Drive\'s own upload endpoint', () => {
  const ok = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=AbC-123_x';
  assert.equal(isUploadSession(ok), true);
  for (const bad of [
    'http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=x',
    'https://www.googleapis.com.evil.example/upload/drive/v3/files?upload_id=x',
    'https://evil.example/upload/drive/v3/files?upload_id=x',
    'https://www.googleapis.com/upload/drive/v3/files/../../x?upload_id=x',
    'https://www.googleapis.com/drive/v3/files?upload_id=x',
    'https://www.googleapis.com/upload/drive/v3/files',
    'https://evil.example/?next=' + ok,
    ok + ' x', ok + '\n', ok + 'a'.repeat(2000), '', null, undefined, 7, { toString: () => ok }, [ok], new String(ok)
  ]) assert.equal(isUploadSession(bad), false, String(bad).slice(0, 90));
});

test('readUploadResult: done, and each way of not being done', () => {
  assert.deepEqual(readUploadResult(200, { id: ID, createdTime: iso(T0) }), { ok: true, id: ID, at: T0 });
  assert.deepEqual(readUploadResult(201, { id: ID, createdTime: iso(T0) }), { ok: true, id: ID, at: T0 });
  for (const noClock of [undefined, null, '', 'yesterday', 7, {}, '1969-12-31T23:59:59.000Z', '1970-01-01T00:00:00.000Z']) {
    assert.deepEqual(readUploadResult(200, { id: ID, createdTime: noClock }), { ok: true, id: ID, at: null }, 'uploaded — just with no clock to sweep by: ' + String(noClock));
  }
  for (const bad of [null, undefined, 'ok', [], {}, { id: 'short' }, { id: ID + '/x' }, { id: 7 }]) {
    assert.deepEqual(readUploadResult(200, bad), { ok: false, error: 'refused' }, 'a 200 without a file id is not an upload: ' + JSON.stringify(bad));
  }
  assert.deepEqual(readUploadResult(204, { id: ID }), { ok: false, error: 'refused' });
  assert.deepEqual(readUploadResult(0, null), { ok: false, error: 'network' });
  assert.deepEqual(readUploadResult(401, { error: { message: 'Invalid Credentials' } }), { ok: false, error: 'auth' });
  assert.deepEqual(readUploadResult(403, { error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'x' } }), { ok: false, error: 'quota' });
  assert.deepEqual(readUploadResult(403, { error: { message: 'The user\'s Drive storage quota has been exceeded.' } }), { ok: false, error: 'quota' });
  assert.deepEqual(readUploadResult(403, { error: { errors: [{ reason: 'insufficientPermissions' }], message: 'no' } }), { ok: false, error: 'refused' });
  // ⚠ the review's finding: a RATE limit is a 403 too, and its own message speaks of a
  // "quota" — a parent was told there is no room in a Drive that has plenty
  const RATE = 'User Rate Limit Exceeded. Rate of requests for user exceed configured project quota.';
  for (const reason of ['userRateLimitExceeded', 'rateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded']) {
    assert.deepEqual(readUploadResult(403, { error: { errors: [{ domain: 'usageLimits', reason }], message: RATE } }), { ok: false, error: 'refused' }, reason + ' is not "no room"');
  }
  assert.deepEqual(readUploadResult(403, { error: { message: RATE } }), { ok: false, error: 'refused' }, 'a "quota" in a message that names no reason is still not storage');
  // Drive said WHY, and it was not storage: the reason wins over whatever the message says
  assert.deepEqual(readUploadResult(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }], message: 'The user\'s Drive storage quota has been exceeded.' } }), { ok: false, error: 'refused' });
  // …and among several reasons, storage counts
  assert.deepEqual(readUploadResult(403, { error: { errors: [{ reason: 'forbidden' }, { reason: 'storageQuotaExceeded' }] } }), { ok: false, error: 'quota' });
  for (const junk of [null, 'quota', { error: 'quota' }, { error: { errors: 'quota' } }, { error: { errors: [null, 7, { reason: 7 }] } }]) {
    assert.deepEqual(readUploadResult(403, junk), { ok: false, error: 'refused' }, JSON.stringify(junk));
  }
  // a message with no reason is read whatever its capitals…
  assert.deepEqual(readUploadResult(403, { error: { message: 'Drive Storage Quota Exceeded' } }), { ok: false, error: 'quota' });
  // …and an answer whose reasons cannot be READ names no reason: then, and only then, the message counts
  for (const errors of [[{}], [null], [{ reason: 7 }], [{ reason: '' }], 'storageQuotaExceeded']) {
    assert.deepEqual(readUploadResult(403, { error: { errors, message: 'The user\'s Drive storage quota has been exceeded.' } }), { ok: false, error: 'quota' }, JSON.stringify(errors));
  }
  assert.deepEqual(readUploadResult(500, { error: { message: 'quota' } }), { ok: false, error: 'refused' });
  for (const status of [400, 404, 429, 500, 503]) {
    assert.deepEqual(readUploadResult(status, { error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'The user\'s Drive storage quota has been exceeded.' } }),
      { ok: false, error: 'refused' }, 'only a 403 is the family\'s storage: ' + status);
  }
  assert.deepEqual(readUploadResult(404, null), { ok: false, error: 'refused' });
});

const meta = (over = {}) => ({ id: ID, mimeType: 'video/mp4', size: '1048576', trashed: false, appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }, ...over });

test('readMediaInfo: a recording this feature made — and nothing else this app can read', () => {
  assert.deepEqual(readMediaInfo(200, meta()), { state: 'ok', info: { id: ID, kind: 'video', mime: 'video/mp4', size: 1048576 } });
  assert.deepEqual(readMediaInfo(200, meta({ mimeType: 'audio/mp4', size: 2048.7 })).info, { id: ID, kind: 'audio', mime: 'audio/mp4', size: 2048 });
  assert.deepEqual(readMediaInfo(200, meta({ size: String(MEDIA_MAX_BYTES) })).state, 'ok');
  assert.deepEqual(readMediaInfo(200, meta({ mimeType: 'VIDEO/MP4; codecs="avc1"' })).info, { id: ID, kind: 'video', mime: 'video/mp4', size: 1048576 },
    'the type is read the way a picked file\'s is — and it is the CLEAN one that goes on');
  // GONE: a 404, or in the trash
  assert.deepEqual(readMediaInfo(404, null), { state: 'absent' });
  assert.deepEqual(readMediaInfo(404, { error: { message: 'File not found' } }), { state: 'absent' });
  assert.deepEqual(readMediaInfo(200, meta({ trashed: true })), { state: 'absent' });
  // COULD NOT ASK — never "not there"
  for (const status of [0, 401, 403, 429, 500, 503, 302]) assert.deepEqual(readMediaInfo(status, meta()), { state: 'unreadable' }, String(status));
  for (const body of [null, undefined, '<html>sign in</html>', 7, [meta()]]) assert.deepEqual(readMediaInfo(200, body), { state: 'unreadable' }, JSON.stringify(body));
  // EXISTS, AND IS NOT A RECORDING
  const foreign = (over, why) => assert.deepEqual(readMediaInfo(200, meta(over)), { state: 'foreign' }, why);
  foreign({ appProperties: undefined }, 'untagged');
  foreign({ appProperties: null }, 'untagged');
  foreign({ appProperties: {} }, 'untagged');
  foreign({ appProperties: Object.assign([], { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }) }, 'a list is not a set of tags');
  foreign({ appProperties: { [MEDIA_TAG_KEY]: '2' } }, 'another tag value');
  foreign({ appProperties: { [MEDIA_TAG_KEY]: 1 } }, 'the tag is a string');
  foreign({ appProperties: { kpApp: 'kids-player', kpKind: 'db', kpSchema: '1' } }, 'the BACKUP itself');
  foreign({ appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE, kpApp: 'kids-player' } }, 'a file that also carries the backup\'s app tag');
  foreign({ appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE, kpKind: 'db' } }, 'a file that also carries the backup\'s kind tag');
  foreign({ appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE, kpKind: '' } }, 'even an empty one');
  foreign({ mimeType: 'application/json' }, 'not media');
  foreign({ mimeType: 'text/html' }, 'not media');
  foreign({ mimeType: undefined }, 'no type');
  foreign({ size: String(MEDIA_MAX_BYTES + 1) }, 'past the limit');
  foreign({ size: '0' }, 'empty');
  foreign({ size: undefined }, 'no size');
  foreign({ size: 'big' }, 'no size');
  foreign({ id: 'x' }, 'not a file id');
  foreign({ id: undefined }, 'not a file id');
});

test('mediaRefusal / mediaFirstAnswer: what the phone is told — each under a code the protocol knows', () => {
  assert.equal(mediaRefusal('ok'), null);
  assert.equal(mediaRefusal('no-token'), 'no-drive');
  assert.equal(mediaRefusal('absent'), 'no-file');
  assert.equal(mediaRefusal('foreign'), 'no-file', 'what is not a recording is, to the parent, not there');
  assert.equal(mediaRefusal('unreadable'), 'drive');
  for (const junk of [undefined, null, '', 'OK', 7, {}]) assert.equal(mediaRefusal(junk), 'drive', 'an unknown state is never "go on": ' + String(junk));

  assert.equal(mediaFirstAnswer('ready'), null);
  assert.equal(mediaFirstAnswer('loading'), null);
  assert.equal(mediaFirstAnswer('fetch'), 'drive');
  assert.equal(mediaFirstAnswer('play'), 'no-play');
  for (const junk of [undefined, null, '', 'READY', 7, {}]) assert.equal(mediaFirstAnswer(junk), 'error', 'no card for what is not known to be there: ' + String(junk));

  const codes = ['no-drive', 'no-file', 'drive', 'no-play', 'error'];
  for (const c of codes) {
    assert.ok(Object.prototype.hasOwnProperty.call(ACK_CODES, c), c + ' must be an ACK code, or the receipt says only "error"');
    assert.ok(refusalText(c).startsWith('לא בוצע — '), c);
  }
  const said = new Set(['no-drive', 'no-file', 'drive', 'no-play'].map((c) => ACK_CODES[c]));
  assert.equal(said.size, 4, 'four different sentences');
  // "could not ASK" may pass, so it says to try again; a recording that is not there will not come back by trying
  assert.ok(ACK_CODES.drive.includes('נסו שוב'), ACK_CODES.drive);
  assert.equal(ACK_CODES['no-file'].includes('נסו שוב'), false);
});

test('mediaCardView: what the child sees in each phase', () => {
  const phases = ['loading', 'ready', 'playing', 'ended', 'failed-fetch', 'failed-play'];
  for (const kind of ['video', 'audio']) {
    for (const phase of phases) {
      const v = mediaCardView({ kind, phase });
      assert.equal(typeof v.emoji, 'string');
      assert.ok(v.emoji.length > 0);
      assert.equal(typeof v.text, 'string');
      // a button exactly when pressing it would play something
      assert.equal(v.play !== null, phase === 'ready' || phase === 'ended', `${kind}/${phase}: play`);
      if (v.play !== null) assert.ok(v.play.length > 0);
      // the frame: a video that is there to be seen — never for a voice note, never while there is nothing to show
      assert.equal(v.showPlayer, kind === 'video' && ['ready', 'playing', 'ended'].includes(phase), `${kind}/${phase}: frame`);
      if (phase !== 'playing' || kind === 'audio') assert.ok(v.text.length > 0, `${kind}/${phase} says something`);
    }
  }
  // every phase READS differently: a recording that failed is never "on its way", and one on
  // its way is never announced as here
  for (const kind of ['video', 'audio']) {
    assert.equal(new Set(phases.map((phase) => mediaCardView({ kind, phase }).text)).size, phases.length, kind);
  }
  assert.equal(mediaCardView({ kind: 'video', phase: 'playing' }).text, '', 'a playing video is its own caption');
  assert.equal(mediaCardView({ kind: 'video', phase: 'ready' }).emoji, '🎬');
  assert.equal(mediaCardView({ kind: 'audio', phase: 'ready' }).emoji, '🎤');
  for (const kind of ['video', 'audio']) {
    for (const phase of ['failed-fetch', 'failed-play']) assert.equal(mediaCardView({ kind, phase }).emoji, '😕', 'a failure does not wear the recording\'s face');
  }
  assert.notEqual(mediaCardView({ kind: 'video', phase: 'ready' }).text, mediaCardView({ kind: 'audio', phase: 'ready' }).text);
  assert.notEqual(mediaCardView({ kind: 'video', phase: 'ready' }).play, mediaCardView({ kind: 'audio', phase: 'ready' }).play);
  assert.notEqual(mediaCardView({ kind: 'video', phase: 'failed-fetch' }).text, mediaCardView({ kind: 'video', phase: 'failed-play' }).text);
  assert.notEqual(mediaCardView({ kind: 'video', phase: 'ready' }).play, mediaCardView({ kind: 'video', phase: 'ended' }).play);
  // an unknown phase promises nothing; an unknown kind is treated as a video (it gets a frame only once ready)
  for (const junk of [undefined, null, '', 'READY', 7]) assert.deepEqual(mediaCardView({ kind: 'video', phase: junk }), mediaCardView({ kind: 'video', phase: 'loading' }));
  assert.deepEqual(mediaCardView(), mediaCardView({ kind: 'video', phase: 'loading' }));
  assert.deepEqual(mediaCardView({ kind: 'weird', phase: 'ready' }), mediaCardView({ kind: 'video', phase: 'ready' }));
});

test('mediaLoadedPhase: what the card becomes when the recording arrived — or did not', () => {
  assert.equal(mediaLoadedPhase('ready'), 'ready');
  assert.equal(mediaLoadedPhase('loading'), 'loading');
  assert.equal(mediaLoadedPhase('fetch'), 'failed-fetch');
  assert.equal(mediaLoadedPhase('play'), 'failed-play');
  for (const junk of [undefined, null, '', 'READY', 'playing', 7, {}]) assert.equal(mediaLoadedPhase(junk), 'failed-play', 'never a card that promises a recording: ' + String(junk));
  // every phase it can give is one the card knows how to draw, and only "ready" has something to press
  for (const how of ['ready', 'loading', 'fetch', 'play']) {
    const v = mediaCardView({ kind: 'video', phase: mediaLoadedPhase(how) });
    assert.equal(v.play !== null, how === 'ready', how);
  }
  assert.notDeepEqual(mediaCardView({ kind: 'video', phase: mediaLoadedPhase('fetch') }), mediaCardView({ kind: 'video', phase: 'loading' }));
});

test('mediaShownKind: a clip whose picture this device cannot show is a voice message here', () => {
  // the player reports a picture: it is the video it was sent as
  assert.equal(mediaShownKind({ kind: 'video', phase: 'ready', videoWidth: 1280 }), 'video');
  assert.equal(mediaShownKind({ kind: 'video', phase: 'playing', videoWidth: 1 }), 'video');
  assert.equal(mediaShownKind({ kind: 'video', phase: 'ended', videoWidth: 640 }), 'video');
  // no picture it can decode (a phone's HEVC on an older tablet), or sound only in a video's
  // wrapper: the sound still plays, so it is shown as what it is here — never a black frame
  for (const phase of ['ready', 'playing', 'ended']) {
    assert.equal(mediaShownKind({ kind: 'video', phase, videoWidth: 0 }), 'audio', phase);
    assert.equal(mediaCardView({ kind: mediaShownKind({ kind: 'video', phase, videoWidth: 0 }), phase }).showPlayer, false, phase + ': no empty frame');
  }
  // still on its way: nothing is known of the picture yet, so it is what Drive said it is
  assert.equal(mediaShownKind({ kind: 'video', phase: 'loading', videoWidth: 0 }), 'video');
  assert.deepEqual(mediaCardView({ kind: mediaShownKind({ kind: 'video', phase: 'loading', videoWidth: 0 }), phase: 'loading' }),
    mediaCardView({ kind: 'video', phase: 'loading' }), 'a video on its way is not announced as a voice message');
  // a voice message never grows a frame, whatever the player says
  for (const phase of ['loading', 'ready', 'playing', 'ended']) assert.equal(mediaShownKind({ kind: 'audio', phase, videoWidth: 1920 }), 'audio', phase);
  // only a real, positive width is a picture
  for (const junk of [undefined, null, NaN, -1, '640', true, {}, Infinity * 0]) {
    assert.equal(mediaShownKind({ kind: 'video', phase: 'ready', videoWidth: junk }), 'audio', String(junk));
  }
  assert.equal(mediaShownKind(), 'audio', 'nothing known: nothing is promised a frame');
  // an unknown kind is treated as mediaCardView treats it — a video, if the player shows a picture
  assert.equal(mediaShownKind({ kind: 'weird', phase: 'ready', videoWidth: 320 }), 'video');
  assert.equal(mediaShownKind({ kind: 'weird', phase: 'ready', videoWidth: 0 }), 'audio');
});

test('mediaCardFocus: a TV remote\'s OK lands on a button that is THERE — and a focus the child chose is left alone', () => {
  // ▶ the moment it appears: a recording that became ready, or ended ("again")
  assert.equal(mediaCardFocus({ play: true, hadPlay: false, active: 'close' }), 'play');
  assert.equal(mediaCardFocus({ play: true, hadPlay: false, active: null }), 'play');
  // ▶ has just LEFT the card (the recording is playing): a focus that sat on it goes to
  // "close" — a focused button nobody can see is a remote that does nothing
  assert.equal(mediaCardFocus({ play: false, hadPlay: true, active: 'play' }), 'close');
  assert.equal(mediaCardFocus({ play: false, hadPlay: false, active: 'play' }), 'close');
  // the focus is elsewhere (the screen under the card, or nowhere): it comes to the card
  assert.equal(mediaCardFocus({ play: false, hadPlay: false, active: null }), 'close');
  assert.equal(mediaCardFocus({ play: true, hadPlay: true, active: null }), 'play');
  assert.equal(mediaCardFocus({ play: true, hadPlay: true, active: 'elsewhere' }), 'play');
  // the child's own focus stays: a repaint must not pull it from one button to the other
  assert.equal(mediaCardFocus({ play: true, hadPlay: true, active: 'close' }), null);
  assert.equal(mediaCardFocus({ play: true, hadPlay: true, active: 'play' }), null);
  assert.equal(mediaCardFocus({ play: false, hadPlay: false, active: 'close' }), null);
  assert.equal(mediaCardFocus({ play: false, hadPlay: true, active: 'close' }), null);
  // TOTAL: only a real `true` is a play button; junk lands on the button that is always there
  for (const junk of [undefined, null, 1, 'true', {}]) assert.equal(mediaCardFocus({ play: junk, hadPlay: false, active: null }), 'close', String(junk));
  for (const junk of [undefined, null, 1, 'true', {}]) assert.equal(mediaCardFocus({ play: true, hadPlay: junk, active: 'close' }), 'play', 'only a real "it had one" keeps the focus off a ▶ that appeared: ' + String(junk));
  assert.equal(mediaCardFocus(), 'close');
  assert.equal(mediaCardFocus({}), 'close');
});

test('mediaPhaseOn: the player\'s own events move the card', () => {
  assert.equal(mediaPhaseOn('playing'), 'playing');
  assert.equal(mediaPhaseOn('pause'), 'ready', 'a pause — whoever paused — brings the button back');
  assert.equal(mediaPhaseOn('ended'), 'ended');
  assert.equal(mediaPhaseOn('error'), 'failed-play');
  for (const other of ['play', 'timeupdate', 'loadedmetadata', 'toString', 'constructor', '', null, undefined, 7]) assert.equal(mediaPhaseOn(other), null, String(other));
});

test('sweepCutoff / sweepQuery: age is measured from the moment DRIVE stamped — or not at all', () => {
  assert.equal(sweepCutoff(T0), T0 - MEDIA_KEEP_MS);
  assert.equal(sweepCutoff(T0, 1000), T0 - 1000);
  assert.equal(sweepCutoff(T0, 0), T0);
  for (const junk of [null, undefined, NaN, 0, -1, 'x', {}, Infinity]) assert.equal(sweepCutoff(junk), null, 'no clock, no sweep: ' + String(junk));
  assert.equal(sweepCutoff(null), null, 'the Number(null) === 0 trap');
  for (const junk of [NaN, -1, 'x', Infinity]) assert.equal(sweepCutoff(T0, junk), null);
  assert.equal(sweepCutoff(1000, 5000), null, 'a cutoff before time began is no cutoff');
  assert.equal(sweepQuery(T0),
    `appProperties has { key='${MEDIA_TAG_KEY}' and value='${MEDIA_TAG_VALUE}' } and trashed = false and createdTime < '2026-12-23T10:15:30.000Z'`);
  assert.equal(sweepQuery(T0).includes('kpApp'), false, 'the sweep never asks for the backup\'s tag');
  for (const junk of [null, undefined, NaN, 0, -1, 'x', {}]) assert.equal(sweepQuery(junk), null, String(junk));
});

test('readSweepList: a list that could not be read is not an empty list', () => {
  assert.deepEqual(readSweepList(200, { files: [] }), { ok: true, files: [] });
  assert.deepEqual(readSweepList(200, { files: [rec()] }), { ok: true, files: [rec()] });
  const listWithFiles = Object.assign([], { files: [rec()] }); // an answer is an object, never a list that happens to carry the word
  for (const [status, body] of [[200, null], [200, {}], [200, { files: null }], [200, { files: {} }], [200, '[]'], [200, []], [200, listWithFiles], [0, { files: [] }], [401, { files: [] }], [500, { files: [] }]]) {
    assert.deepEqual(readSweepList(status, body), { ok: false }, status + ' ' + JSON.stringify(body));
  }
});

test('⚠ retentionPlan: a file is named for deletion only if EVERY condition holds — checked here, not left to the search', () => {
  const cutoff = T0 - MEDIA_KEEP_MS;
  assert.deepEqual(retentionPlan([rec()], cutoff), [ID], 'the happy case: an old recording');

  const never = (file, why, opts) => assert.deepEqual(retentionPlan([file], cutoff, opts), [], why);
  // 1. the recordings' tag — and neither of the backup's
  never(rec({ appProperties: undefined }), 'untagged');
  never(rec({ appProperties: null }), 'untagged');
  never(rec({ appProperties: {} }), 'untagged');
  never(rec({ appProperties: Object.assign([], { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE }) }), 'a list is not a set of tags');
  never(rec({ appProperties: { [MEDIA_TAG_KEY]: '0' } }), 'another tag value');
  never(rec({ appProperties: { [MEDIA_TAG_KEY]: 1 } }), 'the tag is a string');
  never(rec({ appProperties: { kpApp: 'kids-player', kpKind: 'db' } }), 'the BACKUP');
  never(rec({ appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE, kpApp: 'kids-player' } }), 'tagged as both: the backup\'s tag wins');
  never(rec({ appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE, kpKind: 'db' } }), 'tagged as both: the backup\'s tag wins');
  never(rec({ appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE, kpApp: undefined } }), 'even the bare key');
  // 2. the recordings' name
  never(rec({ name: 'kids-player-db.json' }), 'the backup\'s name');
  never(rec({ name: 'holiday.mp4' }), 'somebody\'s video');
  never(rec({ name: ' ' + MEDIA_NAME_PREFIX + 'video-1.mp4' }), 'the prefix is a PREFIX');
  never(rec({ name: undefined }), 'no name');
  never(rec({ name: 7 }), 'no name');
  never(rec({ name: [MEDIA_NAME_PREFIX + 'video-1.mp4'] }), 'a name is a string');
  // 3. Drive's own creation time, readable and BEFORE the cutoff
  never(rec({ createdTime: iso(cutoff) }), 'exactly a day old is not older than a day');
  never(rec({ createdTime: iso(cutoff + 1) }), 'younger');
  never(rec({ createdTime: iso(T0) }), 'just uploaded');
  never(rec({ createdTime: undefined }), 'no time');
  never(rec({ createdTime: 'last week' }), 'unreadable time');
  never(rec({ createdTime: T0 - 9 * MEDIA_KEEP_MS }), 'a time that is not Drive\'s string');
  never(rec({ createdTime: 2020 }), 'a bare number is not Drive\'s time — Date.parse would read it as a YEAR, long before any cutoff');
  never(rec({ createdTime: '' }), 'no time');
  // 4. not a protected id
  never(rec({ id: BACKUP }), 'protected', { protect: [BACKUP] });
  assert.deepEqual(retentionPlan([rec({ id: BACKUP })], cutoff, { protect: [] }), [BACKUP], '…the protection is the caller\'s list, nothing else');
  for (const junk of ['nope', 7, {}, null]) {
    assert.deepEqual(retentionPlan([rec()], cutoff, { protect: junk }), [ID], 'a junk list protects nothing (and breaks nothing) — the other three conditions still stand');
  }
  // and it must be a file at all
  never(rec({ id: 'x' }), 'not an id');
  never(rec({ id: '../' + ID }), 'not an id');
  never(rec({ id: undefined }), 'not an id');
  for (const junk of [null, undefined, 'file', 7, [], Object.assign([], rec())]) never(junk, 'not a record');

  // one condition ALONE never names a file (each of the four is necessary)
  assert.deepEqual(retentionPlan([{ id: ID, name: 'x', createdTime: iso(T0 - 9 * MEDIA_KEEP_MS), appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE } }], cutoff), []);
  assert.deepEqual(retentionPlan([{ id: ID, name: MEDIA_NAME_PREFIX + 'a.mp4', createdTime: iso(T0 - 9 * MEDIA_KEEP_MS), appProperties: {} }], cutoff), []);
});

test('retentionPlan: oldest first, capped, and nothing at all without a cutoff', () => {
  const cutoff = T0 - MEDIA_KEEP_MS;
  const ids = ['a', 'b', 'c', 'd'].map((c) => c.repeat(20));
  const files = [
    rec({ id: ids[2], createdTime: iso(cutoff - 1000) }),
    rec({ id: ids[0], createdTime: iso(cutoff - 9000) }),
    rec({ id: ids[3], createdTime: iso(cutoff + 5) }), // young: stays
    rec({ id: ids[1], createdTime: iso(cutoff - 5000) })
  ];
  assert.deepEqual(retentionPlan(files, cutoff), [ids[0], ids[1], ids[2]], 'oldest first, whatever order Drive listed them in');
  assert.deepEqual(retentionPlan(files, cutoff, { max: 2 }), [ids[0], ids[1]], 'capped — the oldest are the ones that go');
  assert.deepEqual(retentionPlan(files, cutoff, { max: 2.9 }), [ids[0], ids[1]]);
  for (const junk of [0, -1, NaN, 'x', null, Infinity]) assert.deepEqual(retentionPlan(files, cutoff, { max: junk }), [], 'a junk cap removes nothing: ' + String(junk));
  // two made in the same instant: a stable order, by id
  const twins = [rec({ id: ids[1], createdTime: iso(cutoff - 7) }), rec({ id: ids[0], createdTime: iso(cutoff - 7) })];
  assert.deepEqual(retentionPlan(twins, cutoff), [ids[0], ids[1]]);
  assert.deepEqual(retentionPlan(twins.slice().reverse(), cutoff), [ids[0], ids[1]]);
  // the default cap is the constant
  const many = Array.from({ length: MEDIA_SWEEP_MAX + 7 }, (_, i) => rec({ id: 'f' + String(i).padStart(19, '0'), createdTime: iso(cutoff - 1000 - i) }));
  assert.equal(retentionPlan(many, cutoff).length, MEDIA_SWEEP_MAX);
  // no cutoff, no list — nothing
  for (const junk of [null, undefined, NaN, 0, -1, 'x', Infinity]) assert.deepEqual(retentionPlan(files, junk), [], String(junk));
  // …whatever the files say of themselves: a time that reads as before time began is not "older than no cutoff"
  const ancient = rec({ createdTime: '1969-12-31T23:00:00.000Z' });
  for (const junk of [null, 0, -1]) assert.deepEqual(retentionPlan([ancient], junk), [], String(junk));
  for (const junk of [null, undefined, 'files', {}, 7]) assert.deepEqual(retentionPlan(junk, cutoff), []);
});

test('nothing in this module names a capture API — the feature PLAYS a file, it records nothing', () => {
  const src = readFileSync(fileURLToPath(new URL('../www/js/medialogic.js', import.meta.url)), 'utf8');
  assert.equal(/getUserMedia|mediaDevices|MediaRecorder|getDisplayMedia|ImageCapture|RTCPeerConnection|geolocation/.test(src), false);
  assert.deepEqual(Object.keys(M).sort(), [
    'MEDIA_ANSWER_WAIT_MS', 'MEDIA_DECODE_WAIT_MS', 'MEDIA_KEEP_MS', 'MEDIA_MAX_BYTES', 'MEDIA_NAME_PREFIX', 'MEDIA_ONE_REQUEST_MAX',
    'MEDIA_SWEEP_MAX', 'MEDIA_TAG_KEY', 'MEDIA_TAG_VALUE', 'MEDIA_TRANSFER_BASE_MS', 'MEDIA_TRANSFER_FLOOR_BPS', 'OPAQUE_MIME',
    'isDriveId', 'isUploadSession', 'mediaAccept', 'mediaCardFocus', 'mediaCardView', 'mediaChosenText',
    'mediaErrorText', 'mediaFileName', 'mediaFirstAnswer', 'mediaKeptAfterSend', 'mediaKind', 'mediaLoadedPhase', 'mediaMetadata', 'mediaMime', 'mediaPhaseOn',
    'mediaRefusal',
    'mediaSendRefusal', 'mediaShownKind', 'mediaSizeText', 'mediaTransferTimeoutMs', 'multipartEnds', 'readMediaInfo', 'readSweepList', 'readUploadResult', 'retentionPlan',
    'sweepCutoff', 'sweepQuery'
  ], 'a new export is a new rule: it needs its test here');
});
