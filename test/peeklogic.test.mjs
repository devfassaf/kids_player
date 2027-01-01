// peeklogic.js — the pure rules of the overt peek (v1.3.0, docs/REMOTE_CONTROL.md §14.2).
//
// What is pinned here: when a tablet may start a peek and WHICH answer it gives first; what the
// indication says and when it is up; which clips exist, which the parent sees, and which the
// retention sweep may DELETE — the one destructive rule of the feature, and the one that must
// never reach the family's backup. Every reader is also fed junk: each answer here is read off a
// server or a phone's word, and the safe value for junk is the one the rule names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../www/js/peeklogic.js';
import * as L from '../www/js/remotelogic.js';

const T0 = 1766200000000;
const DAY = 24 * 60 * 60 * 1000;
const SESSION = 's0123456789abcdefghi';

test('a session id has the shape the database rules require, and is built from random bytes', () => {
  assert.equal(P.isPeekSession(SESSION), true);
  assert.equal(P.isPeekSession('s' + 'a'.repeat(19)), true);
  for (const bad of ['', 's', 's' + 'A'.repeat(19), 'x' + 'a'.repeat(19), 's' + 'a'.repeat(18), 's' + 'a'.repeat(20), 's' + 'a-' + 'b'.repeat(17), null, 7]) {
    assert.equal(P.isPeekSession(bad), false, String(bad));
  }
  const id = P.newPeekSession(new Uint8Array(19).fill(255));
  assert.equal(P.isPeekSession(id), true);
  assert.equal(id, 's' + '3'.repeat(19), '255 % 36 = 3');
  assert.equal(P.newPeekSession(new Uint8Array(18)), null, 'too few bytes refuse');
  assert.equal(P.newPeekSession(null), null);
  // the two signalling names are valid child keys of the database rules
  for (const k of [P.PEEK_OFFER, P.PEEK_ANSWER]) assert.match(k, /^[a-z][0-9a-z]+$/);
  assert.ok(P.PEEK_OFFER.length >= 8 && P.PEEK_ANSWER.length >= 8);
});

test('a start is read only with a session; a stop needs nothing; everything else is refused', () => {
  assert.deepEqual(P.readPeekValue({ action: 'start', session: SESSION }), { action: 'start', session: SESSION });
  assert.deepEqual(P.readPeekValue({ action: 'stop' }), { action: 'stop' });
  assert.deepEqual(P.readPeekValue({ action: 'stop', session: 'junk', extra: 1 }), { action: 'stop' }, 'a stop ignores what it does not need');
  for (const bad of [null, 'start', [], {}, { action: 'start' }, { action: 'start', session: 'nope' }, { action: 'pause' }, { action: 5 }]) {
    assert.equal(P.readPeekValue(bad), null, JSON.stringify(bad));
  }
  // the engine's catalog reads the same values the same way (remotelogic cannot import this module)
  for (const v of [{ action: 'start', session: SESSION }, { action: 'stop' }, { action: 'start' }, null]) {
    const fromCatalog = L.COMMANDS.peek.read(v);
    const fromPure = P.readPeekValue(v);
    assert.equal(fromCatalog.ok, fromPure !== null, JSON.stringify(v));
    if (fromPure) assert.deepEqual(fromCatalog.value, fromPure);
  }
});

test('judgePeek: the FIRST failing condition is the answer, in the order the parent can act on', () => {
  const all = { action: 'start', supported: true, armed: true, foreground: true, capturing: false, callActive: false, covered: false, permitted: true };
  assert.deepEqual(P.judgePeek(all), { ok: true, code: 'ok' });
  const refuse = (patch, code) => assert.deepEqual(P.judgePeek({ ...all, ...patch }), { ok: false, code }, code);
  refuse({ supported: false, armed: false, foreground: false, capturing: true, callActive: true, covered: true, permitted: false }, 'native');
  refuse({ armed: false, foreground: false, capturing: true, callActive: true, covered: true, permitted: false }, 'not-armed');
  refuse({ foreground: false, capturing: true, callActive: true, covered: true, permitted: false }, 'not-foreground');
  refuse({ capturing: true, callActive: true, covered: true, permitted: false }, 'peeking');
  // C8: a call on the device refuses a peek — before the covered and permission answers, after its own screen's
  refuse({ callActive: true, covered: true, permitted: false }, 'in-call');
  refuse({ callActive: true, permitted: false }, 'in-call');
  refuse({ covered: true, permitted: false }, 'covered');
  refuse({ permitted: false }, 'no-permission');
  assert.equal(P.judgePeek({ ...all, callActive: 'yes' }).ok, true, 'callActive is read as a refusal only when it is literally true (the caller fails closed)');
  // junk is a refusal, never a yes: only a literal true opens a gate
  for (const junk of ['yes', 1, {}, []]) {
    assert.equal(P.judgePeek({ ...all, armed: junk }).ok, false, 'armed=' + String(junk));
    assert.equal(P.judgePeek({ ...all, permitted: junk }).ok, false, 'permitted=' + String(junk));
  }
  assert.equal(P.judgePeek({ ...all, covered: 'no' }).ok, true, 'covered is read as a refusal only when it is literally true');
  assert.deepEqual(P.judgePeek({ action: 'start' }), { ok: false, code: 'native' }, 'a bare start is refused, the safe way');
  // a stop is always an ok — with nothing running it is not a failure
  assert.deepEqual(P.judgePeek({ action: 'stop' }), { ok: true, code: 'ok' });
  assert.deepEqual(P.judgePeek({ action: 'weird' }), { ok: false, code: 'bad' });
  assert.deepEqual(P.judgePeek(), { ok: false, code: 'bad' });
});

test('the indication: up for exactly as long as anything is captured, with the time left', () => {
  assert.deepEqual(P.indicatorPlan({ capturing: false, msLeft: 1000 }), { visible: false, text: '' });
  assert.deepEqual(P.indicatorPlan({ capturing: 'yes', msLeft: 1000 }), { visible: false, text: '' }, 'only a literal true shows nothing');
  const on = P.indicatorPlan({ capturing: true, msLeft: 95000 });
  assert.equal(on.visible, true);
  assert.ok(on.text.startsWith('הצצה פעילה'), on.text);
  assert.ok(on.text.endsWith('נשארו 1:35'), on.text);
  assert.ok(P.indicatorPlan({ capturing: true, msLeft: -5 }).text.endsWith('נשארו 0:00'), 'never a negative time');
  assert.ok(P.indicatorPlan({ capturing: true, msLeft: NaN }).text.endsWith('נשארו 2:00'), 'junk time reads as the full length');
  assert.ok(P.indicatorPlan({ capturing: true, msLeft: 10 ** 12 }).text.endsWith('נשארו 2:00'), 'never more than the peek can last');
  assert.equal(P.clockText(0), '0:00');
  assert.equal(P.clockText(59999), '0:59');
  assert.equal(P.clockText(61000), '1:01');
  assert.equal(P.clockText(125000), '2:05', 'the clock itself has no ceiling; the indication does');
  assert.equal(P.clockText('x'), '0:00');
  assert.equal(P.PEEK_MAX_MS, 120000, 'two minutes, as decided');
});

test('answerOffer: only the session this tablet is capturing RIGHT NOW is answered', () => {
  const cur = SESSION;
  assert.equal(P.answerOffer({ session: cur, capturing: true, current: cur }), true);
  assert.equal(P.answerOffer({ session: cur, capturing: false, current: cur }), false, 'not capturing');
  assert.equal(P.answerOffer({ session: 's' + 'b'.repeat(19), capturing: true, current: cur }), false, 'an older or other session');
  assert.equal(P.answerOffer({ session: 'junk', capturing: true, current: 'junk' }), false, 'a session that is not a session');
  assert.equal(P.answerOffer({ session: cur, capturing: true, current: null }), false);
  assert.equal(P.answerOffer(), false);
});

test('clip names: the start time in UTC, never a collision, junk named "undated"', () => {
  const name = P.clipFileName(Date.UTC(2026, 11, 25, 10, 15, 30));
  assert.equal(name, 'kids-player-peek-20261225-101530.kpclip');
  assert.ok(name.startsWith(P.PEEK_NAME_PREFIX) && name.endsWith(P.PEEK_NAME_EXT));
  assert.notEqual(P.clipFileName(T0), P.clipFileName(T0 + 1000));
  assert.equal(P.clipFileName(NaN), P.PEEK_NAME_PREFIX + 'undated' + P.PEEK_NAME_EXT);
  assert.equal(P.clipFileName('x'), P.PEEK_NAME_PREFIX + 'undated' + P.PEEK_NAME_EXT);
  assert.equal(P.PEEK_CLIP_MIME, 'application/octet-stream', 'a sealed clip is never labelled as a video');
});

test('a clip is ours only by BOTH its tag and its name — the list and the sweep both use that', () => {
  const clip = { id: 'c1', name: P.clipFileName(T0), createdTime: new Date(T0).toISOString(), size: '900', appProperties: { kpPeek: '1' } };
  assert.equal(P.isPeekClip(clip), true);
  assert.equal(P.isPeekClip({ ...clip, name: 'kids-player-message-1.kpclip' }), false, 'a message is not a clip, tag or not');
  assert.equal(P.isPeekClip({ ...clip, appProperties: { kpMsg: '1' } }), false, 'a message tag is not a clip tag');
  assert.equal(P.isPeekClip({ ...clip, appProperties: { kpPeek: '2' } }), false);
  assert.equal(P.isPeekClip({ ...clip, appProperties: undefined }), false);
  assert.equal(P.isPeekClip({ ...clip, id: '' }), false);
  assert.equal(P.isPeekClip({ ...clip, id: 5 }), false);
  assert.equal(P.isPeekClip(null), false);
  assert.equal(P.isPeekClip('x'), false);
});

test('readPeekList: only clips, newest first, sizes read safely, junk dropped', () => {
  const mk = (id, at, extra = {}) => ({ id, name: P.clipFileName(at), createdTime: new Date(at).toISOString(), size: '1024', appProperties: { kpPeek: '1' }, ...extra });
  const list = P.readPeekList([
    mk('old', T0 - DAY), mk('new', T0), { id: 'msg', name: 'kids-player-message-x', createdTime: new Date(T0).toISOString(), appProperties: { kpMsg: '1' } },
    mk('bad-size', T0 - 1000, { size: 'lots' }), mk('neg', T0 - 2000, { size: '-4' }), null, 'x', mk('', T0 - 3000)
  ]);
  assert.deepEqual(list.map((c) => c.id), ['new', 'bad-size', 'neg', 'old']);
  assert.equal(list.find((c) => c.id === 'new').at, T0);
  assert.equal(list.find((c) => c.id === 'new').size, 1024);
  assert.equal(list.find((c) => c.id === 'bad-size').size, 0, 'a junk size reads as zero, never NaN');
  assert.equal(list.find((c) => c.id === 'neg').size, 0);
  assert.deepEqual(P.readPeekList(null), []);
  assert.deepEqual(P.readPeekList({ files: [] }), [], 'a non-array is no clips');
  assert.equal(P.readPeekList([mk('nodate', T0)].map((f) => ({ ...f, createdTime: 'junk' })))[0].at, 0, 'a junk stamp reads as zero');
});

test('peekRetentionPlan: deletes only OLD clips of ours, oldest first, bounded, and never the backup', () => {
  const cutoff = P.peekCutoff(T0);
  assert.equal(cutoff, T0 - P.PEEK_KEEP_MS);
  const clip = (id, ageDays, extra = {}) => ({
    id, name: P.clipFileName(T0 - ageDays * DAY), createdTime: new Date(T0 - ageDays * DAY).toISOString(),
    appProperties: { kpPeek: '1' }, ...extra
  });
  const files = [
    clip('oldest', 90), clip('older', 40), clip('just-old', 31), clip('fresh', 29), clip('edge-exact', 30),
    clip('backup-id', 90), // the backup's id — protected
    { id: 'msg-old', name: 'kids-player-message-old', createdTime: new Date(T0 - 90 * DAY).toISOString(), appProperties: { kpMsg: '1' } },
    { id: 'untagged', name: P.clipFileName(T0 - 90 * DAY), createdTime: new Date(T0 - 90 * DAY).toISOString(), appProperties: {} },
    { id: 'no-date', name: P.clipFileName(T0), appProperties: { kpPeek: '1' } }
  ];
  const plan = P.peekRetentionPlan(files, cutoff, { protect: ['backup-id'] });
  assert.deepEqual(plan, ['oldest', 'older', 'just-old'], 'oldest first; the exact boundary and newer clips stay');
  assert.ok(!plan.includes('msg-old') && !plan.includes('untagged') && !plan.includes('no-date'));
});

test('peekRetentionPlan fails TOWARD KEEPING: junk cutoff, unreadable backup ids, a non-list — nothing deleted', () => {
  const files = [{ id: 'a', name: P.clipFileName(T0 - 90 * DAY), createdTime: new Date(T0 - 90 * DAY).toISOString(), appProperties: { kpPeek: '1' } }];
  assert.deepEqual(P.peekRetentionPlan(files, NaN, { protect: [] }), []);
  assert.deepEqual(P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: undefined }), [], 'the backup ids could not be read');
  assert.deepEqual(P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: 'x' }), []);
  assert.deepEqual(P.peekRetentionPlan(null, P.peekCutoff(T0), { protect: [] }), []);
  assert.deepEqual(P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: [null, 7, ''] }), ['a'], 'junk protected ids protect nothing, not everything');
  assert.deepEqual(P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: [] }), ['a']);
});

test('peekRetentionPlan is bounded per run', () => {
  const files = Array.from({ length: 60 }, (_, i) => ({
    id: 'c' + String(i).padStart(2, '0'), name: P.clipFileName(T0 - 100 * DAY - i * 1000), createdTime: new Date(T0 - 100 * DAY - i * 1000).toISOString(), appProperties: { kpPeek: '1' }
  }));
  const plan = P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: [] });
  assert.equal(plan.length, P.PEEK_SWEEP_MAX);
  assert.equal(plan[0], 'c59', 'the OLDEST goes first');
  assert.equal(P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: [], max: 2 }).length, 2);
  assert.equal(P.peekRetentionPlan(files, P.peekCutoff(T0), { protect: [], max: -3 }).length, P.PEEK_SWEEP_MAX, 'junk max is the default, not zero or everything');
});

// The folder type is the one gdrivepub.js names: the pure rules take it as an argument, and this file says it
const FOLDER = 'application/vnd.google-apps.folder';

test('Drive queries: the clips are found by TAG, the folder by its own tag, the folder is named for the parent', () => {
  assert.match(P.peekClipsQuery(), /appProperties has \{ key='kpPeek' and value='1' \}/);
  assert.match(P.peekClipsQuery(), /trashed = false/);
  assert.doesNotMatch(P.peekClipsQuery(), /parents|kpMsg/, 'the clips query names neither a folder nor the message tag');
  assert.match(P.peekFolderQuery(FOLDER), /mimeType = 'application\/vnd\.google-apps\.folder'/);
  assert.match(P.peekFolderQuery(FOLDER), /key='kpPeekFolder'/);
  assert.equal(P.peekFolderQuery(''), null, 'a folder type that is not a plain MIME type names nothing');
  assert.equal(P.peekFolderQuery("x' or name='y"), null, 'a folder type is never spliced into a query as text');
  const meta = P.peekFolderMetadata(FOLDER);
  assert.equal(meta.name, 'הצצות KidsPlayer');
  assert.equal(meta.mimeType, FOLDER);
  assert.equal(P.peekFolderMetadata(undefined), null);
  assert.deepEqual(meta.appProperties, { kpPeekFolder: '1' });
  const clipMeta = P.peekClipMetadata({ name: 'kids-player-peek-x.kpclip', folderId: 'FOLDER_ID_1234567890' });
  assert.deepEqual(clipMeta, { name: 'kids-player-peek-x.kpclip', mimeType: P.PEEK_CLIP_MIME, appProperties: { kpPeek: '1' }, parents: ['FOLDER_ID_1234567890'] });
  assert.equal('parents' in P.peekClipMetadata({ name: 'n' }), false, 'no folder, no parents field');
  assert.equal('parents' in P.peekClipMetadata({ name: 'n', folderId: '' }), false);
});

test('pickPeekFolder: the OLDEST live folder with the tag wins — two devices converge on the first', () => {
  const folder = (id, at, over = {}) => ({ id, mimeType: FOLDER, createdTime: new Date(at).toISOString(), trashed: false, appProperties: { kpPeekFolder: '1' }, ...over });
  const pick = (files) => P.pickPeekFolder(files, FOLDER);
  assert.equal(pick([folder('new', T0), folder('old', T0 - DAY)]), 'old');
  assert.equal(pick([folder('same-b', T0), folder('same-a', T0)]), 'same-a', 'a tie goes to the smaller id');
  assert.equal(pick([folder('gone', T0 - DAY, { trashed: true }), folder('live', T0)]), 'live');
  assert.equal(pick([folder('file', T0 - DAY, { mimeType: 'text/plain' }), folder('live', T0)]), 'live', 'a file with the tag is not a folder');
  assert.equal(pick([folder('untagged', T0 - DAY, { appProperties: {} })]), null);
  assert.equal(pick([folder('wrong', T0 - DAY, { appProperties: { kpPeekFolder: '2' } })]), null);
  assert.equal(pick([{ id: '', mimeType: FOLDER, appProperties: { kpPeekFolder: '1' } }]), null);
  assert.equal(pick([folder('nodate', 0, { createdTime: 'junk' }), folder('dated', T0)]), 'dated', 'a folder with no readable stamp comes last');
  assert.equal(pick(null), null);
  assert.equal(pick([null, 'x', 7]), null);
  assert.equal(P.pickPeekFolder([folder('live', T0)], "x' or name='y"), null, 'a junk folder type picks nothing');
});

test('the phone sees a readable state, and only the three words name a tablet\'s peek', () => {
  for (const s of ['off', 'armed', 'capturing']) assert.equal(P.readPeekState(s), s);
  for (const junk of ['ON', 'capture', undefined, null, 1, {}]) assert.equal(P.readPeekState(junk), 'off', String(junk));
  assert.deepEqual(P.PEEK_STATES, ['off', 'armed', 'capturing']);
});

test('the approval kept on the tablet: one device key of its own, and only a stored key tag is an approval', () => {
  assert.equal(P.PEEK_ARMED_PREF, 'remote.peek.armed');
  assert.notEqual(P.PEEK_ARMED_PREF, 'remote.loc.armed', 'the peek and the location switch share one key');
  assert.notEqual(P.PEEK_ARMED_PREF, 'remote.call.off', 'the peek and the calls switch share one key');
  const TAG = 'c'.repeat(16);
  assert.equal(P.readPeekArmedTag('1:' + TAG), TAG, 'an approval stored for its own key is not read back');
  const junk = ['1', '1:', '0', '', ' 1', '01', 'true', 'yes', 'ON', '2:' + TAG, ' 1:' + TAG, '1: ' + TAG, '1:' + TAG + 'x',
    '1:' + TAG.slice(1), '1:' + TAG.toUpperCase(), '1:' + 'g'.repeat(16), '1:' + 'c'.repeat(64), 1, true, null, undefined, {}, []];
  for (const value of junk) {
    assert.equal(P.readPeekArmedTag(value), '', `${String(value)} is read as an approval`);
  }
});

test('the approval is written as the tag of its key, and taking it away is "0" whatever else it is given', () => {
  const TAG = 'c'.repeat(16);
  assert.equal(P.peekArmedValue(TAG), '1:' + TAG);
  assert.equal(P.peekArmedValue(''), '0');
  for (const notATag of [undefined, null, 1, true, 'yes', 'true', {}, '1:' + TAG, 'C'.repeat(16), 'c'.repeat(15), 'c'.repeat(64), TAG + '\n']) {
    assert.equal(P.peekArmedValue(notATag), '0', `${String(notATag)} would keep an approval`);
  }
  // what is written reads back as the same decision: the app says "kept" only when the read-back agrees
  for (const tag of [TAG, '']) assert.equal(P.readPeekArmedTag(P.peekArmedValue(tag)), tag);
});

test('a key tag is 16 lowercase hex digits, and nothing else', () => {
  assert.equal(P.isKeyTag('0123456789abcdef'), true);
  for (const junk of ['', 'c'.repeat(15), 'c'.repeat(17), 'c'.repeat(64), 'C'.repeat(16), 'g'.repeat(16), ' ' + 'c'.repeat(15), null, undefined, 1, {}]) {
    assert.equal(P.isKeyTag(junk), false, `${String(junk)} is read as a key tag`);
  }
});

test('keep-until: the clip\'s keep period from its creation stamp, and nothing for junk', () => {
  assert.equal(P.peekKeepUntil(T0), T0 + P.PEEK_KEEP_MS);
  assert.equal(P.peekKeepUntil(NaN), null);
  assert.equal(P.peekKeepUntil('x'), null);
  assert.equal(P.PEEK_KEEP_MS, 30 * DAY);
});

test('a clip plays as the type its BYTES are: MP4 by its ftyp box, WebM otherwise — junk is never refused for its type', () => {
  const mp4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); // "....ftypisom"
  const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]); // the EBML header
  assert.equal(P.peekClipType(mp4), 'video/mp4');
  assert.equal(P.peekClipType(webm), 'video/webm');
  assert.equal(P.peekClipType(new Uint8Array(0)), 'video/webm');
  assert.equal(P.peekClipType(null), 'video/webm');
  assert.equal(P.peekClipType('ftyp'), 'video/webm', 'a string is not bytes');
  assert.equal(P.peekClipType(Uint8Array.from([0, 0, 0, 0, 0x66, 0x74, 0x79])), 'video/webm', 'a truncated box is not an MP4');
});

test('the window the offer waits, the gathering bound and the answer wait are the numbers the design states', () => {
  assert.equal(P.PEEK_CHIME_EVERY_MS, 30000);
  assert.equal(P.PEEK_ANSWER_WAIT_MS, 20000);
  assert.equal(P.PEEK_GATHER_MAX_MS, 3000);
  assert.equal(P.PEEK_SWEEP_MAX, 25);
  assert.equal(P.PEEK_POLL_MS, 1500);
  assert.deepEqual([...P.PEEK_END_REASONS].sort(), ['background', 'covered', 'disarmed', 'error', 'parent', 'timeout']);
});

test('the end reasons are ONE list: the pure rules, the activity log\'s sentences and the status word agree', () => {
  // remotelogic cannot import this module, so the two lists are pinned against each other
  assert.deepEqual([...Object.keys(L.PEEK_END_TEXT)].sort(), [...P.PEEK_END_REASONS].sort());
  for (const r of P.PEEK_END_REASONS) {
    assert.ok(L.peekEndText(r).length > 0, r);
    assert.equal(L.readStatus({ v: 1, at: T0, peekWhy: r }).peekWhy, r, 'a status carries every reason');
  }
  assert.equal(L.peekEndText('nonsense'), L.PEEK_END_TEXT.error, 'an unknown reason is the generic one, never a blank');
});

/* ---------------- the clip's mark and the parent's wait (docs/REMOTE_CONTROL.md §14.2) ---------------- */

const sessionAt = (i) => 's' + i.toString(36).padStart(19, '0');

test('the mark\'s name is one the database rules admit as it is (8 to 40 characters of [a-z][0-9a-z]+), and it is none of the peek\'s other names', () => {
  assert.match(P.PEEK_CLIP, /^[a-z][0-9a-z]+$/);
  assert.ok(P.PEEK_CLIP.length >= 8 && P.PEEK_CLIP.length <= 40);
  assert.ok(![P.PEEK_OFFER, P.PEEK_ANSWER].includes(P.PEEK_CLIP));
});

test('the wait\'s numbers: 15 minutes of live time, looked at every 5 seconds, saved every 30, at most five kept, and one look counts for at most two looks', () => {
  assert.equal(P.PEEK_WAIT_MS, 15 * 60 * 1000);
  assert.equal(P.PEEK_WAIT_POLL_MS, 5 * 1000);
  assert.equal(P.PEEK_WAIT_SAVE_MS, 30 * 1000);
  assert.equal(P.PEEK_WAIT_MAX, 5);
  assert.equal(P.PEEK_WAIT_MAX_STEP_MS, 2 * P.PEEK_WAIT_POLL_MS);
  assert.equal(P.PEEK_WAIT_PREF, 'remote.peek.wait');
});

test('the mark round-trips: the tablet writes exactly what the phone reads, and anything else reads as no mark', () => {
  assert.deepEqual(P.peekClipMark('ready'), { type: 'clip', state: 'ready' });
  assert.deepEqual(P.peekClipMark('failed'), { type: 'clip', state: 'failed' });
  assert.deepEqual(P.peekClipMark('anything else'), { type: 'clip', state: 'failed' }, 'a clip not known to be in Drive is never announced as ready');
  assert.equal(P.readPeekClipMark(P.peekClipMark('ready')), 'ready');
  assert.equal(P.readPeekClipMark(P.peekClipMark('failed')), 'failed');
  for (const junk of [undefined, null, 0, '', 'ready', [], {}, { type: 'clip' }, { type: 'offer', state: 'ready' }, { type: 'clip', state: 'done' }, { type: 'clip', state: 'READY' }]) {
    assert.equal(P.readPeekClipMark(junk), '', `junk reads as no mark: ${JSON.stringify(junk)}`);
  }
});

test('the verdict: a mark decides at once; expiry needs the wait\'s own 15 minutes AND a read that found no mark; a read that failed says nothing', () => {
  assert.equal(P.peekWaitVerdict({ mark: P.peekClipMark('ready'), read: true, spent: 0 }), 'ready', 'a mark decides at once, whatever the time');
  assert.equal(P.peekWaitVerdict({ mark: P.peekClipMark('failed'), read: true, spent: 0 }), 'failed');
  assert.equal(P.peekWaitVerdict({ mark: undefined, read: true, spent: P.PEEK_WAIT_MS - 1 }), 'wait', 'one millisecond short of the wait is still waiting');
  assert.equal(P.peekWaitVerdict({ mark: undefined, read: true, spent: P.PEEK_WAIT_MS }), 'expired');
  assert.equal(P.peekWaitVerdict({ mark: undefined, read: false, spent: 10 * P.PEEK_WAIT_MS }), 'wait', 'a read that failed says nothing about the clip');
  assert.equal(P.peekWaitVerdict({ mark: 'junk', read: true, spent: P.PEEK_WAIT_MS }), 'expired', 'junk in the mailbox is no mark');
  assert.equal(P.peekWaitVerdict({ mark: undefined, read: true, spent: NaN }), 'wait', 'a time that is not a number expires nothing');
  assert.equal(P.peekWaitVerdict(), 'wait');
});

test('the stored waits are read back whole or not at all: junk is dropped, a session counts once, and only the newest five are kept', () => {
  const stored = JSON.stringify([
    { session: sessionAt(1), spent: 1000 }, { session: 'nope', spent: 1 }, { session: sessionAt(2), spent: -5 },
    { session: sessionAt(2), spent: 7 }, null, { session: sessionAt(3) }, { session: sessionAt(1), spent: 9 }
  ]);
  assert.deepEqual(P.readPeekWaits(stored), [{ session: sessionAt(1), spent: 1000 }, { session: sessionAt(2), spent: 7 }]);
  const many = Array.from({ length: P.PEEK_WAIT_MAX + 3 }, (_, i) => ({ session: sessionAt(i + 1), spent: i }));
  const kept = P.readPeekWaits(many);
  assert.equal(kept.length, P.PEEK_WAIT_MAX);
  assert.deepEqual(kept.map((w) => w.session), many.slice(-P.PEEK_WAIT_MAX).map((w) => w.session), 'the newest are kept, in order');
  for (const junk of [undefined, null, '', 'not json', '{"a":1}', 42, {}, '[1,2,3]', '[null]']) {
    assert.deepEqual(P.readPeekWaits(junk), [], `junk reads as no waits: ${JSON.stringify(junk)}`);
  }
});

test('the waits are stored as they are read: whole milliseconds, and a list that reads back to the same waits', () => {
  const waits = [{ session: sessionAt(4), spent: 1234.6 }, { session: sessionAt(5), spent: 0 }];
  assert.equal(P.peekWaitsText(waits), JSON.stringify([{ session: sessionAt(4), spent: 1235 }, { session: sessionAt(5), spent: 0 }]));
  assert.deepEqual(P.readPeekWaits(P.peekWaitsText(waits)), [{ session: sessionAt(4), spent: 1235 }, { session: sessionAt(5), spent: 0 }]);
});

test('the parent\'s words for a clip\'s wait: the entry line is the tablet\'s own words, every outcome has its line, and a name that is not one has none', () => {
  assert.equal(L.peekWaitText('waiting'), 'הטאבלט נכנס להצצה. הסרטון יהיה מוכן בעוד מספר דקות.');
  assert.equal(L.peekWaitText('ready'), 'ההצצה מוכנה. אפשר לראות אותה ברשימה למטה.');
  assert.equal(L.peekWaitText('failed'), 'ההצצה לא נשמרה. אפשר לנסות שוב.');
  assert.match(L.peekWaitText('expired'), new RegExp(`${P.PEEK_WAIT_MS / 60000} דקות`), 'the expiry line names the wait the code uses');
  for (const junk of ['', 'toString', '__proto__', 'x', undefined]) assert.equal(L.peekWaitText(junk), '', `no line for ${String(junk)}`);
});

test('the bubble says an OUTCOME in one line, and the wait itself has none', () => {
  assert.equal(L.peekBubbleText('waiting'), '', 'the wait is the live box\'s line, not the bubble\'s');
  assert.equal(L.peekBubbleText('ready'), 'ההצצה מוכנה — אפשר לצפות בה ברשימה');
  assert.equal(L.peekBubbleText('failed'), 'ההצצה לא נשמרה — אפשר לנסות שוב');
  assert.match(L.peekBubbleText('expired'), new RegExp(`${P.PEEK_WAIT_MS / 60000} דקות`));
  for (const junk of ['toString', '__proto__', undefined]) assert.equal(L.peekBubbleText(junk), '', `no bubble for ${String(junk)}`);
});

test('the notes\' constants: three notes on the screen and across a restart, the three outcomes a note may keep, and one device preference', () => {
  assert.equal(P.PEEK_NOTE_MAX, 3);
  assert.equal(P.PEEK_NOTE_PREF, 'remote.peek.notes');
  assert.deepEqual([...P.PEEK_NOTE_KINDS], ['ready', 'failed', 'expired']);
  assert.ok(Object.isFrozen(P.PEEK_NOTE_KINDS));
});

test('every outcome a note may keep has its wording, and the wait\'s own line is never a note', () => {
  for (const kind of P.PEEK_NOTE_KINDS) assert.notEqual(L.peekBubbleText(kind), '', kind);
  assert.equal(P.PEEK_NOTE_KINDS.includes('waiting'), false);
});

test('the stored notes read back in their order, keeping only the outcomes the note names and the newest three', () => {
  assert.deepEqual(P.readPeekNotes('["ready","waiting","failed",null,"expired","ready"]'), ['failed', 'expired', 'ready']);
  assert.deepEqual(P.readPeekNotes(['failed']), ['failed'], 'a list already parsed reads the same');
  assert.deepEqual(P.readPeekNotes('["expired","ready"]'), ['expired', 'ready']);
});

test('junk reads as no notes, and never as a prototype name', () => {
  for (const junk of [null, undefined, '', 'not json', '[', '{}', '"ready"', '7', 'null', {}, 7, '["__proto__","constructor","toString"]']) {
    assert.deepEqual(P.readPeekNotes(junk), [], String(junk));
  }
});

test('the notes are stored as they are read: the same kinds, oldest first, the newest three; and what is written is read back', () => {
  assert.equal(P.peekNotesText(['ready', 'waiting', 'failed', 'expired', 'ready']), '["failed","expired","ready"]');
  assert.equal(P.peekNotesText([]), '[]', 'a tap stores the empty list');
  assert.equal(P.peekNotesText(undefined), '[]');
  for (const kind of P.PEEK_NOTE_KINDS) assert.deepEqual(P.readPeekNotes(P.peekNotesText([kind])), [kind]);
  const list = ['expired', 'ready', 'failed'];
  assert.deepEqual(P.readPeekNotes(P.peekNotesText(list)), list);
});
