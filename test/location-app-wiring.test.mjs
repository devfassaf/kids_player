// The app-side wiring of Phase 2 (docs/REMOTE_CONTROL.md §14.3): the location read, the
// device-admin screen-off and the wake relay, as app.js hands them to the engine, the panel and
// the Drive door. Source guards for what node cannot run (app.js is DOM), plus the pure helpers
// the two ends of a point share (locationlogic.encodePoint / decodePoint / pointToken).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACK_CODES, readStatus, REMOTE_PROTO } from '../www/js/remotelogic.js';
import {
  LOCATE_REFUSAL_TEXT, locateAckCode, encodePoint, decodePoint, pointToken, pointRecord, pointFileOk, LOC_PREFIX
} from '../www/js/locationlogic.js';
import { readLocationPoint } from '../www/js/locationsession.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const APP = stripComments(readFileSync(join(ROOT, 'www/js/app.js'), 'utf8'));
const HTML = readFileSync(join(ROOT, 'www/index.html'), 'utf8');
const CSS = readFileSync(join(ROOT, 'www/css/styles.css'), 'utf8');
const count = (src, s) => src.split(s).length - 1;
const codeOnly = (src) => src.split('\n').filter((l) => !/^\s*import\b|^\s+[\w ,]+\}\s*from\s+'/.test(l)).join('\n');

/** The text from `start` to its balanced closing brace (the first `{` after start). */
function block(src, start) {
  const at = src.indexOf(start);
  assert.ok(at >= 0, 'not found: ' + start);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(at, i + 1); }
  }
  throw new Error('unbalanced: ' + start);
}

/* ---------------- the Drive door ---------------- */

test('the one Drive door carries the location kind: sealedKinds maps LOC_TAG to LOC_PREFIX', () => {
  assert.equal(count(APP, 'makeDriveMedia('), 1, 'one Drive door');
  assert.equal(count(APP, 'getAccessToken('), 1, 'one token request');
  const door = block(APP, 'const driveMedia = makeDriveMedia(');
  assert.match(door, /sealedKinds:\s*\{\s*\[LOC_TAG\]:\s*LOC_PREFIX\s*\}/);
});

/* ---------------- the commands ---------------- */

test('`locate` and `screen` each have one case, and every code they can answer exists in ACK_CODES', () => {
  assert.equal(count(APP, "case 'locate':"), 1);
  assert.equal(count(APP, "case 'screen':"), 1);
  assert.match(APP, /case 'locate': return remoteLocate\(x\);/);
  assert.match(APP, /case 'screen': return remoteScreenOff\(x\);/);
  for (const c of ['bad', 'noadmin', 'locked', 'error']) assert.ok(Object.hasOwn(ACK_CODES, c), c);
  for (const k of [...Object.keys(LOCATE_REFUSAL_TEXT), 'busy', undefined, null, 'peeking']) {
    assert.ok(Object.hasOwn(ACK_CODES, locateAckCode(k)), String(k));
  }
});

test('a locate answers through locateAckCode, never the raw refusal code', () => {
  const fn = block(APP, 'async function remoteLocate(');
  assert.doesNotMatch(fn, /code:\s*(r\s*&&\s*)?r\.code\b/, 'a raw code would read as the peek\'s words');
  assert.match(fn, /x\.action !== 'now'\) return \{ ok: false, code: 'bad' \}/);
  assert.match(fn, /readLocationPoint\(locationDeps\(\)\)/);
  assert.match(fn, /code: locateAckCode\(r && r\.code\)/);
});

test('screen-off: only `off`, and each native error has its own code', () => {
  const fn = block(APP, 'async function remoteScreenOff(');
  assert.match(fn, /x\.action !== 'off'\) return \{ ok: false, code: 'bad' \}/);
  assert.match(fn, /err === 'noadmin' \? 'noadmin' : err === 'locked' \? 'locked' : 'error'/);
});

test('screenOff( is called from the `screen` case only, and locationRead( from the readFix adapter only', () => {
  const code = codeOnly(APP);
  assert.equal(count(code, 'screenOff('), 1, 'one call of screenOff');
  assert.match(block(APP, 'async function remoteScreenOff('), /screenOff\(\)/);
  assert.equal(count(code, 'remoteScreenOff('), 2, 'declared once, called once');
  assert.equal(count(code, 'locationRead('), 1, 'one call of locationRead');
  const deps = block(APP, 'function locationDeps(');
  assert.match(block(deps, 'readFix: async () =>'), /await locationRead\(\)/);
});

/* ---------------- the location deps ---------------- */

test('the location deps: armed from the switch, the permission only READ, the delete scoped to the location kind', () => {
  const deps = block(APP, 'function locationDeps(');
  assert.match(deps, /armed: \(\) => locArmed,/);
  assert.match(deps, /foreground: \(\) => !document\.hidden && !inPipMode,/);
  assert.match(deps, /permitted: async \(\) => \(await locationPermission\(\)\)\.granted === true,/);
  assert.doesNotMatch(deps, /locationRequest|requestPermission|notifyPermission/, 'a request would put a dialog on the child\'s screen');
  assert.match(deps, /deleteSealed: \(id\) => driveMedia\.deleteSealedFile\(\{ tag: LOC_TAG, prefix: LOC_PREFIX, id \}\)/);
  assert.match(deps, /protectedIds: async \(\) => \{ const m = await db\.getMeta\('drive'\); return m && m\.dbFileId \? \[m\.dbFileId\] : \[\]; \}/);
  assert.match(deps, /if \(!r \|\| r\.ok !== true\) throw new Error\('list'\);/, 'an unread list is never "no points"');
  assert.match(deps, /openSealed: async \(name, bytes\) =>[\s\S]*?decodePoint\(plain\)/);
});

test('the switch is OFF by default, device-local, and only "1" arms it', () => {
  assert.match(APP, /const LOC_ARMED_PREF = 'remote\.loc\.armed';/);
  assert.match(APP, /let locArmed = false;/);
  assert.match(APP, /prefGet\(LOC_ARMED_PREF\)\.then\(\(v\) => \{ locArmed = v === '1'; \}/);
  assert.doesNotMatch(APP, /putSetting\([^)]*LOC_ARMED_PREF/, 'never a synced setting');
});

test('the status carries admin and loc under the names readStatus reads', () => {
  const fn = block(APP, 'async function remoteAppStatus(');
  assert.match(fn, /out\.admin = \(await adminStatus\(\)\)\.active === true;/);
  assert.match(fn, /out\.loc = locArmed === true \? 'armed' : 'off';/);
  const s = readStatus({ v: REMOTE_PROTO, at: 1, admin: true, loc: 'armed' });
  assert.equal(s && s.admin, true);
  assert.equal(s && s.loc, 'armed');
});

/* ---------------- the wake ---------------- */

test('the wake hook hands the relay\'s POST to httpRequest unchanged', () => {
  const init = block(APP, 'function initRemote(');
  assert.match(block(init, 'configureRemote('), /wake: \{\s*post: wakePost,?\s/);
  const post = block(APP, 'function wakePost(');
  assert.match(post, /return httpRequest\(\{ method: 'POST', url: request\.url, headers: request\.headers, body: request\.body, responseType: 'text' \}\);/);
});

test('the wake save refuses a bad url and a bad secret by name, and logs nothing', () => {
  const deps = block(APP, 'function phase2PanelDeps(');
  const save = block(deps, 'save: async (url, secret) =>');
  assert.match(save, /!validWakeUrl\(url\)\) return \{ ok: false, code: 'bad-url' \}/);
  assert.match(save, /!validWakeSecret\(secret\)\) return \{ ok: false, code: 'bad-secret' \}/);
  assert.match(save, /code: 'write'/);
  assert.doesNotMatch(save, /console\.|log\(/);
});

/* ---------------- the launch sweep ---------------- */

test('the location sweep runs once, inside the launch timer, next to the clips\' sweep, and retries only on a clock not yet measured', () => {
  const code = codeOnly(APP);
  assert.equal(count(code, 'sweepLocationPoints('), 1, 'one sweep call');
  assert.equal(count(code, 'sweepLocationsAtLaunch('), 3, 'its definition, the launch timer and its own retry');
  const init = block(APP, 'function initRemote(');
  const timer = /setTimeout\(\(\) => \{[^\n]*\}, 1500\);/.exec(init);
  assert.ok(timer, 'the launch timer');
  assert.match(timer[0], /sweepPeekClips\(\); sweepLocationsAtLaunch\(\);/);
  const sweep = block(APP, 'function sweepLocationsAtLaunch(');
  assert.match(sweep, /sweepLocationPoints\(locationDeps\(\)\)\.then\(/);
  assert.match(sweep, /r\.code === 'clock' && attempt < LOC_SWEEP_RETRY_MS\.length/, 'a retry for anything but the clock, or without end');
  assert.match(APP, /const LOC_SWEEP_RETRY_MS = Object\.freeze\(\[5000, 15000, 40000\]\);/);
});

test('the sweep counts age on the SERVER\'s clock, and on none at all until this session measured it', () => {
  const deps = block(APP, 'function locationDeps(');
  assert.match(deps, /now: \(\) => \{ const r = remoteNow\(\); return r && r\.state\(\)\.clock === true \? r\.serverNow\(\) : null; \},/);
  assert.doesNotMatch(deps, /now: \(\) => Date\.now\(\)/, 'the device clock ages the points');
});

test('the locate judge is told when the banner is covered (the peek\'s own rule), and the reader\'s refusal reaches the parent by name', () => {
  const deps = block(APP, 'function locationDeps(');
  assert.match(deps, /covered: \(\) => siteViewerOpen \|\| !!document\.fullscreenElement \|\| callActive\(\),/,
    'a ringing or live call (its banner hides #loc-banner) must count as covered');
  // v1.3.2: a call is the room's. The room's live set is the ringing-or-live one (callroom.js activeRecs: not
  // idle, not ended); callroom.test.mjs pins that behaviourally ("isActive: a pair that rings or is live …").
  assert.match(block(APP, 'function callActive('), /callRoom\.isActive\(\)/, 'callActive asks the call room whether a pair rings or is live');
  assert.match(deps, /if \(f\.error\) throw \{ code: f\.error \};/);
  assert.ok(deps.indexOf('if (f.error)') < deps.indexOf('return { lat: f.lat'), 'a refusal is never read as a fix');
  assert.match(deps, /deviceName: \(\) => \{ const r = remoteNow\(\); return r \? r\.state\(\)\.name : ''; \},/);
  assert.match(deps, /log: \(e\) => \{ const r = remoteNow\(\); if \(r\) r\.noteAudit\(\{ dir: 'in', t: 'locate',/);
});

/* ---------------- the panel's contract ---------------- */

test('initRemote hands the panel location, admin and wake', () => {
  const init = block(APP, 'function initRemote(');
  const mount = block(init, 'mountRemotePanel(');
  for (const k of ['location', 'admin', 'notify', 'wake']) assert.match(mount, new RegExp(`\\b${k}: phase2\\.${k},`), k);
  const deps = block(APP, 'function phase2PanelDeps(');
  for (const k of ['armed:', 'setArmed:', 'history:', 'open:', 'status:', 'request:', 'settings:', 'save:']) assert.ok(deps.includes(k), k);
  assert.match(deps, /history: \(\) => listLocationHistory\(locationDeps\(\)\)/);
  assert.match(deps, /open: \(url\) => \(typeof url === 'string' && \/\^https:\\\/\\\/\/\.test\(url\) \? openExternal\(url\)/);
});

/* ---------------- no browser location, one banner ---------------- */

test('no module under www/js names a browser location API', () => {
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : []; });
  for (const p of walk(join(ROOT, 'www/js'))) {
    if (p.endsWith('keys.local.js')) continue;
    const src = stripComments(readFileSync(p, 'utf8'));
    assert.doesNotMatch(src, /navigator\s*\.\s*geolocation|getCurrentPosition|watchPosition/, relative(ROOT, p));
  }
});

test('#loc-banner exists once, outside the remote cards, and takes no tap', () => {
  assert.equal(count(HTML, 'id="loc-banner"'), 1);
  assert.match(HTML, /<div id="loc-banner" class="loc-banner" hidden role="status" aria-live="polite"><\/div>/);
  assert.match(HTML, /id="call-banner"[^\n]*\n[^\n]*\n\s*<div id="loc-banner"/, 'beside the call banner');
  const rule = /\.loc-banner \{([^}]*)\}/.exec(CSS);
  assert.ok(rule, 'the rule');
  assert.match(rule[1], /pointer-events: none/);
  assert.match(rule[1], /position: fixed/);
  const z = Number(/z-index: (\d+)/.exec(rule[1])[1]);
  assert.ok(z < 10001, 'below the call ring');
  assert.match(block(APP, 'function showLocBanner('), /locationBannerText\(kind\)/);
});

/* ---------------- the pure helpers ---------------- */

test('encodePoint is byte for byte what readLocationPoint seals, and decodePoint reads it back', async () => {
  let sealedBytes = null;
  let sealedName = null;
  const fix = { lat: 32.0853, lon: 34.781768, acc: 12, at: 1766600000000, src: 'network' };
  const r = await readLocationPoint({
    native: () => false, armed: () => true, foreground: () => true, permitted: () => true, covered: () => false,
    readFix: async () => fix,
    rand: () => pointToken(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), 8),
    seal: (name, bytes) => { sealedName = name; sealedBytes = bytes; return new Uint8Array([9, 9, 9]); },
    uploadSealed: async () => ({ ok: true }),
    banner: () => {}
  });
  assert.equal(r.ok, true);
  assert.ok(pointFileOk(sealedName) && sealedName.startsWith(LOC_PREFIX), sealedName);
  assert.deepEqual([...encodePoint(fix)], [...sealedBytes], 'the two ends agree');
  assert.deepEqual(decodePoint(sealedBytes), pointRecord(fix));
});

test('decodePoint is total: junk reads as null', () => {
  const enc = (s) => new TextEncoder().encode(s);
  for (const junk of [null, undefined, 'x', [], {}, new Uint8Array(0), new Uint8Array([0xff, 0xfe]), enc('nope'),
    enc('{"lat":200,"lon":0,"at":1}'), enc('[1,2]'), new Uint8Array(5000)]) {
    assert.equal(decodePoint(junk), null);
  }
  assert.equal(encodePoint({ lat: 'x' }), null);
});

test('pointToken: [0-9a-z] of the asked length, skipping the biased bytes', () => {
  const t = pointToken(crypto.getRandomValues(new Uint8Array(32)), 8);
  assert.match(t, /^[0-9a-z]{8}$/);
  assert.equal(pointToken(new Uint8Array([0, 35, 36, 252, 255, 1, 2, 3, 4, 5]), 8), '0z012345');
  assert.equal(pointToken(new Uint8Array([252, 253, 254]), 8), null, 'ran out');
  assert.equal(pointToken('abc', 8), null);
  assert.equal(pointToken(new Uint8Array(20), 2).length, 6, 'clamped to 6');
});

/* ---------------- the grants: asked only on a parent's press ---------------- */

test('arming the location switch asks for the grant FIRST, and a refusal writes nothing', () => {
  const fn = block(APP, 'async function setLocArmed(');
  const off = block(fn, 'if (on !== true) {');
  assert.doesNotMatch(off, /locationRequest|notifyPermission/, 'turning it off asks for nothing');
  assert.match(off, /prefSet\(LOC_ARMED_PREF, '0'\)[\s\S]*return \{ armed: false \};/);
  const rest = fn.slice(fn.indexOf(off) + off.length);
  const ask = rest.indexOf('await locationRequest()');
  const refuse = rest.indexOf("if (!grant || grant.granted !== true) return { armed: false, refused: 'no-permission' };");
  const write = rest.indexOf("prefSet(LOC_ARMED_PREF, '1')");
  const arm = rest.indexOf('locArmed = true;');
  assert.ok(ask >= 0, 'arming no longer asks for the location grant');
  assert.ok(refuse > ask, 'a refusal is not answered right after the request');
  assert.ok(write > refuse && arm > refuse, 'the switch is armed before (or without) the grant');
  assert.match(rest, /return \{ armed: true \};/);
  assert.equal(count(codeOnly(APP), 'locationRequest('), 1, 'the grant is asked from setLocArmed only');
});

test('deps.notify.request is built from notifyPermission, and nothing asks for it at launch', () => {
  const deps = block(APP, 'function phase2PanelDeps(');
  assert.match(block(deps, 'notify: {'), /request: async \(\) => \{ const r = await notifyPermission\(\); return \{ granted: !!r && r\.granted === true \}; \}/);
  assert.equal(count(codeOnly(APP), 'notifyPermission('), 1, 'notifyPermission is called from deps.notify.request only');
  assert.doesNotMatch(block(APP, 'function initRemote('), /notifyPermission|locationRequest/);
});
