// links-moved-song.test.mjs — v1.3.1 review item 5: a song moved between two folders of ONE Drive tree.
//
// A links export names a Drive folder tree by one line, and the file is covered by that line only
// when the import's walk of the tree would bring it back to where it lives NOW. v1.3.0 asked only
// whether the walk saw the file somewhere in the tree, so a song moved from A to B (both in the
// tree) was covered, and the import put it back in A. The rule is the home folder's own Drive
// id: the walk must have seen the file in THAT folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driveFolderExportPlan } from '../www/js/linksfile.js';

// Drive ids are 33 letters and digits here, which the link recogniser accepts.
const did = (name) => ('D' + name).padEnd(33, 'x');

const folders = [
  { folderId: 'fRoot', driveFolderId: did('root'), title: 'שירים' },
  { folderId: 'fA', driveFolderId: did('a'), driveRootId: did('root'), title: 'א' },
  { folderId: 'fB', driveFolderId: did('b'), driveRootId: did('root'), title: 'ב' }
];
// a Drive file record; `seen` is the Drive folder THIS device's last walk of the tree saw it in
const song = (key, folderId, seen) => ({
  key, type: 'file', driveId: 'F' + key.padEnd(32, 'x'), folderId, state: 'live',
  driveWalk: { [did('root')]: seen }
});

test('a song whose walk saw it in its CURRENT folder is covered by the folder line (the normal case)', () => {
  const plan = driveFolderExportPlan(folders, [song('k1', 'fA', did('a'))], []);
  assert.ok(plan.roots.some((r) => r.driveFolderId === did('root')), 'the tree is exported as one line');
  assert.ok(plan.coveredKeys.has('k1'), 'a song the walk would bring back where it is is covered');
});

test('a song moved from one folder of the tree to another is NOT covered: its own line keeps it where the parent put it', () => {
  // the walk saw it in A before the parent moved it to B
  const plan = driveFolderExportPlan(folders, [song('k2', 'fB', did('a'))], []);
  assert.ok(!plan.coveredKeys.has('k2'), 'the folder line would walk it back into A — the song must keep its own line');
});

test('a song moved and then walked again is covered in its new folder', () => {
  const plan = driveFolderExportPlan(folders, [song('k3', 'fB', did('b'))], []);
  assert.ok(plan.coveredKeys.has('k3'), 'once the walk has seen it in B, the line brings it back to B');
});

test('a song in the tree\'s own root folder is covered by its walk there', () => {
  const plan = driveFolderExportPlan(folders, [song('k4', 'fRoot', did('root'))], []);
  assert.ok(plan.coveredKeys.has('k4'));
});
