// call-bubble.test.mjs — the call's screen with its menu behind a bubble (docs/TESTING.md, "Call bubble"). The pure rules the screen
// uses: what counts as a tap (a press that did not move), and where the child's own picture sits after a drag (kept whole inside
// the screen). The source guards pin what node cannot run: the bubble and the hang-up in the markup, the menu hidden until the
// panel says it is open, the status line empty once the call is live (the banner stays: it is the camera's indicator), a tap on a
// picture closing the menu, the self-view's drag, and the menu opened only by the bubble or a touch on the menu itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALL_TAP_SLOP_PX, CALL_TRAY_MS, isCallTap, clampSelfView } from '../www/js/calllogic.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('isCallTap: a press that did not move is a tap; a drag is not; junk is not a tap', () => {
  assert.equal(isCallTap(0, 0), true, 'a press in place');
  assert.equal(isCallTap(3, 4), true, 'a small wobble (5 px) is still a tap');
  assert.equal(isCallTap(CALL_TAP_SLOP_PX, 0), false, 'at the slop the press is a drag');
  assert.equal(isCallTap(CALL_TAP_SLOP_PX - 0.5, 0), true, 'just under the slop is a tap');
  assert.equal(isCallTap(40, 0), false, 'a swipe is not a tap');
  assert.equal(isCallTap(0, -40), false, 'a swipe up is not a tap');
  assert.equal(isCallTap(NaN, 0), false, 'junk is not a tap');
  assert.equal(isCallTap(undefined, 0), false);
  assert.equal(isCallTap(0, '3'), false, 'a string is not a distance');
});

test('clampSelfView: the picture is kept whole inside the screen with the margin to every edge', () => {
  // a 100x130 picture on a 400x800 screen, 8 px margin
  assert.deepEqual(clampSelfView(50, 60, 100, 130, 400, 800, 8), { x: 50, y: 60 }, 'inside stays where it was asked');
  assert.deepEqual(clampSelfView(-30, -5, 100, 130, 400, 800, 8), { x: 8, y: 8 }, 'off the top-left is pulled back to the margin');
  assert.deepEqual(clampSelfView(900, 900, 100, 130, 400, 800, 8), { x: 292, y: 662 }, 'off the bottom-right is pulled back to the far margin');
  assert.deepEqual(clampSelfView(0, 0, 100, 130, 400, 800, 0), { x: 0, y: 0 }, 'a zero margin lets it reach the corner');
});

test('clampSelfView: a picture bigger than the screen stays at the margin; junk keeps the place (null)', () => {
  assert.deepEqual(clampSelfView(200, 200, 500, 900, 400, 800, 8), { x: 8, y: 8 }, 'too big to fit: the top-left margin, never negative');
  assert.equal(clampSelfView(NaN, 0, 100, 130, 400, 800, 8), null, 'a NaN corner');
  assert.equal(clampSelfView(0, 0, Infinity, 130, 400, 800, 8), null, 'an infinite size');
  assert.equal(clampSelfView(0, 0, 100, 130, 400, 800, '8'), null, 'a string margin');
  assert.equal(clampSelfView(0, 0, 100, 130, undefined, 800, 8), null, 'no screen width');
});

test('the menu\'s timing is the tray\'s: five seconds of quiet, the same constant the rest of the call uses', () => {
  assert.equal(CALL_TRAY_MS, 5000, 'the menu closes 5 s after its last touch (the child asked for five seconds)');
});

const html = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');
const css = read('www/css/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
const panel = read('www/js/ui/callpanel.js');

test('the bubble and the red hang-up are in the markup, each once, and the menu is inside the panel', () => {
  for (const id of ['call-dock', 'call-menu-btn', 'call-dock-hangup', 'call-menu-dot']) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} stands once`);
  }
  const panelStart = html.indexOf('id="call-panel"');
  const panelEnd = html.indexOf('id="call-ring"');
  const dock = html.indexOf('id="call-dock"');
  assert.ok(dock > panelStart && dock < panelEnd, 'the dock is inside the call panel');
  assert.match(html, /id="call-menu-btn"[^>]*aria-expanded="false"/, 'the bubble starts closed');
  assert.match(html, /id="call-menu-dot" class="call-menu-dot hidden"/, 'the unread dot starts hidden');
});

test('the menu is drawn only while the panel says it is open; the bubble and the self-view are drawn always', () => {
  assert.match(css, /\.call-panel:not\(\.call-menu-open\) \.call-controls,\s*\.call-panel:not\(\.call-menu-open\) \.call-chat-log,\s*\.call-panel:not\(\.call-menu-open\) \.call-tray \{ display: none; \}/,
    'the controls, the chat log and the tray are hidden while the menu is closed');
  assert.match(css, /\.call-dock \{/, 'the dock has its rule');
  assert.match(css, /\.call-local \{[^}]*touch-action: none;/, 'the self-view takes the drag without scrolling the page');
  assert.match(css, /\.call-tray\.call-tray-off \{ display: none; \}/, 'a hidden tray still takes no room');
});

test('the status line is empty once the call is live; the banner (the camera indicator) is not touched by the menu', () => {
  const from = panel.indexOf('if (status) {');
  const status = panel.slice(from, panel.indexOf('if (panel) panel.classList.toggle', from));
  assert.match(status, /if \(s\.state === 'live'\) status\.textContent = '';/, 'live: no status line');
  assert.doesNotMatch(panel, /setBanner[^;]*menu/i, 'the menu never touches the banner');
});

test('the menu opens only from the bubble or a touch on the menu; a picture closes it; a picture is not a menu touch', () => {
  // the panel-level pointerdown keeps the menu up only when the touch is on the menu's own parts
  const pd = panel.slice(panel.indexOf("panel.addEventListener('pointerdown'"), panel.indexOf("if (chatInput) {\n    chatInput.addEventListener('focus'"));
  assert.match(pd, /closest\('\.call-controls, \.call-tray, \.call-chat-log'\)/, 'only the menu\'s own parts keep it up');
  assert.doesNotMatch(pd, /if \(!panel\.classList\.contains\('hidden'\)\) showTray\(\)/, 'no whole-panel touch opens the menu (the old rule is gone)');
  assert.match(panel, /menuBtn\.addEventListener\('click', \(\) => \{ if \(menuOpen\(\)\) hideTray\(\); else showTray\(\); \}\)/,
    'the bubble toggles the menu');
  assert.match(panel, /if \(t && isFn\(t\.closest\) && t\.closest\('\.call-tile-mute'\)\) return;\s*hideTray\(\);/,
    'a tap on a picture closes the menu, but a member\'s mute button keeps it up');
});

test('the menu opens CLOSED when the call screen opens (no tray on open)', () => {
  const show = panel.slice(panel.indexOf('function showCall(snap)'), panel.indexOf('function hideCall()'));
  assert.doesNotMatch(show, /showTray\(\)/, 'the call screen does not open the menu by itself');
});

test('the child\'s own picture drags: a press that moves is a drag, a press that does not is a tap that closes the menu', () => {
  assert.match(panel, /if \(!selfDrag\.moved && isCallTap\(dx, dy\)\) return;/, 'a small move is not yet a drag');
  assert.match(panel, /const tapped = !selfDrag\.moved && isCallTap\(ev\.clientX - selfDrag\.x0, ev\.clientY - selfDrag\.y0\);\s*selfDrag = null;\s*if \(tapped\) hideTray\(\);/,
    'a tap on the self-view closes the menu; a drag does not');
  assert.match(panel, /clampSelfView\(x, y, r\.width, r\.height/, 'the drag is kept inside the screen');
});

test('typing keeps the menu up, and the close check runs again while typing, so it closes without a blur event', () => {
  const check = panel.slice(panel.indexOf('function paintTrayVisibility()'), panel.indexOf('/** A touch on the menu, or on the bubble'));
  assert.match(check, /const typing = typingNow\(\);/, 'the check reads whether a line is being typed');
  assert.match(check, /setMenu\(trayVisible\(trayTouchedAt, clock\.now\(\)\) \|\| typing\);/, 'open while touched or typing');
  assert.match(check, /if \(typing\) trayTimer = clock\.setTimeout\(paintTrayVisibility, CALL_TRAY_MS\);/, 'it runs again while typing');
  assert.match(panel, /chatInput\.addEventListener\('focus', \(\) => showTray\(\)\);/, 'focus is a touch on the menu');
});

test('a chat line that comes in while the menu is closed lights the bubble, and opening the menu clears it', () => {
  assert.match(panel, /if \(!line\.mine && !menuOpen\(\) && menuDot\) show\(menuDot\);/, 'an incoming line marks the bubble');
  assert.match(panel, /if \(up && menuDot\) hide\(menuDot\);/, 'the menu\'s opening clears the mark');
});
