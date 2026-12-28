// wakelogic.js — the pure rules of the content-free FCM wake (phase 2 of the remote control).
//
// A parent's phone asks the family's own relay (a Google Apps Script web app, see
// tools/apps-script/wake-relay.gs) to send a high-priority FCM data message {k:'wake'} to a
// tablet whose app is closed. The relay carries no command and reads nothing; it only wakes.
// Because the relay URL is a capability, every request carries an HMAC-SHA256 made with the
// WAKE SECRET (32 lowercase hex chars the parent copies into the relay's Script Properties).
// This module builds and signs that request and reads the relay's reply. It imports nothing
// from the DOM; it only uses globalThis.crypto.subtle (present in browsers and node >= 19).
// Every export is total: junk input gives null (or a safe reply), never a throw.

/**
 * How far the relay lets a request's timestamp drift from its own clock, in ms. A request outside it
 * (with a valid MAC) is answered 'skew': the phone's clock is wrong, not its secret.
 */
export const WAKE_MAX_SKEW_MS = 120000;

/** The longest FCM registration token the relay accepts. */
export const WAKE_TOKEN_MAX = 512;

const HEX32 = /^[0-9a-f]{32}$/;
const REPLY_CODES = ['bad', 'auth', 'replay', 'rate', 'gone', 'fcm', 'unavailable', 'skew'];

/**
 * True only for a 32-character lowercase hex string: the shape of a wake secret
 * (and of a wake nonce).
 */
export function wakeSecretShape(s) {
  return typeof s === 'string' && HEX32.test(s);
}

// Junk in place of an argument object reads as an empty one, so destructuring never throws.
function obj(x) {
  return x && typeof x === 'object' ? x : {};
}

function tokenShape(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= WAKE_TOKEN_MAX
    && !/[|\s]/.test(token);
}

/**
 * The kinds of wake (v1.3.2). A plain wake has no kind; a CALL's wake has kind 'call', which the relay reads
 * as "send the call's data message" and which the MAC covers, so a plain request cannot be turned into one.
 */
function wakeKindShape(kind) {
  return kind === undefined || kind === null || kind === 'call';
}

/**
 * The exact string that is signed: 'wake|' + token + '|' + ts + '|' + nonce, then '|call' for a call's wake
 * (kind 'call'), then '|parent' for a PARENT's call (parent === true, v1.3.2). Returns null unless the token is a
 * non-empty string of at most WAKE_TOKEN_MAX chars with no '|' and no whitespace, ts is a finite integer, nonce is
 * 32 lowercase hex chars, kind is absent or 'call', and a parent label comes only with a call. Only the boolean
 * true is the label: anything else reads as no label.
 */
export function wakeMessage(x) {
  const { token, ts, nonce, kind, parent } = obj(x);
  if (!tokenShape(token)) return null;
  if (typeof ts !== 'number' || !Number.isInteger(ts)) return null;
  if (!wakeSecretShape(nonce)) return null;
  if (!wakeKindShape(kind)) return null;
  if (parent === true && kind !== 'call') return null;
  const label = kind === 'call' && parent === true;
  return 'wake|' + token + '|' + ts + '|' + nonce + (kind === 'call' ? '|call' : '') + (label ? '|parent' : '');
}

/**
 * The lowercase hex HMAC-SHA256 (64 chars) of wakeMessage(...), keyed with the UTF-8 bytes of
 * the secret exactly as typed. Resolves to null (never rejects) when the secret is not 32
 * lowercase hex chars, when the message is invalid, or when WebCrypto is missing or fails.
 */
export async function signWake(x) {
  try {
    const { secret, token, ts, nonce, kind, parent } = obj(x);
    if (!wakeSecretShape(secret)) return null;
    const msg = wakeMessage({ token, ts, nonce, kind, parent });
    if (msg === null) return null;
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle) return null;
    const enc = new TextEncoder();
    const key = await subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await subtle.sign('HMAC', key, enc.encode(msg)));
    return toHex(sig);
  } catch {
    return null;
  }
}

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] & 0xff).toString(16).padStart(2, '0');
  return out;
}

/**
 * 32 lowercase hex chars made from the first 16 bytes of an array-like of random bytes
 * (e.g. crypto.getRandomValues(new Uint8Array(16))). Null when the input is not array-like,
 * is shorter than 16, or holds a value that is not a byte.
 */
export function newWakeNonce(bytes) {
  try {
    if (!bytes || typeof bytes !== 'object' || typeof bytes.length !== 'number' || bytes.length < 16) return null;
    const first = [];
    for (let i = 0; i < 16; i++) {
      const b = bytes[i];
      if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
      first.push(b);
    }
    return toHex(first);
  } catch {
    return null;
  }
}

/**
 * The fetch description for one wake: { url, method: 'POST', headers, body } where body is the
 * JSON {t: token, ts, n: nonce, m: mac}. It does not sign; pass mac from signWake. Null when the
 * url is not an https URL, or when token, ts, nonce or mac is missing or malformed.
 * Every attempt needs its own nonce: the relay records a nonce as soon as it is seen, even when
 * it then refuses the wake for its rate, so a retry with the same body is answered 'replay'.
 */
export function buildWakeRequest(x) {
  const { url, token, ts, nonce, mac, kind, parent } = obj(x);
  if (typeof url !== 'string') return null;
  try {
    if (new URL(url).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  if (wakeMessage({ token, ts, nonce, kind, parent }) === null) return null;
  if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return null;
  // text/plain, NOT application/json: a JSON type makes a browser ask for a CORS preflight first,
  // and an Apps Script web app cannot answer one, so the wake would never leave the WebView. The
  // relay reads the raw body whatever its type; the type only keeps this a "simple" request.
  // The call's kind travels as c:'call' and a parent's label as p:'parent', beside it (v1.3.2); a plain wake's body
  // is the same as before. A label without a call is refused by wakeMessage above, so p never travels alone.
  const body = { t: token, ts, n: nonce, m: mac };
  if (kind === 'call') body.c = 'call';
  if (kind === 'call' && parent === true) body.p = 'parent';
  return {
    url,
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body),
  };
}

/**
 * Reads the relay's reply. { ok: true } only when x is an object with ok === true; otherwise
 * { ok: false, code } where code is x.code when it is a known relay code
 * ('bad','auth','replay','rate','gone','fcm','unavailable','skew') and 'unavailable' otherwise.
 * No other field of the reply is ever passed on.
 */
export function readWakeReply(x) {
  if (x && typeof x === 'object' && x.ok === true) return { ok: true };
  const code = x && typeof x === 'object' && typeof x.code === 'string' && REPLY_CODES.includes(x.code)
    ? x.code : 'unavailable';
  return { ok: false, code };
}
