// selfcheck.js — the REAL probes of the device's self-check (v1.3.2; docs/REMOTE_CONTROL.md §10, the parent's tab).
//
// Every probe here only asks the device, Drive, YouTube or the relay, and hands back what they answered, except
// the two sound checks (a test ring, a wake of this device), which run only from their own buttons. The judging,
// the order and the report are in selfchecklogic.js (pure). A probe never SHOWS or STORES a token, a key or an
// address: the wake token and the YouTube key are handed to their judges in memory, the judges read only whether
// one exists, and the report prints fixed phrases. The battery is the device's own reading (a level, or unread).
//
// Imported by app.js only (it hands these probes to the remote tab); nothing imports this module back.

import { notificationsRead, mediaPermissions, adminStatus, locationPermission, fcmTokenRead, deviceStatus } from './platform.js';
import { accountPermissionId } from './drive.js';
import { getApiKey, checkApiKey } from './yt.js';
import { currentVersion } from './update.js';
import { sendWake } from './wakeclient.js';
import { playCallRing, callRingSounding } from './ui/sound.js';
import { SELF_RING_MS, batteryReading, ranOf, ranValue, NOT_RUN } from './selfchecklogic.js';

/**
 * The probes the self-check runs, by check name.
 *   post           the relay's POST through the native HTTP bridge (app.js's wakePost): the wake goes the same way as the phone's
 *   wakeSettings() → { url, secret } — both null when the relay is not set up (remotehost's wake settings)
 *   now()          the wake's clock in ms: remotehost's remoteWakeNow, the same clock a real wake is stamped with
 */
export function selfCheckProbes({ post, wakeSettings, now }) {
  // Date.now when no clock is handed in; the phone's own wake uses the server-corrected one when it has measured it
  const wakeClock = typeof now === 'function' ? now : () => Date.now();
  return {
    version: async () => {
      try { return await currentVersion(); } catch { return ''; }
    },
    // the platform reads answer with their own ok (platform.js): an answer this build cannot give is "not checked" (NOT_RUN),
    // and a failed call throws (ranOf), which the press shows as a fail
    notif: async () => ranValue(await notificationsRead(), (n) => n.granted),
    media: async () => ranOf(await mediaPermissions()),
    admin: async () => ranValue(await adminStatus(), (a) => a.active),
    location: async () => ranValue(await locationPermission(), (l) => l.granted),
    fcm: async () => ranValue(await fcmTokenRead(), (t) => t.token),
    // the native reading (battery, charging) in the judge's own shape: an unread level is "unread", never 0% (E1)
    battery: async () => batteryReading(await deviceStatus()),
    // a read that never asks: no sign-in prompt (accountPermissionId uses the silent token)
    drive: async () => {
      try {
        await accountPermissionId();
        return { ok: true };
      } catch (e) {
        return { error: e && e.message === 'no-token' ? 'no-token' : 'error' };
      }
    },
    youtube: async () => {
      const key = await getApiKey();
      return { key: !!key, result: key ? await checkApiKey(key) : null };
    },
    relay: async () => {
      const s = await wakeSettings();
      return { configured: !!(s && s.url && s.secret) };
    },
    // a sound: the in-app call tune, on the media stream at the tablet's own level, for SELF_RING_MS. A call's ring that is
    // sounding NOW is never silenced by a test (playCallRing stops the one before it): the check answers 'busy' instead (A5)
    ring: () => (callRingSounding() ? 'busy' : playCallRing(SELF_RING_MS)),
    // a sound and a wake: a plain wake of THIS device through the relay (no call, no command, no name)
    wake: async () => {
      const read = ranOf(await fcmTokenRead());
      if (read === NOT_RUN) return NOT_RUN;
      if (!read.token) return { code: 'no-token' };
      const s = await wakeSettings();
      // no relay on this device: nothing was sent, so the row says "not checked", never a failed wake ('unset' is the
      // probe's own word; 'unavailable' stays the answer of a relay that was asked)
      if (!s || !s.url || !s.secret) return { code: 'unset' };
      return sendWake({
        url: s.url,
        secret: s.secret,
        token: read.token,
        now: wakeClock,
        randomBytes: () => crypto.getRandomValues(new Uint8Array(16)),
        post
      });
    }
  };
}
