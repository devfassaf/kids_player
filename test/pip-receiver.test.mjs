// v1.3.1 (review item 13): the PiP window's three buttons reach ONE receiver of this app, declared
// non-exported in both manifests. Below API 33 the old dynamic receiver was reachable from any app,
// and a broadcast with the same action could skip the child's track.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const JAVA = 'android/app/src/main/java/com/assaf/kidsplayer/KidsNativePlugin.java';
const MANIFESTS = ['android/app/src/main/AndroidManifest.xml', 'native-reference/AndroidManifest.xml'];

test('v1.3.1 (review item 13): the PiP buttons are EXPLICIT, aimed at this app\'s own receiver', () => {
  const plug = read(JAVA);
  assert.match(plug, /new Intent\(action\)\.setClass\(a, PipActionReceiver\.class\)/,
    'a PiP button is an implicit broadcast again: any app that sends the same action reaches it');
  assert.match(plug, /PendingIntent\.getBroadcast\(a, req, i,\s*android\.app\.PendingIntent\.FLAG_UPDATE_CURRENT \| android\.app\.PendingIntent\.FLAG_IMMUTABLE\)/,
    'the PiP PendingIntent lost its flags (it must stay immutable)');
});

test('v1.3.1 (review item 13): no context-registered receiver is left for the PiP actions', () => {
  const plug = read(JAVA);
  assert.doesNotMatch(plug, /addAction\(PIP_/,
    'the PiP actions are registered on a context again: below API 33 that is reachable from any app');
  assert.doesNotMatch(plug, /registerPipReceiver|unregisterPipReceiver|pipReceiver\b/,
    'the dynamic PiP receiver came back');
});

test('v1.3.1 (review item 13): the receiver maps each button to its command, and sends nothing else', () => {
  const plug = read(JAVA);
  const from = plug.indexOf('public static final class PipActionReceiver');
  assert.ok(from > 0, 'PipActionReceiver is not a public static nested class of KidsNativePlugin');
  const rest = plug.slice(from);
  const body = rest.slice(0, rest.indexOf('\n    }\n') + '\n    }\n'.length);
  assert.match(body, /PIP_PREV\.equals\(act\)\) emitPlaybackCommand\("prev"\);/);
  assert.match(body, /PIP_NEXT\.equals\(act\)\) emitPlaybackCommand\("next"\);/);
  assert.match(body, /PIP_TOGGLE\.equals\(act\)\) emitPlaybackCommand\("toggle"\);/);
  assert.equal((body.match(/emitPlaybackCommand\(/g) || []).length, 3,
    'the PiP receiver sends a command other than the three buttons');
});

test('v1.3.1 (review item 13): the receiver is declared non-exported, with no intent filter, in BOTH manifests', () => {
  for (const f of MANIFESTS) {
    const m = read(f).replace(/<!--[\s\S]*?-->/g, '');
    assert.match(m, /<receiver\s+android:name="\.KidsNativePlugin\$PipActionReceiver"\s+android:exported="false"\s*\/>/,
      `${f}: the PiP receiver is missing, exported, or has an intent filter`);
  }
});

test('v1.3.1 (review item 13): leaving the PiP window still records its exit time', () => {
  const plug = read(JAVA);
  assert.match(plug, /if \(!isIn\) pipExitAt = android\.os\.SystemClock\.uptimeMillis\(\);/,
    'the PiP exit no longer records pipExitAt');
});
