/**
 * KidsPlayer wake relay — a content-free FCM "wake" for a tablet whose app is closed.
 *
 * What it does: a parent's phone POSTs {t, ts, n, m} here (plus c:'call' for a call's ring, and p:'parent' beside it when the
 * call comes from a parent's device); if the HMAC is right, the request is fresh, not a replay and within the rate
 * limits, this script sends ONE high-priority FCM data message {k:'wake'} to token t, or {k:'wake', c:'call'} (with
 * p:'parent' for a parent's call) for a call's ring, which makes the tablet ring the call with its own sound (v1.3.2).
 * It carries no command and reads nothing; it only wakes. The
 * phone then talks to the tablet through the family's encrypted mailbox as usual. This relay
 * never sees the family key.
 *
 * Deployment (once per family, in the family's own Google account):
 *   1. script.google.com -> New project -> paste this file (Project Settings: V8 runtime).
 *   2. Project Settings -> Script Properties -> add:
 *        WAKE_SECRET    = the 32-character code (lowercase hex) generated in the app's remote tab
 *                         by its "🎲 סוד חדש" button — copy it here before saving it in the app
 *        SA_JSON        = the whole text of a service-account key JSON of the family's Firebase
 *                         project (needs the "Firebase Cloud Messaging API Admin" role)
 *        FCM_PROJECT_ID = optional; defaults to SA_JSON's project_id
 *   3. Deploy -> New deployment -> Web app; Execute as: Me; Who has access: Anyone.
 *   4. Copy the web app URL (https://script.google.com/macros/s/.../exec) into the app.
 * Opening the URL in a browser answers {"ok":true,"code":"ok","status":200}: the relay is alive.
 *
 * Apps Script cannot set HTTP status codes, so every reply is JSON with a `status` field:
 *   {ok:true,status:200} | {ok:false, code:'bad'|'auth'|'skew'|'replay'|'rate'|'gone'|'fcm'|'unavailable', status}
 * 'auth' (401): the MAC is wrong, so the request does not carry this family's secret. The MAC is
 * judged FIRST, so a request without the secret learns nothing from its timestamp. 'skew' (412): the
 * MAC is right, but ts is more than WAKE_MAX_SKEW_MS away from this relay's clock — the phone's own
 * clock is not set correctly, and the app says so to the parent. A skew refusal records nothing (no
 * nonce, no rate budget), so it cannot be replayed or counted against anyone.
 * No reply and no log line ever carries the token, the secret, a credential or FCM's own text.
 * This file is public: it holds no secret. Everything secret lives in Script Properties.
 */

var WAKE_MAX_SKEW_MS = 120000;
var WAKE_TOKEN_MAX = 512;
var NONCE_TTL_S = 600;
var TOKEN_WINDOW_S = 600;
var TOKEN_MAX_WAKES = 4;
var GLOBAL_WINDOW_S = 3600;
var GLOBAL_MAX_WAKES = 120;
var ACCESS_CACHE_S = 3000;

function doGet(e) {
  return reply_({ ok: true, code: 'ok', status: 200 });
}

function doPost(e) {
  var body = null;
  try {
    body = JSON.parse(e && e.postData && typeof e.postData.contents === 'string' ? e.postData.contents : '');
  } catch (err) {
    body = null;
  }
  if (!validBody_(body)) return fail_('bad', 400);

  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('WAKE_SECRET');
  if (typeof secret !== 'string' || !/^[0-9a-f]{32}$/.test(secret)) return fail_('unavailable', 503);
  // Configuration is checked before anything is judged, so a relay that cannot send never spends a
  // nonce or a rate budget on the way to saying so.
  var target = fcmTarget_(props);
  if (!target) return fail_('unavailable', 503);

  // The MAC first: whoever lacks the family's secret is 'auth' whatever the timestamp says. Only an
  // authentic request whose clock is outside the window is 'skew', and it is refused before anything
  // is recorded below.
  // A call's wake signs '|call' too (v1.3.2): the kind is under the MAC, so a plain request cannot be made a call's.
  // A parent's call signs '|parent' after it: the label is under the MAC too, so it cannot be added to, or taken from, a call.
  var message = 'wake|' + body.t + '|' + body.ts + '|' + body.n + (body.c === 'call' ? '|call' : '') + (body.p === 'parent' ? '|parent' : '');
  var expected = hex_(Utilities.computeHmacSha256Signature(message, secret));
  if (!sameHex_(expected, body.m)) return fail_('auth', 401);
  if (Math.abs(Date.now() - body.ts) > WAKE_MAX_SKEW_MS) return fail_('skew', 412);

  var lock = null;
  if (typeof LockService !== 'undefined') {
    lock = LockService.getScriptLock();
    if (!lock.tryLock(5000)) return fail_('unavailable', 503);
  }
  try {
    var cache = CacheService.getScriptCache();
    if (cache.get('n:' + body.n) !== null) return fail_('replay', 409);
    // The nonce is recorded BEFORE the rate decision: a MAC-valid request is single-use even when it
    // is refused, so a refused one cannot be replayed once its window frees, inside the skew.
    cache.put('n:' + body.n, '1', NONCE_TTL_S);
    var tokenKey = 'r:' + hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, body.t)).slice(0, 40);
    var tokenCount = readCounter_(cache, tokenKey);
    var globalCount = readCounter_(cache, 'g');
    if (tokenCount.c >= TOKEN_MAX_WAKES || globalCount.c >= GLOBAL_MAX_WAKES) return fail_('rate', 429);
    bumpCounter_(cache, tokenKey, tokenCount, TOKEN_WINDOW_S);
    bumpCounter_(cache, 'g', globalCount, GLOBAL_WINDOW_S);
  } finally {
    if (lock) lock.releaseLock();
  }

  return sendWake_(target, body.t, body.c === 'call' ? 'call' : null, body.p === 'parent');
}

function validBody_(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  if (typeof b.t !== 'string' || b.t.length < 1 || b.t.length > WAKE_TOKEN_MAX || /[|\s]/.test(b.t)) return false;
  if (typeof b.ts !== 'number' || !isFinite(b.ts) || Math.floor(b.ts) !== b.ts) return false;
  if (typeof b.n !== 'string' || !/^[0-9a-f]{32}$/.test(b.n)) return false;
  if (typeof b.m !== 'string' || !/^[0-9a-f]{64}$/.test(b.m)) return false;
  // the only kind a request may name is the call's (v1.3.2); any other value is refused before anything is judged
  if (b.c !== undefined && b.c !== 'call') return false;
  // the parent's label (v1.3.2) is only ever with the call's kind: any other value, or a label without a call, is refused
  if (b.p !== undefined && (b.p !== 'parent' || b.c !== 'call')) return false;
  return true;
}

// A counter is "count|windowStartMs"; the window is fixed from its first accepted wake.
function readCounter_(cache, key) {
  var raw = cache.get(key);
  var now = Date.now();
  if (typeof raw === 'string') {
    var parts = raw.split('|');
    var c = parseInt(parts[0], 10);
    var start = parseInt(parts[1], 10);
    if (isFinite(c) && isFinite(start) && start <= now) return { c: c, start: start };
  }
  return { c: 0, start: now };
}

function bumpCounter_(cache, key, counter, windowS) {
  var left = Math.ceil((counter.start + windowS * 1000 - Date.now()) / 1000);
  if (left < 60) left = 60; // CacheService's minimum is 1 s, but stay on the safe side of the window
  cache.put(key, (counter.c + 1) + '|' + counter.start, left);
}

// The service account and the project the wake is sent to, or null when the relay is not set up.
// A missing or unreadable SA_JSON is a fault of the family's own configuration, so it is reported
// as 'unavailable' (the phone says "the relay is not set up"), never as a refusal by Google.
function fcmTarget_(props) {
  var sa = null;
  try { sa = JSON.parse(props.getProperty('SA_JSON') || ''); } catch (err) { sa = null; }
  if (!sa || typeof sa !== 'object' || !sa.client_email || !sa.private_key) return null;
  var project = props.getProperty('FCM_PROJECT_ID') || sa.project_id;
  if (!project) return null;
  return { sa: sa, project: String(project) };
}

function sendWake_(target, token, kind, parent) {
  try {
    var sa = target.sa;
    var project = target.project;
    var access = accessToken_(sa);
    if (!access) return fail_('fcm', 502);
    // the data message stays content-free: a wake, and for a call the word 'call' that tells the tablet which sound to ring,
    // and for a parent's call the word 'parent' that lets the tablet's native side ring it past a lock (v1.3.2)
    var data = { k: 'wake' };
    if (kind === 'call') data.c = 'call';
    if (kind === 'call' && parent === true) data.p = 'parent';
    var res = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(project) + '/messages:send', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + access },
      payload: JSON.stringify({ message: { token: token, data: data, android: { priority: 'HIGH', ttl: '60s' } } }),
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    Logger.log('fcm status ' + code);
    if (code === 200) return reply_({ ok: true, status: 200 });
    var text = '';
    try { text = String(res.getContentText() || ''); } catch (err) { text = ''; }
    if (code === 404 || text.indexOf('UNREGISTERED') !== -1) return fail_('gone', 404);
    if (code === 401 || code === 403) CacheService.getScriptCache().remove('fcm-access');
    return fail_('fcm', 502);
  } catch (err) {
    Logger.log('fcm status exception');
    return fail_('fcm', 502);
  }
}

function accessToken_(sa) {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('fcm-access');
  if (typeof cached === 'string' && cached) return cached;
  var iat = Math.floor(Date.now() / 1000);
  var header = b64url_(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  var claims = b64url_(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: iat,
    exp: iat + 3600
  }));
  var unsigned = header + '.' + claims;
  var signature = b64url_(Utilities.computeRsaSha256Signature(unsigned, sa.private_key));
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature },
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    Logger.log('token status ' + res.getResponseCode());
    return null;
  }
  var tok = JSON.parse(res.getContentText()).access_token;
  if (typeof tok !== 'string' || !tok) return null;
  cache.put('fcm-access', tok, ACCESS_CACHE_S);
  return tok;
}

function b64url_(data) {
  return Utilities.base64EncodeWebSafe(data).replace(/=+$/, '');
}

function hex_(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) {
    var v = bytes[i] & 0xff;
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return out;
}

// Constant-time comparison of two equal-length lowercase hex strings.
function sameHex_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function fail_(code, status) {
  return reply_({ ok: false, code: code, status: status });
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
