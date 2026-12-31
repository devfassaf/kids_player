// ui/orderpanel.js — the parent's "תיקיות וסדר" tab (v1.5.0): one list of everything the home
// shows that has a stored row (hand-made folders, channels, playlists), in the child's order.
// The parent drags a row to move it, drops it on a folder to file it inside, ticks rows to
// delete them together, renames a row, and makes a new empty folder.
//
// LAYER: ui. It imports orderlogic (pure: every decision — where a drop lands, whether a nest
// is allowed, what a row says) and the DOM helpers of dom.js. Everything it CHANGES goes out
// through `deps`: app.js owns the database, the dialogs and the home. Nothing here uses
// innerHTML, and a title is always a text node.
//
// ⚠️ THE DRAG LIVES ON THE HANDLE ONLY (`touch-action: none` there, nowhere else): the list is
// long and must scroll under a thumb, and a row that starts dragging on any touch cannot be
// scrolled past. A TV remote cannot drag at all, which is why ↑ / ↓ / "העברה" are real buttons
// that reach every place a drag can.

import { h } from './dom.js';
import {
  orderNodes, flattenOrder, planMove, planStep, dropTarget, nestTargets, nestRefusalText, orderRowNote
} from '../orderlogic.js';

const EDGE_PX = 70;          // how close to the viewport's edge a drag starts scrolling
const SCROLL_PX = 14;        // …and how far each frame

const INTRO = 'כאן קובעים את סדר האריחים במסך הראשי של הילד. גוררים שורה מהידית ⠿ כדי להזיז אותה, '
  + 'ומשחררים אותה על תיקיה שיצרתם כדי להכניס אותה פנימה. אפשר גם בכפתורי ↑ ↓ ו"העברה".';
const FIXED_NOTE = '🎁 חדשים, ⭐ מועדפים ו-🕒 נצפה לאחרונה נשארים תמיד בראש המסך. '
  + 'הקבוצות האוטומטיות (🎞️) ו"סרטונים נוספים" נשארים בסופו.';
const VERSION_NOTE = 'הסדר והתיקיות מסתנכרנים לכל המכשירים של המשפחה. מכשיר שעוד לא עודכן לגרסה 1.5.0 '
  + 'ממשיך להציג את הסדר הישן, אז כדאי לעדכן את כולם.';

/**
 * Mounts the tab into `host`.
 * deps: load() → { folders, channels, counts: Map(id → videos), titles: Map(id → text) } | null
 *       applyMove(plan), rename(node), editArt(folderRow), newFolder(), remove(ids[]),
 *       mountIcon(el, node), toast(text)
 * -> { refresh() }
 */
export function mountOrderPanel(host, deps) {
  const selected = new Set();
  let nodes = [];
  let data = null;
  let moving = null;          // the id being moved with the "העברה" button
  let drag = null;            // { id, li, over, target, x, y, raf }
  let seq = 0;

  const list = h('ul', { class: 'parent-list ord-list' });
  const newBtn = h('button', { class: 'btn btn-small', type: 'button', text: '＋ תיקיה חדשה' });
  const delBtn = h('button', { class: 'btn btn-small ord-del', type: 'button' });
  const clearBtn = h('button', { class: 'text-btn', type: 'button', text: 'ביטול הבחירה' });
  const selBar = h('div', { class: 'ord-bar hidden' }, [delBtn, clearBtn]);
  const moveText = h('span', { class: 'ord-move-text' });
  const moveHome = h('button', { class: 'btn btn-small', type: 'button', text: '🏠 למסך הראשי' });
  const moveCancel = h('button', { class: 'text-btn', type: 'button', text: 'ביטול' });
  const moveBar = h('div', { class: 'ord-bar ord-move hidden', role: 'status' }, [moveText, moveHome, moveCancel]);
  const empty = h('p', { class: 'hint hidden', text: 'עדיין אין תיקיות או ערוצים. מוסיפים אותם בלשונית "הוספה".' });

  host.textContent = '';
  host.append(
    h('p', { class: 'hint', text: INTRO }),
    h('div', { class: 'row-btns' }, [newBtn]),
    selBar, moveBar, list, empty,
    h('p', { class: 'hint', text: FIXED_NOTE }),
    h('p', { class: 'hint', text: VERSION_NOTE })
  );

  const titleOf = (n) => (data && data.titles.get(n.id)) || (n.kind === 'folder' ? 'תיקיה' : 'ערוץ');
  const run = (p) => Promise.resolve(p).catch(() => {});

  async function commit(plan) {
    if (!plan || !plan.ok) {
      if (plan && plan.reason && plan.reason !== 'edge') deps.toast(nestRefusalText(plan.reason));
      await refresh();           // the move bar may have just closed: the rows must say so
      return;
    }
    await deps.applyMove(plan);
    await refresh();
  }

  function paintBars() {
    for (const id of [...selected]) if (!nodes.some((n) => n.id === id)) selected.delete(id);
    selBar.classList.toggle('hidden', selected.size === 0);
    delBtn.textContent = `🗑️ מחיקת ${selected.size === 1 ? 'הפריט שנבחר' : selected.size + ' הפריטים שנבחרו'}`;
    const m = moving && nodes.find((n) => n.id === moving);
    if (!m) moving = null;
    moveBar.classList.toggle('hidden', !m);
    if (m) {
      moveText.textContent = `לאן להעביר את "${titleOf(m)}"? בחרו תיקיה ברשימה.`;
      moveHome.classList.toggle('hidden', !m.parentId);
    }
  }

  function row(n, targets) {
    const li = h('li', { class: 'ord-row' + (n.kind === 'folder' ? ' ord-folder' : ''), data: { id: n.id } });
    if (n.depth) li.style.marginInlineStart = Math.min(n.depth, 3) * 22 + 'px';

    const tick = h('input', { type: 'checkbox', class: 'ord-tick', 'aria-label': 'בחירה למחיקה' });
    tick.checked = selected.has(n.id);
    tick.addEventListener('change', () => {
      if (tick.checked) selected.add(n.id); else selected.delete(n.id);
      li.classList.toggle('li-sel', tick.checked);
      paintBars();
    });
    li.classList.toggle('li-sel', tick.checked);

    const grip = h('span', { class: 'ord-grip', 'aria-hidden': 'true', text: '⠿' });
    grip.addEventListener('pointerdown', (e) => startDrag(e, n.id, li, grip));

    const ico = h('span', { class: 'fp-ico' });
    deps.mountIcon(ico, n);
    const body = h('div', { class: 'li-body' }, [
      h('div', { class: 'li-title', text: titleOf(n) }),
      h('div', { class: 'li-note', text: orderRowNote(n, { count: data.counts.get(n.id) || 0, children: n.children }) })
    ]);

    const btn = (text, label, fn) => {
      const b = h('button', { class: 'btn btn-small ord-btn', type: 'button', text, 'aria-label': label });
      b.addEventListener('click', () => run(fn()));
      return b;
    };
    const acts = h('div', { class: 'ord-acts' });
    if (moving) {
      // the move bar is up: a row is either a place to put the item, or nothing to press
      if (targets.has(n.id)) {
        acts.append(btn('📥 לכאן', 'העברה לתיקיה הזו', async () => {
          const id = moving; moving = null;
          await commit(planMove({ nodes, id, parentId: n.id, beforeId: null }));
        }));
      }
    } else {
      acts.append(
        btn('↑', 'הזזה למעלה', () => commit(planStep({ nodes, id: n.id, dir: 'up' }))),
        btn('↓', 'הזזה למטה', () => commit(planStep({ nodes, id: n.id, dir: 'down' }))),
        btn('📂 העברה', 'העברה לתיקיה', async () => {
          if (!nestTargets({ nodes, id: n.id }).length && !n.parentId) {
            deps.toast(n.drive ? nestRefusalText('item-drive') : 'אין תיקיה להעביר אליה. צרו תיקיה חדשה למעלה');
            return;
          }
          moving = n.id;
          await refresh();
        }),
        btn('✏️ שם', 'שינוי שם', async () => { await deps.rename(n); await refresh(); })
      );
      if (n.kind === 'folder') acts.append(btn('🖼️', 'שינוי תמונה', () => deps.editArt(n.row)));
    }
    li.append(tick, grip, ico, body, acts);
    return li;
  }

  async function refresh() {
    const mine = (seq += 1);
    const next = await deps.load();
    if (mine !== seq) return;                 // a newer refresh is already on its way
    data = next;
    nodes = data ? flattenOrder(orderNodes(data)) : [];
    const targets = new Set(moving ? nestTargets({ nodes, id: moving }).map((t) => t.id) : []);
    const frag = document.createDocumentFragment();
    for (const n of nodes) frag.append(row(n, targets));
    list.textContent = '';
    list.append(frag);
    empty.classList.toggle('hidden', nodes.length > 0);
    paintBars();
  }

  /* ---------------- drag ---------------- */

  const clearMarks = () => {
    for (const el of list.querySelectorAll('.ord-before, .ord-after, .ord-into')) {
      el.classList.remove('ord-before', 'ord-after', 'ord-into');
    }
  };

  function aim() {
    if (!drag) return;
    clearMarks();
    drag.target = null;
    const el = document.elementFromPoint(drag.x, drag.y);
    const over = el && el.closest ? el.closest('li.ord-row') : null;
    if (!over || !list.contains(over) || over === drag.li) return;
    const box = over.getBoundingClientRect();
    const frac = box.height ? (drag.y - box.top) / box.height : 0.5;
    const t = dropTarget({ nodes, dragId: drag.id, overId: over.dataset.id, frac });
    if (!t) return;
    drag.target = t;
    over.classList.add(t.mode === 'into' ? 'ord-into' : t.mode === 'before' ? 'ord-before' : 'ord-after');
  }

  function autoScroll() {
    if (!drag) return;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const dy = drag.y < EDGE_PX ? -SCROLL_PX : drag.y > vh - EDGE_PX ? SCROLL_PX : 0;
    if (dy) {
      // the parent screen scrolls in whichever ancestor owns the overflow — found, not assumed
      let sc = list.parentElement;
      while (sc && !(sc.scrollHeight > sc.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(sc).overflowY))) {
        sc = sc.parentElement;
      }
      (sc || document.scrollingElement || document.documentElement).scrollTop += dy;
      aim();
    }
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function endDrag(doDrop) {
    const d = drag;
    if (!d) return;
    drag = null;
    cancelAnimationFrame(d.raf);
    d.li.classList.remove('ord-dragging');
    list.classList.remove('ord-live');
    clearMarks();
    if (doDrop && d.target) {
      run(commit(planMove({ nodes, id: d.id, parentId: d.target.parentId, beforeId: d.target.beforeId })));
    }
  }

  function startDrag(e, id, li, grip) {
    if (drag || moving || (e.button != null && e.button > 0)) return;
    e.preventDefault();
    try { grip.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer has no capture */ }
    drag = { id, li, target: null, x: e.clientX, y: e.clientY, raf: 0 };
    li.classList.add('ord-dragging');
    list.classList.add('ord-live');
    const move = (ev) => { if (!drag) return; drag.x = ev.clientX; drag.y = ev.clientY; aim(); };
    const stop = (drop) => () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', cancel);
      endDrag(drop);
    };
    const up = stop(true);
    const cancel = stop(false);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', cancel);
    drag.raf = requestAnimationFrame(autoScroll);
  }

  /* ---------------- the bars ---------------- */

  newBtn.addEventListener('click', () => run((async () => { await deps.newFolder(); await refresh(); })()));
  delBtn.addEventListener('click', () => run((async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (await deps.remove(ids)) selected.clear();
    await refresh();
  })()));
  clearBtn.addEventListener('click', () => { selected.clear(); run(refresh()); });
  moveCancel.addEventListener('click', () => { moving = null; run(refresh()); });
  moveHome.addEventListener('click', () => run((async () => {
    const id = moving; moving = null;
    await commit(planMove({ nodes, id, parentId: null, beforeId: null }));
  })()));

  return { refresh };
}
