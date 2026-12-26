// call-wiring.test.mjs — the live call's source guards (v1.3.0, docs/REMOTE_CONTROL.md §14.3).
//
// The call is a capture, so it lives under the capture rule: ONE module (www/js/peek.js) names
// the page's capture and peer-connection APIs, and the call's controller and screens name none
// of them and import nothing but the pure calllogic.js. The page gains its call screens without a
// file input or a capture attribute, and the ring card stands after the siren's in the document.
// test/remote-wiring.test.mjs keeps the app-wide guards; these are the call's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const count = (s, re) => (s.match(re) || []).length;
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

/** Every module specifier a source names: static imports, re-exports and dynamic imports. */
function importsOf(src) {
  const out = [];
  const re = /\b(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) out.push(m[1] || m[2]);
  return out;
}

// the names of the page's capture and peer-connection APIs — checked on the RAW source,
// comments included: these two files have no reason to say them even in prose
const CAPTURE_NAMES = /getUserMedia|MediaRecorder|RTCPeerConnection|RTCSessionDescription|RTCIceCandidate|captureStream|enumerateDevices|mediaDevices|getDisplayMedia|ImageCapture/;

const SESSION = read('www/js/callsession.js');
const PANEL = read('www/js/ui/callpanel.js');
const HTML = read('www/index.html');
const HTML_CODE = HTML.replace(/<!--[\s\S]*?-->/g, '');

test('the guards are not vacuous: the import reader and the capture pattern fire on real shapes', () => {
  assert.deepEqual(importsOf("import { a } from './calllogic.js';\nimport x from \"./peek.js\";\nexport { y } from './remote.js';\nconst m = import('./app.js');"),
    ['./calllogic.js', './peek.js', './remote.js', './app.js']);
  for (const bad of ['navigator.mediaDevices.getUserMedia(c)', 'new RTCPeerConnection({})', 'canvas.captureStream(15)',
    'new MediaRecorder(s)', 'new RTCSessionDescription(d)', 'new RTCIceCandidate(c)', 'navigator.mediaDevices.enumerateDevices()']) {
    assert.match(bad, CAPTURE_NAMES, bad);
  }
  assert.match(read('www/js/peek.js'), /captureStream\(/, 'the capture module is where the canvas stream is made — re-anchor this guard');
  assert.match(read('www/js/peek.js'), /export function createCallMedia\(/, 'the call\'s media lost its factory — re-anchor this guard');
});

test('(a) callsession.js imports calllogic.js and nothing else — never the capture module', () => {
  assert.deepEqual(importsOf(stripComments(SESSION)), ['./calllogic.js'], 'the call controller imports more than the pure rules');
});

test('(b) callsession.js and ui/callpanel.js name NO capture or peer-connection API', () => {
  assert.doesNotMatch(SESSION, CAPTURE_NAMES, 'callsession.js names a capture API — the lens belongs to peek.js, handed in through deps');
  assert.doesNotMatch(PANEL, CAPTURE_NAMES, 'ui/callpanel.js names a capture API — the screens only SHOW streams they are given');
  // …and neither builds a second door to the camera app
  for (const [name, src] of [['callsession.js', SESSION], ['ui/callpanel.js', PANEL]]) {
    assert.doesNotMatch(src, /setAttribute\(\s*['"`]capture['"`]|\.capture\s*=(?!=)|['"`]file['"`]/, `${name} builds a file input or a capture attribute`);
    assert.doesNotMatch(src, /\bcrypto\.subtle|remoteKey|encKey/, `${name} reaches for the family key`);
    assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|outerHTML/, `${name} writes markup — a caller's name or a chat line would be HTML`);
  }
});

test('(c) ui/callpanel.js imports nothing but calllogic.js (not remote.js, not app.js)', () => {
  assert.deepEqual(importsOf(stripComments(PANEL)), ['../calllogic.js']);
});

test('(d) the ring card stands AFTER the siren\'s card, the three cards keep their order, and no file input or capture attribute was added', () => {
  const ids = [...HTML_CODE.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const at = (id) => ids.indexOf(id);
  for (const id of ['rc-media', 'rc-msg', 'rc-ring', 'call-ring']) assert.ok(at(id) >= 0, `#${id} is missing`);
  assert.ok(at('rc-media') < at('rc-msg') && at('rc-msg') < at('rc-ring'), 'the three cards\' order changed');
  assert.ok(at('rc-ring') < at('call-ring'), '#call-ring stands before the siren\'s card — it would be drawn under it');
  assert.ok(at('rc-ring') < at('call-panel'), '#call-panel stands before the siren\'s card');
  // the call's screens are not parent's cards: the card stack's own class stays on three
  assert.doesNotMatch(HTML_CODE.match(/<div id="call-(?:ring|panel|picker|banner)"[^>]*>/g).join('\n'), /\brc-overlay\b/,
    'a call screen joined the parent\'s card stack — its BACK chain and focus rules do not know it');
  // the stylesheet lifts them by CLASS above the siren (81), in their document order
  const css = read('www/css/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const z = (cls) => { const m = new RegExp('\\.' + cls + ' \\{[^}]*\\bz-index: (\\d+);').exec(css); return m ? Number(m[1]) : -1; };
  assert.ok(z('call-panel') > 81 && z('call-overlay') > z('call-panel'), 'the call screens no longer stand above the cards in their document order');
  assert.ok(z('call-banner') > z('call-overlay'), 'the banner is drawn under a call screen');
  assert.match(css, /\.call-banner \{[^}]*pointer-events: none;/, 'the banner takes a tap');
  assert.doesNotMatch(css, /#call-[a-z-]+[^{}]*\{[^}]*z-index/, 'a call screen is lifted by its id');
  // the page's file pickers and its one capture attribute are exactly what they were
  const tags = HTML_CODE.match(/<[a-zA-Z][^<>]*>/g) || [];
  assert.deepEqual(tags.filter((t) => /^<input\b/.test(t) && /\stype="file"/.test(t)).map((t) => (/\sid="([^"]+)"/.exec(t) || [])[1]),
    ['import-file', 'links-file', 'rc-media-file', 'rc-media-cam'], 'a file input was added');
  assert.equal(count(HTML_CODE, /\scapture(=|\s|\/|>)/g), 1, 'a capture attribute was added');
  const callMarkup = HTML_CODE.slice(HTML_CODE.indexOf('id="call-panel"'), HTML_CODE.indexOf('id="call-banner"'));
  assert.doesNotMatch(callMarkup, /<script|\son[a-z]+=/i, 'the call markup carries script');
  assert.match(HTML_CODE.match(/<input id="call-chat-input"[^>]*>/)[0], /maxlength="300"/, 'the chat input lost its limit (CALL_CHAT_MAX)');
});

test('(e) #call-banner, #call-panel and #home-call-btn exist exactly once — hidden until the app shows them; the call button sits beside the websites button', () => {
  for (const id of ['call-banner', 'call-panel', 'home-call-btn', 'call-ring']) {
    assert.equal(count(HTML_CODE, new RegExp(`\\sid="${id}"`, 'g')), 1, `#${id} must exist exactly once`);
    const tag = HTML_CODE.match(new RegExp(`<[a-z]+ id="${id}"[^>]*>`))[0];
    assert.match(tag, /class="[^"]*\bhidden\b/, `#${id} is not hidden by default`);
  }
  const row = HTML_CODE.slice(HTML_CODE.indexOf('<div class="home-actions">'));
  const rowEnd = row.indexOf('</div>');
  assert.ok(row.indexOf('id="sites-open"') >= 0 && row.indexOf('id="home-call-btn"') > row.indexOf('id="sites-open"') && row.indexOf('id="home-call-btn"') < rowEnd,
    'the call button is not next to the websites button in the home row');
});
