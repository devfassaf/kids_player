// v1.3.1 (plan item 9): the notifications row says whether the grant is held NOW. The pure line is pinned here;
// the wiring (the switch-on press asks, the row reads the grant, the request button hides once it is granted) is
// pinned as source in remote-wiring.test.mjs, because the panel itself is DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyRowText, notifyResultText } from '../www/js/ui/remotepanel.js';

const OFF = { text: 'התראות כבויות: בלי הרשאה לא מוצגת התראת השירות ולא מגיעה התראת ההתעוררות. אפשר לתת אותה בהגדרות האפליקציה', kind: 'err' };
const ON = { text: 'התראות פעילות ✓', kind: 'ok' };

test('notifyRowText: a grant held NOW decides the line; the last press answers only while the grant is unknown', () => {
  assert.deepEqual(notifyRowText(true, null), ON);
  assert.deepEqual(notifyRowText(true, notifyResultText({ granted: false })), ON,
    'a grant given since the last press is news: the old refusal does not say otherwise');
  assert.deepEqual(notifyRowText(false, null), OFF);
  assert.deepEqual(notifyRowText(false, notifyResultText({ granted: true })), OFF,
    'the grant as it stands is the truth, not the last press');
  assert.equal(notifyRowText(null, null), null, 'not read and no press yet: no line');
  const note = notifyResultText({ granted: false });
  assert.deepEqual(notifyRowText(null, note), note, 'not read: the last press answers');
});

test('notifyRowText is total: anything but a literal true or false is "not read"', () => {
  for (const junk of [undefined, 'true', 'false', 1, 0, {}]) {
    assert.equal(notifyRowText(junk, null), null, `junk ${String(junk)}`);
  }
});
