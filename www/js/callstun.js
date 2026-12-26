// callstun.js — the family's experiment switch for video calls OUTSIDE the home network (v1.3.0,
// docs/REMOTE_CONTROL.md §14.4). Pure: it imports nothing and touches no store.
//
// The switch is a SYNCED ACCOUNT setting, so every device of one Google account reads the same value.
// The two sides of a call must offer the same kind of address: a peer that can only reach the home
// network can never be reached from outside. That is why this is a family switch, not a device one.
//
// What ON does: each side asks ONE public STUN server (a free service: no account, no card) for its
// own public address, and then the two sides try a direct connection. The STUN server sees the
// device's public address and the time of the request, and nothing else. Picture and sound still
// travel directly between the two devices, encrypted by WebRTC (DTLS-SRTP); no server carries them.
//
// What it never does: a TURN server would carry the media itself, so no TURN server is named here or
// anywhere under www/js (test/call-stun.test.mjs pins it). A network that blocks a direct path simply
// fails the call.
//
// The value is a STRING, like the remote control's other synced settings (the settings merge breaks
// a timestamp tie on String(value)): exactly 'on' turns the switch on; anything else is off.

/** The synced ACCOUNT setting's key. */
export const CALL_STUN_KEY = 'callStun';

/** The one STUN server the experiment may use: Cloudflare's public endpoint, UDP port 3478. */
export const CALL_STUN_URL = 'stun:stun.cloudflare.com:3478';

/** The switch's stored value → on or off. Only the exact string 'on' is on; absent, junk and every other value are off. */
export function readCallStun(value) {
  return value === 'on';
}

/**
 * The ICE servers of a call's peer connection: exactly the one STUN server while the switch is on, and
 * none (host candidates only: the home network) while it is off. Never more than one entry, never TURN.
 * A fresh array on every call, so a caller that edits its list cannot change the next call's servers.
 */
export function callIceServers(stunOn) {
  return stunOn === true ? [{ urls: CALL_STUN_URL }] : [];
}
