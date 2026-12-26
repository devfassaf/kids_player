// ui/callpanel.js — the live call's screens (v1.3.0, docs/REMOTE_CONTROL.md §14.3 Phase 3):
// the call overlay (#call-panel), the incoming ring card (#call-ring), the banner
// (#call-banner) and the home call-picker sheet (#call-picker). The static skeleton is in
// index.html; this module fills it, wires its buttons to deps, and returns the `ui` object
// callsession.js drives.
//
// IT OPENS NOTHING: no lens, no link, no page API of the kind the capture module owns. It only
// shows the streams it is handed (a video element's srcObject) and reports taps. Its one import
// is the pure calllogic.js. Text goes in as textContent, never as markup.

import { CALL_FILTERS, CALL_EMOJI, CALL_CHAT_MAX, CALL_RING_MS, callableDevices, formatMmSs, readChatText } from '../calllogic.js';

/** How long a floating reaction stays up. */
const FLOAT_MS = 2600;
/** The chat lines kept on screen. */
const CHAT_KEEP = 30;

const isFn = (f) => typeof f === 'function';

/**
 * @param root  the document (or an element holding the call markup)
 * @param deps  onAccept() · onDecline() · onHangup() · onChat(text) · onReaction(emoji)
 *              · onFilter(name) · onPick(deviceId) · onPickerClose?() · clock? { now, setTimeout, clearTimeout }
 * @returns the ui object for callsession.js: showRing, hideRing, showCall, hideCall, setBanner,
 *          attachLocal, attachRemote, addChat, showReaction — and for app.js: showPicker(records,
 *          selfId), hidePicker(), setHomeButton(visible)
 */
export function mountCallPanel(root, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const doc = root && root.ownerDocument ? root.ownerDocument : root;
  const clock = d.clock && isFn(d.clock.now) && isFn(d.clock.setTimeout) && isFn(d.clock.clearTimeout)
    ? d.clock
    : { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id) };
  const $ = (id) => {
    if (!root) return null;
    if (isFn(root.getElementById)) return root.getElementById(id);
    return isFn(root.querySelector) ? root.querySelector('#' + id) : null;
  };
  const el = (tag, cls, text) => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const call = (name, ...a) => { if (isFn(d[name])) { try { d[name](...a); } catch { /* a handler never breaks the screen */ } } };
  const show = (e) => { if (e) e.classList.remove('hidden'); };
  const hide = (e) => { if (e) e.classList.add('hidden'); };

  const panel = $('call-panel');
  const ring = $('call-ring');
  const banner = $('call-banner');
  const picker = $('call-picker');
  const homeBtn = $('home-call-btn');
  const remoteV = $('call-remote');
  const localV = $('call-local');
  const status = $('call-status');
  const floats = $('call-floats');
  const chatLog = $('call-chat-log');
  const chatForm = $('call-chat-form');
  const chatInput = $('call-chat-input');
  const chips = $('call-filters');
  const reactions = $('call-reactions');
  const hangBtn = $('call-hangup');
  const ringName = $('call-ring-name');
  const ringCount = $('call-ring-count');
  const acceptBtn = $('call-accept');
  const declineBtn = $('call-decline');
  const pickerList = $('call-picker-list');
  const pickerClose = $('call-picker-close');

  /* ---------------- the call overlay ---------------- */

  let chosen = 'none';
  const chipEls = [];
  if (chips) {
    chips.textContent = '';
    for (const name of Object.keys(CALL_FILTERS)) {
      const b = el('button', 'call-chip', CALL_FILTERS[name].label);
      b.type = 'button';
      b.dataset.filter = name;
      b.setAttribute('aria-pressed', name === chosen ? 'true' : 'false');
      b.addEventListener('click', () => {
        chosen = name;
        for (const c of chipEls) c.setAttribute('aria-pressed', c.dataset.filter === name ? 'true' : 'false');
        call('onFilter', name);
      });
      chipEls.push(b);
      chips.appendChild(b);
    }
  }
  if (reactions) {
    reactions.textContent = '';
    for (const e of CALL_EMOJI) {
      const b = el('button', 'call-react', e);
      b.type = 'button';
      b.setAttribute('aria-label', 'תגובה ' + e);
      b.addEventListener('click', () => call('onReaction', e));
      reactions.appendChild(b);
    }
  }
  if (chatInput) chatInput.maxLength = CALL_CHAT_MAX;
  if (chatForm) {
    chatForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const t = readChatText(chatInput ? chatInput.value : '');
      if (!t) return;
      call('onChat', t);
      if (chatInput) chatInput.value = '';
    });
  }
  if (hangBtn) hangBtn.addEventListener('click', () => call('onHangup'));

  function attach(v, stream) {
    if (!v) return;
    try { v.srcObject = stream || null; } catch { /* the element cannot take it */ }
    if (stream && isFn(v.play)) {
      const p = v.play();
      if (p && isFn(p.catch)) p.catch(() => {});
    }
  }

  const STATUS = Object.freeze({ 'ringing-out': 'מתקשר…', connecting: 'מתחבר…' });

  function showCall(snap) {
    const s = snap && typeof snap === 'object' ? snap : {};
    if (status) {
      const name = typeof s.peerName === 'string' ? s.peerName : '';
      if (s.state === 'live') status.textContent = (name ? name + ' · ' : '') + formatMmSs(s.elapsedMs);
      else status.textContent = (STATUS[s.state] || '') + (name ? ' ' + name : '');
    }
    if (panel) panel.classList.toggle('call-live', s.state === 'live');
    show(panel);
  }

  function hideCall() {
    hide(panel);
    attach(remoteV, null);
    attach(localV, null);
    if (chatLog) chatLog.textContent = '';
    if (floats) floats.textContent = '';
    if (chatInput) chatInput.value = '';
  }

  function addChat(line) {
    if (!chatLog || !line) return;
    const text = readChatText(line.text);
    if (!text) return;
    const p = el('p', 'call-chat-line' + (line.mine ? ' call-chat-mine' : ''), text);
    p.dir = 'auto';
    chatLog.appendChild(p);
    while (chatLog.childNodes.length > CHAT_KEEP) chatLog.removeChild(chatLog.firstChild);
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  function showReaction(emoji, mine) {
    if (!floats || !CALL_EMOJI.includes(emoji)) return;
    const s = el('span', 'call-float' + (mine ? ' call-float-mine' : ''), emoji);
    // spread the floats along the width so two in a row do not sit on each other
    s.style.insetInlineStart = (10 + Math.floor(Math.random() * 70)) + '%';
    floats.appendChild(s);
    clock.setTimeout(() => { if (s.parentNode) s.parentNode.removeChild(s); }, FLOAT_MS);
  }

  /* ---------------- the incoming ring card ---------------- */

  let countTimer = null;
  function stopCount() {
    if (countTimer !== null) clock.clearTimeout(countTimer);
    countTimer = null;
  }

  function showRing(info) {
    const i = info && typeof info === 'object' ? info : {};
    if (ringName) ringName.textContent = typeof i.name === 'string' && i.name ? i.name : 'מכשיר במשפחה';
    const until = typeof i.until === 'number' && Number.isFinite(i.until) ? i.until : clock.now() + CALL_RING_MS;
    stopCount();
    const paint = () => {
      const left = Math.max(0, until - clock.now());
      if (ringCount) ringCount.textContent = formatMmSs(left);
      if (left > 0) countTimer = clock.setTimeout(paint, 1000);
      else countTimer = null;
    };
    paint();
    show(ring);
    if (acceptBtn && isFn(acceptBtn.focus)) { try { acceptBtn.focus(); } catch { /* not focusable yet */ } }
  }

  function hideRing() {
    stopCount();
    hide(ring);
  }

  if (acceptBtn) acceptBtn.addEventListener('click', () => call('onAccept'));
  if (declineBtn) declineBtn.addEventListener('click', () => call('onDecline'));

  /* ---------------- the banner ---------------- */

  /** '' hides it; nothing else does. It takes no tap (pointer-events: none in the style sheet). */
  function setBanner(text) {
    if (!banner) return;
    const t = typeof text === 'string' ? text : '';
    banner.textContent = t;
    if (t) show(banner);
    else hide(banner);
  }

  /* ---------------- the home call-picker sheet ---------------- */

  const ROLE_LABEL = Object.freeze({ parent: 'הורה', controlled: 'מכשיר ילדים' });

  function showPicker(records, selfId) {
    if (!pickerList) return 0;
    const list = callableDevices(records, selfId);
    pickerList.textContent = '';
    if (!list.length) {
      pickerList.appendChild(el('p', 'call-picker-empty', 'אין עכשיו מכשיר אחר במשפחה שאפשר להתקשר אליו'));
    }
    for (const dev of list) {
      const b = el('button', 'call-pick');
      b.type = 'button';
      b.dataset.device = dev.id;
      b.appendChild(el('span', 'call-pick-name', dev.name));
      b.appendChild(el('span', 'call-pick-role', ROLE_LABEL[dev.role] || ''));
      b.addEventListener('click', () => {
        hidePicker();
        call('onPick', dev.id);
      });
      pickerList.appendChild(b);
    }
    show(picker);
    return list.length;
  }

  function hidePicker() {
    hide(picker);
  }
  if (pickerClose) pickerClose.addEventListener('click', () => { hidePicker(); call('onPickerClose'); });

  function setHomeButton(visible) {
    if (!homeBtn) return;
    if (visible === true) show(homeBtn);
    else hide(homeBtn);
  }

  return {
    showRing, hideRing, showCall, hideCall, setBanner,
    attachLocal: (s) => attach(localV, s),
    attachRemote: (s) => attach(remoteV, s),
    addChat, showReaction,
    showPicker, hidePicker, setHomeButton
  };
}
