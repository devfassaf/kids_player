// The app-side wiring of the tablet's approval of the overt peek (docs/REMOTE_CONTROL.md §14.2): the one device key it is
// kept under, how app.js reads it at boot and writes it on every change, how the family key reaches the capture (as its
// tag, never the key), and the order inside peek.js that keeps a late read from undoing a taking away and judges every
// arming and start on the family key that is on this device NOW. Source guards for what node cannot run (app.js is DOM).
// The behaviour itself is pinned by test/peek.test.mjs, and the pure rules by test/peeklogic.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PEEK_ARMED_PREF } from '../www/js/peeklogic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const JS_DIR = join(ROOT, 'www/js');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const count = (src, re) => (src.match(re) || []).length;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  }).filter((p) => p.endsWith('.js') && !p.endsWith('keys.local.js'));
}
const MODULES = new Map(walk(JS_DIR).map((p) => [relative(ROOT, p).replace(/\\/g, '/'), stripComments(readFileSync(p, 'utf8'))]));
const APP = MODULES.get('www/js/app.js');
const PEEK = MODULES.get('www/js/peek.js');
const REMOTEHOST = MODULES.get('www/js/remotehost.js');
assert.ok(APP && PEEK && REMOTEHOST, 'lost app.js, peek.js or remotehost.js — re-anchor this guard');

/** The `{ … }` that opens at the first `{` after `start`, brace-balanced. */
function block(src, start) {
  const at = src.indexOf(start);
  assert.ok(at >= 0, 'not found: ' + start);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(open, i + 1); }
  }
  assert.fail('unbalanced braces after: ' + start);
}

test('the approval has one device key of its own: only app.js and its pure rules name it', () => {
  assert.equal(PEEK_ARMED_PREF, 'remote.peek.armed');
  for (const [name, src] of MODULES) {
    if (name === 'www/js/app.js' || name === 'www/js/peeklogic.js') continue;
    assert.doesNotMatch(src, /PEEK_ARMED_PREF|remote\.peek\.armed/,
      `${name} names the approval's key — the approval is this device's own and is never synced`);
  }
});

test('app.js reads the approval from this device\'s own preferences when the capture is built, and writes it as the tag of its family key', () => {
  const wiring = block(APP, 'const peekCapture = createPeekCapture(');
  assert.match(wiring, /loadArmed: \(\) => prefGet\(PEEK_ARMED_PREF\)\.then\(readPeekArmedTag\),/,
    'the approval is not read at boot from this device\'s preferences, through the tag reader');
  assert.match(wiring, /saveArmed: async \(tag\) => \{\s*try \{\s*await prefSet\(PEEK_ARMED_PREF, peekArmedValue\(tag\)\);\s*return readPeekArmedTag\(await prefGet\(PEEK_ARMED_PREF\)\) === tag;/,
    'the approval is written without a read-back: a store that refused the write would look kept');
  assert.match(wiring, /keyTag: \(\) => familyKeyTag\(\),/,
    'the capture is not given the tag of the family key on this device');
  assert.equal(count(APP, /prefSet\(PEEK_ARMED_PREF/g), 1, 'the approval is written from more than one place');
  assert.doesNotMatch(APP, /putSetting\([^)]*PEEK_ARMED_PREF/, 'the approval is written into the synced settings');
});

test('app.js imports the two readers it wires: the family key\'s tag from remotehost, and the approval\'s tag reader from peeklogic', () => {
  assert.match(APP, /import \{[^}]*\bfamilyKeyTag\b[^}]*\} from '\.\/remotehost\.js';/, 'familyKeyTag is not imported from remotehost.js');
  assert.match(APP, /import \{[^}]*\breadPeekArmedTag\b[^}]*\} from '\.\/peeklogic\.js';/, 'readPeekArmedTag is not imported from peeklogic.js');
  assert.doesNotMatch(APP, /\breadPeekArmed\b/, 'app.js still names the retired boolean reader');
});

test('makeEnv copies the approval\'s dependencies and the family key\'s tag: one left out would read as kept, or kept without a store', () => {
  const env = block(PEEK, 'function makeEnv(');
  assert.match(env, /loadArmed: deps\.loadArmed \|\| \(async \(\) => ''\),/, 'loadArmed is not copied, or a missing one would read as kept');
  assert.match(env, /saveArmed: deps\.saveArmed \|\| \(async \(\) => false\),/, 'saveArmed is not copied, or an approval would be kept without a store');
  assert.match(env, /keyTag: deps\.keyTag \|\| \(async \(\) => ''\),/, 'keyTag is not copied, or an approval would be judged against no key');
  assert.match(PEEK, /const armedKnown = \(async \(\) => \{/, 'the approval is not read when the capture is built');
});

test('peek.js: an arming, a taking away and a start all wait for the approval read, judge the family key on this device NOW, and a taking away is kept after the switch is off', () => {
  const armBody = block(PEEK, 'async function arm()');
  const disarmBody = block(PEEK, 'async function disarm()');
  const startBody = block(PEEK, 'async function startPeek(');
  const recheckBody = block(PEEK, 'async function recheck()');
  const at = (body, needle) => body.indexOf(needle);
  assert.ok(at(armBody, 'await armedKnown') >= 0 && at(armBody, 'await armedKnown') < at(armBody, "if (armedTag !== '')"),
    'arm judges the switch before the approval has been read');
  assert.ok(at(armBody, "code: 'nokey'") >= 0 && at(armBody, "code: 'nokey'") < at(armBody, 'requestPermission()'),
    'arm asks for the permission with no family key to keep it for');
  assert.ok(at(armBody, 'requestPermission()') < armBody.lastIndexOf("code: 'nokey'"),
    'arm does not check the family key again once the dialogs have answered');
  assert.ok(at(armBody, 'saveArmed(tag)') >= 0 && at(armBody, 'saveArmed(tag)') < at(armBody, 'armedTag = tag;'),
    'arm holds the switch before the approval is kept');
  assert.ok(at(disarmBody, 'await armedKnown') >= 0 && at(disarmBody, 'await armedKnown') < at(disarmBody, "armedTag = '';"),
    'disarm clears the switch before the approval has been read: a late read would re-arm a switch the parent took away');
  assert.ok(at(disarmBody, "finish(cap, 'disarmed')") >= 0 && at(disarmBody, "finish(cap, 'disarmed')") < at(disarmBody, "saveArmed('')"),
    'the running peek is not ended before the taking away is written');
  assert.ok(at(startBody, 'await armedKnown') >= 0 && at(startBody, 'await armedKnown') < at(startBody, 'await recheck()'),
    'a start checks the family key before the approval has been read');
  assert.ok(at(startBody, 'await recheck()') >= 0 && at(startBody, 'await recheck()') < at(startBody, 'judgePeek('),
    'a start is judged before the approval is checked against the family key on this device');
  assert.ok(at(recheckBody, 'keyTagNow()') >= 0 && at(recheckBody, 'keyTagNow()') < at(recheckBody, 'disarm()'),
    'a check takes the approval away before it has compared the family key');
});

test('app.js gives the approval the family key\'s changes: its hook is the one check, and remotehost tells it on every settings write, engine or no engine', () => {
  assert.equal(count(APP, /familyKeyMaybeChanged: \(\) => peekCapture\.recheck\(\),/g), 1,
    'the approval is not checked when the family key may have changed');
  assert.equal(count(REMOTEHOST, /\bonSettingsWritten\(/g), 1, 'remotehost listens to the settings writes more than once');
  const listener = block(REMOTEHOST, 'onSettingsWritten(');
  const told = listener.indexOf("callHook('familyKeyMaybeChanged')");
  assert.ok(told >= 0, 'the hook is not told when a settings write lands');
  assert.ok(told < listener.indexOf('if (engine)'), 'the hook is told only when an engine exists');
  assert.doesNotMatch(listener, /if \(!engine|if \(engine &&/, 'a settings write with no engine is ignored');
});

test('the family key reaches the approval only as its tag: peek.js never names the key or its store, and the pure half imports nothing', () => {
  // (\bgetSetting(Strict)?\( — the store's readers by their call; a MediaStreamTrack's getSettings() is not the store)
  assert.doesNotMatch(PEEK, /\bKEY_SETTING\b|remoteKey|from '\.\/remote|\bgetSetting(Strict)?\(/,
    'peek.js reads the family key itself: it must get the tag through deps.keyTag only');
  assert.match(MODULES.get('www/js/remotecrypto.js'), /export async function keyTag\(key\)/, 'remotecrypto.js does not export the key tag');
  assert.doesNotMatch(MODULES.get('www/js/peeklogic.js'), /^\s*import\s/m, 'peeklogic.js imports something: it must stay the pure half');
});
