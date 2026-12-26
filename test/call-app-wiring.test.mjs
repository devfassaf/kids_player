// call-app-wiring.test.mjs — the live call's wiring in app.js (v1.3.0, docs/REMOTE_CONTROL.md §14.3).
//
// app.js is DOM and cannot run in node, so these are source guards: the `call` command is judged
// (calllogic.judgeRing / judgeCancel) before the session is asked anything, the session's ringIn and
// cancelRing are reached through that one door only, the arming switch is the device's own and its
// value is what the judge reads, BACK and the app leaving the screen end a call, the home call
// button is wired and hidden by default, and app.js names no capture API (peek.js is the one module).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const count = (s, re) => (s.match(re) || []).length;
const stripComments = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const APP_RAW = read('www/js/app.js');
const APP = stripComments(APP_RAW);
const HTML_CODE = read('www/index.html').replace(/<!--[\s\S]*?-->/g, '');

/** The brace-balanced body of the function whose header starts with `head`. */
function fnBody(src, head) {
  const i = src.indexOf(head);
  assert.ok(i >= 0, `${head} is missing — re-anchor this guard`);
  const open = src.indexOf('{', src.indexOf(')', i));
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(open, j + 1);
  }
  throw new Error(`${head}: unbalanced`);
}
function at(body, needle, where) {
  const i = body.indexOf(needle);
  assert.ok(i >= 0, `${where}: "${needle}" is missing`);
  return i;
}

test('`case \'call\'` is dispatched exactly once, and a ring / a cancel is judged BEFORE the session is asked', () => {
  const run = fnBody(APP, 'async function runRemoteCommand(');
  assert.equal(count(APP, /case 'call':/g), 1, '`case \'call\'` must appear exactly once in app.js');
  assert.match(run, /case 'call': return remoteCallCommand\(x\);/, 'the call verb is not dispatched to remoteCallCommand');
  const cmd = fnBody(APP, 'function remoteCallCommand(');
  const ring = at(cmd, "x.action === 'ring'", 'remoteCallCommand');
  const judgeR = at(cmd, 'const judged = judgeRing(await callStatus());', 'remoteCallCommand');
  const refuseR = at(cmd, 'if (judged) return { ok: false, code: judged };', 'remoteCallCommand');
  const ringIn = at(cmd, '.ringIn({ session: x.session, name: x.name })', 'remoteCallCommand');
  assert.ok(ring < judgeR && judgeR < refuseR && refuseR < ringIn, 'a ring reaches ringIn before calllogic.judgeRing refused it');
  const cancel = at(cmd, "x.action === 'cancel'", 'remoteCallCommand');
  const judgeC = at(cmd, 'judgeCancel({', 'remoteCallCommand');
  const cancelRing = at(cmd, '.cancelRing(x.session)', 'remoteCallCommand');
  assert.ok(cancel < judgeC && judgeC < cancelRing, 'a cancel reaches cancelRing before calllogic.judgeCancel');
  // a refusal is an answer, never a throw out of the command
  assert.match(cmd, /^\{\s*try \{[\s\S]*\} catch \{\s*return \{ ok: false, code: 'error' \};\s*\}\s*\}$/, 'remoteCallCommand can throw out of the command');
});

test('C1: a covering screen ends a live call with the reason "covered" — a fullscreen video does so from the fullscreen handler', () => {
  assert.match(fnBody(APP, 'function callCovered('), /if \(callActive\(\)\) callSession\.hangup\('covered'\)/, 'a covering screen no longer ends the call with its own reason');
  const from = APP.indexOf('const onFullscreenChange = () => {');
  const to = APP.indexOf('const want = fullscreenOrientation({ fullscreen: entering', from);
  assert.ok(from >= 0 && to > from, 'the fullscreen handler moved');
  assert.match(APP.slice(from, to), /if \(entering\) callCovered\(\);/, 'a fullscreen video does not end the call');
});

test('a ring and a dial are CARDS (C4): the site closes, a fullscreen video is left, the video is held; a hold that did not come up is released; a call releases its hold when it ends', () => {
  const cmd = fnBody(APP, 'async function remoteCallCommand(');
  const close = at(cmd, 'await remoteCloseSiteForCard();', 'remoteCallCommand');
  const exit = at(cmd, 'exitAnyFullscreen();', 'remoteCallCommand');
  const hold = at(cmd, "remoteHoldVideo('call');", 'remoteCallCommand');
  const ringIn = at(cmd, 'await s.ringIn(', 'remoteCallCommand');
  assert.ok(close < exit && exit < hold && hold < ringIn, 'the ring is not a card before the session rings');
  assert.match(cmd, /if \(code !== null && !callActive\(\)\) remoteReleaseVideo\('call'\);/, 'a ring that did not come up leaves its hold on');
  const dial = fnBody(APP, 'async function callDial(');
  const dClose = at(dial, 'await remoteCloseSiteForCard();', 'callDial');
  const dHold = at(dial, "remoteHoldVideo('call');", 'callDial');
  const dDial = at(dial, 'await s.dial(', 'callDial');
  assert.ok(dClose < dHold && dHold < dDial, 'the dial does not raise its card before the call starts');
  assert.match(dial, /if \(raise && !\(r && r\.ok === true\) && !callActive\(\)\) remoteReleaseVideo\('call'\);/, 'a dial that does not start leaves its hold on');
  const make = fnBody(APP, 'function callSessionNow(');
  assert.match(make, /hideCall: \(\) => \{ panel\.hideCall\(\); remoteReleaseVideo\('call'\); abortCallAckWait\(\); \}/, 'the call ends without releasing the video it held, or without stopping its receipt wait (C10)');
});

test('C7: the ring judge reads the camera and microphone grants, and a call on the device is busy for a second ring', () => {
  const st = fnBody(APP, 'async function callStatus(');
  assert.match(st, /const p = await mediaPermissions\(\);/, 'the grants are not read for the ring judge');
  assert.match(st, /permitted: p\.camera === true && p\.microphone === true/, 'the judge is not told the grants');
  assert.match(st, /\[\.\.\.remoteHolds\]\.some\(\(h\) => h !== 'call'\)/, 'the call\'s own hold makes its own ring busy, or another card is ignored');
  assert.match(st, /callActive\(\) \|\| isModalOpen\(\)/, 'a call already on does not make the next ring busy');
});

test('the judge reads the device\'s OWN calls switch, its camera, its screen and its business', () => {
  const st = fnBody(APP, 'function callStatus(');
  assert.match(st, /\bon: callsOn,/, 'the ring judge no longer reads the calls switch');
  assert.match(st, /\bnative: callOnTv\(\),/, 'a TV box is no longer refused as `native`');
  assert.match(st, /\bhasCamera: callHasCamera\(\),/, 'the judge no longer asks for a camera');
  assert.match(st, /\bforeground: !document\.hidden && !inPipMode,/, 'the judge no longer asks whether the app is on the screen');
  assert.match(st, /\bbusy: peekCapture\.state\(\) === 'capturing'/, 'a running peek no longer makes a ring busy');
  assert.equal(count(APP, /^let callsOn = true;$/gm), 1, 'calls are not ON by default');
  assert.match(fnBody(APP, 'function initCalls('), /prefGet\(CALL_OFF_KEY\)\.then\(\(v\) => \{ callsOn = v !== '1'; \}/, 'the calls switch is not read from prefs (only a stored OFF turns calls off)');
  assert.match(APP, /const CALL_OFF_KEY = 'remote\.call\.off';/);
  const arm = fnBody(APP, 'async function setCallsOn(');
  assert.ok(at(arm, "callSession.hangup('off')", 'setCallsOn') < at(arm, "prefSet(CALL_OFF_KEY, want ? '0' : '1')", 'setCallsOn'),
    'switching calls off does not end the call first');
  assert.match(APP, /calls: \{ on: \(\) => callsOn, setOn: \(on\) => setCallsOn\(on\), grants: \(\) => callGrantsNow\(\), askGrants: \(\) => callAskGrants\(\) \},/,
    'the remote tab is not handed the calls switch, its grants and the grant request');
  assert.match(fnBody(APP, 'async function remoteAppStatus('), /out\.call = callStatusWord\(\);/, 'the status card no longer says what the call is doing');
  assert.match(fnBody(APP, 'function callStatusWord('), /return callsOn \? 'on' : 'off';/, 'the status word for an idle, switched-on device is not \'on\'');
});

test('ringIn and cancelRing are reached ONLY through the `call` command', () => {
  assert.equal(count(APP, /\.ringIn\(/g), 1, 'ringIn is called from somewhere else');
  assert.equal(count(APP, /\.cancelRing\(/g), 1, 'cancelRing is called from somewhere else');
  const cmd = fnBody(APP, 'function remoteCallCommand(');
  assert.equal(count(cmd, /\.ringIn\(/g) + count(cmd, /\.cancelRing\(/g), 2, 'ringIn / cancelRing live outside remoteCallCommand');
});

test('the home call button: hidden until the refresh shows it; shown while calls are on, not a TV, with a camera and someone to call', () => {
  const tag = HTML_CODE.match(/<[a-z]+ id="home-call-btn"[^>]*>/);
  assert.ok(tag, '#home-call-btn is missing');
  assert.match(tag[0], /class="[^"]*\bhidden\b/, '#home-call-btn is shown before the refresh has checked the four facts');
  // it sits in the home actions beside the websites button (the same row, after it)
  const row = HTML_CODE.indexOf('class="home-actions"');
  assert.ok(row >= 0 && HTML_CODE.indexOf('id="sites-open"') > row && HTML_CODE.indexOf('id="home-call-btn"') > HTML_CODE.indexOf('id="sites-open"'),
    'the call button is not beside the websites button');
  const init = fnBody(APP, 'function initCalls(');
  assert.match(init, /\$\('home-call-btn'\)/);
  assert.match(init, /addEventListener\('click', \(\) => \{ onHomeCallTap\(\)\.catch\(\(\) => \{\}\); \}\)/, 'the home call button has no tap handler');
  assert.match(fnBody(APP, 'function initRemote('), /\binitCalls\(\);/, 'the calls are never wired at boot');
  const home = fnBody(APP, 'function refreshCallHome(');
  assert.match(home, /callsOn === true && !callOnTv\(\) && callHasCamera\(\)\s*&& callableDevices\(callDeviceList\(\), callSelfId\(\)\)\.length > 0/,
    'the home call button shows without all four facts');
  assert.match(home, /setHomeButton\(visible\)/);
  const tap = fnBody(APP, 'async function onHomeCallTap(');
  assert.match(tap, /if \(!callsOn/, 'the button opens the picker on a device whose calls are off');
  assert.match(tap, /showPicker\(callDeviceList\(\), callSelfId\(\)\)/);
  assert.match(fnBody(APP, 'async function callDial('), /\.dial\(\{ deviceId, name:/, 'a choice in the picker does not dial');
});

test('BACK on a ringing or live call (or its open screen) hangs up and is consumed — ahead of every card', () => {
  assert.match(APP, /onBackButton\(\(\) => \(remoteOverlayBack\(\) \? true : nav\.handleBack\(\)\)\);/, 'BACK no longer goes through the overlay chain');
  const overlay = fnBody(APP, 'function remoteOverlayBack(');
  assert.ok(at(overlay, 'if (callBack()) return true;', 'remoteOverlayBack') < at(overlay, "if (up('rc-ring'))", 'remoteOverlayBack'),
    'BACK on a call falls through to the cards or the screen underneath');
  const back = fnBody(APP, 'function callBack(');
  assert.match(back, /if \(callActive\(\) \|\| panelOpen\) \{\s*if \(callSession\) callSession\.hangup\('hangup'\)\.catch\(\(\) => \{\}\);\s*return true;\s*\}/,
    'BACK on a call does not hang up, or is not consumed');
  assert.match(back, /return false;\s*\}$/, 'callBack swallows a press that is not the call\'s');
});

test('the app leaving the screen ends a call (\'background\'), after the PiP gate and before the connection closes', () => {
  const i = APP.indexOf('onAppPause(() => {');
  assert.ok(i >= 0, 'onAppPause is missing — re-anchor this guard');
  const pause = fnBody(APP.slice(i), 'onAppPause(');
  const gate = at(pause, 'if (inPipMode) return;', 'onAppPause');
  const bg = at(pause, 'callBackground();', 'onAppPause');
  const close = at(pause, 'remoteForeground(false);', 'onAppPause');
  assert.ok(gate < bg && bg < close, 'onAppPause: the call is not hung up between the PiP gate and the connection closing');
  assert.match(fnBody(APP, 'function callBackground('), /if \(callActive\(\)\) callSession\.hangup\('background'\)/, 'leaving the screen does not end the call');
});

test('app.js names no capture API — the lens is peek.js\'s, handed to the session through createCallMedia', () => {
  assert.doesNotMatch(APP_RAW, /getUserMedia|MediaRecorder|RTCPeerConnection|RTCSessionDescription|RTCIceCandidate|captureStream|enumerateDevices|mediaDevices|getDisplayMedia|ImageCapture/,
    'app.js names a capture API');
  assert.match(APP, /import \{[^}]*\bcreateCallMedia\b[^}]*\} from '\.\/peek\.js';/);
  // the call media gets exactly TWO seams: the document, and the family's STUN switch as a getter (callstun.js). The
  // literal must end right after the getter, so a third key (a capture function, say) cannot slip in beside them
  assert.match(APP, /createCallMedia\(\{ doc: document, iceServers: \(\) => callIceServers\(callStun\) \}\)/,
    'the call media gets more than its two seams: the document and the STUN switch (callstun.js), nothing else');
  const make = fnBody(APP, 'function callSessionNow(');
  assert.match(make, /if \(!remoteNow\(\)\) return null;/, 'the session is built before the engine exists');
  for (const k of ['media,', 'send: callSend,', 'log: callLog,', 'ui,', 'status: callStatus,', 'selfName:', 'random: (n) => crypto.getRandomValues(']) {
    at(make, k, 'callSessionNow');
  }
});

test('the registry is READ for the home button: on home entry, on each tap, every 5 min on the home screen in the foreground — never in the background', () => {
  const read = fnBody(APP, 'async function callReadDevices(');
  const gate = at(read, "if (!callsOn || document.hidden || inPipMode || !nav.isActive('gallery')) return;", 'callReadDevices');
  assert.ok(gate < at(read, '.readDevicesOnce()', 'callReadDevices'), 'the registry is read before the foreground / home gate');
  assert.match(read, /if \(Array\.isArray\(list\)\) callDevicesRead = list;/, 'a failed read wipes the last list');
  assert.equal(count(APP, /\.readDevicesOnce\(/g), 1, 'the registry is read from somewhere else');
  assert.match(APP, /onEnter: \(\) => \{ renderHome\(\); homeEntryRefresh\(\); callHomeEntered\(\); \}/, 'home entry does not refresh the call button');
  assert.match(fnBody(APP, 'function callHomeEntered('), /callReadDevices\(\)\.then\(refreshCallHome, refreshCallHome\)/);
  const tap = fnBody(APP, 'async function onHomeCallTap(');
  assert.ok(at(tap, 'await callReadDevices();', 'onHomeCallTap') < at(tap, 'showPicker(', 'onHomeCallTap'), 'a tap shows the picker before reading who can be called');
  assert.match(APP, /const CALL_HOME_EVERY_MS = 5 \* 60 \* 1000;/, 'the periodic read is not every 5 minutes (a tablet on its home screen all day must not read the registry every 30 s)');
  assert.match(fnBody(APP, 'function initCalls('), /setInterval\(\(\) => \{\s*if \(document\.hidden\) return;\s*callReadDevices\(\)/, 'the timer reads in the background');
  // the list: the watched view when there is one, else the one-shot read
  assert.match(fnBody(APP, 'function callDeviceList('), /if \(watched\.length\) return callCapableRecords\(watched\);\s*return callCapableRecords\(Array\.isArray\(callDevicesRead\) \? callDevicesRead : \[\]\);/,
    'the list is not filtered to the tablets that can take a call (C9)');
  // C9: a tablet on an app before the calls is neither offered (picker), nor counted (home), nor dialled
  assert.match(APP, /import \{ judgeRing, judgeCancel, callableDevices, callCapableRecords, endReasonText \} from '\.\/calllogic\.js';/,
    'callCapableRecords is not imported from calllogic.js');
});

test('C8: the peek is told when a call holds the device — its deps carry the call state, so no second camera opens', () => {
  const block = APP.match(/const peekCapture = createPeekCapture\(\{([\s\S]*?)\n\}\);/);
  assert.ok(block, 'createPeekCapture is no longer built in one object literal');
  assert.match(block[1], /callActive: \(\) => callActive\(\),/, 'the peek deps do not carry the call state');
});

test('a ring\'s answer is READ (pollAck), not waited for on a stream this tablet never opens', () => {
  const send = fnBody(APP, 'async function callSend(');
  assert.match(send, /await r\.pollAck\(sent\.cmdId, CALL_ACK_WAIT_MS, wait\.signal\)/, 'callSend no longer reads the receipt');
  assert.doesNotMatch(send, /awaitAck|sigGet|\.sig\./, 'callSend waits on the stream, or reads the call\'s signalling for its answer');
  assert.match(send, /code: document\.hidden \? 'background' : 'no-ack'/, "'no-ack' is said in the background");
});

test('C10: a ring\'s receipt wait is stopped by its card — callSend registers the wait where the card can reach it and clears it when the wait ends; the card\'s abort ends it', () => {
  const send = fnBody(APP, 'async function callSend(');
  assert.match(send, /const wait = new AbortController\(\);\s*callAckWait = wait;/, 'the wait is not registered where the card can stop it');
  assert.match(send, /finally \{ if \(callAckWait === wait\) callAckWait = null; \}/, 'the registration is not cleared when the wait ends');
  assert.match(send, /try \{ ack = await r\.pollAck\(sent\.cmdId, CALL_ACK_WAIT_MS, wait\.signal\); \}/, 'the read is not given the wait\'s signal, so a card closed mid-wait cannot stop it');
  const stop = fnBody(APP, 'function abortCallAckWait(');
  assert.match(stop, /const w = callAckWait;\s*callAckWait = null;\s*if \(w\) w\.abort\(\);/, 'the card no longer stops the wait');
});

test('the grants are asked like the peek\'s, through the call media and then the system read; turning the switch ON from OFF asks them, and a refusal leaves it OFF', () => {
  const ask = fnBody(APP, 'async function callAskGrants(');
  const grant = at(ask, 'await m.askGrants();', 'callAskGrants');
  const read = at(ask, 'return callGrantsNow();', 'callAskGrants');
  assert.ok(grant < read, 'the grants are not asked before they are read through platform.mediaPermissions');
  assert.equal(ask.includes('openLens('), false, 'the grants open a lens: a camera opening is bounded by START_MEDIA_MS, a permission answer is not');
  const now = fnBody(APP, 'async function callGrantsNow(');
  assert.match(now, /const g = await mediaPermissions\(\);\s*return !!g && g\.camera === true && g\.microphone === true;/, 'one grant of the two is not the calls\' grant');
  assert.match(now, /catch \{\s*return null;\s*\}/, 'an unreadable system is reported as unknown (null), not as refused or granted');
  const arm = fnBody(APP, 'async function setCallsOn(');
  const asked = at(arm, 'if (callOnTv() || !callHasCamera() || !(await callAskGrants())) want = false;', 'setCallsOn');
  assert.ok(asked < at(arm, 'callsOn = want;', 'setCallsOn'), 'the switch is set before the grants were asked');
  assert.ok(asked < at(arm, "prefSet(CALL_OFF_KEY, want ? '0' : '1')", 'setCallsOn'), 'the switch is stored before the grants were asked');
  assert.match(arm, /if \(want && !callsOn\)/, 'a switch that is already ON asks the grants again on every press');
  // the peek asks through the same platform read
  assert.match(APP, /readGrants: \(\) => mediaPermissions\(\),/, 'the peek no longer reads its grants through platform.mediaPermissions — re-anchor');
});

test('a device with calls ON and no grants is told so: the remote tab asks for them again, and a ring is refused \'no-permission\' until they are given', () => {
  // the ring judge refuses a missing grant (calllogic) and the caller hears it; the tab's row says what is missing
  const st = fnBody(APP, 'async function callStatus(');
  assert.match(st, /permitted: p\.camera === true && p\.microphone === true/, 'a missing grant is not handed to the ring judge');
  assert.match(APP, /calls: \{ on: \(\) => callsOn, setOn: \(on\) => setCallsOn\(on\), grants: \(\) => callGrantsNow\(\), askGrants: \(\) => callAskGrants\(\) \}/,
    'the remote tab cannot read or request the grants');
});

test('entering the floating window ends a call ringing or up (\'background\') — on the entered branch only', () => {
  const i = APP.indexOf('onPipChanged((active) => {');
  assert.ok(i >= 0, 'onPipChanged is missing — re-anchor this guard');
  const pip = fnBody(APP.slice(i), 'onPipChanged(');
  assert.match(pip, /\n\s*if \(active\) callBackground\(\);/, 'entering PiP leaves the call up');
  assert.equal(count(pip, /callBackground\(\)/g), 1, 'the PiP handler ends the call on leaving PiP too');
});
