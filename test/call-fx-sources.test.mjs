// call-fx-sources.test.mjs — v1.4.0: the device's call-effects switch has two SOURCES. A phone's standing request is stored as '1';
// the parent's own switch in the settings' device block is stored as '2'. Both are OFF. Release-all releases a phone's OFF (and an OFF
// nobody chose), never the parent's own choice at this device. The rules are pure (callfx.js) and tested here by node; the wiring (the
// one writer, the boot read, the release list, the refusal) lives in app.js, which runs in the browser, so it is pinned by source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CALL_FX_OFF_VALUE, CALL_FX_SELF_OFF_VALUE, effectsNow, effectsOffOf, fxOffAtBoot, fxSelfAtBoot, fxRefusalCode, heldFxFrom
} from '../www/js/callfx.js';
import { ACK_CODES, refusalText } from '../www/js/remotelogic.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const APP = stripComments(read('www/js/app.js'));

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

test("the stored value: '1' is a phone's OFF, '2' is the parent's own OFF at this device; both read as OFF, nothing else does", () => {
  assert.equal(CALL_FX_OFF_VALUE, '1', 'the phone\'s value is unchanged: an older build reads it the same way');
  assert.equal(CALL_FX_SELF_OFF_VALUE, '2');
  assert.notEqual(CALL_FX_SELF_OFF_VALUE, CALL_FX_OFF_VALUE, 'the two sources are stored apart');
  assert.equal(effectsOffOf('2'), true, 'the parent\'s own OFF is an OFF');
  assert.equal(effectsOffOf('1'), true);
  for (const v of [null, undefined, '0', '', 'off', 2, '02']) {
    assert.equal(effectsOffOf(v), false, 'a stored ' + JSON.stringify(v) + ' is not an OFF');
  }
});

test("the boot read says whether the OFF is the parent's own choice: only an answer that holds '2' is one, an unread switch never is", () => {
  assert.equal(fxSelfAtBoot({ ok: true, raw: '2' }), true);
  for (const r of [{ ok: true, raw: '1' }, { ok: true, raw: '0' }, { ok: true, raw: null }, { ok: false }, { ok: false, raw: '2' }, undefined, null]) {
    assert.equal(fxSelfAtBoot(r), false, 'not a self choice: ' + String(r && r.raw));
  }
  assert.equal(fxOffAtBoot({ ok: true, raw: '2' }), true, 'the switch is still OFF for the room');
});

test("what release-all lists for the switch: a phone's OFF and an OFF nobody chose; never the parent's own OFF here, never an ON", () => {
  assert.equal(heldFxFrom({ off: true, unread: false, self: false }), 'fx', "a phone's OFF is released from afar, and the phone is told");
  assert.equal(heldFxFrom({ off: true, unread: true, self: false }), 'fx-unread', 'an OFF nobody chose is listed under its own word');
  assert.equal(heldFxFrom({ off: true, unread: false, self: true }), null, "the parent's own OFF at this device is no restriction from afar");
  assert.equal(heldFxFrom({ off: true, unread: true, self: true }), null, 'self beats unread: release-all never releases the own choice');
  assert.equal(heldFxFrom({ off: false, unread: false, self: false }), null);
  assert.equal(heldFxFrom({ off: false, unread: true, self: false }), null);
  for (const s of [undefined, null, {}, { off: 'yes', unread: false }, 'off']) {
    assert.equal(heldFxFrom(s), null, 'only an explicit off: true is held, and nothing else: ' + String(s));
  }
});

test('the look refused while the effects are OFF names the switch that is OFF: the device first, then the profile; a chosen OFF before one nobody chose', () => {
  const sw = (off, unread) => ({ off, unread });
  assert.equal(fxRefusalCode(sw(true, false), sw(false, false)), 'fx-off', "the device's own switch, chosen by a parent");
  assert.equal(fxRefusalCode(sw(false, false), sw(true, false)), 'fx-profile',
    "the profile's switch, chosen by a parent: the device is ON, so the sentence must not name the device");
  assert.equal(fxRefusalCode(sw(true, true), sw(false, false)), 'fx-unread', "the device's switch that nobody chose");
  assert.equal(fxRefusalCode(sw(false, false), sw(true, true)), 'fx-profile-unread', "the profile's switch that nobody chose");
  assert.equal(fxRefusalCode(sw(true, true), sw(true, false)), 'fx-profile', 'a chosen OFF beats one nobody chose, as effectsNow decides it');
  assert.equal(fxRefusalCode(sw(true, false), sw(true, true)), 'fx-off', 'both chosen: the device names it');
  assert.equal(fxRefusalCode(sw(true, true), sw(true, true)), 'fx-unread', 'both unread: the device names it');
  assert.equal(fxRefusalCode(undefined, undefined), 'fx-unread', 'TOTAL: nothing said is an OFF nobody chose, the fail-closed default');
});

test('every refusal the two switches can give has a sentence in the catalogue, and the unread word of effectsNow agrees with the code', () => {
  const states = [{ off: true, unread: true }, { off: true, unread: false }, { off: false, unread: true }, { off: false, unread: false }];
  let checked = 0;
  for (const d of states) {
    for (const p of states) {
      const now = effectsNow({ device: d, profile: p });
      if (now.on) continue;
      checked++;
      const code = fxRefusalCode(d, p);
      assert.ok(Object.hasOwn(ACK_CODES, code), 'a catalogue sentence for ' + code);
      assert.equal(now.unread, code.endsWith('-unread'), `unread agrees for device ${JSON.stringify(d)} and profile ${JSON.stringify(p)}`);
    }
  }
  assert.equal(checked, 12, 'the twelve OFF combinations of the two switches (the sixteen pairs less the four where both are ON) were all looked at');
});

test("the catalogue sentences of the profile's switch: the device is not named when the profile is the OFF, and nobody's choice is claimed for an OFF nobody made", () => {
  assert.equal(ACK_CODES['fx-profile'], 'האפקטים כבויים לפרופיל הזה לפי בחירת ההורה');
  assert.equal(ACK_CODES['fx-profile-unread'], 'האפקטים כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה של הפרופיל');
  assert.equal(refusalText('fx-profile'), 'לא בוצע — ' + ACK_CODES['fx-profile']);
  assert.equal(refusalText('fx-profile-unread'), 'לא בוצע — ' + ACK_CODES['fx-profile-unread']);
  assert.doesNotMatch(ACK_CODES['fx-profile'], /במכשיר/, 'the device is not named for a profile OFF');
  assert.doesNotMatch(ACK_CODES['fx-profile-unread'], /בחירת ההורה/, 'no parent chose an OFF that nobody chose');
});

test("the writer stores a phone's request as '1' and the parent's own switch as '2', in order: stored first, then the switch, then the room", () => {
  const apply = fnBody(APP, 'async function applyRemoteFxWant(');
  assert.match(apply, /const atDevice = plan\.off === true && plan\.self === true;/, 'the source is read from the plan, and only an explicit OFF can be a self choice');
  assert.match(apply, /const stored = plan\.off \? \(atDevice \? CALL_FX_SELF_OFF_VALUE : CALL_FX_OFF_VALUE\) : '0';/,
    "the value is chosen by the source, and an ON is stored as '0' whatever the source");
  assert.match(apply, /try \{ await prefSet\(CALL_FX_OFF_KEY, stored\); \} catch \{ return \{ ok: false, code: 'error' \}; \}/);
  assert.match(APP, /let callFxSelf = false;/, 'the flag that says the OFF is the parent\'s own choice exists');
  const order = ['prefSet(CALL_FX_OFF_KEY, stored)', 'callFxOff = plan.off;', 'callFxSelf = atDevice;', 'callFxUnread = false;',
    'applyCallEffects();', 'remoteStatusChanged();', 'return { ok: true };'];
  let at = -1;
  for (const s of order) {
    const i = apply.indexOf(s);
    assert.ok(i > at, 'present, and in order: ' + s);
    at = i;
  }
});

test("the parent's own switch is written from the device block with self: true; the boot read sets its flag, and a request that came first still wins", () => {
  assert.match(fnBody(APP, 'function setSelfCallFx('), /return applyRemoteFxWant\(\{ kind: 'set', off: on !== true, self: true \}\);/,
    'the device block\'s switch is marked as the parent\'s own choice');
  const boot = APP.slice(APP.indexOf('const fxBoot = (read) => {'), APP.indexOf('prefGet(CALL_FX_OFF_KEY).then'));
  assert.match(boot, /callFxSelf = fxSelfAtBoot\(read\);/, 'the boot read says whether the OFF is the parent\'s own choice');
  assert.match(boot, /if \(callFxSet\) return;/, 'a request or a release written before the read answered still wins');
});

test('the release list names only what a phone or nobody set (heldFxFrom), and the refusal names the switch that is OFF', () => {
  assert.match(fnBody(APP, 'async function remoteLocalRestrictions('),
    /const fx = heldFxFrom\(\{ off: callFxOff, unread: callFxUnread, self: callFxSelf \}\);\s*if \(fx\) out\.push\(fx\);/);
  assert.match(fnBody(APP, 'async function remoteLookCommand('),
    /fxRefusalCode\(\{ off: callFxOff, unread: callFxUnread \}, \{ off: callProfileFxOff, unread: callProfileFxUnread \}\)/,
    'the look is refused under the code of the switch that is OFF, both switches read');
});
