// ui/callpanel.js — the live call's screens (v1.3.0, docs/REMOTE_CONTROL.md §14.3; the group screen of v1.3.2, §14.4):
// the call overlay (#call-panel) with one picture per member of the room, the control tray (auto-hides), the quality
// bubble, the look sheet (#call-look), the incoming ring card (#call-ring), the banner (#call-banner) and the picker sheet
// (#call-picker: the home call, and "add a device" inside a call). The static skeleton is in index.html; this module fills
// it, wires its buttons to deps, and returns the `ui` object callroom.js and callsession.js drive.
//
// IT OPENS NOTHING: no lens, no link, no page API of the kind the capture module owns. It only shows the streams it is handed
// (a video element's srcObject) and reports taps. Its one import is the pure calllogic.js. Text goes in as textContent, never
// as markup. The call's menu (the tray, the chips, the reactions, the chat, the hang-up) is behind a BUBBLE in the bottom-right
// corner: a tap on the bubble opens it, it closes itself CALL_TRAY_MS after its last touch, and a tap on a picture closes it at
// once. The child's own picture can be dragged anywhere on the screen. The screen shows nothing else while the call is live.

import {
  CALL_EMOJI, CALL_CHAT_MAX, CALL_RING_MS, CALL_TRAY_MS, callableDevices, formatMmSs, readChatText,
  trayVisible, tileLayoutOf, tileNameOf, memberBadgesOf, lookSheetSections, CALL_FILTERS, effectsOffLine,
  isCallTap, clampSelfView
} from '../calllogic.js';

/** The margin (px) the child's own picture keeps from every edge of the screen when it is dragged. */
const SELF_MARGIN_PX = 8;

/** How long a floating reaction stays up. */
const FLOAT_MS = 2600;
/** The chat lines kept on screen. */
const CHAT_KEEP = 30;

const isFn = (f) => typeof f === 'function';

/**
 * @param root  the document (or an element holding the call markup)
 * @param deps  onAccept() · onDecline() · onHangup() · onChat(text) · onReaction(emoji) · onFilter(name)
 *              · onPick(deviceId) · onPickerClose?() · onMute(on) · onAsk() · onAdd() · onMuteMember(peerId)
 *              · onLook({ tint|overlay|avatar: id }) · isParent() → boolean · clock? { now, setTimeout, clearTimeout }
 * @returns the ui object for callroom.js / callsession.js: showRing, hideRing, showCall, hideCall, setBanner,
 *          attachLocal, attachRemote(stream, peerId), addChat, showReaction — and for app.js: showPicker(records,
 *          selfId, opts?), hidePicker(), setHomeButton(visible), setLook(look), sheetOpen(), closeSheets()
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
  const parentHere = () => { try { return isFn(d.isParent) && d.isParent() === true; } catch { return false; } };

  const panel = $('call-panel');
  const ring = $('call-ring');
  const banner = $('call-banner');
  const picker = $('call-picker');
  const look = $('call-look');
  const homeBtn = $('home-call-btn');
  const tiles = $('call-tiles');
  const localV = $('call-local');
  const status = $('call-status');
  const floats = $('call-floats');
  const chatLog = $('call-chat-log');
  const chatForm = $('call-chat-form');
  const chatInput = $('call-chat-input');
  const chips = $('call-filters');
  const reactions = $('call-reactions');
  const hangBtn = $('call-hangup');
  const bubble = $('call-bubble');
  const tray = $('call-tray');
  const muteBtn = $('call-mute');
  const askBtn = $('call-ask');
  const noFilterBtn = $('call-nofilter');
  const fxNote = $('call-fx-note');
  const lookBtn = $('call-look-open');
  const addBtn = $('call-add');
  const lookBody = $('call-look-body');
  const lookClose = $('call-look-close');
  const ringName = $('call-ring-name');
  const ringCount = $('call-ring-count');
  const acceptBtn = $('call-accept');
  const declineBtn = $('call-decline');
  const pickerTitle = $('call-picker-title');
  const pickerList = $('call-picker-list');
  const pickerClose = $('call-picker-close');
  const dock = $('call-dock');
  const menuBtn = $('call-menu-btn');
  const menuDot = $('call-menu-dot');
  const dockHangBtn = $('call-dock-hangup');

  /* ---------------- the call overlay ---------------- */

  let chosen = 'none';
  const chipEls = [];
  /** The look as the screen shows it (the room's look, set by setLook and by each snapshot). */
  let shownLook = null;
  /** The last snapshot of the room, as the screen painted it (null while no call is up). */
  let lastSnap = null;

  /** The filter chips show `name` as the one on. */
  function markChip(name) {
    chosen = name;
    for (const c of chipEls) c.setAttribute('aria-pressed', c.dataset.filter === name ? 'true' : 'false');
  }

  if (chips) {
    chips.textContent = '';
    for (const name of Object.keys(CALL_FILTERS)) {
      const b = el('button', 'call-chip', CALL_FILTERS[name].label);
      b.type = 'button';
      b.dataset.filter = name;
      b.setAttribute('aria-pressed', name === chosen ? 'true' : 'false');
      b.addEventListener('click', () => {
        markChip(name);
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
      showTray();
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

  /* ---------------- the pictures: one tile per member whose picture has arrived ---------------- */

  /** peer id → { box, video, name, badges, mute }. A tile is made when its member's picture arrives, and removed when the
   *  member leaves the room (paintTiles) or the call ends (hideCall). */
  const tileEls = new Map();

  function makeTile(peerId) {
    const box = el('div', 'call-tile');
    box.dataset.peer = peerId;
    const video = el('video', 'call-tile-video');
    video.setAttribute('autoplay', '');
    video.setAttribute('playsinline', '');
    const label = el('div', 'call-tile-label');
    const name = el('span', 'call-tile-name');
    const badges = el('span', 'call-tile-badges');
    label.appendChild(name);
    label.appendChild(badges);
    const mute = el('button', 'call-tile-mute hidden', 'השתקה');
    mute.type = 'button';
    mute.addEventListener('click', () => { showTray(); call('onMuteMember', peerId); });
    box.appendChild(video);
    box.appendChild(label);
    box.appendChild(mute);
    const t = { box, video, name, badges, mute };
    tileEls.set(peerId, t);
    if (tiles) tiles.appendChild(box);
    return t;
  }

  function removeTile(peerId) {
    const t = tileEls.get(peerId);
    if (!t) return;
    tileEls.delete(peerId);
    attach(t.video, null);
    if (t.box.parentNode) t.box.parentNode.removeChild(t.box);
  }

  function layoutTiles() {
    if (tiles) tiles.dataset.layout = tileLayoutOf(tileEls.size);
  }

  /** A member's picture (a stream) or its end (null). An id that is not a device id is nothing to show. */
  function attachRemote(stream, peerId) {
    if (typeof peerId !== 'string' || !peerId) return;
    if (stream) {
      const t = tileEls.get(peerId) || makeTile(peerId);
      attach(t.video, stream);
    } else {
      removeTile(peerId);
    }
    layoutTiles();
  }

  /** Each tile's name, its words (muted, asking) and its mute button — a parent's button only for a member that is live
   *  and not muted already. A tile whose member has left the room goes. */
  function paintTiles(snap) {
    const members = Array.isArray(snap.members) ? snap.members : [];
    const byId = new Map(members.map((m) => [m && m.id, m]));
    for (const id of [...tileEls.keys()]) if (!byId.has(id)) removeTile(id);
    const parent = parentHere();
    for (const [id, t] of tileEls) {
      const m = byId.get(id) || {};
      t.name.textContent = tileNameOf(m.name);
      t.badges.textContent = memberBadgesOf(m).join(' · ');
      t.box.classList.toggle('call-tile-muted', m.muted === true);
      if (parent && m.state === 'live' && m.muted !== true) show(t.mute);
      else hide(t.mute);
    }
    layoutTiles();
  }

  /* ---------------- the quality bubble and the control tray ---------------- */

  /** The child's sentence when a feature is off for the quality of the call ('' hides it). */
  function paintBubble(text) {
    if (!bubble) return;
    const t = typeof text === 'string' ? text : '';
    bubble.textContent = t;
    if (t) show(bubble);
    else hide(bubble);
  }

  function paintTray(s) {
    if (muteBtn) {
      const muted = s.muted === true;
      muteBtn.textContent = muted ? '🔇 מושתק — לחיצה כדי לדבר' : '🎤 מיקרופון';
      muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
      muteBtn.classList.toggle('call-tray-on', muted);
    }
    // a request to speak is only for a device that is muted (the room refuses it otherwise)
    if (askBtn) { if (s.muted === true) show(askBtn); else hide(askBtn); }
    if (addBtn) { if (s.canAdd === true) show(addBtn); else hide(addBtn); }
  }

  /* The call's MENU — the tray, the chips, the reactions, the chat and the hang-up — is open only while a child touches it, and
     closes CALL_TRAY_MS after its last touch. A chat line being typed keeps it open. The class on the panel is the one switch:
     style.css hides the menu's parts while it is not there. */
  let trayTimer = null;
  let trayTouchedAt = null;
  function menuOpen() {
    return !!panel && panel.classList.contains('call-menu-open');
  }
  function typingNow() {
    return !!chatInput && !!doc && doc.activeElement === chatInput;
  }
  function stopTrayTimer() {
    if (trayTimer !== null) clock.clearTimeout(trayTimer);
    trayTimer = null;
  }
  /** Sets the menu's state on screen: the tray, the panel's class, the bubble's words and the unread dot. */
  function setMenu(up) {
    if (tray) { if (up) tray.classList.remove('call-tray-off'); else tray.classList.add('call-tray-off'); }
    if (panel) panel.classList.toggle('call-menu-open', up);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', up ? 'true' : 'false');
    if (up && menuDot) hide(menuDot);
  }
  /** The check that closes the menu. While a line is being typed the menu stays up and the check runs again after CALL_TRAY_MS:
   *  it does not depend on a blur event (none comes when the window lacks focus), so the menu closes on the first check after the
   *  input lets go of focus. */
  function paintTrayVisibility() {
    trayTimer = null;
    const typing = typingNow();
    setMenu(trayVisible(trayTouchedAt, clock.now()) || typing);
    if (typing) trayTimer = clock.setTimeout(paintTrayVisibility, CALL_TRAY_MS);
  }
  /** A touch on the menu, or on the bubble: the menu is up now and closes after CALL_TRAY_MS of quiet (not while typing). */
  function showTray() {
    trayTouchedAt = clock.now();
    setMenu(true);
    stopTrayTimer();
    trayTimer = clock.setTimeout(paintTrayVisibility, CALL_TRAY_MS);
  }
  /** The menu closes at once: a tap on a picture, the bubble's second tap, a call's end. */
  function hideTray() {
    stopTrayTimer();
    trayTouchedAt = null;
    setMenu(false);
  }
  if (panel) panel.addEventListener('pointerdown', (ev) => {
    // a touch on the menu keeps it up; a touch anywhere else (a picture, the bubble, the self-view) is handled by its own listener
    const t = ev && ev.target;
    if (menuOpen() && t && isFn(t.closest) && t.closest('.call-controls, .call-tray, .call-chat-log')) showTray();
  });
  if (chatInput) {
    chatInput.addEventListener('focus', () => showTray());
    chatInput.addEventListener('blur', () => { if (menuOpen()) showTray(); });
  }
  if (menuBtn) menuBtn.addEventListener('click', () => { if (menuOpen()) hideTray(); else showTray(); });
  if (dockHangBtn) dockHangBtn.addEventListener('click', () => call('onHangup'));
  // a tap on a picture closes the menu; the mute button of a member's picture is a menu action, so it keeps the menu up
  if (tiles) tiles.addEventListener('click', (ev) => {
    const t = ev && ev.target;
    if (t && isFn(t.closest) && t.closest('.call-tile-mute')) return;
    hideTray();
  });

  if (muteBtn) muteBtn.addEventListener('click', () => {
    showTray();
    call('onMute', !(lastSnap && lastSnap.muted === true));
  });
  if (askBtn) askBtn.addEventListener('click', () => { showTray(); call('onAsk'); });
  if (noFilterBtn) noFilterBtn.addEventListener('click', () => { showTray(); markChip('none'); call('onFilter', 'none'); });
  if (addBtn) addBtn.addEventListener('click', () => { showTray(); call('onAdd'); });
  if (lookBtn) lookBtn.addEventListener('click', () => { showTray(); openLook(); });

  /** The call's EFFECTS controls — the filter chips, the reactions, the look button and the no-filter button — are HIDDEN, not
   *  greyed, while the device's call-effects switch is off (v1.3.2, WANTS.fx). An open look sheet closes with them. The mute and
   *  the add button are not effects and stay. A snapshot that says nothing about effects keeps them shown. While they are hidden
   *  the screen says WHY in one line (#call-fx-note, effectsOffLine in calllogic.js): that line is all a switch-off adds to the
   *  call's screen. */
  function paintEffects(s) {
    const line = effectsOffLine(s.effects, s.effectsUnread);
    const off = line !== '';
    for (const e of [chips, reactions, lookBtn, noFilterBtn]) { if (off) hide(e); else show(e); }
    if (off) hideLook();
    if (fxNote) { fxNote.textContent = line; if (off) show(fxNote); else hide(fxNote); }
  }

  function showCall(snap) {
    const s = snap && typeof snap === 'object' ? snap : {};
    lastSnap = s;
    if (status) {
      // the status line is for the calling and the connecting only: once the call is live it is gone (the banner stays — it is the
      // camera's indicator)
      const name = typeof s.peerName === 'string' ? s.peerName : '';
      if (s.state === 'live') status.textContent = '';
      else status.textContent = (STATUS[s.state] || '') + (name ? ' ' + name : '');
    }
    if (panel) panel.classList.toggle('call-live', s.state === 'live');
    if (s.look && typeof s.look === 'object') {
      shownLook = s.look;
      if (typeof s.look.filter === 'string') markChip(s.look.filter);
      if (look && !look.classList.contains('hidden')) paintLook();
    }
    paintTiles(s);
    paintBubble(s.bubble);
    paintTray(s);
    paintEffects(s);
    show(panel);
    // the call's screen opens with the menu CLOSED: the child sees the pictures, and the bubble is the way to the menu
  }

  function hideCall() {
    hide(panel);
    lastSnap = null;
    for (const id of [...tileEls.keys()]) removeTile(id);
    attach(localV, null);
    if (chatLog) chatLog.textContent = '';
    if (floats) floats.textContent = '';
    if (chatInput) chatInput.value = '';
    paintBubble('');
    hideTray();
    if (menuDot) hide(menuDot);
    hidePicker();
    hideLook();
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
    // a line that comes in while the menu is closed is marked on the bubble (the menu opens to read it)
    if (!line.mine && !menuOpen() && menuDot) show(menuDot);
  }

  function showReaction(emoji, mine) {
    if (!floats || !CALL_EMOJI.includes(emoji)) return;
    const s = el('span', 'call-float' + (mine ? ' call-float-mine' : ''), emoji);
    // spread the floats along the width so two in a row do not sit on each other
    s.style.insetInlineStart = (10 + Math.floor(Math.random() * 70)) + '%';
    floats.appendChild(s);
    clock.setTimeout(() => { if (s.parentNode) s.parentNode.removeChild(s); }, FLOAT_MS);
  }

  /* ---------------- the look sheet: tint, overlay and avatar (filters are the chips) ---------------- */

  /** Paints the sheet from `shownLook`: each option is a chip, pressed when it is the one on. */
  function paintLook() {
    if (!lookBody) return;
    const cur = shownLook && typeof shownLook === 'object' ? shownLook : {};
    lookBody.textContent = '';
    for (const sec of lookSheetSections()) {
      const box = el('div', 'call-look-group');
      box.appendChild(el('p', 'call-look-head', sec.title));
      const row = el('div', 'call-look-opts');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', sec.title);
      for (const o of sec.options) {
        const b = el('button', 'call-chip', o.label);
        b.type = 'button';
        b.dataset.look = sec.key;
        b.dataset.id = o.id;
        b.setAttribute('aria-pressed', cur[sec.key] === o.id ? 'true' : 'false');
        b.addEventListener('click', () => { call('onLook', { [sec.key]: o.id }); });
        row.appendChild(b);
      }
      box.appendChild(row);
      lookBody.appendChild(box);
    }
  }

  function openLook() {
    if (!look) return;
    paintLook();
    show(look);
  }

  function hideLook() {
    hide(look);
  }

  if (lookClose) lookClose.addEventListener('click', () => hideLook());

  /* ---------------- the incoming ring card ---------------- */

  let countTimer = null;
  function stopCount() {
    if (countTimer !== null) clock.clearTimeout(countTimer);
    countTimer = null;
  }

  function showRing(info) {
    const i = info && typeof info === 'object' ? info : {};
    // a ring comes on top of every sheet of the call: the sheets close (the ring is the one screen that must be answered)
    hidePicker();
    hideLook();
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

  /* ---------------- the picker sheet: the home call, and "add a device" inside a call ---------------- */

  const ROLE_LABEL = Object.freeze({ parent: 'הורה', controlled: 'מכשיר ילדים' });

  /**
   * opts (optional): title (the sheet's question), exclude (device ids not to list — a call's members), empty (the words
   * shown when nothing is listed). The pick of a row calls onPick with its device id, whichever the sheet was opened for.
   */
  function showPicker(records, selfId, opts) {
    if (!pickerList) return 0;
    const o = opts && typeof opts === 'object' ? opts : {};
    const list = callableDevices(records, selfId, Array.isArray(o.exclude) ? o.exclude : null);
    if (pickerTitle) pickerTitle.textContent = typeof o.title === 'string' && o.title ? o.title : 'למי להתקשר?';
    pickerList.textContent = '';
    if (!list.length) {
      const empty = typeof o.empty === 'string' && o.empty ? o.empty : 'אין עכשיו מכשיר אחר במשפחה שאפשר להתקשר אליו';
      pickerList.appendChild(el('p', 'call-picker-empty', empty));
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
    // a picker opened inside a call (add a device) is raised above the call's screen; the home picker keeps its level
    if (picker) picker.classList.toggle('call-sheet-top', !!panel && !panel.classList.contains('hidden'));
    show(picker);
    return list.length;
  }

  function hidePicker() {
    hide(picker);
  }
  if (pickerClose) pickerClose.addEventListener('click', () => { hidePicker(); call('onPickerClose'); });

  /** Whether a sheet of the call (the picker or the look sheet) is open. */
  function sheetOpen() {
    return (!!picker && !picker.classList.contains('hidden')) || (!!look && !look.classList.contains('hidden'));
  }

  /** BACK's first answer: the open sheets close (true when one did). The call itself is not touched. */
  function closeSheets() {
    const was = sheetOpen();
    hidePicker();
    hideLook();
    return was;
  }

  /** The look as the room now holds it: the chips and the sheet show it. */
  function setLook(next) {
    if (!next || typeof next !== 'object') return;
    shownLook = next;
    if (typeof next.filter === 'string') markChip(next.filter);
    if (look && !look.classList.contains('hidden')) paintLook();
  }

  /* ---------------- the child's own picture: dragged anywhere on the screen; a tap on it closes the menu ---------------- */

  /** The press in progress on the self-view: the pointer, where it started and where the picture was (null = none). */
  let selfDrag = null;

  /** Moves the self-view to (x, y), kept whole inside the screen. Junk or no screen size keeps its place. */
  function moveSelfView(x, y) {
    if (!localV) return;
    const win = doc && doc.defaultView ? doc.defaultView : null;
    const r = localV.getBoundingClientRect();
    const p = clampSelfView(x, y, r.width, r.height, win ? win.innerWidth : 0, win ? win.innerHeight : 0, SELF_MARGIN_PX);
    if (!p) return;
    localV.style.left = p.x + 'px';
    localV.style.top = p.y + 'px';
    localV.style.right = 'auto';
    localV.style.bottom = 'auto';
  }

  if (localV) {
    localV.addEventListener('pointerdown', (ev) => {
      const r = localV.getBoundingClientRect();
      selfDrag = { id: ev.pointerId, x0: ev.clientX, y0: ev.clientY, left: r.left, top: r.top, moved: false };
      if (isFn(localV.setPointerCapture)) { try { localV.setPointerCapture(ev.pointerId); } catch { /* not capturable: the drag still tracks */ } }
    });
    localV.addEventListener('pointermove', (ev) => {
      if (!selfDrag || ev.pointerId !== selfDrag.id) return;
      const dx = ev.clientX - selfDrag.x0;
      const dy = ev.clientY - selfDrag.y0;
      if (!selfDrag.moved && isCallTap(dx, dy)) return;
      selfDrag.moved = true;
      moveSelfView(selfDrag.left + dx, selfDrag.top + dy);
    });
    const endSelfDrag = (ev) => {
      if (!selfDrag || ev.pointerId !== selfDrag.id) return;
      const tapped = !selfDrag.moved && isCallTap(ev.clientX - selfDrag.x0, ev.clientY - selfDrag.y0);
      selfDrag = null;
      if (tapped) hideTray();
    };
    localV.addEventListener('pointerup', endSelfDrag);
    localV.addEventListener('pointercancel', () => { selfDrag = null; });
  }

  function setHomeButton(visible) {
    if (!homeBtn) return;
    if (visible === true) show(homeBtn);
    else hide(homeBtn);
  }

  return {
    showRing, hideRing, showCall, hideCall, setBanner,
    attachLocal: (s) => attach(localV, s),
    attachRemote,
    addChat, showReaction,
    showPicker, hidePicker, setHomeButton,
    setLook, sheetOpen, closeSheets
  };
}
