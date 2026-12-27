// remote-owner-binding.test.mjs — v1.3.1 review item 1: the owner binding is a fingerprint of THE KEY.
//
// v1.3.0 bound a family key to its account with SHA-256('kp-owner|' + permissionId): a fact about the
// account alone. The key and its binding are two synced settings, and each merges by its OWN timestamp,
// so a device could end up holding account X's key beside account Y's binding. Signed into Y, that key
// was judged Y's and pushed into Y's document. The binding now covers the key itself, and a binding an
// older build wrote is never proof: the account's own document must hold the same key.
//
// The host (remotehost.js) runs for real against the emulator, a Preferences store, and an account that
// can be switched under it. Each file of the suite is its own process, so this file owns its state.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeRtdb, asFetch } from '../tools/fake-rtdb.mjs';

const BASE = 'https://family-own-binding.firebaseio.com';
const prefs = new Map();
const Preferences = {
  get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key) : null }),
  set: async ({ key, value }) => { prefs.set(key, String(value)); },
  remove: async ({ key }) => { prefs.delete(key); }
};
globalThis.window = { Capacitor: { Plugins: { Preferences } } };
const db = createFakeRtdb({ keepAliveMs: 0 });
globalThis.fetch = asFetch(db, { baseUrl: BASE });

const host = await import('../www/js/remotehost.js');
const { getSetting, putSetting, getAllSettingsStrict, ACCOUNT } = await import('../www/js/settings.js');
const { newFamilyKey, ownerBinding, keyOwnerBinding } = await import('../www/js/remotecrypto.js');

const ME = 'permission-id-of-the-family-account';
const OTHER = 'permission-id-of-some-other-account';
// the account this device is signed into right now
let signedInAs = ME;
// the family key the signed-in account's Drive document holds ('' = none), as a push reads it
let documentKey = '';
let pushes = 0;
host.configureRemote({
  pullBackup: async () => ({ on: true, ok: true }),
  // what drive.js does on a push, reduced to the part under test: the account's document is read,
  // and the withheld bag is judged against it (filterFamilySettings writes the claim when it holds the key)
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

const keyNow = () => getSetting(ACCOUNT, host.KEY_SETTING, '');
const ownerNow = () => getSetting(ACCOUNT, host.OWNER_SETTING, '');
const entry = (v, at) => ({ v, at });
/** Replace the whole settings document, as a merge of two devices' stores would leave it. */
const writeStore = (account) => prefs.set('settings', JSON.stringify({ account, profiles: {} }));

after(async () => {
  try { await host.remoteWatch(false); } catch { /* never throws by contract */ }
  try { await host.remoteForeground(false); } catch { /* never throws by contract */ }
});

test('the binding is a fingerprint of the key: not the v1.3.0 account binding, and different for each key and each account', async () => {
  const k1 = newFamilyKey();
  const k2 = newFamilyKey();
  const b1 = await keyOwnerBinding(ME, k1);
  assert.match(b1, /^[0-9a-f]{64}$/, 'SHA-256 in lowercase hex, like every binding');
  assert.notEqual(b1, await ownerBinding(ME), 'the v1.3.0 binding said nothing about the key — this one must');
  assert.notEqual(b1, await keyOwnerBinding(ME, k2), 'another key, another binding');
  assert.notEqual(b1, await keyOwnerBinding(OTHER, k1), 'another account, another binding');
  assert.equal(await keyOwnerBinding('', k1), '', 'no account, no binding');
  assert.equal(await keyOwnerBinding(ME, ''), '', 'no key, no binding');
});

test('minting binds the new key to THIS account by its fingerprint', async () => {
  writeStore({});
  signedInAs = ME;
  const r = await host.enableRemote();
  assert.equal(r.ok, true, 'the switch is turned on: ' + JSON.stringify(r));
  const key = await keyNow();
  assert.equal(await ownerNow(), await keyOwnerBinding(ME, key), 'the key is bound to its own fingerprint and to this account');
});

test('a key merged beside ANOTHER account\'s binding is not this account\'s, and never reaches this account\'s document', async () => {
  // the merge outcome: account X's key (newer) beside a binding of account Y (older), read while signed into Y
  const theirs = newFamilyKey();
  writeStore({ [host.KEY_SETTING]: entry(theirs, 2000), [host.OWNER_SETTING]: entry(await ownerBinding(OTHER), 1000) });
  signedInAs = OTHER;
  documentKey = '';
  assert.equal(await host.familyKeyNeedsRemote(), true, 'the key is not proven to be Y\'s: the push must read Y\'s document first');
  const out = await host.filterFamilySettings(await getAllSettingsStrict(), { account: {}, profiles: {} });
  assert.equal(out.account[host.KEY_SETTING], undefined, 'the key is withheld from Y\'s document');
  assert.equal(out.account[host.OWNER_SETTING], undefined, 'and so is the binding');
});

test('a binding an OLDER build wrote is not proof: the account\'s own document must hold the same key, and then the claim is rewritten', async () => {
  const key = newFamilyKey();
  writeStore({ [host.KEY_SETTING]: entry(key, 1000), [host.OWNER_SETTING]: entry(await ownerBinding(ME), 1000) });
  signedInAs = ME;
  documentKey = '';
  assert.equal(await host.familyKeyNeedsRemote(), true, 'a legacy binding of this account alone proves nothing');
  documentKey = key;
  await host.filterFamilySettings(await getAllSettingsStrict(), { account: { [host.KEY_SETTING]: entry(key, 1) }, profiles: {} });
  assert.equal(await ownerNow(), await keyOwnerBinding(ME, key), 'the claim is written in the new form');
  assert.equal(await host.familyKeyNeedsRemote(), false, 'and the key is this account\'s from now on');
});

test('switching on a LEGACY key the family\'s own document does not hold is not a switch-on: reason "unproven", nothing minted, nothing claimed', async () => {
  const key = newFamilyKey();
  const legacy = await ownerBinding(ME);
  writeStore({ [host.KEY_SETTING]: entry(key, 1000), [host.OWNER_SETTING]: entry(legacy, 1000) });
  signedInAs = ME;
  documentKey = '';  // the push proves nothing: the key stays unproven after it
  const r = await host.enableRemote();
  assert.deepEqual(r, { ok: false, reason: 'unproven' }, 'an unproven key was answered as switched on: ' + JSON.stringify(r));
  assert.equal(await keyNow(), key, 'the key was replaced');
  assert.equal(await ownerNow(), legacy, 'the legacy binding was rewritten without the family\'s document holding the key');
});
