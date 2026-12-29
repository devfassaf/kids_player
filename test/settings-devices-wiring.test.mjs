// settings-devices-wiring.test.mjs — the wiring of v1.4.0's parent settings: the profile's add-ons switch ("תוספות לשיחות וידאו",
// #video-effects-toggle), the device block (#settings-devices, ui/settingsdevices.js, its DOM helpers in ui/dom.js) and the ONE
// place a call room's effects are given (applyCallEffects). app.js is DOM and cannot run in node, so these are source guards;
// the pure rules are node-tested in video-effects.test.mjs and devicesettingslogic.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const count = (s, needle) => s.split(needle).length - 1;
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const importsOf = (src) => [...src.matchAll(/^import[\s\S]*?from '([^']+)';/gm)].map((m) => m[1]).sort();

const APP = stripComments(read('www/js/app.js'));
const HTML = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');
const BLOCK = stripComments(read('www/js/ui/settingsdevices.js'));
const LOGIC = stripComments(read('www/js/devicesettingslogic.js'));
const DOM = stripComments(read('www/js/ui/dom.js'));
const PANEL = stripComments(read('www/js/ui/remotepanel.js'));

/** The brace-balanced body of the function whose header starts with `head`. */
function fnBody(src, head) {
  const i = src.indexOf(head);
  assert.ok(i >= 0, `${head} is missing — re-anchor this guard`);
  const open = src.indexOf('{', src.indexOf(')', i));
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(open, j + 1);
  }
  throw new Error(`${head}: unbalanced`);
}

/** The www/js modules whose imports name `file` (by its last path segment). keys.local.js is never read: it holds real keys. */
function importersOf(file) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(ROOT, dir))) {
      if (name === 'keys.local.js') continue;
      const rel = join(dir, name);
      if (statSync(join(ROOT, rel)).isDirectory()) walk(rel);
      else if (name.endsWith('.js') && importsOf(stripComments(read(rel))).some((spec) => spec.split('/').pop() === file)) out.push(rel);
    }
  };
  walk('www/js');
  return out.sort();
}

test('the markup: the add-ons switch sits right under the calls switch, is UNCHECKED until read, names its owner, and the device block has its place below it', () => {
  assert.match(HTML, /<input id="video-effects-toggle" type="checkbox" \/>/, 'the markup default is not UNCHECKED — the screen would show ON before the read');
  assert.match(HTML, /<b id="video-effects-owner" class="setting-owner"><\/b>/, 'the owner line is missing from the row');
  assert.match(HTML, /<span>תוספות לשיחות וידאו<b/, 'the row is not labelled as the approved sentence');
  assert.match(HTML, /התוספות פועלות רק כשגם "אפקטים בשיחות" במכשיר פעיל/, 'the hint does not say the device\'s own switch must be on too');
  assert.match(HTML, /<section id="settings-devices" class="settings-devices" aria-label="מכשירים ושיחות"><\/section>/, 'the device block has no place on the settings screen');
  const calls = HTML.indexOf('id="video-calls-toggle"');
  const fx = HTML.indexOf('id="video-effects-toggle"');
  const dev = HTML.indexOf('id="settings-devices"');
  assert.ok(calls > 0 && calls < fx && fx < dev, 'the add-ons switch is not right under the calls switch, and above the device block');
});

test('the room gets its effects in ONE place: applyCallEffects is the only caller of setEffects, and it gives the room BOTH switches', () => {
  // the NAME, not the call: an alias (const se = callRoom.setEffects) or a second call bypasses the profile's add-ons switch
  assert.equal((APP.match(/\bsetEffects\b/g) || []).length, 1, 'setEffects is named once in app.js, in applyCallEffects: a second name bypasses the profile\'s add-ons switch');
  assert.match(fnBody(APP, 'function applyCallEffects('), /const e = callEffectsNow\(\);\s*try \{ callRoom\.setEffects\(e\.on, e\.unread\); \} catch[\s\S]*?refreshSettingsDevices\(\);/,
    'the room is not given the answer of both switches, or the device block is not repainted after it');
  assert.match(fnBody(APP, 'function callEffectsNow('), /return effectsNow\(\{ device: \{ off: callFxOff, unread: callFxUnread \}, profile: \{ off: callProfileFxOff, unread: callProfileFxUnread \} \}\);/,
    'the one answer is not the device switch AND the profile\'s add-ons');
  for (const [head, what] of [
    ['async function applyRemoteFxWant(', 'a standing request'],
    ['async function remoteLocalRelease(', 'a release'],
    ['async function refreshCallEffects(', 'the profile\'s add-ons'],
    ['function callRoomNow(', 'a new room'],
  ]) {
    assert.match(fnBody(APP, head), /applyCallEffects\(\);/, `${what} does not give the room its effects through applyCallEffects`);
  }
  const boot = APP.slice(APP.indexOf('const fxBoot = (read) => {'), APP.indexOf('prefGet(CALL_FX_OFF_KEY).then'));
  assert.match(boot, /applyCallEffects\(\);/, 'the boot read does not give the room its effects');
});

test('the profile\'s add-ons are read the way the calls switch is: every deciding profile, strictly; an unreadable list or store is UNREAD, never a choice', () => {
  const pe = fnBody(APP, 'async function profileEffectsNow(');
  assert.match(pe, /videoDecidingIds\(activeProfileId, activeProfileId \? null : await getProfilesStrict\(\)\)/, 'the add-ons are not read for the profiles that decide the call');
  assert.match(pe, /if \(!ids\) return profileEffectsRead\(null\);/, 'an unreadable list is not unread');
  assert.match(pe, /id === null \? false : await profileEffectsState\(id\)/, 'a junk id does not count as OFF');
  assert.match(pe, /return profileEffectsRead\(states\);/);
  assert.match(fnBody(APP, 'async function profileEffectsState('), /getSettingStrict\(pid, VIDEO_EFFECTS_KEY, true\)\)\s*=== true; \} catch \{ return null; \}/,
    'an unreadable store is not unread (null)');
  const rf = fnBody(APP, 'async function refreshCallEffects(');
  assert.match(rf, /let read = \{ on: false, unread: true \};/, 'the add-ons do not start from OFF and unread until a read answers');
  assert.match(rf, /callProfileFxOff = read\.on !== true;\s*callProfileFxUnread = read\.unread === true;/);
  assert.match(APP, /let callProfileFxOff = true;\s*let callProfileFxUnread = true;/, 'the add-ons do not start OFF and unread');
  assert.match(fnBody(APP, 'async function refreshCallVideo('), /void refreshCallEffects\(\);\s*refreshCallHome\(\);/,
    'the add-ons are not re-read on the same triggers as the calls switch');
  assert.match(APP, /import \{[^}]*\bVIDEO_EFFECTS_KEY\b[^}]*\bprofileEffectsRead\b[^}]*\} from '\.\/calllogic\.js';/,
    'the add-ons\' key or read is not imported from calllogic.js');
  assert.match(APP, /import \{[^}]*\beffectsNow\b[^}]*\} from '\.\/callfx\.js';/, 'effectsNow is not imported from callfx.js');
});

test('the change of the add-ons switch is written synced, applied at once, and a write that did not land is reverted and said', () => {
  assert.match(APP, /\$\('video-effects-toggle'\)\.addEventListener\('change', async \(e\) => \{\s*const want = e\.target\.checked;\s*try \{ await putSetting\(activeProfileId, VIDEO_EFFECTS_KEY, want\); \}\s*catch \{ e\.target\.checked = !want; toast\('השינוי לא נשמר, נסו שוב', 'err'\); return; \}\s*maybeSchedulePush\(\);\s*await refreshCallVideo\(\);/,
    'the change is not written, synced and applied at once, or a write that did not land is not reverted');
  assert.match(APP, /const msg = \$\('settings-msg'\);/, 'the change does not say what it did on the settings screen');
});

test('the parent screen reads the add-ons switch strictly, on opening the settings and after every settings write, and repaints the device block with it', () => {
  assert.equal(count(APP, "$('video-effects-toggle').checked = (await getSettingStrict(activeProfileId, VIDEO_EFFECTS_KEY, true)) === true;"), 2,
    'the screen does not read the add-ons switch strictly in both places (opening the settings, and after a write)');
  assert.match(APP, /'video-effects-owner'/, 'the owner line is not in the list of owner labels');
  assert.match(APP, /onSettingsWritten\(\(\) => \{ refreshCallStun\(\); void refreshCallVideo\(\); void paintVideoCallsToggleNow\(\); void paintVideoEffectsToggleNow\(\); refreshSettingsDevices\(\); \}\);/,
    'a settings write (a pull among them) does not repaint the add-ons switch and the device block');
  const at = APP.indexOf("try { $('video-effects-toggle').checked");
  assert.ok(at > 0 && /refreshSettingsDevices\(\);/.test(APP.slice(at, at + 400)), 'opening the settings does not repaint the device block');
  assert.match(APP, /onChange: \(kind\) => \{[\s\S]{0,400}?refreshSettingsDevices\(\);\s*\}/, 'the device block does not follow the remote engine');
});

test('the device block is mounted once, in initRemote, behind its own try, with the engine and the doors it needs — and phase2 is in scope there', () => {
  assert.equal(count(APP, 'mountSettingsDevices('), 1, 'the device block is mounted in more than one place');
  const p2 = APP.indexOf('const phase2 = phase2PanelDeps();');
  const mount = APP.indexOf('settingsDevices = mountSettingsDevices(');
  assert.ok(p2 > 0 && mount > p2, 'the device block is mounted before phase2 exists');
  assert.doesNotMatch(APP.slice(p2, mount), /^\}/m, 'phase2 is declared in another function than the mount: the mount would throw and be swallowed');
  const block = APP.slice(mount, mount + 1200);
  assert.match(APP.slice(mount - 30, mount), /try \{\s*$/, 'the mount is not behind its own try');
  assert.match(block, /\} catch \{ settingsDevices = null; \}/, 'a failed mount is not contained');
  assert.match(block, /engine: \(\) => remoteNow\(\),/, 'the block has no engine');
  assert.match(block, /location: phase2\.location/, 'the block has no location door');
  assert.match(block, /fx: \{ on: \(\) => !callFxOff, unread: \(\) => callFxUnread === true, setOn: \(on\) => setSelfCallFx\(on\) \}/, 'the block has no effects door for this device');
  assert.match(block, /calls: \{ on: \(\) => callsOn === true, setOn: \(on\) => setCallsOn\(on\), grants: \(\) => callGrantsNow\(\) \}/, 'the block has no calls door for this device');
  assert.match(block, /stun: \{ on: \(\) => callStun === true, setOn: \(on\) => setCallStun\(on\) \}/, 'the block has no family door');
});

test('this device\'s own effects switch is the same write a parent\'s standing request makes', () => {
  assert.match(fnBody(APP, 'function setSelfCallFx('), /return applyRemoteFxWant\(\{ kind: 'set', off: on !== true, self: true \}\);/,
    'this device\'s effects switch does not go through applyRemoteFxWant, marked as the parent\'s own choice (v1.4.0)');
});

test('the block and its helpers paint no HTML and name no capture or position API; each imports only its own lane', () => {
  for (const [name, src] of [['ui/settingsdevices.js', BLOCK], ['ui/dom.js', DOM], ['devicesettingslogic.js', LOGIC]]) {
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|setHTML\(/, `${name} paints HTML`);
    assert.doesNotMatch(src, /getUserMedia|MediaRecorder|enumerateDevices|RTCPeerConnection|getDisplayMedia|geolocation|getCurrentPosition|watchPosition|mediaDevices/,
      `${name} names a capture or position API`);
  }
  assert.deepEqual(importsOf(BLOCK), ['../devicesettingslogic.js', '../remotelogic.js', './dom.js'], 'the block imports beyond its lane');
  assert.deepEqual(importsOf(LOGIC), ['./remotelogic.js'], 'the rules of the block import beyond the pure layer');
  assert.deepEqual(importsOf(DOM), [], 'dom.js imports something — the shared helpers must be a leaf');
});

test('only app.js mounts the device block: no other module imports it', () => {
  assert.deepEqual(importersOf('settingsdevices.js'), ['www/js/app.js'], 'a module other than app.js imports the device block');
});

test('the block sends ONE standing request of its own — this tablet\'s effects switch for another tablet (WANTS.fx) — and no command', () => {
  assert.equal(count(BLOCK, '.setWant('), 1, 'the block sends a standing request other than WANTS.fx');
  assert.match(BLOCK, /e\.setWant\(id, 'fx', \{ off: !wantOn \}\)/, 'the block does not send another tablet\'s effects request through WANTS.fx');
  assert.doesNotMatch(BLOCK, /\.send\(|COMMANDS/, 'the block sends a momentary command — a new verb belongs in a review');
});

test('the DOM helpers live in ONE module: the parent tab imports them from dom.js and defines none of its own', () => {
  assert.match(PANEL, /import \{ h, setText, setMsg, msgLine, showIf \} from '\.\/dom\.js';/);
  assert.doesNotMatch(PANEL, /^(?:export )?(?:function|const|let) (?:h|setText|setMsg|msgLine|showIf)\b/m, 'a second copy of the DOM helpers');
});
