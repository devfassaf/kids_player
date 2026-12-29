// settings.js — the synced settings channel (v1.0.25). Before it, the only setting that
// travelled between a family's devices was libraryChannels.autoApprove, and THAT field is
// the cautionary tale this file exists to prevent repeating: nobody stamped its timestamp,
// so the merge compared 0 > 0, the first document always won, and merge(A,B) !== merge(B,A)
// — the documented commutativity invariant was provably false. The suite missed it because
// the fixtures carried timestamps: it pinned the fixture, not the production path.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear()
};

const {
  getSetting, getSettingStrict, getSettings, putSetting, getAllSettings, getAllSettingsStrict, putAllSettings, mergeSettings, mergeSettingEntry,
  onSettingsWritten, ACCOUNT
} = await import('../www/js/settings.js');

const e = (v, at) => ({ v, at });

/* ---------------- storage ---------------- */

test('a setting round-trips per profile and per account, without colliding', async () => {
  store.clear();
  await putSetting('p1', 'exitLock', true);
  await putSetting('p2', 'exitLock', false);
  await putSetting(ACCOUNT, 'pin', 'hash-abc');

  assert.equal(await getSetting('p1', 'exitLock', false), true);
  assert.equal(await getSetting('p2', 'exitLock', false), false, 'one child leaked into the other');
  assert.equal(await getSetting(ACCOUNT, 'pin', ''), 'hash-abc');
  // a profile that never wrote gets the default, not the sibling's answer
  assert.equal(await getSetting('p3', 'exitLock', false), false);
});

test('an explicit FALSE is an answer, not an absence', async () => {
  // The whole point of the fallback contract. If a written `false` fell back to the
  // default, turning the exit lock (default off) or share-approval (default ON) off would
  // silently turn it back on at the next read — the parent would flip a switch that
  // refuses to stay flipped.
  store.clear();
  await putSetting('p1', 'shareApproval', false);
  assert.equal(await getSetting('p1', 'shareApproval', true), false);
  await putSetting(ACCOUNT, 'pin', ''); // a CLEARED pin
  assert.equal(await getSetting(ACCOUNT, 'pin', 'legacy-hash'), '',
    "a cleared PIN must not fall back to a stale hash");
});

test('the timestamp is stamped by the writer, never by the caller', async () => {
  // The v1.0.22 lesson from putLibraryChannel: nine call sites were each supposed to set
  // updatedAt and none did, so every comparison was 0 > 0.
  store.clear();
  const before = Date.now();
  await putSetting('p1', 'autoplay', true);
  const all = await getAllSettings();
  const at = all.profiles.p1.autoplay.at;
  assert.ok(at >= before && at <= Date.now(), 'no usable timestamp was written: ' + at);
});

test('a corrupt or absent document reads as empty rather than throwing', async () => {
  store.clear();
  assert.deepEqual(await getAllSettings(), { account: {}, profiles: {} });
  store.set('settings', '{not json');
  assert.deepEqual(await getAllSettings(), { account: {}, profiles: {} });
  assert.equal(await getSetting('p1', 'exitLock', false), false);
  store.set('settings', 'null');
  assert.deepEqual(await getAllSettings(), { account: {}, profiles: {} });
});

test('getSettingStrict: getSetting\'s answer — except that a store which could not be READ rejects (v1.2.0)', async () => {
  store.clear();
  await putSetting(ACCOUNT, 'remoteKey', 'k1');
  await putSetting('p1', 'exitLock', false);
  assert.equal(await getSettingStrict(ACCOUNT, 'remoteKey', ''), 'k1');
  assert.equal(await getSettingStrict('p1', 'exitLock', true), false, 'an explicit false is an answer');
  assert.equal(await getSettingStrict(ACCOUNT, 'never', 'fb'), 'fb');
  assert.equal(await getSettingStrict('p9', 'exitLock', 'fb'), 'fb', 'a scope that never wrote anything');
  assert.equal(await getSettingStrict(ACCOUNT, 'never'), null);
  // a corrupt DOCUMENT was read, and is empty: that is knowledge, not a failure
  store.set('settings', '{not json');
  assert.equal(await getSettingStrict(ACCOUNT, 'remoteKey', ''), '');
  store.set('settings', 'null');
  assert.equal(await getSettingStrict(ACCOUNT, 'remoteKey', ''), '');
  store.clear();
  assert.equal(await getSettingStrict(ACCOUNT, 'remoteKey', ''), '', 'never written at all');
  // a junk ENTRY reads as the fallback, never a throw
  store.set('settings', JSON.stringify({ account: { remoteKey: 'junk', pin: null, x: 5 }, profiles: {} }));
  for (const name of ['remoteKey', 'pin', 'x']) assert.equal(await getSettingStrict(ACCOUNT, name, 'fb'), 'fb', name);

  // ⚠️ THE STORE ITSELF COULD NOT BE READ. getSetting answers "the fallback" — and for the
  // remote control's family key that answer is a lie that tears a session down. The strict
  // reader refuses to answer.
  store.set('settings', JSON.stringify({ account: { remoteKey: { v: 'k1', at: 5 } }, profiles: {} }));
  globalThis.window = { Capacitor: { Plugins: { Preferences: {
    get: async () => { throw new Error('bridge gone'); }, set: async () => {}
  } } } };
  try {
    await assert.rejects(() => getSettingStrict(ACCOUNT, 'remoteKey', ''), /bridge gone/);
    assert.equal(await getSetting(ACCOUNT, 'remoteKey', 'fb'), 'fb', 'the kind reader still answers');
    assert.deepEqual(await getAllSettings(), { account: {}, profiles: {} });
  } finally { delete globalThis.window; }
  assert.equal(await getSettingStrict(ACCOUNT, 'remoteKey', ''), 'k1', 'and the store is read again once it answers');
});

test('getAllSettingsStrict: the whole document — and a store that could not be READ rejects, where getAllSettings answers "empty" (v1.2.0)', async () => {
  // For whoever ACTS on the whole document: the Drive push builds the backup from it, the
  // Drive apply merges a peer's into it, the parent gate asks it whether a code exists.
  store.clear();
  await putSetting(ACCOUNT, 'pin', 'hash');
  await putSetting('p1', 'exitLock', true);
  assert.deepEqual(await getAllSettingsStrict(), await getAllSettings());
  assert.equal((await getAllSettingsStrict()).account.pin.v, 'hash');
  assert.equal((await getAllSettingsStrict()).profiles.p1.exitLock.v, true);
  // a document that was READ and is not JSON is empty: that is knowledge, not a failure
  store.set('settings', '{not json');
  assert.deepEqual(await getAllSettingsStrict(), { account: {}, profiles: {} });
  store.set('settings', 'null');
  assert.deepEqual(await getAllSettingsStrict(), { account: {}, profiles: {} });
  store.clear();
  assert.deepEqual(await getAllSettingsStrict(), { account: {}, profiles: {} }, 'never written at all');
  // the store itself could not be read
  store.set('settings', JSON.stringify({ account: { pin: { v: 'hash', at: 5 } }, profiles: {} }));
  globalThis.window = { Capacitor: { Plugins: { Preferences: {
    get: async () => { throw new Error('bridge gone'); }, set: async () => {}
  } } } };
  try {
    await assert.rejects(() => getAllSettingsStrict(), /bridge gone/);
    assert.deepEqual(await getAllSettings(), { account: {}, profiles: {} }, 'the kind reader still answers');
  } finally { delete globalThis.window; }
  assert.equal((await getAllSettingsStrict()).account.pin.v, 'hash', 'and it is read again once the store answers');
});

test('a write over a store that could not be READ is refused — it never replaces every setting with one (v1.2.0)', async () => {
  // putSetting reads the whole document, changes one entry and writes the whole document
  // back. Read through the forgiving reader, a store that THREW came back as "no settings"
  // — and the write that followed left exactly one entry: the parent code and the family
  // key were gone, on the say-so of a bridge that was not ready.
  store.clear();
  const doc = JSON.stringify({
    account: { remoteKey: { v: 'k1', at: 5 }, pin: { v: 'hash', at: 6 } },
    profiles: { p1: { exitLock: { v: true, at: 7 } } }
  });
  store.set('settings', doc);
  const written = [];
  globalThis.window = { Capacitor: { Plugins: { Preferences: {
    get: async () => { throw new Error('bridge gone'); },
    set: async ({ key, value }) => { written.push(key); store.set(key, value); }
  } } } };
  try {
    await assert.rejects(() => putSetting('p1', 'autoplay', true), /bridge gone/);
    await assert.rejects(() => putSetting(ACCOUNT, 'remoteKey', ''), /bridge gone/);
    assert.deepEqual(written, [], 'nothing was written');
  } finally { delete globalThis.window; }
  assert.equal(store.get('settings'), doc, 'the stored document is untouched');
  // …and once the store answers, the same write is one entry more — not one entry
  await putSetting('p1', 'autoplay', true);
  const all = await getAllSettings();
  assert.equal(all.account.remoteKey.v, 'k1');
  assert.equal(all.account.pin.v, 'hash');
  assert.equal(all.profiles.p1.exitLock.v, true);
  assert.equal(all.profiles.p1.autoplay.v, true);
  // a document that was READ and is not JSON is still replaced: it is gone either way
  store.set('settings', '{not json');
  await putSetting(ACCOUNT, 'pin', 'h2');
  assert.deepEqual(Object.keys((await getAllSettings()).account), ['pin']);
});

test('a write is stamped LATER than the entry it replaces, whatever this device\'s clock says (v1.2.0)', async () => {
  // A peer whose clock was a day ahead wrote the entry. Last-writer-wins by `at` then made
  // every honest write here lose to it — for the family key, a "reset pairing" that the next
  // backup pull silently undid.
  store.clear();
  const future = Date.now() + 86400000;
  store.set('settings', JSON.stringify({
    account: { remoteKey: { v: 'old', at: future } }, profiles: { p1: { exitLock: { v: true, at: future } } }
  }));
  await putSetting(ACCOUNT, 'remoteKey', 'new');
  await putSetting('p1', 'exitLock', false);
  const all = await getAllSettings();
  assert.deepEqual(all.account.remoteKey, { v: 'new', at: future + 1 });
  assert.deepEqual(all.profiles.p1.exitLock, { v: false, at: future + 1 });
  // …so the merge every device runs keeps the NEW value against the stale future one, both ways
  assert.equal(mergeSettingEntry('remoteKey', all.account.remoteKey, e('old', future)).v, 'new');
  assert.equal(mergeSettingEntry('remoteKey', e('old', future), all.account.remoteKey).v, 'new');

  // an ordinary write — the old entry is in the past — is stamped by the clock, as ever…
  store.clear();
  const before = Date.now();
  await putSetting(ACCOUNT, 'pin', 'a');
  const first = (await getAllSettings()).account.pin.at;
  assert.ok(first >= before && first <= Date.now());
  // …and two writes inside one millisecond still ORDER
  await putSetting(ACCOUNT, 'pin', 'b');
  const second = (await getAllSettings()).account.pin.at;
  assert.ok(second > first && second <= Date.now() + 1, first + ' → ' + second);

  // a junk stamp on the old entry is not a time, and a junk entry is not an entry
  for (const at of ['soon', null, {}, [], true]) {
    store.set('settings', JSON.stringify({ account: { pin: { v: 'x', at } }, profiles: {} }));
    const t0 = Date.now();
    await putSetting(ACCOUNT, 'pin', 'y');
    const got = (await getAllSettings()).account.pin.at;
    assert.ok(got >= t0 && got <= Date.now() + 1, JSON.stringify(at) + ' → ' + got);
  }
  store.set('settings', JSON.stringify({ account: { pin: 'junk' }, profiles: {} }));
  await putSetting(ACCOUNT, 'pin', 'z');
  assert.equal((await getAllSettings()).account.pin.v, 'z');
  // a first write into a profile that has no bag yet
  store.clear();
  await putSetting('p7', 'bgPlay', true);
  assert.equal((await getAllSettings()).profiles.p7.bgPlay.v, true);
});

/* ---------------- merge ---------------- */

test('the later write wins, per key', () => {
  assert.deepEqual(mergeSettingEntry('exitLock', e(true, 100), e(false, 200)), e(false, 200));
  assert.deepEqual(mergeSettingEntry('exitLock', e(false, 200), e(true, 100)), e(false, 200));
  // one side missing entirely
  assert.deepEqual(mergeSettingEntry('exitLock', null, e(true, 5)), e(true, 5));
  assert.deepEqual(mergeSettingEntry('exitLock', e(true, 5), null), e(true, 5));
  assert.equal(mergeSettingEntry('exitLock', null, null), null);
  // junk that is not an entry must not be mistaken for one
  assert.deepEqual(mergeSettingEntry('exitLock', {}, e(true, 5)), e(true, 5));
  assert.deepEqual(mergeSettingEntry('exitLock', 'nope', e(true, 5)), e(true, 5));
});

test('an exact tie resolves the SAFE way, and never by argument order', () => {
  // Two devices, same millisecond, opposite answers. Whatever we choose must be the same
  // choice in both orders, or the pair ping-pongs forever.
  assert.equal(mergeSettingEntry('exitLock', e(true, 7), e(false, 7)).v, true, 'stay locked');
  assert.equal(mergeSettingEntry('exitLock', e(false, 7), e(true, 7)).v, true);
  // v1.0.55: full-tablet lock during the break — containment errs strict, like exitLock
  assert.equal(mergeSettingEntry('lockTablet', e(true, 7), e(false, 7)).v, true, 'keep the tablet locked');
  assert.equal(mergeSettingEntry('lockTablet', e(false, 7), e(true, 7)).v, true);
  assert.equal(mergeSettingEntry('shareApproval', e(false, 7), e(true, 7)).v, true, 'keep asking');
  assert.equal(mergeSettingEntry('shareApproval', e(true, 7), e(false, 7)).v, true);
  assert.equal(mergeSettingEntry('autoplay', e(true, 7), e(false, 7)).v, false, 'stop playing');
  assert.equal(mergeSettingEntry('autoplay', e(false, 7), e(true, 7)).v, false);
  // v1.0.32: resume playback — the safe tie is today's behaviour, start from the top
  assert.equal(mergeSettingEntry('resume', e(true, 7), e(false, 7)).v, false, 'start over');
  assert.equal(mergeSettingEntry('resume', e(false, 7), e(true, 7)).v, false);
  // v1.0.95: boot resume — a tie must never START SOUND on a launch (the bgPlay asymmetry:
  // "off" costs the parent one tap, "on" plays in a bag at night). Load-bearing, unlike
  // openFullscreen below: without the SAFE_ON_TIE entry the generic string fallback would
  // answer true ('t' > 'f'), so these two assertions genuinely require it.
  assert.equal(mergeSettingEntry('bootResume', e(true, 7), e(false, 7)).v, false, 'no sound on a tie');
  assert.equal(mergeSettingEntry('bootResume', e(false, 7), e(true, 7)).v, false);
  // v1.3.2: "לאפשר שיחות וידאו" is ON unless written, so the generic string fallback ('t' > 'f') would answer ON on a tie.
  // The SAFE_ON_TIE entry answers OFF, in both orders: a profile the parent switched off must not ring or dial on a tie.
  assert.equal(mergeSettingEntry('videoCalls', e(true, 7), e(false, 7)).v, false, 'no video calls on a tie');
  assert.equal(mergeSettingEntry('videoCalls', e(false, 7), e(true, 7)).v, false);
  // v1.4.0: "תוספות לשיחות וידאו" has the same shape: OFF on a tie, in both orders (the add-ons of a video call are never started on a tie)
  assert.equal(mergeSettingEntry('videoEffects', e(true, 7), e(false, 7)).v, false, 'no video add-ons on a tie');
  assert.equal(mergeSettingEntry('videoEffects', e(false, 7), e(true, 7)).v, false);
  // v1.0.86: open-in-fullscreen — no safety asymmetry either way, so the tie keeps the
  // shipped behaviour (fullscreen, the default) instead of surprising a family windowed.
  // ⚠️ These two assertions pin the BEHAVIOUR, not the SAFE_ON_TIE entry: the generic
  // string fallback happens to answer true for a boolean tie too ('t' > 'f'), so deleting
  // the entry leaves them green — proven by planting exactly that. The entry itself (the
  // decision, not the lexicographic accident) is pinned in invariants.test.mjs.
  assert.equal(mergeSettingEntry('openFullscreen', e(true, 7), e(false, 7)).v, true, 'keep fullscreen');
  assert.equal(mergeSettingEntry('openFullscreen', e(false, 7), e(true, 7)).v, true);
  // no safe direction (an opaque PIN hash): deterministic by value, still order-free
  const a = mergeSettingEntry('pin', e('aaa', 7), e('bbb', 7));
  const b = mergeSettingEntry('pin', e('bbb', 7), e('aaa', 7));
  assert.deepEqual(a, b);
  // an unknown future setting must not throw or become order-dependent either
  assert.deepEqual(mergeSettingEntry('somethingNew', e(1, 7), e(2, 7)),
    mergeSettingEntry('somethingNew', e(2, 7), e(1, 7)));
});

test('mergeSettings(A,B) === mergeSettings(B,A) — the invariant that broke in v1.0.22', () => {
  const A = {
    account: { pin: e('hash-A', 500) },
    profiles: {
      kid1: { exitLock: e(true, 100), shareApproval: e(false, 900) },
      kid2: { autoplay: e(true, 42) }
    }
  };
  const B = {
    account: { pin: e('hash-B', 400) },
    profiles: {
      kid1: { exitLock: e(false, 300) },
      kid3: { exitLock: e(true, 7) }
    }
  };
  const ab = mergeSettings(A, B);
  const ba = mergeSettings(B, A);
  assert.deepEqual(ab, ba, 'the merge is order-dependent — two devices will never converge');

  // and it is actually correct, not merely symmetric
  assert.equal(ab.account.pin.v, 'hash-A', 'the later PIN (500 > 400) must win');
  assert.equal(ab.profiles.kid1.exitLock.v, false, 'the later lock write (300 > 100) must win');
  assert.equal(ab.profiles.kid1.shareApproval.v, false, 'a key only A had must survive');
  assert.equal(ab.profiles.kid2.autoplay.v, true, 'a profile only A had must survive');
  assert.equal(ab.profiles.kid3.exitLock.v, true, 'a profile only B had must survive');

  // IDEMPOTENT: merging the result back in changes nothing (a push/pull loop must settle)
  assert.deepEqual(mergeSettings(ab, A), ab);
  assert.deepEqual(mergeSettings(ab, B), ab);
  assert.deepEqual(mergeSettings(ab, ab), ab);
});

test('a document from an OLDER app (no settings key) never erases ours', () => {
  // Additive rollout: a device still on v1.0.24 writes a doc with no `settings` at all.
  // Treating that as "the family cleared every setting" would unlock a locked tablet.
  const mine = { account: { pin: e('h', 9) }, profiles: { k: { exitLock: e(true, 9) } } };
  assert.deepEqual(mergeSettings(mine, undefined), mine);
  assert.deepEqual(mergeSettings(undefined, mine), mine);
  assert.deepEqual(mergeSettings(mine, {}), mine);
  assert.deepEqual(mergeSettings({}, {}), { account: {}, profiles: {} });
  assert.deepEqual(mergeSettings(null, null), { account: {}, profiles: {} });
});

test('applying a merged document does NOT restamp it', async () => {
  // Restamping an applied remote record makes it instantly newer than the peer's, and the
  // two devices then ping-pong forever — the reason mergeChannelForApply exists.
  store.clear();
  const remote = { account: {}, profiles: { k: { exitLock: e(true, 1234) } } };
  await putAllSettings(mergeSettings(await getAllSettings(), remote));
  const all = await getAllSettings();
  assert.equal(all.profiles.k.exitLock.at, 1234, 'the applied entry was restamped');
  assert.equal(await getSetting('k', 'exitLock', false), true);
});

test('a local change made since the last push survives applying an older remote doc', async () => {
  store.clear();
  await putSetting('k', 'exitLock', false);              // the parent just unlocked it here
  const stale = { account: {}, profiles: { k: { exitLock: e(true, 1) } } }; // ancient peer
  await putAllSettings(mergeSettings(await getAllSettings(), stale));
  assert.equal(await getSetting('k', 'exitLock', true), false,
    'a stale peer re-locked a tablet the parent had just unlocked');
});

test('keepNewest ties resolve to the LARGER window, and stay commutative (v1.0.39)', () => {
  // The rolling window's two failure directions are not symmetric: too large keeps videos
  // nobody wanted, too small proposes deleting videos the child watches. The generic
  // fallback orders by STRING, which would prefer "9" over "200" on an exact `at` tie.
  const A = { v: 9, at: 1000 };
  const B = { v: 200, at: 1000 };
  assert.equal(mergeSettingEntry('keepNewest', A, B).v, 200);
  assert.equal(mergeSettingEntry('keepNewest', B, A).v, 200, 'and it must be commutative');
  // 0 IS NOT A SMALL WINDOW, IT IS OFF, and off deletes nothing at all — so it wins the tie
  // before the max rule. Without this, an exact `at` collision let the phone turn the
  // feature back ON for a parent who had just switched it off on the tablet.
  assert.equal(mergeSettingEntry('keepNewest', { v: 0, at: 5 }, { v: 50, at: 5 }).v, 0);
  assert.equal(mergeSettingEntry('keepNewest', { v: 50, at: 5 }, { v: 0, at: 5 }).v, 0, 'and commutative');
  // a real timestamp still decides — OFF does not outrank recency
  assert.equal(mergeSettingEntry('keepNewest', { v: 0, at: 5 }, { v: 50, at: 9 }).v, 50);
  // a real timestamp still decides — the tie-break may never override recency
  assert.equal(mergeSettingEntry('keepNewest', { v: 9, at: 2000 }, { v: 200, at: 1000 }).v, 9);
  // and it does not leak onto other numeric settings (they keep the documented ordering)
  const s = mergeSettingEntry('lockAfterMin', { v: 9, at: 7 }, { v: 200, at: 7 });
  assert.equal(s.v, mergeSettingEntry('lockAfterMin', { v: 200, at: 7 }, { v: 9, at: 7 }).v,
    'every tie-break must be commutative, whichever rule applies');
});

test('sitesEnabled: ON unless written, OFF once written, and ties go OFF (v1.0.45)', async () => {
  store.clear();
  // The parent asked for the websites button to be there by default, so a family that
  // never opens the tab must still see it. `getSetting`'s fallback fires only when the
  // key was NEVER written, which is exactly the semantics that gives us that.
  assert.equal(await getSetting('p1', 'sitesEnabled', true), true, 'unwritten must read as ON');
  await putSetting('p1', 'sitesEnabled', false);
  assert.equal(await getSetting('p1', 'sitesEnabled', true), false, 'a written OFF must stick');
  await putSetting('p1', 'sitesEnabled', true);
  assert.equal(await getSetting('p1', 'sitesEnabled', true), true);
  // and it is per child, like every other profile-scoped setting
  assert.equal(await getSetting('p2', 'sitesEnabled', true), true);

  // A tie is the only case recency cannot decide; it must be deterministic AND narrow.
  const on = { profiles: { p1: { sitesEnabled: e(true, 500) } } };
  const off = { profiles: { p1: { sitesEnabled: e(false, 500) } } };
  assert.equal(mergeSettings(on, off).profiles.p1.sitesEnabled.v, false);
  assert.equal(mergeSettings(off, on).profiles.p1.sitesEnabled.v, false,
    'a tie must not depend on argument order');
});

/* ---------------- getSettings (v1.0.55) ---------------- */

test('getSettings: several names, one storage read, getSetting semantics per name', async () => {
  store.clear();
  await putSetting('p1', 'exitLock', true);
  await putSetting('p1', 'lockTablet', false);
  // written values come back, incl. an explicit false (an ANSWER, not an absence)
  assert.deepEqual(await getSettings('p1', ['exitLock', 'lockTablet'], null),
    { exitLock: true, lockTablet: false });
  // a never-written name gets the fallback, per name — not the sibling's value
  assert.deepEqual(await getSettings('p1', ['exitLock', 'autoplay'], false),
    { exitLock: true, autoplay: false });
  // a scope that never wrote anything answers all-fallback instead of throwing
  assert.deepEqual(await getSettings('p9', ['exitLock', 'lockTablet'], false),
    { exitLock: false, lockTablet: false });
  // ACCOUNT scope works like getSetting's
  await putSetting(ACCOUNT, 'pin', 'h');
  assert.deepEqual(await getSettings(ACCOUNT, ['pin'], ''), { pin: 'h' });
  // a JUNK entry (not the {v,at} shape) reads as the fallback, never a throw — the
  // mergeSettingEntry shape rule; getSetting would throw `'v' in "junk"` here
  const raw = JSON.parse(store.get('settings'));
  raw.profiles.p1.exitLock = 'junk';
  store.set('settings', JSON.stringify(raw));
  assert.deepEqual(await getSettings('p1', ['exitLock', 'lockTablet'], false),
    { exitLock: false, lockTablet: false });
  // empty/missing name lists are harmless
  assert.deepEqual(await getSettings('p1', [], false), {});
  assert.deepEqual(await getSettings('p1', undefined, false), {});
});

/* ---------------- "the settings were just written" (v1.2.0) ---------------- */
// The remote control's family key is one of these settings, and a NEW key can arrive with
// any write — a toggle here, a Drive pull applying another device's document. The engine
// is told through this one notification; before these tests nothing ever ran it.

test('onSettingsWritten: told once per write, by EITHER writer, with nothing — and only after the store holds the new value', async () => {
  store.clear();
  const seen = [];
  const off = onSettingsWritten((...args) => { seen.push({ args: args.length, stored: store.get('settings') }); });
  try {
    await putSetting('p1', 'exitLock', true);
    assert.equal(seen.length, 1, 'one write, one notification');
    assert.equal(seen[0].args, 0, 'a listener is handed the document — and with it the family key');
    assert.equal(JSON.parse(seen[0].stored).profiles.p1.exitLock.v, true, 'the listener was told BEFORE the store held the value: what it reads back is the old one');

    // the other writer: a whole document, the way a Drive pull applies one
    await putAllSettings({ account: { remoteKey: { v: 'k', at: 5 } }, profiles: {} });
    assert.equal(seen.length, 2, 'a pulled document is a write nobody was told about');
    assert.equal(JSON.parse(seen[1].stored).account.remoteKey.v, 'k');

    // reads tell nobody
    await getSetting('p1', 'exitLock', false);
    await getAllSettings();
    await getAllSettingsStrict();
    assert.equal(seen.length, 2, 'a read was announced as a write');
  } finally { off(); }
});

test('onSettingsWritten: a listener can neither FAIL a write, nor DELAY it, nor silence the listeners after it', async () => {
  store.clear();
  let after = 0;
  const offs = [
    onSettingsWritten(() => { throw new Error('a listener\'s own trouble'); }),
    onSettingsWritten(() => new Promise(() => {})), // never settles: a write must not wait for it
    onSettingsWritten(() => { after += 1; })
  ];
  try {
    await putSetting(ACCOUNT, 'pin', 'hash-1');
    assert.equal(await getSetting(ACCOUNT, 'pin', ''), 'hash-1', 'a throwing listener cost the write');
    assert.equal(after, 1, 'the listener after the one that threw was never told');
    await putAllSettings({ account: {}, profiles: {} });
    assert.equal(after, 2);
  } finally { offs.forEach((off) => off()); }
});

test('onSettingsWritten: the returned function unsubscribes THAT listener; a non-function subscribes nothing; one added mid-notification waits for the next write', async () => {
  store.clear();
  let a = 0;
  let b = 0;
  let late = 0;
  const offA = onSettingsWritten(() => { a += 1; });
  const offB = onSettingsWritten(() => { b += 1; });
  for (const junk of [null, undefined, 'fn', 7, {}]) {
    const off = onSettingsWritten(junk);
    assert.equal(typeof off, 'function', 'a caller that unsubscribes what it never subscribed must not throw');
    off();
  }
  await putSetting('p1', 'autoplay', true); // (a non-function in the list would have thrown inside — and been swallowed — so count instead)
  assert.deepEqual([a, b], [1, 1]);

  offA();
  offA(); // twice is once
  await putSetting('p1', 'autoplay', false);
  assert.deepEqual([a, b], [1, 2], 'unsubscribing one listener silenced another — or none');

  // a listener that subscribes another: the new one hears the NEXT write, not this one
  // (walking the live list would call it now — and a listener that adds one each time
  // would never let the write return)
  const offs = [];
  const offAdder = onSettingsWritten(() => { offs.push(onSettingsWritten(() => { late += 1; })); });
  await putSetting('p1', 'autoplay', true);
  assert.equal(late, 0, 'a listener added during a notification was told about the write that added it');
  offAdder();
  await putSetting('p1', 'autoplay', false);
  assert.equal(late, 1);
  offB();
  offs.forEach((off) => off());
  await putSetting('p1', 'autoplay', true);
  assert.deepEqual([a, b, late], [1, 4, 1], 'somebody is still listening after everyone left');
});

test('onSettingsWritten: a write that did NOT happen tells nobody', async () => {
  store.clear();
  await putSetting(ACCOUNT, 'pin', 'hash-1');
  let told = 0;
  const off = onSettingsWritten(() => { told += 1; });
  // the store cannot be read: putSetting refuses (it would replace every setting with one)
  globalThis.window = { Capacitor: { Plugins: { Preferences: {
    get: async () => { throw new Error('bridge gone'); },
    set: async () => { throw new Error('must not be reached'); }
  } } } };
  try {
    await assert.rejects(putSetting(ACCOUNT, 'pin', 'hash-2'));
    assert.equal(told, 0, 'a refused write was announced: the engine would re-read a key that did not change — or tear a session down over a store it cannot read');
    // …and a store that refuses the WRITE itself: the document did not change either
    globalThis.window.Capacitor.Plugins.Preferences.get = async () => ({ value: null });
    await assert.rejects(putAllSettings({ account: {}, profiles: {} }));
    assert.equal(told, 0, 'a failed write was announced as written');
  } finally { delete globalThis.window; off(); }
});
