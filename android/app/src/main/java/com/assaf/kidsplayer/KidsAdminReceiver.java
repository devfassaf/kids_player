package com.assaf.kidsplayer;

import android.app.admin.DeviceAdminReceiver;

/**
 * v1.3.0 — device-admin receiver for ONE policy: force-lock (res/xml/device_admin.xml).
 *
 * It exists so a parent can turn the tablet's screen off from afar (KidsNativePlugin
 * .screenOff → DevicePolicyManager.lockNow). A person activates it by hand on the device,
 * through the system's own screen, and can switch it off at any moment in the settings.
 * No wipe, no password policy, no camera policy: the XML names force-lock and nothing else.
 * Nothing is overridden — the defaults do nothing, which is the whole point.
 */
public class KidsAdminReceiver extends DeviceAdminReceiver {
}
