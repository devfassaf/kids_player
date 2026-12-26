// A Drive folder travels in the links list as ONE link, not one line per song.
//
// A 751-song collection imported from Drive exported as ~75K characters, and WhatsApp cuts a
// message at ~65K. The tree is re-imported from its folder link (app.importDriveFolder, the
// same walk as pasting that link), so the list needs one line for it. These tests pin the
// export (which rows produce a line, which songs it covers — only those the walk of that tree
// SAW there, v1.3.0), the device-local walk stamp, the round trip into a FOLDER entry (not an
// invalid line), the byte-identity of a list with no Drive folders, the multi-profile sections,
// the import's bounds and its ONE denied question, the sentences, and the app wiring
// (source-level: app.js is DOM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  serializeLinksFile, serializeLinksExport, parseLinksFile, parseSourceRows,
  driveFolderExportPlan, canonicalLinkFor, driveWalkMetaKey, driveWalkRecord, annotateDriveWalks,
  planLinksFolderWalks, driveTreeFileCount, listLinksFolderWalks, linksDeniedHits, walkLinksFolders
} from '../www/js/linksfile.js';
import {
  linksImportConfirm, linksImportOutcome, linksSectionsConfirm, linksSectionsOutcome,
  linksExportOutcome, linksCopyOutcome, planDriveTreeImport, refileEligible, planDriveRefile,
  LINKS_FOLDER_IMPORT_MAX, LINKS_FOLDER_FILES_MAX
} from '../www/js/plan.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const AT = Date.parse('2026-12-25T09:00:00');

const ROOT_DRIVE = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const SUB_DRIVE = '1SubFolderAbCdEfGhIjKlMnOpQrStUv';
const ORPHAN_DRIVE = '1OrphanTreeAbCdEfGhIjKlMnOpQrStU';
const OTHER_TREE = '1OtherTreeRootAbCdEfGhIjKlMnOpQ';
const VID_A = 'dQw4w9WgXcQ';
const CH_A = 'UCbCmjCuTUZos6Inko4u57UQ';

const folderLink = (id) => 'https://drive.google.com/drive/folders/' + id;

const yt = (id, over = {}) => ({
  key: 'yt:' + id, type: 'youtube', id, srcUrl: 'https://www.youtube.com/watch?v=' + id,
  title: 'שיר ' + id, state: 'live', folderId: 'sheet', channelId: null, sortKey: 100, ...over
});
const driveFile = (driveId, folderId, over = {}) => ({
  key: 'file:drive:' + driveId, type: 'file', id: null, driveId,
  url: `https://drive.google.com/uc?export=download&id=${driveId}`,
  srcUrl: `https://drive.google.com/file/d/${driveId}/view`,
  title: 'קובץ ' + driveId.slice(-4), state: 'live', folderId, channelId: null, sortKey: 50, ...over
});
// the in-memory stamp collectLinksExport sets: the walk of `root` saw the file in `seenIn`
const seen = (root, seenIn) => ({ driveWalk: { [root]: seenIn } });

// One Drive tree (root + a sub-folder), one tree whose ROOT row is gone, one plain folder.
const FOLDERS = [
  { folderId: 'cf:1', title: 'שירי ילדים, אוסף', driveFolderId: ROOT_DRIVE, driveRootId: null },
  { folderId: 'cf:2', title: 'חלק ב', driveFolderId: SUB_DRIVE, driveRootId: ROOT_DRIVE, parentFolderId: 'cf:1' },
  { folderId: 'cf:3', title: 'יתום', driveFolderId: '1OrphanChildAbCdEfGhIjKlMnOpQrS', driveRootId: ORPHAN_DRIVE },
  { folderId: 'cf:4', title: 'תיקיה רגילה', driveFolderId: null, driveRootId: null }
];
const VIDEOS = [
  driveFile('1FileInRootAAAAAAAAAAAAAAAAAAAAAA', 'cf:1', seen(ROOT_DRIVE, ROOT_DRIVE)),
  driveFile('1FileInSubBBBBBBBBBBBBBBBBBBBBBBBB', 'cf:2', seen(ROOT_DRIVE, SUB_DRIVE)),
  driveFile('1FileInOrphanCCCCCCCCCCCCCCCCCCCCC', 'cf:3', seen(ORPHAN_DRIVE, '1OrphanChildAbCdEfGhIjKlMnOpQrS')),
  driveFile('1FileInPlainDDDDDDDDDDDDDDDDDDDDDD', 'cf:4'),
  yt(VID_A, { folderId: 'cf:1' }) // a YouTube video the parent moved INTO the Drive folder
];

/* ==================== export ==================== */

test('a Drive ROOT row gives ONE folder line; the songs its walk saw are omitted, everything else stays', () => {
  const out = serializeLinksFile({ videos: VIDEOS, folders: FOLDERS, exportedAt: AT });
  const body = out.lines.filter((l) => !l.startsWith('#'));
  const folderLines = body.filter((l) => l.includes('/drive/folders/'));
  assert.deepEqual(folderLines, [`${folderLink(ROOT_DRIVE)} ,"שירי ילדים, אוסף"`],
    'exactly one line for the root, with the " ," convention and a quoted title');
  assert.equal(out.counts.folders, 1);
  // the root's own song AND the sub-folder's song are covered by the folder line
  assert.ok(!out.text.includes('1FileInRootAAAA'), 'a song in the root folder still has its own line');
  assert.ok(!out.text.includes('1FileInSubBBBB'), 'a song in a sub-folder of the tree still has its own line');
  // not covered: the orphan tree (no root row), the plain folder, a non-Drive record
  assert.ok(out.text.includes('1FileInOrphanCCCC'), 'a tree whose root row is missing lost its songs');
  assert.ok(out.text.includes('1FileInPlainDDDD'), 'a non-Drive folder lost its songs');
  assert.ok(out.text.includes('watch?v=' + VID_A), 'a YouTube video inside the Drive folder lost its line');
  assert.equal(folderLines.length, 1, 'the orphan tree or the plain folder produced a folder line');
  assert.equal(out.counts.videos, 3);
});

test('a file sitting in the tree is NOT covered unless the walk of THAT tree saw it in one of the tree\'s Drive folders', () => {
  // finding: coverage used to be "it sits in a folder of the tree". These all sit there, and no
  // walk of the folder link would bring any of them to the other device.
  const folders = [
    FOLDERS[0], FOLDERS[1],
    { folderId: 'cf:9', title: 'עץ אחר', driveFolderId: OTHER_TREE, driveRootId: null }
  ];
  const id = (s) => ('1' + s + 'x'.repeat(40)).slice(0, 33);
  const videos = [
    driveFile(id('Pasted'), 'cf:1'), // pasted singly into a Drive-imported folder: no walk saw it
    driveFile(id('MovedIn'), 'cf:2', seen(OTHER_TREE, OTHER_TREE)), // moved here from another tree
    driveFile(id('Foreign'), 'cf:1', seen(ROOT_DRIVE, '1NotAFolderOfThisTreeAbCdEfGhIjK')), // the walk saw it elsewhere
    driveFile(id('Loose'), 'sheet', seen(ROOT_DRIVE, ROOT_DRIVE)), // the parent moved it out
    driveFile(id('Junk'), 'cf:1', { driveWalk: { [ROOT_DRIVE]: 42 } }),
    driveFile(id('Proto'), 'cf:1', { driveWalk: Object.create({ [ROOT_DRIVE]: ROOT_DRIVE }) }),
    driveFile(id('Good'), 'cf:2', seen(ROOT_DRIVE, SUB_DRIVE)),
    driveFile(id('Other'), 'cf:9', seen(OTHER_TREE, OTHER_TREE))
  ];
  const plan = driveFolderExportPlan(folders, videos, []);
  assert.deepEqual(plan.roots.map((r) => r.driveFolderId).sort(), [OTHER_TREE, ROOT_DRIVE].sort());
  assert.deepEqual([...plan.coveredKeys].sort(), ['file:drive:' + id('Good'), 'file:drive:' + id('Other')].sort());
  const text = serializeLinksFile({ videos, folders, exportedAt: AT }).text;
  for (const k of ['Pasted', 'MovedIn', 'Foreign', 'Loose', 'Junk', 'Proto']) {
    assert.ok(text.includes(id(k)), `${k}: a file no walk of its tree would bring lost its own line`);
  }
  assert.ok(!text.includes(id('Good')) && !text.includes(id('Other')), 'a walked file still has its own line');
});

test('driveFolderExportPlan: placeholders count, duplicates give one line, junk ids give none', () => {
  const plan = driveFolderExportPlan([
    { folderId: 'cf:p', title: 'ניחוש', driveFolderId: ROOT_DRIVE, driveRootId: null, placeholder: true },
    { folderId: 'cf:r', title: 'השם האמיתי', driveFolderId: ROOT_DRIVE, driveRootId: null },
    { folderId: 'cf:bad', title: 'x', driveFolderId: 'a/b', driveRootId: null },
    null, {}
  ], [
    driveFile('1InPlaceholderAAAAAAAAAAAAAAAAAAA', 'cf:p', seen(ROOT_DRIVE, ROOT_DRIVE)),
    driveFile('1InRealRowBBBBBBBBBBBBBBBBBBBBBBB', 'cf:r', seen(ROOT_DRIVE, ROOT_DRIVE))
  ]);
  assert.deepEqual(plan.roots, [{ driveFolderId: ROOT_DRIVE, title: 'השם האמיתי' }]);
  // both rows of the one Drive folder are its tree
  assert.deepEqual([...plan.coveredKeys].sort(),
    ['file:drive:1InPlaceholderAAAAAAAAAAAAAAAAAAA', 'file:drive:1InRealRowBBBBBBBBBBBBBBBBBBBBBBB']);
  // a placeholder ALONE still exports — it keeps the original Drive id
  const only = driveFolderExportPlan([{ folderId: 'cf:p', title: 'ניחוש', driveFolderId: ROOT_DRIVE, driveRootId: null, placeholder: true }]);
  assert.equal(only.roots.length, 1);
  assert.deepEqual(driveFolderExportPlan(null), { roots: [], coveredKeys: new Set() });
  assert.equal(canonicalLinkFor({ kind: 'drivefolder', driveFolderId: ROOT_DRIVE }), folderLink(ROOT_DRIVE));
  assert.equal(canonicalLinkFor({ kind: 'drivefolder', driveFolderId: 'x' }), null);
});

test('a list with NO Drive folder is byte-identical to the list before folders existed', () => {
  const subscriptions = [{ channelId: CH_A, kind: 'channel', autoApprove: true, titleOverride: 'ערוץ' }];
  const videos = [yt(VID_A), driveFile('1FileInPlainDDDDDDDDDDDDDDDDDDDDDD', 'cf:4')];
  const before = serializeLinksExport({ profiles: [{ profileName: 'נועם', subscriptions, videos }], exportedAt: AT, appVersion: '1.3.0' });
  const plain = serializeLinksExport({
    profiles: [{ profileName: 'נועם', subscriptions, videos, folders: [FOLDERS[3]] }], exportedAt: AT, appVersion: '1.3.0'
  });
  // The exact text the module wrote BEFORE Drive folders existed (generated by that version).
  const OLD = '# הסרטונים שלי — רשימת לינקים\n# פרופיל: נועם\n'
    + '# יוצא בתאריך: 2026-12-25 · גרסת אפליקציה: 1.3.0 · פורמט: 1\n'
    + '# שורה אחת = לינק אחד. אפשר גם: לינק,שם להצגה,auto|manual\n'
    + '# עמודה שלישית רלוונטית רק לערוץ או לרשימת השמעה: manual = ממתין לאישור, auto = נכנס ישר\n'
    + '# שורה שמתחילה ב-# היא הערה והאפליקציה מדלגת עליה\n'
    + 'https://www.youtube.com/channel/UCbCmjCuTUZos6Inko4u57UQ ,ערוץ,auto\n'
    + 'https://www.youtube.com/watch?v=dQw4w9WgXcQ ,שיר dQw4w9WgXcQ\n'
    + 'https://drive.google.com/file/d/1FileInPlainDDDDDDDDDDDDDDDDDDDDDD/view ,קובץ DDDD\n';
  assert.equal(before.text, OLD, 'a list with no folders changed');
  assert.equal(plain.text, OLD, 'a non-Drive custom folder changed the list');
  assert.equal(before.counts.folders, 0);
  // and the sentences built from those counts are the old ones exactly
  assert.equal(linksCopyOutcome({ how: 'native', counts: before.counts, chars: 100 }).text,
    'הרשימה הועתקה ✅ (3 לינקים) — עכשיו פתחו וואטסאפ או מייל, לחצו לחיצה ארוכה בתיבת ההודעה ובחרו "הדבק".');
});

test('multi-profile: every section carries its OWN folder lines', () => {
  const other = '1OtherKidsTreeAbCdEfGhIjKlMnOpQr';
  const out = serializeLinksExport({
    profiles: [
      { profileName: 'נועם', videos: VIDEOS, folders: FOLDERS },
      { profileName: 'מיכל', videos: [driveFile('1MichalFileEEEEEEEEEEEEEEEEEEEEEE', 'cf:9', seen(other, other))],
        folders: [{ folderId: 'cf:9', title: 'של מיכל', driveFolderId: other, driveRootId: null }] }
    ],
    exportedAt: AT
  });
  assert.equal(out.sections, 2);
  const at = (needle) => out.lines.findIndex((l) => l.includes(needle));
  const noam = at('פרופיל: נועם');
  const michal = at('פרופיל: מיכל');
  assert.ok(noam > 0 && michal > noam);
  const rootAt = at(folderLink(ROOT_DRIVE));
  const otherAt = at(folderLink(other));
  assert.ok(rootAt > noam && rootAt < michal, 'נועם\'s folder line is not in נועם\'s section');
  assert.ok(otherAt > michal, 'מיכל\'s folder line is not in מיכל\'s section');
  assert.ok(!out.text.includes('1MichalFileEEEE'), 'מיכל\'s Drive song still has its own line');
  assert.equal(out.counts.folders, 2);
  assert.deepEqual(out.profiles.map((p) => p.counts.folders), [1, 1]);
  // a profile holding ONLY a Drive folder is not "empty"
  const onlyFolder = serializeLinksExport({
    profiles: [{ profileName: 'דני', folders: [FOLDERS[0]] }, { profileName: 'ריק' }], exportedAt: AT
  });
  assert.deepEqual(onlyFolder.empty, ['ריק']);
  assert.ok(onlyFolder.text.includes(folderLink(ROOT_DRIVE)));
});

test('collectLinksExport reads the custom folders AND this device\'s walk records from BOTH scopes it reads videos from', () => {
  const lf = readFileSync(join(ROOT, 'www/js/linksfile.js'), 'utf8');
  const at = lf.indexOf('export async function collectLinksExport(');
  const body = lf.slice(at, lf.indexOf('\n}\n', at));
  assert.match(body, /for \(const s of scopes\) folders\.push\(\.\.\.\(await db\.listCustomFolders\(s\)\)\)/,
    'the folders are not read from every scope the videos are');
  assert.match(body, /for \(const s of scopes\) walks\.push\(await db\.getMeta\(driveWalkMetaKey\(s\)\)\)/,
    'the walk records are not read from every scope the videos are');
  assert.match(body, /const videos = annotateDriveWalks\(stored, walks\);/,
    'the exported records do not carry the walk stamp — or carry the one they were stored with');
  assert.ok(body.indexOf('annotateDriveWalks(') < body.indexOf('return {'), 'the stamp is set after the records left');
  assert.match(body, /return \{ subscriptions, channelMeta, videos, folders, denied: \[\.\.\.denied\] \}/, 'the folders are not returned');
  const app = readFileSync(join(ROOT, 'www/js/app.js'), 'utf8');
  const b = app.indexOf('async function buildLinksExport(');
  const build = app.slice(b, app.indexOf('\n}\n', b));
  assert.match(build, /const \{ subscriptions, channelMeta, videos, folders, denied \} = await lf\.collectLinksExport\(prof\.id\)/);
  assert.match(build, /parts\.push\(\{[^}]*\bfolders\b[^}]*\}\)/, 'the export drops the folders it collected');
});

/* ==================== the walk stamp (device-local) ==================== */

const mediaKindOf = (f) => (/\.mp3$/i.test(f.name) ? 'audio' : /\.mp4$/i.test(f.name) ? 'video' : null);
const fid = (tag) => ('1' + tag + 'f'.repeat(40)).slice(0, 33);
const treeOf = (rootId, nodes) => ({
  ok: true, truncated: false, partial: false,
  folders: nodes.map(([id, parentId, files], i) => ({
    id, name: 'תיקיה ' + i, depth: parentId ? 1 : 0, parentId,
    files: files.map((n) => ({ id: fid(n), name: n + '.mp3' }))
  }))
});

test('driveWalkRecord: every file the walk found or added, by key, with the Drive folder it was found in', () => {
  const tree = treeOf(ROOT_DRIVE, [[ROOT_DRIVE, null, ['Here', 'New']], [SUB_DRIVE, ROOT_DRIVE, ['SubNew', 'Gone', 'Removed']]]);
  const plan = planDriveTreeImport({
    folders: tree.folders, rootId: ROOT_DRIVE, mediaKindOf,
    existingKeys: new Set(['file:drive:' + fid('Here')]),
    denyKeys: new Set(['file:drive:' + fid('Gone')]),
    skipKeys: new Set(['file:drive:' + fid('Removed')])
  });
  const rec = driveWalkRecord(plan, { at: 7 });
  assert.deepEqual(rec, {
    v: 1, at: 7, truncated: false,
    keys: {
      ['file:drive:' + fid('Here')]: ROOT_DRIVE, ['file:drive:' + fid('New')]: ROOT_DRIVE,
      ['file:drive:' + fid('SubNew')]: SUB_DRIVE
    }
  }, 'a skipped file (removed before, or a # הוסר row) is not in the library and must carry no stamp');
  // a TRUNCATED walk stamps nothing — the other device's walk may stop at other files
  assert.deepEqual(driveWalkRecord(plan, { truncated: true, at: 7 }).keys, {});
  assert.deepEqual(driveWalkRecord(null).keys, {});
  assert.deepEqual(driveWalkRecord({ folders: [{ driveFolderId: 'a/b', existingKeys: ['file:drive:x'] }] }).keys, {});
  assert.equal(driveWalkMetaKey('lib:p:1'), 'drivewalk:lib:p:1');
});

test('annotateDriveWalks: every record gets the stamp from THIS device\'s walks only; a stored value is never believed', () => {
  const k = 'file:drive:' + fid('A');
  const old = { [ROOT_DRIVE]: { v: 1, at: 1, keys: { [k]: SUB_DRIVE } } };
  const fresh = { [ROOT_DRIVE]: { v: 1, at: 9, keys: { [k]: ROOT_DRIVE } }, [OTHER_TREE]: { at: 2, keys: { [k]: OTHER_TREE } } };
  const stored = [
    driveFile(fid('A'), 'cf:1'),
    driveFile(fid('B'), 'cf:1', { driveWalk: { [ROOT_DRIVE]: ROOT_DRIVE } }) // from a Drive doc, a future version…
  ];
  const out = annotateDriveWalks(stored, [fresh, null, old, 'junk', { 'a/b': { at: 99, keys: { [k]: 'x' } } }]);
  assert.deepEqual(out[0].driveWalk, { [ROOT_DRIVE]: ROOT_DRIVE, [OTHER_TREE]: OTHER_TREE }, 'the newer walk of a root wins');
  assert.equal(out[1].driveWalk, null, 'a stamp the record was STORED with counted');
  assert.equal(stored[0].driveWalk, undefined, 'the stored records were modified');
  // a Set of rows reads like an array, and junk answers nothing
  assert.equal(annotateDriveWalks(new Set(stored), [fresh])[0].driveWalk[ROOT_DRIVE], ROOT_DRIVE);
  assert.deepEqual(annotateDriveWalks(null, null), []);
});

test('the walk stamp never travels: no module that builds what syncs or is shared names it', () => {
  for (const p of ['www/js/drive.js', 'www/js/snapshot.js']) {
    const src = readFileSync(join(ROOT, p), 'utf8');
    assert.doesNotMatch(src, /drivewalk:|driveWalk/, `${p} names the device-local walk stamp`);
  }
});

/* ==================== import ==================== */

test('a folder line round-trips into a FOLDER entry, never an invalid line — comma title included', () => {
  const text = serializeLinksFile({ videos: VIDEOS, folders: FOLDERS, profileName: 'נועם', exportedAt: AT }).text;
  const back = parseLinksFile(text);
  assert.equal(back.ok, true);
  assert.deepEqual(back.folders, [{ driveFolderId: ROOT_DRIVE, srcUrl: folderLink(ROOT_DRIVE), title: 'שירי ילדים, אוסף' }]);
  assert.equal(back.counts.folders, 1);
  assert.equal(back.counts.invalid, 0, 'the folder line was read as an invalid line');
  assert.equal(back.counts.videos, 3);
  assert.equal(back.counts.total, 4);
  assert.equal(back.sections[0].folders.length, 1);
  // a list holding ONLY a folder line is a links list, not "no links"
  const only = parseLinksFile(folderLink(ROOT_DRIVE) + ' ,אוסף\n' + folderLink(ROOT_DRIVE) + '\n');
  assert.equal(only.ok, true);
  assert.equal(only.counts.folders, 1, 'a repeated folder line must be deduplicated');
  // the row grammar itself buckets it
  const rows = parseSourceRows([[folderLink(SUB_DRIVE), 'חלק ב']]);
  assert.deepEqual(rows.folderRows, [{ driveFolderId: SUB_DRIVE, srcUrl: folderLink(SUB_DRIVE), title: 'חלק ב' }]);
  assert.deepEqual(rows.invalid, []);
});

test('a folder line whose id the export could never have written is an INVALID line, never walked', () => {
  // classify reads any run of id characters out of a folder URL; the export's own pattern is stricter
  const back = parseLinksFile([folderLink('short'), folderLink('x'.repeat(129)), folderLink(ROOT_DRIVE)].join('\n'));
  assert.deepEqual(back.folders.map((f) => f.driveFolderId), [ROOT_DRIVE]);
  assert.equal(back.counts.invalid, 2, 'a malformed folder line is not said as an unrecognised line');
  assert.equal(back.sections[0].counts.invalid, 2);
  assert.equal(parseLinksFile(folderLink('short')).error, 'no-links');
});

test('multi-profile sections import their own folder entries, and the union dedupes them', () => {
  const out = serializeLinksExport({
    profiles: [
      { profileName: 'נועם', folders: [FOLDERS[0]] },
      { profileName: 'מיכל', folders: [FOLDERS[0]], videos: [yt(VID_A)] }
    ],
    exportedAt: AT
  });
  const back = parseLinksFile(out.text);
  assert.deepEqual(back.sections.map((s) => s.folders.length), [1, 1]);
  assert.equal(back.folders.length, 1, 'the "everything into one profile" union imports one folder twice');
});

test('applyLinksPlan stays pure of network: it never reaches Drive, the folder walk is app.js\'s', () => {
  const lf = readFileSync(join(ROOT, 'www/js/linksfile.js'), 'utf8');
  const at = lf.indexOf('export async function applyLinksPlan(');
  const body = lf.slice(at, lf.indexOf('\n}\n', at));
  assert.ok(at > 0);
  assert.doesNotMatch(body, /plan\.folders|gdrivepub|importDriveFolder|fetchDriveFolderTree|fetch\(/,
    'applyLinksPlan touches the folder entries or the network');
  assert.doesNotMatch(lf, /from '\.\/gdrivepub\.js'|import\('\.\/gdrivepub\.js'\)/, 'linksfile.js imports the Drive walker');
});

test('at most LINKS_FOLDER_IMPORT_MAX folder lines are walked per import, across every profile; the rest are refused', () => {
  assert.equal(LINKS_FOLDER_IMPORT_MAX, 25);
  const ids = Array.from({ length: 30 }, (_, i) => ('1Folder' + String(i).padStart(3, '0') + 'z'.repeat(40)).slice(0, 33));
  const line = (id) => ({ driveFolderId: id });
  const [a, b] = planLinksFolderWalks([
    { folders: ids.slice(0, 20).map(line), have: new Set([ids[0]]) }, // one already here: no walk
    { folders: [...ids.slice(10).map(line), line(ids[10]), line('bad/id')], have: new Set() }
  ]);
  assert.equal(a.walk.length, 19);
  assert.equal(a.existed, 1, 'a folder already here must be counted as existing, not walked');
  assert.equal(b.walk.length, 6, 'the bound is per IMPORT, not per profile');
  assert.equal(b.refused, 14);
  assert.equal(a.walk.length + b.walk.length, LINKS_FOLDER_IMPORT_MAX);
  assert.deepEqual(b.walk.map((f) => f.driveFolderId), ids.slice(10, 16), 'the lines are walked in list order');
  assert.deepEqual(planLinksFolderWalks([{ folders: [line(ids[0])] }], { max: 0 }), [{ walk: [], existed: 0, refused: 1 }]);
  assert.deepEqual(planLinksFolderWalks(null), []);
});

test('the walks stop at the import\'s valve of LINKS_FOLDER_FILES_MAX listed files, and an unreadable tree is a failure', async () => {
  assert.equal(LINKS_FOLDER_FILES_MAX, 5000);
  const ids = ['1', '2', '3', '4'].map((n) => ('1Valve' + n + 'q'.repeat(40)).slice(0, 33));
  const sizes = { [ids[0]]: 3, [ids[2]]: 4, [ids[3]]: 1 };
  const fetched = [];
  const fetchTree = async (id) => {
    fetched.push(id);
    if (id === ids[1]) throw new Error('offline');
    return { ok: true, folders: [{ id, depth: 0, files: Array.from({ length: sizes[id] }, (_, i) => ({ id: id + i, name: i + '.mp3' })) }] };
  };
  const [r] = await listLinksFolderWalks([{ folders: ids.map((driveFolderId) => ({ driveFolderId })), have: new Set() }],
    { fetchTree, deniedOf: () => [], filesMax: 7 });
  assert.deepEqual(fetched, ids.slice(0, 3), 'a line past the valve was still listed');
  assert.equal(r.walks.length, 2);
  assert.equal(r.failed, 1, 'a tree that could not be read is not said');
  assert.equal(r.stopped, 1, 'a line the valve stopped is not said');
  assert.equal(driveTreeFileCount({ folders: [{ files: [1, 2] }, { files: null }, null] }), 2);
  assert.equal(driveTreeFileCount(null), 0);
  // a tree answering not-ok is a failure, never an empty folder
  const [dead] = await listLinksFolderWalks([{ folders: [{ driveFolderId: ids[0] }] }],
    { fetchTree: async () => ({ ok: false, folders: [] }), deniedOf: () => [] });
  assert.deepEqual([dead.walks.length, dead.failed], [0, 1]);
});

test('a THREE-folder list asks the denied question ONCE, and every folder walk runs with its own question suppressed', async () => {
  // CLAUDE.md: ONE denied question per links list. Each folder line used to go through
  // importDriveFolder with first: true and raise its own "re-add removed?" dialog.
  const roots = ['1', '2', '3'].map((n) => ('1Three' + n + 'w'.repeat(40)).slice(0, 33));
  const trees = Object.fromEntries(roots.map((r, i) => [r, treeOf(r, [[r, null, ['Keep' + i, 'Gone' + i]]])]));
  const deny = new Set(roots.map((_, i) => 'file:drive:' + fid('Gone' + i)));
  const target = {
    folders: roots.map((driveFolderId) => ({ driveFolderId })), have: new Set(),
    plan: { videos: [{ key: 'yt:' + VID_A }] }, deny: new Set([...deny, 'yt:' + VID_A])
  };
  const [listing] = await listLinksFolderWalks([target], {
    fetchTree: async (id) => trees[id],
    deniedOf: (tree, t) => planDriveTreeImport({ folders: tree.folders, denyKeys: t.deny, mediaKindOf }).deniedKeys
  });
  // the list-level question: ONE, covering the video row and all three walks
  let asked = 0;
  const hits = linksDeniedHits({ videos: target.plan.videos, deny: target.deny, walks: listing.walks });
  if (hits.length) asked += 1;
  assert.deepEqual(hits.sort(), ['yt:' + VID_A, ...deny].sort());
  // each walk is importDriveFolder: it asks on its own exactly when it is handed NO answer
  for (const yes of [true, false]) {
    const answer = new Set(yes ? hits : []);
    const handed = [];
    const res = await walkLinksFolders(listing, {
      answer,
      walk: async (w, listAnswer) => {
        if (listAnswer === null || listAnswer === undefined) asked += 1;
        handed.push(listAnswer);
        const revived = w.denied.filter((k) => listAnswer.has(k)).length;
        return { ok: true, added: 1 + revived, skippedDenied: w.denied.length - revived, truncated: false, partial: false };
      }
    });
    assert.equal(handed.length, 3);
    assert.ok(handed.every((s) => s instanceof Set), 'a walk was handed no answer — it would raise its own question');
    assert.deepEqual(handed.map((s) => s.size), yes ? [1, 1, 1] : [0, 0, 0], 'a walk was handed keys the parent did not answer for');
    assert.equal(res.folders, 3);
    assert.equal(res.folderFiles, yes ? 6 : 3);
    assert.equal(res.folderSkippedDenied, yes ? 0 : 3);
  }
  assert.equal(asked, 1, 'the three-folder list asked more than once');
});

test('each target\'s walks are checked against ITS OWN tombstones', async () => {
  const r = ('1Shared' + 'v'.repeat(40)).slice(0, 33);
  const tree = treeOf(r, [[r, null, ['Song']]]);
  const key = 'file:drive:' + fid('Song');
  const targets = [
    { name: 'נועם', folders: [{ driveFolderId: r }], have: new Set(), deny: new Set([key]) },
    { name: 'מיכל', folders: [{ driveFolderId: r }], have: new Set(), deny: new Set() }
  ];
  const listing = await listLinksFolderWalks(targets, {
    fetchTree: async () => tree,
    deniedOf: (t, tg) => planDriveTreeImport({ folders: t.folders, denyKeys: tg.deny, mediaKindOf }).deniedKeys
  });
  assert.deepEqual(listing.map((l) => l.walks[0].denied), [[key], []]);
  // a throwing deniedOf names nothing — those files are then skipped by the walk, never revived
  const [safe] = await listLinksFolderWalks([targets[0]], { fetchTree: async () => tree, deniedOf: () => { throw new Error('x'); } });
  assert.deepEqual(safe.walks[0].denied, []);
});

test('walkLinksFolders keeps what importDriveFolder reports — a cut walk, unread sub-folders, skipped files — and a throw is a failure', async () => {
  const listing = { existed: 2, failed: 1, stopped: 1, refused: 3, walks: [
    { denied: [] }, { denied: [] }, { denied: [] }, { denied: [] }
  ] };
  const answers = [
    { ok: true, added: 5, truncated: true },
    { ok: true, added: 0, partial: true, skippedDenied: 2 },
    { ok: false, added: 0 },
    null
  ];
  let i = 0;
  const res = await walkLinksFolders(listing, {
    walk: async () => { const a = answers[i++]; if (a === null) throw new Error('boom'); return a; }
  });
  assert.deepEqual(res, {
    existed: 2, folders: 2, folderFiles: 5, foldersFailed: 3, foldersTruncated: 1, foldersPartial: 1,
    folderSkippedDenied: 2, foldersStopped: 1, foldersRefused: 3
  });
});

test('a # הוסר row wins over the same file reached through a folder line: not added, not asked about, no tombstone', () => {
  const tree = treeOf(ROOT_DRIVE, [[ROOT_DRIVE, null, ['Removed', 'RemovedAndDenied', 'Here', 'New']]]);
  const k = (n) => 'file:drive:' + fid(n);
  const plan = planDriveTreeImport({
    folders: tree.folders, rootId: ROOT_DRIVE, mediaKindOf,
    existingKeys: new Set([k('Here')]),
    denyKeys: new Set([k('RemovedAndDenied')]),
    skipKeys: new Set([k('Removed'), k('RemovedAndDenied'), k('Here')])
  });
  assert.deepEqual(plan.folders[0].add.map((f) => 'file:drive:' + f.driveId), [k('New')]);
  assert.deepEqual(plan.deniedKeys, [], 'a removal row raised the denied question');
  assert.deepEqual(plan.folders[0].existingKeys, [k('Here')], 'a removal row deleted (or forgot) a file already here');
  assert.equal(plan.added, 1);
  // a list's removal rows reach the plan the walk is given
  const back = parseLinksFile(`# הוסר: https://drive.google.com/file/d/${fid('Removed')}/view\n${folderLink(ROOT_DRIVE)}\n`);
  assert.deepEqual(back.removedKeys, [k('Removed')]);
});

test('a links-import walk never pulls a song out of the loose list; the paste and the refresh are unchanged', () => {
  const rec = (folderId) => ({ key: 'file:drive:x', folderId, state: 'live' });
  const ctx = { targetFolderId: 'cf:t', rowsById: new Map([['cf:t', {}]]) };
  assert.equal(refileEligible(rec('sheet'), { ...ctx, first: true, refileLoose: false }), false,
    'a file the parent moved OUT of the folder is put back by the links walk');
  assert.equal(refileEligible(rec('sheet'), { ...ctx, first: true }), true, 'the paste stopped putting loose songs back');
  assert.equal(refileEligible(rec('sheet'), { ...ctx, first: false }), false, 'the refresh started pulling loose songs');
  assert.equal(refileEligible(rec('cf:gone'), { ...ctx, first: true, refileLoose: false }), true,
    'a song whose folder is GONE must still go back');
  const recs = new Map([['a', rec('sheet')], ['b', rec('cf:gone')]]);
  assert.deepEqual(planDriveRefile({ keys: ['a', 'b'], recordsByKey: recs, first: true, refileLoose: false, ...ctx }),
    [{ key: 'b', folderId: 'cf:t' }]);
});

const APP = () => readFileSync(join(ROOT, 'www/js/app.js'), 'utf8');
const fnBody = (src, head) => {
  const at = src.indexOf(head);
  assert.ok(at >= 0, head + ' is gone');
  return src.slice(at, src.indexOf('\n}\n', at));
};

test('a links import LISTS every folder line before its ONE question, then walks each under that answer (wiring)', () => {
  const body = fnBody(APP(), 'async function linksImportFromText(');
  // the walks never raise a question of their own: exactly one call, handed the tree it was
  // listed with and a Set answer (never null), never re-filing the loose list, skipping # הוסר
  assert.equal((body.match(/importDriveFolder\(/g) || []).length, 1, 'a second walk path is back');
  assert.match(body, /importDriveFolder\(t\.scope, w\.folder\.driveFolderId, \{\s*first: true, profileId: t\.profileId, tree: w\.tree, listAnswer: yes, refileLoose: false, skipKeys: t\.removed\s*\}\)/,
    'a folder line is not walked with the listed tree, the list\'s answer, refileLoose: false and the # הוסר keys');
  assert.doesNotMatch(body, /for \(const f of t\.plan\.folders/, 'the per-line walk that asked its own question is back');
  // listed BEFORE the question, from this target's own tombstones and # הוסר rows
  const listAt = body.indexOf('lf.listLinksFolderWalks(targets');
  const askAt = body.indexOf('deniedReAddPrompt({');
  assert.ok(listAt > 0 && listAt < askAt, 'the folder lines are not listed before the one question');
  assert.match(body, /denyKeys: t\.deny, skipKeys: t\.removed, rootId: f\.driveFolderId/,
    'a walk\'s removed files are not judged against its own target\'s tombstones and removal rows');
  assert.match(body, /t\.removed = new Set\(t\.plan\.removedKeys \|\| \[\]\)/, 'the list\'s # הוסר rows do not reach the walks');
  // the walks' removed files are IN the one question
  assert.match(body, /hitsOf\.set\(t, lf\.linksDeniedHits\(\{ videos: t\.plan\.videos, deny: t\.deny, walks: listing\[i\]\.walks \}\)\)/,
    'the files a folder walk found removed are not part of the one question');
  // walked AFTER the plan's writes, under that answer, and every field it reports is kept
  const walkAt = body.indexOf('lf.walkLinksFolders(');
  assert.ok(walkAt > body.indexOf('applyLinksPlan(t.profileId'), 'the folder walk must follow the plan\'s writes');
  assert.ok(walkAt < body.indexOf('results.push('), 'the folder result is not part of the target\'s result');
  assert.match(body, /answer: new Set\(revive \? hitsOf\.get\(t\) : \[\]\)/, 'the walks do not get the list\'s answer');
  assert.match(body, /for \(const k of \['folders', 'folderFiles', 'foldersFailed', 'foldersTruncated', 'foldersPartial',\s*'folderSkippedDenied', 'foldersStopped', 'foldersRefused'\]\) res\[k\] = walked\[k\];/,
    'a fact about the folder walks is dropped before the outcome');
  assert.match(body, /res\.existed = \(res\.existed \| 0\) \+ walked\.existed;/, 'a folder already here is not counted');
  // one refresh for the whole import still (the walk must not add its own)
  assert.equal((body.match(/refreshAfterAdd\(/g) || []).length, 1);
});

test('importDriveFolder takes a links import\'s answer instead of asking, and every other caller is unchanged (wiring)', () => {
  const app = APP();
  const imp = fnBody(app, 'async function importDriveFolder(');
  assert.match(imp, /tree: given = null, listAnswer = null, refileLoose = true, skipKeys = null \} = \{\}\)/,
    'the new options are not optional — the paste and the refresh would change');
  assert.match(imp, /const tree = given \|\| await fetchDriveFolderTree\(/, 'the listed tree is walked again from the network');
  // the answer replaces the dialog; only the keys it covers are revoked
  assert.match(imp, /const yes = listAnswer \? listAnswer\.size > 0\s*: \(q\.ask && await confirmKid\(/,
    'a links walk raises its own question again — or the paste stopped asking');
  assert.match(imp, /if \(listAnswer && !listAnswer\.has\(key\)\) continue;[^\n]*\n\s*for \(const sc of ownScopes\) await db\.unDeny\(sc, key\);/,
    'a links walk revokes tombstones the parent did not answer for');
  assert.equal((imp.match(/denyKeys: [^\n]+,\n\s*skipKeys,\n\s*rootId: driveFolderId,/g) || []).length, 2,
    'the # הוסר keys do not reach BOTH plans (the first and the re-plan after a yes)');
  assert.match(imp, /recordsByKey: index, rowsById: rowsNow, refileLoose, first\n/, 'the re-file plan ignores refileLoose');
  assert.match(imp, /refileEligible\(cur, \{ targetFolderId: target\.folderId, rowsById: rowsNow, refileLoose, first \}\)/,
    'the write-time re-check ignores refileLoose');
  // what the walk saw is recorded for the export — after every write, before the answer
  const metaAt = imp.indexOf('db.patchMeta(driveWalkMetaKey(scope), { [driveFolderId]: driveWalkRecord(plan, { truncated: tree.truncated }) })');
  assert.ok(metaAt > imp.indexOf('if (rootId) await stampSynced(rootId);'), 'the walk record is not written after the walk');
  assert.ok(metaAt < imp.lastIndexOf('\n  return {'), 'the walk record is written after the walk answered');
  assert.match(imp, /truncated: !!tree\.truncated, partial: !!tree\.partial, skippedDenied: plan\.skipped\.denied \| 0,/,
    'the walk no longer reports what it could not do');
  // the paste and the refresh pass none of it (code lines only: comments may name the options)
  const code = app.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.equal((code.match(/listAnswer:/g) || []).length, 1, 'another caller hands importDriveFolder an answer');
  assert.equal((code.match(/refileLoose: false/g) || []).length, 1, 'another caller stopped re-filing the loose list');
  assert.match(app, /importDriveFolder\(scope, f\.driveFolderId, \{ folder: f, first: false \}\)/, 'the refresh call changed');
  assert.match(app, /importDriveFolder\(scope, row\.driveFolderId\)\)/, 'the paste call changed');
});

test('a profile holding only a Drive folder can be copied and exported: both gates count folder lines', () => {
  const app = APP();
  assert.match(fnBody(app, 'async function linksCopy('),
    /if \(!\(built\.counts\.channels \+ built\.counts\.playlists \+ built\.counts\.videos \+ \(built\.counts\.folders \| 0\)\)\) \{/,
    'the copy refuses a folder-only list as "nothing to copy"');
  assert.match(fnBody(app, 'async function linksExport('),
    /const totalRows = built\.counts\.channels \+ built\.counts\.playlists \+ built\.counts\.videos \+ \(built\.counts\.folders \| 0\);/,
    'the export refuses a folder-only list as "nothing to export"');
  // and such a list really has only a folder line to count
  const only = serializeLinksExport({ profiles: [{ profileName: 'דני', folders: [FOLDERS[0]] }], exportedAt: AT });
  assert.deepEqual([only.counts.channels, only.counts.playlists, only.counts.videos, only.counts.folders], [0, 0, 0, 1]);
});

test('a deleted profile takes its Drive-walk records with it', () => {
  const db = readFileSync(join(ROOT, 'www/js/db.js'), 'utf8');
  assert.match(fnBody(db, 'export async function purgeProfile('), /metaKeys\.push\(siteDelKey\(s\), 'drivewalk:' \+ s\);/,
    'purgeProfile leaves the walk records of every scope it purges behind');
  assert.equal(driveWalkMetaKey('lib:p:1'), 'drivewalk:' + 'lib:p:1', 'the purge names another key than the one written');
});

/* ==================== sentences ==================== */

test('the confirm and the outcome name the folders, and a folder that failed', () => {
  const c = linksImportConfirm({ channels: 0, playlists: 0, folders: 2, videos: 3 }, { targetName: 'נועם' });
  assert.match(c.text, /^בקובץ: 2 תיקיות דרייב · 3 סרטונים\./);
  assert.match(c.text, /תיקרא מדרייב/);
  assert.match(linksImportConfirm({ folders: 1 }).text, /תיקיית דרייב אחת/);

  assert.equal(linksImportOutcome({ folders: 1, folderFiles: 12 }), 'נוספה תיקיית דרייב אחת (12 קבצים) ✅');
  const mixed = linksImportOutcome({ videos: 2, folders: 1, folderFiles: 5, foldersFailed: 1 });
  assert.match(mixed, /^נוספו תיקיית דרייב אחת \(5 קבצים\) · 2 סרטונים ✅/);
  assert.match(mixed, /תיקיית דרייב אחת לא נקראה/);
  assert.match(linksImportOutcome({ foldersFailed: 2 }), /^2 תיקיות דרייב לא נקראו .* — לא נוסף כלום$/);
  assert.match(linksImportOutcome({ existed: 3, foldersFailed: 1 }), /כבר קיימים בספרייה — לא נוסף כלום · תיקיית דרייב אחת לא נקראה/);

  const sc = linksSectionsConfirm({ targets: [{ name: 'נועם', section: { counts: { folders: 1 } } }] });
  assert.match(sc.text, /נועם \(תיקיית דרייב אחת\)/);
  assert.match(sc.text, /תיקרא מדרייב/);
  const so = linksSectionsOutcome({ results: [
    { name: 'נועם', active: true, res: { folders: 1, videos: 0 } },
    { name: 'מיכל', active: false, res: { foldersFailed: 1 } }
  ] });
  assert.match(so.text, /נועם: נוספה תיקיית דרייב אחת/);
  assert.match(so.text, /מיכל: תיקיית דרייב אחת לא נקראה/);
  assert.equal(so.ok, true);

  const counts = { channels: 1, folders: 1, videos: 2 };
  assert.match(linksExportOutcome({ delivery: 'native', name: 'a.txt', counts }).text, /4 לינקים.*נשמרה כלינק אחד/);
  assert.match(linksCopyOutcome({ how: 'native', counts, chars: 10 }).text, /\(4 לינקים\).*נשמרה כלינק אחד/);
});

test('the per-profile outcome uses the import outcome\'s verb gender: one folder "נוספה", one video "נוסף", more "נוספו"', () => {
  const one = (res) => linksSectionsOutcome({ results: [{ name: 'נועם', res }] }).text;
  assert.equal(one({ folders: 1, folderFiles: 3 }), '✅ נועם: נוספה תיקיית דרייב אחת');
  assert.equal(one({ videos: 1 }), '✅ נועם: נוסף סרטון אחד');
  assert.match(one({ channels: 1 }), /^✅ נועם: נוסף ערוץ אחד/);
  assert.equal(one({ folders: 1, videos: 1 }), '✅ נועם: נוספו תיקיית דרייב אחת, סרטון אחד');
  assert.equal(one({ folders: 2 }), '✅ נועם: נוספו 2 תיקיות דרייב');
  // and the single-profile outcome agrees, word for word
  assert.match(linksImportOutcome({ folders: 1 }), /^נוספה /);
  assert.match(linksImportOutcome({ videos: 1 }), /^נוסף /);
});

test('everything a folder walk reports is SAID — a cut walk, unread sub-folders, skipped files, the valve, the bound', () => {
  const o = linksImportOutcome({
    folders: 2, folderFiles: 7, foldersTruncated: 1, foldersPartial: 2, folderSkippedDenied: 3,
    foldersStopped: 1, foldersRefused: 4
  });
  assert.match(o, /^נוספו 2 תיקיות דרייב \(7 קבצים\) ✅/);
  assert.match(o, / · תיקיית דרייב אחת גדולה מאוד, אז נוספה רק ההתחלה שלה/);
  assert.match(o, / · ב-2 תיקיות דרייב חלק מתת-התיקיות לא נקראו — ודאו שכולן משותפות/);
  assert.match(o, / · 3 קבצים מתיקיות הדרייב דולגו \(הוסרו בעבר\)/);
  assert.match(o, / · תיקיית דרייב אחת לא נקראה — הייבוא הזה הגיע למקסימום של 5,000 קבצים מדרייב; ייבאו אותה בנפרד/);
  assert.match(o, / · 4 תיקיות דרייב לא יובאו — אפשר לייבא עד 25 תיקיות דרייב בפעם אחת; ייבאו את הרשימה בחלקים$/);
  // the singular and plural of each
  assert.match(linksImportOutcome({ folders: 1, foldersTruncated: 2 }), /2 תיקיות דרייב גדולות מאוד, אז נוספה רק ההתחלה שלהן/);
  assert.match(linksImportOutcome({ folders: 1, foldersPartial: 1 }), /בתיקיית דרייב אחת חלק מתת-התיקיות לא נקראו/);
  assert.match(linksImportOutcome({ folders: 1, folderSkippedDenied: 1 }), /קובץ אחד מתיקיות הדרייב דולג \(הוסר בעבר\)/);
  assert.match(linksImportOutcome({ folders: 1, foldersStopped: 2 }), /2 תיקיות דרייב לא נקראו — הייבוא הזה הגיע למקסימום/);
  assert.match(linksImportOutcome({ folders: 1, foldersRefused: 1 }), /תיקיית דרייב אחת לא יובאה — אפשר לייבא עד 25/);
  // a zero names its own cause
  assert.match(linksImportOutcome({ foldersRefused: 2 }), /^2 תיקיות דרייב לא יובאו — .* — לא נוסף כלום$/);
  assert.match(linksImportOutcome({ existed: 1, foldersStopped: 1 }), /כבר קיימים בספרייה — לא נוסף כלום · תיקיית דרייב אחת לא נקראה — הייבוא/);
  // and the per-profile outcome says the same, inside its profile's own part
  const so = linksSectionsOutcome({ results: [
    { name: 'נועם', res: { folders: 1, foldersTruncated: 1 } },
    { name: 'מיכל', res: { foldersRefused: 1 } }
  ] }).text;
  assert.match(so, /נועם: נוספה תיקיית דרייב אחת \(תיקיית דרייב אחת גדולה מאוד, אז נוספה רק ההתחלה שלה\)/);
  assert.match(so, /מיכל: תיקיית דרייב אחת לא יובאה — אפשר לייבא עד 25/);
});

test('the confirm warns BEFORE the import when the list holds more folder lines than one import walks', () => {
  const NOTE = /אפשר לייבא עד 25 תיקיות דרייב בפעם אחת — השאר לא ייובאו; ייבאו את הרשימה בחלקים\./;
  assert.match(linksImportConfirm({ folders: 26 }).text, NOTE);
  assert.doesNotMatch(linksImportConfirm({ folders: 25 }).text, NOTE);
  const sec = (n) => ({ name: 'x', section: { counts: { folders: n } } });
  assert.match(linksSectionsConfirm({ targets: [sec(13), sec(13)] }).text, NOTE, 'the bound is per import, across the sections');
  assert.doesNotMatch(linksSectionsConfirm({ targets: [sec(12), sec(13)] }).text, NOTE);
});

test('the sentences with NO folders are the old ones, byte for byte', () => {
  assert.equal(linksImportOutcome({ videos: 2, existed: 1 }), 'נוספו 2 סרטונים ✅ · 1 כבר היה בספרייה');
  assert.equal(linksImportOutcome({ existed: 4 }), 'כל הלינקים בקובץ (4) כבר קיימים בספרייה — לא נוסף כלום');
  assert.equal(linksImportOutcome({ failed: 1 }), 'לא הצלחנו לזהות מקור אחד בקובץ — בדקו את הלינקים ונסו שוב');
  assert.equal(linksImportConfirm({ videos: 1 }).text, 'בקובץ: סרטון אחד.');
  assert.equal(linksExportOutcome({ delivery: 'native', name: 'a.txt', counts: { videos: 2 } }).text,
    'נשמר קובץ עם 2 לינקים ונפתחה חלונית שיתוף. הקובץ במכשיר: a.txt');
  assert.equal(linksSectionsOutcome({ results: [{ name: 'נועם', res: { videos: 1 } }] }).text, '✅ נועם: נוסף סרטון אחד');
  assert.doesNotMatch(linksSectionsConfirm({ targets: [{ name: 'נועם', section: { counts: { videos: 1 } } }] }).text, /דרייב/);
});
