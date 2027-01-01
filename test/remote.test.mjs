// remote.js — the remote-control ENGINE (v1.2.0), end to end.
//
// Every test here runs REAL engines over the REAL transport (rtdb.js) and the REAL cipher
// (remotecrypto.js) against the in-process database emulator (tools/fake-rtdb.mjs), which
// enforces the same rules the repo ships for the real database. No socket is opened and no
// timer is left running: time is a number the test moves by hand.
//
// What is pinned, in the order a parent would care:
//   1. it works — a phone finds the tablet, sees what it is doing, sends, and is told "done";
//   2. it cannot be abused — everything a stranger holding the mailbox address can try;
//   3. it is honest — late commands do not act, lost ones are reported, nothing is queued
//      that could fire later by surprise;
//   4. it is cheap — an unwatched tablet writes nothing, and a background one holds no
//      connection (the free tier is shared by every family using the public build);
//   5. it tells the truth about its own setup — the self-check, and what happens with none;
//   6. it survives the world it runs in — a wall clock that is SET under it, storage that
//      cannot be read, a network that half-works, a mailbox somebody else is writing into.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRemote, TICK_MS, STABLE_OPEN_MS, MAX_DEVICES, ACK_POLL_STEP_MS, ACK_POLL_MAX_MS, ACK_READ_MAX_MS } from '../www/js/remote.js';
import { createRtdb, STREAM_CONNECT_MS } from '../www/js/rtdb.js';
import { createFakeRtdb, asFetch } from '../tools/fake-rtdb.mjs';
import * as rc from '../www/js/remotecrypto.js';
import * as L from '../www/js/remotelogic.js';
import {
  remotePaths, aadFor, makeCommand, makeWant, newCmdId, COMMANDS, isId,
  POLL_MS, IDLE_POLL_MS, STREAM_RETRY_MS, LEASE_TTL_MS, STATUS_HEARTBEAT_MS, REPLAY_WINDOW_MS
} from '../www/js/remotelogic.js';

const BASE = 'https://fake.firebaseio.com';
const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(cond, what = 'condition', ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) assert.fail('timed out waiting for ' + what);
    await sleep(2);
  }
}

function getAt(node, segs) {
  let n = node;
  for (const s of segs) {
    if (!n || typeof n !== 'object' || !(s in n)) return null;
    n = n[s];
  }
  return n === undefined ? null : n;
}

/** Timers that never fire on their own — the engine's tick is driven by the test. */
function manualTimers() {
  let seq = 0;
  const timers = new Map();
  return {
    set: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    // the delays still armed, in arming order (C10: a read's cut and a step are the timers a wait arms)
    pending: () => [...timers.values()].map((t) => t.ms),
    clear: (id) => { timers.delete(id); },
    fire: (ms) => {
      for (const [id, t] of [...timers]) if (t.ms === ms) { timers.delete(id); t.fn(); return true; }
      return false;
    }
  };
}

/**
 * ONE device's network, in the test's hands. Rules are tried in order; a rule that is `on`
 * and matches (url, the method ON THE WIRE, init) counts the request (`hits`, and the
 * world's time of each in `times`) and then:
 *   fail    — throws, as a dead network does (a write is then tried on its other route,
 *             which hits the same rule: two hits per attempt);
 *   refuse  — answers an HTTP status without reaching the database;
 *   hold    — keeps the request on the wire until release();
 *   stall   — keeps the request on the wire until the caller ABORTS it (its own timeout: a read that hangs);
 *   lose    — lets the request REACH the database, and loses the answer on the way back;
 *   count   — only counts.
 * Whatever is not failed or refused reaches the emulated database.
 */
function wire(w) {
  const rules = [];
  const add = (match, kind, extra = {}) => {
    const rule = { match, kind, on: true, hits: 0, times: [], ...extra };
    rules.push(rule);
    return rule;
  };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const m = String(init.method || 'GET').toUpperCase();
    for (const rule of rules) {
      if (!rule.on || !rule.match(u, m, init)) continue;
      rule.hits++;
      rule.times.push(w.T);
      if (rule.kind === 'fail') throw new TypeError('Failed to fetch');
      if (rule.kind === 'refuse') {
        return new Response(JSON.stringify({ error: 'refused' }), { status: rule.status, headers: { 'content-type': 'application/json' } });
      }
      if (rule.kind === 'hold') await rule.gate;
      if (rule.kind === 'stall') await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new TypeError('aborted'))));
      if (rule.kind === 'lose') { await w.fetch(url, init); throw new TypeError('Failed to fetch'); }
    }
    return w.fetch(url, init);
  };
  return {
    fetchImpl,
    fail: (match) => add(match, 'fail'),
    refuse: (match, status = 503) => add(match, 'refuse', { status }),
    hold: (match) => {
      let release;
      const gate = new Promise((res) => { release = res; });
      return add(match, 'hold', { gate, release });
    },
    stall: (match) => add(match, 'stall'),
    lose: (match) => add(match, 'lose'),
    count: (match) => add(match, 'count')
  };
}

async function family(key = rc.newFamilyKey()) {
  const d = await rc.deriveFamily(key);
  return { key, fid: d.fid, encKey: d.encKey, P: remotePaths(d.fid) };
}

function world({ fake = {} } = {}) {
  const w = { T: T0, devices: [] };
  w.db = createFakeRtdb({ now: () => w.T, keepAliveMs: 0, ...fake });
  w.fetch = asFetch(w.db, { baseUrl: BASE });
  w.advance = (ms) => { w.T += ms; };
  w.device = (opts) => { const d = makeDevice(w, opts); w.devices.push(d); return d; };
  w.tickAll = () => { for (const d of w.devices) d.engine.tick(); };
  /** A client with no key at all: the stranger who only learned the mailbox address. */
  w.stranger = () => createRtdb({ baseUrl: BASE, fetchImpl: w.fetch });
  w.puts = (part) => w.db.log.filter((e) => e.method === 'PUT' && e.path.includes(part)).length;
  w.down = async () => { for (const d of w.devices) await d.engine.setForeground(false); };
  return w;
}

function makeDevice(w, { key = '', model = 'Tablet', app = '1.2.0', skew = 0, kv = null, dedup = null, cryptoApi = null, fetchImpl = null } = {}) {
  const timers = manualTimers();
  const d = {
    key, dedup, skew, model, app, timers, busy: true,
    ran: [], judged: [], wants: [], changes: [], wakes: [], wakeArgs: [], opens: 0, statusAsked: 0,
    status: { view: 'home', profile: { id: 'p1', name: 'נועם' } },
    statusGate: null,
    respond: () => ({ ok: true }),
    wantRespond: () => ({ ok: true })
  };
  const now = () => w.T + d.skew;
  d.kv = kv || new Map();
  d.store = {
    get: async (k) => (d.kv.has(k) ? JSON.parse(d.kv.get(k)) : null),
    set: async (k, v) => { d.kv.set(k, JSON.stringify(v)); }
  };
  d.net = createRtdb({ baseUrl: BASE, fetchImpl: fetchImpl || w.fetch, now, setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear });
  const api = cryptoApi || { ...rc, open: async (...a) => { d.opens++; return rc.open(...a); } };
  d.engine = createRemote({
    net: d.net,
    store: d.store,
    cryptoApi: api,
    // (`keyFail` / `dedupFail`: the settings store THREW — which is not "it holds nothing")
    readFamilyKey: async () => { if (d.keyFail) throw new Error('settings store'); return d.key; },
    readDedup: async () => { if (d.dedupFail) throw new Error('settings store'); return d.dedup; },
    deviceInfo: async () => ({ model: d.model, app: d.app, tv: false }),
    appStatus: async () => { d.statusAsked++; if (d.statusGate) await d.statusGate; return d.status; },
    runCommand: async (cmd, judged) => { d.ran.push(cmd); d.judged.push({ cmd, judged }); return d.respond(cmd); },
    applyWant: async (name, plan, ctx) => { d.wants.push({ name, plan, ctx }); return d.wantRespond(name, plan); },
    // the app is woken (a full-screen notification on a real device) for a command or a want that waits for the screen
    wakeScreen: (key, kind, parent) => { d.wakes.push(key); d.wakeArgs.push({ kind, parent: parent === true }); },
    onChange: (kind) => d.changes.push(kind),
    // R6: the child is using this device. True by default — the faster poll, as before; a test turns it off.
    inUse: () => d.busy,
    // two clocks, as on a device: `now` is the wall clock (d.skew = somebody SET it),
    // `mono` is the one nobody can set
    env: { now, mono: () => w.T, setTimeout: timers.set, clearTimeout: timers.clear, random: () => 0.5 }
  });
  d.id = () => d.engine.state().deviceId;
  d.persisted = () => JSON.parse(d.kv.get('remote:state'));
  return d;
}

/** Bring a device up. `role: 'parent'` = "this is a parent's device, never control it". */
async function up(d, { role = null, watch = false } = {}) {
  await d.engine.init();
  if (role) await d.engine.setRole(role);
  await d.engine.setForeground(true);
  if (d.engine.state().role === 'controlled') await until(() => d.engine.state().live, d.model + ' connected');
  if (watch) await d.engine.watch();
}

/** The usual cast: one parent's phone watching one child's tablet. */
async function pair({ fake = {}, tabletOpts = {}, phoneOpts = {} } = {}) {
  const w = world({ fake });
  const fam = await family();
  const tab = w.device({ key: fam.key, model: 'Tablet', ...tabletOpts });
  const phone = w.device({ key: fam.key, model: 'Phone', ...phoneOpts });
  await up(tab);
  await up(phone, { role: 'parent', watch: true });
  await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet online');
  // …and the tablet has seen the phone's lease and answered it, so a test that counts
  // writes starts from a quiet baseline
  await until(() => tab.engine.state().leased, 'the tablet sees the lease');
  await sleep(15);
  return { w, fam, tab, phone };
}

const sentOf = (d, cmdId) => d.engine.sent().find((s) => s.cmdId === cmdId);

async function sendAndWait(from, to, type, value) {
  const r = await from.engine.send(to.id(), type, value);
  assert.equal(r.ok, true, 'sent');
  await until(() => sentOf(from, r.cmdId).state === 'done', `${type} acknowledged`);
  return sentOf(from, r.cmdId);
}

const inboxCmds = (w, fam, d) => getAt(w.db.dump(), ['f', fam.fid, 'to', d.id(), 'cmd']);

/** How many receipts ("acks") a device has written so far. */
const acksBy = (w, d) => w.puts(`/pub/ack/${d.id()}/`);

/* ---------------- 1. it works ---------------- */

test('a phone and a tablet with the same family key find each other — and nothing readable is stored', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    tab.status = { view: 'watch', profile: { id: 'p1', name: 'נועם' }, play: { key: 'yt:abc', title: 'שיר הפרפרים', pos: 12, dur: 180, paused: false }, vol: 60, batt: 81, chg: true };
    tab.engine.statusChanged();
    w.advance(TICK_MS);
    w.tickAll();
    await until(() => {
      const t = phone.engine.listDevices().find((x) => x.id === tab.id());
      return t && t.stat && t.stat.play;
    }, 'the playing video reaches the phone');

    const list = phone.engine.listDevices();
    const t = list.find((x) => x.id === tab.id());
    assert.equal(t.rec.name, 'Tablet');
    assert.equal(t.rec.role, 'controlled');
    assert.equal(t.rec.app, '1.2.0');
    assert.equal(t.online, true);
    assert.equal(t.self, false);
    assert.deepEqual(t.stat.play, { key: 'yt:abc', title: 'שיר הפרפרים', pos: 12, dur: 180, paused: false });
    assert.equal(t.stat.vol, 60);
    assert.equal(t.stat.batt, 81);
    assert.equal(t.stat.chg, true);
    assert.deepEqual(t.stat.profile, { id: 'p1', name: 'נועם' });
    const me = list.find((x) => x.self);
    assert.equal(me.id, phone.id());
    assert.equal(me.rec.role, 'parent');
    assert.equal(me.online, false, 'a parent device is never "a tablet that is online"');
    assert.equal(list[list.length - 1].self, true, 'the device in the parent\'s hand is listed last');
    assert.equal(tab.engine.state().leased, true, 'the tablet knows a parent is watching');

    // what the database (and anyone reading it) actually holds
    const dump = JSON.stringify(w.db.dump());
    for (const secret of [fam.key, 'Tablet', 'Phone', 'נועם', 'שיר הפרפרים', 'yt:abc', 'controlled', 'parent']) {
      assert.equal(dump.includes(secret), false, `"${secret}" is not readable in the database`);
    }
    const leaves = [];
    (function walk(node, path) {
      if (node && typeof node === 'object' && typeof node.n === 'string' && typeof node.c === 'string') { leaves.push(path); return; }
      if (node && typeof node === 'object') { for (const [k, v] of Object.entries(node)) walk(v, path.concat(k)); return; }
      assert.equal(path[path.length - 1], 'clk', 'the only bare value is the clock probe: ' + path.join('/'));
      assert.equal(typeof node, 'number');
    })(w.db.dump(), []);
    assert.ok(leaves.length >= 4, 'registry ×2, status, lease');
    for (const p of leaves) assert.deepEqual(p.slice(0, 2), ['f', fam.fid]);

    // and what went over the wire: an opaque address, a body, and nothing else
    for (const e of w.db.log) {
      assert.ok(e.path.startsWith(`/f/${fam.fid}/`), e.path);
      assert.deepEqual(Object.keys(e.headers).filter((h) => h !== 'accept'), [], 'no header rides along');
    }
    // one connection each: the tablet's inbox, the phone's view of the family — and the phone's own
    // inbox, which is how a call can ring a parent's device (REMOTE_CONTROL.md §14.4)
    assert.equal(w.db.streamCount(), 3);
  } finally { await w.down(); }
});

test('a command is SENT, EXECUTED, and the phone is told which — with the value it carried', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const done = await sendAndWait(phone, tab, 'volume', { pct: 30 });
    assert.equal(tab.ran.length, 1);
    assert.equal(tab.ran[0].t, 'volume');
    assert.deepEqual(tab.ran[0].x, { pct: 30 });
    assert.equal(tab.ran[0].from, phone.id());
    assert.deepEqual({ ok: done.ack.ok, code: done.ack.code }, { ok: true, code: 'ok' });
    assert.equal(done.ack.from, tab.id());

    // the tablet says why when it could not
    tab.respond = () => ({ ok: false, code: 'no-video' });
    const failed = await sendAndWait(phone, tab, 'pause');
    assert.deepEqual({ ok: failed.ack.ok, code: failed.ack.code }, { ok: false, code: 'no-video' });
    // a handler that answers nonsense, or throws, is "error" — never a green tick
    tab.respond = () => 'yes';
    assert.equal((await sendAndWait(phone, tab, 'resume')).ack.code, 'error');
    tab.respond = () => { throw new Error('boom'); };
    const threw = await sendAndWait(phone, tab, 'stop');
    assert.deepEqual({ ok: threw.ack.ok, code: threw.ack.code }, { ok: false, code: 'error' });
    tab.respond = () => ({ ok: true, code: 'whatever' });
    assert.equal((await sendAndWait(phone, tab, 'home')).ack.ok, true);

    // nothing is left lying in the mailbox: the command and its receipt are both consumed
    await until(() => !inboxCmds(w, fam, tab), 'the inbox is empty');
    await until(() => !getAt(w.db.dump(), ['f', fam.fid, 'pub', 'ack']), 'the receipts were collected');

    // what cannot be sent is refused before it leaves the phone
    for (const [type, value] of [['volume', { pct: 'loud' }], ['play', {}], ['say', { text: '   ' }], ['peek', {}], ['call', { action: 'ring', session: 'short' }], ['screen', { action: 'on' }], ['nope', null]]) {
      const before = w.db.log.length;
      assert.deepEqual(await phone.engine.send(tab.id(), type, value), { ok: false, error: 'bad' }, type);
      assert.equal(w.db.log.length, before, type + ' never reached the wire');
    }
    assert.deepEqual(await phone.engine.send(phone.id(), 'ping'), { ok: false, error: 'bad' }, 'never to itself');
    assert.deepEqual(await phone.engine.send('../../x', 'ping'), { ok: false, error: 'bad' });

    // both sides keep a record of what was asked and what happened
    const out = phone.engine.audit().filter((a) => a.dir === 'out').map((a) => a.t);
    assert.deepEqual(out.slice().reverse(), ['volume', 'pause', 'resume', 'stop', 'home']);
    const inn = tab.engine.audit().filter((a) => a.dir === 'in');
    assert.equal(inn.length, 5);
    assert.equal(inn[inn.length - 1].t, 'volume');
    assert.equal(inn[inn.length - 1].from, phone.id());
  } finally { await w.down(); }
});

test('a tablet whose store REFUSES the command id does not run the command: the phone is told it was refused, and a later command runs once (v1.3.2)', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const before = tab.ran.length;
    // the tablet's store takes no more writes: the id of the next command cannot be recorded
    const working = tab.store.set;
    tab.store.set = async () => { throw new Error('disk full'); };
    const refused = await sendAndWait(phone, tab, 'pause');
    // AT MOST ONCE: a restart that found the id missing would run the command a second time, so it does not run at all
    assert.equal(tab.ran.length, before, 'the command did NOT run');
    assert.deepEqual({ ok: refused.ack.ok, code: refused.ack.code }, { ok: false, code: 'error' }, 'the phone is told it was refused, never ok');
    // the store takes writes again: the next command runs exactly once, and is answered ok
    tab.store.set = working;
    const later = await sendAndWait(phone, tab, 'resume');
    assert.equal(tab.ran.length, before + 1, 'a later command runs exactly once');
    assert.equal(tab.ran[tab.ran.length - 1].t, 'resume');
    assert.deepEqual({ ok: later.ack.ok, code: later.ack.code }, { ok: true, code: 'ok' });
  } finally { await w.down(); }
});

test('rename and "this is a parent\'s device" are the engine\'s own — no app handler is involved', async () => {
  const { w, tab, phone } = await pair();
  try {
    await sendAndWait(phone, tab, 'rename', { name: 'הטאבלט של נועם' });
    assert.equal(tab.ran.length, 0, 'the app was not asked');
    assert.equal(tab.engine.state().name, 'הטאבלט של נועם');
    await until(() => phone.engine.listDevices().find((x) => x.id === tab.id()).rec.name === 'הטאבלט של נועם', 'the new name in the list');
    assert.equal(tab.persisted().name, 'הטאבלט של נועם', 'and it survives a restart');

    // the tablet is switched to "parent's device" on the tablet itself (behind the PIN)
    await tab.engine.setRole('parent');
    await until(() => phone.engine.listDevices().find((x) => x.id === tab.id()).rec.role === 'parent', 'the role in the list');
    assert.equal(w.db.streamCount(), 3, 'it keeps its inbox: a call can ring a parent\'s device (and the phone keeps its two)');
    // …and it obeys a CALL and nothing else: anything else is refused, answered once, and never run
    const r = await phone.engine.send(tab.id(), 'exit');
    assert.equal(r.ok, true, 'the write itself succeeds');
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'the refusal is answered');
    assert.deepEqual({ ok: sentOf(phone, r.cmdId).ack.ok, code: sentOf(phone, r.cmdId).ack.code }, { ok: false, code: 'native' });
    assert.equal(tab.ran.length, 0, 'a parent device NEVER executes anything but a call');

    // a command that expires while the device is away does not act when it comes back to the inbox
    await tab.engine.setForeground(false);
    const late = await phone.engine.send(tab.id(), 'exit');
    w.advance(COMMANDS.exit.ttl + 5000);
    await tab.engine.setForeground(true);
    await until(() => sentOf(phone, late.cmdId).state === 'done', 'the late command is answered');
    assert.equal(sentOf(phone, late.cmdId).ack.code, 'expired');
    assert.equal(tab.ran.length, 0);

    // and a child's device again: it obeys
    await tab.engine.setRole('controlled');
    assert.equal((await sendAndWait(phone, tab, 'resume')).ack.ok, true);
    assert.equal(tab.ran.length, 1);
  } finally { await w.down(); }
});

/* ---------------- 2. it is honest ---------------- */

test('a momentary command is NEVER queued; a desired state is — and keeps its original clock', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    w.db.offline = true;
    const r = await phone.engine.send(tab.id(), 'ring', { sec: 10 });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'network');
    assert.equal(sentOf(phone, r.cmdId).state, 'failed');
    assert.equal(phone.engine.state().queued, 0, 'a "ring now" must not fire an hour later');

    const q = await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 20 * MIN });
    assert.deepEqual({ ok: q.ok, queued: q.queued }, { ok: true, queued: true });
    assert.equal(phone.engine.state().queued, 1);
    assert.equal(phone.engine.wantInfo(tab.id(), 'lock').sent.state, 'queued');
    assert.equal(phone.persisted().fam.outbox.length, 1, 'the queue survives the app being closed');
    // a newer answer for the same thing REPLACES the queued one
    w.advance(1000);
    const q2 = await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 30 * MIN });
    assert.equal(q2.queued, true);
    assert.equal(phone.engine.state().queued, 1);

    // five minutes after that the phone is back online
    w.db.offline = false;
    w.advance(5 * MIN);
    phone.engine.kick();
    await until(() => tab.wants.length === 1, 'the lock reaches the tablet');
    assert.equal(tab.wants[0].name, 'lock');
    assert.deepEqual(tab.wants[0].plan, { kind: 'set', startInMs: 0, remainingMs: 25 * MIN, forever: false, tablet: false },
      'thirty minutes from when the parent asked — not from when the network came back');
    assert.equal(phone.engine.state().queued, 0);
    assert.equal(tab.ran.length, 0, 'the failed ring never arrived');

    // the phone is told the tablet acted on it
    phone.engine.tick(); // refreshes the "I am watching" lease, five minutes on
    await until(() => phone.engine.wantInfo(tab.id(), 'lock').settled, 'the tablet\'s answer');
    assert.equal(phone.engine.wantInfo(tab.id(), 'lock').ack.st, 'applied');

    // a queued lock whose whole window passed before the network came back is DROPPED
    w.db.offline = true;
    await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 10 * MIN });
    assert.equal(phone.engine.state().queued, 1);
    w.advance(11 * MIN);
    w.db.offline = false;
    const before = w.puts('/want/lock');
    phone.engine.tick();
    await until(() => phone.engine.state().queued === 0, 'the dead lock leaves the queue');
    await sleep(20);
    assert.equal(w.puts('/want/lock'), before, 'and is never written');
    assert.equal(tab.wants.length, 1, 'a tablet is never locked "late"');
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'to', tab.id(), 'want', 'lock']), 'the earlier lock is still the tablet\'s desired state');
  } finally { await w.down(); }
});

test('a lock that ends ON THE TABLET is reported as that — the phone never keeps reading "done"', async () => {
  const { w, tab, phone } = await pair();
  const info = () => phone.engine.wantInfo(tab.id(), 'lock');
  const words = () => L.wantText(info()).text;
  try {
    // nothing was ever asked: there is nothing to end
    assert.equal(tab.engine.noteWant('lock', 'released'), false);

    await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 20 * MIN });
    await until(() => info().settled && info().ack.st === 'applied', 'the lock is applied');
    assert.equal(words(), 'בוצע ✓✓');
    const stamp = info().ack.at;

    // only the words this vocabulary has, only for a want this device knows
    for (const junk of ['', 'applied', 'ok', 'toString', '__proto__', null, undefined, 5, {}]) {
      assert.equal(tab.engine.noteWant('lock', junk), false, String(junk));
    }
    for (const name of ['peek', 'locate', 'toString', '', null]) assert.equal(tab.engine.noteWant(name, 'released'), false, String(name));
    assert.equal(info().ack.st, 'applied', 'a refused note changed nothing');

    // the parent code opened it on the tablet itself
    assert.equal(tab.engine.noteWant('lock', 'released'), true);
    await until(() => info().ack.st === 'released', 'the phone hears it');
    assert.equal(info().ack.at, stamp, 'the stamp is still the request the tablet acted on');
    assert.equal(words(), L.WANT_ENDINGS.released);
    assert.equal(L.wantText(info()).kind, '', 'neither a success to keep announcing nor a failure');
    assert.equal(tab.persisted().fam.wantSt.lock, 'released', 'and a restart does not turn it back into "done"');
    assert.match(L.auditLine(tab.engine.audit()[0]), /שוחרר במכשיר עצמו/);
    // once ended it cannot "end" again: only an APPLIED want can
    assert.equal(tab.engine.noteWant('lock', 'ended'), false);
    assert.equal(tab.persisted().fam.wantSt.lock, 'released');

    // a NEW request starts clean
    w.advance(1000);
    await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 5 * MIN });
    await until(() => info().settled && info().ack.st === 'applied' && info().ack.at > stamp, 'the second lock is applied');
    assert.equal(words(), 'בוצע ✓✓');
    assert.equal(tab.engine.noteWant('lock', 'ended'), true);
    await until(() => info().ack.st === 'ended', 'its timer ran out');
    assert.equal(words(), L.WANT_ENDINGS.ended);

    // a request the tablet REFUSED set nothing, so nothing of it can end: the refusal stays
    tab.wantRespond = () => ({ ok: false, code: 'no-folder' });
    await phone.engine.setWant(tab.id(), 'contain', { mode: 'folder', folderId: 'cf:gone' });
    await until(() => phone.engine.wantInfo(tab.id(), 'contain').settled, 'the refusal arrives');
    assert.equal(tab.engine.noteWant('contain', 'released'), false);
    assert.equal(phone.engine.wantInfo(tab.id(), 'contain').ack.st, 'no-folder');
  } finally { await w.down(); }
});

test('the overt peek\'s offer and answer cross the family mailbox SEALED, and open only under their own session and name (v1.3.0)', async () => {
  const { w, fam, tab, phone } = await pair();
  const session = 'sabcdefghijklmnopqrs'; // 's' + 19 base-36 characters: the shape peeklogic.isPeekSession accepts
  // several kilobytes, as a real SDP is — and the rules admit a signalling node of this size
  const sdp = { type: 'offer', sdp: 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n'.repeat(120) };
  assert.deepEqual(await phone.engine.sigPut(session, 'phoneoffer', sdp), { ok: true });
  assert.equal(JSON.stringify(w.db.dump()).includes('v=0'), false, 'the SDP never reaches the mailbox in the clear');
  const got = await tab.engine.sigGet(session, 'phoneoffer');
  assert.equal(got.ok, true);
  assert.deepEqual(got.value, sdp, 'the tablet reads the offer the phone sealed');

  // the same ciphertext moved under ANOTHER name is noise there: the node's own name is part of what it opens under
  const sealed = await phone.net.get(fam.P.sig(session, 'phoneoffer'));
  assert.equal(sealed.ok, true, 'the offer is readable in the mailbox');
  assert.equal((await phone.net.put(fam.P.sig(session, 'tabanswer'), sealed.data)).ok, true, 'and it is copied under another name');
  assert.deepEqual(await tab.engine.sigGet(session, 'tabanswer'), { ok: false, error: 'noise' });

  // the answer comes back the same way, under its own name
  const answer = { type: 'answer', sdp: 'v=0\r\nanswer\r\n' };
  assert.deepEqual(await tab.engine.sigPut(session, 'tabanswer', answer), { ok: true });
  assert.deepEqual(await phone.engine.sigGet(session, 'tabanswer'), { ok: true, value: answer });

  // a name outside the rules' shape never reaches the mailbox at all
  const before = w.db.log.length;
  for (const [s, k] of [['../x', 'phoneoffer'], [session, 'Phone Offer'], ['sshort', 'phoneoffer'],
    ['abcdefghijklmnopqrst', 'phoneoffer'], ['S0123456789abcdefghi', 'phoneoffer']]) {
    assert.equal((await phone.engine.sigPut(s, k, sdp)).ok, false, `${s}/${k} is not a signalling node`);
  }
  assert.equal(w.db.log.length, before, 'nothing malformed was sent');

  // an exchange that is over is removed from the mailbox
  tab.engine.sigRemove(session, 'phoneoffer');
  await until(() => getAt(w.db.dump(), ['f', fam.fid, 'sig', session, 'phoneoffer']) === null, 'the offer is removed from the mailbox');
});

test('v1.3.1 (review item 8): a signalling node this device WROTE is journaled until it is removed — a restart sweeps exactly those, never another device\'s', async () => {
  const w = world();
  const fam = await family();
  const tab = w.device({ key: fam.key, model: 'Tablet' });
  const phone = w.device({ key: fam.key, model: 'Phone' });
  await up(tab);
  await up(phone, { role: 'parent' });
  const left = 's' + 'k'.repeat(19);   // the phone's exchange: its offer is written, and the phone is closed before the removal
  const kept = 's' + 'm'.repeat(19);   // the tablet's exchange: its own node, still in use
  assert.deepEqual(await phone.engine.sigPut(left, 'phoneoffer', { type: 'offer', sdp: 'v=0' }), { ok: true });
  assert.deepEqual(await tab.engine.sigPut(kept, 'tabanswer', { type: 'answer', sdp: 'v=0' }), { ok: true });
  const journal = (d) => JSON.parse(d.kv.get('remote:sigjournal') || '[]');
  assert.deepEqual(journal(phone), [[left, 'phoneoffer']], 'the phone lists the node it wrote');
  assert.deepEqual(journal(tab), [[kept, 'tabanswer']], 'and the tablet lists its own');
  // a fresh process on the same device: its start-up sweep removes what the phone left, and nothing of the tablet's
  const again = w.device({ key: fam.key, model: 'Phone', kv: phone.kv });
  await up(again, { role: 'parent' });
  assert.equal(await again.engine.sweepSignalling(), true, 'the sweep ran on a ready engine');
  assert.equal(getAt(w.db.dump(), ['f', fam.fid, 'sig', left, 'phoneoffer']), null, 'the node the phone left is removed');
  assert.notEqual(getAt(w.db.dump(), ['f', fam.fid, 'sig', kept, 'tabanswer']), null, 'the tablet\'s node is untouched');
  assert.deepEqual(journal(phone), [], 'and the phone no longer lists it');
  // a removal this device makes itself, confirmed by the mailbox, unlists its node too
  tab.engine.sigRemove(kept, 'tabanswer');
  await until(() => journal(tab).length === 0, 'the removal is unlisted once the mailbox confirms it');
});

test('peek feedback: a node written UNLISTED (opts.journal === false) is in no journal, so a restart sweep leaves it for the side that removes it', async () => {
  const w = world();
  const fam = await family();
  const tab = w.device({ key: fam.key, model: 'Tablet' });
  const phone = w.device({ key: fam.key, model: 'Phone' });
  await up(tab);
  await up(phone, { role: 'parent' });
  const exchange = 's' + 'p'.repeat(19);   // the tablet's clip mark: the phone removes it when it has read it
  assert.deepEqual(await tab.engine.sigPut(exchange, 'peekclip', { type: 'clip', state: 'ready' }, { journal: false }), { ok: true });
  assert.deepEqual(JSON.parse(tab.kv.get('remote:sigjournal') || '[]'), [], 'an unlisted node is in no journal');
  // the tablet restarts: its start-up sweep takes what it listed, and not the mark the phone has yet to read
  const again = w.device({ key: fam.key, model: 'Tablet', kv: tab.kv });
  await up(again);
  assert.equal(await again.engine.sweepSignalling(), true, 'the sweep ran on a ready engine');
  assert.notEqual(getAt(w.db.dump(), ['f', fam.fid, 'sig', exchange, 'peekclip']), null, 'the mark survives the restart');
  // the phone reads it, and removes it
  assert.deepEqual(await phone.engine.sigGet(exchange, 'peekclip'), { ok: true, value: { type: 'clip', state: 'ready' } });
  phone.engine.sigRemove(exchange, 'peekclip');
  await until(() => getAt(w.db.dump(), ['f', fam.fid, 'sig', exchange, 'peekclip']) === null, 'the phone removes the mark it has read');
});

test('v1.3.1 (review item 13): a stream that delivers nothing is caught up AT ONCE when it closes — the inbox is read before the renewal, so a command written in that silence runs then', async () => {
  // The inbox stream held no event: a command was written in that silence, and no event carries it. The renewal
  // is held on the wire (its headers never come), so the only thing that can end the silence is the device's own
  // connect timeout — the close. Before the fix the close only scheduled the renewal, and the renewal's first event
  // was the first look at the inbox; now the close reads it at once.
  const w = world();
  const fam = await family();
  const net = wire(w);
  const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
  const phone = w.device({ key: fam.key, model: 'Phone' });
  try {
    await up(tab);
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet online');
    await until(() => tab.engine.state().leased, 'the tablet sees the lease');
    await sleep(15);
    const inbox = fam.P.inbox(tab.id());
    // every renewal of the inbox stream is held on the wire: no headers, no event, no close — until the device gives up
    const held = net.stall((u, m, init) => m === 'GET' && u.includes(inbox) && !!init && !!init.headers && init.headers.Accept === 'text/event-stream');
    w.db.dropStreams();
    await until(() => !tab.engine.state().live, 'the stream the tablet held has ended');
    w.advance(5000); tab.engine.tick(); // the renewal is due: it goes out, and nothing answers
    await until(() => held.hits >= 1, 'the renewal is on the wire, and silent');
    await phone.engine.send(tab.id(), 'pause'); // written in the silence: no event will carry it
    await sleep(20);
    assert.equal(tab.ran.length, 0, 'nothing has read the command yet');
    assert.equal(tab.timers.fire(STREAM_CONNECT_MS), true, 'the silent renewal times out, and closes');
    await until(() => tab.ran.length === 1, 'the close read the inbox at once: the command ran before any renewal');
    assert.equal(tab.ran[0].t, 'pause');
  } finally { await w.down(); }
});

test('a command that arrives LATE does not act; a desired state that is still valid does', async () => {
  const { w, tab, phone } = await pair();
  try {
    await tab.engine.setForeground(false); // the tablet's screen is off
    const r = await phone.engine.send(tab.id(), 'pause');
    assert.equal(r.ok, true, 'written — "sent"');
    await phone.engine.setWant(tab.id(), 'dim', { pct: 40 });
    await phone.engine.setWant(tab.id(), 'lock', { on: true, afterMs: 10 * MIN, durationMs: 30 * MIN, tablet: true });
    await phone.engine.setWant(tab.id(), 'contain', { mode: 'app', durationMs: MIN }); // "one minute inside the app"

    w.advance(2 * MIN);
    phone.engine.tick();
    assert.equal(sentOf(phone, r.cmdId).state, 'noack', 'no receipt inside its life: the phone says so');

    await tab.engine.setForeground(true);
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'the tablet answers when it wakes');
    assert.equal(sentOf(phone, r.cmdId).ack.code, 'expired');
    assert.equal(sentOf(phone, r.cmdId).ack.ok, false);
    assert.equal(tab.ran.length, 0, 'a two-minute-old "pause" is a surprise, not a control');

    await until(() => tab.wants.length === 2, 'both desired states applied');
    const byName = Object.fromEntries(tab.wants.map((x) => [x.name, x.plan]));
    assert.deepEqual(byName.dim, { kind: 'set', pct: 40 });
    assert.deepEqual(byName.lock, { kind: 'set', startInMs: 8 * MIN, remainingMs: 30 * MIN, forever: false, tablet: true },
      '"ten more minutes" was asked two minutes ago: eight are left');
    // …and one that is NO LONGER valid is not applied late: a one-minute hold asked two
    // minutes ago is over. The tablet's app never hears of it, and the phone is told why.
    await until(() => phone.engine.wantInfo(tab.id(), 'contain').settled, 'the expired hold is answered');
    assert.equal(phone.engine.wantInfo(tab.id(), 'contain').ack.st, 'expired');
    assert.equal(tab.wants.some((x) => x.name === 'contain'), false, 'never handed to the app at all');
    assert.equal(tab.wants.length, 2);

    // applied ONCE: coming back again does not re-impose them (the parent may have released
    // the lock on the tablet with the code since)
    await tab.engine.setForeground(false);
    await tab.engine.setForeground(true);
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 2);

    // a release is a desired state too
    await phone.engine.setWant(tab.id(), 'lock', { on: false });
    await until(() => tab.wants.length === 3, 'the release');
    assert.deepEqual(tab.wants[2].plan, { kind: 'clear' });

    // a tablet that cannot do it says so, and the phone shows that instead of "applied"
    tab.wantRespond = () => ({ ok: false, code: 'native' });
    await phone.engine.setWant(tab.id(), 'dim', { pct: 20 });
    await until(() => tab.wants.length === 4, 'the dim request');
    await until(() => phone.engine.wantInfo(tab.id(), 'dim').settled, 'its answer');
    assert.equal(phone.engine.wantInfo(tab.id(), 'dim').ack.st, 'native');
  } finally { await w.down(); }
});

test('every device judges freshness on the SERVER\'s clock — a tablet three hours off still agrees with the phone', async () => {
  const w = world();
  try {
    const fam = await family();
    const ahead = w.device({ key: fam.key, model: 'Ahead', skew: 3 * 60 * MIN });
    const behind = w.device({ key: fam.key, model: 'Behind', skew: -3 * 60 * MIN });
    const phone = w.device({ key: fam.key, model: 'Phone', skew: 7 * MIN });
    await up(ahead);
    await up(behind);
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.listDevices().filter((x) => x.online).length === 2, 'both tablets online');
    assert.equal(ahead.engine.state().offset, -3 * 60 * MIN);
    assert.equal(behind.engine.state().offset, 3 * 60 * MIN);
    assert.equal(phone.engine.serverNow(), w.T);

    assert.equal((await sendAndWait(phone, ahead, 'pause')).ack.ok, true);
    assert.equal((await sendAndWait(phone, behind, 'pause')).ack.ok, true);

    // …and the same clock is what makes a stale command stale on both
    await ahead.engine.setForeground(false);
    await behind.engine.setForeground(false);
    const a = await phone.engine.send(ahead.id(), 'next');
    const b = await phone.engine.send(behind.id(), 'next');
    w.advance(90 * 1000);
    await ahead.engine.setForeground(true);
    await behind.engine.setForeground(true);
    await until(() => sentOf(phone, a.cmdId).state === 'done' && sentOf(phone, b.cmdId).state === 'done', 'both answered');
    assert.equal(sentOf(phone, a.cmdId).ack.code, 'expired');
    assert.equal(sentOf(phone, b.cmdId).ack.code, 'expired', 'a clock three hours BEHIND does not make an old command look new');
    assert.equal(ahead.ran.length + behind.ran.length, 2, 'only the two fresh ones ran');
  } finally { await w.down(); }
});

test('nothing is judged on a clock this session has not measured yet', async () => {
  // While the app was in the background the tablet's own clock was moved back (a child in
  // the settings, or the network correcting it). The offset remembered from the last
  // session is now wrong by exactly that much: a "pause" that expired a minute and a half
  // ago looks ten seconds old. Nothing may be judged until the clock was measured again.
  const w = world();
  try {
    const fam = await family();
    let hold = null;
    const tab = w.device({
      key: fam.key, model: 'Tablet',
      fetchImpl: async (url, init) => {
        if (hold && String(url).includes('/clk.json')) await hold;
        return w.fetch(url, init);
      }
    });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await up(tab);
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
    assert.equal(tab.persisted().offset, 0, 'the last session measured a correct clock');

    await tab.engine.setForeground(false);
    const r = await phone.engine.send(tab.id(), 'pause');
    assert.equal(r.ok, true);
    w.advance(2 * MIN); // long past its thirty seconds
    tab.skew = -(2 * MIN - 10 * 1000); // …but by the tablet's own clock, ten seconds ago

    let release;
    hold = new Promise((res) => { release = res; });
    await tab.engine.setForeground(true);
    await until(() => tab.engine.state().live, 'the inbox is connected and holds the command');
    await sleep(40);
    assert.equal(tab.ran.length, 0, 'not run on the remembered offset');
    assert.equal(tab.engine.audit().some((a) => a.t === 'pause'), false, 'not judged at all yet');
    assert.ok(inboxCmds(w, fam, tab), 'it waits in the inbox');

    hold = null;
    release();
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'answered once the clock is known');
    assert.equal(sentOf(phone, r.cmdId).ack.code, 'expired', 'and on the real clock it is two minutes old');
    assert.equal(tab.ran.length, 0);
    assert.equal(tab.engine.state().offset, 2 * MIN - 10 * 1000);
  } finally { await w.down(); }
});

test('a clock probe interrupted by a suspended page is thrown away, not believed', async () => {
  // The screen goes off while the probe is in flight and the page resumes five minutes
  // later: the answer is real, but "the middle of the round trip" is two and a half
  // minutes off. Believing it would make every fresh command look expired (or the reverse).
  const w = world();
  try {
    const fam = await family();
    let freeze = true;
    const tab = w.device({
      key: fam.key, model: 'Tablet', skew: 2 * MIN,
      fetchImpl: async (url, init) => {
        const res = await w.fetch(url, init);
        if (freeze && String(url).includes('/clk.json')) w.advance(5 * MIN);
        return res;
      }
    });
    await up(tab);
    await sleep(15);
    assert.equal(tab.engine.state().offset, 0, 'the interrupted measurement was not used');
    freeze = false;
    w.advance(31 * 1000);
    tab.engine.tick(); // …and it is simply taken again
    await until(() => tab.engine.state().offset === -2 * MIN, 'the real offset');
    assert.equal(tab.engine.serverNow(), w.T);
    assert.equal(tab.persisted().offset, -2 * MIN, 'remembered for the next start');
  } finally { await w.down(); }
});

test('the same press twice is one action — inside the parent\'s own window for that command', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const a = await phone.engine.send(tab.id(), 'next');
    const b = await phone.engine.send(tab.id(), 'next');
    await until(() => sentOf(phone, a.cmdId).state === 'done' && sentOf(phone, b.cmdId).state === 'done', 'both answered');
    assert.deepEqual([sentOf(phone, a.cmdId).ack.code, sentOf(phone, b.cmdId).ack.code].sort(), ['dup', 'ok']);
    assert.equal(tab.ran.length, 1);

    // a different value is a different press
    await sendAndWait(phone, tab, 'volume', { pct: 10 });
    await sendAndWait(phone, tab, 'volume', { pct: 20 });
    assert.equal(tab.ran.length, 3);

    w.advance(3000); // past the default 2 s window for "next"
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'ok');
    assert.equal(tab.ran.length, 4);

    // the parent widens it to a minute ON THE PHONE — and the very next press obeys it,
    // though the tablet has not read the family's settings since (it would need a Drive
    // pull, and a tablet that stays in the foreground does not pull for hours)
    phone.dedup = JSON.stringify({ next: 60 });
    await phone.engine.refreshKey();
    w.advance(30 * 1000);
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'dup');
    assert.equal(tab.dedup, null, 'the tablet\'s own copy never changed');
    // …or switches it off
    phone.dedup = JSON.stringify({ next: 0 });
    await phone.engine.refreshKey();
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'ok');
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'ok');
    assert.equal(tab.ran.length, 6);
    // the tablet's own setting says "ten minutes" — the window the command carries still wins
    tab.dedup = JSON.stringify({ next: 600 });
    await tab.engine.refreshKey();
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'ok');
    assert.equal(tab.ran.length, 7);

    // a command that carries NO window — built by hand with the family's key, the way a
    // build that does not send one would — is judged by the tablet's OWN copy of the setting
    const bare = async () => {
      const id = newCmdId(w.T);
      const cmd = makeCommand('next', null, { at: w.T, from: phone.id() });
      assert.equal('dw' in cmd, false);
      const judged = () => tab.engine.audit().filter((a) => a.t === 'next').length;
      const before = judged();
      await w.stranger().put(fam.P.cmd(tab.id(), id), await rc.seal(fam.encKey, aadFor('cmd', tab.id(), id), cmd));
      await until(() => judged() === before + 1, 'the hand-built command was judged');
      return tab.engine.audit().find((a) => a.t === 'next').code; // newest first
    };
    w.advance(1000);
    assert.equal(await bare(), 'dup', 'ten minutes, by the tablet\'s own setting');
    tab.dedup = JSON.stringify({ next: 0 });
    await tab.engine.refreshKey();
    w.advance(1000);
    assert.equal(await bare(), 'ok');
    assert.equal(tab.ran.length, 8);
  } finally { await w.down(); }
});

/* ---------------- 3. it cannot be abused ---------------- */

test('a stranger who knows the mailbox address can make NOTHING happen', async () => {
  const w = world();
  try {
    const fam = await family();
    const other = await family(); // somebody else's key
    const tabA = w.device({ key: fam.key, model: 'A' });
    const tabB = w.device({ key: fam.key, model: 'B' });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await up(tabA);
    await up(tabB);
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.listDevices().filter((x) => x.online).length === 2, 'both online');
    const stranger = w.stranger();
    const P = fam.P;

    // (a) noise shaped like an envelope
    const junkId = newCmdId(w.T);
    assert.equal((await stranger.put(P.cmd(tabA.id(), junkId), { n: 'A'.repeat(16), c: 'B'.repeat(80) })).ok, true,
      'the rules cannot stop a write — there is no login; the KEY is what stops it');
    // (b) a perfectly valid command… sealed with another family's key
    const forgedId = newCmdId(w.T);
    const forged = await rc.seal(other.encKey, aadFor('cmd', tabA.id(), forgedId), makeCommand('exit', null, { at: w.T, from: phone.id() }));
    await stranger.put(P.cmd(tabA.id(), forgedId), forged);
    // (c) a name that is not even an id: THAT the rules do stop, whatever is stored under it
    assert.equal((await stranger.put(`${P.inbox(tabA.id())}/cmd/x`, { n: 'A'.repeat(16), c: 'B'.repeat(8) })).status, 401);
    assert.equal((await stranger.put(`${P.inbox(tabA.id())}/want/more`, { n: 'A'.repeat(16), c: 'B'.repeat(8) })).status, 401);
    await until(() => !inboxCmds(w, fam, tabA), 'the tablet threw the noise away');
    assert.equal(tabA.ran.length, 0);
    await sleep(15);
    assert.equal(acksBy(w, tabA), 0, 'noise is thrown away, never ANSWERED — a stranger cannot make the tablet write receipts');
    assert.equal(tabA.engine.audit().length, 0, '…and it is not a line in the activity log');

    // (d) TRANSPLANT: a genuine command for tablet A, moved into tablet B's inbox, and
    //     copied under another id in A's own
    await tabA.engine.setForeground(false);
    const sent = await phone.engine.send(tabA.id(), 'exit');
    const genuine = getAt(w.db.dump(), ['f', fam.fid, 'to', tabA.id(), 'cmd', sent.cmdId]);
    assert.ok(genuine && genuine.n && genuine.c, 'captured off the wire');
    await stranger.put(P.cmd(tabB.id(), sent.cmdId), genuine);
    await until(() => !inboxCmds(w, fam, tabB), 'B threw it away');
    assert.equal(tabB.ran.length, 0, 'a command for one tablet does not open on its sibling');
    const copyId = newCmdId(w.T);
    await stranger.put(P.cmd(tabA.id(), copyId), genuine);

    await tabA.engine.setForeground(true);
    await until(() => sentOf(phone, sent.cmdId).state === 'done', 'the genuine one is answered');
    await until(() => !inboxCmds(w, fam, tabA), 'A\'s inbox is clean');
    assert.equal(tabA.ran.length, 1, 'it ran ONCE — the copy under another id is noise');
    assert.equal(tabA.ran[0].t, 'exit');

    // (e) REPLAY: the same envelope, put back where it was
    const receipts = acksBy(w, tabA);
    const logged = tabA.engine.audit().length;
    await stranger.put(P.cmd(tabA.id(), sent.cmdId), genuine);
    await until(() => !inboxCmds(w, fam, tabA), 'the replay was removed');
    assert.equal(tabA.ran.length, 1, 'a command is executed at most once');
    await sleep(15);
    assert.equal(acksBy(w, tabA), receipts,
      'and it is not answered a second time — the "done" the phone was given is not overwritten by a refusal');
    assert.equal(tabA.engine.audit().length, logged, 'nor logged as a second command');

    // (f) REPLAY AFTER THE TABLET FORGOT THE ID — and with its clock wound back so the
    //     stamp looks fresh again. Eleven minutes and one honest command later the id is
    //     gone from memory; what refuses it now is the replay floor, not the clock — and it
    //     is refused in SILENCE: not run, not answered (an answer is a write a stranger
    //     can buy, over a receipt the phone may still be reading), not logged, not remembered.
    w.advance(REPLAY_WINDOW_MS + MIN);
    await sendAndWait(phone, tabA, 'ping');
    assert.equal(Object.keys(tabA.persisted().fam.seen).includes(sent.cmdId), false, 'forgotten');
    assert.ok(tabA.persisted().fam.floor > 0);
    const receiptsF = acksBy(w, tabA);
    const loggedF = tabA.engine.audit().length;
    tabA.skew = -(REPLAY_WINDOW_MS + MIN); // somebody wound the tablet's clock back eleven minutes
    await stranger.put(P.cmd(tabA.id(), sent.cmdId), genuine);
    await until(() => !inboxCmds(w, fam, tabA), 'removed again');
    assert.equal(tabA.ran.length, 1, 'forgetting an id and refusing its stamp are the same event');
    await sleep(15);
    assert.equal(acksBy(w, tabA), receiptsF, 'a replay from beyond the horizon is not answered');
    assert.equal(tabA.engine.audit().length, loggedF, 'nor logged');
    assert.equal(Object.keys(tabA.persisted().fam.seen).includes(sent.cmdId), false, 'nor remembered again');
    tabA.skew = 0;

    // (g) the "clock" node: nobody can plant a time that would revive an old command
    assert.equal((await stranger.put(P.clk(tabA.id()), w.T - 60 * MIN)).status, 401);
    assert.equal((await stranger.put(P.clk(tabA.id()), { n: 'A'.repeat(16), c: 'x' })).status, 401);

    // (h) deleting things is possible — and changes nothing but availability
    assert.equal((await stranger.remove(P.watch(tabA.id()))).ok, true);
    assert.equal((await stranger.remove(P.dev(tabA.id()))).ok, true);
    await sendAndWait(phone, tabA, 'ping');
    assert.equal(tabA.ran.length, 1);

    // (i) and nothing outside a family's own address is writable or readable at all
    for (const r of [await stranger.get(''), await stranger.get('f'), await stranger.put('x', 1),
      await stranger.put(`f/${fam.fid}/extra`, 1), await stranger.put(`${P.dev(tabA.id())}/role`, 'parent')]) {
      assert.equal(r.status, 401);
    }
  } finally { await w.down(); }
});

test('the retired volume ceiling (volmax) is an unknown standing request: the phone will not send it, and a tablet never reads it', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const tid = tab.id();
    // the phone's own engine refuses the name: nothing is written, and nothing waits in its queue
    const wrote = w.puts('/want/');
    const refused = await phone.engine.setWant(tid, 'volmax', { max: 40, lockKeys: false });
    assert.deepEqual({ ok: refused.ok, error: refused.error }, { ok: false, error: 'bad' });
    assert.equal(w.puts('/want/'), wrote, 'nothing was written for it');
    assert.equal(phone.engine.state().queued, 0, 'and nothing waits for it');
    // an OLDER phone (or a stranger holding the address) writes a well-formed volmax request
    // anyway: the tablet's catalog has no such name, so it is never opened, applied or remembered
    const old = { v: L.REMOTE_PROTO, k: 'volmax', x: { max: 40, lockKeys: true }, at: w.T, from: phone.id() };
    await w.stranger().put(fam.P.want(tid, 'volmax'), await rc.seal(fam.encKey, aadFor('want', tid, 'volmax'), old));
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 0, 'not applied');
    assert.equal(tab.persisted().fam.wantAt.volmax, undefined, 'not remembered');
    assert.equal(tab.engine.audit().some((a) => a.t === 'want:volmax'), false, 'not even judged');
    // …and the standing requests the tablet does know still work on it
    await phone.engine.setWant(tid, 'dim', { pct: 20 });
    await until(() => tab.wants.length === 1, 'the dimming is applied');
    assert.equal(tab.wants[0].name, 'dim');
    assert.deepEqual(tab.wants[0].plan, { kind: 'set', pct: 20 });
  } finally { await w.down(); }
});

test('a desired state cannot be replayed, rolled back, or planted in the future', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const stranger = w.stranger();
    const node = () => getAt(w.db.dump(), ['f', fam.fid, 'to', tab.id(), 'want', 'lock']);

    await phone.engine.setWant(tab.id(), 'lock', { on: true });
    await until(() => tab.wants.length === 1, 'locked');
    const lockEnvelope = node();
    w.advance(MIN);
    await phone.engine.setWant(tab.id(), 'lock', { on: false });
    await until(() => tab.wants.length === 2, 'released');

    // the stranger puts yesterday's "lock" back
    await stranger.put(fam.P.want(tab.id(), 'lock'), lockEnvelope);
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 2, 'an older stamp never wins');
    // deleting the node, then replaying, changes nothing either
    await stranger.remove(fam.P.want(tab.id(), 'lock'));
    await stranger.put(fam.P.want(tab.id(), 'lock'), lockEnvelope);
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 2);
    // …nor does moving it under another name (the envelope is bound to its node)
    await stranger.put(fam.P.want(tab.id(), 'contain'), lockEnvelope);
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 2);
    // …nor under the SAME name on another tablet of the same family: a lock for one child
    // is not a lock for the sibling (the envelope is bound to the device as well)
    const sib = w.device({ key: fam.key, model: 'Sibling' });
    await up(sib);
    await stranger.put(fam.P.want(sib.id(), 'lock'), lockEnvelope);
    await sendAndWait(phone, sib, 'ping');
    assert.equal(sib.wants.length, 0, 'sealed for one tablet, it does not open on its sibling');
    assert.equal(sib.engine.audit().some((a) => String(a.t).startsWith('want:')), false);

    // A stamp far AHEAD of the clock (a family device whose clock estimate went wrong) is
    // not applied and not consumed: it must not poison "the last stamp acted on".
    const ahead = makeWant('dim', { pct: 30 }, { at: w.T + 10 * MIN, from: phone.id() });
    await stranger.put(fam.P.want(tab.id(), 'dim'), await rc.seal(fam.encKey, aadFor('want', tab.id(), 'dim'), ahead));
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 2, 'not yet');
    // an honest one for the same thing still works
    await phone.engine.setWant(tab.id(), 'dim', { pct: 50 });
    await until(() => tab.wants.length === 3, 'the honest dimming');
    assert.equal(tab.wants[2].plan.pct, 50);

    // the same for a command: refused as "clock", and the next honest command still runs
    const futureId = newCmdId(w.T);
    const future = makeCommand('exit', null, { at: w.T + 10 * MIN, from: phone.id() });
    await stranger.put(fam.P.cmd(tab.id(), futureId), await rc.seal(fam.encKey, aadFor('cmd', tab.id(), futureId), future));
    await until(() => tab.engine.audit().some((a) => a.t === 'exit'), 'the future command was judged');
    assert.equal(tab.engine.audit().find((a) => a.t === 'exit').code, 'clock');
    assert.equal(tab.ran.length, 0);
    assert.equal((await sendAndWait(phone, tab, 'pause')).ack.ok, true, 'one nonsense stamp does not make honest commands "old"');
    assert.equal(tab.ran.length, 1);
  } finally { await w.down(); }
});

test('two families on one database never meet; changing the key moves a device and wipes its tracks', async () => {
  const w = world();
  try {
    const f1 = await family();
    const f2 = await family();
    const tab1 = w.device({ key: f1.key, model: 'Tab1' });
    const phone1 = w.device({ key: f1.key, model: 'Phone1' });
    const tab2 = w.device({ key: f2.key, model: 'Tab2' });
    const phone2 = w.device({ key: f2.key, model: 'Phone2' });
    await up(tab1); await up(tab2);
    await up(phone1, { role: 'parent', watch: true });
    await up(phone2, { role: 'parent', watch: true });
    await until(() => phone1.engine.listDevices().some((x) => x.online) && phone2.engine.listDevices().some((x) => x.online), 'each sees its own');
    // …and its own registry card has come back through the stream as well
    await until(() => phone1.engine.listDevices().length === 2 && phone2.engine.listDevices().length === 2, 'two cards each');
    assert.deepEqual(phone1.engine.listDevices().map((x) => x.rec.name).sort(), ['Phone1', 'Tab1']);
    assert.deepEqual(phone2.engine.listDevices().map((x) => x.rec.name).sort(), ['Phone2', 'Tab2']);

    // family 2 somehow learned tablet 1's id: its command goes to ITS OWN mailbox
    const stray = await phone2.engine.send(tab1.id(), 'exit');
    assert.equal(stray.ok, true);
    await sendAndWait(phone1, tab1, 'ping');
    assert.equal(tab1.ran.length, 0);

    // The family resets the pairing: tablet 1 picks up the NEW key (from the Drive backup).
    const before = tab1.persisted();
    assert.equal(before.fam.tag, f1.fid.slice(0, 16));
    tab1.key = f2.key;
    assert.equal(await tab1.engine.refreshKey(), true);
    assert.equal(await tab1.engine.refreshKey(), false, 'unchanged the second time');
    await until(() => phone2.engine.listDevices().some((x) => x.id === tab1.id() && x.online), 'it joined the other family');
    assert.equal(tab1.persisted().fam.tag, f2.fid.slice(0, 16));
    const remembered = Object.keys(before.fam.seen);
    assert.equal(remembered.length, 1, 'it had handled one command in the old family');
    assert.equal(remembered.some((id) => id in tab1.persisted().fam.seen), false,
      'what it remembered about the old mailbox does not apply to the new one');
    assert.equal(tab1.persisted().deviceId, before.deviceId, 'the device is still the same device');
    await until(() => !getAt(w.db.dump(), ['f', f1.fid, 'pub', 'dev', tab1.id()])
      && !getAt(w.db.dump(), ['f', f1.fid, 'pub', 'stat', tab1.id()])
      && !getAt(w.db.dump(), ['f', f1.fid, 'to', tab1.id()]), 'its traces left the old mailbox');
    // the stray command from before is sitting in family 2's mailbox — long expired by now?
    // No: it is seconds old. It was addressed to this device, sealed with family 2's key, and
    // this device is now in family 2 — so it is legitimately theirs to run.
    await until(() => sentOf(phone2, stray.cmdId).state === 'done', 'the waiting command is answered');
    assert.equal(tab1.ran.length, 1);

    // the old family can no longer reach it
    const lost = await phone1.engine.send(tab1.id(), 'ping');
    w.advance(COMMANDS.ping.ttl + 5000);
    phone1.engine.tick();
    assert.equal(sentOf(phone1, lost.cmdId).state, 'noack');

    // one device wipes the whole mailbox before a reset
    assert.deepEqual(await phone1.engine.wipeFamily(), { ok: true });
    assert.equal(getAt(w.db.dump(), ['f', f1.fid]), null);
    assert.ok(getAt(w.db.dump(), ['f', f2.fid]), 'only its own');
  } finally { await w.down(); }
});

test('switched off means SILENT: no key, no request — and switching off removes the device\'s traces', async () => {
  const w = world();
  try {
    const d = w.device({ key: '', model: 'Tab' });
    await d.engine.init();
    assert.equal(d.engine.state().phase, 'off');
    await d.engine.setForeground(true);
    d.engine.tick();
    await d.engine.watch();
    await sleep(15);
    assert.equal(w.db.log.length, 0, 'a family that never enabled the feature sends nothing at all');
    assert.deepEqual(await d.engine.send('dxxxxxxxxxxxxxxxxxxx', 'ping'), { ok: false, error: 'off' });
    assert.deepEqual(d.engine.listDevices(), []);
    assert.ok(isId(d.id()) && d.id()[0] === 'd' && d.id().length === 20, 'it has an identity all the same');

    // junk in the key slot is "off", never a crash and never a weak key
    for (const junk of ['short', 'x'.repeat(43) + '!', 12345, null, { a: 1 }]) {
      d.key = junk;
      await d.engine.refreshKey();
      assert.equal(d.engine.state().phase, 'off', String(junk));
    }
    assert.equal(w.db.log.length, 0);

    // the parent enables it (the key arrives through the settings sync)
    const fam = await family();
    d.key = fam.key;
    assert.equal(await d.engine.refreshKey(), true);
    assert.equal(d.engine.state().phase, 'ready');
    await until(() => getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', d.id()]), 'registered');
    await until(() => w.db.streamCount() === 2, 'listening (inbox + the open remote tab)');

    // …and disables it again
    const deletes = () => w.db.log.filter((e) => e.method === 'DELETE').length;
    const deletesBefore = deletes();
    d.key = '';
    assert.equal(await d.engine.refreshKey(), true);
    assert.equal(d.engine.state().phase, 'off');
    assert.equal(w.db.streamCount(), 0);
    await until(() => deletes() === deletesBefore + 4, 'registry card, status, receipts, inbox');
    assert.equal(getAt(w.db.dump(), ['f', fam.fid]), null, 'nothing of it is left in the mailbox');
    const quiet = w.db.log.length;
    d.engine.tick();
    await sleep(15);
    assert.equal(w.db.log.length, quiet);
  } finally { await w.down(); }
});

test('a restart forgets nothing: an executed command and an applied state stay executed and applied', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    await tab.engine.setForeground(false);
    const sent = await phone.engine.send(tab.id(), 'exit');
    const envelope = getAt(w.db.dump(), ['f', fam.fid, 'to', tab.id(), 'cmd', sent.cmdId]);
    await phone.engine.setWant(tab.id(), 'lock', { on: true });
    await tab.engine.setForeground(true);
    await until(() => sentOf(phone, sent.cmdId).state === 'done', 'ran');
    await until(() => tab.wants.length === 1, 'locked');
    await tab.engine.setForeground(false);

    // the app is killed and started again: a NEW engine over the same device storage
    const again = w.device({ key: fam.key, model: 'Tablet', kv: tab.kv });
    await w.stranger().put(fam.P.cmd(tab.id(), sent.cmdId), envelope); // and the command is back in the inbox
    await up(again);
    assert.equal(again.id(), tab.id(), 'the same device');
    await until(() => !inboxCmds(w, fam, again), 'the leftover was removed');
    await sendAndWait(phone, again, 'ping');
    assert.equal(again.ran.length, 0, 'not executed a second time');
    assert.equal(again.wants.length, 0, 'the lock is not re-imposed — the parent may have released it on the tablet');
    assert.equal(again.engine.audit().some((a) => a.t === 'exit'), true, 'the history came back with it');

    // storage that came back as junk is a NEW device, never a crash
    for (const junk of ['"garbage"', '{"deviceId":"../../etc","role":"admin","offset":"x","fam":7}', '[]', 'null']) {
      const kv = new Map([['remote:state', junk], ['remote:audit', '"nope"']]);
      const fresh = w.device({ key: fam.key, model: 'Fresh', kv });
      await fresh.engine.init();
      const s = fresh.engine.state();
      assert.ok(isId(s.deviceId) && s.deviceId[0] === 'd' && s.deviceId.length === 20, junk);
      assert.notEqual(s.deviceId, tab.id());
      assert.equal(s.role, 'controlled', 'an unknown role is the default one');
      assert.equal(s.offset, 0);
      assert.deepEqual(fresh.engine.audit(), []);
    }
  } finally { await w.down(); }
});

/* ---------------- 4. it is cheap ---------------- */

test('an unwatched tablet writes NOTHING; a watched one beats every 20 s and on a real change', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await up(tab);
    const stat = () => w.puts('/pub/stat/');
    await until(() => stat() === 1, 'the one "I am here" write of a session');

    // an hour of nobody watching
    const quietFrom = w.db.log.length;
    for (let i = 0; i < 40; i++) { w.advance(90 * 1000); tab.engine.tick(); await sleep(1); }
    await sleep(25);
    assert.equal(stat(), 1, 'no heartbeat');
    assert.equal(tab.engine.state().offset, 0, 'and its clock is still right');
    assert.deepEqual(w.db.log.slice(quietFrom).map((e) => e.method + ' ' + e.path.split('/').slice(-1)[0]).filter((x) => !x.endsWith('clk.json')), [],
      'the only traffic of that hour is the occasional clock check');
    assert.equal(w.db.streamCount(), 1);

    // a parent opens the remote tab
    await up(phone, { role: 'parent', watch: true });
    await until(() => stat() === 2, 'the tablet answers the lease at once');
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'online');

    // nothing changes for 18 seconds: silence. At 20: one beat.
    for (let i = 0; i < 9; i++) { w.advance(TICK_MS); w.tickAll(); }
    await sleep(25);
    assert.equal(stat(), 2);
    w.advance(TICK_MS); w.tickAll();
    await until(() => stat() === 3, 'the heartbeat');
    assert.equal(STATUS_HEARTBEAT_MS, 10 * TICK_MS);

    // a real change is published right away…
    w.advance(TICK_MS); w.tickAll();
    tab.status = { view: 'watch', play: { key: 'yt:a', title: 'A', pos: 1, dur: 100, paused: false } };
    tab.engine.statusChanged();
    await until(() => stat() === 4, 'the change');
    // …but the playhead moving is not "a change": it rides the next heartbeat
    for (let i = 0; i < 8; i++) {
      w.advance(TICK_MS);
      tab.status = { ...tab.status, play: { ...tab.status.play, pos: tab.status.play.pos + 2 } };
      tab.engine.statusChanged();
      w.tickAll();
    }
    await sleep(25);
    assert.equal(stat(), 4);
    w.advance(2 * TICK_MS); w.tickAll();
    await until(() => stat() === 5, 'the next heartbeat carries the playhead');
    await until(() => phone.engine.listDevices().find((x) => x.id === tab.id()).stat.play.pos === 17, 'position 17');
    // two changes in the same second are one write (and the second is not lost)
    tab.status = { view: 'folder' };
    tab.engine.statusChanged();
    tab.status = { view: 'home' };
    tab.engine.statusChanged();
    w.advance(TICK_MS); w.tickAll();
    await until(() => phone.engine.listDevices().find((x) => x.id === tab.id()).stat.view === 'home', 'the last one wins');
    await sleep(25);
    const afterBurst = stat();
    assert.ok(afterBurst === 6 || afterBurst === 7, 'at most one write per throttle window: ' + afterBurst);

    // the parent closes the tab: the lease runs out and the tablet falls silent again
    phone.engine.unwatch();
    assert.equal(w.db.streamCount(), 2, 'the phone let go of its view connection at once (its inbox stays: a call can ring it)');
    w.advance(LEASE_TTL_MS + 1000);
    tab.engine.tick();
    await sleep(25);
    const silentFrom = stat();
    for (let i = 0; i < 30; i++) { w.advance(TICK_MS * 5); tab.engine.tick(); }
    await sleep(25);
    assert.equal(stat(), silentFrom);
    assert.equal(tab.engine.state().leased, false);
  } finally { await w.down(); }
});

test('in the background a device holds NO connection — and says goodbye once', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    assert.equal(w.db.streamCount(), 3);
    const stat = () => w.puts(`/pub/stat/${tab.id()}`);
    const before = stat();
    await tab.engine.setForeground(false);
    assert.equal(w.db.streamCount(), 2, 'the tablet released its connection (the phone keeps its two)');
    assert.equal(stat(), before + 1, 'one last status');
    const last = await rc.open(fam.encKey, aadFor('stat', tab.id()), getAt(w.db.dump(), ['f', fam.fid, 'pub', 'stat', tab.id()]));
    assert.equal(last.fg, false);
    await until(() => phone.engine.listDevices().find((x) => x.id === tab.id()).online === false, 'the phone shows it as away');
    const quiet = w.db.log.filter((e) => e.path.includes(tab.id()) && e.method !== 'GET').length;
    for (let i = 0; i < 20; i++) { w.advance(TICK_MS); tab.engine.tick(); }
    await sleep(20);
    assert.equal(w.db.log.filter((e) => e.path.includes(tab.id()) && e.method !== 'GET').length - quiet <= 1, true,
      'at most the phone\'s lease refresh — the tablet itself writes nothing');
    assert.equal(tab.engine.state().live, false);

    // A quick flip (the child presses HOME and comes straight back) while the goodbye is
    // still being written must end with the tablet UP, not torn down by the late goodbye.
    await tab.engine.setForeground(true);
    await until(() => tab.engine.state().live, 'up again');
    let release;
    tab.statusGate = new Promise((r) => { release = r; });
    const bye = tab.engine.setForeground(false);
    const back = tab.engine.setForeground(true);
    tab.statusGate = null;
    release();
    await Promise.all([bye, back]);
    await until(() => tab.engine.state().live, 'still up after the flip');
    assert.equal(w.db.streamCount(), 3);
    assert.equal((await sendAndWait(phone, tab, 'ping')).ack.ok, true);
    await until(async () => {
      const s = await rc.open(fam.encKey, aadFor('stat', tab.id()), getAt(w.db.dump(), ['f', fam.fid, 'pub', 'stat', tab.id()]));
      return s && s.fg === true;
    }, 'and its last word is "I am here"');
  } finally { await w.down(); }
});

test('R6: an idle tablet on the polling fallback samples its inbox every IDLE_POLL_MS, a command still runs within that wait, a touch brings the faster poll back, and a parent phone is never slowed', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    tab.busy = false; phone.busy = false; // nobody is using either device
    w.db.streamStatus = 503; // the polling fallback, for both
    await tab.engine.init();
    await tab.engine.setRole('controlled');
    await tab.engine.setForeground(true);
    await phone.engine.init();
    await phone.engine.setRole('parent');
    await phone.engine.setForeground(true);
    const both = async (seconds) => {
      for (let i = 0; i < seconds; i++) { w.advance(1000); tab.engine.tick(); phone.engine.tick(); await sleep(3); }
    };
    const polls = (d) => w.db.log.filter((e) => e.method === 'GET' && e.path.includes(`/to/${d.id()}.json`) && !e.headers.accept).length;
    for (let i = 0; i < 40 && (tab.engine.state().mode !== 'poll' || phone.engine.state().mode !== 'poll'); i++) await both(1);
    assert.equal(tab.engine.state().mode, 'poll', 'the tablet is on the polling fallback');
    assert.equal(phone.engine.state().mode, 'poll', 'the parent phone is on it too');

    // more than two minutes after the foreground return, with no touch: the tablet is idle
    await both(125);
    const a = { tab: polls(tab), phone: polls(phone) };
    await both(60);
    const idleTab = polls(tab) - a.tab;
    const idlePhone = polls(phone) - a.phone;
    assert.ok(idleTab >= 5 && idleTab <= 7, `an idle tablet polls every ${IDLE_POLL_MS / 1000} s: ${idleTab} polls in a minute`);
    assert.ok(idlePhone >= 11 && idlePhone <= 13, `a parent phone keeps ${POLL_MS / 1000} s: ${idlePhone} polls in a minute`);

    // a command sent to the idle tablet is run within one idle wait — far inside the shortest life (30 s).
    // (No watch here: a parent watching is "in use" by design, and would void the idle measurement.)
    await phone.engine.readDevicesOnce();
    const r = await phone.engine.send(tab.id(), 'pause');
    assert.equal(r.ok, true, 'the phone sent it');
    for (let i = 0; i < 15 && tab.ran.length === 0; i++) await both(1);
    assert.equal(tab.ran.length, 1, 'the idle tablet picked the command up within its idle wait (at most ~12 s)');

    // the child touches the tablet: the faster poll again, at once
    tab.engine.touch();
    await both(2);
    const b = polls(tab);
    await both(60);
    const usedTab = polls(tab) - b;
    assert.ok(usedTab >= 11 && usedTab <= 13, `a touched tablet polls every ${POLL_MS / 1000} s again: ${usedTab} polls in a minute`);

    // a video or a call on the screen keeps the faster poll, with no touch for minutes: "in use" is not idle
    await both(125);
    tab.busy = true;
    const c = polls(tab);
    await both(60);
    const busyTab = polls(tab) - c;
    assert.ok(busyTab >= 11 && busyTab <= 13, `a tablet in use is not idle, touch or not: ${busyTab} polls in a minute`);
  } finally { await w.down(); }
});

test('when streams are refused the tablet POLLS — commands still arrive — and it returns to streaming', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await phone.engine.init();
    await phone.engine.setRole('parent');
    await phone.engine.setForeground(true);
    await phone.engine.watch();
    await until(() => phone.engine.state().pubSynced, 'the phone is up');

    w.db.streamStatus = 503; // the free tier's connection cap, or a network that strips streaming
    await tab.engine.init();
    await tab.engine.setForeground(true);
    for (let i = 0; i < 40 && tab.engine.state().mode !== 'poll'; i++) { w.advance(1000); tab.engine.tick(); await sleep(3); }
    assert.equal(tab.engine.state().mode, 'poll', 'three failed connects → polling');
    const streamTries = w.db.log.filter((e) => e.path.includes(`/to/${tab.id()}.json`) && e.headers.accept).length;
    assert.equal(streamTries, 3);

    w.advance(POLL_MS); tab.engine.tick();
    await until(() => tab.engine.state().live, 'a poll succeeded');
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id()), 'registered');
    const r = await phone.engine.send(tab.id(), 'pause');
    await sleep(15);
    assert.equal(tab.ran.length, 0, 'not pushed — it will be picked up by the next poll');
    w.advance(POLL_MS); w.tickAll();
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'picked up within one poll interval');
    assert.equal(tab.ran.length, 1);
    w.advance(POLL_MS); w.tickAll();
    await until(() => (phone.engine.listDevices().find((x) => x.id === tab.id()).stat || {}).mode === 'poll', 'the phone can see it is the slower mode');

    // polling does not hammer the stream endpoint: one retry per rest period
    for (let i = 0; i < 12; i++) { w.advance(POLL_MS); tab.engine.tick(); await sleep(2); }
    assert.equal(w.db.log.filter((e) => e.path.includes(`/to/${tab.id()}.json`) && e.headers.accept).length, streamTries);

    w.db.streamStatus = 0;
    w.advance(STREAM_RETRY_MS); tab.engine.tick();
    await until(() => tab.engine.state().mode === 'sse' && tab.engine.state().live, 'back on a stream');
    assert.equal((await sendAndWait(phone, tab, 'resume')).ack.ok, true);
    assert.equal(tab.ran.length, 2);

    // a stream that HELD and then drops is reconnected (after a short backoff), and nothing
    // sent meanwhile is lost. (One that drops straight after opening is a failure like any
    // other — that has its own test below.)
    w.advance(STABLE_OPEN_MS + 1000); w.tickAll();
    await sleep(5);
    w.db.dropStreams();
    await until(() => tab.engine.state().live === false, 'noticed the drop');
    const during = await phone.engine.send(tab.id(), 'next');
    w.advance(40 * 1000); w.tickAll();
    await until(() => tab.engine.state().live, 'reconnected');
    await until(() => phone.engine.state().pubSynced && w.db.streamCount() === 3, 'all three streams back');
    await until(() => sentOf(phone, during.cmdId).state === 'done', 'the command sent during the gap');
    // 40 s on, a 30-second command is past its life: answered, not executed
    assert.equal(sentOf(phone, during.cmdId).ack.code, 'expired');
    assert.equal(tab.ran.length, 2);
  } finally { await w.down(); }
});

test('a flooded inbox costs one look per entry, is cleaned in batches — and the real command still runs', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    await tab.engine.setForeground(false);
    const real = await phone.engine.send(tab.id(), 'pause');
    // 120 pieces of noise that sort BEFORE the real command — named like commands, which
    // is the only kind of name the shipped rules let a stranger use…
    const stranger = w.stranger();
    for (let i = 0; i < 120; i++) {
      const id = 'c' + '0'.repeat(9) + String(i).padStart(11, '0');
      assert.equal((await stranger.put(fam.P.cmd(tab.id(), id), { n: 'N'.repeat(16), c: 'junk' + i })).ok, true);
    }
    // …and 10 that are not even ids: what a database whose rules were once left OPEN may
    // still hold. (Half of them named to bend a URL: the tablet deletes noise BY KEY.)
    for (let i = 0; i < 10; i++) w.db.set(`${fam.P.inbox(tab.id())}/cmd/-${i}${i % 2 ? '?x=1&y%2Fz w' : ''}`, { n: 'N'.repeat(16), c: 'junk' });
    tab.opens = 0;
    const swept = () => w.db.log.filter((e) => e.method === 'DELETE' && e.path.includes(`/to/${tab.id()}/cmd/`)).length;
    const deletesBefore = swept();
    const receiptsBefore = acksBy(w, tab);
    await tab.engine.setForeground(true);
    await until(() => sentOf(phone, real.cmdId).state === 'done', 'the real command, despite the flood');
    assert.equal(tab.ran.length, 1);
    for (let i = 0; i < 10 && inboxCmds(w, fam, tab); i++) { w.advance(TICK_MS); tab.engine.tick(); await sleep(10); }
    await until(() => !inboxCmds(w, fam, tab), 'all of it is gone');
    const cmdOpens = tab.opens - 1; // minus the lease
    assert.ok(cmdOpens >= 121 && cmdOpens <= 123, `each envelope is opened once, however many passes it takes (${cmdOpens})`);
    assert.equal(swept() - deletesBefore, 131, 'one delete each: 130 pieces of noise and the command itself');
    assert.equal(acksBy(w, tab) - receiptsBefore, 1, 'and ONE receipt — for the real command; a flood buys no writes from the tablet');
  } finally { await w.down(); }

  // (b) where nothing is PUSHED (the tablet polls) no event follows a delete — so the
  //     batches are the tick's own: fifty a pass, a pass a tick. Not the whole flood in one
  //     burst, and not one batch per poll.
  const w2 = world();
  try {
    const fam = await family();
    const tab = w2.device({ key: fam.key, model: 'Tablet' });
    w2.db.streamStatus = 503;
    await tab.engine.init();
    await tab.engine.setForeground(true);
    for (let i = 0; i < 40 && tab.engine.state().mode !== 'poll'; i++) { w2.advance(1000); tab.engine.tick(); await sleep(3); }
    assert.equal(tab.engine.state().mode, 'poll');
    w2.advance(POLL_MS); tab.engine.tick();
    await until(() => tab.engine.state().live && tab.engine.state().clock, 'polling, and answered');
    const stranger = w2.stranger();
    for (let i = 0; i < 120; i++) {
      const id = 'c' + '0'.repeat(9) + String(i).padStart(11, '0');
      assert.equal((await stranger.put(fam.P.cmd(tab.id(), id), { n: 'N'.repeat(16), c: 'junk' + i })).ok, true);
    }
    const swept = () => w2.db.log.filter((e) => e.method === 'DELETE' && e.path.includes(`/to/${tab.id()}/cmd/`)).length;
    tab.opens = 0;
    w2.advance(POLL_MS + 1000); tab.engine.tick(); // the poll that finds it
    await until(() => swept() >= 50, 'the first batch');
    await sleep(20);
    assert.equal(swept(), 50, 'fifty — not the whole flood in one burst');
    assert.equal(tab.opens, 120, 'though every piece of it has been looked at');
    w2.advance(TICK_MS); tab.engine.tick(); // no poll is due: this pass is the tick's own
    await until(() => swept() >= 100, 'the next tick, the next fifty — without waiting for a poll');
    await sleep(20);
    assert.equal(swept(), 100);
    w2.advance(TICK_MS); tab.engine.tick();
    await until(() => swept() >= 120, 'and the rest');
    await sleep(20);
    assert.equal(swept(), 120, 'one delete each');
    assert.equal(tab.opens, 120, 'and one look each: nothing was opened twice');
  } finally { await w2.down(); }
});

/* ---------------- 5. it tells the truth about its own setup ---------------- */

test('diagnose() (E2): a database still running the v1.3.1 rules refuses the standing request fx — the self-check names it, and nothing is left behind', async () => {
  const old = await pair();
  try {
    const realHandle = old.w.db.handle;
    // the v1.3.1 rules: every standing-request name except the four it knew is refused (the shipped rules admit fx)
    old.w.db.handle = (req) => {
      // the write may come as a PUT, or as a POST that the database reads as a PUT — by the header or by the query
      // (rtdb.js's override mode), exactly as the emulator reads it (tools/fake-rtdb.mjs handle)
      const u = new URL('http://db' + String(req.url || '/'));
      const override = (req.headers && req.headers['x-http-method-override']) || u.searchParams.get('x-http-method-override');
      const method = String(override || req.method || 'GET').toUpperCase();
      // the REST form carries the .json suffix (the transport's own, `/want/fx.json?print=silent`)
      if (method === 'PUT' && /\/want\/fx(\.json)?$/.test(u.pathname)) {
        return { status: 401, body: JSON.stringify({ error: 'Permission denied' }), headers: { 'content-type': 'application/json' } };
      }
      return realHandle(req);
    };
    const report = await old.tab.engine.diagnose();
    const fx = report.find((r) => r.id === 'rules-fx');
    assert.deepEqual({ level: fx.level, detail: fx.detail }, { level: 'fail', detail: 'denied' }, 'a refused switch is a FAIL the parent can read');
    assert.equal(report.find((r) => r.id === 'rules-keys').level, 'ok', 'the other name rule still holds on this database');
    assert.equal(getAt(old.w.db.dump(), ['f', old.fam.fid, 'to', old.tab.id(), 'want', 'fx']), null, 'a refused probe leaves nothing behind');
  } finally { await old.w.down(); }
});

test('diagnose() (S5): the standing-request probe never removes a request a parent writes into this tablet while it runs', async () => {
  const p = await pair();
  try {
    const fxNode = ['f', p.fam.fid, 'to', p.tab.id(), 'want', 'fx'];
    const parentReq = { n: 'p'.repeat(16), c: 'x' };
    const realHandle = p.w.db.handle;
    let removed = 0;
    p.w.db.handle = (req) => {
      const u = new URL('http://db' + String(req.url || '/'));
      const override = (req.headers && req.headers['x-http-method-override']) || u.searchParams.get('x-http-method-override');
      const method = String(override || req.method || 'GET').toUpperCase();
      // the parent's phone writes its standing request into THIS tablet's inbox as the probe removes its own node
      if (method === 'DELETE' && /\/want\/fx(\.json)?$/.test(u.pathname) && removed === 0) {
        removed += 1;
        p.w.db.set(fxNode.join('/'), parentReq);
      }
      return realHandle(req);
    };
    const report = await p.tab.engine.diagnose();
    assert.equal(removed, 1, 'the probe removed one standing-request node (the window this test needs)');
    assert.equal(report.find((r) => r.id === 'rules-fx').detail, 'accepted', 'the switch was accepted, and its probe removed its own write');
    assert.deepEqual(getAt(p.w.db.dump(), fxNode), parentReq, 'the parent\'s request survived the probe');
  } finally { await p.w.down(); }
});

test('diagnose() (S1b): a clock that failed says the rules did not run, in one line, and the failing clock row stays', async () => {
  const p = await pair();
  try {
    p.w.db.offline = true;
    const report = await p.tab.engine.diagnose();
    assert.deepEqual(report.map((r) => r.id), ['config', 'crypto', 'key', 'clock', 'rules'], 'nothing below the clock runs; the rules group says why');
    assert.equal(report.find((r) => r.id === 'clock').level, 'fail', 'the failing clock row stays');
    const rules = report.find((r) => r.id === 'rules');
    assert.equal(rules.level, 'skip');
    assert.equal(rules.detail, 'clock', 'the reason is a fixed code');
    assert.equal(report.some((r) => r.id.startsWith('rules-')), false, 'no rules probe ran');
  } finally { await p.w.down(); }
});

test('diagnose(): green on the shipped rules, RED on a database left open — and it leaves nothing behind', async () => {
  const good = await pair();
  try {
    const report = await good.tab.engine.diagnose();
    assert.deepEqual(report.map((r) => r.id), ['config', 'crypto', 'key', 'clock', 'roundtrip', 'rules-write', 'rules-read', 'rules-shape', 'rules-keys', 'rules-fx', 'rules-clock', 'stream', 'route']);
    assert.deepEqual(report.map((r) => r.level), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'skip'], 'the route is information, never a check');
    assert.equal(report.find((r) => r.id === 'rules-fx').detail, 'accepted', 'the shipped rules admit the switch, and the probe removed its own write');
    assert.equal(getAt(good.w.db.dump(), ['f', good.fam.fid, 'to', good.tab.id(), 'want', 'fx']), null, 'the switch probe left nothing behind');
    assert.equal(report.find((r) => r.id === 'route').detail, 'native');
    const parentReport = await good.phone.engine.diagnose();
    assert.equal(parentReport.find((r) => r.id === 'stream').level, 'ok', 'a parent device holds its inbox stream too — a call can ring it');
    assert.equal(JSON.stringify(good.w.db.dump()).includes('kp-probe'), false);
    assert.equal(getAt(good.w.db.dump(), ['f', good.fam.fid, 'pub', 'ack']), null, 'the round-trip probe was removed');
  } finally { await good.w.down(); }

  // a project left in "test mode": anyone can read and write everything
  const open = await pair({ fake: { enforceRules: false } });
  try {
    const before = JSON.stringify(open.w.db.dump());
    const report = await open.tab.engine.diagnose();
    const level = Object.fromEntries(report.map((r) => [r.id, r.level]));
    assert.equal(level['rules-write'], 'fail', 'a stranger could write anywhere');
    assert.equal(level['rules-read'], 'fail', 'a stranger could read the whole database');
    assert.equal(level['rules-shape'], 'warn');
    assert.equal(level['rules-keys'], 'warn', 'a stranger could name a node anything');
    assert.equal(level['rules-clock'], 'warn', 'a stranger could plant a clock');
    assert.equal(level.roundtrip, 'ok');
    const after = open.w.db.dump();
    assert.equal(JSON.stringify(after).includes('kp-probe'), false, 'the probes cleaned up after themselves');
    assert.equal(getAt(after, ['f', open.fam.fid, 'to', open.tab.id(), 'clk']), open.w.T, 'and the clock node holds the real time again');
    assert.deepEqual(Object.keys(getAt(after, ['f', open.fam.fid, 'pub', 'dev', open.tab.id()])).sort(), ['c', 'n']);
    assert.equal(Object.keys(after).join(), Object.keys(JSON.parse(before)).join());
  } finally { await open.w.down(); }

  // a write route that only works as an overridden POST is reported, not hidden
  const blocked = await pair();
  try {
    blocked.w.db.blockMethods = ['PUT', 'DELETE', 'PATCH'];
    const report = await blocked.tab.engine.diagnose();
    assert.equal(report.find((r) => r.id === 'roundtrip').level, 'ok');
    assert.equal(report.find((r) => r.id === 'route').detail, 'override');
    assert.equal((await sendAndWait(blocked.phone, blocked.tab, 'ping')).ack.ok, true, 'and the feature works over it');
  } finally { await blocked.w.down(); }
});

test('nothing public throws: no database address, no WebCrypto, a dead network, a broken app', async () => {
  // this build has no database address (the developer did not configure one)
  const w = world();
  const kv = new Map();
  const store = { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), set: async (k, v) => { kv.set(k, JSON.stringify(v)); } };
  const fam = await family();
  const none = createRemote({ net: createRtdb({ baseUrl: '' }), store, readFamilyKey: async () => fam.key });
  await none.init();
  assert.equal(none.state().phase, 'unconfigured');
  await none.setForeground(true);
  await none.watch();
  none.tick(); none.kick(); none.statusChanged(); none.unwatch();
  assert.deepEqual(await none.send('dxxxxxxxxxxxxxxxxxxx', 'ping'), { ok: false, error: 'unconfigured' });
  assert.deepEqual(await none.setWant('dxxxxxxxxxxxxxxxxxxx', 'lock', { on: true }), { ok: false, error: 'unconfigured' });
  assert.deepEqual(await none.forget('dxxxxxxxxxxxxxxxxxxx'), { ok: false });
  assert.deepEqual(await none.wipeFamily(), { ok: false });
  assert.equal(await none.refreshKey(), false);
  await none.setRole('parent'); await none.setName('x');
  assert.deepEqual(none.listDevices(), []);
  assert.deepEqual(await none.diagnose(), [{ id: 'config', level: 'fail', detail: '' }]);
  assert.equal(none.state().deviceId, null);
  for (const e of [createRemote(), createRemote({ net: null, store })]) {
    await e.init();
    assert.equal(e.state().phase, 'unconfigured');
  }

  // no WebCrypto: the feature is unavailable — there is no weaker mode to fall back to
  const noCrypto = createRemote({
    net: createRtdb({ baseUrl: BASE, fetchImpl: w.fetch }), store, readFamilyKey: async () => fam.key,
    cryptoApi: { ...rc, cryptoAvailable: () => false }
  });
  await noCrypto.init();
  assert.equal(noCrypto.state().phase, 'nocrypto');
  await noCrypto.setForeground(true);
  assert.deepEqual(await noCrypto.send('dxxxxxxxxxxxxxxxxxxx', 'ping'), { ok: false, error: 'nocrypto' });
  assert.equal(w.db.log.length, 0);
  assert.deepEqual((await noCrypto.diagnose()).map((r) => r.level), ['ok', 'fail']);

  // a dead network: every call still answers, and the device recovers when it returns
  try {
    w.db.offline = true;
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await tab.engine.init();
    await tab.engine.setForeground(true);
    await until(() => tab.engine.state().link === 'offline', 'it knows it is offline');
    assert.equal(tab.engine.state().live, false);
    assert.equal((await tab.engine.diagnose()).find((r) => r.id === 'clock').level, 'fail');
    w.db.offline = false;
    tab.engine.kick();
    await until(() => tab.engine.state().live && tab.engine.state().link === 'online', 'back');
    await until(() => getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', tab.id()]), 'it announced itself after all');
    await until(() => getAt(w.db.dump(), ['f', fam.fid, 'pub', 'stat', tab.id()]), 'with its "I am here"');
    // and without anybody calling kick(): the tick retries the announcement by itself
    const late = w.device({ key: fam.key, model: 'Late' });
    w.db.offline = true;
    await late.engine.init();
    await late.engine.setForeground(true);
    await until(() => late.engine.state().link === 'offline', 'offline at wake-up');
    w.db.offline = false;
    for (let i = 0; i < 12 && !getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', late.id()]); i++) { w.advance(TICK_MS); late.engine.tick(); await sleep(3); }
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', late.id()]), 'a tablet that woke before its Wi-Fi still registers');
    await until(() => late.engine.state().live, 'and listens');

    // a broken app: status and handlers that throw
    await up(phone, { role: 'parent', watch: true });
    const broken = w.device({ key: fam.key, model: 'Broken' });
    broken.engine = createRemote({
      net: broken.net, store: broken.store, readFamilyKey: async () => fam.key,
      deviceInfo: async () => { throw new Error('no info'); },
      appStatus: async () => { throw new Error('no status'); },
      runCommand: async () => { throw new Error('no handler'); },
      applyWant: async () => { throw new Error('no want'); },
      onChange: () => { throw new Error('listener'); },
      readDedup: async () => { throw new Error('no settings'); },
      env: { now: () => w.T, setTimeout: broken.timers.set, clearTimeout: broken.timers.clear, random: () => 0.5 }
    });
    await up(broken);
    await until(() => phone.engine.listDevices().some((x) => x.id === broken.id() && x.online), 'even so it shows up, online');
    assert.equal(phone.engine.listDevices().find((x) => x.id === broken.id()).rec.name, 'מכשיר', 'a nameless device still has a label');
    assert.equal((await sendAndWait(phone, broken, 'pause')).ack.code, 'error');
    await phone.engine.setWant(broken.id(), 'dim', { pct: 10 });
    await until(() => phone.engine.wantInfo(broken.id(), 'dim').settled, 'the want was answered');
    assert.equal(phone.engine.wantInfo(broken.id(), 'dim').ack.st, 'error');

    // forgetting a device removes every node of it (it re-registers when its app next opens)
    await broken.engine.setForeground(false);
    assert.deepEqual(await phone.engine.forget(broken.id()), { ok: true });
    await until(() => !phone.engine.listDevices().some((x) => x.id === broken.id()), 'gone from the list');
    assert.equal(JSON.stringify(w.db.dump()).includes(broken.id()), false);
    assert.deepEqual(await phone.engine.forget(phone.id()), { ok: false }, 'never itself');
  } finally { await w.down(); }
});

/* ---------------- 6. it survives the world it runs in ---------------- */
// Clocks that are SET, storage that fails to read, networks that half-work, and whoever
// knows the mailbox's address. Each of these began as a finding of the independent review
// (v1.2.0), reproduced against the engine before it was fixed.

test('a queued request never goes out over a NEWER one — the last thing the parent asked is what the tablet gets', async () => {
  // A phone whose network the test controls, and a tablet that is away for all of it.
  const scene = async () => {
    const w = world();
    const fam = await family();
    const net = wire(w);
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    const phone = w.device({ key: fam.key, model: 'Phone', fetchImpl: net.fetchImpl });
    await up(tab);
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id()), 'the phone sees the tablet');
    await tab.engine.setForeground(false);
    const node = async () => {
      const envelope = getAt(w.db.dump(), ['f', fam.fid, 'to', tab.id(), 'want', 'lock']);
      return envelope ? rc.open(fam.encKey, aadFor('want', tab.id(), 'lock'), envelope) : null;
    };
    const queueLock = async () => {
      const down = net.fail(() => true);
      const q = await phone.engine.setWant(tab.id(), 'lock', { on: true });
      assert.deepEqual({ ok: q.ok, queued: q.queued }, { ok: true, queued: true });
      down.on = false;
      return q;
    };
    return { w, fam, net, tab, phone, tid: tab.id(), node, queueLock };
  };
  const isWrite = (u, m) => m !== 'GET' && u.includes('/want/lock');
  const isRead = (u, m) => m === 'GET' && u.includes('/want/lock');

  // (a) the flush's write of the OLD request is still on the wire when the parent presses again
  {
    const { w, net, tab, phone, tid, node, queueLock } = await scene();
    try {
      const q = await queueLock();
      const held = net.hold(isWrite);
      w.advance(11 * 1000);
      phone.engine.tick(); // the flush starts; its write of the lock is held on the wire
      await until(() => held.hits === 1, 'the queued lock is on the wire');
      const p2 = phone.engine.setWant(tid, 'lock', { on: false }); // "release" — pressed NOW
      await sleep(10);
      const mid = phone.engine.wantInfo(tid, 'lock').sent;
      assert.deepEqual({ on: mid.x.on, state: mid.state }, { on: false, state: 'sending' }, 'the phone shows the NEW request at once');
      assert.equal(held.hits, 1, '…and does not put it on the wire beside the old one');
      held.release();
      const r2 = await p2;
      assert.deepEqual({ ok: r2.ok, queued: r2.queued }, { ok: true, queued: false });
      assert.ok(r2.at > q.at);
      assert.equal(w.puts('/want/lock'), 2, 'one after the other');
      assert.equal((await node()).at, r2.at, 'what is left at the node is the release');
      assert.equal(phone.engine.wantInfo(tid, 'lock').sent.state, 'sent');
      assert.equal(phone.engine.state().queued, 0);
      await tab.engine.setForeground(true);
      await until(() => tab.wants.length === 1, 'the tablet acts');
      assert.equal(tab.wants[0].plan.kind, 'clear', 'on the release: it is never left locked by a request the parent took back');
    } finally { await w.down(); }
  }

  // (b) the parent presses again BEFORE the flush has written: the old request is not sent at all
  {
    const { w, net, tab, phone, tid, node, queueLock } = await scene();
    try {
      await queueLock();
      const held = net.hold(isRead);
      phone.engine.tick(); // the flush is looking at the node before it writes
      await until(() => held.hits === 1, 'the flush is reading the node');
      const p2 = phone.engine.setWant(tid, 'lock', { on: false });
      await sleep(10);
      held.release();
      const r2 = await p2;
      assert.equal(r2.ok, true);
      await sleep(10);
      assert.equal(w.puts('/want/lock'), 1, 'ONE write — a lock must not flash up on the tablet before the release that follows it');
      assert.equal((await node()).at, r2.at);
      assert.equal(phone.engine.state().queued, 0, 'and the old request left the queue with it');
      await tab.engine.setForeground(true);
      await until(() => tab.wants.length === 1, 'the tablet acts');
      assert.equal(tab.wants[0].plan.kind, 'clear');
    } finally { await w.down(); }
  }

  // (c) ANOTHER phone asked for something newer while this one was offline: the flush
  //     looks before it writes, and a queued request never goes over a newer one
  {
    const { w, fam, tab, phone, tid, node, queueLock } = await scene();
    try {
      const other = w.device({ key: fam.key, model: 'Other phone' });
      await up(other, { role: 'parent' });
      const q = await queueLock();
      w.advance(5000);
      const theirs = await other.engine.setWant(tid, 'lock', { on: false });
      assert.ok(theirs.ok && theirs.at > q.at);
      phone.engine.tick();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'replaced', 'the queued lock gives way');
      assert.equal(L.wantText(phone.engine.wantInfo(tid, 'lock')).text, 'הוחלף בבקשה חדשה יותר');
      assert.equal(phone.engine.state().queued, 0);
      await until(() => phone.persisted().fam.outbox.length === 0, 'and on disk');
      assert.equal(w.puts('/want/lock'), 1, 'only the other phone\'s write ever happened');
      assert.equal((await node()).at, theirs.at);

      // …while an OLDER request at the node is no reason to hold back
      w.advance(1000);
      const q2 = await queueLock();
      assert.ok(q2.at > theirs.at);
      phone.engine.kick();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'sent', 'the queued lock goes out');
      assert.equal((await node()).at, q2.at);
      await tab.engine.setForeground(true);
      await until(() => tab.wants.length === 1, 'the tablet acts');
      assert.equal(tab.wants[0].plan.kind, 'set');
    } finally { await w.down(); }
  }

  // (d) the newer request is REFUSED: the older one waiting for the same node is not sent
  //     in its place — the parent has just asked for something else
  {
    const { w, net, tab, phone, tid, queueLock } = await scene();
    try {
      await queueLock();
      const refused = net.refuse(isWrite, 503);
      const r2 = await phone.engine.setWant(tid, 'lock', { on: false });
      assert.deepEqual(r2, { ok: false, error: 'http' });
      assert.equal(phone.engine.wantInfo(tid, 'lock').sent.state, 'failed');
      assert.equal(phone.engine.state().queued, 0);
      refused.on = false;
      w.advance(11 * 1000);
      phone.engine.tick();
      await sleep(20);
      assert.equal(w.puts('/want/lock'), 0, 'nothing is written behind the parent\'s back');
      await tab.engine.setForeground(true);
      await sendAndWait(phone, tab, 'ping');
      assert.equal(tab.wants.length, 0);
    } finally { await w.down(); }
  }

  // (e) two presses inside one millisecond are still two requests, in order
  {
    const { w, tab, phone } = await pair();
    try {
      const info = () => phone.engine.wantInfo(tab.id(), 'dim');
      const a = await phone.engine.setWant(tab.id(), 'dim', { pct: 40 });
      const b = await phone.engine.setWant(tab.id(), 'dim', { pct: 60 });
      assert.equal(b.at, a.at + 1, 'the clock did not move, the stamp did');
      await until(() => info().settled && info().ack.at === b.at, 'the tablet acted on the SECOND');
      assert.equal(tab.wants[tab.wants.length - 1].plan.pct, 60);
      assert.equal(L.wantText(info()).text, 'בוצע ✓✓');
    } finally { await w.down(); }
  }

  // (f) the write LANDED and only its answer was lost. What the flush then finds at the
  //     node is this very request: it is sent again as itself, not "replaced" by itself
  {
    const { w, net, tab, phone, tid, node } = await scene();
    try {
      const lost = net.lose(isWrite);
      const q = await phone.engine.setWant(tid, 'lock', { on: true });
      assert.deepEqual({ ok: q.ok, queued: q.queued }, { ok: true, queued: true }, 'as far as the phone can tell it never went out');
      assert.equal((await node()).at, q.at, '…but it did');
      lost.on = false;
      phone.engine.kick();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'sent', 'sent again, as itself');
      assert.equal(phone.engine.state().queued, 0);
      assert.equal((await node()).at, q.at, 'with its original stamp');
      await tab.engine.setForeground(true);
      await until(() => tab.wants.length === 1, 'the tablet acts');
      await sendAndWait(phone, tab, 'ping');
      assert.equal(tab.wants.length, 1, 'ONCE: the same stamp twice is one request');
    } finally { await w.down(); }
  }

  // (g) a request is stamped after EVERYTHING known for its node. Also what the TABLET says
  //     it last acted on (another parent's phone, its clock a little ahead of ours)…
  {
    const { w, fam, tab, phone } = await pair();
    try {
      const tid = tab.id();
      const ahead = makeWant('lock', { on: true }, { at: w.T + 30 * 1000, from: L.newDeviceId() });
      await w.stranger().put(fam.P.want(tid, 'lock'), await rc.seal(fam.encKey, aadFor('want', tid, 'lock'), ahead));
      await until(() => tab.wants.length === 1, 'thirty seconds ahead is inside the tolerance: applied');
      await until(() => { const i = phone.engine.wantInfo(tid, 'lock'); return !!i.ack && i.ack.at === ahead.at; }, 'and reported');
      const r = await phone.engine.setWant(tid, 'lock', { on: false });
      assert.equal(r.at, ahead.at + 1, 'newer than the request the tablet acted on — or the tablet would never act on this one');
      await until(() => tab.wants.length === 2, 'the tablet acts');
      assert.equal(tab.wants[1].plan.kind, 'clear');
    } finally { await w.down(); }
  }
  //     …and what still waits in its own queue from BEFORE the app was restarted
  {
    const { w, fam, net, tab, phone, tid } = await scene();
    try {
      await tab.engine.setForeground(true);
      await until(() => tab.engine.state().live, 'the tablet is listening');
      const lost = net.lose(isWrite);
      const q = await phone.engine.setWant(tid, 'lock', { on: true }); // it lands; the phone never hears so
      assert.equal(q.queued, true);
      await until(() => tab.wants.length === 1, 'the tablet locks');
      lost.on = false;
      await phone.engine.setForeground(false);
      // The app is restarted with no network — and, as far as its clock can tell, in the
      // same millisecond. The parent's tab is not open: nothing the tablet reports is known.
      const down = net.fail(() => true);
      const again = w.device({ key: fam.key, model: 'Phone', kv: phone.kv, fetchImpl: net.fetchImpl });
      await again.engine.setForeground(true);
      assert.equal(again.engine.state().role, 'parent');
      assert.equal(again.engine.state().queued, 1, 'the queue came back with it');
      const r = await again.engine.setWant(tid, 'lock', { on: false });
      assert.deepEqual(r, { ok: true, queued: true, at: q.at + 1 }, 'stamped after the request it replaces in the queue');
      down.on = false;
      again.engine.kick();
      await until(() => tab.wants.length === 2, 'the tablet acts on the release');
      assert.equal(tab.wants[1].plan.kind, 'clear');
      await until(() => again.engine.state().queued === 0, 'and the queue is empty');
    } finally { await w.down(); }
  }

  // (h) the family is LEFT while a request waits its turn (the feature was switched off on
  //     another device and the setting arrived with a pull): it answers, and is not written
  {
    const { w, net, phone, tid } = await scene();
    try {
      const held = net.hold(isWrite);
      const p1 = phone.engine.setWant(tid, 'lock', { on: true });
      await until(() => held.hits === 1, 'the first request is on the wire');
      const p2 = phone.engine.setWant(tid, 'lock', { on: false }); // waits its turn behind it
      await sleep(5);
      phone.key = '';
      assert.equal(await phone.engine.refreshKey(), true);
      assert.equal(phone.engine.state().phase, 'off');
      held.release();
      assert.deepEqual(await p2, { ok: false, error: 'gone' }, 'nothing public throws — and nothing pretends');
      assert.equal((await p1).ok, true, 'the one already on the wire landed');
      await sleep(10);
      assert.equal(w.puts('/want/lock'), 1, 'the second was never written to a mailbox this device has left');
    } finally { await w.down(); }
  }

  // (i) the flush of the OLDER, queued request comes to take its turn while the newer one
  //     is on the wire — and the newer one is then REFUSED. The older one is still not sent
  //     in its place, and the line the parent reads stays the newer request's own.
  {
    const { w, net, phone, tid, queueLock } = await scene();
    try {
      await queueLock();
      const held = net.hold(isWrite);
      const refused = net.refuse(isWrite, 503);
      const p2 = phone.engine.setWant(tid, 'lock', { on: false });
      await until(() => held.hits === 1, 'the release is on the wire');
      phone.engine.kick(); // the flush of the queued lock takes its turn behind it
      await sleep(10);
      held.release();
      assert.deepEqual(await p2, { ok: false, error: 'http' });
      refused.on = false; // from here on a write WOULD get through
      await sleep(30);
      assert.equal(w.puts('/want/lock'), 0, 'the older request is not written behind the parent\'s back');
      const shown = phone.engine.wantInfo(tid, 'lock').sent;
      assert.deepEqual({ on: shown.x.on, state: shown.state }, { on: false, state: 'failed' }, 'and the phone still says what became of the NEWER one');
      assert.equal(phone.engine.state().queued, 0);
    } finally { await w.down(); }
  }

  // (j) …and when the newer one LANDS, the flush finds it at the node and gives way —
  //     without relabelling the request that did go out
  {
    const { w, net, phone, tid, node, queueLock } = await scene();
    try {
      await queueLock();
      const held = net.hold(isWrite);
      const p2 = phone.engine.setWant(tid, 'lock', { on: false });
      await until(() => held.hits === 1, 'the release is on the wire');
      phone.engine.kick();
      await sleep(10);
      held.release();
      const r2 = await p2;
      assert.deepEqual({ ok: r2.ok, queued: r2.queued }, { ok: true, queued: false });
      await sleep(30);
      assert.equal(w.puts('/want/lock'), 1, 'only the release was ever written');
      assert.equal((await node()).at, r2.at);
      assert.equal(phone.engine.wantInfo(tid, 'lock').sent.state, 'sent', 'the release was SENT — it is not "replaced" by itself');
      assert.equal(phone.engine.state().queued, 0);
    } finally { await w.down(); }
  }

  // (k) the queue is asked for again while its flush is still on the wire (a kick, then the
  //     tick): the request waiting there is looked for ONCE and written ONCE
  {
    const { w, net, phone, tid, node, queueLock } = await scene();
    try {
      const q = await queueLock();
      const held = net.hold(isRead);
      phone.engine.kick();
      await until(() => held.hits === 1, 'the flush is reading the node');
      phone.engine.kick();
      w.advance(11 * 1000);
      phone.engine.tick();
      await sleep(10);
      held.release();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'sent', 'it went out');
      await sleep(30);
      assert.equal(held.hits, 1, 'ONE look');
      assert.equal(w.puts('/want/lock'), 1, 'and ONE write');
      assert.equal((await node()).at, q.at);
      assert.equal(phone.engine.state().queued, 0);
    } finally { await w.down(); }
  }

  // (l) the flushed request is REFUSED (the rules deny it; the value is too big). That is
  //     an answer: it is reported and dropped — not retried every ten seconds for ever
  {
    const { w, net, phone, tid, queueLock } = await scene();
    try {
      await queueLock();
      const refused = net.refuse(isWrite, 503);
      phone.engine.kick();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'failed', 'the parent is told');
      assert.equal(L.wantText(phone.engine.wantInfo(tid, 'lock')).text, 'לא נשלח');
      assert.equal(phone.engine.state().queued, 0);
      await until(() => phone.persisted().fam.outbox.length === 0, 'and it is off the disk');
      const tries = refused.hits;
      assert.equal(tries, 1);
      for (let i = 0; i < 3; i++) { w.advance(11 * 1000); phone.engine.tick(); await sleep(10); }
      assert.equal(refused.hits, tries, 'not tried again');
    } finally { await w.down(); }
  }

  // (m) the LOOK fails at the network while a write would have got through: nothing is
  //     written unseen — the request goes on waiting
  {
    const { w, net, phone, tid, node, queueLock } = await scene();
    try {
      const q = await queueLock();
      const blind = net.fail(isRead);
      phone.engine.kick();
      await until(() => blind.hits >= 1, 'the flush tried to look');
      await sleep(30);
      assert.equal(w.puts('/want/lock'), 0, 'a queued request is never written over a node nobody could read');
      assert.equal(phone.engine.state().queued, 1);
      assert.equal(phone.engine.wantInfo(tid, 'lock').sent.state, 'queued');
      blind.on = false;
      w.advance(11 * 1000);
      phone.engine.tick();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'sent', 'it goes out once it can look');
      assert.equal((await node()).at, q.at);
    } finally { await w.down(); }
  }

  // (n) the look works and the WRITE fails at the network: still queued, not "failed"
  {
    const { w, net, phone, tid, node, queueLock } = await scene();
    try {
      const q = await queueLock();
      const noWrite = net.fail(isWrite);
      phone.engine.kick();
      await until(() => noWrite.hits >= 2, 'the write was tried, on both routes');
      await sleep(30);
      assert.equal(phone.engine.state().queued, 1, 'it keeps its place in the queue');
      assert.equal(phone.engine.wantInfo(tid, 'lock').sent.state, 'queued');
      assert.equal(phone.persisted().fam.outbox.length, 1);
      noWrite.on = false;
      w.advance(11 * 1000);
      phone.engine.tick();
      await until(() => phone.engine.wantInfo(tid, 'lock').sent.state === 'sent', 'and goes out when the network is back');
      assert.equal((await node()).at, q.at, 'with the stamp it was given when the parent pressed');
    } finally { await w.down(); }
  }

  // (o) the network is still down when the queue is tried: the FIRST request finds that
  //     out, and the others are not sent to find it out again — and the queue is tried once
  //     in ten seconds, not on every tick
  {
    const { w, net, phone, tid } = await scene();
    try {
      const looks = net.count((u, m) => m === 'GET' && u.includes('/want/'));
      net.fail(() => true);
      const a = await phone.engine.setWant(tid, 'lock', { on: true });
      const b = await phone.engine.setWant(tid, 'dim', { pct: 40 });
      assert.deepEqual([a.queued, b.queued, phone.engine.state().queued], [true, true, 2]);
      assert.equal(looks.hits, 0);
      w.advance(11 * 1000);
      phone.engine.tick();
      await sleep(30);
      assert.equal(looks.hits, 1, 'one look said the network is down');
      for (let i = 0; i < 4; i++) { w.advance(TICK_MS); phone.engine.tick(); await sleep(10); }
      assert.equal(looks.hits, 1, 'eight seconds on: not tried again yet');
      w.advance(TICK_MS);
      phone.engine.tick();
      await sleep(30);
      assert.equal(looks.hits, 2, 'ten seconds after the last try: once more');
      assert.equal(phone.engine.state().queued, 2, 'and both are still waiting');
    } finally { await w.down(); }
  }
});

test('the wall clock is SET under a running session: back is corrected at once, forward waits for a measurement — and nothing is judged in between', async () => {
  // (a) wound BACK an hour (a child in the settings) — on the tablet, then on the phone
  {
    const { w, tab, phone } = await pair();
    try {
      const online = () => phone.engine.listDevices().find((x) => x.id === tab.id()).online;
      tab.skew = -60 * MIN;
      assert.equal((await sendAndWait(phone, tab, 'pause')).ack.ok, true, 'the very next command runs');
      assert.equal(tab.engine.state().offset, 60 * MIN, 'the offset moved by exactly the jump');
      assert.equal(tab.engine.serverNow(), w.T);
      assert.equal(tab.engine.state().clock, true, '…and the clock was measured again');
      assert.equal(tab.persisted().offset, 60 * MIN);
      // every interval is measured on the clock nobody can set: the tablet goes on beating
      for (let i = 0; i < 45; i++) { w.advance(TICK_MS); w.tickAll(); await sleep(2); }
      assert.equal(online(), true, 'ninety seconds on, still online');
      // the same on the phone: its "I am watching" lease goes on being renewed
      phone.skew = -60 * MIN;
      for (let i = 0; i < 60; i++) { w.advance(TICK_MS); w.tickAll(); await sleep(2); }
      assert.equal(phone.engine.serverNow(), w.T);
      assert.equal(tab.engine.state().leased, true, 'two minutes on, the tablet is still being watched');
      assert.equal(online(), true);
      assert.equal((await sendAndWait(phone, tab, 'resume')).ack.ok, true);
    } finally { await w.down(); }
  }

  // (b) wound back AND the measurement that follows fails: nothing is judged, nothing is
  //     consumed — and the command runs the moment the clock is known
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      const isClock = (u) => u.includes('/clk.json');
      const receipts = acksBy(w, tab);
      const noClock = net.fail(isClock);
      tab.skew = -60 * MIN;
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => noClock.hits >= 2, 'the tablet asked for the clock and got no answer');
      await sleep(30);
      assert.equal(tab.engine.state().clock, false);
      // the READING is right at once, with no measurement: the server's time did not move,
      // so the offset moved by exactly the jump — once, however often the clock is read
      assert.equal(tab.engine.serverNow(), w.T);
      assert.equal(tab.engine.state().offset, 60 * MIN);
      for (let i = 0; i < 3; i++) tab.engine.serverNow();
      assert.equal(tab.engine.state().offset, 60 * MIN, 'corrected ONCE');
      await until(() => tab.persisted().offset === 60 * MIN, 'and the corrected offset is on disk: the next start does not begin an hour off');
      assert.equal(tab.ran.length, 0, 'not run on a clock that just moved');
      assert.equal(tab.engine.audit().some((a) => a.t === 'pause'), false, 'not judged at all');
      assert.equal(Object.keys(tab.persisted().fam.seen).includes(r.cmdId), false,
        'and NOT remembered as seen — that was the bug: refused as "ahead of the clock" and never looked at again');
      assert.ok(inboxCmds(w, fam, tab), 'it waits in the inbox');
      assert.equal(acksBy(w, tab), receipts, 'unanswered');
      // the network answers again (the page's "online" event → kick)
      noClock.on = false;
      tab.engine.kick();
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'answered once the clock is known');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true, 'and it RAN: nothing had been thrown away');
      assert.equal(tab.ran.length, 1);
      assert.equal(tab.engine.state().clock, true);
      assert.equal(tab.engine.state().offset, 60 * MIN);

      // (c) set FORWARD (here: put right again). Indistinguishable from a device that slept,
      //     where the offset is still right — so it is not touched, and nothing is judged
      //     until a new measurement lands. A command sent meanwhile is NOT "an hour old".
      const held = net.hold(isClock);
      tab.skew = 0;
      const f = await phone.engine.send(tab.id(), 'resume');
      await until(() => held.hits === 1, 'the tablet is measuring');
      await sleep(30);
      assert.equal(tab.engine.state().clock, false);
      assert.equal(tab.engine.state().offset, 60 * MIN, 'the offset is NOT touched: a device that slept reads exactly like this, and there it is still right');
      assert.equal(L.linkText(tab.engine.state()).text, 'ממתין לשעון השרת…');
      assert.equal(tab.ran.length, 1, 'not run yet');
      assert.equal(tab.engine.audit().some((a) => a.t === 'resume'), false, '…and not refused as expired either');
      held.release();
      await until(() => sentOf(phone, f.cmdId).state === 'done', 'judged on the measured clock');
      assert.equal(sentOf(phone, f.cmdId).ack.ok, true);
      assert.equal(tab.engine.state().offset, 0);
      assert.equal(L.linkText(tab.engine.state()).text, 'מחובר ✓');
    } finally { await w.down(); }
  }

  // (d) a press made while the PHONE is still measuring waits for the measurement — the
  //     stamp it gets decides whether the tablet runs it
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet' });
      const phone = w.device({ key: fam.key, model: 'Phone', fetchImpl: net.fetchImpl });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      await phone.engine.setForeground(false);
      // moved FORWARD while the app was in the background. Nothing can tell that from a
      // device that slept, so the stored offset stands — and is now a lie
      phone.skew = 5 * MIN;
      const held = net.hold((u) => u.includes('/clk.json'));
      await phone.engine.setForeground(true);
      await until(() => held.hits === 1, 'the phone is measuring');
      const before = w.puts('/cmd/');
      const wantsBefore = w.puts('/want/');
      const pending = phone.engine.send(tab.id(), 'pause');
      const pendingWant = phone.engine.setWant(tab.id(), 'dim', { pct: 40 });
      await sleep(30);
      assert.equal(w.puts('/cmd/'), before, 'not sent on the stale clock');
      assert.equal(w.puts('/want/'), wantsBefore, '…and neither is a standing request');
      held.release();
      const r = await pending;
      assert.equal(r.ok, true);
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'answered');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true, 'stamped on the measured clock, it is fresh — on the stale one it came from five minutes ahead');
      assert.equal(tab.ran.length, 1);
      const rw = await pendingWant;
      assert.equal(rw.ok, true);
      assert.ok(Math.abs(rw.at - w.T) <= 1000, 'the standing request is stamped NOW too — not five minutes from now');
      await until(() => tab.wants.length === 1, 'so the tablet applies it now, instead of waiting for its clock to get there');
    } finally { await w.down(); }
  }

  // (d2) …and set BACK while the app was in the background: corrected at the first reading
  //      after it returns, before any measurement lands — exactly like a clock set back
  //      under a running session. (What the wall clock is held against outlives a session.)
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const phone = w.device({ key: fam.key, model: 'Phone', fetchImpl: net.fetchImpl });
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.state().clock, 'measured once');
      await phone.engine.setForeground(false);
      phone.skew = -5 * MIN;
      const held = net.hold((u) => u.includes('/clk.json'));
      await phone.engine.setForeground(true);
      await until(() => held.hits === 1, 'the phone is measuring');
      assert.equal(phone.engine.serverNow(), w.T, 'right before the measurement lands');
      assert.equal(phone.engine.state().clock, false, '…which is still what decides whether anything is judged');
      assert.equal(phone.engine.state().offset, 5 * MIN);
      held.release();
      await until(() => phone.engine.state().clock, 'measured');
      assert.equal(phone.engine.serverNow(), w.T);
    } finally { await w.down(); }
  }

  // (e) set FORWARD while a receipt is still OWED, and the measurement that follows fails.
  //     On the clock as it now reads, the command is "an hour old" — its receipt would be
  //     let go and the command deleted: a "done" the phone never hears. Nothing is judged
  //     on an unmeasured clock, so nothing is forgotten either.
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      const noAck = net.fail((u, m) => m !== 'GET' && u.includes('/pub/ack/'));
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => noAck.hits >= 2, 'the receipt could not be written');
      await sleep(20);
      assert.equal(tab.ran.length, 1, 'it ran');
      assert.equal(tab.persisted().fam.res[r.cmdId], 'ok', 'and its receipt is owed');
      const noClock = net.fail((u) => u.includes('/clk.json'));
      tab.skew = 60 * MIN;
      noAck.on = false; // the receipt COULD be written now…
      w.advance(11 * 1000); // …and it is time to try again
      tab.engine.tick();
      await until(() => noClock.hits >= 1, 'the tablet asked for the clock and got no answer');
      await sleep(30);
      assert.equal(tab.engine.state().clock, false);
      assert.equal(tab.persisted().fam.res[r.cmdId], 'ok', 'STILL owed — nothing was judged "an hour old"');
      assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'to', tab.id(), 'cmd', r.cmdId]), '…and its command is still in the inbox');
      assert.equal(acksBy(w, tab), 0, 'nothing was answered on the unmeasured clock either');
      noClock.on = false;
      tab.engine.kick();
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'paid once the clock is known');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true, '"done" — which is what happened');
      assert.equal(tab.ran.length, 1, 'not run again');
      assert.equal(tab.engine.state().offset, -60 * MIN, 'and the clock is the measured one');
    } finally { await w.down(); }
  }

  // (f) set FORWARD in the MIDDLE of a pass — while an envelope is being opened. What the
  //     pass has just read is not judged on the clock as it now reads: the pass ends, and
  //     the measurement that follows runs it again from the top.
  {
    const w = world();
    try {
      const fam = await family();
      let bump = 0;
      let tab = null;
      // the tablet's own decryption — with the wall clock SET under it, on demand
      const api = { ...rc, open: async (...a) => { const v = await rc.open(...a); if (bump) { tab.skew += bump; bump = 0; } return v; } };
      tab = w.device({ key: fam.key, model: 'Tablet', cryptoApi: api });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      await until(() => tab.engine.state().leased, 'the tablet sees the lease');
      await sleep(15);

      // a COMMAND: on the clock as it now reads it is "an hour old"
      bump = 60 * MIN;
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'answered');
      assert.equal(bump, 0, 'the clock did move under the pass');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true, 'it RAN — judged on the measured clock, not refused as expired');
      assert.equal(tab.ran.length, 1);
      assert.equal(tab.engine.state().offset, -60 * MIN);

      // a STANDING REQUEST with an end: on the moved clock a ten-minute rest "ended fifty
      // minutes ago" — and would be consumed as expired, never applied
      bump = 60 * MIN;
      await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 10 * MIN });
      await until(() => tab.wants.length === 1, 'applied once the clock is known');
      assert.equal(bump, 0);
      assert.equal(tab.wants[0].plan.kind, 'set', 'a rest that is still to come — not one that is over');
      assert.equal(tab.wants[0].plan.remainingMs, 10 * MIN);
      await until(() => L.wantText(phone.engine.wantInfo(tab.id(), 'lock')).text === 'בוצע ✓✓', 'and the phone is told');

      // a PARENT'S SCREEN arriving: it is answered as soon as the clock is known — the
      // lease is not read on the moved clock, found "long expired" and left for a later tick
      w.advance(2 * MIN); // (nobody ticked: the lease the tablet knew has lapsed)
      phone.engine.unwatch();
      const told = w.puts(`/pub/stat/${tab.id()}`);
      bump = 60 * MIN;
      await phone.engine.watch();
      await until(() => w.puts(`/pub/stat/${tab.id()}`) > told, 'the watcher is answered at once');
      assert.equal(bump, 0);
      assert.equal(tab.engine.state().leased, true);
    } finally { await w.down(); }
  }

  // (g) …while the APP is being asked for its status: the answer is not stamped on the clock
  //     as it now reads. A status "from an hour ahead" would sit on the parent's phone as
  //     the newest word from this tablet.
  {
    const { w, tab, phone } = await pair();
    try {
      const stat = () => phone.engine.listDevices().find((x) => x.id === tab.id()).stat;
      let open;
      tab.statusGate = new Promise((res) => { open = res; });
      tab.status = { view: 'watch', profile: { id: 'p1', name: 'נועם' } };
      w.advance(3000); // past the status throttle
      const asked = tab.statusAsked;
      tab.engine.statusChanged();
      await until(() => tab.statusAsked > asked, 'the app is being asked');
      tab.skew = 60 * MIN;
      tab.statusGate = null;
      open();
      await until(() => tab.engine.state().clock && tab.engine.state().offset === -60 * MIN, 'the clock is measured again');
      w.advance(TICK_MS); w.tickAll();
      await until(() => stat().view === 'watch', 'the new status arrives');
      assert.ok(stat().at <= w.T, 'stamped on the measured clock — not an hour ahead of it');
    } finally { await w.down(); }
  }

  // (h) …and while a command's HANDLER runs: the command ran, and its receipt says when —
  //     on the measured clock
  {
    const { w, tab, phone } = await pair();
    try {
      tab.respond = () => { tab.skew = 60 * MIN; return { ok: true }; };
      const s = await sendAndWait(phone, tab, 'pause');
      assert.equal(s.ack.ok, true);
      assert.ok(Math.abs(s.ack.at - w.T) <= 1000, 'the receipt is stamped on the measured clock');
      assert.equal(tab.ran.length, 1);
      assert.equal(tab.engine.state().offset, -60 * MIN);
    } finally { await w.down(); }
  }

  // (i) the wall clock is set WHILE the measurement is on the wire. That measurement
  //     straddles two clocks and describes neither: it is thrown away, not believed
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      await up(tab);
      await until(() => tab.engine.state().clock, 'measured once');
      await tab.engine.setForeground(false);
      const held = net.hold((u) => u.includes('/clk.json'));
      await tab.engine.setForeground(true);
      await until(() => held.hits === 1, 'the tablet is measuring');
      tab.skew = 5000; // five seconds forward, under the probe
      held.release();
      await sleep(30);
      w.advance(TICK_MS);
      tab.engine.tick();
      await until(() => tab.engine.state().clock, 'measured — again');
      assert.equal(held.hits, 2, 'the answer that straddled the jump was not used');
      assert.equal(tab.engine.state().offset, -5000, 'half of the jump would have been "measured" into the offset');
      assert.equal(tab.engine.serverNow(), w.T);
    } finally { await w.down(); }
  }
});

test('a device with NO measured clock neither judges, nor answers, nor announces itself', async () => {
  const w = world();
  try {
    const fam = await family();
    const net = wire(w);
    const isClock = (u) => u.includes('/clk.json');
    const noClock = net.fail(isClock);
    const stream = net.hold((u, m, init) => !!(init.headers && init.headers.Accept === 'text/event-stream'));
    const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
    await tab.engine.init();
    await tab.engine.setForeground(true);
    await until(() => noClock.hits >= 2, 'the first measurement failed');
    stream.release(); // …and then the network turns out to be there after all
    await until(() => tab.engine.state().live, 'the stream is open');
    await sleep(30);
    assert.equal(tab.engine.state().clock, false);
    assert.equal(tab.engine.state().link, 'online');
    assert.equal(w.db.log.filter((e) => e.method !== 'GET').length, 0,
      'no card, no status, no receipt: every stamp in them would be a guess');
    assert.deepEqual(L.linkText(tab.engine.state()), { text: 'ממתין לשעון השרת…', kind: 'warn' });

    // the clock is asked for again after three seconds, then 6, 12, 24 — one lost request
    // must not be half a minute of deafness
    const tries = noClock.hits;
    w.advance(2000); tab.engine.tick(); await sleep(10);
    assert.equal(noClock.hits, tries, 'not on every tick');
    w.advance(1000); tab.engine.tick(); await sleep(10);
    assert.ok(noClock.hits > tries, 'but three seconds after the last try');
    assert.equal(w.db.log.filter((e) => e.method !== 'GET').length, 0, 'still silent');

    // the measurement that succeeds is what says hello
    noClock.on = false;
    w.advance(6000); tab.engine.tick();
    await until(() => w.puts('/pub/dev/') === 1 && w.puts('/pub/stat/') === 1, 'card + "I am here"');
    assert.equal(tab.engine.state().clock, true);
    assert.equal(L.linkText(tab.engine.state()).text, 'מחובר ✓');
  } finally { await w.down(); }

  // with NO network at all the tries thin out to one every half minute: a dead network is
  // not hammered every three seconds for as long as the app stays open
  const w2 = world();
  try {
    const fam = await family();
    const net = wire(w2);
    const asked = net.count((u) => u.includes('/clk.json'));
    const tab = w2.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
    w2.db.offline = true;
    await tab.engine.init();
    await tab.engine.setForeground(true);
    await until(() => asked.hits >= 2 && tab.engine.state().link === 'offline', 'offline');
    for (let i = 0; i < 90; i++) { w2.advance(TICK_MS); tab.engine.tick(); await sleep(2); }
    const at = [...new Set(asked.times)].map((t) => (t - T0) / 1000);
    assert.deepEqual(at, [0, 6, 18, 42, 72, 102, 132, 162], 'three minutes offline: 3 s doubled each time (6, 12, 24), then every 30 s');
    // …and it leaves without a goodbye: the app is not even ASKED for a status that could
    // not be stamped
    await tab.engine.setForeground(false);
    assert.equal(tab.statusAsked, 0);
  } finally { await w2.down(); }
});

test('storage that cannot be READ is not an empty store: the device keeps its identity, and its place in the family', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const id = tab.id();
    await sendAndWait(phone, tab, 'ping');
    await tab.engine.setForeground(false);
    await sleep(20);
    const saved = tab.kv.get('remote:state');

    // the app starts again and the first read of its storage FAILS (the native bridge was
    // not ready; the key-value store threw). That is not "nothing is stored".
    // (A restart takes time. It matters: a device's own stamps only move forward, so a new
    // process whose clock had not moved since the old one's goodbye would not be news.)
    w.advance(1000);
    const again = w.device({ key: fam.key, model: 'Tablet', kv: tab.kv });
    let broken = true;
    let sets = 0;
    const get = again.store.get;
    const set = again.store.set;
    again.store.get = async (k) => { if (broken) throw new Error('bridge not ready'); return get(k); };
    again.store.set = async (k, v) => { sets++; return set(k, v); };
    const requests = w.db.log.length;
    await again.engine.init();
    assert.equal(again.engine.state().phase, 'idle', 'not started');
    assert.equal(again.engine.state().deviceId, null, 'and above all: no NEW identity was minted');
    await again.engine.setForeground(true);
    await sleep(20);
    assert.equal(sets, 0, 'nothing was written over what could not be read');
    assert.equal(tab.kv.get('remote:state'), saved);
    assert.equal(w.db.log.length, requests, 'and nothing was said to the database');
    assert.equal(L.linkText(again.engine.state()).text, 'מתחיל…');
    // nothing public throws, or pretends, meanwhile
    assert.deepEqual(await again.engine.send(id, 'ping'), { ok: false, error: 'idle' });
    assert.deepEqual(await again.engine.setWant(id, 'lock', { on: true }), { ok: false, error: 'idle' });
    assert.deepEqual(again.engine.listDevices(), []);
    assert.equal((await again.engine.diagnose()).some((row) => row.level === 'ok' && row.id === 'key'), false);
    again.engine.tick();
    again.engine.kick();
    again.engine.statusChanged();

    // coming forward armed a retry: the store answers now, and the SAME device is back
    assert.equal(again.timers.fire(10 * 1000), true, 'a retry was armed');
    await sleep(10);
    assert.equal(again.engine.state().phase, 'idle', 'still broken: still nothing');
    broken = false;
    assert.equal(again.timers.fire(10 * 1000), true, 'and armed again');
    await until(() => again.engine.state().live, 'up');
    assert.equal(again.id(), id, 'the SAME device — not a second "Tablet" on the parent\'s phone');
    assert.ok(again.changes.includes('state'), 'the screen is told');
    await until(() => phone.engine.listDevices().some((x) => x.id === id && x.online), 'online again');
    assert.equal(phone.engine.listDevices().filter((x) => !x.self).length, 1, 'ONE tablet, not two');
    assert.equal((await sendAndWait(phone, again, 'pause')).ack.ok, true);
    assert.equal(again.timers.fire(10 * 1000), false, 'no retry is left behind once it worked');
    await again.engine.setForeground(false);

    // the retries are bounded: a store that never answers is asked a handful of times,
    // then left until the app next comes forward
    const dead = w.device({ key: fam.key, model: 'Tablet', kv: tab.kv });
    let reads = 0;
    let writes = 0;
    dead.store.get = async () => { reads++; throw new Error('gone'); };
    dead.store.set = async () => { writes++; };
    await dead.engine.setForeground(true);
    const first = reads;
    let fired = 0;
    while (dead.timers.fire(10 * 1000)) { fired++; await sleep(5); assert.ok(fired < 50, 'the retries end'); }
    assert.equal(fired, 6);
    assert.equal(reads - first, 6, 'one read each');
    assert.equal(dead.engine.state().phase, 'idle');
    assert.equal(writes, 0, 'and it never wrote');
    await dead.engine.setForeground(false);
    await dead.engine.setForeground(true);
    assert.equal(dead.timers.fire(10 * 1000), true, 'coming forward again starts them again');
    // …and they belong to the app in FRONT: one that comes due in the background reads
    // nothing, and arms nothing
    await sleep(10); // (the retry that just fired has armed the next)
    await dead.engine.setForeground(false);
    const inBack = reads;
    assert.equal(dead.timers.fire(10 * 1000), true, 'the retry armed in front comes due');
    await sleep(10);
    assert.equal(reads, inBack, 'and does not touch the store');
    assert.equal(dead.timers.fire(10 * 1000), false, 'nor arm another');

    // the FAMILY KEY that cannot be read at start-up is the same rule: not "there is no key"
    const keyless = w.device({ key: fam.key, model: 'Tablet', kv: tab.kv });
    keyless.keyFail = true;
    await keyless.engine.init();
    assert.equal(keyless.engine.state().phase, 'idle', 'not "off"');
    assert.equal(keyless.engine.state().deviceId, null);
    keyless.keyFail = false;
    await keyless.engine.init();
    assert.equal(keyless.engine.state().phase, 'ready');
    assert.equal(keyless.id(), id);
  } finally { await w.down(); }
});

test('a family key that cannot be READ is not "no key": a running session is left exactly as it is', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const deletes = () => w.db.log.filter((e) => e.method === 'DELETE').length;
    const before = deletes();
    tab.keyFail = true; // the settings store threw — it did not answer "empty"
    assert.equal(await tab.engine.refreshKey(), false, 'nothing changed');
    await sleep(20);
    assert.equal(tab.engine.state().phase, 'ready', 'not switched off');
    assert.equal(tab.engine.state().live, true, 'still connected');
    assert.equal(deletes(), before, 'and it did NOT wipe its traces out of the mailbox, as a device leaving the family does');
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', tab.id()]), 'its card is where it was');
    assert.equal((await sendAndWait(phone, tab, 'pause')).ack.ok, true, 'and it still obeys');
    tab.keyFail = false;
    assert.equal(await tab.engine.refreshKey(), false, 'the key that is read again is the same key');

    // the "same press" windows that cannot be read stay what the parent set
    phone.dedup = JSON.stringify({ next: 60 });
    await phone.engine.refreshKey();
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'ok');
    phone.dedupFail = true;
    await phone.engine.refreshKey();
    w.advance(30 * 1000);
    assert.equal((await sendAndWait(phone, tab, 'next')).ack.code, 'dup', 'still a minute — not silently back to the two-second default');
    assert.equal(phone.engine.state().phase, 'ready');
  } finally { await w.down(); }
});

test('a command that RAN is always answered: its receipt is owed until it is in the mailbox', async () => {
  // (a) the app goes to the background while the handler is still running
  {
    const { w, fam, tab, phone } = await pair();
    try {
      let finish;
      tab.respond = () => new Promise((res) => { finish = res; });
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => tab.ran.length === 1, 'running');
      await tab.engine.setForeground(false); // HOME was pressed under it
      finish({ ok: true });
      await sleep(30);
      assert.equal(sentOf(phone, r.cmdId).state, 'sent', 'no session, no receipt — yet');
      assert.equal(tab.persisted().fam.res[r.cmdId], 'ok', 'but the answer is on disk');
      assert.ok(inboxCmds(w, fam, tab), 'and the command stays in the inbox until it is answered');
      tab.respond = () => ({ ok: true });
      await tab.engine.setForeground(true);
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'the next session pays');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true, '"done" — which is what happened');
      assert.equal(tab.ran.length, 1, 'answered, NOT run again');
      await until(() => !inboxCmds(w, fam, tab), 'only then is the command removed');
      const order = w.db.log.map((e) => `${e.method} ${e.path}`);
      const paidAt = order.findIndex((x) => x.startsWith('PUT ') && x.includes(`/pub/ack/${tab.id()}/${r.cmdId}`));
      const removedAt = order.findIndex((x) => x.startsWith('DELETE ') && x.includes(`/cmd/${r.cmdId}`));
      assert.ok(paidAt >= 0 && removedAt > paidAt, 'the receipt FIRST: a command is never removed while its answer is still owed');
      assert.deepEqual(tab.persisted().fam.res, {}, 'nothing is owed any more');
    } finally { await w.down(); }
  }

  // (a2) …and when the app is back in FRONT before the handler has finished: the session
  //      that is up by then pays — and does not run the command a second time
  {
    const { w, fam, tab, phone } = await pair();
    try {
      let finish;
      tab.respond = () => new Promise((res) => { finish = res; });
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => tab.ran.length === 1, 'running');
      await tab.engine.setForeground(false);
      await tab.engine.setForeground(true);
      await until(() => tab.engine.state().live && tab.engine.state().clock, 'a new session is up');
      await sleep(30);
      assert.equal(sentOf(phone, r.cmdId).state, 'sent', 'the handler has not answered yet');
      tab.respond = () => ({ ok: true });
      finish({ ok: true });
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'paid by the session that is up now');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true);
      assert.equal(tab.ran.length, 1, 'answered, NOT run again');
      await until(() => !inboxCmds(w, fam, tab), 'and the command is removed');
      await until(() => Object.keys(tab.persisted().fam.res).length === 0, 'nothing is owed any more');
    } finally { await w.down(); }
  }

  // (a3) …and when the app leaves while the receipt itself is being SEALED: a write its own
  //      session abandoned was not "refused by the database" — the receipt is still owed
  {
    const w = world();
    try {
      const fam = await family();
      let tab = null;
      let cut = false;
      const api = {
        ...rc,
        seal: async (key, aad, value) => {
          if (cut && String(aad).includes('/ack/')) { cut = false; await tab.engine.setForeground(false); }
          return rc.seal(key, aad, value);
        }
      };
      tab = w.device({ key: fam.key, model: 'Tablet', cryptoApi: api });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      cut = true;
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => tab.ran.length === 1 && !cut && !tab.engine.state().foreground, 'it ran, and the app left under its receipt');
      await sleep(30);
      assert.equal(sentOf(phone, r.cmdId).state, 'sent', 'no receipt yet');
      assert.equal(tab.persisted().fam.res[r.cmdId], 'ok', 'it is still owed');
      assert.ok(inboxCmds(w, fam, tab), 'and its command is still in the inbox');
      await tab.engine.setForeground(true);
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'the next session pays');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true);
      assert.equal(tab.ran.length, 1, 'not run again');
    } finally { await w.down(); }
  }

  // (b) the receipt's own write fails at the network
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      const noAck = net.fail((u, m) => m !== 'GET' && u.includes('/pub/ack/'));
      const r = await phone.engine.send(tab.id(), 'pause');
      await until(() => noAck.hits >= 2, 'the receipt could not be written');
      await sleep(20);
      assert.equal(tab.ran.length, 1, 'it ran');
      assert.equal(sentOf(phone, r.cmdId).state, 'sent');
      assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'to', tab.id(), 'cmd', r.cmdId]),
        'THE COMMAND IS NOT REMOVED before its receipt exists — that is what used to turn "done" into "no answer"');
      assert.equal(tab.persisted().fam.res[r.cmdId], 'ok');
      // not hammered: the next try is ten seconds away
      const tries = noAck.hits;
      w.advance(4000); tab.engine.tick(); await sleep(10);
      assert.equal(noAck.hits, tries);
      noAck.on = false;
      w.advance(6000); tab.engine.tick();
      await until(() => sentOf(phone, r.cmdId).state === 'done', 'paid when the network took it');
      assert.equal(sentOf(phone, r.cmdId).ack.ok, true);
      assert.equal(tab.ran.length, 1, 'not run again');
      await until(() => !inboxCmds(w, fam, tab), 'and now the command goes');
      assert.deepEqual(tab.persisted().fam.res, {});

      // (c) …but not for ever: a receipt that could not be written for ten minutes is let
      //     go — the phone stopped waiting long ago — and its command with it
      noAck.on = true;
      const failed = noAck.hits;
      const lost = await phone.engine.send(tab.id(), 'resume');
      await until(() => tab.ran.length === 2, 'ran');
      await until(() => tab.persisted().fam.res[lost.cmdId] === 'ok', 'owed');
      // …and its write has FAILED, on both routes: a write still on the wire when the
      // network comes back is — rightly — a receipt that gets written
      await until(() => noAck.hits >= failed + 2, 'the receipt could not be written');
      await sleep(20);
      w.advance(11 * MIN);
      noAck.on = false;
      tab.engine.tick();
      await until(() => !inboxCmds(w, fam, tab), 'the dead command is removed');
      await until(() => Object.keys(tab.persisted().fam.res).length === 0, 'and its receipt forgotten');
      await sleep(20);
      assert.equal(w.puts(`/pub/ack/${tab.id()}/${lost.cmdId}`), 0, 'never written');
      assert.equal(tab.ran.length, 2);

      // (c2) the network is BACK (the page's "online" event → kick): what is owed is paid
      //      NOW, not at the next ten-second retry
      noAck.on = true;
      const before = noAck.hits;
      const back = await phone.engine.send(tab.id(), 'pause');
      await until(() => tab.ran.length === 3, 'ran');
      await until(() => noAck.hits >= before + 2, 'the receipt could not be written');
      await sleep(20);
      noAck.on = false;
      tab.engine.kick(); // (no time has passed, and nobody ticked)
      await until(() => sentOf(phone, back.cmdId).state === 'done', 'paid at once');
      assert.equal(sentOf(phone, back.cmdId).ack.ok, true);
      assert.equal(tab.ran.length, 3);
    } finally { await w.down(); }
  }

  // (d) a command from a NEWER app — sealed by the family, of a type this build does not
  //     know — is answered "not supported" ONCE. Put back at its node it is a replay, and
  //     a replay is never answered twice.
  {
    const { w, fam, tab, phone } = await pair();
    try {
      const stranger = w.stranger();
      const id = newCmdId(w.T);
      const alien = await rc.seal(fam.encKey, aadFor('cmd', tab.id(), id), { v: L.REMOTE_PROTO, t: 'teleport', at: w.T, x: { to: 'moon' }, from: phone.id() });
      const answers = () => w.puts(`/pub/ack/${tab.id()}/${id}`);
      await stranger.put(fam.P.cmd(tab.id(), id), alien);
      await until(() => answers() === 1, 'answered');
      const ack = await rc.open(fam.encKey, aadFor('ack', tab.id(), id), getAt(w.db.dump(), ['f', fam.fid, 'pub', 'ack', tab.id(), id]));
      assert.equal(ack.code, 'unsupported');
      await until(() => !inboxCmds(w, fam, tab), 'and removed');
      assert.equal(tab.ran.length, 0, 'the app was never asked');
      assert.ok(Object.keys(tab.persisted().fam.seen).includes(id), 'its id is remembered like any judged command\'s');
      await stranger.put(fam.P.cmd(tab.id(), id), alien);
      await until(() => !inboxCmds(w, fam, tab), 'the replay is removed');
      await sleep(20);
      assert.equal(answers(), 1, 'in silence');
      // …and across a restart
      await tab.engine.setForeground(false);
      await stranger.put(fam.P.cmd(tab.id(), id), alien);
      await tab.engine.setForeground(true);
      await until(() => !inboxCmds(w, fam, tab), 'removed again');
      await sleep(20);
      assert.equal(answers(), 1);
      assert.equal((await sendAndWait(phone, tab, 'pause')).ack.ok, true, 'an honest command is none the worse');
    } finally { await w.down(); }
  }

  // (e) AT MOST ONCE, AND ANSWERED: the id is on disk BEFORE the app's handler is called, and the receipt is marked
  //     "slow" before the handler runs (v1.3.1, review item 13). A process that dies under the handler never runs the
  //     command a second time, and the process that starts after it pays "slow" — it may have been done — never silence.
  {
    const { w, fam, tab, phone } = await pair();
    try {
      tab.respond = () => new Promise(() => {}); // the app is killed before this returns
      const r = await phone.engine.send(tab.id(), 'next');
      await until(() => tab.ran.length === 1, 'running');
      await sleep(20);
      assert.ok(Object.keys(tab.persisted().fam.seen).includes(r.cmdId), 'its id is on disk while it runs');
      assert.equal(tab.persisted().fam.res[r.cmdId], 'slow', 'and its receipt is marked "slow" before the handler runs: the answer a dead process leaves');
      await tab.engine.setForeground(false);
      w.advance(1000);
      const again = w.device({ key: fam.key, model: 'Tablet', kv: tab.kv }); // a NEW process over the same storage
      await up(again);
      assert.equal(again.id(), tab.id());
      await until(() => !inboxCmds(w, fam, again), 'the command is removed');
      await until(() => acksBy(w, again) === 1, 'the new process pays the receipt');
      assert.equal(again.ran.length, 0, 'and NOT run a second time');
      const told = () => { const s = sentOf(phone, r.cmdId); return !!s && L.sentText(s).text === L.ACK_CODES.slow; };
      await until(told, 'the phone is told "slow"');
      assert.match(L.ACK_CODES.slow, /ייתכן שהפעולה בוצעה/, 'said as what it is: it may have been done');
    } finally { await w.down(); }
  }

  // (f) a command that was REFUSED is owed its answer just the same — on disk, so the
  //     session after this one still tells the phone WHY nothing happened
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      await tab.engine.setForeground(false);
      const late = await phone.engine.send(tab.id(), 'pause');
      w.advance(2 * MIN); // long past its thirty seconds
      const noAck = net.fail((u, m) => m !== 'GET' && u.includes('/pub/ack/'));
      await tab.engine.setForeground(true);
      await until(() => noAck.hits >= 2, 'the refusal could not be written');
      await sleep(20);
      assert.equal(tab.ran.length, 0, 'it did not run');
      assert.equal(tab.persisted().fam.res[late.cmdId], 'expired', 'and the reason is on disk');
      await tab.engine.setForeground(false);
      noAck.on = false;
      await tab.engine.setForeground(true);
      await until(() => sentOf(phone, late.cmdId).state === 'done', 'the next session says so');
      assert.equal(sentOf(phone, late.cmdId).ack.code, 'expired');
      assert.equal(tab.ran.length, 0);

      // (g) …and so is the "not supported" owed to a command from a newer app
      const id = newCmdId(w.T);
      const alien = await rc.seal(fam.encKey, aadFor('cmd', tab.id(), id), { v: L.REMOTE_PROTO, t: 'teleport', at: w.T, x: {}, from: phone.id() });
      noAck.on = true;
      const tries = noAck.hits;
      await w.stranger().put(fam.P.cmd(tab.id(), id), alien);
      await until(() => noAck.hits >= tries + 2, 'its answer could not be written');
      await sleep(20);
      assert.equal(tab.persisted().fam.res[id], 'unsupported');
      await tab.engine.setForeground(false);
      noAck.on = false;
      await tab.engine.setForeground(true);
      await until(() => w.puts(`/pub/ack/${tab.id()}/${id}`) === 1, 'paid by the next session');
      const ack = await rc.open(fam.encKey, aadFor('ack', tab.id(), id), getAt(w.db.dump(), ['f', fam.fid, 'pub', 'ack', tab.id(), id]));
      assert.equal(ack.code, 'unsupported');
      assert.equal(tab.ran.length, 0);
    } finally { await w.down(); }
  }

  // (h) the network fails under ONE receipt: the command behind it still runs, but its
  //     receipt is not thrown at a network that has just been seen to be down
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      const phone = w.device({ key: fam.key, model: 'Phone' });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
      await tab.engine.setForeground(false);
      const a = await phone.engine.send(tab.id(), 'pause');
      w.advance(10);
      const b = await phone.engine.send(tab.id(), 'next');
      const noAck = net.fail((u, m) => m !== 'GET' && u.includes('/pub/ack/'));
      await tab.engine.setForeground(true);
      await until(() => tab.ran.length === 2, 'both ran');
      await sleep(30);
      assert.equal(noAck.hits, 2, 'ONE receipt was tried (on both routes) — not one per command');
      noAck.on = false;
      w.advance(10 * 1000); tab.engine.tick();
      await until(() => sentOf(phone, a.cmdId).state === 'done' && sentOf(phone, b.cmdId).state === 'done', 'both are paid once the network is back');
      assert.equal(sentOf(phone, a.cmdId).ack.ok && sentOf(phone, b.cmdId).ack.ok, true);
      assert.deepEqual(tab.ran.map((c) => c.t), ['pause', 'next'], 'each ran once');
    } finally { await w.down(); }
  }

  // (i) a "command from a newer app" OLDER than everything this device still remembers is
  //     a replay from beyond the horizon: gone in silence, like any other
  {
    const { w, fam, tab, phone } = await pair();
    try {
      await sendAndWait(phone, tab, 'ping'); // the device now has a horizon
      assert.ok(tab.persisted().fam.floor > 0);
      const id = newCmdId(w.T - REPLAY_WINDOW_MS - 1000);
      const alien = await rc.seal(fam.encKey, aadFor('cmd', tab.id(), id), { v: L.REMOTE_PROTO, t: 'teleport', at: w.T, x: {}, from: phone.id() });
      const answers = acksBy(w, tab);
      await w.stranger().put(fam.P.cmd(tab.id(), id), alien);
      await until(() => w.db.log.some((e) => e.method === 'DELETE' && e.path.includes(`/cmd/${id}`)), 'removed');
      await sleep(30);
      assert.equal(acksBy(w, tab), answers, 'not answered');
      assert.equal(Object.keys(tab.persisted().fam.seen).includes(id), false, 'and not remembered');
    } finally { await w.down(); }
  }
});

test('a corrupt entry in the saved queue is dropped when the app starts — it does not jam the queue for ever', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    await up(tab);
    const tid = tab.id();
    const me = L.newDeviceId();
    const good = makeWant('lock', { on: true }, { at: w.T, from: me });
    const kv = new Map([['remote:state', JSON.stringify({
      v: 1, deviceId: me, role: 'parent', name: '', offset: 0,
      fam: {
        tag: fam.fid.slice(0, 16), seen: {}, recent: {}, floor: 0, res: {}, wantAt: {}, wantSt: {},
        outbox: [null, 7, 'x', [], {}, { to: tid }, { to: '../x', name: 'lock', want: good }, { to: tid, name: 'peek', want: good },
          { to: tid, name: 'lock', want: { v: 1 } }, { to: tid, name: 'lock', want: good }]
      }
    })]]);
    const phone = w.device({ key: fam.key, model: 'Phone', kv });
    await phone.engine.init();
    assert.equal(phone.id(), me, 'the same phone');
    assert.equal(phone.engine.state().queued, 1, 'only what can actually be sent is kept');
    await phone.engine.setForeground(true);
    await until(() => tab.wants.length === 1, 'and it IS sent');
    assert.equal(tab.wants[0].name, 'lock');
    await until(() => phone.engine.state().queued === 0, 'the queue is empty');
    assert.equal(phone.persisted().fam.outbox.length, 0);
  } finally { await w.down(); }
});

test('a connection that opens and is cut straight away, again and again, ends in POLLING — opening is not holding', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    await up(tab);
    const streamTries = () => w.db.log.filter((e) => e.path.includes(`/to/${tab.id()}.json`) && e.headers.accept).length;
    assert.equal(streamTries(), 1);
    // a network path whose idle timeout is shorter than the stream's keep-alive: every
    // stream opens, delivers its first event, and dies
    for (let i = 0; i < 3; i++) {
      await until(() => tab.engine.state().mode === 'sse' && tab.engine.state().live, 'open #' + (i + 1));
      w.advance(5000); // it held five seconds — far short of "stable"
      w.db.dropStreams();
      await until(() => !tab.engine.state().live, 'cut #' + (i + 1));
      w.advance(60 * 1000); tab.engine.tick(); // past any backoff
      await sleep(5);
    }
    assert.equal(tab.engine.state().mode, 'poll', 'three in a row: this path cannot HOLD a stream');
    assert.equal(streamTries(), 3, 'and it is not asked for a fourth');
    await until(() => tab.engine.state().live, 'a poll answered');

    // commands arrive all the same — a few seconds later instead of at once
    const id = newCmdId(w.T);
    const cmd = makeCommand('pause', null, { at: w.T, from: L.newDeviceId() });
    await w.stranger().put(fam.P.cmd(tab.id(), id), await rc.seal(fam.encKey, aadFor('cmd', tab.id(), id), cmd));
    await sleep(15);
    assert.equal(tab.ran.length, 0, 'not pushed');
    w.advance(POLL_MS); tab.engine.tick();
    await until(() => tab.ran.length === 1, 'picked up by the next poll');
    await until(() => acksBy(w, tab) === 1, 'and answered');
    for (let i = 0; i < 20; i++) { w.advance(POLL_MS); tab.engine.tick(); await sleep(2); }
    assert.equal(streamTries(), 3, 'a hundred seconds of polling: the stream is left alone until its rest period ends');
  } finally { await w.down(); }
});

test('a device that becomes a PARENT\'S in the middle of a pass stops obeying at once — and still answers for what it did', async () => {
  const { w, tab, phone } = await pair();
  try {
    await tab.engine.setForeground(false);
    const first = await phone.engine.send(tab.id(), 'pause');
    w.advance(10);
    const second = await phone.engine.send(tab.id(), 'exit');
    let finish;
    tab.respond = (cmd) => (cmd.t === 'pause' ? new Promise((res) => { finish = res; }) : { ok: true });
    await tab.engine.setForeground(true);
    await until(() => tab.ran.length === 1, 'the first command is running');
    // a parent, holding the tablet, marks it "this is my device — never control it"
    await tab.engine.setRole('parent');
    finish({ ok: true });
    await until(() => sentOf(phone, first.cmdId).state === 'done', 'what DID run is answered');
    assert.equal(sentOf(phone, first.cmdId).ack.ok, true);
    await sleep(30);
    assert.deepEqual(tab.ran.map((c) => c.t), ['pause'], 'the command behind it never ran: this is not a child\'s device any more');
    // …and it is refused the way a parent's device refuses anything but a call: answered once, never run
    await until(() => sentOf(phone, second.cmdId).state === 'done', 'the refusal is answered');
    assert.equal(sentOf(phone, second.cmdId).ack.code, 'native');
    assert.deepEqual(tab.engine.audit().filter((a) => a.t === 'exit').map((a) => a.code), ['native']);
    assert.deepEqual(tab.persisted().fam.res, {}, 'nothing is left owed');
  } finally { await w.down(); }
});

test('a handler that does not answer in time is reported as exactly that — and a standing request\'s word is corrected when the answer finally comes', async () => {
  const { w, tab, phone } = await pair();
  try {
    // (a) a command
    tab.respond = () => new Promise(() => {}); // the app never answers
    const r = await phone.engine.send(tab.id(), 'next');
    await until(() => tab.ran.length === 1, 'running');
    assert.equal(tab.timers.fire(10 * 1000), true, 'the engine had put a time limit on it');
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'answered anyway');
    const ack = sentOf(phone, r.cmdId).ack;
    assert.deepEqual({ ok: ack.ok, code: ack.code }, { ok: false, code: 'slow' });
    assert.equal(L.sentText(sentOf(phone, r.cmdId)).text, L.ACK_CODES.slow, 'said as what it is — never "not done"');
    assert.match(L.ACK_CODES.slow, /ייתכן שהפעולה בוצעה/);
    tab.respond = () => ({ ok: true });
    assert.equal((await sendAndWait(phone, tab, 'ping')).ack.ok, true, 'and the tablet goes on answering');

    // (b) a standing request
    const info = () => phone.engine.wantInfo(tab.id(), 'dim');
    let finish;
    tab.wantRespond = () => new Promise((res) => { finish = res; });
    await phone.engine.setWant(tab.id(), 'dim', { pct: 40 });
    await until(() => tab.wants.length === 1, 'applying');
    assert.equal(tab.timers.fire(10 * 1000), true);
    await until(() => info().settled, 'the tablet\'s word arrives');
    assert.equal(info().ack.st, 'slow');
    assert.equal(L.wantText(info()).text, L.ACK_CODES.slow);
    finish({ ok: true }); // …and THEN the device did answer
    await until(() => info().ack.st === 'applied', 'the word is corrected');
    assert.equal(tab.persisted().fam.wantSt.dim, 'applied');
    assert.equal(L.wantText(info()).text, 'בוצע ✓✓');

    // (c) a late "no" is a correction too
    w.advance(1000);
    tab.wantRespond = () => new Promise((res) => { finish = res; });
    await phone.engine.setWant(tab.id(), 'dim', { pct: 45 });
    await until(() => tab.wants.length === 2, 'applying the second');
    assert.equal(tab.timers.fire(10 * 1000), true);
    await until(() => info().settled && info().ack.st === 'slow', 'slow again');
    const late = finish;
    late({ ok: false, code: 'native' });
    await until(() => info().ack.st === 'native', 'corrected to the refusal');

    // (d) …but a late answer never rewrites a NEWER request's word
    w.advance(1000);
    let stale;
    tab.wantRespond = () => new Promise((res) => { stale = res; });
    await phone.engine.setWant(tab.id(), 'dim', { pct: 50 });
    await until(() => tab.wants.length === 3, 'applying the third');
    assert.equal(tab.timers.fire(10 * 1000), true);
    await until(() => info().settled && info().ack.st === 'slow', 'slow');
    tab.wantRespond = () => ({ ok: true });
    w.advance(1000);
    await phone.engine.setWant(tab.id(), 'dim', { pct: 60 });
    await until(() => tab.wants.length === 4 && info().settled && info().ack.st === 'applied', 'the fourth is applied');
    stale({ ok: false, code: 'native' }); // the THIRD one's answer, at last
    await sleep(30);
    assert.equal(info().ack.st, 'applied', 'it is about a request that is no longer the newest');
    assert.equal(tab.persisted().fam.wantSt.dim, 'applied');

    // (e) …not even when the newer request is itself still waiting for ITS answer: both
    //     read "slow", and the word belongs to the request it was said about
    w.advance(1000);
    let fifth;
    tab.wantRespond = () => new Promise((res) => { fifth = res; });
    await phone.engine.setWant(tab.id(), 'dim', { pct: 65 });
    await until(() => tab.wants.length === 5, 'applying the fifth');
    assert.equal(tab.timers.fire(10 * 1000), true);
    await until(() => info().settled && info().ack.st === 'slow', 'slow');
    w.advance(1000);
    let sixth;
    tab.wantRespond = () => new Promise((res) => { sixth = res; });
    const r6 = await phone.engine.setWant(tab.id(), 'dim', { pct: 70 });
    await until(() => tab.wants.length === 6, 'applying the sixth');
    assert.equal(tab.timers.fire(10 * 1000), true);
    await until(() => info().ack.at === r6.at && info().ack.st === 'slow', 'slow as well');
    fifth({ ok: false, code: 'native' }); // the FIFTH one's answer, at last
    await sleep(30);
    assert.equal(tab.persisted().fam.wantSt.dim, 'slow', 'the sixth is still unanswered, and still says so');
    assert.equal(info().ack.st, 'slow');
    sixth({ ok: true });
    await until(() => info().ack.st === 'applied', 'its own answer is what corrects it');
  } finally { await w.down(); }
});

test('an OLDER genuine request put back over a newer one cannot be prevented — so the parent is TOLD, and pressing again works', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const stranger = w.stranger();
    const tid = tab.id();
    const path = fam.P.want(tid, 'lock');
    const info = () => phone.engine.wantInfo(tid, 'lock');

    // the tablet is away for the night; the parent locks it, then thinks again and releases
    await tab.engine.setForeground(false);
    await phone.engine.setWant(tid, 'lock', { on: true });
    const captured = (await stranger.get(path)).data; // whoever knows the address can read the ciphertext…
    w.advance(5 * MIN);
    const release = await phone.engine.setWant(tid, 'lock', { on: false });
    assert.equal(release.ok, true);
    // …and put it back. It IS a genuine envelope for this very node: nothing can refuse it.
    assert.equal((await stranger.put(path, captured)).ok, true);
    assert.equal(L.wantText(info()).text, 'נשלח — ימתין לחיבור המכשיר', 'while the tablet is away the request says that it waits for the tablet (B5)');

    w.advance(8 * 60 * MIN); // morning
    await tab.engine.setForeground(true);
    await until(() => tab.wants.length === 1, 'the tablet acts on what it finds');
    assert.equal(tab.wants[0].plan.kind, 'set', 'the LOCK: it never saw the release, so nothing tells it this request is the older one');
    w.tickAll(); // the phone renews its watch; the tablet answers with what it did
    await until(() => info().online && info().ack && info().ack.at < release.at, 'the phone hears the tablet — naming the older request');
    assert.equal(info().settled, false, 'the release was never acted on, and the phone does not pretend it was');
    assert.deepEqual(L.wantText(info()), { text: 'נשלח, אבל המכשיר לא אישר — שלחו שוב', kind: 'warn' },
      'a connected tablet that still names an older request: the parent is told to press again');

    // pressing again is all it takes — the new request is newer than everything the tablet acted on
    const again = await phone.engine.setWant(tid, 'lock', { on: false });
    assert.equal(again.ok, true);
    await until(() => tab.wants.length === 2, 'the tablet acts again');
    assert.equal(tab.wants[1].plan.kind, 'clear');
    await until(() => info().settled, 'and says so');
    assert.equal(L.wantText(info()).text, 'בוצע ✓✓');
    // the old envelope, put back once more, is now older than what the tablet acted on
    assert.equal((await stranger.put(path, captured)).ok, true);
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 2, 'it loses');
  } finally { await w.down(); }
});

test('an inbox flooded past what any family could send: the tablet empties it blind, looks at it ever more rarely — and says so', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const stranger = w.stranger();
    const tid = tab.id();
    const big = { n: 'N'.repeat(16), c: 'x'.repeat(6000) }; // the largest envelope the rules admit
    const flood = async (n, from = 0) => {
      for (let i = from; i < from + n; i++) {
        const id = 'c' + '0'.repeat(9) + String(i).padStart(11, '0');
        assert.equal((await stranger.put(fam.P.cmd(tid, id), big)).ok, true, 'a well-named envelope cannot be refused: there is no login');
      }
    };
    const inboxOps = (method) => w.db.log.filter((e) => e.method === method && e.path.endsWith(`/to/${tid}/cmd.json`)).length;
    const looks = () => w.db.log.filter((e) => e.method === 'GET' && e.path.endsWith(`/to/${tid}.json`));
    const polls = () => looks().filter((e) => !e.headers.accept).length;
    const streams = () => looks().filter((e) => e.headers.accept).length;

    // a standing request the flood must not cost the family
    await phone.engine.setWant(tid, 'dim', { pct: 70 });
    await until(() => tab.wants.length === 1, 'the dimming is applied');
    await tab.engine.setForeground(false);
    await flood(400); // ≈2.4 MB — a family's whole inbox is a few kilobytes
    const streamsBefore = streams();
    tab.opens = 0;
    await tab.engine.setForeground(true);
    await until(() => tab.engine.state().flood, 'the tablet finds its inbox unreadable');
    await until(() => inboxOps('DELETE') === 1, 'and empties the one branch that can grow without bound');
    assert.equal(tab.opens, 0, 'without opening a single envelope of it');
    assert.equal(tab.engine.state().mode, 'poll');
    assert.deepEqual(L.linkText(tab.engine.state()), { text: 'תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד', kind: 'err' });
    assert.equal(inboxCmds(w, fam, tab), null, 'the flood is gone');
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'to', tid, 'want', 'dim']), 'the standing request is untouched');

    // …and it is flooded again at once (somebody is running a loop)
    await flood(100, 1000); // 600 KB: past what a POLL will take
    const start = w.T;
    const at = [];
    let seen = polls();
    for (let i = 0; i < 35; i++) {
      w.advance(TICK_MS); tab.engine.tick(); await sleep(4);
      if (polls() > seen) { seen = polls(); at.push((w.T - start) / 1000); }
    }
    assert.deepEqual(at, [2, 12, 32], 'seventy seconds of it: three looks, each twice as far from the last — a plain poll would have been fourteen');
    assert.equal(inboxOps('DELETE'), 1, 'and still ONE delete: at most one a minute, however often the flood is seen');
    assert.equal(streams(), streamsBefore + 1, 'the stream — two megabytes per attempt — is not tried again while it lasts');
    assert.equal(tab.opens, 0);

    // the next look falls after the minute: a second purge — and ONE look straight after it,
    // not at the end of a gap that has grown to eighty seconds
    w.advance(TICK_MS); tab.engine.tick();
    await until(() => inboxOps('DELETE') === 2, 'emptied again');
    const before = polls();
    w.advance(TICK_MS); tab.engine.tick();
    await until(() => polls() === before + 1 && !tab.engine.state().flood, 'read at once — and it is readable');
    w.advance(TICK_MS); tab.engine.tick();
    await until(() => tab.engine.state().mode === 'sse' && tab.engine.state().live, 'back on a stream');
    assert.equal(L.linkText(tab.engine.state()).text, 'מחובר ✓');

    // and the tablet is itself again
    assert.equal((await sendAndWait(phone, tab, 'pause')).ack.ok, true);
    assert.equal(tab.ran.length, 1);
    assert.equal(tab.wants.length, 1, 'the standing request was neither lost nor applied a second time');
  } finally { await w.down(); }
});

test('the family\'s SHARED half flooded: a phone cannot read it, says so, deletes nothing — and resetting the pairing is the way out', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const stranger = w.stranger();
    const big = { n: 'N'.repeat(16), c: 'x'.repeat(6000) };
    const ghost = L.newDeviceId();
    const looks = () => w.db.log.filter((e) => e.method === 'GET' && e.path.endsWith(`/f/${fam.fid}/pub.json`));
    const polls = () => looks().filter((e) => !e.headers.accept).length;
    const streams = () => looks().filter((e) => e.headers.accept).length;
    const deletes = () => w.db.log.filter((e) => e.method === 'DELETE').length;

    await phone.engine.setForeground(false);
    // receipts for commands nobody sent, under a device nobody has: well-named, so admitted
    for (let i = 0; i < 400; i++) {
      assert.equal((await stranger.put(fam.P.ack(ghost, 'c' + '0'.repeat(9) + String(i).padStart(11, '0')), big)).ok, true);
    }
    const streamsBefore = streams();
    const deletesBefore = deletes();
    phone.opens = 0;
    await phone.engine.setForeground(true);
    await until(() => phone.engine.state().flood, 'the phone finds the shared half unreadable');
    assert.deepEqual(L.linkText(phone.engine.state()), { text: 'תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד', kind: 'err' },
      'and the parent is told what to do about it');
    assert.deepEqual(phone.engine.listDevices(), [], 'nothing is shown rather than something stale');

    // seventeen minutes of it: eight looks (5 s, doubled each time, to a ceiling of five minutes)
    const start = w.T;
    const at = [];
    let seen = polls();
    for (let i = 0; i < 100; i++) {
      w.advance(10 * 1000); phone.engine.tick(); await sleep(4);
      if (polls() > seen) { seen = polls(); at.push((w.T - start) / 1000); }
    }
    assert.deepEqual(at, [10, 20, 40, 80, 160, 320, 620, 920], 'a plain poll would have been two hundred');
    assert.equal(streams(), streamsBefore + 1, 'and no second attempt at the stream');
    assert.equal(phone.opens, 0, 'not one envelope of it was opened');
    assert.equal(deletes(), deletesBefore, 'and the phone deleted NOTHING: every device\'s card and every receipt in flight lives there');
    assert.equal(phone.engine.state().flood, true, 'it does not heal by itself');

    // the network drops and comes back. The first answer after that is the flood itself —
    // "more than this device will read" — and it IS an answer: the link is up, and what the
    // parent is told about is the flood
    w.db.offline = true;
    phone.engine.kick();
    await until(() => phone.engine.state().link === 'offline', 'offline');
    assert.equal(L.linkText(phone.engine.state()).text, 'אין חיבור לאינטרנט');
    w.db.offline = false;
    const looked = polls();
    phone.engine.kick();
    await until(() => polls() === looked + 1 && phone.engine.state().link === 'online', 'one look, and the link is up');
    assert.equal(L.linkText(phone.engine.state()).text, 'תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד');
    // …and a kick is ONE look: the thinning is kept, so a parent tapping "refresh" over a
    // flood does not buy a megabyte every few seconds again
    for (let i = 0; i < 29; i++) { w.advance(10 * 1000); phone.engine.tick(); await sleep(3); }
    assert.equal(polls(), looked + 1, 'four minutes and fifty seconds on: not asked again');
    w.advance(10 * 1000); phone.engine.tick();
    await until(() => polls() === looked + 2, 'the next look comes five minutes after the last');
    assert.equal(deletes(), deletesBefore);

    // "reset the pairing" begins by erasing everything the family ever put in the mailbox
    assert.deepEqual(await phone.engine.wipeFamily(), { ok: true });
    assert.equal(getAt(w.db.dump(), ['f', fam.fid]), null);
    phone.engine.kick();
    await until(() => !phone.engine.state().flood, 'readable again');
    w.advance(TICK_MS); phone.engine.tick();
    await until(() => phone.engine.state().pubMode === 'sse' && phone.engine.state().pubSynced, 'and streaming');
    // (in the app the family now moves to a NEW address — one that somebody does not know)
    await tab.engine.setForeground(false);
    await tab.engine.setForeground(true);
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the tablet is back on the list with its next session');
    assert.equal((await sendAndWait(phone, tab, 'pause')).ack.ok, true);
  } finally { await w.down(); }
});

test('a device\'s card and status only move FORWARD: an older genuine one put back is not news', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const stranger = w.stranger();
    const tid = tab.id();
    const statPath = fam.P.stat(tid);
    const devPath = fam.P.dev(tid);
    const info = () => phone.engine.wantInfo(tid, 'lock');
    const rec = () => phone.engine.listDevices().find((x) => x.id === tid);

    await phone.engine.setWant(tid, 'lock', { on: true });
    await until(() => info().settled && info().ack.st === 'applied', 'locked');
    assert.equal(L.wantText(info()).text, 'בוצע ✓✓');
    const locked = (await stranger.get(statPath)).data; // "the lock is applied" — sealed by the tablet itself
    const oldCard = (await stranger.get(devPath)).data;

    // a parent opens the lock ON THE TABLET, with the code
    w.advance(MIN);
    assert.equal(tab.engine.noteWant('lock', 'released'), true);
    await until(() => info().ack.st === 'released', 'the phone reads "released on the device"');
    assert.equal(L.wantText(info()).text, L.WANT_ENDINGS.released);
    const newest = rec().stat.at;

    // whoever knows the address puts the older status back at its node
    phone.opens = 0;
    assert.equal((await stranger.put(statPath, locked)).ok, true);
    await until(() => phone.opens === 1, 'the phone looks at it…');
    await sleep(20);
    assert.equal(info().ack.st, 'released', '…and does NOT read "done ✓✓" again over a lock that is no longer there');
    assert.equal(rec().stat.at, newest, 'what it holds is still the newest the tablet ever said');
    // anything else that happens in the shared half must not make it look again
    assert.equal((await stranger.put(fam.P.ack(L.newDeviceId(), newCmdId(w.T)), { n: 'N'.repeat(16), c: 'junk' })).ok, true);
    await sleep(30);
    assert.equal(phone.opens, 1, 'the replay is remembered: opened ONCE');
    assert.equal(info().ack.st, 'released');

    // the same for the registry card: the tablet is renamed, and its old card put back
    await sendAndWait(phone, tab, 'rename', { name: 'הטאבלט של נועם' });
    await until(() => rec().rec.name === 'הטאבלט של נועם', 'renamed');
    assert.equal((await stranger.put(devPath, oldCard)).ok, true);
    await sleep(30);
    assert.equal(rec().rec.name, 'הטאבלט של נועם', 'the old name does not come back');

    // the tablet's own next word is newer, and is taken as always
    w.advance(STATUS_HEARTBEAT_MS + 1000); w.tickAll();
    await until(() => rec().stat.at >= w.T, 'the next heartbeat');

    // …and the rule cannot be turned against the tablet: a status that claims a time that
    // has not come (sealed by a family device whose clock estimate went wrong) does not get
    // to silence every honest one after it
    const plain = await rc.open(fam.encKey, aadFor('stat', tid), (await stranger.get(statPath)).data);
    const far = w.T + 10 * MIN;
    assert.equal((await stranger.put(statPath, await rc.seal(fam.encKey, aadFor('stat', tid), { ...plain, at: far }))).ok, true);
    await until(() => rec().stat.at === far, 'the phone holds a status "from the future"');
    assert.equal(rec().online, false, 'which is not believed to be live');
    w.advance(STATUS_HEARTBEAT_MS + 1000); w.tickAll();
    await until(() => rec().stat.at <= w.T && rec().online, 'the honest heartbeat — OLDER than that claim — is believed');
  } finally { await w.down(); }
});

test('…and the rule outlives what it protects: junk over the node, a delete, the tab left, the app in the background — the old envelope put back AFTER any of them is still not news', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const stranger = w.stranger();
    const tid = tab.id();
    const statPath = fam.P.stat(tid);
    const devPath = fam.P.dev(tid);
    const info = () => phone.engine.wantInfo(tid, 'lock');
    const rec = () => phone.engine.listDevices().find((x) => x.id === tid);
    const junk = { n: 'J'.repeat(16), c: 'junk' };
    /** Put `envelope` at `path` and wait until the phone has LOOKED at it (opened it once). */
    const putBack = async (path, envelope) => {
      const before = phone.opens;
      assert.equal((await stranger.put(path, envelope)).ok, true);
      await until(() => phone.opens > before, 'the phone looks at what came back');
      await sleep(20);
    };

    await phone.engine.setWant(tid, 'lock', { on: true });
    await until(() => info().settled && info().ack.st === 'applied', 'locked');
    const locked = (await stranger.get(statPath)).data; // "the lock is applied", sealed by the tablet
    const oldCard = (await stranger.get(devPath)).data; // the tablet's card under its first name
    w.advance(MIN);
    assert.equal(tab.engine.noteWant('lock', 'released'), true);
    await until(() => info().ack.st === 'released', 'released on the tablet, with the code');
    await sendAndWait(phone, tab, 'rename', { name: 'הטאבלט של נועם' });
    await until(() => rec().rec.name === 'הטאבלט של נועם', 'renamed');
    // the tablet leaves: from here on nothing of its own heals a node
    await tab.engine.setForeground(false);
    await until(() => rec().online === false, 'the phone reads its goodbye');

    // (a) JUNK over the status, then the old status. The junk blanks what the phone held —
    //     and the old envelope must not be what fills the gap
    assert.equal((await stranger.put(statPath, junk)).ok, true);
    await until(() => rec().stat === null, 'junk: the phone holds no status for the tablet');
    await putBack(statPath, locked);
    assert.equal(rec().stat, null, 'the old status is not news');
    assert.equal(info().ack, null, 'nothing reads "done ✓✓" over a lock that is no longer there');
    const opened = phone.opens;
    assert.equal((await stranger.put(fam.P.ack(L.newDeviceId(), newCmdId(w.T)), junk)).ok, true);
    await sleep(30);
    assert.equal(phone.opens, opened, 'and the replay is remembered: something else changing does not open it again');

    // (b) the card DELETED, then the old card. A delete is a real signal (the device was
    //     removed from the list) — the old card put back is not the device coming back
    assert.equal((await stranger.remove(devPath)).ok, true);
    await until(() => !rec(), 'the tablet leaves the list');
    await putBack(devPath, oldCard);
    assert.equal(rec(), undefined, 'not listed under a card it replaced long ago');
    const openedB = phone.opens;
    assert.equal((await stranger.put(fam.P.ack(L.newDeviceId(), newCmdId(w.T + 1)), junk)).ok, true);
    await sleep(30);
    assert.equal(phone.opens, openedB, 'remembered here too, with nothing held to hang the memory on');

    // (c) the parent LEAVES THE TAB and opens it again: the view is rebuilt from what the
    //     mailbox holds now — the two old envelopes
    let before = phone.opens;
    phone.engine.unwatch();
    await phone.engine.watch();
    await until(() => phone.opens >= before + 2, 'the mailbox is read afresh');
    await sleep(30);
    assert.equal(rec(), undefined, 'leaving the tab does not make the old card new');

    // (d) the APP goes to the background and comes back
    before = phone.opens;
    await phone.engine.setForeground(false);
    await phone.engine.setForeground(true);
    await until(() => phone.opens >= before + 2, 'read afresh once more');
    await sleep(30);
    assert.equal(rec(), undefined, 'nor does leaving the app');
    assert.equal(info().ack, null);

    // (e) the tablet's OWN next word is newer than anything it said before, and is taken
    await tab.engine.setForeground(true);
    await until(() => rec() && rec().rec.name === 'הטאבלט של נועם', 'its card, under the name it has');
    w.advance(TICK_MS); w.tickAll();
    await until(() => rec().online && info().ack && info().ack.st === 'released', 'and its status: released, as it was');
  } finally { await w.down(); }
});

test('watch() and unwatch(): the LAST call wins — a tab closed while the engine was still starting is not watched', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    await up(tab);
    const phone = w.device({ key: fam.key, model: 'Phone' });
    const pubLooks = () => w.db.log.filter((e) => e.method === 'GET' && e.path.endsWith(`/f/${fam.fid}/pub.json`)).length;

    // the parent opens the remote tab and leaves it at once — before the engine has even
    // read its own store
    const opening = phone.engine.watch();
    phone.engine.unwatch();
    await opening;
    await phone.engine.setRole('parent');
    await phone.engine.setForeground(true);
    await until(() => phone.engine.state().clock, 'the phone is up');
    // forty seconds: more than one lease round
    for (let i = 0; i < 20; i++) { w.advance(TICK_MS); w.tickAll(); await sleep(3); }
    assert.equal(pubLooks(), 0, 'the family\'s shared half is read for a tab that was closed');
    assert.equal(w.puts('/watch'), 0, 'and "I am watching" is written to the tablet');
    assert.equal(tab.engine.state().leased, false, 'so the tablet publishes for a screen nobody is looking at');

    // the other order is the other answer: closed, then opened
    phone.engine.unwatch();
    await phone.engine.watch();
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'opened again, it watches');
    // (the tablet learns of the lease from its own inbox — a moment after the phone wrote it)
    await until(() => tab.engine.state().leased, 'and the tablet knows somebody is looking');
  } finally { await w.down(); }
});

test('"I am watching" is said again on the clock a session MEASURED (hello): the lease stamped before the answer is not left standing for half a minute', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    await up(tab);
    // a phone whose wall clock runs five minutes ahead — and whose first clock answer of
    // the session is slow to arrive
    let arrive;
    const slow = new Promise((res) => { arrive = res; });
    const fetchImpl = async (url, opts) => { if (String(url).includes('/clk.json')) await slow; return w.fetch(url, opts); };
    const phone = w.device({ key: fam.key, model: 'Phone', skew: 5 * MIN, fetchImpl });
    await up(phone, { role: 'parent', watch: true });
    await until(() => w.puts('/watch') >= 1, 'a lease goes out on the clock the phone woke up with');
    await sleep(20);
    assert.equal(phone.engine.state().clock, false, '(the session has not measured its clock yet)');
    assert.equal(tab.engine.state().leased, false, 'stamped five minutes ahead: the tablet does not take it for a live lease');

    // the answer arrives — and NO time passes: the next lease round is half a minute away
    arrive();
    await until(() => phone.engine.state().clock, 'measured');
    await until(() => tab.engine.state().leased, 'said again at once, on the measured clock');
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'and the tablet answers with its status');
  } finally { await w.down(); }
});

test('what a database once left OPEN may still hold — a branch shaped like an array, keys named like an object\'s insides, a number where a branch belongs — is survived, and cleaned', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const tid = tab.id();
    const inbox = fam.P.inbox(tid);
    const junk = { n: 'N'.repeat(16), c: 'junk' };
    const deleted = () => w.db.log
      .filter((e) => e.method === 'DELETE' && e.path.includes(`/to/${tid}/cmd/`))
      .map((e) => decodeURIComponent(e.path.split('/cmd/')[1].replace(/\.json$/, '')));

    // (a) keys that are all small integers: the database hands the whole branch back as an ARRAY
    await tab.engine.setForeground(false);
    for (const k of ['0', '1', '3']) w.db.set(`${inbox}/cmd/${k}`, junk);
    const rendered = (await w.stranger().get(`${inbox}/cmd`)).data;
    assert.ok(Array.isArray(rendered) && rendered.length === 4 && rendered[2] === null, 'rendered as the real database renders it');
    await tab.engine.setForeground(true);
    await until(() => !inboxCmds(w, fam, tab), 'it is read as the branch it is, and cleaned');
    assert.deepEqual(deleted().sort(), ['0', '1', '3'], 'by key, one request each');

    // (b) names that are properties of every JavaScript object
    await tab.engine.setForeground(false);
    const seenBefore = deleted().length;
    const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];
    for (const k of names) w.db.set(`${inbox}/cmd/${k}`, junk);
    const real = await phone.engine.send(tid, 'pause');
    const receipts = acksBy(w, tab);
    await tab.engine.setForeground(true);
    await until(() => sentOf(phone, real.cmdId).state === 'done', 'the real command beside them runs');
    assert.equal(sentOf(phone, real.cmdId).ack.ok, true);
    await until(() => !inboxCmds(w, fam, tab), 'and they go the way of all noise');
    assert.deepEqual(deleted().slice(seenBefore).sort(), [...names, real.cmdId].sort());
    assert.equal(acksBy(w, tab) - receipts, 1, 'ONE receipt: for the command');
    assert.equal(tab.ran.length, 1);
    assert.equal(Object.keys(tab.persisted().fam.seen).some((k) => names.includes(k)), false, 'none of them was remembered as a command');
    assert.equal(Object.prototype.n, undefined, 'and nothing leaked into Object.prototype');
    assert.equal(Object.prototype.c, undefined);

    // (c) a NUMBER where the commands belong. The shipped rules cannot refuse this one: a
    //     write at a level that has no rule of its own is judged by no rule at all. It is
    //     worth exactly a delete — and the next command simply replaces it.
    w.db.set(`${inbox}/cmd`, 5);
    await sleep(20);
    assert.equal(tab.engine.state().live, true);
    assert.equal((await sendAndWait(phone, tab, 'resume')).ack.ok, true);
    assert.equal(tab.ran.length, 2);

    // (d) …and the same over the family's whole shared half: every card and status is gone.
    //     The phone shows an empty list and nothing breaks; a device is back with its next session.
    w.db.set(fam.P.pub, 5);
    await until(() => phone.engine.listDevices().length === 0, 'the list empties');
    assert.equal(phone.engine.state().pubSynced, true);
    w.tickAll();
    await sleep(10);
    await tab.engine.setForeground(false);
    await tab.engine.setForeground(true);
    await until(() => phone.engine.listDevices().some((x) => x.id === tid && x.online), 'the tablet is back');
    assert.equal((await sendAndWait(phone, tab, 'ping')).ack.ok, true);
  } finally { await w.down(); }
});

test('a standing request stamped AHEAD of the clock waits its time — it is neither applied early nor thrown away', async () => {
  const { w, fam, tab, phone } = await pair();
  try {
    const tid = tab.id();
    // sealed by a family device whose own estimate of the clock ran ten minutes ahead
    const ahead = makeWant('dim', { pct: 30 }, { at: w.T + 10 * MIN, from: phone.id() });
    await w.stranger().put(fam.P.want(tid, 'dim'), await rc.seal(fam.encKey, aadFor('want', tid, 'dim'), ahead));
    await sendAndWait(phone, tab, 'ping');
    assert.equal(tab.wants.length, 0, 'not applied early');
    assert.equal(tab.persisted().fam.wantAt.dim, undefined, 'and not consumed: "the newest request acted on" is untouched');

    // it is looked at again without any new event — once a tick, not in a spin
    tab.opens = 0;
    for (let i = 0; i < 5; i++) { w.advance(TICK_MS); tab.engine.tick(); await sleep(4); }
    assert.equal(tab.wants.length, 0);
    assert.equal(tab.opens, 5, 'one look per tick');

    const due = ahead.at - L.MAX_FUTURE_MS; // inside the tolerance every stamp is given
    w.advance(due - w.T - TICK_MS); tab.engine.tick();
    await sleep(10);
    assert.equal(tab.wants.length, 0, 'two seconds short of it: still waiting');
    w.advance(TICK_MS); tab.engine.tick();
    await until(() => tab.wants.length === 1, 'applied when the clock reaches it');
    assert.equal(tab.wants[0].plan.pct, 30);
    await until(() => tab.persisted().fam.wantAt.dim === ahead.at, 'and now it is the newest request acted on');
    const looks = tab.opens;
    for (let i = 0; i < 3; i++) { w.advance(TICK_MS); tab.engine.tick(); await sleep(4); }
    assert.equal(tab.opens, looks, 'after which it is not looked at again');

    // …and a node that is not an envelope at all is not handed to the opener — not once.
    // Somebody who knows the address can write a bare value where a request belongs, and
    // by every other measure it is "news": the envelope that was remembered is gone from
    // under it.
    w.db.set(fam.P.want(tid, 'dim'), 5);
    for (let i = 0; i < 3; i++) { w.advance(TICK_MS); tab.engine.tick(); await sleep(4); }
    assert.equal(tab.opens, looks, 'a bare value where a request belongs is never opened');
    assert.equal(tab.wants.length, 1, 'nor applied');
    assert.equal(tab.engine.state().live, true);
    assert.equal((await sendAndWait(phone, tab, 'ping')).ack.ok, true, 'and the tablet goes on answering');
  } finally { await w.down(); }
});

test('the clock is asked for sparingly: once in ten minutes, one probe at a time, never on a dead session\'s word — and trouble starts from the fast pace again', async () => {
  const isClock = (u) => u.includes('/clk.json');

  // (a) a measured clock is checked again after ten minutes — not before, and not for ever
  //     after. And every measurement is what the wall clock is held against from then on:
  //     a drift too small to be a "set" does not add up to one.
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const asked = net.count(isClock);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      await up(tab);
      await until(() => tab.engine.state().clock, 'measured');
      assert.equal(asked.hits, 1);
      for (let i = 0; i < 18; i++) { w.advance(30 * 1000); tab.engine.tick(); await sleep(2); }
      assert.equal(asked.hits, 1, 'nine minutes: not asked again');
      tab.skew = -1500; // the network nudged the wall clock: far too little to be somebody setting it
      w.advance(61 * 1000); tab.engine.tick();
      await until(() => asked.hits === 2 && tab.engine.state().offset === 1500, 'past ten minutes: once — and the drift is absorbed');
      for (let i = 0; i < 3; i++) { w.advance(30 * 1000); tab.engine.tick(); await sleep(2); }
      assert.equal(asked.hits, 2, 'and not again for another ten');
      tab.skew = -2500; // one second more: 2.5 s since the session began, ONE since the last measurement
      assert.equal(tab.engine.state().clock, true, 'held against the last measurement, that is no jump');
      assert.equal(tab.engine.state().offset, 1500);
      await sleep(10);
      assert.equal(asked.hits, 2, 'and no probe is spent on it');
    } finally { await w.down(); }
  }

  // (b) the very FIRST measurement of the process, with the clock set under it: there is
  //     nothing yet to hold the wall clock against, so the answer that could not be used
  //     is simply taken again by the next tick
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const held = net.hold(isClock);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      await tab.engine.init();
      await tab.engine.setForeground(true);
      await until(() => held.hits === 1 && tab.engine.state().live, 'measuring; the stream is open');
      tab.skew = 5000; // set while the probe is on the wire
      held.release();
      await sleep(20);
      assert.equal(tab.engine.state().clock, false, 'an answer that straddles two clocks describes neither');
      assert.equal(held.hits, 1);
      w.advance(TICK_MS); tab.engine.tick();
      await sleep(20);
      assert.equal(held.hits, 2, 'taken again by the very next tick — not after a retry pause');
      assert.equal(tab.engine.state().clock, true);
      assert.equal(tab.engine.state().offset, -5000);

      // (c) …and while a probe is on the wire, however long, it is not asked a second time
      await tab.engine.setForeground(false);
      held.on = false;
      const slow = net.hold(isClock);
      await tab.engine.setForeground(true);
      await until(() => slow.hits === 1, 'measuring');
      for (let i = 0; i < 5; i++) { w.advance(4000); tab.engine.tick(); await sleep(3); }
      assert.equal(slow.hits, 1, 'twenty seconds on the wire: still the one probe');
      slow.release();
      await sleep(20);
      assert.equal(tab.engine.state().clock, false, 'twenty seconds is no round trip to take a clock from');
      w.advance(TICK_MS); tab.engine.tick();
      await until(() => tab.engine.state().clock, 'taken again');
      assert.equal(slow.hits, 2);
    } finally { await w.down(); }
  }

  // (d) a probe sent by a session that has since ENDED answers into the next one: it is
  //     not this session's measurement, and does not make it one
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      let which = 0;
      const first = net.hold((u) => which === 1 && isClock(u));
      const second = net.hold((u) => which === 2 && isClock(u));
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      await up(tab);
      await until(() => tab.engine.state().clock, 'measured');
      await tab.engine.setForeground(false);
      which = 1;
      await tab.engine.setForeground(true);
      await until(() => first.hits === 1, 'a session is measuring');
      await tab.engine.setForeground(false); // …and ends before the answer
      which = 2;
      await tab.engine.setForeground(true);
      await until(() => second.hits === 1, 'the next session is measuring too');
      which = 0;
      first.release(); // the FIRST session's answer arrives now
      await sleep(30);
      assert.equal(tab.engine.state().clock, false, 'this session has not measured anything yet');
      w.advance(4000); tab.engine.tick();
      await sleep(10);
      assert.equal(first.hits + second.hits, 2, 'and its own probe is still the one on the wire');
      second.release();
      await until(() => tab.engine.state().clock, 'its own answer is what counts');
    } finally { await w.down(); }
  }

  // (e) the network comes back to a device whose clock IS measured: no probe is spent on it
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const asked = net.count(isClock);
      const tab = w.device({ key: fam.key, model: 'Tablet' });
      const phone = w.device({ key: fam.key, model: 'Phone', fetchImpl: net.fetchImpl });
      await up(tab);
      await up(phone, { role: 'parent', watch: true });
      await until(() => phone.engine.state().clock && phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'measured, and watching');
      const probes = asked.hits;
      w.advance(MIN);
      const down = net.fail((u, m) => m !== 'GET'); // every write dies; the streams stay up
      assert.equal((await phone.engine.send(tab.id(), 'ping')).ok, false);
      assert.equal(phone.engine.state().link, 'offline');
      down.on = false;
      assert.equal((await phone.engine.send(tab.id(), 'ping')).ok, true);
      assert.equal(phone.engine.state().link, 'online');
      await sleep(20);
      assert.equal(asked.hits, probes, 'the clock it has is still the clock');
    } finally { await w.down(); }
  }

  // (f) the retries thin out while the trouble lasts (3 s, 6, 12, 24, then every half
  //     minute) — and a measurement that SUCCEEDS forgives all of it, as does a new
  //     session: the next trouble starts from three seconds again
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      await up(tab);
      await until(() => tab.engine.state().clock, 'measured');
      const refused = net.refuse(isClock, 503); // the database answers the probe with an error; the link itself is fine
      const step = async (ms) => { w.advance(ms); tab.engine.tick(); await sleep(8); };
      tab.skew = 5 * MIN; // the clock is set: unmeasured, and asked for at once
      assert.equal(tab.engine.state().clock, false);
      await until(() => refused.hits === 1, 'asked at once');
      await sleep(8);
      await step(6000);
      assert.equal(refused.hits, 2, 'again after six seconds');
      await step(12000);
      assert.equal(refused.hits, 3, 'then twelve');
      refused.on = false;
      await step(24000);
      await until(() => tab.engine.state().clock, 'measured at last');
      assert.equal(tab.engine.serverNow(), w.T);

      refused.on = true;
      tab.skew = 10 * MIN;
      assert.equal(tab.engine.state().clock, false);
      await until(() => refused.hits === 4, 'asked at once');
      await sleep(8);
      await step(4000);
      assert.equal(refused.hits, 4, 'not on every tick');
      await step(2000);
      assert.equal(refused.hits, 5, 'six seconds after the last try — not half a minute: the earlier trouble was forgiven');
      await step(12000);
      assert.equal(refused.hits, 6);

      await tab.engine.setForeground(false);
      await tab.engine.setForeground(true);
      await until(() => refused.hits === 7, 'a new session asks at once');
      await sleep(8);
      await step(6000);
      assert.equal(refused.hits, 8, 'and again six seconds later: it does not inherit the last session\'s pace');
    } finally { await w.down(); }
  }

  // (g) a database that REFUSES the probe (the rules deny it) while everything else
  //     answers: the probe is not asked again after every other exchange — it thins out
  //     exactly as it does on a dead network
  {
    const w = world();
    try {
      const fam = await family();
      const net = wire(w);
      const denied = net.refuse(isClock, 403);
      const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
      w.db.streamStatus = 503; // no streams here: the tablet polls, and every poll ANSWERS
      await tab.engine.init();
      await tab.engine.setForeground(true);
      await until(() => denied.hits === 1, 'the probe is refused');
      for (let i = 0; i < 90; i++) { w.advance(TICK_MS); tab.engine.tick(); await sleep(2); }
      assert.equal(tab.engine.state().mode, 'poll');
      assert.equal(tab.engine.state().live, true, 'the polls are answered');
      const at = [...new Set(denied.times)].map((t) => (t - T0) / 1000);
      assert.deepEqual(at, [0, 6, 18, 42, 72, 102, 132, 162], 'three minutes of answered polls: the probe keeps its own pace');
      assert.equal(tab.engine.state().clock, false);
      assert.equal(w.db.log.filter((e) => e.method !== 'GET').length, 0, 'and the device stays silent');
    } finally { await w.down(); }
  }
});

test('a device that leaves the family cleans up AFTER what it still has on the wire — a write that lands late leaves no trace', async () => {
  const w = world();
  try {
    const fam = await family();
    const net = wire(w);
    const d = w.device({ key: fam.key, model: 'Tab', fetchImpl: net.fetchImpl });
    await up(d);
    const id = d.id();
    await until(() => getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', id]) && getAt(w.db.dump(), ['f', fam.fid, 'pub', 'stat', id]), 'registered');
    const deletes = () => w.db.log.filter((e) => e.method === 'DELETE').length;
    const before = deletes();
    // the parent renames the device — and that write is still on the wire when the family
    // switches the feature off (the key arrives empty with the next settings sync)
    const held = net.hold((u, m) => m !== 'GET' && u.includes('/pub/dev/'));
    const naming = d.engine.setName('הטאבלט בסלון');
    await until(() => held.hits === 1, 'the new card is on the wire');
    d.key = '';
    assert.equal(await d.engine.refreshKey(), true);
    assert.equal(d.engine.state().phase, 'off');
    await sleep(30);
    assert.equal(deletes(), before, 'nothing is deleted yet: a delete that overtook the write would leave exactly the trace it was sent to remove');
    held.release();
    await naming;
    await until(() => deletes() === before + 4, 'registry card, status, receipts, inbox — after the write has landed');
    await sleep(20);
    assert.equal(getAt(w.db.dump(), ['f', fam.fid]), null, 'nothing of it is left in the mailbox');
  } finally { await w.down(); }
});

test('what the store holds is never trusted to name a path, an answer or a device — saved junk is dropped when the app starts', async () => {
  const w = world();
  try {
    const fam = await family();
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await up(phone, { role: 'parent', watch: true });
    await until(() => getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', phone.id()]), 'the family has a device');
    const me = L.newDeviceId();
    const known = newCmdId(w.T - 1000);
    const unknown = newCmdId(w.T - 2000);
    const kv = new Map([['remote:state', JSON.stringify({
      v: 1, deviceId: me, role: 'controlled', name: '', offset: 0,
      fam: {
        tag: fam.fid.slice(0, 16), seen: { [known]: w.T - 1000 }, recent: {}, floor: 0,
        // receipts "still owed": a path, a name out of every object's insides, an id this
        // device never judged, and an answer that is not one
        res: { '../../../pub': 'ok', constructor: 'ok', [unknown]: 'ok', [known]: 7 },
        wantAt: {}, wantSt: {}, outbox: []
      }
    })]]);
    const tab = w.device({ key: fam.key, model: 'Tablet', kv });
    const before = w.db.log.length;
    await up(tab);
    assert.equal(tab.id(), me, 'the same device');
    await until(() => tab.engine.state().clock && phone.engine.listDevices().some((x) => x.id === me && x.online), 'up, and seen');
    await sleep(30);
    const since = w.db.log.slice(before);
    assert.deepEqual(since.filter((e) => e.method === 'DELETE').map((e) => e.path), [], 'nothing is deleted on the word of a saved blob');
    assert.equal(since.filter((e) => e.method === 'PUT' && e.path.includes('/pub/ack/')).length, 0, 'and nothing is answered on it');
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', phone.id()]), 'the family\'s shared half is where it was');
    assert.deepEqual(tab.persisted().fam.res, {}, 'the junk is gone from the disk as well');
    assert.equal((await sendAndWait(phone, tab, 'ping')).ack.ok, true);

    // a device identity is only ever MINTED: one of another shape is not adopted
    for (const odd of ['c' + 'a'.repeat(20), 'x' + '1'.repeat(19), 'd' + '1'.repeat(18), 'D' + '1'.repeat(19), '../' + 'd'.repeat(17), 7, null]) {
      const store = new Map([['remote:state', JSON.stringify({ v: 1, deviceId: odd, role: 'controlled', name: '', offset: 0, fam: {} })]]);
      const dev = w.device({ key: fam.key, model: 'Odd', kv: store });
      await dev.engine.init();
      assert.match(dev.id(), /^d[0-9a-z]{19}$/, String(odd));
      assert.notEqual(dev.id(), odd);
    }
  } finally { await w.down(); }
});

test('a connection that HELD is reconnected in a second, every time; a server that is merely QUIET gets a longer leash — and a connect that fails outright is "no network"', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    await up(tab);
    await until(() => tab.engine.state().clock, 'measured');
    const streamTries = () => w.db.log.filter((e) => e.path.includes(`/to/${tab.id()}.json`) && e.headers.accept).length;
    assert.equal(streamTries(), 1);

    // (a) a stream that held for half a minute and dropped — four times over. Each drop is
    //     a NEW story: the wait before reconnecting does not grow, and nothing is counted
    //     towards "this path cannot hold a stream"
    for (let i = 0; i < 4; i++) {
      w.advance(STABLE_OPEN_MS + 1000);
      w.db.dropStreams();
      await until(() => !tab.engine.state().live, 'cut #' + (i + 1));
      w.advance(1500); tab.engine.tick();
      await sleep(15);
      assert.equal(streamTries(), 2 + i, 'asked for again a second and a half later (#' + (i + 1) + ')');
      await until(() => tab.engine.state().live, 'open again');
    }
    assert.equal(tab.engine.state().mode, 'sse');

    // (b) a server that sends no keep-alives at all (this emulator, here): the stream
    //     opens, says nothing for a minute and a half, and the watchdog gives up on it.
    //     That is the watchdog's impatience, not a dead connection — so it waits twice as
    //     long the next time, and twice again, up to ten minutes
    const quiet = async (ms) => {
      w.advance(ms);
      assert.equal(tab.timers.fire(ms), true, `the watchdog gives up after ${ms / 1000} s of silence`);
      await until(() => !tab.engine.state().live, 'given up');
      w.advance(1500); tab.engine.tick();
      await until(() => tab.engine.state().live, 'open again');
    };
    await quiet(90 * 1000);
    assert.equal(tab.timers.fire(90 * 1000), false, 'the next watchdog is not set for a minute and a half…');
    await quiet(180 * 1000); // …but for three
    await quiet(360 * 1000);
    assert.equal(tab.timers.fire(720 * 1000), false, 'and there is a ceiling');
    await quiet(600 * 1000);
    await quiet(600 * 1000);
    assert.equal(tab.engine.state().mode, 'sse', 'none of which is "a path that cannot hold a stream"');

    // (c) the network goes while nobody is asking anything of it: an unwatched tablet makes
    //     no request of its own, so the stream that cannot be opened is what says so
    assert.equal(tab.engine.state().link, 'online');
    w.advance(STABLE_OPEN_MS + 1000);
    w.db.offline = true;
    w.db.dropStreams();
    await until(() => !tab.engine.state().live, 'cut');
    assert.equal(tab.engine.state().link, 'online', 'a stream that ends says nothing about the network yet');
    w.advance(1500); tab.engine.tick();
    await until(() => tab.engine.state().link === 'offline', 'the reconnect that fails is the news');
    assert.deepEqual(L.linkText(tab.engine.state()), { text: 'אין חיבור לאינטרנט', kind: 'warn' });
    w.db.offline = false;
    w.advance(2500); tab.engine.tick();
    await until(() => tab.engine.state().live && tab.engine.state().link === 'online', 'back');
  } finally { await w.down(); }
});

test('a tablet that can only POLL, flooded: it does not read "connected" over an inbox it cannot read, an emptying that did not help does not start the looks from five seconds again — and the flood\'s end is the end of the thinning', async () => {
  const w = world();
  try {
    const fam = await family();
    const tab = w.device({ key: fam.key, model: 'Tablet' });
    const stranger = w.stranger();
    w.db.streamStatus = 503; // no stream is ever granted here
    await tab.engine.init();
    await tab.engine.setForeground(true);
    for (let i = 0; i < 40 && tab.engine.state().mode !== 'poll'; i++) { w.advance(1000); tab.engine.tick(); await sleep(3); }
    assert.equal(tab.engine.state().mode, 'poll');
    w.advance(POLL_MS); tab.engine.tick();
    await until(() => tab.engine.state().live && tab.engine.state().clock, 'polling, and answered');
    const tid = tab.id();
    const big = { n: 'N'.repeat(16), c: 'x'.repeat(6000) };
    const flood = async (n, from) => {
      for (let i = from; i < from + n; i++) {
        assert.equal((await stranger.put(fam.P.cmd(tid, 'c' + '0'.repeat(9) + String(i).padStart(11, '0')), big)).ok, true);
      }
    };
    const looks = () => w.db.log.filter((e) => e.method === 'GET' && e.path.endsWith(`/to/${tid}.json`) && !e.headers.accept).length;
    const purges = () => w.db.log.filter((e) => e.method === 'DELETE' && e.path.endsWith(`/to/${tid}/cmd.json`)).length;

    await flood(100, 0); // 600 KB: past what a poll will take
    tab.opens = 0;
    w.advance(POLL_MS + 1000); tab.engine.tick();
    await until(() => tab.engine.state().flood && purges() === 1, 'the poll that cannot be read: flooded, and emptied');
    assert.equal(tab.engine.state().live, false, 'an inbox that cannot be read is not a live connection');
    assert.deepEqual(L.linkText(tab.engine.state()), { text: 'תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד', kind: 'err' });
    assert.equal(tab.opens, 0, 'not one envelope of it was opened');

    // …and it is flooded again at once. The look that follows the emptying finds that it
    // did not help — and the looks go on thinning out from where they were (the gap was
    // ten seconds by then), not from five seconds again
    await flood(100, 1000);
    const start = w.T;
    const at = [];
    let seen = looks();
    for (let i = 0; i < 31; i++) {
      w.advance(TICK_MS); tab.engine.tick(); await sleep(4);
      if (looks() > seen) { seen = looks(); at.push((w.T - start) / 1000); }
    }
    assert.deepEqual(at, [2, 22, 62], 'a minute of it: three looks, 20 s and then 40 s apart');
    await until(() => purges() === 2, 'a minute after the first emptying: the second');

    // this time nothing floods it again: the look after the emptying can be read, and the
    // tablet is back to a look every few seconds — not one every eighty
    w.advance(TICK_MS); tab.engine.tick();
    await until(() => !tab.engine.state().flood && tab.engine.state().live, 'readable');
    const back = looks();
    for (let i = 0; i < 15; i++) { w.advance(TICK_MS); tab.engine.tick(); await sleep(4); }
    assert.equal(looks() - back, 5, 'thirty seconds: a poll every six (the tick is two)');
    assert.equal(tab.engine.state().mode, 'poll');
    assert.equal(tab.opens, 0);

    // and a command sent now is picked up by the next of them
    const id = newCmdId(w.T);
    const cmd = makeCommand('pause', null, { at: w.T, from: L.newDeviceId() });
    await stranger.put(fam.P.cmd(tid, id), await rc.seal(fam.encKey, aadFor('cmd', tid, id), cmd));
    w.advance(POLL_MS + 1000); tab.engine.tick();
    await until(() => tab.ran.length === 1, 'run');
  } finally { await w.down(); }
});

test('coming forward: a card the network swallowed is written the moment the network is said to be back — and receipts nobody collected are swept, whatever they are named', async () => {
  const w = world();
  try {
    const fam = await family();
    const net = wire(w);
    // (a) the card
    const noCard = net.fail((u, m) => m !== 'GET' && u.includes('/pub/dev/'));
    const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
    await tab.engine.init();
    await tab.engine.setForeground(true);
    await until(() => noCard.hits >= 2 && tab.engine.state().clock && tab.engine.state().live, 'measured and listening — but the card was lost on the way');
    await sleep(20);
    assert.equal(w.puts('/pub/dev/'), 0);
    assert.equal(w.puts('/pub/stat/'), 0, 'and nothing follows a card that was not written');
    noCard.on = false;
    tab.engine.kick(); // (no time has passed, and nobody ticked)
    await until(() => w.puts('/pub/dev/') === 1 && w.puts('/pub/stat/') === 1, 'card + "I am here"');

    // (b) the sweep of its own receipts, which every coming-forward ends with
    const tid = tab.id();
    await tab.engine.setForeground(false);
    const stranger = w.stranger();
    const junk = { n: 'N'.repeat(16), c: 'junk' };
    const stale = newCmdId(w.T - 11 * MIN); // a receipt whose sender never came back for it
    const fresh = newCmdId(w.T - MIN); // one that may still be collected
    const zero = 'c' + '0'.repeat(9) + 'x'.repeat(11); // named like a command, with no time in it at all
    for (const id of [stale, fresh, zero]) assert.equal((await stranger.put(fam.P.ack(tid, id), junk)).ok, true, 'well named: admitted');
    w.db.set(`${fam.P.acks(tid)}/-not-an-id`, junk); // what a database once left open may still hold
    const gone = () => w.db.log.filter((e) => e.method === 'DELETE' && e.path.includes(`/pub/ack/${tid}/`))
      .map((e) => decodeURIComponent(e.path.split(`/pub/ack/${tid}/`)[1].replace(/\.json$/, '')));
    await tab.engine.setForeground(true);
    await until(() => gone().length >= 3, 'swept');
    await sleep(20);
    assert.deepEqual(gone().sort(), ['-not-an-id', stale, zero].sort(), 'what is old — and what has no age at all');
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'pub', 'ack', tid, fresh]), 'the recent one is left for its sender');

    // …in batches too: a branch somebody filled costs fifty deletes a session, not a burst
    await tab.engine.setForeground(false);
    for (let i = 0; i < 60; i++) w.db.set(`${fam.P.acks(tid)}/c${'0'.repeat(9)}${String(i).padStart(11, '0')}`, junk);
    const before = gone().length;
    await tab.engine.setForeground(true);
    await until(() => gone().length >= before + 50, 'the first fifty');
    await sleep(20);
    assert.equal(gone().length, before + 50);
    await tab.engine.setForeground(false);
    await tab.engine.setForeground(true);
    await until(() => gone().length >= before + 60, 'the rest, with the next session');
    await sleep(20);
    assert.equal(gone().length, before + 60);
    assert.ok(getAt(w.db.dump(), ['f', fam.fid, 'pub', 'ack', tid, fresh]), 'still left alone');
  } finally { await w.down(); }
});

test('a standing request cut off by "this is a parent\'s device" is not lost: a child\'s device again, it is applied — and what the first attempt finally answers corrects nothing', async () => {
  const { w, tab, phone } = await pair();
  try {
    const tid = tab.id();
    const info = () => phone.engine.wantInfo(tid, 'dim');
    let first;
    tab.wantRespond = () => new Promise((res) => { first = res; });
    const r = await phone.engine.setWant(tid, 'dim', { pct: 40 });
    await until(() => tab.wants.length === 1, 'the tablet is applying it');
    // a parent, holding the tablet, marks it as their own while the app is still at it
    await tab.engine.setRole('parent');
    assert.equal(tab.timers.fire(10 * 1000), true, 'the engine stops waiting for the app');
    await sleep(20);
    assert.equal(tab.persisted().fam.wantAt.dim, undefined, 'nothing was recorded: the pass ended with the role');
    assert.equal(info().settled, false);
    // …and thinks again
    tab.wantRespond = () => ({ ok: true });
    await tab.engine.setRole('controlled');
    await until(() => tab.wants.length === 2, 'the request is still in the inbox — and is applied');
    await until(() => info().settled && info().ack.st === 'applied', 'the phone is told');
    assert.equal(L.wantText(info()).text, 'בוצע ✓✓');
    assert.equal(tab.persisted().fam.wantAt.dim, r.at);
    // the application that was cut off answers at last — with a refusal
    first({ ok: false, code: 'native' });
    await sleep(30);
    assert.equal(tab.persisted().fam.wantSt.dim, 'applied', 'the word on record was never "slow": there is nothing of its to correct');
    assert.equal(info().ack.st, 'applied');
  } finally { await w.down(); }
});

test('what the app answers is not trusted to be an answer: a failure is never "done", and a word nobody knows is "error" — on the phone, and on disk', async () => {
  const w = world();
  try {
    const fam = await family();
    const net = wire(w);
    const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await up(tab);
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.listDevices().some((x) => x.id === tab.id() && x.online), 'the phone sees the tablet');
    await until(() => tab.engine.state().leased, 'the tablet sees the lease');
    let pct = 20;
    const answerTo = async (answer) => {
      tab.respond = () => answer;
      const ack = (await sendAndWait(phone, tab, 'volume', { pct: pct++ })).ack;
      return { ok: ack.ok, code: ack.code };
    };

    // (a) a handler that says "it failed" — and names its reason "ok", or nothing, or a
    //     word that every object answers to
    assert.deepEqual(await answerTo({ ok: false, code: 'ok' }), { ok: false, code: 'error' }, 'a failure is never reported as done');
    for (const code of [undefined, null, 7, '', 'no-such-code', 'applied', 'constructor', '__proto__', 'toString']) {
      assert.deepEqual(await answerTo({ ok: false, code }), { ok: false, code: 'error' }, String(code));
    }
    assert.deepEqual(await answerTo(null), { ok: false, code: 'error' }, 'no answer at all');
    // a refusal the catalog knows is passed on as it is; a success is a success
    assert.deepEqual(await answerTo({ ok: false, code: 'gift' }), { ok: false, code: 'gift' });
    assert.deepEqual(await answerTo({ ok: true, code: 'gift' }), { ok: true, code: 'ok' });
    // …and "done" is the handler saying exactly `true`. Anything that merely passes for it
    // — a count, a word, an object — is an answer nobody wrote, and reads as a failure.
    for (const ok of [1, 'true', 'ok', {}, []]) {
      assert.deepEqual(await answerTo({ ok }), { ok: false, code: 'error' }, 'ok: ' + JSON.stringify(ok));
    }

    // (b) the same on disk: what is kept for a receipt that could not be written is a
    //     word the next session can still say
    tab.respond = () => ({ ok: false, code: 'no-such-code' });
    const noAck = net.fail((u, m) => m !== 'GET' && u.includes('/pub/ack/'));
    const r = await phone.engine.send(tab.id(), 'volume', { pct: 90 });
    await until(() => noAck.hits >= 2, 'the receipt could not be written');
    await sleep(20);
    assert.equal(tab.persisted().fam.res[r.cmdId], 'error');
    await tab.engine.setForeground(false);
    noAck.on = false;
    await tab.engine.setForeground(true);
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'paid by the next session');
    assert.deepEqual({ ok: sentOf(phone, r.cmdId).ack.ok, code: sentOf(phone, r.cmdId).ack.code }, { ok: false, code: 'error' });

    // (c) a standing request's word is held to the same: "refused", with a word that means
    //     done — or that the lock ended on the device — is "error"
    const info = () => phone.engine.wantInfo(tab.id(), 'dim');
    let max = 40;
    for (const code of ['applied', 'ok', 'released', 'no-such-code', undefined]) {
      tab.wantRespond = () => ({ ok: false, code });
      w.advance(1000);
      const asked = await phone.engine.setWant(tab.id(), 'dim', { pct: max++ });
      await until(() => info().ack && info().ack.at === asked.at, 'the tablet answered');
      assert.equal(info().ack.st, 'error', String(code));
      assert.equal(L.wantText(info()).text, 'לא בוצע — ' + L.ACK_CODES.error);
    }
    // "applied" is the handler saying exactly `true`, here too
    for (const ok of [1, 'true', {}]) {
      tab.wantRespond = () => ({ ok });
      w.advance(1000);
      const asked = await phone.engine.setWant(tab.id(), 'dim', { pct: max++ });
      await until(() => info().ack && info().ack.at === asked.at, 'the tablet answered');
      assert.equal(info().ack.st, 'error', 'ok: ' + JSON.stringify(ok));
    }
    tab.wantRespond = () => ({ ok: false, code: 'native' });
    w.advance(1000);
    const last = await phone.engine.setWant(tab.id(), 'dim', { pct: 60 });
    await until(() => info().ack && info().ack.at === last.at, 'answered');
    assert.equal(info().ack.st, 'native', 'a refusal the catalog knows is said in its own words');
  } finally { await w.down(); }
});

test('a device\'s own stamps never go back — a session that measured the clock better than the last is still believed; the same stamp twice is taken; names that are not a device\'s are not opened; and a registry somebody filled is SAID', async () => {
  const w = world();
  try {
    const fam = await family();
    const net = wire(w);
    const isClock = (u) => u.includes('/clk.json');
    const phone = w.device({ key: fam.key, model: 'Phone' });
    await up(phone, { role: 'parent', watch: true });
    await until(() => phone.engine.state().pubSynced && phone.engine.state().clock, 'the phone is up');
    const tab = w.device({ key: fam.key, model: 'Tablet', fetchImpl: net.fetchImpl });
    const rec = () => phone.engine.listDevices().find((x) => x.id === tab.id());

    // (a) session 1 measures the clock over a slow, lopsided link: eight seconds on the
    //     way out, none on the way back. Its estimate is four seconds AHEAD — and so is
    //     every stamp it writes
    const slow = net.hold(isClock);
    await tab.engine.init();
    await tab.engine.setForeground(true);
    await until(() => slow.hits === 1, 'measuring');
    w.advance(8000);
    slow.release();
    slow.on = false;
    await until(() => tab.engine.state().clock && rec() && rec().online, 'up, and seen');
    assert.equal(tab.engine.state().offset, 4000);
    assert.ok(rec().stat.at > w.T, 'its "I am here" claims a time that has not come');
    // it goes to the background and comes straight back; THIS session's measurement is
    // exact — four seconds behind everything the last one wrote
    await tab.engine.setForeground(false);
    await until(() => rec().stat.fg === false, 'the goodbye');
    const goodbye = rec().stat.at;
    const card = rec().rec.at;
    assert.ok(goodbye > w.T && card > w.T);
    await tab.engine.setForeground(true);
    await until(() => tab.engine.state().clock, 'measured again');
    assert.equal(tab.engine.state().offset, 0);
    await until(() => rec().online, 'the phone sees it back AT ONCE — its new "I am here" is not taken for an old one put back');
    assert.ok(rec().stat.at > goodbye, 'stamped after the goodbye, whatever the clock says now');
    await until(() => rec().rec.at > card, 'and so is its card');
    // …and a new name reaches the phone in this session too
    await tab.engine.setName('הטאבלט של נועם');
    await until(() => rec().rec.name === 'הטאבלט של נועם', 'renamed');
    await sleep(30);

    // (b) the same stamp twice is not "older": it is taken
    const stranger = w.stranger();
    const statPath = fam.P.stat(tab.id());
    const plain = await rc.open(fam.encKey, aadFor('stat', tab.id()), (await stranger.get(statPath)).data);
    assert.equal(plain.at, rec().stat.at);
    assert.notEqual(rec().stat.vol, 33);
    assert.equal((await stranger.put(statPath, await rc.seal(fam.encKey, aadFor('stat', tab.id()), { ...plain, vol: 33 }))).ok, true);
    await until(() => rec().stat.vol === 33, 'taken');

    // (c) names that are not a device's are not even opened — a branch named like a
    //     command, or like an object's insides, is noise wherever it sits
    const junk = { n: 'N'.repeat(16), c: 'junk' };
    const odd = ['__proto__', 'constructor', 'hasOwnProperty', 'c' + 'a'.repeat(20), 'x' + '1'.repeat(19), 'd' + '1'.repeat(18), 'D' + '1'.repeat(19)];
    const listed = phone.engine.listDevices().map((x) => x.id).sort();
    assert.equal(listed.length, 2);
    phone.opens = 0;
    for (const k of odd) { w.db.set(`${fam.P.pub}/dev/${k}`, junk); w.db.set(`${fam.P.pub}/stat/${k}`, junk); }
    await tab.engine.setName('טאבלט'); // …and one thing that IS news
    await until(() => rec().rec.name === 'טאבלט', 'the pass ran');
    await sleep(20);
    assert.equal(phone.opens, 1, 'ONE envelope was opened: the card');
    assert.deepEqual(phone.engine.listDevices().map((x) => x.id).sort(), listed);
    assert.equal(Object.prototype.n, undefined, 'and nothing leaked into Object.prototype');
    assert.equal(Object.prototype.c, undefined);
    for (const k of odd) { w.db.set(`${fam.P.pub}/dev/${k}`, null); w.db.set(`${fam.P.pub}/stat/${k}`, null); }

    // (d) more "devices" than any family has: somebody who knows the address filled the
    //     registry. The phone opens a bounded number of them — and SAYS the list cannot be
    //     trusted to be whole, instead of showing one that looks it
    const crowd = {};
    for (let i = 0; i < MAX_DEVICES + 100; i++) crowd['d' + String(i).padStart(19, '0')] = junk;
    for (const [id, own] of Object.entries(getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev']))) crowd[id] = own;
    assert.equal(Object.keys(crowd).length, MAX_DEVICES + 102);
    assert.equal(phone.engine.state().flood, false);
    phone.opens = 0;
    phone.changes.length = 0;
    w.db.set(`${fam.P.pub}/dev`, crowd);
    await until(() => phone.engine.state().flood, 'said', 6000);
    // …and a crowded registry is not a WHOLE list: a card the cut-off read did not reach must be held, never thrown away
    assert.equal(phone.engine.state().listed, false, 'a crowded registry is reported as whole — the cards it did not reach would be deleted');
    assert.deepEqual(L.linkText(phone.engine.state()), { text: 'תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד', kind: 'err' });
    assert.ok(phone.changes.includes('state'), 'and the screen is told to repaint');
    assert.ok(phone.opens > 0 && phone.opens <= MAX_DEVICES, `a bounded number of looks (${phone.opens})`);
    assert.deepEqual(phone.engine.listDevices().map((x) => x.id).sort(), listed, 'the devices it already knew stay on the list');
    // resetting the pairing empties the mailbox, and the warning goes with it
    assert.deepEqual(await phone.engine.wipeFamily(), { ok: true });
    await until(() => !phone.engine.state().flood, 'whole again');
    assert.deepEqual(phone.engine.listDevices(), []);
  } finally { await w.down(); }
});

test('state().listed: the registry was read THROUGH by this subscription — a card judges an absent device only then', async () => {
  // Field report on v1.2.0: back from the camera app or the file picker the parent's list was
  // empty for a moment while the registry read was still on its way, and a card that the empty
  // list did not name was thrown away with the recording chosen on it. "Synced" is not that
  // answer: the stream says synced BEFORE the pass has filled the view. `listed` is.
  // the cipher is slowed ON PURPOSE: the gap this flag closes is the wait for one decryption, and an
  // in-process decryption finishes between two turns of the loop below, so the gap would never be seen
  const slow = { ...rc, open: async (...a) => { await new Promise((r) => setTimeout(r, 5)); return rc.open(...a); } };
  const { w, tab, phone } = await pair({ phoneOpts: { cryptoApi: slow } });
  try {
    assert.equal(phone.engine.state().listed, true, 'a subscription that read the registry is whole');
    assert.ok(phone.engine.listDevices().some((x) => x.id === tab.id()), 'and the tablet is in the list it reads');

    // the trip to the background: the view is emptied and the subscription stops
    await phone.engine.setForeground(false);
    assert.equal(phone.engine.state().listed, false, 'in the background nothing is whole');
    assert.deepEqual(phone.engine.listDevices(), [], 'and nothing is listed');

    // back in front: a new subscription, read again from nothing
    await phone.engine.setForeground(true);
    // checked on EVERY turn of the wait, not after it: the gap this flag exists for is the moment
    // the stream says synced and the pass has not yet filled the view, and a poll that looks only
    // once the list is whole can step over it
    let whole = false;
    for (let i = 0; i < 200000 && !whole; i++) {
      if (phone.engine.state().listed) {
        whole = true;
        assert.ok(phone.engine.listDevices().some((x) => x.id === tab.id()), 'whenever the list says it is whole, it holds the tablet');
      }
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(whole, true, 'the registry read through again');
  } finally { await w.down(); }
});

test('a PAGE lock (v1.3.0) reaches the tablet as a page request for one approved site; a refused page is answered, never taken for a release; a grain the phone should not send is never sent', async () => {
  const { w, tab, phone } = await pair();
  try {
    const SITE = 'sc:0a1b2c3d';
    await phone.engine.setWant(tab.id(), 'contain', { mode: 'site', siteId: SITE, grain: 'page', durationMs: 10 * MIN });
    await until(() => tab.wants.some((x) => x.name === 'contain'), 'the page lock reaches the tablet');
    assert.deepEqual(tab.wants.find((x) => x.name === 'contain').plan,
      { kind: 'set', mode: 'site', folderId: null, remainingMs: 10 * MIN, forever: false, siteId: SITE, grain: 'page' },
      'the tablet is told WHICH site, for how long and that it is a PAGE, and nothing else');
    await until(() => phone.engine.wantInfo(tab.id(), 'contain').settled, 'the tablet answers the page lock');
    assert.equal(phone.engine.wantInfo(tab.id(), 'contain').ack.st, 'applied', 'a page the tablet holds is acknowledged as applied');

    // the child is not on a page of that site: the tablet refuses, and the phone says why
    tab.wantRespond = () => ({ ok: false, code: 'no-page' });
    await phone.engine.setWant(tab.id(), 'contain', { mode: 'site', siteId: SITE, grain: 'page', durationMs: MIN });
    await until(() => phone.engine.wantInfo(tab.id(), 'contain').settled && phone.engine.wantInfo(tab.id(), 'contain').ack.st === 'no-page',
      'the page refusal reaches the phone');
    assert.equal(tab.engine.noteWant('contain', 'released'), false, 'a refused page lock is not a lock that ended');

    // a grain the tablet does not know is refused by the phone before anything is sent
    const before = tab.wants.length;
    const r = await phone.engine.setWant(tab.id(), 'contain', { mode: 'site', siteId: SITE, grain: 'prefix' });
    assert.deepEqual(r, { ok: false, error: 'bad' }, 'an unknown grain was sent to the tablet');
    await sleep(20);
    assert.equal(tab.wants.length, before, 'a malformed grain reached the tablet');
  } finally { await w.down(); }
});

test('a SITE lock names one approved site by its id and reaches the tablet as a site lock; a refusal is answered, never taken for a release; a malformed site is never sent (v1.2.1)', async () => {
  const { w, tab, phone } = await pair();
  try {
    const SITE = 'sc:0a1b2c3d';
    await phone.engine.setWant(tab.id(), 'contain', { mode: 'site', siteId: SITE, durationMs: 10 * MIN });
    await until(() => tab.wants.some((x) => x.name === 'contain'), 'the site lock reaches the tablet');
    assert.deepEqual(tab.wants.find((x) => x.name === 'contain').plan,
      { kind: 'set', mode: 'site', folderId: null, remainingMs: 10 * MIN, forever: false, siteId: SITE },
      'the tablet is told WHICH site, by its id, and for how long — and nothing else');
    await until(() => phone.engine.wantInfo(tab.id(), 'contain').settled, 'the tablet answers the site lock');
    assert.equal(phone.engine.wantInfo(tab.id(), 'contain').ack.st, 'applied', 'a site the tablet holds is acknowledged as applied');

    // a site this tablet does not hold is refused; the refusal sets nothing, so nothing of it can "end"
    tab.wantRespond = () => ({ ok: false, code: 'no-site' });
    await phone.engine.setWant(tab.id(), 'contain', { mode: 'site', siteId: 'sc:ffffffff', durationMs: MIN });
    await until(() => phone.engine.wantInfo(tab.id(), 'contain').settled && phone.engine.wantInfo(tab.id(), 'contain').ack.st === 'no-site',
      'the refusal reaches the phone');
    assert.equal(tab.engine.noteWant('contain', 'released'), false, 'a refused site lock is not a lock that ended');

    // an address typed where an id belongs is not a site: the phone refuses to send it at all
    const before = tab.wants.length;
    const r = await phone.engine.setWant(tab.id(), 'contain', { mode: 'site', siteId: 'https://example.com' });
    assert.deepEqual(r, { ok: false, error: 'bad' }, 'an address is never sent as a site id');
    await sleep(20);
    assert.equal(tab.wants.length, before, 'a malformed site reached the tablet');
  } finally { await w.down(); }
});

/* ---------------- v1.3.0: one read of the registry, for a device nobody is watching ---------------- */

test('readDevicesOnce: an unwatched tablet reads the family\'s cards ONCE — one GET, no write, no lease, no stream, foreground only', async () => {
  const w = world();
  const fam = await family();
  const a = w.device({ key: fam.key, model: 'Tablet A' });
  const b = w.device({ key: fam.key, model: 'Tablet B' });
  const phone = w.device({ key: fam.key, model: 'Phone' });
  try {
    await up(a);
    await up(b);
    await up(phone, { role: 'parent' });
    await sleep(15);
    // nobody watches: the engine's own list is empty, which is why the home button needs this read
    assert.deepEqual(a.engine.listDevices(), []);
    const from = w.db.log.length;
    const list = await a.engine.readDevicesOnce();
    const mine = w.db.log.slice(from);
    assert.ok(Array.isArray(list), 'the registry was not read');
    assert.deepEqual(list.map((d) => d.id).sort(), [a.id(), b.id(), phone.id()].sort());
    assert.equal(list.find((d) => d.id === a.id()).self, true);
    assert.equal(list.find((d) => d.id === b.id()).rec.name, 'Tablet B');
    assert.equal(list.find((d) => d.id === phone.id()).rec.role, 'parent');
    assert.equal(list[list.length - 1].id, a.id(), 'sorted like listDevices: this device last');
    // ONE GET of pub/dev, and nothing else on the wire
    assert.deepEqual(mine.map((e) => e.method), ['GET']);
    assert.ok(mine[0].path.endsWith(`/f/${fam.fid}/pub/dev.json`) || mine[0].path.endsWith(`/f/${fam.fid}/pub/dev`), mine[0].path);
    assert.equal(w.puts('/watch'), 0, 'a lease was written');
    assert.equal(a.engine.state().watching, false, 'the read turned into a watch');
    assert.deepEqual(a.engine.listDevices(), [], 'the one read filled the watched view');
    // background: nothing is read
    await a.engine.setForeground(false);
    const before = w.db.log.length;
    assert.equal(await a.engine.readDevicesOnce(), null);
    assert.equal(w.db.log.length, before, 'a background device went to the network');
  } finally { await w.down(); }
});

test('readDevicesOnce: a card that does not open under its own name is noise, and an older genuine card put back is not news', async () => {
  const w = world();
  const fam = await family();
  const a = w.device({ key: fam.key, model: 'Tablet A' });
  const b = w.device({ key: fam.key, model: 'Tablet B' });
  try {
    await up(a);
    await up(b);
    await sleep(15);
    const bPath = fam.P.dev(b.id());
    const old = getAt(w.db.dump(), bPath.split('/'));
    assert.ok(old, 'B has a card');
    // B's card moved to another id: it is sealed to B's node, so it opens nowhere else
    const fake = 'd' + 'z'.repeat(19);
    const s = w.stranger();
    assert.equal((await s.put(fam.P.dev(fake), old)).ok, true, 'the emulator refused the transplant — the test would prove nothing');
    let list = await a.engine.readDevicesOnce();
    assert.ok(list && !list.some((d) => d.id === fake), 'a transplanted card was read as a device');
    // B renames itself (a newer card), the read sees it; then the old card is put back
    w.advance(60000);
    await b.engine.setName('Tablet B2');
    await until(() => {
      const c = getAt(w.db.dump(), bPath.split('/'));
      return c && JSON.stringify(c) !== JSON.stringify(old);
    }, 'B wrote its newer card');
    list = await a.engine.readDevicesOnce();
    assert.equal(list.find((d) => d.id === b.id()).rec.name, 'Tablet B2');
    assert.equal((await s.put(bPath, old)).ok, true, 'the emulator refused the replay — the test would prove nothing');
    list = await a.engine.readDevicesOnce();
    // the documented rule: a refused replay with nothing newer to show leaves the device unlisted
    // until its own next word (an availability cost, never a lie)
    assert.ok(!list.some((d) => d.id === b.id()), 'an older card put back was taken for news');
    assert.ok(list.some((d) => d.id === a.id()), 'the rest of the registry was lost with it');
  } finally { await w.down(); }
});

/* ---------------- v1.3.0 calls: a parent's phone is rung (REMOTE_CONTROL.md §14.4) ---------------- */

test('a call reaches a parent\'s phone — and anything else sent to a parent\'s device is refused, answered, and never run', async () => {
  const w = world();
  const fam = await family();
  const tab = w.device({ key: fam.key, model: 'Tablet' });
  const phone = w.device({ key: fam.key, model: 'Phone' });
  try {
    await up(tab);
    await up(phone, { role: 'parent' });
    await sleep(15);
    const session = 's' + 'b'.repeat(19);
    const r = await tab.engine.send(phone.id(), 'call', { action: 'ring', session, name: 'Tablet' });
    assert.equal(r.ok, true);
    await until(() => phone.ran.some((c) => c.t === 'call'), 'the parent\'s phone ran the ring');
    assert.equal(phone.ran.find((c) => c.t === 'call').x.session, session);

    // …and nothing else: a parent's device obeys a call and nothing else
    const other = await tab.engine.send(phone.id(), 'volume', { pct: 30 });
    assert.equal(other.ok, true);
    // (the refusal's receipt is written first: pollAck reads what is there, it does not wait for it)
    await until(() => w.db.log.some((e) => e.method === 'PUT' && e.path.includes(`/pub/ack/${phone.id()}/${other.cmdId}`)), 'the phone wrote its refusal');
    const ack = await tab.engine.pollAck(other.cmdId);
    assert.deepEqual({ ok: ack && ack.ok, code: ack && ack.code }, { ok: false, code: 'native' }, 'the refusal is answered');
    assert.deepEqual(phone.ran.map((c) => c.t), ['call'], 'the volume never ran');
  } finally { await w.down(); }
});

test('a call is judged by its SENDER\'s card (the rule of 27.12.2026): only a parent\'s device is fromParent — a controlled device, a sender whose card is gone, and an older parent card put back are not', async () => {
  const w = world();
  const fam = await family();
  const tab = w.device({ key: fam.key, model: 'Tablet' });
  const phone = w.device({ key: fam.key, model: 'Phone' });
  const kid = w.device({ key: fam.key, model: 'Tablet 2' });
  const cardOf = (d) => getAt(w.db.dump(), ['f', fam.fid, 'pub', 'dev', d.id()]);
  const cardPath = (d) => `f/${fam.fid}/pub/dev/${d.id()}`;
  let n = 0;
  // one ring from `from`, and what the tablet's handler was told about its sender
  const ringFrom = async (from) => {
    const session = 's' + String(n++).padStart(19, '0');
    const r = await from.engine.send(tab.id(), 'call', { action: 'ring', session, name: from.model });
    assert.equal(r.ok, true);
    const ran = () => tab.judged.find((j) => j.cmd.t === 'call' && j.cmd.x.session === session);
    await until(ran, 'the tablet ran the ring');
    return ran().judged;
  };
  try {
    await up(tab);
    await up(phone, { role: 'parent' });
    await up(kid);
    await sleep(15);
    const parentCard = cardOf(phone);
    assert.ok(parentCard, 'the phone wrote its card');

    assert.deepEqual(await ringFrom(phone), { fromParent: true }, 'a parent\'s device');
    assert.deepEqual(await ringFrom(kid), { fromParent: false }, 'a controlled device');

    // a parent whose card cannot be read is no parent: the card is gone, then its own card is back
    w.db.set(cardPath(phone), null);
    assert.deepEqual(await ringFrom(phone), { fromParent: false }, 'a parent with no card');
    w.db.set(cardPath(phone), parentCard);
    assert.deepEqual(await ringFrom(phone), { fromParent: true }, 'the parent card is back: a parent again');

    // a parent that becomes controlled writes a newer card; the OLD parent card put back is a replay, and
    // a replay never makes a device a parent again
    w.advance(60 * 1000);
    await phone.engine.setRole('controlled');
    await until(() => JSON.stringify(cardOf(phone)) !== JSON.stringify(parentCard), 'the phone wrote its controlled card');
    assert.deepEqual(await ringFrom(phone), { fromParent: false }, 'the demoted phone is not a parent');
    w.db.set(cardPath(phone), parentCard);
    assert.deepEqual(await ringFrom(phone), { fromParent: false }, 'an older parent card put back is a replay');
  } finally { await w.down(); }
});

/* ---------------- v1.3.0: a receipt READ for a device that is not watching ---------------- */

test('pollAck: a ring from tablet A to tablet B is acknowledged while A watches nothing — no watch, no lease, no write', async () => {
  const w = world();
  const fam = await family();
  const a = w.device({ key: fam.key, model: 'Tablet A' });
  const b = w.device({ key: fam.key, model: 'Tablet B' });
  try {
    await up(a);
    await up(b);
    await sleep(15);
    b.respond = () => ({ ok: false, code: 'call-off' });
    const session = 's' + 'a'.repeat(19);
    const r = await a.engine.send(b.id(), 'call', { action: 'ring', session, name: 'A' });
    assert.equal(r.ok, true);
    await until(() => b.ran.some((c) => c.t === 'call'), 'B ran the ring');
    await until(() => w.db.log.some((e) => e.method === 'PUT' && e.path.includes(`/pub/ack/${b.id()}/${r.cmdId}`)), 'B wrote its receipt');
    // without a watch the stream never delivers it: awaitAck alone would wait in vain
    assert.equal(a.engine.state().watching, false);
    assert.equal(sentOf(a, r.cmdId).ack, null);
    const from = w.db.log.length;
    const ack = await a.engine.pollAck(r.cmdId);
    const mine = w.db.log.slice(from);
    assert.ok(ack, 'the receipt was not read');
    assert.equal(ack.ok, false);
    assert.equal(ack.code, 'call-off', 'the callee\'s judge code did not come back');
    assert.equal(sentOf(a, r.cmdId).state, 'done');
    // only GETs of that one receipt node
    assert.ok(mine.length >= 1);
    for (const e of mine) {
      assert.equal(e.method, 'GET', 'pollAck wrote something');
      assert.ok(e.path.includes(`/pub/ack/${b.id()}/${r.cmdId}`), e.path);
    }
    assert.equal(w.puts('/watch'), 0, 'a lease was written');
    assert.equal(a.engine.state().watching, false, 'the poll started a watch');
    assert.deepEqual(a.engine.listDevices(), [], 'the poll opened the registry stream');
  } finally { await w.down(); }
});

test('pollAck: no receipt → null only after the deadline, on a fixed step; in the background it makes no request', async () => {
  const w = world();
  const fam = await family();
  const a = w.device({ key: fam.key, model: 'Tablet A' });
  try {
    await up(a);
    await sleep(15);
    const nobody = 'd' + 'z'.repeat(19);
    const r = await a.engine.send(nobody, 'call', { action: 'ring', session: 's' + 'b'.repeat(19), name: 'A' });
    assert.equal(r.ok, true);
    const gets = () => w.db.log.filter((e) => e.method === 'GET' && e.path.includes(`/pub/ack/${nobody}/${r.cmdId}`)).length;
    let done = false;
    let out = 'pending';
    a.engine.pollAck(r.cmdId).then((v) => { out = v; done = true; });
    let fired = 0;
    for (let i = 0; i < 200 && !done; i++) {
      await sleep(2);
      if (a.timers.fire(500)) { fired++; w.advance(500); } // each step moves the world's monotonic clock
    }
    assert.equal(done, true, 'the poll never ended');
    assert.equal(out, null);
    assert.equal(fired, 24, 'the poll did not wait out 12 s in 500 ms steps');
    assert.equal(gets(), 25, 'one read per step, and one more at the deadline');
    assert.equal(w.puts('/watch'), 0);
    // in the background: null at once, and not one request
    const r2 = await a.engine.send(nobody, 'call', { action: 'cancel', session: 's' + 'b'.repeat(19) });
    await a.engine.setForeground(false);
    const before = w.db.log.length;
    // raced, so a poll that does NOT stop in the background is a red test, never a hung one
    const bg = await Promise.race([a.engine.pollAck(r2.cmdId), sleep(300).then(() => 'still polling')]);
    assert.equal(w.db.log.length, before, 'a background poll went to the network');
    assert.equal(bg, null, 'a background poll did not answer null at once');
  } finally { await w.down(); }
});

test('pollAck (C10): a read that hangs is cut at ACK_READ_MAX_MS, and the wait ends at its deadline — not 25 reads of 6 s each', async () => {
  const w = world();
  const fam = await family();
  const net = wire(w);
  const nobody = 'd' + 'x'.repeat(19);
  net.stall((u, m) => m === 'GET' && u.includes(`/pub/ack/${nobody}/`));
  const a = w.device({ key: fam.key, model: 'Tablet A', fetchImpl: net.fetchImpl });
  try {
    await up(a);
    await sleep(15);
    const r = await a.engine.send(nobody, 'call', { action: 'ring', session: 's' + 'c'.repeat(19), name: 'A' });
    assert.equal(r.ok, true);
    const t0 = w.T;
    let out = 'pending';
    a.engine.pollAck(r.cmdId, ACK_POLL_MAX_MS).then((v) => { out = v; });
    let waits = 0;
    for (let i = 0; i < 400; i++) {
      await sleep(2);
      if (out !== 'pending') break; // the wait ended: nothing of its own is left to fire
      // the NEWEST timer no longer than a read's cut is this wait's: the engine's own timers were armed before it
      const ms = a.timers.pending().reverse().find((x) => x <= ACK_READ_MAX_MS);
      if (ms !== undefined && a.timers.fire(ms)) { waits++; w.advance(ms); }
    }
    assert.equal(out, null, 'the wait never ended');
    assert.ok(w.T - t0 <= ACK_POLL_MAX_MS + ACK_POLL_STEP_MS, `the wait ran ${w.T - t0} ms against a ${ACK_POLL_MAX_MS} ms budget`);
    assert.ok(waits >= 2 && waits <= 12, `${waits} waits were armed`);
  } finally { await w.down(); }
});

test('pollAck (C10): a wall clock set back an hour does not stretch the wait — the deadline is on the monotonic clock', async () => {
  const w = world();
  const fam = await family();
  const a = w.device({ key: fam.key, model: 'Tablet A' });
  try {
    await up(a);
    await sleep(15);
    const nobody = 'd' + 'w'.repeat(19);
    const r = await a.engine.send(nobody, 'call', { action: 'ring', session: 's' + 'f'.repeat(19), name: 'A' });
    let out = 'pending';
    a.engine.pollAck(r.cmdId).then((v) => { out = v; });
    let fired = 0;
    for (let i = 0; i < 200; i++) {
      await sleep(2);
      if (out !== 'pending') break;
      if (i === 2) a.skew = -60 * 60 * 1000; // somebody sets the wall clock back an hour mid-wait
      if (a.timers.fire(500)) { fired++; w.advance(500); }
    }
    assert.equal(out, null, 'the wall clock stretched the wait');
    assert.equal(fired, 24, 'the wait is not the 12 s it asked for');
  } finally { await w.down(); }
});

test('pollAck (C10): an abort between two reads ends the wait at once — its step is cleared and no read follows', async () => {
  const w = world();
  const fam = await family();
  const a = w.device({ key: fam.key, model: 'Tablet A' });
  try {
    await up(a);
    await sleep(15);
    const nobody = 'd' + 'v'.repeat(19);
    const r = await a.engine.send(nobody, 'call', { action: 'ring', session: 's' + 'd'.repeat(19), name: 'A' });
    const gets = () => w.db.log.filter((e) => e.method === 'GET' && e.path.includes(`/pub/ack/${nobody}/${r.cmdId}`)).length;
    const ac = new AbortController();
    let out = 'pending';
    a.engine.pollAck(r.cmdId, ACK_POLL_MAX_MS, ac.signal).then((v) => { out = v; });
    await until(() => a.timers.pending().includes(ACK_POLL_STEP_MS), 'the wait is between two reads');
    const before = gets();
    ac.abort();
    await sleep(5);
    assert.equal(out, null, 'the wait went on after its caller stopped asking');
    assert.equal(a.timers.pending().includes(ACK_POLL_STEP_MS), false, 'the step was left armed');
    assert.equal(gets(), before, 'a read went out after the abort');
  } finally { await w.down(); }
});

test('pollAck (C10): an abort during a read ends the wait at once — it does not wait for the held read to be cut', async () => {
  const w = world();
  const fam = await family();
  const net = wire(w);
  const nobody = 'd' + 'u'.repeat(19);
  const held = net.stall((u, m) => m === 'GET' && u.includes(`/pub/ack/${nobody}/`));
  const a = w.device({ key: fam.key, model: 'Tablet A', fetchImpl: net.fetchImpl });
  try {
    await up(a);
    await sleep(15);
    const r = await a.engine.send(nobody, 'call', { action: 'ring', session: 's' + 'e'.repeat(19), name: 'A' });
    const ac = new AbortController();
    let out = 'pending';
    a.engine.pollAck(r.cmdId, ACK_POLL_MAX_MS, ac.signal).then((v) => { out = v; });
    await until(() => held.hits >= 1, 'the read is on the wire');
    ac.abort();
    await sleep(5);
    assert.equal(out, null, 'the abort waited for the held read');
  } finally { await w.down(); }
});

/* ---------------- the screen rule (v1.3.0, docs/REMOTE_CONTROL.md §8.2) ---------------- */

test('off the screen, a command that needs the app waits in the mailbox: one wake, and it runs once the app is back', async () => {
  const { w, tab, phone } = await pair();
  try {
    tab.engine.setScreen(false);
    const r = await phone.engine.send(tab.id(), 'home');
    assert.equal(r.ok, true, 'sent');
    // the wake is the positive anchor: the very pass that found the command waiting raised it
    await until(() => tab.wakes.length === 1, 'the app is woken for the command');
    assert.deepEqual(tab.ran, [], 'nothing ran while the app is off the screen');
    for (let i = 0; i < 12; i++) { w.advance(TICK_MS); w.tickAll(); }
    // the passes those re-checks started finish while the screen is still off. Without this pause one of
    // them could run the command AFTER setScreen(true), and the screen rule would look as if it worked
    await sleep(100);
    assert.equal(tab.wakes.length, 1, 'one wake for it, however many re-checks ran while it waited');
    assert.deepEqual(tab.ran, [], 'the re-checks did not run it while the app was off the screen');
    tab.engine.setScreen(true);
    // no tick from here on: the screen coming back must start the pass by itself, not the next re-check
    await until(() => tab.ran.length === 1, 'the waiting command runs as soon as the screen is back');
    await until(() => sentOf(phone, r.cmdId).state === 'done', 'home acknowledged once the app is back');
    assert.deepEqual(tab.ran.map((c) => c.t), ['home'], 'it ran exactly once');
    assert.equal(tab.wakes.length, 1, 'still one wake');
  } finally { await w.down(); }
});

test('off the screen, the device\'s own volume and screen run at once, and wake nothing', async () => {
  const { w, tab, phone } = await pair();
  try {
    tab.engine.setScreen(false);
    assert.equal((await sendAndWait(phone, tab, 'volume', { pct: 30 })).ack.ok, true, 'the volume was applied');
    assert.equal((await sendAndWait(phone, tab, 'screen', { action: 'off' })).ack.ok, true, 'the screen went dark');
    assert.deepEqual(tab.ran.map((c) => c.t), ['volume', 'screen'], 'both ran, off the screen');
    for (let i = 0; i < 3; i++) { w.advance(TICK_MS); w.tickAll(); }
    assert.deepEqual(tab.wakes, [], 'a silent verb never wakes the child\'s app');
  } finally { await w.down(); }
});

test('off the screen, a lock waits for the app (one wake, applied once it is back) while the dimming applies at once', async () => {
  const { w, tab, phone } = await pair();
  try {
    tab.engine.setScreen(false);
    assert.equal((await phone.engine.setWant(tab.id(), 'dim', { pct: 30 })).ok, true, 'the dimming was sent');
    assert.equal((await phone.engine.setWant(tab.id(), 'lock', { on: true, durationMs: 20 * MIN })).ok, true, 'the lock was sent');
    await until(() => tab.wants.some((x) => x.name === 'dim'), 'the dimming applied with the screen off');
    await until(() => tab.wakes.length === 1, 'the app is woken for the lock');
    assert.equal(tab.wants.some((x) => x.name === 'lock'), false, 'the lock waits for the screen');
    for (let i = 0; i < 12; i++) { w.advance(TICK_MS); w.tickAll(); }
    assert.equal(tab.wakes.length, 1, 'one wake for the lock, however many re-checks ran');
    tab.engine.setScreen(true);
    await until(() => tab.wants.some((x) => x.name === 'lock'), 'the lock applied once the app is back');
    assert.equal(tab.wants.filter((x) => x.name === 'lock').length, 1, 'applied once');
    assert.equal(tab.wants.filter((x) => x.name === 'dim').length, 1, 'the dimming applied once');
  } finally { await w.down(); }
});

test("off the screen, a RING waits for the app with its SENDER's label: a parent's ring wakes the app as a parent's (v1.3.2)", async () => {
  const { w, tab, phone } = await pair();
  try {
    tab.engine.setScreen(false);
    const r = await phone.engine.send(tab.id(), 'call', { action: 'ring', session: 's' + 'p'.repeat(19), name: 'Phone' });
    assert.equal(r.ok, true, 'sent');
    await until(() => tab.wakeArgs.length === 1, 'the app is woken for the ring');
    assert.deepEqual(tab.wakeArgs[0], { kind: 'call', parent: true },
      "a parent's ring woke the app without its sender's label: a tablet under a lock would hold it back");
  } finally { await w.down(); }
});

test("off the screen, a ring from a device that is not a parent's wakes the app with NO sender label (v1.3.2)", async () => {
  const { w, tab, phone } = await pair();
  try {
    await phone.engine.setRole('controlled');
    tab.engine.setScreen(false);
    const r = await phone.engine.send(tab.id(), 'call', { action: 'ring', session: 's' + 'c'.repeat(19), name: 'Phone' });
    assert.equal(r.ok, true, 'sent');
    await until(() => tab.wakeArgs.length === 1, 'the app is woken for the ring');
    assert.deepEqual(tab.wakeArgs[0], { kind: 'call', parent: false }, "a device that is not a parent's ring named a parent");
  } finally { await w.down(); }
});

/* ---------------- the call-effects switch (v1.3.2, docs/REMOTE_CONTROL.md §14.4b) ---------------- */

/** What the phone's card draws for the switch: the device as listDevices reports it (its stat only while online,
 *  exactly as updateCard takes it), the request's answer, and the view the card gets from fxSwitchView. */
function fxCard(phone, tab) {
  const d = phone.engine.listDevices().find((x) => x.id === tab.id()) || null;
  const info = phone.engine.wantInfo(tab.id(), 'fx');
  const view = L.fxSwitchView({
    app: d ? d.rec.app : undefined,
    online: !!(d && d.online),
    stat: d && d.online ? d.stat : null,
    pending: L.wantPending(info)
  });
  return { d, info, view };
}

/** The tablet acts on the switch the way the app does: applyRemoteFxWant stores the state, and the status reports it. */
function fxTablet(tab) {
  tab.wantRespond = (name, plan) => {
    if (name === 'fx') tab.status.fx = plan.off ? 'off' : 'on';
    return { ok: true };
  };
}

test('v1.3.2 — a request from the phone reaches the tablet as {off: true}; the phone shows the state the TABLET reports, not the request', async () => {
  const { w, tab, phone } = await pair({ tabletOpts: { app: '1.3.2' } });
  try {
    tab.status.fx = 'on';
    tab.engine.beat();
    await until(() => fxCard(phone, tab).view.checked === true, 'the phone reads the tablet\'s "on"');
    assert.deepEqual(fxCard(phone, tab).view, { show: true, checked: true, disabled: false, note: null });

    fxTablet(tab);
    assert.equal((await phone.engine.setWant(tab.id(), 'fx', { off: true })).ok, true, 'sent');
    await until(() => tab.wants.some((x) => x.name === 'fx'), 'the tablet acts on the request');
    assert.deepEqual(tab.wants.find((x) => x.name === 'fx').plan, { kind: 'set', off: true }, 'the app is handed the request as a set');
    await until(() => fxCard(phone, tab).info.settled, 'the tablet confirms it');
    const card = fxCard(phone, tab);
    assert.equal(L.wantText(card.info).text, 'בוצע ✓✓', 'and the parent is told so');
    assert.deepEqual(card.view, { show: true, checked: false, disabled: false, note: null },
      'the switch moves to the state the tablet now reports');
  } finally { await w.down(); }
});

test('v1.3.2 — a request the tablet has not acted on is PENDING and disables the switch; after 15 s with the screen dark the phone says the tablet waits for it (B6), and the switch still shows the tablet\'s state', async () => {
  const { w, tab, phone } = await pair({ tabletOpts: { app: '1.3.2' } });
  try {
    tab.status.fx = 'on';
    tab.engine.beat();
    await until(() => fxCard(phone, tab).view.checked === true, 'the phone reads the tablet\'s "on"');
    fxTablet(tab);
    // the switch waits for the screen like a lock does (it is not a silent verb): the tablet is there and writes
    // its status, and it does not act yet
    tab.engine.setScreen(false);
    assert.equal((await phone.engine.setWant(tab.id(), 'fx', { off: true })).ok, true, 'sent');
    await until(() => tab.wakes.length === 1, 'the app is woken for the request');
    assert.deepEqual(tab.wants, [], 'it waits for the screen: nothing is applied yet');
    await until(() => L.wantPending(fxCard(phone, tab).info) === true, 'the phone holds the request as pending');
    let card = fxCard(phone, tab);
    assert.equal(card.view.disabled, true, 'a request on its way disables the switch');
    assert.equal(card.view.checked, true, 'and the switch keeps the tablet\'s "on", not the parent\'s request');

    // fifteen seconds of the tablet being there, writing its status, and no answer
    for (let t = 0; t < 16 * 1000; t += TICK_MS) { w.advance(TICK_MS); w.tickAll(); tab.engine.beat(); }
    await sleep(50);
    card = fxCard(phone, tab);
    assert.deepEqual(tab.wants, [], 'still not applied: the screen is still off');
    // B6: the tablet's status says its screen is dark, so the phone says what the tablet waits for — not "send again"
    assert.equal(phone.engine.listDevices().find((d) => d.id === tab.id()).stat.screen, false, 'the tablet says its screen is dark');
    assert.equal(L.wantText(card.info).text, 'נשלח — המכשיר ימתין להדלקת המסך', 'after 15 s with the screen dark: the line says what the tablet waits for');
    assert.equal(card.view.disabled, false, 'the switch can be pressed again');
    assert.equal(card.view.checked, true, 'and it still shows the tablet\'s "on"');

    // the screen comes back: the app applies it, and the tablet confirms it
    tab.engine.setScreen(true);
    await until(() => tab.wants.length === 1, 'applied once the screen is back');
    await until(() => fxCard(phone, tab).info.settled, 'and confirmed');
    card = fxCard(phone, tab);
    assert.equal(L.wantText(card.info).text, 'בוצע ✓✓');
    assert.equal(card.view.checked, false, 'the switch moves only now, when the tablet reports "off"');
    assert.equal(tab.wants.length, 1, 'applied exactly once');
  } finally { await w.down(); }
});

test('v1.3.2 — a request the tablet refuses is said so under its own code, and the switch keeps the state the tablet really has', async () => {
  const { w, tab, phone } = await pair({ tabletOpts: { app: '1.3.2' } });
  try {
    tab.status.fx = 'on';
    tab.engine.beat();
    await until(() => fxCard(phone, tab).view.checked === true, 'the phone reads the tablet\'s "on"');
    tab.wantRespond = () => ({ ok: false, code: 'error' });
    assert.equal((await phone.engine.setWant(tab.id(), 'fx', { off: true })).ok, true, 'sent');
    await until(() => fxCard(phone, tab).info.settled, 'the tablet answers');
    const card = fxCard(phone, tab);
    assert.equal(card.info.ack.st, 'error', 'the refusal travels under its code');
    assert.equal(card.view.checked, true, 'the switch shows the state the tablet really has: on');
    assert.equal(card.view.disabled, false, 'and it can be tried again');
  } finally { await w.down(); }
});

test('v1.3.2 — a local release on the tablet ends the request for good: not applied again after a tick, nor after a restart; a NEW request is applied', async () => {
  const { w, fam, tab, phone } = await pair({ tabletOpts: { app: '1.3.2' } });
  try {
    tab.status.fx = 'on';
    tab.engine.beat();
    await until(() => fxCard(phone, tab).view.checked === true, 'the phone reads the tablet\'s "on"');
    fxTablet(tab);
    assert.equal((await phone.engine.setWant(tab.id(), 'fx', { off: true })).ok, true, 'sent');
    await until(() => fxCard(phone, tab).info.settled, 'applied');
    assert.equal(fxCard(phone, tab).view.checked, false, 'the tablet reports "off"');

    // the parent releases it on the tablet: effects are back on, and the request is written off there as released
    tab.status.fx = 'on';
    tab.engine.noteWant('fx', 'released');
    tab.engine.beat();
    await until(() => fxCard(phone, tab).info.ack && fxCard(phone, tab).info.ack.st === 'released', 'the phone hears the release');
    assert.equal(L.wantText(fxCard(phone, tab).info).text, L.WANT_ENDINGS.released, 'the parent is told it was released on the device');
    assert.equal(fxCard(phone, tab).view.checked, true, 'the switch shows "on" again');

    // the request is still in the mailbox (nothing deletes a standing request), and it is NOT applied again
    assert.notEqual(getAt(w.db.dump(), fam.P.want(tab.id(), 'fx').split('/').filter(Boolean)), null, 'the request is still in the mailbox');
    for (let i = 0; i < 12; i++) { w.advance(TICK_MS); w.tickAll(); }
    await sleep(50);
    assert.equal(tab.wants.length, 1, 'not applied again after a tick');

    // …nor after a restart of the tablet over the same storage (the way the lock test checks it)
    await tab.engine.setForeground(false);
    const again = w.device({ key: fam.key, model: 'Tablet', app: '1.3.2', kv: tab.kv });
    again.status.fx = 'on';
    fxTablet(again);
    await up(again);
    for (let i = 0; i < 12; i++) { w.advance(TICK_MS); w.tickAll(); }
    await sleep(50);
    assert.deepEqual(again.wants, [], 'not applied again after a restart: the consumed stamp is kept on the device');

    // …while a NEW request from the parent is a new stamp, and is applied
    assert.equal((await phone.engine.setWant(tab.id(), 'fx', { off: true })).ok, true, 'a new request is sent');
    await until(() => again.wants.length === 1, 'the new request is applied');
    assert.deepEqual(again.wants[0].plan, { kind: 'set', off: true });
  } finally { await w.down(); }
});
