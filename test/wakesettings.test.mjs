// wakesettings.js — the relay's address and the wake secret, as synced ACCOUNT settings (§14.3).
// The validators are the gate between what a parent pastes and what the phone will sign with:
// an address that is not the family's Apps Script web app is never posted to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WAKE_URL_KEY, WAKE_SECRET_KEY, validWakeUrl, validWakeSecret, readWakeSettings
} from '../www/js/wakesettings.js';

const URL_OK = 'https://script.google.com/macros/s/AKfycbx_abc-DEF123/exec';
const SECRET = '0123456789abcdef0123456789abcdef';

test('the setting keys are the two names the lead wires into the remote tab', () => {
  assert.equal(WAKE_URL_KEY, 'wakeUrl');
  assert.equal(WAKE_SECRET_KEY, 'wakeSecret');
});

test('validWakeUrl: https only, the exact host, the /macros/s/<id>/exec shape, at most 300 chars', () => {
  assert.equal(validWakeUrl(URL_OK), true);
  for (const bad of [
    'http://script.google.com/macros/s/AKfycbx/exec',          // not https
    'https://script.google.com.evil.com/macros/s/AKfycbx/exec', // another host
    'https://evil.com/script.google.com/macros/s/AKfycbx/exec',
    'https://SCRIPT.google.com/macros/s/AKfycbx/exec',          // exact host, as typed
    'https://script.google.com:8443/macros/s/AKfycbx/exec',     // a port
    'https://user:pw@script.google.com/macros/s/AKfycbx/exec',  // credentials
    'https://script.google.com/macros/s/AKfycbx/dev',           // the test deployment
    'https://script.google.com/macros/s//exec',                 // no id
    'https://script.google.com/macros/s/AK/fycbx/exec',         // a path inside the id
    'https://script.google.com/macros/s/AKfycbx/exec?x=1',      // a query
    'https://script.google.com/macros/s/AKfycbx/exec#x',        // a fragment
    'https://script.google.com/a/example.com/macros/s/AKfycbx/exec',
    ' ' + URL_OK,                                               // stray whitespace
    'https://script.google.com/macros/s/' + 'a'.repeat(300) + '/exec', // too long
    '', null, undefined, 42, {}, ['https://script.google.com/macros/s/x/exec']
  ]) {
    assert.equal(validWakeUrl(bad), false, String(bad).slice(0, 80));
  }
  // the bound is 300 characters, inclusive
  const prefix = 'https://script.google.com/macros/s/';
  const suffix = '/exec';
  const exact = prefix + 'a'.repeat(300 - prefix.length - suffix.length) + suffix;
  assert.equal(exact.length, 300);
  assert.equal(validWakeUrl(exact), true);
  assert.equal(validWakeUrl(prefix + 'a'.repeat(301 - prefix.length - suffix.length) + suffix), false);
});

test('validWakeSecret: 32 lowercase hex characters, nothing else', () => {
  assert.equal(validWakeSecret(SECRET), true);
  for (const bad of [SECRET.toUpperCase(), SECRET.slice(1), SECRET + '0', 'g'.repeat(32), ' ' + SECRET.slice(1), '', null, 7, {}]) {
    assert.equal(validWakeSecret(bad), false, String(bad));
  }
});

test('readWakeSettings: both valid → both; anything else → both null; a throwing store is "not set up"', () => {
  const map = new Map([[WAKE_URL_KEY, URL_OK], [WAKE_SECRET_KEY, SECRET]]);
  assert.deepEqual(readWakeSettings(map), { url: URL_OK, secret: SECRET });
  assert.deepEqual(readWakeSettings({ wakeUrl: URL_OK, wakeSecret: SECRET }), { url: URL_OK, secret: SECRET });
  const none = { url: null, secret: null };
  assert.deepEqual(readWakeSettings({ wakeUrl: URL_OK, wakeSecret: '' }), none, 'half a relay cannot send a wake');
  assert.deepEqual(readWakeSettings({ wakeUrl: 'http://x', wakeSecret: SECRET }), none);
  assert.deepEqual(readWakeSettings({ get() { throw new Error('bridge gone'); } }), none);
  assert.deepEqual(readWakeSettings({ get: async () => URL_OK }), none, 'an async store is not read here');
  for (const junk of [null, undefined, 'x', 3, []]) assert.deepEqual(readWakeSettings(junk), none);
});
