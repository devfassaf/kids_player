// call-effects-wiring.test.mjs — the device's CALL-EFFECTS switch (v1.3.2, docs/REMOTE_CONTROL.md §14.4b) at the
// seams node cannot run: the tablet's handlers (app.js), the call room (callroom.js), the call panel's tray
// (ui/callpanel.js), the phone's card (ui/remotepanel.js), the catalog and the rules. Source guards, as the rest of
// the wiring suite: each one reads the comment-stripped source, takes the exact body of the function it cares about,
// and pins the statement and its ORDER. The behaviour itself is run in call-effects.test.mjs (pure rules and one room)
// and remote.test.mjs (two real engines).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8');

/** The source with its comments removed: a guard reads code, never a comment that says the same words. */
const code = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

/** The text of one function: from its header to the brace that closes it (comments already gone). */
function fnBody(src, header) {
  const at = src.indexOf(header);
  if (at < 0) return '';
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(at, i + 1);
    }
  }
  return '';
}

const APP = code(read('www/js/app.js'));
const ROOMSRC = code(read('www/js/callroom.js'));
const PANEL = code(read('www/js/ui/callpanel.js'));
const REMOTE_PANEL = code(read('www/js/ui/remotepanel.js'));
const RLOGIC = code(read('www/js/remotelogic.js'));

test('the tablet keeps the switch on THIS device, reads it at boot, and reports it in its status', () => {
  assert.match(APP, /const CALL_FX_OFF_KEY = 'remote\.call\.fx\.off';/, 'the one pref key the spec names');
  assert.match(APP, /let callFxOff = true;/, 'the in-memory mirror of the switch: OFF until the boot read answers (A2, v1.3.2 review B1)');
  assert.match(APP, /let callFxUnread = true;/, 'the mirror of WHY it is off: a read that failed, never a parent');
  assert.match(APP, /let callFxSet = false;/, 'a request or a release written here outranks a boot read that answers later (B3)');
  assert.match(APP, /import \{ lookOf, readLookValue, fxOffAtBoot, fxUnreadAtBoot, fxSelfAtBoot, fxRefusalCode, heldFxFrom, CALL_FX_OFF_VALUE, CALL_FX_SELF_OFF_VALUE, effectsNow \} from '\.\/callfx\.js';/);
  assert.match(APP, /prefGet\(CALL_FX_OFF_KEY\)\.then\(\(raw\) => fxBoot\(\{ ok: true, raw \}\), \(\) => fxBoot\(\{ ok: false \}\)\);/,
    'read at boot, and a read that FAILED is OFF (A2: what could not be read is never taken for empty)');
  // v1.4.0: the room's effects are ALWAYS given through applyCallEffects (the device's switch AND the profile's add-ons), never a bare setEffects
  assert.match(APP, /const fxBoot = \(read\) => \{\s*if \(callFxSet\) return;[\s\S]*?callFxOff = fxOffAtBoot\(read\); callFxUnread = fxUnreadAtBoot\(read\); callFxSelf = fxSelfAtBoot\(read\);\s*applyCallEffects\(\);\s*try \{ remoteStatusChanged\(\); \} catch/,
    'the boot applies what the read says unless a request or a release came first; a room that is already built takes it at once; the phone is told (B2, B3)');
  // a room built later takes the switch when it is built (callRoomNow), next to the look kept on this device
  const now = fnBody(APP, 'function callRoomNow(');
  assert.match(now, /applyCallEffects\(\);/, 'every new room starts with the device\'s state and the profile\'s add-ons, and says why it is off');
  assert.ok(now.indexOf('callRoom.setLook(callLookBoot)') < now.indexOf('applyCallEffects()'),
    'the state comes after the look, so the room is never left with the child\'s look on an off device');
  // the status the phone reads
  assert.match(APP, /out\.fx = callFxOff \? 'off' : 'on';/, 'the reported state is what the device really has');
});

test('a standing request for the switch is dispatched to a handler that checks its shape before it touches anything', () => {
  assert.match(APP, /if \(name === 'fx'\) return applyRemoteFxWant\(plan\);/);
  const apply = fnBody(APP, 'async function applyRemoteFxWant(');
  assert.ok(apply, 'applyRemoteFxWant exists');
  assert.match(apply, /if \(!plan \|\| plan\.kind !== 'set' \|\| typeof plan\.off !== 'boolean'\) return \{ ok: false, code: 'bad' \};/,
    'only a set with a true or a false is applied; anything else is refused');
  assert.match(apply, /try \{ await prefSet\(CALL_FX_OFF_KEY, stored\); \} catch \{ return \{ ok: false, code: 'error' \}; \}/,
    'a failed store is an error, never a silent "applied"');
  // stored FIRST, then the switch moves, then the room, then the status — and only then "applied"
  const order = ['prefSet(CALL_FX_OFF_KEY', 'callFxOff = plan.off;', 'callFxUnread = false;', 'applyCallEffects();', 'remoteStatusChanged();', 'return { ok: true };'];
  let at = -1;
  for (const s of order) {
    const i = apply.indexOf(s);
    assert.ok(i > at, `${s} comes in its place in applyRemoteFxWant`);
    at = i;
  }
});

test('B3, B4, B6: a boot read that answers after a request or a release does not undo it; a release that did not store is not a release and the panel says so; a request held for the screen is said so (v1.3.2 review)', () => {
  const apply = fnBody(APP, 'async function applyRemoteFxWant(');
  assert.match(apply, /callFxSet = true;/, 'a request written here is marked, so the boot read that answers later does not undo it (B3)');
  const rel = fnBody(APP, 'async function remoteLocalRelease(');
  const block = rel.slice(rel.indexOf("if (held.includes('fx') || callFxUnread) {"));
  assert.match(block, /catch \{ remoteStatusChanged\(\); return \{ ok: false, code: 'fx' \}; \}/,
    'a release that did not store keeps the OFF on the device, reports the status and says so (B4)');
  assert.ok(block.indexOf("return { ok: false, code: 'fx' }") < block.indexOf('callFxSet = true;'),
    'the failed store returns before anything is undone');
  assert.match(rel, /remoteStatusChanged\(\);\s*return \{ ok: true \};\s*\}/, 'a release that stored answers ok');
  assert.match(REMOTE_PANEL, /if \(done && done\.ok === false\) toast\('לא כל ההגבלות שוחררו: כיבוי האפקטים בשיחות לא נשמר, נסו שוב', 'warn'\);/,
    'the parent is told when the release did not store the switch, and is not told "released" (B4)');
  const remoteSrc = code(read('www/js/remote.js'));
  assert.match(remoteSrc, /screenWait: !!stat && screenPlan\(\{ type: name, screenOn: stat\.screen \}\) === 'wait'/,
    'a request the tablet holds for its screen is marked, so the phone says so instead of "send again" (B6)');
  assert.match(RLOGIC, /if \(info\.screenWait === true\) return line\('נשלח — המכשיר ימתין להדלקת המסך', 'warn'\);/,
    'the phone says what the tablet waits for (B6)');
});

test('B7a: a parent\'s card returns before the controlled part is built, and the return itself is pinned (not only the order)', () => {
  const bc = fnBody(REMOTE_PANEL, 'function buildControls(');
  assert.match(bc, /if \(!controlled\) \{ c\.controls\.replaceChildren\(h\('div', \{ class: 'row-btns' \}, \[forgetBtn\(c\)\]\)\); return; \}/,
    'the early return of a parent\'s card is not in place: removing it would build a controlled part for a card that has none (B7a)');
});

test('the look sent while the switch is OFF is refused under its own code, before any look is applied', () => {
  const look = fnBody(APP, 'async function remoteLookCommand(');
  // v1.4.0: the look is refused while EITHER the device's switch OR the profile's add-ons are OFF — one answer, callEffectsNow
  assert.match(look, /const fxNow = callEffectsNow\(\);\s*if \(!fxNow\.on\) return \{ ok: false, code: fxRefusalCode\(\{ off: callFxOff, unread: callFxUnread \}, \{ off: callProfileFxOff, unread: callProfileFxUnread \}\) \};/);
  assert.ok(look.indexOf('code: fxRefusalCode(') < look.indexOf('callLookPick('), 'refused before a look is picked and applied');
  assert.match(RLOGIC, /'fx-off': 'האפקטים כבויים במכשיר הזה לפי בחירת ההורה'/, 'a parent is told why, in one sentence');
  assert.match(RLOGIC, /'fx-unread': 'האפקטים כבויים במכשיר הזה כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו'/, 'an OFF nobody chose is told so, in its own sentence');
});

test('release-all on the tablet releases the switch too, behind the parent code, and writes the request as released', () => {
  // the release list the parent code walks: a switch a phone set OFF is a restriction held here, so it is named; an OFF nobody chose (unread) is not
  assert.match(APP, /const fx = heldFxFrom\(\{ off: callFxOff, unread: callFxUnread, self: callFxSelf \}\);\s*if \(fx\) out\.push\(fx\);/, 'the tablet\'s own list names an OFF a phone set as fx, and an OFF nobody chose as fx-unread (B5)');
  const rel = fnBody(APP, 'async function remoteLocalRelease(');
  assert.ok(rel, 'remoteLocalRelease exists');
  const at0 = "if (held.includes('fx') || callFxUnread) {";
  assert.ok(rel.indexOf(at0) > 0, 'the switch goes back on when a phone held it, and when nobody chose it (unread)');
  const block = rel.slice(rel.indexOf(at0));
  const steps = ["prefSet(CALL_FX_OFF_KEY, '0')", 'callFxSet = true;', 'callFxOff = false;', 'callFxUnread = false;', 'applyCallEffects();', "remoteWantEnded('fx', 'released');"];
  let at = -1;
  for (const s of steps) {
    const i = block.indexOf(s);
    assert.ok(i > at, `${s} is part of the release, in order`);
    at = i;
  }
  assert.match(block, /const fromPhone = held\.includes\('fx'\);/, 'whether a phone set it is read from the list, before anything is undone');
  assert.match(block, /if \(fromPhone\) remoteWantEnded\('fx', 'released'\);/, 'only a phone\'s OFF is told to the phone as released; an unread one was asked by nobody');
  // the release starts by reading what is held, before anything is undone (a CLAUDE.md invariant; remote-wiring pins the same line)
  assert.match(rel, /^async function remoteLocalRelease\(\) \{\s*const held = await remoteLocalRestrictions\(\);/, 'the release begins by reading what is held');
  assert.ok(rel.indexOf('const held = await remoteLocalRestrictions();') < rel.indexOf(at0));
});

test('the room: the picture gets the EFFECTIVE look; a reaction and the quality bubble follow the switch', () => {
  assert.match(ROOMSRC, /import \{ lookOf, CALL_LOOK_DEFAULT, effectiveLook \} from '\.\/callfx\.js';/);
  assert.match(ROOMSRC, /let effects = true;/, 'a new room starts allowed, as a device without a stored value does');
  const push = fnBody(ROOMSRC, 'function pushLook(');
  assert.match(push, /deps\.media\.setLook\(effectiveLook\(look, effects\)\)/, 'every push to the lens is the effective look');
  assert.match(ROOMSRC, /setFilterCss: \(\) => \{ pushLook\(\); return true; \}/,
    'the filter answer to a new peer link is the effective look too (call-review-fixes pins the promise)');
  const setLookBody = fnBody(ROOMSRC, 'function setLook(');
  assert.match(setLookBody, /pushLook\(\);/, 'setLook pushes through the same gate');
  assert.doesNotMatch(setLookBody, /deps\.media\.setLook\(look\)/, 'and never the raw look');
  const setE = fnBody(ROOMSRC, 'function setEffects(');
  assert.match(setE, /effects = on !== false;/, 'only an explicit false turns the effects off');
  assert.match(setE, /effectsUnread = !effects && unread === true;/, 'the unread flag is true only with an OFF, and only when the caller says so');
  assert.match(setE, /pushLook\(\);/);
  assert.match(setE, /bubble = qualityBubble\(\);/, 'the bubble follows the switch as well');
  const react = fnBody(ROOMSRC, 'function sendReaction(');
  assert.match(react, /if \(!e \|\| !effects\) return false;/, 'no reaction is sent from this device while the switch is off');
  assert.ok(react.indexOf('!effects') < react.indexOf('rec.ctrl.sendData'), 'the gate comes before any send');
  assert.match(ROOMSRC, /const qualityBubble = \(\) => safe\(\(\) => \{\s*if \(!effects\) return '';/, 'no quality bubble while the switch is off');
  assert.match(ROOMSRC, /setLook, setFilter, setEffects, sendChat, sendReaction,/, 'the switch is part of the room\'s frozen surface');
  assert.match(ROOMSRC, /setFilter: \(\) => false,\s*setEffects: \(\) => false,/, 'a refused room answers the switch with nothing');
  assert.match(ROOMSRC, /look: \{ \.\.\.CALL_LOOK_DEFAULT \}, effects: true,/, 'the refused room says the default state');
  // each snapshot is pinned on its own: the call's snapshot and the idle one are two objects, and a flag missing from one of them is a line missing in that state
  assert.match(ROOMSRC, /effects,\s*effectsUnread,\s*banner: \[leadSnap/, 'the call\'s own snapshot carries the state and why it is off');
  assert.match(ROOMSRC, /effects, effectsUnread, canAdd: false,/, 'the idle snapshot carries it too');
});

test('the call panel HIDES the effects controls while the switch is off (not greyed), closes the look sheet, and keeps the mute and the add', () => {
  const pe = fnBody(PANEL, 'function paintEffects(');
  assert.ok(pe, 'paintEffects exists');
  assert.match(pe, /const line = effectsOffLine\(s\.effects, s\.effectsUnread\);/, 'one rule decides, from the state and why it is off: only an explicit false is OFF (calllogic.effectsOffLine)');
  assert.match(pe, /const off = line !== '';/, 'the controls follow the same answer as the line');
  assert.match(pe, /for \(const e of \[chips, reactions, lookBtn, noFilterBtn\]\) \{ if \(off\) hide\(e\); else show\(e\); \}/,
    'the four effects controls, and only them');
  assert.match(pe, /if \(off\) hideLook\(\);/, 'an open look sheet closes with them');
  assert.doesNotMatch(pe, /disabled/, 'hidden, not disabled: a control that cannot do anything is not shown');
  assert.doesNotMatch(pe, /muteBtn|addBtn|askBtn/, 'the mute, the ask and the add are not effects');
  assert.match(PANEL, /paintTray\(s\);\s*paintEffects\(s\);/, 'the controls follow every snapshot');
});

test('the call panel says WHY in one line while the switch is off: one rule decides, the line starts hidden, and it sits where the effects controls are', () => {
  assert.match(PANEL, /import \{[^}]*\beffectsOffLine\b[^}]*\} from '\.\.\/calllogic\.js';/, 'the rule comes from calllogic.js, the panel\'s one import');
  assert.match(PANEL, /const fxNote = \$\('call-fx-note'\);/, 'the line is found by its id');
  const pe = fnBody(PANEL, 'function paintEffects(');
  assert.match(pe, /if \(fxNote\) \{ fxNote\.textContent = line; if \(off\) show\(fxNote\); else hide\(fxNote\); \}/,
    'the line gets its words and is shown only while OFF; while ON it is hidden and emptied');
  const html = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');
  assert.equal(html.split('id="call-fx-note"').length - 1, 1, 'the line stands once in the markup');
  assert.match(html, /<p id="call-fx-note" class="call-fx-note hidden"><\/p>/, 'it starts hidden and empty');
  const controls = html.indexOf('<div class="call-controls">');
  const note = html.indexOf('id="call-fx-note"');
  const chips = html.indexOf('id="call-filters"');
  assert.ok(controls > 0 && note > controls && note < chips, 'it sits in the controls, before the chips whose place it takes');
  const tray = html.slice(html.indexOf('id="call-tray"'), html.indexOf('</div>', html.indexOf('id="call-tray"')));
  assert.ok(tray.length > 0 && !tray.includes('call-fx-note'), 'not in the tray, which hides itself after a few seconds');
  assert.match(read('www/css/styles.css'), /\.call-fx-note \{/, 'its style rule exists');
});

test('the phone card: the switch shows the TABLET\'s reported state, never the request; a request disables it; the hold does not drive it', () => {
  assert.match(REMOTE_PANEL, /locateSupported, screenSupported, fxSwitchView, wantPending\s*\} from '\.\.\/remotelogic\.js';/,
    'the view rule and the pending rule come from the rules module');
  assert.match(REMOTE_PANEL, /w\.fxRow = checkRow\('אפקטים בשיחות'\);/, 'the label the spec names');
  const ls = fnBody(REMOTE_PANEL, 'function lookSection(');
  assert.match(ls, /w\.fxRow\.wrap,/, 'the switch is in the look section');
  const change = ls.slice(ls.indexOf("w.fxRow.input.addEventListener('change'"));
  assert.ok(change.length > 20, 'the change handler exists');
  // the box goes back to the tablet's state BEFORE the request leaves: it never shows the request
  const revert = change.indexOf('w.fxRow.input.checked = !wantOn;');
  const send = change.indexOf("sendWant(c, 'fx', { off: !wantOn })");
  assert.ok(revert > 0 && send > revert, 'the box is turned back, then the request is sent');
  assert.match(change, /w\.fxRow\.input\.disabled = true;/, 'one request at a time');
  // the switch's box is written in exactly two places: the press (back to the tablet's state at once) and paintCallEffects
  // (the tablet's report). Nothing else can move it, so a request or a hold never shows as the switch's state.
  assert.deepEqual(REMOTE_PANEL.match(/fxRow\.input\.checked\s*=[^;]*;/g), ['fxRow.input.checked = !wantOn;', 'fxRow.input.checked = view.checked;'],
    'the switch box is written only by the press (back to the tablet\'s state) and by the tablet\'s report');
  const pc = fnBody(REMOTE_PANEL, 'function paintCallEffects(');
  assert.ok(pc, 'paintCallEffects exists');
  assert.match(pc, /fxSwitchView\(\{/, 'the card asks the rules module what to show');
  assert.match(pc, /pending: wantPending\(e\.wantInfo\(c\.id, 'fx'\)\)/, 'a request on its way is pending, from the engine\'s own record');
  assert.match(pc, /w\.fxRow\.input\.checked = view\.checked;/);
  assert.match(pc, /w\.fxRow\.input\.disabled = view\.disabled;/);
  assert.match(pc, /setMsg\(w\.fxFb, wantLine\(c, e, 'fx'\)\);/, 'the request\'s own line (sent, waiting, not confirmed) is the standing-request line');
  // the look section (so the switch) is built only in buildControls' controlled branch, after its early return for a parent's card.
  // Every anchor is checked for presence first: an order test with a missing anchor (indexOf -1) would pass by accident.
  const bc = fnBody(REMOTE_PANEL, 'function buildControls(');
  const early = bc.indexOf('if (!controlled)');
  assert.ok(early > 0 && bc.indexOf('lookSection(c)') > early, 'the look section, and so the switch, is built only for a controlled device');
  const ud = fnBody(REMOTE_PANEL, 'function updateCard(');
  const site = ud.indexOf('paintSiteLock(c, d);');
  const fx = ud.indexOf('paintCallEffects(c, d, e);');
  assert.ok(site > 0 && fx > site, 'updateCard paints the switch after the site lock (both anchors found, in that order)');
});

test('the catalog: fx is a standing request with a strict shape; the status carries it; the rules and the emulator admit it; it waits for the screen', () => {
  assert.match(RLOGIC, /fx: \{\s*label: 'אפקטים בשיחות',\s*read: \(x\) => \(isObj\(x\) && Object\.keys\(x\)\.length === 1 && typeof x\.off === 'boolean'/,
    'exactly one key, a boolean');
  assert.match(RLOGIC, /export const FX_FROM = '1\.3\.2';/, 'the version gate the phone uses');
  assert.match(RLOGIC, /fx: o\.fx === 'on' \|\| o\.fx === 'off' \? o\.fx : null,/, 'the status reads only on or off');
  assert.match(RLOGIC, /export const SILENT_VERBS = Object\.freeze\(\['volume', 'screen', 'volmax', 'dim'\]\);/,
    'the switch is NOT silent: it waits for the screen, like a lock (a decision, REMOTE_CONTROL.md §8.2)');
  const rules = read('firebase/database.rules.json');
  assert.match(rules, /\$name === 'fx'\)/, 'the deployed rules admit the want node');
  const fake = read('tools/fake-rtdb.mjs');
  assert.match(fake, /oneOf: Object\.freeze\(\['lock', 'contain', 'volmax', 'dim', 'fx'\]\)/, 'the emulator agrees with the rules');
});

test('the switch never adds a capture API, and the call side reads the state from one place', () => {
  // the single capture module is peek.js (remote-wiring pins it); the switch only ever changes what peek.js is told
  assert.match(read('www/js/callfx.js'), /export const CALL_FX_OFF_VALUE = '1';/, 'one stored value, named once');
  const cf = code(read('www/js/callfx.js'));
  assert.match(cf, /export function effectiveLook\(look, effectsOn\) \{\s*return effectsOn === false \? \{ \.\.\.CALL_LOOK_DEFAULT \} : lookOf\(look\);\s*\}/,
    'the one place the picture\'s look is decided while the switch is off');
  const room = fnBody(ROOMSRC, 'function pushLook(');
  assert.ok(room.includes('effectiveLook(look, effects)'), 'and the room uses it');
});
