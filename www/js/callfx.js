// callfx.js — what the OUTGOING picture of a live call may show (docs/REMOTE_CONTROL.md §14.4). PURE: imports
// nothing and names no browser API. The tables are data; the three drawing functions take a canvas context
// that peek.js hands in (they call only fill, stroke, path and text methods). Every reader is total.
//
// WHAT A CHILD CAN CHOOSE (approved 27.12.2026):
//   - the five FILTERS of the picture (CALL_FILTERS, unchanged since v1.3.0);
//   - a background TINT over the whole picture (no model: a background BLUR needs a segmentation model, and
//     none is bundled — docs/TESTING.md, "Call effects (v1.3.2)");
//   - an emoji OVERLAY in a fixed corner (no face detection);
//   - a symbol-only AVATAR, drawn in code, that REPLACES the camera picture: boys' symbols (kippah, tzitzit, a
//     Torah scroll, tefillin), girls' symbols (Shabbat candles, a challah cover, Tehillim, and "אישה צנועה" — a
//     figure with a covered head and no face). No person is drawn and no real portrait is used.
// A parent may change the FILTER and the AVATAR of a child's device (the `look` command, remotelogic.js).

/** The five picture filters, in the order the chips show them. `css` is a canvas filter string. */
export const CALL_FILTERS = Object.freeze({
  none: Object.freeze({ label: 'רגיל', css: 'none' }),
  bw: Object.freeze({ label: 'שחור־לבן', css: 'grayscale(1)' }),
  sepia: Object.freeze({ label: 'ספיה', css: 'sepia(0.9)' }),
  warm: Object.freeze({ label: 'חם', css: 'sepia(0.25) saturate(1.4)' }),
  soft: Object.freeze({ label: 'רך', css: 'blur(1.2px) brightness(1.05)' })
});

/** The css of a filter; an unknown name → 'none'. */
export function filterCss(name) {
  return typeof name === 'string' && hasOwn(CALL_FILTERS, name) ? CALL_FILTERS[name].css : 'none';
}

/** The background tints: a colour laid over the whole picture (rgba '' = none). */
export const CALL_TINTS = Object.freeze({
  none: Object.freeze({ label: 'בלי צביעה', rgba: '' }),
  rose: Object.freeze({ label: 'ורוד', rgba: 'rgba(255, 120, 170, 0.22)' }),
  sky: Object.freeze({ label: 'תכלת', rgba: 'rgba(90, 170, 255, 0.22)' })
});

/** The emoji overlays: one glyph in the top-left corner of the picture (glyph '' = none). */
export const CALL_OVERLAYS = Object.freeze({
  none: Object.freeze({ label: 'בלי', glyph: '' }),
  star: Object.freeze({ label: 'כוכב', glyph: '⭐' }),
  heart: Object.freeze({ label: 'לב', glyph: '❤️' }),
  moon: Object.freeze({ label: 'ירח', glyph: '\u{1F319}' }),
  candle: Object.freeze({ label: 'נר', glyph: '\u{1F56F}️' })
});

/**
 * The symbol avatars. Each is drawn in a 100 × 100 unit square on its own background `bg`, from the operations in
 * `ops` (see drawAvatar). `group` says whose set it is (the girls' set has the modest figure). Frozen: a symbol is a
 * product decision, and none of them has a face (no eye or mouth operation is ever written).
 */
export const CALL_AVATARS = Object.freeze({
  none: Object.freeze({ label: 'בלי אווטאר', group: null, bg: '', ops: Object.freeze([]) }),
  kippah: Object.freeze({
    label: 'כיפה', group: 'boys', bg: '#dbe9ff',
    ops: Object.freeze([
      { t: 'ell', x: 50, y: 56, rx: 26, ry: 20, c: '#2c4a7a' },
      { t: 'rect', x: 28, y: 52, w: 44, h: 4, c: '#e8d9a8' },
      { t: 'ell', x: 42, y: 46, rx: 2.5, ry: 2.5, c: '#e8d9a8' },
      { t: 'ell', x: 58, y: 46, rx: 2.5, ry: 2.5, c: '#e8d9a8' },
      { t: 'ell', x: 50, y: 40, rx: 2.5, ry: 2.5, c: '#e8d9a8' }
    ].map(Object.freeze))
  }),
  tzitzit: Object.freeze({
    label: 'ציצית', group: 'boys', bg: '#dbe9ff',
    ops: Object.freeze([
      { t: 'rect', x: 28, y: 24, w: 44, h: 44, c: '#ffffff' },
      { t: 'rect', x: 28, y: 30, w: 44, h: 3, c: '#2c4a7a' },
      { t: 'line', p: [32, 68, 32, 84], c: '#2c4a7a', lw: 1.6 },
      { t: 'line', p: [40, 68, 40, 86], c: '#2c4a7a', lw: 1.6 },
      { t: 'line', p: [60, 68, 60, 86], c: '#2c4a7a', lw: 1.6 },
      { t: 'line', p: [68, 68, 68, 84], c: '#2c4a7a', lw: 1.6 }
    ].map(Object.freeze))
  }),
  torah: Object.freeze({
    label: 'ספר תורה', group: 'boys', bg: '#dbe9ff',
    ops: Object.freeze([
      { t: 'rect', x: 28, y: 26, w: 44, h: 48, c: '#fbf5e6' },
      { t: 'rect', x: 20, y: 20, w: 60, h: 6, c: '#8b5a2b' },
      { t: 'rect', x: 20, y: 74, w: 60, h: 6, c: '#8b5a2b' },
      { t: 'line', p: [34, 36, 66, 36], c: '#7a6a4f', lw: 1 },
      { t: 'line', p: [34, 44, 66, 44], c: '#7a6a4f', lw: 1 },
      { t: 'line', p: [34, 52, 66, 52], c: '#7a6a4f', lw: 1 },
      { t: 'line', p: [34, 60, 66, 60], c: '#7a6a4f', lw: 1 }
    ].map(Object.freeze))
  }),
  tefillin: Object.freeze({
    label: 'תפילין', group: 'boys', bg: '#dbe9ff',
    ops: Object.freeze([
      { t: 'rect', x: 26, y: 34, w: 20, h: 20, c: '#1d1d1d' },
      { t: 'rect', x: 54, y: 34, w: 20, h: 20, c: '#1d1d1d' },
      { t: 'line', p: [36, 54, 36, 82], c: '#1d1d1d', lw: 3 },
      { t: 'line', p: [64, 54, 64, 82], c: '#1d1d1d', lw: 3 }
    ].map(Object.freeze))
  }),
  candles: Object.freeze({
    label: 'נרות שבת', group: 'girls', bg: '#ffe6f0',
    ops: Object.freeze([
      { t: 'rect', x: 28, y: 80, w: 44, h: 4, c: '#b8860b' },
      { t: 'rect', x: 34, y: 50, w: 8, h: 30, c: '#fff8e7' },
      { t: 'rect', x: 58, y: 50, w: 8, h: 30, c: '#fff8e7' },
      { t: 'ell', x: 38, y: 44, rx: 3, ry: 6, c: '#ffb020' },
      { t: 'ell', x: 62, y: 44, rx: 3, ry: 6, c: '#ffb020' }
    ].map(Object.freeze))
  }),
  challah: Object.freeze({
    label: 'כיסוי חלה', group: 'girls', bg: '#ffe6f0',
    ops: Object.freeze([
      { t: 'rect', x: 16, y: 60, w: 68, h: 20, c: '#f0e6d2' },
      { t: 'ell', x: 50, y: 52, rx: 28, ry: 14, c: '#c8873c' },
      { t: 'line', p: [36, 50, 44, 58, 52, 50, 60, 58, 68, 50], c: '#8a5a24', lw: 1.2 }
    ].map(Object.freeze))
  }),
  tehillim: Object.freeze({
    label: 'ספר תהילים', group: 'girls', bg: '#ffe6f0',
    ops: Object.freeze([
      { t: 'rect', x: 10, y: 34, w: 80, h: 50, c: '#5b2f8c' },
      { t: 'poly', p: [14, 38, 48, 44, 48, 80, 14, 74], c: '#ffffff' },
      { t: 'poly', p: [52, 44, 86, 38, 86, 74, 52, 80], c: '#ffffff' },
      { t: 'line', p: [20, 50, 42, 54], c: '#9a9a9a', lw: 0.8 },
      { t: 'line', p: [20, 58, 42, 62], c: '#9a9a9a', lw: 0.8 },
      { t: 'line', p: [58, 54, 80, 50], c: '#9a9a9a', lw: 0.8 },
      { t: 'line', p: [58, 62, 80, 58], c: '#9a9a9a', lw: 0.8 }
    ].map(Object.freeze))
  }),
  modest: Object.freeze({
    label: 'אישה צנועה', group: 'girls', bg: '#ffe6f0',
    ops: Object.freeze([
      { t: 'poly', p: [30, 96, 36, 56, 64, 56, 70, 96], c: '#4b2a6e' },
      { t: 'ell', x: 50, y: 52, rx: 20, ry: 7, c: '#4b2a6e' },
      { t: 'ell', x: 50, y: 30, rx: 13, ry: 14, c: '#a7456e' },
      { t: 'poly', p: [36, 38, 50, 22, 64, 38, 60, 44, 40, 44], c: '#a7456e' }
    ].map(Object.freeze))
  })
});

/** The avatars a child or a parent may choose, in the order the picker shows them ('none' first). */
export const CALL_AVATAR_IDS = Object.freeze(Object.keys(CALL_AVATARS));

/** The emoji overlay names and the tint names, for the picker (in their table order). */
export const CALL_TINT_IDS = Object.freeze(Object.keys(CALL_TINTS));
export const CALL_OVERLAY_IDS = Object.freeze(Object.keys(CALL_OVERLAYS));

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const isId = (x) => typeof x === 'string' && x.length > 0 && x.length <= 16 && /^[a-z]+$/.test(x);

/** One property; a throwing getter reads as undefined. */
function prop(o, k) {
  try { return o[k]; } catch { return undefined; }
}

/** The look a device starts with (and what a missing or junk saved look reads as). */
export const CALL_LOOK_DEFAULT = Object.freeze({ filter: 'none', tint: 'none', overlay: 'none', avatar: 'none' });

/**
 * The look of a device's call picture from its saved form. Every field is a known name, or the default: an
 * unknown filter is 'none', an unknown avatar is 'none', and so on. TOTAL.
 */
export function lookOf(x) {
  const pick = (v, table, d) => (typeof v === 'string' && hasOwn(table, v) ? v : d);
  if (!isObj(x)) return { ...CALL_LOOK_DEFAULT };
  return {
    filter: pick(prop(x, 'filter'), CALL_FILTERS, CALL_LOOK_DEFAULT.filter),
    tint: pick(prop(x, 'tint'), CALL_TINTS, CALL_LOOK_DEFAULT.tint),
    overlay: pick(prop(x, 'overlay'), CALL_OVERLAYS, CALL_LOOK_DEFAULT.overlay),
    avatar: pick(prop(x, 'avatar'), CALL_AVATARS, CALL_LOOK_DEFAULT.avatar)
  };
}

/**
 * THE DEVICE'S CALL-EFFECTS SWITCH (v1.3.2, docs/REMOTE_CONTROL.md §14.4b). A parent's standing request (`fx`) sets it, and
 * it is kept on THIS device only, in the pref `remote.call.fx.off`: '1' = effects OFF; anything else (absent, '0', junk) =
 * allowed, the device's default. TOTAL.
 */
export const CALL_FX_OFF_VALUE = '1';
/** v1.4.0: the same OFF, set by the parent AT THIS DEVICE (the settings' device block), not by a phone. Kept apart so that "release all
 *  restrictions" releases what a remote parent left and never the parent's own choice here (heldFxFrom). Both values read as OFF. */
export const CALL_FX_SELF_OFF_VALUE = '2';
export function effectsOffOf(stored) {
  return stored === CALL_FX_OFF_VALUE || stored === CALL_FX_SELF_OFF_VALUE;
}

/**
 * The boot read of the effects pref → whether effects are OFF. A read that FAILED is OFF: what could not be read is never taken
 * for empty (CLAUDE.md), so a device that could not read its own switch shows it off and applies it off. `read` is
 * { ok: true, raw } from a read that answered, or { ok: false } from one that did not. TOTAL. (A2 / C2 review finding.)
 */
export function fxOffAtBoot(read) {
  return isObj(read) && read.ok === true ? effectsOffOf(read.raw) : true;
}

/**
 * Whether the boot read of the effects pref did NOT answer. Then the switch is OFF by the device's own fail-closed default and no
 * parent chose it, so the call's screen says so in its own sentence (calllogic.EFFECTS_UNREAD_LINE), and the parent's release on the
 * device clears it. A read that answered is never unread, whatever it holds. TOTAL; it agrees with fxOffAtBoot: unread implies OFF.
 */
export function fxUnreadAtBoot(read) {
  return !(isObj(read) && read.ok === true);
}

/** Whether the stored OFF is the parent's own choice at this device (CALL_FX_SELF_OFF_VALUE). TOTAL: anything else, an unread read
 *  included, is not. An unread OFF is never a self choice: nobody chose it. */
export function fxSelfAtBoot(read) {
  return isObj(read) && read.ok === true && read.raw === CALL_FX_SELF_OFF_VALUE;
}

/**
 * What the parent's "release all restrictions" on this device lists for the effects switch (app.js remoteLocalRestrictions):
 * 'fx' for an OFF a remote parent left, 'fx-unread' for an OFF nobody chose (the boot read failed), and nothing for an ON or for
 * the parent's own OFF at this device, which is not a restriction from afar. TOTAL: only an explicit `off: true` is an OFF, and
 * only an explicit `self: true` is the parent's own choice.
 */
export function heldFxFrom(state) {
  const s = isObj(state) ? state : {};
  if (s.off !== true || s.self === true) return null;
  return s.unread === true ? 'fx-unread' : 'fx';
}

/**
 * The code a LOOK sent while the switch is OFF is refused under (v1.3.2, WANTS.fx). An OFF that nobody chose (unread: the boot
 * read failed) gets its own code and its own sentence, `fx-unread`, so the parent is never told that a choice was made which
 * nobody made. A parent's OFF keeps `fx-off`. TOTAL: only an explicit `true` makes it an unread OFF.
 */
export function fxOffRefusalCode(unread) {
  return unread === true ? 'fx-unread' : 'fx-off';
}

/**
 * The code a LOOK sent while the effects are OFF is refused under, for BOTH switches (v1.4.0): the device's own switch first, then the
 * profile's add-ons switch. A switch a parent chose says so (fx-off / fx-profile); one nobody chose (its read failed) says so too
 * (fx-unread / fx-profile-unread). A chosen OFF beats an unread one, the order effectsNow uses. `device` and `profile` are { off, unread },
 * read as effectsNow reads them: only an explicit `false` turns a side ON. Called for an OFF; the profile's code answers when both are ON.
 */
export function fxRefusalCode(device, profile) {
  const side = (x) => (isObj(x) ? { off: x.off !== false, unread: x.unread !== false } : { off: true, unread: true });
  const d = side(device);
  const p = side(profile);
  if (d.off && !d.unread) return 'fx-off';
  if (p.off && !p.unread) return 'fx-profile';
  if (d.off) return 'fx-unread';
  return p.unread ? 'fx-profile-unread' : 'fx-profile';
}

/**
 * The look the OUTGOING picture is given, from the child's look and the switch. While effects are OFF no effect of any kind
 * reaches the picture (the filter, the tint, the corner emoji, the symbol avatar): the plain picture, whatever was chosen.
 * The child's own choice is NOT touched — it comes back when the switch is turned on. Every picture effect is read through
 * this one value, so nothing placed behind it (a face model included) can run while the switch is off. TOTAL: only an
 * explicit `false` turns effects off; anything else reads as allowed, like an absent stored value.
 */
export function effectiveLook(look, effectsOn) {
  return effectsOn === false ? { ...CALL_LOOK_DEFAULT } : lookOf(look);
}

/**
 * Whether a call's picture effects are ON NOW, and whether an OFF that nobody chose is the reason (v1.4.0, docs/REMOTE_CONTROL.md
 * §14.4c). BOTH switches must be ON: the device's call-effects switch (`device`, WANTS.fx) and the profile's add-ons switch
 * (`profile`, calllogic.profileEffectsRead). Each is { off, unread }: `off` must be an explicit `false` to be ON (anything else
 * is OFF), and `unread` must be an explicit `false` for an OFF a parent CHOSE. Any other OFF is one whose cause could not be
 * read (a read that failed, or a value that was not said), and `unread` is reported only when no switch is a parent's choice.
 * TOTAL: a switch that is not an object is OFF and unread.
 */
export function effectsNow(input) {
  const { device, profile } = isObj(input) ? input : {};
  const side = (x) => (isObj(x) ? { off: x.off !== false, unread: x.unread !== false } : { off: true, unread: true });
  const d = side(device);
  const p = side(profile);
  const on = !d.off && !p.off;
  // An OFF that no switch chose is unread. It needs no separate test: when nothing is ON and no OFF is a choice, every OFF is unread.
  const chosenOff = (d.off && !d.unread) || (p.off && !p.unread);
  return { on, unread: !on && !chosenOff };
}

/**
 * The value of a `look` command, read from the wire: { what: 'filter' | 'avatar', id }. The id must be a name
 * of that table ('none' is allowed for both). Anything else → { ok: false }. This is the rule the device applies;
 * remotelogic.COMMANDS.look only checks the SHAPE (the two sides are pinned to agree by a test).
 */
export function readLookValue(x) {
  try {
    const what = isObj(x) ? prop(x, 'what') : null;
    const id = isObj(x) ? prop(x, 'id') : null;
    if (typeof id !== 'string') return { ok: false };
    if (what === 'filter' && hasOwn(CALL_FILTERS, id)) return { ok: true, value: { what, id } };
    if (what === 'avatar' && hasOwn(CALL_AVATARS, id)) return { ok: true, value: { what, id } };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/** The shape the remote catalog checks: a `look` id is 2 to 12 lowercase letters (what readLookValue refines). */
export const LOOK_ID_RE = /^[a-z]{2,12}$/;

/**
 * Draws a symbol avatar over the whole w × h picture. → true when drawn; false for 'none', an unknown id, or a
 * context that refuses a call (a total function: a drawing that fails is a frame skipped, never a throw).
 */
export function drawAvatar(ctx, id, w, h) {
  if (typeof id !== 'string' || id === 'none' || !hasOwn(CALL_AVATARS, id)) return false;
  const a = CALL_AVATARS[id];
  try {
    const sx = w / 100;
    const sy = h / 100;
    ctx.fillStyle = a.bg;
    ctx.fillRect(0, 0, w, h);
    for (const op of a.ops) {
      if (op.t === 'rect') {
        ctx.fillStyle = op.c;
        ctx.fillRect(op.x * sx, op.y * sy, op.w * sx, op.h * sy);
      } else if (op.t === 'ell') {
        ctx.fillStyle = op.c;
        ctx.beginPath();
        ctx.ellipse(op.x * sx, op.y * sy, op.rx * sx, op.ry * sy, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (op.t === 'poly') {
        ctx.fillStyle = op.c;
        ctx.beginPath();
        ctx.moveTo(op.p[0] * sx, op.p[1] * sy);
        for (let i = 2; i < op.p.length; i += 2) ctx.lineTo(op.p[i] * sx, op.p[i + 1] * sy);
        ctx.closePath();
        ctx.fill();
      } else if (op.t === 'line') {
        ctx.strokeStyle = op.c;
        ctx.lineWidth = op.lw * Math.min(sx, sy);
        ctx.beginPath();
        ctx.moveTo(op.p[0] * sx, op.p[1] * sy);
        for (let i = 2; i < op.p.length; i += 2) ctx.lineTo(op.p[i] * sx, op.p[i + 1] * sy);
        ctx.stroke();
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Lays a tint over the whole w × h picture. → true when drawn ('none' draws nothing). */
export function drawTint(ctx, id, w, h) {
  if (typeof id !== 'string' || !hasOwn(CALL_TINTS, id) || !CALL_TINTS[id].rgba) return false;
  try {
    ctx.fillStyle = CALL_TINTS[id].rgba;
    ctx.fillRect(0, 0, w, h);
    return true;
  } catch {
    return false;
  }
}

/** Draws the emoji overlay in the top-left corner of the w × h picture. → true when drawn. */
export function drawOverlay(ctx, id, w, h) {
  if (typeof id !== 'string' || !hasOwn(CALL_OVERLAYS, id) || !CALL_OVERLAYS[id].glyph) return false;
  try {
    const size = Math.round(h * 0.14);
    ctx.font = size + 'px sans-serif';
    ctx.fillText(CALL_OVERLAYS[id].glyph, Math.round(w * 0.04), Math.round(h * 0.16));
    return true;
  } catch {
    return false;
  }
}
