// wakeclient.js — the phone's side of the content-free wake (§14.3): the gate that decides
// whether a command is preceded by a wake, the one request a wake makes (through an injected
// post), and the Hebrew line a parent reads about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  wakePlan, sendWake, wakeText, waitForOnline, WAKE_GAP_MS, WAKE_TIMEOUT_MS,
  WAKE_ONLINE_STEP_MS, WAKE_ONLINE_MAX_MS, WAKE_NOT_ONLINE_TEXT
} from '../www/js/wakeclient.js';

const URL_OK = 'https://script.google.com/macros/s/AKfycbx_abc-DEF123/exec';
const SECRET = '0123456789abcdef0123456789abcdef';
const TOKEN = 'fcm-token:APA91b_abc-123';
const NOW = 1_800_000_000_000;

let counter = 0;
const randomBytes = () => { counter += 1; return Uint8Array.from({ length: 16 }, (_, i) => (counter * 31 + i * 7) & 0xff); };
const fakePost = (replies) => {
  const seen = [];
  const post = async (req) => {
    seen.push(req);
    const r = replies[Math.min(seen.length - 1, replies.length - 1)];
    return typeof r === 'function' ? r(req) : r;
  };
  return { post, seen };
};
const json = (o) => ({ status: 200, body: JSON.stringify(o) });

test('the bounds: one wake per target a minute, eight seconds for one attempt, an online wait of a minute read each second', () => {
  assert.equal(WAKE_GAP_MS, 60000);
  assert.equal(WAKE_TIMEOUT_MS, 8000);
  assert.equal(WAKE_ONLINE_STEP_MS, 1000);
  assert.equal(WAKE_ONLINE_MAX_MS, 60000);
});

test('wakePlan: offline + relay + token → wake; anything missing, online, too soon or junk → skip', () => {
  const base = { lastWakeAt: null, now: NOW, online: false, configured: true, hasToken: true };
  assert.equal(wakePlan(base), 'wake');
  assert.equal(wakePlan({ ...base, online: true }), 'skip', 'a device that is online needs no wake');
  assert.equal(wakePlan({ ...base, online: null }), 'skip', 'an unknown device is not "offline"');
  assert.equal(wakePlan({ ...base, hasToken: false }), 'skip', 'no token, nothing to wake');
  assert.equal(wakePlan({ ...base, configured: false }), 'skip', 'no relay, no wake');
  assert.equal(wakePlan({ ...base, lastWakeAt: NOW - 30000 }), 'skip', '30 s after the last wake');
  assert.equal(wakePlan({ ...base, lastWakeAt: NOW - 61000 }), 'wake', '61 s after the last wake');
  assert.equal(wakePlan({ ...base, lastWakeAt: NOW - 60000 }), 'wake', 'the gap is a minute, inclusive');
  assert.equal(wakePlan({ ...base, lastWakeAt: NOW + 3_600_000 }), 'wake', 'a wall clock set back does not block wakes for an hour');
  for (const junk of [null, undefined, 'wake', 7, [], { ...base, now: NaN }, { ...base, now: '1' }, { ...base, configured: 'yes' }, { ...base, hasToken: 1 }, { ...base, online: 0 }]) {
    assert.equal(wakePlan(junk), 'skip', JSON.stringify(junk));
  }
});

test('sendWake (E7): once the caller has been answered "unavailable", a late answer posts NOTHING more — no plain retry after the bound', async () => {
  // The bound is fired BY HAND, not by a clock: a real 20 ms bound could fire before the first post is even issued
  // (the signing is async), and the test would then pass or fail for the wrong reason. The one timer of this bound is
  // recognised by its value; every other timer is the real one.
  const realSetTimeout = globalThis.setTimeout;
  let fireBound = null;
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 7777 ? ((fireBound = fn), 0) : realSetTimeout(fn, ms, ...rest));
  let posts = 0;
  let postStarted = null;
  const started = new Promise((resolve) => { postStarted = resolve; });
  let answerPost = null;
  const post = () => {
    posts += 1;
    postStarted();
    return new Promise((resolve) => { answerPost = resolve; });
  };
  try {
    const pending = sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', timeoutMs: 7777, now: () => NOW, randomBytes, post });
    await started;                                   // the first wake is on its way
    fireBound();                                     // the bound passes: the caller is answered 'unavailable'
    answerPost(json({ ok: false, code: 'auth' }));   // the late answer: a relay that predates calls asks for a plain retry
    const r = await pending;
    assert.equal(r.code, 'unavailable', 'the caller is answered at the bound');
    await new Promise((resolve) => realSetTimeout(resolve, 30)); // the late answer has been handled by now
    assert.equal(posts, 1, 'the late answer posted no second wake');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('sendWake: one https request, signed, with a fresh nonce each time — and the secret never in it', async () => {
  const { post, seen } = fakePost([json({ ok: true, status: 200 })]);
  const a = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post });
  const b = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post });
  assert.deepEqual(a, { ok: true, code: 'ok', tries: 1 });
  assert.deepEqual(b, { ok: true, code: 'ok', tries: 1 });
  assert.equal(seen.length, 2);
  for (const req of seen) {
    assert.equal(new URL(req.url).protocol, 'https:');
    assert.equal(req.url, URL_OK);
    assert.equal(req.method, 'POST');
    assert.match(req.headers['Content-Type'], /^text\/plain/);
    const body = JSON.parse(req.body);
    assert.deepEqual(Object.keys(body).sort(), ['m', 'n', 't', 'ts']);
    assert.equal(body.t, TOKEN);
    assert.equal(body.ts, NOW);
    assert.match(body.m, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(req).includes(SECRET), false, 'the wake secret is in the request');
  }
  assert.notEqual(JSON.parse(seen[0].body).n, JSON.parse(seen[1].body).n, 'two wakes reused a nonce');
});

test('sendWake: a "replay" answer is retried ONCE with a NEW nonce — and a second "replay" is the answer', async () => {
  const once = fakePost([json({ ok: false, code: 'replay', status: 409 }), json({ ok: true, status: 200 })]);
  assert.deepEqual(await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post: once.post }),
    { ok: true, code: 'ok', tries: 2 });
  assert.equal(once.seen.length, 2);
  assert.notEqual(JSON.parse(once.seen[0].body).n, JSON.parse(once.seen[1].body).n, 'the retry reused the nonce the relay had already seen');

  const twice = fakePost([json({ ok: false, code: 'replay', status: 409 })]);
  assert.deepEqual(await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post: twice.post }),
    { ok: false, code: 'replay', tries: 2 });
  assert.equal(twice.seen.length, 2, 'more than one retry');
});

test("sendWake: a call's wake carries c:'call' under its MAC, and is answered ok (v1.3.2)", async () => {
  const { post, seen } = fakePost([json({ ok: true, status: 200 })]);
  const r = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', now: () => NOW, randomBytes, post });
  assert.deepEqual(r, { ok: true, code: 'ok', tries: 1 });
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(Object.keys(body).sort(), ['c', 'm', 'n', 't', 'ts']);
  assert.equal(body.c, 'call');
  assert.equal(JSON.stringify(seen[0]).includes(SECRET), false, 'the wake secret is in the request');
});

test("sendWake: a relay that predates calls refuses the call's MAC as 'auth', so the same wake goes again as a PLAIN one — and the answer says so (v1.3.2)", async () => {
  const { post, seen } = fakePost([json({ ok: false, code: 'auth', status: 401 }), json({ ok: true, status: 200 })]);
  const r = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', now: () => NOW, randomBytes, post });
  assert.deepEqual(r, { ok: true, code: 'plain', tries: 2 });
  assert.equal(JSON.parse(seen[0].body).c, 'call');
  assert.equal('c' in JSON.parse(seen[1].body), false, 'the fallback is a plain wake');
  assert.notEqual(JSON.parse(seen[0].body).n, JSON.parse(seen[1].body).n, 'the fallback reused the nonce');
});

test("sendWake: a plain wake refused as 'auth' is never retried; a call whose plain fallback is refused too gets one fallback only (v1.3.2)", async () => {
  const plain = fakePost([json({ ok: false, code: 'auth', status: 401 })]);
  assert.deepEqual(await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post: plain.post }),
    { ok: false, code: 'auth', tries: 1 });
  assert.equal(plain.seen.length, 1);
  const both = fakePost([json({ ok: false, code: 'auth', status: 401 })]);
  assert.deepEqual(await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, kind: 'call', now: () => NOW, randomBytes, post: both.post }),
    { ok: false, code: 'auth', tries: 2 });
  assert.equal(both.seen.length, 2, 'more than one fallback');
});

test("wakeText: a call's wake that fell back to a plain one says so, and names the relay file the family must copy (v1.3.2)", () => {
  const line = wakeText('plain');
  assert.match(line, /wake-relay\.gs/);
  assert.notEqual(line, wakeText('ok'));
  assert.notEqual(line, wakeText('auth'));
});

test("sendWake: the relay's refusals come back as their codes; junk and a throwing post as \"unavailable\"", async () => {
  for (const code of ['auth', 'skew', 'rate', 'gone', 'fcm', 'bad', 'unavailable']) {
    const { post, seen } = fakePost([json({ ok: false, code, status: 400 })]);
    assert.deepEqual(await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post }),
      { ok: false, code, tries: 1 }, code);
    assert.equal(seen.length, 1, code + ' was retried');
  }
  // the reply as an object (a native bridge that parsed it) is read too
  const obj = fakePost([{ status: 200, body: { ok: false, code: 'auth' } }]);
  assert.equal((await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post: obj.post })).code, 'auth');
  for (const reply of [{ status: 0, body: null }, { status: 200, body: '<html>' }, null]) {
    const { post } = fakePost([reply]);
    assert.equal((await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post })).code, 'unavailable');
  }
  const thrown = await sendWake({ url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes, post: async () => { throw new Error('offline'); } });
  assert.deepEqual(thrown, { ok: false, code: 'unavailable', tries: 1 });
});

test('sendWake: a relay that is not set up is never posted to', async () => {
  const { post, seen } = fakePost([json({ ok: true })]);
  for (const x of [
    { url: 'http://script.google.com/macros/s/AKfycbx/exec', secret: SECRET },
    { url: 'https://evil.example/macros/s/AKfycbx/exec', secret: SECRET },
    { url: URL_OK, secret: 'not-a-secret' },
    { url: URL_OK, secret: SECRET.toUpperCase() }
  ]) {
    assert.equal((await sendWake({ ...x, token: TOKEN, now: () => NOW, randomBytes, post })).code, 'unavailable');
  }
  assert.equal((await sendWake({ url: URL_OK, secret: SECRET, token: 'has space', now: () => NOW, randomBytes, post })).code, 'bad');
  assert.equal(seen.length, 0, 'a request left for a relay that is not set up');
  for (const junk of [null, undefined, 'x', 5]) assert.equal((await sendWake(junk)).ok, false);
});

test('sendWake: a post that never answers is "unavailable" within the bound', async () => {
  const started = Date.now();
  const r = await sendWake({
    url: URL_OK, secret: SECRET, token: TOKEN, now: () => NOW, randomBytes,
    post: () => new Promise(() => {}), timeoutMs: 120
  });
  const took = Date.now() - started;
  assert.deepEqual(r, { ok: false, code: 'unavailable', tries: 1 });
  assert.ok(took >= 100 && took < 2000, 'the bound was not kept: ' + took + ' ms');
});

test('wakeText: every relay code, and "ok", is its own Hebrew sentence; anything else a generic line', () => {
  const codes = ['ok', 'gone', 'auth', 'rate', 'unavailable', 'fcm', 'replay', 'skew'];
  const lines = codes.map(wakeText);
  for (const [i, line] of lines.entries()) {
    assert.match(line, /[֐-׿]/, codes[i] + ' is not Hebrew');
    assert.match(line, /[.!]$/, codes[i] + ' is not a sentence');
    assert.equal(line.includes(SECRET), false);
  }
  assert.equal(new Set(lines).size, codes.length, 'two codes share a line');
  const generic = wakeText('bad');
  assert.match(generic, /[֐-׿]/);
  assert.equal(lines.includes(generic), false);
  for (const junk of ['nope', '', null, undefined, 3, {}, 'constructor', '__proto__']) assert.equal(wakeText(junk), generic, String(junk));
  // what each one is about
  assert.match(wakeText('rate'), /דקה/);
  assert.match(wakeText('auth'), /קוד/);
  assert.match(wakeText('unavailable'), /ממסר/);
  assert.match(wakeText('fcm'), /Google/);
  // a skewed phone clock is this phone's own fault, said as such: not the family's code, not a relay fault
  assert.match(wakeText('skew'), /השעון/);
  assert.notEqual(wakeText('skew'), wakeText('auth'), 'the skew sentence is the auth sentence');
  assert.equal(wakeText('skew').includes('קוד'), false, 'the skew sentence talks about a code');
});

test('the not-online line is a Hebrew sentence of its own: the tablet did not come up, the command was not sent', () => {
  assert.match(WAKE_NOT_ONLINE_TEXT, /[֐-׿]/);
  assert.match(WAKE_NOT_ONLINE_TEXT, /[.!]$/);
  for (const code of ['ok', 'gone', 'auth', 'rate', 'unavailable', 'fcm', 'replay', 'skew']) {
    assert.notEqual(WAKE_NOT_ONLINE_TEXT, wakeText(code), code);
  }
});

test('waitForOnline: at once when the tablet is already online — no sleep', async () => {
  let slept = 0;
  assert.equal(await waitForOnline({ online: async () => true, sleep: async (ms) => { slept += ms; } }), true);
  assert.equal(slept, 0);
});

test('waitForOnline: reads each second, and says yes the moment the tablet is online', async () => {
  let t = 0;
  const sleeps = [];
  const up = await waitForOnline({ online: async () => t >= 2000, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
  assert.equal(up, true);
  assert.deepEqual(sleeps, [1000, 1000], 'not read once a second, or read past the moment it came up');
});

test('waitForOnline: a tablet that never comes up is waited for exactly the bound, in steps', async () => {
  let slept = 0;
  const sleeps = [];
  const up = await waitForOnline({ online: async () => false, sleep: async (ms) => { sleeps.push(ms); slept += ms; } });
  assert.equal(up, false);
  assert.equal(slept, WAKE_ONLINE_MAX_MS, 'the wait is not the bound');
  assert.equal(sleeps.length, WAKE_ONLINE_MAX_MS / WAKE_ONLINE_STEP_MS);
  assert.ok(sleeps.every((ms) => ms === WAKE_ONLINE_STEP_MS), 'a step is not one second');
});

test('waitForOnline: a bound that is not a whole number of steps is kept exactly, the last step cut short', async () => {
  let slept = 0;
  const up = await waitForOnline({ online: async () => false, sleep: async (ms) => { slept += ms; }, maxMs: 2500, stepMs: 1000 });
  assert.equal(up, false);
  assert.equal(slept, 2500);
});

test('waitForOnline: only a true answer counts as online, and a throwing read or sleep is a "no"', async () => {
  assert.equal(await waitForOnline({ online: async () => 'yes', sleep: async () => {}, maxMs: 1000, stepMs: 1000 }), false);
  assert.equal(await waitForOnline({ online: async () => { throw new Error('boom'); }, sleep: async () => {} }), false);
  let reads = 0;
  assert.equal(await waitForOnline({ online: async () => { reads += 1; return false; }, sleep: async () => { throw new Error('boom'); } }), false);
  assert.equal(reads, 1, 'read again after a sleep that failed');
  for (const junk of [null, undefined, 'x', 3, {}, { online: 1, sleep: async () => {} }, { online: async () => true }]) {
    assert.equal(await waitForOnline(junk), false, JSON.stringify(junk));
  }
});
