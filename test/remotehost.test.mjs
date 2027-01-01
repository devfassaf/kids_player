// remotehost.js — the app's ONE remote-control engine, and the ONLY code that may write
// the family key (v1.2.0). Until this file existed the module was pinned by source-level
// guards alone (test/remote-wiring.test.mjs): nothing ever RAN enableRemote, rotateRemoteKey
// or disableRemote. The family key is the whole trust boundary, so its three writers are
// driven here for real — against the same in-memory database the engine suite uses
// (tools/fake-rtdb.mjs, which enforces firebase/database.rules.json), a Preferences store
// that can be made to FAIL a read, and stub backup hooks.
//
// ONE MODULE, ONE ENGINE: remotehost is a singleton, so the tests below are a sequence —
// each starts from what the one before it left. node:test runs a file's tests in order.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeRtdb, asFetch } from '../tools/fake-rtdb.mjs';

const BASE = 'https://family-own.firebaseio.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, what = 'condition', ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) assert.fail('timed out waiting for ' + what);
    await sleep(5);
  }
}

/* ---- the device: a Preferences plugin (the store a real tablet uses — and the only one
        whose read can FAIL; the browser's localStorage fallback answers null instead) ---- */
const prefs = new Map();
let failReads = false;
// a settings write that cannot be stored (the store is full, the bridge is gone): a rotation must stop
// before it empties anything (v1.3.1, review item 12)
let failWrites = false;
const Preferences = {
  get: async ({ key }) => {
    if (failReads) throw new Error('bridge gone');
    return { value: prefs.has(key) ? prefs.get(key) : null };
  },
  set: async ({ key, value }) => {
    if (failWrites && key === 'settings') throw new Error('store full');
    prefs.set(key, String(value));
  },
  remove: async ({ key }) => { prefs.delete(key); }
};
globalThis.window = { Capacitor: { Plugins: { Preferences } } };

/* ---- the database: one in-memory mailbox, reached through the page's own fetch ---- */
const db = createFakeRtdb({ keepAliveMs: 0 });
globalThis.fetch = asFetch(db, { baseUrl: BASE });
// (an emptied database dumps as null — the last family that left took everything with it)
const mailbox = (fid) => { const f = (db.dump() || {}).f; return f && f[fid] ? f[fid] : null; };
const pubLooks = (fid) => db.log.filter((e) => e.method === 'GET' && e.path.endsWith(`/f/${fid}/pub.json`)).length;

const host = await import('../www/js/remotehost.js');
const { getSetting, putAllSettings, getAllSettingsStrict, ACCOUNT } = await import('../www/js/settings.js');
const { isFamilyKey, deriveFamily, newFamilyKey, keyOwnerBinding, keyTag } = await import('../www/js/remotecrypto.js');
// the Drive permission id of the account this device is signed into (app.js hands it over as accountId)
const ACCOUNT_ID = 'permission-id-of-the-family-account';
// the account cannot be NAMED for the next N reads (a token that is not there yet, no network), then it is named again.
// Counted, so a test can tell that its read was the one that failed (accountHidden counts the reads answered with no name)
let accountHideNext = 0;
let accountHidden = 0;
const accountId = async () => { if (accountHideNext > 0) { accountHideNext -= 1; accountHidden += 1; return ''; } return ACCOUNT_ID; };

/* ---- what app.js hands over: the backup, and what a command does ---- */
const calls = { pull: 0, push: 0 };
let backup = { on: true, ok: true };
let pushOk = true;
const changes = [];
// counts what the approval is told: the family key MAY have changed (a settings write landed). peek.js checks its approval then.
let keyNotes = 0;
host.configureRemote({
  pullBackup: async () => { calls.pull += 1; return backup; },
  pushBackup: async () => { calls.push += 1; return pushOk; },
  accountId,
  appStatus: async () => ({ view: 'home' }),
  runCommand: async () => ({ ok: true }),
  applyWant: async () => ({ ok: true }),
  onChange: (kind) => { changes.push(kind); },
  familyKeyMaybeChanged: () => { keyNotes += 1; }
});

const heldKey = () => getSetting(ACCOUNT, host.KEY_SETTING, '');
const fidOf = async (key) => (await deriveFamily(key)).fid;
const engine = () => host.remoteNow();

after(async () => {
  // leave no connection and no timer behind: the test process must end by itself
  try { await host.remoteWatch(false); } catch { /* never throws by contract */ }
  try { await host.remoteForeground(false); } catch { /* never throws by contract */ }
});

test('the database address: one that is not a usable address changes NOTHING; a real one is stored for the whole family', async () => {
  for (const bad of ['not an address', 'http://example.com/db', 'https://user:pw@x.firebaseio.com', 'https://x.firebaseio.com/?a=1', 'ftp://x.firebaseio.com']) {
    assert.deepEqual(await host.writeRemoteDbUrl(bad), { ok: false, reason: 'bad' }, bad);
  }
  assert.equal(await getSetting(ACCOUNT, host.URL_SETTING, ''), '', 'a bad address was stored');
  assert.equal(calls.push, 0, 'and pushed to the family\'s backup');
  assert.equal(engine(), null, 'a refused address is no reason to build an engine');

  // typed with spaces and a trailing slash: stored as the address it is
  assert.deepEqual(await host.writeRemoteDbUrl(`  ${BASE}/  `), { ok: true, pushed: true, url: BASE });
  assert.equal(await getSetting(ACCOUNT, host.URL_SETTING, ''), BASE);
  assert.equal(await host.resolveDbUrl(), BASE, 'the family\'s own address wins over the build\'s');
  assert.equal(calls.push, 1, 'the address travels with the backup');
  assert.ok(engine(), 'the engine exists from the first refresh on');
  assert.equal(engine().state().phase, 'off', 'with no family key the feature is OFF — not broken');
});

test('a CHANGED address is a NEW engine — in place when the write answers — and the same address is no reason for one', async () => {
  const MOVED = 'https://family-moved.firebaseio.com';
  const first = engine();
  // The parent's tab reads "the host has a new engine" as "the address changed": it reads
  // its address form again and takes down the answer it gave about the address before. So
  // the SAME address stored again must not be a new engine — a fresh answer would leave
  // the screen for nothing…
  assert.deepEqual(await host.writeRemoteDbUrl(BASE), { ok: true, pushed: true, url: BASE });
  assert.equal(engine(), first, 'the same address built a second engine');

  // …and a changed one must be — already THE engine at the moment the write answers. That
  // is the moment the tab names it as the one its own save built (saveUrl); an engine that
  // turned up later would be taken for another device's change, and the answer to this
  // save taken down with it. (Asked at once, not waited for: the settings write gets the
  // engine there by itself, 50 ms later.)
  assert.deepEqual(await host.writeRemoteDbUrl(MOVED), { ok: true, pushed: true, url: MOVED });
  const second = engine();
  assert.ok(second && second !== first, 'a changed address left the old engine in place when the write answered');
  assert.equal(await host.resolveDbUrl(), MOVED);

  // AN ADDRESS THAT ARRIVES — what a Drive pull does when another device moved the family:
  // its settings document is applied here, and no call site is involved. The engine built
  // for it is what tells an open tab to read its address form again.
  const doc = await getAllSettingsStrict();
  doc.account[host.URL_SETTING] = { v: BASE, at: doc.account[host.URL_SETTING].at + 1000 };
  await putAllSettings(doc);
  await until(() => engine() !== second, 'the engine an address that ARRIVED builds');
  assert.equal(await host.resolveDbUrl(), BASE);
  await until(() => engine().state().phase === 'off', 'that engine to come up — OFF: an address is not a key');
});

test('the address form reads the store STRICTLY: a store that cannot be read REJECTS — it is never "no database defined" (pre-release review)', async () => {
  // (the address the test before left stored: the family's own one)
  assert.equal((await host.readRemoteDbUrl()).own, BASE, 'the address the family has');
  failReads = true;
  try {
    await assert.rejects(host.readRemoteDbUrl(), /bridge gone/, 'an unreadable store was answered as "no database defined"');
  } finally { failReads = false; }
  assert.equal(await getSetting(ACCOUNT, host.URL_SETTING, ''), BASE, 'the stored address was touched by a read');
});

test('enable: a key is NEVER minted without a backup that was read — and never over a store that could not be', async () => {
  const pushes = calls.push;
  // no backup on this device: a key that cannot travel pairs nothing
  backup = { on: false, ok: false };
  assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'need-backup' });
  // a backup that could not be READ: minting blind would replace the key every other device uses
  backup = { on: true, ok: false };
  assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'retry' });
  // a hook that throws is a backup that was not read
  host.configureRemote({ pullBackup: async () => { throw new Error('offline'); }, pushBackup: async () => true });
  assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'need-backup' });
  host.configureRemote({
    pullBackup: async () => { calls.pull += 1; return backup; },
    pushBackup: async () => { calls.push += 1; return pushOk; },
    accountId,
    appStatus: async () => ({ view: 'home' }),
    runCommand: async () => ({ ok: true }),
    applyWant: async () => ({ ok: true }),
    onChange: (kind) => { changes.push(kind); },
    familyKeyMaybeChanged: () => { keyNotes += 1; }
  });

  // THE STORE CANNOT BE READ. "Is there a key already?" has no answer — and no answer is
  // not "no": the backup was read fine, and a key is still not minted
  backup = { on: true, ok: true };
  failReads = true;
  assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'retry' });
  failReads = false;

  assert.equal(await heldKey(), '', 'a key was minted on one of the refusals');
  assert.equal(calls.push, pushes, 'and something was pushed to the backup');
  assert.equal(engine().state().phase, 'off');
});

let firstKey = '';

test('enable: ONE key is minted, stored as the synced setting, pushed — and the engine comes up on it', async () => {
  const pulls = calls.pull;
  const pushes = calls.push;
  backup = { on: true, ok: true };
  assert.deepEqual(await host.enableRemote(), { ok: true, adopted: false, pushed: true });
  firstKey = await heldKey();
  assert.ok(isFamilyKey(firstKey), 'what was stored is not a family key');
  assert.equal(calls.pull, pulls + 1, 'the backup is pulled FIRST: another device may have switched the feature on already');
  assert.equal(calls.push, pushes + 1, 'the new key travels with ONE push');
  assert.equal(engine().state().phase, 'ready');

  // the key is a STRING in the settings document (the merge breaks ties on String(value))
  const doc = await getAllSettingsStrict();
  assert.equal(typeof doc.account[host.KEY_SETTING].v, 'string');

  // …and this device says it is here, in the mailbox that key — and only that key — names
  const fid = await fidOf(firstKey);
  await host.remoteForeground(true);
  const me = engine().state().deviceId;
  await until(() => { const m = mailbox(fid); return !!(m && m.pub && m.pub.dev && m.pub.dev[me]); }, 'this device\'s card in the family\'s mailbox');
  assert.deepEqual(Object.keys(db.dump().f), [fid], 'something was written outside the family\'s own mailbox');
  // nothing that left the device carries the key
  assert.equal(JSON.stringify(db.dump()).includes(firstKey), false, 'the family key itself is in the database');
  assert.equal(db.log.some((e) => String(e.path).includes(firstKey)), false, 'the family key is in a URL');
});

test('enable again ADOPTS the key that is there: no second key, no push — even when this pull fails', async () => {
  const pushes = calls.push;
  assert.deepEqual(await host.enableRemote(), { ok: true, adopted: true, pushed: true });
  assert.equal(await heldKey(), firstKey, 'a second key was minted over the family\'s');
  backup = { on: true, ok: false };
  assert.deepEqual(await host.enableRemote(), { ok: true, adopted: true, pushed: true }, 'a key already held is adopted whatever this pull did');
  assert.equal(await heldKey(), firstKey);
  assert.equal(calls.push, pushes, 'adopting pushes nothing: there is nothing new to send');
  backup = { on: true, ok: true };
});

test('enable: an account that cannot be NAMED is "retry" — the key that is there is KEPT, never minted over (pre-release review)', async () => {
  const pushes = calls.push;
  // the FIRST read of the account fails and every later one names it: the window in which an enable that judged "no key" would mint
  // over the key it failed to see (the mint asks the account a second time). The gate must answer before that second read.
  await sleep(20); // nothing left over from an earlier test may still be reading the account
  const hiddenBefore = accountHidden;
  accountHideNext = 1;
  let res;
  try { res = await host.enableRemote(); } finally { accountHideNext = 0; }
  assert.equal(accountHidden - hiddenBefore, 1, 'the account was not read on the path this test is about');
  assert.deepEqual(res, { ok: false, reason: 'retry' }, 'a key that is there was replaced while its account could not be named');
  assert.equal(await heldKey(), firstKey, 'the family key was replaced by one nobody else holds');
  assert.equal(calls.push, pushes, 'something was pushed on a refusal');
});

test('the parent\'s tab: opened and closed in one breath is CLOSED; opened, it reads the family\'s shared half', async () => {
  const fid = await fidOf(firstKey);
  const before = pubLooks(fid);
  const a = host.remoteWatch(true);
  const b = host.remoteWatch(false);
  await a; await b;
  await sleep(60);
  assert.equal(pubLooks(fid), before, 'a tab that was closed is being watched');
  assert.equal(engine().state().watching, false);

  await host.remoteWatch(true);
  await until(() => engine().state().pubSynced, 'the shared half, read');
  assert.equal(engine().state().watching, true);
  // (a card is OPENED after the snapshot that carries it arrived — the cipher takes a moment)
  await until(() => engine().listDevices().length > 0, 'the cards in it, opened');
  assert.deepEqual(engine().listDevices().map((d) => d.self), [true], 'this device finds its own card');
  await host.remoteWatch(false);
  assert.equal(engine().state().watching, false);
});

test('a key that ARRIVES WITH A SETTINGS WRITE reaches the running engine — no call site involved', async () => {
  // what a Drive pull does: another device of THIS account rotated the key, and its document is applied here.
  // A rotation writes the key AND its binding (rotateRemoteKey): a key that arrives without its own binding is not proven to be this account's (v1.3.1)
  const peerKey = newFamilyKey();
  const doc = await getAllSettingsStrict();
  const oldFid = await fidOf(firstKey);
  const newFid = await fidOf(peerKey);
  const me = engine().state().deviceId;
  doc.account[host.KEY_SETTING] = { v: peerKey, at: doc.account[host.KEY_SETTING].at + 1000 };
  doc.account[host.OWNER_SETTING] = {
    v: await keyOwnerBinding(ACCOUNT_ID, peerKey),
    at: ((doc.account[host.OWNER_SETTING] || {}).at || 0) + 1000
  };
  await putAllSettings(doc);
  await until(() => { const m = mailbox(newFid); return !!(m && m.pub && m.pub.dev && m.pub.dev[me]); }, 'this device moves to the mailbox the new key names');
  // …and removes its own traces from the one it left
  await until(() => { const m = mailbox(oldFid); return !(m && m.pub && m.pub.dev && m.pub.dev[me]); }, 'its card leaves the old mailbox');
  firstKey = peerKey;

  // A STORE THAT CANNOT BE READ IS NOT "THE FEATURE WAS SWITCHED OFF": the session stays
  failReads = true;
  assert.equal(await host.remoteRefresh(), false, 'an unreadable key was taken for a change');
  assert.equal(engine().state().phase, 'ready', 'a failed read tore a working session down');
  failReads = false;
  assert.equal(await host.remoteRefresh(), false, 'the same key, read again: nothing changed');
});

test('v1.3.1 (review item 12): a reset whose NEW key cannot be stored changes neither the key nor the old mailbox', async () => {
  const before = await heldKey();
  const oldFid = await fidOf(before);
  backup = { on: true, ok: true };
  // a node in the old family's mailbox, which a reset WOULD empty: it must survive a reset that stored no key
  db.dump().f[oldFid].pub.dev.d0000000000000000000 = { n: '0'.repeat(16), c: 'still in the old mailbox' };
  failWrites = true;
  try {
    await assert.rejects(host.rotateRemoteKey(), /store full/, 'a reset whose key could not be stored went on');
  } finally { failWrites = false; }
  assert.equal(await heldKey(), before, 'a reset whose key could not be stored changed the key');
  assert.ok(db.dump().f[oldFid].pub.dev.d0000000000000000000, 'a reset whose key could not be stored emptied the old mailbox');
});

test('reset the pairing: a NEW key and the old mailbox emptied — never without a backup that was read', async () => {
  const oldFid = await fidOf(firstKey);
  backup = { on: false, ok: false };
  assert.deepEqual(await host.rotateRemoteKey(), { ok: false, reason: 'need-backup' });
  backup = { on: true, ok: false };
  assert.deepEqual(await host.rotateRemoteKey(), { ok: false, reason: 'retry' });
  assert.equal(await heldKey(), firstKey, 'a refused reset changed the key');
  assert.ok(mailbox(oldFid), 'a refused reset emptied the mailbox');

  // what ANOTHER device left in the mailbox the family is leaving: this device removes its
  // own traces on any key change — only the reset's wipe takes a stranger's with them
  db.dump().f[oldFid].pub.dev.d0000000000000000000 = { n: '0'.repeat(16), c: 'left behind by a device that is gone' };

  // the push FAILS: the reset still happened here, and the parent is told it has not travelled yet
  backup = { on: true, ok: true };
  pushOk = false;
  assert.deepEqual(await host.rotateRemoteKey(), { ok: true, pushed: false });
  pushOk = true;
  // …and when the reset ANSWERS, the engine already speaks under the new key: a re-read
  // straight after it finds nothing left to change. (The settings write would get there
  // by itself, 50 ms later — which is why WAITING for the new mailbox proves nothing here.)
  assert.equal(await host.remoteRefresh(), false, 'the reset answered while the engine still held the key it had just replaced');
  const next = await heldKey();
  assert.ok(isFamilyKey(next) && next !== firstKey, 'the key did not change');
  const newFid = await fidOf(next);
  const me = engine().state().deviceId;
  await until(() => { const m = mailbox(newFid); return !!(m && m.pub && m.pub.dev && m.pub.dev[me]); }, 'this device says hello under the new key');
  assert.equal(mailbox(oldFid), null, 'the mailbox the family is leaving was not emptied — a device left behind still finds it');
  firstKey = next;
});

test('reset: a key bound to ANOTHER account is replaced, and its mailbox is NOT emptied — only this account\'s own mailbox is ever wiped (pre-release review)', async () => {
  const held = await heldKey();
  const oldFid = await fidOf(held);
  // a node the mailbox keeps while it is not wiped: another device's card, left behind
  db.dump().f[oldFid].pub.dev.d0000000000000000000 = { n: '0'.repeat(16), c: 'left behind by a device of another account' };
  // the same key, but its binding names ANOTHER account (what a copied settings document would carry)
  const doc = await getAllSettingsStrict();
  doc.account[host.OWNER_SETTING] = {
    v: await keyOwnerBinding('another-account', held),
    at: ((doc.account[host.OWNER_SETTING] || {}).at || 0) + 1000
  };
  await putAllSettings(doc);
  backup = { on: true, ok: true };
  assert.equal((await host.rotateRemoteKey()).ok, true, 'a reset that is allowed was refused');
  assert.ok(db.dump().f[oldFid] && db.dump().f[oldFid].pub.dev.d0000000000000000000, 'a reset wiped the mailbox of a key bound to ANOTHER account');
  assert.notEqual(await heldKey(), held, 'the key did not change');
  firstKey = await heldKey();
});

test('the "same press" windows: stored as ONE string, clamped, and what is read back is what the engine uses', async () => {
  const pushes = calls.push;
  const cfg = await host.writeRemoteDedup({ pause: 7, ring: 99999, volume: -3, bogus: 12 });
  assert.equal(cfg.pause, 7);
  assert.equal(cfg.ring, 600, 'a window is bounded');
  assert.equal(cfg.volume, 0);
  assert.equal(Object.hasOwn(cfg, 'bogus'), false, 'a command that does not exist got a window');
  assert.equal(typeof (await getSetting(ACCOUNT, host.DEDUP_SETTING, null)), 'string', 'an object in the settings merge is order-dependent');
  assert.deepEqual(await host.readRemoteDedup(), cfg);
  assert.equal(calls.push, pushes + 1);
});

test('switch off: the key is removed for the whole family, and this device leaves the mailbox', async () => {
  const fid = await fidOf(firstKey);
  const me = engine().state().deviceId;
  assert.deepEqual(await host.disableRemote(), { ok: true, pushed: true });
  assert.equal(await heldKey(), '', 'the key is still in the settings');
  assert.equal(engine().state().phase, 'off');
  await until(() => { const m = mailbox(fid); return !(m && m.pub && m.pub.dev && m.pub.dev[me]); }, 'its card leaves the mailbox');
  // the settings ENTRY stays, stamped: an absent entry could not win the merge against a
  // peer that still holds the old key
  const doc = await getAllSettingsStrict();
  assert.equal(doc.account[host.KEY_SETTING].v, '');
  assert.ok(doc.account[host.KEY_SETTING].at > 0);
  // …and with the feature off nothing is sent anywhere (counted once the goodbye's own
  // requests have all landed: the mailbox has to be quiet before "nothing more" means anything)
  for (let n = -1; n !== db.log.length;) { n = db.log.length; await sleep(30); }
  const requests = db.log.length;
  await host.remoteWatch(true);
  await sleep(80);
  assert.equal(db.log.length, requests, 'a device with the feature off still talks to the database');
  await host.remoteWatch(false);
});

test('the family key\'s tag: nothing while remote control is off, the tag of the key itself while it is on, and a store that cannot be read REJECTS', async () => {
  // the switch-off test before this one left the family without a key: its tag is nothing
  assert.equal(await heldKey(), '', 'the test before left a key behind');
  assert.equal(await host.familyKeyTag(), '', 'a switched-off family has a key tag');
  // on: the tag names the key, and is not the key
  const on = await host.enableRemote();
  assert.equal(on.ok, true, 'the family could not be switched on: ' + on.reason);
  const key = await heldKey();
  const tag = await host.familyKeyTag();
  assert.match(tag, /^[0-9a-f]{16}$/, 'the tag is not 16 lowercase hex digits');
  assert.equal(tag, await keyTag(key), 'the approval would be checked against the tag of another key');
  assert.notEqual(tag, key, 'the tag is the key itself');
  // a store that cannot be read REJECTS: an approval is never judged against "no key"
  failReads = true;
  try {
    await assert.rejects(host.familyKeyTag(), /bridge gone/, 'an unreadable store was answered as "no key"');
  } finally {
    failReads = false;
  }
});

test('a family key that may have changed is told to the approval, and its tag follows: a reset, a key that arrives with a settings write, and a switch-off', async () => {
  const oldTag = await host.familyKeyTag();
  const beforeReset = keyNotes;
  const reset = await host.rotateRemoteKey();
  assert.equal(reset.ok, true, 'the reset was refused: ' + reset.reason);
  await until(() => keyNotes > beforeReset, 'the approval is told of the reset');
  const resetTag = await host.familyKeyTag();
  assert.match(resetTag, /^[0-9a-f]{16}$/, 'the reset tag is not 16 lowercase hex digits');
  assert.notEqual(resetTag, oldTag, 'the reset did not change the tag: the approval for the old key would hold');
  assert.equal(resetTag, await keyTag(await heldKey()), 'the tag is not the tag of the key the reset stored');

  // a key that ARRIVES with a settings write (another device of this account rotated it, and its document is applied here)
  const beforeArrive = keyNotes;
  const peer = newFamilyKey();
  const doc = await getAllSettingsStrict();
  doc.account[host.KEY_SETTING] = { v: peer, at: doc.account[host.KEY_SETTING].at + 1000 };
  doc.account[host.OWNER_SETTING] = {
    v: await keyOwnerBinding(ACCOUNT_ID, peer),
    at: ((doc.account[host.OWNER_SETTING] || {}).at || 0) + 1000
  };
  await putAllSettings(doc);
  await until(() => keyNotes > beforeArrive, 'the approval is told of a key that arrived with a write');
  assert.equal(await host.familyKeyTag(), await keyTag(peer), 'the approval would be checked against a key this device no longer holds');

  // a switch-off: the key is removed, so its tag is nothing, and the approval is told
  const beforeOff = keyNotes;
  assert.deepEqual(await host.disableRemote(), { ok: true, pushed: true });
  await until(() => keyNotes > beforeOff, 'the approval is told of the switch-off');
  assert.equal(await host.familyKeyTag(), '', 'a switched-off family still has a key tag');
});

test('a burst of settings writes is told to the approval ONCE, not once per write: the listener waits 50 ms and tells it once', async () => {
  const doc = await getAllSettingsStrict();
  const before = keyNotes;
  await Promise.all([1, 2, 3, 4, 5].map(() => putAllSettings(doc)));
  await until(() => keyNotes > before, 'the approval is told of the burst');
  await sleep(120);
  assert.ok(keyNotes - before <= 2, `a burst of five writes was told ${keyNotes - before} times`);
});
