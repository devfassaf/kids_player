// settings-devices-paint.test.mjs — v1.4.0: the device block's paint order and its engine guard (F3, and a nit of the review).
// ui/settingsdevices.js is DOM and cannot run in node, so these are source guards on the lines that decide what the parent sees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const BLOCK = stripComments(read('www/js/ui/settingsdevices.js'));

/** The brace-balanced body of the function whose header starts with `head`. */
function fnBody(src, head) {
  const i = src.indexOf(head);
  assert.ok(i >= 0, `${head} is missing — re-anchor this guard`);
  const open = src.indexOf('{', src.indexOf(')', i));
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(open, j + 1); }
  }
  assert.fail(`${head} is not closed`);
}

test("the tablet's report unlocks the FX box BEFORE the box is read: syncChecked never moves a disabled box, so the lock comes first", () => {
  const other = fnBody(BLOCK, 'function paintOther(');
  const lockAt = other.indexOf('sel.tabFx.input.disabled = view.disabled;');
  const readAt = other.indexOf('syncChecked(sel.tabFx.input, view.checked);');
  assert.ok(lockAt > 0 && readAt > 0, 'both lines are in paintOther');
  assert.ok(lockAt < readAt, 'the lock is set before the tablet\'s state is read into the box');
  assert.match(BLOCK, /function syncChecked\(input, on\) \{\s*if \(input\.disabled \|\| document\.activeElement === input\) return;/,
    'the rule this order depends on: a disabled box is not moved');
});

test("the tab's change handler reads the engine through safe(): a throw there must not leave the box locked", () => {
  const start = BLOCK.indexOf("sel.tabFx.input.addEventListener('change'");
  const end = BLOCK.indexOf("sel.stun.input.addEventListener('change'");
  assert.ok(start > 0 && end > start, 'the handler is found between its neighbours');
  const handler = BLOCK.slice(start, end);
  assert.match(handler, /const e = typeof d\.engine === 'function' \? safe\(\(\) => d\.engine\(\), null\) : null;/);
  assert.doesNotMatch(handler, /d\.engine\(\) : null/, 'a bare engine call would throw outside any guard');
  assert.match(handler, /input\.disabled = true;/, 'the box is locked for the send');
});
