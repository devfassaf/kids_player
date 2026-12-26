// The PAGE lock (v1.3.0): what a site want may say (its grain), which tablet may be sent a page, the
// refusal the phone can say, the platform read of the viewer's page, and the native copy the tablet
// reads that page from. The wiring that calls these is pinned in remote-wiring.test.mjs, and the two
// real engines in remote.test.mjs.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../www/js/remotelogic.js';

const plat = await import('../www/js/platform.js');

const SITE = 'sc:0a1b2c3d';
const readValue = (x) => L.WANTS.contain.read(x);

afterEach(() => { delete globalThis.window; });
function withPlugins(plugins) { globalThis.window = { Capacitor: { Plugins: plugins } }; }

test('a site want may name a page: grain "page" is read, and a whole-site want (no grain, as every 1.2.1 phone sends it) reads exactly as before (v1.3.0)', () => {
  assert.deepEqual(readValue({ mode: 'site', siteId: SITE, grain: 'page', durationMs: 0 }),
    { ok: true, value: { mode: 'site', folderId: null, siteId: SITE, grain: 'page', durationMs: 0 } });
  // no grain key at all for a whole-site lock: the value is the one 1.2.1 tests pin
  assert.deepEqual(readValue({ mode: 'site', siteId: SITE, durationMs: 600000 }),
    { ok: true, value: { mode: 'site', folderId: null, siteId: SITE, durationMs: 600000 } });
  assert.deepEqual(readValue({ mode: 'site', siteId: SITE, grain: 'host', durationMs: 600000 }),
    { ok: true, value: { mode: 'site', folderId: null, siteId: SITE, durationMs: 600000 } }, 'an explicit whole-site grain is the same lock');
});

test('a grain the tablet does not know is refused, never read as the wider lock; the grain means nothing for an app lock (v1.3.0)', () => {
  for (const grain of ['prefix', 'PAGE', 'all', 1, null, {}]) {
    assert.deepEqual(readValue({ mode: 'site', siteId: SITE, grain, durationMs: 0 }), { ok: false },
      `a grain of ${JSON.stringify(grain)} was accepted: the scope could not be read`);
  }
  assert.deepEqual(readValue({ mode: 'app', grain: 'page', durationMs: 0 }),
    { ok: true, value: { mode: 'app', folderId: null, durationMs: 0 } });
});

test('a PAGE lock reaches the tablet as a page; a whole-site lock has no grain key, so the plan a 1.2.1 test pins is unchanged (v1.3.0)', () => {
  const at = 1000000;
  assert.deepEqual(L.containPlan({ at, x: { mode: 'site', siteId: SITE, grain: 'page', durationMs: 600000 } }, at + 1000),
    { kind: 'set', mode: 'site', folderId: null, remainingMs: 599000, forever: false, siteId: SITE, grain: 'page' });
  const host = L.containPlan({ at, x: { mode: 'site', siteId: SITE, durationMs: 600000 } }, at + 1000);
  assert.deepEqual(host, { kind: 'set', mode: 'site', folderId: null, remainingMs: 599000, forever: false, siteId: SITE });
  assert.equal('grain' in host, false, 'a whole-site lock carries a grain key, and the tablet would read it as a page lock');
});

test('a PAGE lock is sent only to a tablet on 1.3.0 or later: an older one would read it as a lock on the whole site (v1.3.0)', () => {
  assert.equal(L.PAGE_LOCK_FROM, '1.3.0');
  for (const v of ['1.3.0', '1.3.1', '1.3.10', '1.10.0', '2.0.0']) assert.equal(L.pageLockSupported(v), true, v);
  for (const v of ['1.2.1', '1.2.9', '1.2.99', '0.9.0']) assert.equal(L.pageLockSupported(v), false, v + ' is below the page grain');
  for (const v of ['1.2.1', '1.2.0', '1.1.99', '0.9.0', 'junk', '', undefined, null, 1.2]) assert.equal(L.pageLockSupported(v), false, String(v));
  // the whole-site gate is unchanged
  assert.equal(L.siteLockSupported('1.2.1'), true);
  assert.equal(L.siteLockSupported('1.2.0'), false);
});

test('"no-page" is an answer the phone can say, and it is never reported as done (v1.3.0)', () => {
  assert.ok(Object.prototype.hasOwnProperty.call(L.ACK_CODES, 'no-page'), 'the refusal is not in the catalog: the receipt would say only "error"');
  assert.ok(L.ACK_CODES['no-page'].includes('הילד'), L.ACK_CODES['no-page']);
  assert.equal(L.failureCode('no-page'), 'no-page', 'the refusal is not carried under its own code');
  assert.notEqual(L.failureCode('no-page'), 'ok');
});

test('siteViewerCurrentUrl answers the viewer\'s own page, or "" (never a guess) when there is no viewer, no bridge, or a bridge that fails or answers junk (v1.3.0)', async () => {
  globalThis.window = { Capacitor: { Plugins: {} } };
  assert.equal(await plat.siteViewerCurrentUrl(), '', 'no viewer plugin at all: no page');
  withPlugins({ KidsWeb: { open: async () => ({}) } });
  assert.equal(await plat.siteViewerCurrentUrl(), '', 'a viewer build without currentUrl: no page, not an error');
  withPlugins({ KidsWeb: { currentUrl: async () => ({ url: 'https://a.example/x' }) } });
  assert.equal(await plat.siteViewerCurrentUrl(), 'https://a.example/x');
  withPlugins({ KidsWeb: { currentUrl: async () => ({ url: '' }) } });
  assert.equal(await plat.siteViewerCurrentUrl(), '', 'a closed viewer answers no page');
  withPlugins({ KidsWeb: { currentUrl: async () => { throw new Error('bridge gone'); } } });
  assert.equal(await plat.siteViewerCurrentUrl(), '', 'a bridge that throws reads as no page');
  withPlugins({ KidsWeb: { currentUrl: async () => ({ url: 42 }) } });
  assert.equal(await plat.siteViewerCurrentUrl(), '', 'a url that is not text is not a page');
  withPlugins({ KidsWeb: { currentUrl: async () => null } });
  assert.equal(await plat.siteViewerCurrentUrl(), '', 'an empty answer is no page');
});

test('the native viewer answers the page the child is on through currentUrl, empty while no viewer is open, and the rebuild copy is the same file (v1.3.0)', () => {
  const live = readFileSync('android/app/src/main/java/com/assaf/kidsplayer/KidsWebPlugin.java', 'utf8');
  const ref = readFileSync('native-reference/KidsWebPlugin.java', 'utf8');
  assert.equal(live, ref, 'the rebuild copy drifted from the live one: a rebuild would lose the page lock');
  assert.match(live, /@PluginMethod\s+public void currentUrl\(PluginCall call\) \{\s*JSObject o = new JSObject\(\);\s*boolean open = overlay != null && overlay\.getVisibility\(\) == View\.VISIBLE;\s*o\.put\("url", open && currentPageUrl != null \? currentPageUrl : ""\);\s*call\.resolve\(o\);\s*\}/,
    'currentUrl no longer answers the tracked page only while a viewer is open');
});
