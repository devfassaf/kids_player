// v1.5.0 — the "תיקיות וסדר" tab as WIRED: what node cannot run. Source guards, the same shape
// as the other *-wiring files, each proven red on a planted regression when it was written.
//
// What is pinned: the pure half imports nothing; the tab imports only the pure half and the
// DOM helpers and never touches the database; the home is ordered and its folders settled by
// the pure function; every ancestry test and the search scope read the tree that knows about
// nested channels; the sweep is told about them; a move patches rows as they are now and
// stamps the receiving folder; a bulk delete keeps the tombstones; and the order fields
// survive a snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const strip = (b) => b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const APP = strip(read('www/js/app.js'));
const LOGIC = strip(read('www/js/orderlogic.js'));
const PANEL = strip(read('www/js/ui/orderpanel.js'));
const DB = strip(read('www/js/db.js'));
const SNAP = strip(read('www/js/snapshot.js'));
const HTML = read('www/index.html');
const CSS = read('www/css/styles.css');
const importsOf = (src) => [...src.matchAll(/^import\s+(?:[^;'"]*?\sfrom\s+)?'([^']+)';/gm)].map((m) => m[1]);

/** The text of a top-level function, from its header to the next top-level declaration. */
function fnSlice(src, header) {
  const at = src.indexOf(header);
  assert.ok(at >= 0, 'lost ' + header + ' — re-anchor this guard');
  const rest = src.slice(at + header.length);
  const end = rest.search(/\n(?:export )?(?:async )?function |\nlet |\nconst /);
  return src.slice(at, at + header.length + (end < 0 ? rest.length : end));
}

test('the pure half imports nothing, and the tab reaches the data only through deps', () => {
  assert.deepEqual(importsOf(LOGIC), []);
  assert.deepEqual(importsOf(PANEL).sort(), ['../orderlogic.js', './dom.js']);
  assert.doesNotMatch(PANEL, /innerHTML|indexedDB|from '\.\.\/db\.js'/, 'the tab writes markup or reads the database itself');
});

test('the tab exists, sits after "מקורות", and the old list is gone from the sources tab', () => {
  assert.match(HTML, /id="tab-sources"[^\n]*\n\s*<button id="tab-order" class="mode-btn" type="button">תיקיות וסדר<\/button>/);
  assert.match(HTML, /<div id="panel-order" class="panel hidden"><\/div>/);
  assert.doesNotMatch(HTML, /id="folders-list"|id="folder-new"/, 'two folder lists: the sources tab still carries the old one');
  assert.match(HTML, /id="folders-goto"/);
  assert.match(APP, /\$\('folders-goto'\)\.addEventListener\('click', \(\) => setParentTab\('order'\)\)/);
  assert.match(fnSlice(APP, 'function setParentTab('), /name === 'order'\) refreshFoldersList\(\)/,
    'opening the tab does not paint it');
});

test('the drag starts on the handle only — the list still scrolls under a thumb', () => {
  assert.match(CSS, /\.ord-grip \{[^}]*touch-action: none/);
  const others = CSS.split('\n').filter((l) => /^\.ord-/.test(l) && !/^\.ord-grip/.test(l)).join('\n');
  assert.doesNotMatch(others, /touch-action/, 'a second touch-action in the list: a row that cannot be scrolled past');
  assert.match(PANEL, /grip\.addEventListener\('pointerdown'/);
  assert.doesNotMatch(PANEL, /li\.addEventListener\('pointerdown'/, 'the whole row starts a drag');
  // a TV remote cannot drag: every place a drag reaches has a button
  for (const b of ["dir: 'up'", "dir: 'down'", 'nestTargets(', 'parentId: null, beforeId: null']) {
    assert.ok(PANEL.includes(b), 'the tab lost a button path: ' + b);
  }
});

test('the home is ordered and its folders settled by the pure function', () => {
  const build = fnSlice(APP, 'async function buildFolders(');
  assert.match(build, /settleHomeTiles\(out\)/, 'the home ignores the parent\'s order');
  assert.match(build, /pos: folderPos\(cf\)/);
  assert.match(build, /pos: channelPos\(lc\)/);
  assert.match(build, /cfIds\.has\(lc\.parentFolderId\) \? lc\.parentFolderId : null/,
    'a channel follows a parent that is not a folder row');
  assert.equal((build.match(/\.\.\.placeOf\(/g) || []).length, 2, 'a channel tile is built without its place');
  // settled BEFORE the legacy "mine" tile is appended and before anything is published
  assert.ok(build.indexOf('settleHomeTiles(out)') < build.indexOf("'mine'"));
});

test('every ancestry test, and the search, walk the tree that knows nested channels', () => {
  assert.doesNotMatch(APP, /folderWithinLock\([^)]*customFolderRows\)/,
    'a lock test reads the folder rows alone — a channel inside the locked folder is refused');
  assert.equal((APP.match(/folderWithinLock\([^)]*lockTreeRows\)/g) || []).length, 5);
  const build = fnSlice(APP, 'async function buildFolders(');
  assert.match(build, /treeRows = folderTreeRows\(\{ folders: cfRows, channels: libChannels \}\)/);
  assert.match(build, /lockTreeRows = treeRows;/);
  assert.match(build, /lockTreeRows = cache\.lockTreeRows;/, 'a cache hit leaves the lock walking a stale tree');
  assert.match(build, /lockTreeRows: treeRows/);
  assert.match(fnSlice(APP, 'async function buildFolderSearchIndex('), /customRows = libScope \? folderTreeRows\(/);
});

test('the sweep is told which folders hold channels', () => {
  const sweep = fnSlice(APP, 'async function sweepEmptyFolders(');
  assert.match(sweep, /nested = await db\.listLibraryChannels\(scope\)/);
  assert.match(sweep, /planEmptyFolderSweep\(\{ folders: rows, counts, nested \}\)/,
    'a folder holding only channels is swept on every device');
});

test('a move patches rows as they are now, and stamps the folder that receives', () => {
  const apply = fnSlice(APP, 'async function applyOrderPlan(');
  assert.match(apply, /db\.updateCustomFolder\(scope, w\.id, patch\)/);
  assert.match(apply, /db\.updateLibraryChannel\(scope, w\.id\.slice\(3\), patch\)/);
  assert.doesNotMatch(apply, /putLibraryChannel|putCustomFolder/, 'a move writes a snapshot of a row over the row');
  assert.match(apply, /keepFolderWhileEmpty\(scope, parent\)/, 'an older app sweeps the folder a channel was just filed in');
  assert.match(fnSlice(APP, 'async function keepFolderWhileEmpty('), /keepEmpty: true, createdAt: KEEP_FOLDER_BORN/);
  const upd = fnSlice(DB, 'export async function updateLibraryChannel(');
  assert.match(upd, /if \(!cur\) \{ resolve\(null\); return; \}/, 'a patch re-creates a subscription deleted meanwhile');
  assert.match(upd, /updatedAt: Date\.now\(\)/, 'the change never wins on another device');
  assert.match(fnSlice(APP, 'async function newFolderFromOrderTab('), /if \(!before\.has\(fid\)\) await keepFolderWhileEmpty\(/,
    'a folder made in the tab is swept after ten minutes');
});

test('a bulk delete asks once, keeps every tombstone, and unsubscribes only what was ticked', () => {
  const del = fnSlice(APP, 'async function deleteFromOrderTab(');
  assert.match(del, /planBulkDelete\(\{ selected: ids, nodes, counts: data\.counts \}\)/);
  assert.match(del, /for \(const id of plan\.folderIds\) await db\.moveFolderVideos\(scope, id, 'sheet'\)/);
  assert.match(del, /deleteVideosWithTombstones\(/);
  assert.match(del, /for \(const id of plan\.folderIds\.slice\(\)\.reverse\(\)\) await db\.deleteCustomFolder\(scope, id\)/);
  assert.doesNotMatch(del, /tombstone: false/);
  assert.match(del, /for \(const id of plan\.channels\) await removeSubscription\(/);
  assert.doesNotMatch(del, /of plan\.released/, 'a channel that only sat in a folder is unsubscribed or rewritten');
  // the purge needs its own second yes, after the first question
  assert.ok(del.indexOf("answer === 'third'") < del.indexOf('plan.purgeText'));
  assert.match(del, /if \(!\(await confirmKid\(\{[^}]*plan\.purgeText[^}]*\}\)\)\) return false;/);
});

test('renaming a channel writes a display name and nothing else', () => {
  const ren = fnSlice(APP, 'async function renameFromOrderTab(');
  assert.match(ren, /if \(raw == null\) return;/, 'a cancelled prompt wipes the name');
  assert.match(ren, /db\.updateLibraryChannel\(libScope, lc\.channelId, \{ titleOverride: next \}\)/);
});

test('the order fields survive a snapshot, validated', () => {
  assert.match(SNAP, /putLibraryChannel\(\{ \.\.\.cleanOrderFields\(lc\), libraryId: lib \}\)/,
    'a snapshot\'s position and parent are written unchecked');
  const at = SNAP.indexOf('for (const row of Array.isArray(snap.customFolders)');
  const body = SNAP.slice(at, SNAP.indexOf('const remoteTombs', at));
  assert.match(body, /typeof row\.pos === 'number' && Number\.isFinite\(row\.pos\) \? \{ pos: row\.pos \}/);
  assert.match(body, /row\.keepEmpty === true \? \{ keepEmpty: true \}/);
});
