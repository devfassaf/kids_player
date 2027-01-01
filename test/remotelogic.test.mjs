// remotelogic.js — the pure half of remote control (v1.2.0).
//
// What is pinned here is what decides whether a child's tablet ACTS: the shape of a valid
// command, the freshness gate, the "same press" window, how a desired state resolves against
// the clock, and the wire parsing. Every reader is fed junk as well as the happy value —
// these functions run on whatever a public mailbox happened to contain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../www/js/remotelogic.js';
import { evalScheduledLock } from '../www/js/plan.js';
import * as PL from '../www/js/peeklogic.js';
import {
  REMOTE_PROTO, MAX_FUTURE_MS, LEASE_TTL_MS, STATUS_MIN_GAP_MS, STATUS_HEARTBEAT_MS,
  ONLINE_WINDOW_MS, STREAM_RETRY_MS, STREAM_FAILS_BEFORE_POLL, DEDUP_MAX_SEC, DEDUP_DEFAULT_SEC,
  REPLAY_WINDOW_MS,
  COMMANDS, WANTS, ACK_CODES,
  randomToken, newDeviceId, newSessionId, newCmdId, cmdIdTime, isId, isFid,
  remotePaths, aadFor, canonical, clampPct, applyVolumeCeiling,
  isCommandType, isWantName, makeCommand, readCommand, makeWant, readWant,
  makeLease, readLease, leaseLive, makeAck, readAck, ackText,
  readDeviceRecord, makeDeviceRecord, readStatus, makeStatus, deviceOnline,
  readDedupConfig, writeDedupConfig, dedupWindowSec, commandVerdict, commandSignature, noteCommand,
  wantVerdict, lockPlan, containPlan, evalRemoteLock, remoteLockRecord,
  statusPublishPlan, backoffMs, transportMode, createSseParser, applyDbEvent,
  auditPush, outboxPut, outboxDrop, agoText, clockText, countdownText, statusSummary
} from '../www/js/remotelogic.js';

const FID = 'a'.repeat(64);
const DEV = 'dparentphone00000001';
const TAB = 'dchildtablet00000002';
const T0 = 1766200000000; // a fixed "server now"
const fixedBytes = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) % 256);

/* ---------------- ids, paths, binding ---------------- */

test('ids start with a letter (Firebase would turn all-digit keys into an ARRAY) and validate strictly', () => {
  assert.equal(randomToken(24, fixedBytes).length, 24);
  assert.match(randomToken(40, fixedBytes), /^[0-9a-z]+$/);
  for (const id of [newDeviceId(fixedBytes), newSessionId(fixedBytes), newCmdId(T0, fixedBytes)]) {
    assert.match(id, /^[a-z]/);
    assert.equal(isId(id), true);
  }
  // a run of zero bytes would make an all-'0' token — the letter prefix is what saves it
  assert.equal(newDeviceId((n) => new Uint8Array(n)), 'd' + '0'.repeat(19));
  for (const bad of ['', '12345678', 'd', 'D' + 'a'.repeat(10), 'd' + 'a'.repeat(40), 'dab/cd1234', 'dab.cd1234', null, 7, {}]) {
    assert.equal(isId(bad), false, String(bad));
  }
  // an id is a STRING — never something that merely prints as one (it is glued into a path)
  const printsAsId = 'd' + 'a'.repeat(10);
  assert.equal(isId(printsAsId), true);
  for (const bad of [[printsAsId], { toString: () => printsAsId }, new String(printsAsId)]) {
    assert.equal(isId(bad), false, 'a non-string is not an id, whatever it prints as');
  }
  assert.equal(isFid(FID), true);
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), '', null]) assert.equal(isFid(bad), false);
});

test('a command id is time-sortable, and its embedded time is only housekeeping', () => {
  const a = newCmdId(T0, fixedBytes);
  const b = newCmdId(T0 + 1, fixedBytes);
  const c = newCmdId(T0 + 60000, fixedBytes);
  assert.equal(a.length, 21);
  assert.ok(a < b && b < c, 'string order is time order');
  assert.equal(cmdIdTime(a), T0);
  assert.equal(cmdIdTime(c), T0 + 60000);
  assert.equal(cmdIdTime('dnotacommandid000000a'), 0);
  assert.equal(cmdIdTime('junk'), 0);
  assert.equal(cmdIdTime(null), 0);
  // …and only a name of EXACTLY our shape has a time. The same digits inside a name one
  // character longer or shorter are a stranger's, and a stranger's name reads "time 0" —
  // which is what lets the receipt sweep delete it at once instead of keeping it "for later"
  assert.equal(isId(c + 'x') && isId(c.slice(0, -1)), true, 'both are well-formed ids of another length');
  assert.equal(cmdIdTime(c + 'x'), 0, 'one character too long');
  assert.equal(cmdIdTime(c.slice(0, -1)), 0, 'one character too short');
  // junk clocks still mint a VALID id (the id must never be the reason a send fails)
  assert.equal(isId(newCmdId(NaN, fixedBytes)), true);
  assert.equal(isId(newCmdId(-5, fixedBytes)), true);
});

test('paths: one map, refusing anything that is not a clean id (no path injection)', () => {
  const p = remotePaths(FID);
  assert.equal(p.root, 'f/' + FID);
  assert.equal(p.inbox(TAB), `f/${FID}/to/${TAB}`);
  assert.equal(p.cmd(TAB, 'c000000001aaaaaaaaaaa'), `f/${FID}/to/${TAB}/cmd/c000000001aaaaaaaaaaa`);
  assert.equal(p.want(TAB, 'lock'), `f/${FID}/to/${TAB}/want/lock`);
  assert.equal(p.ack(TAB, 'c000000001aaaaaaaaaaa'), `f/${FID}/pub/ack/${TAB}/c000000001aaaaaaaaaaa`);
  assert.equal(p.stat(TAB), `f/${FID}/pub/stat/${TAB}`);
  assert.equal(p.dev(TAB), `f/${FID}/pub/dev/${TAB}`);
  assert.equal(p.watch(TAB), `f/${FID}/to/${TAB}/watch`);
  assert.equal(p.clk(TAB), `f/${FID}/to/${TAB}/clk`);
  // a device id is attacker-influenced on the parent side (it comes from the registry)
  assert.equal(p.inbox('../../other'), null);
  assert.equal(p.cmd(TAB, 'x/../y'), null);
  // …and BOTH parts of a two-part path are checked, not only the last one
  const CMD = 'c000000001aaaaaaaaaaa';
  assert.equal(p.cmd('../../other', CMD), null);
  assert.equal(p.ack('../../other', CMD), null);
  assert.equal(p.ack(TAB, 'x/../y'), null);
  assert.equal(p.want('../../other', 'lock'), null);
  assert.equal(p.sig('s/../x', CMD), null);
  assert.equal(p.sig('s000000001aaaaaaaaaa', 'x/../y'), null);
  for (const one of ['dev', 'stat', 'acks', 'inbox', 'watch', 'clk']) {
    assert.equal(p[one]('a/b'), null, one);
    assert.equal(p[one](undefined), null, one);
  }
  assert.equal(p.want(TAB, 'nope'), null, 'only catalogued wants have a node');
  assert.equal(p.want(TAB, '__proto__'), null);
  assert.equal(remotePaths('not-a-fid'), null);
});

test('the signalling names are the rules\' shape, EXACTLY — and the overt peek mints a session the engine admits', () => {
  // firebase/database.rules.json: $session is 20 characters, 's' then base-36; $k is 8–40 characters, a letter then base-36
  const P = remotePaths(FID);
  const session = 's0123456789abcdefghi';
  assert.equal(session.length, 20);
  assert.equal(P.sig(session, 'phoneoffer'), `f/${FID}/sig/${session}/phoneoffer`);
  assert.equal(P.sig(session, 'p'.repeat(40)), `f/${FID}/sig/${session}/${'p'.repeat(40)}`);
  const badSessions = ['abcdefghijklmnopqrst', 'S0123456789abcdefghi', 's0123456789abcdefgh', 's0123456789abcdefghij', '../x', 'sshort'];
  for (const s of badSessions) assert.equal(P.sig(s, 'phoneoffer'), null, JSON.stringify(s));
  for (const k of ['Phone', 'phone_offer', '1phoneoffer', 'phone', 'p'.repeat(41)]) assert.equal(P.sig(session, k), null, JSON.stringify(k));
  // the overt peek mints and checks its own session (peeklogic): the two must never disagree about a name
  for (const s of [session, ...badSessions]) assert.equal(P.sig(s, 'phoneoffer') !== null, PL.isPeekSession(s), JSON.stringify(s));
});

test('the AAD names the node, so two nodes never share a binding', () => {
  const a = aadFor('cmd', TAB, 'c1');
  assert.equal(a, `kp${REMOTE_PROTO}/cmd/${TAB}/c1`);
  assert.notEqual(a, aadFor('cmd', DEV, 'c1'));
  assert.notEqual(a, aadFor('ack', TAB, 'c1'));
  assert.notEqual(aadFor('want', TAB, 'lock'), aadFor('want', TAB, 'contain'));
});

test('canonical JSON ignores key order (the dedup signature must not depend on it)', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), canonical({ a: [2, { c: 2, d: 1 }], b: 1 }));
  assert.notEqual(canonical({ a: 1 }), canonical({ a: 2 }));
  assert.equal(canonical(undefined), 'null');
  assert.equal(canonical('x'), '"x"');
});

test('volume ceiling: junk policy means NO ceiling, never a muted tablet', () => {
  assert.equal(applyVolumeCeiling(80, 40), 40);
  assert.equal(applyVolumeCeiling(30, 40), 30);
  assert.equal(applyVolumeCeiling(80, 0), 0, 'a real zero is mute');
  for (const junk of [null, undefined, NaN, 'x', {}, '']) assert.equal(applyVolumeCeiling(80, junk), 80);
  assert.equal(clampPct(150), 100);
  assert.equal(clampPct(-3), 0);
  assert.equal(clampPct('55'), 55);
  // the Number(null) === 0 trap: "never written" must not read as zero
  assert.equal(clampPct(null), null);
  assert.equal(clampPct(''), null);
  assert.equal(clampPct(null, 100), 100);
});

/* ---------------- commands ---------------- */

test('every catalogued command builds, reads back identically, and carries its own TTL', () => {
  const samples = {
    ping: null, pause: null, resume: null, next: null, stop: null, home: null, exit: null, refresh: null,
    play: { key: 'yt:abc123' }, volume: { pct: 40 }, ring: { sec: 12 },
    say: { text: 'בואו לאכול', speak: true }, profile: { id: 'p_1' }, rename: { name: 'הטאבלט של נועם' },
    media: { file: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345', auto: true },
    peek: { action: 'start', session: 's0123456789abcdefghi' },
    call: { action: 'ring', session: 's0123456789abcdefghi', name: 'נועם' },
    screen: { action: 'off' }, locate: null,
    // v1.3.2 — a parent changes the picture of a child's call on this device (docs/REMOTE_CONTROL.md §14.4)
    look: { what: 'avatar', id: 'kippah' }
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(COMMANDS).sort(), 'a new command needs a sample here');
  for (const [t, x] of Object.entries(samples)) {
    const built = makeCommand(t, x, { at: T0, from: DEV });
    assert.ok(built, t);
    assert.equal(built.ttl, COMMANDS[t].ttl);
    const read = readCommand(JSON.parse(JSON.stringify(built)));
    assert.deepEqual(read, { t, x: built.x, at: T0, ttl: COMMANDS[t].ttl, from: DEV, dw: null }, t);
    assert.equal('dw' in built, false, 'no window given, no window sent');
    assert.ok(COMMANDS[t].label, t + ' needs a Hebrew label');
    assert.equal(isCommandType(t), true);
  }
  // the second SHAPE of the two verbs that carry more than one kind of value (v1.3.2): a parent's mute of a call
  // and a look of a filter must build and read back exactly like the first shape of their verb
  for (const [t, x] of [['call', { action: 'mute', session: 's0123456789abcdefghi' }], ['look', { what: 'filter', id: 'sepia' }]]) {
    const built = makeCommand(t, x, { at: T0, from: DEV });
    assert.ok(built, t);
    assert.deepEqual(built.x, x, t);
    assert.deepEqual(readCommand(JSON.parse(JSON.stringify(built))).x, x, t);
  }
  // the log, the receipts and the list of windows tell two requests apart by these alone
  const labels = [...Object.values(COMMANDS), ...Object.values(WANTS)].map((c) => c.label);
  assert.equal(new Set(labels).size, labels.length, 'two requests share a label');
  assert.equal(isCommandType('toString'), false, 'inherited names are not commands');
  // The overt peek IS a command (v1.3.0). Camera, microphone and location are NOT: the peek is the
  // one capture the protocol has, and the tablet judges it (peeklogic.judgePeek).
  assert.equal(isCommandType('peek'), true, 'the overt peek is the one capture command');
  assert.equal(isCommandType('camera'), false);
  assert.equal(isCommandType('microphone'), false);
  // The location read IS a command since v1.3.0 (docs/REMOTE_CONTROL.md §14.3): one read, on
  // demand, judged and armed on the tablet — it captures no camera, microphone or screen, and it
  // is the only way a position leaves the device.
  assert.equal(isCommandType('locate'), true, 'the on-demand location read is a catalogued command (v1.3.0)');
  assert.equal(isCommandType('call'), true, 'the live call is a catalogued command (v1.3.0)');
});

test('command values are normalized, and what cannot be normalized is refused', () => {
  const mk = (t, x) => makeCommand(t, x, { at: T0, from: DEV });
  assert.equal(mk('volume', { pct: 250 }).x.pct, 100);
  assert.equal(mk('volume', { pct: -9 }).x.pct, 0);
  assert.equal(mk('volume', {}), null, 'no value, no command');
  assert.equal(mk('volume', { pct: null }), null, 'null is not zero');
  assert.equal(mk('ring', null).x.sec, 10, 'default');
  assert.equal(mk('ring', { sec: 9999 }).x.sec, 60);
  assert.equal(mk('ring', { sec: 0 }).x.sec, 3);
  assert.equal(mk('say', { text: '   ' }), null);
  assert.equal(mk('say', { text: 'a\u0000b\nc' }).x.text, 'a b c', 'control characters do not travel');
  assert.equal(Array.from(mk('say', { text: '🙂'.repeat(400) }).x.text).length, 300, 'clipped by code point');
  assert.equal(mk('say', { text: 'hi', speak: 'yes' }).x.speak, false, 'only a real true speaks');
  // a recorded message names a FILE in the family's Drive — an id, never an address
  const FILE = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  assert.deepEqual(mk('media', { file: FILE }).x, { file: FILE, auto: false }, 'it waits for the child unless told otherwise');
  assert.deepEqual(mk('media', { file: FILE, auto: true, url: 'https://evil.example/x.mp4', kind: 'video' }).x, { file: FILE, auto: true },
    'nothing but the id and the one flag travels');
  assert.equal(mk('media', { file: FILE, auto: 'yes' }).x.auto, false, 'only a real true plays by itself');
  for (const ok of ['a-b_c-d_e-f', '-'.repeat(10), '_'.repeat(10), '0123456789', 'Z'.repeat(100)]) assert.equal(mk('media', { file: ok }).x.file, ok, ok);
  for (const bad of [null, {}, { file: '' }, { file: 'https://drive.google.com/file/d/' + FILE }, { file: FILE + '?alt=media' }, { file: '../' + FILE },
    { file: FILE + '/permissions' }, { file: 'short' }, { file: 'A'.repeat(101) }, { file: 7 }, { url: 'https://x.example/a.mp4' },
    // one line and nothing else; a dot is not part of an id; and an id is a STRING — what merely prints like one is not
    { file: FILE + '\n' }, { file: 'x\n' + FILE }, { file: FILE + '\n' + FILE }, { file: FILE.slice(0, 12) + '.' + FILE.slice(12) },
    { file: 1234567890123 }, { file: [FILE] }, { file: { toString: () => FILE } }]) {
    assert.equal(mk('media', bad), null, JSON.stringify(bad));
  }
  assert.equal(mk('play', { key: '' }), null);
  assert.equal(mk('play', { key: 'k'.repeat(201) }), null);
  assert.equal(mk('profile', {}), null);
  assert.equal(mk('rename', { name: 'x'.repeat(90) }).x.name.length, 40);
  // not sendable at all
  assert.equal(mk('nope', null), null);
  assert.equal(makeCommand('pause', null, { at: T0, from: 'bad id' }), null);
  assert.equal(makeCommand('pause', null, { at: 0, from: DEV }), null);
  assert.equal(makeCommand('pause', null, { at: NaN, from: DEV }), null);
});

test('readCommand is total, and a sender can shorten a TTL but never extend it', () => {
  for (const junk of [null, undefined, 1, 'x', [], {}, { v: 1 }, { v: 2, t: 'pause', at: T0 },
    { v: 1, t: 'pause' }, { v: 1, t: 'pause', at: 'soon' }, { v: 1, t: 'hack', at: T0 },
    { v: 1, t: 'volume', at: T0, x: {} }, { v: 1, t: '__proto__', at: T0 }]) {
    assert.equal(readCommand(junk), null, JSON.stringify(junk));
  }
  const base = { v: 1, t: 'pause', x: null, at: T0, from: DEV };
  assert.equal(readCommand({ ...base, ttl: 5000 }).ttl, 5000, 'shorter is honoured');
  assert.equal(readCommand({ ...base, ttl: 9e12 }).ttl, COMMANDS.pause.ttl, 'immortal is not');
  assert.equal(readCommand({ ...base, ttl: 'x' }).ttl, COMMANDS.pause.ttl);
  assert.equal(readCommand({ ...base, ttl: 1 }).ttl, 1000, 'floored');
  assert.equal(readCommand({ ...base, from: '<script>' }).from, null, 'a junk sender is dropped, not trusted');
  // The value is normalized by the READER too: what a sender says about its own value is
  // never taken as it is (an older or a broken build in the family is still a sender).
  assert.deepEqual(readCommand({ ...base, t: 'volume', x: { pct: 250, extra: 1 } }).x, { pct: 100 });
  assert.equal(readCommand({ ...base, x: { anything: 1 } }).x, null, 'a command that takes no value carries none');
  assert.deepEqual(readCommand({ ...base, t: 'say', x: { text: 'a\u0000b', speak: 'yes', more: [] } }).x, { text: 'a b', speak: false });
});

test('commandVerdict: the freshness gate', () => {
  const cmd = readCommand(makeCommand('pause', null, { at: T0, from: DEV }));
  const id = newCmdId(T0, fixedBytes);
  const v = (over) => commandVerdict({ cmd, cmdId: id, serverNow: T0 + 1000, seen: {}, recent: {}, dedup: {}, ...over });
  assert.deepEqual(v(), { run: true, reason: 'ok' });
  assert.equal(v({ serverNow: T0 + cmd.ttl }).run, true, 'exactly at the edge still acts');
  assert.deepEqual(v({ serverNow: T0 + cmd.ttl + 1 }), { run: false, reason: 'expired' });
  assert.equal(v({ serverNow: T0 - MAX_FUTURE_MS }).run, true, 'a slightly-ahead sender is tolerated');
  assert.deepEqual(v({ serverNow: T0 - MAX_FUTURE_MS - 1 }), { run: false, reason: 'future' });
  assert.deepEqual(v({ seen: { [id]: T0 } }), { run: false, reason: 'dup-id' });
  // "seen" is a plain map of the ids this tablet stored. An id that happens to spell
  // something every object inherits was never stored, so it is not a repeat.
  assert.equal(isId('constructor'), true, 'a legal id shape');
  assert.deepEqual(v({ cmdId: 'constructor' }), { run: true, reason: 'ok' });
  // the replay floor: at or below it is refused even though the clock calls it fresh
  assert.deepEqual(v({ floor: T0 }), { run: false, reason: 'old' });
  assert.deepEqual(v({ floor: T0 + 5 }), { run: false, reason: 'old' });
  assert.equal(v({ floor: T0 - 1 }).run, true);
  for (const junk of [null, undefined, NaN, 'x', -5, 0]) assert.equal(v({ floor: junk }).run, true, 'junk floor = no floor');
  // total
  assert.equal(v({ cmd: null }).reason, 'bad');
  assert.equal(v({ cmdId: 'x y' }).reason, 'bad');
  assert.equal(v({ serverNow: NaN }).reason, 'bad');
  assert.equal(v({ seen: null, recent: null, dedup: null }).run, true, 'missing stores are empty stores');
});

test('commandVerdict: the "same press" window is per type, per VALUE, and the parent can tune it', () => {
  const say = (text) => readCommand(makeCommand('say', { text }, { at: T0, from: DEV }));
  const a = say('שלום');
  const recent = { [commandSignature(a)]: T0 };
  const v = (cmd, now, dedup) => commandVerdict({ cmd, cmdId: newCmdId(now, fixedBytes), serverNow: now, seen: {}, recent, dedup });
  assert.equal(v(a, T0 + 2000).reason, 'dup-window', 'the same message again inside the default 5s');
  assert.equal(v(a, T0 + DEDUP_DEFAULT_SEC.say * 1000).run, true, 'the window is half-open');
  assert.equal(v(say('משהו אחר'), T0 + 2000).run, true, 'a different value is a different press');
  assert.equal(v(a, T0 + 2000, { say: 0 }).run, true, 'window 0 = every send acts');
  assert.equal(v(a, T0 + 30000, { say: 60 }).reason, 'dup-window', 'a parent-widened window');
  // THE WINDOW A COMMAND CARRIES WINS: it is the sender's setting as of the press, and this
  // device's copy of the family's settings is only as fresh as its last Drive pull
  const sayWith = (text, dedupSec) => readCommand(JSON.parse(JSON.stringify(makeCommand('say', { text }, { at: T0, from: DEV, dedupSec }))));
  const same = (dedupSec) => sayWith('שלום', dedupSec);
  assert.equal(commandSignature(same(60)), commandSignature(a), 'the window is not part of what makes two presses "the same"');
  assert.equal(same(60).dw, 60);
  assert.equal(v(same(60), T0 + 30000).reason, 'dup-window', 'the sender widened it; this device still holds the default 5s');
  assert.equal(v(same(60), T0 + 30000, { say: 0 }).reason, 'dup-window', '…or holds "off"');
  assert.equal(v(same(0), T0 + 2000).run, true, 'the sender switched it off; this device still holds 5s');
  assert.equal(v(same(0), T0 + 2000, { say: 600 }).run, true);
  // the widest window there is, to the millisecond (a command stamped just now — one from
  // T0 would have EXPIRED long before, which is a different refusal)
  const edge = T0 + DEDUP_MAX_SEC * 1000;
  const late = readCommand(makeCommand('say', { text: 'שלום' }, { at: edge - 1000, from: DEV, dedupSec: DEDUP_MAX_SEC }));
  assert.equal(v(late, edge - 1).reason, 'dup-window');
  assert.equal(v(late, edge).run, true);
  // a window that is not one is "the sender said nothing": never 0, never clamped — the
  // receiver's own setting decides, exactly as for a command that carries none
  for (const junk of [-1, 1.5, DEDUP_MAX_SEC + 1, 9e9, NaN, Infinity, '60', '', null, undefined, true, {}, [5]]) {
    assert.equal('dw' in makeCommand('say', { text: 'x' }, { at: T0, from: DEV, dedupSec: junk }), false, 'built: ' + String(junk));
    const wire = { ...makeCommand('say', { text: 'שלום' }, { at: T0, from: DEV }), dw: junk };
    assert.equal(readCommand(wire).dw, null, 'read: ' + String(junk));
    assert.equal(v(readCommand(wire), T0 + 2000).reason, 'dup-window', 'own default 5s: ' + String(junk));
    assert.equal(v(readCommand(wire), T0 + 2000, { say: 0 }).run, true, 'own setting: ' + String(junk));
    // …and a verdict handed such a command directly (not through readCommand) agrees
    assert.equal(v({ ...a, dw: junk }, T0 + 2000).reason, 'dup-window', 'verdict: ' + String(junk));
    assert.equal(dedupWindowSec(junk), null, String(junk));
  }
  assert.deepEqual([0, 1, 60, DEDUP_MAX_SEC].map(dedupWindowSec), [0, 1, 60, DEDUP_MAX_SEC]);
  // volume defaults to "every tap acts" — the user's own example
  assert.equal(DEDUP_DEFAULT_SEC.volume, 0);
  const vol = readCommand(makeCommand('volume', { pct: 30 }, { at: T0, from: DEV }));
  assert.equal(commandVerdict({ cmd: vol, cmdId: newCmdId(T0, fixedBytes), serverNow: T0 + 10, seen: {}, recent: { [commandSignature(vol)]: T0 }, dedup: {} }).run, true);
  // a "recent" stamp from the future (clock moved) must not block for ever
  assert.equal(commandVerdict({ cmd: a, cmdId: newCmdId(T0, fixedBytes), serverNow: T0, seen: {}, recent: { [commandSignature(a)]: T0 + 999999 }, dedup: {} }).run, true);
});

test('noteCommand: the memory is keyed to the commands\' own stamps, never to the clock', () => {
  const mk = (at, t = 'ring') => readCommand(makeCommand(t, t === 'ring' ? { sec: 5 } : null, { at, from: DEV }));
  const idOf = (at, salt = 0) => newCmdId(at, (n) => fixedBytes(n).map((b) => (b + salt) % 256));
  const cmd = mk(T0);
  const id = idOf(T0);
  let st = noteCommand({ seen: {}, recent: {}, floor: 0 }, { cmd, cmdId: id, serverNow: T0 + 100, ran: true });
  assert.equal(st.seen[id], T0, 'remembered by its inner stamp');
  assert.equal(st.floor, T0 - REPLAY_WINDOW_MS, 'the floor trails the newest handled stamp');
  assert.equal(st.recent[commandSignature(cmd)], T0 + 100);
  // the input is not mutated
  const frozen = Object.freeze({ seen: Object.freeze({}), recent: Object.freeze({}), floor: 0 });
  assert.doesNotThrow(() => noteCommand(frozen, { cmd, cmdId: id, serverNow: T0, ran: true }));
  // a command that did NOT run leaves no dedup trace (an expired press must not shadow a real one)
  const quiet = noteCommand({ seen: {}, recent: {} }, { cmd, cmdId: id, serverNow: T0 + 100, ran: false });
  assert.deepEqual(quiet.recent, {});
  assert.equal(quiet.seen[id], T0);

  // ⚠️ THE CLOCK DOES NOT EXPIRE AN ID. A year later, with nothing newer handled, it is still there.
  const yearLater = noteCommand(st, { serverNow: T0 + 365 * 86400000 });
  assert.equal(yearLater.seen[id], T0, 'time passing alone never forgets a handled command');
  assert.equal(commandVerdict({ cmd, cmdId: id, serverNow: T0 + 5, seen: yearLater.seen, floor: yearLater.floor, recent: {}, dedup: {} }).reason, 'dup-id',
    'so a clock pushed back to T0 cannot re-run it');

  // A NEWER command moves the floor, and forgetting == refusing: the old id leaves `seen`
  // exactly when its stamp falls at or under the floor.
  const newer = mk(T0 + REPLAY_WINDOW_MS + 1);
  const after = noteCommand(st, { cmd: newer, cmdId: idOf(newer.at, 1), serverNow: newer.at, ran: true });
  assert.equal(after.floor, T0 + 1);
  assert.equal(id in after.seen, false, 'forgotten…');
  assert.equal(commandVerdict({ cmd, cmdId: id, serverNow: T0 + 5, seen: after.seen, floor: after.floor, recent: {}, dedup: {} }).reason, 'old',
    '…and refused by the floor in the same step — there is no gap between the two');
  // one inside the window survives beside it
  const near = mk(T0 + REPLAY_WINDOW_MS - 5);
  const both = noteCommand(st, { cmd: near, cmdId: idOf(near.at, 2), serverNow: near.at, ran: true });
  assert.equal(both.seen[id], T0, 'still inside the window ⇒ still remembered');
  assert.equal(both.floor, T0 - 5);

  // the floor never goes DOWN (an older command noted later must not reopen anything)
  const back = noteCommand(after, { cmd: mk(T0 + 1), cmdId: idOf(T0 + 1, 3), serverNow: T0 + 10 });
  assert.equal(back.floor, after.floor);
  assert.equal(Object.keys(back.seen).length, 1, 'an at-or-under-the-floor command is not even stored');
  const inside = noteCommand(after, { cmd: mk(T0 + 10), cmdId: idOf(T0 + 10, 3), serverNow: T0 + 10 });
  assert.equal(inside.floor, after.floor, 'an older-but-inside-the-window command does not move it either');
  assert.equal(Object.keys(inside.seen).length, 2);

  // a FUTURE-stamped command is remembered but must not drag the floor up with it
  const fut = mk(T0 + 30 * 86400000);
  const futId = idOf(fut.at, 4);
  const withFuture = noteCommand(st, { cmd: fut, cmdId: futId, serverNow: T0 + 200, future: true });
  assert.equal(withFuture.floor, st.floor, 'one nonsense stamp cannot make every honest command "old"');
  assert.equal(withFuture.seen[futId], fut.at);
  assert.equal(commandVerdict({ cmd: mk(T0 + 300), cmdId: idOf(T0 + 300, 5), serverNow: T0 + 300, seen: withFuture.seen, floor: withFuture.floor, recent: {}, dedup: {} }).run, true);

  // the dedup window is a courtesy and DOES age by the clock
  const old = noteCommand({ seen: {}, recent: { x: T0 }, floor: 0 }, { serverNow: T0 + DEDUP_MAX_SEC * 1000 + 1 });
  assert.deepEqual(old.recent, {});

  // a flood cannot grow the store — and whatever is dropped by COUNT stays refused
  let big = { seen: {}, recent: {}, floor: 0 };
  const ids = [];
  for (let i = 0; i < 400; i++) {
    const c = mk(T0 + i);
    const cid = idOf(T0 + i, i);
    ids.push([cid, c]);
    big = noteCommand(big, { cmd: c, cmdId: cid, serverNow: T0 + i });
  }
  assert.ok(Object.keys(big.seen).length <= 300);
  for (const [cid, c] of ids) {
    const verdict = commandVerdict({ cmd: c, cmdId: cid, serverNow: T0 + 400, seen: big.seen, floor: big.floor, recent: {}, dedup: {} });
    assert.equal(verdict.run, false, 'every one of the 400 is still refused: ' + verdict.reason);
  }

  // total
  assert.deepEqual(noteCommand(null, {}), { seen: {}, recent: {}, floor: 0 });
  assert.deepEqual(noteCommand(), { seen: {}, recent: {}, floor: 0 });
  assert.deepEqual(noteCommand({ seen: { a: 'x' }, recent: 7, floor: 'junk' }, {}), { seen: {}, recent: {}, floor: 0 });
});

test('the replay window covers the longest command life plus the clock tolerance', () => {
  // otherwise a legitimate late command (still inside its TTL) could sit under the floor
  for (const [t, c] of Object.entries(COMMANDS)) {
    assert.ok(c.ttl + MAX_FUTURE_MS <= REPLAY_WINDOW_MS, t);
  }
});

/* ---------------- wants ---------------- */

test('wants build and read back; the name is checked against the node it was found under', () => {
  const samples = {
    lock: { on: true, afterMs: 300000, durationMs: 1200000, tablet: true },
    contain: { mode: 'folder', folderId: 'cf:abc', durationMs: 600000 },
    volmax: { max: 40, lockKeys: true },
    dim: { pct: 30 },
    fx: { off: true }
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(WANTS).sort(), 'a new want needs a sample here');
  for (const [n, x] of Object.entries(samples)) {
    const w = makeWant(n, x, { at: T0, from: DEV });
    assert.ok(w, n);
    assert.deepEqual(readWant(n, JSON.parse(JSON.stringify(w))), { k: n, x: w.x, at: T0, from: DEV }, n);
    assert.equal(isWantName(n), true);
    assert.ok(WANTS[n].label);
  }
  const lock = makeWant('lock', samples.lock, { at: T0, from: DEV });
  assert.equal(readWant('contain', lock), null, 'a lock envelope under the contain node is not a contain');
  assert.equal(readWant('nope', lock), null);
  assert.equal(isWantName('constructor'), false);
  for (const junk of [null, 1, [], {}, { v: 1, k: 'lock' }, { v: 1, k: 'lock', at: T0 }]) {
    assert.equal(readWant('lock', junk), null);
  }
  // Each refusal on its own, against a want that is otherwise perfectly good — so that no
  // one of them can hide behind another.
  const good = JSON.parse(JSON.stringify(lock));
  assert.ok(readWant('lock', good), 'the baseline reads');
  assert.equal(readWant('lock', { ...good, v: 2 }), null, 'another protocol version is not read as this one');
  for (const at of [undefined, null, 0, -5, NaN, 'soon', Infinity]) {
    assert.equal(readWant('lock', { ...good, at }), null, 'a want with no usable stamp cannot be ordered: ' + String(at));
  }
  assert.equal(readWant('lock', { ...good, x: null }), null, 'no value, no want');
  assert.equal(readWant('lock', { ...good, from: '<script>' }).from, null, 'a junk sender is dropped, not trusted');
});

test('want values: releases are explicit, and junk never LOCKS', () => {
  const rd = (n, x) => { const w = makeWant(n, x, { at: T0, from: DEV }); return w && w.x; };
  assert.deepEqual(rd('lock', { on: false, durationMs: 5 }), { on: false });
  assert.deepEqual(rd('lock', { on: 'true' }), { on: false }, 'only a real true locks');
  assert.deepEqual(rd('lock', { on: true }), { on: true, afterMs: 0, durationMs: 0, tablet: false });
  assert.equal(rd('lock', { on: true, durationMs: 9e15 }).durationMs, 24 * 3600 * 1000, 'capped at a day');
  assert.equal(rd('lock', { on: true, afterMs: -5 }).afterMs, 0);
  assert.equal(rd('lock', null), null);
  assert.equal(rd('contain', { mode: 'sites' }), null, 'an unknown mode is REFUSED: neither a lock nor a release (v1.3.2)');
  assert.equal(rd('contain', { mode: undefined }), null, 'a missing mode is refused too, never read as "off"');
  assert.deepEqual(rd('contain', { mode: 'off' }), { mode: 'off' }, 'the phone\'s release is still the one release');
  assert.equal(rd('contain', { mode: 'folder' }), null, 'a folder lock with no folder is refused');
  assert.deepEqual(rd('contain', { mode: 'app', folderId: 'x' }), { mode: 'app', folderId: null, durationMs: 0 });
  assert.deepEqual(rd('volmax', {}), { max: 100, lockKeys: false }, 'empty = no policy');
  assert.deepEqual(rd('volmax', { max: 'loud', lockKeys: 1 }), { max: 100, lockKeys: false });
  assert.deepEqual(rd('volmax', { max: 0 }), { max: 0, lockKeys: false }, 'a real zero is mute');
  assert.deepEqual(rd('dim', { pct: null }), { pct: 0 });
  assert.deepEqual(rd('dim', { pct: 500 }), { pct: 100 });
  // the dim floor: a request below it is RAISED to it before any app code sees the plan;
  // 0 stays "off" and a negative is "off", never the floor
  assert.deepEqual(rd('dim', { pct: 1 }), { pct: L.DIM_MIN_PCT });
  assert.deepEqual(rd('dim', { pct: L.DIM_MIN_PCT - 1 }), { pct: L.DIM_MIN_PCT });
  assert.deepEqual(rd('dim', { pct: 0 }), { pct: 0 });
  assert.deepEqual(rd('dim', { pct: -40 }), { pct: 0 });
  assert.deepEqual(rd('dim', { pct: 60 }), { pct: 60 });
});

test('dimLevel: 0 is "follow the system", anything else is at least the floor — and junk is never a dark screen', () => {
  assert.ok(Number.isInteger(L.DIM_MIN_PCT) && L.DIM_MIN_PCT >= 5 && L.DIM_MIN_PCT <= 20,
    `a floor of ${L.DIM_MIN_PCT}% — below 5 a tablet looks switched off, above 20 "dim" stops meaning anything`);
  assert.equal(L.dimLevel(0), 0);
  for (let p = 1; p <= L.DIM_MIN_PCT; p++) assert.equal(L.dimLevel(p), L.DIM_MIN_PCT, `${p}% is not raised to the floor`);
  assert.equal(L.dimLevel(L.DIM_MIN_PCT + 1), L.DIM_MIN_PCT + 1);
  assert.equal(L.dimLevel(100), 100);
  assert.equal(L.dimLevel(400), 100);
  assert.equal(L.dimLevel('30'), 30, 'a remembered value comes back as it was written');
  assert.equal(L.dimLevel(0.6), L.DIM_MIN_PCT, '0.6 rounds to 1, and 1 is a request');
  assert.equal(L.dimLevel(0.4), 0);
  // junk is "none": the one unsafe reading of a bad value is a screen left dark
  for (const junk of [null, undefined, '', 'dark', NaN, Infinity, -1, -50, {}, [], true]) {
    assert.equal(L.dimLevel(junk), 0, `${String(junk)} read as a dimming`);
  }
});

test('wantVerdict: only a NEWER stamp applies — a deleted-and-replayed want is stale', () => {
  const w = readWant('lock', makeWant('lock', { on: true }, { at: T0, from: DEV }));
  const v = (o) => wantVerdict({ want: w, serverNow: T0 + 1000, ...o });
  assert.equal(v({ lastAt: 0 }), 'apply');
  assert.equal(v({ lastAt: T0 - 1 }), 'apply');
  assert.equal(v({ lastAt: T0 }), 'stale', 'the same want again (every reconnect redelivers it)');
  assert.equal(v({ lastAt: T0 + 5 }), 'stale', 'last week\'s lock, replayed after a release');
  assert.equal(v({ lastAt: 'junk' }), 'apply');
  // a want from years ago is still applicable if nothing newer was ever acted on — there is
  // no TTL on a desired state; whether it still MEANS anything is lockPlan's question
  assert.equal(wantVerdict({ want: w, lastAt: 0, serverNow: T0 + 365 * 86400000 }), 'apply');
  // ahead of the clock beyond the tolerance: refused, and NOT consumed
  assert.equal(v({ serverNow: T0 - MAX_FUTURE_MS }), 'apply', 'inside the tolerance');
  assert.equal(v({ serverNow: T0 - MAX_FUTURE_MS - 1 }), 'future');
  // no clock, no verdict (fail closed)
  assert.equal(wantVerdict({ want: w, lastAt: 0 }), 'bad');
  assert.equal(wantVerdict({ want: w, lastAt: 0, serverNow: NaN }), 'bad');
  assert.equal(wantVerdict({ want: null, serverNow: T0 }), 'bad');
  assert.equal(wantVerdict(), 'bad');
});

test('lockPlan: durations, not wall-clock times — and a window that already passed never locks late', () => {
  const want = (x, at = T0) => readWant('lock', makeWant('lock', x, { at, from: DEV }));
  const M = 60000;
  assert.deepEqual(lockPlan(want({ on: false }), T0), { kind: 'clear' });
  // lock now for 20 minutes, seen one second later
  assert.deepEqual(lockPlan(want({ on: true, durationMs: 20 * M }), T0 + 1000),
    { kind: 'set', startInMs: 0, remainingMs: 20 * M - 1000, forever: false, tablet: false });
  // the tablet was off for 25 minutes: the whole window is gone
  assert.deepEqual(lockPlan(want({ on: true, durationMs: 20 * M }), T0 + 25 * M), { kind: 'expired' });
  assert.deepEqual(lockPlan(want({ on: true, durationMs: 20 * M }), T0 + 20 * M), { kind: 'expired' }, 'the edge is expired');
  // "5 more minutes, then rest for 10", seen 2 minutes in: 3 left to count, the full 10 after
  assert.deepEqual(lockPlan(want({ on: true, afterMs: 5 * M, durationMs: 10 * M, tablet: true }), T0 + 2 * M),
    { kind: 'set', startInMs: 3 * M, remainingMs: 10 * M, forever: false, tablet: true });
  // …seen 8 minutes in: already resting, 7 left
  assert.deepEqual(lockPlan(want({ on: true, afterMs: 5 * M, durationMs: 10 * M }), T0 + 8 * M),
    { kind: 'set', startInMs: 0, remainingMs: 7 * M, forever: false, tablet: false });
  // until released
  assert.deepEqual(lockPlan(want({ on: true }), T0 + 9 * 3600 * 1000),
    { kind: 'set', startInMs: 0, remainingMs: 0, forever: true, tablet: false });
  // a sender stamped slightly ahead must not STRETCH the lock or the countdown
  const ahead = lockPlan(want({ on: true, afterMs: 5 * M, durationMs: 10 * M }, T0 + 30000), T0);
  assert.equal(ahead.startInMs, 5 * M);
  assert.equal(ahead.remainingMs, 10 * M);
  assert.equal(lockPlan(null, T0).kind, 'bad');
  assert.equal(lockPlan(want({ on: true }), NaN).kind, 'bad');
});

test('containPlan mirrors it for the app/folder lock', () => {
  const want = (x) => readWant('contain', makeWant('contain', x, { at: T0, from: DEV }));
  assert.deepEqual(containPlan(want({ mode: 'off' }), T0), { kind: 'clear' });
  // the pure rule refuses a mode it does not know on its own (the catalog read refuses it first, so this is the second layer)
  assert.deepEqual(containPlan({ at: T0, x: { mode: 'sites' } }, T0), { kind: 'bad' }, 'an unknown mode is refused, never a release (v1.3.2)');
  assert.deepEqual(containPlan({ at: T0, x: { mode: undefined } }, T0), { kind: 'bad' });
  assert.deepEqual(containPlan(want({ mode: 'app', durationMs: 600000 }), T0 + 60000),
    { kind: 'set', mode: 'app', folderId: null, remainingMs: 540000, forever: false });
  assert.deepEqual(containPlan(want({ mode: 'folder', folderId: 'cf:1' }), T0 + 60000),
    { kind: 'set', mode: 'folder', folderId: 'cf:1', remainingMs: 0, forever: true });
  assert.deepEqual(containPlan(want({ mode: 'app', durationMs: 600000 }), T0 + 600000), { kind: 'expired' });
  assert.equal(containPlan(undefined, T0).kind, 'bad');
});

test('evalRemoteLock: the tablet\'s own record — junk is OFF, never a locked tablet', () => {
  const now = 5_000_000;
  const rec = remoteLockRecord({ kind: 'set', startInMs: 60000, remainingMs: 300000, forever: false, tablet: true }, now);
  assert.deepEqual(rec, { startAt: now + 60000, until: now + 360000, tablet: true });
  assert.deepEqual(evalRemoteLock(rec, now + 1000), { phase: 'counting', msLeft: 59000, forever: false, tablet: true, expired: false });
  assert.deepEqual(evalRemoteLock(rec, now + 60000), { phase: 'locked', msLeft: 300000, forever: false, tablet: true, expired: false });
  assert.deepEqual(evalRemoteLock(rec, now + 360000), { phase: 'off', msLeft: 0, forever: false, tablet: false, expired: true });
  const forever = remoteLockRecord({ kind: 'set', startInMs: 0, remainingMs: 0, forever: true, tablet: false }, now);
  assert.deepEqual(forever, { startAt: now, until: 0, tablet: false });
  assert.equal(evalRemoteLock(forever, now + 9e9).phase, 'locked');
  assert.equal(evalRemoteLock(forever, now + 9e9).forever, true);
  for (const junk of [null, undefined, 'x', [], {}, { startAt: 'a', until: 0 }, { startAt: 0, until: 0 },
    { startAt: now, until: -1 }, { startAt: now }, { until: 5 }]) {
    assert.equal(evalRemoteLock(junk, now).phase, 'off', JSON.stringify(junk));
  }
  // "the whole tablet" is the stronger lock, so only a real true asks for it
  assert.equal(evalRemoteLock({ ...rec, tablet: 'yes' }, now + 60000).tablet, false);
  assert.equal(evalRemoteLock({ ...rec, tablet: 1 }, now + 1000).tablet, false);
  assert.equal(remoteLockRecord({ kind: 'clear' }), null);
  assert.equal(remoteLockRecord(null), null);
});

/* ---------------- leases, acks, registry, status ---------------- */

test('a lease is live for its TTL and a far-future stamp is no lease at all', () => {
  const l = readLease(makeLease({ at: T0, from: DEV }));
  assert.deepEqual(l, { at: T0, ttl: LEASE_TTL_MS, from: DEV });
  assert.equal(leaseLive(l, T0 + LEASE_TTL_MS), true);
  assert.equal(leaseLive(l, T0 + LEASE_TTL_MS + 1), false);
  assert.equal(leaseLive(l, T0 - MAX_FUTURE_MS - 1), false, 'never an eternal lease');
  assert.equal(leaseLive(null, T0), false);
  assert.equal(readLease({ v: 1, at: T0, ttl: 9e12 }).ttl, 5 * 60 * 1000, 'capped');
  assert.equal(readLease({ v: 1 }), null);
  assert.equal(makeLease({ at: T0, from: 'x' }), null);
});

test('an ack\'s ok is DERIVED from its code — a blob cannot paint a green tick over a failure', () => {
  assert.deepEqual(readAck(makeAck({ at: T0, ok: true, code: 'ok', from: TAB })), { at: T0, ok: true, code: 'ok', from: TAB });
  assert.equal(readAck(makeAck({ at: T0, ok: false, code: 'locked', from: TAB })).ok, false);
  assert.equal(readAck({ v: 1, at: T0, ok: true, code: 'locked' }).ok, false);
  assert.equal(readAck({ v: 1, at: T0, ok: true, code: '<b>hi</b>' }).code, 'error', 'unknown codes collapse');
  assert.equal(makeAck({ at: T0, ok: true, code: 'expired', from: TAB }).ok, false);
  assert.equal(makeAck({ at: T0, ok: false, from: TAB }).code, 'error');
  assert.equal(ackText(readAck(makeAck({ at: T0, ok: true, from: TAB }))), ACK_CODES.ok);
  assert.equal(ackText(null), '');
  for (const text of Object.values(ACK_CODES)) assert.ok(text.length > 2);
  assert.equal(readAck(null), null);
});

test('registry + status are read totally and clipped — they are drawn on the parent\'s screen', () => {
  const dev = readDeviceRecord(makeDeviceRecord({ name: 'הטאבלט של נועם', model: 'Lenovo TB-X606F', role: 'parent', app: '1.2.0', tv: 1 }, { at: T0 }));
  assert.deepEqual(dev, { at: T0, name: 'הטאבלט של נועם', model: 'Lenovo TB-X606F', role: 'parent', app: '1.2.0', tv: false, fcm: null });
  assert.equal(readDeviceRecord({ v: 1, at: T0, role: 'admin', name: 'x'.repeat(500) }).role, 'controlled', 'unknown role = the default');
  assert.equal(readDeviceRecord({ v: 1, at: T0, name: 'x'.repeat(500) }).name.length, 40);
  assert.equal(readDeviceRecord({ v: 1, at: T0, name: { toString: () => 'boom' } }).name, '');
  assert.equal(readDeviceRecord({ v: 9, at: T0 }), null);

  const st = readStatus(makeStatus({
    fg: true, mode: 'poll', app: '1.2.0', profile: { id: 'p1', name: 'נועם' }, view: 'watch',
    folder: { id: 'cf:1', title: 'שירים' },
    play: { key: 'yt:1', title: 'שיר', pos: 31.6, dur: 180, paused: false },
    vol: 40, volMax: 60, keys: true, dim: 30, batt: 87, chg: true,
    lock: { forever: false, until: T0 + 60000, remote: true, tablet: true },
    contain: { mode: 'folder', title: 'שירים', until: 0 }, kiosk: true, peek: 'capturing', peekWhy: 'timeout',
    want: { lock: { at: T0 - 5, st: 'applied' }, nope: { at: 1 }, dim: 'x' }
  }, { at: T0 }));
  assert.equal(st.play.pos, 32);
  assert.equal(st.mode, 'poll');
  assert.equal(st.peek, 'capturing', 'the overt peek state is published as one of its three words');
  assert.equal(st.peekWhy, 'timeout', 'why the last peek ENDED is a catalogued reason, or nothing');
  assert.deepEqual(st.want, { lock: { at: T0 - 5, st: 'applied' } }, 'only catalogued wants, only well-formed');
  assert.deepEqual(st.lock, { forever: false, until: T0 + 60000, startsAt: 0, remote: true, tablet: true });
  // junk in, defaults out — never a throw, never an object where text is drawn
  const bare = readStatus({ v: 1, at: T0, play: 'x', lock: 7, profile: [], vol: 'loud', batt: null, view: { a: 1 } });
  assert.deepEqual(bare, {
    at: T0, fg: false, mode: 'sse', app: '', profile: null, view: '', folder: null, play: null,
    vol: null, volMax: 100, keys: false, dim: 0, batt: null, chg: false, lock: null, contain: null, kiosk: false,
    peek: 'off', peekWhy: null, call: 'off', fx: null, screen: null, admin: false, loc: 'off', want: {}
  });
  // v1.3.0 — the call, the admin right and the location switch read as their safe answers
  assert.equal(readStatus({ v: 1, at: T0, call: 'capturing', admin: 1, loc: 'on' }).call, 'off', 'an unknown call word is no call');
  assert.equal(readStatus({ v: 1, at: T0, call: 'live', admin: true, loc: 'armed' }).loc, 'armed');
  assert.equal(readStatus({ v: 1, at: T0, call: 'live' }).call, 'live');
  assert.equal(readStatus(null), null);
  assert.equal(readStatus({ v: 1 }), null);
});

test('"connected now" needs a RECENT foreground status', () => {
  const st = readStatus(makeStatus({ fg: true }, { at: T0 }));
  assert.equal(deviceOnline(st, T0 + ONLINE_WINDOW_MS), true);
  assert.equal(deviceOnline(st, T0 + ONLINE_WINDOW_MS + 1), false);
  assert.equal(deviceOnline(readStatus(makeStatus({ fg: false }, { at: T0 })), T0 + 1), false, 'backgrounded is not connected');
  assert.equal(deviceOnline(st, T0 - MAX_FUTURE_MS - 1), false);
  assert.equal(deviceOnline(null, T0), false);
});

test('status publishing: silent unless watched, throttled when watched, forced on the edges', () => {
  const p = (o) => statusPublishPlan({ now: T0, lastAt: T0 - 1000, lastSig: 'a', sig: 'a', ...o });
  assert.equal(p({ leased: false, sig: 'b' }), false, 'nobody watching ⇒ no writes at all');
  assert.equal(p({ force: true }), true, 'foreground/background edges always publish');
  assert.equal(p({ leased: true, sig: 'b', lastAt: T0 - STATUS_MIN_GAP_MS + 1 }), false, 'a change inside the gap waits');
  assert.equal(p({ leased: true, sig: 'b', lastAt: T0 - STATUS_MIN_GAP_MS }), true);
  assert.equal(p({ leased: true, lastAt: T0 - STATUS_HEARTBEAT_MS + 1 }), false, 'unchanged and recent');
  assert.equal(p({ leased: true, lastAt: T0 - STATUS_HEARTBEAT_MS }), true, 'the heartbeat');
  assert.equal(p({ leased: true, lastAt: T0 + 5000 }), true, 'a clock that jumped back must not stall it');
});

/* ---------------- dedup config ---------------- */

test('the parent\'s dedup windows: a JSON string in, defaults for anything unreadable', () => {
  assert.deepEqual(readDedupConfig(null), { ...DEDUP_DEFAULT_SEC });
  assert.deepEqual(readDedupConfig('{not json'), { ...DEDUP_DEFAULT_SEC });
  assert.deepEqual(readDedupConfig('[1,2]'), { ...DEDUP_DEFAULT_SEC });
  const c = readDedupConfig(JSON.stringify({ exit: 30, volume: 4, ring: 99999, say: -4, pause: 'x', hack: 5 }));
  assert.equal(c.exit, 30);
  assert.equal(c.volume, 4);
  assert.equal(c.ring, DEDUP_MAX_SEC, 'clamped');
  assert.equal(c.say, 0);
  assert.equal(c.pause, DEDUP_DEFAULT_SEC.pause, 'junk per type falls back per type');
  assert.equal('hack' in c, false);
  // round trip is stable, and it is a STRING (the synced-settings tie-break compares String(v))
  const s = writeDedupConfig(c);
  assert.equal(typeof s, 'string');
  assert.deepEqual(readDedupConfig(s), c);
  assert.equal(writeDedupConfig(readDedupConfig(s)), s);
});

/* ---------------- transport helpers ---------------- */

test('backoff grows, caps at 30s, and jitters inside ±25%', () => {
  const mid = () => 0.5;
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map((n) => backoffMs(n, mid)), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(backoffMs(2, () => 0), 3000);
  assert.equal(backoffMs(2, () => 1), 5000);
  assert.equal(backoffMs(-3, mid), 1000);
  assert.equal(backoffMs('x', mid), 1000);
  assert.equal(backoffMs(2, () => NaN), 4000, 'a broken RNG must not produce NaN');
  assert.ok(backoffMs(99, () => 1) <= 37500);
});

test('transportMode: stream first, poll after repeated failures, and try the stream again later', () => {
  assert.equal(transportMode({ fails: 0 }), 'sse');
  assert.equal(transportMode({ fails: STREAM_FAILS_BEFORE_POLL - 1 }), 'sse');
  assert.equal(transportMode({ fails: STREAM_FAILS_BEFORE_POLL }), 'poll');
  assert.equal(transportMode({ fails: 9, pollingSince: T0, now: T0 + STREAM_RETRY_MS - 1 }), 'poll');
  assert.equal(transportMode({ fails: 9, pollingSince: T0, now: T0 + STREAM_RETRY_MS }), 'sse');
  assert.equal(transportMode(), 'sse');
});

test('SSE parser: Firebase\'s events, whatever the chunking', () => {
  const wire = 'event: put\ndata: {"path":"/","data":{"a":1}}\n\n'
    + 'event: keep-alive\ndata: null\n\n'
    + ': a comment\n'
    + 'event: patch\ndata: {"path":"/x","data":{"b":2}}\n\n';
  const expected = [
    { event: 'put', data: '{"path":"/","data":{"a":1}}' },
    { event: 'keep-alive', data: 'null' },
    { event: 'patch', data: '{"path":"/x","data":{"b":2}}' }
  ];
  assert.deepEqual(createSseParser().push(wire), expected);
  // every possible split point, and byte-at-a-time
  for (let cut = 1; cut < wire.length; cut++) {
    const p = createSseParser();
    assert.deepEqual(p.push(wire.slice(0, cut)).concat(p.push(wire.slice(cut))), expected, 'cut at ' + cut);
  }
  const p = createSseParser();
  const got = [];
  for (const ch of wire) got.push(...p.push(ch));
  assert.deepEqual(got, expected);
});

test('SSE parser: CRLF, lone CR, a CRLF split across chunks, multi-line data, no trailing blank line', () => {
  assert.deepEqual(createSseParser().push('event: put\r\ndata: 1\r\n\r\n'), [{ event: 'put', data: '1' }]);
  // lone CRs: the LAST one is held (it may be half of a CRLF) until the next chunk decides
  const cr = createSseParser();
  assert.deepEqual(cr.push('event: put\rdata: 1\r\r'), []);
  assert.deepEqual(cr.push('event: patch\r'), [{ event: 'put', data: '1' }]);
  const p = createSseParser();
  assert.deepEqual(p.push('event: put\r'), [], 'a trailing CR is held: it may be half of a CRLF');
  assert.deepEqual(p.push('\ndata: 1\r\n\r'), []);
  assert.deepEqual(p.push('\n'), [{ event: 'put', data: '1' }]);
  assert.deepEqual(createSseParser().push('data: a\ndata: b\n\n'), [{ event: 'message', data: 'a\nb' }]);
  assert.deepEqual(createSseParser().push('data:nospace\n\n'), [{ event: 'message', data: 'nospace' }]);
  assert.deepEqual(createSseParser().push('event: put\ndata: 1\n'), [], 'not dispatched until the blank line');
  assert.deepEqual(createSseParser().push('event: lonely\n\n'), [], 'an event with no data is not dispatched');
  assert.deepEqual(createSseParser().push(null), []);
});

test('SSE parser: a line that never ends is reported, not buffered for ever', () => {
  const p = createSseParser();
  const out = p.push('data: ' + 'x'.repeat(2 * 1024 * 1024 + 10));
  assert.deepEqual(out, [{ event: 'error', data: 'overflow' }]);
  // and the parser is usable again afterwards
  assert.deepEqual(p.push('data: ok\n\n'), [{ event: 'message', data: 'ok' }]);
});

test('applyDbEvent: put replaces, patch merges, null deletes, and emptied parents vanish', () => {
  let r = applyDbEvent(null, 'put', '/', { cmd: { c1: { n: 'a', c: 'b' } }, watch: { n: 'x', c: 'y' } });
  assert.deepEqual(r, { cmd: { c1: { n: 'a', c: 'b' } }, watch: { n: 'x', c: 'y' } });
  const before = r;
  r = applyDbEvent(r, 'put', '/cmd/c2', { n: 'c', c: 'd' });
  assert.deepEqual(Object.keys(r.cmd), ['c1', 'c2']);
  assert.deepEqual(Object.keys(before.cmd), ['c1'], 'the previous root is never mutated');
  r = applyDbEvent(r, 'put', '/cmd/c1', null);
  assert.deepEqual(Object.keys(r.cmd), ['c2']);
  r = applyDbEvent(r, 'put', '/cmd/c2', null);
  assert.equal('cmd' in r, false, 'an emptied parent disappears, as in the database');
  r = applyDbEvent(r, 'patch', '/', { 'want/lock': { n: '1', c: '2' }, watch: null });
  assert.deepEqual(r, { want: { lock: { n: '1', c: '2' } } });
  r = applyDbEvent(r, 'patch', '/want', { lock: null });
  assert.equal(r, null, 'the whole subtree is gone');
  // a put of a subtree containing empties normalizes them away
  assert.deepEqual(applyDbEvent(null, 'put', '/', { a: {}, b: { c: null, d: 1 } }), { b: { d: 1 } });
  assert.equal(applyDbEvent(null, 'put', '/', {}), null);
  // primitives are leaves
  assert.equal(applyDbEvent(null, 'put', '/clk', 123).clk, 123);
  assert.equal(applyDbEvent(5, 'put', '/', null), null);
  // unknown kinds and junk leave the tree alone
  const keep = { a: 1 };
  assert.equal(applyDbEvent(keep, 'keep-alive', '/', null), keep);
  assert.equal(applyDbEvent(keep, 'patch', '/', 'junk'), keep);
  assert.equal(applyDbEvent(undefined, 'cancel', '/', null), null);
});

test('applyDbEvent: a branch of integer keys comes back as an ARRAY, and it is still a branch', () => {
  // the database renders { "0": a, "2": c } as [a, null, c]
  let r = applyDbEvent(null, 'put', '/', { cmd: [{ n: 'a', c: 'b' }, null, { n: 'c', c: 'd' }], watch: { n: 'x', c: 'y' } });
  assert.deepEqual(r, { cmd: { 0: { n: 'a', c: 'b' }, 2: { n: 'c', c: 'd' } }, watch: { n: 'x', c: 'y' } });
  assert.equal(Array.isArray(r.cmd), false);
  assert.deepEqual(Object.keys(r.cmd), ['0', '2'], 'the holes are not keys');
  // the root itself, a patch value, and one nested inside another
  assert.deepEqual(applyDbEvent(null, 'put', '/', [null, { n: 'x', c: 'y' }]), { 1: { n: 'x', c: 'y' } });
  assert.deepEqual(applyDbEvent({ want: { lock: 1 } }, 'patch', '/', { cmd: ['x'] }), { want: { lock: 1 }, cmd: { 0: 'x' } });
  assert.deepEqual(applyDbEvent(null, 'put', '/a', [[1, null], null, [null]]), { a: { 0: { 0: 1 } } });
  assert.equal(applyDbEvent(null, 'put', '/', [null, null]), null, 'an array of nothing is nothing');
  assert.equal(applyDbEvent({ a: 1 }, 'put', '/', []), null);
  // …and what is in it can be addressed and deleted like anything else
  r = applyDbEvent({ cmd: { 0: 'a', 1: 'b' } }, 'put', '/cmd/0', null);
  assert.deepEqual(r, { cmd: { 1: 'b' } });
  assert.equal(applyDbEvent(r, 'put', '/cmd/1', null), null);
});

test('applyDbEvent: a key named __proto__ is a key — visible, and never a prototype', () => {
  // JSON.parse makes it an OWN key; a plain assignment would re-parent the copy and lose it
  const hostile = JSON.parse('{"cmd":{"__proto__":{"n":"a","c":"b"},"c1":{"n":"c","c":"d"}}}');
  let r = applyDbEvent(null, 'put', '/', hostile);
  assert.deepEqual(Object.keys(r.cmd).sort(), ['__proto__', 'c1'], 'visible, so it is counted and swept');
  assert.equal(Object.getPrototypeOf(r.cmd), Object.prototype, 'nothing was re-parented');
  assert.deepEqual(Object.getOwnPropertyDescriptor(r.cmd, '__proto__').value, { n: 'a', c: 'b' });
  assert.equal('n' in {}, false, 'the global prototype is untouched');
  // the same key arriving as a PATH segment
  r = applyDbEvent({ cmd: { c1: 1 } }, 'put', '/cmd/__proto__', { n: 'a', c: 'b' });
  assert.deepEqual(Object.keys(r.cmd).sort(), ['__proto__', 'c1']);
  assert.equal(Object.getPrototypeOf(r.cmd), Object.prototype);
  // a write UNDER it starts from nothing — never from Object.prototype
  r = applyDbEvent({ cmd: { c1: 1 } }, 'put', '/cmd/__proto__/zz', 5);
  assert.equal('zz' in {}, false, 'Object.prototype was not written to');
  assert.deepEqual(Object.keys(r.cmd).sort(), ['__proto__', 'c1']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(r.cmd, '__proto__').value, { zz: 5 });
  // …and so does a write under any other name an object merely INHERITS
  assert.deepEqual(applyDbEvent({ cmd: { c1: 1 } }, 'put', '/cmd/constructor/zz', 5), { cmd: { c1: 1, constructor: { zz: 5 } } });
  assert.equal(Object.prototype.hasOwnProperty.call(Object, 'zz'), false, 'the Object function was not written to');
  // a second event keeps it (the copy is made by spreading, which must carry the own key)
  r = applyDbEvent(r, 'put', '/cmd/c2', 2);
  assert.deepEqual(Object.keys(r.cmd).sort(), ['__proto__', 'c1', 'c2']);
  // …and it can be deleted again
  r = applyDbEvent(r, 'put', '/cmd/__proto__', null);
  assert.deepEqual(r, { cmd: { c1: 1, c2: 2 } });
  assert.equal(Object.prototype.hasOwnProperty.call(r.cmd, '__proto__'), false);
  // deleting one that was never there is a no-op, not a crash
  assert.deepEqual(applyDbEvent({ cmd: { c1: 1 } }, 'put', '/cmd/__proto__', null), { cmd: { c1: 1 } });
});

/* ---------------- device-local lists ---------------- */

test('audit log: newest first, bounded, junk-proof', () => {
  let log = [];
  for (let i = 0; i < 120; i++) log = auditPush(log, { i });
  assert.equal(log.length, 100);
  assert.equal(log[0].i, 119);
  assert.deepEqual(auditPush('junk', { a: 1 }), [{ a: 1 }]);
  assert.deepEqual(auditPush([{ a: 1 }, null, 'x'], null), [{ a: 1 }]);
});

test('the wants outbox keeps ONE entry per (device, want) — the newest', () => {
  let box = outboxPut([], { to: TAB, name: 'lock', at: 1 });
  box = outboxPut(box, { to: TAB, name: 'dim', at: 2 });
  box = outboxPut(box, { to: TAB, name: 'lock', at: 3 });
  assert.deepEqual(box.map((i) => [i.name, i.at]), [['dim', 2], ['lock', 3]]);
  assert.deepEqual(outboxPut(box, { to: 'bad id', name: 'lock' }), box, 'an unaddressable item is not queued');
  assert.deepEqual(outboxPut(box, { to: TAB, name: 'pause' }), box, 'momentary commands NEVER queue');
  assert.deepEqual(outboxDrop(box, TAB, 'lock').map((i) => i.name), ['dim']);
  assert.deepEqual(outboxPut('junk', null), []);
  assert.deepEqual(outboxDrop(null, TAB, 'lock'), []);
});

/* ---------------- words ---------------- */

test('Hebrew time strings', () => {
  assert.equal(agoText(0), 'עכשיו');
  assert.equal(agoText(-5000), 'עכשיו');
  assert.equal(agoText('x'), 'עכשיו');
  assert.equal(agoText(42000), 'לפני 42 שנ׳');
  assert.equal(agoText(3 * 60000), 'לפני 3 דק׳');
  assert.equal(agoText(5 * 3600000), 'לפני 5 שע׳');
  assert.equal(agoText(26 * 3600000), 'אתמול');
  assert.equal(agoText(3 * 86400000), 'לפני 3 ימים');
  assert.equal(clockText(0), '0:00');
  assert.equal(clockText(61000), '1:01');
  assert.equal(clockText(3723000), '1:02:03');
  assert.equal(clockText(-9), '0:00');
  assert.equal(countdownText(0), '');
  assert.equal(countdownText(4.2 * 60000), '⏳ עוד 5 דק׳ ונחים');
  assert.equal(countdownText(45000), '⏳ עוד 0:45 ונחים');
});

test('ringLeftover: a siren that never put the level back is settled DOWNWARD only — a record never makes a tablet louder', () => {
  // the usual case: the stream still sits where the siren forced it
  assert.equal(L.ringLeftover({ back: 30 }, 100), 30);
  assert.equal(L.ringLeftover({ back: 0 }, 100), 0, 'a tablet that was muted goes back to muted — 0 is a level');
  // under a ceiling the launch has already pulled it down to the ceiling: still louder than it was
  assert.equal(L.ringLeftover({ back: 20 }, 40), 20);
  assert.equal(L.ringLeftover({ back: 20 }, 21), 20, 'one step louder is louder');
  // somebody turned it down since — or it is exactly where it was: theirs, and it stays
  assert.equal(L.ringLeftover({ back: 30 }, 30), null);
  assert.equal(L.ringLeftover({ back: 30 }, 10), null, 'a record raised the volume');
  assert.equal(L.ringLeftover({ back: 30 }, 0), null, 'a muted tablet was un-muted by a record');
  // 100 before the ring: there is nothing to put back
  assert.equal(L.ringLeftover({ back: 100 }, 100), null);
  assert.equal(L.ringLeftover({ back: 99 }, 100), 99);
  assert.equal(L.ringLeftover({ back: 29.6 }, 100), 30, 'a level is a whole percent');
  // a stream that cannot be read is not moved on a guess (-1 is how the bridge says "unknown")
  for (const unknown of [-1, null, undefined, NaN, Infinity, '100', true, {}]) {
    assert.equal(L.ringLeftover({ back: 30 }, unknown), null, `moved on a volume of ${String(unknown)}`);
  }
  // junk in the record is no record
  for (const junk of [null, undefined, 30, '30', [], [30], {}, { back: '30' }, { back: null }, { back: NaN }, { back: Infinity }, { back: -1 }, { back: 101 }, { back: true }]) {
    assert.equal(L.ringLeftover(junk, 100), null, `${JSON.stringify(junk)} was read as a level to put back`);
  }
});

test('fixedVolumeRefuses: a device with no volume of its own SAYS so — and never refuses a release', () => {
  const tv = { volumeFixed: true, volume: 100 };
  const tablet = { volumeFixed: false, volume: 40 };
  // a level, and a real ceiling, cannot be honoured on a fixed stream
  assert.equal(L.fixedVolumeRefuses({ kind: 'level' }, tv), true);
  for (const max of [0, 40, 99]) {
    assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max }, tv), true, `a ceiling of ${max}`);
    assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max, lockKeys: true }, tv), true, `a ceiling of ${max}, keys locked`);
    assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max, lockKeys: false }, tv), true, `a ceiling of ${max}, keys free`);
  }
  // …and neither can a BUTTON LOCK (review finding — this used to answer "done"): on a
  // television the system handles the volume keys and they never reach the app, and the
  // level a lock holds natively is one this device cannot set
  assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max: 100, lockKeys: true }, tv), true, 'a lock with no ceiling');
  assert.equal(L.fixedVolumeRefuses({ kind: 'policy', lockKeys: true }, tv), true, 'a lock with no ceiling field at all');
  // the RELEASE is never refused: no ceiling and no lock — and only a LITERAL true is a
  // lock (what the native side reads), so a junk flag cannot turn a release into a refusal
  assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max: 100 }, tv), false);
  for (const lockKeys of [false, undefined, null, 0, 1, 'true', {}, []]) {
    assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max: 100, lockKeys }, tv), false, `a release with lockKeys ${JSON.stringify(lockKeys)}`);
  }
  // an ordinary tablet is never refused
  for (const req of [{ kind: 'level' }, { kind: 'policy', max: 40 }, { kind: 'policy', max: 100 }, { kind: 'policy', max: 100, lockKeys: true }]) {
    assert.equal(L.fixedVolumeRefuses(req, tablet), false);
  }
  // TOTAL, and every doubt is "go ahead" — unreadable facts are the COMMON case (a browser,
  // an older build), and a refusal there would break volume on every device
  for (const facts of [null, undefined, 'x', 7, [], {}, { volumeFixed: 'true' }, { volumeFixed: 1 }, { volumeFixed: null }]) {
    assert.equal(L.fixedVolumeRefuses({ kind: 'level' }, facts), false, JSON.stringify(facts));
    assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max: 10 }, facts), false, JSON.stringify(facts));
    assert.equal(L.fixedVolumeRefuses({ kind: 'policy', max: 100, lockKeys: true }, facts), false, JSON.stringify(facts));
  }
  // a request that is not one of the two, or a ceiling that is not a number (Number(null) is 0!)
  for (const req of [null, undefined, 'level', 5, [], {}, { kind: 'other' }, { kind: 'other', max: 40 }, { max: 40 }, { kind: 'policy' },
    { kind: 'other', lockKeys: true }, { lockKeys: true },
    { kind: 'policy', max: null }, { kind: 'policy', max: '40' }, { kind: 'policy', max: NaN }, { kind: 'policy', max: Infinity }]) {
    assert.equal(L.fixedVolumeRefuses(req, tv), false, JSON.stringify(req));
  }
});

test('cardHoldPlan: EVERY card silences a playing video — and a card that finds silence keeps what the cards before it hold', () => {
  // the first card over a playing video: paused, and remembered as the one to carry on
  assert.deepEqual(L.cardHoldPlan({ playingKey: 'yt:a', heldKey: null, cardsUp: 0 }), { pause: true, heldKey: 'yt:a' });
  // the first card over silence: nothing to carry on — and a hold left by an EARLIER run of
  // cards is not carried into this one
  assert.deepEqual(L.cardHoldPlan({ playingKey: null, heldKey: null, cardsUp: 0 }), { pause: false, heldKey: null });
  assert.deepEqual(L.cardHoldPlan({ playingKey: null, heldKey: 'yt:old', cardsUp: 0 }), { pause: false, heldKey: null }, 'a stale hold starts a video nobody was watching');
  // a second card over silence keeps what the first one holds
  assert.deepEqual(L.cardHoldPlan({ playingKey: null, heldKey: 'yt:a', cardsUp: 1 }), { pause: false, heldKey: 'yt:a' }, 'a second card overwrites what the first one held');
  assert.deepEqual(L.cardHoldPlan({ playingKey: null, heldKey: null, cardsUp: 2 }), { pause: false, heldKey: null });
  // ⚠ the review's finding: a video that started again UNDER a card (a parent's "play", a
  // headset key) is paused by the next card — the siren's, at full volume — and is the one
  // to carry on with afterwards
  assert.deepEqual(L.cardHoldPlan({ playingKey: 'yt:b', heldKey: 'yt:a', cardsUp: 1 }), { pause: true, heldKey: 'yt:b' });
  assert.deepEqual(L.cardHoldPlan({ playingKey: 'yt:b', heldKey: null, cardsUp: 3 }), { pause: true, heldKey: 'yt:b' });
  // TOTAL: a key is a non-empty string; junk pauses nothing and remembers nothing new
  for (const junk of [undefined, null, '', 0, 7, true, {}, []]) {
    assert.deepEqual(L.cardHoldPlan({ playingKey: junk, heldKey: 'yt:a', cardsUp: 1 }), { pause: false, heldKey: 'yt:a' }, 'playingKey ' + JSON.stringify(junk));
    assert.deepEqual(L.cardHoldPlan({ playingKey: null, heldKey: junk, cardsUp: 1 }), { pause: false, heldKey: null }, 'heldKey ' + JSON.stringify(junk));
  }
  for (const junk of [undefined, null, '', '1', NaN, -1, 0, true, {}]) {
    assert.deepEqual(L.cardHoldPlan({ playingKey: null, heldKey: 'yt:a', cardsUp: junk }), { pause: false, heldKey: null }, 'cardsUp ' + String(junk) + ' reads as "the first card"');
  }
  assert.deepEqual(L.cardHoldPlan(), { pause: false, heldKey: null });
  assert.deepEqual(L.cardHoldPlan({}), { pause: false, heldKey: null });
});

test('overlayResume: a dismissed card restarts only the video IT paused, never a person\'s pause', () => {
  const base = { heldKey: 'yt:a', currentKey: 'yt:a', live: true, locked: false, playing: false, userPaused: false };
  assert.equal(L.overlayResume(base), true, 'the plain case: the card paused it, the card is gone');
  // nothing was playing when the card came up — there is nothing to carry on
  assert.equal(L.overlayResume({ ...base, heldKey: null }), false);
  assert.equal(L.overlayResume({ ...base, heldKey: '' }), false);
  // …and "nothing held" never MATCHES "nothing on screen": two nulls are not the same video
  assert.equal(L.overlayResume({ ...base, heldKey: null, currentKey: null }), false);
  assert.equal(L.overlayResume({ ...base, heldKey: '', currentKey: '' }), false);
  assert.equal(L.overlayResume({ ...base, heldKey: 5, currentKey: 5 }), false, 'a key is a non-empty string');
  // the player moved on to another video (or to none) under the card
  assert.equal(L.overlayResume({ ...base, currentKey: 'yt:b' }), false);
  assert.equal(L.overlayResume({ ...base, currentKey: null }), false);
  // the player was torn down, or a rest screen took the device
  assert.equal(L.overlayResume({ ...base, live: false }), false);
  assert.equal(L.overlayResume({ ...base, locked: true }), false);
  // already playing again (somebody pressed play): nothing to do
  assert.equal(L.overlayResume({ ...base, playing: true }), false);
  // THE rule: a pause a person made while the card was up stands
  assert.equal(L.overlayResume({ ...base, userPaused: true }), false);
  // total, and every doubt leaves the video paused
  for (const junk of [undefined, null, {}, { heldKey: 5, currentKey: 5 }, { ...base, live: 'yes' }, { ...base, locked: undefined, live: true, playing: 0 },
    { ...base, userPaused: 'no' }, { ...base, locked: null }]) {
    assert.equal(L.overlayResume(junk === null ? undefined : junk), false);
  }
});

test('statusSummary reads like a sentence for every state', () => {
  const mk = (o, at = T0) => readStatus(makeStatus({ fg: true, profile: { id: 'p', name: 'נועם' }, view: 'gallery', ...o }, { at }));
  assert.equal(statusSummary(null, T0), 'עדיין לא התקבל מצב');
  assert.equal(statusSummary(mk({}), T0 + 1000), 'מחובר · במסך הבית');
  assert.equal(statusSummary(mk({ play: { key: 'k', title: 'שיר', paused: false } }), T0), '▶ שיר');
  assert.equal(statusSummary(mk({ play: { key: 'k', title: '', paused: true } }), T0), '⏸ סרטון');
  assert.equal(statusSummary(mk({ lock: { forever: true } }), T0), 'נעול עד שחרור 🔒');
  assert.equal(statusSummary(mk({ lock: { until: T0 + 90000 } }), T0), 'נעול · נשארו 1:30 🔒');
  // a lock that has not STARTED yet (the countdown) is not shown as locked
  assert.equal(statusSummary(mk({ lock: { until: T0 + 900000, startsAt: T0 + 300000 } }), T0), 'מחובר · במסך הבית');
  assert.equal(statusSummary(mk({ view: 'profiles', profile: null }), T0), 'במסך בחירת הפרופיל');
  assert.equal(statusSummary(mk({ view: 'parent' }), T0), 'במסך ההורים');
  // where in the app: a folder, the search, the approved sites — and the home screen for
  // everything else, a screen name this version never heard of included
  assert.equal(statusSummary(mk({ view: 'folder' }), T0), 'מחובר · בתוך תיקייה');
  assert.equal(statusSummary(mk({ view: 'search' }), T0), 'מחובר · במסך החיפוש');
  assert.equal(statusSummary(mk({ view: 'sites' }), T0), 'מחובר · באתרים המאושרים');
  assert.equal(statusSummary(mk({ view: 'gallery' }), T0), 'מחובר · במסך הבית');
  for (const odd of ['toString', '__proto__', 'constructor', 'hologram', '']) {
    assert.equal(statusSummary(mk({ view: odd }), T0), 'מחובר · במסך הבית', odd);
  }
  assert.match(statusSummary(mk({}), T0 + 5 * 60000), /^נראה לאחרונה לפני 5 דק׳$/);
  assert.match(statusSummary(mk({ fg: false }), T0 + 5 * 60000), /רקע · לפני 5 דק׳$/);
});

test('commandGate: what may act on the screen the tablet is showing', () => {
  // an ordinary child screen: everything goes to its handler
  for (const t of Object.keys(L.COMMANDS)) assert.equal(L.commandGate(t, {}), null, t);
  // the peek is a command the tablet judges itself — no screen blocks the GATE (the tablet's judgement does)
  assert.equal(L.commandGate(undefined, {}), 'unsupported');

  // a parent is holding the tablet (parent screen / code screen): nothing moves under them
  const parent = { parentScreen: true };
  for (const t of ['play', 'next', 'stop', 'home', 'profile', 'exit', 'resume', 'call']) {
    assert.equal(L.commandGate(t, parent), 'parent-screen', t);
  }
  for (const t of ['ping', 'pause', 'volume', 'ring', 'say', 'media', 'refresh', 'rename', 'screen', 'locate', 'look']) {
    assert.equal(L.commandGate(t, parent), null, t + ' does not move the screen');
  }

  // a rest break is on screen: nothing may START a video or walk off the lock screen…
  const locked = { locked: true };
  for (const t of ['play', 'resume', 'next', 'home', 'profile']) assert.equal(L.commandGate(t, locked), 'locked', t);
  // …and a CALL is no exception unless a PARENT's device sent it (the rule of 27.12.2026): a rest keeps
  // every other device away, and only a literal `callerParent: true` opens the lock to a call
  assert.equal(L.commandGate('call', locked), 'locked', 'a call from anyone but a parent');
  assert.equal(L.commandGate('call', { locked: true, callerParent: false }), 'locked');
  assert.equal(L.commandGate('call', { locked: true, callerParent: 'yes' }), 'locked', 'only a literal true opens it');
  assert.equal(L.commandGate('call', { locked: true, callerParent: true }), null, 'a parent rings under any lock');
  // …and a parent's call still answers to what else the screen is doing
  assert.equal(L.commandGate('call', { locked: true, callerParent: true, busy: true }), 'busy');
  assert.equal(L.commandGate('call', { locked: true, callerParent: true, parentScreen: true }), 'parent-screen');
  // …and a parent's call opens nothing else under a lock
  for (const t of ['play', 'resume', 'next', 'home', 'profile']) {
    assert.equal(L.commandGate(t, { locked: true, callerParent: true }), 'locked', t);
  }
  // outside a lock the sender changes nothing
  assert.equal(L.commandGate('call', { callerParent: false }), null);
  // v1.3.2 — a look (the filter and the symbol avatar of a call's picture) is refused under EVERY lock, a parent's
  // device included: it changes what the child's picture shows, and no sender is an exception to "respect every lock"
  for (const lock of [{ locked: true }, { callLocked: true }, { locked: true, callerParent: true }, { callLocked: true, callerParent: true }]) {
    assert.equal(L.commandGate('look', lock), 'locked', JSON.stringify(lock));
  }
  // …and outside a lock it answers to nothing: a setting, like rename, that moves no screen and needs no profile
  assert.equal(L.commandGate('look', {}), null);
  assert.equal(L.commandGate('look', { parentScreen: true }), null);
  assert.equal(L.commandGate('look', { busy: true }), null);
  assert.equal(L.commandGate('look', { hasProfile: false }), null);
  // …but silence, a message, finding the tablet and leaving the app are not an escape — nor is
  // a screen-off (it only darkens) or a location read (it changes nothing the child sees)
  for (const t of ['pause', 'stop', 'exit', 'say', 'media', 'ring', 'volume', 'refresh', 'ping', 'screen', 'locate']) {
    assert.equal(L.commandGate(t, locked), null, t);
  }

  // a dialog is waiting for an answer, or a profile is still loading: nothing new is put
  // on the screen under it — but silence, a stop and leaving the app still obey
  const busy = { busy: true };
  for (const t of ['play', 'resume', 'next', 'home', 'profile', 'call']) assert.equal(L.commandGate(t, busy), 'busy', t);
  for (const t of ['pause', 'stop', 'exit', 'say', 'media', 'ring', 'volume', 'refresh', 'ping', 'rename', 'screen', 'locate']) {
    assert.equal(L.commandGate(t, busy), null, t);
  }

  // the profile picker: there is no library to act on
  const picker = { hasProfile: false };
  for (const t of ['play', 'pause', 'resume', 'next', 'stop', 'home', 'refresh']) assert.equal(L.commandGate(t, picker), 'no-profile', t);
  for (const t of ['ping', 'volume', 'ring', 'say', 'media', 'exit', 'profile', 'rename', 'peek', 'call', 'screen', 'locate']) assert.equal(L.commandGate(t, picker), null, t);
  // …and between them the lists above name EVERY verb: a new one is placed deliberately
  // `peek` is placed deliberately, and NOT behind the parent screen: a parent at the tablet is
  // exactly the one who may judge a peek, and the banner shows over that screen too. The tablet's
  // own judgement (peeklogic.judgePeek) decides it. `call` (v1.3.0) IS behind the parent screen
  // and behind a lock (unless a parent's device sends it) or a busy card (calllogic.judgeRing decides the rest on the tablet), while
  // `screen` and `locate` answer to nothing on the screen: the tablet's own rules judge them.
  const judged = { parent: ['play', 'next', 'stop', 'home', 'profile', 'exit', 'resume', 'ping', 'pause', 'volume', 'ring', 'say', 'media', 'refresh', 'rename', 'peek', 'call', 'screen', 'locate', 'look'] };
  assert.deepEqual([...judged.parent].sort(), Object.keys(L.COMMANDS).sort(), 'a new command must be judged against a parent holding the tablet');

  // the answer a parent can act on first
  assert.equal(L.commandGate('play', { parentScreen: true, busy: true, locked: true, hasProfile: false }), 'parent-screen');
  assert.equal(L.commandGate('play', { busy: true, locked: true, hasProfile: false }), 'busy');
  assert.equal(L.commandGate('play', { locked: true, hasProfile: false }), 'locked');
  assert.equal(L.commandGate('play', { busy: 'yes' }), null, 'only a literal true is busy');
  // only a LITERAL true closes a gate, and only a literal true opens the profile one:
  // junk must never read as "a parent is here" (commands would silently stop working)
  assert.equal(L.commandGate('play', { parentScreen: 'yes', locked: 1 }), null);
  assert.equal(L.commandGate('play', { hasProfile: 'p1' }), 'no-profile');
  assert.equal(L.commandGate('play'), null);
});

test('enablePlan: a family gets ONE key, and never a blind one', () => {
  assert.equal(L.enablePlan({ hasKey: false, backupOn: false, pulled: false }), 'need-backup');
  assert.equal(L.enablePlan({ hasKey: true, backupOn: false, pulled: true }), 'need-backup', 'a key that cannot travel pairs nothing');
  assert.equal(L.enablePlan({ hasKey: true, backupOn: true, pulled: true }), 'adopt');
  assert.equal(L.enablePlan({ hasKey: true, backupOn: true, pulled: false }), 'adopt', 'the key already here is the family\'s');
  assert.equal(L.enablePlan({ hasKey: false, backupOn: true, pulled: true }), 'mint');
  assert.equal(L.enablePlan({ hasKey: false, backupOn: true, pulled: false }), 'retry', 'never mint over a backup that could not be read');
  assert.equal(L.enablePlan(), 'need-backup');
  assert.equal(L.enablePlan({ hasKey: 1, backupOn: 1, pulled: 1 }), 'need-backup', 'junk is not a yes');
});

/* ---------------- words for the parent's remote tab ---------------- */

test('sentText: "sent" and "done" are two signals, and a tablet\'s "no" is said in its own words', () => {
  assert.deepEqual(L.sentText({ state: 'sending' }), { text: 'שולח…', kind: '' });
  assert.deepEqual(L.sentText({ state: 'sent' }), { text: 'נשלח ✓', kind: 'ok' });
  assert.deepEqual(L.sentText({ state: 'done', ack: { ok: true, code: 'ok' } }), { text: 'בוצע ✓✓', kind: 'ok' });
  const no = L.sentText({ state: 'done', ack: { ok: false, code: 'no-video' } });
  assert.equal(no.kind, 'warn');
  assert.ok(no.text.includes(ACK_CODES['no-video']), no.text);
  assert.equal(no.text, 'לא בוצע — ' + ACK_CODES['no-video']);
  // an answer with no readable ack is still "not done", never a green tick
  assert.equal(L.sentText({ state: 'done', ack: null }).kind, 'warn');
  assert.equal(L.sentText({ state: 'done', ack: { ok: 'yes', code: 'ok' } }).kind, 'warn', 'only a literal true is done');
  assert.equal(L.sentText({ state: 'done', ack: { ok: 'yes', code: 'ok' } }).text, 'לא בוצע — ' + ACK_CODES.error,
    'and it never reads "not done — done ✓"');
  // a repeat the "same press" window swallowed is NOT a failure: the first press did it
  assert.deepEqual(L.sentText({ state: 'done', ack: { ok: false, code: 'dup' } }), { text: ACK_CODES.dup, kind: '' });
  assert.equal(ACK_CODES.dup.includes('לא בוצע'), false);
  // ONE sentence for a "no", wherever it is shown — and no reason says "not done" twice
  // …and a handler that ran out of time is not "not done" either: it may still finish, so
  // the sentence does not claim to know — but it IS a warning
  assert.deepEqual(L.sentText({ state: 'done', ack: { ok: false, code: 'slow' } }), { text: ACK_CODES.slow, kind: 'warn' });
  assert.equal(L.refusalText('slow'), ACK_CODES.slow);
  assert.equal(ACK_CODES.slow.includes('לא בוצע'), false);
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: 'slow' } }), { text: ACK_CODES.slow, kind: 'warn' });
  assert.ok(L.auditLine({ at: 1, dir: 'in', t: 'pause', from: null, ok: false, code: 'slow' }).endsWith(' · ' + ACK_CODES.slow));
  for (const code of Object.keys(ACK_CODES)) {
    if (code === 'ok' || code === 'dup' || code === 'slow' || code === 'loc-queued') continue; // said as is (location-ack.test)
    assert.equal(L.refusalText(code), 'לא בוצע — ' + ACK_CODES[code], code);
    assert.equal(ACK_CODES[code].includes('לא בוצע'), false, code + ' would read "not done — … not done"');
    assert.equal(L.sentText({ state: 'done', ack: { ok: false, code } }).text, L.refusalText(code), code);
    assert.equal(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: code } }).text, L.refusalText(code), code);
    assert.ok(L.auditLine({ at: 1, dir: 'in', t: 'pause', from: null, ok: false, code }).endsWith(' · ' + L.refusalText(code)), code);
  }
  for (const junk of ['', 'ok', 'toString', '__proto__', 'constructor', 'hologram', null, undefined, 5, {}]) {
    assert.equal(L.refusalText(junk), 'לא בוצע — ' + ACK_CODES.error, String(junk));
  }
  assert.ok(L.auditLine({ at: 1, dir: 'in', t: 'ping', from: null, ok: false, code: 'dup' }).endsWith(' · ' + ACK_CODES.dup));
  // the tablet never answered: said, not left reading "sent"
  assert.equal(L.sentText({ state: 'noack' }).kind, 'warn');
  const failed = L.sentText({ state: 'failed', error: 'network' });
  assert.equal(failed.kind, 'err');
  assert.ok(failed.text.includes('אין חיבור'), failed.text);
  assert.ok(L.sentText({ state: 'failed', error: 'denied' }).text.includes('חוקי האבטחה'));
  assert.ok(L.sentText({ state: 'failed', error: 'weird' }).text.includes('השליחה נכשלה'));
  for (const junk of [null, undefined, 'sent', 7, [], { state: 'nope' }]) assert.deepEqual(L.sentText(junk), { text: '', kind: '' });
});

test('wantText: queued is said, and an answer to a NEWER stamp is not ours', () => {
  assert.deepEqual(L.wantText({ sent: null }), { text: '', kind: '' });
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'sending' } }), { text: 'שולח…', kind: '' });
  assert.equal(L.wantText({ sent: { at: 5, state: 'queued' } }).kind, 'warn');
  assert.equal(L.wantText({ sent: { at: 5, state: 'failed' } }).kind, 'err');
  // sent, the tablet has not acted on it yet (no ack, or an ack for an OLDER stamp)
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'sent' }, ack: null }), { text: 'נשלח ✓', kind: 'ok' });
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 4, st: 'applied' } }), { text: 'נשלח ✓', kind: 'ok' });
  // exactly ours
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: 'applied' } }), { text: 'בוצע ✓✓', kind: 'ok' });
  const refused = L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: 'no-folder' } });
  assert.equal(refused.kind, 'warn');
  assert.ok(refused.text.includes(ACK_CODES['no-folder']), refused.text);
  assert.ok(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: 'expired' } }).text.includes(ACK_CODES.expired));
  assert.ok(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: 'gibberish' } }).text.includes(ACK_CODES.error));
  // done, and then ended ON THE DEVICE: said in its own words, neither green nor a warning
  for (const word of Object.keys(L.WANT_ENDINGS)) {
    assert.deepEqual(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 5, st: word } }), { text: L.WANT_ENDINGS[word], kind: '' }, word);
    assert.equal(L.isWantEnding(word), true);
    // the two vocabularies never overlap: a word that is both a refusal and an ending
    // would be read differently by wantText and by the activity log
    assert.equal(Object.prototype.hasOwnProperty.call(ACK_CODES, word), false, word);
  }
  assert.deepEqual(Object.keys(L.WANT_ENDINGS), ['released', 'ended', 'changed']);
  // a word is a STRING: a value that merely prints as one ("released" in an array, a boxed
  // string) is junk like any other
  for (const junk of ['applied', 'ok', '', 'toString', '__proto__', 'constructor', null, undefined, 5, {}, [],
    ['released'], new String('ended'), { toString: () => 'changed' }]) {
    assert.equal(L.isWantEnding(junk), false, String(junk));
  }
  // …and the ending of a request that was REPLACED is not this request's news
  assert.equal(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 9, st: 'released' } }).text, 'הוחלף בבקשה חדשה יותר');
  // the activity log on the tablet says it the same way, for a want only
  assert.equal(L.auditLine({ at: 1, dir: 'in', t: 'want:lock', from: null, ok: true, code: 'ended' }), '⬇ ' + L.WANTS.lock.label + ' · ' + L.WANT_ENDINGS.ended);
  assert.match(L.auditLine({ at: 1, dir: 'in', t: 'pause', from: null, ok: true, code: 'ended' }), / · בוצע$/, 'a command has no endings');
  // somebody else's later request: "done" would be a lie about OUR request
  assert.equal(L.wantText({ sent: { at: 5, state: 'sent' }, ack: { at: 9, st: 'applied' } }).kind, '');
  // it waited in the queue and a NEWER request overtook it: never written, and said so
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'replaced' } }), { text: 'הוחלף בבקשה חדשה יותר', kind: '' });
  assert.deepEqual(L.wantText({ sent: { at: 5, state: 'replaced' }, ack: { at: 5, st: 'applied' } }), { text: 'הוחלף בבקשה חדשה יותר', kind: '' },
    'it was never sent, so nothing answers it');
  for (const junk of [null, undefined, 5, 'x', []]) assert.deepEqual(L.wantText(junk), { text: '', kind: '' });
});

test('wantText: a CONNECTED tablet that never acted on a request is said — "sent ✓" is not for ever', () => {
  const sent = { at: T0, state: 'sent' };
  const late = T0 + L.WANT_UNCONFIRMED_MS + 1;
  const NOT_CONFIRMED = { text: 'נשלח, אבל המכשיר לא אישר — שלחו שוב', kind: 'warn' };
  const SENT = { text: 'נשלח ✓', kind: 'ok' };
  // v1.3.2 (review B5): a tablet that is away has not seen the request yet — the line says it waits for the tablet, not "sent ✓"
  const AWAY = { text: 'נשלח — ימתין לחיבור המכשיר', kind: 'warn' };
  // its status was written well after our request, and names no answer to it
  assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt: late }), NOT_CONFIRMED);
  // …or names an answer to an OLDER request (somebody put an earlier one back over ours)
  assert.deepEqual(L.wantText({ sent, ack: { at: T0 - 5, st: 'applied' }, online: true, statAt: late }), NOT_CONFIRMED);
  // not yet late: the boundary itself still reads "sent"
  assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt: late - 1 }), SENT);
  // a tablet that is away has simply not seen it yet: the line says it waits for the tablet, whether or not its status is old
  assert.deepEqual(L.wantText({ sent, ack: null, online: false, statAt: late }), AWAY);
  assert.deepEqual(L.wantText({ sent, ack: null, online: false, statAt: null }), AWAY);
  // a tablet in the BACKGROUND keeps a fresh status (online is false because the app is not on the screen): still away
  assert.deepEqual(L.wantText({ sent, ack: null, online: false, statAt: T0 + 1 }), AWAY);
  // an answer to OURS wins over all of it
  assert.deepEqual(L.wantText({ sent, ack: { at: T0, st: 'applied' }, online: true, statAt: late }), { text: 'בוצע ✓✓', kind: 'ok' });
  // only a literal true is "connected", and only a number is a time
  for (const online of [1, 'true', null, undefined, {}]) assert.deepEqual(L.wantText({ sent, ack: null, online, statAt: late }), SENT, String(online));
  for (const statAt of [null, undefined, 'x', NaN, {}, []]) assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt }), SENT, String(statAt));
  // the wait is longer than a handler's own ceiling (10 s), so a slow tablet is never accused
  assert.ok(L.WANT_UNCONFIRMED_MS > 10 * 1000);
});

test('nextWantStamp: a new request is NEWER than everything its node has held', () => {
  assert.equal(L.nextWantStamp(T0), T0);
  assert.equal(L.nextWantStamp(T0, T0 - 5), T0, 'an older stamp changes nothing');
  assert.equal(L.nextWantStamp(T0, T0), T0 + 1, 'two presses in one millisecond');
  assert.equal(L.nextWantStamp(T0, T0 + 900), T0 + 901, 'the clock estimate was corrected backwards between two presses');
  // the latest of everything it knows, in any order
  for (const known of [[T0 + 5, T0 + 900, T0 + 2], [T0 + 900, T0 + 5, T0 + 2], [T0 + 2, T0 + 5, T0 + 900]]) {
    assert.equal(L.nextWantStamp(T0, ...known), T0 + 901, String(known));
  }
  // …and the result is one the tablet APPLIES over each of them (the rule this exists for)
  for (const last of [T0 - 5, T0, T0 + 900]) {
    const at = L.nextWantStamp(T0, last);
    assert.equal(wantVerdict({ want: { at }, lastAt: last, serverNow: T0 }), 'apply', String(last));
  }
  // a stamp the tablet would refuse as "from the future" is nonsense, and is not chased
  assert.equal(L.nextWantStamp(T0, T0 + MAX_FUTURE_MS), T0 + MAX_FUTURE_MS + 1, 'the last stamp a tablet can have acted on');
  assert.equal(L.nextWantStamp(T0, T0 + MAX_FUTURE_MS + 1), T0, 'poison is not carried forward');
  assert.equal(L.nextWantStamp(T0, T0 + 86400000, T0 + 3), T0 + 4, '…while the sane one beside it still counts');
  // junk is no stamp at all
  for (const junk of [null, undefined, 'x', String(T0 + 50), NaN, Infinity, -Infinity, {}, []]) {
    assert.equal(L.nextWantStamp(T0, junk), T0, String(junk));
  }
  assert.equal(L.nextWantStamp(T0 + 0.7, T0 + 3.2), T0 + 4, 'whole milliseconds');
  for (const junk of [null, undefined, 'x', NaN, Infinity]) assert.equal(L.nextWantStamp(junk), 0, String(junk));
});

test('readOutbox: whatever the store held becomes a queue that can be flushed', () => {
  const lock = makeWant('lock', { on: true, durationMs: 60000 }, { at: T0, from: DEV });
  const later = makeWant('lock', { on: false }, { at: T0 + 5, from: DEV });
  const dim = makeWant('dim', { pct: 30 }, { at: T0 + 1, from: DEV });
  assert.ok(lock && later && dim);
  const good = [{ to: TAB, name: 'lock', want: lock }, { to: TAB, name: 'dim', want: dim }];
  assert.deepEqual(L.readOutbox(JSON.parse(JSON.stringify(good))), good);
  // every kind of junk a store can hand back, mixed in: the good entries survive, in order
  const dirty = [null, 'x', 7, [], {}, { to: TAB }, { to: TAB, name: 'lock' }, { to: TAB, name: 'lock', want: null },
    { to: TAB, name: 'lock', want: 'lock' },
    { to: TAB, name: 'lock', want: { v: 1, k: 'lock' } },   // a want that does not read
    { to: TAB, name: 'dim', want: lock },                   // a lock filed under "dim"
    { to: 'bad id', name: 'lock', want: lock },
    { to: TAB, name: 'pause', want: lock },                 // a momentary command never queues
    good[0], good[1]];
  assert.deepEqual(L.readOutbox(dirty), good);
  // …and each piece of junk ALONE. (In the mixed list a good entry for the same (device,
  // name) comes later, and would have REPLACED a junk one that got through — proving nothing.)
  for (const junk of dirty.slice(0, -2)) assert.deepEqual(L.readOutbox([junk]), [], JSON.stringify(junk));
  // ONE entry per (device, name) — the last stored is the newest intent
  const twice = L.readOutbox([good[0], good[1], { to: TAB, name: 'lock', want: later }]);
  assert.deepEqual(twice.map((i) => [i.name, i.want.at]), [['dim', T0 + 1], ['lock', T0 + 5]]);
  // only the three known fields are kept
  assert.deepEqual(Object.keys(L.readOutbox([{ ...good[0], extra: 1 }])[0]), ['to', 'name', 'want']);
  for (const junk of [null, undefined, 'x', 5, {}, { length: 2, 0: good[0] }]) assert.deepEqual(L.readOutbox(junk), [], String(junk));
  // bounded like the live queue
  const many = Array.from({ length: 60 }, (_, i) => ({ to: 'd' + String(i).padStart(19, '0'), name: 'lock', want: lock }));
  assert.equal(L.readOutbox(many).length, 40);
  // …and every survivor is something outboxPut would itself have kept
  for (const i of L.readOutbox(dirty)) assert.deepEqual(outboxPut([], i), [i]);
});

test('noteResult: how a handled command ended is kept exactly as long as its id is', () => {
  const idOf = (at, salt = 0) => newCmdId(at, (n) => fixedBytes(n).map((b) => (b + salt) % 256));
  const a = idOf(T0);
  const b = idOf(T0 + 1000, 1);
  let res = L.noteResult({}, { [a]: T0 }, a, 'ok');
  assert.deepEqual(res, { [a]: 'ok' });
  res = L.noteResult(res, { [a]: T0, [b]: T0 + 1000 }, b, 'no-video');
  assert.deepEqual(res, { [a]: 'ok', [b]: 'no-video' });
  // an id that fell out of `seen` takes its result with it: the floor refuses that stamp
  // for good, so nobody can ask for its receipt again
  assert.deepEqual(L.noteResult(res, { [b]: T0 + 1000 }), { [b]: 'no-video' });
  // the input is never mutated
  const frozen = Object.freeze({ [a]: 'ok' });
  assert.doesNotThrow(() => L.noteResult(frozen, { [a]: T0, [b]: 1 }, b, 'busy'));
  assert.deepEqual(frozen, { [a]: 'ok' });
  // only an answer the phone can read is kept, under an id that is one
  assert.deepEqual(L.noteResult({}, { [a]: T0 }, a, 'hologram'), {});
  assert.deepEqual(L.noteResult({}, { [a]: T0 }, a, 'toString'), {}, 'inherited names are not codes');
  assert.deepEqual(L.noteResult({}, { [a]: T0 }, 'bad id', 'ok'), {});
  assert.deepEqual(L.noteResult({}, { [a]: T0 }, a, 7), {});
  // junk that came back from storage is dropped, not carried
  assert.deepEqual(L.noteResult({ [a]: 5, [b]: null, 'bad id': 'ok', short: 'ok' }, { [a]: T0, [b]: 1, 'bad id': 1, short: 1 }), {});
  for (const junk of [null, undefined, 'x', 5, []]) assert.deepEqual(L.noteResult(junk, junk), {}, String(junk));
  // bounded: the NEWEST by id (ids sort by time)
  let big = {};
  const seen = {};
  const ids = Array.from({ length: L.RESULTS_MAX + 5 }, (_, i) => idOf(T0 + i * 1000, i));
  for (const id of ids) { seen[id] = 1; big = L.noteResult(big, seen, id, 'ok'); }
  assert.equal(Object.keys(big).length, L.RESULTS_MAX);
  for (const id of ids.slice(0, 5)) assert.equal(id in big, false, 'the oldest went first');
  assert.equal(ids[ids.length - 1] in big, true);
  // …by the id's TIME, not by the order the record happens to be held in: one that came
  // back from storage newest-first must not lose its newest
  const stored = {};
  for (const id of ids.slice(0, L.RESULTS_MAX).reverse()) stored[id] = 'ok';
  const extra = ids[L.RESULTS_MAX];
  const kept = L.noteResult(stored, seen, extra, 'ok');
  assert.equal(Object.keys(kept).length, L.RESULTS_MAX);
  assert.equal(ids[0] in kept, false, 'the OLDEST id went, though it was held last');
  assert.equal(ids[L.RESULTS_MAX - 1] in kept, true, 'the newest stored one stayed, though it was held first');
  assert.equal(extra in kept, true);
});

test('linkText: every phase and link state reads as something a parent can act on', () => {
  assert.equal(L.linkText({ phase: 'unconfigured' }).kind, 'warn');
  assert.equal(L.linkText({ phase: 'nocrypto' }).kind, 'err');
  assert.deepEqual(L.linkText({ phase: 'off' }), { text: 'כבוי', kind: '' });
  assert.equal(L.linkText({ phase: 'idle' }).text, 'מתחיל…');
  assert.deepEqual(L.linkText({ phase: 'ready', link: 'online', mode: 'sse', pubMode: 'idle' }), { text: 'מחובר ✓', kind: 'ok' });
  // the stream was refused: still connected, and said to be slower
  for (const s of [{ mode: 'poll' }, { pubMode: 'poll' }]) {
    const t = L.linkText({ phase: 'ready', link: 'online', ...s });
    assert.equal(t.kind, 'ok');
    assert.ok(t.text.includes('כל כמה שניות'), t.text);
  }
  assert.equal(L.linkText({ phase: 'ready', link: 'denied' }).kind, 'err');
  const off = L.linkText({ phase: 'ready', link: 'offline', queued: 2 });
  assert.equal(off.kind, 'warn');
  assert.ok(off.text.includes('2 בקשות ממתינות'), off.text);
  assert.ok(!L.linkText({ phase: 'ready', link: 'offline', queued: 0 }).text.includes('ממתינות'));
  assert.equal(L.linkText({ phase: 'ready', link: 'unknown' }).text, 'מתחבר…');
  // connected, but the server's clock is not measured yet: nothing is judged until it is,
  // and "connected ✓" would hide why nothing happens
  assert.deepEqual(L.linkText({ phase: 'ready', link: 'online', clock: false }), { text: 'ממתין לשעון השרת…', kind: 'warn' });
  assert.equal(L.linkText({ phase: 'ready', link: 'online', clock: true }).kind, 'ok');
  assert.equal(L.linkText({ phase: 'ready', link: 'online', clock: 0 }).kind, 'ok', 'only a literal false is "not measured"');
  assert.ok(L.linkText({ phase: 'ready', link: 'offline', clock: false }).text.startsWith('אין חיבור'), 'offline is the more useful thing to say');
  assert.equal(L.linkText({ phase: 'ready', link: 'denied', clock: false }).kind, 'err');
  // a branch of the mailbox holds more than this device will read: the parent is told what
  // to DO about it. It outranks "waiting for the clock" and "a few seconds slower" — both
  // are true of a flooded device too, and neither says how to get out
  assert.deepEqual(L.linkText({ phase: 'ready', link: 'online', flood: true }),
    { text: 'תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד', kind: 'err' });
  assert.equal(L.linkText({ phase: 'ready', link: 'online', flood: true, clock: false }).kind, 'err');
  assert.equal(L.linkText({ phase: 'ready', link: 'online', flood: true, mode: 'poll' }).kind, 'err');
  assert.equal(L.linkText({ phase: 'ready', link: 'online', flood: 1 }).kind, 'ok', 'only a literal true is a flood');
  assert.ok(L.linkText({ phase: 'ready', link: 'offline', flood: true }).text.startsWith('אין חיבור'),
    'with no connection THAT is what is wrong right now');
  assert.ok(L.linkText({ phase: 'ready', link: 'denied', flood: true }).text.includes('חוקי האבטחה'));
  for (const junk of [null, undefined, 'ready', 3]) assert.deepEqual(L.linkText(junk), { text: '', kind: '' });
});

test('enableResultText: each way "turn on" can end, and what to do about it', () => {
  assert.equal(L.enableResultText({ ok: true, adopted: true, pushed: true }).kind, 'ok');
  assert.ok(L.enableResultText({ ok: true, adopted: true }).text.includes('הצטרף'));
  const minted = L.enableResultText({ ok: true, adopted: false, pushed: true });
  assert.equal(minted.kind, 'ok');
  assert.ok(minted.text.includes('במכשירים האחרים'), 'the first pairing says what the OTHER devices need');
  // minted but the backup did not take it: the family cannot pair yet, and is told so
  assert.equal(L.enableResultText({ ok: true, adopted: false, pushed: false }).kind, 'warn');
  assert.equal(L.enableResultText({ ok: false, reason: 'need-backup' }).kind, 'warn');
  assert.ok(L.enableResultText({ ok: false, reason: 'need-backup' }).text.includes('Google Drive'));
  assert.equal(L.enableResultText({ ok: false, reason: 'retry' }).kind, 'err');
  assert.equal(L.enableResultText({ ok: false, reason: 'nocrypto' }).kind, 'err');
  // v1.3.1 (review item 12): a key that is not verified against the backup is "not switched on", never "on"
  assert.equal(L.enableResultText({ ok: false, reason: 'unproven' }).kind, 'err');
  assert.ok(L.enableResultText({ ok: false, reason: 'unproven' }).text.includes('לא אומת'), 'the refusal names what is missing');
  for (const junk of [null, undefined, {}, { ok: 'yes' }, { ok: false, reason: 'x' }]) assert.equal(L.enableResultText(junk).kind, 'err');
});

test('statusChips: only what the status carries is said', () => {
  const full = readStatus(makeStatus({
    profile: { id: 'p1', name: 'נועם' }, folder: { id: 'f1', title: 'שירים' },
    play: { key: 'yt:a', title: 'x', pos: 65, dur: 200, paused: false },
    vol: 40, volMax: 60, keys: true, dim: 30, batt: 85, chg: true,
    lock: { remote: true, forever: false, until: T0 + 600000, startsAt: T0 + 120000, tablet: false },
    contain: { mode: 'folder', title: 'שירים', until: T0 + 300000 }
  }, { at: T0 }));
  const chips = L.statusChips(full, T0);
  assert.deepEqual(chips, [
    '👤 נועם', '📁 שירים', '1:05 / 3:20', '⏳ נעילה בעוד 2:00',
    '🔒 נעול בתיקייה "שירים" · נשארו 5:00', '🔊 40% (תקרה 60%) · כפתורים נעולים', '🔅 30%', '🔋 85% ⚡'
  ]);
  // nothing known → nothing said: an unread battery is not "0%", no ceiling is not "(תקרה 100%)"
  const bare = readStatus(makeStatus({}, { at: T0 }));
  assert.deepEqual(L.statusChips(bare, T0), []);
  const plain = readStatus(makeStatus({ vol: 70, volMax: 100, batt: 0 }, { at: T0 }));
  assert.deepEqual(L.statusChips(plain, T0), ['🔊 70%', '🔋 0%'], 'a real 0% battery IS said');
  // a level the device could not READ is not "0%" — and the limits a parent set are still said
  const chipsOf = (o) => L.statusChips(readStatus(makeStatus(o, { at: T0 })), T0);
  assert.deepEqual(chipsOf({ volMax: 60, keys: true }), ['🔊 תקרה 60% · כפתורים נעולים']);
  assert.deepEqual(chipsOf({ keys: true }), ['🔊 כפתורים נעולים']);
  assert.deepEqual(chipsOf({ volMax: 40 }), ['🔊 תקרה 40%']);
  assert.deepEqual(chipsOf({ vol: 0, volMax: 40 }), ['🔊 0% (תקרה 40%)'], 'a real 0% IS said');
  // a lock already running is the HEADLINE's (statusSummary), not a chip; an ended timer says no time
  const running = readStatus(makeStatus({
    lock: { remote: true, forever: true, until: 0, startsAt: 0, tablet: true },
    contain: { mode: 'app', title: '', until: T0 - 5 }
  }, { at: T0 }));
  assert.deepEqual(L.statusChips(running, T0), ['🔒 נעול בתוך האפליקציה']);
  assert.deepEqual(L.statusChips(readStatus(makeStatus({ contain: { mode: 'weird', title: 't', until: 0 } }, { at: T0 })), T0), []);
  for (const junk of [null, undefined, 'x', 4, []]) assert.deepEqual(L.statusChips(junk, T0), []);
});

test('statusChips: a playing video moves on between two reports, a paused one stands still', () => {
  const stat = (play, extra = {}) => readStatus(makeStatus({ fg: true, play: { key: 'yt:a', title: 'x', dur: 200, ...play }, ...extra }, { at: T0 }));
  const playing = stat({ pos: 65, paused: false });
  assert.deepEqual(L.statusChips(playing, T0), ['1:05 / 3:20'], 'the report itself, at its own instant');
  assert.deepEqual(L.statusChips(playing, T0 + 12000), ['1:17 / 3:20'], 'twelve seconds on');
  // never past the end: a clock reading 3:27 of 3:20 is a bug the parent can see
  assert.deepEqual(L.statusChips(stat({ pos: 195, paused: false }), T0 + 12000), ['3:20 / 3:20']);
  // a paused video, and one on a device that went to the background, do not move
  assert.deepEqual(L.statusChips(stat({ pos: 65, paused: true }), T0 + 12000), ['1:05 / 3:20']);
  assert.deepEqual(L.statusChips(stat({ pos: 65, paused: false }, { fg: false }), T0 + 12000), ['1:05 / 3:20']);
  // a report too old to be "now" is shown as it was written — nobody knows what happened since
  assert.deepEqual(L.statusChips(playing, T0 + L.ONLINE_WINDOW_MS + 1), ['1:05 / 3:20']);
  // a reader whose clock is BEHIND the report must not walk the position backwards
  assert.deepEqual(L.statusChips(playing, T0 - 5000), ['1:05 / 3:20']);
});

test('diagnoseLine (E2): a database that refuses the standing request names the rules, in words a parent can act on', () => {
  // the denied answer has its own sentence (the rules must be pasted again); a generic label would not say what to do
  const denied = L.diagnoseLine({ id: 'rules-fx', level: 'fail', detail: 'denied' });
  assert.equal(denied.kind, 'err');
  assert.ok(denied.text.includes('חוקי האבטחה לא מעודכנים'), 'the line does not name the outdated rules: ' + denied.text);
  assert.ok(denied.text.includes('firebase/database.rules.json'), 'the line does not name the file to paste');
  assert.equal(L.diagnoseLine({ id: 'rules-fx', level: 'warn', detail: 'denied' }).kind, 'warn', 'a denied warning is a warning');
});

test('diagnoseLine: an OPEN database is said as the emergency it is', () => {
  assert.equal(L.diagnoseLine({ id: 'config', level: 'ok', detail: '' }).kind, 'ok');
  assert.ok(L.diagnoseLine({ id: 'route', level: 'ok', detail: 'override' }).text.includes('מסלול חלופי'));
  assert.ok(!L.diagnoseLine({ id: 'route', level: 'ok', detail: 'native' }).text.includes('מסלול חלופי'));
  const open = L.diagnoseLine({ id: 'rules-write', level: 'fail', detail: 'open' });
  assert.equal(open.kind, 'err');
  assert.ok(open.text.includes('database.rules.json'), open.text);
  assert.equal(L.diagnoseLine({ id: 'rules-read', level: 'fail', detail: 'open' }).kind, 'err');
  assert.equal(L.diagnoseLine({ id: 'rules-shape', level: 'warn', detail: 'open' }).kind, 'warn');
  const keys = L.diagnoseLine({ id: 'rules-keys', level: 'warn', detail: 'open' });
  assert.equal(keys.kind, 'warn');
  assert.ok(keys.text.includes('database.rules.json'), 'rules deployed before v1.2.0\'s key shapes are said as outdated: ' + keys.text);
  assert.equal(L.diagnoseLine({ id: 'rules-keys', level: 'ok', detail: '' }).text, '✅ שמות הצמתים נאכפים');
  assert.equal(L.diagnoseLine({ id: 'stream', level: 'warn', detail: 'poll' }).kind, 'warn');
  assert.equal(L.diagnoseLine({ id: 'stream', level: 'skip', detail: 'parent' }).kind, '');
  const clock = L.diagnoseLine({ id: 'clock', level: 'fail', detail: 'HTTP 401' });
  assert.equal(clock.kind, 'err');
  assert.ok(clock.text.includes('HTTP 401'));
  // an id this build does not know is shown as it is (clipped), never dropped silently
  assert.ok(L.diagnoseLine({ id: 'new-check', level: 'warn', detail: '' }).text.includes('new-check'));
  for (const junk of [null, undefined, {}, { id: 7 }, 'x']) assert.deepEqual(L.diagnoseLine(junk), { text: '', kind: '' });
});

test('diagnoseLine (S1b/S6/S9): a skipped rules group says why; the route is information; no detail that is not a fixed code reaches the line', () => {
  // S1b: the rules group after a clock that could not be measured
  const skipped = L.diagnoseLine({ id: 'rules', level: 'skip', detail: 'clock' });
  assert.equal(skipped.text, '➖ חוקי האבטחה — לא נבדקו: מדידת השעון נכשלה');
  assert.equal(skipped.kind, '');
  // S9: the route row is how writes travel, not a check: never a tick, never "not checked"
  assert.equal(L.diagnoseLine({ id: 'route', level: 'skip', detail: 'native' }).text, 'ℹ️ אופן הכתיבה');
  assert.equal(L.diagnoseLine({ id: 'route', level: 'skip', detail: 'override' }).text, 'ℹ️ אופן הכתיבה (מסלול חלופי)');
  // S6: a free-text detail (here a URL with a token in it) is left out; the label and the level stay
  const leak = L.diagnoseLine({ id: 'clock', level: 'fail', detail: 'https://db.example/secret?token=abc123' });
  assert.equal(leak.text, '❌ שעון השרת');
  assert.equal(leak.kind, 'err');
  assert.equal(L.diagnoseLine({ id: 'roundtrip', level: 'fail', detail: 'a raw network message' }).text, '❌ כתיבה וקריאה מוצפנות');
  // the fixed codes keep their reason; an HTTP status keeps its own shape, and only a plausible one
  assert.equal(L.diagnoseLine({ id: 'clock', level: 'fail', detail: 'timeout' }).text, '❌ שעון השרת — פסק הזמן');
  assert.equal(L.diagnoseLine({ id: 'clock', level: 'fail', detail: 'denied' }).text, '❌ שעון השרת — אין הרשאה');
  assert.equal(L.diagnoseLine({ id: 'clock', level: 'fail', detail: 'HTTP 503' }).text, '❌ שעון השרת — HTTP 503');
  assert.equal(L.diagnoseLine({ id: 'clock', level: 'fail', detail: 'HTTP 999x' }).text, '❌ שעון השרת');
  assert.equal(L.diagnoseLine({ id: 'clock', level: 'warn', detail: 'network' }).kind, 'warn');
});

test('auditLine: who asked what of whom, and how it ended', () => {
  const names = (id) => ({ [TAB]: 'הטאבלט של נועם', [DEV]: 'הטלפון של אמא' }[id] || '');
  assert.equal(L.auditLine({ dir: 'out', t: 'pause', to: TAB, ok: true, code: 'sent' }, names), '⬆ השהיה · אל הטאבלט של נועם · נשלח');
  assert.equal(L.auditLine({ dir: 'out', t: 'want:lock', to: TAB, ok: true, code: 'queued' }, names), '⬆ נעילת מנוחה · אל הטאבלט של נועם · ממתין בתור');
  assert.ok(L.auditLine({ dir: 'out', t: 'ring', to: TAB, ok: false, code: 'network' }, names).endsWith('לא נשלח — אין חיבור לאינטרנט'));
  assert.equal(L.auditLine({ dir: 'in', t: 'play', from: DEV, ok: true, code: 'ok' }, names), '⬇ ניגון סרטון · מאת הטלפון של אמא · בוצע');
  assert.ok(L.auditLine({ dir: 'in', t: 'want:contain', from: DEV, ok: false, code: 'no-folder' }, names).endsWith('לא בוצע — ' + ACK_CODES['no-folder']));
  // a device that is gone from the registry: the line still reads
  assert.equal(L.auditLine({ dir: 'in', t: 'ping', from: 'dgone000000000000000', ok: true, code: 'ok' }, names), '⬇ בדיקת חיבור · בוצע');
  assert.equal(L.auditLine({ dir: 'in', t: 'ping', from: DEV, ok: true }, () => { throw new Error('x'); }), '⬇ בדיקת חיבור · בוצע');
  // the overt peek: its start is a command like any other; its END is the tablet's own line, with the reason
  assert.equal(L.auditLine({ dir: 'in', t: 'peek', from: DEV, ok: true }, names), '⬇ הצצה · מאת הטלפון של אמא · בוצע');
  assert.equal(L.auditLine({ dir: 'in', t: 'peek', from: DEV, ok: true, code: 'ended:covered' }, names), '⬇ הצצה · מאת הטלפון של אמא · הסתיימה: מסך אחר נפתח במכשיר');
  assert.equal(L.auditLine({ dir: 'in', t: 'peek', from: DEV, ok: true, code: 'ended:nonsense' }, names), '⬇ הצצה · מאת הטלפון של אמא · הסתיימה בשגיאה');
  // a type this build does not know is not invented
  assert.equal(L.auditLine({ dir: 'out', t: 'want:nope', to: TAB, ok: true }, names), '');
  for (const junk of [null, undefined, {}, { t: 5 }, 'x']) assert.equal(L.auditLine(junk, names), '');
});

test('minutesToMs: a duration box holds whole minutes, and junk is the fallback', () => {
  assert.equal(L.minutesToMs(15), 15 * 60000);
  assert.equal(L.minutesToMs('30'), 30 * 60000);
  assert.equal(L.minutesToMs(0), 0, '0 is a real answer: until released');
  assert.equal(L.minutesToMs(99999), 24 * 60 * 60000, 'clamped to a day');
  assert.equal(L.minutesToMs(-5), 0);
  assert.equal(L.minutesToMs('abc', { fallback: 10 }), 10 * 60000);
  assert.equal(L.minutesToMs(null, { fallback: 10 }), 10 * 60000);
  assert.equal(L.minutesToMs(500, { max: 120 }), 120 * 60000);
});

test('rotate / disable / url results: a change that has not reached the backup is SAID', () => {
  assert.equal(L.rotateResultText({ ok: true, pushed: true }).kind, 'ok');
  assert.equal(L.rotateResultText({ ok: true, pushed: false }).kind, 'warn');
  assert.deepEqual(L.rotateResultText({ ok: false, reason: 'need-backup' }), L.enableResultText({ ok: false, reason: 'need-backup' }));
  assert.deepEqual(L.rotateResultText({ ok: false, reason: 'retry' }), L.enableResultText({ ok: false, reason: 'retry' }));
  assert.equal(L.rotateResultText({ ok: false, reason: 'weird' }).kind, 'err');
  assert.equal(L.rotateResultText(null).kind, 'err');

  assert.equal(L.disableResultText({ ok: true, pushed: true }).kind, 'ok');
  assert.equal(L.disableResultText({ ok: true, pushed: false }).kind, 'warn');
  assert.equal(L.disableResultText({ ok: false }).kind, 'err');
  assert.equal(L.disableResultText(undefined).kind, 'err');
  // a refusal with a cause says the cause, not a generic "try again": a foreign key is not switched off from here…
  const foreign = L.disableResultText({ ok: false, reason: 'account' });
  assert.equal(foreign.kind, 'warn');
  assert.match(foreign.text, /חשבון Google אחר/, 'the account, not the switch, is why nothing was turned off');
  assert.notEqual(foreign.text, L.disableResultText({ ok: false }).text, 'the cause is not the generic refusal');
  // v1.3.2: switching ON over the same key says the same cause, and not the generic "try again" (remotehost.enableRemote)
  const foreignOn = L.enableResultText({ ok: false, reason: 'account' });
  assert.equal(foreignOn.kind, 'warn');
  assert.match(foreignOn.text, /חשבון Google אחר/);
  assert.notEqual(foreignOn.text, L.enableResultText({ ok: false }).text);
  // …and an account that cannot be named asks for the connection, the same remedy as switching on
  const unnamed = L.disableResultText({ ok: false, reason: 'retry' });
  assert.equal(unnamed.kind, 'err');
  assert.match(unnamed.text, /חשבון Google/);

  assert.equal(L.urlResultText({ ok: true, pushed: true, url: 'https://x.firebaseio.com' }).kind, 'ok');
  assert.equal(L.urlResultText({ ok: true, pushed: false, url: 'https://x.firebaseio.com' }).kind, 'warn');
  // removing the family's own address has its own words — and, like a save, says so when
  // the other devices were not told (they stay on the address this one has just left)
  const gone = L.urlResultText({ ok: true, pushed: true, url: '' });
  assert.equal(gone.kind, 'ok', 'a removal that reached the backup is answered with a warning');
  assert.ok(gone.text.includes('נמחקה') && !gone.text.includes('נשמרה'), 'a removed address is answered with the sentence of a saved one');
  assert.ok(!gone.text.includes('במכשיר הזה'), 'a removal that reached the backup is announced as one that stayed on this device');
  const alone = L.urlResultText({ ok: true, pushed: false, url: '' });
  assert.equal(alone.kind, 'warn', 'a removal that did not reach the backup is announced as if every device had it');
  assert.ok(alone.text.includes('נמחקה') && !alone.text.includes('נשמרה'), 'a removal that stayed on this device is answered with the sentence of a saved address');
  assert.ok(alone.text.includes('במכשיר הזה') && alone.text.includes('Google Drive'), 'a removal that stayed on this device does not say what the other devices need');
  assert.equal(L.urlResultText({ ok: true, url: '' }).kind, 'warn', 'a removal with no word about the backup is taken for one that reached it');
  assert.equal(L.urlResultText({ ok: false, reason: 'bad' }).kind, 'err');
  assert.equal(L.urlResultText('x').kind, 'err');
});

test('B6: a standing request the tablet holds for its screen is said so, never "send again"; every other line is unchanged', () => {
  const sent = { at: 1000, state: 'sent' };
  const late = 1000 + 16000; // past the 15 s window the tablet has to confirm in
  assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt: late, screenWait: true }), { text: 'נשלח — המכשיר ימתין להדלקת המסך', kind: 'warn' });
  assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt: late, screenWait: false }), { text: 'נשלח, אבל המכשיר לא אישר — שלחו שוב', kind: 'warn' });
  assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt: late }), { text: 'נשלח, אבל המכשיר לא אישר — שלחו שוב', kind: 'warn' }, 'a tablet with no screen word keeps the old line');
  assert.deepEqual(L.wantText({ sent, ack: null, online: true, statAt: 1500, screenWait: true }), { text: 'נשלח ✓', kind: 'ok' }, 'inside the window it is simply sent');
});

test('B5: an OFF that no phone set (the boot read of the switch failed) gets its own sentence, never the "sent from afar" one', () => {
  assert.equal(L.localHeldText(['fx-unread']), 'האפקטים בשיחות כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו');
  assert.equal(L.localHeldText(['fx']), 'הופעלו מרחוק במכשיר הזה: כיבוי האפקטים בשיחות', 'a phone\'s OFF keeps its own words');
  assert.equal(L.localHeldText(['lock', 'fx-unread']), 'הופעלו מרחוק במכשיר הזה: נעילת מנוחה. האפקטים בשיחות כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו');
  assert.ok(!L.localHeldText(['fx-unread']).includes('הופעלו מרחוק'), 'nobody sent it: the sentence never says it was');
});

test('localHeldText: names what a phone left on here, and is silent when nothing is', () => {
  assert.equal(L.localHeldText([]), '');
  assert.equal(L.localHeldText(null), '');
  assert.equal(L.localHeldText('lock'), '');
  assert.equal(L.localHeldText(['lock']), 'הופעלו מרחוק במכשיר הזה: נעילת מנוחה');
  assert.equal(L.localHeldText(['fx']), 'הופעלו מרחוק במכשיר הזה: כיבוי האפקטים בשיחות', 'A1: the call-effects switch is released from this device too');
  assert.equal(L.localHeldText(['lock', 'volume', 'dim']), 'הופעלו מרחוק במכשיר הזה: נעילת מנוחה · הגבלת עוצמת שמע · עמעום מסך');
  // junk and repeats never grow the sentence
  assert.equal(L.localHeldText(['dim', 'nope', 7, 'dim', 'constructor']), 'הופעלו מרחוק במכשיר הזה: עמעום מסך');
});

test('failureCode: what a FAILED action is reported under is one of the catalog\'s words — and never "ok"', () => {
  for (const code of Object.keys(ACK_CODES)) {
    assert.equal(L.failureCode(code), code === 'ok' ? 'error' : code, code);
  }
  // a handler is the app's own code, and what it answers is not trusted to be an answer:
  // nothing, a number, a word nobody knows, a word that every object answers to
  for (const junk of [undefined, null, 0, 7, true, '', ' ', 'OK', 'Error', 'applied', 'released', 'no-such-code',
    'constructor', '__proto__', 'toString', 'hasOwnProperty', {}, [], ['gift'], { code: 'gift' }]) {
    assert.equal(L.failureCode(junk), 'error', String(junk));
  }
  // whatever it returns can be kept for a receipt that is still owed (noteResult keeps
  // known words only) and reads as a failure on the phone (makeAck derives ok from the word)
  for (const code of [...Object.keys(ACK_CODES), 'no-such-code', undefined]) {
    const word = L.failureCode(code);
    assert.deepEqual(L.noteResult({}, { c1234567: 5 }, 'c1234567', word), { c1234567: word }, String(code));
    assert.equal(makeAck({ at: T0, ok: word === 'ok', code: word, from: TAB }).ok, false, String(code));
  }
});

test('transportPlan: a parent\'s pause is always a pause — and "carry on" never plays under a card', () => {
  const plan = (wantPlaying, playing, held) => L.transportPlan({ wantPlaying, playing, held });
  // pause: whatever the player is doing. Under a card the video is silent ALREADY, and it
  // is this very answer (the mark that goes with it) that keeps it silent once the card is gone
  for (const playing of [true, false]) {
    for (const held of [true, false]) assert.equal(plan(false, playing, held), 'pause', `${playing}/${held}`);
  }
  // carry on
  assert.equal(plan(true, true, false), 'none', 'already playing');
  assert.equal(plan(true, true, true), 'none', 'already playing — a card changes nothing about that');
  assert.equal(plan(true, false, false), 'resume');
  assert.equal(plan(true, false, true), 'resume-later', 'never under a card: when the last card is gone');
  // TOTAL: no input at all, and junk in the seat that decides, is a pause — the one answer
  // that can never start a video nobody asked for
  assert.equal(L.transportPlan(), 'pause');
  assert.equal(L.transportPlan({}), 'pause');
  for (const junk of [undefined, null, 0, 1, 'true', 'yes', {}, []]) {
    assert.equal(L.transportPlan({ wantPlaying: junk, playing: false, held: false }), 'pause', 'wantPlaying: ' + String(junk));
  }
  // "playing" and "held" are believed only as exactly true
  assert.equal(L.transportPlan({ wantPlaying: true, playing: 1, held: false }), 'resume');
  assert.equal(L.transportPlan({ wantPlaying: true, playing: false, held: 1 }), 'resume');
  assert.equal(L.transportPlan({ wantPlaying: true, playing: 'yes', held: 'yes' }), 'resume');
});

test('remoteLockStarted: a lock that HELD the tablet — not one still counting, and not junk', () => {
  const rec = { startAt: T0, until: T0 + 60000, tablet: false };
  assert.equal(L.remoteLockStarted(rec, T0 - 1), false, 'still counting toward its start');
  assert.equal(L.remoteLockStarted(rec, T0), true, 'the moment it begins');
  assert.equal(L.remoteLockStarted(rec, T0 + 30000), true);
  assert.equal(L.remoteLockStarted(rec, T0 + 60000), true, 'its time ran out: it DID hold');
  assert.equal(L.remoteLockStarted(rec, T0 + 9e9), true);
  assert.equal(L.remoteLockStarted({ startAt: T0, until: 0 }, T0 + 5), true, 'a lock with no end');
  assert.equal(L.remoteLockStarted({ startAt: T0, until: 0 }, T0 - 5), false);
  // while the lock is on or counting, it agrees with evalRemoteLock about which of the two…
  for (const now of [T0 - 5000, T0 - 1, T0, T0 + 1, T0 + 59999]) {
    assert.equal(L.remoteLockStarted(rec, now), evalRemoteLock(rec, now).phase === 'locked', String(now - T0));
  }
  // …and about junk: what that one reads as "off, never a lock" never held anything
  for (const junk of [null, undefined, 0, 'x', [], {}, { startAt: 0, until: 0 }, { startAt: -5, until: 0 },
    { startAt: 'soon', until: 0 }, { startAt: T0 }, { startAt: T0, until: -1 }, { startAt: T0, until: 'x' },
    { startAt: NaN, until: 0 }, { startAt: Infinity, until: 0 }, { until: T0 + 5 },
    Object.assign([], { startAt: T0, until: 0 }), Object.assign(() => {}, { startAt: T0, until: 0 })]) {
    assert.equal(L.remoteLockStarted(junk, T0 + 9e9), false, JSON.stringify(junk));
    assert.equal(evalRemoteLock(junk, T0 + 9e9).phase, 'off', JSON.stringify(junk));
  }
});

test('armedAfterRest: a countdown armed before the tablet rested starts over — and a rest from the future is not believed', () => {
  const armed = T0;
  // no rest on record: the stamp as it is
  for (const none of [0, null, undefined, '', 'x', NaN, -5, Infinity, -Infinity, {}, []]) {
    assert.equal(L.armedAfterRest(armed, none, T0 + 9e6), armed, 'rest: ' + String(none));
  }
  // rested AFTER it was armed (and not in the future): not armed any more
  assert.equal(L.armedAfterRest(armed, armed + 1, armed + 2), 0);
  assert.equal(L.armedAfterRest(armed, armed + 3600000, armed + 3600000), 0, 'the very moment the rest ended');
  assert.equal(L.armedAfterRest(armed, armed, armed + 5), 0, 'the same instant: the rest wins (the next video simply arms again)');
  // armed AFTER the rest: this IS the fresh countdown — it stands
  assert.equal(L.armedAfterRest(armed, armed - 1, armed + 5), armed);
  assert.equal(L.armedAfterRest(armed, 1, armed + 5), armed);
  // a rest stamped AHEAD of the clock was written by a clock that has since been set back.
  // Believing it would void every countdown — the breaks would silently stop — until the
  // clock caught up with it
  assert.equal(L.armedAfterRest(armed, armed + 3600000, armed + 5), armed);
  assert.equal(L.armedAfterRest(armed, armed + 6, armed + 5), armed);
  // what Preferences hands back is a STRING, or null when nothing was ever written
  assert.equal(L.armedAfterRest(String(armed), String(armed + 10), armed + 20), 0);
  assert.equal(L.armedAfterRest(String(armed), String(armed - 10), armed + 20), armed);
  assert.equal(L.armedAfterRest(null, armed, armed + 20), 0, 'never armed is not armed (Number(null) is 0)');
  for (const junk of [undefined, '', 'x', 0, -1, NaN, Infinity, {}, []]) {
    assert.equal(L.armedAfterRest(junk, 0, T0), 0, 'armed: ' + String(junk));
    assert.equal(L.armedAfterRest(junk, T0 - 5, T0), 0, 'armed (after a rest): ' + String(junk));
    // …whatever the rest is: the answer is a stamp or 0, never the junk itself
    for (const rest of ['x', undefined, -9, T0 + 9e9]) assert.equal(L.armedAfterRest(junk, rest, T0), 0, `armed: ${String(junk)}, rest: ${String(rest)}`);
  }
  // …and the break's own rule reads the answer the way it is meant: 0 is "idle", so the
  // next video arms a fresh countdown; with no rest the stale countdown is DUE, as before
  const later = armed + 3600000;
  assert.equal(evalScheduledLock({ afterMin: 10, armedAt: L.armedAfterRest(armed, armed + 60000, later), now: later }).phase, 'idle');
  assert.equal(evalScheduledLock({ afterMin: 10, armedAt: L.armedAfterRest(armed, 0, later), now: later }).phase, 'due');
  // a break that is ON is not this rule's business: it reads another stamp
  assert.equal(evalScheduledLock({ afterMin: 10, armedAt: L.armedAfterRest(0, later, later), lockedUntil: later + 5000, now: later }).phase, 'locked');
});

test('siteReturnPlan: the website a card closed comes back only onto a screen that is still the child\'s', () => {
  const plan = (o) => L.siteReturnPlan({ url: 'https://kids.example/page', sameView: true, blocked: false, siteLock: false, ...o });
  assert.equal(plan({}), 'reopen');
  // locked to ONE site: that site, whatever page was open and whatever screen is under the card
  assert.equal(plan({ siteLock: true }), 'locked-site');
  assert.equal(plan({ siteLock: true, url: null, sameView: false }), 'locked-site');
  // not the child's screen any more: nothing opens by itself — not even the locked site
  assert.equal(plan({ blocked: true }), 'none');
  assert.equal(plan({ blocked: true, siteLock: true }), 'none');
  // an ordinary visit needs a page to go back to, and the screen it was opened from
  assert.equal(plan({ sameView: false }), 'none', 'a command moved the screen under the card');
  for (const url of [null, undefined, '', 0, 7, {}, ['https://x']]) assert.equal(plan({ url }), 'none', 'url: ' + String(url));
  // TOTAL, and every doubt is "none"
  assert.equal(L.siteReturnPlan(), 'none');
  assert.equal(L.siteReturnPlan({}), 'none');
  for (const junk of [null, 0, 1, 'no', 'false', {}]) assert.equal(plan({ blocked: junk }), 'none', 'blocked: ' + String(junk));
  for (const junk of [1, 'true', {}]) {
    assert.equal(plan({ siteLock: junk }), 'reopen', 'siteLock: ' + String(junk));
    assert.equal(plan({ sameView: junk }), 'none', 'sameView: ' + String(junk));
  }
});

test('cardLeaves: only a WHOLE list can say a device left — a list still being read keeps every card', () => {
  // the field report on v1.2.0: recording a message is a trip to the background (the camera
  // app), the registry is read again from nothing on the way back, and the card dropped
  // with that empty list took the recording with it — "send" then said none was chosen
  assert.equal(L.cardLeaves({ listed: false, whole: true }), true, 'a device missing from a WHOLE list has left the family');
  assert.equal(L.cardLeaves({ listed: false, whole: false }), false,
    'a list that is still being read is not a list the device is missing from — its card (and the recording chosen in it) must stay');
  assert.equal(L.cardLeaves({ listed: true, whole: true }), false, 'a listed device keeps its card');
  assert.equal(L.cardLeaves({ listed: true, whole: false }), false);
  // every doubt KEEPS the card: a card kept too long says "reconnecting", one dropped too
  // early loses what the parent chose or typed in it
  for (const junk of [undefined, null, 0, 1, '', 'true', 'false', {}, []]) {
    assert.equal(L.cardLeaves({ listed: false, whole: junk }), false, `whole=${JSON.stringify(junk)} is not "the list is whole"`);
    assert.equal(L.cardLeaves({ listed: junk, whole: true }), false, `listed=${JSON.stringify(junk)} is not "the device is missing"`);
  }
  assert.equal(L.cardLeaves(), false);
  assert.equal(L.cardLeaves({}), false);
});

test('the refusals a parent reads name what is true: "outside the lock" is not only about folders', () => {
  // the same code answers under a folder lock AND under a websites lock (remotePlay)
  assert.ok(!/תיקי/.test(ACK_CODES['outside-lock']), 'the "outside the lock" refusal still names a folder');
  assert.ok(ACK_CODES['outside-lock'].includes('נעילה'));
});

test('contain: a SITE lock names an approved site by its id — and a site lock with no id is refused, never read as "off"', () => {
  const rd = (x) => { const w = makeWant('contain', x, { at: T0, from: DEV }); return w && w.x; };
  // the id is the tablet's own shortcut id: 'sc:' + 8 hex digits
  assert.deepEqual(rd({ mode: 'site', siteId: 'sc:0a1b2c3d', durationMs: 600000 }),
    { mode: 'site', folderId: null, siteId: 'sc:0a1b2c3d', durationMs: 600000 });
  assert.deepEqual(rd({ mode: 'site', siteId: '  sc:0a1b2c3d  ' }).siteId, 'sc:0a1b2c3d', 'a stray space is trimmed');
  // refused: a missing id (a site lock with nothing to lock is not a lock), an address, a rule id, junk
  for (const bad of [undefined, null, '', 'https://example.com', 'rl:0a1b2c3d', 'sc:0A1B2C3D', 'sc:0a1b2c3', 'sc:0a1b2c3d4', 5, {}]) {
    assert.equal(rd({ mode: 'site', siteId: bad }), null, `siteId ${JSON.stringify(bad)} is refused`);
  }
  assert.equal(rd({ mode: 'site' }), null, 'a site lock without an id is refused');
  // app and folder keep their exact shapes (no siteId key at all)
  assert.deepEqual(rd({ mode: 'app', siteId: 'sc:0a1b2c3d' }), { mode: 'app', folderId: null, durationMs: 0 });
  assert.deepEqual(rd({ mode: 'folder', folderId: 'cf:1' }), { mode: 'folder', folderId: 'cf:1', durationMs: 0 });
});

test('containPlan: a site lock is a lock with the site it names, and it ends and is released like the others', () => {
  const want = (x) => readWant('contain', makeWant('contain', x, { at: T0, from: DEV }));
  assert.deepEqual(containPlan(want({ mode: 'site', siteId: 'sc:0a1b2c3d', durationMs: 600000 }), T0 + 60000),
    { kind: 'set', mode: 'site', folderId: null, remainingMs: 540000, forever: false, siteId: 'sc:0a1b2c3d' });
  assert.deepEqual(containPlan(want({ mode: 'site', siteId: 'sc:0a1b2c3d' }), T0 + 9e9),
    { kind: 'set', mode: 'site', folderId: null, remainingMs: 0, forever: true, siteId: 'sc:0a1b2c3d' }, 'until released');
  assert.deepEqual(containPlan(want({ mode: 'site', siteId: 'sc:0a1b2c3d', durationMs: 600000 }), T0 + 600000), { kind: 'expired' });
  assert.deepEqual(containPlan(want({ mode: 'off' }), T0), { kind: 'clear' }, 'a release still clears a site lock');
});

test('siteLockSupported: only an app that knows the site mode gets one — anything older or unknown is refused', () => {
  assert.equal(L.SITE_LOCK_FROM, '1.2.1');
  for (const v of ['1.2.1', '1.2.2', '1.3.0', '1.9.9', '2.0.0', '1.10.0', '1.2.1-dev', '1.2.1+7']) {
    assert.equal(L.siteLockSupported(v), true, `${v} knows the site mode`);
  }
  // 1.2.0 is the released build that reads an unknown mode as a release — the very case refused
  for (const v of ['1.2.0', '1.2.0-dev', '1.1.1', '1.0.99', '0.9.0', '', ' ', 'latest', '1.2', null, undefined, 3, {}]) {
    assert.equal(L.siteLockSupported(v), false, `${JSON.stringify(v)} does not`);
  }
});

test('peekSupported: the overt peek is offered only to a tablet on 1.3.0 or later — a debug build\'s "-dev" counts, an older or unknown version does not', () => {
  assert.equal(L.PEEK_FROM, '1.3.0');
  for (const v of ['1.3.0', '1.3.0-dev', '1.3.1', '1.4.0', '1.10.0', '2.0.0', '1.3.0+7']) {
    assert.equal(L.peekSupported(v), true, `${v} runs the peek`);
  }
  for (const v of ['1.2.1', '1.2.2', '1.2.1-dev', '1.2.9', '1.1.99', '0.9.0', '', ' ', 'latest', '1.3', null, undefined, 3, {}]) {
    assert.equal(L.peekSupported(v), false, `${JSON.stringify(v)} does not`);
  }
  // the phone's offer follows the same rule: an older tablet gets the version note, never the button
  assert.equal(L.peekOffer({ version: '1.2.1', state: 'armed', known: true }).enabled, false, 'an older tablet is never offered the peek');
  assert.equal(L.peekOffer({ version: '1.3.0-dev', state: 'armed', known: true }).enabled, true, 'an armed 1.3.0 debug build is offered it');
});

test('a start a parent stopped WHILE the camera was opening reaches the phone as "stopped" — the tablet\'s word is kept, not turned into an error', () => {
  const ack = readAck(makeAck({ at: T0, ok: false, code: 'stopped', from: TAB }));
  assert.equal(ack.code, 'stopped', 'the code survives the ack');
  assert.equal(ack.ok, false);
  assert.equal(L.peekRefusalText(ack.code), 'ההצצה נעצרה לפני שהתחילה', 'the phone says it in the words of the tablet\'s table');
  assert.notEqual(L.peekRefusalText(ack.code), L.peekRefusalText('error'), 'and not as a plain failure');
});

test('every peek refusal has words: the tablet\'s codes are ACK_CODES, the viewer\'s are its own, and a junk code reads as the plain refusal', () => {
  const plain = L.peekRefusalText('no-such-code');
  assert.ok(plain.length > 0);
  for (const code of ['native', 'not-armed', 'not-foreground', 'covered', 'peeking', 'in-call', 'no-permission', 'no-media', 'stopped', 'bad', 'no-ack', 'write', 'ended', 'error']) {
    assert.ok(L.peekRefusalText(code).length > 0, `${code} has words`);
  }
  // C8: a peek refused because a call is on says so in its own words, and never the screen-covered ones
  assert.equal(L.peekRefusalText('in-call'), ACK_CODES['in-call'], 'a call on the tablet has its own words');
  assert.notEqual(L.peekRefusalText('in-call'), L.peekRefusalText('covered'));
  assert.equal(L.peekRefusalText('not-armed'), ACK_CODES['not-armed'], 'the tablet\'s own words are the one set the panel shows');
  assert.equal(L.peekRefusalText('ok'), plain, '"ok" is never a refusal');
  for (const junk of [undefined, null, 7, {}, '__proto__', 'constructor']) {
    assert.equal(L.peekRefusalText(junk), plain, `${String(junk)} reads as the plain refusal`);
  }
});

test('the viewer\'s phase is said in words, a refusal by its own reason, and a phase with no words says nothing', () => {
  for (const phase of ['starting', 'connecting', 'live', 'nolink', 'ended']) {
    assert.ok(L.peekPhaseText(phase).length > 0, `${phase} has words`);
  }
  assert.equal(L.peekPhaseText('refused', 'not-armed'), ACK_CODES['not-armed']);
  assert.match(L.peekPhaseText('nolink'), /מחוץ לרשת הבית/, 'a missing live link is not called an end');
  assert.equal(L.peekPhaseText('idle'), '');
  assert.equal(L.peekPhaseText(undefined), '');
});

test('the tablet\'s arming answer is said in words — a refusal says why, and anything that is not an answer says it did not happen', () => {
  assert.match(L.peekArmText({ ok: true, code: 'armed' }), /מאושרת/);
  assert.match(L.peekArmText({ ok: true, code: 'ok' }), /כובתה/);
  assert.match(L.peekArmText({ ok: false, code: 'denied' }), /הרשאה/);
  assert.match(L.peekArmText({ ok: false, code: 'native' }), /לא נתמכת/);
  for (const junk of [null, undefined, 'armed', {}, { code: 'whatever' }]) {
    assert.equal(L.peekArmText(junk), 'לא בוצע. נסו שוב', `${JSON.stringify(junk)} is not an answer`);
  }
});

test('this tablet\'s switch is said in words, and the last peek\'s end follows the state only when there was one', () => {
  assert.match(L.peekSelfText('capturing'), /פועלת/);
  assert.match(L.peekSelfText('armed'), /מאושרת/);
  assert.match(L.peekSelfText('off'), /כבויה/);
  assert.match(L.peekSelfText('armed', 'timeout'), /שתי דקות/);
  assert.match(L.peekSelfText('off', 'covered'), /מסך אחר/);
  assert.doesNotMatch(L.peekSelfText('off', null), /הסתיימה/, 'no end is said when there was none');
});

test('a kept clip\'s line says when it was made, its size and until when it is kept — and junk is never shown as a date', () => {
  const line = L.peekClipLine({ at: Date.UTC(2026, 11, 1, 10, 0), size: 3 * 1048576, keepUntil: Date.UTC(2026, 11, 31) });
  assert.match(line, /3\.0 MB/);
  assert.match(line, /נשמרת עד/);
  assert.equal(L.peekClipLine({}), 'בלי תאריך');
  assert.equal(L.peekClipLine(null), 'בלי תאריך');
  assert.equal(L.peekClipLine({ at: NaN, size: -1, keepUntil: 0 }), 'בלי תאריך');
  assert.doesNotMatch(L.peekClipLine({ at: Date.UTC(2026, 11, 1), size: 'big' }), /MB/);
});

test('a clip that will not play says why, in words', () => {
  assert.match(L.peekClipErrorText('download'), /להוריד/);
  assert.match(L.peekClipErrorText('open'), /מפתח/);
  assert.equal(L.peekClipErrorText('whatever'), L.peekClipErrorText(undefined));
});

test('the site-lock refusal has its own sentence, reported under its own word', () => {
  assert.equal(L.failureCode('no-site'), 'no-site');
  assert.match(ACK_CODES['no-site'], /ברשימה המאושרת/);
});

test('auditLine: a live call\'s own lines (calllogic.callLogLine) are shown as their sentence, never as "בוצע" (v1.3.0)', async () => {
  const C = await import('../www/js/calllogic.js');
  const lines = [
    C.callLogLine('ring-in', { name: 'נועם' }),
    C.callLogLine('accepted', {}),
    C.callLogLine('started', { name: 'הטאבלט של מיה' }),
    C.callLogLine('ended', { reason: 'background' }),
    C.callLogLine('ended', { reason: 'declined' })
  ];
  for (const line of lines) {
    const text = L.auditLine({ at: 1, dir: 'in', t: 'call', from: null, ok: true, code: line });
    assert.equal(text, '⬇ ' + L.COMMANDS.call.label + ' · ' + line, line);
  }
  // the engine's own rows for the command keep their answers: a refusal, a done
  assert.equal(L.auditLine({ at: 1, dir: 'in', t: 'call', from: null, ok: false, code: 'call-off' }),
    '⬇ ' + L.COMMANDS.call.label + ' · ' + L.refusalText('call-off'));
  assert.match(L.auditLine({ at: 1, dir: 'in', t: 'call', from: null, ok: true, code: 'ok' }), / · בוצע$/);
  // only the call's own rows: a sentence-shaped code on another verb is not shown as text
  assert.match(L.auditLine({ at: 1, dir: 'in', t: 'pause', from: null, ok: true, code: lines[0] }), / · בוצע$/);
  // an outgoing row is the sender's line, unchanged
  assert.match(L.auditLine({ at: 1, dir: 'out', t: 'call', to: null, ok: true, code: 'sent' }), / · נשלח$/);
  // a sentence is clipped, and controls never reach the log
  const long = L.auditLine({ at: 1, dir: 'in', t: 'call', from: null, ok: true, code: 'שיחה ' + 'א'.repeat(300) + '\n' });
  assert.ok(Array.from(long.split(' · ').pop()).length <= 120);
  assert.doesNotMatch(long, /\n/);
});

test('deviceRowOrder: connected first, and a row that was shown never moves', () => {
  const kid = (id, name, online) => ({ id, role: 'controlled', online, name });
  const par = (id, name) => ({ id, role: 'parent', online: false, name });
  const list = [par('p1', 'אבא'), kid('k1', 'נועם', false), kid('k2', 'יעל', true), kid('k3', 'אורי', true), par('p0', 'אמא')];
  // no settled order: connected, then not connected, then the parents' devices; by name inside a group
  assert.deepEqual(L.deviceRowOrder(list, null), ['k3', 'k2', 'k1', 'p1', 'p0']);
  // a parent's device is never ranked as connected, whatever its flag says
  assert.equal(L.deviceRowRank({ role: 'parent', online: true }), 2);
  assert.equal(L.deviceRowRank(kid('x', 'x', true)), 0);
  assert.equal(L.deviceRowRank(kid('x', 'x', false)), 1);
  assert.equal(L.deviceRowRank(kid('x', 'x', 'yes')), 1, 'only an explicit true is connected');
  // THE RULE: once shown, a row stays. The tablet that was offline connects and the one on top drops out —
  // the order on the screen is the one the visit settled on (a row that jumps takes the press meant for another)
  const settled = L.deviceRowOrder(list, null);
  const flipped = [par('p1', 'אבא'), kid('k1', 'נועם', true), kid('k2', 'יעל', false), kid('k3', 'אורי', false), par('p0', 'אמא')];
  assert.deepEqual(L.deviceRowOrder(flipped, settled), settled, 'a status change moved a row');
  assert.notDeepEqual(L.deviceRowOrder(flipped, null), settled, 'the fixture does not tell a settled order from a fresh one');
  // a device that joins later goes BELOW the rows already shown, even when it is connected
  assert.deepEqual(L.deviceRowOrder([...flipped, kid('k0', 'א', true)], settled), [...settled, 'k0']);
  // two that join together keep the fresh rule between them
  assert.deepEqual(L.deviceRowOrder([...flipped, kid('k9', 'ת', false), kid('k8', 'ש', true)], settled), [...settled, 'k8', 'k9']);
  // a device missing from the list is not in the answer (its card is the caller's to hold or drop), and the rest keep their places
  assert.deepEqual(L.deviceRowOrder(flipped.filter((d) => d.id !== 'k2'), settled), settled.filter((id) => id !== 'k2'));
  // same name: the id decides, so two paints of one list never swap two rows
  assert.deepEqual(L.deviceRowOrder([kid('b', 'טאבלט', true), kid('a', 'טאבלט', true)], null), ['a', 'b']);
  // total: junk in, a list out, never a throw and never a duplicate
  for (const junk of [undefined, null, 0, '', 'x', {}, [null, 1, 'a', {}, { id: '' }, { id: 5 }]]) {
    assert.deepEqual(L.deviceRowOrder(junk, null), [], 'list: ' + JSON.stringify(junk));
    assert.deepEqual(L.deviceRowOrder([kid('a', 'a', true)], junk), ['a'], 'settled: ' + JSON.stringify(junk));
  }
  assert.deepEqual(L.deviceRowOrder([kid('a', 'a', true), kid('a', 'a', true)], ['a', 'a']), ['a']);
  assert.deepEqual(L.deviceRowOrder([{ id: 'a', role: 'controlled', online: true }, { id: 'b', role: 'controlled', online: true, name: 7 }], null), ['a', 'b'], 'a missing name sorts as empty');
});

test('deviceAutoOpen: a single device to control opens by itself — only on a whole list, and never over the parent\'s own choice', () => {
  const kid = (id) => ({ id, role: 'controlled', online: false, name: id });
  const par = (id) => ({ id, role: 'parent', online: false, name: id });
  assert.equal(L.deviceAutoOpen({ list: [kid('k1')], whole: true, chosen: false }), 'k1');
  // the parents' own devices have nothing to control: they do not make it a choice
  assert.equal(L.deviceAutoOpen({ list: [par('p1'), kid('k1'), par('p2')], whole: true, chosen: false }), 'k1');
  // two to control is a choice, and none is nothing to open (a parent's device does not open by itself)
  assert.equal(L.deviceAutoOpen({ list: [kid('k1'), kid('k2')], whole: true, chosen: false }), null);
  assert.equal(L.deviceAutoOpen({ list: [par('p1')], whole: true, chosen: false }), null);
  assert.equal(L.deviceAutoOpen({ list: [], whole: true, chosen: false }), null);
  // a list still being read may be missing the second tablet
  assert.equal(L.deviceAutoOpen({ list: [kid('k1')], whole: false, chosen: false }), null);
  // the parent closed it (or opened another): it does not spring open again
  assert.equal(L.deviceAutoOpen({ list: [kid('k1')], whole: true, chosen: true }), null);
  // every doubt opens nothing
  for (const junk of [undefined, null, 0, 1, '', 'true', {}, []]) {
    assert.equal(L.deviceAutoOpen({ list: [kid('k1')], whole: junk, chosen: false }), null, 'whole: ' + JSON.stringify(junk));
    if (junk !== false) assert.equal(L.deviceAutoOpen({ list: [kid('k1')], whole: true, chosen: junk }), null, 'chosen: ' + JSON.stringify(junk));
    assert.equal(L.deviceAutoOpen({ list: junk, whole: true, chosen: false }), null, 'list: ' + JSON.stringify(junk));
  }
  assert.equal(L.deviceAutoOpen(), null);
  assert.equal(L.deviceAutoOpen({ list: [{ role: 'controlled' }, null, { id: '', role: 'controlled' }], whole: true, chosen: false }), null);
});

test('deviceRowState: the word on a row — a device nobody hears from is never "connected"', () => {
  assert.deepEqual(L.deviceRowState({ role: 'controlled', online: true }), { word: 'מחובר', kind: 'on' });
  assert.deepEqual(L.deviceRowState({ role: 'controlled', online: false }), { word: 'לא מחובר', kind: 'off' });
  assert.deepEqual(L.deviceRowState({ role: 'parent', online: true }), { word: 'הורה', kind: 'parent' });
  for (const junk of [undefined, null, 0, 1, '', 'true', {}, []]) {
    assert.equal(L.deviceRowState({ role: 'controlled', online: junk }).kind, 'off', 'online: ' + JSON.stringify(junk));
  }
  assert.equal(L.deviceRowState().kind, 'parent');
});
