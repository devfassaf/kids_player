// ui/settingsdevices.js — the parent settings' device block (v1.4.0): "מכשירים ושיחות".
//
// LAYER: ui. It imports remotelogic (pure: wantText, wantPending), devicesettingslogic (every rule and sentence of this block)
// and the DOM helpers of dom.js (the same set the parent's remote tab uses). What it changes arrives through `deps`: THIS device's calls, effects and location
// switches (app.js owns them and their behind-the-code writes), the family's STUN switch, and the remote engine (`engine()`),
// which carries another tablet's effects switch as the SAME standing request the device card on the remote tab sends (WANTS.fx,
// the catalog's one verb for it). It adds no verb, and it names no capture API: a camera or a microphone is never named here.
//
// HOW IT PAINTS: built once, and only text and checked states are patched afterwards, so a repaint never closes a focused switch
// or drops a line being read. A switch is never written by a repaint; only a press writes. Nothing here uses innerHTML.

import { wantText, wantPending } from '../remotelogic.js';
import { h, setMsg, msgLine, showIf } from './dom.js';
import {
  SELF_CHOICE, tabletChoices, tabletFxView, addonsVersionNote, callsResultLine, locResultLine, selfFxResultLine,
  selfFxUnreadLine, tabletFxSendLine, tabletOnlyLine, familyStunLine
} from '../devicesettingslogic.js';

const PAINT_COALESCE_MS = 60;
const SELF_LABEL = 'המכשיר הזה';

const INTRO = 'כאן רואים את המתגים של כל מכשיר במשפחה. בחרו מכשיר ברשימה. במכשיר הזה אפשר לשנות הכול מכאן. '
  + 'במכשיר אחר אפשר לשנות מכאן רק את האפקטים בשיחות; השיחות והמיקום שלו משתנים רק במכשיר עצמו.';
const CALLS_HINT = 'פועלות כברירת מחדל. כיבוי המתג מונע שיחות נכנסות ויוצאות מהמכשיר הזה, וסוגר שיחה שפתוחה. '
  + 'אותו מתג מופיע גם בלשונית "שליטה מרחוק".';
const FX_HINT = 'רקעים, פילטרים, מדבקה בפינה, דמות ותגובות צפות בשיחה. כבוי = שיחה רגילה בלי תוספות, גם כשהפרופיל מאפשר. '
  + 'נשמר במכשיר עד שמשנים. התוספות פועלות רק כשגם "תוספות לשיחות וידאו" של הפרופיל פעיל.';
const LOC_HINT = 'מאפשר להורה לבקש את מיקום המכשיר מלשונית "שליטה מרחוק". כבוי כברירת מחדל. '
  + 'הרשאת המיקום נשאלת רק כשמדליקים את המתג כאן.';
const TAB_FX_HINT = 'אותו מתג כמו בכרטיס המכשיר בלשונית "שליטה מרחוק". המכשיר הנבחר מקבל את הבקשה ומאשר אותה; '
  + 'המתג נעול עד שהמכשיר מדווח על מצבו.';
const STUN_HINT = 'שרת STUN ציבורי אחד עוזר למכשירים למצוא זה את זה מחוץ לרשת הבית. השרת לא מעביר את הווידאו: '
  + 'השיחה עוברת ישירות בין המכשירים, ואם אין ביניהם דרך ישירה השיחה לא תתחבר. כבוי כברירת מחדל, ונשמר לכל מכשירי החשבון.';

const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

/** Sets a checkbox to what the device holds — unless the parent is on it or it is busy with a press. */
function syncChecked(input, on) {
  if (input.disabled || document.activeElement === input) return;
  const v = on === true;
  if (input.checked !== v) input.checked = v;
}

/** One switch with its explanation and its own line under it (the message of its last press or request). */
function switchRow(label, hint) {
  const input = h('input', { type: 'checkbox' });
  const msg = msgLine();
  const wrap = h('label', { class: 'switch-row sd-row' }, [
    input,
    h('span', null, [h('span', { text: label }), h('small', { class: 'setting-hint', text: hint })])
  ]);
  return { input, msg, wrap };
}

/**
 * Mounts the block into `root` (the settings' <section id="settings-devices">) and returns { refresh }. `deps`:
 *   engine()           the remote engine, or null (remote control off): then only THIS device's rows are live
 *   self.calls         { on(), setOn(want) → the state now, grants() }
 *   self.fx            { on(), unread(), setOn(want) → { ok } }
 *   self.location      { armed(), setArmed(want) → { armed } }
 *   stun               { on(), setOn(want) → { ok } }
 */
export function mountSettingsDevices(root, deps) {
  if (!root) return { refresh() {} };
  const d = deps && typeof deps === 'object' ? deps : {};
  const sel = {};
  let selected = SELF_CHOICE;
  let optionsKey = null;
  let tabErr = null;      // the last send's refusal for ANOTHER tablet's effects switch, shown until the next choice
  let timer = null;

  function build() {
    sel.title = h('h3', { class: 'sd-title', text: '📱 מכשירים ושיחות' });
    sel.intro = h('p', { class: 'hint rc-sub', text: INTRO });
    sel.select = h('select', { class: 'input sd-select', 'aria-label': 'בחירת מכשיר' });
    sel.select.addEventListener('change', () => { selected = sel.select.value; tabErr = null; paint(); });
    sel.pick = h('label', { class: 'rc-field' }, [h('span', { class: 'rc-field-label', text: 'המכשיר' }), sel.select]);

    // THIS device: every switch works here, with or without remote control
    sel.self = h('div', { class: 'sd-self' });
    sel.calls = switchRow('שיחות וידאו במכשיר הזה', CALLS_HINT);
    sel.fx = switchRow('אפקטים בשיחות במכשיר הזה', FX_HINT);
    sel.fxUnread = msgLine();
    sel.loc = switchRow('איתור מיקום במכשיר הזה', LOC_HINT);
    sel.self.append(sel.calls.wrap, sel.calls.msg, sel.fx.wrap, sel.fx.msg, sel.fxUnread, sel.loc.wrap, sel.loc.msg);

    // ANOTHER tablet: its effects switch goes through the family's standing request; the rest changes only on it
    sel.other = h('div', { class: 'sd-other' });
    sel.tabFx = switchRow('אפקטים בשיחות במכשיר הנבחר', TAB_FX_HINT);
    sel.tabFxNote = msgLine();
    sel.tabOnly = msgLine();
    sel.other.append(sel.tabFx.wrap, sel.tabFx.msg, sel.tabFxNote, sel.tabOnly);

    sel.version = msgLine();

    // THE FAMILY: one switch for every device of the account
    sel.family = h('div', { class: 'sd-family' }, [h('h4', { class: 'sd-sub', text: 'לכל המשפחה' })]);
    sel.stun = switchRow('שיחות מחוץ לבית (ניסיוני)', STUN_HINT);
    sel.family.append(sel.stun.wrap, sel.stun.msg);

    root.replaceChildren(sel.title, sel.intro, sel.pick, sel.self, sel.other, sel.version, sel.family);
    wire();
  }

  function wire() {
    sel.calls.input.addEventListener('change', async () => {
      const input = sel.calls.input;
      const want = input.checked;
      input.disabled = true;
      let now = null;
      try { now = d.self && d.self.calls ? await d.self.calls.setOn(want) : null; } catch { now = null; }
      input.disabled = false;
      setMsg(sel.calls.msg, callsResultLine(want, now));
      paint();
    });

    sel.fx.input.addEventListener('change', async () => {
      const input = sel.fx.input;
      const want = input.checked;
      input.disabled = true;
      let r = null;
      try { r = d.self && d.self.fx ? await d.self.fx.setOn(want) : null; } catch { r = null; }
      input.disabled = false;
      setMsg(sel.fx.msg, selfFxResultLine(r));
      paint();
    });

    sel.loc.input.addEventListener('change', async () => {
      const input = sel.loc.input;
      const want = input.checked;
      input.disabled = true;
      let r = null;
      try { r = d.self && d.self.location ? await d.self.location.setArmed(want) : null; } catch { r = null; }
      input.disabled = false;
      setMsg(sel.loc.msg, locResultLine(want, r));
      paint();
    });

    sel.tabFx.input.addEventListener('change', async () => {
      const input = sel.tabFx.input;
      const id = selected;               // the tablet this press was made for, even if the choice moves while it is sent
      const wantOn = input.checked;
      input.checked = !wantOn;           // the box goes back: it moves only when the tablet reports its own state
      input.disabled = true;
      const e = typeof d.engine === 'function' ? safe(() => d.engine(), null) : null; // a throw here must not leave the box locked
      let r = null;
      try { r = e ? await e.setWant(id, 'fx', { off: !wantOn }) : { ok: false, error: 'idle' }; } catch { r = null; }
      tabErr = tabletFxSendLine(r);
      paint();
    });

    sel.stun.input.addEventListener('change', async () => {
      const input = sel.stun.input;
      const want = input.checked;
      input.disabled = true;
      let r = null;
      try { r = d.stun ? await d.stun.setOn(want) : null; } catch { r = null; }
      input.disabled = false;
      setMsg(sel.stun.msg, familyStunLine(r, want));
      syncChecked(input, safe(() => d.stun.on() === true, false));
    });
  }

  /** The selector's options follow the family's tablets; rebuilt only when they change (a focused select keeps its choice). */
  function syncOptions(choices) {
    const key = choices.map((c) => c.id + '\u0001' + c.name).join('\u0002');
    if (key === optionsKey) return;
    optionsKey = key;
    const opts = [h('option', { value: SELF_CHOICE, text: SELF_LABEL })];
    for (const c of choices) opts.push(h('option', { value: c.id, text: c.name }));
    sel.select.replaceChildren(...opts);
  }

  function paintSelf() {
    syncChecked(sel.calls.input, safe(() => d.self.calls.on() === true, false));
    syncChecked(sel.fx.input, safe(() => d.self.fx.on() === true, false));
    const unread = safe(() => d.self.fx.unread() === true, false);
    setMsg(sel.fxUnread, selfFxUnreadLine(unread));
    syncChecked(sel.loc.input, safe(() => d.self.location.armed() === true, false));
  }

  function paintOther(e, list, choice) {
    setMsg(sel.tabOnly, tabletOnlyLine(choice ? choice.name : ''));
    const dev = list.find((x) => x && x.id === selected) || null;
    if (!e || !dev) {
      showIf(sel.tabFx.wrap, false);
      setMsg(sel.tabFxNote, null);
      setMsg(sel.tabFx.msg, null);
      return;
    }
    const view = tabletFxView(dev, wantPending(e.wantInfo(selected, 'fx')));
    showIf(sel.tabFx.wrap, view.show);
    if (view.show) {
      // the lock first: syncChecked never moves a box that is disabled, so a box the last paint locked must be unlocked before it reads the tablet
      sel.tabFx.input.disabled = view.disabled;
      syncChecked(sel.tabFx.input, view.checked);
    }
    setMsg(sel.tabFxNote, view.note ? { text: view.note, kind: view.show ? 'warn' : 'err' } : null);
    setMsg(sel.tabFx.msg, tabErr || (view.show ? wantText(e.wantInfo(selected, 'fx')) : null));
  }

  function paint() {
    timer = null;
    if (!sel.select) return;
    const e = typeof d.engine === 'function' ? safe(() => d.engine(), null) : null;
    const st = e ? safe(() => e.state(), null) : null;
    const list = st && st.phase === 'ready' ? safe(() => e.listDevices(), []) : [];
    const choices = tabletChoices(Array.isArray(list) ? list : []);
    syncOptions(choices);
    if (selected !== SELF_CHOICE && !choices.some((c) => c.id === selected)) { selected = SELF_CHOICE; tabErr = null; }
    sel.select.value = selected;
    const self = selected === SELF_CHOICE;
    showIf(sel.self, self);
    showIf(sel.other, !self);
    if (self) paintSelf();
    else paintOther(e, Array.isArray(list) ? list : [], choices.find((c) => c.id === selected) || null);
    setMsg(sel.version, addonsVersionNote(choices));
    syncChecked(sel.stun.input, safe(() => d.stun.on() === true, false));
  }

  /** Repaints soon, once: the remote engine reports a change several times a second while a tablet plays. */
  function refresh() {
    if (timer !== null || !sel.select) return;
    timer = setTimeout(paint, PAINT_COALESCE_MS);
  }

  build();
  paint();
  return { refresh };
}
