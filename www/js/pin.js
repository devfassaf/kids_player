// pin.js — parent gate. Stores a SALTED, slow hash of the 4-digit PIN (never the digits).
// Threat model: the child and a casual passer-by, not a determined attacker. The record travels in the
// family's Drive document (the synced settings), so an OFFLINE guess is the attack that matters: a salted
// PBKDF2 (PIN_ITERATIONS) makes each guess real work, and a salt per record keeps two stored copies of one
// PIN from matching. A 4-digit PIN has only 10 000 values, so a search of all of them stays feasible for
// someone who holds the record: the gate keeps a child out, not a determined attacker out (v1.3.1 review).
import { prefGet, prefRemove } from './platform.js';
import { getAllSettingsStrict, putSetting, ACCOUNT } from './settings.js';

const K_PIN = 'pin';

/** Records written from v1.3.0: `p2:<salt hex>:<iterations>:<hash hex>`. */
const RECORD = 'p2';
export const PIN_ITERATIONS = 200000;
const SALT_BYTES = 16;
// A record whose cost is outside this range was not written by this code: it is refused, never trusted.
const ITERATIONS_MIN = 100000;
const ITERATIONS_MAX = 10000000;

const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));

/** WebCrypto is required for the salted record. Without it nothing is written and nothing opens. */
function webCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new Error('nocrypto');
  return c;
}

/** PBKDF2-HMAC-SHA256 of the PIN's text. Numbers are coerced first: the keypad sends strings. */
async function derive(str, salt, iterations) {
  const c = webCrypto();
  const key = await c.subtle.importKey('raw', new TextEncoder().encode(String(str ?? '')), 'PBKDF2', false, ['deriveBits']);
  const bits = await c.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

/** A new record for a PIN, with a fresh random salt every time. */
async function kdfRecord(str) {
  const salt = webCrypto().getRandomValues(new Uint8Array(SALT_BYTES));
  return `${RECORD}:${toHex(salt)}:${PIN_ITERATIONS}:${toHex(await derive(str, salt, PIN_ITERATIONS))}`;
}

/** Checks a `p2` record. Anything that is not a well-formed record of this code is a wrong code. */
async function kdfMatches(record, str) {
  const parts = record.split(':');
  if (parts.length !== 4 || parts[0] !== RECORD) return false;
  const [, saltHex, iterText, hashHex] = parts;
  const iterations = Number(iterText);
  if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{64}$/.test(hashHex)) return false;
  if (!Number.isInteger(iterations) || iterations < ITERATIONS_MIN || iterations > ITERATIONS_MAX) return false;
  return toHex(await derive(str, fromHex(saltHex), iterations)) === hashHex;
}

/**
 * The records of EARLIER versions: an unsalted SHA-256 of 'kp:' + PIN, or a djb2 of the same text
 * where WebCrypto was missing. They are still checked, so an installed family keeps its code, and
 * verifyPin writes such a record again in the salted form the first time the right code is typed.
 */
async function legacyHash(str) {
  // Coerce FIRST. A numeric PIN has no `.length`, so the djb2 loop below never ran and
  // every number hashed to the same constant — any 4 digits would then open the gate.
  const s = String(str ?? '');
  try {
    if (crypto && crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('kp:' + s));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {}
  let h = 5381;
  const salted = 'kp:' + s;
  for (let i = 0; i < salted.length; i++) h = ((h << 5) + h + salted.charCodeAt(i)) | 0;
  return 'djb2:' + (h >>> 0).toString(16);
}

/**
 * v1.0.25 — the hash lives in the SYNCED settings channel, so one family code opens the
 * parent screen on every device instead of each device inventing its own.
 *
 * The stored value is the source of truth even when it is EMPTY: '' means "the parent
 * cleared it", which is different from "never set". Collapsing the two would make
 * `clearPin` on one device re-import the old hash from Preferences on the next read.
 *
 * MIGRATION (deliberately not "start fresh", unlike the other settings): an existing PIN
 * is lifted out of Preferences on first read. Resetting it would leave every installed
 * app with NO parent gate for one launch — and the setup flow lets whoever gets there
 * first choose the new code, which on a child's tablet is the child.
 */
async function storedHash() {
  // The ENTRY, not getSetting(): "was this ever written?" cannot be asked through a
  // fallback parameter. `getSetting(scope, name, undefined)` passes undefined explicitly,
  // which triggers the `fallback = null` DEFAULT — so the answer came back as null, that
  // read as "already migrated", and the legacy lift below never ran. Caught in the
  // browser on an install that had a real PIN: the parent gate would have opened for
  // anyone after the update.
  //
  // …and the STRICT read (v1.2.0): a store that could not be READ is not "no code was ever
  // set". Every door in the app asks hasPin() and offers SETUP when the answer is no — so
  // one failed read handed whoever was holding the tablet the chance to choose the parent
  // code, and the gate then opened for them. A failed read rejects: the door stays shut,
  // and the next tap asks again.
  const all = await getAllSettingsStrict();
  const entry = all.account[K_PIN];
  if (entry && 'v' in entry) return String(entry.v || '');
  const legacy = await prefGet(K_PIN);
  if (legacy) {
    // Write the channel FIRST, then drop the legacy copy — in that order, a failure
    // anywhere leaves the PIN readable from one place or the other, never neither.
    await putSetting(ACCOUNT, K_PIN, legacy);
    await prefRemove(K_PIN);
    return legacy;
  }
  return '';
}

async function writeHash(value) {
  await putSetting(ACCOUNT, K_PIN, value);
  // The legacy key is dropped, not mirrored: two sources of truth is exactly how a PIN
  // changed on one screen keeps opening with the old code on another.
  await prefRemove(K_PIN);
}

export async function hasPin() {
  return !!(await storedHash());
}

/**
 * v1.2.0 — which pad a door opens. 'setup' ONLY when the store ANSWERED that no parent code
 * exists; a store that could not be read opens the VERIFY pad — the door asks for the code,
 * and the pad's own check reads again. Every door in the app goes through this and none
 * asks hasPin() itself: "could not read" taken for "no code" is what offered whoever was
 * holding the tablet the chance to choose the family's parent code.
 */
export async function pinGateMode() {
  try { return (await hasPin()) ? 'verify' : 'setup'; } catch { return 'verify'; }
}

export async function setPin(pin) {
  // the record is made BEFORE anything is written: without WebCrypto nothing is stored
  await writeHash(await kdfRecord(pin));
}

export async function verifyPin(pin) {
  const stored = await storedHash();
  if (!stored) return false;
  if (stored.startsWith(RECORD + ':')) return kdfMatches(stored, pin);
  // A record of an earlier version: checked as it always was…
  if (stored !== (await legacyHash(pin))) return false;
  // …and, once the RIGHT code has been typed, written again in the salted form. A write that fails
  // leaves the old record, which still opens the gate: the migration is never a reason to refuse.
  try { await writeHash(await kdfRecord(pin)); } catch {}
  return true;
}

export async function clearPin() {
  await writeHash(''); // an explicit answer, so a peer's stale hash cannot revive it
}
