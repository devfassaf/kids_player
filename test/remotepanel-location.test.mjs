// remotepanel-location.test.mjs — the parent tab's location, device-admin and wake parts (v1.3.0).
//
// ui/remotepanel.js is DOM that no node test runs, so its wiring is pinned at source level
// (comment-stripped, brace-balanced bodies, a lost anchor fails as "re-anchor this guard"), and the
// pure helpers it exports are run for real. Every guard here was proven red on a planted regression.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newWakeSecret, validWakeSecret } from '../www/js/wakesettings.js';
import {
  wakeFormRefusal, wakeSaveText, wakeStatusText, locationHistoryView, adminStatusText, notifyResultText, adminRefusalNote
} from '../www/js/ui/remotepanel.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = readFileSync(join(ROOT, 'www/js/ui/remotepanel.js'), 'utf8');
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const panel = stripComments(RAW);
const count = (s, re) => (s.match(re) || []).length;

/** The body `{ … }` of the function whose declaration starts with `sig`, brace-balanced. */
function fnBody(sig) {
  const at = panel.indexOf(sig);
  assert.ok(at >= 0, `remotepanel.js: lost the "${sig}" anchor — re-anchor this guard`);
  assert.equal(panel.indexOf(sig, at + 1), -1, `remotepanel.js: "${sig}" is declared twice`);
  let i = panel.indexOf('{', panel.indexOf(')', at));
  const start = i;
  let depth = 0;
  for (; i < panel.length; i++) {
    if (panel[i] === '{') depth++;
    else if (panel[i] === '}') { depth--; if (!depth) return panel.slice(start, i + 1); }
  }
  return '';
}
const idx = (body, needle, why) => { const i = body.indexOf(needle); assert.ok(i >= 0, why); return i; };

/* ------------------------------------------------------------------ source guards */

test('the phone sends locate and screen-off through the card\'s own send path, for the card\'s device', () => {
  const sec = fnBody('function locateSection(');
  assert.match(sec, /cmdBtn\(c, 'locate', '📍 איתור מיקום', \(\) => \(\{ action: 'now' \}\)/,
    'the locate button no longer sends `locate` {action: now} through cmdBtn');
  assert.match(sec, /cmdBtn\(c, 'screen', '🌑 כיבוי המסך', \(\) => \(\{ action: 'off' \}\)\)/,
    'the screen-off button no longer sends `screen` {action: off} through cmdBtn');
  assert.match(fnBody('function buildControls('), /locateSection\(c\)/, 'the location section is not on a device card');
  // ONE transport: the engine's send is called in exactly one place (sendCmd)
  assert.equal(count(panel, /\be\.send\(/g), 1, 'a second way to send a command — the panel must use its own send path');
  assert.doesNotMatch(panel, /\bsend\(\s*c\.id,\s*'(locate|screen)'/, 'locate or screen-off is sent around sendCmd');
  // a tablet that cannot do it says so, painted with the card
  const paint = fnBody('function paintLocate(');
  assert.match(paint, /w\.locateBtn\.disabled = !locOk;/, 'the locate button stays pressable on an old tablet');
  assert.match(paint, /w\.screenBtn\.disabled = !scrOk;/, 'the screen-off button stays pressable on an old tablet');
  assert.match(fnBody('function updateCard('), /paintLocate\(c, d\);/, 'the location section is not painted with the card');
});

test('the tablet\'s location switch and device-admin button sit behind the peek arming\'s gate, and nowhere else', () => {
  const rows = fnBody('function selfDeviceRows(');
  assert.equal(count(panel, /deps\.location\.setArmed\(/g), 1, 'the location switch is written from a second place');
  const gate = idx(rows, '!selfOpen', 'the location switch is written without asking the gate');
  assert.ok(gate < idx(rows, 'deps.location.setArmed(', 'lost the location write — re-anchor this guard'),
    'the location switch is written BEFORE the gate is asked');
  assert.equal(count(panel, /deps\.admin\.request\(/g), 1, 'the device-admin screen is opened from a second place');
  const adminAt = idx(rows, 'deps.admin.request(', 'lost the admin request — re-anchor this guard');
  const adminGate = rows.lastIndexOf('!selfOpen', adminAt);
  assert.ok(adminGate > gate && adminGate < adminAt, 'the device-admin screen is opened without asking the gate first');
  // ONE gate: selfOpen is written only in paintSelf, from the same role check the peek arming uses
  const self = fnBody('function paintSelf(');
  assert.equal(count(panel, /(?<!let )\bselfOpen = /g), count(self, /\bselfOpen = /g), 'the gate is opened outside paintSelf — a second gate');
  assert.match(self, /const parent = s\.role === 'parent';[^]*paintSelfPeek\(parent\);\s*selfOpen = !parent;\s*paintSelfDevice\(\);/,
    'the location and admin rows no longer follow the peek arming\'s own role check');
  assert.match(self, /selfOpen = false;\s*if \(!usable\) \{ paintSelfDevice\(\); return; \}/,
    'the gate stays open while remote control is not usable here');
  // both rows live in the same box as the peek arming
  assert.match(panel, /peekArmRow\(\),\s*\.\.\.selfDeviceRows\(\)/, 'the rows left the peek arming\'s box');
  assert.match(rows, /'איתור מיקום במכשיר הזה'/);
  assert.match(rows, /'הפעלת מנהל המכשיר'/);
  assert.match(fnBody('function paintSelfDevice('), /const locOn = selfOpen && /, 'the location row is shown without the gate');
  assert.match(fnBody('function paintSelfDevice('), /const adminOn = selfOpen && /, 'the admin row is shown without the gate');
  // the video-call switch: the same gate, written in one place, shown only behind it
  assert.equal(count(panel, /deps\.calls\.setOn\(/g), 1, 'the call switch is written from a second place');
  const callsAt = idx(rows, 'deps.calls.setOn(', 'lost the call switch write — re-anchor this guard');
  const callsGate = rows.lastIndexOf('!selfOpen', callsAt);
  assert.ok(callsGate > rows.indexOf('deps.admin.request(') && callsGate < callsAt, 'the call switch is written without asking the gate first');
  assert.match(rows, /'שיחות וידאו במכשיר הזה'/);
  assert.match(fnBody('function paintSelfDevice('), /const callsRow = selfOpen && /, 'the call row is shown without the gate');
  assert.match(rows, /els\.selfCallsInput = h\('input', \{ type: 'checkbox', data: \{ act: 'self-calls' \} \}\);/, 'the call switch is not an unticked checkbox (default off)');
});

test('a map link is opened by the app, never by the page', () => {
  assert.doesNotMatch(panel, /_blank/, 'the tab opens a link in a new page — it must go through deps.location.open');
  const link = fnBody('function mapLink(');
  const prevent = idx(link, 'ev.preventDefault();', 'the page still follows the link itself');
  assert.ok(prevent < idx(link, 'deps.location.open(url)', 'the link no longer goes through deps.location.open'),
    'the app is asked to open the link before the page is stopped from following it');
  assert.match(fnBody('async function loadLocHistory('), /row\.href \? mapLink\(row\.href\) : null/, 'a row\'s link is built outside mapLink');
});

test('the wake settings are awaited — a Promise is never read as the settings', () => {
  assert.match(fnBody('async function readWake('), /await deps\.wake\.settings\(\)/, 'd.wake.settings() is not awaited');
  assert.match(fnBody('async function paintWake('), /const s = await readWake\(\);/, 'the status line reads the settings without waiting');
  assert.match(fnBody('async function loadWakeForm('), /const s = await readWake\(\);/, 'the address field reads the settings without waiting');
});

test('the location history says a failed read, reads on each visit and on "רענון"', () => {
  const load = fnBody('async function loadLocHistory(');
  assert.match(load, /const view = locationHistoryView\(r\);/, 'the list is drawn without the pure view (a failure could read as empty)');
  assert.match(load, /setMsg\(els\.locNote, view\.note\);/);
  const box = fnBody('function locHistoryBox(');
  assert.match(box, /'היסטוריית מיקומים'/);
  assert.match(box, /button\('רענון'[^]*run\(refresh, \(\) => loadLocHistory\(\)\)/, 'the refresh button does not read the list again');
  assert.match(fnBody('async function showPanel('), /loadLocHistory\(\)/, 'the list is not read when the tab comes on screen');
});

test('the wake form: a password field, never the stored secret, and checked before it is handed on', () => {
  const box = fnBody('function wakeBox(');
  assert.match(box, /els\.wakeSecret = h\('input', \{[^}]*type: 'password'[^}]*autocomplete: 'off'/, 'the secret field is not a password field with autocomplete off');
  // the secret is never written into the page: its field is only ever emptied, and only the status helper looks at it
  // (the one exception: a secret MADE by the 🎲 button, never one read from the settings)
  const writes = panel.match(/els\.wakeSecret\.value = [^;]+;/g) || [];
  assert.ok(writes.length >= 1 && writes.every((w) => w === "els.wakeSecret.value = '';" || w === 'els.wakeSecret.value = fresh;'), 'the secret field is given a value');
  assert.equal(count(panel, /\bfresh = newWakeSecret\(/g), 1, 'the made secret comes from a second place');
  assert.equal(count(panel, /\.secret\b/g), count(fnBody('export function wakeStatusText('), /\.secret\b/g),
    'the stored secret is read outside the yes/no status');
  assert.doesNotMatch(fnBody('export function wakeStatusText('), /\$\{|\+ s\b|s\.secret\s*\+/, 'the status line carries a stored value');
  // checked in the panel, BEFORE the save
  const check = idx(box, 'const no = wakeFormRefusal(url, secret);', 'the form no longer checks what was typed');
  const refuse = idx(box, 'if (no) { setMsg(els.wakeMsg, no); return; }', 'a refused form still goes on');
  assert.ok(check < refuse && refuse < idx(box, 'deps.wake.save(url, secret)', 'lost the save — re-anchor this guard'),
    'the relay is saved before the form was checked');
  assert.equal(count(panel, /deps\.wake\.save\(/g), 1, 'a second way to save the relay');
  assert.match(fnBody('export function wakeFormRefusal('), /validWakeUrl\(url\)[^]*validWakeSecret\(secret\)/, 'the form check is not the wake settings\' own rules');
  assert.match(fnBody('function hidePanel('), /clearWakeForm\(\);/, 'a typed secret waits in the field after the tab was left');
});

test('no capture or location API, no new parent-code prompt, no file input in the tab', () => {
  assert.doesNotMatch(panel, /getUserMedia|MediaRecorder|RTCPeerConnection|captureStream|enumerateDevices|mediaDevices|geolocation|getCurrentPosition|watchPosition/,
    'the parent tab names a capture or location API');
  assert.doesNotMatch(panel, /capture/i, 'the parent tab names a capture attribute');
  assert.doesNotMatch(panel, /\bstartPin\(|pinGateMode/, 'the parent tab opens a parent-code prompt of its own');
  assert.doesNotMatch(panel, /type: 'file'|type="file"/, 'the parent tab builds a file input');
  assert.doesNotMatch(panel, /from '\.\.\/(remote|app)\.js'/, 'the parent tab imports the engine or the app');
});

/* ------------------------------------------------------------------ the pure helpers */

const URL_OK = 'https://script.google.com/macros/s/AKfycbx_abc-123/exec';
const SECRET_OK = '0123456789abcdef0123456789abcdef';

test('wakeFormRefusal: only a relay address and a 32-hex secret go ahead', () => {
  assert.equal(wakeFormRefusal(URL_OK, SECRET_OK), null);
  assert.equal(wakeFormRefusal('https://example.com/exec', SECRET_OK).kind, 'err');
  assert.match(wakeFormRefusal('http://script.google.com/macros/s/x/exec', SECRET_OK).text, /כתובת הממסר/);
  assert.match(wakeFormRefusal(URL_OK, SECRET_OK.toUpperCase()).text, /32 תווים/);
  assert.match(wakeFormRefusal(URL_OK, SECRET_OK.slice(1)).text, /32 תווים/);
  assert.equal(wakeFormRefusal(undefined, undefined).kind, 'err');
});

test('the device-admin note says WHY a pinned screen refused the activation: the release comes first, and any other failure keeps the plain sentence', () => {
  const locked = adminRefusalNote({ started: false, error: 'locked' });
  assert.equal(locked.kind, 'err');
  assert.match(locked.text, /נעול/);
  assert.match(locked.text, /שחררו את הנעילה/, 'the parent is told what to release, in gender-neutral words');
  assert.equal(adminRefusalNote({ started: false }).text, 'לא ניתן לפתוח את מסך ההפעלה של המערכת');
  assert.equal(adminRefusalNote(null).text, 'לא ניתן לפתוח את מסך ההפעלה של המערכת');
  assert.equal(adminRefusalNote({ started: false, error: 'failed' }).text, 'לא ניתן לפתוח את מסך ההפעלה של המערכת');
  assert.match(panel, /adminNote = r && r\.started === true \? null : adminRefusalNote\(r\);/, 'the button\'s handler hands the answer over, reason and all');
});

test('wakeSaveText: only ok === true is "saved"', () => {
  assert.deepEqual(wakeSaveText({ ok: true }), { text: 'נשמר ✓', kind: 'ok' });
  for (const r of [null, undefined, {}, { ok: 'true' }, { ok: false }, { ok: false, code: 'zzz' }]) assert.equal(wakeSaveText(r).kind, 'err');
  assert.match(wakeSaveText({ ok: false, code: 'bad-secret' }).text, /32 תווים/);
});

test('wakeStatusText: yes or no, and never a stored value', () => {
  const on = wakeStatusText({ url: URL_OK, secret: SECRET_OK });
  assert.match(on, /מוגדרת ✓/);
  assert.ok(!on.includes(SECRET_OK) && !on.includes(SECRET_OK.slice(0, 4)) && !on.includes(URL_OK));
  for (const s of [null, undefined, {}, { url: URL_OK, secret: null }, { url: null, secret: SECRET_OK }, { url: '', secret: '' }]) {
    assert.match(wakeStatusText(s), /לא מוגדרת/);
  }
});

test('locationHistoryView: a failed read is said, never shown as an empty list', () => {
  for (const r of [null, undefined, { ok: false, code: 'not-armed' }, { ok: false }, { ok: true, rows: null }]) {
    const v = locationHistoryView(r);
    assert.deepEqual(v.rows, []);
    assert.equal(v.note.kind, 'err');
    assert.match(v.note.text, /לא ניתן לקרוא את רשימת המיקומים/);
    assert.doesNotMatch(v.note.text, /עדיין אין/);
  }
  assert.match(locationHistoryView({ ok: false, code: 'not-armed' }).note.text, /איתור המיקום כבוי במכשיר שהתבקש/);
  const empty = locationHistoryView({ ok: true, rows: [], skipped: 0 });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.note.text, 'עדיין אין מיקומים שמורים');
  assert.equal(empty.skipped, '');
});

test('locationHistoryView: newest first, accuracy, an https map link, and the skipped count', () => {
  const v = locationHistoryView({
    ok: true, skipped: 3,
    rows: [
      { at: 1000, lat: 32.1, lon: 34.8, acc: 12.4, text: 'A' },
      { at: 3000, lat: 31.5, lon: 35.1, acc: 100000, text: 'C' },
      { at: 2000, lat: 999, lon: 34.8, acc: 5, text: 'B' }
    ]
  });
  assert.deepEqual(v.rows.map((r) => r.text.split(' · ')[0]), ['C', 'B', 'A']);
  assert.match(v.rows[2].text, /דיוק ±12 מטר/);
  assert.match(v.rows[0].text, /דיוק לא ידוע/);
  assert.match(v.rows[0].href, /^https:\/\/www\.google\.com\/maps\?q=31\.500000,35\.100000$/);
  assert.equal(v.rows[1].href, '', 'a point that is not on the map gets no link');
  assert.equal(v.note, null);
  assert.equal(v.skipped, '3 נקודות לא נקראו');
  assert.equal(locationHistoryView({ ok: true, rows: [], skipped: 1 }).skipped, 'נקודה אחת לא נקראה');
});

test('locationHistoryView: each row names the device that read it, and a dash for an older point without a name', () => {
  const v = locationHistoryView({
    ok: true, skipped: 0,
    rows: [
      { at: 2000, lat: 32.1, lon: 34.8, acc: 12, text: 'B', dev: 'הטאבלט של נועם' },
      { at: 1000, lat: 32.1, lon: 34.8, acc: 12, text: 'A' },
      { at: 500, lat: 32.1, lon: 34.8, acc: 12, text: 'Z', dev: '   ' }
    ]
  });
  assert.deepEqual(v.rows.map((r) => r.text.split(' · ')[1]), ['הטאבלט של נועם', '—', '—']);
  assert.match(v.rows[0].text, /^B · הטאבלט של נועם · דיוק ±12 מטר$/);
});

test('adminStatusText: active, not active, unknown', () => {
  assert.equal(adminStatusText(true), 'מנהל המכשיר: פעיל');
  assert.equal(adminStatusText(false), 'מנהל המכשיר: לא פעיל');
  for (const v of [null, undefined, 'true', 1]) assert.equal(adminStatusText(v), 'מנהל המכשיר: לא ידוע');
});

test('the 🎲 button makes a secret from crypto.getRandomValues, shows it once, and saves nothing', () => {
  const box = fnBody('function wakeBox(');
  const at = idx(box, "const dice = button('🎲 סוד חדש'", 'lost the new-secret button — re-anchor this guard');
  const handler = box.slice(at, idx(box, "const save = button('שמירה'", 'lost the save button — re-anchor this guard'));
  assert.match(handler, /fresh = newWakeSecret\(crypto\.getRandomValues\(new Uint8Array\(16\)\)\);/, 'the secret is not made from 16 bytes of crypto.getRandomValues');
  assert.doesNotMatch(handler, /deps\.wake\.save|\bsave\.click|run\(save/, 'the new-secret button saves — saving is the save button\'s alone');
  assert.match(handler, /els\.wakeFresh\.value = fresh;/, 'the made secret is not shown to be copied');
  assert.match(box, /els\.wakeFresh = h\('input', \{[^}]*readonly: true/, 'the shown secret is editable');
  assert.match(box, /'העתיקו את הסוד הזה ל-Apps Script כ-WAKE_SECRET לפני שמירה'/);
  assert.match(box, /h\('div', \{ class: 'row-btns' \}, \[dice, save\]\)/, 'the new-secret button is not on screen');
  assert.match(box, /els\.wakeSecret = h\('input', \{[^}]*type: 'password'/, 'the secret field stopped being a password field');
});

test('newWakeSecret is pure: no randomness, no import, no store', () => {
  const src = stripComments(readFileSync(join(ROOT, 'www/js/wakesettings.js'), 'utf8'));
  const at = src.indexOf('export function newWakeSecret(');
  assert.ok(at >= 0, 'lost newWakeSecret — re-anchor this guard');
  const body = src.slice(at, src.indexOf('\n}\n', at));
  assert.doesNotMatch(body, /crypto|Math\.random|Date\.|getRandomValues|localStorage|await|fetch/, 'newWakeSecret draws or reads something itself');
  assert.match(body, /validWakeSecret\(out\)/, 'newWakeSecret does not check what it made');
});

test('newWakeSecret: 16 bytes → 32 lowercase hex; anything else → null', () => {
  const b = new Uint8Array([0, 1, 15, 16, 255, 171, 205, 239, 9, 10, 11, 12, 13, 14, 15, 128]);
  const s = newWakeSecret(b);
  assert.equal(s, '00010f10ffabcdef090a0b0c0d0e0f80');
  assert.equal(validWakeSecret(s), true);
  assert.equal(newWakeSecret([...b]), s, 'a plain array of the same bytes gives the same secret');
  for (const bad of [null, undefined, 'abc', 16, {}, new Uint8Array(15), new Uint8Array(17), new Uint16Array(16),
    [...b.slice(0, 15), 256], [...b.slice(0, 15), -1], [...b.slice(0, 15), 1.5], [...b.slice(0, 15), '1']]) {
    assert.equal(newWakeSecret(bad), null);
  }
});

test('🔔 notifications: the system prompt opens only on a press, behind the gate, and says when it is not available', () => {
  const rows = fnBody('function selfDeviceRows(');
  assert.match(rows, /'🔔 התראות'/);
  assert.match(rows, /'ההתראה מאפשרת להעיר את הטאבלט מהטלפון \(Android 13 ומעלה\)'/);
  // exactly two requests, both in presses: the row's own button (inside its click handler, after the gate), and the
  // switch-on press (v1.3.1, plan item 9), which asks once the switch is on and never from a render path
  assert.equal(count(panel, /deps\.notify\.request\(/g), 2, 'the notifications prompt is opened from a third place');
  assert.match(fnBody('function askNotifyOnEnable('), /deps\.notify\.request\(\)/, 'the switch-on press no longer asks');
  assert.equal(count(panel, /askNotifyOnEnable\(\)/g), 2, 'askNotifyOnEnable is called from somewhere other than the switch-on press (its definition, and that one call)');
  assert.match(panel, /if \(r && r\.ok\) askNotifyOnEnable\(\);/, 'the switch-on press does not ask once the switch is on');
  const at = idx(rows, "els.selfNotifyBtn.addEventListener('click', () => run(els.selfNotifyBtn, async () => {", 'the request is not in the button\'s click handler');
  const req = idx(rows, 'await deps.notify.request()', 'lost the request — re-anchor this guard');
  const end = rows.indexOf('}));', at);
  assert.ok(at < req && req < end, 'the notifications prompt is opened outside the button\'s click handler');
  const gate = rows.lastIndexOf('!selfOpen', req);
  assert.ok(gate > at && gate < req, 'the notifications prompt opens without asking the gate first');
  // no render path asks
  for (const fn of ['function paintSelfDevice(', 'function paintSelf(', 'function paint(', 'async function showPanel(', 'function buildSkeleton(']) {
    assert.doesNotMatch(fnBody(fn), /notify\.request\(/, `${fn.split(' ').pop()}) opens the notifications prompt while drawing`);
  }
  // without deps.notify the row is still drawn, disabled, and says so
  const paint = fnBody('function paintSelfDevice(');
  assert.match(paint, /showIf\(els\.selfNotify, selfOpen\);/, 'the notifications row is not shown behind the gate');
  assert.match(paint, /if \(!notifyOk\) els\.selfNotifyBtn\.disabled = true;/, 'the button stays pressable with nothing to ask');
  assert.match(paint, /setMsg\(els\.selfNotifyMsg, !notifyOk \? \{ text: NOTIFY_MISSING, kind: '' \} : notifyRowText\(notifyGranted, notifyNote\)\);/, 'a missing notify is not said, and the row reads the grant as it stands');
  assert.match(paint, /showIf\(els\.selfNotifyBtn, notifyGranted !== true\);/, 'the request is no longer offered while the grant is missing');
  assert.match(panel, /const NOTIFY_MISSING = 'לא זמין בגרסה הזו';/);
});

test('notifyResultText: only granted === true is a grant', () => {
  assert.deepEqual(notifyResultText({ granted: true }), { text: 'ההרשאה ניתנה', kind: 'ok' });
  for (const r of [null, undefined, {}, { granted: false }, { granted: 'true' }]) {
    assert.deepEqual(notifyResultText(r), { text: 'ההרשאה לא ניתנה — אפשר לתת אותה בהגדרות האפליקציה', kind: 'err' });
  }
});

test('a refused location switch shows OFF again and says why', () => {
  const rows = fnBody('function selfDeviceRows(');
  const at = idx(rows, "now.refused === 'no-permission'", 'the switch no longer reads a refusal');
  const branch = rows.slice(at, rows.indexOf('return;', at) + 7);
  assert.match(branch, /'לא הופעל: אין הרשאת מיקום במכשיר'/, 'a refusal is not said');
  assert.match(branch, /input\.checked = false;/, 'the switch is left ON after a refusal');
  assert.ok(rows.indexOf('input.checked = false;', at) < rows.indexOf('return;', at), 'the switch is set back after the branch ended');
});
