// remote-build-address.test.mjs — review item 12 (v1.3.1): an engine is never built on the database the
// BUILD ships, because the family's own address could not be READ. "What could not be read is never taken
// for empty" (CLAUDE.md): an unreadable address is UNKNOWN, and the build's database is not its stand-in.
//
// A fresh process on purpose: the engine is module state, so "no engine yet" is only true at the start.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeRtdb, asFetch } from '../tools/fake-rtdb.mjs';

const BASE = 'https://family-build-address.firebaseio.com';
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
const ACCOUNT_ID = 'permission-id-of-the-family-account';
host.configureRemote({
  pullBackup: async () => ({ on: true, ok: true }),
  pushBackup: async () => true,
  accountId: async () => ACCOUNT_ID,
  appStatus: async () => ({ view: 'home' }),
  runCommand: async () => ({ ok: true }),
  applyWant: async () => ({ ok: true })
});

after(async () => {
  try { await host.remoteWatch(false); } catch { /* never throws by contract */ }
  try { await host.remoteForeground(false); } catch { /* never throws by contract */ }
});

test('an address that cannot be READ builds NO engine — the database the build ships is not its stand-in', async () => {
  assert.equal(host.remoteNow(), null, 'a fresh process has no engine');
  failReads = true;
  try { await host.remoteRefresh(); } finally { failReads = false; }
  assert.equal(host.remoteNow(), null, 'an engine was built while the family\'s address was unknown — on the build\'s own database');
});

test('the family\'s stored address is the one the engine is built on, once it can be read', async () => {
  prefs.set('settings', JSON.stringify({ account: { [host.URL_SETTING]: { v: BASE, at: 1000 } }, profiles: {} }));
  await host.remoteRefresh();
  const e = host.remoteNow();
  assert.ok(e, 'the engine is built when the address can be read');
  assert.equal(await host.resolveDbUrl(), BASE, 'the family\'s own address wins over the build\'s');
});

test('an address that becomes unreadable while an engine runs leaves that engine running, unchanged', async () => {
  const first = host.remoteNow();
  assert.ok(first, 'the engine from the test before is running');
  failReads = true;
  try { await host.remoteRefresh(); } finally { failReads = false; }
  assert.equal(host.remoteNow(), first, 'a read that failed rebuilt the engine');
});
