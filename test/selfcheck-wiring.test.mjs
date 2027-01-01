// The device's self-check, as wired (v1.3.2): what node cannot run. These are source guards, the same
// shape as remote-wiring.test.mjs, and each one is proven red on a planted regression while it is written.
//
// What is pinned: the pure half (selfchecklogic.js) imports only the remote rules and names no capture API;
// the real probes (selfcheck.js) import nothing of the UI or the app; the read-only press never runs a sound
// or a wake; the sound buttons carry their warning; the report is copied or shared from the rows on screen and
// is sent nowhere; the app hands the real probes to the tab; and the key probe is one unit, never a search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const LOGIC = read('www/js/selfchecklogic.js');
const SELFCHECK = read('www/js/selfcheck.js');
const PANEL = read('www/js/ui/remotepanel.js');
const APP = read('www/js/app.js');
const YT = read('www/js/yt.js');
const CAPTURE = /getUserMedia|MediaRecorder|RTCPeerConnection|getDisplayMedia|geolocation|getCurrentPosition|watchPosition/;
// every static import, side-effect imports too (`import './x.js';` carries no `from`)
const importsOf = (src) => [...src.matchAll(/^import\s+(?:[^;'"]*?\sfrom\s+)?'([^']+)';/gm)].map((m) => m[1]);

test('the pure half imports only the remote rules, and names no capture API', () => {
  assert.deepEqual(importsOf(LOGIC), ['./remotelogic.js']);
  assert.equal(CAPTURE.test(LOGIC), false, 'a capture name in the self-check rules');
});

test('the real probes are built in selfcheck.js, which imports nothing of the app or the tab', () => {
  for (const i of importsOf(SELFCHECK)) {
    assert.ok(!/(^|\/)app\.js$/.test(i) && !/ui\/remotepanel/.test(i), 'selfcheck.js must not import ' + i);
  }
  assert.ok(SELFCHECK.includes('export function selfCheckProbes('));
  for (const id of ['version', 'notif', 'media', 'admin', 'location', 'fcm', 'battery', 'drive', 'youtube', 'relay', 'ring', 'wake']) {
    assert.ok(new RegExp('\\n {4}' + id + ': ').test(SELFCHECK), 'a probe for ' + id);
  }
  assert.equal(CAPTURE.test(SELFCHECK), false, 'a capture name in the probes');
});

test('the read-only press runs the read-only groups, and only those', () => {
  const at = PANEL.indexOf("act: 'diagnose'");
  assert.ok(at > 0, 'the diagnose button exists');
  const press = PANEL.slice(PANEL.indexOf('diagBtn.addEventListener', at), PANEL.indexOf('const ringBtn = button(', at));
  assert.ok(press.includes('runChecks(') && press.includes('READ_ONLY_GROUPS'), 'the press runs the read-only groups');
  assert.equal(/runOneCheck\(|'ring'|'wake'/.test(press), false, 'the read-only press never runs a sound or a wake');
});

test('the sound buttons carry their warning, and each one runs its own check by name', () => {
  assert.ok(PANEL.includes('הכפתורים האלה משמיעים צליל'), 'the warning is on the screen');
  assert.ok(PANEL.includes("act: 'diag-ring'") && PANEL.includes("act: 'diag-wake'"));
  assert.ok(/runOneCheck\([\w.]+, 'ring'\)/.test(PANEL) && /runOneCheck\([\w.]+, 'wake'\)/.test(PANEL), 'each button asks for its own check');
});

test('E1: the battery row reads the native status through batteryReading, never the raw object the judge cannot read', () => {
  assert.ok(SELFCHECK.includes("import { SELF_RING_MS, batteryReading, ranOf, ranValue, NOT_RUN } from './selfchecklogic.js';"), 'selfcheck.js imports the reading and the platform rules');
  assert.ok(SELFCHECK.includes('battery: async () => batteryReading(await deviceStatus()),'), 'the battery probe maps the native status');
  assert.equal(/battery: \(\) => deviceStatus\(\)/.test(SELFCHECK), false, 'the raw native object is no longer handed to the judge');
});

test('A5: the test ring never silences a call ring that is sounding — it asks first and answers busy', () => {
  assert.ok(SELFCHECK.includes("import { playCallRing, callRingSounding } from './ui/sound.js';"), 'the probe imports the sounding check');
  assert.ok(SELFCHECK.includes("ring: () => (callRingSounding() ? 'busy' : playCallRing(SELF_RING_MS)),"), 'the ring probe asks before it rings');
});

test('the report is copied or shared from the rows on screen, and the panel sends it nowhere', () => {
  assert.ok(PANEL.includes("act: 'diag-copy'") && PANEL.includes("act: 'diag-share'"));
  assert.ok(PANEL.includes('reportText('), 'the report is made by the pure rule');
  assert.ok(PANEL.includes('deps.report.copy(') && PANEL.includes('deps.report.share('), 'copied and shared through the verbs the tab is handed');
  assert.equal(/from '\.\.\/platform\.js'/.test(PANEL), false, 'the tab never imports the platform itself');
  assert.ok(APP.includes('report: {') && APP.includes("import('./platform.js').then((m) => m.copyText("), 'app.js hands the copy and the share in');
  assert.equal(/fetch\(|httpRequest\(|httpPostJson\(/.test(PANEL.slice(PANEL.indexOf('diagBtn'), PANEL.indexOf('const diag = h('))), false, 'the self-check panel code makes no request of its own');
});

test('app.js hands the real probes to the tab, with the relay settings it already reads', () => {
  assert.ok(APP.includes("import { selfCheckProbes } from './selfcheck.js';"));
  assert.ok(APP.includes('checks: selfCheckProbes({'));
  assert.ok(/checks: selfCheckProbes\(\{[^}]*post: wakePost/.test(APP), 'the wake goes through the same bridge as the phone\'s wake');
});

test('yt.js: the self-check\'s key call is one unit to a video list, never a search', () => {
  const m = YT.match(/export async function checkApiKey[\s\S]*?\n}\n/);
  assert.ok(m, 'checkApiKey exists');
  assert.ok(m[0].includes("apiGet('videos'"));
  assert.equal(/search/.test(m[0]), false);
});

test('the self-wake is stamped with the same clock as the phone\'s own wake (remotehost.remoteWakeNow)', () => {
  const HOST = read('www/js/remotehost.js');
  assert.ok(/export function remoteWakeNow\(\) \{ return signClock\(engine, /.test(HOST), 'the server-corrected clock, exported beside remoteNow');
  assert.ok(/import \{[^}]*\bremoteWakeNow\b[^}]*\} from '\.\/remotehost\.js';/.test(APP), 'app.js imports it');
  assert.ok(APP.includes('now: remoteWakeNow'), 'app.js hands the same clock to the self-check');
  assert.ok(SELFCHECK.includes('now: wakeClock'), 'the wake probe takes the handed clock');
  assert.ok(SELFCHECK.includes("if (!s || !s.url || !s.secret) return { code: 'unset' };"), 'with no relay on the device the probe sends nothing and says "unset" (a skip), never the relay\'s own "unavailable"');
});

test('S1: the press makes one database line when there is no engine, and one when it throws: never an empty database group', () => {
  assert.ok(PANEL.includes("dbRows = e ? await e.diagnose() : [dbRunRow('no-engine')];"), 'no engine is a database line');
  assert.ok(PANEL.includes("dbRows = [dbRunRow('error')];"), 'a press that throws is a database line too');
  assert.equal(PANEL.includes("dbRows = e ? await e.diagnose() : [];"), false, 'the empty group is gone');
});

test('S2: the real probes read each platform answer through its ok, so an answer this build cannot give is never a grant or an "off"', () => {
  assert.ok(SELFCHECK.includes('notif: async () => ranValue(await notificationsRead(), (n) => n.granted),'));
  assert.ok(SELFCHECK.includes('media: async () => ranOf(await mediaPermissions()),'));
  assert.ok(SELFCHECK.includes('admin: async () => ranValue(await adminStatus(), (a) => a.active),'));
  assert.ok(SELFCHECK.includes('location: async () => ranValue(await locationPermission(), (l) => l.granted),'));
  assert.ok(SELFCHECK.includes('fcm: async () => ranValue(await fcmTokenRead(), (t) => t.token),'));
  assert.ok(SELFCHECK.includes('const read = ranOf(await fcmTokenRead());') && SELFCHECK.includes('if (read === NOT_RUN) return NOT_RUN;'), 'the wake reads its token the same way');
});

test('S7: the share button says when the report did not go out, and when it was only copied', () => {
  const share = PANEL.slice(PANEL.indexOf("act: 'diag-share'"), PANEL.indexOf('const diag = h('));
  assert.ok(/const how = await deps\.report\.share\(/.test(share), 'the result of the share is read');
  assert.ok(share.includes("how === 'none'") && share.includes("how === 'clipboard'"), 'both failures are said');
});

test('S7 (the words): a share that failed, and a share that only copied the report, each say so in its own words', () => {
  const failed = "if (how === 'none') toast('השיתוף לא הצליח', 'warn');";
  const copied = "else if (how === 'clipboard') toast('השיתוף לא זמין במכשיר הזה — הדוח הועתק ללוח', 'warn');";
  assert.equal(PANEL.split(failed).length - 1, 1, 'a failed share is not said');
  assert.equal(PANEL.split(copied).length - 1, 1, 'a report that was only copied is not said');
});

test('S8: the panel cites a section that exists (REMOTE_CONTROL.md §10.1), not §15.4', () => {
  assert.equal(PANEL.includes('§15.4'), false, 'there is no §15.4 in the remote control document');
  assert.ok(PANEL.includes('docs/REMOTE_CONTROL.md §10.1'));
  assert.ok(/^### 10\.1 /m.test(read('docs/REMOTE_CONTROL.md')), '§10.1 exists');
});

test('S3: the device group only reads the device (no volume limit is applied any more), the links group spends a YouTube unit, and the press says so', () => {
  const docs = read('docs/REMOTE_CONTROL.md');
  const section = docs.slice(docs.indexOf('### 10.1 The self-check'), docs.indexOf('## 11. Modules'));
  assert.ok(section.length > 500, 'the self-check section is there');
  assert.ok(section.includes('**Device** — read-only'), 'the device check only reads the device: it applies no volume limit any more');
  assert.equal(section.includes('**Links** — read-only'), false, 'the links check spends a YouTube unit: it is not read-only');
  assert.equal(section.includes('volume limits'), false, 'the device check applies no volume limit');
  assert.ok(PANEL.includes('בדיקת המכשיר קוראת את מצבו בלבד'), 'the press hint says the device check only reads the device');
  assert.equal(read('docs/TESTING.md').includes('has a read-only press'), false, 'the device checklist says the same');
});
