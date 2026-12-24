// keys.js — resolves the baked-in default YouTube API key WITHOUT committing it to
// source (the GitHub repo is public; a committed key would be world-readable).
// The real key lives in www/js/keys.local.js — gitignored, but still shipped inside
// the APK: `cap copy` copies www/ wholesale and does not consult .gitignore.
// Missing file (fresh clone) → '' → the app runs in keyless RSS-only mode, by design.

let cached = null;

export async function defaultYtApiKey() {
  if (cached !== null) return cached;
  try {
    const m = await import('./keys.local.js');
    cached = m.DEFAULT_YT_API_KEY || '';
  } catch {
    cached = '';
  }
  return cached;
}

let cachedDbUrl = null;

/**
 * v1.2.0 — the remote-control MAILBOX this build ships with: a Firebase Realtime Database
 * URL, exported from the same gitignored file as `REMOTE_DB_URL`.
 *
 * It is NOT a secret (unlike the API key above): the address alone opens nothing — every
 * payload is sealed with a key only the family's own devices hold, and the database rules
 * give a stranger nothing to read. It lives in keys.local.js so that a fork points its own
 * build at its own free project without touching tracked source, and so that a clone with
 * no such file simply has the feature switched off.
 * Missing file / missing export → '' → "not configured": the app sends NOTHING.
 */
export async function remoteDbUrl() {
  if (cachedDbUrl !== null) return cachedDbUrl;
  try {
    const m = await import('./keys.local.js');
    cachedDbUrl = typeof m.REMOTE_DB_URL === 'string' ? m.REMOTE_DB_URL : '';
  } catch {
    cachedDbUrl = '';
  }
  return cachedDbUrl;
}
