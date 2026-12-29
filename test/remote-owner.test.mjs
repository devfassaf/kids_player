// remote-owner.test.mjs — the family key belongs to ONE Google account (isolation, R7/R8).
//
// The leak this closes: the family key lives in the synced ACCOUNT settings, and drive.js
// uploads those settings into WHICHEVER account the device is signed into. A tablet that once
// held the family's key and is then signed into another Google account used to write that key
// into the other account's document — where that account's other devices read it, and could
// command the child's tablet. Now a key carries the binding of the account that minted it, a
// device uses a key only while that binding matches its own account, and a key that is not this
// account's is never uploaded.
//
// Pure rules are tested as values. The host (remotehost.js) is driven for real against the same
// in-memory mailbox the engine suite uses, a Preferences store, and an account that can be
// switched under it. Its own module state makes these tests a sequence.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeRtdb, asFetch } from '../tools/fake-rtdb.mjs';

const BASE = 'https://family-own-owner.firebaseio.com';
const prefs = new Map();
let failReads = false;
const Preferences = {
  get: async ({ key }) => {
    if (failReads) throw new Error('bridge gone');
    return { value: prefs.has(key) ? prefs.get(key) : null };
  },
  set: async ({ key, value }) => { prefs.set(key, String(value)); },
  remove: async ({ key }) => { prefs.delete(key); }
};
globalThis.window = { Capacitor: { Plugins: { Preferences } } };
const db = createFakeRtdb({ keepAliveMs: 0 });
globalThis.fetch = asFetch(db, { baseUrl: BASE });

const host = await import('../www/js/remotehost.js');
const { getSetting, putSetting, getAllSettingsStrict, ACCOUNT } = await import('../www/js/settings.js');
const { newFamilyKey, ownerBinding, keyOwnerBinding } = await import('../www/js/remotecrypto.js');
const { ownerVerdict, familyKeyPushPlan, OWNER_BINDING_RE } = await import('../www/js/remotelogic.js');

const ME = 'permission-id-of-the-family-account';
const OTHER = 'permission-id-of-some-other-account';
// the account this device is signed into right now; null = "cannot be named" (no token, no network)
let signedInAs = ME;
let pushes = 0;
// the family key the signed-in account's own Drive document holds ('' = none): what a push reads before it may claim a key
let documentKey = '';
host.configureRemote({
  pullBackup: async () => ({ on: true, ok: true }),
  // what drive.js does on a push, reduced to the part under test: the account's document is read, and the
  // family key is judged against it — filterFamilySettings writes this device's claim only when the document holds it
  pushBackup: async () => {
    pushes += 1;
    const remote = { account: documentKey ? { [host.KEY_SETTING]: { v: documentKey, at: 1 } } : {}, profiles: {} };
    await host.filterFamilySettings(await getAllSettingsStrict(), remote);
    return true;
  },
  accountId: async () => {
    if (signedInAs === null) throw new Error('no-token');
    return signedInAs;
  },
  appStatus: async () => ({ view: 'home' }),
  runCommand: async () => ({ ok: true }),
  applyWant: async () => ({ ok: true })
});

// The family's own address, written into this test's own store: the engine then talks only to the fake
// database above. Without it the engine falls back to the address the build ships with (keys.local.js),
// which a clean checkout does not have — the engine stayed unconfigured and two tests failed there.
await host.writeRemoteDbUrl(BASE);

const keyNow = () => getSetting(ACCOUNT, host.KEY_SETTING, '');
const ownerNow = () => getSetting(ACCOUNT, host.OWNER_SETTING, '');
const entry = (v) => ({ v, at: 1 });

after(async () => {
  try { await host.remoteWatch(false); } catch { /* never throws by contract */ }
  try { await host.remoteForeground(false); } catch { /* never throws by contract */ }
});

/* ---------- the pure rules ---------- */

test('the binding is a SHA-256 digest of the permission id under a fixed label — never the id itself', async () => {
  const a = await ownerBinding(ME);
  assert.match(a, OWNER_BINDING_RE, 'a binding is 64 lowercase hex characters');
  assert.equal(a, await ownerBinding(ME), 'the same account always gives the same binding');
  assert.notEqual(a, await ownerBinding(OTHER), 'two accounts never share a binding');
  assert.ok(!a.includes(ME), 'the binding does not carry the id');
  assert.equal(await ownerBinding(''), '', 'an unknown id is NO binding');
  assert.equal(await ownerBinding(undefined), '', 'a missing id is NO binding');
});

test('ownerVerdict: a key is judged against the account this device is signed into', async () => {
  const mine = await ownerBinding(ME);
  const foreign = await ownerBinding(OTHER);
  assert.equal(ownerVerdict({ key: '', bound: mine, mine }), 'none', 'no key — nothing to protect');
  assert.equal(ownerVerdict({ key: 'k', bound: mine, mine: '' }), 'unknown', 'a key and no account to judge it by');
  assert.equal(ownerVerdict({ key: 'k', bound: mine, mine: 'not-a-binding' }), 'unknown', 'junk is not an account');
  assert.equal(ownerVerdict({ key: 'k', bound: '', mine }), 'unclaimed', 'a key minted before owners existed is unproven');
  assert.equal(ownerVerdict({ key: 'k', bound: mine, mine }), 'mine');
  assert.equal(ownerVerdict({ key: 'k', bound: foreign, mine }), 'foreign', 'another account\'s key is inert here');
  assert.equal(ownerVerdict({ key: 7, bound: mine, mine }), 'none', 'a key that is not text is no key');
  assert.equal(ownerVerdict({ key: 'k', bound: { v: mine }, mine }), 'unclaimed', 'a binding that is not text is no binding');
});

test('familyKeyPushPlan: a key that is not this account\'s leaves the device only after the account\'s own document says so', async () => {
  const mine = await ownerBinding(ME);
  const foreign = await ownerBinding(OTHER);
  const none = familyKeyPushPlan({ verdict: 'none' });
  assert.deepEqual(none, { needRemote: false, withhold: false, claim: false }, 'nothing to withhold, nothing to read');
  assert.deepEqual(familyKeyPushPlan({ verdict: 'mine', key: 'k' }), { needRemote: false, withhold: false, claim: false });
  assert.deepEqual(familyKeyPushPlan({ verdict: 'foreign', key: 'k' }), { needRemote: true, withhold: true, claim: false });
  assert.deepEqual(familyKeyPushPlan({ verdict: 'unknown', key: 'k' }), { needRemote: true, withhold: true, claim: false });
  assert.deepEqual(familyKeyPushPlan({ verdict: 'unclaimed', key: 'k', documentKey: 'other' }),
    { needRemote: true, withhold: true, claim: false }, 'a different key in the document proves nothing');
  assert.deepEqual(familyKeyPushPlan({ verdict: 'unclaimed', key: 'k', documentKey: '' }),
    { needRemote: true, withhold: true, claim: false }, 'an empty document proves nothing');
  assert.deepEqual(familyKeyPushPlan({ verdict: 'unclaimed', key: 'k', documentKey: 'k' }),
    { needRemote: true, withhold: false, claim: true }, 'the account\'s own document holds this exact key: it is the account\'s');
  assert.ok(mine && foreign, 'the bindings are real values');
});

/* ---------- the host, driven for real ---------- */

test('minting binds the new key to THIS account: the key is written first, its binding second', async () => {
  assert.equal(await keyNow(), '', 'a fresh device holds no key');
  const r = await host.enableRemote();
  assert.equal(r.ok, true, 'the switch is turned on: ' + JSON.stringify(r));
  const key = await keyNow();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/, 'a family key was minted');
  assert.equal(await ownerNow(), await keyOwnerBinding(ME, await keyNow()), 'the key is bound to the account that minted it, by its own fingerprint (v1.3.1)');
  assert.equal(await host.familyKeyNeedsRemote(), false, 'a key of this account is never withheld from this account\'s document');
});

test('a device that signs into ANOTHER account: its key is inert there, and it is withheld from that account\'s document', async () => {
  const key = await keyNow();
  // THE OUTCOME, not the return value. A refresh that was already running when the account changed (a settings
  // write asks for one, remotehost.js) may apply the switch first, and the refresh that follows then has nothing
  // new to report — probed: with one in flight, `remoteRefresh()` answered false here. What must hold is that the
  // engine no longer uses the foreign key, whichever refresh saw the switch.
  const inFlight = host.remoteRefresh();
  signedInAs = OTHER;
  await host.remoteRefresh();
  await inFlight;
  assert.equal(host.remoteNow().state().phase, 'off', 'the engine stops using a key that is not this account\'s');
  assert.equal(await keyNow(), key, 'the key stays on the device, unused — nothing was erased under the other account');
  assert.equal(await host.familyKeyNeedsRemote(), true, 'the push must read the other account\'s document first');

  // what drive.js uploads: the other account's document holds no key, and the local bag must not carry ours
  const local = { account: { [host.KEY_SETTING]: entry(key), [host.OWNER_SETTING]: entry(await keyOwnerBinding(ME, key)), pin: entry('h') }, profiles: {} };
  const out = await host.filterFamilySettings(local, { account: {}, profiles: {} });
  assert.equal(out.account[host.KEY_SETTING], undefined, 'the family key is never uploaded to another account');
  assert.equal(out.account[host.OWNER_SETTING], undefined, 'nor its binding');
  assert.deepEqual(out.account.pin, entry('h'), 'the other settings still travel as before');
  assert.equal(local.account[host.KEY_SETTING].v, key, 'the input is never mutated');
});

test('the other account\'s own key is NOT overwritten: the withheld bag is merged against its document', async () => {
  const theirs = newFamilyKey();
  const local = { account: { [host.KEY_SETTING]: entry(await keyNow()), [host.OWNER_SETTING]: entry(await keyOwnerBinding(ME, await keyNow())) }, profiles: {} };
  const remote = { account: { [host.KEY_SETTING]: entry(theirs), [host.OWNER_SETTING]: entry(await keyOwnerBinding(OTHER, theirs)) }, profiles: {} };
  const out = await host.filterFamilySettings(local, remote);
  assert.equal(out.account[host.KEY_SETTING], undefined, 'our key is withheld; the merge then keeps THEIR key from the document');
  assert.equal(out.account[host.OWNER_SETTING], undefined, 'our binding is withheld too');
});

test('an account that cannot be NAMED: the key is not used, nothing is minted over it, and switching off writes nothing', async () => {
  const key = await keyNow();
  signedInAs = null;
  // the engine keeps the key it verified a moment ago; what must not move is the STORE, and a refresh never throws
  assert.equal(typeof (await host.remoteRefresh()), 'boolean', 'a refresh that cannot name the account answers, it does not throw');
  assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'retry' }, 'a switch that cannot tell whose key this is answers "retry"');
  assert.deepEqual(await host.rotateRemoteKey(), { ok: false, reason: 'retry' }, 'a reset cannot bind a new key to an unnamed account');
  assert.deepEqual(await host.disableRemote(), { ok: false, reason: 'retry' }, 'a switch-off cannot tell whose key it turns off');
  assert.equal(await keyNow(), key, 'the key is untouched by every writer that could not name the account');
  assert.equal(await host.familyKeyNeedsRemote(), true, 'the push reads the account\'s document before it uploads anything');
});

test('switching off a key that belongs to another account writes nothing to any document', async () => {
  signedInAs = OTHER;
  const key = await keyNow();
  assert.deepEqual(await host.disableRemote(), { ok: false, reason: 'account' });
  assert.equal(await keyNow(), key, 'the other account\'s key is not ours to switch off');
  assert.equal(await ownerNow(), await keyOwnerBinding(ME, await keyNow()), 'its binding is not rewritten either');
});

test('switching ON over a key that belongs to another account writes nothing either: refused as switching it off is (v1.3.2)', async () => {
  signedInAs = OTHER;
  const key = await keyNow();
  assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'account' }, 'a switch-on refuses it, as the switch-off does');
  assert.equal(await keyNow(), key, 'the other account\'s key is not replaced by a key minted for this one');
  assert.equal(await ownerNow(), await keyOwnerBinding(ME, await keyNow()), 'its binding is not rewritten either');
});

test('back on the family account: the key comes back to life without a new key being minted', async () => {
  const key = await keyNow();
  signedInAs = ME;
  await host.remoteRefresh(); // the outcome is asserted, not who saw it (see the switch test above)
  assert.equal(host.remoteNow().state().phase, 'ready', 'the same key is in use again');
  assert.equal(await keyNow(), key, 'no new key was minted');
  assert.equal(await host.familyKeyNeedsRemote(), false);
});

test('a LEGACY key (no binding yet) is never minted over and never uploaded unproven — and is claimed by the account\'s own document', async () => {
  const key = await keyNow();
  await putSetting(ACCOUNT, host.OWNER_SETTING, '');  // the state every key minted before owners is in
  // The reset starts a refresh 50 ms later (a settings write does, remotehost.js). Until the proof below, the
  // account's document holds NO key, so that refresh can only withhold the key, never claim it. A claim made in
  // this window (a stalled event loop is enough) would make the checks below read a key that is already proven.
  documentKey = '';
  assert.equal(await host.familyKeyNeedsRemote(), true, 'an unproven key is read against the account\'s document first');
  // the account's own document holds that key (the device that minted it pushed it there): the push may claim it
  documentKey = key;
  const before = pushes;
  const r = await host.enableRemote();
  assert.equal(r.ok, true, 'switching on adopts the key that is there, it does not mint a second one');
  assert.equal(r.adopted, true);
  assert.equal(await keyNow(), key, 'the family key is the same key');
  assert.ok(pushes > before, 'the claim is proven by a push that reads the account\'s document');
});

test('switching off on a device whose key is not yet proven writes nothing until the proof is in', async () => {
  const key = await keyNow();
  await putSetting(ACCOUNT, host.OWNER_SETTING, '');
  // the push cannot prove it (the hook never claims): the switch-off is refused, the family keeps its key
  const realPush = pushes;
  host.configureRemote({
    pullBackup: async () => ({ on: true, ok: true }),
    pushBackup: async () => { pushes += 1; return true; },
    accountId: async () => signedInAs,
    appStatus: async () => ({ view: 'home' }),
    runCommand: async () => ({ ok: true }),
    applyWant: async () => ({ ok: true })
  });
  const r = await host.disableRemote();
  assert.ok(pushes > realPush, 'the proof was attempted before anything was switched off');
  assert.deepEqual(r, { ok: false, reason: 'account' }, 'an unproven key is not switched off');
  assert.equal(await keyNow(), key, 'and the family keeps its key');
});

test('switching off the family\'s own key clears the key AND its binding', async () => {
  // restore an own, bound key first (the proof above may or may not have claimed it)
  const fresh = newFamilyKey();
  await putSetting(ACCOUNT, host.KEY_SETTING, fresh);
  await putSetting(ACCOUNT, host.OWNER_SETTING, await keyOwnerBinding(ME, fresh));
  assert.equal((await host.disableRemote()).ok, true);
  assert.equal(await keyNow(), '');
  assert.equal(await ownerNow(), '');
  assert.equal(await host.familyKeyNeedsRemote(), false, 'nothing to withhold once it is off');
});

test('a store that cannot be read still stops the switch: nothing is minted over an unseen key', async () => {
  failReads = true;
  try {
    assert.deepEqual(await host.enableRemote(), { ok: false, reason: 'retry' });
    await assert.rejects(() => host.familyKeyNeedsRemote());
  } finally { failReads = false; }
});
