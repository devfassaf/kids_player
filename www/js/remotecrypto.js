// remotecrypto.js — the family key and the sealed envelope (v1.2.0). WebCrypto only, no imports.
//
// THE TRUST MODEL, in one paragraph (the long form is docs/REMOTE_CONTROL.md §4):
// the Realtime Database is a mailbox ANYONE holding its address may read and write — it
// has no login. What makes a command a parent's command is that it DECRYPTS: every payload
// is AES-256-GCM sealed with a key derived from the FAMILY KEY, 32 random bytes minted on
// one of the family's devices and carried to the others only inside the family's own
// Google Drive backup (the synced settings channel, next to the PIN hash). So "may send a
// command" means exactly "can read this family's Drive", and nothing shipped in the APK,
// stored at Firebase or sitting in the public repo is a secret.
//
// TWO VALUES COME OUT OF THE ONE KEY, by HKDF with different labels:
//   fid     the mailbox ADDRESS (64 hex chars). Semi-public by design: the database
//           operator and the network path see it. Knowing it lets one write junk, never
//           read or forge.
//   encKey  the AES-GCM key. Never leaves the device, never written anywhere.
// They are independent outputs: learning the address says nothing about the key.
//
// ⚠️ THERE IS NO FALLBACK CIPHER. If WebCrypto is missing the feature is unavailable
// (cryptoAvailable → false). A "temporary" plain or home-made mode is how a control channel
// for a child's tablet ends up readable — the invariants suite pins that this module never
// grows one.

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });

const SALT = te.encode('kids-player/remote/v1');
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
/** Nothing this feature sends is large; refusing a big plaintext keeps a bug (or a hostile
 *  status blob) from becoming megabytes at a free-tier database. */
const MAX_PLAINTEXT = 24 * 1024;
const MAX_CIPHERTEXT_B64 = 40 * 1024;

export function cryptoAvailable() {
  try {
    const c = globalThis.crypto;
    return !!(c && c.subtle && typeof c.getRandomValues === 'function'
      && typeof c.subtle.importKey === 'function' && typeof c.subtle.deriveBits === 'function');
  } catch { return false; }
}

/** URL-safe base64 without padding. */
export function b64uEncode(bytes) {
  let bin = '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** → Uint8Array, or null for anything that is not clean URL-safe base64 (never throws). */
export function b64uDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) return null;
  try {
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

/** Mint a family key: 32 bytes from the platform CSPRNG, as 43 URL-safe characters. */
export function newFamilyKey() {
  const k = new Uint8Array(KEY_BYTES);
  globalThis.crypto.getRandomValues(k);
  return b64uEncode(k);
}

/** A well-formed family key — exactly 32 bytes once decoded. '' (feature off) is NOT one. */
export function isFamilyKey(s) {
  if (typeof s !== 'string' || s.length !== 43) return false;
  const b = b64uDecode(s);
  return !!b && b.length === KEY_BYTES;
}

const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * LEGACY (v1.3.0) — the Google account's binding WITHOUT the key: SHA-256 (lowercase hex) of the
 * account's Drive permission id under a fixed label. Nothing writes it any more: keyOwnerBinding
 * binds the key itself, because the key and its binding merge separately and this one said nothing
 * about the key (review item 1). It is kept ONLY so ownerVerdict can recognise a binding an older
 * build wrote, and treat it as unproven. '' when the id is unknown or WebCrypto is absent.
 */
export async function ownerBinding(permissionId) {
  if (typeof permissionId !== 'string' || permissionId === '' || !cryptoAvailable()) return '';
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode('kp-owner|' + permissionId));
  return hex(new Uint8Array(digest));
}

/**
 * The owner binding of ONE family key (v1.3.1): SHA-256 (lowercase hex) of the account's Drive
 * permission id and a digest of the key itself, under fixed labels:
 *   H('kp-owner|' + permissionId + '|' + H('kp-key|' + key))
 * The key is inside the binding, so a binding can only describe the key it was made for. The two
 * synced settings merge separately, each by its own timestamp; with the account alone in the
 * binding, a device could end up holding account X's key beside account Y's binding and call the key
 * Y's. '' when either part is missing or WebCrypto is absent — callers treat '' as "cannot tell".
 */
export async function keyOwnerBinding(permissionId, key) {
  if (typeof permissionId !== 'string' || permissionId === '' || typeof key !== 'string' || key === '' || !cryptoAvailable()) return '';
  const keyDigest = hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode('kp-key|' + key))));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode('kp-owner|' + permissionId + '|' + keyDigest));
  return hex(new Uint8Array(digest));
}

/**
 * The tag of a family key, for the ONE device-local record that must know WHICH key it was given under: the peek
 * approval (peek.js, peeklogic.isKeyTag). The first 16 hex digits (64 bits) of the SHA-256 of the key under a prefix
 * of its own: one-way (a 256-bit random key cannot be read back from 64 bits of its digest), never synced, and ''
 * when there is no key or WebCrypto is absent — callers treat '' as "no key".
 */
export async function keyTag(key) {
  if (typeof key !== 'string' || key === '' || !cryptoAvailable()) return '';
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode('kp-peek|' + key));
  return hex(new Uint8Array(digest)).slice(0, 16);
}

/**
 * Family key → { fid, encKey }, or null (bad key, no WebCrypto). The AES key is imported
 * NON-EXTRACTABLE: once derived, not even this page's own code can read its bytes back.
 */
export async function deriveFamily(familyKey) {
  if (!cryptoAvailable() || !isFamilyKey(familyKey)) return null;
  try {
    const subtle = globalThis.crypto.subtle;
    const base = await subtle.importKey('raw', b64uDecode(familyKey), 'HKDF', false, ['deriveBits', 'deriveKey']);
    const fidBits = await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: te.encode('fid') }, base, 256);
    const encKey = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: te.encode('enc') }, base,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { fid: hex(new Uint8Array(fidBits)), encKey };
  } catch { return null; }
}

/**
 * Seal a JSON value for ONE node. `aad` (remotelogic.aadFor) names that node; the
 * ciphertext will not open anywhere else.
 * → { n, c } (nonce and ciphertext+tag, URL-safe base64), or null when it cannot be sealed.
 * A fresh random 96-bit nonce per message — the standard construction for a key shared by a
 * handful of devices sending a handful of messages a day.
 */
/**
 * SIZE BUCKETS. AES-GCM hides the bytes, never their NUMBER: "pause" and "find the tablet"
 * sealed to ciphertexts of different lengths, and so did every receipt code — so whoever
 * can watch the mailbox (its operator, anyone holding the address) could read which button
 * was pressed and what the tablet answered straight off the length (measured: 14 command
 * types, 10 distinct lengths). A short plaintext is therefore padded with trailing SPACES
 * up to the next multiple of PAD_BLOCK — whitespace JSON.parse ignores, so `open` did not
 * change and every envelope ever sealed still opens. Every receipt, every standing request
 * and every command with an ordinary value lands in ONE bucket (test-pinned). What still
 * shows is coarse: a long written message takes a second or third block, and a status
 * report is larger again.
 * From PAD_MAX up nothing is padded: only a status is that large, and padding there would
 * push it toward the ceiling the database rules enforce.
 * 512, not 256 (v1.3.2): a group call's ring carries the group's room (a 20-character id)
 * beside a name of up to 40 letters — 261 bytes, which a 256 bucket cannot hold, and the
 * ring would then sit alone in a bigger bucket and name itself by its length.
 */
export const PAD_BLOCK = 512;
export const PAD_MAX = 2048;

/** The plaintext bytes, padded with spaces to their bucket (or as they are, from PAD_MAX up). */
export function padPlain(plain) {
  if (plain.length >= PAD_MAX) return plain;
  const out = new Uint8Array(Math.max(PAD_BLOCK, Math.ceil(plain.length / PAD_BLOCK) * PAD_BLOCK));
  out.fill(0x20);
  out.set(plain);
  return out;
}

export async function seal(encKey, aad, value) {
  try {
    const bare = te.encode(JSON.stringify(value === undefined ? null : value));
    if (bare.length > MAX_PLAINTEXT) return null;
    const plain = padPlain(bare);
    const nonce = new Uint8Array(NONCE_BYTES);
    globalThis.crypto.getRandomValues(nonce);
    const ct = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: te.encode(String(aad)), tagLength: 128 }, encKey, plain);
    return { n: b64uEncode(nonce), c: b64uEncode(new Uint8Array(ct)) };
  } catch { return null; }
}

/** The wire shape of a sealed node — also what the database rules validate. */
export function isEnvelope(env) {
  return !!env && typeof env === 'object' && !Array.isArray(env)
    && typeof env.n === 'string' && env.n.length === 16
    && typeof env.c === 'string' && env.c.length >= 22 && env.c.length <= MAX_CIPHERTEXT_B64;
}

/**
 * Open an envelope found at the node `aad` names.
 * → the JSON value, or `undefined` for ANYTHING else: junk, a wrong key, a tampered byte,
 * an envelope moved from another node. One answer for every failure, on purpose — the
 * caller must not be able to tell (or leak) which check failed, and must treat them all as
 * "this is not from the family".
 *
 * `undefined`, not null: null is a legitimate sealed value.
 */
export async function open(encKey, aad, env) {
  if (!isEnvelope(env)) return undefined;
  const nonce = b64uDecode(env.n);
  const ct = b64uDecode(env.c);
  if (!nonce || nonce.length !== NONCE_BYTES || !ct || ct.length < 16) return undefined;
  try {
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: te.encode(String(aad)), tagLength: 128 }, encKey, ct);
    return JSON.parse(td.decode(plain));
  } catch { return undefined; }
}

/* ---------------- a binary: the overt peek's clip (v1.3.0) ----------------
 * A clip is a FILE in the family's own Drive, not a database node: it has no 24 KB ceiling
 * and is not JSON. It is sealed with the same key and the same AES-GCM, with a four-byte
 * magic in front so anything that is not a sealed clip is refused before a byte is decrypted,
 * and the file's NAME as the associated data — a clip renamed or moved to another name does
 * not open. Layout: "KPB1" | nonce (12) | ciphertext + tag (16).
 * Every failure is the same answer (null), for the reason `open` gives: the caller may not
 * learn which check failed. */
const BYTES_MAGIC = te.encode('KPB1');
const BYTES_HEAD = BYTES_MAGIC.length + NONCE_BYTES;

/** Seal a Uint8Array → the sealed bytes, or null (empty input, no WebCrypto, a failure). */
export async function sealBytes(encKey, aad, bytes) {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
    const nonce = new Uint8Array(NONCE_BYTES);
    globalThis.crypto.getRandomValues(nonce);
    const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: te.encode(String(aad)), tagLength: 128 }, encKey, bytes));
    const out = new Uint8Array(BYTES_HEAD + ct.length);
    out.set(BYTES_MAGIC, 0);
    out.set(nonce, BYTES_MAGIC.length);
    out.set(ct, BYTES_HEAD);
    return out;
  } catch { return null; }
}

/** Open sealed bytes made for `aad` → the plain Uint8Array, or null for anything else. */
export async function openBytes(encKey, aad, data) {
  if (!(data instanceof Uint8Array) || data.length <= BYTES_HEAD + 16) return null;
  for (let i = 0; i < BYTES_MAGIC.length; i++) if (data[i] !== BYTES_MAGIC[i]) return null;
  const nonce = data.subarray(BYTES_MAGIC.length, BYTES_HEAD);
  const ct = data.subarray(BYTES_HEAD);
  try {
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: te.encode(String(aad)), tagLength: 128 }, encKey, ct);
    return new Uint8Array(plain);
  } catch { return null; }
}
