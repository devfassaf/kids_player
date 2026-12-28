// wakelogic.js — the pure rules of the content-free FCM wake (phase 2).
//
// What is pinned here: the exact signed message, that the phone's HMAC equals an independent
// node-crypto HMAC keyed with the wake secret's own UTF-8 bytes (the relay computes the same),
// that a bad secret or a bad field signs nothing, that the request is https-only with exactly
// the body keys the relay reads, and that the relay's reply is read without echoing anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as W from '../www/js/wakelogic.js';

const SECRET = '0123456789abcdef0123456789abcdef'; // fake test value
const NONCE = 'aabbccddeeff00112233445566778899';
const MAC = 'f'.repeat(64);

test('signWake equals an independent HMAC-SHA256 of the exact message', async () => {
  const want = createHmac('sha256', Buffer.from(SECRET, 'utf8')).update('wake|tok|123|' + NONCE, 'utf8').digest('hex');
  const got = await W.signWake({ secret: SECRET, token: 'tok', ts: 123, nonce: NONCE });
  assert.equal(got, want);
  assert.match(got, /^[0-9a-f]{64}$/);
  assert.equal(W.wakeMessage({ token: 'tok', ts: 123, nonce: NONCE }), 'wake|tok|123|' + NONCE);
});

test('signWake signs nothing for a bad secret or a bad message, and never throws', async () => {
  for (const secret of [SECRET.slice(1), SECRET.toUpperCase(), 'g'.repeat(32), '', null, 42, undefined]) {
    assert.equal(await W.signWake({ secret, token: 'tok', ts: 1, nonce: NONCE }), null);
  }
  assert.equal(await W.signWake({ secret: SECRET, token: null, ts: 1, nonce: NONCE }), null);
  assert.equal(await W.signWake({ secret: SECRET, token: 'tok', ts: 1.5, nonce: NONCE }), null);
  assert.equal(await W.signWake(), null);
  assert.equal(await W.signWake(null), null);
});

test('wakeMessage refuses a token with a separator or whitespace, and other junk', () => {
  assert.equal(W.wakeMessage({ token: 'a|b', ts: 1, nonce: NONCE }), null);
  assert.equal(W.wakeMessage({ token: 'a b', ts: 1, nonce: NONCE }), null);
  assert.equal(W.wakeMessage({ token: '', ts: 1, nonce: NONCE }), null);
  assert.equal(W.wakeMessage({ token: 'x'.repeat(W.WAKE_TOKEN_MAX + 1), ts: 1, nonce: NONCE }), null);
  assert.notEqual(W.wakeMessage({ token: 'x'.repeat(W.WAKE_TOKEN_MAX), ts: 1, nonce: NONCE }), null);
  assert.equal(W.wakeMessage({ token: 't', ts: Infinity, nonce: NONCE }), null);
  assert.equal(W.wakeMessage({ token: 't', ts: '1', nonce: NONCE }), null);
  assert.equal(W.wakeMessage({ token: 't', ts: 1, nonce: NONCE.toUpperCase() }), null);
  assert.equal(W.wakeMessage({ token: 't', ts: 1, nonce: NONCE.slice(2) }), null);
  assert.equal(W.wakeMessage(), null);
});

test('buildWakeRequest is https-only, needs every field, and sends exactly {t,ts,n,m}', () => {
  const base = { url: 'https://script.google.com/macros/s/FAKE/exec', secret: SECRET, token: 'tok', ts: 5, nonce: NONCE, mac: MAC };
  const req = W.buildWakeRequest(base);
  assert.equal(req.url, base.url);
  assert.equal(req.method, 'POST');
  // A "simple" request: no CORS preflight, which the Apps Script relay cannot answer. A JSON type
  // would fail in the WebView before the relay ever ran — pinned, so nobody "tidies" it back.
  assert.deepEqual(req.headers, { 'Content-Type': 'text/plain;charset=utf-8' });
  assert.notEqual(req.headers['Content-Type'], 'application/json');
  const body = JSON.parse(req.body);
  assert.deepEqual(Object.keys(body).sort(), ['m', 'n', 't', 'ts']);
  assert.deepEqual(body, { t: 'tok', ts: 5, n: NONCE, m: MAC });
  assert.ok(!req.body.includes(SECRET), 'the secret never travels');
  assert.equal(W.buildWakeRequest({ ...base, url: 'http://script.google.com/x' }), null);
  assert.equal(W.buildWakeRequest({ ...base, url: 'not a url' }), null);
  assert.equal(W.buildWakeRequest({ ...base, mac: undefined }), null);
  assert.equal(W.buildWakeRequest({ ...base, token: undefined }), null);
  assert.equal(W.buildWakeRequest(), null);
});

test("a call's wake signs '|call' after the nonce, and any other kind is refused (v1.3.2)", async () => {
  const plain = W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE });
  assert.equal(plain, 'wake|tok|1|' + NONCE);
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: null }), plain, 'no kind is the plain wake');
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call' }), plain + '|call');
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'ring' }), null);
  const a = await W.signWake({ secret: SECRET, token: 'tok', ts: 1, nonce: NONCE });
  const b = await W.signWake({ secret: SECRET, token: 'tok', ts: 1, nonce: NONCE, kind: 'call' });
  assert.notEqual(a, b, 'the kind is not under the MAC');
  assert.equal(b, createHmac('sha256', SECRET).update(plain + '|call').digest('hex'));
});

test("buildWakeRequest adds c:'call' to a call's body and changes nothing else (v1.3.2)", () => {
  const base = { url: 'https://script.google.com/macros/s/x/exec', token: 'tok', ts: 1, nonce: NONCE, mac: MAC };
  assert.deepEqual(JSON.parse(W.buildWakeRequest(base).body), { t: 'tok', ts: 1, n: NONCE, m: MAC });
  assert.deepEqual(JSON.parse(W.buildWakeRequest({ ...base, kind: 'call' }).body), { t: 'tok', ts: 1, n: NONCE, m: MAC, c: 'call' });
  assert.equal(W.buildWakeRequest({ ...base, kind: 'ring' }), null);
});

test("the parent's label is only ever beside a call: refused without one, and signed after the call's kind (v1.3.2)", () => {
  const base = { url: 'https://script.google.com/macros/s/x/exec', token: 'tok', ts: 1, nonce: NONCE, mac: MAC };
  // a label without a call is refused by the message and by the request, so it is never signed and never sent
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, parent: true }), null);
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: null, parent: true }), null);
  assert.equal(W.buildWakeRequest({ ...base, parent: true }), null);
  assert.equal(W.buildWakeRequest({ ...base, kind: null, parent: true }), null);
  // a call's label is signed after the kind, and travels as p:'parent' beside c:'call'
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call', parent: true }), 'wake|tok|1|' + NONCE + '|call|parent');
  assert.deepEqual(JSON.parse(W.buildWakeRequest({ ...base, kind: 'call', parent: true }).body), { t: 'tok', ts: 1, n: NONCE, m: MAC, c: 'call', p: 'parent' });
  // a call from a device that is not a parent's carries no label: its message is the call's alone
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call', parent: false }), 'wake|tok|1|' + NONCE + '|call');
});

test('readWakeReply reads ok, known codes, junk and null, and echoes nothing else', () => {
  assert.deepEqual(W.readWakeReply({ ok: true }), { ok: true });
  assert.deepEqual(W.readWakeReply({ ok: true, status: 200, token: 'leak' }), { ok: true });
  assert.deepEqual(W.readWakeReply({ ok: false, code: 'rate' }), { ok: false, code: 'rate' });
  // the phone's clock is off: the relay says so, and the phone says it in its own words
  assert.deepEqual(W.readWakeReply({ ok: false, code: 'skew', status: 412 }), { ok: false, code: 'skew' });
  assert.deepEqual(W.readWakeReply({ ok: false, code: 'whatever' }), { ok: false, code: 'unavailable' });
  assert.deepEqual(W.readWakeReply({ ok: 'true' }), { ok: false, code: 'unavailable' });
  assert.deepEqual(W.readWakeReply(null), { ok: false, code: 'unavailable' });
  assert.deepEqual(W.readWakeReply('ok'), { ok: false, code: 'unavailable' });
  assert.deepEqual(W.readWakeReply({ ok: false, code: 'gone', detail: 'secret', status: 404 }), { ok: false, code: 'gone' });
});

test('newWakeNonce gives 32 hex chars from 16+ bytes and null for short or junk input', () => {
  const n = W.newWakeNonce(new Uint8Array([0, 1, 15, 16, 255, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 99]));
  assert.equal(n, '00010f10ff02030405060708090a0b0c');
  assert.equal(W.wakeSecretShape(n), true);
  assert.equal(W.newWakeNonce(new Uint8Array(5)), null);
  assert.equal(W.newWakeNonce(null), null);
  assert.equal(W.newWakeNonce('a'.repeat(32)), null);
  assert.equal(W.newWakeNonce([...Array(16)].map(() => 300)), null);
});

test('wakeSecretShape accepts only 32 lowercase hex chars', () => {
  assert.equal(W.wakeSecretShape(SECRET), true);
  for (const bad of [SECRET.toUpperCase(), SECRET + '0', SECRET.slice(1), 'z'.repeat(32), null, 1]) {
    assert.equal(W.wakeSecretShape(bad), false);
  }
  assert.equal(W.WAKE_MAX_SKEW_MS, 120000);
  assert.equal(W.WAKE_TOKEN_MAX, 512);
});

test('every builder is total on a null or non-object argument', () => {
  for (const junk of [null, undefined, 7, 'x']) {
    assert.equal(W.wakeMessage(junk), null);
    assert.equal(W.buildWakeRequest(junk), null);
  }
});
