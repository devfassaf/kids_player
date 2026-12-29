// devicesettingslogic.js — the pure rules of the parent settings' device block (v1.4.0, "מכשירים ושיחות").
//
// LAYER: pure. It imports only remotelogic.js (also pure), so node can test every rule here; the DOM lives in
// ui/settingsdevices.js, which decides nothing on its own. Every sentence the block shows is built here.

import { addonsSupported, fxSwitchView, sendErrorText } from './remotelogic.js';

/** The selector's value for THIS device (the first choice). Any other value is a tablet's device id. */
export const SELF_CHOICE = 'self';

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * The OTHER tablets the block can show, sorted by name: the family's devices whose role is a tablet (`controlled`), without this
 * device. Each keeps whether its app honours the profile add-ons switch (remotelogic.addonsSupported). A device that is not a
 * tablet is not offered (a parent's phone has no call or location switch to show). TOTAL: an unreadable list is no tablets.
 */
export function tabletChoices(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const d of list) {
    if (!isObj(d) || typeof d.id !== 'string' || d.id === '' || d.self === true) continue;
    if (!isObj(d.rec) || d.rec.role !== 'controlled') continue;
    const app = typeof d.rec.app === 'string' ? d.rec.app : '';
    const name = typeof d.rec.name === 'string' && d.rec.name !== '' ? d.rec.name : 'מכשיר';
    out.push({ id: d.id, name, app, addons: addonsSupported(app) });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The state of ANOTHER tablet's effects switch, as its last report and its pending request say it (remotelogic.fxSwitchView). */
export function tabletFxView(device, pending) {
  const d = isObj(device) ? device : {};
  return fxSwitchView({
    app: isObj(d.rec) ? d.rec.app : '',
    online: d.online === true,
    stat: d.stat,
    pending: pending === true
  });
}

/** The version note: the tablets whose app does not honour the profile add-ons switch yet. null when every tablet does. */
export function addonsVersionNote(choices) {
  const behind = (Array.isArray(choices) ? choices : []).filter((c) => isObj(c) && c.addons !== true);
  if (behind.length === 0) return null;
  const named = (c) => (typeof c.name === 'string' && c.name !== '' ? c.name : 'מכשיר');
  // a tablet that reports no version (`app` is '') is not known to be OLDER: it is said so, and never called an old build
  const reported = (c) => typeof c.app === 'string' && c.app !== '';
  const old = behind.filter(reported);
  const unknown = behind.filter((c) => !reported(c));
  const parts = [];
  if (old.length) parts.push(`אלה מכשירים בגרסה ישנה מ-1.4.0, והם לא מכבדים את "תוספות לשיחות וידאו" עד עדכון: ${old.map(named).join(', ')}.`);
  if (unknown.length) parts.push(`לא ידוע איזו גרסה רצה במכשירים האלה, ולכן לא ידוע אם הם מכבדים את "תוספות לשיחות וידאו": ${unknown.map(named).join(', ')}.`);
  return { text: parts.join(' '), kind: 'warn' };
}

/** A calls switch's answer after a press: a refused grant is said, a write that did not land is said, and nothing else is. */
export function callsResultLine(want, now) {
  if (want === true && now === false) return { text: 'לא הופעל: חסרה הרשאה למצלמה או למיקרופון במכשיר', kind: 'err' };
  return now === want ? null : { text: 'השינוי לא נשמר — נסו שוב', kind: 'err' };
}

/** A location switch's answer after a press (`r` = { armed }): a refused grant is said, and the switch shows what the device holds. */
export function locResultLine(want, r) {
  if (want === true && isObj(r) && r.armed !== true) {
    return { text: 'לא הופעל: חסרה הרשאת מיקום במכשיר. ההרשאה נשאלת רק כשמדליקים את המתג כאן', kind: 'err' };
  }
  return isObj(r) && r.armed === want ? null : { text: 'השינוי לא נשמר — נסו שוב', kind: 'err' };
}

/** This device's effects switch after a press (`r` = { ok } from applyRemoteFxWant): a write that did not land is said. */
export function selfFxResultLine(r) {
  return isObj(r) && r.ok === true ? null : { text: 'לא נשמר — נסו שוב', kind: 'err' };
}

/** The line under this device's effects switch while its boot read has not answered: OFF by the device's own default, and said. */
export function selfFxUnreadLine(unread) {
  return unread === true ? { text: 'לא הצלחנו לקרוא את המתג במכשיר הזה, לכן הוא כבוי כרגע. הבחירה שתעשו כאן תישמר.', kind: 'warn' } : null;
}

/** Another tablet's effects request, when it did not leave: the same words as the device card (remotelogic.sendErrorText). */
export function tabletFxSendLine(r) {
  return isObj(r) && r.ok === true ? null : { text: 'לא נשלח — ' + sendErrorText(isObj(r) ? r.error : 'idle'), kind: 'err' };
}

/** The line under the calls and location switches of ANOTHER tablet: they change only on that device. */
export function tabletOnlyLine(name) {
  const n = typeof name === 'string' && name !== '' ? name : 'המכשיר';
  return { text: `שיחות וידאו ואיתור מיקום של ${n} משתנים רק במכשיר עצמו.`, kind: '' };
}

/** The family's STUN switch after a save (`r` = { ok }): the same words as the remote tab's switch. */
export function familyStunLine(r, want) {
  if (isObj(r) && r.ok === true) {
    return { text: want === true ? 'נשמר: שיחות מחוץ לבית דולקות במשפחה' : 'נשמר: שיחות מחוץ לבית כבויות במשפחה', kind: 'ok' };
  }
  return { text: 'לא נשמר. נסו שוב', kind: 'err' };
}
