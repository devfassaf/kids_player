// remotecrypto.js — the family key and the sealed envelope (v1.2.0).
//
// These are the properties the whole security model stands on, so each is stated as the
// attack it stops rather than as "the function works": a stranger who learned the mailbox
// address must not be able to read, forge, or MOVE a command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cryptoAvailable, newFamilyKey, isFamilyKey, deriveFamily, seal, open, isEnvelope, padPlain, PAD_BLOCK, PAD_MAX,
  b64uEncode, b64uDecode, keyTag
} from '../www/js/remotecrypto.js';
import { isKeyTag } from '../www/js/peeklogic.js';
import { COMMANDS, ACK_CODES, WANTS, makeCommand, makeAck, makeWant, makeLease } from '../www/js/remotelogic.js';

test('base64url round-trips every byte value and refuses anything unclean', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (const len of [0, 1, 2, 3, 12, 31, 32, 256]) {
    const src = all.slice(0, len);
    const s = b64uEncode(src);
    assert.ok(/^[A-Za-z0-9_-]*$/.test(s), 'URL-safe alphabet, no padding');
    assert.deepEqual(b64uDecode(s), src);
  }
  assert.equal(b64uDecode('a+b/'), null, 'the standard alphabet is not accepted');
  assert.equal(b64uDecode('abc='), null, 'padding is not accepted');
  assert.equal(b64uDecode('a'), null, 'an impossible length');
  assert.equal(b64uDecode(null), null);
  assert.equal(b64uDecode(12), null);
});

test('a family key is 32 CSPRNG bytes, and only that shape counts as a key', () => {
  assert.equal(cryptoAvailable(), true);
  const a = newFamilyKey();
  const b = newFamilyKey();
  assert.equal(a.length, 43);
  assert.notEqual(a, b, 'two mints must differ');
  assert.equal(isFamilyKey(a), true);
  assert.equal(b64uDecode(a).length, 32);
  // '' is how a family switches the feature OFF in the synced settings — never a key
  for (const junk of ['', a.slice(1), a + 'A', a.replace(/.$/, '+'), null, undefined, 7, {}]) {
    assert.equal(isFamilyKey(junk), false, 'not a key: ' + String(junk));
  }
});

test('the mailbox address and the cipher key are derived, stable, and unrelated to each other', async () => {
  const key = newFamilyKey();
  const one = await deriveFamily(key);
  const two = await deriveFamily(key);
  assert.match(one.fid, /^[0-9a-f]{64}$/);
  assert.equal(one.fid, two.fid, 'every device of the family lands on the SAME address');
  assert.notEqual((await deriveFamily(newFamilyKey())).fid, one.fid, 'another family, another address');
  // the address is published to the database operator: it must not be the key in disguise
  assert.equal(one.fid.includes(key), false);
  assert.notEqual(one.fid, Array.from(b64uDecode(key), (x) => x.toString(16).padStart(2, '0')).join(''));
  // the AES key cannot be read back out of the page
  assert.equal(one.encKey.extractable, false);
  await assert.rejects(() => globalThis.crypto.subtle.exportKey('raw', one.encKey));
  assert.equal(await deriveFamily('nope'), null);
  assert.equal(await deriveFamily(''), null);
});

test('seal → open returns the value, with a fresh nonce every time', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  const value = { v: 1, t: 'say', x: { text: 'בואו לאכול 🍝', speak: true }, at: 1766200000000 };
  const a = await seal(encKey, 'kp1/cmd/dabc/c123', value);
  const b = await seal(encKey, 'kp1/cmd/dabc/c123', value);
  assert.equal(isEnvelope(a), true);
  assert.equal(a.n.length, 16);
  assert.notEqual(a.n, b.n, 'a repeated nonce under one key breaks GCM outright');
  assert.notEqual(a.c, b.c);
  assert.deepEqual(await open(encKey, 'kp1/cmd/dabc/c123', a), value);
  // the plaintext is not sitting in the envelope in any readable form. Base64 has no quotes and no
  // Hebrew, so these two can only match a leak (a bare 'say' matched random base64 now and then)
  assert.equal(JSON.stringify(a).includes('"say"'), false);
  assert.equal(JSON.stringify(a).includes('בואו'), false);
  // null is a real value and must not be confused with "could not open"
  assert.equal(await open(encKey, 'x', await seal(encKey, 'x', null)), null);
});

test('an envelope opens ONLY at the node it was sealed for — a moved command is not a command', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  const env = await seal(encKey, 'kp1/cmd/dtablet1/c000000001aaaaaaaaaaa', { t: 'exit' });
  // the transplant attacks: another tablet's inbox, a fresh id, another kind of node
  assert.equal(await open(encKey, 'kp1/cmd/dtablet2/c000000001aaaaaaaaaaa', env), undefined);
  assert.equal(await open(encKey, 'kp1/cmd/dtablet1/c000000002bbbbbbbbbbb', env), undefined);
  assert.equal(await open(encKey, 'kp1/want/dtablet1/lock', env), undefined);
  assert.equal(await open(encKey, '', env), undefined);
});

test('a stranger who knows the address but not the key can neither read nor forge', async () => {
  const family = await deriveFamily(newFamilyKey());
  const stranger = await deriveFamily(newFamilyKey());
  const env = await seal(family.encKey, 'kp1/cmd/da/cb', { t: 'pause' });
  assert.equal(await open(stranger.encKey, 'kp1/cmd/da/cb', env), undefined, 'cannot read');
  const forged = await seal(stranger.encKey, 'kp1/cmd/da/cb', { t: 'exit' });
  assert.equal(await open(family.encKey, 'kp1/cmd/da/cb', forged), undefined, 'cannot forge');
});

test('one flipped bit anywhere in the envelope is rejected', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  const aad = 'kp1/want/da/lock';
  const env = await seal(encKey, aad, { on: true, durationMs: 60000 });
  const flip = (s, i) => {
    const bytes = b64uDecode(s);
    bytes[i] ^= 1;
    return b64uEncode(bytes);
  };
  const ctLen = b64uDecode(env.c).length;
  for (const i of [0, Math.floor(ctLen / 2), ctLen - 1]) {
    assert.equal(await open(encKey, aad, { n: env.n, c: flip(env.c, i) }), undefined, 'ciphertext byte ' + i);
  }
  assert.equal(await open(encKey, aad, { n: flip(env.n, 3), c: env.c }), undefined, 'nonce');
  // and the untouched one still opens — the loop above is not passing by accident
  assert.deepEqual(await open(encKey, aad, env), { on: true, durationMs: 60000 });
});

test('open and isEnvelope are total: junk is "not from the family", never a throw', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  const junk = [null, undefined, 0, 'x', [], {}, { n: 'short', c: 'abc' }, { n: 1, c: 2 },
    { n: 'A'.repeat(16), c: '' }, { n: 'A'.repeat(16), c: '!!!!' + 'A'.repeat(30) },
    { n: 'A'.repeat(16), c: 'A'.repeat(22) }, { n: 'A'.repeat(16), c: 'A'.repeat(50000) }];
  for (const j of junk) {
    assert.equal(await open(encKey, 'a', j), undefined);
  }
  assert.equal(isEnvelope({ n: 'A'.repeat(16), c: 'A'.repeat(22) }), true);
  assert.equal(isEnvelope({ n: 'A'.repeat(15), c: 'A'.repeat(22) }), false);
  assert.equal(isEnvelope([]), false);
  assert.equal(isEnvelope(Object.assign([], { n: 'A'.repeat(16), c: 'A'.repeat(22) })), false, 'an array is never an envelope');
  // Size is judged BEFORE anything is decoded: a stranger can write megabytes, and the
  // tablet must not spend its time base64-decoding and decrypting them.
  assert.equal(isEnvelope({ n: 'A'.repeat(16), c: 'A'.repeat(50000) }), false, 'far too big to be ours');
  assert.equal(isEnvelope({ n: 'A'.repeat(16), c: 'A'.repeat(30000) }), true, 'large, but possible');
});

test('padPlain: spaces up to the block — and nothing at all from the ceiling up', () => {
  const src = new TextEncoder().encode('{"t":"pause"}');
  const out = padPlain(src);
  assert.equal(out.length, PAD_BLOCK);
  assert.deepEqual([...out.slice(0, src.length)], [...src], 'the value itself is untouched');
  assert.ok([...out.slice(src.length)].every((b) => b === 0x20), 'padded with the whitespace JSON.parse ignores');
  assert.equal(padPlain(new Uint8Array(0)).length, PAD_BLOCK, 'even nothing has the size of everything else');
  assert.equal(padPlain(new Uint8Array(PAD_BLOCK)).length, PAD_BLOCK);
  assert.equal(padPlain(new Uint8Array(PAD_BLOCK + 1)).length, 2 * PAD_BLOCK);
  assert.equal(padPlain(new Uint8Array(PAD_MAX - 1)).length, PAD_MAX);
  const big = new Uint8Array(PAD_MAX);
  assert.equal(padPlain(big), big, 'not copied, not padded');
  assert.equal(padPlain(new Uint8Array(PAD_MAX + 9)).length, PAD_MAX + 9);
  assert.equal(PAD_MAX % PAD_BLOCK, 0);
});

test('the LENGTH of an envelope does not say which button was pressed, or what the tablet answered', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  const at = 1766200000000;
  const from = 'dparentphone00000001';
  // every command the catalog has, with an ordinary value…
  const values = {
    play: { key: 'yt:dQw4w9WgXcQ' }, volume: { pct: 30 }, ring: { sec: 10 }, say: { text: 'בואו לאכול', speak: true },
    profile: { id: 'p_1' }, rename: { name: 'הטאבלט של נועם' },
    // …and the one that names a FILE, at the longest a file's name is allowed to be
    media: { file: 'A'.repeat(100), auto: true },
    // …and the overt peek's start, which carries a 20-character session id (the longest value a
    // command has): it must hide in the same block as everything else
    peek: { action: 'start', session: 's' + 'a'.repeat(19) },
    // v1.3.0 — a ring carries a 20-character session AND a name of up to 40 characters; v1.3.2 — a ring of a
    // GROUP also carries the group's 20-character room (the longest value a command has now): it, too, must hide
    // in the same block
    call: { action: 'ring', session: 's' + 'a'.repeat(19), name: 'ה'.repeat(40), room: 's' + 'b'.repeat(19) },
    screen: { action: 'off' },
    // v1.3.2 — a look carries a verb's name and a symbol's id (up to 12 letters): the longest value of its shape
    look: { what: 'avatar', id: 'a'.repeat(12) }
  };
  const sizes = new Map();
  const note = (what, env) => { sizes.set(what, env.c.length); };
  for (const t of Object.keys(COMMANDS)) {
    const cmd = makeCommand(t, values[t] ?? null, { at, from, dedupSec: 5 });
    assert.ok(cmd, t);
    const env = await seal(encKey, 'kp1/cmd/x/y', cmd);
    assert.deepEqual(await open(encKey, 'kp1/cmd/x/y', env), cmd, 'padding is invisible to the reader: ' + t);
    note('cmd:' + t, env);
  }
  // the peek's STOP is a second shape of the same verb: a stop must not be told apart by its length either
  note('cmd:peek:stop', await seal(encKey, 'kp1/cmd/x/y', makeCommand('peek', { action: 'stop' }, { at, from, dedupSec: 5 })));
  // the second SHAPES of the two verbs that carry more than one kind of value (v1.3.2): a parent's mute, a look of a filter
  note('cmd:call:mute', await seal(encKey, 'kp1/cmd/x/y', makeCommand('call', { action: 'mute', session: 's' + 'a'.repeat(19) }, { at, from, dedupSec: 5 })));
  note('cmd:look:filter', await seal(encKey, 'kp1/cmd/x/y', makeCommand('look', { what: 'filter', id: 'sepia' }, { at, from, dedupSec: 5 })));
  // …every answer a tablet can give…
  for (const code of Object.keys(ACK_CODES)) note('ack:' + code, await seal(encKey, 'a', makeAck({ at, ok: code === 'ok', code, from })));
  // …and every standing request, set and released, and the watch lease
  const wants = {
    lock: [{ on: true, afterMs: 300000, durationMs: 1200000, tablet: true }, { on: false }],
    contain: [{ mode: 'folder', folderId: 'cf:abcdefgh12345678', durationMs: 600000 }, { mode: 'off' }],
    dim: [{ pct: 30 }, { pct: 0 }],
    fx: [{ off: true }, { off: false }]
  };
  assert.deepEqual(Object.keys(wants).sort(), Object.keys(WANTS).sort(), 'a new want needs a sample here');
  for (const [name, list] of Object.entries(wants)) {
    for (let i = 0; i < list.length; i++) {
      const w = makeWant(name, list[i], { at, from });
      assert.ok(w, name + ' #' + i);
      note('want:' + name + '#' + i, await seal(encKey, 'a', w));
    }
  }
  note('lease', await seal(encKey, 'a', makeLease({ at, from })));
  const distinct = [...new Set(sizes.values())];
  assert.equal(distinct.length, 1, 'one size for all of it: ' + JSON.stringify([...sizes]));
  // the size is the block plus the 16-byte tag, in base64url
  assert.equal(b64uDecode((await seal(encKey, 'a', { t: 'pause' })).c).length, PAD_BLOCK + 16);

  // block boundaries, measured on the wire ({"s":"…"} is n bytes)
  const sized = (n) => ({ s: 'x'.repeat(n - 8) });
  const wire = async (n) => b64uDecode((await seal(encKey, 'a', sized(n))).c).length - 16;
  assert.equal(await wire(PAD_BLOCK), PAD_BLOCK);
  assert.equal(await wire(PAD_BLOCK + 1), 2 * PAD_BLOCK);
  assert.equal(await wire(PAD_MAX - 1), PAD_MAX);
  assert.equal(await wire(PAD_MAX), PAD_MAX);
  assert.equal(await wire(PAD_MAX + 7), PAD_MAX + 7, 'a large value is sent as it is');
  // the largest padded envelope is far inside what the database rules admit (6000)
  assert.ok((await seal(encKey, 'a', sized(PAD_MAX - 1))).c.length < 6000);
  // and the plaintext ceiling is judged on the VALUE, never on its padding
  assert.notEqual(await seal(encKey, 'a', { blob: 'x'.repeat(24 * 1024 - 20) }), null);
});

test('an oversized plaintext is refused instead of being shipped to a free-tier database', async () => {
  const { encKey } = await deriveFamily(newFamilyKey());
  assert.equal(await seal(encKey, 'a', { blob: 'x'.repeat(30000) }), null);
  assert.notEqual(await seal(encKey, 'a', { blob: 'x'.repeat(2000) }), null);
});

test('the family key\'s tag: 16 lowercase hex digits, the same for the same key, different for each key, never the key, and nothing for no key', async () => {
  const k1 = newFamilyKey();
  const k2 = newFamilyKey();
  const t1 = await keyTag(k1);
  assert.match(t1, /^[0-9a-f]{16}$/, 'the tag is not 16 lowercase hex digits');
  assert.equal(isKeyTag(t1), true, 'the approval would refuse the tag its own key makes: the two modules disagree on its length');
  assert.equal(await keyTag(k1), t1, 'the same key has two tags: the approval would be lost on every restart');
  assert.notEqual(await keyTag(k2), t1, 'two keys have one tag: a replaced key would keep the approval');
  assert.ok(!t1.includes(k1) && !k1.includes(t1), 'the tag carries the key');
  assert.equal(await keyTag(''), '', 'no key has a tag');
  for (const junk of [null, undefined, 1, {}]) assert.equal(await keyTag(junk), '', `${String(junk)} has a tag`);
});

test('the family key\'s tag is not the account binding\'s inner digest of the key: each digest keeps its own prefix', async () => {
  const k = newFamilyKey();
  const hexOf = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  const inner = hexOf(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode('kp-key|' + k)));
  assert.notEqual(await keyTag(k), inner.slice(0, 16), 'the approval\'s tag is the first 16 digits of the owner binding\'s inner digest: the two would be one value');
});

test('the family key\'s tag is a FIXED function of the key: the approvals stored by an installed app keep their meaning across updates', async () => {
  // the formula is pinned by its own definition, SHA-256 over the domain prefix and the key, its first 16 lowercase hex digits. A change
  // to it would stop every stored tag matching its key: every approval a parent has given would be taken away at boot.
  const { createHash } = await import('node:crypto');
  const key = 'golden-key-for-the-peek-tag-0001';
  assert.equal(await keyTag(key), createHash('sha256').update('kp-peek|' + key).digest('hex').slice(0, 16));
});
