// rtdb.js — the REST + server-sent-events client (v1.2.0), driven against the in-process
// emulator (tools/fake-rtdb.mjs). No socket is opened: the suite stays "no network".
// (ONE exception, at the bottom and marked: the emulator's own HTTP adapter is exercised
// over the loopback interface, because that adapter is the only part `asFetch` cannot reach.)
//
// Three things are pinned here:
//   1. the client's behaviour on every way a request or a stream can end;
//   2. what goes on the wire (nothing but an opaque path and a body);
//   3. that the emulator enforces the SAME rules the repo ships for the real database —
//      otherwise "green against the emulator" would say nothing about production.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRtdb, normalizeDbUrl, typedDbUrl, STREAM_CONNECT_MS, MAX_BODY_BYTES, ALT_ROUTE_PROBE_MS } from '../www/js/rtdb.js';
import { createServer } from 'node:http';
import {
  createFakeRtdb, asFetch, asHttpHandler, SCHEMA, KEY_RULES, keyAllowed, ENV_MAX, ENV_MAX_BIG, CLOCK_WINDOW_MS, FID_RE
} from '../tools/fake-rtdb.mjs';
import {
  remotePaths, applyDbEvent, ENVELOPE_MAX_C, ENVELOPE_MAX_C_SIG, CLOCK_RULE_WINDOW_MS,
  STREAM_STALE_MS, SEND_TIMEOUT_MS, newDeviceId, newCmdId, newSessionId, isId, WANTS
} from '../www/js/remotelogic.js';

const BASE = 'https://fake.firebaseio.com';
const FID = 'ab'.repeat(32);
const TAB = 'dchildtablet00000002';
const CMD = 'c000000001aaaaaaaaaaa';
const ENV = (c = 'B'.repeat(40)) => ({ n: 'A'.repeat(16), c });

function setup({ fake = {}, net = {} } = {}) {
  const db = createFakeRtdb({ keepAliveMs: 0, ...fake });
  const client = createRtdb({ baseUrl: BASE, fetchImpl: asFetch(db, { baseUrl: BASE }), ...net });
  return { db, net: client, P: remotePaths(FID) };
}

async function until(cond, what = 'condition', ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    if (cond()) return;
    if (Date.now() > end) assert.fail('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Timers the test fires by hand — nothing real is left pending. */
function manualTimers() {
  let seq = 0;
  const timers = new Map();
  return {
    set: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clear: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.ms),
    fire: (ms) => {
      for (const [id, t] of [...timers]) {
        if (t.ms === ms) { timers.delete(id); t.fn(); return true; }
      }
      return false;
    }
  };
}

/* ---------------- configuration ---------------- */

test('normalizeDbUrl: https only (loopback http is the dev emulator), nothing silently dropped', () => {
  assert.equal(normalizeDbUrl('https://my-proj-default-rtdb.europe-west1.firebasedatabase.app/'),
    'https://my-proj-default-rtdb.europe-west1.firebasedatabase.app');
  assert.equal(normalizeDbUrl('  https://x.firebaseio.com  '), 'https://x.firebaseio.com');
  assert.equal(normalizeDbUrl('http://localhost:5173/__rtdb'), 'http://localhost:5173/__rtdb');
  assert.equal(normalizeDbUrl('http://127.0.0.1:9000/'), 'http://127.0.0.1:9000');
  for (const bad of ['http://x.firebaseio.com', 'ftp://x', 'x.firebaseio.com', '', '   ', null, 5, {},
    'https://user:pw@x.firebaseio.com', 'https://x.firebaseio.com/?auth=SECRET', 'https://x.firebaseio.com/#frag',
    'https://x.firebaseio.com/.json', 'javascript:alert(1)']) {
    assert.equal(normalizeDbUrl(bad), '', String(bad));
  }
  // a STRING, never something that merely prints as an address (the per-family override is
  // a synced setting: whatever a peer wrote there is what arrives here)
  for (const bad of [['https://x.firebaseio.com'], { toString: () => 'https://x.firebaseio.com' }, new URL('https://x.firebaseio.com')]) {
    assert.equal(normalizeDbUrl(bad), '', 'not a string');
  }
});

test('typedDbUrl: a blank field — nothing, or only spaces — asks for the build\'s own database; anything else must be a usable address', () => {
  // A field hands over what was typed AS typed: a type=url input strips the spaces of a
  // value set by script, never of one a person typed. So a field cleared down to a stray
  // space arrives as that space — and it is still "back to the database the build ships with"
  for (const blank of ['', ' ', '   ', '\t', ' \n ']) {
    assert.deepEqual(typedDbUrl(blank), { ok: true, url: '' }, JSON.stringify(blank));
  }
  // a usable address is the address it is, whatever was typed around it
  assert.deepEqual(typedDbUrl('  https://x.firebaseio.com/  '), { ok: true, url: 'https://x.firebaseio.com' });
  assert.deepEqual(typedDbUrl('http://localhost:5173/__rtdb'), { ok: true, url: 'http://localhost:5173/__rtdb' });
  // anything else is refused, and a refusal carries no address to store
  for (const bad of ['not an address', 'x.firebaseio.com', 'http://x.firebaseio.com', '  ftp://x  ',
    'https://user:pw@x.firebaseio.com', 'https://x.firebaseio.com/?auth=SECRET', 'https://x.firebaseio.com/.json']) {
    assert.deepEqual(typedDbUrl(bad), { ok: false, url: '' }, bad);
  }
  // …and so is a value that is not text at all: "blank" is something a person typed, and
  // the family's own address is never cleared by a caller's mistake
  for (const junk of [undefined, null, 0, 5, {}, [], ['https://x.firebaseio.com'], new URL('https://x.firebaseio.com')]) {
    assert.deepEqual(typedDbUrl(junk), { ok: false, url: '' }, 'not text');
  }
});

test('an unconfigured client answers "unconfigured" and never fetches', async () => {
  let calls = 0;
  const net = createRtdb({ baseUrl: '', fetchImpl: () => { calls++; throw new Error('must not be called'); } });
  assert.equal(net.configured, false);
  for (const r of [await net.get('a'), await net.put('a', 1), await net.patch('a', {}), await net.remove('a')]) {
    assert.deepEqual(r, { ok: false, status: 0, data: null, error: 'unconfigured' });
  }
  assert.equal((await net.serverTime('a')).ok, false);
  let closed = null;
  net.stream('a', { onEvent() {}, onClose: (c) => { closed = c; } });
  await until(() => closed, 'the close');
  assert.equal(closed.reason, 'http');
  assert.equal(calls, 0);
});

/* ---------------- REST ---------------- */

test('REST round trip — and nothing rides along with it', async () => {
  const { db, net, P } = setup();
  const w = await net.put(P.cmd(TAB, CMD), ENV());
  assert.deepEqual(w, { ok: true, status: 204, data: null, error: null }, 'writes are silent: no echo is downloaded');
  assert.deepEqual((await net.get(P.cmd(TAB, CMD))).data, ENV());
  assert.equal((await net.patch(P.inbox(TAB), { ['cmd/' + CMD]: ENV('C'.repeat(40)) })).ok, true);
  assert.equal((await net.get(P.cmd(TAB, CMD))).data.c, 'C'.repeat(40));
  assert.equal((await net.remove(P.cmd(TAB, CMD))).ok, true);
  assert.deepEqual(await net.get(P.cmd(TAB, CMD)), { ok: true, status: 200, data: null, error: null });
  assert.equal(db.dump(), null, 'an emptied tree is gone');

  // the wire: real methods, no header of ours at all, silent writes, and DELETE asks for nothing
  assert.deepEqual(db.log.map((l) => l.wire), ['PUT', 'GET', 'PATCH', 'GET', 'DELETE', 'GET']);
  for (const l of db.log) assert.deepEqual(l.headers, {}, 'no Content-Type, no Authorization, no custom header');
  assert.deepEqual(db.log.map((l) => l.query), ['?print=silent', '', '?print=silent', '', '', '']);
  assert.equal(net.writeRoute(), 'native');
  // the address is the only thing in the URL
  assert.equal(net.urlFor(P.cmd(TAB, CMD)), `${BASE}/f/${FID}/to/${TAB}/cmd/${CMD}.json`);
});

test('a key is DATA, never syntax: whatever a stranger named a node, the client addresses exactly that node', async () => {
  // The shipped rules say what a node may be NAMED — but a database is only as closed as
  // the rules somebody actually deployed, and in one left open the KEYS in an inbox are a
  // stranger's to choose. The tablet deletes noise by key: a key that could bend the URL
  // (a query string, an encoded slash) would make that delete land somewhere else, and a
  // key that is a property of every object (`__proto__`) must still be a key.
  const { db, net, P } = setup({ fake: { enforceRules: false } });
  for (const key of ['a?print=pretty', 'a%2Fb', 'a b&c=d', 'a+b', '%', '%zz', 'שלום', '__proto__', 'constructor', '0']) {
    const path = `${P.inbox(TAB)}/cmd/${key}`;
    assert.equal((await net.put(path, ENV())).ok, true, key);
    assert.deepEqual(Object.keys(db.dump().f[FID].to[TAB].cmd), [key], 'stored under exactly that key: ' + key);
    assert.deepEqual((await net.get(path)).data, ENV(), key);
    assert.equal((await net.remove(path)).ok, true, key);
    assert.equal(db.dump(), null, 'and removed by exactly that key: ' + key);
  }
  assert.equal(net.urlFor(`${P.inbox(TAB)}/cmd/a?x=1`), `${BASE}/f/${FID}/to/${TAB}/cmd/a%3Fx%3D1.json`);
});

test('the client never writes at the database ROOT — not even where the rules would let it', async () => {
  // enforceRules:false is the database somebody left in "test mode": every write is allowed.
  // A path helper that answered null (or '') must not become "DELETE the whole database".
  const { db, net, P } = setup({ fake: { enforceRules: false } });
  assert.equal((await net.put(P.dev(TAB), ENV())).ok, true);
  const before = JSON.stringify(db.dump());
  const calls = db.log.length;
  for (const path of [null, undefined, '', '/', '//']) {
    for (const r of [await net.remove(path), await net.put(path, { a: 1 }), await net.patch(path, { a: 1 }),
      await net.serverTime(path)]) {
      assert.equal(r.ok, false, String(path));
      assert.equal(r.error, 'bad', String(path));
    }
  }
  assert.equal(db.log.length, calls, 'nothing reached the wire');
  assert.equal(JSON.stringify(db.dump()), before, 'and nothing changed');
  // reading the root is still possible — the in-app diagnostic uses it to prove the rules DENY it
  assert.equal((await net.get('')).ok, true);
});

test('the rules the emulator enforces: a stranger gets nowhere without a family address', async () => {
  const { net, P } = setup();
  const denied = (r, what) => { assert.equal(r.status, 401, what); assert.equal(r.ok, false, what); assert.equal(r.error, 'http'); };
  denied(await net.get(''), 'reading the root');
  denied(await net.get('f'), 'listing the families');
  denied(await net.put('probe/x', 1), 'writing outside the family tree');
  denied(await net.put('f/' + 'AB'.repeat(32) + '/pub/dev/' + TAB, ENV()), 'an upper-case address');
  denied(await net.put('f/' + 'ab'.repeat(31) + '/pub/dev/' + TAB, ENV()), 'a short address');
  denied(await net.get('f/' + 'zz'.repeat(32)), 'a non-hex address');
  // inside a family: only the known shape
  denied(await net.put(P.root + '/junk', ENV()), 'an unknown branch');
  denied(await net.put(P.dev(TAB), { n: 'A'.repeat(16), c: 'x', extra: 1 }), 'an envelope with a third field');
  denied(await net.put(P.dev(TAB), { n: 'short', c: 'x' }), 'a wrong nonce length');
  denied(await net.put(P.dev(TAB), { n: 'A'.repeat(16) }), 'half an envelope');
  denied(await net.put(P.dev(TAB), 'a bare string'), 'a primitive where an envelope belongs');
  denied(await net.put(P.dev(TAB), ENV('x'.repeat(ENV_MAX + 1))), 'an oversized ciphertext');
  assert.equal((await net.put(P.dev(TAB), ENV('x'.repeat(ENV_MAX)))).ok, true, 'exactly at the ceiling');
  assert.equal((await net.put(P.sig('ssession000000000001', 'offer001'), ENV('x'.repeat(ENV_MAX_BIG)))).ok, true, 'signalling may be larger');
  denied(await net.put(P.sig('ssession000000000001', 'offer001'), ENV('x'.repeat(ENV_MAX_BIG + 1))), 'but not unbounded');
  denied(await net.put(P.inbox(TAB) + '/other', ENV()), 'an unknown key in an inbox');
  // …and only under the known NAMES. A well-formed envelope is still refused where the
  // node is not called what the client would call it: these are the names that would turn
  // a branch into an array, shadow a property of every object, or let an inbox grow in a
  // branch nobody sweeps.
  const R = P.root;
  for (const [path, what] of [
    [`${R}/to/${TAB}/cmd/x`, 'a command under a name that is not an id'],
    [`${R}/to/${TAB}/cmd/0`, 'a command named like an array index'],
    [`${R}/to/${TAB}/cmd/__proto__`, 'a command named __proto__'],
    [`${R}/to/${TAB}/cmd/${CMD}x`, 'a command id one character too long'],
    [`${R}/to/${TAB}/cmd/${CMD.slice(0, -1)}`, 'a command id one character too short'],
    [`${R}/to/${TAB}/cmd/${CMD.slice(0, -1)}A`, 'an upper-case character in a command id'],
    [`${R}/to/${TAB}/cmd/d${CMD.slice(1)}`, 'a command id that does not start with c'],
    [`${R}/to/${TAB}/want/zz`, 'a standing request that is not one of the four'],
    [`${R}/to/${TAB}/want/Lock`, 'a standing request in another case'],
    [`${R}/to/${TAB.slice(0, -1)}/watch`, 'a watch lease for a device id that is too short'],
    [`${R}/to/x${TAB.slice(1)}/watch`, 'a watch lease for something that is not a device'],
    [`${R}/to/x${TAB.slice(1)}/cmd/${CMD}`, 'a good command id in the inbox of a bad device id'],
    [`${R}/to/x${TAB.slice(1)}/want/lock`, 'a good request name in the inbox of a bad device id'],
    [`${R}/pub/dev/${TAB}0`, 'a registry card under a device id that is too long'],
    [`${R}/pub/dev/D${TAB.slice(1)}`, 'a registry card under an upper-case id'],
    [`${R}/pub/stat/0`, 'a status named like an array index'],
    [`${R}/pub/ack/${TAB}/x`, 'a receipt for something that is not a command id'],
    [`${R}/pub/ack/x${TAB.slice(1)}/${CMD}`, 'a receipt under something that is not a device id'],
    [`${R}/sig/xsession000000000001/offer001`, 'signalling under something that is not a session id'],
    [`${R}/sig/ssession000000000001/x`, 'a signalling key that is too short'],
    [`${R}/sig/ssession000000000001/${'a'.repeat(41)}`, 'a signalling key that is too long'],
    [`${R}/sig/ssession000000000001/0ffer001`, 'a signalling key that starts with a digit'],
    // a rule's VARIABLE is not a name: a child literally called "$dev" is one more stranger's name
    [`${R}/pub/dev/$dev`, 'a registry card named like the rule variable'],
    [`${R}/to/$dev/watch`, 'a watch lease under the rule variable'],
    [`${R}/to/${TAB}/cmd/$cmd`, 'a command named like the rule variable'],
    [`${R}/to/${TAB}/want/$name`, 'a standing request named like the rule variable']
  ]) denied(await net.put(path, ENV()), what);
  denied(await net.put(`${R}/to/x${TAB.slice(1)}/clk`, { '.sv': 'timestamp' }), 'a clock probe under something that is not a device id');
  assert.equal((await net.put(`${R}/sig/ssession000000000001/${'a'.repeat(40)}`, ENV())).ok, true, 'the longest signalling key');
  // a deep write names its children too — and an ARRAY is a deep write whose children are called 0, 1, 2…
  denied(await net.put(`${R}/to/${TAB}/cmd`, { 0: ENV() }), 'a deep write with an index for a name');
  denied(await net.put(`${R}/to/${TAB}/cmd`, [ENV(), ENV()]), 'an array where a branch belongs');
  denied(await net.put(`${R}/to/${TAB}/want`, { lock: ENV(), fifth: ENV() }), 'a deep write with one unknown request');
  denied(await net.put(`${R}/pub/dev`, { [TAB]: ENV(), nope: ENV() }), 'a deep write with one bad device id');
  denied(await net.patch(`${R}/to/${TAB}`, { 'cmd/x': ENV() }), 'a patch onto a bad name');
  // …but DELETING a node is allowed whatever it is called: validation does not run on a
  // delete, and that is how a device clears noise out of a database whose rules were once open
  assert.equal((await net.remove(`${R}/to/${TAB}/cmd/x`)).ok, true, 'a delete by a name the rules would not admit');
  assert.equal((await net.remove(`${R}/to/${TAB}/want/zz`)).ok, true);
  assert.equal((await net.put(`${R}/to/${TAB}/cmd`, { [CMD]: ENV(), x: null })).ok, true, 'a deep write that only DELETES the badly named child');
  assert.equal((await net.remove(`${R}/to/${TAB}/cmd`)).ok, true);
  // a deep write is judged all the way down: one unknown child anywhere sinks it
  denied(await net.put(P.root + '/pub', { dev: { [TAB]: ENV() }, bogus: 1 }), 'an unknown child inside a deep write');
  denied(await net.put(P.inbox(TAB), { cmd: { [CMD]: ENV() }, other: ENV() }), 'an unknown key inside a whole-inbox write');
  assert.equal((await net.put(P.inbox(TAB), { cmd: { [CMD]: ENV() } })).ok, true, 'the same write without it is fine');
  // Nothing is written INSIDE an envelope here. (The real rules would admit a well-formed
  // field under an EXISTING envelope — that is tampering, and to the client a tampered
  // envelope is noise. The emulator refuses it outright, so no test can come to depend on
  // a partial write the client never makes.)
  denied(await net.put(P.cmd(TAB, CMD) + '/n', 'Z'.repeat(16)), 'a nonce swapped under an existing envelope');
  denied(await net.put(P.cmd(TAB, CMD) + '/c', 'x'), 'a ciphertext swapped under an existing envelope');
  assert.equal((await net.remove(P.inbox(TAB))).ok, true);
  // a multi-path patch is judged per path
  denied(await net.patch(P.inbox(TAB), { ['cmd/' + CMD]: ENV(), junk: 1 }), 'one bad path sinks the patch');
  assert.equal((await net.get(P.cmd(TAB, CMD))).data, null, '…and nothing of it was written');
  // a known family address reads its own subtree
  assert.equal((await net.get(P.root)).ok, true);
});

test('the clock probe can only ever hold the SERVER\'s time — nobody can plant a clock', async () => {
  const { db, net, P } = setup({ fake: { now: () => 5_000_000 } });
  assert.equal((await net.put(P.clk(TAB), { '.sv': 'timestamp' })).ok, true);
  assert.equal(db.dump().f[FID].to[TAB].clk, 5_000_000);
  // a forged number — last week, or next year — is refused by the rules
  for (const forged of [5_000_000 - CLOCK_WINDOW_MS, 5_000_000 + CLOCK_WINDOW_MS, 1, 9e15]) {
    assert.equal((await net.put(P.clk(TAB), forged)).status, 401, String(forged));
  }
  assert.equal((await net.put(P.clk(TAB), 'now')).status, 401);
  assert.equal(db.dump().f[FID].to[TAB].clk, 5_000_000, 'the honest value is still there');
});

test('serverTime: offset against the middle of the round trip, whichever way the echo comes back', async () => {
  for (const echoResolved of [true, false]) {
    const ticks = [100, 300, 300, 300];
    const { db, net, P } = setup({ fake: { now: () => 1_000_000 }, net: { now: () => ticks.shift() } });
    db.echoResolved = echoResolved;
    const r = await net.serverTime(P.clk(TAB));
    assert.deepEqual(r, { ok: true, serverTime: 1_000_000, offset: 1_000_000 - 200, rtt: 200 }, 'echoResolved=' + echoResolved);
    // a numeric echo costs ONE request; the placeholder echo costs a read on top
    assert.deepEqual(db.log.map((l) => l.wire), echoResolved ? ['PUT'] : ['PUT', 'GET']);
    assert.equal(db.log[0].query, '', 'the probe asks for its echo');
  }
  const { db, net, P } = setup();
  db.offline = true;
  assert.deepEqual(await net.serverTime(P.clk(TAB)), { ok: false, status: 0, error: 'network' });
  db.offline = false;
  assert.equal((await net.serverTime('f/' + 'zz'.repeat(32) + '/to/' + TAB + '/clk')).status, 401);
});

test('a write the network refuses as a real PUT goes through as an overridden POST — and stays there', async () => {
  const { db, net, P } = setup();
  db.blockMethods = ['PUT', 'PATCH', 'DELETE']; // what a refused CORS preflight looks like
  assert.equal((await net.put(P.dev(TAB), ENV())).ok, true);
  assert.equal(net.writeRoute(), 'override');
  assert.deepEqual(db.dump().f[FID].pub.dev[TAB], ENV(), 'it really was written');
  const post = db.log.at(-1);
  assert.equal(post.wire, 'POST');
  assert.equal(post.method, 'PUT', 'the server applied it as a PUT');
  assert.match(post.query, /x-http-method-override=PUT/);
  assert.match(post.query, /print=silent/);
  assert.deepEqual(post.headers, {}, 'still no header of ours — a simple request, no preflight');
  // from now on the override is tried FIRST (one request per write, not two)
  const before = db.log.length;
  assert.equal((await net.patch(P.inbox(TAB), { watch: ENV() })).ok, true);
  assert.equal((await net.remove(P.dev(TAB))).ok, true);
  assert.equal(db.log.length - before, 2);
  assert.deepEqual(db.log.slice(before).map((l) => [l.wire, l.method]), [['POST', 'PATCH'], ['POST', 'DELETE']]);
  assert.equal(db.dump().f[FID].pub, undefined, 'the overridden DELETE deleted');
  // the clock probe rides the same route
  assert.equal((await net.serverTime(P.clk(TAB))).ok, true);
});

test('the fallback is for the NETWORK layer only: an HTTP answer or a dead network changes nothing', async () => {
  const { db, net } = setup();
  // an HTTP refusal is an answer — retrying it another way would be a second, pointless write
  assert.equal((await net.put('probe/x', 1)).status, 401);
  assert.equal(db.log.length, 1);
  assert.equal(net.writeRoute(), 'native');
  // truly offline: both routes fail, the first error is reported, and the route does not flip
  db.offline = true;
  assert.deepEqual(await net.put('probe/x', 1), { ok: false, status: 0, data: null, error: 'network' });
  assert.equal(net.writeRoute(), 'native');
  db.offline = false;
  db.failWrites = 1;
  assert.equal((await net.put('probe/x', 1)).status, 503);
});

test('a request that never answers is "timeout" (and is aborted), not a hang', async () => {
  const timers = manualTimers();
  const { db, net, P } = setup({ net: { setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear } });
  db.hang = true;
  const pending = net.get(P.root);
  await until(() => timers.pending().includes(SEND_TIMEOUT_MS), 'the send timer');
  assert.equal(timers.fire(SEND_TIMEOUT_MS), true);
  assert.deepEqual(await pending, { ok: false, status: 0, data: null, error: 'timeout' });
  assert.deepEqual(timers.pending(), [], 'no timer is left behind');
});

/** Has this promise settled yet? (Lets a test prove that NO second request was started.) */
const settledNow = (p) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 30))]);

test('a write that never ANSWERS gets the other route too — a swallowed preflight is not "offline for ever"', async () => {
  // A filter that DROPS the CORS preflight (instead of refusing it) produces a timeout, not
  // a network error. The override was then never tried on exactly the networks it exists
  // for: every write hung for its whole timeout, for ever, while reads kept working.
  const timers = manualTimers();
  const { db, net, P } = setup({ net: { setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear, now: () => 1_000_000 } });
  db.hangMethods = ['PUT', 'PATCH', 'DELETE'];
  const w = net.put(P.dev(TAB), ENV());
  await until(() => timers.pending().length === 1, 'the native attempt');
  assert.equal(timers.fire(SEND_TIMEOUT_MS), true);
  assert.deepEqual(await w, { ok: true, status: 204, data: null, error: null }, 'the override — a simple POST, no preflight — answers');
  assert.equal(net.writeRoute(), 'override', 'and is the route from now on');
  assert.deepEqual(db.dump().f[FID].pub.dev[TAB], ENV(), 'it really was written');
  assert.deepEqual(timers.pending(), [], 'no timer is left behind');
  // one request per write from here, and no timeout paid
  const before = db.log.length;
  assert.equal((await net.patch(P.inbox(TAB), { watch: ENV() })).ok, true);
  assert.equal((await net.remove(P.dev(TAB))).ok, true);
  assert.deepEqual(db.log.slice(before).map((l) => [l.wire, l.method]), [['POST', 'PATCH'], ['POST', 'DELETE']]);
});

test('…but a network that is simply dead does not pay for both routes on every write', async () => {
  const timers = manualTimers();
  let clock = 1_000_000;
  const { db, net, P } = setup({ net: { setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear, now: () => clock } });
  db.hang = true;
  const timeOut = async (what) => {
    await until(() => timers.pending().length === 1, what);
    assert.equal(timers.fire(SEND_TIMEOUT_MS), true, what);
  };
  // the first write to time out asks the other route as well…
  const a = net.put(P.dev(TAB), ENV());
  await timeOut('a: native');
  assert.equal(await settledNow(a), false, 'the other route is being tried');
  await timeOut('a: override');
  assert.deepEqual(await a, { ok: false, status: 0, data: null, error: 'timeout' });
  assert.equal(net.writeRoute(), 'native', 'nothing answered, so nothing is pinned');
  // …the ones after it, inside the gap, pay only for their own
  clock += ALT_ROUTE_PROBE_MS - 1;
  const b = net.remove(P.dev(TAB));
  await timeOut('b: native');
  assert.equal(await settledNow(b), true, 'no second attempt');
  assert.equal((await b).error, 'timeout');
  assert.deepEqual(timers.pending(), []);
  // once the gap has passed the other route is asked again
  clock += 1;
  const c = net.put(P.dev(TAB), ENV());
  await timeOut('c: native');
  assert.equal(await settledNow(c), false);
  await timeOut('c: override');
  assert.equal((await c).error, 'timeout');
  // a clock that went BACKWARDS means "due", never "wait an hour"
  clock -= 3600 * 1000;
  const d = net.put(P.dev(TAB), ENV());
  await timeOut('d: native');
  assert.equal(await settledNow(d), false);
  await timeOut('d: override');
  assert.equal((await d).error, 'timeout');
  assert.equal(db.log.length, 0, 'nothing ever reached the database');
  assert.ok(ALT_ROUTE_PROBE_MS >= 10 * SEND_TIMEOUT_MS, 'rare next to what a timeout costs');
});

test('serverTime times the attempt that ANSWERED — a first route that hung is not part of the round trip', async () => {
  const timers = manualTimers();
  let clock = 50_000;
  const { db, net, P } = setup({
    fake: { now: () => 9_000_000 },
    net: { setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear, now: () => clock }
  });
  db.hangMethods = ['PUT'];
  const p = net.serverTime(P.clk(TAB));
  await until(() => timers.pending().length === 1, 'the native attempt');
  clock += SEND_TIMEOUT_MS; // six seconds pass before it gives up
  timers.fire(SEND_TIMEOUT_MS);
  const r = await p;
  assert.deepEqual(r, { ok: true, serverTime: 9_000_000, offset: 9_000_000 - clock, rtt: 0 },
    'the six seconds are in neither the round trip nor the midpoint');
});

test('an answer too large to be ours is "overflow" — read up to a ceiling, never to the end of a flood', async () => {
  const { db, net } = setup({ fake: { enforceRules: false } });
  db.set('big', { a: 'x'.repeat(5000) });
  assert.deepEqual(await net.get('big', { maxBytes: 1000 }), { ok: false, status: 200, data: null, error: 'overflow' },
    'not "an empty node", and not parsed');
  assert.equal((await net.get('big', { maxBytes: 6000 })).data.a.length, 5000, 'under the ceiling it is read whole');
  assert.equal((await net.get('big')).ok, true, 'the default is far above anything this feature stores');
  assert.equal(MAX_BODY_BYTES, 2 * 1024 * 1024);
  // counted in BYTES: 1000 Hebrew letters are 2000 bytes
  db.set('he', { a: 'ש'.repeat(1000) });
  assert.equal((await net.get('he', { maxBytes: 1500 })).error, 'overflow');
  assert.equal((await net.get('he', { maxBytes: 2100 })).data.a, 'ש'.repeat(1000));
  // a letter split across two chunks is still one letter
  const bytes = new TextEncoder().encode(JSON.stringify({ a: 'שלום' }));
  const drip = createRtdb({
    baseUrl: BASE,
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); }
    }), { status: 200 })
  });
  assert.deepEqual((await drip.get('x')).data, { a: 'שלום' });
  // …and the read STOPS at the ceiling: the rest of a flood is never pulled
  let pulled = 0;
  let letGo = 0;
  const flood = createRtdb({
    baseUrl: BASE,
    fetchImpl: async () => new Response(new ReadableStream({
      pull(c) { pulled++; c.enqueue(new Uint8Array(1000)); },  // never ends
      cancel() { letGo++; }
    }, { highWaterMark: 0 }), { status: 200 })
  });
  assert.equal((await flood.get('x', { maxBytes: 5000 })).error, 'overflow');
  assert.ok(pulled <= 7, 'stopped at the ceiling, not at the end: ' + pulled);
  // …and the connection is LET GO. Not reading on is not enough: a body left half-read is
  // a socket held open with the flood still behind it.
  assert.equal(letGo, 1, 'the body was cancelled');
  // a platform with no body stream can only judge after the fact — and still does
  const blunt = createRtdb({
    baseUrl: BASE,
    fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => JSON.stringify({ a: 'x'.repeat(5000) }) })
  });
  assert.equal((await blunt.get('big', { maxBytes: 1000 })).error, 'overflow');
  assert.equal((await blunt.get('big', { maxBytes: 9000 })).ok, true);
});

test('an interception (a 200 that is not JSON) is an ERROR, never "an empty node"', async () => {
  const { db, net, P } = setup();
  db.intercept = true;
  assert.deepEqual(await net.get(P.root), { ok: false, status: 200, data: null, error: 'parse' });
  let closed = null;
  net.stream(P.inbox(TAB), { onEvent() { assert.fail('no event may come out of a portal page'); }, onClose: (c) => { closed = c; } });
  await until(() => closed, 'the close');
  assert.equal(closed.reason, 'not-stream');
  assert.equal(closed.opened, false);
});

/* ---------------- the stream ---------------- */

test('stream: the first event is the whole node, then every change — a local copy stays exact', async () => {
  const { db, net, P } = setup();
  await net.put(P.cmd(TAB, CMD), ENV());
  let tree = null;
  let opens = 0;
  const events = [];
  let closed = null;
  const sub = net.stream(P.inbox(TAB), {
    onOpen: () => { opens++; },
    onEvent: (kind, path, data) => { events.push([kind, path]); tree = applyDbEvent(tree, kind, path, data); },
    onClose: (c) => { closed = c; }
  });
  const here = () => { const d = db.dump(); return d && d.f && d.f[FID].to ? d.f[FID].to[TAB] || null : null; };
  await until(() => events.length === 1, 'the snapshot');
  assert.deepEqual(events[0], ['put', '/']);
  assert.deepEqual(tree, here());
  assert.equal(opens, 1);
  assert.equal(db.streamCount(), 1);
  assert.equal(db.log.at(-1).headers.accept, 'text/event-stream', 'the one header the client ever sets');

  await net.put(P.want(TAB, 'lock'), ENV('L'.repeat(30)));
  await until(() => events.length === 2, 'a child put');
  assert.deepEqual(events[1], ['put', '/want/lock']);
  assert.deepEqual(tree, here());

  await net.patch(P.inbox(TAB), { watch: ENV('W'.repeat(30)), ['cmd/' + CMD]: null });
  await until(() => events.length === 3, 'a patch');
  assert.equal(events[2][0], 'patch');
  assert.deepEqual(tree, here());
  assert.equal(tree.cmd, undefined, 'the patch deleted the command');

  await net.remove(P.want(TAB, 'lock'));
  await until(() => events.length === 4, 'a delete');
  assert.deepEqual(tree, here());

  // a write ABOVE the subscription arrives as a fresh snapshot of our node
  await net.remove(P.root);
  await until(() => events.length === 5, 'the wipe');
  assert.deepEqual(events[4], ['put', '/']);
  assert.equal(tree, null);
  // a sibling's inbox is not our business
  await net.put(P.cmd('dothertablet00000003', CMD), ENV());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.length, 5);

  // our own close is silent and frees the connection at once
  sub.close();
  sub.close();
  await until(() => db.streamCount() === 0, 'the stream to be released');
  assert.equal(closed, null, 'close() never calls onClose');
  assert.equal(opens, 1);
});

test('stream: every way it can end is reported once, with what the caller needs to decide', async () => {
  const open = async (path, prep = () => {}) => {
    const ctx = setup();
    prep(ctx.db);
    const out = { events: 0, closes: [] };
    ctx.net.stream(path || ctx.P.inbox(TAB), { onEvent: () => { out.events++; }, onClose: (c) => { out.closes.push(c); } });
    return { ...ctx, out };
  };
  // refused at the door (the free tier's connection cap is the expected cause)
  let t = await open(null, (db) => { db.streamStatus = 429; });
  await until(() => t.out.closes.length, 'http close');
  assert.deepEqual(t.out.closes, [{ reason: 'http', status: 429, opened: false, beats: 0 }]);
  // the rules deny
  t = await open('f/' + 'zz'.repeat(32) + '/to/' + TAB);
  await until(() => t.out.closes.length, '401 close');
  assert.deepEqual(t.out.closes, [{ reason: 'http', status: 401, opened: false, beats: 0 }]);
  // no network at all
  t = await open(null, (db) => { db.offline = true; });
  await until(() => t.out.closes.length, 'network close');
  assert.deepEqual(t.out.closes, [{ reason: 'network', status: 0, opened: false, beats: 0 }]);
  // the server hangs up on a healthy stream
  t = await open();
  await until(() => t.out.events === 1, 'open');
  t.db.emit('keep-alive');
  t.db.emit('keep-alive');
  t.db.dropStreams();
  await until(() => t.out.closes.length, 'ended close');
  assert.deepEqual(t.out.closes, [{ reason: 'ended', status: 200, opened: true, beats: 2 }]);
  // the server revokes the listen
  for (const ev of ['cancel', 'auth_revoked']) {
    t = await open();
    await until(() => t.out.events === 1, 'open');
    t.db.emit(ev, 'Permission denied');
    await until(() => t.out.closes.length, ev);
    assert.equal(t.out.closes[0].reason, 'cancelled');
    await until(() => t.db.streamCount() === 0, 'released after ' + ev);
  }
  // A stream that only ever BREATHED was never opened. A keep-alive proves the connection
  // lives, not that the node was delivered — and the caller's "it was up for a while, so
  // forget the earlier failures" hangs on the difference.
  const sse = (chunks) => createRtdb({
    baseUrl: BASE,
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) { for (const s of chunks) c.enqueue(new TextEncoder().encode(s)); c.close(); }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  const breath = 'event: keep-alive\ndata: null\n\n';
  let opens = 0;
  let closed = null;
  sse([breath, breath]).stream('x', { onEvent() {}, onOpen: () => { opens++; }, onClose: (c) => { closed = c; } });
  await until(() => closed, 'a breath-only stream to end');
  assert.deepEqual(closed, { reason: 'ended', status: 200, opened: false, beats: 2 });
  assert.equal(opens, 0, 'nothing was delivered, so nothing opened');
  // …and a breath BEFORE the node does not swallow the opening
  closed = null;
  sse([breath, 'event: put\ndata: {"path":"/","data":null}\n\n'])
    .stream('x', { onEvent() {}, onOpen: () => { opens++; }, onClose: (c) => { closed = c; } });
  await until(() => closed, 'a breath and then the node');
  assert.deepEqual(closed, { reason: 'ended', status: 200, opened: true, beats: 1 });
  assert.equal(opens, 1);
  // A frame that never ENDS is not a stream we can use: it is said ("overflow") and let go —
  // not read on into, megabyte after megabyte, in the hope that a line ending turns up.
  closed = null;
  const endless = 'data: ' + 'x'.repeat(1024 * 1024);
  sse([endless, endless, endless]).stream('x', { onEvent() {}, onClose: (c) => { closed = c; } });
  await until(() => closed, 'an endless frame to be given up on');
  assert.deepEqual(closed, { reason: 'overflow', status: 200, opened: false, beats: 0 });
});

test('stream: keep-alives keep it alive; silence kills it; the caller may widen the patience', async () => {
  const timers = manualTimers();
  const { db, net, P } = setup({ net: { setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear } });
  let events = 0;
  let closed = null;
  net.stream(P.inbox(TAB), { onEvent: () => { events++; }, onClose: (c) => { closed = c; } });
  await until(() => events === 1, 'open');
  assert.deepEqual(timers.pending(), [STREAM_STALE_MS], 'the connect timer is gone; one staleness timer runs');
  // each keep-alive RE-ARMS it (same single timer, never a pile)
  db.emit('keep-alive');
  db.emit('keep-alive');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(timers.pending(), [STREAM_STALE_MS]);
  assert.equal(closed, null);
  // silence
  timers.fire(STREAM_STALE_MS);
  assert.deepEqual(closed, { reason: 'stale', status: 0, opened: true, beats: 2 });
  await until(() => db.streamCount() === 0, 'released');
  assert.deepEqual(timers.pending(), []);

  // a wider patience, for a server whose keep-alives turn out to be sparse
  closed = null; events = 0;
  net.stream(P.inbox(TAB), { staleMs: 300000, onEvent: () => { events++; }, onClose: (c) => { closed = c; } });
  await until(() => events === 1, 'open again');
  assert.deepEqual(timers.pending(), [300000]);
  timers.fire(300000);
  assert.equal(closed.reason, 'stale');
  assert.equal(closed.beats, 0);
});

test('stream: a connection that never produces headers times out', async () => {
  const timers = manualTimers();
  const { db, net, P } = setup({ net: { setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear } });
  db.hang = true;
  let closed = null;
  net.stream(P.inbox(TAB), { onEvent() {}, onClose: (c) => { closed = c; } });
  await until(() => timers.pending().includes(STREAM_CONNECT_MS), 'the connect timer');
  timers.fire(STREAM_CONNECT_MS);
  assert.deepEqual(closed, { reason: 'timeout', status: 0, opened: false, beats: 0 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(timers.pending(), []);
});

test('stream: a listener that throws does not take the stream down with it', async () => {
  const { db, net, P } = setup();
  let n = 0;
  let closed = null;
  const sub = net.stream(P.inbox(TAB), {
    onOpen: () => { throw new Error('open boom'); },
    onEvent: () => { n++; if (n === 1) throw new Error('event boom'); },
    onClose: (c) => { closed = c; }
  });
  await until(() => n === 1, 'the first event');
  await net.put(P.watch(TAB), ENV());
  await until(() => n === 2, 'a later event still arrives');
  assert.equal(closed, null);
  sub.close();
  await until(() => db.streamCount() === 0, 'released');
});

/* ---------------- the shipped rules ⇄ the emulator ⇄ the client ---------------- */

const RULES = JSON.parse(readFileSync(fileURLToPath(new URL('../firebase/database.rules.json', import.meta.url)), 'utf8'));
const DENY = { '.validate': false };
const FID_RULE = '$fid.length === 64 && $fid.matches(/^[0-9a-f]+$/)';

/** One `$variable`'s condition, exactly as the rules must spell it. */
function keyRuleText(v) {
  const r = KEY_RULES[v];
  assert.ok(r, 'the emulator knows no key rule for ' + v);
  if (r.oneOf) return '(' + r.oneOf.map((x) => `${v} === '${x}'`).join(' || ') + ')';
  if (r.len !== undefined) return `${v}.length === ${r.len} && ${v}.matches(${String(r.re)})`;
  return `${v}.length >= ${r.min} && ${v}.length <= ${r.max} && ${v}.matches(${String(r.re)})`;
}

/**
 * Read the shipped rules back into the emulator's schema shape. `vars` are the wildcards
 * on the way down: A LEAF'S `.validate` MUST NAME EVERY ONE OF THEM, in order, before it
 * says anything about the value — that is the whole of "what a node may be called", and a
 * leaf that forgot one would admit data under any name at that level.
 */
function schemaFromRules(node, where, vars = []) {
  const v = node['.validate'];
  const named = vars.map(keyRuleText).join(' && ');
  const cond = (value) => (named ? named + ' && ' : '') + value;
  if (typeof v === 'string' && v.includes('hasChildren')) {
    assert.equal(v, cond("newData.hasChildren(['n', 'c'])"), where);
    assert.equal(node.n['.validate'], 'newData.isString() && newData.val().length === 16', where + '/n');
    const m = /^newData\.isString\(\) && newData\.val\(\)\.length <= (\d+)$/.exec(node.c['.validate']);
    assert.ok(m, where + '/c');
    assert.deepEqual(node.$other, DENY, where + ': an envelope admits no third field');
    assert.deepEqual(Object.keys(node).sort(), ['$other', '.validate', 'c', 'n'], where);
    return Number(m[1]) === ENV_MAX ? 'ENV' : Number(m[1]) === ENV_MAX_BIG ? 'ENV:BIG' : 'ENV:' + m[1];
  }
  if (typeof v === 'string') {
    assert.equal(v, cond(`newData.isNumber() && newData.val() > now - ${CLOCK_WINDOW_MS} && newData.val() < now + ${CLOCK_WINDOW_MS}`), where);
    assert.deepEqual(Object.keys(node), ['.validate'], where + ': the clock is a bare number');
    return 'NOW';
  }
  // (deliberately: a `.validate` on a level that only HOLDS children would be evaluated for
  // every write beneath it, and what it sees when its last child is deleted is not something
  // this repo can test off a real database)
  assert.equal(v, undefined, where + ': a structural level carries no .validate of its own');
  const out = {};
  let wildcard = false;
  let denial = false;
  for (const [k, child] of Object.entries(node)) {
    if (k === '.read' || k === '.write') continue;
    assert.ok(!k.startsWith('.'), where + ': unexpected rule ' + k);
    if (k.startsWith('$')) {
      if (JSON.stringify(child) === JSON.stringify(DENY)) { denial = true; continue; }
      assert.equal(wildcard, false, where + ': two wildcards at one level');
      wildcard = true;
      assert.equal(vars.includes(k), false, where + ': a wildcard name reused on one path would shadow the outer one');
      out[k] = schemaFromRules(child, where + '/' + k, vars.concat([k]));
    } else {
      out[k] = schemaFromRules(child, where + '/' + k, vars);
    }
  }
  // every level either names its children and denies the rest, or is a wildcard level
  assert.ok(wildcard !== denial, where + ': exactly one of {a wildcard child, a "$other" denial}');
  return out;
}

test('the shipped database rules and the emulator describe the SAME database', () => {
  const r = RULES.rules;
  assert.equal(r['.read'], false, 'nothing is readable by default');
  assert.equal(r['.write'], false, 'nothing is writable by default');
  assert.deepEqual(Object.keys(r).sort(), ['.read', '.write', 'f'], 'one tree, nothing beside it');
  assert.deepEqual(Object.keys(r.f), ['$fid'], 'no rule ON /f itself: the family list is never readable');
  const fam = r.f.$fid;
  assert.equal(fam['.read'], FID_RULE);
  assert.equal(fam['.write'], FID_RULE);
  // the rule's own definition of an address, restated, must be the emulator's
  assert.equal(String(FID_RE), '/^[0-9a-f]{64}$/');
  assert.deepEqual(schemaFromRules(fam, 'f/$fid'), SCHEMA);
  // there is no auth anywhere in the rules — by design; a rule that started to depend on it
  // would silently lock every device out (the client never signs in)
  assert.equal(JSON.stringify(RULES).includes('auth'), false);
  // the client's own ceilings are the rules' ceilings
  assert.equal(ENVELOPE_MAX_C, ENV_MAX);
  assert.equal(ENVELOPE_MAX_C_SIG, ENV_MAX_BIG);
  assert.equal(CLOCK_RULE_WINDOW_MS, CLOCK_WINDOW_MS);
  // …and every wildcard in the rules is one the emulator has a rule for, and the other way round
  const used = new Set(JSON.stringify(RULES).match(/\$[a-z]+(?=":)/g));
  used.delete('$fid'); used.delete('$other');
  assert.deepEqual([...used].sort(), Object.keys(KEY_RULES).sort());
});

test('what a node may be named is what the CLIENT names it — every id it mints, every request it knows', () => {
  // the rules were written to the client's own shapes; a client that started minting
  // another shape would be locked out of its own database with every engine test green
  // (the engine tests mint their ids with the same functions)
  for (let i = 0; i < 200; i++) {
    assert.equal(keyAllowed('$dev', newDeviceId()), true, 'a minted device id');
    assert.equal(keyAllowed('$session', newSessionId()), true, 'a minted session id');
  }
  for (const t of [0, 1, 1_800_000_000_000, Date.now(), 36 ** 9 - 1, 36 ** 9, 9e15]) {
    for (let i = 0; i < 20; i++) assert.equal(keyAllowed('$cmd', newCmdId(t)), true, 'a command id minted at ' + t);
  }
  // volmax is RETIRED with the volume ceiling: the client no longer knows it, and the deployed rules and the emulator
  // still admit it ON PURPOSE — a phone on an older build keeps writing it, the database accepts the write, and the
  // tablet refuses it as a want it does not know. So the rules need no redeploy for the retirement. This is the ONE
  // name the rules may hold beyond the client's catalog, and it is pinned here so nothing else can creep in.
  const RETIRED_WANT = 'volmax';
  assert.equal(Object.prototype.hasOwnProperty.call(WANTS, RETIRED_WANT), false, 'the client no longer knows the retired want');
  assert.equal(keyAllowed('$name', RETIRED_WANT), true, 'the retired name is still admitted, on purpose');
  assert.deepEqual([...KEY_RULES.$name.oneOf].sort(), [...Object.keys(WANTS), RETIRED_WANT].sort(),
    'the standing requests, by name: the client catalog, and the one retired name the rules still admit');
  // a signalling key is "any id" — the same shape isId admits, at both ends of its length
  for (const k of ['offer001', 'a'.repeat(8), 'a'.repeat(40), 'z9'.repeat(20), 'a'.repeat(7), 'a'.repeat(41), '0ffer001', 'Offer001', 'offer_01', '']) {
    assert.equal(keyAllowed('$k', k), isId(k), JSON.stringify(k));
  }
  // and the shapes are exact: nothing a stranger could pick to bend a tree
  for (const bad of ['', '0', '1', '__proto__', 'constructor', 'd', 'd'.repeat(19), 'd'.repeat(21), 'D' + '0'.repeat(19), 'd' + '0'.repeat(18) + '-', 'd' + '0'.repeat(18) + ' ', 'c' + '0'.repeat(19)]) {
    assert.equal(keyAllowed('$dev', bad), false, 'device: ' + JSON.stringify(bad));
  }
  for (const bad of ['', '0', 'c', 'c' + '0'.repeat(19), 'c' + '0'.repeat(21), 'C' + '0'.repeat(20), 'd' + '0'.repeat(20), 'c' + '0'.repeat(19) + '.']) {
    assert.equal(keyAllowed('$cmd', bad), false, 'command: ' + JSON.stringify(bad));
  }
  for (const bad of ['', 'Lock', 'lock ', 'locks', 'peek', 'locate', 'toString', '__proto__', '0']) {
    assert.equal(keyAllowed('$name', bad), false, 'request: ' + JSON.stringify(bad));
  }
  assert.equal(keyAllowed('$nope', 'lock'), false, 'an unknown kind admits nothing');
  // a key is a STRING — not a thing that merely reads like one, and not a crash
  for (const junk of [20, null, undefined, {}, [TAB], new String(TAB)]) {
    assert.equal(keyAllowed('$dev', junk), false, 'not a string: ' + Object.prototype.toString.call(junk));
  }
  assert.equal(keyAllowed('$dev', TAB), true, '(the same letters, as a string, are a device id)');
});

test('the emulator renders what it stores the way the database does: dense integer names come back as an ARRAY', async () => {
  // Not allowed by the shipped rules — which is the point of them — but a database is only
  // as closed as the rules somebody deployed, and the engine must survive an open one.
  const { db, net, P } = setup({ fake: { enforceRules: false } });
  const cmd = `${P.inbox(TAB)}/cmd`;
  const seen = [];
  const h = net.stream(P.inbox(TAB), { onEvent: (kind, path, data) => seen.push({ kind, path, data }) });
  await until(() => seen.length === 1, 'the first event');
  db.set(`${cmd}/0`, ENV('zero'));
  db.set(`${cmd}/2`, ENV('two'));
  // stored as children…
  assert.deepEqual(Object.keys(db.dump().f[FID].to[TAB].cmd), ['0', '2']);
  // …rendered as an array with a hole (2 < 2 × 2 names)
  assert.deepEqual((await net.get(cmd)).data, [ENV('zero'), null, ENV('two')]);
  assert.deepEqual((await net.get(P.inbox(TAB))).data, { cmd: [ENV('zero'), null, ENV('two')] }, 'at any depth');
  assert.deepEqual((await net.get(`${cmd}/2`)).data, ENV('two'), 'a child is still addressed by its name');
  // too sparse: an object again (the largest name is not less than twice their number)
  db.set(`${cmd}/1`, null);
  db.set(`${cmd}/0`, null);
  db.set(`${cmd}/5`, ENV('five'));
  assert.deepEqual((await net.get(cmd)).data, { 2: ENV('two'), 5: ENV('five') });
  // one name that is not an integer and it is an object, whatever the others are
  db.set(`${cmd}/0`, ENV('zero'));
  db.set(`${cmd}/1`, ENV('one'));
  assert.deepEqual((await net.get(cmd)).data, [ENV('zero'), ENV('one'), ENV('two'), null, null, ENV('five')]);
  db.set(`${cmd}/${CMD}`, ENV('real'));
  assert.equal(Array.isArray((await net.get(cmd)).data), false);
  assert.deepEqual(Object.keys((await net.get(cmd)).data).sort(), ['0', '1', '2', '5', CMD].sort());
  for (const k of ['01', '-1', '1.5', '1e3', ' 1']) {
    db.set(cmd, null);
    db.set(`${cmd}/0`, ENV());
    db.set(`${cmd}/${k}`, ENV());
    assert.equal(Array.isArray((await net.get(cmd)).data), false, JSON.stringify(k) + ' is not an array index');
  }
  // a written ARRAY is stored as children named by index (nulls are nothing)
  assert.equal((await net.put(cmd, [ENV('a'), null, ENV('c')])).ok, true);
  assert.deepEqual(Object.keys(db.dump().f[FID].to[TAB].cmd), ['0', '2']);
  // a stream says the same thing: the whole node as an array…
  h.close();
  const again = [];
  const h2 = net.stream(P.inbox(TAB), { onEvent: (kind, path, data) => again.push({ kind, path, data }) });
  await until(() => again.length === 1, 'the first event of a new stream');
  assert.deepEqual(again[0], { kind: 'put', path: '/', data: { cmd: [ENV('a'), null, ENV('c')] } });
  // …and a client that applies events onto it keeps an exact copy of what is stored
  let tree = applyDbEvent(null, again[0].kind, again[0].path, again[0].data);
  db.set(`${cmd}/${CMD}`, ENV('real'));
  db.set(`${cmd}/0`, null);
  await until(() => again.length === 3, 'two changes');
  for (const e of again.slice(1)) tree = applyDbEvent(tree, e.kind, e.path, e.data);
  assert.deepEqual(JSON.parse(JSON.stringify(tree)), { cmd: { 2: ENV('c'), [CMD]: ENV('real') } });
  assert.deepEqual(JSON.parse(JSON.stringify(tree)), JSON.parse(JSON.stringify(db.dump().f[FID].to[TAB])));
  h2.close();
});

test('every path the client can produce is one the rules admit — and only with an envelope', async () => {
  const { net, P } = setup();
  const S = 'ssession000000000001';
  // (the retired volmax is not here: remotePaths refuses a name the client does not know, so the client can no
  // longer produce that path — the names test above pins that the rules still admit it, on purpose)
  const envelopeNodes = [P.dev(TAB), P.stat(TAB), P.ack(TAB, CMD), P.cmd(TAB, CMD), P.want(TAB, 'lock'),
    P.want(TAB, 'contain'), P.want(TAB, 'dim'), P.want(TAB, 'fx'), P.watch(TAB), P.sig(S, 'offer001')];
  for (const path of envelopeNodes) {
    assert.equal((await net.put(path, ENV())).ok, true, path);
    assert.equal((await net.put(path, 1)).status, 401, path + ' refuses a non-envelope');
  }
  assert.equal((await net.put(P.clk(TAB), { '.sv': 'timestamp' })).ok, true);
  // deletes are always allowed inside a family (validation never runs on a delete)
  for (const path of envelopeNodes.concat([P.clk(TAB), P.acks(TAB), P.inbox(TAB), P.pub, P.root])) {
    assert.equal((await net.remove(path)).ok, true, 'delete ' + path);
  }
});

/* ---------------- the emulator's HTTP adapter (loopback only) ---------------- */

// `npm run serve` mounts the emulator on the dev server through asHttpHandler, and that is
// what a browser session — two tabs, a "phone" and a "tablet" — actually talks to. Every
// other test here goes through asFetch and never touches it, which is how it shipped
// BROKEN: the stream was unhooked the moment it opened (it listened for the REQUEST's
// 'close', which Node fires as soon as the empty body has been read), so a tab received
// its first event and then nothing. Everything looked connected; no command ever arrived.
test('over real HTTP a stream keeps delivering after its first event, and is released on disconnect', async (t) => {
  const db = createFakeRtdb({ keepAliveMs: 0 });
  const handler = asHttpHandler(db, { prefix: '/__rtdb' });
  const server = createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
  const listening = await new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(0, '127.0.0.1', () => resolve(true));
  });
  if (!listening) { t.skip('this environment does not allow a loopback listener'); return; }
  try {
    const net = createRtdb({ baseUrl: `http://127.0.0.1:${server.address().port}/__rtdb` });
    const P = remotePaths(FID);
    const events = [];
    const closes = [];
    const h = net.stream(P.inbox(TAB), {
      onEvent: (kind, path, data) => events.push({ kind, path, data }),
      onClose: (c) => closes.push(c.reason)
    });
    await until(() => events.length === 1, 'the initial put');
    assert.deepEqual(events[0], { kind: 'put', path: '/', data: null });
    assert.equal(db.streamCount(), 1);

    // the writes that used to vanish: each one must reach the open stream
    assert.equal((await net.put(P.watch(TAB), ENV('C'.repeat(40)))).ok, true);
    await until(() => events.length === 2, 'the first write on the stream');
    assert.equal(events[1].path, '/watch');
    assert.equal((await net.put(P.cmd(TAB, CMD), ENV('D'.repeat(40)))).ok, true);
    await until(() => events.length === 3, 'the second write on the stream');
    assert.equal(events[2].path, '/cmd/' + CMD);
    assert.equal(db.streamCount(), 1, 'the stream was dropped while the client was still connected');

    // and the other half: a client that goes away must not be kept (and written to) for ever
    h.close();
    await until(() => db.streamCount() === 0, 'the server releasing a closed stream');
    assert.deepEqual(closes, [], 'our own close is silent');
  } finally {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
