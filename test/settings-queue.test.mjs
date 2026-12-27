// settings-queue.test.mjs — the settings document has ONE writer at a time (v1.3.1, review item 2).
//
// Every write is a read-modify-write of the WHOLE document: putSetting reads the store, changes one
// entry and writes everything back, and a Drive pull merges a peer's document into the local one.
// The bridge answers asynchronously, so two writes that start together both read the SAME document,
// and the second write erases the first. In v1.3.0 that was reachable: a PIN, a family key or a
// toggle written while a Drive pull ran could vanish. These tests put an ASYNCHRONOUS store under
// the module, so the race happens the way it happens on a device, and they demand that both writes
// survive. Each test is a sequence on one store, like settings.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const prefs = new Map();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const Preferences = {
  get: async ({ key }) => { await tick(); return { value: prefs.has(key) ? prefs.get(key) : null }; },
  set: async ({ key, value }) => { await tick(); prefs.set(key, String(value)); },
  remove: async ({ key }) => { await tick(); prefs.delete(key); }
};
globalThis.window = { Capacitor: { Plugins: { Preferences } } };

const settings = await import('../www/js/settings.js');
const { getSetting, putSetting, getAllSettingsStrict, mergeSettings, ACCOUNT } = settings;
// dynamic, so that a build WITHOUT the queue fails these tests one by one instead of not loading at all
const updateSettings = settings.updateSettings;

const e = (v, at) => ({ v, at });

test('two settings written at the same time both survive (v1.3.0 lost the first)', async () => {
  prefs.clear();
  await Promise.all([putSetting('p1', 'autoplay', true), putSetting(ACCOUNT, 'pin', 'hash-abc')]);
  assert.equal(await getSetting('p1', 'autoplay', false), true, 'the profile setting was erased by the write that followed it');
  assert.equal(await getSetting(ACCOUNT, 'pin', ''), 'hash-abc');
});

test('a whole-document update waits for the write in flight, and sees it', async () => {
  prefs.clear();
  assert.equal(typeof updateSettings, 'function', 'settings.js exports updateSettings (the one queue every read-modify-write uses)');
  const seen = [];
  const first = putSetting(ACCOUNT, 'x', 1);
  const second = updateSettings((doc) => {
    seen.push(doc.account.x ? doc.account.x.v : null);
    doc.account.y = e(2, 1);
    return doc;
  });
  await Promise.all([first, second]);
  assert.deepEqual(seen, [1], 'the update read the document BEFORE the write that was already in flight');
  assert.equal(await getSetting(ACCOUNT, 'x', null), 1, 'the earlier write was lost to the later update');
  assert.equal(await getSetting(ACCOUNT, 'y', null), 2);
});

test('a pull merged in while a write is in flight keeps both (the Drive pull path)', async () => {
  prefs.clear();
  const remote = { account: { remoteKey: e('from-the-other-device', 5000) }, profiles: {} };
  await Promise.all([
    putSetting(ACCOUNT, 'pin', 'hash-local'),
    updateSettings((local) => mergeSettings(local, remote))
  ]);
  const all = await getAllSettingsStrict();
  assert.equal(all.account.pin.v, 'hash-local', 'the local write was erased by the merge that read before it');
  assert.equal(all.account.remoteKey.v, 'from-the-other-device', 'the pulled entry was erased by the write that read before the merge');
});

test('one update that throws does not block the next, and stores nothing of its own', async () => {
  prefs.clear();
  await putSetting(ACCOUNT, 'before', 'ok');
  await assert.rejects(updateSettings(() => { throw new Error('boom'); }), /boom/);
  await putSetting(ACCOUNT, 'after', 'ok');
  const all = await getAllSettingsStrict();
  assert.equal(all.account.before.v, 'ok', 'the failed update erased what was stored before it');
  assert.equal(all.account.after.v, 'ok', 'a failed update blocked every write queued behind it');
});

test('the Drive pull no longer reads and writes the document as two separate steps (drive.js)', () => {
  // boolean asserts: a failing regex assert would print the whole of drive.js into the log
  const drive = readFileSync(new URL('../www/js/drive.js', import.meta.url), 'utf8');
  assert.ok(!/putAllSettings\(mergeSettings\(/.test(drive),
    'drive.js still reads the settings and writes them back in two steps: a write that lands between them is lost');
  assert.ok(/updateSettings\(\(local\) => mergeSettings\(local, doc\.settings\)\)/.test(drive),
    'the pull merges through the queue, against the document as it is when its turn comes');
});
