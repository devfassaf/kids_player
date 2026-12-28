// remotehost.js — the wake before a command (§14.3), driven through the ONE engine the app
// builds: against in-memory databases (tools/fake-rtdb.mjs), with the wake's I/O injected through
// configureRemote({ wake }). Its own process (node:test runs each file apart), so the host singleton
// here is not remotehost.test.mjs's. Three databases, each served by URL through one fetch: the
// family's (BASE), one a second module instance uses for a native token that never settles
// (BASE_FRESH), and one whose server clock is five minutes ahead of this one (BASE_SKEW).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeRtdb, asFetch } from '../tools/fake-rtdb.mjs';
import { signWake } from '../www/js/wakelogic.js';

const BASE = 'https://family-wake.firebaseio.com';
const BASE_FRESH = 'https://family-wake-token.firebaseio.com';
const BASE_SKEW = 'https://family-wake-skew.firebaseio.com';
const SKEW_MS = 300000;
const URL_OK = 'https://script.google.com/macros/s/AKfycbx_wake-test/exec';
const SECRET = 'fedcba9876543210fedcba9876543210';
const TOKEN = 'tablet-fcm-token_123';
const TABLET = 'dtablet0000000000000';
// the Drive permission id of the account this device is signed into: a family key is bound to it (remotehost.keyVerdict)
const ACCOUNT_ID = 'permission-id-of-the-wake-family-account';

const prefs = new Map();
const Preferences = {
  get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
  set: async ({ key, value }) => { prefs.set(key, String(value)); },
  remove: async ({ key }) => { prefs.delete(key); }
};
globalThis.window = { Capacitor: { Plugins: { Preferences } } };
const db = createFakeRtdb({ keepAliveMs: 0 });
const dbFresh = createFakeRtdb({ keepAliveMs: 0 });
const dbSkew = createFakeRtdb({ keepAliveMs: 0, now: () => Date.now() + SKEW_MS });
const routes = [
  [BASE, asFetch(db, { baseUrl: BASE })],
  [BASE_FRESH, asFetch(dbFresh, { baseUrl: BASE_FRESH })],
  [BASE_SKEW, asFetch(dbSkew, { baseUrl: BASE_SKEW })]
];
globalThis.fetch = (url, init) => {
  const u = String(url);
  const route = routes.find(([base]) => u.startsWith(base + '/'));
  if (!route) throw new TypeError('Failed to fetch (no route): ' + u);
  return route[1](url, init);
};

const host = await import('../www/js/remotehost.js');
const { putSetting, ACCOUNT } = await import('../www/js/settings.js');
const { WAKE_URL_KEY, WAKE_SECRET_KEY } = await import('../www/js/wakesettings.js');
const { wakeText, WAKE_NOT_ONLINE_TEXT, WAKE_ONLINE_MAX_MS } = await import('../www/js/wakeclient.js');

/* ---- the world the wake sees: all of it injected ---- */
const OK = { status: 200, body: '{"ok":true,"status":200}' };
const replyWith = (code) => (code === 'ok' ? OK : { status: 200, body: JSON.stringify({ ok: false, code, status: 400 }) });
let token = null;            // this device's own FCM token
let online = false;          // the target's presence
let card = { role: 'controlled', fcm: TOKEN };
let tabletStat = null;       // the tablet's last status (its `call` word says whether calls are switched off); null = unknown
let reply = OK;
let holdPost = null;         // a promise the relay's answer waits for (the at-once test holds it); null = no hold
let clock = 1_800_000_000_000;
const posts = [];            // { req, dbAt }: what was posted, and how far the database log was then
const lines = [];            // what the parent is told (the log hook)
const sleeps = [];           // every wait step the command gate asked for
let slept = 0;               // how much of the wait has passed, in ms
let flipAt = Infinity;       // the tablet comes up once this much of the wait has passed
let realWait = false;        // true: the wait really sleeps (for the one test that reads a stamp against it)
let flipLog = -1;            // the database log's length at the moment the tablet came up
// a simulated boot: the tablet is offline now and comes up after `ms` of waiting
const bootsAfter = (ms, { real = false } = {}) => {
  online = false; slept = 0; flipAt = ms; realWait = real; flipLog = -1; sleeps.length = 0;
};
const hooks = {
  pullBackup: async () => ({ on: true, ok: true }),
  pushBackup: async () => true,
  appStatus: async () => ({ view: 'home' }),
  runCommand: async () => ({ ok: true }),
  applyWant: async () => ({ ok: true }),
  fcmToken: async () => token,
  accountId: async () => ACCOUNT_ID,
  wake: {
    post: async (req) => {
      posts.push({ req, dbAt: db.log.length });
      if (holdPost) await holdPost;
      if (reply === 'throw') throw new Error('offline');
      return reply;
    },
    now: () => clock,
    online: () => online,
    card: () => card,
    status: () => tabletStat,
    // the wait passes time: the clock the gap rule reads moves on, as it would on a phone
    sleep: async (ms) => {
      sleeps.push(ms);
      if (realWait) await new Promise((resolve) => setTimeout(resolve, ms));
      slept += ms;
      clock += ms;
      if (flipLog < 0 && slept >= flipAt) { online = true; flipLog = db.log.length; }
    },
    log: (line) => { lines.push(line); }
  }
};
host.configureRemote(hooks);

const cmdWrites = () => db.log.map((e, i) => ({ ...e, i })).filter((e) => e.method === 'PUT' && String(e.path).includes(`/to/${TABLET}/cmd/`));
const waited = () => sleeps.reduce((a, b) => a + b, 0);

let freshHost = null;
let skewedHost = null;
// The process is leaving: remoteQuit() releases every connection. remoteForeground(false) is not
// enough any more — a device whose permanent service is wanted (v1.3.0) keeps its connection with
// the screen dark, so its streams and timers would keep node alive after the last test.
after(async () => {
  for (const h of [host, freshHost, skewedHost]) {
    if (!h) continue;
    try { await h.remoteQuit(); } catch { /* never throws by contract */ }
  }
});

test('the card carries fcm ONLY when the platform gives a real token — never a placeholder', async () => {
  for (const none of [null, '', undefined, 'x'.repeat(301), { token: '' }, 42]) {
    token = none;
    const info = await host.remoteDeviceInfo();
    assert.equal(Object.hasOwn(info, 'fcm'), false, 'a card got fcm for ' + JSON.stringify(none));
  }
  hooks.fcmToken = async () => { throw new Error('unavailable'); };
  assert.equal(Object.hasOwn(await host.remoteDeviceInfo(), 'fcm'), false, 'a token that could not be read');
  hooks.fcmToken = async () => token;
  for (const real of ['a', TOKEN, 'y'.repeat(300)]) {
    token = real;
    assert.equal((await host.remoteDeviceInfo()).fcm, real);
  }
  token = { token: TOKEN };
  assert.equal((await host.remoteDeviceInfo()).fcm, TOKEN, 'the {token} shape is read too');
  assert.equal(host.cardFcm(''), null);
  assert.equal(host.cardFcm('z'.repeat(301)), null);
});

test('a native token that never settles does not stall the engine: it is ready within the bound, and its card goes without fcm', { timeout: 30000 }, async () => {
  const warned = [];
  const warn = console.warn;
  console.warn = (...a) => { warned.push(a.join(' ')); };
  try {
    freshHost = await import('../www/js/remotehost.js?never-settles=1');
    freshHost.configureRemote({ ...hooks, fcmToken: () => new Promise(() => {}) });
    await freshHost.writeRemoteDbUrl(BASE_FRESH);
    const t0 = Date.now();
    assert.equal((await freshHost.enableRemote()).ok, true);
    const took = Date.now() - t0;
    assert.equal(freshHost.remoteNow().state().phase, 'ready', 'the engine did not come up');
    assert.ok(took < freshHost.FCM_TOKEN_WAIT_MS + 2000, 'init waited for the token: ' + took + ' ms');
    assert.equal(Object.hasOwn(await freshHost.remoteDeviceInfo(), 'fcm'), false, 'a late token went onto the card');
    const late = warned.filter((w) => w.includes('FCM token'));
    assert.equal(late.length, 1, 'the late token is said once, not once per card');
  } finally {
    console.warn = warn;
  }
});

test('the engine comes up with a family key and the wake settings stored', async () => {
  await host.writeRemoteDbUrl(BASE);
  assert.equal((await host.enableRemote()).ok, true);
  await putSetting(ACCOUNT, WAKE_URL_KEY, URL_OK);
  await putSetting(ACCOUNT, WAKE_SECRET_KEY, SECRET);
  assert.equal(host.remoteNow().state().phase, 'ready');
});

test('an OFFLINE tablet: one wake, then the command — held until the tablet reports online, and stamped after it came up', { timeout: 20000 }, async () => {
  clock += 120000;
  bootsAfter(2000, { real: true }); // the tablet comes up two seconds after the wake
  const before = cmdWrites().length;
  const n = posts.length;
  const nLines = lines.length;
  const r = await host.remoteNow().send(TABLET, 'ping');
  assert.equal(r.ok, true, 'the command did not go: ' + JSON.stringify(r));
  assert.equal(posts.length, n + 1, 'not exactly one wake');
  assert.deepEqual(sleeps, [1000, 1000], 'the wait was not a second at a time, or ran past the boot');
  const writes = cmdWrites();
  assert.equal(writes.length, before + 1);
  assert.ok(writes.at(-1).i >= flipLog, 'the command was written before the tablet came up');
  // the stamp is taken when the tablet can read it: well after the moment the wake was signed
  const wakeTs = JSON.parse(posts[n].req.body).ts;
  const stamp = host.remoteNow().sent()[0].at;
  assert.ok(stamp - wakeTs >= 1900, 'the command is stamped before the tablet could read it: ' + (stamp - wakeTs) + ' ms');
  const body = JSON.parse(posts[n].req.body);
  assert.equal(body.t, TOKEN);
  assert.equal(JSON.stringify(posts[n].req).includes(SECRET), false, 'the secret left in the request');
  assert.equal(lines.slice(nLines).join('\n').includes(SECRET), false, 'the secret is in a log line');
  assert.deepEqual(lines.slice(nLines), [wakeText('ok')], 'the wake was not said in words, once');

  // the tablet goes offline again: a second command inside the minute is not a second wake
  online = false;
  clock += 30000;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  assert.equal(posts.length, n + 1, 'a second wake inside the minute');
  clock += 31000;
  bootsAfter(1000);
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  assert.equal(posts.length, n + 2, 'no wake a minute later');
});

test('a tablet that never comes online in the minute gets NO command, and the parent is told in words', { timeout: 20000 }, async () => {
  online = false;
  clock += 120000;
  reply = OK;
  bootsAfter(Infinity);
  const n = posts.length;
  const before = cmdWrites().length;
  const nLines = lines.length;
  const out = await host.remoteNow().send(TABLET, 'ping');
  assert.deepEqual(out, { ok: false, error: 'offline' });
  assert.equal(cmdWrites().length, before, 'a command reached a tablet that never came up');
  assert.equal(posts.length, n + 1, 'the wake was not asked for exactly once');
  assert.equal(waited(), WAKE_ONLINE_MAX_MS, 'the wait is not the bound');
  assert.deepEqual(lines.slice(nLines), [wakeText('ok'), WAKE_NOT_ONLINE_TEXT]);
  // the minute of the wait has passed: the next command asks for a wake again, and waits again
  bootsAfter(1000);
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  assert.equal(posts.length, n + 2, 'a command after the failed wait did not ask for a new wake');
});

test('two presses for one offline tablet share ONE wake and ONE wait: both commands go once it is up', { timeout: 20000 }, async () => {
  online = false;
  clock += 120000;
  bootsAfter(2000);
  const n = posts.length;
  const before = cmdWrites().length;
  const [a, b] = await Promise.all([host.remoteNow().send(TABLET, 'ping'), host.remoteNow().send(TABLET, 'ping')]);
  assert.equal(a.ok && b.ok, true, 'a press was refused: ' + JSON.stringify([a, b]));
  assert.equal(posts.length, n + 1, 'two presses asked for two wakes');
  assert.equal(waited(), 2000, 'the second press waited again');
  assert.equal(cmdWrites().length, before + 2, 'a press did not reach the tablet');
});

test('an ONLINE tablet, a card without a token, a parent\'s card: no wake and no wait — the command goes at once', async () => {
  const n = posts.length;
  clock += 120000;
  online = true;
  sleeps.length = 0;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  online = false;
  card = { role: 'controlled', fcm: null };
  clock += 120000;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  card = { role: 'parent', fcm: TOKEN };
  clock += 120000;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  card = { role: 'controlled', fcm: TOKEN };
  assert.equal(posts.length, n, 'a wake was sent where none was due');
  assert.equal(sleeps.length, 0, 'a command waited where nothing was woken');
});

test('a FAILING wake lets its command go at once, and the parent is told why — for every reply code', async () => {
  for (const code of ['auth', 'skew', 'rate', 'gone', 'fcm', 'bad', 'replay', 'unavailable']) {
    reply = replyWith(code);
    online = false;
    clock += 120000;
    sleeps.length = 0;
    const n = posts.length;
    const before = cmdWrites().length;
    const nLines = lines.length;
    const out = await host.remoteNow().send(TABLET, 'ping');
    assert.equal(out.ok, true, code + ': a failed wake stopped the command');
    assert.equal(posts.length, n + (code === 'replay' ? 2 : 1), code + ': wrong number of wake posts');
    assert.equal(cmdWrites().length, before + 1, code + ': the command did not go');
    assert.equal(sleeps.length, 0, code + ': the command waited for a wake that failed');
    assert.deepEqual(lines.slice(nLines), [wakeText(code)], code + ': not said once, in its own words');
  }
  // a wake that throws is "unavailable", said the same way, and still no lost command
  reply = 'throw';
  online = false;
  clock += 120000;
  const nLines = lines.length;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true, 'a throwing wake stopped the command');
  assert.deepEqual(lines.slice(nLines), [wakeText('unavailable')]);
  reply = OK;
  // a wake dep that THROWS is no wake, and still no lost command
  const onlineHook = hooks.wake.online;
  hooks.wake.online = () => { throw new Error('boom'); };
  clock += 120000;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true, 'a throwing wake dep stopped the command');
  hooks.wake.online = onlineHook;
});

/* ---- v1.3.2: the call's wake (docs/REMOTE_CONTROL.md §14.4) ---- */
const PARENT_DEV = 'dparent0000000000000';
const RING = Object.freeze({ action: 'ring', session: 's' + 'c'.repeat(19), name: 'אמא' });
const CANCEL = Object.freeze({ action: 'cancel', session: 's' + 'c'.repeat(19) });

test("a PARENT's ring to an OFFLINE tablet is woken with the CALL kind (c:'call'), and the ring goes once it is up (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  const e = host.remoteNow();
  await e.setRole('parent'); // only a PARENT's ring keeps the call kind (B2); a child's ring is refused, or woken plainly (tested below)
  try {
    bootsAfter(2000, { real: true });
    const n = posts.length;
    const r = await e.send(TABLET, 'call', RING);
    assert.equal(r.ok, true, 'the ring did not go: ' + JSON.stringify(r));
    assert.equal(posts.length, n + 1, 'not exactly one wake');
    const body = JSON.parse(posts[n].req.body);
    assert.equal(body.c, 'call', 'the ring was woken as a plain wake: the tablet would not ring its own call sound');
    assert.equal(body.t, TOKEN);
    assert.equal(JSON.stringify(posts[n].req).includes(SECRET), false, 'the secret left in the request');
  } finally {
    await e.setRole('controlled');
  }
});

test("a ring to a tablet whose calls the parent switched OFF is never woken for it (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  online = false;
  tabletStat = { call: 'off' };
  const e = host.remoteNow();
  await e.setRole('parent'); // the rule is about a PARENT's ring: a child's is refused before it could be woken (B2)
  const n = posts.length;
  try {
    await e.send(TABLET, 'call', RING);
    assert.equal(posts.length, n, 'a wake was sent for a tablet whose calls are switched off');
  } finally {
    tabletStat = null;
    await e.setRole('controlled');
  }
});

test("a call to a PARENT's device is not held for the relay's answer: the ring is written while the wake is still on its way (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'parent', fcm: TOKEN };
  online = false;
  let release = () => {};
  holdPost = new Promise((resolve) => { release = resolve; });
  const n = posts.length;
  try {
    const sent = host.remoteNow().send(PARENT_DEV, 'call', RING).then((r) => ({ r }));
    // a bound of 8 s, not a tick: the command is encrypted before it is written, and a loaded machine may take a while
    let timer = null;
    const held = new Promise((resolve) => { timer = setTimeout(() => resolve('held'), 8000); });
    const first = await Promise.race([sent, held]);
    clearTimeout(timer);
    assert.notEqual(first, 'held', 'the ring waited for the relay to answer the wake: it must be written at once');
    assert.equal(first.r.ok, true, JSON.stringify(first.r));
    for (let i = 0; i < 1600 && posts.length === n; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(posts.length, n + 1, 'the parent device was not woken for its ring');
    assert.equal('c' in JSON.parse(posts[n].req.body), false, "a CHILD's ring woke a parent's device as a call: only a parent's ring is a call wake");
  } finally {
    release();
    holdPost = null;
    card = { role: 'controlled', fcm: TOKEN };
  }
});

test("a call's CANCEL wakes nothing: the ring it withdraws is over (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  online = false;
  const n = posts.length;
  await host.remoteNow().send(TABLET, 'call', CANCEL);
  assert.equal(posts.length, n, 'a cancel woke a tablet');
});

test("a PARENT's ring to a parent's device is woken once and sent AT ONCE: a parent's phone never publishes a status, so there is nothing to wait for (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'parent', fcm: TOKEN };
  online = false;
  const e = host.remoteNow();
  await e.setRole('parent'); // the call kind is a parent's ring (B2): a child's ring to a parent's device is a plain wake (tested below)
  const n = posts.length;
  const sleepsBefore = sleeps.length;
  try {
    const r = await e.send(PARENT_DEV, 'call', RING);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(sleeps.length, sleepsBefore, 'the ring waited for a parent device to come online');
    for (let i = 0; i < 100 && posts.length === n; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(posts.length, n + 1, 'the parent device was not woken for its ring');
    assert.equal(JSON.parse(posts[n].req.body).c, 'call');
  } finally {
    card = { role: 'controlled', fcm: TOKEN };
    await e.setRole('controlled');
  }
});

test("a CHILD's ring to a parent's device is a PLAIN wake, sent at once: no call kind, no sender label, nothing to wait for (v1.3.2, review B2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'parent', fcm: TOKEN };
  online = false;
  const e = host.remoteNow();
  await e.setRole('controlled'); // a child's ring: this device is not a parent's
  const n = posts.length;
  const sleepsBefore = sleeps.length;
  try {
    const r = await e.send(PARENT_DEV, 'call', RING);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(sleeps.length, sleepsBefore, "a child's ring to a parent's device waited for that device to come online");
    for (let i = 0; i < 100 && posts.length === n; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(posts.length, n + 1, "a parent's device was not woken for a child's ring");
    const body = JSON.parse(posts[n].req.body);
    assert.equal('c' in body, false, "a child's ring woke a parent's device AS A CALL");
    assert.equal('p' in body, false, "a child's ring named a parent as its sender");
  } finally {
    card = { role: 'controlled', fcm: TOKEN };
  }
});

test("a PARENT's forced retry wakes an ONLINE tablet once per call, past the gap a plain wake keeps (forced, v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  online = true;
  const e = host.remoteNow();
  await e.setRole('parent'); // the call kind is a PARENT's ring (B2): a child's retry is a plain wake (tested below)
  try {
    const n = posts.length;
    const first = await host.remoteWakeFor(TABLET);
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await host.remoteWakeFor(TABLET);
    assert.equal(second.ok, true, 'the forced retry was held back by the gap');
    assert.equal(posts.length, n + 2, 'not exactly one wake per call');
    assert.equal(JSON.parse(posts[n + 1].req.body).c, 'call');
  } finally {
    await e.setRole('controlled');
    online = false;
  }
});

test("a call's wake names its SENDER: a parent's ring carries p:'parent' beside c:'call', under its MAC (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  const e = host.remoteNow();
  await e.setRole('parent');
  try {
    bootsAfter(2000);
    const n = posts.length;
    const r = await e.send(TABLET, 'call', RING);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(posts.length, n + 1, 'not exactly one wake');
    const body = JSON.parse(posts[n].req.body);
    assert.equal(body.c, 'call');
    assert.equal(body.p, 'parent', "a parent's ring went out without its sender's label: a tablet under a lock would hold it back");
    const mac = await signWake({ secret: SECRET, token: body.t, ts: body.ts, nonce: body.n, kind: 'call', parent: true });
    assert.equal(body.m, mac, 'the label is not under the MAC: a plain request could carry it');
  } finally {
    await e.setRole('controlled');
  }
});

test("a CHILD's ring is written with NO wake and NO wait, online or not: a closed tablet never takes a child's ring (v1.3.2, review B2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  for (const up of [true, false]) {
    online = up;
    if (!up) bootsAfter(Infinity); // the tablet never comes up: a wake would have to wait for it
    sleeps.length = 0;
    const n = posts.length;
    const before = cmdWrites().length;
    const r = await host.remoteNow().send(TABLET, 'call', RING);
    const which = up ? 'online' : 'offline';
    assert.equal(r.ok, true, which + ': the ring did not go: ' + JSON.stringify(r));
    assert.equal(posts.length, n, which + ": a wake was sent for a child's ring");
    assert.equal(sleeps.length, 0, which + ': a child\'s ring waited');
    assert.equal(cmdWrites().length, before + 1, which + ': the ring was not written');
  }
  online = false;
});

test("a CHILD's forced retry is a PLAIN wake: no call kind and no sender label, so an online tablet is brought up and rings nothing (v1.3.2, review B2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  online = true;
  const n = posts.length;
  const r = await host.remoteWakeFor(TABLET);
  online = false;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(posts.length, n + 1, 'not exactly one wake');
  const body = JSON.parse(posts[n].req.body);
  assert.equal('c' in body, false, "a child's retry carried the call kind: the tablet would ring it");
  assert.equal('p' in body, false, "a child's retry named a parent");
});

test("a plain wake does not stand in for a parent's ring: a ring inside the minute still wakes the tablet, with the CALL kind (v1.3.2, review A2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  const e = host.remoteNow();
  await e.setRole('parent');
  try {
    online = false;
    bootsAfter(1000, { real: true });
    const n = posts.length;
    assert.equal((await e.send(TABLET, 'ping')).ok, true, 'the plain command did not go');
    assert.equal(posts.length, n + 1, 'the plain command did not wake the tablet once');
    assert.equal('c' in JSON.parse(posts[n].req.body), false, 'the plain wake named a call');
    // the tablet is away again, inside the minute: the ring has its own gap, so it is woken
    online = false;
    bootsAfter(1000, { real: true });
    assert.equal((await e.send(TABLET, 'call', RING)).ok, true, 'the ring did not go');
    assert.equal(posts.length, n + 2, 'the ring inside the minute was not woken: a plain wake stood in for it');
    assert.equal(JSON.parse(posts[n + 1].req.body).c, 'call', 'the ring was woken as a plain wake');
  } finally {
    online = false;
    await e.setRole('controlled');
  }
});

test("a plain command waiting for an offline tablet does not swallow a parent's ring: the ring has its own gate and its own wake (v1.3.2, review A2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  const e = host.remoteNow();
  await e.setRole('parent');
  try {
    online = false;
    bootsAfter(2000, { real: true });
    const n = posts.length;
    const before = cmdWrites().length;
    // the plain command's gate is up and waiting when the ring is pressed: the ring must not join it
    const [plain, ring] = await Promise.all([e.send(TABLET, 'ping'), e.send(TABLET, 'call', RING)]);
    assert.equal(plain.ok && ring.ok, true, 'a press was refused: ' + JSON.stringify([plain, ring]));
    assert.equal(posts.length, n + 2, "the ring joined the plain command's wait: it was never woken");
    const bodies = posts.slice(n).map((p) => JSON.parse(p.req.body));
    assert.equal(bodies.filter((b) => b.c === 'call').length, 1, 'the ring was not woken as a call');
    assert.equal(bodies.filter((b) => !('c' in b)).length, 1, 'the plain command was not woken once, plainly');
    assert.equal(cmdWrites().length, before + 2, 'a press did not reach the tablet');
  } finally {
    online = false;
    await e.setRole('controlled');
  }
});

test("a forced re-wake for a ring names its SENDER too: remoteWakeFor from a parent's device carries p:'parent' (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  online = true;
  const e = host.remoteNow();
  await e.setRole('parent');
  try {
    const n = posts.length;
    const r = await host.remoteWakeFor(TABLET);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(posts.length, n + 1, 'not exactly one wake');
    assert.equal(JSON.parse(posts[n].req.body).p, 'parent', "the forced re-wake lost its sender's label");
  } finally {
    await e.setRole('controlled');
    online = false;
  }
});

test("a parent's device wakes a tablet for a COMMAND with a plain wake: no label, no call kind, and the wake still goes (v1.3.2)", { timeout: 20000 }, async () => {
  clock += 120000;
  card = { role: 'controlled', fcm: TOKEN };
  const e = host.remoteNow();
  await e.setRole('parent');
  try {
    bootsAfter(2000);
    const n = posts.length;
    const r = await e.send(TABLET, 'ping');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(posts.length, n + 1, "a parent's plain wake did not go: a label on a plain wake is refused, so the command would wait for a tablet nobody woke");
    const body = JSON.parse(posts[n].req.body);
    assert.equal('c' in body, false, "a plain wake named a call");
    assert.equal('p' in body, false, "a parent's plain wake carried the sender's label: only a call carries it");
    const mac = await signWake({ secret: SECRET, token: body.t, ts: body.ts, nonce: body.n, kind: null, parent: false });
    assert.equal(body.m, mac, 'the plain wake is not signed as a plain wake');
  } finally {
    await e.setRole('controlled');
  }
});

test('no relay configured: no wake and no wait, the command goes', async () => {
  await putSetting(ACCOUNT, WAKE_SECRET_KEY, '');
  clock += 120000;
  online = false;
  sleeps.length = 0;
  const n = posts.length;
  assert.equal((await host.remoteNow().send(TABLET, 'ping')).ok, true);
  assert.equal(posts.length, n);
  assert.equal(sleeps.length, 0);
  await putSetting(ACCOUNT, WAKE_SECRET_KEY, SECRET);
});

test('the tablet\'s own card in the mailbox carries its token', async () => {
  token = TOKEN;
  await host.remoteForeground(true);
  const e = host.remoteNow();
  await host.remoteWatch(true);
  const end = Date.now() + 4000;
  while (Date.now() < end && !e.listDevices().some((d) => d.self)) await new Promise((r) => setTimeout(r, 20));
  const me = e.listDevices().find((d) => d.self);
  await host.remoteWatch(false);
  assert.equal(me && me.rec.fcm, TOKEN);
});

test('a wake is SIGNED with the engine\'s server time once this phone has measured it — a phone whose own clock is five minutes off still gets through', { timeout: 30000 }, async () => {
  await host.writeRemoteDbUrl(BASE_SKEW);
  skewedHost = await import('../www/js/remotehost.js?skewed-clock=1');
  skewedHost.configureRemote(hooks);
  // its own family key and mailbox, so this test does not lean on the tests before it
  assert.equal((await skewedHost.enableRemote()).ok, true, 'the skewed mailbox did not come up');
  const e = await skewedHost.remote();
  assert.ok(e, 'the engine did not come up on the skewed database');
  await skewedHost.remoteForeground(true);
  const end = Date.now() + 10000;
  while (Date.now() < end && e.state().clock !== true) await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.state().clock, true, 'the phone never measured the server clock');
  bootsAfter(1000);
  const n = posts.length;
  assert.equal((await e.send(TABLET, 'ping')).ok, true);
  const body = JSON.parse(posts[n].req.body);
  assert.ok(Math.abs(body.ts - (Date.now() + SKEW_MS)) < 60000, 'not signed with the server time: ' + body.ts);
  assert.ok(Math.abs(body.ts - Date.now()) > 200000, 'signed with the phone clock');
  await host.writeRemoteDbUrl(BASE);
});

// The permanent service's native side (v1.3.0, docs/REMOTE_CONTROL.md §8.2), for the two tests below ONLY: every
// start and stop is counted, and a start can be refused on demand. Each test installs it and removes it again, so
// no other test in this file sees a native service it did not ask for.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function untilCount(get, want, what, ms = 6000) {
  const end = Date.now() + ms;
  while (get() !== want) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleepMs(5);
  }
}
function withNativeService(fn) {
  // The other instances of this file share the platform's native bridge (platform.js is ONE module). Their screens
  // go dark FIRST, so that only the host under test asks the service: the skewed instance's screen was left on by an
  // earlier test, and its own engine's state changes were counted here as starts.
  const others = [freshHost, skewedHost].filter(Boolean);
  return Promise.all(others.map((h) => h.remoteForeground(false))).then(() => {
    const service = { starts: 0, stops: 0, refuse: false };
    const plugins = globalThis.window.Capacitor.Plugins;
    plugins.KidsNative = {
      startRemoteService: async () => { service.starts++; return { started: !service.refuse }; },
      stopRemoteService: async () => { service.stops++; }
    };
    return Promise.resolve(fn(service)).finally(() => { delete plugins.KidsNative; });
  });
}

test('a rebuild for ANOTHER address while the permanent service runs does not stop it (F1)', { timeout: 30000 }, () => withNativeService(async (service) => {
  await host.remoteForeground(true);                       // the screen comes on: the service is asked for, and started
  await untilCount(() => service.starts, 1, 'the service started from the screen');
  await host.remoteForeground(false);                      // the screen goes dark: a running service is kept
  assert.equal(service.stops, 0, 'the dark screen did not stop it');
  const moved = await host.writeRemoteDbUrl(BASE_FRESH);   // the family's address changes: the engine is REBUILT
  assert.equal(moved.ok, true, 'the new address was accepted');
  await sleepMs(100);
  assert.equal(service.stops, 0, 'the rebuild did not stop the running service: a half-built engine is no verdict (F1)');
  assert.equal(service.starts, 1, 'and the service was not asked for again from the dark screen');
  assert.equal(host.remoteNow().state().foreground, true, 'the rebuilt engine keeps its connection, the service running');
  await host.writeRemoteDbUrl(BASE);                       // back to the family's own database
}));

test('a start the native side REFUSES keeps no connection behind the dark screen: only a RUNNING service holds one (F4)', { timeout: 30000 }, () => withNativeService(async (service) => {
  service.refuse = true;
  await host.remoteForeground(true);                       // asked, and refused: no service runs
  await untilCount(() => service.starts, 1, 'the start was asked');
  await sleepMs(50);
  assert.equal(host.remoteNow().state().foreground, true, 'with the screen on the connection is kept, service or not');
  await host.remoteForeground(false);                      // dark: nothing runs, so nothing holds the connection
  assert.equal(host.remoteNow().state().foreground, false, 'a refused service holds no connection behind the dark screen');
}));

test('app.js gives the wake hook a log: a wake\'s outcome, and a command held for it, is shown to the parent', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../www/js/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('function initRemote() {');
  assert.ok(start >= 0, 'initRemote is gone');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  const wake = body.match(/wake:\s*\{([\s\S]*?)\n\s*\}/);
  assert.ok(wake, 'initRemote no longer passes a wake object');
  assert.match(wake[1], /post:\s*wakePost/, 'the wake lost its post');
  assert.match(wake[1], /\blog:\s*\(line, ok\)/, 'the wake hook is given no log: its outcome never reaches the parent');
  assert.match(wake[1], /toast\(String\(line\), ok === true \? 'ok' : 'warn'/, 'the log does not show the line on screen');
});
