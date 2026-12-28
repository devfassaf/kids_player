// tools/apps-script/wake-relay.gs — the family's own FCM wake relay, run in node against stub
// Apps Script services.
//
// What is pinned here: only a fresh, correctly signed, unseen request within the rate limits
// sends anything; what is sent is exactly one content-free {k:'wake'} message to the token;
// FCM's answer maps onto the relay's own codes; and no reply ever carries the token, the
// secret or the access token. The relay's HMAC is checked against wakelogic.js's, so the
// phone and the relay agree on the protocol byte for byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { signWake } from '../www/js/wakelogic.js';

const SOURCE = readFileSync(new URL('../tools/apps-script/wake-relay.gs', import.meta.url), 'utf8');
const SECRET = '0123456789abcdef0123456789abcdef'; // fake test value
const TOKEN = 'fake-fcm-token-for-tests_0123';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const SA = { client_email: 'relay@fake-project.iam.gserviceaccount.com', private_key: PEM, project_id: 'fake-project' };

// Apps Script hands back Java bytes: signed, -128..127.
const signed = (buf) => Array.from(buf, (b) => (b > 127 ? b - 256 : b));
const bytesToBuf = (data) => (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.map((b) => b & 0xff)));

function makeRelay({ fcmStatus = 200, fcmBody = '{}' } = {}) {
  const store = new Map();
  const calls = [];
  const props = { WAKE_SECRET: SECRET, SA_JSON: JSON.stringify(SA) };
  const ctx = {
    Utilities: {
      computeHmacSha256Signature: (value, key) => signed(crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(value, 'utf8').digest()),
      computeDigest: (alg, value) => signed(crypto.createHash('sha256').update(value, 'utf8').digest()),
      computeRsaSha256Signature: (value, key) => signed(crypto.sign('sha256', Buffer.from(value, 'utf8'), key)),
      base64EncodeWebSafe: (data) => bytesToBuf(data).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (store.has(k) ? store.get(k) : null),
        put: (k, v, exp) => { assert.ok(exp >= 1 && exp <= 21600, 'expiration in range'); store.set(k, String(v)); },
        remove: (k) => { store.delete(k); },
      }),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (n) => (n in props ? props[n] : null) }) },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: (text) => ({ mime: null, setMimeType(m) { this.mime = m; return this; }, getContent() { return text; } }),
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        calls.push({ url, opts });
        if (url === 'https://oauth2.googleapis.com/token') {
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ access_token: 'a-test-token', expires_in: 3599 }) };
        }
        return { getResponseCode: () => fcmStatus, getContentText: () => fcmBody };
      },
    },
    Logger: { log: () => {} },
    JSON, Math, Date, isFinite, parseInt, encodeURIComponent, String, Array,
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx, { filename: 'wake-relay.gs' });
  const post = (body) => {
    const out = ctx.doPost({ postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } });
    assert.equal(out.mime, 'JSON');
    return { text: out.getContent(), json: JSON.parse(out.getContent()) };
  };
  return { ctx, calls, store, post };
}

let nonceSeq = 0;
function freshNonce() {
  nonceSeq++;
  return crypto.createHash('sha256').update('nonce' + nonceSeq).digest('hex').slice(0, 32);
}

async function signedBody({ token = TOKEN, ts = Date.now(), nonce = freshNonce(), secret = SECRET } = {}) {
  const m = await signWake({ secret, token, ts, nonce });
  assert.ok(m);
  return { t: token, ts, n: nonce, m };
}

test('a valid signed request sends one content-free wake and answers ok', async () => {
  const r = makeRelay();
  const res = r.post(await signedBody());
  assert.deepEqual(res.json, { ok: true, status: 200 });
  const fcm = r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/'));
  assert.equal(fcm.length, 1);
  assert.equal(fcm[0].url, 'https://fcm.googleapis.com/v1/projects/fake-project/messages:send');
  assert.equal(fcm[0].opts.contentType, 'application/json');
  assert.equal(fcm[0].opts.muteHttpExceptions, true);
  assert.deepEqual(JSON.parse(fcm[0].opts.payload), { message: { token: TOKEN, data: { k: 'wake' }, android: { priority: 'HIGH', ttl: '60s' } } });
  // The JWT exchanged for the access token is a valid RS256 assertion of the service account.
  const tok = r.calls.find((c) => c.url === 'https://oauth2.googleapis.com/token');
  assert.equal(tok.opts.payload.grant_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [h, c, s] = tok.opts.payload.assertion.split('.');
  assert.ok(!/=/.test(tok.opts.payload.assertion));
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.iss, SA.client_email);
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + c), publicKey, Buffer.from(s, 'base64url')));
});

test("a call's wake is signed with its kind, and its FCM data message carries c:'call' beside k:'wake' (v1.3.2)", async () => {
  const r = makeRelay();
  const ts = Date.now();
  const nonce = freshNonce();
  const m = await signWake({ secret: SECRET, token: TOKEN, ts, nonce, kind: 'call' });
  assert.ok(m);
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce, m, c: 'call' }).json, { ok: true, status: 200 });
  const fcm = r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/'));
  assert.equal(fcm.length, 1);
  assert.deepEqual(JSON.parse(fcm[0].opts.payload),
    { message: { token: TOKEN, data: { k: 'wake', c: 'call' }, android: { priority: 'HIGH', ttl: '60s' } } });
});

test("a call's signature cannot be sent as a plain wake, nor a plain one as a call's: the kind is under the MAC (v1.3.2)", async () => {
  const r = makeRelay();
  const ts = Date.now();
  const nonce1 = freshNonce();
  const callMac = await signWake({ secret: SECRET, token: TOKEN, ts, nonce: nonce1, kind: 'call' });
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce1, m: callMac }).json, { ok: false, code: 'auth', status: 401 });
  const nonce2 = freshNonce();
  const plainMac = await signWake({ secret: SECRET, token: TOKEN, ts, nonce: nonce2 });
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce2, m: plainMac, c: 'call' }).json, { ok: false, code: 'auth', status: 401 });
  assert.equal(r.calls.length, 0, 'nothing is sent for either');
});

test("a kind other than 'call' is refused as bad before anything is judged (v1.3.2)", async () => {
  const r = makeRelay();
  const body = await signedBody();
  assert.deepEqual(r.post({ ...body, c: 'ring' }).json, { ok: false, code: 'bad', status: 400 });
  assert.equal(r.calls.length, 0);
});

test("a parent's call is signed over its label, and its FCM data carries p:'parent' beside c:'call' (v1.3.2)", async () => {
  const r = makeRelay();
  const ts = Date.now();
  const nonce = freshNonce();
  const m = await signWake({ secret: SECRET, token: TOKEN, ts, nonce, kind: 'call', parent: true });
  assert.ok(m);
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce, m, c: 'call', p: 'parent' }).json, { ok: true, status: 200 });
  const fcm = r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/'));
  assert.equal(fcm.length, 1);
  assert.deepEqual(JSON.parse(fcm[0].opts.payload),
    { message: { token: TOKEN, data: { k: 'wake', c: 'call', p: 'parent' }, android: { priority: 'HIGH', ttl: '60s' } } });
});

test("the parent label is under the MAC: a call's MAC is refused once the label is added, and a parent's MAC once it is taken away (v1.3.2)", async () => {
  const r = makeRelay();
  const ts = Date.now();
  const nonce1 = freshNonce();
  const callMac = await signWake({ secret: SECRET, token: TOKEN, ts, nonce: nonce1, kind: 'call' });
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce1, m: callMac, c: 'call', p: 'parent' }).json, { ok: false, code: 'auth', status: 401 });
  const nonce2 = freshNonce();
  const parentMac = await signWake({ secret: SECRET, token: TOKEN, ts, nonce: nonce2, kind: 'call', parent: true });
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce2, m: parentMac, c: 'call' }).json, { ok: false, code: 'auth', status: 401 });
  assert.equal(r.calls.length, 0, 'nothing is sent for either');
});

test("p is read only as 'parent' beside c:'call': a label without a call, or any other label, is refused as bad (v1.3.2)", async () => {
  const r = makeRelay();
  const body = await signedBody();
  assert.deepEqual(r.post({ ...body, p: 'parent' }).json, { ok: false, code: 'bad', status: 400 });
  const ts = Date.now();
  const nonce = freshNonce();
  const m = await signWake({ secret: SECRET, token: TOKEN, ts, nonce, kind: 'call', parent: true });
  assert.deepEqual(r.post({ t: TOKEN, ts, n: nonce, m, c: 'call', p: 'controller' }).json, { ok: false, code: 'bad', status: 400 });
  assert.equal(r.calls.length, 0, 'nothing is judged or sent for a body that is not a wake');
});

test('the FCM call carries the cached access token as a Bearer header', async () => {
  const r = makeRelay();
  r.post(await signedBody());
  r.post(await signedBody());
  const fcm = r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/'));
  assert.equal(fcm.length, 2);
  for (const call of fcm) assert.equal(call.opts.headers.Authorization, 'Bearer a-test-token');
  assert.equal(r.calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token').length, 1, 'token cached');
});

test('a wrong mac is refused as auth 401 and sends nothing', async () => {
  const r = makeRelay();
  const body = await signedBody();
  body.m = (body.m[0] === 'a' ? 'b' : 'a') + body.m.slice(1);
  assert.deepEqual(r.post(body).json, { ok: false, code: 'auth', status: 401 });
  const other = await signedBody({ secret: 'ffffffffffffffffffffffffffffffff' });
  assert.deepEqual(r.post(other).json, { ok: false, code: 'auth', status: 401 });
  assert.equal(r.calls.length, 0);
});

test('a stale timestamp on an AUTHENTIC request is refused skew 412 — and records nothing', async () => {
  const r = makeRelay();
  assert.deepEqual(r.post(await signedBody({ ts: Date.now() - 200000 })).json, { ok: false, code: 'skew', status: 412 });
  assert.deepEqual(r.post(await signedBody({ ts: Date.now() + 200000 })).json, { ok: false, code: 'skew', status: 412 });
  assert.equal(r.calls.length, 0, 'a skewed request reached FCM');
  assert.equal(r.store.size, 0, 'a skewed request recorded a nonce or a rate budget');
  // the same nonce, with a current timestamp, is still a fresh request: the skew refusal spent nothing
  const stale = await signedBody({ ts: Date.now() - 200000 });
  assert.deepEqual(r.post(stale).json, { ok: false, code: 'skew', status: 412 });
  const again = await signedBody({ ts: Date.now(), nonce: stale.n });
  assert.equal(r.post(again).json.ok, true, 'the skew refusal spent the nonce');
});

test('the MAC is judged before the clock: a stale request without the secret is auth, not skew', async () => {
  const r = makeRelay();
  const wrongSecret = await signedBody({ ts: Date.now() - 200000, secret: 'ffffffffffffffffffffffffffffffff' });
  assert.deepEqual(r.post(wrongSecret).json, { ok: false, code: 'auth', status: 401 });
  const wrongMac = await signedBody({ ts: Date.now() - 200000 });
  wrongMac.m = (wrongMac.m[0] === 'a' ? 'b' : 'a') + wrongMac.m.slice(1);
  assert.deepEqual(r.post(wrongMac).json, { ok: false, code: 'auth', status: 401 });
  assert.equal(r.calls.length, 0);
});

test('a replay of the same nonce is refused 409 replay', async () => {
  const r = makeRelay();
  const body = await signedBody();
  assert.equal(r.post(body).json.ok, true);
  assert.deepEqual(r.post(body).json, { ok: false, code: 'replay', status: 409 });
  assert.equal(r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/')).length, 1);
});

test('a junk body is refused 400 bad', async () => {
  const r = makeRelay();
  const good = await signedBody();
  const junk = [
    'not json', '', 'null', '[]', '42',
    { ...good, t: undefined },
    { ...good, t: '' },
    { ...good, t: 'a|b' },
    { ...good, t: 'a b' },
    { ...good, t: 'x'.repeat(513) },
    { ...good, n: good.n.slice(1) },
    { ...good, n: good.n.toUpperCase() },
    { ...good, m: good.m.slice(2) },
    { ...good, ts: String(good.ts) },
    { ...good, ts: good.ts + 0.5 },
  ];
  for (const b of junk) assert.deepEqual(r.post(b).json, { ok: false, code: 'bad', status: 400 }, JSON.stringify(b));
  assert.deepEqual(r.ctx.doPost(undefined) && JSON.parse(r.ctx.doPost(undefined).getContent()), { ok: false, code: 'bad', status: 400 });
  assert.deepEqual(JSON.parse(r.ctx.doPost({}).getContent()), { ok: false, code: 'bad', status: 400 });
  assert.equal(r.calls.length, 0);
});

test('the fifth wake for one token within the window is refused 429 rate', async () => {
  const r = makeRelay();
  for (let i = 0; i < 4; i++) assert.equal(r.post(await signedBody()).json.ok, true, 'wake ' + (i + 1));
  assert.deepEqual(r.post(await signedBody()).json, { ok: false, code: 'rate', status: 429 });
  assert.equal(r.post(await signedBody({ token: 'another-fake-token' })).json.ok, true, 'another token is its own budget');
  assert.equal(r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/')).length, 5);
  assert.ok(![...r.store.keys()].some((k) => k.includes(TOKEN)), 'the cache key never holds the token itself');
});

test('the global hourly budget caps all tokens together', async () => {
  const r = makeRelay();
  r.store.set('g', '120|' + Date.now());
  assert.deepEqual(r.post(await signedBody()).json, { ok: false, code: 'rate', status: 429 });
  assert.equal(r.calls.length, 0);
});

test('FCM 404 or UNREGISTERED is reported as gone', async () => {
  assert.deepEqual(makeRelay({ fcmStatus: 404 }).post(await signedBody()).json, { ok: false, code: 'gone', status: 404 });
  const r = makeRelay({ fcmStatus: 400, fcmBody: '{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}' });
  assert.deepEqual(r.post(await signedBody()).json, { ok: false, code: 'gone', status: 404 });
});

test('FCM 500 is reported as fcm, and the reply leaks no token, secret or credential', async () => {
  const r = makeRelay({ fcmStatus: 500, fcmBody: '{"error":"internal","token":"' + TOKEN + '"}' });
  const res = r.post(await signedBody());
  assert.deepEqual(res.json, { ok: false, code: 'fcm', status: 502 });
  for (const s of [TOKEN, SECRET, 'a-test-token', 'internal', SA.client_email]) assert.ok(!res.text.includes(s), s);
});

test('doGet answers alive with no secret text', () => {
  const r = makeRelay();
  const out = r.ctx.doGet({});
  const text = out.getContent();
  assert.deepEqual(JSON.parse(text), { ok: true, code: 'ok', status: 200 });
  for (const s of [SECRET, 'a-test-token', SA.client_email, 'PRIVATE KEY']) assert.ok(!text.includes(s), s);
});

test('a relay with no secret configured refuses everything', async () => {
  const r = makeRelay();
  r.ctx.PropertiesService = { getScriptProperties: () => ({ getProperty: () => null }) };
  assert.deepEqual(r.post(await signedBody()).json, { ok: false, code: 'unavailable', status: 503 });
  assert.equal(r.calls.length, 0);
});

test('a relay whose service account is missing or unreadable says unavailable, and judges nothing', async () => {
  // A setup fault is 'unavailable' (the phone: "the relay is not set up"), never 'fcm' (a refusal
  // by Google), and it spends neither a nonce nor a rate budget on the way to saying so.
  // The last two have a project id, so only the key and the e-mail checks can refuse them.
  for (const sa of [null, '', 'not json', '[]', 'null', JSON.stringify({ client_email: 'x@y' }),
    JSON.stringify({ client_email: 'x@y', project_id: 'p' }), JSON.stringify({ private_key: 'k', project_id: 'p' })]) {
    const r = makeRelay();
    r.ctx.PropertiesService = { getScriptProperties: () => ({ getProperty: (n) => (n === 'WAKE_SECRET' ? SECRET : n === 'SA_JSON' ? sa : null) }) };
    assert.deepEqual(r.post(await signedBody()).json, { ok: false, code: 'unavailable', status: 503 }, JSON.stringify(sa));
    assert.equal(r.calls.length, 0, 'nothing sent, no token asked');
    assert.equal(r.store.size, 0, 'no nonce or budget recorded');
  }
});

test('a request refused for its rate is still single-use: its nonce is recorded, so it cannot be replayed later', async () => {
  const r = makeRelay();
  for (let i = 0; i < 4; i++) assert.equal(r.post(await signedBody()).json.ok, true, 'wake ' + (i + 1));
  const held = await signedBody();
  assert.deepEqual(r.post(held).json, { ok: false, code: 'rate', status: 429 });
  // The rate counters expire (the nonces, with their own 600 s life, do not): the same signed request
  // comes back inside the skew window and must NOT send a fifth wake.
  for (const k of [...r.store.keys()]) if (!k.startsWith('n:')) r.store.delete(k);
  assert.deepEqual(r.post(held).json, { ok: false, code: 'replay', status: 409 });
  assert.equal(r.calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/')).length, 4);
});
