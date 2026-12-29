// call-stun.test.mjs — the family's experiment switch for video calls OUTSIDE the home network (v1.3.0,
// docs/REMOTE_CONTROL.md §14.4): the pure rules of callstun.js, the one peer link that takes them (peek.js
// createCallMedia, through its iceServers dependency), and the wiring in app.js and the remote tab. Node only:
// the peer connection is a recorder, and nothing here touches a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CALL_STUN_KEY, CALL_STUN_URL, readCallStun, callIceServers } from '../www/js/callstun.js';
import { createCallMedia } from '../www/js/peek.js';

const source = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

/* a peer connection that records its configuration, and nothing else */
function recordingPeer(log) {
  return class RecordingPeer {
    constructor(cfg) { this.cfg = cfg; log.push(this); }
    createDataChannel() { return { send() {}, close() {}, onmessage: null, onclose: null }; }
    addTrack() {}
  };
}

test('the switch is one synced string: exactly "on" is on, and every other stored value is off', () => {
  assert.equal(CALL_STUN_KEY, 'callStun');
  assert.equal(readCallStun('on'), true);
  for (const v of ['off', '', 'ON', 'true', 'yes', undefined, null, 1, true]) {
    assert.equal(readCallStun(v), false, `not on: ${String(v)}`);
  }
});

test('the one server the experiment may use is Cloudflare\'s public STUN endpoint, and no other', () => {
  assert.equal(CALL_STUN_URL, 'stun:stun.cloudflare.com:3478');
  assert.deepEqual(callIceServers(true), [{ urls: CALL_STUN_URL }]);
});

test('switch OFF means no server at all: the call stays on the home network, and only a real true turns the servers on', () => {
  assert.deepEqual(callIceServers(false), []);
  assert.deepEqual(callIceServers(undefined), []);
  assert.deepEqual(callIceServers('on'), [], 'the caller reads the stored string first; the flag is a boolean');
});

test('every call gets its own list: an edit to one list cannot change the servers of the next call', () => {
  const first = callIceServers(true);
  first.push({ urls: 'turn:turn.cloudflare.com:3478' });
  assert.deepEqual(callIceServers(true), [{ urls: CALL_STUN_URL }]);
});

test('no TURN server is named where the experiment can reach: a TURN server would carry the media through a third party', () => {
  for (const p of ['www/js/callstun.js', 'www/js/peek.js', 'www/js/app.js', 'www/js/ui/remotepanel.js',
    'www/js/remotehost.js', 'www/js/calllogic.js', 'www/js/callsession.js', 'www/js/ui/callpanel.js']) {
    assert.doesNotMatch(source(p), /\bturns?:|turn\.cloudflare/i, p);
  }
});

test('a call\'s peer link takes the switch\'s servers when it is made: none while OFF, the one STUN server once ON', () => {
  const log = [];
  let on = false;
  const media = createCallMedia({ PeerConnection: recordingPeer(log), iceServers: () => callIceServers(on) });
  media.createPeer();
  assert.deepEqual(log[0].cfg, { iceServers: [] });
  on = true;
  media.createPeer();
  assert.deepEqual(log[1].cfg, { iceServers: [{ urls: CALL_STUN_URL }] });
});

test('without the dependency a call is host-only, exactly as it was before the switch existed', () => {
  const log = [];
  createCallMedia({ PeerConnection: recordingPeer(log) }).createPeer();
  assert.deepEqual(log[0].cfg, { iceServers: [] });
});

test('the peer link refuses a TURN server even when one is handed in, and a getter that throws or answers junk is host-only', () => {
  const log = [];
  createCallMedia({ PeerConnection: recordingPeer(log), iceServers: () => [{ urls: 'turn:turn.cloudflare.com:3478' }, { urls: CALL_STUN_URL }] }).createPeer();
  assert.deepEqual(log[0].cfg, { iceServers: [{ urls: CALL_STUN_URL }] });
  createCallMedia({ PeerConnection: recordingPeer(log), iceServers: () => { throw new Error('unreadable'); } }).createPeer();
  assert.deepEqual(log[1].cfg, { iceServers: [] });
  createCallMedia({ PeerConnection: recordingPeer(log), iceServers: () => 'junk' }).createPeer();
  assert.deepEqual(log[2].cfg, { iceServers: [] });
});

test('the live view stays on the home network: its two peer links carry no server, whatever the call switch says', () => {
  assert.equal(count(source('www/js/peek.js'), 'new env.PeerConnection({ iceServers: [] })'), 2);
});

test('app.js hands the switch over as a getter read at each peer link, loads it at boot and follows every settings write and pull', () => {
  const app = source('www/js/app.js');
  assert.equal(count(app, "from './callstun.js'"), 1);
  assert.equal(count(app, 'iceServers: () => callIceServers(callStun)'), 1);
  assert.equal(count(app, 'refreshCallStun();'), 2, 'the boot read and the settings listener');
  // v1.3.2: the same listener also re-reads the profile's call switch (refreshCallVideo), so a pull can end a call at once,
  // and repaints the parent screen's switch (paintVideoCallsToggleNow, v1.3.2 review B5)
  assert.equal(count(app, 'onSettingsWritten(() => { refreshCallStun(); void refreshCallVideo(); void paintVideoCallsToggleNow(); void paintVideoEffectsToggleNow(); refreshSettingsDevices(); });'), 1);
  assert.equal(count(app, 'putSetting(ACCOUNT, CALL_STUN_KEY,'), 1);
  assert.equal(count(app, 'stun: { on: () => callStun, setOn: (on) => setCallStun(on), refresh: () => refreshCallStun() }'), 1);
  assert.equal(count(app, "putSetting(ACCOUNT, CALL_STUN_KEY, want ? 'on' : 'off');"), 1, 'the switch is written as exactly on or off');
  assert.equal(count(app, "readCallStun(await getSetting(ACCOUNT, CALL_STUN_KEY, 'off'))"), 1, 'the switch is read with OFF as its default');
  assert.equal(count(app, 'catch { callStun = false; }'), 1, 'a read that fails is OFF: the home network only');
});

test('the remote tab shows the switch beside the wake box, repaints it with the rest, and reads the family\'s value on each visit', () => {
  const panel = source('www/js/ui/remotepanel.js');
  assert.equal(count(panel, 'locHistoryBox(), wakeBox(), stunBox(), els.self, els.adv);'), 1);
  assert.equal(count(panel, 'paintWake().catch(() => {});\n  paintStun();'), 1);
  assert.equal(count(panel, 'loadWakeForm().catch(() => {});\n    refreshStun();'), 1);
  assert.equal(count(panel, 'if (els && els.stunMsg) setMsg(els.stunMsg, null);'), 1);
  assert.equal(count(panel, 'deps.stun.setOn(want)'), 1);
  assert.equal(count(panel, 'document.activeElement !== els.stunInput'), 1);
});
