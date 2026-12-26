// wakesettings.js — the two synced ACCOUNT settings of the wake (phase 2 of the remote control):
// the address of the family's own relay and the WAKE SECRET it checks every request with.
//
// Pure: it imports wakelogic.js only (for the secret's shape) and touches no store itself.
// The values are STRINGS for the same reason as the remote control's other synced settings
// (the settings merge breaks a timestamp tie on String(value)). The secret is a capability to
// ring the family's devices: it travels only inside the family's own Drive backup, like every
// synced setting, and is never logged or shown in a reply.

import { wakeSecretShape } from './wakelogic.js';

/** The relay's web-app address ('' = not set up). */
export const WAKE_URL_KEY = 'wakeUrl';
/** The 32-character wake secret, the same one the relay holds in its Script Properties. */
export const WAKE_SECRET_KEY = 'wakeSecret';

const WAKE_URL_MAX = 300;
// An Apps Script web app's address, exactly: https, the one host, /macros/s/<deployment id>/exec.
// No port, no credentials, no query, no fragment — anything else is not the family's relay.
const WAKE_URL_SHAPE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;

/** True only for an https Apps Script web-app address of at most 300 characters. */
export function validWakeUrl(s) {
  if (typeof s !== 'string' || s.length > WAKE_URL_MAX || !WAKE_URL_SHAPE.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && u.hostname === 'script.google.com' && u.port === ''
      && u.username === '' && u.password === '' && u.search === '' && u.hash === '';
  } catch {
    return false;
  }
}

/** True only for 32 lowercase hex characters. */
export function validWakeSecret(s) {
  return wakeSecretShape(s);
}

/**
 * A new wake secret from 16 random bytes THE CALLER drew (crypto.getRandomValues — this module draws
 * nothing, so it stays pure) → 32 lowercase hex characters, or null for anything that is not exactly
 * 16 whole numbers 0..255 (a Uint8Array or a plain array).
 */
export function newWakeSecret(bytes) {
  if (!(bytes instanceof Uint8Array) && !Array.isArray(bytes)) return null;
  if (bytes.length !== 16) return null;
  let out = '';
  for (const b of bytes) {
    if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
    out += b.toString(16).padStart(2, '0');
  }
  return validWakeSecret(out) ? out : null;
}

/**
 * The relay as the store holds it → { url, secret } when BOTH are valid, else
 * { url: null, secret: null } (half a relay cannot send a wake). `store` is an object with a
 * synchronous get(key), or a plain object of values. Total: a store that throws, a missing
 * store, or a get that answers anything but a valid string reads as "not set up".
 */
export function readWakeSettings(store) {
  const none = { url: null, secret: null };
  try {
    if (!store || typeof store !== 'object') return none;
    const read = (k) => (typeof store.get === 'function' ? store.get(k) : store[k]);
    const url = read(WAKE_URL_KEY);
    const secret = read(WAKE_SECRET_KEY);
    if (!validWakeUrl(url) || !validWakeSecret(secret)) return none;
    return { url, secret };
  } catch {
    return none;
  }
}
