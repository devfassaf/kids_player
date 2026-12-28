// wake-parent.test.mjs — the SENDER's role on a call's wake (v1.3.2, docs/REMOTE_CONTROL.md §14.5).
//
// A parent's phone signs `p: 'parent'` beside `c: 'call'`. The label is under the MAC (`|parent`), so a
// call from a tablet that is not a parent's cannot be made a parent's: the relay refuses the MAC, or the
// MAC is the one the parent's phone made. These tests pin the phone's side: the signed message, the request
// body, the sender's own request, and the two retries (a relay that predates the label, and a replay).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as W from '../www/js/wakelogic.js';
import { sendWake } from '../www/js/wakeclient.js';

const URL_OK = 'https://script.google.com/macros/s/AKfycbx_abc-DEF123/exec';
const SECRET = '0123456789abcdef0123456789abcdef'; // fake test value
const TOKEN = 'fcm-token:APA91b_abc-123';
const NONCE = 'aabbccddeeff00112233445566778899';
const MAC = 'f'.repeat(64);
const NOW = 1_800_000_000_000;

let counter = 0;
const randomBytes = () => { counter += 1; return Uint8Array.from({ length: 16 }, (_, i) => (counter * 31 + i * 7) & 0xff); };
const json = (o) => ({ status: 200, body: JSON.stringify(o) });
function fakePost(replies) {
  const seen = [];
  const post = async (req) => {
    seen.push(req);
    return replies[Math.min(seen.length - 1, replies.length - 1)];
  };
  return { post, seen };
}

test("a parent's call is signed as '|call|parent' after the nonce; the label is only for a call (v1.3.2)", () => {
  const plain = W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE });
  const call = W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call' });
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call', parent: true }), call + '|parent');
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call', parent: false }), call, 'parent false is no label');
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, kind: 'call', parent: 'parent' }), call, 'only the boolean true is the label');
  assert.equal(W.wakeMessage({ token: 'tok', ts: 1, nonce: NONCE, parent: true }), null, 'a parent label on a plain wake is refused');
  assert.equal(plain, 'wake|tok|1|' + NONCE);
});

test("the label is under the MAC: a parent's call signs over '|call|parent', so no MAC of a call without it is a parent's (v1.3.2)", async () => {
  const call = await W.signWake({ secret: SECRET, token: 'tok', ts: 1, nonce: NONCE, kind: 'call' });
  const parent = await W.signWake({ secret: SECRET, token: 'tok', ts: 1, nonce: NONCE, kind: 'call', parent: true });
  assert.notEqual(parent, call, 'the parent label is not under the MAC');
  assert.equal(parent, createHmac('sha256', SECRET).update('wake|tok|1|' + NONCE + '|call|parent').digest('hex'));
});

test("buildWakeRequest adds p:'parent' beside c:'call' in a parent's body, and to nothing else (v1.3.2)", () => {
  const base = { url: URL_OK, token: 'tok', ts: 1, nonce: NONCE, mac: MAC };
  assert.deepEqual(JSON.parse(W.buildWakeRequest({ ...base, kind: 'call', parent: true }).body),
    { t: 'tok', ts: 1, n: NONCE, m: MAC, c: 'call', p: 'parent' });
  assert.deepEqual(JSON.parse(W.buildWakeRequest({ ...base, kind: 'call', parent: false }).body),
    { t: 'tok', ts: 1, n: NONCE, m: MAC, c: 'call' });
  assert.equal(W.buildWakeRequest({ ...base, parent: true }), null, 'a parent label without a call is refused');
});

test("sendWake: a parent's call is signed over its label and posted with p:'parent'; the secret never goes out (v1.3.2)", async () => {
  const { post, seen } = fakePost([json({ ok: true, status: 200 })]);
  const r = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', parent: true, now: () => NOW, randomBytes, post });
  assert.deepEqual(r, { ok: true, code: 'ok', tries: 1 });
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(Object.keys(body).sort(), ['c', 'm', 'n', 'p', 't', 'ts']);
  assert.equal(body.p, 'parent');
  assert.equal(body.m, createHmac('sha256', SECRET).update(`wake|${TOKEN}|${NOW}|${body.n}|call|parent`).digest('hex'),
    'the MAC does not cover the label');
  assert.equal(JSON.stringify(seen[0]).includes(SECRET), false, 'the wake secret is in the request');
});

test("sendWake: a parent's call that a relay predating the label refuses as 'auth' goes again as a PLAIN wake, with no call label and no parent label (v1.3.2)", async () => {
  const { post, seen } = fakePost([json({ ok: false, code: 'auth', status: 401 }), json({ ok: true, status: 200 })]);
  const r = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', parent: true, now: () => NOW, randomBytes, post });
  assert.deepEqual(r, { ok: true, code: 'plain', tries: 2 });
  const second = JSON.parse(seen[1].body);
  assert.equal('c' in second, false, 'the fallback still names the call');
  assert.equal('p' in second, false, 'the fallback still names the parent');
});

test("sendWake: a parent's call answered 'replay' is retried ONCE with a new nonce, and keeps its label (v1.3.2)", async () => {
  const { post, seen } = fakePost([json({ ok: false, code: 'replay', status: 409 }), json({ ok: true, status: 200 })]);
  const r = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', parent: true, now: () => NOW, randomBytes, post });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(seen[1].body).p, 'parent');
  assert.notEqual(JSON.parse(seen[0].body).n, JSON.parse(seen[1].body).n, 'the retry reused the nonce');
});

test("sendWake: the parent label without a call is never sent — a plain wake does not name a parent (v1.3.2)", async () => {
  const { post, seen } = fakePost([json({ ok: true, status: 200 })]);
  await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, parent: true, now: () => NOW, randomBytes, post });
  const body = JSON.parse(seen[0].body);
  assert.equal('p' in body, false);
  assert.equal('c' in body, false);
});
