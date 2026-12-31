// v1.5.0 — PURE logic of the parent's "תיקיות וסדר" tab: the order of the home tiles, nesting a
// channel or a folder inside a hand-made folder, and the bulk-delete plan. No DOM, no db, no
// imports — every function here is node-tested (test/orderlogic.test.mjs) and app.js /
// ui/orderpanel.js only carry out what these return.
//
// ⚠️ THE ORDER IS ONE NUMBER PER ROW (`pos`), AND A MOVE WRITES ONE ROW. A stored list of ids
// would need a library-level key (an older app drops unknown library keys on every merge), and
// renumbering every sibling would restamp `updatedAt` on rows the parent never touched: a row
// OUTLIVES its deletion tombstone when its `updatedAt` is newer, so a reorder on one tablet
// would bring back a channel deleted on another. A row without `pos` reads a DERIVED position
// that reproduces the order every version before this one drew, so nothing is migrated and
// the child's home does not move on the update.

/** Distance left between two neighbours when a tile is dropped at an end of its level. */
export const ORDER_STEP = 1000;

/** A folder row without `pos` sorts by `order - FOLDER_POS_SHIFT`: before every channel (whose
 *  `order` is a timestamp or a small file index), in creation order — today's home exactly. */
export const FOLDER_POS_SHIFT = 1e13;

/** Home → folder → folder → folder. A channel inside a folder counts as a level. */
export const MAX_FOLDER_DEPTH = 3;

/**
 * `createdAt` of a folder that must survive EMPTY. An app before v1.5.0 deletes a hand-made
 * folder that holds no videos and no child FOLDERS after ten minutes, on every device — it has
 * never heard of a channel nested in a folder. Its sweep skips a row "born" less than ten
 * minutes ago, so a birth date in 2100 exempts the row there; v1.5.0 itself reads `keepEmpty`.
 * `createdAt` has no other reader (the sweep and the snapshot import), which is why this is safe.
 */
export const KEEP_FOLDER_BORN = Date.UTC(2100, 0, 1);

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The stored position of a custom-folder row, or the one derived from its creation order. */
export function folderPos(row) {
  const p = num(row && row.pos);
  return p != null ? p : (Number(row && row.order) || 0) - FOLDER_POS_SHIFT;
}

/** The stored position of a subscription row, or the one derived from its `order`. */
export function channelPos(row) {
  const p = num(row && row.pos);
  return p != null ? p : (Number(row && row.order) || 0);
}

/** The tile id of a subscription row — the same id `buildFolders` gives its home tile. */
export function channelTileId(lc) {
  if (!lc || !lc.channelId) return '';
  return (lc.kind === 'playlist' ? 'pl:' : 'ch:') + lc.channelId;
}

const isFolderId = (id) => typeof id === 'string' && id.startsWith('cf:');

/**
 * The order fields of a row that came from a FILE (a snapshot import): `pos` must be a finite
 * number and `parentFolderId` a folder id that is not the row itself — both are read by walks
 * that follow them, and a file is untrusted. Anything else is dropped; the row then reads its
 * derived position, on the home.
 */
export function cleanOrderFields(row, selfId = null) {
  const out = { ...(row || {}) };
  if (num(out.pos) == null) delete out.pos;
  if (!(isFolderId(out.parentFolderId) && out.parentFolderId !== selfId)) delete out.parentFolderId;
  return out;
}

/**
 * One node per orderable thing: every custom-folder row and every subscription row.
 * -> [{ id, kind: 'folder'|'channel'|'playlist', parentId, pos, drive, placeholder, row }]
 *
 * `parentId` is VALIDATED here, once, for every reader: it must name an existing folder row,
 * never the node itself, and a chain that loops (two devices re-parenting different rows —
 * the rows merge last-writer-wins one by one) is cut, so every node hangs from a root. A
 * channel whose folder was deleted simply reads as a root again: it returns to the home.
 */
export function orderNodes({ folders = [], channels = [] } = {}) {
  const nodes = [];
  const folderIds = new Set();
  for (const f of folders || []) {
    if (!f || !isFolderId(f.folderId) || folderIds.has(f.folderId)) continue;
    folderIds.add(f.folderId);
    nodes.push({
      id: f.folderId, kind: 'folder', parentId: f.parentFolderId || null, pos: folderPos(f),
      drive: !!f.driveFolderId, placeholder: !!f.placeholder, row: f
    });
  }
  const seen = new Set();
  for (const c of channels || []) {
    const id = channelTileId(c);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    nodes.push({
      id, kind: c.kind === 'playlist' ? 'playlist' : 'channel', parentId: c.parentFolderId || null,
      pos: channelPos(c), drive: false, placeholder: false, row: c
    });
  }
  const by = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    if (n.parentId && (n.parentId === n.id || !folderIds.has(n.parentId))) n.parentId = null;
  }
  // cut loops: walk up from every folder; a walk that meets itself detaches where it started
  for (const n of nodes) {
    if (n.kind !== 'folder' || !n.parentId) continue;
    const walked = new Set([n.id]);
    let at = n.parentId;
    while (at) {
      if (walked.has(at)) { n.parentId = null; break; }
      walked.add(at);
      at = by.get(at) ? by.get(at).parentId : null;
    }
  }
  return nodes;
}

const byPos = (a, b) => a.pos - b.pos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The children of `parentId` (null = the home), in display order. */
export function siblingsOf(nodes, parentId = null) {
  const p = parentId || null;
  return (nodes || []).filter((n) => (n.parentId || null) === p).sort(byPos);
}

/** The whole tree in display order, depth-first: [{ ...node, depth, children }]. */
export function flattenOrder(nodes) {
  const out = [];
  const walk = (parentId, depth) => {
    for (const n of siblingsOf(nodes, parentId)) {
      const kids = n.kind === 'folder' ? siblingsOf(nodes, n.id).length : 0;
      out.push({ ...n, depth, children: kids });
      if (kids) walk(n.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/**
 * The rows the tree helpers of plan.js walk (`folderAncestry`, `folderWithinLock`,
 * `folderSubtreeIds`, `folderSearchScope`): every folder row as it is, plus one
 * `{ folderId, parentFolderId }` row per channel that sits inside a folder.
 *
 * ONE list for the folder lock, the search scope and the sweep: a channel filed in a locked
 * folder is inside the lock, and three readers with three ideas of the tree would disagree
 * exactly there.
 */
export function folderTreeRows({ folders = [], channels = [] } = {}) {
  const rows = (folders || []).filter(Boolean).slice();
  for (const n of orderNodes({ folders, channels })) {
    if (n.kind !== 'folder' && n.parentId) rows.push({ folderId: n.id, parentFolderId: n.parentId });
  }
  return rows;
}

/**
 * The home tiles as `buildFolders` collected them → the tiles the child is shown, in order.
 *
 *  - A hand-made folder (`custom`) is kept only when it has something to show: videos of its
 *    own, or a child tile that is itself shown. `children` becomes that number. The rule is
 *    RECURSIVE on purpose — a folder holding only an empty folder would otherwise open onto
 *    an empty grid, and a tile that opens nothing is the v1.0.21 bug.
 *  - Order: 🎁 / ⭐ / 🕒 stay first; every tile that carries a `pos` (folders, channels,
 *    playlists) follows in the parent's order; whatever has no stored row to hold a position
 *    (the 🎞️ groups, "סרטונים נוספים") keeps its place at the bottom.
 */
export function settleHomeTiles(tiles) {
  const list = (tiles || []).filter(Boolean);
  const by = new Map(list.map((t) => [t.id, t]));
  const kidsOf = new Map();
  for (const t of list) {
    const p = t.parentFolderId;
    if (!p || p === t.id || !by.has(p) || !by.get(p).custom) continue;
    if (!kidsOf.has(p)) kidsOf.set(p, []);
    kidsOf.get(p).push(t);
  }
  const state = new Map();          // id -> true | false | 'walking' (a loop reads as empty)
  const shownKids = new Map();
  const shown = (t) => {
    if (!t.custom) return true;
    if (state.has(t.id)) return state.get(t.id) === true;
    state.set(t.id, 'walking');
    const n = (kidsOf.get(t.id) || []).filter(shown).length;
    shownKids.set(t.id, n);
    const ok = (Number(t.count) || 0) > 0 || n > 0;
    state.set(t.id, ok);
    return ok;
  };
  const kept = list.filter(shown).map((t) => (t.custom ? { ...t, children: shownKids.get(t.id) || 0 } : t));
  const isTop = (t) => !!(t.isNew || t.isFav || t.isRecent);
  const movable = (t) => !isTop(t) && num(t.pos) != null;
  return [
    ...kept.filter(isTop),
    ...kept.filter(movable).sort(byPos),
    ...kept.filter((t) => !isTop(t) && !movable(t))
  ];
}

const depthOf = (by, id) => {
  let d = 0;
  let at = id;
  const seen = new Set();
  while (at && by.has(at) && !seen.has(at)) { seen.add(at); d += 1; at = by.get(at).parentId; }
  return d;
};

const heightOf = (nodes, id, seen = new Set()) => {
  if (seen.has(id)) return 0;
  seen.add(id);
  let h = 0;
  for (const k of nodes) if (k.parentId === id) h = Math.max(h, heightOf(nodes, k.id, seen));
  return 1 + h;
};

/**
 * May `id` be placed directly under `parentId` (null = the home)?
 * -> { ok: true } | { ok: false, reason }
 *
 * reasons: 'unknown' · 'self' · 'item-drive' (a folder imported from Drive keeps the place
 * Drive gives it — the refresh puts it back) · 'no-target' · 'target-not-folder' ·
 * 'target-drive' · 'target-placeholder' (a rebuilt folder stays on its own device, so the
 * channel would point at nothing everywhere else) · 'cycle' · 'too-deep'.
 */
export function canNest({ nodes = [], id, parentId = null } = {}) {
  const by = new Map((nodes || []).map((n) => [n.id, n]));
  const item = by.get(id);
  if (!item) return { ok: false, reason: 'unknown' };
  const target = parentId || null;
  if ((item.parentId || null) === target) return { ok: true };       // a reorder, not a move
  if (item.drive) return { ok: false, reason: 'item-drive' };
  if (!target) return { ok: true };
  if (target === id) return { ok: false, reason: 'self' };
  const t = by.get(target);
  if (!t) return { ok: false, reason: 'no-target' };
  if (t.kind !== 'folder') return { ok: false, reason: 'target-not-folder' };
  if (t.drive) return { ok: false, reason: 'target-drive' };
  if (t.placeholder) return { ok: false, reason: 'target-placeholder' };
  for (let at = target, seen = new Set(); at && by.has(at) && !seen.has(at); at = by.get(at).parentId) {
    seen.add(at);
    if (at === id) return { ok: false, reason: 'cycle' };
  }
  if (depthOf(by, target) + heightOf(nodes, id) > MAX_FOLDER_DEPTH) return { ok: false, reason: 'too-deep' };
  return { ok: true };
}

/** The words for a refused move (the tab shows them as a toast). */
export function nestRefusalText(reason) {
  switch (reason) {
    case 'item-drive': return 'תיקיה שיובאה מגוגל דרייב נשארת במקום שלה בדרייב';
    case 'target-drive': return 'אי אפשר להכניס לתיקיה שיובאה מגוגל דרייב';
    case 'target-placeholder': return 'קודם תנו שם לתיקיה ששוחזרה אוטומטית';
    case 'too-deep': return `אפשר לקנן עד ${MAX_FOLDER_DEPTH} רמות`;
    case 'cycle': case 'self': return 'אי אפשר להכניס תיקיה לתוך עצמה';
    case 'target-not-folder': case 'no-target': return 'אפשר להכניס רק לתוך תיקיה שיצרתם';
    default: return 'אי אפשר להעביר לכאן';
  }
}

/**
 * Place `id` under `parentId` (null = the home), just before `beforeId` (null = at the end).
 * -> { ok: false, reason } | { ok: true, writes: [{ id, pos, parentId }], renumbered }
 *
 * `writes` is ONE row whenever a number fits between the two neighbours. Only when the gap is
 * used up (two rows sharing a position, or ~20 drops into the very same slot) is the level
 * renumbered — and then every sibling is written, which is the cost the header explains.
 */
export function planMove({ nodes = [], id, parentId = null, beforeId = null, now = Date.now() } = {}) {
  const gate = canNest({ nodes, id, parentId });
  if (!gate.ok) return gate;
  const target = parentId || null;
  const sibs = siblingsOf(nodes, target).filter((n) => n.id !== id);
  let at = sibs.length;
  if (beforeId) {
    at = sibs.findIndex((n) => n.id === beforeId);
    if (at < 0) return { ok: false, reason: 'no-anchor' };
  }
  const prev = at > 0 ? sibs[at - 1] : null;
  const next = at < sibs.length ? sibs[at] : null;
  let pos;
  if (prev && next) {
    pos = prev.pos + (next.pos - prev.pos) / 2;
    if (!(prev.pos < pos && pos < next.pos)) {
      const start = sibs.length ? sibs[0].pos : now;
      const order = [...sibs.slice(0, at).map((n) => n.id), id, ...sibs.slice(at).map((n) => n.id)];
      return {
        ok: true, renumbered: true,
        writes: order.map((nid, i) => ({ id: nid, pos: start + i * ORDER_STEP, parentId: target }))
      };
    }
  } else if (prev) {
    // "a new tile lands at the end": a later add stamps the clock, so the end never runs ahead of it
    pos = Math.max(prev.pos + ORDER_STEP, Number(now) || 0);
  } else if (next) {
    pos = next.pos - ORDER_STEP;
  } else {
    pos = Number(now) || 0;
  }
  return { ok: true, renumbered: false, writes: [{ id, pos, parentId: target }] };
}

/** One step up or down among the siblings (the ↑ / ↓ buttons — a TV remote cannot drag). */
export function planStep({ nodes = [], id, dir = 'up', now = Date.now() } = {}) {
  const item = (nodes || []).find((n) => n.id === id);
  if (!item) return { ok: false, reason: 'unknown' };
  const sibs = siblingsOf(nodes, item.parentId);
  const i = sibs.findIndex((n) => n.id === id);
  if (dir === 'up') {
    if (i <= 0) return { ok: false, reason: 'edge' };
    return planMove({ nodes, id, parentId: item.parentId, beforeId: sibs[i - 1].id, now });
  }
  if (i < 0 || i >= sibs.length - 1) return { ok: false, reason: 'edge' };
  const after = sibs[i + 2];
  return planMove({ nodes, id, parentId: item.parentId, beforeId: after ? after.id : null, now });
}

/**
 * Where a dragged row would land, from the pointer's place over a row.
 * `frac` is 0 at the row's top edge and 1 at its bottom edge.
 * -> { parentId, beforeId, mode: 'before'|'after'|'into' } | null (no valid landing)
 *
 * The middle half of a hand-made folder row means INTO it; the outer quarters, and the whole
 * of every other row, mean before or after it. A landing `canNest` refuses falls back from
 * "into" to "beside" rather than doing nothing — and returns null when that is refused too.
 */
export function dropTarget({ nodes = [], dragId, overId, frac = 0.5 } = {}) {
  const by = new Map((nodes || []).map((n) => [n.id, n]));
  const over = by.get(overId);
  if (!over || !by.has(dragId) || overId === dragId) return null;
  // `canNest` is the whole gate, for "into" and for "beside": it refuses a row that is not a
  // hand-made folder, and a landing anywhere inside the dragged folder's own subtree.
  const f = Number(frac);
  if (f > 0.25 && f < 0.75 && canNest({ nodes, id: dragId, parentId: over.id }).ok) {
    return { parentId: over.id, beforeId: null, mode: 'into' };
  }
  const parentId = over.parentId || null;
  if (!canNest({ nodes, id: dragId, parentId }).ok) return null;
  if (f < 0.5) return { parentId, beforeId: over.id, mode: 'before' };
  const sibs = siblingsOf(nodes, parentId).filter((n) => n.id !== dragId);
  const i = sibs.findIndex((n) => n.id === over.id);
  const after = i >= 0 ? sibs[i + 1] : null;
  return { parentId, beforeId: after ? after.id : null, mode: 'after' };
}

/** The hand-made folders `id` may be moved into, in display order, each with its depth. */
export function nestTargets({ nodes = [], id } = {}) {
  return flattenOrder(nodes)
    .filter((n) => n.kind === 'folder' && n.id !== id && canNest({ nodes, id, parentId: n.id }).ok)
    .map((n) => ({ id: n.id, depth: n.depth, row: n.row }));
}

const plural = (n, one, many) => (n === 1 ? one : `${n} ${many}`);

/**
 * What a multi-select delete takes, and the words that ask for it.
 *
 * `selected` — tile ids. `counts` — Map/object of folder id → videos filed in it.
 * -> { empty, folders, folderIds, channels, released, videoCount, needsChoice, text, purgeText }
 *
 *  - `folders`   the selected folders that are not inside another selected folder
 *  - `folderIds` every folder row that goes: those and all the folders beneath them
 *  - `channels`  the selected subscriptions — and ONLY the selected ones
 *  - `released`  subscriptions sitting in a deleted folder that were NOT selected: they go
 *                back to the home and stay subscribed (deleting a folder never unsubscribes)
 *  - `videoCount` videos filed directly in the deleted folders (the move-or-purge question)
 */
export function planBulkDelete({ selected = [], nodes = [], counts = null } = {}) {
  const by = new Map((nodes || []).map((n) => [n.id, n]));
  const want = new Set((selected || []).filter((id) => by.has(id)));
  const underSelected = (id) => {
    for (let at = by.get(id).parentId, seen = new Set(); at && by.has(at) && !seen.has(at); at = by.get(at).parentId) {
      seen.add(at);
      if (want.has(at)) return true;
    }
    return false;
  };
  const ordered = flattenOrder(nodes).map((n) => n.id).filter((id) => want.has(id));
  const folders = ordered.filter((id) => by.get(id).kind === 'folder' && !underSelected(id));
  const channels = ordered.filter((id) => by.get(id).kind !== 'folder');
  const folderIds = [];
  const released = [];
  const walk = (id) => {
    folderIds.push(id);
    for (const k of siblingsOf(nodes, id)) {
      if (k.kind === 'folder') walk(k.id);
      else if (!want.has(k.id)) released.push(k.id);
    }
  };
  for (const id of folders) walk(id);
  const get = (id) => Number(counts instanceof Map ? counts.get(id) : (counts || {})[id]) || 0;
  const videoCount = folderIds.reduce((s, id) => s + get(id), 0);
  const out = {
    empty: !folderIds.length && !channels.length,
    folders, folderIds, channels, released, videoCount, needsChoice: videoCount > 0, text: '', purgeText: ''
  };
  if (out.empty) return out;
  const lines = [];
  if (folderIds.length) lines.push(`${plural(folderIds.length, 'תיקיה אחת תימחק', 'תיקיות יימחקו')}.`);
  if (videoCount) {
    lines.push(videoCount === 1
      ? 'הסרטון שבפנים יעבור ל"סרטונים נוספים".'
      : `${videoCount} הסרטונים שבפנים יעברו ל"סרטונים נוספים".`);
  }
  if (released.length) {
    lines.push(released.length === 1
      ? 'ערוץ אחד שבפנים יחזור למסך הראשי, והמעקב אחריו נמשך.'
      : `${released.length} ערוצים שבפנים יחזרו למסך הראשי, והמעקב אחריהם נמשך.`);
  }
  if (channels.length) {
    lines.push(channels.length === 1
      ? 'המעקב אחרי ערוץ אחד ייפסק, וכל הסרטונים שלו יימחקו. אפשר להוסיף אותו שוב בעתיד.'
      : `המעקב אחרי ${channels.length} ערוצים ייפסק, וכל הסרטונים שלהם יימחקו. אפשר להוסיף אותם שוב בעתיד.`);
  }
  out.text = lines.join(' ');
  out.purgeText = videoCount === 1
    ? 'הסרטון שבתיקיות יימחק לצמיתות, בכל המכשירים. אי אפשר לבטל.'
    : `${videoCount} הסרטונים שבתיקיות יימחקו לצמיתות, בכל המכשירים. אי אפשר לבטל.`;
  return out;
}

/** "3 תיקיות" / "תיקיה אחת" — a folder's children are tiles, whatever they hold. */
const kidsText = (n) => (n === 1 ? 'פריט אחד בפנים' : `${n} פריטים בפנים`);
const videosText = (n) => (n === 1 ? 'סרטון אחד' : `${n} סרטונים`);

/**
 * The small line under a row of the tab: what the row holds, and why it may not be on the
 * child's home. `count` = videos filed in it, `children` = rows directly inside it.
 */
export function orderRowNote(node, { count = 0, children = 0 } = {}) {
  const n = node || {};
  const c = Math.max(0, Number(count) || 0);
  const k = Math.max(0, Number(children) || 0);
  if (n.kind !== 'folder') {
    const what = n.kind === 'playlist' ? 'רשימת השמעה' : 'ערוץ';
    return c ? `${what} · ${videosText(c)}` : `${what} · אין סרטונים עדיין — לא מוצג לילד`;
  }
  let text = k && c ? `${kidsText(k)} · ${videosText(c)}`
    : k ? kidsText(k)
    : c ? videosText(c)
    : 'ריקה — לא מוצגת לילד עד שיהיה בה תוכן';
  if (n.drive) text += ' · מגוגל דרייב: המקום שלה נקבע בדרייב';
  // v1.0.94 — a folder the app REBUILT says so, and says how to get the real one back
  if (n.placeholder) {
    text += ' · שוחזרה אוטומטית (השם נוחש מהשירים). אם היא מגוגל דרייב — הדביקו שוב את הקישור '
      + 'לתיקיה בלשונית "הוספה" כדי להחזיר את השם והמבנה המקוריים';
  }
  return text;
}
