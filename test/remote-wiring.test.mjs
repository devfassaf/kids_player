// remote-wiring.test.mjs — the remote control's WIRING, pinned at source level (v1.2.0).
//
// The decisions of this feature are pure and node-tested (remotelogic / remotecrypto /
// rtdb / remote .test.mjs). What no node test can execute is the glue: app.js handing a
// command to the screen, the lifecycle edges that open and close the connection, the one
// module that may touch the family key. Each of those is a rule whose breakage shows up
// only on a child's tablet — so each is pinned here, and each test names the consequence.
//
// The rules these guards follow (every one is a trap this repo already fell into):
//   - COMMENT-STRIPPED source. The comments explain the rules in the rules' own words, and
//     a guard that fires on its explanation proves nothing.
//   - BRACE-BALANCED bodies, never a character window (the v1.0.76 handlerBody lesson).
//   - A lost anchor fails as "re-anchor this guard", not as a phantom regression.
//   - ORDER is compared between statements of ONE body; existence alone is not order.
//   - Every assertion was proven RED on a planted regression before it was trusted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, WANTS } from '../www/js/remotelogic.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const JS_DIR = join(ROOT, 'www', 'js');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const count = (s, re) => (s.match(re) || []).length;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}
const rel = (p) => relative(ROOT, p).replace(/\\/g, '/');
/** Every module of the app, comment-stripped. keys.local.js is the gitignored key file:
 *  it is not part of the repository and may not exist at all. */
const CODE = new Map(walk(JS_DIR).filter((p) => !p.endsWith('keys.local.js')).map((p) => [rel(p), stripComments(readFileSync(p, 'utf8'))]));
const code = (name) => {
  const c = CODE.get('www/js/' + name);
  assert.ok(typeof c === 'string', `lost www/js/${name} — re-anchor this guard`);
  return c;
};
const app = code('app.js');

/** The `{ … }` block that opens at the first `{` at or after `at`, brace-balanced. */
function block(src, at) {
  let i = src.indexOf('{', at);
  if (i < 0) return '';
  const start = i;
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(start, i + 1); }
  }
  return '';
}

/**
 * The body of the ONE function declared with `sig` (e.g. 'async function remotePlay(').
 * The parameter list is balanced FIRST — a default like `{ queued = false } = {}` carries
 * braces of its own, and the first `{` after the name is then not the body.
 */
function fnBody(src, sig, where = 'app.js') {
  const at = src.indexOf(sig);
  assert.ok(at >= 0, `${where}: lost the "${sig}" anchor — re-anchor this guard`);
  assert.equal(src.indexOf(sig, at + 1), -1, `${where}: "${sig}" is declared twice — which one runs?`);
  let i = at + sig.length - 1;
  assert.equal(src[i], '(', `${where}: the anchor "${sig}" must end at its parameter list`);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) break;
  }
  const body = block(src, i);
  assert.ok(body, `${where}: could not read the body of "${sig}"`);
  return body;
}

/** The body of `anchor` + `{ … }` for a registration such as `onAppPause(() => {`. */
function handlerBody(src, anchor, where = 'app.js') {
  const at = src.indexOf(anchor);
  assert.ok(at >= 0, `${where}: lost the "${anchor}" anchor — re-anchor this guard`);
  assert.ok(anchor.endsWith('{'), 'a handler anchor ends at its opening brace');
  const body = block(src, at + anchor.length - 1);
  assert.ok(body, `${where}: could not read the body of "${anchor}"`);
  return body;
}

/** Index of `needle` in `body`, asserted present. */
function at(body, needle, where, why) {
  const i = typeof needle === 'string' ? body.indexOf(needle) : body.search(needle);
  assert.ok(i >= 0, `${where}: ${why}`);
  return i;
}

/** Module specifiers a file imports — static and dynamic alike. */
function importsOf(src) {
  const out = new Set();
  for (const m of src.matchAll(/\bfrom\s*'([^']+)'/g)) out.add(m[1]);
  for (const m of src.matchAll(/\bimport\s*'([^']+)'/g)) out.add(m[1]);
  for (const m of src.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)) out.add(m[1]);
  return [...out].sort();
}

/* ------------------------------------------------------------------ the transport */

test('the transport is the WebView\'s own fetch: no bridge, no proxy, nothing riding along (v1.2.0)', () => {
  const rtdb = code('rtdb.js');
  // One import, the pure layer. platform.js would pull the Capacitor bridge into a module
  // that node runs against a real HTTP server in its tests — and would make "which fetch?"
  // a question again.
  assert.deepEqual(importsOf(rtdb), ['./remotelogic.js'],
    'rtdb.js imports something besides the pure layer — the transport must stay a plain-fetch module');
  // The dev proxy (/__proxy) forwards to arbitrary hosts and exists for the browser's CORS
  // only; a mailbox request through it would send every family's traffic via localhost.
  assert.doesNotMatch(rtdb, /__proxy|Capacitor|XMLHttpRequest|\bEventSource\b|corsFetch|httpGet/,
    'rtdb.js reaches the database through something other than fetch');
  // No cookie, no referrer, no cache: the request carries the envelope and nothing else.
  assert.equal(count(rtdb, /credentials: 'omit'/g), 2, 'a request (REST or stream) may carry credentials');
  assert.equal(count(rtdb, /referrerPolicy: 'no-referrer'/g), 2, 'a request (REST or stream) leaks the app\'s URL as a referrer');
  assert.equal(count(rtdb, /cache: 'no-store'/g), 2, 'a request (REST or stream) may be answered from a cache');
  // The ONLY header ever set is the stream's safelisted Accept. Any other header turns
  // every write into a CORS-preflighted request, which is exactly what the POST-override
  // route exists to avoid.
  assert.equal(count(rtdb, /\bheaders:/g), 1, 'a request sets headers beyond the stream\'s Accept');
  assert.match(rtdb, /headers: \{ Accept: 'text\/event-stream' \}/, 'the stream no longer asks for an event stream');
  assert.doesNotMatch(rtdb, /Authorization|auth=|access_token/, 'the transport sends a credential — the mailbox has none, by design');

  // …and the fetch it rides must be Chromium's. With CapacitorHttp enabled, window.fetch is
  // patched to a native bridge call that BUFFERS the whole response: a stream would never
  // deliver its first event.
  const cap = JSON.parse(read('capacitor.config.json'));
  assert.equal(cap.plugins && cap.plugins.CapacitorHttp && cap.plugins.CapacitorHttp.enabled, false,
    'CapacitorHttp is enabled — fetch is no longer the WebView\'s, and a live stream cannot stream');
  assert.equal(cap.server && cap.server.androidScheme, 'https',
    'the WebView origin left https — WebCrypto (crypto.subtle) exists only in a secure context');
});

test('the cipher has no fallback: WebCrypto AES-256-GCM bound to the node, or nothing (v1.2.0)', () => {
  const rc = code('remotecrypto.js');
  assert.deepEqual(importsOf(rc), [], 'remotecrypto.js imports something — a second implementation could ride in');
  // A "works everywhere" fallback is how a homemade cipher ships: Math.random for a nonce,
  // a JS AES for a WebView without WebCrypto. The answer to "no WebCrypto" is phase nocrypto.
  assert.doesNotMatch(rc, /Math\.random|\bxor\b|createCipher|CryptoJS|sjcl|forge\./i,
    'remotecrypto.js grew a non-WebCrypto path');
  // the AES key is derived NON-EXTRACTABLE: no code path can read it back out and store it
  assert.match(rc, /\{ name: 'AES-GCM', length: 256 \}, false, \['encrypt', 'decrypt'\]\)/,
    'the family\'s cipher key became extractable (or changed strength)');
  assert.match(rc, /importKey\('raw', b64uDecode\(familyKey\), 'HKDF', false,/,
    'the HKDF base key became extractable');
  assert.doesNotMatch(rc, /exportKey|wrapKey/, 'remotecrypto.js can export key material');
  // every seal draws a FRESH nonce from the CSPRNG — a counter or a reused one breaks GCM
  const seal = fnBody(rc, 'export async function seal(', 'remotecrypto.js');
  const nonceAt = at(seal, 'getRandomValues(nonce)', 'remotecrypto.js seal', 'the nonce is no longer drawn from the CSPRNG');
  assert.ok(nonceAt < at(seal, 'subtle.encrypt(', 'remotecrypto.js seal', 'seal no longer encrypts'),
    'remotecrypto.js seal: the nonce is drawn after the encryption that needs it');
  // the node's identity is authenticated on BOTH sides: sealed without it, an envelope
  // copied to another node (a command moved to another tablet) would still open
  for (const [name, fn] of [['seal', seal], ['open', fnBody(rc, 'export async function open(', 'remotecrypto.js')]]) {
    assert.match(fn, /additionalData: te\.encode\(String\(aad\)\), tagLength: 128/,
      `remotecrypto.js ${name}: the envelope is no longer bound to its node (AAD) with a full tag`);
  }
});

/* ------------------------------------------------------------------ the family key */

test('R6: the tablet samples its inbox by cadence on the polling fallback ONLY — a parent phone keeps POLL_MS — and every touch and foreground return reaches the engine', () => {
  const remote = code('remote.js');
  const host = code('remotehost.js');
  const app = code('app.js');
  const logic = code('remotelogic.js');
  // the cadence is ONE pure function of the touch time, the in-use read and the watch (no clock, no DOM)
  assert.match(logic, /export function cadenceFor\(\{ now, lastTouchAt, inUse, watched \} = \{\}\) \{/,
    'the cadence is the pure rule — a second copy in the engine would drift from the tested one');
  // the tick applies it to the CONTROLLED role only: a parent phone's inbox is what rings
  const tick = fnBody(remote, '\n  function tick(', 'remote.js');
  assert.match(tick, /if \(inbox && st\.role === 'controlled'\) \{/,
    'a parent phone is never slowed: its inbox is what rings for a call');
  assert.match(tick, /cadenceFor\(\{ now, lastTouchAt, inUse: !!inUse\(\), watched: !!leaseLive\(lease, serverNow\(\)\) \}\) === 'idle'/,
    'fed by the touch time, the in-use read and the parent\'s watch lease');
  assert.match(tick, /\} catch \{ idle = false; \}/, 'a throw in the read is "use" — the faster poll');
  assert.match(tick, /inbox\.setBaseGap\(idle \? IDLE_POLL_MS : POLL_MS\);/, 'the inbox gap follows the cadence');
  // the engine: a touch stamps the monotonic clock, and coming to the foreground is a touch
  assert.match(remote, /function touch\(\) \{ lastTouchAt = mono\(\); \}/, 'touch() stamps the monotonic clock');
  assert.match(fnBody(remote, '\n  function bringUp(', 'remote.js'), /lastTouchAt = mono\(\);/,
    'coming to the foreground is a touch: the tablet is in use for a while');
  // the engine API grew with the permanent service (v1.3.0): setScreen (the screen rule) and beat (the native heartbeat)
  assert.match(remote, /    init, setForeground, setScreen, beat, refreshKey, tick, touch,/, 'the touch is part of the engine API');
  // the flood's backoff is never lowered by the cadence, and a read that succeeds resets to the base gap
  assert.match(fnBody(remote, '\n    function setBaseGap(', 'remote.js'), /if \(!floodBacked\) pollGap = ms;/,
    'a flood backoff is kept: the cadence cannot undo the thinning of a flooded node');
  assert.match(remote, /      pollGap = baseGapMs;\n      floodBacked = false;/,
    'a read that succeeds resets to the base gap and clears the flood');
  // the host: the in-use read is synchronous, answers "in use" when unset, and the touch reaches the live engine
  assert.match(host, /inUse: \(\) => syncHook\('inUse', true\),/, 'unset means "in use" — the faster poll');
  assert.match(host, /export function remoteTouch\(\) \{\n  try \{ if \(engine\) engine\.touch\(\); \}/,
    'the touch reaches the live engine');
  // the app: every touch and key is a touch, and the in-use read is the one the engine asks
  assert.match(app, /function onUserInput\(e\) \{\n  remoteTouch\(\);/,
    'every touch and key reaches the engine from the one input handler');
  assert.match(app, /      appStatus: remoteAppStatus,\n      inUse: remoteInUse,/, 'the app hands its in-use read to the engine');
  assert.match(fnBody(app, 'function remoteInUse(', 'app.js'), /if \(st && st\.playing\) return true;/,
    'a video that is playing is use — the field is the one playbackState() really has');
  assert.match(fnBody(app, 'function remoteInUse(', 'app.js'),
    /return callActive\(\) \|\| isModalOpen\(\) \|\| peekCapture\.state\(\) === 'capturing' \|\| \[\.\.\.remoteHolds\]\.length > 0;/,
    'a call, a modal, a clip being recorded or a card on the screen is use — each one a child can see or hear');
});

test('a family key belongs to ONE Google account: one binding, written key-first, one door to the account (isolation, R7/R8)', () => {
  // The key is uploaded to the account's Drive document, and a device signed into ANOTHER account used to upload it
  // there. The binding (the account's permission id, hashed) travels with the key, is named in remotehost.js only,
  // and the account is asked for by the one Drive call in drive.js.
  for (const [file, src] of CODE) {
    if (file === 'www/js/remotehost.js') continue;
    assert.doesNotMatch(src, /\bOWNER_SETTING\b|'remoteOwner'/, `${file} names the key's binding — only remotehost.js may`);
  }
  const host = code('remotehost.js');
  assert.match(host, /export const OWNER_SETTING = 'remoteOwner';/, 'the binding setting was renamed — every device would read it as unclaimed');
  assert.equal(count(host, /putSetting\(ACCOUNT, OWNER_SETTING,/g), 4,
    'the binding is written in exactly four places: mint, rotate, switch off, and the claim of an unproven key');
  // a binding written over a foreign key would make that key this account's: the key is always written first
  const enable = fnBody(host, 'export async function enableRemote(', 'remotehost.js');
  assert.ok(enable.indexOf('putSetting(ACCOUNT, KEY_SETTING, key)') < enable.indexOf('putSetting(ACCOUNT, OWNER_SETTING, mine)'),
    'enableRemote writes the binding before the key');
  const rotate = fnBody(host, 'export async function rotateRemoteKey(', 'remotehost.js');
  assert.ok(rotate.indexOf('putSetting(ACCOUNT, KEY_SETTING, key)') < rotate.indexOf('putSetting(ACCOUNT, OWNER_SETTING, mine)'),
    'rotate writes the binding before the key');
  // the account is named ONCE, by the one Drive call; no other module asks Drive who the account is
  const drive = code('drive.js');
  assert.equal(count(drive, /about\?fields=user\(permissionId\)/g), 1, 'the permission id is read in exactly one place');
  for (const [file, src] of CODE) {
    if (file === 'www/js/drive.js') continue;
    assert.doesNotMatch(src, /\/about\?fields=|user\(permissionId\)/, `${file} asks Drive which account this is — only drive.js may`);
  }
  // a push consults the family-key guard BEFORE it merges or uploads anything, and decides the forced read first
  const push = fnBody(drive, 'export async function pushDrive(', 'drive.js');
  const guard = push.indexOf('fam.filterFamilySettings(');
  assert.ok(guard > 0, 'pushDrive no longer runs the family-key guard');
  assert.ok(guard < push.indexOf('mergeDbFiles(localDoc, remoteRead.doc)'), 'the guard runs after the merge — a withheld key would already be uploaded');
  assert.ok(push.indexOf('fam.familyKeyNeedsRemote()') < push.indexOf('readDbFile(token, fileId)'), 'the forced read is decided after the document is read');
  // a key whose owner is unproven or foreign is never uploaded past a document that could not be read
  const abort = push.indexOf('if (fileId && settingsNeedRemote && !haveRemote) {');
  assert.ok(abort > 0, 'pushDrive no longer refuses to upload past an unreadable account document');
  assert.ok(abort < push.indexOf('fam.filterFamilySettings('), 'the refusal comes AFTER the guard that withholds the key');
  assert.match(push.slice(abort, abort + 200), /patchDriveMeta\(\{ pendingPush: true \}\);\s*return \{ ok: false, error: 'remote-unreadable:settings' \};/,
    'the refusal must keep the push pending and say why');
  // the owner of the account is asked for ONCE per token: a changed token (a re-authorization) is never answered from the old one
  assert.match(drive, /if \(permissionIdCache\.token === token\) return permissionIdCache\.id;/,
    'the account id is cached without the token it belongs to');
  // the device tells the host which account it is signed into — through the one hook app.js hands over
  const app = code('app.js');
  assert.match(app, /accountId: \(\) => import\('\.\/drive\.js'\)\.then\(\(m\) => m\.accountPermissionId\(\)\),/,
    'app.js no longer names the signed-in account to the host');
});

test('the family key is named in ONE module and can leave the device by ONE door (v1.2.0)', () => {
  // The key IS the family: whoever holds it may command every tablet. It is a synced
  // setting, so its one door out is the Drive document. Everything else that serializes
  // app state — the links export, the snapshot file a parent can SHARE — must be unable to
  // carry it, and the cheapest way to keep that true is that nothing else can even name it.
  for (const [file, src] of CODE) {
    if (file === 'www/js/remotehost.js') continue;
    assert.doesNotMatch(src, /\bremoteKey\b|\bKEY_SETTING\b/, `${file} names the family key — only remotehost.js may`);
  }
  const host = code('remotehost.js');
  assert.match(host, /export const KEY_SETTING = 'remoteKey';/, 'the family key setting was renamed — every device on the old name is cut off');
  // written in exactly three places: mint (enable), rotate, and switch off
  assert.equal(count(host, /putSetting\(ACCOUNT, KEY_SETTING,/g), 3,
    'the family key is written somewhere other than enable / rotate / disable');
  // a rotation or a first mint may only follow a backup that was READ: a second key minted
  // beside an unseen one splits the family into two mailboxes that never meet
  const enable = fnBody(host, 'export async function enableRemote(', 'remotehost.js');
  assert.ok(at(enable, "callHook('pullBackup'", 'enableRemote', 'the switch no longer reads the backup first')
    < at(enable, 'putSetting(ACCOUNT, KEY_SETTING, key)', 'enableRemote', 'the switch no longer mints a key'),
    'enableRemote mints a key before it read the backup');
  assert.match(enable, /if \(plan === 'need-backup' \|\| plan === 'retry'\) return \{ ok: false, reason: plan \};/,
    'enableRemote mints a key with no backup, or after a backup read that failed');
  const rotate = fnBody(host, 'export async function rotateRemoteKey(', 'remotehost.js');
  assert.match(rotate, /if \(!b \|\| b\.on !== true\) return \{ ok: false, reason: 'need-backup' \};\s*if \(b\.ok !== true\) return \{ ok: false, reason: 'retry' \};/,
    'rotateRemoteKey replaces the key without a backup that was read');
  // v1.3.1, review item 12: the NEW key is stored first, and only then is the OLD mailbox emptied, by the key it
  // was built under (`previous`): the engine follows the key setting as soon as it is stored
  assert.ok(at(rotate, 'putSetting(ACCOUNT, KEY_SETTING, key)', 'rotateRemoteKey', 'rotate no longer stores the new key')
    < at(rotate, 'e.wipeFamily(previous)', 'rotateRemoteKey', 'the old mailbox is no longer emptied by the key it was built under'),
    'rotateRemoteKey stores the new key before it empties the old mailbox');

  // Whole-store readers: every one of them is a place the key could leave from.
  const readers = [...CODE].filter(([, src]) => /\bgetAllSettings(?:Strict)?\(/.test(src)).map(([file]) => file).sort();
  assert.deepEqual(readers, ['www/js/drive.js', 'www/js/pin.js', 'www/js/settings.js'],
    'a new module reads the WHOLE settings store — it can serialize the family key');
  for (const file of ['snapshot.js', 'linksfile.js']) {
    // …nor borrow the Drive document's builder, which carries the settings whole
    assert.doesNotMatch(code(file), /settings\.js|remotehost\.js|getSetting|getAllSettings|buildLocalDoc|serializeDb/,
      `${file} can read settings — a shared file could carry the family key`);
  }
  // the engine holds the key in a closure and persists only a TAG of the mailbox address
  const engine = code('remote.js');
  assert.match(engine, /const tag = d\.fid\.slice\(0, 16\);/, 'the engine remembers its family by something other than the short tag');
  assert.doesNotMatch(engine, /store\.set\([^)]*(familyKey|encKey|\bkey\b)/, 'the engine writes key material to storage');
  assert.doesNotMatch(fnBody(engine, 'function normalizeState(', 'remote.js'), /familyKey|encKey|fid:/,
    'the engine\'s persisted state grew a field for key material');
});

test('what could not be READ is never taken for empty: the identity, the key, the windows, the address (v1.2.0)', () => {
  // Every one of these reads goes through the native bridge, and a bridge that is not
  // ready THROWS. Swallowed, the failure reads as "nothing stored" — and the engine, told
  // there is nothing, acts on it: a second device identity is minted beside the real one
  // (two "Tablet" rows on the phone, the old one deaf), a second family key beside the
  // real one (two mailboxes that never meet), a running session is torn down and its
  // traces deleted as if the family had switched the feature off. The engine's own half
  // of the rule is behaviour and is tested as behaviour (remote.test.mjs, section 6);
  // this is the half node cannot run — what the host hands it.
  const host = code('remotehost.js');
  const get = fnBody(host, 'async get(', 'remotehost.js store');
  assert.match(get, /^\{\s*const v = await prefGet\(key\);\s*if \(!v\) return null;\s*try \{ return JSON\.parse\(v\); \} catch \{ return null; \}\s*\}$/,
    'remotehost.js: the engine\'s store swallows a read that FAILED (or no longer forgives one that does not parse) — an unreadable store is not an empty one');
  const set = fnBody(host, 'async set(', 'remotehost.js store');
  assert.match(set, /^\{\s*try \{ await prefSet\(key, JSON\.stringify\(value\)\); \} catch \{\s*\}\s*\}$/,
    'remotehost.js: a failed WRITE of the engine\'s state can now throw into the engine');

  // The family key is judged by keyVerdict (the account it belongs to is part of the judgement), and readKey
  // is a thin verdict on top of it: the STRICT read lives in keyVerdict, and readKey may not swallow a failure.
  const readKey = fnBody(host, 'async function readKey(', 'remotehost.js');
  assert.match(readKey, /await keyVerdict\(\)/, 'remotehost.js: readKey must judge the key through keyVerdict');
  assert.match(readKey, /throw new Error\('account-unknown'\)/, 'remotehost.js: an account that cannot be named must REJECT, never read as "no key"');
  assert.doesNotMatch(readKey, /\bcatch\b|\bgetSetting\(/, 'remotehost.js: readKey swallows the failure it exists to report');
  const verdictOf = fnBody(host, 'async function keyVerdict(', 'remotehost.js');
  assert.match(verdictOf, /await getSettingStrict\(ACCOUNT, KEY_SETTING, ''\)/,
    'remotehost.js: the family key is read through the forgiving read — "could not read" becomes "no key", and the session is wiped');
  assert.match(verdictOf, /await getSettingStrict\(ACCOUNT, OWNER_SETTING, ''\)/, 'remotehost.js: the owner binding is read through the forgiving read');
  assert.doesNotMatch(verdictOf, /\bcatch\b|\bgetSetting\(/, 'remotehost.js: keyVerdict swallows the failure it exists to report');
  assert.match(host, /\breadFamilyKey: readKey,/, 'the engine is handed some other reader of the family key');
  assert.match(host, /\breadDedup: \(\) => getSettingStrict\(ACCOUNT, DEDUP_SETTING, ''\),/,
    'the engine reads the "same press" windows through the forgiving read — one failed read resets every window to its default');

  // "is there a key already?" must be ANSWERED before one is minted
  const enable = fnBody(host, 'export async function enableRemote(', 'remotehost.js');
  const asked = at(enable, /try \{ kv = await keyVerdict\(\); \} catch \{ return \{ ok: false, reason: 'retry' \}; \}/, 'enableRemote',
    'a key store that could not be read no longer stops the switch — a second family key is minted beside the unseen one');
  const planned = at(enable, 'enablePlan({ hasKey,', 'enableRemote', 'the plan no longer rests on the key that was read');
  assert.ok(asked < planned && planned < at(enable, 'putSetting(ACCOUNT, KEY_SETTING, key)', 'enableRemote', 'lost the mint'),
    'enableRemote plans, or mints, before it knows whether a key exists');

  // the database address: a running engine is never rebuilt because a read failed
  const strict = fnBody(host, 'async function resolveDbUrlStrict(', 'remotehost.js');
  assert.match(strict, /^\{\s*const own = normalizeDbUrl\(await getSettingStrict\(ACCOUNT, URL_SETTING, ''\)\);/,
    'remotehost.js: the strict address read forgives a failed read');
  const build = fnBody(host, 'function build(', 'remotehost.js');
  const tried = at(build, 'try { url = await resolveDbUrlStrict(); } catch {', 'build', 'the engine is built on the forgiving address read');
  // v1.3.1 (review item 12): an address that could not be read builds NOTHING — with an engine running, and without one
  // (the build's own database would stand in for a family address nobody could read). This replaces the v1.2.0 rule
  // that let a rebuild without an engine fall back to the build's database.
  assert.match(block(build, tried + 'try { url = await resolveDbUrlStrict(); } catch '.length), /^\{\s*return engine;\s*\}$/,
    'remotehost.js: an address that could not be read falls back to the build\'s own database — the family could be split onto a second mailbox');
  // …and what a parent TYPED is judged by the pure rule (rtdb.typedDbUrl), never here: a
  // field cleared down to one stray space is "back to the build's own database", and only
  // node's test of that rule can show it — a test that clears this address through the
  // host would run the engine on the build's own, real, database
  const typed = fnBody(host, 'export async function writeRemoteDbUrl(', 'remotehost.js');
  assert.match(typed, /^\{\s*const want = typedDbUrl\(raw\);\s*if \(!want\.ok\) return \{ ok: false, reason: 'bad' \};\s*await putSetting\(ACCOUNT, URL_SETTING, want\.url\);/,
    'remotehost.js: a typed database address is judged in the host again — a field left holding one space reads "not a usable address" instead of going back to the build\'s own');

  // the network came back: the engine is nudged — and only an engine that exists
  const online = handlerBody(host, "window.addEventListener('online', () => {", 'remotehost.js');
  assert.match(online, /if \(engine\) engine\.kick\(\);/, 'remotehost.js: the "online" event no longer cuts the backoff short');
  assert.doesNotMatch(online, /\bbuild\(|\bremote\(|\bremoteRefresh\(/,
    'remotehost.js: the "online" event BUILDS an engine — a device where remote control never ran opens a connection');

  // …and the whole settings DOCUMENT, wherever something ACTS on it. The family key lives
  // there beside the parent code, and three places decide on the strength of "this is
  // everything": the Drive push (a backup built from "no settings" carries neither), the
  // Drive apply (a pull merged into "nothing" puts a peer's older answers over this
  // device's newer ones — a key the parent has just replaced comes back), and the parent
  // gate ("no code is set" is what offers the setup flow to whoever holds the tablet).
  const settings = code('settings.js');
  assert.match(fnBody(settings, 'export async function getAllSettingsStrict(', 'settings.js'), /^\{\s*return loadSettingsDoc\(\);\s*\}$/,
    'settings.js: the strict whole-document read forgives a failed read');
  // v1.3.1: the read-modify-write lives in the queue, and the queue reads STRICTLY (putSetting asks the queue — pinned further down)
  assert.match(fnBody(settings, 'export function updateSettings(', 'settings.js'), /const doc = await loadSettingsDoc\(\);/,
    'settings.js: a setting is written over a document read through the forgiving read — one failed read, and the write replaces EVERY setting with one');
  const drive = code('drive.js');
  assert.doesNotMatch(drive, /\bgetAllSettings\(/,
    'drive.js reads the settings through the forgiving read — a store that could not be read is uploaded, or merged into, as an empty one');
  // one strict read left in drive.js: the push's. The pull reads and writes INSIDE the settings queue (v1.3.1)
  assert.equal(count(drive, /\bgetAllSettingsStrict\(\)/g), 1, 'drive.js: the strict settings read gained a caller, or lost one (the push; the pull merges through updateSettings)');
  assert.match(fnBody(drive, 'async function buildLocalDoc(', 'drive.js'), /\bsettings: await getAllSettingsStrict\(\),/,
    'drive.js: the Drive document is built from settings read some other way');
  assert.match(fnBody(drive, 'async function applyRemoteDoc(', 'drive.js'),
    /if \(doc\.settings\) await updateSettings\(\(local\) => mergeSettings\(local, doc\.settings\)\);/,
    'drive.js: a pulled document is merged into settings read and written in two steps — a write that lands between them is erased (review item 2)');
  const gate = code('pin.js');
  assert.doesNotMatch(gate, /\bgetAllSettings\(|\bgetSetting\(/,
    'pin.js: the parent code is read through a forgiving read — "could not read" becomes "no code", and the gate offers to choose one');
  assert.match(fnBody(gate, 'async function storedHash(', 'pin.js'), /^\{\s*const all = await getAllSettingsStrict\(\);/,
    'pin.js: storedHash no longer reads the store strictly');
  // Every DOOR asks the one question that fails shut (pin.test.mjs runs it): app.js cannot
  // even name hasPin, so no door can take "could not read" for "no code" and offer SETUP.
  // The only pads opened on 'setup' outright are the two ends of the 24-hour recovery.
  assert.doesNotMatch(app, /\bhasPin\b/, 'app.js asks hasPin() itself — a door that offers to CHOOSE a parent code when the store could not be read');
  assert.equal(count(app, /\bstartPin\(await pinGateMode\(\)/g), 12, 'a parent-code door was added or removed — every one opens on pinGateMode()');
  assert.equal(count(app, /\bstartPin\(/g), 15, 'the PIN pad is opened from somewhere new (12 doors, the two recovery resets, and its own declaration)');
  assert.equal(count(app, /\bstartPin\('setup'/g), 2, 'a door opens the SETUP pad outright — only the 24-hour recovery may');
  // …and the pad itself: a store that fails UNDER it decides nothing, and says so
  const done = fnBody(app, 'async function onPinComplete(');
  assert.match(done, /try \{ ok = await verifyPin\(pinBuffer\); \} catch \{ pinStoreFailed\('[^']+'\); return; \}\s*if \(ok\) \{ consumePinDone\(true\); pinOnSuccess\(\); \}/,
    'the pad lets a failed read of the parent code through, or strands the pad on it');
  assert.match(done, /try \{ await setPin\(pinBuffer\); \} catch \{ pinStoreFailed\('[^']+'\); return; \}\s*consumePinDone\(true\); pinOnSuccess\(\);/,
    'a parent code that could not be SAVED opens the door as if it had been');
  assert.equal(count(app, /\bverifyPin\(/g), 1, 'the parent code is checked somewhere other than the pad');
  assert.equal(count(app, /\bsetPin\(/g), 1, 'the parent code is written somewhere other than the pad');
  // …and an unlock is never missing: the pad's default is the parent screen (its declaration
  // says so), and a door that hands over anything but a function gets that default — the one
  // way left to strand the pad is "pinOnSuccess is not a function" on the correct code
  assert.match(app, /let pinOnSuccess = enterParent;/, 'the pad has no default unlock before its first door opens it');
  assert.match(fnBody(app, 'function startPin('), /pinOnSuccess = typeof onSuccess === 'function' \? onSuccess : enterParent;/,
    'a door hands the pad an unlock that is not a function');
  const failed = fnBody(app, 'function pinStoreFailed(');
  assert.match(failed, /^\{\s*pinBuffer = '';/, 'a failed check leaves the digits in the pad — it accepts no further key');
  assert.doesNotMatch(failed, /pinOnSuccess|consumePinDone/, 'a store failure under the pad resolves the gate');
});

/* ------------------------------------------------------------------ nothing covert */

test('the app itself captures NOTHING outside peek.js — and the one door to the phone\'s own camera app is a parent\'s hand, never a command (v1.2.0)', () => {
  // The standing promise of this feature is that it contains no way to watch or listen to
  // a child — not "the command is refused", but "the capability does not exist". A capture
  // API anywhere in the app is the first half of a covert one. If an OVERT, on-device-
  // consented capture is ever added, this guard is reshaped deliberately — to one named
  // module behind a non-defeatable indicator — and never loosened to a list of exceptions.
  const CAPTURE = /getUserMedia|mediaDevices|MediaRecorder|getDisplayMedia|ImageCapture|RTCPeerConnection|geolocation|watchPosition|getCurrentPosition/;
  // RESHAPED ON PURPOSE for the overt peek (docs/REMOTE_CONTROL.md §14.2): exactly ONE module
  // may name a capture or peer-connection API — www/js/peek.js — and this guard names it. It
  // is never a list of exceptions: every other module is still checked, and the one module may
  // not name a screen, an image or a location API. Only app.js may import it.
  const PEEK_MODULE = 'www/js/peek.js';
  for (const [file, src] of CODE) {
    if (file === PEEK_MODULE) continue;
    assert.doesNotMatch(src, CAPTURE, `${file} uses a capture / location / peer-connection API`);
  }
  assert.match(CODE.get(PEEK_MODULE), /getUserMedia/, 'the one capture module no longer captures — the reshape must follow the code');
  assert.doesNotMatch(CODE.get(PEEK_MODULE), /getDisplayMedia|ImageCapture|geolocation|watchPosition|getCurrentPosition/,
    `${PEEK_MODULE} names a screen, image or location API`);
  for (const [file, src] of CODE) {
    if (file === 'www/js/app.js' || file === PEEK_MODULE) continue;
    assert.equal(importsOf(src).some((spec) => spec.endsWith('peek.js')), false, `${file} imports the capture module — only app.js builds it`);
  }
  // RESHAPED ONCE, DELIBERATELY, for "a recorded message from the parent": the page holds
  // exactly ONE `capture` attribute. It is not capture BY THE APP — no script above can open
  // a lens. It asks the SYSTEM for the phone's own camera app, which records with its own
  // shutter and its own indicator in the hands of whoever is holding the phone, and hands
  // back a finished file. (The overt peek is the one capture BY THE APP, and it lives in
  // www/js/peek.js alone — see the guard above; test/remote-native.test.mjs pins the
  // manifest's nine.) This is that one tag, whole:
  const html = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');
  const tags = html.match(/<[a-zA-Z][^<>]*>/g) || [];
  assert.deepEqual(tags.filter((t) => /\scapture(=|\s|\/|>)/.test(t)),
    ['<input id="rc-media-cam" type="file" accept="video/*" capture="user" class="hidden" />'],
    'the page\'s capture inputs changed — exactly one, for a VIDEO a parent records in the phone\'s own camera app');
  assert.equal(count(html, /\scapture(=|\s|\/|>)/g), 1, 'a capture attribute outside a tag this guard can read');
  // every file picker of the page, by name: a fifth is a new way for bytes to enter the app
  assert.deepEqual(tags.filter((t) => /^<input\b/.test(t) && /\stype="file"/.test(t)).map((t) => (/\sid="([^"]+)"/.exec(t) || [])[1]),
    ['import-file', 'links-file', 'rc-media-file', 'rc-media-cam'], 'the page\'s file pickers changed');
  assert.doesNotMatch(html, /\ballow="[^"]*(camera|microphone|geolocation|display-capture)/,
    'the page grants an embedded frame the camera, microphone, location or screen');
  // …and script can make no second door: no capture attribute, no file input of its own
  for (const [file, src] of CODE) {
    assert.doesNotMatch(src, /setAttribute\(\s*['"`]capture['"`]|\.capture\s*=(?!=)|\bcapture\s*:\s*['"`]/, `${file} gives an element a capture attribute`);
    assert.doesNotMatch(src, /\.type\s*=\s*['"`]file['"`]|setAttribute\(\s*['"`]type['"`]\s*,\s*['"`]file['"`]/,
      `${file} builds a file input in script — the page's four are the whole list`);
  }
  // the tab's h() helper writes ANY key of its props as an attribute, so there the word itself is banned
  assert.doesNotMatch(code('ui/remotepanel.js'), /capture/i, 'the parent tab names a capture attribute — its h() helper would write it onto an element');
  // WHOSE HAND: the camera input is clicked in ONE place — the picker the parent's tab is
  // handed — and nothing a command runs can reach it. A phone cannot make a tablet open a camera.
  const picker = fnBody(app, 'function remotePickMedia(');
  assert.equal(count(picker, /\$\('rc-media-cam'\)\.click\(\)/g), 1, 'the picker no longer opens the camera app');
  assert.equal(count(app, /rc-media-cam/g), 2, 'the camera input is named outside the picker and its one listener');
  assert.equal(count(app, /\.click\(\)/g) - count(app.replace(picker, ''), /\.click\(\)/g), 2, 'the picker clicks something besides its two inputs');
  assert.equal(count(app, /\bremotePickMedia\b/g), 2, 'the picker is reachable from somewhere besides the parent tab\'s own dependency');
  for (const [file, src] of CODE) {
    if (file !== 'www/js/app.js') assert.doesNotMatch(src, /rc-media-(cam|file)/, `${file} reaches for the recorded-message pickers`);
  }
  // …and the protocol has no verb for it. The catalog is the whitelist: a type that is not
  // in it is refused by the engine before any app code runs. (`media` SHOWS a recording a
  // parent made; it records nothing.)
  assert.deepEqual(Object.keys(COMMANDS).sort(),
    // v1.3.0 — the three new verbs, each a product decision (docs/REMOTE_CONTROL.md §14.3–§14.4):
    // `call` (the live video call), `screen` (the device-admin screen-off), `locate` (the location read)
    // v1.3.2 — `look` (a parent changes the filter or the symbol avatar of a call's picture on this device;
    // docs/REMOTE_CONTROL.md §14.4): a new verb, refused under every lock. It is in the catalog as approved on
    // 27.12.2026; the catalog review of the verb is still open.
    ['call', 'exit', 'home', 'locate', 'look', 'media', 'next', 'pause', 'peek', 'ping', 'play', 'profile', 'refresh', 'rename', 'resume', 'ring', 'say', 'screen', 'stop', 'volume'],
    'the command catalog changed — a new verb is a new thing a phone can do to a child\'s tablet, and belongs in a review');
  // `fx` (v1.3.2, REMOTE_CONTROL.md §14.4b): the device's call-effects switch — a standing request added to the catalog
  // by the change that introduced it, pinned here so that a further addition is a visible review item again
  assert.deepEqual(Object.keys(WANTS).sort(), ['contain', 'dim', 'fx', 'lock', 'volmax'],
    'the desired-state catalog changed — a new standing restriction belongs in a review');
  assert.ok(Object.isFrozen(COMMANDS) && Object.isFrozen(WANTS), 'a catalog can be extended at runtime');
});

/* ------------------------------------------------------------------ import discipline */

test('the engine and the pure layer stay node-testable, and there is ONE engine (v1.2.0)', () => {
  assert.deepEqual(importsOf(code('remotelogic.js')), [], 'remotelogic.js imports something — the pure layer must import nothing');
  const engine = code('remote.js');
  assert.deepEqual(importsOf(engine), ['./remotecrypto.js', './remotelogic.js'],
    'remote.js imports beyond the pure layer and the cipher — the engine is tested in node against an in-process database');
  // everything the engine touches is INJECTED (net, store, clock, timers): a direct reach
  // for the page would run in the browser and silently not in its tests
  assert.doesNotMatch(engine, /\bdocument\.|\bwindow\.|localStorage|\bnavigator\.|globalThis\.fetch|\bfetch\(/,
    'remote.js reaches for the page or the network directly instead of its injected dependencies');
  const host = code('remotehost.js');
  assert.doesNotMatch(importsOf(host).join(' '), /app\.js|\/ui\//, 'remotehost.js imports the app or a view — an import cycle');
  // ONE engine: a second createRemote / createRtdb caller is a second device identity on
  // the same tablet, answering every command twice
  for (const [file, src] of CODE) {
    const imports = importsOf(src).map((spec) => spec.split('/').pop());
    if (file !== 'www/js/remotehost.js') {
      assert.equal(imports.includes('remote.js') || imports.includes('rtdb.js'), false,
        `${file} imports the engine or the transport — only remotehost.js may`);
    }
    if (file !== 'www/js/remotehost.js' && file !== 'www/js/remote.js') {
      assert.equal(imports.includes('remotecrypto.js'), false, `${file} imports the cipher — only the engine and its host may`);
    }
    if (file !== 'www/js/app.js') {
      assert.equal(imports.includes('remotepanel.js'), false, `${file} imports the parent tab — only app.js mounts it`);
    }
  }
  assert.equal(count(host, /\bcreateRemote\(/g), 1, 'remotehost.js builds the engine in more than one place');
});

test('the parent tab builds its DOM by hand, only READS the library, and says only what the pure layer wrote (v1.2.0)', () => {
  const panel = code('ui/remotepanel.js');
  // v1.3.0: locationlogic.js (the map link and the history rows) and wakesettings.js (the relay
  // address's shape) are PURE — no DOM, no network, no device — so the tab may read them.
  // v1.3.2: selfchecklogic.js is PURE too (the self-check's judgement and report: no DOM, no device, no network).
  // v1.3.2: callfx.js is PURE too (the look's names and labels: data only, it imports nothing), so the tab may read the
  // looks it sends — the same tables the tablet reads, so a filter or a symbol cannot be named differently on the phone.
  assert.deepEqual(importsOf(panel), ['../callfx.js', '../db.js', '../locationlogic.js', '../medialogic.js', '../remotehost.js', '../remotelogic.js', '../search.js', '../selfchecklogic.js', '../wakesettings.js', './dom.js', './modal.js', './toast.js'],
    'the parent tab imports a module outside its lane (app.js is a cycle; platform.js would let a view drive the device; ' +
    'drivemedia.js would let it talk to Drive — it is HANDED its three verbs)');
  // A device's NAME, a video's TITLE and a child's message come from other devices: as
  // text nodes they are text; through innerHTML they are markup, on the parent's screen.
  assert.doesNotMatch(panel, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.setHTML\(/,
    'the parent tab writes HTML — a device name is attacker-reachable text and must stay a text node');
  // the play picker searches the phone's own copy of the library, and the site lock's picker
  // lists the profile's approved sites from it: they READ, and never write
  const dbCalls = [...new Set([...panel.matchAll(/\bdb\.(\w+)\(/g)].map((m) => m[1]))].sort();
  assert.deepEqual(dbCalls, ['dataVersion', 'getSources', 'listSiteEntries', 'loadMergeIndex', 'profScope'],
    'the parent tab calls a db function that is not one of its READS');
  // everything it does to another device goes through the engine's two verbs
  assert.doesNotMatch(panel, /\bnet\.|createRtdb|createRemote|\bfetch\(/, 'the parent tab talks to the database itself');
  // while hidden it must not hold the family view open: a tablet nobody looks at publishes nothing
  const hide = fnBody(panel, 'function hidePanel(', 'remotepanel.js');
  assert.match(hide, /remoteWatch\(false\)/, 'leaving the tab no longer stops watching — every tablet keeps publishing for a closed screen');
  const show = fnBody(panel, 'async function showPanel(', 'remotepanel.js');
  const readAt = at(show, 'await readHeld();', 'showPanel', 'lost the read that the visibility re-check follows');
  const recheck = show.indexOf('if (!visible) return;', readAt);
  assert.ok(recheck > readAt && recheck < at(show, 'remoteWatch(true)', 'showPanel', 'the tab no longer starts watching'),
    'showPanel switches watching ON after the tab was already left (the re-check after its await is gone)');
  // an answer to a press belongs to the visit it was pressed in
  assert.match(hide, /for \(const c of cards\.values\(\)\) \{ c\.note = null; c\.lastCmd = null; \}\s*setMsg\(els\.notice, null\);/,
    'a stale "done ✓✓" is still on the card when the tab is opened an hour later');
  // …and so do the two answers that sit in the advanced section, which were left on
  assert.match(hide, /setMsg\(els\.notice, null\);\s*setMsg\(els\.urlMsg, null\);\s*setMsg\(els\.dedupMsg, null\);/,
    'remotepanel.js: an advanced section left open still shows the answer to a save made an hour ago');
  // ONE database address, two fields for it (the setup box, "our own database"): one answer
  // on screen, and the advanced form shows what is stored — whichever field stored it.
  // Found by hand: "the address was removed" stayed beside "saved", over a field still empty.
  const saveUrl = fnBody(panel, 'async function saveUrl(', 'remotepanel.js');
  assert.match(saveUrl, /^\{\s*if \(!urlReadOk\) \{ setMsg\(line, \{ text: '[^']*', kind: 'err' \}\); return; \}\s*const answer = urlResultText\(await writeRemoteDbUrl\(input\.value\)\);\s*urlEngine = remoteNow\(\);\s*setMsg\(els\.notice, null\);\s*setMsg\(els\.urlMsg, null\);\s*setMsg\(line, answer\);\s*(?:await )?loadUrl\(\);\s*\}$/,
    'remotepanel.js: an address saved in one field leaves the other field\'s older answer — or its stale value — on the screen, or loses its own answer to the next repaint');
  assert.equal(count(panel, /\bwriteRemoteDbUrl\(/g), 1,
    'remotepanel.js: a database address is stored outside saveUrl — its answer would not replace the other field\'s');
  assert.match(panel, /run\(urlSave, \(\) => saveUrl\(els\.urlInput, els\.urlMsg\)\)/,
    'remotepanel.js: the advanced address field no longer saves its own value and answers on the line beside it');
  assert.match(panel, /run\(setupUrlSave, \(\) => saveUrl\(els\.setupUrlInput, els\.notice\)\)/,
    'remotepanel.js: the setup box no longer saves its own value and answers on the tab\'s notice line');
  // a form that shows old values writes old values back: both are read again with every
  // visit — ONCE, when it starts (a read on a timer would take unsaved edits away)
  assert.match(fnBody(panel, 'function reloadForms(', 'remotepanel.js'), /^\{\s*loadDedup\(\)\.catch\(\(\) => \{\}\);\s*loadUrl\(\)\.catch\(\(\) => \{\}\);\s*\}$/,
    'remotepanel.js: a visit no longer reads both advanced forms again');
  assert.match(show, /\}, CLOCK_TICK_MS\);\s*reloadForms\(\);\s*\}\s*paint\(\);/,
    'remotepanel.js: the advanced forms are not read again when a visit starts — a stale address can be saved back over the family\'s');
  assert.equal(count(panel, /\breloadForms\(/g), 2, 'remotepanel.js: the advanced forms are read again somewhere other than the start of a visit');
  // …and the ADDRESS form follows the address mid-visit too: a backup pull can land under an
  // open tab (the parent screen is where a parent comes back TO from the phone, v1.0.49), and
  // the host builds a new engine for exactly one reason — the address changed. The answer
  // given about the address before it goes with it; a save of this tab's own names its
  // engine itself (saveUrl, above), so that its answer is not taken for an old one.
  assert.match(fnBody(panel, 'function paint(', 'remotepanel.js'),
    /const e = remoteNow\(\);[^]*?if \(e !== urlEngine\) \{ urlEngine = e; setMsg\(els\.urlMsg, null\); loadUrl\(\)\.catch\(\(\) => \{\}\); \}/,
    'remotepanel.js: an address that changed under an open tab leaves the address form showing — and offering to save — the old one, or the answer that was given about it');
  assert.equal(count(panel, /\burlEngine\b/g), 4,
    'remotepanel.js: the engine the address form was read under is written somewhere else — the form would be read again and again, over what is being typed');
  // each form has its own short list of moments it is read at; a new one is a decision
  assert.equal(count(panel, /\bloadUrl\(/g), 5, 'remotepanel.js: the address form is read at a new moment — if that is a timer, it takes away what is being typed');
  assert.equal(count(panel, /\bloadDedup\(/g), 4, 'remotepanel.js: the windows form is read at a new moment — if that is a timer, it takes away what is being typed');
  // an answer inside a section that is not on the screen is not kept for the day it returns
  assert.match(fnBody(panel, 'function paintAdvanced(', 'remotepanel.js'),
    /const shown = s\.phase === 'off' \|\| s\.phase === 'ready';\s*showIf\(els\.adv, shown\);\s*if \(!shown\) \{ setMsg\(els\.urlMsg, null\); setMsg\(els\.dedupMsg, null\); \}/,
    'remotepanel.js: the advanced section comes back showing an answer it was given before it left the screen');
  // focus is not an edit: the field is left alone only while it holds something TYPED into it
  assert.match(fnBody(panel, 'async function loadUrl(', 'remotepanel.js'),
    /const own = u\.own \|\| '';\s*if \(document\.activeElement !== els\.urlInput \|\| els\.urlInput\.value === urlLoaded\) \{ els\.urlInput\.value = own; urlLoaded = own; \}/,
    'remotepanel.js: the address field no longer tells a typed address from the one it was given — a field that was only tapped keeps an address the family has left, or an edit is taken away');
  assert.equal(count(panel, /\burlLoaded\b/g), 3,
    'remotepanel.js: what the address field was last given is written somewhere else — an edit would pass for an untouched field');
  // a store that could not be READ is not an empty address (pre-release review): the form says so, keeps what it shows, and
  // refuses a save until a read has answered — a blank form saved would move the whole family to the build's database
  assert.match(fnBody(panel, 'async function loadUrl(', 'remotepanel.js'),
    /let u;\s*try \{ u = await readRemoteDbUrl\(\); \} catch \{\s*urlReadOk = false;[^]*?return;\s*\}\s*urlReadOk = true;\s*const own = u\.own \|\| '';/,
    'remotepanel.js: an address form whose store could not be read is shown as an empty address, and its blank save would be written');
  assert.equal(count(panel, /\burlReadOk\b/g), 4,
    'remotepanel.js: the read flag of the address form is written or read somewhere else — a save could pass for a form that was never read');
});

/* ------------------------------------------------------------------ commands */

test('a command is judged against the screen BEFORE it runs, and a late one is judged again (v1.2.0)', () => {
  const run = fnBody(app, 'async function runRemoteCommand(');
  const gate = at(run, 'const refuse = commandGate(type, { ...(await remoteGateState()), callerParent, callLocked });', 'runRemoteCommand',
    'the command no longer passes through commandGate with the live screen state');
  assert.match(run, /const callerParent = !!judged && judged\.fromParent === true;/,
    'the gate is no longer told whether the sender is a parent\'s device');
  // a refusal is a block of its own that ends in its return: v1.3.2 stops a call's native ring inside the block first,
  // so a refusal that lost its return would run the verb below it
  const refusal = at(run, 'if (refuse) {', 'runRemoteCommand', 'a refused command still runs');
  assert.match(block(run, refusal), /return \{ ok: false, code: refuse \};/,
    'runRemoteCommand: the refusal no longer returns — a refused command would run');
  const sw = at(run, 'switch (type) {', 'runRemoteCommand', 'lost the dispatch');
  assert.ok(gate < refusal && refusal < sw, 'runRemoteCommand: the gate no longer stands in front of the dispatch');
  // the dispatch is closed: exactly these verbs, and an unknown one is refused, never guessed.
  // `peek` (v1.3.0) is judged by ITS door, not by commandGate: it is in no gate list (the
  // remotelogic tests pin that), and its screen rules are peek.js's — foreground, covered, armed.
  const cases = [...block(run, sw).matchAll(/case '(\w+)':/g)].map((m) => m[1]).sort();
  // `locate` and `screen` (v1.3.0, Phase 2) and `call` (v1.3.0, Phase 3) are each judged BEFORE anything
  // runs: locationlogic.judgeLocate, the device admin's own refusal, calllogic.judgeRing. Listed here, so
  // a new verb is a decision made in this file and not an accident in the switch.
  // `look` (v1.3.2, decision 4): a call's filter or avatar, judged against the same lock windows as a call and kept for the next call
  assert.deepEqual(cases, ['call', 'exit', 'home', 'locate', 'look', 'media', 'next', 'pause', 'peek', 'play', 'profile', 'refresh', 'resume', 'ring', 'say', 'screen', 'stop', 'volume'],
    'the app executes a verb this guard does not know');
  assert.match(run, /case 'peek': return remotePeekCommand\(cmd\);/,
    'the overt peek is no longer dispatched — or it is dispatched through something else');
  // only a real `true` plays a recording without a child asking for it
  assert.match(run, /case 'media': return remoteMedia\(x\.file, x\.auto === true\);/,
    'the recorded message is no longer dispatched — or a junk "auto" plays it by itself');
  assert.match(run, /default: return \{ ok: false, code: 'unsupported' \};/, 'an unknown verb is no longer refused');
  // the screen state is read at the moment of asking — never cached across commands
  const state = fnBody(app, 'async function remoteGateState(');
  assert.match(state, /parentScreen: REMOTE_PARENT_VIEWS\.includes\(view\)/, 'the gate no longer knows a parent is holding the tablet');
  assert.match(state, /busy: view === 'loading' \|\| isModalOpen\(\) \|\| remoteHolds\.has\('ring'\),/,
    'the gate no longer knows a dialog is open — or that the siren\'s card is up (a video started under it plays at full volume)');
  assert.match(state, /hasProfile: !!activeProfileId/, 'the gate no longer knows whether a child is chosen');
  assert.match(state, /locked = \(await evalActiveLock\(\)\)\.phase === 'locked'/, 'the gate no longer asks the lock itself');

  // a call's SENDER is read from its own card (the rule of 27.12.2026), and the answer reaches the gate through
  // the engine's hook and the host's: a wrapper that dropped the second argument would leave the gate blind to
  // who is calling — a parent's call refused under a lock, anyone's passed
  const remoteJs = code('remote.js');
  const exec = fnBody(remoteJs, 'async function execute(', 'remote.js');
  // E3: the sender is read INSIDE the handler's bound, so a slow card read is a slow command (bounded), never an unbounded wait
  at(exec, "bounded(async () => runCommand(cmd, { fromParent: cmd.t === 'call' ? await senderIsParent(cmd.from) : false }), HANDLER_TIMEOUT_MS)", 'remote.js',
    'the sender of a call is no longer read inside the handler\'s bound, or the handler is no longer told who sent the command');
  assert.ok(!exec.includes("const fromParent = cmd.t === 'call' ? await senderIsParent(cmd.from) : false;"),
    'the sender is read OUTSIDE the bound again (E3)');
  const sender = fnBody(remoteJs, 'async function senderIsParent(', 'remote.js');
  assert.match(sender, /card\.role === 'parent'/, 'a sender is a parent only when its own card says so — that test is gone');
  assert.match(sender, /if \(card\.at < top && !\(top > serverNow\(\) \+ MAX_FUTURE_MS\)\) return false;/,
    'an older card put back speaks for its device again');
  assert.match(sender, /newest\.dev\[from\] = card\.at;/, 'the newest stamp of a card is no longer remembered');
  assert.match(sender, /catch \{\s*return false;\s*\}/, 'a card that cannot be read is no longer "not a parent"');
  assert.match(code('remotehost.js'), /runCommand: \(cmd, judged\) => callHook\('runCommand', \{ ok: false, code: 'unsupported' \}, cmd, judged\),/,
    'the host no longer passes the sender\'s standing on to the app');

  // "play": its reads yield, so the screen is judged AGAIN right before the video opens
  const play = fnBody(app, 'async function remotePlay(');
  const found = at(play, 'db.findLiveByKey(key, scopes)', 'remotePlay', 'play no longer looks the video up among LIVE records');
  const again = at(play, "commandGate('play', await remoteGateState())", 'remotePlay', 'play no longer re-judges the screen after its reads');
  const open = at(play, 'await openWatch(rec);', 'remotePlay', 'play no longer opens the video');
  assert.ok(found < again && again < open, 'remotePlay opens the video before the screen was judged a second time');
  // …and only out of THIS child's library: the lookup PREFERS the child's scopes and then
  // falls back to any live record with that key — a sibling's video on this child's screen
  const mine = at(play, "if (!rec || !scopes.includes(rec.scopeId)) return { ok: false, code: 'not-found' };", 'remotePlay',
    'a remote play opens a video from another child\'s library');
  assert.ok(found < mine && mine < again, 'remotePlay asks whose video it is after the screen was judged for it');
  assert.equal(count(play, /code: 'not-found'/g), 1, 'remotePlay has a second "not found" exit, past the library check');
  // the refusals a boot resume makes, for the same reason: nobody on THIS screen tapped it
  assert.match(play, /if \(remoteIsGift\(rec\.key\)\) return \{ ok: false, code: 'gift' \};/,
    'a remote play can open a gift the child has not unwrapped');
  assert.match(play, /containState\.mode === 'sites' \|\| containState\.mode === 'site'\) return \{ ok: false, code: 'outside-lock' \};/,
    'a remote play walks out of a websites lock');
  assert.match(play, /!folderWithinLock\(rec\.homeFolderId \|\| rec\.folderId, containState\.folderId, customFolderRows\)/,
    'a remote play walks out of a folder lock');
  assert.ok(open < at(play, 'armBootPlayNudge(rec.key);', 'remotePlay', 'a remotely opened video can stay paused for ever (no play nudge)'),
    'the play nudge is armed before the video it watches exists');
  // armed in exactly TWO places — the boot resume and this one. A third is a video that
  // starts playing on a screen nobody asked.
  assert.equal(count(app, /\barmBootPlayNudge\(/g), 3, 'the play nudge has a caller besides the boot resume and the remote play');
});

test('each verb does the narrow thing its name says — no verb is a way around a lock or a gift (v1.2.0)', () => {
  // A parent's pause is a PERSON's pause: marked, so a call ending (v1.0.72) or the boot
  // nudge (v1.0.96) cannot undo it; and their "resume" clears the mark the same way a
  // finger would. An unmarked remote pause is undone by the next phone call.
  const transport = fnBody(app, 'function remoteTransport(');
  assert.match(transport, /if \(!st \|\| !currentWatch \|\| !isPlayerLive\(\)\) return \{ ok: false, code: 'no-video' \};/,
    'pause/resume with no video on screen answers "done"');
  // WHAT to do is one pure decision, handed the live facts. A pause under a parent's card
  // used to find nothing playing, do nothing, answer "done" — and be undone by the dismissal.
  assert.match(transport, /const plan = transportPlan\(\{ wantPlaying, playing: !!st\.playing, held: remoteHolds\.size > 0 \}\);/,
    'pause/resume no longer goes through the pure rule, or the rule no longer sees the card over the video');
  assert.match(transport, /if \(plan === 'pause'\) \{ markUserToggle\(true\); pauseCurrent\(\); \}/,
    'a parent\'s pause is not marked as deliberate — a call ending, or a dismissed message, resumes the video');
  assert.match(transport, /else if \(plan === 'resume'\) \{ remoteCountsAsInput\(\); markUserToggle\(false\); resumeCurrent\(\); \}/,
    'a parent\'s resume leaves the pause mark — the next real call cannot resume the video');
  // under a card the video does NOT start: the mark is cleared and the card's own release starts it
  const later = block(transport, at(transport, "else if (plan === 'resume-later')", 'remoteTransport', '"carry on" under a parent\'s card is no longer deferred'));
  assert.match(later, /^\{ remoteCountsAsInput\(\); markUserToggle\(false\); remoteHeldKey = currentWatch\.key; \}$/,
    '"carry on" under a card no longer hands the video to the card\'s release');
  assert.equal(count(transport, /resumeCurrent\(/g), 1, 'the video is resumed on a path the pure rule does not judge (under the siren: at full volume)');
  assert.equal(count(transport, /pauseCurrent\(/g), 1, 'the video is paused on a path the pure rule does not judge');

  // "next" walks the SAME frozen order as the child's own skip — gifts skipped, no wrap
  const next = fnBody(app, 'async function remoteNext(');
  assert.match(next, /pipSkipTarget\(\{ keys: pipTrack\.keys, currentKey: currentWatch\.key, dir: 1, isGift: remoteIsGift \}\)/,
    'a remote "next" picks its video by another rule than the child\'s own skip (a wrapped gift could be opened)');
  assert.match(next, /if \(!item\) return \{ ok: false, code: 'end' \};/, 'a remote "next" at the end of the list answers "done"');
  assert.match(next, /if \(!currentWatch \|\| !nav\.isActive\('watch'\)\) return \{ ok: false, code: 'no-video' \};/,
    'a remote "next" opens a video on a screen the child already left');

  // "stop" is the video ENDING, not "go home": the child returns to where they came from
  const stop = fnBody(app, 'function remoteStop(');
  assert.match(stop, /leaveWatch\(\);\s*return \{ ok: true \};\s*\}$/, 'a remote "stop" no longer leaves the video the way an ended video does');
  assert.doesNotMatch(stop, /goGallery|nav\.reset/, 'a remote "stop" throws the child to the home screen');

  // "home" goes through the ONE funnel that knows every containment lock
  const home = fnBody(app, 'async function remoteHome(');
  assert.match(home, /goGallery\(\);\s*return \{ ok: true \};\s*\}$/, 'a remote "home" no longer goes through goGallery — the folder and websites locks live there');
  assert.doesNotMatch(home, /nav\.reset|renderHome/, 'a remote "home" draws the home itself, around the containment lock');
  assert.ok(at(home, 'await closeSiteViewer();', 'remoteHome', 'the home changes under a website viewer that stays on top')
    < home.indexOf('goGallery();'), 'the site viewer is closed after the home was drawn under it');
  // goGallery ENDS the video; it does not leave its fullscreen (leaveWatch does that for a
  // child's own exit) — the surface stays over the home, and the app stays sideways
  assert.ok(at(home, 'exitAnyFullscreen();', 'remoteHome', 'a remote "home" leaves the video\'s fullscreen surface over the home screen')
    < home.indexOf('goGallery();'), 'fullscreen is left after the home was drawn under it');

  // a containment lock is the PROFILE's: switching the child away from it is a way out
  const prof = fnBody(app, 'async function remoteSwitchProfile(');
  const lockedAt = at(prof, "if (containState.active) return { ok: false, code: 'locked' };", 'remoteSwitchProfile',
    'a profile switch walks out of a containment lock (the lock belongs to the profile being left)');
  const activate = at(prof, 'activateProfile(id)', 'remoteSwitchProfile', 'the switch no longer activates the profile');
  assert.ok(lockedAt < activate, 'the profile is activated before the containment lock is asked');
  const known = at(prof, "return { ok: false, code: 'no-such-profile' };", 'remoteSwitchProfile', 'a switch to a profile this tablet does not have is attempted');
  assert.ok(known < activate, 'the profile is activated before it is known to exist');
  // its read yields: the screen is judged AGAIN before it is taken (the remotePlay rule)
  const againP = at(prof, "const again = commandGate('profile', await remoteGateState());", 'remoteSwitchProfile',
    'a profile switch no longer re-judges the screen after its read — it lands under a parent who opened the parent screen meanwhile');
  assert.ok(at(prof, 'await getProfiles()', 'remoteSwitchProfile', 'lost the profile read') < againP && againP < activate,
    'the profile is activated before the screen was judged a second time');
  assert.match(prof, /if \(again\) return \{ ok: false, code: again \};/, 'a refused late switch still switches');
  assert.ok(at(prof, 'exitAnyFullscreen();', 'remoteSwitchProfile', 'a profile switch leaves the previous child\'s fullscreen surface over the new child\'s home') < activate,
    'fullscreen is left after the profile was activated');
  // …and "done" is not said for a switch that did not happen
  assert.match(prof, /return activeProfileId === id \? \{ ok: true \} : \{ ok: false, code: 'error' \};\s*\}$/,
    'a profile switch that failed on the way in is acknowledged as done');

  // "volume" asks the native side, which applies the ceiling — and never forces
  const vol = fnBody(app, 'async function remoteVolume(');
  assert.match(vol, /const v = await setDeviceVolume\(pct\);/, 'the volume command no longer goes through the ceiling-aware setter (or forces past it)');
  assert.match(vol, /return v === null \? \{ ok: false, code: 'native' \} : \{ ok: true \};/, 'a volume the device refused is acknowledged as done');
  // a device whose volume is not its own (a TV box) answers "not supported" — asked FIRST:
  // setting a fixed stream "succeeds" and moves nothing, so asking afterwards is too late
  assert.ok(at(vol, "if (fixedVolumeRefuses({ kind: 'level' }, await remoteDeviceFacts())) return { ok: false, code: 'native' };", 'remoteVolume', 'a level sent to a fixed-volume device is acknowledged as done')
    < vol.indexOf('await setDeviceVolume(pct)'), // (present: the match above pins it)
    'the device is told to move its volume before it is asked whether it can');
  // …and a level sent WHILE the siren sounds is the level the siren puts back when it ends
  // (it used to put back the one it had found: the parent's "40%" lasted until "מצאנו").
  // Only while one sounds — a level remembered with no ring on reads as a ring to the next
  assert.ok(vol.indexOf('await setDeviceVolume(pct)')
    < at(vol, 'if (v !== null && remoteRingRestore !== null) remoteRingRestore = v;', 'remoteVolume',
      'a level sent during "find the tablet" is undone when the siren ends (or is remembered with no ring on)'),
    'remoteVolume: the level to put back is written before the device said what it holds');

  // standing requests: a closed list, and a policy is remembered only once the device took it
  const want = fnBody(app, 'async function applyRemoteWant(');
  const names = [...want.matchAll(/if \(name === '(\w+)'\) return (\w+)\(plan\);/g)].map((m) => `${m[1]}:${m[2]}`).sort();
  assert.deepEqual(names, ['contain:applyRemoteContainWant', 'dim:applyRemoteDim', 'fx:applyRemoteFxWant', 'lock:applyRemoteLockWant', 'volmax:applyRemoteVolumePolicy'],
    'a standing request is dispatched to something this guard does not know');
  assert.match(want, /return \{ ok: false, code: 'unsupported' \};\s*\}$/, 'an unknown standing request is no longer refused');
  const lockWant = fnBody(app, 'async function applyRemoteLockWant(');
  // v1.3.2: the write's answer is read (a lock the store refuses is not said to be kept), so the call sits inside that check
  assert.match(lockWant, /const rec = remoteLockRecord\(plan, Date\.now\(\)\);\s*if \(!rec\) return \{ ok: false, code: 'bad' \};[\s\S]{0,260}?setRemoteLock\(rec\)/,
    'a lock is stored without going through the pure record rule');
  assert.match(lockWant, /startLockTicker\(\);\s*await tickScheduledLock\(\);/, 'a lock set from afar waits for the next tick instead of appearing at once');
  // the phone's release opens a break that is ON, and never resets the countdown to the next one
  assert.match(lockWant, /if \(e\.phase === 'locked'\) await clearScheduledLock\(e\.pid\);/,
    'a release from the phone resets the child\'s screen-time countdown, or leaves the break\'s screen up');
  const volPol = fnBody(app, 'async function applyRemoteVolumePolicy(');
  // …and a ceiling it cannot hold is refused BEFORE it is pushed or remembered (a remembered
  // one is re-pushed at every boot and shown on the phone as a limit that does not exist)
  // (the LOCK travels with the ceiling: a button lock is as unholdable there as a ceiling is)
  assert.ok(at(volPol, "if (fixedVolumeRefuses({ kind: 'policy', max: policy.max, lockKeys: policy.lockKeys }, await remoteDeviceFacts())) return { ok: false, code: 'native' };", 'applyRemoteVolumePolicy', 'a ceiling or a button lock a fixed-volume device cannot hold is acknowledged as set')
    < at(volPol, 'await setVolumePolicy(policy)', 'applyRemoteVolumePolicy', 'the ceiling is no longer pushed to the device'),
    'a ceiling is pushed to a device before it is known whether the device can hold one');
  assert.equal(count(app, /\bfixedVolumeRefuses\(/g), 2, 'the fixed-volume rule is asked from a place this guard does not know');
  assert.ok(at(volPol, "if (!(await setVolumePolicy(policy))) return { ok: false, code: 'native' };", 'applyRemoteVolumePolicy', 'a ceiling the device refused is acknowledged as set')
    < at(volPol, 'await writeRemotePref(REMOTE_VOLPOLICY_KEY,', 'applyRemoteVolumePolicy', 'the ceiling is not remembered — a restart forgets it'),
    'a ceiling is remembered before the device accepted it');
  const dim = fnBody(app, 'async function applyRemoteDim(');
  assert.ok(at(dim, "if (!(await setScreenBrightness(pct > 0 ? pct : -1))) return { ok: false, code: 'native' };", 'applyRemoteDim', 'a dimming the device refused is acknowledged as set')
    < at(dim, 'await writeRemotePref(REMOTE_DIM_KEY,', 'applyRemoteDim', 'the dimming is not remembered — a restart forgets it'),
    'a dimming is remembered before the device accepted it');
  // ONE floor for the dimming, end to end. The bridge answers "applied" only for exactly
  // what it was asked, and the native side RAISES anything below its own floor — so a plan
  // that reaches the bridge unfloored dims the window and is then answered "not done"
  assert.match(dim, /const pct = dimLevel\(plan\.pct\);/,
    'the dimming no longer goes through the pure floor before it reaches the bridge');
  assert.match(fnBody(app, 'async function applyRemoteDevicePolicy('), /remoteDimPct = dimLevel\(await readRemotePref\(REMOTE_DIM_KEY\)\);/,
    'the boot re-applies a remembered dimming without the floor');
});

test('what the device could not read is not reported as zero, and the phone cannot ask below the dim floor (v1.2.0)', () => {
  const stat = fnBody(app, 'async function remoteAppStatus(');
  // -1 is the native side's "the stream could not be read". makeStatus clamps a number into
  // 0..100, so passed on it becomes "0%": a muted tablet on the parent's screen that is not
  assert.match(stat, /if \(typeof d\.volume === 'number' && d\.volume >= 0\) out\.vol = d\.volume;/,
    'an unreadable volume is reported to the phone (it is shown as 0%)');
  assert.equal(count(stat, /\bout\.vol\s*=/g), 1, 'the volume is reported from a second place, past the "could not read" check');
  assert.match(stat, /if \(Number\(d\.battery\) >= 0\) out\.batt = d\.battery;/, 'an unreadable battery is reported to the phone (it is shown as 0%)');
  // the phone's own half of the floor: the slider cannot point below it, and what is sent
  // is floored by the SAME constant the tablet reads a request with
  const panel = code('ui/remotepanel.js');
  assert.match(panel, /w\.dim = slider\('בהירות', \{ value: 100, min: DIM_MIN_PCT \}\);/,
    'the dim slider can point below the floor the tablet applies');
  assert.match(panel, /return \{ pct: pct >= 100 \? 0 : Math\.max\(DIM_MIN_PCT, pct\) \};/,
    'the phone sends a dimming below the floor');
  assert.doesNotMatch(panel, /Math\.max\(\d+, pct\)/, 'the parent tab carries a private copy of the dim floor');
  // …and the slider's minimum is CONSUMED, not just declared (the dead-option trap)
  const sl = fnBody(panel, 'function slider(', 'remotepanel.js');
  assert.match(sl, /type: 'range', min, max: 100/, 'the slider ignores its own minimum');
  assert.match(sl, /Math\.max\(min, Math\.min\(100, Math\.round\(v \/ step\) \* step\)\)/,
    'a value followed from the tablet can snap below the slider\'s minimum');
});

test('the parent tab says what a press will do — and says so when it can do nothing (v1.2.0)', () => {
  const panel = code('ui/remotepanel.js');
  // ONE constant for the siren's length: what is sent, and the sentence that describes it
  assert.match(panel, /const RING_SEC = \d+;/, 'lost the siren\'s length — re-anchor this guard');
  assert.match(panel, /cmdBtn\(c, 'ring', '[^']+', \(\) => \(\{ sec: RING_SEC \}\)\)/, 'the siren is sent with a length its own description does not know');
  assert.match(panel, /text: `איתור: [^`]*\$\{RING_SEC\} שניות[^`]*`/, 'the hint under "find the device" no longer says how long it rings');
  assert.doesNotMatch(panel, /עד שלוחצים "מצאנו"/, 'the hint promises a siren that rings until somebody stops it — it ends by itself');
  // an empty profile list is SAID, never a press that silently does nothing
  const prof = block(panel, at(panel, "cmdBtn(c, 'profile', 'החלפת פרופיל', () => {", 'remotepanel.js', 'lost the profile button — re-anchor this guard'));
  assert.match(prof, /setMsg\(w\.moreErr, id \? null : \{ text: '[^']+', kind: 'err' \}\);\s*return id \? \{ id \} : null;/,
    'pressing "switch profile" with no profile to choose does nothing and says nothing');
});

test('"exit" answers first, unpins before it leaves, and is not a third door to the code-gated exit (v1.2.0)', () => {
  const exit = fnBody(app, 'function remoteExit(');
  // The acknowledgement is the function's RETURN and the leaving is a timer: an exit that
  // ran inline would kill the process before the phone could be told it worked.
  assert.match(exit, /\}, REMOTE_EXIT_DELAY_MS\);\s*return \{ ok: true \};\s*\}$/, 'remoteExit no longer answers before it exits');
  const timer = block(exit, at(exit, 'setTimeout(() => {', 'remoteExit', 'the exit is no longer deferred'));
  // the goodbye and the service stop live in remoteQuit (v1.3.0), which the timer awaits (bounded, below)
  const bye = at(timer, 'await settleWithin(remoteQuit(), REMOTE_GOODBYE_MAX_MS);', 'remoteExit', 'the tablet no longer says goodbye before it exits — it reads "connected" for a minute');
  const unpin = at(timer, 'await unlockTask();', 'remoteExit', 'the task is no longer unpinned first — Android refuses to finish a pinned task');
  const leave = at(timer, 'exitApp();', 'remoteExit', 'remoteExit no longer exits');
  assert.ok(bye < unpin && unpin < leave, 'remoteExit: goodbye → unpin → exit is no longer the order');
  // A siren still sounding is ended FIRST (v1.2.0 review): nothing runs after exitApp(), and
  // the level the siren forced to 100 would be what the tablet is left at. Before the
  // goodbye, so the last status reports the level that was put back; bounded like it.
  const hush = at(timer, 'if (remoteRingRestore !== null) await settleWithin(stopRemoteRing(), REMOTE_GOODBYE_MAX_MS);', 'remoteExit',
    '"close the app" during a siren exits without putting the volume back — the tablet stays at full volume');
  assert.ok(hush < bye, 'the siren is ended after the goodbye — the last status still reports the forced volume');
  // bounded: a goodbye that never settles must not hold the exit hostage
  assert.match(timer, /await settleWithin\(remoteQuit\(\), REMOTE_GOODBYE_MAX_MS\);/, 'the goodbye is awaited without a bound');
  const quit = fnBody(code('remotehost.js'), 'export async function remoteQuit(', 'remotehost.js');
  assert.ok(quit.includes('await engine.setForeground(false);'), 'remoteQuit no longer says goodbye: the tablet reads "connected" for a minute');
  assert.ok(quit.includes('syncService();'), 'remoteQuit no longer stops the permanent service');
  const delay = /const REMOTE_EXIT_DELAY_MS = (\d+);/.exec(app);
  assert.ok(delay && Number(delay[1]) >= 300 && Number(delay[1]) <= 3000,
    'the exit delay must leave time for the acknowledgement and still feel immediate');
  // The parent's authority travelled with the command (the family key). The code-gated
  // exit is the CHILD-side door and stays with its two callers.
  assert.doesNotMatch(exit, /pinGatedExit|startPin/, 'remoteExit asks the tablet for the parent code — nobody is there to type it');
  assert.equal(count(app, /\bpinGatedExit\(/g), 3, 'pinGatedExit has a caller besides the exit button and the home exit');
});

/* ------------------------------------------------------------------ the remote lock */

test('the remote lock is the DEVICE\'s: asked first, opened by the parent code here, never by the break\'s expiry rule (v1.2.0)', () => {
  // asked BEFORE "is a child chosen": a lock must hold on the profile picker too
  const evalLock = fnBody(app, 'async function evalActiveLock(');
  assert.ok(at(evalLock, 'const rl = await remoteLockNow();', 'evalActiveLock', 'the remote lock is no longer asked')
    < at(evalLock, 'if (!pid) return', 'evalActiveLock', 'lost the no-profile return'),
    'evalActiveLock answers "off" for a device with no child chosen before it asked the remote lock');
  assert.match(evalLock, /remote: true, forever: rl\.forever/, 'a remote lock is no longer marked as one — the expiry rule below would open it');
  // The break's rule "msLeft <= 0 means over" must not touch a lock "until released",
  // which reports msLeft 0 for its whole life.
  const tick = fnBody(app, 'async function tickScheduledLock(');
  assert.match(tick, /if \(!e\.remote && e\.msLeft <= 0\) \{ await clearScheduledLock\(e\.pid\);/,
    'the scheduled break\'s expiry rule applies to a remote lock — a lock "until released" opens at once');
  // a finished timed lock is dropped where it is judged, and the phone hears "ended"
  const now = fnBody(app, 'async function remoteLockNow(');
  assert.match(block(now, at(now, "if (e.phase === 'off')", 'remoteLockNow', 'a finished lock is no longer dropped')),
    /^\{\s*await setRemoteLock\(null\);\s*remoteWantEnded\('lock', 'ended'\);\s*\}$/,
    'a remote lock whose time ran out is kept, or ends without telling the phone that set it');
  assert.match(now, /evalRemoteLock\(rec, Date\.now\(\)\)/, 'the lock is no longer judged by the pure rule against this device\'s clock');

  // THE HARD PROMISE: the parent code on the device itself always opens it.
  const tap = fnBody(app, 'async function onLockedParentTap(');
  const ok = block(tap, at(tap, 'onSuccess: async () => {', 'onLockedParentTap', 'lost the code\'s success handler'));
  // …one that is ON. A lock a parent set for LATER is not on this screen, and the door
  // that opens the break in front of it must not cancel it behind that parent's back.
  const had = at(ok, 'const hadRemote = remoteLockStarted(await loadRemoteLock(), Date.now());', 'onLockedParentTap',
    'the release no longer asks whether a remote lock is ON (one still counting is cancelled by whoever opens the break)');
  const drop = at(ok, 'await setRemoteLock(null);', 'onLockedParentTap', 'the parent code no longer opens a remote lock — a tablet whose phone is lost stays locked');
  const sched = at(ok, 'await clearScheduledLock();', 'onLockedParentTap', 'the parent code no longer opens the scheduled break');
  assert.ok(had < drop, 'onLockedParentTap asks whether a remote lock was on AFTER it removed it');
  assert.ok(drop < sched, 'onLockedParentTap clears the break before the remote lock — the pin\'s release is decided while a whole-tablet lock still stands');
  // …and it is reported as exactly that, only when there was one: the same door opens the
  // profile's own break, which no phone asked for
  assert.match(ok, /if \(hadRemote\) \{ await setRemoteLock\(null\); remoteWantEnded\('lock', 'released'\); \}/,
    'a lock opened with the parent code is not reported — or a lock that was not on is dropped, and reported');
  assert.equal(count(ok, /setRemoteLock\(/g), 1, 'the parent code drops the remote lock on a path that does not ask whether it was on');
  assert.match(tap, /startPin\(await pinGateMode\(\), \{/, 'the lock screen\'s release no longer goes through the parent code');

  // the 5s ticker exists before any profile does, and carries the remote half
  const init = fnBody(app, 'function initRemote(');
  assert.match(init, /startLockTicker\(\);/, 'the lock ticker no longer starts at boot — a remote lock is not enforced on the profile picker');
  assert.match(fnBody(app, 'function startLockTicker('), /remoteTick\(\)\.catch\(\(\) => \{\}\);/, 'the lock tick lost its remote half (the countdown chip, a landing still owed)');
});

test('a standing request the store REFUSES is answered as NOT DONE: the lock record changes only after its write is kept (v1.3.2, decision 2026-12-28)', () => {
  const set = fnBody(app, 'async function setRemoteLock(');
  const written = at(set, 'await prefSet(REMOTE_LOCK_KEY, JSON.stringify(next));', 'setRemoteLock', 'the lock record is no longer written first');
  const refused = at(set, '} catch { return false; }', 'setRemoteLock', 'a refused write is no longer reported as not kept');
  const changed = at(set, 'remoteLockRec = next;', 'setRemoteLock', 'lost the record change');
  assert.ok(written < refused && refused < changed, 'the record changes only after its write is kept — a refused write leaves the lock as it was');
  assert.ok(set.lastIndexOf('return true;') > changed, 'a kept write is no longer reported as kept');
  const lockWant = fnBody(app, 'async function applyRemoteLockWant(');
  assert.match(lockWant, /if \(!\(await setRemoteLock\(null\)\)\) return \{ ok: false, code: 'error' \};/, 'a release the store refuses is still said to be done');
  assert.match(lockWant, /if \(!\(await setRemoteLock\(rec\)\)\) return \{ ok: false, code: 'error' \};/, 'a lock the store refuses is still said to be kept');
  const pref = fnBody(app, 'async function writeRemotePref(');
  assert.match(pref, /return true;/, 'a kept preference is no longer reported as kept');
  assert.match(pref, /catch \{ return false; \}/, 'a refused preference is no longer reported as not kept');
  for (const name of ['async function applyRemoteVolumePolicy(', 'async function applyRemoteDim(']) {
    const body = fnBody(app, name);
    assert.match(body, /const kept = await writeRemotePref\(/, `${name} does not read whether its value was kept`);
    assert.match(body, /kept \? \{ ok: true \} : \{ ok: false, code: 'error' \}/, `${name} says "done" for a value the store refused`);
  }
});

test('the tablet RESTED: a lock from a phone that held it restarts every break countdown — stamped where the lock is written (v1.2.0)', () => {
  // ONE writer. The rest is stamped in the same synchronous step that changes the record:
  // an evaluation that could see "no lock" one await before "the tablet rested" reads the
  // stale countdown as DUE, and locks the child again on the spot.
  const set = fnBody(app, 'async function setRemoteLock(');
  const judged = at(set, 'const rested = remoteLockStarted(remoteLockRec, Date.now());', 'setRemoteLock',
    'the writer no longer asks whether the lock going away had STARTED (a cancelled countdown is not a rest)');
  const stamped = at(set, 'if (rested) remoteRestedAt = Date.now();', 'setRemoteLock', 'a lock that held the tablet is no longer stamped as a rest');
  const changed = at(set, 'remoteLockRec = next;', 'setRemoteLock', 'lost the record change');
  assert.ok(judged < stamped && stamped < changed, 'the record changes before the rest is stamped — "no lock" is visible before "the tablet rested"');
  assert.doesNotMatch(set.slice(judged, changed), /\bawait\b/, 'something yields between judging the old lock and replacing it');
  // the old record must be KNOWN before it is judged — read once, before a session's first read
  assert.ok(at(set, 'if (remoteLockRec === undefined) await loadRemoteLock();', 'setRemoteLock', 'a lock written before the first read is judged against "not read yet"') < judged,
    'the old record is read after it was judged');
  // kept across a restart — AFTER the record itself (a process that dies between the two
  // writes must not come back to a lock its parent had already released)
  const kept = at(set, 'await prefSet(REMOTE_RESTED_KEY, String(remoteRestedAt));', 'setRemoteLock', 'the rest is not kept — a restart forgets it, and the stale countdown is due again');
  assert.ok(at(set, 'else await prefRemove(REMOTE_LOCK_KEY);', 'setRemoteLock', 'a released lock is no longer removed from storage') < kept,
    'the rest is written before the lock record');
  // one writer of each: nothing else may change the record, or claim a rest
  assert.equal(count(app, /\bremoteLockRec = /g), 2, 'the remote lock is written from a place other than its loader and its ONE writer');
  assert.equal(count(app, /\bremoteRestedAt = /g), 2, 'the rest is stamped from a place other than its loader and the lock\'s writer');
  const load = fnBody(app, 'async function loadRemoteRested(');
  assert.match(load, /at = Number\(await prefGet\(REMOTE_RESTED_KEY\)\) \|\| 0;/, 'the rest is no longer read from storage');
  assert.match(load, /if \(remoteRestedAt === undefined\) remoteRestedAt = at;/, 'a rest stamped while the read was in flight is overwritten by the older fact');

  // …and the break is judged with it: through the pure rule, on this device's clock
  const evalLock = fnBody(app, 'async function evalActiveLock(');
  assert.match(evalLock, /await readScheduledLock\(pid\)/,
    'the break is judged without the reader that applies the rest — a lock that ends drops the child into the profile\'s own break');
  // the armed stamp has ONE reader, and it applies the rest. The call lock's windows read the break through the same reader (v1.3.2)
  const sched = fnBody(app, 'async function readScheduledLock(');
  assert.match(sched, /const armedAt = armedAfterRest\(await prefGet\(lockArmedKey\(pid\)\), await loadRemoteRested\(\), Date\.now\(\)\);/,
    'the countdown is read without the rest — a lock that ends drops the child into the profile\'s own break');
  assert.equal(count(app, /\barmedAfterRest\(/g), 1, 'the countdown is judged in a second place');
  assert.equal(count(app, /prefGet\(lockArmedKey\(/g), 1, 'the armed stamp is read by something that does not know about the rest');
});

test('nothing is drawn over a lock, and no screen is taken with a video\'s fullscreen still up (v1.2.0)', () => {
  // the lock screen itself leaves fullscreen — after the parent-screen guard, before the reveal
  const show = fnBody(app, 'async function showLockedScreen(');
  const guard = at(show, "if (nav.isActive('parent') || nav.isActive('pin') || nav.isActive('connect') || nav.isActive('tour')) return;", 'showLockedScreen', 'lost the parent-screen guard');
  const fs = at(show, 'exitAnyFullscreen();', 'showLockedScreen', 'a lock that lands on a fullscreen video is drawn under it');
  assert.ok(guard < fs && fs < at(show, "nav.reset('locked')", 'showLockedScreen', 'lost the reveal'), 'the lock screen leaves fullscreen in the wrong place');

  // a break that ends is not a way out of a WEBSITES lock (the folder rule, on the other two)
  const leave = fnBody(app, 'function leaveLockedScreen(');
  const sitesAt = at(leave, "if (containState.active && (containState.mode === 'sites' || containState.mode === 'site')) {", 'leaveLockedScreen',
    'a break that ends under a websites lock lands the child on the videos');
  assert.ok(sitesAt < leave.lastIndexOf("nav.reset('gallery');"), 'leaveLockedScreen goes to the gallery before it asks about a websites lock');
  const sitesBlock = block(leave, sitesAt);
  assert.match(sitesBlock, /nav\.reset\('sites'\);\s*renderSitesView\(\);/, 'the websites screen is no longer where a websites lock lands');
  assert.match(sitesBlock, /if \(containState\.mode === 'site'\) openLockedSite\(containState\.siteUrl\)\.catch\(\(\) => \{\}\);\s*return;\s*\}$/,
    'a lock on ONE site lands on the list — the child simply does not tap it');

  // activation: the gallery reset is not optional, and it replaced the lock screen
  const act = fnBody(app, 'async function activateProfile(');
  const resting = at(act, "const resting = nav.isActive('locked');", 'activateProfile', 'activation no longer knows a lock is on screen');
  const reset = at(act, "nav.reset('gallery');", 'activateProfile', 'lost the gallery reset');
  assert.ok(act.indexOf('await tickScheduledLock();') >= 0 && act.indexOf('await tickScheduledLock();') < resting && resting < reset,
    'the lock is asked about after the gallery was drawn');
  assert.match(act, /if \(containLanding && !resting\) \{/, 'a locked folder is opened over the lock screen');
  assert.match(act, /if \(!resting && containState\.active && \(containState\.mode === 'sites' \|\| containState\.mode === 'site'\)\) \{/,
    'a locked website is reopened over the lock screen');
  assert.equal(count(act, /await tickScheduledLock\(\);/g), 2, 'activation asks the lock once — the gallery reset then covers it for up to five seconds');
  const again = act.lastIndexOf('await tickScheduledLock();');
  assert.ok(again > act.indexOf('openLockedSite(containState.siteUrl)'), 'the lock is put back before the last landing that can cover it');
  assert.ok(again < at(act, 'drainShareQueue()', 'activateProfile', 'lost the share drain'), 'the share drain starts over a lock that is not back yet');

  // the two landings of a folder lock end the video on screen — and its fullscreen
  const want = fnBody(app, 'async function applyRemoteContainWant(');
  assert.match(want, /exitAnyFullscreen\(\);\s*teardownMini\(\);\s*folderId = fid;\s*nav\.reset\('folder'\);/,
    'a folder lock lands the child with the video\'s fullscreen surface still over the folder');
  assert.match(fnBody(app, 'async function settleRemoteLanding('), /if \(inside\) return;\s*exitAnyFullscreen\(\);\s*teardownMini\(\);\s*goGallery\(\);\s*\}$/,
    'a landing that was owed is paid under the video\'s fullscreen surface');
});

test('a lock set from a phone says how it ended on the tablet — and the phone\'s own release says nothing (v1.2.0)', () => {
  const clear = fnBody(app, 'async function clearContainment(');
  assert.match(app, /async function clearContainment\(pid = activeProfileId, ending = 'released'\)/,
    'clearContainment\'s default ending changed — the padlock\'s release is no longer reported as "released"');
  // WHOSE lock it was is read before its stamps are removed; afterwards nobody can tell
  const whose = at(clear, 'byPhone = !!(await prefGet(containRemoteKey(pid)));', 'clearContainment', 'the release no longer asks whether a phone had set this lock');
  const wipe = at(clear, 'for (const k of [', 'clearContainment', 'lost the stamp removal');
  assert.ok(whose < wipe, 'clearContainment reads whose lock it was after it removed the stamp that says so');
  const listEnd = clear.indexOf(']) {', wipe);
  assert.ok(listEnd > wipe, 'clearContainment: lost the end of the stamp list — re-anchor this guard');
  assert.match(clear.slice(wipe, listEnd), /containRemoteKey\(pid\)/,
    'the phone\'s marker survives the lock it marked — the NEXT lock, set on the tablet, would be reported as the phone\'s');
  assert.match(clear, /if \(byPhone && ending\) remoteWantEnded\('contain', ending\);\s*\}$/,
    'the end of a phone\'s lock is no longer reported (or is reported for a lock no phone set)');
  // its timer running out is "ended" — both places that notice an expiry say so
  assert.equal(count(app, /clearContainment\(pid, 'ended'\)/g), 2, 'an expired lock is no longer reported as "ended" from both places that expire one');

  const want = fnBody(app, 'async function applyRemoteContainWant(');
  // the phone releasing its OWN lock: its new request is the answer — an "ended" word
  // written now would overwrite the fresh acknowledgement of that very request
  assert.match(want, /await clearContainment\(pid, null\);/, 'the phone\'s own release is reported back to it as a release made on the tablet');
  const mark = at(want, "await prefSet(containRemoteKey(pid), '1');", 'applyRemoteContainWant', 'a lock set from a phone is no longer marked as the phone\'s');
  assert.ok(mark < at(want, 'await applyContainment();', 'applyRemoteContainWant', 'the lock is no longer applied'),
    'the marker is written after the lock is applied — an instant expiry would find no marker');
  assert.match(want, /if \(!pid\) return \{ ok: false, code: 'no-profile' \};/, 'a containment lock is stamped for no profile at all');
  assert.match(want, /return \{ ok: false, code: 'no-folder' \};/, 'a lock on a folder this tablet does not have is accepted');
  // nav.reset, never a push: BACK must not walk out of the lock that was just set
  assert.match(want, /folderId = fid;\s*nav\.reset\('folder'\);/, 'the child is landed in the locked folder with the old screens still under it');

  // replaced on the tablet behind the parent code: from now on it is THAT parent's lock
  const commit = fnBody(app, 'async function commitLockSetup(');
  const changed = at(commit, "if (wasPhones) { await prefRemove(containRemoteKey(pid)).catch(() => {}); remoteWantEnded('contain', 'changed'); }",
    'commitLockSetup', 'a phone\'s lock replaced on the tablet is no longer reported as replaced (or keeps the phone\'s marker)');
  assert.ok(changed < at(commit, 'await prefSet(containModeKey(pid), ctx.mode);', 'commitLockSetup', 'lost the new lock\'s first stamp'),
    'the old lock\'s marker is handled after the new lock was written');
});

test('everything a phone left on this device is released here, behind the code — and reported only if it was on (v1.2.0)', () => {
  const rel = fnBody(app, 'async function remoteLocalRelease(');
  // read FIRST: once released, nothing says what had been on
  assert.match(rel, /^\{\s*const held = await remoteLocalRestrictions\(\);/, 'the release no longer reads what was on before it releases it');
  for (const [what, call] of [
    ['the rest lock', 'await setRemoteLock(null);'],
    ['the volume ceiling and the button lock', 'await setVolumePolicy({ max: 100, lockKeys: false });'],
    ['the remembered volume policy', 'await writeRemotePref(REMOTE_VOLPOLICY_KEY, null);'],
    ['the dimming', 'await setScreenBrightness(-1);'],
    ['the remembered dimming', 'await writeRemotePref(REMOTE_DIM_KEY, null);']
  ]) {
    assert.ok(rel.includes(call), `"release everything" no longer releases ${what} — the next boot (or this window) keeps it`);
  }
  for (const [held, name] of [['lock', 'lock'], ['volume', 'volmax'], ['dim', 'dim']]) {
    assert.ok(rel.includes(`if (held.includes('${held}')) remoteWantEnded('${name}', 'released');`),
      `a released ${name} is not reported to the phone, or is reported when it was never on`);
  }
  // …and the button that calls it lives behind the parent code: the tab is part of the parent screen
  assert.match(fnBody(app, 'function initRemote('), /localRelease: remoteLocalRelease/, 'the parent tab lost its "release everything" hook');

  // the levers a process death forgets are pushed again on EVERY boot — "no policy" included
  const boot = fnBody(app, 'async function applyRemoteDevicePolicy(');
  assert.match(boot, /: \{ max: 100, lockKeys: false \};\s*await setVolumePolicy\(policy\);/,
    'a boot with no stored policy no longer clears the native one — a stale ceiling outlives a page reload');
  assert.match(boot, /if \(remoteDimPct > 0\) await setScreenBrightness\(remoteDimPct\);/, 'the dimming is not put back after a restart');
  assert.match(fnBody(app, 'function remoteResumed('), /if \(remoteDimPct > 0\) setScreenBrightness\(remoteDimPct\)\.catch\(\(\) => \{\}\);/,
    'the dimming is not put back when the app returns (a new window starts on the system\'s brightness)');
});

/* ------------------------------------------------------------------ the parent's cards */

test('a card from the parent leaves fullscreen, holds the video — and the siren never blasts a cartoon (v1.2.0)', () => {
  const say = fnBody(app, 'async function remoteSay(');
  const show = at(say, "showRemoteOverlay('rc-msg');", 'remoteSay', 'the message is no longer shown');
  assert.ok(at(say, 'exitAnyFullscreen();', 'remoteSay', 'a message is drawn under a fullscreen video — the child never sees it') < show,
    'remoteSay leaves fullscreen after the card is shown');
  assert.ok(at(say, "remoteHoldVideo('msg');", 'remoteSay', 'the video keeps playing over a message') < show,
    'remoteSay shows the card before the video under it is held');
  // the site viewer is a NATIVE view over the whole app: a card drawn under it is never seen
  assert.ok(at(say, 'await remoteCloseSiteForCard();', 'remoteSay', 'a message is drawn under an open website — the child never sees it') < show,
    'remoteSay closes the website after the card is shown');
  // textContent, never HTML: the text was typed on another device
  assert.match(say, /\$\('rc-msg-text'\)\.textContent = t;/, 'the parent\'s message is no longer written as plain text');
  assert.match(say, /if \(speak\) speakText\(t\)\.catch\(\(\) => \{\}\);/, 'reading aloud became mandatory, or can fail the message');
  // a message that is NOT read aloud ends the voice of the one before it (v1.2.0 review):
  // the card shows the new words, and the old ones must not go on being read over them.
  // Only then — a spoken message flushes the queue by itself, and a stop sent after its
  // speak would cut the very message it belongs to
  assert.match(say, /if \(speak\) speakText\(t\)\.catch\(\(\) => \{\}\);\s*else stopSpeaking\(\)\.catch\(\(\) => \{\}\);/,
    'a written message leaves the previous message\'s voice reading over it — or cuts its own');
  assert.equal(count(app, /\bstopSpeaking\(\)/g), 2, 'the voice is cut from a place this guard does not know');

  const ring = fnBody(app, 'async function remoteRing(');
  const hold = at(ring, "remoteHoldVideo('ring');", 'remoteRing', 'the video keeps playing under the siren');
  const loud = at(ring, 'await setDeviceVolume(100, { force: true });', 'remoteRing', 'the siren no longer rings at full volume over the ceiling');
  assert.ok(hold < loud, 'the volume goes to 100 while the cartoon is still playing — the cartoon is what blasts');
  assert.ok(loud < at(ring, 'playRing(ms);', 'remoteRing', 'the siren no longer sounds'), 'the siren starts before the volume is raised');
  assert.match(ring, /exitAnyFullscreen\(\);\s*showRemoteOverlay\('rc-ring'\);/, 'the "we are looking for this tablet" card is hidden under a fullscreen video');
  // the website goes the way of the video: closed BEFORE the volume goes up (its own sound
  // must not be what plays at 100), and so before the card that must be seen
  const siteShut = at(ring, 'await remoteCloseSiteForCard();', 'remoteRing', 'the siren\'s card is drawn under an open website — nobody can press "מצאנו"');
  assert.ok(ring.indexOf("remoteHoldVideo('ring');") < siteShut && siteShut < ring.indexOf('await setDeviceVolume(100, { force: true });'),
    'the website is still open when the volume goes to full — its own sound plays at 100');
  // every ring is counted FIRST, before anything yields — a stop that is waiting on the
  // bridge must be able to see that a new ring began
  assert.match(ring, /^\{\s*const ms = [^;]+;\s*remoteRingSeq \+= 1;/, 'a ring is no longer counted before it first yields');
  // remembered ONCE per ring: a second ring while one sounds must not "remember" 100
  assert.match(ring, /if \(remoteRingRestore === null\) \{/, 'a second ring overwrites the volume to put back with 100');
  assert.match(ring, /Math\.min\(60, Math\.max\(3, Number\(sec\) \|\| 10\)\) \* 1000/, 'the siren\'s length is no longer bounded to 3..60 seconds');

  const stop = fnBody(app, 'async function stopRemoteRing(');
  assert.doesNotMatch(stop, /force/, 'the volume put back after the siren is forced past the parent\'s ceiling');
  const back = at(stop, 'if (back !== null && back >= 0) await setDeviceVolume(back);', 'stopRemoteRing', 'the volume is not put back after the siren');
  assert.ok(back < at(stop, "remoteReleaseVideo('ring');", 'stopRemoteRing', 'the held video never carries on'),
    'the video resumes before the volume is back — it resumes at 100');
  // A ring that begins WHILE the level is being put back owns the card, the hold and the
  // level now. Forgetting the level before the bridge answered made that ring read "100"
  // off the device as the level to restore — a limited tablet left at full volume.
  const seqAt = at(stop, 'const seq = remoteRingSeq;', 'stopRemoteRing', 'the stop no longer knows which ring it is ending');
  const taken = at(stop, 'if (seq !== remoteRingSeq) return;', 'stopRemoteRing', 'a ring that began while the level was being put back loses its card, its hold and its level');
  const forget = at(stop, 'remoteRingRestore = null;', 'stopRemoteRing', 'the level to put back is never forgotten — the next ring restores a stale one');
  assert.ok(seqAt < back && back < taken && taken < forget, 'the level to put back is forgotten before the bridge answered — a ring that starts meanwhile remembers "100"');
  assert.ok(taken < stop.indexOf("remoteReleaseVideo('ring');"), 'the hold is released under a ring that has just begun');
  assert.equal(count(stop, /remoteRingRestore = null;/g), 1, 'the level to put back is forgotten on a second path');
  assert.match(stop, /stopRing\(\);\s*hideRemoteOverlay\('rc-ring'\);/, '"מצאנו" no longer silences the siren and closes its card');
  // The ceiling's ONE override in the whole app — and the level a LAUNCH puts back after a
  // siren that never ended is not it. Ahead of the count, like the stop's own guard above:
  // below it this line could never be the one that fails.
  assert.doesNotMatch(fnBody(app, 'async function remoteSettleRing('), /force/, 'the level put back at launch is forced past the parent\'s ceiling');
  assert.equal(count(app, /setDeviceVolume\([^)]*force/g), 1, 'something besides "find the tablet" overrides the volume ceiling');
  assert.equal(count(app, /\bsetDeviceVolume\(/g), 4, 'the device volume is set from a place this guard does not know');

  // A SIREN THAT NEVER ENDS STILL OWES THE LEVEL (v1.2.0 review). Only this page's timer puts
  // the level back, so an app closed or killed mid-ring left a tablet with no ceiling at 100.
  // (1) the level owed is on disk BEFORE the volume goes up…
  const owed = at(ring, 'if (remoteRingRestore >= 0) await writeRemotePref(REMOTE_RING_KEY, { back: remoteRingRestore });', 'remoteRing',
    'the level a siren owes is no longer written down — an app killed mid-ring leaves the tablet at full volume');
  assert.ok(at(ring, 'remoteRingRestore = d && Number.isFinite(d.volume) ? d.volume : -1;', 'remoteRing', 'the level before the siren is no longer read') < owed && owed < loud,
    'the level owed is written down after the volume already went up');
  // (2) …follows a level the parent sets while the siren sounds…
  assert.match(fnBody(app, 'async function remoteVolume('),
    /remoteRingRestore = v;\s*if \(remoteRingRestore !== null && remoteRingRestore >= 0\) await writeRemotePref\(REMOTE_RING_KEY, \{ back: remoteRingRestore \}\);/,
    'a level set during a siren is put back by the siren but not by the launch after a siren that never ended');
  // (3) …and is struck off only once the level IS back — never awaited: a siren that begins
  // during an await there has its hold released by the lines that follow
  const paid = at(stop, 'writeRemotePref(REMOTE_RING_KEY, null);', 'stopRemoteRing',
    'a finished siren leaves its record on disk — the next launch turns the volume down for no reason');
  assert.ok(forget < paid && paid < stop.indexOf("remoteReleaseVideo('ring');"), 'the record is struck off before the level was put back');
  assert.doesNotMatch(stop, /await writeRemotePref\(REMOTE_RING_KEY/, 'the stop waits on the disk before it releases the hold — a siren that begins meanwhile loses it');
  // (4) the next launch settles it: the decision is the pure one (that its setter is never
  // forced stands above, beside the ceiling's one override), and the record is owed ONCE
  // (removed before the level is touched)
  const settle = fnBody(app, 'async function remoteSettleRing(');
  assert.match(settle, /const back = ringLeftover\(rec, d \? d\.volume : null\);\s*if \(back !== null\) await setDeviceVolume\(back\);/,
    'the launch after an unfinished siren no longer asks ringLeftover what to put back');
  const mine = at(settle, 'if (remoteRingRestore !== null) return;', 'remoteSettleRing', 'a siren that began during the read has its record removed under it');
  const struck = at(settle, 'await writeRemotePref(REMOTE_RING_KEY, null);', 'remoteSettleRing', 'the record is never removed — every launch turns the volume down again');
  assert.ok(mine < struck && struck < settle.indexOf('ringLeftover('), 'the record is removed after the level was touched — a launch that dies there owes it twice');
  assert.match(fnBody(app, 'function initRemote('), /remoteSettleRing\(\)\.catch\(\(\) => \{\}\);/, 'a siren the last launch never finished is no longer settled at launch');
  assert.equal(count(app, /\bremoteSettleRing\(/g), 2, 'the leftover of a siren is settled from somewhere besides the launch');
  assert.match(app, /const REMOTE_RING_KEY = 'remote:ring';/, 'the siren\'s record moved to another key — an update would orphan the one on disk');

  // The hold is the APP's pause: marking it a person's would stop a call (v1.0.72) and
  // the boot nudge from ever resuming it. And whether it carries on is ONE pure decision.
  const holdFn = fnBody(app, 'function remoteHoldVideo(');
  assert.doesNotMatch(holdFn, /markUserToggle/, 'a card\'s pause is marked as the child\'s own — the video never resumes');
  // EVERY card asks the pure rule (remotelogic.cardHoldPlan), with the three facts it
  // needs: a video that started again under a card already up is paused by the NEXT card
  // — the siren's — and a card that finds silence keeps what the cards before it hold
  assert.match(holdFn, /^\{\s*const st = playbackState\(\);\s*const plan = cardHoldPlan\(\{\s*playingKey: st && st\.playing && currentWatch && isPlayerLive\(\) \? currentWatch\.key : null,\s*heldKey: remoteHeldKey,\s*cardsUp: remoteHolds\.size\s*\}\);\s*remoteHeldKey = plan\.heldKey;\s*if \(plan\.pause\) pauseCurrent\(\);\s*remoteHolds\.add\(why\);\s*\}$/,
    'a card no longer asks the pure rule what to hold: a second card overwrites what the first one held — or a video that started under a card plays on under the siren, at full volume');
  // …and NOTHING STARTS UNDER THE SIREN. Whatever started a video while the level is at
  // 100 (a headset key, the notification's ▶, a nudge, the countdown), the player's own
  // "it started" stops it again and remembers it as the one to carry on with — the
  // backstop behind every door, the ones nobody thought of included. Never a person's
  // pause, and never under a MESSAGE: a parent's "play" under a message card is allowed.
  const started = fnBody(app, 'function remoteVideoStarted(');
  assert.doesNotMatch(started, /markUserToggle/, 'the siren\'s pause is marked as the child\'s own — the video never carries on after it');
  assert.match(started, /^\{\s*pauseRemoteMedia\(\);\s*if \(!\(remoteHolds\.has\('ring'\) \|\| remoteHolds\.has\('call'\)\) \|\| !currentWatch \|\| !isPlayerLive\(\)\) return;\s*remoteHeldKey = currentWatch\.key;\s*pauseCurrent\(\);\s*\}$/,
    'a video that starts while the siren sounds, or while a call is on, plays on — or one started under a message card is stopped too');
  assert.equal(count(app, /\bremoteVideoStarted\(/g), 2, 'the player\'s "it started" is handled from a place this guard does not know');
  // …and what is OVER is not held: the count to the next video waits under a card (below),
  // so a card can leave while the finished player is still the current one — its leaving
  // must not press play on it. Both engines' one exit says so, before anything else.
  assert.match(fnBody(app, 'function remoteVideoEnded('), /^\{ remoteHeldKey = null; \}$/, 'a video that finished is still remembered as the one to carry on with');
  assert.match(app, /onExit: \(reason\) => \{\s*remoteVideoEnded\(\);/,
    'a card that leaves presses play on a video that has finished — the player\'s exit no longer drops the hold, or not before the exit is handled');
  assert.equal(count(app, /\bremoteVideoEnded\(/g), 2, 'the player\'s "it is over" is handled from a place this guard does not know');
  // the two doors that ARE known are shut where they stand: the countdown to the next
  // video WAITS while a card is up (it used to run on, and the next video opened and
  // played under the card), and the play nudge stands down
  assert.match(fnBody(app, 'function countdownThen('), /autoplayTimer = setInterval\(\(\) => \{\s*if \(remoteHolds\.size\) return;\s*left -= 1;/,
    'the countdown runs on under a parent\'s card — the next video opens, and plays, under it');
  const nudge = fnBody(app, 'function armBootPlayNudge(');
  assert.ok(at(nudge, 'if (remoteHolds.size) return;', 'armBootPlayNudge', 'the play nudge kicks a video a card is holding — it plays under the card')
    < at(nudge, 'const act = bootPlayNudge({', 'armBootPlayNudge', 'lost the nudge\'s decision'), 'the nudge decides before asking whether a card holds the video');
  const release = fnBody(app, 'function remoteReleaseVideo(');
  assert.match(release, /if \(!remoteHolds\.delete\(why\) \|\| remoteHolds\.size\) return;/, 'the video carries on while another card still covers it');
  // the website a card had to close comes back when the LAST card is gone: after the early
  // return that keeps a second card's hold, and never awaited (the video is decided first)
  assert.match(release, /if \(!remoteHolds\.delete\(why\) \|\| remoteHolds\.size\) return;\s*remoteSiteReturn\(\)\.catch\(\(\) => \{\}\);/,
    'the website a card closed never comes back (or comes back while another card is still up)');
  const closeSite = fnBody(app, 'async function remoteCloseSiteForCard(');
  assert.match(closeSite, /^\{\s*if \(!siteViewerOpen\) return;/, 'a card "closes" a website that is not open — and remembers a page nobody was on');
  // remembered ONCE per run of cards: a second card must not overwrite the page with nothing
  // …the page the child is ON, read from the viewer BEFORE it closes (closing clears its page),
  // as the padlock reads it. The opening page is only the fallback for a viewer that does not answer.
  const read = at(closeSite, 'const here = (await siteViewerCurrentUrl()) || lockCandidateSiteUrl;', 'remoteCloseSiteForCard',
    'the card gives the child back the page the viewer was OPENED on, not the one the child is on');
  const remember = at(closeSite, 'if (!remoteSiteBack) remoteSiteBack = { url: here, view, pid };', 'remoteCloseSiteForCard',
    'the page a card closed is not remembered (or a second card forgets it)');
  const shut = at(closeSite, 'await closeSiteViewer();', 'remoteCloseSiteForCard', 'the website is no longer closed for a card');
  // the profile is read BEFORE the wait for the page: a switch during that wait is not this site's
  const pidAt = at(closeSite, 'const pid = activeProfileId;', 'remoteCloseSiteForCard', 'the profile the site was open under is read after the wait for its page');
  assert.ok(pidAt < read, 'a profile switch during the wait for the page is stamped on the site a child had open under the previous one');
  assert.ok(read < remember && remember < shut, 'the page is read, remembered, and only then is the viewer closed — closing clears its page');
  assert.ok(closeSite.indexOf('if (REMOTE_PARENT_VIEWS.includes(view)) return;') < read, 'a parent\'s page is read as the child\'s');
  // never a PARENT's viewer: nothing moves under a parent's hands (the commandGate rule)
  assert.match(closeSite, /const view = cur \? cur\.name : '';\s*if \(REMOTE_PARENT_VIEWS\.includes\(view\)\) return;/,
    'a card closes the website a PARENT has open over the parent screen (a sign-in thrown away)');
  assert.ok(closeSite.indexOf('if (REMOTE_PARENT_VIEWS.includes(view)) return;') < remember, 'a parent\'s page is remembered as the child\'s to reopen');
  assert.match(closeSite, /await closeSiteViewer\(\);\s*siteViewerOpen = false;\s*\}$/, 'the app still believes a website is open after a card closed it');
  const siteBack = fnBody(app, 'async function remoteSiteReturn(');
  assert.match(siteBack, /if \(remoteHolds\.size \|\| remoteSiteBack !== back\) return;\s*remoteSiteBack = null;/,
    'a website reopens under a card that came up meanwhile — or is reopened twice');
  assert.match(siteBack, /const plan = siteReturnPlan\(\{[\s\S]*?\}\);/, 'whether the website comes back left the pure rule');
  for (const input of ['url: back.url,', 'sameView: !!cur && cur.name === back.view && activeProfileId === back.pid,',
    'blocked: g.parentScreen || g.busy || g.locked || siteViewerOpen,', "siteLock: containState.active && containState.mode === 'site'"]) {
    assert.ok(siteBack.includes(input), `the website's return no longer sees "${input.replace(/,$/, '')}"`);
  }
  assert.match(siteBack, /if \(plan === 'locked-site'\) await openLockedSite\(containState\.siteUrl\);\s*else if \(plan === 'reopen'\) await openLockedSiteOrPlain\(back\.url\);/,
    'the website comes back on a path the pure rule does not judge');
  assert.equal(count(siteBack, /await open\w+\(/g), 2, 'the website is reopened on a third path');
  // …and a card that came up WHILE the viewer was opening must not end up under it
  assert.match(siteBack, /if \(remoteHolds\.size\) await remoteCloseSiteForCard\(\);\s*\}$/,
    'a card that arrives while the website is reopening is left under it');
  assert.match(release, /if \(overlayResume\(\{[\s\S]*?\}\)\) resumeCurrent\(\);\s*\}$/, 'the resume decision left the pure rule');
  assert.equal(count(release, /resumeCurrent\(/g), 1, 'the video is resumed on a path the pure rule does not judge');
  // …and it is handed the LIVE facts — a constant in any of these seats answers "resume"
  // (or "stay paused") for every video, whatever happened under the card
  for (const input of ['heldKey,', 'currentKey: currentWatch ? currentWatch.key : null,', 'live: isPlayerLive(),',
    "locked: nav.isActive('locked'),", 'playing: !!(st && st.playing),', 'userPaused: !!(st && st.userPaused)']) {
    assert.ok(release.includes(input), `the resume decision no longer sees "${input.replace(/,$/, '')}"`);
  }

  // BACK closes the card on top first; otherwise it walks the screen under a card the child is looking at
  assert.match(app, /onBackButton\(\(\) => \(remoteOverlayBack\(\) \? true : nav\.handleBack\(\)\)\);/, 'BACK no longer closes a parent\'s card first');
  const backFn = fnBody(app, 'function remoteOverlayBack(');
  const backMsg = at(backFn, "if (up('rc-msg'))", 'remoteOverlayBack', 'BACK no longer closes a message');
  assert.ok(at(backFn, "if (up('rc-ring'))", 'remoteOverlayBack', 'BACK no longer stops the siren') < backMsg,
    'BACK closes the message under the siren before the siren');
  // …and the recorded message is the BOTTOM card: BACK reaches it last
  assert.ok(backMsg < at(backFn, "if (up('rc-media')) { dismissRemoteMedia(); return true; }", 'remoteOverlayBack', 'BACK no longer closes a recorded message'),
    'BACK closes the recorded message under a written one before the written one');
  assert.equal(count(backFn, /if \(up\('rc-/g), 3, 'BACK knows a card this guard does not — where does it stand in the stack?');
});

test('the parent\'s cards stack in ONE order — recorded message, written message, siren — and the remote, BACK and the focus follow it (v1.2.0)', () => {
  // Three cards can be up at once. Which is on top is decided in ONE place — their order
  // in the document — and three things must agree with it, or a child presses a button on
  // a card they cannot see: where the remote's arrows live, what BACK closes (above), and
  // where the focus goes when a card comes or leaves.
  const html = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');
  assert.deepEqual([...html.matchAll(/<div id="([^"]+)" class="rc-overlay[ "]/g)].map((m) => m[1]), ['rc-media', 'rc-msg', 'rc-ring'],
    'the cards\' order in the page changed — it IS their stacking order (the siren on top, the recorded message at the bottom)');
  assert.equal(count(html, /class="[^"]*\brc-overlay\b/g), 3, 'a fourth card — where does it stand in the stack, and who closes it?');
  // the stylesheet lifts the siren and nothing else: the two message cards share a level,
  // so the document order is what puts the written one over the recorded one
  const css = read('www/css/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\.rc-overlay \{[^}]*\bz-index: 80;/, 'the cards lost their level');
  assert.match(css, /\.rc-overlay-ring \{ z-index: 81;/, 'the siren\'s card is no longer above the others');
  assert.doesNotMatch(css, /#rc-(media|msg|ring)\b[^{}]*\{[^}]*z-index/, 'a card is lifted by its id — the document order no longer says which card is on top');
  // the remote's arrows live in the LAST card up (ui/dpad.js)…
  assert.match(code('ui/dpad.js'), /const cards = document\.querySelectorAll\('\.rc-overlay:not\(\.hidden\)'\);\s*const rc = cards\.length \? cards\[cards\.length - 1\] : null;/,
    'the remote\'s arrows no longer live in the top card — with two cards up they walk the one underneath');
  // …and a card OWNS the remote while it is up: under one the watch view is never in
  // "player mode" (OK paused and played the video UNDER the card while no arrow could
  // reach the card's own button), and a video opened under it takes no focus away
  const dpad = code('ui/dpad.js');
  assert.match(dpad, /const cardUp = \(\) => !!document\.querySelector\('\.rc-overlay:not\(\.hidden\)'\);/, 'the remote no longer knows that a card is up');
  assert.match(dpad, /const watchMode = nav\.isActive\('watch'\) && !isModalOpen\(\) && !cardUp\(\);/,
    'under a parent\'s card the remote drives the VIDEO — OK plays it under the card, and no arrow reaches the card\'s own button');
  assert.match(fnBody(dpad, 'function onViewChange(', 'dpad.js'), /^\{\s*if \(cardUp\(\)\) return;/,
    'a video opened under a card (a parent\'s "play") takes the focus off the card\'s button');
  // …and while the count to the next video is up, the remote's OK and arrows never reach the video
  // under it: that video is over. The watch view asks the DOM; the pure rule decides (player.test.mjs)
  assert.match(dpad, /const countUp = \(\) => \{ const el = document\.getElementById\('autoplay-next'\); return !!el && !el\.classList\.contains\('hidden'\); \};/,
    'the remote no longer knows that the count to the next video is up');
  const keys = fnBody(dpad, 'function onKeyDown(', 'dpad.js');
  const asked = at(keys, 'const over = countUp();', 'onKeyDown', 'the player keys never ask whether the count is up');
  for (const call of ["handleTvKey('toggle', { over })", "handleTvKey('back', { over })", "handleTvKey('fwd', { over })"]) {
    assert.ok(keys.includes(call) && asked < keys.indexOf(call),
      `the remote reaches a finished video under the count: ${call} is not told that it is over`);
  }
  // …and the app asks the same question the same way
  assert.match(fnBody(app, 'function topRemoteOverlay('),
    /^\{\s*const ups = document\.querySelectorAll\('\.rc-overlay:not\(\.hidden\)'\);\s*return ups\.length \? ups\[ups\.length - 1\] : null;\s*\}$/,
    'the app\'s "which card is on top" is no longer the last one up');
  // a card that comes up UNDER another (a message during the siren) leaves the focus alone:
  // the remote's OK would otherwise answer a message nobody has read
  const show = fnBody(app, 'function showRemoteOverlay(');
  const shown = at(show, "el.classList.remove('hidden');", 'showRemoteOverlay', 'the card is never shown');
  const under = at(show, 'if (topRemoteOverlay() !== el) return;', 'showRemoteOverlay', 'a card that comes up under another takes the focus');
  assert.ok(shown < under && under < at(show, 'btn.focus(', 'showRemoteOverlay', 'a card no longer takes the focus at all — a TV remote cannot answer it'),
    'showRemoteOverlay focuses the card before asking whether it is the one on top');
  // a card that LEAVES hands the focus to the one now on top — not to a button that has left the screen
  const hide = fnBody(app, 'function hideRemoteOverlay(');
  const hidden = at(hide, "if (el) el.classList.add('hidden');", 'hideRemoteOverlay', 'the card is never hidden');
  assert.ok(hidden < at(hide, 'const top = topRemoteOverlay();', 'hideRemoteOverlay', 'a closing card no longer hands the focus on'),
    'hideRemoteOverlay asks which card is on top before the closing one is gone');
  assert.match(hide, /if \(!top \|\| top\.contains\(document\.activeElement\)\) return;\s*const btn = top\.querySelector\('button:not\(\.hidden\)'\);\s*if \(btn\) \{ try \{ btn\.focus\(/,
    'the focus handed on lands on a hidden button, or is taken from a card that already has it');
});

/* ------------------------------------------------------------------ a recorded message */

test('a recorded message: the tablet only PLAYS — a file the family\'s own Drive vouches for, and its card promises nothing early (v1.2.0)', () => {
  const media = fnBody(app, 'async function remoteMedia(');
  // ORDER: what Drive says the file is → refused, or fetched → the answer → the card
  const info = at(media, 'const got = await driveMedia.info(file);', 'remoteMedia', 'a recording is fetched before Drive was asked what it is');
  assert.match(media, /const refuse = mediaRefusal\(got\.state\);/, 'whether a file may be played is no longer the pure rule\'s to say');
  const refuse = at(media, 'if (refuse) return { ok: false, code: refuse };', 'remoteMedia', 'a file Drive does not vouch for is fetched anyway');
  const load = at(media, 'const loaded = loadRemoteMedia(m);', 'remoteMedia', 'the recording is never fetched');
  const race = at(media, "const first = await Promise.race([loaded, remoteSleep(MEDIA_ANSWER_WAIT_MS).then(() => 'loading')]);", 'remoteMedia',
    'the phone waits for the whole download — a slow line is reported as a slow TABLET');
  assert.match(media, /const failed = mediaFirstAnswer\(first\);/, 'what the phone is told first is no longer the pure rule\'s to say');
  const failed = at(media, 'if (failed) { releaseRemoteMedia(m); return { ok: false, code: failed }; }', 'remoteMedia',
    'a recording that did not arrive is answered "shown" — or its player is never let go');
  const site = at(media, 'await remoteCloseSiteForCard();', 'remoteMedia', 'the card is drawn under an open website — the child never sees it');
  const full = at(media, 'exitAnyFullscreen();', 'remoteMedia', 'the card is drawn under a fullscreen video — the child never sees it');
  const take = at(media, 'remoteMediaCard = m;', 'remoteMedia', 'the card on screen is no longer recorded');
  const hold = at(media, "remoteHoldVideo('media');", 'remoteMedia', 'the video keeps playing over a recorded message');
  const show = at(media, "$('rc-media').classList.remove('hidden');", 'remoteMedia', 'the card is never shown');
  const settle = at(media, 'settleRemoteMedia(m, first);', 'remoteMedia', 'the card is shown and never painted');
  const done = at(media, 'return { ok: true };', 'remoteMedia', 'a shown recording is never answered');
  // an OLDER recording never comes up over a newer one: every command is counted before it
  // first yields, and after the LAST thing that yields the count is asked again
  assert.match(media, /^\{\s*const seq = \+\+remoteMediaSeq;/, 'a recording is no longer counted before it first yields — a later one cannot be told from it');
  const newer = at(media, "if (seq !== remoteMediaSeq) { releaseRemoteMedia(m); return { ok: false, code: 'expired' }; }", 'remoteMedia',
    'a recording whose handler outlived its time comes up over the newer one shown meanwhile — or keeps its bytes when it is dropped');
  assert.equal(count(app, /\bremoteMediaSeq\b/g), 3, 'the recordings\' count is written from a place this guard does not know');
  assert.ok(info < refuse && refuse < load && load < race && race < failed && failed < site && site < newer && newer < full && full < take
    && take < hold && hold < show && show < settle && settle < done, 'remoteMedia: a step of the recorded message moved out of its order');
  // Nothing yields between asking "is a newer one here?", taking the card and answering: a
  // second recording arriving in that gap would be painted with the first one's player
  assert.doesNotMatch(media.slice(newer, done), /\bawait\b/, 'remoteMedia yields between taking the card and showing it');
  assert.match(media, /const before = remoteMediaCard;\s*remoteMediaCard = m;\s*if \(before\) releaseRemoteMedia\(before\);/,
    'the recording this one replaces keeps its player and its bytes — up to 64 MB each, for as long as the app runs');
  assert.match(media, /if \(first === 'loading'\) loaded\.then\(\(late\) => settleRemoteMedia\(m, late\)\);/,
    'a recording that was still on its way never arrives on its card');
  // its focus is its own painter's — showRemoteOverlay would hand the remote to a card under the siren
  assert.doesNotMatch(media, /showRemoteOverlay\(/, 'the recorded message takes the focus the way a top card does — it can come up UNDER the siren');
  assert.match(media, /auto: auto === true,/, 'a junk "auto" plays the recording by itself');

  // the fetch: nothing is built for a card that is already gone, and the player answers within a bound
  const loadFn = fnBody(app, 'async function loadRemoteMedia(');
  const got = at(loadFn, 'const got = await driveMedia.download(m.info, { signal: m.stop.signal });', 'loadRemoteMedia',
    'the recording is no longer fetched through the Drive door — or a closed card can no longer stop its download');
  const gone = at(loadFn, "if (!got.ok || m.gone) return 'fetch';", 'loadRemoteMedia',
    'a player is built for a card that was closed while the bytes were on their way — the whole recording stays in memory with nobody to let it go');
  const make = at(loadFn, "document.createElement(m.info.kind === 'video' ? 'video' : 'audio')", 'loadRemoteMedia', 'lost the player');
  const src = at(loadFn, 'el.src = m.url;', 'loadRemoteMedia', 'the player is never given the recording');
  assert.ok(got < gone && gone < make && make < src, 'loadRemoteMedia: the player is built before it is known that the recording arrived');
  for (const listener of ["el.addEventListener('loadedmetadata', () => resolve('ready'), { once: true });",
    "el.addEventListener('error', () => resolve('play'), { once: true });",
    "for (const ev of ['playing', 'pause', 'ended', 'error']) el.addEventListener(ev, () => onRemoteMediaEvent(m, ev));",
    // a picture that became known only AFTER the card was offered (a silent player): painted again as the video it is
    "el.addEventListener('loadedmetadata', () => { if (remoteMediaCard === m && m.phase !== 'loading') paintRemoteMedia(); });"]) {
    assert.ok(at(loadFn, listener, 'loadRemoteMedia', 'the player lost a listener: ' + listener) < src, 'a listener is added after the player was given the recording — its first event is missed');
  }
  // a player that says NOTHING is offered anyway, after a bound: never a card "on its way" for ever
  assert.ok(at(loadFn, "remoteSleep(MEDIA_DECODE_WAIT_MS).then(() => resolve('ready'));", 'loadRemoteMedia',
    'a player that says nothing about the bytes it holds leaves its card "on its way" for ever') < src, 'the bound starts after the player was started');
  assert.match(loadFn, /\} catch \{ return 'play'; \}\s*\}$/, 'a player that cannot be built throws out of the command instead of answering "cannot play"');
  // the card's own two buttons are the only controls: native ones would cover "סגירה" on a small screen
  assert.doesNotMatch(loadFn, /controls|autoplay|\.muted|\.loop/, 'the recorded message\'s player grew native controls or plays by itself');
  assert.equal(count(app, /URL\.createObjectURL\(got\.blob\)/g), 1, 'a second address is made for the recording — only one is ever revoked');

  // the card moves only for the recording that is ON it
  assert.match(fnBody(app, 'function settleRemoteMedia('),
    /^\{\s*if \(remoteMediaCard !== m\) return;\s*m\.phase = mediaLoadedPhase\(how\);\s*paintRemoteMedia\(\);\s*if \(m\.phase === 'ready' && m\.auto\) playRemoteMedia\(\);\s*\}$/,
    'a recording that was replaced or closed still paints the card — or "play at once" plays one that is not ready');
  assert.match(fnBody(app, 'function onRemoteMediaEvent('),
    /^\{\s*if \(remoteMediaCard !== m \|\| m\.phase === 'loading'\) return;\s*const next = mediaPhaseOn\(ev\);\s*if \(!next\) return;\s*m\.phase = next;\s*paintRemoteMedia\(\);\s*\}$/,
    'a player\'s event moves a card that is not its own — or one whose fate the fetch has not said yet');
  const paint = fnBody(app, 'function paintRemoteMedia(');
  assert.match(paint, /const kind = mediaShownKind\(\{ kind: m\.info\.kind, phase: m\.phase, videoWidth: m\.el \? m\.el\.videoWidth : 0 \}\);\s*const v = mediaCardView\(\{ kind, phase: m\.phase \}\);/,
    'the card no longer shows what the recording is ON THIS DEVICE — a clip whose picture cannot be decoded gets a black frame');
  assert.doesNotMatch(paint, /innerHTML|outerHTML|insertAdjacentHTML/, 'the card writes HTML');
  assert.ok(at(paint, 'if (remoteMediaCovered()) return;', 'paintRemoteMedia', 'the card takes the focus from the card that covers it')
    < at(paint, '.focus({ preventScroll: true })', 'paintRemoteMedia', 'the card never focuses its button — a TV remote cannot press it'),
    'paintRemoteMedia focuses its button before asking whether another card covers it');
  // WHERE the focus goes is one pure rule (medialogic.mediaCardFocus) — a ▶ that has just
  // left the card must not keep it, or a TV remote presses a button nobody can see
  assert.ok(at(paint, "const hadPlay = !play.classList.contains('hidden');", 'paintRemoteMedia', 'the card no longer knows whether it HAD a play button')
    < at(paint, "play.classList.toggle('hidden', !v.play);", 'paintRemoteMedia', 'the play button is never shown or hidden'),
    'whether the card had a play button is read after it was painted — it is then always what it has now');
  assert.match(paint, /const to = mediaCardFocus\(\{ play: !!v\.play, hadPlay, active: active === play \? 'play' : active === close \? 'close' : null \}\);\s*if \(to\) \{ try \{ \(to === 'play' \? play : close\)\.focus\(\{ preventScroll: true \}\); \}/,
    'where the focus goes after a repaint is no longer the pure rule\'s to say — a hidden ▶ can keep it, and a TV remote then presses nothing');
  assert.equal(count(paint, /\.focus\(/g), 1, 'the card focuses a button on a path the pure rule does not judge');

  // PLAYING: only while its card can be SEEN, on top — and never beside the video under it.
  // In the system's floating window the window shows the player alone: the card is under
  // it, and a recording would play there with nothing to see and no "close" to press.
  assert.match(app, /const remoteMediaCovered = \(\) => remoteHolds\.has\('ring'\) \|\| remoteHolds\.has\('msg'\) \|\| remoteHolds\.has\('call'\) \|\| inPipMode;/,
    'a recorded message no longer knows what covers it — the siren, a written message, a call, or the floating window');
  const play = fnBody(app, 'function playRemoteMedia(');
  assert.match(play, /^\{\s*const m = remoteMediaCard;\s*if \(!m \|\| !m\.el \|\| remoteMediaCovered\(\)\) return;/,
    'a recorded message plays under the siren (the level is at 100, for the siren) or under a message nobody can see past');
  const quiet = at(play, 'if (st && st.playing && currentWatch && isPlayerLive()) { remoteHeldKey = currentWatch.key; pauseCurrent(); }', 'playRemoteMedia',
    'a video that started again under the card keeps playing beside the recording — two soundtracks');
  assert.ok(quiet < at(play, 'const p = m.el.play();', 'playRemoteMedia', 'the recording is never played'), 'the recording starts before the video under it is silenced');
  assert.doesNotMatch(play, /markUserToggle/, 'the pause a recording makes is marked as the child\'s own — the video never carries on when the card is closed');
  assert.match(play, /if \(p && typeof p\.catch === 'function'\) p\.catch\(\(\) => \{\}\);/, 'a refused play() is an unhandled rejection');
  // started from exactly two places: a child's press, and the parent's "play at once" when it is ready
  assert.equal(count(app, /\bplayRemoteMedia\b/g), 3, 'a recorded message starts playing from a place this guard does not know');
  // ONE SOUND, the other way round: the video under the card starting again silences the recording
  assert.match(app, /onPlayState: \(playing\) => \{ republishBackgroundState\(playing\)\.catch\(\(\) => \{\}\); refreshPipState\(\)\.catch\(\(\) => \{\}\); remoteStatusChanged\(\); if \(playing\) remoteVideoStarted\(\); \},/,
    'a video started under the card (a parent\'s "play", a headset key) plays beside the recorded message — and under the siren, at full volume');
  assert.match(fnBody(app, 'function remoteVideoStarted('), /^\{\s*pauseRemoteMedia\(\);/, 'the video starting again no longer silences the recorded message');
  // the siren and a written message cover it: it must not play on underneath
  const ring = fnBody(app, 'async function remoteRing(');
  assert.ok(at(ring, 'pauseRemoteMedia();', 'remoteRing', 'a recorded message keeps playing under the siren')
    < at(ring, 'await setDeviceVolume(100, { force: true });', 'remoteRing', 'lost the siren\'s level'), 'the level goes to 100 while a recorded message is still playing — it is what blasts');
  const say = fnBody(app, 'async function remoteSay(');
  assert.ok(at(say, 'pauseRemoteMedia();', 'remoteSay', 'a recorded message keeps playing under a written one — and over the voice that reads it')
    < at(say, 'if (speak) speakText(t)', 'remoteSay', 'lost the spoken message'), 'the written message is read aloud over the recorded one');
  // …nor behind a dark screen: both ways of leaving the foreground, before the goodbye that stays LAST
  for (const anchor of ['onAppPause(() => {', 'onPipHidden(() => {']) {
    const body = handlerBody(app, anchor);
    assert.ok(at(body, 'pauseRemoteMedia();', anchor, 'a recorded message keeps playing with the app in the background')
      < at(body, 'remoteForeground(false);', anchor, 'lost the goodbye'), anchor + ': the recorded message is paused after the goodbye');
  }
  // (Shrinking into the floating window needs a video that is PLAYING, and a recording is
  // never playing beside one — so nothing is pinned about that moment here. What holds in
  // the window is remoteMediaCovered, above: a recording does not start there.)

  // letting go: the bytes are up to 64 MB, and a released recording can never be built again
  const release = fnBody(app, 'function releaseRemoteMedia(');
  assert.match(release, /^\{\s*m\.gone = true;/, 'a released recording is still built when its bytes arrive');
  // …and its transfer is given up (v1.2.0 review): a card closed while the recording was
  // on its way used to go on downloading all of it. Every recording carries its own
  // controller from the moment it exists — one made later could be released before it had one
  assert.match(release, /m\.gone = true;\s*(?:\/\/[^\n]*\s*)*m\.stop\.abort\(\);/, 'a released recording goes on downloading for a card that is gone');
  assert.match(fnBody(app, 'async function remoteMedia('), /const m = \{[^}]*\bgone: false, stop: new AbortController\(\) \};/,
    'a recording is created without the handle that stops its download');
  assert.equal(count(app, /\bm\.stop\b/g), 2, 'a recording\'s download is stopped (or its handle replaced) from a place this guard does not know');
  assert.match(release, /try \{ el\.pause\(\); el\.removeAttribute\('src'\); el\.load\(\); \} catch \{\s*\}\s*el\.remove\(\);/, 'the player is not emptied and removed — the recording stays decoded in memory');
  assert.match(release, /if \(m\.url\) \{ try \{ URL\.revokeObjectURL\(m\.url\); \} catch \{\s*\} \}/, 'the recording\'s address is never revoked — its bytes live as long as the page');
  assert.match(fnBody(app, 'function dismissRemoteMedia('),
    /^\{\s*const m = remoteMediaCard;\s*remoteMediaCard = null;\s*if \(m\) releaseRemoteMedia\(m\);\s*hideRemoteOverlay\('rc-media'\);\s*remoteReleaseVideo\('media'\);\s*\}$/,
    'closing the card no longer lets the recording go, hides the card and lets the video carry on — in that order');
  const init = fnBody(app, 'function initRemote(');
  assert.match(init, /\$\('rc-media-play'\)\.addEventListener\('click', playRemoteMedia\);\s*\$\('rc-media-close'\)\.addEventListener\('click', dismissRemoteMedia\);/,
    'the card\'s two buttons are no longer wired');
});

test('a running overt peek ends the moment the tablet is covered or left, and its status and clips are read from the places that own them (v1.3.0)', () => {
  // a peek is a foreground act: leaving the foreground (the pause), a picture-in-picture window,
  // and a full-screen video or a website over the app each end a running peek (peek.js: foreground, covered)
  assert.match(block(app, app.indexOf('onAppPause(() => {')), /if \(inPipMode\) return;[\s\S]*peekCapture\.onBackground\(\);/);
  assert.match(block(app, app.indexOf('onPipChanged((active) => {')), /if \(active\) peekCapture\.onBackground\(\);/);
  assert.match(block(app, app.indexOf('const onFullscreenChange = () => {')), /if \(entering\) peekCapture\.onCovered\(\);/);
  // every site the app opens OVER itself ends a running peek first: the banner is under the website
  const opens = [...app.matchAll(/await openSiteViewer\(/g)].map((m) => m.index);
  assert.ok(opens.length >= 5, 'the site openings are all still there');
  for (const at of opens) {
    assert.match(app.slice(Math.max(0, at - 400), at), /peekCapture\.onCovered\(\);/, `the site opening at ${at} ends a running peek first`);
  }
  // the tablet's status says whether a peek runs, and why the last one ended — and the leftover clips are swept at start-up
  assert.match(fnBody(app, 'async function remoteAppStatus('), /out\.peek = peekCapture\.state\(\);[\s\S]*out\.peekWhy = peekCapture\.lastReason\(\);/);
  assert.match(fnBody(app, 'function initRemote('), /sweepPeekClips\(\)/);
  // the clips list shows when each one stops being kept (the 30 days), and the viewer's picture goes to the parent's live box
  assert.match(app, /keepUntil: peekKeepUntil\(f\.at\)/);
  assert.match(app, /attach: \(stream\) => /);
});

test('the parent tab shows the overt peek through what it is HANDED — never the engine, never a capture API (v1.3.0)', () => {
  const rp = code('ui/remotepanel.js');
  // the live picture is bound once, at mount; the kept clips are read when the tab comes on screen and leave with it
  assert.match(rp, /deps\.peek\.bindPicture\(setLivePicture\)/);
  assert.match(fnBody(rp, 'async function showPanel(', 'ui/remotepanel.js'), /if \(visible\) loadPeekClips\(\)/);
  assert.match(fnBody(rp, 'function hidePanel(', 'ui/remotepanel.js'), /closePeekClip\(\);/);
  // the members the panel reads from the handed peek are a closed list: nothing else of the engine is reachable from here
  const allowed = new Set(['viewer', 'viewer.start', 'viewer.stop', 'viewer.phase', 'viewer.reason',
    'self', 'self.state', 'self.why', 'self.arm', 'self.disarm', 'clips', 'openClip', 'bindPicture']);
  const read = new Set([...rp.matchAll(/deps\.peek\.([\w.]+)/g)].map((m) => m[1]));
  assert.ok(read.size > 0, 'the panel reads the handed peek');
  for (const member of read) assert.ok(allowed.has(member), `the panel reads deps.peek.${member}, which is not on its list`);
  assert.doesNotMatch(rp, /createPeekCapture|createPeekViewer|peekCapture|getDisplayMedia/);
});

test('the Drive door for recorded messages: ONE, never a consent screen on a child\'s tablet, a recording is uploaded and swept only by the PHONE, a clip only by the overt peek (v1.2.0, v1.3.0)', () => {
  assert.equal(count(app, /\bmakeDriveMedia\(/g), 1, 'a second Drive door for recordings — which one does the sweep protect the backup through?');
  const doorAt = app.indexOf('const driveMedia = makeDriveMedia(');
  assert.ok(doorAt >= 0, 'lost the Drive door for recorded messages — re-anchor this guard');
  const door = block(app, doorAt);
  // the WebView's own fetch: a recording is up to 64 MB, and the native bridge would carry it as one base64 string
  assert.match(door, /fetchFn: \(\.\.\.a\) => window\.fetch\(\.\.\.a\),/, 'recordings no longer travel over the WebView\'s own fetch');
  // ⚠️ NEVER interactive: this runs on the CHILD's tablet when a command arrives
  assert.match(door, /getToken: \(\) => getAccessToken\(\{ interactive: false \}\),/, 'a recorded message can raise Google\'s consent screen on the child\'s tablet');
  assert.equal(count(app, /\bgetAccessToken\(/g), 1, 'the Drive token is asked for from a second place in app.js — interactively?');
  assert.match(door, /dropToken: \(\) => invalidateToken\('http-401'\),/, 'a token Drive refused keeps being handed out');
  // the family's backup, by the id this device last saw it under — and a read that fails
  // must THROW: an empty list would be "nothing to protect", and the sweep would run
  assert.match(door, /protectedIds: async \(\) => \{ const m = await db\.getMeta\('drive'\); return m && m\.dbFileId \? \[m\.dbFileId\] : \[\]; \}/,
    'the sweep no longer knows the family backup\'s id');
  assert.doesNotMatch(door, /catch/, 'a failed read of the backup\'s id is swallowed — the sweep runs with nothing protected');
  // one caller per verb. A RECORDING: the tablet's half READS (info, download); upload and sweep
  // are handed to the parent's tab and to nothing a command can run. A CLIP of the overt peek
  // (v1.3.0): the tablet UPLOADS it — through the capture's own deps, once a peek has ended — and
  // SWEEPS the clips at launch (sweepPeekClips, never a command); the PHONE lists and reads them.
  // Nothing a command can reach writes to Drive: pinned right below.
  // the location's four sealed-file verbs (v1.3.0, Phase 2) are called ONLY from locationDeps() — the one
  // adapter that hands them to locationsession.js — pinned just below with the same exactness.
  const callers = { info: 1, download: 1, upload: 1, sweep: 1, uploadClip: 1, sweepClips: 1, listClips: 1, downloadClip: 1,
    uploadSealedFile: 1, listSealedFiles: 1, downloadSealedFile: 1, deleteSealedFile: 1 };
  for (const [verb, n] of Object.entries(callers)) {
    assert.equal(count(app, new RegExp('\\bdriveMedia\\.' + verb + '\\(', 'g')), n, `driveMedia.${verb} is called from a place this guard does not know`);
  }
  // 13 = the declaration plus the twelve calls above (eight for recordings and clips, four sealed-file
  // verbs for the location). code() strips comments before the count, so a comment that names the door
  // does not move it. A new use of the door (a verb not listed above) moves this number, and must say why.
  assert.equal(count(app, /\bdriveMedia\b/g), 13, 'the Drive door is used outside its verbs');
  assert.equal(count(fnBody(app, 'function locationDeps('), /\bdriveMedia\.\w+\(/g), 4,
    'the location reaches the Drive door from somewhere other than locationDeps()');
  assert.doesNotMatch(fnBody(app, 'async function runRemoteCommand('), /driveMedia\./, 'a command reaches the Drive door');
  assert.doesNotMatch(fnBody(app, 'async function remotePeekCommand('), /driveMedia\./, 'the peek command reaches the Drive door directly');
  assert.match(fnBody(app, 'function sweepPeekClips('), /driveMedia\.sweepClips\(now\)/, 'the clip sweep moved, or no longer sweeps with the server clock (v1.3.1: never the device clock)');
  assert.match(block(app, app.indexOf('const peekCapture = createPeekCapture(')), /uploadClip: \(sealed, name\) => driveMedia\.uploadClip\(sealed, name\),/,
    'the capture uploads a clip some other way than the Drive door\'s own uploadClip');
  const init = fnBody(app, 'function initRemote(');
  assert.match(init, /media: \{ pick: remotePickMedia, upload: \(file\) => driveMedia\.upload\(file\), sweep: \(at\) => driveMedia\.sweep\(at\) \}/,
    'the parent tab is no longer handed its three verbs — or the upload and the sweep moved where a command could reach them');
  assert.ok(fnBody(app, 'async function remoteMedia(').includes('driveMedia.info(') && fnBody(app, 'async function loadRemoteMedia(').includes('driveMedia.download('),
    'the tablet\'s half no longer asks Drive what the file is, or no longer fetches it through the door');
  // the layers: the pure half imports nothing, the door imports only it and is HANDED its
  // token (it never signs in), and app.js alone builds it
  assert.deepEqual(importsOf(code('medialogic.js')), [], 'medialogic.js imports something — the pure half must import nothing');
  assert.deepEqual(importsOf(code('drivemedia.js')), ['./medialogic.js', './peeklogic.js'], 'drivemedia.js imports beyond its two pure halves — it is tested in node against an in-memory Drive');
  assert.doesNotMatch(code('drivemedia.js'), /gauth|getAccessToken|signIn|interactive|platform|httpRequest/,
    'the Drive door reaches for the sign-in or the native bridge itself instead of what it is handed');
  for (const [file, src] of CODE) {
    if (file === 'www/js/app.js') continue;
    assert.equal(importsOf(src).map((spec) => spec.split('/').pop()).includes('drivemedia.js'), false,
      `${file} imports the recorded-message Drive door — only app.js builds it`);
  }
});

test('the parent\'s side of a recorded message: chosen by a person, refused BEFORE it is uploaded, swept only after it arrived (v1.2.0)', () => {
  const panel = code('ui/remotepanel.js');
  const sec = fnBody(panel, 'function mediaSection(', 'remotepanel.js');
  // ORDER: is there a file and a tablet to show it? → upload → clean up → the command
  const refuse = at(sec, 'const no = mediaSendRefusal({ file, online: c.online });', 'mediaSection', 'a recording is uploaded before anything asked whether it may be sent');
  const stop = at(sec, "if (no) { setMsg(w.mediaMsg, { text: mediaErrorText(no), kind: 'err' }); return; }", 'mediaSection',
    'a refused recording is uploaded anyway — to Drive, for a tablet that is not there to show it');
  const up = at(sec, 'const up = await deps.media.upload(file);', 'mediaSection', 'the recording is never uploaded');
  const upFail = at(sec, "if (!up || up.ok !== true) { setMsg(w.mediaMsg, { text: mediaErrorText(up && up.error), kind: 'err' }); return; }", 'mediaSection',
    'a failed upload is followed by a command naming a file that does not exist');
  const sweep = at(sec, 'deps.media.sweep(up.at);', 'mediaSection', 'old recordings are never removed from the family\'s Drive');
  const send = at(sec, "const sent = await sendCmd(c, 'media', { file: up.id, auto: w.mediaAuto.input.checked });", 'mediaSection',
    'the tablet is never told about the recording');
  assert.ok(refuse < stop && stop < up && up < upFail && upFail < sweep && sweep < send, 'mediaSection: a step of sending a recording moved out of its order');
  // the clean-up is measured from the moment DRIVE stamped on this upload, and is not waited for
  assert.doesNotMatch(sec, /await deps\.media\.sweep/, 'the parent waits for the clean-up before the message is sent');
  for (const verb of ['pick', 'upload', 'sweep']) {
    assert.equal(count(panel, new RegExp('\\bdeps\\.media\\.' + verb + '\\(', 'g')), 1, `the tab calls deps.media.${verb} from a place this guard does not know`);
  }
  // the pickers are a person's press, not run(): a picker that is cancelled never answers
  assert.match(sec, /try \{ file = await deps\.media\.pick\(source\); \} catch \{ file = null; \}\s*if \(!file\) return;\s*c\.mediaFile = file;/,
    'a cancelled picker clears the recording that was chosen — or a failed one throws out of the click');
  // which recording stays chosen after a send is ONE pure rule (medialogic.mediaKeptAfterSend):
  // the sent one leaves, an unsent one stays, one chosen WHILE the first was on its way is
  // never dropped unsent — and the line under the buttons names the one that IS chosen
  assert.match(sec, /c\.mediaFile = mediaKeptAfterSend\(\{ sent, sentFile: file, chosen: c\.mediaFile \}\);\s*setMsg\(w\.mediaMsg, c\.mediaFile \? mediaChosenText\(c\.mediaFile\) : null\);/,
    'a recording that was sent stays chosen (the next press sends it again) — or one chosen during the upload is dropped unsent, or the line names a recording that is not the chosen one');
  assert.equal(count(sec, /c\.mediaFile = /g), 2, 'the chosen recording is written on a path the pure rule does not judge');
  // a card whose controls are rebuilt forgets the recording its old line named
  assert.match(fnBody(panel, 'function buildControls(', 'remotepanel.js'), /c\.mediaFile = null;/,
    'rebuilt controls keep a chosen recording the parent can no longer see named');
  // the tablet must be THERE: only a real "connected" uploads
  assert.match(fnBody(panel, 'function updateCard(', 'remotepanel.js'), /c\.online = d\.online === true;/, 'the tab no longer knows whether the tablet is connected');

  // the picker itself (app.js): both ways out are flagged as deliberate departures, like
  // the parent screen's own pickers — the kiosk watchdog would pull the app back over them
  const pick = fnBody(app, 'function remotePickMedia(');
  assert.match(pick, /if \(source === 'camera'\) \{ allowLeave\(\)\.catch\(\(\) => \{\}\); \$\('rc-media-cam'\)\.click\(\); \}\s*else \{ allowLeave\(\)\.catch\(\(\) => \{\}\); \$\('rc-media-file'\)\.click\(\); \}/,
    'a recorded-message picker no longer flags its departure, or opens the wrong input');
  // a picker replaced by the next one is answered "nothing", so its caller is not left waiting
  assert.match(pick, /if \(remoteMediaPick\) remoteMediaPick\(null\);\s*remoteMediaPick = resolve;/, 'a second picker strands the first one\'s caller');
  assert.match(fnBody(app, 'function onRemoteMediaPicked('),
    /input\.value = '';\s*const answer = remoteMediaPick;\s*remoteMediaPick = null;\s*if \(answer\) answer\(file\);/,
    'the same recording cannot be chosen twice — or a picked file answers a picker that is gone');
  const init = fnBody(app, 'function initRemote(');
  assert.match(init, /\$\('rc-media-file'\)\.addEventListener\('change', onRemoteMediaPicked\);\s*\$\('rc-media-cam'\)\.addEventListener\('change', onRemoteMediaPicked\);/,
    'a picked recording is never handed to the tab');
});

/* ------------------------------------------------------------------ lifecycle */

test('remote control is foreground-only: closed LAST on pause and after the PiP gate, reopened after the lock check (v1.2.0)', () => {
  const pause = handlerBody(app, 'onAppPause(() => {');
  const pip = at(pause, 'if (inPipMode) return;', 'onAppPause', 'lost the PiP gate');
  const bye = at(pause, 'remoteForeground(false);', 'onAppPause', 'a backgrounded tablet keeps its connection — one of the free tier\'s hundred, held by a dark screen');
  assert.ok(pip < bye, 'the connection is closed before the PiP gate — a video in a floating window can no longer be controlled');
  // LAST: nothing in this handler may wait on it (the playhead is read and the pause decided synchronously)
  assert.match(pause, /remoteForeground\(false\);\s*\}$/, 'something runs after (or waits on) the goodbye in the pause handler');
  assert.doesNotMatch(pause, /await\s+remoteForeground/, 'the pause handler waits for the network before it finishes');
  // the floating window going away is the OTHER way to leave the foreground
  assert.match(handlerBody(app, 'onPipHidden(() => {'), /remoteForeground\(false\);\s*\}$/, 'a dismissed floating window leaves the connection open');

  const resume = handlerBody(app, 'onAppResume(async () => {');
  assert.ok(at(resume, 'await tickScheduledLock().catch(() => {});', 'onAppResume', 'lost the lock check')
    < at(resume, 'remoteResumed();', 'onAppResume', 'the tablet never reconnects after it returns'),
    'the tablet reconnects before the lock check — a waiting command is judged against a break that is not on screen yet');
  const back = fnBody(app, 'function remoteResumed(');
  assert.match(back, /remoteForeground\(true\);\s*remoteRefresh\(\)\.catch\(\(\) => \{\}\);/, 'a returning tablet no longer reconnects and re-reads the family key');

  // boot: never awaited, total, and the tab in its OWN try — a view of the feature must
  // not be a reason for a lock or a message to stop working
  const init = fnBody(app, 'function initRemote(');
  assert.match(init, /^\{\s*try \{/, 'initRemote runs something outside its try — a failure here stops the whole boot');
  assert.match(init, /\} catch \{\s*\}\s*\}$/, 'initRemote\'s catch-all is gone');
  const conf = at(init, 'configureRemote({', 'initRemote', 'the engine is no longer given its hooks');
  const mount = at(init, 'remotePanel = mountRemotePanel(', 'initRemote', 'the parent tab is no longer mounted');
  assert.ok(conf < mount, 'the tab is mounted before the engine has its hooks');
  assert.match(init, /try \{\s*remotePanel = mountRemotePanel\([\s\S]*?\} catch \{ remotePanel = null; remotePanelRefresh = null; \}/,
    'the tab is no longer mounted in a try of its own — a tab that fails to build takes the tablet\'s obedience with it');
  for (const hook of ['appStatus: remoteAppStatus', 'runCommand: runRemoteCommand', 'applyWant: applyRemoteWant',
    'pullBackup: () => forcedBackupPull()', 'pushBackup: remotePushBackup']) {
    assert.ok(init.includes(hook), `the engine lost its "${hook.split(':')[0]}" hook`);
  }
  assert.match(init, /remoteForeground\(true\);\s*\} catch/, 'a launch no longer opens the connection');
  assert.doesNotMatch(app, /await\s+initRemote\(/, 'the boot waits for remote control — an unreachable database delays the child\'s home screen');
  assert.match(app, /\n {2}initRemote\(\);/, 'init() no longer starts remote control');

  // the tab is LIVE only while it is the tab on screen
  const sync = fnBody(app, 'function syncRemotePanel(');
  assert.match(sync, /if \(nav\.isActive\('parent'\) && parentTab === 'remote'\) remotePanel\.show\(\)\.catch\(\(\) => \{\}\);\s*else remotePanel\.hide\(\);/,
    'the family view stays open outside the remote tab — every tablet keeps publishing its status');
  assert.match(app, /onEnter: \(\) => syncRemotePanel\(\),\s*onLeave: \(\) => \{ closePreview\(\); syncRemotePanel\(\); \}/,
    'entering or leaving the parent screen no longer syncs the remote tab');
  assert.equal(count(app, /\bsyncRemotePanel\(/g), 4, 'the tab\'s live state is no longer synced from exactly its three edges (enter, leave, tab switch)');
});

test('"refresh" never skips the pull, never runs beside a sync, and the switch reads the backup itself (v1.2.0)', () => {
  const refresh = fnBody(app, 'function remoteRefreshLibrary(');
  // CHAINED behind the entry refresh in flight: the pull and the sync write the same records
  assert.match(refresh, /entryRefreshInFlight = \(entryRefreshInFlight \|\| Promise\.resolve\(\)\)\.then\(async \(\) => \{/,
    'a remote refresh runs beside an entry refresh — the v1.0.25 race');
  assert.match(refresh, /if \(activeProfileId !== id\) return;/, 'a refresh queued for one child runs on another');
  assert.match(refresh, /if \(isPlayerLive\(\)\) \{ await forcedBackupPull\(\{ queued: true \}\); return; \}/,
    'a refresh during a video re-renders the library under it (or skips the pull the parent asked for)');
  assert.match(refresh, /lastPullAt = 0;\s*await entryRefresh\(id, \{ pull: true, forceSync: true \}\);/,
    'the parent\'s refresh is throttled like a child flipping screens');
  // answered at once: the acknowledgement means "started" — a sync can take minutes
  assert.match(refresh, /\}\)\.catch\(\(\) => \{\}\);\s*return \{ ok: true \};\s*\}$/, 'the refresh is acknowledged only when the whole sync finished');

  const pull = fnBody(app, 'async function forcedBackupPull(');
  assert.match(pull, /if \(!meta \|\| !meta\.enabled\) return \{ on: false, ok: false \};/, 'a device without backup answers as if its backup was read');
  // `queued` = already INSIDE the chain: waiting on the chain from inside it never resolves
  assert.match(pull, /if \(!queued\) \{ try \{ await entryRefreshInFlight; \}/, 'the forced pull waits on the chain it runs in (a deadlock), or no longer waits at all');
  assert.match(pull, /lastPullOk = false;[\s\S]*?return \{ on: true, ok: lastPullOk \};/, 'the pull reports "read" from a previous pull\'s success');
});

/* ------------------------------------------------------------------ settings */

test('a settings listener can never fail or delay a write, and the engine hears every one (v1.2.0)', () => {
  const settings = code('settings.js');
  // ONE write path: the single-setting write goes through the whole-document write, so a
  // key that arrives with a Drive pull and one typed on this device are noticed alike
  const all = fnBody(settings, 'async function storeSettingsDoc(', 'settings.js');
  const write = at(all, 'await prefSet(K,', 'settings.js putAllSettings', 'lost the write — re-anchor this guard');
  // a COPY of the set: a listener that unsubscribes while being told must not skip its neighbour
  const tell = at(all, 'for (const fn of [...writeListeners]) {', 'settings.js putAllSettings',
    'a settings write no longer notifies its listeners (a family key that arrives with a pull is never noticed), or iterates the live set');
  assert.ok(write < tell, 'settings.js: listeners are told before the value is stored — they read the old one');
  // each call in a try of its own, with NO arguments and not awaited: a notification, not a hook
  const each = block(all, tell);
  assert.match(each, /^\{ try \{ fn\(\); \} catch \{\s*\} \}$/,
    'settings.js: a listener is awaited, handed the settings, or able to fail the write by throwing');
  assert.equal(count(settings, /prefSet\(K,/g), 1, 'settings.js stores the document on a second path that tells nobody');
  const one = fnBody(settings, 'export async function putSetting(', 'settings.js');
  assert.match(one, /await updateSettings\(\(all\) => \{[\s\S]*return all;\s*\}\);\s*\}$/,
    'a single-setting write no longer goes through the queue, and so through the one notifying write');
  // the document is stored from the queue and from nowhere else: the definition, updateSettings, putAllSettings
  assert.equal(count(settings, /\bstoreSettingsDoc\(/g), 3, 'settings.js stores the document from a place outside the queue');
  const host = code('remotehost.js');
  assert.equal(count(host, /\bonSettingsWritten\(/g), 1, 'the engine no longer listens for settings writes (or listens twice and rebuilds twice)');
  assert.match(block(host, at(host, 'onSettingsWritten(() => {', 'remotehost.js', 'lost the listener')), /remoteRefresh\(\)/,
    'a settings write no longer makes the engine re-read the family key');
});

test('a device card survives a list that is still being read — the recording chosen in it would go with it', () => {
  // Field report on v1.2.0: after recording (or picking) a message "the section closes, the
  // recording is gone, and send says none was chosen". The camera app and the file picker
  // are both a trip to the background; the engine drops its view there and reads the
  // registry again from nothing on the way back; and the tab deleted every card of a device
  // that the (still empty) list did not name — the file stayed on a card no longer on screen.
  const panel = code('ui/remotepanel.js');
  const paint = fnBody(panel, 'function paintDevices(', 'remotepanel.js');
  assert.match(paint, /for \(const \[id, c\] of \[\.\.\.cards\]\) \{\s*if \(seen\.has\(id\)\) continue;\s*if \(cardLeaves\(\{ listed: false, whole: s\.listed \}\)\) \{ dropCard\(c\); cards\.delete\(id\); \}\s*else holdCard\(c\);\s*\}/,
    'remotepanel.js: a card is deleted without asking whether the list is WHOLE (cardLeaves, fed the engine\'s own listed) — back from the camera app the recording a parent just made is on a card that is gone');
  assert.equal(count(paint, /cards\.delete\(/g), 1, 'remotepanel.js: a second way to delete a device card — it does not ask whether the list is whole');
  assert.equal(count(panel, /cards\.delete\(/g), 1, 'remotepanel.js: a device card is deleted outside paintDevices');
  assert.equal(count(panel, /cards\.clear\(\)/g), 1, 'remotepanel.js: every card is dropped in a second place — the one allowed is "the feature is not running"');
  assert.match(paint, /if \(!on\) \{\s*for \(const c of cards\.values\(\)\) dropCard\(c\);\s*cards\.clear\(\);\s*return;\s*\}/,
    'remotepanel.js: the one place that drops every card is no longer "remote control is not running here"');

  // a card that is kept says only what is known: nothing the tablet said earlier is left on
  // it as news, and nothing can be aimed at a folder or a profile it may have left
  const hold = fnBody(panel, 'function holdCard(', 'remotepanel.js');
  assert.match(hold, /setText\(c\.summary, RECONNECTING\);/, 'remotepanel.js: a kept card still shows the tablet\'s last status line as if it were current');
  assert.match(hold, /syncChips\(c\.chips, \[\]\);/, 'remotepanel.js: a kept card still shows what the tablet said before the list was dropped (battery, volume, what is playing)');
  assert.match(hold, /c\.online = false;/, 'remotepanel.js: a kept card still counts as connected — a recording would be uploaded for a tablet nobody has heard from');
  assert.match(hold, /c\.profileId = null;\s*c\.folder = null;/, 'remotepanel.js: a kept card can still lock the tablet to the folder it was in before the list was dropped');
  assert.match(hold, /showIf\(c\.w\.offline, true\);\s*paintFolderLock\(c\);/, 'remotepanel.js: a kept card does not say the device is not connected, or still names the old folder on its lock button');
  assert.doesNotMatch(hold, /mediaFile|buildControls|replaceChildren|\.remove\(/, 'remotepanel.js: holding a card rebuilds it or drops the recording chosen in it — the very thing it exists to keep');

  // the recording lives on the card, and only two things may drop it: a rebuilt card (its
  // role changed) and a send that went out
  assert.equal(count(panel, /c\.mediaFile = null;/g), 1, 'remotepanel.js: the chosen recording is dropped in a second place');
  assert.match(fnBody(panel, 'function buildControls(', 'remotepanel.js'), /c\.mediaFile = null;/, 'remotepanel.js: lost the one place a rebuilt card forgets its recording — re-anchor this guard');
  const update = fnBody(panel, 'function updateCard(', 'remotepanel.js');
  assert.equal(count(update, /buildControls\(/g), 1, 'remotepanel.js: updateCard rebuilds a card in a second place — whatever was chosen or typed in it goes with it');
  assert.match(update, /if \(c\.role !== d\.rec\.role\) \{ c\.role = d\.rec\.role; buildControls\(c, controlled\); \}/,
    'remotepanel.js: a card is rebuilt (and its recording dropped) for something other than a changed role');
});

test('a SITE lock is ONE approved site, by its id, checked before anything is written — and refused, never released, when the tablet cannot hold it (v1.2.1)', () => {
  const want = fnBody(app, 'async function applyRemoteContainWant(');
  // the mode the phone asked for is read from the plan; an unknown mode still falls to the app lock
  assert.match(want, /const mode = plan\.mode === 'folder' \? 'folder' : plan\.mode === 'site' \? 'site' : 'app';/,
    'a site lock is no longer read as a site lock — it would land as an APP lock');
  // the site is found in THIS profile\'s own list, by id — never an address from the phone
  const find = at(want, "siteShortcuts().find((e) => e.entryId === plan.siteId)", 'applyRemoteContainWant', 'the site is no longer looked up by its id in the tablet\'s own list');
  assert.ok(want.includes("siteUrl = row && /^https:/i.test(row.url || '') ? row.url : null;"),
    'the site lock accepts a url that is not https — evalContainment would then read the lock as off');
  // refused BEFORE the first stamp: a refusal must leave the lock that was there as it was
  const refuse = at(want, "return { ok: false, code: 'no-site' };", 'applyRemoteContainWant', 'a site that is not on the tablet is no longer refused');
  const stamp = at(want, 'await prefSet(containModeKey(pid), mode);', 'applyRemoteContainWant', 'the mode stamp moved');
  assert.ok(find < refuse && refuse < stamp, 'the site is checked AFTER the lock was written — a refused site would leave the old lock replaced by nothing');
  // a tablet that cannot show a site answers so, rather than applying a lock it would release at once
  assert.match(want, /if \(!siteViewerAvailable\(\)\) return \{ ok: false, code: 'native' \};/,
    'a site lock on a device without the native viewer is applied and then released in silence');
  // no rule for the site = nothing to hold the child to
  assert.match(want, /rulesForLockedSite\(siteRulePayload\(\), siteUrl\)\.length\) return \{ ok: false, code: 'no-site' \};/,
    'a site lock with no rule is applied — openLockedSite would then release it with a toast');
  // the grain is written every time ('host' = the whole site, 'prefix' = a page, v1.3.0), so an earlier page lock cannot narrow it
  assert.match(want, /if \(mode === 'site'\) \{[\s\S]*?await prefSet\(containSiteKey\(pid\), siteUrl\);\s*await prefSet\(containGrainKey\(pid\), siteGrain\);\s*\}/,
    'a site lock keeps a grain left by an earlier page lock, or stores no site');
  // a site lock closes any viewer the child is in — the whole-app viewer is not a place inside the lock
  assert.match(want, /if \(siteViewerOpen && \(mode === 'folder' \|\| mode === 'site' \|\| wasSiteLock\)\) \{ await closeSiteViewer\(\); siteViewerOpen = false; \}/,
    'a site lock leaves a plain website open over the locked one');
  // the landing is one function, the same one the owed landing calls
  const land = fnBody(app, 'async function landOnLockedSite(');
  assert.match(land, /exitAnyFullscreen\(\);[\s\S]*?teardownMini\(\);\s*nav\.reset\('sites'\);\s*renderSitesView\(\);\s*return openLockedSite\(containState\.siteUrl\);/,
    'the site landing no longer leaves the video\'s fullscreen, puts the child on the websites screen and opens the locked site');
  assert.match(want, /if \(mode === 'site'\) \{\s*landed = await landOnLockedSite\(\);/,
    'a site lock is applied without landing the child on the locked site');
  assert.match(want, /remoteLandOwed = mode === 'folder' \|\| mode === 'site';/,
    'a site lock whose landing cannot happen now (a parent holds the tablet, a dialog is up) is not owed');
});

test('the child is never let off a site lock by a tile or by a parent\'s approval — the locked site is the only one (v1.2.1)', () => {
  // a tile tap opens the LOCKED site, never the tapped one — and before any plain viewer is opened
  const tile = fnBody(app, 'async function openSiteForKid(');
  const guardT = at(tile, "containState.mode === 'site' && containState.siteUrl) return openLockedSite(containState.siteUrl);", 'openSiteForKid', 'a tile tap under a site lock no longer opens the locked site');
  assert.ok(guardT < at(tile, 'const ok = await openSiteViewer({', 'openSiteForKid', 'the tile\'s viewer call moved'),
    'a tile tap under a site lock opens the tapped site before the lock is consulted');
  assert.match(tile, /url: rec\.url, rules: siteRulePayload\(\), title: rec\.title \|\| '', parentMode: false/,
    'the child\'s tile lost its own rules');
  // the approval hand-back reopens the locked site under a site lock — not the page a parent approved
  const reopen = fnBody(app, 'async function reopenForKid(');
  const guardR = at(reopen, "containState.mode === 'site' && containState.siteUrl) return openLockedSite(containState.siteUrl);", 'reopenForKid', 'an approved page reopens plainly under a site lock');
  assert.ok(guardR < at(reopen, 'const ok = await openSiteViewer({', 'reopenForKid', 'the approval viewer call moved'),
    'the approval hand-back opens the approved page before the site lock is consulted');
  assert.match(reopen, /parentMode: false/, 'reopenForKid lost its explicit child mode');
  // and the tile route is the only way a locked page is opened from the sites screen
  assert.equal(count(app, /openSiteViewer\(\{[^}]*locked: true/g), 1, 'a second locked viewer opener appeared — each one must hold the site lock\'s own rules');
});

test('the owed landing pays a SITE lock too, and does not reopen a locked site the child is already on (v1.2.1)', () => {
  const settle = fnBody(app, 'async function settleRemoteLanding(');
  assert.match(settle, /const folderLock = containState\.mode === 'folder' && !!containState\.folderId;\s*const siteLock = containState\.mode === 'site' && !!containState\.siteUrl;/,
    'the owed landing no longer recognises a site lock — a site lock set under a dialog is never landed');
  assert.match(settle, /if \(!containState\.active \|\| !\(folderLock \|\| siteLock\)\) \{ remoteLandOwed = false; return; \}/,
    'the owed landing drops a site lock as if none were in force');
  assert.match(settle, /if \(siteLock\) \{[\s\S]*?await landOnLockedSite\(\);\s*return;\s*\}/,
    'the owed landing for a site lock no longer lands it on the locked site');
  // a plain visit that started during the owed period is closed — the child is put on the locked site
  assert.match(settle, /if \(siteViewerOpen\) \{ await closeSiteViewer\(\); siteViewerOpen = false; \}/,
    'a plain website opened during the owed period stays open over a site lock');
  assert.match(settle, /if \(siteViewerOpen && nav\.isActive\('sites'\) && lockCandidateSiteUrl === containState\.siteUrl\) return;/,
    'the owed landing reloads a locked site the child is already on');
});

test('a lock that ends under the child closes the locked viewer; a release by the tablet itself is "ended"; a site that did not open is not announced as on the site (v1.2.1 review)', () => {
  // review finding: a lock that ran out while the child was inside the LOCKED viewer left that native view open (no back
  // button), and the padlock then offered a NEW lock. Whatever ends the lock closes the viewer — BEFORE the lock's state is
  // cleared, because that state is what says the viewer belongs to a site lock.
  const clear = fnBody(app, 'async function clearContainment(');
  const close = at(clear, "if (siteViewerOpen && containState.active && containState.mode === 'site') { await closeSiteViewer(); siteViewerOpen = false; }", 'clearContainment', 'a lock that ends no longer closes the locked viewer the child is inside');
  assert.ok(close < at(clear, 'containState = { active: false', 'clearContainment', 'the state reset moved'),
    'the locked viewer is closed AFTER the lock\'s state is cleared — the check that says it belongs to a site lock then reads nothing');
  // a lock released because its site vanished is not one the parent released with a code
  assert.match(fnBody(app, 'async function openLockedSite('), /const release = async \(why\) => \{\s*await clearContainment\(activeProfileId, 'ended'\);/,
    'a lock released because its site vanished is reported to the phone as released with the parent\'s code');
  // the landing says whether the child is on the site: a site lock whose viewer would not open is not announced as "on the site"
  const want = fnBody(app, 'async function applyRemoteContainWant(');
  assert.match(want, /let landed = true;\s*if \(mode === 'site'\) \{\s*landed = await landOnLockedSite\(\);/,
    'the landing\'s outcome is no longer read — a site lock that did not open is announced as if the child were on it');
  const notLanded = at(want, "if (mode === 'site' && !landed) {", 'applyRemoteContainWant', 'a site lock that did not open is no longer told apart');
  assert.ok(notLanded < at(want, "toast(mode === 'site' ? (siteGrain === 'prefix' ? 'ההורים נעלו את הילד על הדף הזה", 'applyRemoteContainWant', 'the toast moved'),
    'the "on the site" toast comes before the check that the site did not open');
  assert.match(fnBody(app, 'async function landOnLockedSite('), /renderSitesView\(\);\s*return openLockedSite\(containState\.siteUrl\);/,
    'the landing no longer reports whether the locked site opened');
  // one containment slot per profile: a folder id, a site address and a page grain never outlive a lock of another mode
  assert.match(want, /if \(mode === 'folder'\) await prefSet\(containFolderKey\(pid\), fid\);\s*else await prefRemove\(containFolderKey\(pid\)\)\.catch\(\(\) => \{\}\);/,
    'a folder id an earlier lock left behind is kept under a lock of another mode');
  assert.match(want, /\} else \{\s*await prefRemove\(containSiteKey\(pid\)\)\.catch\(\(\) => \{\}\);\s*await prefRemove\(containGrainKey\(pid\)\)\.catch\(\(\) => \{\}\);\s*\}/,
    'a site address or page grain an earlier site lock left behind is kept under an app or folder lock — a later reader would take it for a live lock');
});

test('the phone names a site by its id from the profile\'s own list — it has no address field to type one into (v1.2.1)', () => {
  const panel = code('ui/remotepanel.js');
  const cs = fnBody(panel, 'function containSection(', 'remotepanel.js');
  // there is no input for an address in the lock section: the sites come from the list
  assert.doesNotMatch(cs, /type: 'url'|type="url"|h\('input'|createElement\('input'/,
    'the lock section has an address field — a typed URL could reach the tablet (the classifyLink boundary)');
  const sel = at(cs, 'w.containSite = h(\'select\'', 'containSection', 'the site picker is gone');
  assert.ok(sel > 0, 'the picker is a select of the profile\'s own sites');
  assert.match(cs, /if \(!SITE_ID_RE\.test\(siteId\)\) \{ c\.wantErr\.contain = /,
    'a press with no valid site id is sent — the tablet would be asked for a site nobody chose');
  assert.match(cs, /return \{ mode: 'site', siteId, durationMs: minutesToMs\(w\.containFor\.input\.value\) \};/,
    'the site lock no longer carries the id and the duration the parent set');
  assert.match(cs, /\{ act: 'contain-site' \}\);/, 'the site button lost its test hook');
  // the list is read from THIS phone\'s copy of the profile — through the same rows the tablet keeps
  const refresh = fnBody(panel, 'async function refreshSiteChoices(', 'remotepanel.js');
  assert.match(refresh, /await db\.listSiteEntries\(db\.profScope\(pid\)\)/,
    'the site list is no longer the profile\'s own rows — the picker could offer another profile\'s sites');
  assert.match(refresh, /\.filter\(\(e\) => e && e\.kind === 'shortcut'\)/,
    'the picker offers rules as sites — a rule is a permission, not a place to lock a child on');
  assert.match(refresh, /if \(c\.profileId !== pid\) return;/,
    'a list read for one profile can be painted onto another profile\'s picker');
});

test('a PAGE lock (v1.3.0) names the page the child is on: read from the viewer BEFORE anything closes or is written, checked against THIS site, refused no-page when it is not on it', () => {
  const want = fnBody(app, 'async function applyRemoteContainWant(');
  assert.match(want, /if \(plan\.grain === 'page'\) \{/, 'a page lock is no longer told apart from a whole-site lock');
  const read = at(want, 'const here = await siteViewerCurrentUrl();', 'applyRemoteContainWant', 'the page is no longer read from the viewer');
  assert.match(want, /const pageRules = here \? rulesForLockedPage\(rulesForLockedSite\(siteRulePayload\(\), siteUrl\), here\) : \[\];/,
    'the page is not checked against the chosen site, so a page of another approved site would be locked');
  const refuse = at(want, "if (!pageRules.length) return { ok: false, code: 'no-page' };", 'applyRemoteContainWant', 'a page that is not on the chosen site is no longer refused');
  const close = at(want, "if (siteViewerOpen && (mode === 'folder' || mode === 'site' || wasSiteLock)) { await closeSiteViewer(); siteViewerOpen = false; }", 'applyRemoteContainWant', 'the viewer close moved');
  const stamp = at(want, 'await prefSet(containModeKey(pid), mode);', 'applyRemoteContainWant', 'the mode stamp moved');
  assert.ok(read < close && close < stamp && refuse < stamp,
    'the page is read after the viewer has closed (closing clears the tracked URL), or a refusal comes after the lock was written');
  assert.ok(want.includes("siteGrain = 'prefix';"), 'a page lock is not stored with the prefix grain');
  assert.match(want, /await prefSet\(containGrainKey\(pid\), siteGrain\);/, 'the grain stored is no longer the one decided above');
});

test('the padlock "this page" reads the page the child is on NOW, before the viewer closes (v1.3.0 correction)', () => {
  const tap = fnBody(app, 'async function onSiteLockTap(');
  const read = at(tap, 'const hereUrl = (await siteViewerCurrentUrl()) || lockCandidateSiteUrl;', 'onSiteLockTap', 'the padlock no longer reads the current page');
  const close = at(tap, 'await closeSiteViewer().catch(() => {});', 'onSiteLockTap', 'the padlock closes the viewer before it reads the page');
  assert.ok(read < close, 'the page is read AFTER the viewer closes, and the native close clears the tracked URL: the lock would fall back to the page the viewer was opened on');
});

test('the phone offers a PAGE lock on the picked site, sent with the page grain, and disables it for a tablet older than 1.3.0 (v1.3.0)', () => {
  const panel = code('ui/remotepanel.js');
  const section = fnBody(panel, 'function containSection(', 'remotepanel.js');
  assert.match(section, /w\.containPageBtn = wantBtn\(c, 'contain', '🌐 נעילה לדף שהילד נמצא בו', \(\) => \{/, 'the page button is gone');
  assert.match(section, /const siteId = w\.containSite\.value;/, 'the page button does not take its site from the picker');
  assert.match(section, /return \{ mode: 'site', siteId, grain: 'page', durationMs: minutesToMs\(w\.containFor\.input\.value\) \};/,
    'the page button no longer sends the page grain for the site it names');
  assert.match(section, /\}, \{ act: 'contain-page' \}\);/, 'the page button has no act of its own');
  assert.match(section, /h\('div', \{ class: 'row-btns' \}, \[w\.containSiteBtn, w\.containPageBtn\]\),/, 'the page button is not in the site row');
  // the whole-site button still sends exactly what it always did: no grain key
  assert.match(section, /return \{ mode: 'site', siteId, durationMs: minutesToMs\(w\.containFor\.input\.value\) \};/,
    'the whole-site button gained a grain key, and every tablet would read it as a page lock');
  const gate = fnBody(panel, 'function paintSiteLock(', 'remotepanel.js');
  assert.match(gate, /const pageOk = pageLockSupported\(d\.rec\.app\);/, 'the page button does not ask the device\'s own version');
  assert.match(gate, /w\.containPageBtn\.disabled = !pageOk;/, 'the page button stays pressable on a tablet that would lock the whole site instead');
});

test('a tablet on an older app is refused a site lock, not sent one — and the button says so (v1.2.1)', () => {
  const panel = code('ui/remotepanel.js');
  const gate = fnBody(panel, 'function paintSiteLock(', 'remotepanel.js');
  assert.match(gate, /const ok = siteLockSupported\(d\.rec\.app\);/,
    'the site button no longer asks the device\'s own version — an old tablet would be sent a lock it reads as a release');
  assert.match(gate, /w\.containSiteBtn\.disabled = !ok;/, 'the site button stays pressable on an old tablet');
  assert.match(gate, /w\.containSite\.disabled = !ok;/, 'the site picker stays usable on an old tablet');
  assert.match(gate, /setMsg\(w\.containSiteNote, !ok \? \{/, 'an old tablet is not told why the button is off');
  // and the gate is painted from the card, on every paint, with the device the card shows
  const update = fnBody(panel, 'function updateCard(', 'remotepanel.js');
  assert.match(update, /paintSiteLock\(c, d\);/, 'the gate is not painted with the card — a tablet updated later would keep an old verdict');
  assert.match(update, /if \(c\.sitesFor !== c\.profileId\) \{ c\.sitesFor = c\.profileId; refreshSiteChoices\(c\)\.catch\(\(\) => \{\}\); \}/,
    'the picker is not refilled when the child\'s profile changes — it would offer the previous profile\'s sites');
  // the device record\'s app version is what the gate reads — not a guess from the status
  const rules = code('remotelogic.js');
  assert.match(rules, /export function siteLockSupported\(appVersion\)/, 'the version rule is no longer a pure, node-tested function');
});

/* ---------------- the permanent service and the screen rule (v1.3.0, docs/REMOTE_CONTROL.md §8.2) ---------------- */

test('a want that waits for the screen does not re-arm the tick: only the COMMANDS that wait are re-checked (F3)', () => {
  const pass = fnBody(code('remote.js'), 'async function processInbox(', 'remote.js');
  assert.equal(pass.includes('deferredKeys.add(`want:'), false,
    'a waiting want keeps the tick re-running the pass every 5 s for as long as the screen is dark (a battery cost with no effect)');
  assert.ok(pass.includes('deferredKeys.add(key);'), 'the commands that wait are still re-checked on the tick');
  assert.ok(pass.includes('wantDeferred[name] = envelope.n;'), 'a waiting want is still remembered per stamp, so the app is woken once for it');
});

test('a teardown forgets the deferred commands and the recheck clock: the tick does not run an empty pass for a session that ended (F6)', () => {
  const td = fnBody(code('remote.js'), 'function teardown(', 'remote.js');
  assert.match(td, /deferredKeys = new Set\(\);/, 'teardown does not clear the deferred keys');
  assert.match(td, /deferredTriedAt = 0;/, 'teardown does not clear the recheck clock');
});

test('the screen rule is wired: a command or a want that needs the screen is deferred, the app is woken once, and nothing is judged off the screen', () => {
  const eng = code('remote.js');
  const pass = fnBody(eng, 'async function processInbox(', 'remote.js');
  const nudge = at(pass, 'let nudge = false;', 'remote.js', 'the pass lost its nudge flag');
  const reset = at(pass, 'deferredKeys = new Set();', 'remote.js', 'the pass no longer resets the deferred keys');
  const step1 = at(pass, "const w = role === 'controlled' ? tree.watch : null;", 'remote.js', 'step 1 moved');
  assert.equal(count(pass, /deferredKeys = new Set\(\);/g), 1, 'the deferred keys are reset more than once per pass');
  // the reset must come before any early return (F6: a pass that ends at once must not leave a stale key for the
  // tick), and before the first step and the want loop (a deferral from the last pass must not be wiped by a loop
  // that runs after the reset)
  const early = at(pass, 'if (!fam || !box) return;', 'remote.js', 'the pass lost its family guard');
  assert.ok(reset < early && reset < step1 && nudge < step1,
    'the deferred keys are not reset before the early returns and the first step (F6): a stale key keeps the tick running an empty pass');
  const future = at(pass, "if (verdict === 'future') continue;", 'remote.js', 'the future verdict moved');
  const wantRule = at(pass, "screenPlan({ type: name, screenOn }) === 'wait'", 'remote.js', 'the want loop has no screen rule');
  const wantNonce = at(pass, 'wantNonce[name] = envelope.n;', 'remote.js', 'wantNonce moved');
  assert.ok(future < wantRule && wantRule < wantNonce,
    'the want screen rule is not between the future verdict and the nonce: a deferred want would be counted as seen and never run when the screen comes on');
  assert.ok(pass.includes('wantDeferred[name] = envelope.n;') && pass.includes('wakeOnce(`want:${name}:${envelope.n}`);'),
    'a deferred want is no longer remembered, or the app is no longer woken once for it');
  const cmdRule = at(pass, "screenPlan({ type: cmd.t, value: cmd.x, screenOn }) === 'wait'", 'remote.js', 'the command loop has no screen rule');
  const noted = at(pass, 'const noted = noteCommand(home, { cmd, cmdId: key', 'remote.js', 'the command is no longer noted through the same path');
  assert.ok(cmdRule < noted,
    'a command that needs the screen is noted (judged, remembered, answered) before the screen rule: it would be refused as stale while the app is off the screen');
  assert.ok(pass.includes('deferredKeys.add(key);') && pass.includes('const kind = callWakeKind(cmd.t, cmd.x);') && pass.includes('wakeOnce(key, kind, fromParent);')
    && pass.includes("const fromParent = kind === 'call' && !wokenKeys.has(key) ? await senderIsParent(cmd.from) : false;"),
    'a deferred command is no longer counted, or no longer wakes the app with its kind (v1.3.2: a waiting ring rings with the call sound, names its sender, and reads its sender\'s card only until the wake is due, not on every pass)');
  const waiting = block(eng, at(eng, 'const wantWaiting = () => {', 'remote.js', 'wantWaiting moved'));
  assert.ok(waiting.includes('wantDeferred[name] !== wants[name].n'),
    'wantWaiting counts a deferred want as waiting: the tick would run the inbox every 2 s for as long as the screen is dark');
  assert.match(eng, /const deferredDue = deferredKeys\.size > 0 && now - deferredTriedAt >= DEFER_RECHECK_MS;/,
    'the deferred recheck is gone: a deferred command would wait for the next change in the mailbox');
  assert.ok(eng.includes('wantWaiting() || deferredDue'), 'the inbox tick no longer runs for a deferred request');
});

test('the permanent service follows the one switch: it is asked for from the screen only, a stop always goes, a stale reply is not believed, and the heartbeat and the wake reach the engine', () => {
  const host = code('remotehost.js');
  const sync = fnBody(host, 'function syncService(', 'remotehost.js');
  assert.ok(sync.includes('const plan = servicePlan({ wanted: serviceWanted(), screenOn, serviceOn, force });'),
    'the service is no longer decided by servicePlan — the one switch and the screen rule live there');
  assert.ok(sync.includes('serviceAsk++; serviceOn = false; stopRemoteService()'),
    'a stop no longer invalidates an older start that may still answer');
  assert.ok(sync.includes('const ask = ++serviceAsk;'), 'a start no longer takes its own ask number');
  assert.ok(sync.includes('if (ask === serviceAsk) serviceOn = ok === true ? true : null;'),
    'a late or refused reply may overwrite a newer decision');
  assert.ok(sync.includes('() => { if (ask === serviceAsk) serviceOn = null; }'),
    'the failure callback does not check its ask number');
  const fg = fnBody(host, 'export function remoteForeground(', 'remotehost.js');
  const set = at(fg, 'screenOn = on === true;', 'remotehost.js', 'the screen flag moved');
  const live = at(fg, 'const live = keepsConnection();', 'remotehost.js', 'the connection no longer stays with the service');
  // the rule itself: the screen keeps it, and with the screen dark only a RUNNING service does (F4)
  const keeps = fnBody(host, 'function keepsConnection(', 'remotehost.js');
  assert.ok(keeps.includes('screenOn ||') && keeps.includes('serviceWanted() && serviceOn === true'),
    'a refused or unasked service holds a connection behind the dark screen (F4)');
  const foreground = at(fg, 'engine.setForeground(live)', 'remotehost.js', 'the connection is not set from the live flag');
  assert.ok(set < live && live < foreground,
    'the connection is set before the screen flag is known, or without the service');
  const wanted = fnBody(host, 'function serviceWanted(', 'remotehost.js');
  assert.ok(wanted.includes('if (exiting || !engine) return false;'), 'a leaving process may still ask for the service');
  assert.ok(wanted.includes("s.phase === 'ready' && s.role === 'controlled'"),
    'the service is wanted for a device that is not a paired controlled device');
  const quit = fnBody(host, 'export async function remoteQuit(', 'remotehost.js');
  const leaving = at(quit, 'exiting = true;', 'remotehost.js', 'remoteQuit no longer marks the process as leaving first');
  const stop = at(quit, 'syncService();', 'remotehost.js', 'remoteQuit no longer decides the service');
  assert.ok(leaving < stop, 'the service is decided before the process is marked as leaving: it would be kept');
  assert.match(host, /onRemoteBeat\(\(\) => \{ try \{ if \(engine\) engine\.beat\(\); \}/,
    'the heartbeat no longer reaches the engine: a permanent service with a dead beat looks offline within a minute');
  assert.ok(host.includes("wakeScreen: (key, kind, parent) => remoteWakeApp(kind === 'call' ? 'call' : null, parent === true),"),
    'the engine no longer wakes the app for a command that waits for the screen, or drops the wake kind (v1.3.2)');
});

test('a call that waits for the screen names its SENDER to the wake: the sender is read before the one wake, and the wake carries it on (v1.3.2)', () => {
  const engineSrc = code('remote.js');
  const inbox = fnBody(engineSrc, 'async function processInbox(', 'remote.js');
  const read = inbox.indexOf('await senderIsParent(cmd.from)');
  const raised = inbox.indexOf('wakeOnce(key, kind, fromParent);');
  assert.ok(read >= 0 && raised > read,
    'the wake of a waiting ring is raised before its sender is read: the native ring could not let a parent through a lock');
  assert.match(engineSrc, /function wakeOnce\(key, kind = null, parent = false\) \{[\s\S]*?wakeScreen\(key, kind, parent === true\)/,
    'the wake does not carry the sender\'s label on to the app');
});

test('the platform wrappers of the service call the native methods they name, and believe a start only when the native side confirmed it', () => {
  const plat = code('platform.js');
  const start = fnBody(plat, 'export async function startRemoteService(', 'platform.js');
  assert.ok(start.includes('kids.startRemoteService()') && start.includes('r.started === true'),
    'the start does not ask the native side, or believes a start it did not confirm');
  assert.ok(fnBody(plat, 'export async function stopRemoteService(', 'platform.js').includes('kids.stopRemoteService()'),
    'the stop does not reach the native side');
  const wake = fnBody(plat, 'export async function remoteWakeApp(', 'platform.js');
  assert.ok(wake.includes('kids.remoteWake(') && wake.includes("{ kind: 'call', parent: parent === true }"),
    'the wake does not reach the native side, or a call wake no longer names its kind (v1.3.2)');
  assert.match(plat, /kids\.addListener\('remoteBeat', /, 'the heartbeat is not listened to');
});

test('the app wires the service: a leaving app ends the siren, says goodbye and stops the service before it exits, and a launch or a resume tells the engine the screen is on', () => {
  const exit = fnBody(app, 'function remoteExit(', 'app.js');
  const siren = at(exit, 'await settleWithin(stopRemoteRing(), REMOTE_GOODBYE_MAX_MS);', 'app.js', 'the siren is no longer ended before the exit');
  const quit = at(exit, 'await settleWithin(remoteQuit(), REMOTE_GOODBYE_MAX_MS);', 'app.js', 'the goodbye and the service stop are gone');
  const unlock = at(exit, 'await unlockTask();', 'app.js', 'the unpin moved');
  const kill = at(exit, 'exitApp();', 'app.js', 'the exit moved');
  assert.ok(siren < quit && quit < unlock && unlock < kill,
    'the exit order changed: the service would outlive the process it keeps alive, or a siren would be left at full volume');
  const resumed = fnBody(app, 'function remoteResumed(', 'app.js');
  assert.ok(resumed.includes('remoteForeground(true);'),
    'a resume no longer tells the engine the screen is on: the connection and the service stay as the background left them');
  assert.ok(count(app, /remoteForeground\(true\);/g) >= 2,
    'the launch no longer tells the engine the screen is on, or a resume path was lost');
});

test('v1.3.1 (review item 8): the host sweeps the signalling journal ONCE per process, from the first engine that is ready — after the engine is initialised', () => {
  const host = CODE.get('www/js/remotehost.js');
  assert.match(host, /^let sigSwept = false;/m,
    'the once-per-process flag is gone: a rebuild during a live call would sweep that call\'s nodes');
  const b = fnBody(host, 'function build(', 'remotehost.js');
  const init = at(b, 'await engine.init();', 'remotehost.js', 'the engine is no longer initialised in build()');
  const sweep = at(b, 'engine.sweepSignalling()', 'remotehost.js', 'build() no longer sweeps the signalling journal');
  assert.ok(init < sweep, 'the sweep runs before the engine has loaded its key: it would find nothing to name');
  assert.ok(b.slice(Math.max(0, sweep - 120), sweep).includes('!sigSwept'),
    'the sweep is not guarded by the once-per-process flag: every rebuild would sweep');
  assert.ok(b.includes('sigSwept = true'), 'the flag is never set: the sweep would run on every rebuild');
});

test('v1.3.1 (plan item 9): the switch-on press asks for the notification grant once the switch is on, and the notifications row reads the grant as it stands', () => {
  const panel = CODE.get('www/js/ui/remotepanel.js');
  const press = at(panel, 'els.enable.addEventListener(', 'remotepanel.js', 'the switch-on press is gone');
  const asked = at(panel, 'if (r && r.ok) askNotifyOnEnable();', 'remotepanel.js',
    'the switch-on press no longer asks for the notification grant: the service notice and the wake need it on Android 13+');
  const watch = at(panel, 'if (r && r.ok && visible) await remoteWatch(true);', 'remotepanel.js', 'the watch after the switch-on press moved');
  assert.ok(press < asked && asked < watch,
    'the grant is asked in the switch-on press, after the switch is on, and a system prompt does not hold the list back');
  assert.ok(!/await\s+askNotifyOnEnable\(/.test(panel), 'askNotifyOnEnable is awaited: the watch would wait for a system prompt');
  const ask = fnBody(panel, 'function askNotifyOnEnable(', 'remotepanel.js');
  assert.ok(ask.includes('deps.notify.request()') && ask.includes('notifyResultText('),
    'askNotifyOnEnable no longer asks the platform and says its answer');
  at(panel, 'notifyRowText(notifyGranted, notifyNote)', 'remotepanel.js', 'the notifications row no longer reads the grant as it stands');
  at(panel, 'showIf(els.selfNotifyBtn, notifyGranted !== true);', 'remotepanel.js', 'the request button is not hidden once the grant is held');
  const read = at(panel, 'readSelfNotify().then(schedulePaint, schedulePaint);', 'remotepanel.js', 'the grant is not read when the tab comes on screen');
  assert.ok(panel.slice(Math.max(0, read - 400), read).includes('if (visible) {'),
    'the notification grant is read outside the visit block: a tab opened over a changed grant would show the old line');
  const app = CODE.get('www/js/app.js');
  assert.ok(/granted:\s*\(\)\s*=>\s*notificationsGranted\(\)/.test(app), 'app.js: deps.notify.granted no longer reads the grant');
  assert.ok(count(app, /\bnotificationsGranted\b/g) >= 2, 'app.js no longer imports notificationsGranted');
});

test('the collapsed device list (v1.4.3): one row a device, ONE device open, and a row that was shown never moves', () => {
  // The parent's tab used to draw every device open, ten sections each, so a second child's tablet was a long
  // scroll away. Now a device is a row, and a press opens that device's controls under the list.
  const panel = code('ui/remotepanel.js');

  // a press on a row is the ONLY thing that opens or closes a device by hand, and it opens one device
  const toggle = fnBody(panel, 'function toggleOpen(', 'remotepanel.js');
  assert.match(toggle, /openChosen = true;\s*openId = openId === id \? null : id;\s*applyOpen\(\);/,
    'remotepanel.js: a press on a row no longer opens that device alone (or a second press no longer closes it)');
  assert.equal(count(panel, /toggleOpen\(/g), 2, 'remotepanel.js: a device is opened by hand from a second place');
  const make = fnBody(panel, 'function makeCard(', 'remotepanel.js');
  assert.match(make, /c\.row\.addEventListener\('click', \(\) => toggleOpen\(id\)\);/, 'remotepanel.js: a row no longer opens its own device');
  assert.match(make, /c\.row = h\('button', \{ class: 'rc-row', type: 'button', 'aria-expanded': 'false'/, 'remotepanel.js: the row is no longer a button that says whether it is open');
  assert.match(make, /c\.root = h\('section', \{ class: 'rc-dev hidden'/, 'remotepanel.js: a new device is drawn OPEN — the long list is back');

  // closing HIDES: the recording chosen in a device and whatever was typed in it stay
  const apply = fnBody(panel, 'function applyOpen(', 'remotepanel.js');
  assert.match(apply, /const open = c\.id === openId;\s*showIf\(c\.root, open\);/, 'remotepanel.js: more than one device can be open, or the open one is not the chosen one');
  assert.doesNotMatch(apply, /buildControls|replaceChildren|\.remove\(|mediaFile/, 'remotepanel.js: closing a device rebuilds or empties it — the recording chosen in it goes with it');

  // THE ORDER: settled by the pure rule, kept only from a WHOLE list, and never re-sorted by a status
  const paint = fnBody(panel, 'function paintDevices(', 'remotepanel.js');
  assert.match(paint, /const order = deviceRowOrder\(brief, rowOrder\);\s*if \(s\.listed\) rowOrder = order;/,
    'remotepanel.js: the order of the rows is not the pure rule\'s, or it is settled on a list that is still being read (every device reads as not connected there)');
  assert.match(paint, /const brief = list\.map\(\(d\) => \(\{ id: d\.id, role: d\.rec\.role, online: d\.online, name: d\.rec\.name \}\)\);/, 'remotepanel.js: the order rule is not fed the engine\'s own connection flag');
  assert.match(paint, /for \(const id of order\) \{/, 'remotepanel.js: the rows are drawn in an order other than the settled one');
  assert.equal(count(panel, /rowOrder = /g), 3, 'remotepanel.js: the settled order is written in a place other than its declaration, the whole-list pass and the end of the visit');
  assert.match(paint, /if \(at !== c\.row\) els\.devList\.insertBefore\(c\.row, at\);/, 'remotepanel.js: a row already in its place is moved again (its focus is dropped)');
  assert.match(paint, /if \(!c\) \{ c = makeCard\(id\); cards\.set\(id, c\); els\.devPanel\.append\(c\.root\); \}/, 'remotepanel.js: a device\'s controls are no longer under the list (or are appended again on every paint)');

  // a single device opens by itself only through the pure rule, and never over a device the parent chose
  assert.match(paint, /const auto = deviceAutoOpen\(\{ list: brief, whole: s\.listed, chosen: openChosen \}\);\s*if \(auto && openId === null && cards\.has\(auto\)\) openId = auto;\s*applyOpen\(\);/,
    'remotepanel.js: a device opens by itself outside the pure rule, or over the one the parent opened');

  // a device that leaves takes its row, its controls and the choice of it
  const drop = fnBody(panel, 'function dropCard(', 'remotepanel.js');
  assert.match(drop, /c\.row\.remove\(\);\s*c\.root\.remove\(\);\s*if \(openId === c\.id\) openId = null;/, 'remotepanel.js: a device that left keeps a row, its controls, or the place of the open device');

  // the word on the row follows the connection, also on a card that is only held
  assert.match(fnBody(panel, 'function updateCard(', 'remotepanel.js'), /paintRowState\(c, d\.online === true\);\s*if \(!controlled\) return;/, 'remotepanel.js: a row no longer says whether its device is connected (a parent\'s device included)');
  assert.match(fnBody(panel, 'function holdCard(', 'remotepanel.js'), /paintRowState\(c, false\);/, 'remotepanel.js: a device nobody hears from still reads "connected" on its row');
  assert.match(fnBody(panel, 'function paintRowState(', 'remotepanel.js'), /setText\(c\.badge, c\.mediaFile \? RECORDING_WAITS : ''\);/, 'remotepanel.js: a closed device no longer says that a recording waits in it');

  // the next visit starts collapsed and settles its own order; a recording not yet sent keeps its device open
  const hide = fnBody(panel, 'function hidePanel(', 'remotepanel.js');
  assert.match(hide, /rowOrder = null;\s*openChosen = false;\s*if \(!\(cards\.has\(openId\) && cards\.get\(openId\)\.mediaFile\)\) openId = null;\s*applyOpen\(\);/,
    'remotepanel.js: a visit inherits the last visit\'s order or open device, or a recording that was not sent is closed out of sight');
});
