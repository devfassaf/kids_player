// callgroup-wiring.test.mjs — the group call's screen as the page and the app wire it (v1.3.2, docs/REMOTE_CONTROL.md §14.4).
// Source guards for what node cannot run: the markup's ids (each once), the stylesheet's rules for the pictures, the tray and
// the sheets, and the app's own doors — this device's tap is the only unmute, a parent's mute names one member's call and
// goes out only from a parent's device, the add picker lists no member, BACK closes a sheet of the call before it hangs up,
// and the look sheet is kept in step with the room. The pictures themselves are a device item (docs/TESTING.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const count = (s, re) => (s.match(re) || []).length;

const HTML_CODE = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');
const CSS = read('www/css/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
const APP = read('www/js/app.js');
const ROOM = read('www/js/callroom.js');
const PANEL = read('www/js/ui/callpanel.js');

test('the group screen\'s ids stand exactly once in the call\'s markup; the single remote picture is gone', () => {
  const ids = ['call-tiles', 'call-bubble', 'call-tray', 'call-mute', 'call-ask', 'call-nofilter', 'call-look-open', 'call-add',
    'call-look', 'call-look-body', 'call-look-close', 'call-fx-note'];
  for (const id of ids) assert.equal(count(HTML_CODE, new RegExp(`\\sid="${id}"`, 'g')), 1, `#${id} must exist exactly once`);
  assert.equal(count(HTML_CODE, /\sid="call-remote"/g), 0, 'the single remote picture was replaced by #call-tiles');
  const tag = (id) => HTML_CODE.match(new RegExp(`<[a-z]+ id="${id}"[^>]*>`))[0];
  assert.match(tag('call-tray'), /class="[^"]*\bcall-tray-off\b/, 'the tray starts hidden');
  assert.match(tag('call-ask'), /class="[^"]*\bhidden\b/, 'a request to speak waits for a muted device');
  assert.match(tag('call-add'), /class="[^"]*\bhidden\b/, 'adding a device waits for a room that has space');
  assert.match(tag('call-bubble'), /class="[^"]*\bhidden\b/, 'no quality sentence until the quality says so');
  assert.match(tag('call-fx-note'), /class="[^"]*\bhidden\b/, 'the line starts hidden: a switch that is on says nothing');
  assert.match(tag('call-look'), /class="[^"]*\bhidden\b/, 'the look sheet starts closed');
  assert.doesNotMatch(tag('call-picker'), /call-sheet-top/, 'the home picker keeps its own level: a call raises it, in the panel');
  assert.match(tag('call-look'), /\bcall-sheet-top\b/, 'the look sheet is drawn above a call');
  const callMarkup = HTML_CODE.slice(HTML_CODE.indexOf('id="call-panel"'), HTML_CODE.indexOf('id="call-banner"'));
  assert.doesNotMatch(callMarkup, /<script|\son[a-z]+=/i, 'the call markup carries script');
  assert.doesNotMatch(callMarkup, /<video\b[^>]*\bid="call-remote"/, 'a remote video came back');
});

test('the stylesheet lays the pictures out by their count, floats the tray, and draws the sheets above the call', () => {
  assert.match(CSS, /\.call-tiles\[data-layout="pair"\] \{ grid-template-columns: 1fr 1fr; \}/);
  assert.match(CSS, /\.call-tiles\[data-layout="grid"\] \{ grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; \}/);
  assert.match(CSS, /\.call-tray\.call-tray-off \{ display: none; \}/, 'a hidden tray takes no room');
  const z = (sel) => {
    const m = new RegExp(sel.replace(/[.[\]()]/g, '\\$&') + ' \\{[^}]*\\bz-index: (\\d+);').exec(CSS);
    return m ? Number(m[1]) : -1;
  };
  const sheet = z('.call-sheet-top');
  assert.ok(sheet >= z('.call-panel') && sheet < z('.call-overlay'), 'a sheet stands above the call and under the ring');
  assert.ok(CSS.indexOf('.call-sheet-top {') > CSS.indexOf('.call-picker {'), 'the sheet rule comes after the picker\'s, so it wins');
  assert.doesNotMatch(CSS, /#call-[a-z-]+[^{}]*\{[^}]*z-index/, 'a call screen is lifted by its id');
});

test('the app\'s doors: this device\'s own tap is the only unmute; a parent\'s mute names one member and comes from a parent\'s device only', () => {
  assert.match(APP, /onMute: \(on\) => \{ if \(callRoom && callActive\(\)\) callRoom\.setLocalMuted\(on === true\); \}/);
  assert.doesNotMatch(APP, /action: 'unmute'/, 'no remote unmute is ever sent');
  assert.match(APP, /async function callMuteMember\(peerId\) \{\s*if \(!callRoom \|\| !callActive\(\) \|\| !callParentHere\(\)\) return;/);
  assert.match(APP, /function callParentHere\(\) \{\s*try \{ const r = remoteNow\(\); return !!r && r\.state\(\)\.role === 'parent'; \} catch \{ return false; \}/);
  assert.match(APP, /onMuteMember: \(peerId\) => \{ callMuteMember\(peerId\)\.catch\(\(\) => \{\}\); \}/);
  assert.match(APP, /isParent: \(\) => callParentHere\(\)/, 'the tile\'s button is shown to a parent\'s device only');
  assert.match(APP, /if \(fromParent !== true\) return \{ ok: false, code: 'parent-only' \};/, 'a mute is a parent\'s word only: the tablet judges it');
});

test('the add picker: a full room says so, and no member of the call is listed', () => {
  assert.match(APP, /if \(snap\.canAdd !== true\) \{ toast\(endReasonText\('room-full'\), 'err'\); return; \}/);
  assert.match(APP, /const exclude = \[\.\.\.snap\.members\.map\(\(m\) => m\.id\), self\]/);
  assert.match(APP, /showPicker\(callDeviceList\(\), self, \{ title: 'להוסיף מכשיר לשיחה\?', exclude,/);
  assert.match(APP, /onAdd: \(\) => \{ callAddPicker\(\); \}/);
});

test('BACK closes a sheet of the call before it hangs up; the look sheet shows what the room holds', () => {
  const back = APP.slice(APP.indexOf('function callBack() {'), APP.indexOf('function callBackground() {'));
  assert.ok(back.indexOf('closeSheets()') > 0, 'BACK asks the sheets first');
  assert.ok(back.indexOf('closeSheets()') < back.indexOf('callRoom.hangup'), 'and only then hangs up');
  const pick = APP.slice(APP.indexOf('function callLookPick(partial) {'), APP.indexOf('/** Whether this device is a parent'));
  assert.match(pick, /callUiNow\(\)\.setLook\(look\)/, 'a look chosen here or sent by a parent reaches the sheet');
});

test('the room returns a member\'s mute named by its session, and the room\'s snapshot says whether a device fits', () => {
  assert.match(ROOM, /async function muteMember\(peerId\) \{/);
  assert.match(ROOM, /deps\.send\(peerId, 'call', \{ action: 'mute', session \}\)/);
  assert.match(ROOM, /muteMember, setLocalMuted/, 'the room hands it out');
  assert.match(ROOM, /canAdd: canInvite\(memberIds\(\), \[\]\)/);
});

test('the panel sends nothing itself: every tap goes out through its deps, and it names no room or engine', () => {
  assert.doesNotMatch(PANEL, /\bsend\(|sendData|setLocalMuted|\bremoteNow\b|\bremote\.js\b/);
  assert.match(PANEL, /call\('onMuteMember', peerId\)/);
  assert.match(PANEL, /if \(parent && m\.state === 'live' && m\.muted !== true\) show\(t\.mute\);/, 'the mute button: a parent\'s, for a live unmuted member only');
  assert.match(PANEL, /call\('onMute', !\(lastSnap && lastSnap\.muted === true\)\)/);
  assert.match(PANEL, /picker\.classList\.toggle\('call-sheet-top', !!panel && !panel\.classList\.contains\('hidden'\)\)/, 'an add-a-device picker opened in a call is raised');
});

test('the parent\'s card sends the look for a filter or an avatar, through the one command path; the tint and the corner stay the child\'s own', () => {
  const RP = read('www/js/ui/remotepanel.js');
  assert.match(RP, /import \{ CALL_FILTERS, CALL_AVATARS \} from '\.\.\/callfx\.js';/);
  assert.match(RP, /function lookSection\(c\) \{/);
  assert.match(RP, /cmdBtn\(c, 'look', CALL_FILTERS\[id\]\.label, \(\) => \(\{ what: 'filter', id \}\)\)/);
  assert.match(RP, /cmdBtn\(c, 'look', CALL_AVATARS\[id\]\.label, \(\) => \(\{ what: 'avatar', id \}\)\)/);
  assert.match(RP, /volumeSection\(c\), lookSection\(c\), lockSection\(c\)/, 'the section is in the card');
  assert.doesNotMatch(RP, /what: 'tint'|what: 'overlay'/, 'a tint and a corner are not sent from the parent');
});

test('every filter and every symbol the parent can send is a look the tablet reads; a tint is not a remote look', async () => {
  const { CALL_FILTERS, CALL_AVATARS } = await import('../www/js/calllogic.js');
  const { COMMANDS } = await import('../www/js/remotelogic.js');
  assert.ok(COMMANDS.look, 'the verb exists in the catalog');
  for (const id of Object.keys(CALL_FILTERS)) assert.deepEqual(COMMANDS.look.read({ what: 'filter', id }), { ok: true, value: { what: 'filter', id } }, id);
  for (const id of Object.keys(CALL_AVATARS)) assert.deepEqual(COMMANDS.look.read({ what: 'avatar', id }), { ok: true, value: { what: 'avatar', id } }, id);
  assert.equal(COMMANDS.look.read({ what: 'tint', id: 'rose' }).ok, false);
  assert.equal(COMMANDS.look.read({ what: 'avatar', id: 'Bad-Id' }).ok, false);
});

test('a mute is named by its session\'s shape before it is sent: the check comes first, then the send', () => {
  const ROOM = read('www/js/callroom.js');
  assert.match(ROOM, /async function muteMember\(peerId\) \{[\s\S]*?if \(!isRoomId\(session\)\) return \{ ok: false, code: 'no-call' \};[\s\S]*?deps\.send\(peerId, 'call', \{ action: 'mute', session \}\)/);
});
