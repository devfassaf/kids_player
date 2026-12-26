// node:test — the words a parent reads for a location read and a screen-off refusal.
// remotelogic.ACK_CODES and locationlogic.LOCATE_REFUSAL_TEXT carry the same sentences, and the
// two modules import nothing from each other, so this file is what keeps them equal. A locate
// must never show the peek's or the camera's words, and a junk code reads as the generic error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACK_CODES, failureCode, refusalText, sentText } from '../www/js/remotelogic.js';
import { LOCATE_REFUSAL_TEXT, locateAckCode } from '../www/js/locationlogic.js';

test('every locate refusal has its own ACK code, with the same sentence, and survives failureCode', () => {
  for (const key of Object.keys(LOCATE_REFUSAL_TEXT)) {
    const code = locateAckCode(key);
    assert.equal(code, 'loc-' + key);
    assert.ok(Object.prototype.hasOwnProperty.call(ACK_CODES, code), code + ' must be an ACK code');
    assert.equal(ACK_CODES[code], LOCATE_REFUSAL_TEXT[key], code);
    assert.equal(failureCode(code), code, code + ' would be reported as a generic error otherwise');
  }
});

test('a locate never reads the words of the peek or of a camera refusal', () => {
  for (const key of Object.keys(LOCATE_REFUSAL_TEXT)) {
    assert.notEqual(ACK_CODES[locateAckCode(key)], ACK_CODES[key], key + ' shares its sentence with the peek');
  }
  assert.equal(ACK_CODES['loc-not-armed'].includes('הצצה'), false);
  assert.equal(ACK_CODES['loc-no-permission'].includes('מצלמה'), false);
});

test('a junk location code reads as the generic location error', () => {
  for (const junk of [undefined, null, 7, '', 'not-armed-x', 'constructor', '__proto__']) {
    assert.equal(locateAckCode(junk), 'loc-error', String(junk));
  }
  assert.equal(ACK_CODES['loc-error'], LOCATE_REFUSAL_TEXT.error);
});

test('the screen-off refusal has its own words, and names the device administrator as what is missing', () => {
  assert.equal(failureCode('noadmin'), 'noadmin');
  assert.match(ACK_CODES.noadmin, /מנהל המכשיר/);
  assert.equal(ACK_CODES.noadmin.includes('לא בוצע'), false, 'the refusal sentence already says "not done"');
});

test('loc-queued is said as is, never as "not done": the location was read, and its save goes on', () => {
  const t = refusalText('loc-queued');
  assert.equal(t, ACK_CODES['loc-queued']);
  assert.equal(t.includes('לא בוצע'), false, 'a read that happened must not read as a failure');
  assert.match(t, /המיקום נקרא/, 'says the reading was taken');
  assert.match(t, /השמירה בדרייב עדיין נמשכת/, 'says the upload goes on');
  const fb = sentText({ state: 'done', ack: { ok: false, code: 'loc-queued' } });
  assert.equal(fb.text, t);
  assert.notEqual(fb.kind, 'warn', 'the line under the button is not a warning');
  assert.match(refusalText('loc-error'), /^לא בוצע — /, 'a real failure still says "not done"');
});
