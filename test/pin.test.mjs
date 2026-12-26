// pin.js — the parent gate. Unpinned until v1.0.20, which is uncomfortable for the one
// check standing between a 5-year-old and "delete everything" / "exit the app" / "install
// an update". The threat model is a child, not an attacker, but the CODE still has to
// behave: store a hash and not the digits, accept only the right PIN, and forget it on
// clear. platform.js falls back to localStorage off-device, so a stub is all we need.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear()
};

const pin = await import('../www/js/pin.js');

/**
 * The stored hash, dug out of the synced settings document (v1.0.25 moved the PIN there
 * so one family code opens the parent screen on every device). Reading the ENTRY rather
 * than the whole blob matters: the document also carries an `at` timestamp, and a
 * timestamp can contain the PIN's digits by pure chance — asserting "1234 is not in
 * storage" against the raw JSON is a test that fails a few times a year for no reason.
 */
const storedHash = () => {
  for (const raw of store.values()) {
    try {
      const v = JSON.parse(raw);
      if (v && v.account && v.account.pin) return String(v.account.pin.v ?? '');
    } catch {}
  }
  return '';
};

test('a fresh install has no PIN, and verify refuses everything', async () => {
  store.clear();
  assert.equal(await pin.hasPin(), false);
  // load-bearing: with no PIN stored, verify must not accept '' / undefined and hand a
  // child the parent screen
  for (const attempt of ['', '0000', '1234', undefined, null]) {
    assert.equal(await pin.verifyPin(attempt), false, JSON.stringify(attempt));
  }
});

test('the PIN round-trips, and the digits are NOT what gets stored', async () => {
  store.clear();
  await pin.setPin('1234');
  assert.equal(await pin.hasPin(), true);
  assert.equal(await pin.verifyPin('1234'), true);

  const stored = storedHash();
  assert.ok(!stored.includes('1234'), 'the plaintext PIN is in storage: ' + stored);
  assert.ok(stored.length >= 16, 'stored value looks too short to be a digest: ' + stored);
});

test('an EXISTING install keeps its PIN when the app updates (v1.0.25)', async () => {
  // THE upgrade path, and it shipped broken until the browser caught it. v1.0.25 moved
  // the hash into the synced settings channel; every installed app already has one in
  // Preferences under the legacy key, and it must be lifted across. Losing it does not
  // just inconvenience a parent — with no PIN stored, `startPin` runs its SETUP flow, so
  // the next person to tap the 🔒 chooses the new code. On a child's tablet that is the
  // child.
  //
  // Why the rest of this file did not catch it: every other test calls setPin() first,
  // which writes the channel — so the lift branch was never executed. The bug was a
  // default-parameter subtlety (`getSetting(scope, name, undefined)` triggers
  // `fallback = null`, so "never written" read as "already migrated").
  store.clear();
  store.set('pin', 'legacy-hash-from-an-older-version');

  assert.equal(await pin.hasPin(), true, 'the parent gate vanished on update');
  assert.equal(storedHash(), 'legacy-hash-from-an-older-version', 'the hash was not lifted');
  assert.equal(store.get('pin'), undefined,
    'the legacy key survived — two sources of truth, and a PIN change on one device would not stick');

  // idempotent: a second read must not re-lift or clobber
  await pin.hasPin();
  assert.equal(storedHash(), 'legacy-hash-from-an-older-version');
});

test('a PIN cleared on ONE device is not resurrected by the legacy key', async () => {
  // clearPin writes an explicit '' rather than deleting the entry. If it deleted it, the
  // next read would see "never written" and lift the old Preferences hash straight back.
  store.clear();
  await pin.setPin('4321');
  assert.equal(await pin.hasPin(), true);
  await pin.clearPin();
  assert.equal(await pin.hasPin(), false);
  store.set('pin', 'a-stale-legacy-hash'); // e.g. restored from a backup
  assert.equal(await pin.hasPin(), false, 'a cleared PIN came back from the legacy key');
});

test('a parent code that could not be READ is not "no code": the gate never offers to choose a new one (v1.2.0)', async () => {
  // Every door in the app asks hasPin() and opens the SETUP flow when the answer is no. The
  // settings store is read through the native bridge, and a read that failed used to come
  // back as "nothing stored" — so one bad read handed whoever was holding the tablet the
  // chance to choose the parent code, and the gate then opened for them.
  store.clear();
  await pin.setPin('1234');
  const before = storedHash();
  assert.ok(before, 'a code is stored');
  let failing = true;
  const writes = [];
  globalThis.window = { Capacitor: { Plugins: { Preferences: {
    // the settings document cannot be read; every other key answers (the legacy key is gone)
    get: async ({ key }) => {
      if (failing && key === 'settings') throw new Error('bridge not ready');
      return { value: store.has(key) ? store.get(key) : null };
    },
    set: async ({ key, value }) => { writes.push(key); store.set(key, value); },
    remove: async ({ key }) => { store.delete(key); }
  } } } };
  try {
    await assert.rejects(() => pin.hasPin(), /bridge not ready/, 'NOT "false" — false is what opens the setup flow');
    await assert.rejects(() => pin.verifyPin('1234'), /bridge not ready/);
    await assert.rejects(() => pin.verifyPin(''), /bridge not ready/);
    // …and a code chosen in that moment is not written over the family's
    await assert.rejects(() => pin.setPin('9999'), /bridge not ready/);
    await assert.rejects(() => pin.clearPin(), /bridge not ready/);
    assert.deepEqual(writes, [], 'nothing was written');
    assert.equal(storedHash(), before);
    // the door itself: unknown asks for the CODE, never for a new one
    assert.equal(await pin.pinGateMode(), 'verify');
    // the store answers again: the same code, and only that code
    failing = false;
    assert.equal(await pin.pinGateMode(), 'verify');
    assert.equal(await pin.hasPin(), true);
    assert.equal(await pin.verifyPin('1234'), true);
    assert.equal(await pin.verifyPin('9999'), false);
  } finally { delete globalThis.window; }
  // 'setup' is offered in exactly one case: the store ANSWERED, and holds no code
  store.clear();
  assert.equal(await pin.pinGateMode(), 'setup');
  await pin.setPin('1234');
  assert.equal(await pin.pinGateMode(), 'verify');
  await pin.clearPin();
  assert.equal(await pin.pinGateMode(), 'setup', 'a code the parent cleared is no code');
});

test('a wrong PIN is refused — including near-misses and junk', async () => {
  store.clear();
  await pin.setPin('1234');
  for (const attempt of ['1235', '123', '12345', '4321', ' 1234', '1234 ', '', null, undefined]) {
    assert.equal(await pin.verifyPin(attempt), false, JSON.stringify(attempt));
  }
  // Documented, harmless: the digits are hashed as a string, so the NUMBER 1234 is the
  // same PIN. The keypad only ever produces strings; this is not a bypass, and pinning
  // it here means a future "tighten the input" change has to be deliberate.
  assert.equal(await pin.verifyPin(1234), true);
});

test('changing the PIN invalidates the old one; clearing removes the gate', async () => {
  store.clear();
  await pin.setPin('1111');
  await pin.setPin('2222');
  assert.equal(await pin.verifyPin('1111'), false, 'the OLD pin still opens the gate');
  assert.equal(await pin.verifyPin('2222'), true);

  await pin.clearPin();
  assert.equal(await pin.hasPin(), false);
  assert.equal(await pin.verifyPin('2222'), false);
});

test('the same PIN is stored differently each time (a salt per record), and every record verifies', async () => {
  store.clear();
  await pin.setPin('9876');
  const first = storedHash();
  await pin.setPin('9876');
  // The HASH, not the whole document: since v1.0.25 the record also carries an `at`
  // stamp, and two writes a millisecond apart legitimately differ in it.
  assert.notEqual(storedHash(), first, 'the same PIN was stored the same way twice: there is no salt');
  assert.match(storedHash(), /^p2:[0-9a-f]{32}:200000:[0-9a-f]{64}$/, 'the record format: ' + storedHash());
  assert.equal(await pin.verifyPin('9876'), true);
  assert.equal(await pin.verifyPin('9877'), false);
});

test('a record of an EARLIER version opens with its code and is written again in the salted form', async () => {
  store.clear();
  await pin.setPin('1111');
  // what an earlier version wrote for 2468: an unsalted SHA-256 of 'kp:' + the digits
  const { createHash } = await import('node:crypto');
  const legacy = createHash('sha256').update('kp:2468').digest('hex');
  const doc = JSON.parse(store.get('settings'));
  doc.account.pin = { v: legacy, at: Date.now() + 1 };
  store.set('settings', JSON.stringify(doc));

  assert.equal(await pin.verifyPin('0000'), false, 'a wrong code opened an earlier record');
  assert.equal(storedHash(), legacy, 'a wrong code rewrote the earlier record');
  assert.equal(await pin.verifyPin('2468'), true, 'the earlier record did not open with its own code');
  assert.match(storedHash(), /^p2:/, 'the earlier record was not written again in the salted form');
  assert.equal(await pin.verifyPin('2468'), true, 'the salted record does not open with the same code');
  assert.equal(await pin.verifyPin('2469'), false);
});

test('without WebCrypto nothing is stored, and a salted record does not open the gate (fail closed)', async () => {
  store.clear();
  await pin.setPin('1234');
  const record = storedHash();
  const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    // getter-only on globalThis in node, hence defineProperty rather than assignment
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    await assert.rejects(() => pin.setPin('9999'), /nocrypto/, 'a PIN was stored without WebCrypto');
    assert.equal(storedHash(), record, 'the stored record was replaced');
    await assert.rejects(() => pin.verifyPin('1234'), /nocrypto/, 'a salted record was checked without WebCrypto');
  } finally {
    Object.defineProperty(globalThis, 'crypto', realCrypto);
  }
  assert.equal(await pin.verifyPin('1234'), true, 'the record opens again once WebCrypto is back');
});

test('a NUMERIC pin is the same PIN as its digits, not collapsed to one constant', async () => {
  // The legacy hash coerced its input AFTER reading `.length`, so every number hashed to the
  // same constant and setPin(1234) then verifyPin(9999) opened the parent gate. The salted
  // record must keep both the coercion and the digits-are-the-PIN rule.
  store.clear();
  await pin.setPin(1234);
  assert.equal(await pin.verifyPin(9999), false, 'ANY 4-digit number opened the gate');
  assert.equal(await pin.verifyPin(1234), true);
  assert.equal(await pin.verifyPin('1234'), true, 'the number and its digits are one PIN');
  const stored = storedHash();
  assert.ok(stored.startsWith('p2:'), 'the salted record was not written: ' + stored);
  assert.ok(!stored.includes('1234'), 'the plaintext PIN is in storage: ' + stored);
});
