// A Drive folder travels in the links list as ONE line only while nothing in the profile was set aside.
//
// The folder line re-imports the WHOLE tree from Drive (app.importDriveFolder), so a file the
// parent set aside would come back on the other device: a parked file (rejected or pending) has
// no tombstone to stop it, and a deleted file's tombstone names no folder. Neither can say which
// Drive tree the file is in — a parked file's home may be the loose list — so either one HOLDS
// EVERY TREE of the profile: no folder line, and every live song keeps its own line. These tests
// pin that, that the deleted keys reach the export from BOTH scopes in any list shape, and that a
// links import fills ITS profile (the source-level checks read app.js, which is DOM and cannot
// run under node).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeLinksFile, driveFolderExportPlan } from '../www/js/linksfile.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const AT = Date.parse('2026-12-25T09:00:00');
const ROOT_DRIVE = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const OTHER_DRIVE = '1OtherFolderAbCdEfGhIjKlMnOpQrS';
const LIVE_IN_ROOT = '1LiveInRootAAAAAAAAAAAAAAAAAAAA';
const LIVE_IN_OTHER = '1LiveInOtherBBBBBBBBBBBBBBBBBBBB';
const PARKED_IN_ROOT = '1ParkedInRootCCCCCCCCCCCCCCCCCCC';
const GONE_FROM_ROOT = '1GoneFromRootDDDDDDDDDDDDDDDDDDD';

const driveFile = (driveId, folderId, over = {}) => ({
  key: 'file:drive:' + driveId, type: 'file', id: null, driveId,
  url: `https://drive.google.com/uc?export=download&id=${driveId}`,
  srcUrl: `https://drive.google.com/file/d/${driveId}/view`,
  title: 'קובץ ' + driveId.slice(-4), state: 'live', folderId, channelId: null, sortKey: 50, ...over
});
// both live songs were seen by the walk of their own tree (the stamp collectLinksExport sets)
const liveRoot = () => driveFile(LIVE_IN_ROOT, 'cf:1', { driveWalk: { [ROOT_DRIVE]: ROOT_DRIVE } });
const liveOther = () => driveFile(LIVE_IN_OTHER, 'cf:2', { driveWalk: { [OTHER_DRIVE]: OTHER_DRIVE } });
const FOLDERS = [
  { folderId: 'cf:1', title: 'שירים', driveFolderId: ROOT_DRIVE, driveRootId: null },
  { folderId: 'cf:2', title: 'אחר', driveFolderId: OTHER_DRIVE, driveRootId: null }
];
const linesOf = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
const heldEverything = (out) => {
  const lines = linesOf(out.text);
  assert.ok(!lines.some((l) => l.includes(ROOT_DRIVE) || l.includes(OTHER_DRIVE)), 'a folder line survived');
  assert.ok(out.text.includes(LIVE_IN_ROOT) && out.text.includes(LIVE_IN_OTHER), 'a live song lost its own line');
};

test('a PARKED Drive file holds EVERY tree: no folder line at all, every live song keeps its own, the parked one never travels', () => {
  const videos = [liveRoot(), driveFile(PARKED_IN_ROOT, '~rejected', { state: 'rejected', homeFolderId: 'cf:1' }), liveOther()];
  const out = serializeLinksFile({ videos, folders: FOLDERS, exportedAt: AT });
  heldEverything(out);
  assert.ok(!out.text.includes(PARKED_IN_ROOT), 'a parked (rejected) song travelled in the list');
  assert.equal(out.counts.folders, 0);
});

test('a parked Drive file whose home is OUTSIDE every tree still holds every tree (it may be in any of them on Drive)', () => {
  // the reviewer's case: a sub-folder deleted with "keep the videos" re-homes a rejected file to
  // the loose list, and holding only the tree its home names held nothing — the walk on the other
  // device then added the rejected file LIVE.
  for (const home of ['sheet', 'cf:deleted', undefined]) {
    const parked = driveFile(PARKED_IN_ROOT, '~rejected', { state: 'rejected', homeFolderId: home });
    const plan = driveFolderExportPlan(FOLDERS, [liveRoot(), liveOther(), parked], []);
    assert.deepEqual(plan.roots, [], `home ${home}: a tree kept its line`);
    assert.equal(plan.coveredKeys.size, 0, `home ${home}: a song is still covered by a line that is not written`);
  }
  // a PENDING one too — it has not been decided, and the walk would add it live
  const pending = driveFile(PARKED_IN_ROOT, '~pending', { state: 'pending', homeFolderId: 'cf:2' });
  heldEverything(serializeLinksFile({ videos: [liveRoot(), liveOther(), pending], folders: FOLDERS, exportedAt: AT }));
  // a parked YouTube video is not on Drive: no walk can bring it, so it holds nothing
  const ytParked = { key: 'yt:dQw4w9WgXcQ', type: 'youtube', id: 'dQw4w9WgXcQ', state: 'rejected', folderId: '~rejected', homeFolderId: 'cf:1' };
  assert.equal(driveFolderExportPlan(FOLDERS, [liveRoot(), ytParked], []).roots.length, 2);
});

test('a DELETED Drive file (a deny key) holds EVERY tree: no folder line, every live song keeps its own', () => {
  const videos = [liveRoot(), liveOther()];
  const denied = ['file:drive:' + GONE_FROM_ROOT];
  assert.deepEqual(driveFolderExportPlan(FOLDERS, videos, denied).roots, []);
  const out = serializeLinksFile({ videos, folders: FOLDERS, denied, exportedAt: AT });
  heldEverything(out);
  assert.ok(!out.text.includes(GONE_FROM_ROOT), 'a deleted song travelled');
});

test('the deleted keys hold in ANY list shape — a Set (db.loadDenySet) or a Map must never fail open', () => {
  const videos = [liveRoot(), liveOther()];
  const key = 'file:drive:' + GONE_FROM_ROOT;
  const shapes = [() => new Set([key]), () => new Map([[key, { at: 1 }]]), () => [key][Symbol.iterator]()];
  for (const make of shapes) {
    assert.deepEqual(driveFolderExportPlan(FOLDERS, videos, make()).roots, [], `${make().constructor.name}: a held tree got a line`);
    heldEverything(serializeLinksFile({ videos, folders: FOLDERS, denied: make(), exportedAt: AT }));
  }
  // a value that is there but is not a list cannot be read: unreadable is never empty
  for (const junk of [{ [key]: true }, 7, 'file:drive:x']) {
    assert.deepEqual(driveFolderExportPlan(FOLDERS, videos, junk).roots, [], `${typeof junk}: an unreadable deny list read as empty`);
  }
  // absent is empty
  assert.equal(driveFolderExportPlan(FOLDERS, videos, null).roots.length, 2);
  assert.equal(driveFolderExportPlan(FOLDERS, videos).roots.length, 2);
});

test('a deny key that is not a Drive file holds nothing', () => {
  const plan = driveFolderExportPlan(FOLDERS, [liveRoot()], new Set(['yt:dQw4w9WgXcQ']));
  assert.equal(plan.roots.length, 2);
});

test('a clean library keeps every tree, and only the live songs its walks saw are covered', () => {
  const plan = driveFolderExportPlan(FOLDERS, [liveRoot(), liveOther(), driveFile('1NeverWalkedEEEEEEEEEEEEEEEEEEE', 'cf:1')], []);
  assert.deepEqual(plan.roots.map((r) => r.driveFolderId).sort(), [OTHER_DRIVE, ROOT_DRIVE].sort());
  assert.deepEqual([...plan.coveredKeys].sort(), ['file:drive:' + LIVE_IN_OTHER, 'file:drive:' + LIVE_IN_ROOT].sort());
});

test('collectLinksExport reads the deleted keys from BOTH scopes; app.js sends them with the export parts', () => {
  const lf = readFileSync(join(ROOT, 'www/js/linksfile.js'), 'utf8');
  assert.ok(lf.includes('for (const s of scopes) for (const k of await db.loadDenySet(s)) denied.add(k);'),
    'the deleted keys are not read from every scope the export reads');
  assert.ok(lf.includes('return { subscriptions, channelMeta, videos, folders, denied: [...denied] };'),
    'collectLinksExport does not return the deleted keys');
  const app = readFileSync(join(ROOT, 'www/js/app.js'), 'utf8');
  assert.ok(app.includes('const { subscriptions, channelMeta, videos, folders, denied } = await lf.collectLinksExport(prof.id);'),
    'buildLinksExport drops the deleted keys');
  assert.ok(app.includes("parts.push({ profileName: prof.name || '', subscriptions, channelMeta, videos, folders, denied });"),
    'the export part does not carry the deleted keys');
});

test('importDriveFolder fills the profile it was given: its deny sets, its un-deny; a links import names its target', () => {
  const app = readFileSync(join(ROOT, 'www/js/app.js'), 'utf8');
  const start = app.indexOf('async function importDriveFolder(');
  assert.ok(start >= 0, 'importDriveFolder is gone');
  const fnBody = app.slice(start, app.indexOf('\n}\n', start));
  assert.ok(fnBody.includes('profileId = activeProfileId'), 'the walk has no profile of its own');
  assert.ok(fnBody.includes('const ownScopes = [...new Set([scope, profileId ? db.profScope(profileId) : null])].filter(Boolean);'),
    "the deny sets are not the filled profile's");
  assert.ok(!fnBody.includes('db.profScope(activeProfileId)'),
    'a links import into another profile un-denies the OPEN profile');
  assert.ok(!fnBody.includes('db.loadDenySet(scope)'), 'the walk reads only the library scope\'s deny set');
  assert.ok(fnBody.includes('for (const sc of ownScopes) await db.unDeny(sc, key);'),
    'the un-deny does not use the filled profile');
  assert.ok(fnBody.split('await denyNow()').length - 1 >= 2,
    'the first plan and the re-plan must read the same deny set');
  assert.match(app, /importDriveFolder\(t\.scope, w\.folder\.driveFolderId, \{\s*first: true, profileId: t\.profileId,/,
    'a links import does not name its target profile for its folder lines');
});
