// v1.5.0 — the parent's "תיקיות וסדר" tab: the order of the home tiles, nesting, bulk delete.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ORDER_STEP, FOLDER_POS_SHIFT, MAX_FOLDER_DEPTH, KEEP_FOLDER_BORN,
  folderPos, channelPos, channelTileId, orderNodes, siblingsOf, flattenOrder, folderTreeRows,
  canNest, nestRefusalText, planMove, planStep, dropTarget, nestTargets, planBulkDelete,
  settleHomeTiles, cleanOrderFields
} from '../www/js/orderlogic.js';
import {
  planEmptyFolderSweep, folderWithinLock, folderSubtreeIds, folderSearchScope, homeFolderRows
} from '../www/js/plan.js';
import { EMPTY_FOLDER_GRACE_MS } from '../www/js/config.js';

const T = 1_780_000_000_000;                       // a clock in 2026
const cf = (id, extra = {}) => ({ scopeId: 'lib', folderId: 'cf:' + id, title: id, order: T + id.charCodeAt(0), ...extra });
const ch = (id, extra = {}) => ({ libraryId: 'lib', channelId: id, order: T + 5000 + id.charCodeAt(0), ...extra });
const ids = (list) => list.map((n) => n.id);

/** Apply a plan's writes to the raw rows, the way the app does, and rebuild the nodes. */
function apply(rows, plan) {
  assert.equal(plan.ok, true, 'the move was refused: ' + plan.reason);
  for (const w of plan.writes) {
    const f = rows.folders.find((r) => r.folderId === w.id);
    const c = rows.channels.find((r) => channelTileId(r) === w.id);
    const row = f || c;
    assert.ok(row, 'a write names a row that does not exist: ' + w.id);
    row.pos = w.pos;
    row.parentFolderId = w.parentId;
  }
  return orderNodes(rows);
}

/* ---------------- the derived order is today's order ---------------- */

test('rows without pos read today\'s order: folders by creation, then channels by order', () => {
  const rows = {
    folders: [cf('b'), cf('a')],
    channels: [ch('UCy'), ch('UCx'), ch('PL1', { kind: 'playlist', order: 3 })]
  };
  // a links-file subscription carries a small index as its order; it still sorts after every folder
  assert.deepEqual(ids(siblingsOf(orderNodes(rows))), ['cf:a', 'cf:b', 'pl:PL1', 'ch:UCx', 'ch:UCy']);
  assert.equal(folderPos({ order: T }), T - FOLDER_POS_SHIFT);
  assert.equal(channelPos({ order: T }), T);
  assert.equal(folderPos({ order: T, pos: 5 }), 5, 'a stored pos wins');
  assert.equal(channelPos({ order: T, pos: 0 }), 0, 'zero is a position, not "missing"');
  assert.equal(channelPos({ order: T, pos: '7' }), T, 'a string is not a position (it came from a file)');
  assert.equal(channelTileId({ channelId: 'PL1', kind: 'playlist' }), 'pl:PL1');
  assert.equal(channelTileId({ channelId: 'UC1' }), 'ch:UC1');
  assert.equal(channelTileId(null), '');
});

test('a parent that is missing, itself, or not a folder reads as the home', () => {
  const nodes = orderNodes({
    folders: [cf('a', { parentFolderId: 'cf:gone' }), cf('b', { parentFolderId: 'cf:b' })],
    channels: [ch('UC1', { parentFolderId: 'cf:gone' }), ch('UC2', { parentFolderId: 'ch:UC1' }), ch('UC3', { parentFolderId: 'cf:a' })]
  });
  const parent = Object.fromEntries(nodes.map((n) => [n.id, n.parentId]));
  assert.deepEqual(parent, { 'cf:a': null, 'cf:b': null, 'ch:UC1': null, 'ch:UC2': null, 'ch:UC3': 'cf:a' });
});

test('a loop between folders is cut — every node still hangs from the home', () => {
  const nodes = orderNodes({
    folders: [cf('a', { parentFolderId: 'cf:b' }), cf('b', { parentFolderId: 'cf:c' }), cf('c', { parentFolderId: 'cf:a' })],
    channels: [ch('UC1', { parentFolderId: 'cf:c' })]
  });
  const flat = flattenOrder(nodes);
  assert.equal(flat.length, 4, 'a node was lost to the loop');
  assert.ok(flat.some((n) => n.depth === 0), 'nothing reached the home');
});

test('flattenOrder walks depth-first and counts the children of a folder', () => {
  const nodes = orderNodes({
    folders: [cf('a'), cf('b', { parentFolderId: 'cf:a' })],
    channels: [ch('UC1', { parentFolderId: 'cf:b' }), ch('UC2')]
  });
  assert.deepEqual(flattenOrder(nodes).map((n) => [n.id, n.depth, n.children]),
    [['cf:a', 0, 1], ['cf:b', 1, 1], ['ch:UC1', 2, 0], ['ch:UC2', 0, 0]]);
});

/* ---------------- a move writes one row ---------------- */

test('a drop between two tiles writes ONE row, between its neighbours', () => {
  const rows = { folders: [cf('a'), cf('b')], channels: [ch('UC1'), ch('UC2')] };
  const plan = planMove({ nodes: orderNodes(rows), id: 'ch:UC2', beforeId: 'cf:b', now: T });
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.renumbered, false);
  assert.deepEqual(ids(siblingsOf(apply(rows, plan))), ['cf:a', 'ch:UC2', 'cf:b', 'ch:UC1']);
});

test('a drop at the start, at the end and into an empty level', () => {
  const rows = { folders: [cf('a'), cf('b')], channels: [ch('UC1')] };
  let nodes = apply(rows, planMove({ nodes: orderNodes(rows), id: 'ch:UC1', beforeId: 'cf:a', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes)), ['ch:UC1', 'cf:a', 'cf:b']);
  nodes = apply(rows, planMove({ nodes, id: 'ch:UC1', beforeId: null, now: T + 9e6 }));
  assert.deepEqual(ids(siblingsOf(nodes)), ['cf:a', 'cf:b', 'ch:UC1']);
  // the end is never behind the clock: a channel added a moment later still lands after it
  assert.ok(rows.channels[0].pos >= T + 9e6);
  nodes = apply(rows, planMove({ nodes, id: 'ch:UC1', parentId: 'cf:a', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes, 'cf:a')), ['ch:UC1']);
  assert.equal(rows.channels[0].pos, T);
});

test('dropping a tile where it already is changes nothing visible', () => {
  const rows = { folders: [cf('a'), cf('b'), cf('c')], channels: [] };
  const nodes = apply(rows, planMove({ nodes: orderNodes(rows), id: 'cf:b', beforeId: 'cf:c', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes)), ['cf:a', 'cf:b', 'cf:c']);
});

test('a used-up gap renumbers the level instead of losing the drop', () => {
  const rows = { folders: [cf('a', { pos: 10 }), cf('b', { pos: 10 }), cf('c', { pos: 50 })], channels: [] };
  const plan = planMove({ nodes: orderNodes(rows), id: 'cf:c', beforeId: 'cf:b', now: T });
  assert.equal(plan.renumbered, true);
  assert.equal(plan.writes.length, 3);
  const nodes = apply(rows, plan);
  assert.deepEqual(ids(siblingsOf(nodes)), ['cf:a', 'cf:c', 'cf:b']);
  assert.equal(nodes.find((n) => n.id === 'cf:c').pos - nodes.find((n) => n.id === 'cf:a').pos, ORDER_STEP);
});

test('forty drops into the same slot never lose the order', () => {
  const rows = { folders: [cf('a'), cf('b')], channels: [ch('UC1'), ch('UC2')] };
  let nodes = orderNodes(rows);
  for (let i = 0; i < 40; i += 1) {
    const mover = i % 2 ? 'ch:UC1' : 'ch:UC2';
    nodes = apply(rows, planMove({ nodes, id: mover, beforeId: 'cf:b', now: T }));
    const order = ids(siblingsOf(nodes));
    assert.equal(order.indexOf(mover) + 1, order.indexOf('cf:b'), `drop ${i} did not land before cf:b`);
    assert.equal(new Set(nodes.map((n) => n.pos)).size, nodes.length, `drop ${i} left two rows on one position`);
  }
});

test('an unknown anchor is refused, never guessed', () => {
  const nodes = orderNodes({ folders: [cf('a')], channels: [ch('UC1')] });
  assert.deepEqual(planMove({ nodes, id: 'ch:UC1', beforeId: 'cf:nope', now: T }), { ok: false, reason: 'no-anchor' });
  assert.equal(planMove({ nodes, id: 'ch:nope', now: T }).reason, 'unknown');
});

test('the step buttons move one place and stop at the edges', () => {
  const rows = { folders: [cf('a'), cf('b'), cf('c')], channels: [] };
  let nodes = orderNodes(rows);
  assert.equal(planStep({ nodes, id: 'cf:a', dir: 'up' }).reason, 'edge');
  assert.equal(planStep({ nodes, id: 'cf:c', dir: 'down' }).reason, 'edge');
  nodes = apply(rows, planStep({ nodes, id: 'cf:a', dir: 'down', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes)), ['cf:b', 'cf:a', 'cf:c']);
  nodes = apply(rows, planStep({ nodes, id: 'cf:a', dir: 'down', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes)), ['cf:b', 'cf:c', 'cf:a']);
  nodes = apply(rows, planStep({ nodes, id: 'cf:a', dir: 'up', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes)), ['cf:b', 'cf:a', 'cf:c']);
});

/* ---------------- nesting rules ---------------- */

test('a channel, a playlist and a hand-made folder go into a hand-made folder', () => {
  const nodes = orderNodes({
    folders: [cf('a'), cf('b')],
    channels: [ch('UC1'), ch('PL1', { kind: 'playlist' })]
  });
  for (const id of ['ch:UC1', 'pl:PL1', 'cf:b']) {
    assert.deepEqual(canNest({ nodes, id, parentId: 'cf:a' }), { ok: true }, id);
  }
  assert.deepEqual(canNest({ nodes, id: 'ch:UC1', parentId: null }), { ok: true });
});

test('what a nest refuses, and why', () => {
  const nodes = orderNodes({
    folders: [
      cf('a'), cf('b', { parentFolderId: 'cf:a' }), cf('c', { parentFolderId: 'cf:b' }),
      cf('d', { driveFolderId: 'DRIVE1' }), cf('e', { driveFolderId: 'DRIVE2', parentFolderId: 'cf:d' }),
      cf('p', { placeholder: true }), cf('z')
    ],
    channels: [ch('UC1')]
  });
  const why = (id, parentId) => canNest({ nodes, id, parentId }).reason;
  assert.equal(why('cf:a', 'cf:a'), 'self');
  assert.equal(why('cf:a', 'cf:c'), 'cycle', 'a folder went into its own grandchild');
  assert.equal(why('ch:UC1', 'cf:d'), 'target-drive');
  assert.equal(why('cf:e', 'cf:z'), 'item-drive', 'a Drive folder left the place Drive gives it');
  assert.equal(why('cf:e', null), 'item-drive');
  assert.equal(why('ch:UC1', 'cf:p'), 'target-placeholder');
  assert.equal(why('ch:UC1', 'ch:UC1'), 'self');
  assert.equal(why('cf:z', 'ch:UC1'), 'target-not-folder');
  assert.equal(why('ch:UC1', 'cf:nope'), 'no-target');
  assert.equal(why('ch:nope', 'cf:a'), 'unknown');
  // depth: a(1) > b(2) > c(3) is full — nothing nests under c
  assert.equal(MAX_FOLDER_DEPTH, 3);
  assert.equal(why('ch:UC1', 'cf:c'), 'too-deep');
  assert.deepEqual(canNest({ nodes, id: 'ch:UC1', parentId: 'cf:b' }), { ok: true });
  // …and a folder carrying a subtree counts the whole of it
  assert.equal(why('cf:a', 'cf:z'), 'too-deep', 'a three-level tree went under another folder');
  for (const r of ['item-drive', 'target-drive', 'target-placeholder', 'too-deep', 'cycle', 'self', 'no-target', 'x']) {
    assert.ok(nestRefusalText(r).length > 5, r);
  }
});

test('a Drive folder may still be REORDERED among its own siblings', () => {
  const rows = {
    folders: [cf('d', { driveFolderId: 'D0' }), cf('e', { driveFolderId: 'D1', parentFolderId: 'cf:d' }),
      cf('f', { driveFolderId: 'D2', parentFolderId: 'cf:d' })],
    channels: []
  };
  const nodes = apply(rows, planMove({ nodes: orderNodes(rows), id: 'cf:f', parentId: 'cf:d', beforeId: 'cf:e', now: T }));
  assert.deepEqual(ids(siblingsOf(nodes, 'cf:d')), ['cf:f', 'cf:e']);
});

test('nestTargets lists only the folders the item may enter', () => {
  const nodes = orderNodes({
    folders: [cf('a'), cf('b', { parentFolderId: 'cf:a' }), cf('d', { driveFolderId: 'D' })],
    channels: [ch('UC1')]
  });
  assert.deepEqual(nestTargets({ nodes, id: 'ch:UC1' }).map((t) => [t.id, t.depth]), [['cf:a', 0], ['cf:b', 1]]);
  assert.deepEqual(nestTargets({ nodes, id: 'cf:a' }).map((t) => t.id), [], 'a folder was offered its own child');
});

/* ---------------- where a drag lands ---------------- */

test('the middle of a hand-made folder row means INTO it; its edges mean beside it', () => {
  const nodes = orderNodes({ folders: [cf('a'), cf('b')], channels: [ch('UC1'), ch('UC2')] });
  assert.deepEqual(dropTarget({ nodes, dragId: 'ch:UC1', overId: 'cf:a', frac: 0.5 }),
    { parentId: 'cf:a', beforeId: null, mode: 'into' });
  assert.deepEqual(dropTarget({ nodes, dragId: 'ch:UC1', overId: 'cf:a', frac: 0.1 }),
    { parentId: null, beforeId: 'cf:a', mode: 'before' });
  assert.deepEqual(dropTarget({ nodes, dragId: 'ch:UC1', overId: 'cf:a', frac: 0.9 }),
    { parentId: null, beforeId: 'cf:b', mode: 'after' });
  // a channel row has no "into": its whole height is before / after
  assert.equal(dropTarget({ nodes, dragId: 'cf:a', overId: 'ch:UC1', frac: 0.5 }).mode, 'after');
  assert.deepEqual(dropTarget({ nodes, dragId: 'cf:a', overId: 'ch:UC2', frac: 0.9 }),
    { parentId: null, beforeId: null, mode: 'after' });
});

test('a drag never lands on itself, in its own subtree, or where the rules refuse', () => {
  const nodes = orderNodes({
    folders: [cf('a'), cf('b', { parentFolderId: 'cf:a' }), cf('d', { driveFolderId: 'D0' }),
      cf('e', { driveFolderId: 'D1', parentFolderId: 'cf:d' })],
    channels: [ch('UC1')]
  });
  assert.equal(dropTarget({ nodes, dragId: 'cf:a', overId: 'cf:a', frac: 0.5 }), null);
  assert.equal(dropTarget({ nodes, dragId: 'cf:a', overId: 'cf:b', frac: 0.1 }), null, 'a folder landed beside its own child');
  // over a Drive folder's middle: "into" is refused, so it falls back to beside it
  assert.equal(dropTarget({ nodes, dragId: 'ch:UC1', overId: 'cf:d', frac: 0.5 }).mode, 'after');
  // beside a Drive CHILD would file the channel inside the Drive tree: refused entirely
  assert.equal(dropTarget({ nodes, dragId: 'ch:UC1', overId: 'cf:e', frac: 0.1 }), null);
  assert.equal(dropTarget({ nodes, dragId: 'ch:UC1', overId: 'cf:nope', frac: 0.5 }), null);
});

/* ---------------- one tree for the lock, the search and the sweep ---------------- */

test('a channel in a folder is inside that folder\'s lock, search scope and subtree', () => {
  const folders = [cf('a'), cf('b', { parentFolderId: 'cf:a' })];
  const channels = [ch('UC1', { parentFolderId: 'cf:b' }), ch('UC2'), ch('UC3', { parentFolderId: 'cf:gone' })];
  const rows = folderTreeRows({ folders, channels });
  assert.equal(folderWithinLock('ch:UC1', 'cf:a', rows), true);
  assert.equal(folderWithinLock('ch:UC2', 'cf:a', rows), false);
  assert.equal(folderWithinLock('ch:UC3', 'cf:a', rows), false, 'a channel whose folder is gone leaked into a lock');
  assert.equal(folderWithinLock('ch:UC1', 'cf:a', folders), false, 'the guard is vacuous: the folder rows alone already contain it');
  assert.deepEqual(folderSubtreeIds('cf:a', rows).sort(), ['cf:a', 'cf:b', 'ch:UC1']);
  assert.deepEqual(folderSearchScope({ folderId: 'cf:a', customRows: rows }).sort(), ['cf:a', 'cf:b', 'ch:UC1']);
  assert.deepEqual(folderSearchScope({ folderId: 'ch:UC1', customRows: rows, locked: true }), ['ch:UC1']);
  // an un-nested channel adds no row: every reader that lists folder rows sees only folders
  assert.equal(rows.length, 3);
});

test('the home shows a nested channel tile only inside its folder', () => {
  const tiles = [
    { id: 'cf:a', parentFolderId: null }, { id: 'ch:UC1', parentFolderId: 'cf:a' },
    { id: 'ch:UC2', parentFolderId: null }, { id: 'ch:UC3', parentFolderId: 'cf:hidden' }
  ];
  // UC3's folder has no tile (empty, hidden): the channel falls back to the home, never vanishes
  assert.deepEqual(homeFolderRows(tiles).map((t) => t.id), ['cf:a', 'ch:UC2', 'ch:UC3']);
});

test('the sweep keeps a folder that holds a channel, and a folder made to stay', () => {
  const old = T - 10 * EMPTY_FOLDER_GRACE_MS;
  const folders = [
    cf('a', { createdAt: old }), cf('b', { createdAt: old }), cf('k', { createdAt: old, keepEmpty: true })
  ];
  const counts = new Map();
  assert.deepEqual(planEmptyFolderSweep({ folders, counts, now: T }), ['cf:a', 'cf:b']);
  const nested = [{ channelId: 'UC1', parentFolderId: 'cf:a' }];
  assert.deepEqual(planEmptyFolderSweep({ folders, counts, now: T, nested }), ['cf:b']);
  // an app before v1.5.0 has neither rule; the far-future birth date is what stops it there
  const legacy = (rows, now) => rows.filter((f) => !(f.createdAt && now - f.createdAt < EMPTY_FOLDER_GRACE_MS)).map((f) => f.folderId);
  assert.deepEqual(legacy([{ folderId: 'cf:k', createdAt: KEEP_FOLDER_BORN }], T), []);
  assert.deepEqual(legacy([{ folderId: 'cf:k', createdAt: KEEP_FOLDER_BORN }], T + 50 * 365 * 864e5), [], 'the stamp runs out within fifty years');
  assert.deepEqual(planEmptyFolderSweep({ folders: [cf('q', { createdAt: KEEP_FOLDER_BORN })], counts, now: T }), []);
});

/* ---------------- bulk delete ---------------- */

test('deleting a folder releases its channels; only a SELECTED channel is unsubscribed', () => {
  const nodes = orderNodes({
    folders: [cf('a'), cf('b', { parentFolderId: 'cf:a' }), cf('z')],
    channels: [ch('UC1', { parentFolderId: 'cf:a' }), ch('UC2', { parentFolderId: 'cf:b' }), ch('UC3')]
  });
  const counts = new Map([['cf:a', 2], ['cf:b', 5], ['cf:z', 9]]);
  const plan = planBulkDelete({ selected: ['cf:a', 'cf:b', 'ch:UC2', 'ch:UC3'], nodes, counts });
  assert.deepEqual(plan.folders, ['cf:a'], 'a folder inside a selected folder is not a second deletion');
  assert.deepEqual(plan.folderIds, ['cf:a', 'cf:b']);
  assert.deepEqual(plan.channels.slice().sort(), ['ch:UC2', 'ch:UC3']);
  assert.deepEqual(plan.released, ['ch:UC1'], 'an unselected channel was unsubscribed with its folder');
  assert.equal(plan.videoCount, 7);
  assert.equal(plan.needsChoice, true);
  assert.match(plan.text, /2 תיקיות יימחקו/);
  assert.match(plan.text, /7 הסרטונים שבפנים יעברו ל"סרטונים נוספים"/);
  assert.match(plan.text, /ערוץ אחד שבפנים יחזור למסך הראשי/);
  assert.match(plan.text, /המעקב אחרי 2 ערוצים ייפסק/);
  assert.match(plan.purgeText, /7 הסרטונים.*לצמיתות/);
});

test('a bulk delete of channels only asks no folder question', () => {
  const nodes = orderNodes({ folders: [cf('a')], channels: [ch('UC1'), ch('UC2')] });
  const plan = planBulkDelete({ selected: ['ch:UC1', 'ghost'], nodes, counts: { 'cf:a': 4 } });
  assert.deepEqual(plan.channels, ['ch:UC1']);
  assert.deepEqual(plan.folderIds, []);
  assert.equal(plan.needsChoice, false);
  assert.match(plan.text, /^המעקב אחרי ערוץ אחד ייפסק/);
  assert.doesNotMatch(plan.text, /תיקי/);
  assert.equal(planBulkDelete({ selected: ['ghost'], nodes }).empty, true);
  assert.equal(planBulkDelete({ selected: [], nodes }).text, '');
});

test('an empty folder is deleted without the move-or-purge question', () => {
  const nodes = orderNodes({ folders: [cf('a')], channels: [] });
  const plan = planBulkDelete({ selected: ['cf:a'], nodes, counts: new Map() });
  assert.equal(plan.needsChoice, false);
  assert.equal(plan.text, 'תיקיה אחת תימחק.');
});

/* ---------------- the home tiles ---------------- */

test('the home keeps the three views on top, the parent\'s order in the middle, the rest below', () => {
  const tiles = [
    { id: 'new', isNew: true, count: 1, pos: 99 }, { id: 'recent', isRecent: true, count: 1 },
    { id: 'cf:a', custom: true, count: 2, pos: 30 }, { id: 'ch:UC1', count: 5, pos: 10 },
    { id: 'pl:PL1', count: 5, pos: 20 }, { id: 'grp:UC9', count: 2 }, { id: 'sheet', count: 4 }
  ];
  assert.deepEqual(settleHomeTiles(tiles).map((t) => t.id),
    ['new', 'recent', 'ch:UC1', 'pl:PL1', 'cf:a', 'grp:UC9', 'sheet']);
});

test('a folder is shown when it holds videos or anything that is shown — recursively', () => {
  const tiles = [
    { id: 'cf:a', custom: true, count: 0, pos: 1 },                           // holds only cf:b
    { id: 'cf:b', custom: true, count: 0, pos: 2, parentFolderId: 'cf:a' },   // holds only a channel
    { id: 'ch:UC1', count: 3, pos: 3, parentFolderId: 'cf:b' },
    { id: 'cf:e', custom: true, count: 0, pos: 4 },                           // holds only an empty folder
    { id: 'cf:f', custom: true, count: 0, pos: 5, parentFolderId: 'cf:e' },
    { id: 'cf:v', custom: true, count: 7, pos: 6 }
  ];
  const out = settleHomeTiles(tiles);
  assert.deepEqual(out.map((t) => t.id), ['cf:a', 'cf:b', 'ch:UC1', 'cf:v']);
  assert.equal(out.find((t) => t.id === 'cf:a').children, 1);
  assert.equal(out.find((t) => t.id === 'cf:b').children, 1, 'a channel in a folder does not count as its content');
  assert.equal(out.find((t) => t.id === 'cf:v').children, 0);
});

test('a loop between folder tiles hides them instead of hanging the home', () => {
  const tiles = [
    { id: 'cf:a', custom: true, count: 0, pos: 1, parentFolderId: 'cf:b' },
    { id: 'cf:b', custom: true, count: 0, pos: 2, parentFolderId: 'cf:a' },
    { id: 'ch:UC1', count: 1, pos: 3 }
  ];
  assert.deepEqual(settleHomeTiles(tiles).map((t) => t.id), ['ch:UC1']);
});

test('order fields read from a file are validated, never followed blindly', () => {
  assert.deepEqual(cleanOrderFields({ channelId: 'UC1', pos: 5, parentFolderId: 'cf:a' }),
    { channelId: 'UC1', pos: 5, parentFolderId: 'cf:a' });
  assert.deepEqual(cleanOrderFields({ channelId: 'UC1', pos: '5', parentFolderId: 'ch:UC2' }), { channelId: 'UC1' });
  assert.deepEqual(cleanOrderFields({ channelId: 'UC1', pos: NaN, parentFolderId: { a: 1 } }), { channelId: 'UC1' });
  assert.deepEqual(cleanOrderFields({ folderId: 'cf:a', parentFolderId: 'cf:a' }, 'cf:a'), { folderId: 'cf:a' });
});
