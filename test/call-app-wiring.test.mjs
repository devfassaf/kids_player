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
  assert.match(run, /case 'call': return remoteCallCommand\(x, cmd && typeof cmd\.from === 'string' \? cmd\.from : '', callerParent\);/, 'the call verb is not dispatched to remoteCallCommand, with its sender and the sender\'s parent role');
  const cmd = fnBody(APP, 'function remoteCallCommand(');
  const judgeR = at(cmd, 'const judged = judgeRing(await callStatus());', 'remoteCallCommand');
  const refuseR = at(cmd, 'if (judged) { if (refusalEndsNativeRing(judged)) void callRingStop(); return { ok: false, code: judged }; }', 'remoteCallCommand');
  const ringIn = at(cmd, 'code = await room.ring(from, x);', 'remoteCallCommand');
  assert.ok(judgeR < refuseR && refuseR < ringIn, 'a ring reaches the room only after calllogic.judgeRing has passed it');
  const cancel = at(cmd, "v.value.action === 'cancel'", 'remoteCallCommand');
  const cancelRing = at(cmd, 'callRoom.cancelRing(v.value.session, from)', 'remoteCallCommand');
  assert.ok(cancel < cancelRing && cancelRing < judgeR, 'a cancel is answered by the room, and it is never judged as a ring');
  // a refusal is an answer, never a throw out of the command
  assert.match(cmd, /^\{\s*try \{[\s\S]*\} catch \{\s*return \{ ok: false, code: 'error' \};\s*\}\s*\}$/, 'remoteCallCommand can throw out of the command');
});

test('C1: a covering screen ends a live call with the reason "covered" — a fullscreen video does so from the fullscreen handler', () => {
  assert.match(fnBody(APP, 'function callCovered('), /if \(callActive\(\)\) callRoom\.hangup\('covered'\)/, 'a covering screen no longer ends the call with its own reason');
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
  const ringIn = at(cmd, 'await room.ring(', 'remoteCallCommand');
  assert.ok(close < exit && exit < hold && hold < ringIn, 'the ring is not a card before the session rings');
  assert.match(cmd, /if \(code !== null && !callActive\(\)\) remoteReleaseVideo\('call'\);/, 'a ring that did not come up leaves its hold on');
  const dial = fnBody(APP, 'async function callDial(');
  const dClose = at(dial, 'await remoteCloseSiteForCard();', 'callDial');
  const dHold = at(dial, "remoteHoldVideo('call');", 'callDial');
  const dDial = at(dial, 'await room.dial(', 'callDial');
  assert.ok(dClose < dHold && dHold < dDial, 'the dial does not raise its card before the call starts');
  assert.match(dial, /if \(raise && !\(r && r\.ok === true\) && !callActive\(\)\) remoteReleaseVideo\('call'\);/, 'a dial that does not start leaves its hold on');
  const make = fnBody(APP, 'function callRoomNow(');
  assert.match(make, /hideCall: \(\) => \{ panel\.hideCall\(\); remoteReleaseVideo\('call'\); abortCallAckWait\(\); \}/, 'the call ends without releasing the video it held, or without stopping its receipt wait (C10)');
});

test('C7: the ring judge reads the camera and microphone grants, and a call on the device is busy for a second ring', () => {
  const st = fnBody(APP, 'async function callStatus(');
  assert.match(st, /const p = await mediaPermissions\(\);/, 'the grants are not read for the ring judge');
  assert.match(st, /permitted: p\.camera === true && p\.microphone === true/, 'the judge is not told the grants');
  assert.match(st, /\[\.\.\.remoteHolds\]\.some\(\(h\) => h !== 'call'\)/, 'the call\'s own hold makes its own ring busy, or another card is ignored');
  assert.match(st, /\|\| isModalOpen\(\),/, 'a modal no longer makes a ring busy');
  assert.doesNotMatch(st, /callActive\(\)/, 'a call on the device makes a join busy: the room judges a ring (busyForRing), so a member can join and a card up still refuses');
});

test('the judge reads the device\'s OWN calls switch, its camera, its screen and its business', () => {
  const st = fnBody(APP, 'function callStatus(');
  assert.match(st, /\bon: callsOn,/, 'the ring judge no longer reads the calls switch');
  assert.match(st, /\bnative: callOnTv\(\),/, 'a TV box is no longer refused as `native`');
  assert.match(st, /\bhasCamera: callHasCamera\(\),/, 'the judge no longer asks for a camera');
  assert.match(st, /\bforeground: !document\.hidden && !inPipMode,/, 'the judge no longer asks whether the app is on the screen');
  assert.match(st, /\bbusy: peekCapture\.state\(\) === 'capturing'/, 'a running peek no longer makes a ring busy');
  assert.equal(count(APP, /^let callsOn = true;$/gm), 1, 'calls are not ON by default');
  assert.match(fnBody(APP, 'function initCalls('), /prefGet\(CALL_OFF_KEY\)\.then\(\(v\) => \{ callsOn = v !== '1'; void pushCallSwitch\(\); \}/, 'the calls switch is not read from prefs (only a stored OFF turns calls off), or the native side is not told it at boot (v1.3.2)');
  assert.match(APP, /const CALL_OFF_KEY = 'remote\.call\.off';/);
  const arm = fnBody(APP, 'async function setCallsOn(');
  assert.ok(at(arm, "callRoom.hangup('off')", 'setCallsOn') < at(arm, 'await storeCallsOn();', 'setCallsOn'),
    'switching calls off does not end the call first');
  assert.match(APP, /calls: \{ on: \(\) => callsOn, setOn: \(on\) => setCallsOn\(on\), grants: \(\) => callGrantsNow\(\), askGrants: \(\) => callAskGrants\(\) \},/,
    'the remote tab is not handed the calls switch, its grants and the grant request');
  assert.match(fnBody(APP, 'async function remoteAppStatus('), /out\.call = callStatusWord\(\);/, 'the status card no longer says what the call is doing');
  assert.match(fnBody(APP, 'function callStatusWord('), /return callsOn \? 'on' : 'off';/, 'the status word for an idle, switched-on device is not \'on\'');
});

test('ringIn and cancelRing are reached ONLY through the `call` command', () => {
  assert.equal(count(APP, /\broom\.ring\(/g), 1, 'the room\'s ring is called from somewhere else');
  assert.equal(count(APP, /\.cancelRing\(/g), 1, 'cancelRing is called from somewhere else');
  const cmd = fnBody(APP, 'function remoteCallCommand(');
  assert.equal(count(cmd, /\broom\.ring\(/g) + count(cmd, /\.cancelRing\(/g), 2, 'the room\'s ring / cancelRing live outside remoteCallCommand');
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
  // v1.3.2: the profile's own switch (callVideoOk, the last read) is a fifth fact: a profile that is OFF has no button
  assert.match(home, /callsOn === true && callVideoOk === true && !callOnTv\(\) && callHasCamera\(\)\s*&& callableDevices\(callDeviceList\(\), callSelfId\(\)\)\.length > 0/,
    'the home call button shows without all five facts');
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
  assert.match(back, /if \(callActive\(\) \|\| panelOpen\) \{\s*if \(callRoom\) callRoom\.hangup\('hangup'\)\.catch\(\(\) => \{\}\);\s*return true;\s*\}/,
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
  assert.match(fnBody(APP, 'function callBackground('), /if \(callActive\(\)\) callRoom\.hangup\('background'\)/, 'leaving the screen does not end the call');
});

test('app.js names no capture API — the lens is peek.js\'s, handed to the session through createCallMedia', () => {
  assert.doesNotMatch(APP_RAW, /getUserMedia|MediaRecorder|RTCPeerConnection|RTCSessionDescription|RTCIceCandidate|captureStream|enumerateDevices|mediaDevices|getDisplayMedia|ImageCapture/,
    'app.js names a capture API');
  assert.match(APP, /import \{[^}]*\bcreateCallMedia\b[^}]*\} from '\.\/peek\.js';/);
  // the call media gets exactly TWO seams: the document, and the family's STUN switch as a getter (callstun.js). The
  // literal must end right after the getter, so a third key (a capture function, say) cannot slip in beside them
  assert.match(APP, /createCallMedia\(\{ doc: document, iceServers: \(\) => callIceServers\(callStun\) \}\)/,
    'the call media gets more than its two seams: the document and the STUN switch (callstun.js), nothing else');
  const make = fnBody(APP, 'function callRoomNow(');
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
  assert.match(APP, /import \{[^}]*\bcallCapableRecords\b[^}]*\} from '\.\/calllogic\.js';/,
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
  assert.ok(asked < at(arm, 'await storeCallsOn();', 'setCallsOn'), 'the switch is stored before the grants were asked');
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

test('the receipt wait is the calllogic constant, the one the reach window is checked against (v1.3.2)', () => {
  assert.match(APP, /import \{[^}]*\bCALL_ACK_WAIT_MS\b[^}]*\} from '\.\/calllogic\.js';/,
    'app.js does not take the receipt wait from calllogic.js — the reach window would be checked against a copy');
  assert.doesNotMatch(APP, /const CALL_ACK_WAIT_MS\s*=/, 'app.js defines its own receipt wait again');
});

test('the call ring is the app\'s own ring while the app is on the screen, and the native ring stops the moment it takes over (v1.3.2)', () => {
  assert.match(APP, /showRing: \(info\) => \{ panel\.showRing\(info\); if \(playCallRing\(info && info\.ringMs\)\) void callRingStop\(\); \},/,
    'showRing does not sound the app\'s ring, or leaves the native ring up');
  assert.match(APP, /hideRing: \(\) => \{ panel\.hideRing\(\); stopCallRing\(\); void callRingStop\(\); \},/,
    'hideRing does not stop both rings');
  assert.match(APP, /stopNativeRing: \(\) => \{ void callRingStop\(\); \},/, 'stopNativeRing does not stop the native ring');
});

test('the call session can wake a tablet for a ring it answered not-foreground (v1.3.2)', () => {
  assert.match(APP, /wakeFor: \(deviceId\) => remoteWakeFor\(deviceId\),/, 'the session has no way to wake a tablet for its ring');
});

test('the ring sound, its native stop and its wake are imported from the modules that define them (v1.3.2)', () => {
  assert.match(APP, /import \{[^}]*\bplayCallRing\b[^}]*\bstopCallRing\b[^}]*\} from '\.\/ui\/sound\.js';/, 'the ring sound is not imported from ui/sound.js');
  assert.match(APP, /import \{[^}]*\bcallRingStop\b[^}]*\} from '\.\/platform\.js';/, 'callRingStop is not imported from platform.js');
  assert.match(APP, /import \{[^}]*\bremoteWakeFor\b[^}]*\} from '\.\/remotehost\.js';/, 'remoteWakeFor is not imported from remotehost.js');
});

test('the calls switch reaches the native side on every change, pushed AFTER the new value is set — and it is the device switch AND every profile\'s (v1.3.2)', () => {
  assert.match(APP, /import \{[^}]*\bsetCallRinging\b[^}]*\} from '\.\/platform\.js';/, 'setCallRinging is not imported from platform.js');
  assert.equal(count(APP, /setCallRinging\(/g), 1, 'the native switch is written from one place only (pushCallSwitch)');
  const push = fnBody(APP, 'async function pushCallSwitch(');
  assert.match(push, /callRingPending = onNativePlatform && !\(await setCallRinging\(callsOn === true && allowed\)\);/, 'the native switch is not the device switch AND the profiles\' switches, or a refused push is not kept pending');
  assert.match(push, /allowed = await allProfilesAllowed\(\)/, 'the closed app\'s switch is not the picker\'s rule (every profile)');
  const arm = fnBody(APP, 'async function setCallsOn(');
  assert.ok(at(arm, 'void pushCallSwitch();', 'setCallsOn') > at(arm, 'callsOn = want;', 'setCallsOn'),
    'the native switch is pushed before the new value is set, so it would carry the old one');
  assert.match(APP, /callsOn = v !== '1'; void pushCallSwitch\(\);/, 'the boot read does not push the switch');
  assert.match(fnBody(APP, 'async function refreshCallVideo('), /void pushCallSwitch\(\);/, 'a refresh does not move the closed app\'s switch');
});

test('the calls switch is stored in ORDER, a failed write is kept pending and sent again by the ticker, and a failed boot read is not taken for ON (v1.3.2, review B3, B4, B10)', () => {
  assert.match(APP, /callsOn = v !== '1'; void pushCallSwitch\(\);/, 'the boot read does not push the switch');
  assert.match(APP, /\(\) => \{ callsOn = false; void pushCallSwitch\(\); \}/,
    'a boot read that FAILED is not taken for the default ON: the parent\'s OFF, stored or not, must hold (review B3)');
  assert.equal(count(APP, /prefSet\(CALL_OFF_KEY/g), 1, 'the calls switch is written from more than one place: two writers can land out of order');
  const store = fnBody(APP, 'function storeCallsOn(');
  assert.match(store, /prefSet\(CALL_OFF_KEY, want \? '0' : '1'\)/, 'the stored value is not the value the switch had when the write began');
  assert.match(store, /callsStoreChain = callsStoreChain\.then\(/, 'two writes can run at once: an older "off" could land after a newer "on"');
  assert.match(store, /callsStorePending = callsOn !== want;/, 'a change made during the write is not kept pending for the ticker');
  assert.match(store, /callsStorePending = true;/, 'a write that failed is not kept pending for the ticker');
  const arm = fnBody(APP, 'async function setCallsOn(');
  assert.ok(at(arm, 'await storeCallsOn();', 'setCallsOn') > at(arm, 'callsOn = want;', 'setCallsOn'), 'the value is stored only after it is set');
  assert.match(fnBody(APP, 'async function pushCallSwitch('), /callRingChain = callRingChain\.then\(/,
    'two pushes of the native switch can run at once: an older "on" could land after a newer "off"');
  const tick = fnBody(APP, 'function startLockTicker(');
  assert.match(tick, /if \(callsStorePending\) void storeCallsOn\(\);/, 'the ticker does not send a calls switch that failed to store');
  assert.match(tick, /if \(callRingPending\) void pushCallSwitch\(\);/, 'the ticker does not send a native switch the ring refused');
});

test('a call refused on this tablet ends its native ring unless refusalEndsNativeRing excludes it, and the stop comes before the verb runs (v1.3.2)', () => {
  const run = fnBody(APP, 'async function runRemoteCommand(');
  assert.match(run, /if \(refuse\) \{ if \(type === 'call' && refusalEndsNativeRing\(refuse\)\) void callRingStop\(\); return \{ ok: false, code: refuse \}; \}/,
    'a refused call must stop its native ring (a wake may have started it before this app read the call), except the refusals refusalEndsNativeRing keeps');
  assert.ok(at(run, 'void callRingStop();', 'runRemoteCommand') < at(run, 'switch (type)', 'runRemoteCommand'),
    'the stop must come BEFORE the verb switch: the switch dispatches the verbs, and a refused call must not reach one');
});

test('the call lock windows come from the three lock sources, and reach the ring only when they changed (v1.3.2)', () => {
  const win = fnBody(APP, 'async function callLockSourcesNow(');
  assert.match(win, /remoteLockWindow\(remoteLockRec, now\)/, 'the remote lock is not one of the windows a call is judged against');
  assert.match(win, /scheduled\.push\(scheduledLockWindow\(\{ now, \.\.\.\(await readScheduledLock\(id\)\) \}\)\)/,
    'the rest break is not one of the windows, or it is read by a second reader');
  assert.match(win, /contain\.push\(containLockWindow\(\{ now, \.\.\.\(await readContainmentRaw\(id\)\) \}\)\)/, 'a folder or site lock is not one of the windows');
  // v1.3.2 (review B1): with no profile open (the closed app), every profile's rest break and folder or site lock stands
  assert.match(win, /const ids = pid \? \[pid\] : await allProfileIdsForLock\(\);/,
    'with no profile open, only the active profile\'s windows are read: a closed app would not hold a sibling profile\'s rest break');
  assert.match(fnBody(APP, 'async function allProfileIdsForLock('), /getProfilesStrict\(\)/, 'the profiles a closed app reads are not the stored profile list');
  const winNow = fnBody(APP, 'async function callLockWindowsNow(');
  assert.match(winNow, /callLockWindows\(\{ remote: s\.remote, scheduled: s\.scheduled, contain: s\.contain \}, s\.now\)/, 'the windows are not assembled by the pure rule that drops what is over');
  const push = fnBody(APP, 'function pushCallLock(');
  assert.match(push, /if \(json === callLockSent\) return;/, 'the windows are sent on every tick, not only when they changed');
  assert.match(push, /if \(await setCallLock\(windows\)\) callLockSent = json;/,
    'a window the ring did not confirm is kept as sent: it would never be sent again');
  assert.match(APP, /callLockChain = callLockChain\.then\(/, 'two pushes can run at once: the older windows could land last');
  assert.match(push, /const s = await callLockSourcesNow\(\);\s*callRestEdge\(restingNow\(\{ remote: s\.remote, scheduled: s\.scheduled \}, s\.now\)\);/, 'the rest edge is not read from the same sources as the windows, or it is not pushed with them, or it counts a break still counting down as a rest');
});

test('the ring is kept current: the lock ticker, a profile switch, the boot and every return to the screen push the windows (v1.3.2)', () => {
  assert.match(fnBody(APP, 'function startLockTicker('), /pushCallLock\(\)/,
    'the ticker does not push the windows: a rest break or a folder lock would reach the ring late or never');
  assert.match(fnBody(APP, 'async function activateProfile('), /pushCallLock\(\)/, 'a profile switch does not push its own windows');
  assert.match(fnBody(APP, 'function initCalls('), /pushCallLock\(\)/, 'the boot does not push the windows the ring keeps');
  assert.match(fnBody(APP, 'onAppResume(async () => {'), /pushCallLock\(\)/, 'a return to the screen does not push the windows');
});

test('a call is judged against the windows the ring holds, so a refused call stays refused whatever the lock (v1.3.2)', () => {
  const run = fnBody(APP, 'async function runRemoteCommand(');
  assert.match(run, /const callLocked = \(type === 'call' \|\| type === 'look'\) && callLockedAt\(await callLockWindowsNow\(\), Date\.now\(\)\);/,
    'a call is not judged against the lock windows the ring holds: a child-to-child call would ring a locked tablet with the app open');
  assert.match(run, /commandGate\(type, \{ \.\.\.\(await remoteGateState\(\)\), callerParent, callLocked \}\)/,
    'the gate does not take the call lock');
});

test('the call lock is built from the modules that own the lock rules, and imported by name (v1.3.2)', () => {
  const imports = [
    [/import \{[^}]*\bcallLockedAt\b[^}]*\} from '\.\/remotelogic\.js'/, 'callLockedAt'],
    [/import \{[^}]*\bcallLockWindows\b[^}]*\} from '\.\/remotelogic\.js'/, 'callLockWindows'],
    [/import \{[^}]*\bremoteLockWindow\b[^}]*\} from '\.\/remotelogic\.js'/, 'remoteLockWindow'],
    [/import \{[^}]*\bscheduledLockWindow\b[^}]*\} from '\.\/plan\.js'/, 'scheduledLockWindow'],
    [/import \{[^}]*\bcontainLockWindow\b[^}]*\} from '\.\/plan\.js'/, 'containLockWindow'],
    [/import \{[^}]*\bsetCallLock\b[^}]*\} from '\.\/platform\.js'/, 'setCallLock']
  ];
  for (const [re, name] of imports) assert.match(APP_RAW, re, `${name} is not imported from the module that owns it`);
});

// v1.3.2: the profile's own video-calls switch (docs/REMOTE_CONTROL.md §14.4). app.js is DOM, so these are source guards
// for the reads and the doors; the pure rules are pinned by behaviour in calllogic.test.mjs.
test('the profile\'s own switch is read STRICTLY and fails closed: only a stored true lets calls through; an unreadable store or list answers OFF (v1.3.2)', () => {
  assert.match(APP, /import \{[^}]*\bgetSettingStrict\b[^}]*\} from '\.\/settings\.js';/, 'getSettingStrict is not imported from settings.js');
  const one = fnBody(APP, 'async function profileVideoState(');
  assert.match(one, /getSettingStrict\(pid, VIDEO_CALLS_KEY, true\)\)\s*===\s*true/, 'the switch is not read strictly, with an ON default');
  assert.match(one, /catch \{ return false; \}/, 'an unreadable store does not answer OFF');
  const allowed = fnBody(APP, 'async function videoAllowedFor(');
  assert.match(allowed, /if \(!ids\) return false;/, 'an unreadable profile list does not answer OFF');
  assert.match(allowed, /id === null \? false : await profileVideoState\(id\)/, 'junk does not count as OFF');
  const active = fnBody(APP, 'async function callProfilesAllowed(');
  assert.match(active, /videoAllowedFor\(videoDecidingIds\(activeProfileId, activeProfileId \? null : await getProfilesStrict\(\)\)\)/,
    'the open profile does not decide alone, or the picker does not read every profile');
  assert.match(active, /catch \{ return false; \}/, 'a failed read does not answer OFF');
  assert.match(fnBody(APP, 'async function allProfilesAllowed('), /videoDecidingIds\(null, await getProfilesStrict\(\)\)/,
    'the closed app\'s rule does not read every profile');
});

test('the flag reaches every door a call can come in or go out by: the judge, the dial, the home button, a profile\'s open, a deleted profile (v1.3.2)', () => {
  assert.match(APP, /videoOn: await callProfilesAllowed\(\),/, 'the judge is not told the profile\'s switch');
  const dial = fnBody(APP, 'async function callDial(');
  assert.ok(at(dial, 'if (!(await callProfilesAllowed()))', 'callDial') < at(dial, 'remoteCloseSiteForCard()', 'callDial'),
    'a dial from an OFF profile is not refused before anything is raised');
  assert.match(dial, /endReasonText\('profile-off'\)/, 'the refused dial does not say why');
  const tap = fnBody(APP, 'async function onHomeCallTap(');
  assert.ok(at(tap, 'if (!(await callProfilesAllowed()))', 'onHomeCallTap') < at(tap, 'await callReadDevices()', 'onHomeCallTap'),
    'the picker of callable devices opens for an OFF profile');
  assert.match(fnBody(APP, 'function callHomeEntered('), /void refreshCallVideo\(\)/, 'the switch is not read again on every home entry');
  assert.match(APP, /activeProfileId = id;\s*void refreshCallVideo\(\);/, 'a profile activation does not read its switch');
  assert.match(APP, /await deleteProfile\(p\.id\);\s*void refreshCallVideo\(\);/, 'a deleted profile still decides the calls and the closed app\'s ring');
  assert.match(fnBody(APP, 'async function refreshCallVideo('), /callRoom\.hangup\('profile-off'\)/, 'a live call is not ended when its switch goes OFF');
  assert.match(fnBody(APP, 'function refreshCallHome('), /callVideoOk === true/, 'the home button does not wait for the profile\'s switch');
});

test('B5/B6 and the strict profile list: the parent screen repaints its switch on every settings write, a write that does not land is reverted and said, and the switch reads the profile list strictly (v1.3.2 review)', () => {
  assert.match(APP, /import \{[^}]*\bgetProfilesStrict\b[^}]*\} from '\.\/store\.js';/, 'the strict profile list is not imported from store.js');
  assert.match(APP, /async function paintVideoCallsToggleNow\(\) \{/, 'the parent screen has no repaint of its switch');
  assert.match(APP, /onSettingsWritten\(\(\) => \{ refreshCallStun\(\); void refreshCallVideo\(\); void paintVideoCallsToggleNow\(\); void paintVideoEffectsToggleNow\(\); refreshSettingsDevices\(\); \}\);/,
    'a settings write (a pull among them) does not repaint the switches while the parent screen is open (v1.4.0: the add-ons switch and the device block too)');
  assert.match(APP, /catch \{ e\.target\.checked = !want; toast\('השינוי לא נשמר, נסו שוב', 'err'\); return; \}/,
    'a write that did not land leaves the box on what is stored, and says so');
});

test('the roster dial is gated by BOTH switches, through the one gate the room is given (v1.3.2, B7): a gate that always answers yes would let a joiner dial a device whose calls are off', () => {
  assert.equal(count(APP, /mayDial: \(\) => callsOn === true && callVideoOk === true,/g), 1, 'the gate of the roster dial is not the device\'s calls switch AND the open profile\'s video switch');
});

test('the parent screen\'s switch is per profile: OFF until read, read STRICTLY, named in the owner line, and a change is written synced and applied at once (v1.3.2)', () => {
  assert.match(APP, /try \{ \$\('video-calls-toggle'\)\.checked = \(await getSettingStrict\(activeProfileId, VIDEO_CALLS_KEY, true\)\) === true; \} catch \{ \$\('video-calls-toggle'\)\.checked = false; \}/,
    'the switch is not read strictly into the screen, or an unreadable store does not answer OFF');
  assert.match(APP, /\$\('video-calls-toggle'\)\.addEventListener\('change', async \(e\) => \{\s*const want = e\.target\.checked;[\s\S]*?try \{ await putSetting\(activeProfileId, VIDEO_CALLS_KEY, want\); \}\s*catch \{ e\.target\.checked = !want; toast\('השינוי לא נשמר, נסו שוב', 'err'\); return; \}\s*maybeSchedulePush\(\);\s*await refreshCallVideo\(\);\s*\}\);/,
    'the change is not written, synced and applied at once');
  assert.match(APP, /'video-calls-owner'/, 'the owner line is not in the list of owner labels');
  assert.match(HTML_CODE, /<input id="video-calls-toggle" type="checkbox" \/>/, 'the markup default is not UNCHECKED — the screen would show ON before the read');
  assert.match(HTML_CODE, /<b id="video-calls-owner" class="setting-owner"><\/b>/, 'the owner line is missing from the row');
  assert.match(HTML_CODE, /<span>לאפשר שיחות וידאו<b/, 'the row is not labelled as the approved sentence');
  assert.match(HTML_CODE, /<small class="setting-hint">גם המתג "שיחות וידאו במכשיר הזה" צריך להיות פעיל — הוא מופיע למטה, ב"מכשירים ושיחות"\.<\/small>/,
    'the hint does not name the device switch by its label on the screen');
});
