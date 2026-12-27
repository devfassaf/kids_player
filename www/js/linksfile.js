// linksfile.js — THE LINKS FILE (v1.0.38). One plain-text file that carries a profile's
// whole source list: every subscribed channel/playlist and every individually added video,
// one link per line. It replaces the Google-Sheets sources list as the way to add content
// in bulk, and it is how a library moves to another device or another Google account.
//
// THE FORMAT IS THE OLD SHEET'S ROW GRAMMAR, so there is NO new parser and NO second
// safety boundary: parseCsv tokenizes (quoted Hebrew titles with commas, CRLF, the
// Sheets-export BOM, a tab-separated fallback) and parseSourceRows → classifySourceRow
// classifies. That is also exactly why a CSV pasted out of the old spreadsheet imports —
// it IS the same input the sheet reader used to produce.
//
// LAYER: pure half imports csv + classify only (the store/classify/csv/util tier), so both
// db-level callers — app.js and the temporary sunset.js migration — can use it. The I/O
// half sits above db and is consumed only by app.js, like snapshot.js.
//
// `parseSourceRows` lives HERE, not in sync2.js, on purpose: sync2's sheet stage and the
// whole sunset migration are scheduled for deletion, and the row grammar is not.

import { parseCsv, looksLikeHtml } from './csv.js';
import { classifySourceRow, titleFromFileUrl } from './classify.js';
import { sortKeyFor, compareForDisplay } from './order.js';
import { normalizeProfileName } from './store.js';
import {
  coveredBySubscription, manualVideoRecord, channelRowSubscription, LINKS_IMPORT_MAX,
  LINKS_FOLDER_IMPORT_MAX, LINKS_FOLDER_FILES_MAX
} from './plan.js';

export const LINKS_FILE_VERSION = 1;

/* ============================ the row grammar (pure) ============================ */

/**
 * PURE: typed rows from ALREADY-TOKENIZED rows (array of arrays) — what both the Sheets
 * API and parseCsv produce. Moved here from sync2.js in v1.0.38, unchanged.
 *
 * A row is [link, display name, auto|manual]. Column 3 is only meaningful for a channel
 * or a playlist. `# …` is a comment, `# הוסר: <link>` is a removal marker.
 */
export function parseSourceRows(rows) {
  const videoRows = [];
  const channelRows = [];
  const playlistRows = [];
  const removedKeys = []; // v1.0.12: '# הוסר: <link>' rows — deny these for everyone
  const folderRows = []; // a Drive FOLDER link: a source of many files, never a video
  const invalid = [];
  let videoOrdinal = 0;
  for (const fields of (Array.isArray(rows) ? rows : [])) {
    // Rows arrive RAGGED (the Sheets API omits trailing empty cells; a hand-typed file has
    // one field per line) and a malformed payload can hand us a non-array row. Neither may
    // throw: for the sheet reader a throw read as "the sheet is unreadable", and for the
    // links importer it would read as "this is not a links file".
    const parts = (Array.isArray(fields) ? fields : []).map((s) => String(s ?? '').trim().replace(/^"+|"+$/g, ''));
    const row = classifySourceRow(parts[0] || '');
    if (row.kind === 'removed') { removedKeys.push(row.key); continue; }
    if (row.kind === 'blank' || row.kind === 'comment') continue;
    if (row.kind === 'video') {
      videoRows.push({ ...row, title: parts[1] || '', thumbUrl: parts[2] || '', rowIndex: videoOrdinal });
      videoOrdinal += 1;
    } else if (row.kind === 'channel') {
      channelRows.push({ ref: row.channelRef, title: parts[1] || '', flag: (parts[2] || '').toLowerCase() });
    } else if (row.kind === 'playlist') {
      playlistRows.push({ playlistId: row.playlistId, title: parts[1] || '', flag: (parts[2] || '').toLowerCase() });
    } else if (row.kind === 'drivefolder') {
      folderRows.push({ driveFolderId: row.driveFolderId, srcUrl: row.srcUrl, title: parts[1] || '' });
    } else {
      invalid.push(row);
    }
  }
  // A removal row always wins over a video row for the same key in the SAME input:
  // safety-first — to bring a video back the parent deletes the removal line.
  const removed = new Set(removedKeys);
  return { videoRows: videoRows.filter((r) => !removed.has(r.key)), channelRows, playlistRows, folderRows, removedKeys, invalid };
}

/* ============================ writing the file (pure) ============================ */

const two = (n) => String(n).padStart(2, '0');
/** YYYY-MM-DD in LOCAL time — the date the parent will recognise on their own device. */
function dateStamp(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/**
 * PURE: the '#' header block. Carries the SOURCE PROFILE NAME, which is what lets an
 * import offer "create a new profile from this file", plus the row legend — the same legend
 * the old sheet's starter rows carried, because it is the same format.
 * EVERY returned line starts with '#', so classifySourceRow reads them all as comments.
 * That is the mechanism, not a convention (unit-pinned).
 */
export function linksFileHeader({ profileName = '', exportedAt = Date.now(), appVersion = '' } = {}) {
  const lines = ['# הסרטונים שלי — רשימת לינקים'];
  const name = String(profileName || '').trim();
  if (name) lines.push('# פרופיל: ' + name);
  lines.push(`# יוצא בתאריך: ${dateStamp(exportedAt)}`
    + (appVersion ? ` · גרסת אפליקציה: ${appVersion}` : '')
    + ` · פורמט: ${LINKS_FILE_VERSION}`);
  lines.push('# שורה אחת = לינק אחד. אפשר גם: לינק,שם להצגה,auto|manual');
  lines.push('# עמודה שלישית רלוונטית רק לערוץ או לרשימת השמעה: manual = ממתין לאישור, auto = נכנס ישר');
  lines.push('# שורה שמתחילה ב-# היא הערה והאפליקציה מדלגת עליה');
  return lines;
}

/**
 * PURE inverse of the '# פרופיל:' marker. Only within the first `maxScan` lines, and the
 * value passes through store.normalizeProfileName — a name out of a file is untrusted input
 * that may become a real child's profile. A value that looks like a link answers ''.
 */
export function profileNameFromLines(lines, { maxScan = 40 } = {}) {
  const arr = Array.isArray(lines) ? lines : String(lines ?? '').split(/\r?\n/);
  for (const raw of arr.slice(0, Math.max(0, maxScan | 0))) {
    const s = String(raw ?? '').trim();
    if (!s.startsWith('#')) continue;
    const m = s.match(/^#\s*(?:פרופיל|profile)\s*[:\-–]\s*(.+)$/);
    if (!m) continue;
    const val = m[1].trim();
    if (!val || /https?:\/\//i.test(val)) return '';
    const norm = normalizeProfileName(val);
    // normalizeProfileName never answers '' (it falls back to 'ילד/ה'), so an empty input
    // must be rejected BEFORE it — which the !val check above does.
    return norm;
  }
  return '';
}

const UC_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,64}$/;
const DRIVE_FOLDER_ID = /^[A-Za-z0-9_-]{10,128}$/;

/**
 * PURE: the canonical, resolvable link for one exportable entry. All four forms are
 * available LOCALLY — zero API calls.
 *
 * WHY NOT `srcUrl` FOR A YOUTUBE VIDEO: a stored srcUrl can be a youtu.be link carrying
 * `?si=` tracking, an m.youtube host, a `?t=` seek, or — the one that matters — a `&list=`
 * that classifySourceRow would read back as a PLAYLIST and import as hundreds of videos.
 * The watch form is the only one that guarantees key-for-key identity on the other device.
 * A direct file keeps its original srcUrl: that IS its identity.
 *
 * null = not representable. The caller counts it as `skipped`, never drops it silently.
 */
export function canonicalLinkFor(entry) {
  const e = entry || {};
  if (e.kind === 'channel') {
    return UC_ID.test(String(e.channelId || '')) ? 'https://www.youtube.com/channel/' + e.channelId : null;
  }
  if (e.kind === 'playlist') {
    const id = String(e.playlistId || e.channelId || '');
    return PLAYLIST_ID.test(id) ? 'https://www.youtube.com/playlist?list=' + id : null;
  }
  if (e.kind === 'drivefolder') {
    const id = String(e.driveFolderId || '');
    return DRIVE_FOLDER_ID.test(id) ? 'https://drive.google.com/drive/folders/' + id : null;
  }
  if (e.type === 'youtube') {
    return /^[A-Za-z0-9_-]{11}$/.test(String(e.id || '')) ? 'https://www.youtube.com/watch?v=' + e.id : null;
  }
  if (e.type === 'file') {
    const u = String(e.srcUrl || e.url || '');
    return /^https:\/\//i.test(u) ? u : null;
  }
  return null;
}

/** A CSV field: quoted only when it must be, so a plain list stays plain text. */
function csvField(s) {
  const v = String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!v) return '';
  return /[",]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

/**
 * One `link[ ,name[,flag]]` line with no trailing empty columns.
 *
 * v1.0.93 — THE SPACE BEFORE THE FIRST COMMA KEEPS THE LINK CLICKABLE once the list is
 * pasted into a chat or a mail (the copy button exists for exactly that). Linkifiers treat
 * ',' as part of a URL path, so `…/channel/UC…,Cocomelon,auto` became ONE link that opened a
 * channel that does not exist. parseSourceRows trims every field, so the import — this app's
 * and every older one — reads the line exactly as before. The space goes BEFORE the comma,
 * never after it: parseCsv opens a quote only at a field's very first character, so
 * `link, "a, b"` would split a quoted title in two.
 *
 * The link itself goes through csvField too: a direct-file URL may carry a comma, and an
 * unquoted one split the line at it (a canonical YouTube link never needs quoting).
 */
function rowLine(link, name, flag) {
  const rest = [csvField(name), flag || ''];
  while (rest.length && !rest[rest.length - 1]) rest.pop();
  const head = csvField(link);
  return rest.length ? `${head} ,${rest.join(',')}` : head;
}

const ZERO_COUNTS = () => ({ channels: 0, playlists: 0, folders: 0, videos: 0, files: 0, skipped: 0 });
const rowsIn = (counts) => (counts.channels | 0) + (counts.playlists | 0) + (counts.folders | 0) + (counts.videos | 0);

/**
 * Any iterable as an array — an Array, a Set (db.loadDenySet answers one), a Map's keys.
 * `[]` for null/undefined (absent); `null` for a value that is present but NOT a list, which
 * every caller reads as UNREADABLE, never as empty (`Array.isArray` used to answer "nothing
 * denied" for a Set, and a held tree was exported as a line).
 */
function listOf(x) {
  if (x === null || x === undefined) return [];
  if (x instanceof Map) return [...x.keys()];
  if (typeof x === 'string' || typeof x[Symbol.iterator] !== 'function') return null;
  return [...x];
}

/**
 * PURE: which Drive folders travel as ONE line, and which song records that line covers.
 *
 * A folder imported from Drive is re-imported from its link: the walk (app.importDriveFolder)
 * rebuilds the whole tree and every file in it. One line per FILE made a 751-song collection
 * ~75K characters — past what WhatsApp carries in one message.
 *
 * A ROOT is a custom-folder row with a `driveFolderId` and no `driveRootId` (a rebuilt
 * placeholder keeps the original Drive id, so it counts). Its TREE is its own folder plus
 * every row whose `driveRootId` names its Drive id. A tree whose ROOT row is missing produces
 * no line: its songs keep theirs, so nothing is lost. Two rows naming one Drive folder give
 * ONE line (the real row's title before a placeholder's).
 *
 * COVERED — a record gets no line of its own ONLY when the walk of that folder line would
 * find it again (v1.3.0). Sitting in a folder of the tree is not enough: a single Drive file
 * pasted into a Drive-imported folder, a file the parent moved from another tree, a file the
 * Drive owner has since moved away — each sits there and no walk of the link would bring it.
 * So a record is covered when ALL hold: it is a Drive FILE (type 'file' with a `driveId`);
 * its home (`folderId`) is a folder of a KEPT tree; and it carries a Drive-walk stamp,
 * `driveWalk[<that tree's root Drive id>]`, naming the Drive folder THIS DEVICE's walk of
 * that root last saw it in, which must be the Drive folder the song is filed in (v1.3.1). The stamp is
 * never stored on the record: collectLinksExport sets it in memory from the device-local walk
 * record (driveWalkMetaKey), which every walk REPLACES — so a file that left the Drive tree
 * loses its stamp at the next walk. A record with no stamp keeps its own line (safe; the list
 * is longer). Anything else in those folders (a YouTube video, a direct URL) keeps its line.
 *
 * HELD TREES (no line at all; every live song keeps its own) — see the comment in the body.
 * -> { roots: [{ driveFolderId, title }], coveredKeys: Set<record key> }
 */
export function driveFolderExportPlan(folders = [], videos = [], denied = []) {
  const rows = (listOf(folders) || []).filter((f) => f && f.folderId);
  const recs = listOf(videos);
  const deniedKeys = listOf(denied);
  const byDrive = new Map();
  for (const f of rows) {
    if (!f.driveFolderId || f.driveRootId) continue;
    if (!canonicalLinkFor({ kind: 'drivefolder', driveFolderId: f.driveFolderId })) continue;
    const had = byDrive.get(f.driveFolderId);
    if (!had || (had.placeholder && !f.placeholder)) byDrive.set(f.driveFolderId, f);
  }
  // HELD TREES. The walk that re-imports a folder link finds EVERY file in the folder on Drive
  // and adds it LIVE on the other device, so a folder line is only safe when no Drive file the
  // parent set aside could be among them. Both cases hold EVERY tree of the profile:
  //  - a PARKED Drive file (rejected or pending): a rejection leaves no tombstone and must
  //    survive every later sync (CLAUDE.md). Its `homeFolderId` cannot say which tree the file
  //    is in on Drive — after a sub-folder was deleted with "keep the videos" it is 'sheet', the
  //    loose list — so holding only the tree it names let the walk add the rejected file live.
  //  - a DELETED Drive file (a deny key `file:drive:<id>`): its record is gone, the file is
  //    still on Drive, and nothing says which tree it was in.
  // A list that could not be read (a present `denied` or `videos` that is not a list) holds
  // every tree too — unreadable is never empty.
  const parked = (r) => r && r.type === 'file' && !!r.driveId && (r.state === 'rejected' || r.state === 'pending');
  const holdAll = deniedKeys === null || recs === null
    || deniedKeys.some((k) => typeof k === 'string' && k.startsWith('file:drive:'))
    || recs.some(parked);
  const kept = holdAll ? [] : [...byDrive.values()];
  const keptDrive = new Set(kept.map((f) => f.driveFolderId));
  // Every folder of a KEPT tree -> its root's Drive id, and -> its OWN Drive id: the folder a walk must
  // bring a song back to. A song filed in B that Drive now holds in A is NOT covered: the walk on the
  // other device would file it under A (v1.3.1, review item 5).
  const rootOf = new Map();
  const homeOf = new Map();
  for (const f of rows) {
    const root = f.driveRootId || f.driveFolderId || null;
    if (!root || !keptDrive.has(root)) continue;
    rootOf.set(f.folderId, root);
    if (f.driveFolderId) homeOf.set(f.folderId, f.driveFolderId);
  }
  const coveredKeys = new Set();
  for (const r of recs || []) {
    if (!r || r.type !== 'file' || !r.driveId || !r.key) continue;
    const root = rootOf.get(r.folderId);
    if (!root) continue;
    const walk = r.driveWalk;
    const seen = walk && typeof walk === 'object' && Object.prototype.hasOwnProperty.call(walk, root) ? walk[root] : null;
    // covered only when THIS device's last walk found the song in the very folder it is filed in
    if (typeof seen === 'string' && seen === homeOf.get(r.folderId)) coveredKeys.add(r.key);
  }
  const titleOf = (f) => String(f.title || '').trim();
  const bySort = (a, b) => {
    const t = titleOf(a).localeCompare(titleOf(b), 'he');
    return t !== 0 ? t : String(a.driveFolderId).localeCompare(String(b.driveFolderId));
  };
  const roots = kept.sort(bySort).map((f) => ({ driveFolderId: f.driveFolderId, title: titleOf(f) }));
  return { roots, coveredKeys };
}

/* ================ the Drive-walk stamp (v1.3.0, device-local) ================ */

/**
 * The META key of one scope's Drive-walk records. Meta is device-local — it is not part of
 * the Drive document (drive.buildLocalDoc never reads it) — so the stamp never travels and the
 * document's format does not change. ONE row per scope, `{ [rootDriveId]: driveWalkRecord }`,
 * written with db.patchMeta (a read and a put in one transaction), so two walks of two trees
 * cannot drop each other's record.
 */
export const driveWalkMetaKey = (scope) => 'drivewalk:' + String(scope || '');

/**
 * PURE: what ONE completed walk of a Drive root saw — every media file it found, by key, with
 * the Drive folder it found it in. Built from planDriveTreeImport's answer: the files already
 * in the library (`existingKeys`) and the files the walk adds (`add`). A file the walk skipped
 * (removed before and not revived, a `# הוסר` row) is not in the library and gets no stamp.
 *
 * A TRUNCATED walk stamps NOTHING: it stopped at its caps, and the walk of the folder line on
 * the other device stops at the same caps, maybe at different files — so no file of that tree
 * may count on the folder line; each keeps its own line until a complete walk.
 * -> { v: 1, at, truncated, keys: { [key]: driveFolderId } }
 */
export function driveWalkRecord(plan, { truncated = false, at = Date.now() } = {}) {
  const keys = {};
  if (!truncated) {
    for (const node of (plan && Array.isArray(plan.folders) ? plan.folders : [])) {
      const df = node && node.driveFolderId;
      if (!DRIVE_FOLDER_ID.test(String(df || ''))) continue;
      for (const k of Array.isArray(node.existingKeys) ? node.existingKeys : []) {
        if (typeof k === 'string' && k.startsWith('file:drive:')) keys[k] = df;
      }
      for (const f of Array.isArray(node.add) ? node.add : []) {
        if (f && typeof f.driveId === 'string' && f.driveId) keys['file:drive:' + f.driveId] = df;
      }
    }
  }
  return { v: 1, at: Number(at) || 0, truncated: !!truncated, keys };
}

/**
 * PURE: the records an export reads, each carrying `driveWalk` = `{ [rootDriveId]:
 * driveFolderId }` from this device's walk records (the meta rows of the profile's scopes).
 * Every record gets the field — `null` when no walk saw it — so a value that came from
 * anywhere else (a Drive document, a future version) is never believed. Copies: the stored
 * records are not touched. The same root in two scopes: the newer record wins.
 */
export function annotateDriveWalks(videos, metas) {
  const recs = [];
  for (const m of listOf(metas) || []) {
    if (!m || typeof m !== 'object') continue;
    for (const [root, rec] of Object.entries(m)) {
      if (!DRIVE_FOLDER_ID.test(root) || !rec || typeof rec !== 'object' || !rec.keys || typeof rec.keys !== 'object') continue;
      recs.push({ root, at: Number(rec.at) || 0, keys: rec.keys });
    }
  }
  recs.sort((a, b) => a.at - b.at);
  const seen = new Map();
  for (const { root, keys } of recs) {
    for (const [key, df] of Object.entries(keys)) {
      if (typeof df !== 'string' || !DRIVE_FOLDER_ID.test(df)) continue;
      if (!seen.has(key)) seen.set(key, {});
      seen.get(key)[root] = df;
    }
  }
  return (listOf(videos) || []).map((r) => (r && typeof r === 'object'
    ? { ...r, driveWalk: (r.key && seen.get(r.key)) || null }
    : r));
}

/**
 * PURE: the body lines of ONE profile, and what they hold. Shared by the single-profile
 * file and every section of a multi-profile one (v1.0.93), so the two can never disagree
 * about which records get a line.
 *
 * WHICH VIDEOS GET A LINE: only those NO subscription reproduces (plan.coveredBySubscription
 * — planOrphanGC's rule read forwards). And only `state === 'live'`: a pending share has
 * not been decided, and a rejected video must never travel as a plain add (resolveCuration).
 *
 * ORDER is deterministic — channels (title, then id), playlists, then videos by
 * compareForDisplay — so re-exporting an unchanged library is byte-identical and two
 * exports diff cleanly. Line order becomes `rowIndex` on import.
 */
function linksBody({ subscriptions = [], channelMeta = null, videos = [], folders = [], denied = [] } = {}) {
  const meta = channelMeta instanceof Map ? channelMeta : new Map(Object.entries(channelMeta || {}));
  const subs = [...subscriptions].filter((c) => c && c.channelId);
  const titleOf = (c) => String(c.titleOverride || (meta.get(c.channelId) || {}).title || '').trim();

  const counts = ZERO_COUNTS();
  const body = [];

  const byKind = (kind) => subs
    .filter((c) => (kind === 'playlist' ? c.kind === 'playlist' : c.kind !== 'playlist'))
    .sort((a, b) => {
      const t = titleOf(a).localeCompare(titleOf(b), 'he');
      return t !== 0 ? t : String(a.channelId).localeCompare(String(b.channelId));
    });

  for (const c of byKind('channel')) {
    const link = canonicalLinkFor({ kind: 'channel', channelId: c.channelId });
    if (!link) { counts.skipped += 1; continue; }
    body.push(rowLine(link, titleOf(c), c.autoApprove ? 'auto' : ''));
    counts.channels += 1;
  }
  for (const c of byKind('playlist')) {
    const link = canonicalLinkFor({ kind: 'playlist', playlistId: c.channelId });
    if (!link) { counts.skipped += 1; continue; }
    body.push(rowLine(link, titleOf(c), c.autoApprove ? 'auto' : ''));
    counts.playlists += 1;
  }

  // Drive folders: ONE line per imported tree (driveFolderExportPlan), after the playlists.
  const drive = driveFolderExportPlan(folders, videos, denied);
  for (const f of drive.roots) {
    body.push(rowLine(canonicalLinkFor({ kind: 'drivefolder', driveFolderId: f.driveFolderId }), f.title, ''));
    counts.folders += 1;
  }

  const loose = [...videos]
    .filter((r) => r && r.key && r.state === 'live' && !coveredBySubscription(r, subs)
      && !drive.coveredKeys.has(r.key))
    .sort(compareForDisplay);
  for (const r of loose) {
    const link = canonicalLinkFor(r);
    if (!link) { counts.skipped += 1; continue; }
    body.push(rowLine(link, r.title || '', ''));
    if (r.type === 'file') counts.files += 1;
    counts.videos += 1;
  }
  return { body, counts };
}

/**
 * PURE: the whole file for ONE profile.
 * -> { text, lines, counts: { channels, playlists, folders, videos, files, skipped } }
 */
export function serializeLinksFile({ subscriptions = [], channelMeta = null, videos = [], folders = [], denied = [],
  profileName = '', exportedAt = Date.now(), appVersion = '' } = {}) {
  const { body, counts } = linksBody({ subscriptions, channelMeta, videos, folders, denied });
  const lines = [...linksFileHeader({ profileName, exportedAt, appVersion }), ...body];
  return { text: lines.join('\n') + '\n', lines, counts };
}

/* ======================= several profiles in one list (v1.0.93) ======================= */

/**
 * The SECTION MARKER of a multi-profile list: `# ===== פרופיל: נועם =====`.
 *
 * DELIBERATELY NOT the single-profile `# פרופיל:` marker. An app older than v1.0.93 reads
 * that one (profileNameFromLines) and offers "create a new profile named X" — so a family
 * list carrying it would have become ONE new profile holding every child's content. The
 * `=====` in front means the old regex never matches: an older app sees comments, imports
 * everything into the profile it is told to, and offers no misleading new profile.
 * Every marker line starts with '#', so to any reader it is a comment first.
 */
export const SECTION_RE = /^#\s*=+\s*(?:פרופיל|profile)\s*[:\-–]\s*(.*?)\s*=*\s*$/;
export const sectionMarkerLine = (name) => `# ===== פרופיל: ${String(name || '').trim()} =====`;

/**
 * PURE: the profile name a section marker carries — null when the line is not a marker,
 * '' for a marker with no usable name. The name passes through normalizeProfileName for the
 * same reason the single-profile marker's does: it may become a real child's profile.
 */
export function sectionNameOf(line) {
  const m = String(line ?? '').trim().match(SECTION_RE);
  if (!m) return null;
  const val = m[1].trim();
  if (!val || /https?:\/\//i.test(val)) return '';
  return normalizeProfileName(val);
}

/**
 * PURE: the export of one OR SEVERAL profiles — what both "📤 export to a file" and
 * "📋 copy" produce, so a pasted list and an imported file are the same input.
 *
 * ONE profile with content ⇒ exactly serializeLinksFile's output (the `# פרופיל:` header an
 * older app understands, and the "new profile named X" offer on import). TWO OR MORE ⇒ one
 * shared header with no profile name, then a section per profile in the order given.
 *
 * A profile with NOTHING to export gets no section and is named in `empty`: an empty
 * section would make the import create a profile with nothing in it, and a parent who
 * ticked three children should be told why the list names two.
 *
 * @param profiles [{ profileName, subscriptions, channelMeta, videos, folders }]
 * -> { text, lines, counts (totals), profiles: [{ name, counts }], empty: [name], sections }
 */
export function serializeLinksExport({ profiles = [], exportedAt = Date.now(), appVersion = '' } = {}) {
  const built = (Array.isArray(profiles) ? profiles : []).filter(Boolean).map((p) => ({
    name: String(p.profileName || '').trim(),
    ...linksBody(p)
  }));
  const full = built.filter((b) => rowsIn(b.counts) > 0);
  const empty = built.filter((b) => rowsIn(b.counts) === 0).map((b) => b.name);
  const summary = full.map((b) => ({ name: b.name, counts: b.counts }));

  if (full.length <= 1) {
    const one = full[0] || built[0] || { name: '', body: [], counts: ZERO_COUNTS() };
    const lines = [...linksFileHeader({ profileName: one.name, exportedAt, appVersion }), ...one.body];
    return { text: lines.join('\n') + '\n', lines, counts: one.counts, profiles: summary, empty, sections: full.length };
  }

  const counts = ZERO_COUNTS();
  const lines = [...linksFileHeader({ profileName: '', exportedAt, appVersion })];
  // No comma and no quote in a header line: parseCsv splits a comment like any other row,
  // and the section test re-joins it — keeping header prose plain keeps that trivial.
  lines.push(`# ברשימה ${full.length} פרופילים — כל פרופיל בקטע משלו`);
  for (const b of full) {
    lines.push('#', sectionMarkerLine(b.name), ...b.body);
    for (const k of Object.keys(counts)) counts[k] += b.counts[k] | 0;
  }
  return { text: lines.join('\n') + '\n', lines, counts, profiles: summary, empty, sections: full.length };
}

/**
 * PURE: safe, dated, recognisable filename. Hebrew is KEPT (the parent has to recognise the
 * file); anything outside letters/digits/space/_/- is stripped and spaces become '-'.
 */
export function linksFileName(profileName, at = Date.now()) {
  const slug = [...String(profileName || '').trim()]
    .filter((ch) => /[\p{L}\p{N} _-]/u.test(ch)).join('')
    .replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    .slice(0, 40) || 'profile';
  return `kids-player-links-${slug}-${dateStamp(at)}.txt`;
}

/* ============================ reading the file (pure) ============================ */

/**
 * PURE: a links file -> a typed plan. TOTAL — never throws, on any input.
 *
 * looksLikeHtml runs FIRST: a parent who picked the wrong file, or a saved Drive
 * "request access" page, must hear "this is not a links file" and never "0 links found".
 * The interpretSheetResponse / interpretDriveDoc doctrine — an unreadable input is never
 * an empty one.
 *
 * -> { ok, error: null|'empty'|'html'|'no-links'|'too-big', profileName,
 *      channels, playlists, folders, videos, removedKeys, invalid, counts }
 * `folders` = [{ driveFolderId, srcUrl, title }]: Drive folder lines. The plan only CARRIES
 * them — applyLinksPlan never touches the network; app.js walks each one (importDriveFolder).
 */
export function parseLinksFile(text, { maxBytes = 2000000, max = LINKS_IMPORT_MAX } = {}) {
  const empty = {
    ok: false, error: 'empty', profileName: '',
    channels: [], playlists: [], folders: [], videos: [], removedKeys: [], invalid: [],
    counts: { channels: 0, playlists: 0, folders: 0, videos: 0, invalid: 0, removed: 0, total: 0, dropped: 0 },
    sections: []
  };
  let s;
  try { s = String(text ?? ''); } catch { return { ...empty, error: 'html' }; }
  if (!s.trim()) return empty;
  if (s.length > Math.max(1, maxBytes | 0)) return { ...empty, error: 'too-big' };
  if (looksLikeHtml(s)) return { ...empty, error: 'html' };

  let plans;
  let marked = false;
  try {
    // v1.0.93 — split into PROFILE SECTIONS. A marker is a COMMENT row, tested on the whole
    // line re-joined: a profile name may carry a comma, which parseCsv has already split.
    // Rows before the first marker are the unnamed section (a hand-edited list's stray
    // lines); same-named sections merge — the name IS the identity on import.
    const groups = new Map([['', []]]);
    let cur = groups.get('');
    for (const fields of parseCsv(s)) {
      const f = Array.isArray(fields) ? fields : [];
      const name = String(f[0] ?? '').trim().startsWith('#') ? sectionNameOf(f.join(',')) : null;
      if (name !== null) {
        marked = true;
        if (!groups.has(name)) groups.set(name, []);
        cur = groups.get(name);
        continue;
      }
      cur.push(fields);
    }
    plans = [...groups].map(([name, rows]) => ({ name, ...planRows(rows, max) }));
  } catch {
    // parseCsv and parseSourceRows are both documented never-throw, but a parser that is
    // "total by inspection" is not total: a future edit must not turn a bad file into a
    // crash on the parent's screen.
    return { ...empty, error: 'html' };
  }

  // The union is the "everything into ONE profile" answer, and the only shape an old,
  // unmarked file ever had — so for one section it IS that section, line for line.
  const union = unionPlans(plans, max);
  const counts = union.counts;
  const sections = plans.filter((p) => p.counts.total > 0);
  const profileName = !marked
    ? profileNameFromLines(s.split(/\r?\n/))
    : (sections.length === 1 ? sections[0].name : '');
  if (!marked && sections.length === 1) sections[0].name = profileName;
  return {
    ok: counts.total > 0,
    error: counts.total > 0 ? null : 'no-links',
    profileName,
    channels: union.channels, playlists: union.playlists, folders: union.folders, videos: union.videos,
    removedKeys: union.removedKeys, invalid: union.invalid, counts,
    sections
  };
}

/**
 * PURE: one group of tokenized rows -> a deduped, capped import plan. What a whole
 * single-profile file reduces to, and what every section of a multi-profile one does.
 */
function planRows(rows, max) {
  const parsed = parseSourceRows(rows);
  const seen = new Set();
  const channels = [];
  const playlists = [];
  const folders = [];
  const videos = [];
  let dropped = 0;
  const room = () => channels.length + playlists.length + folders.length + videos.length < Math.max(1, max | 0);

  for (const c of parsed.channelRows) {
    const id = 'ch:' + c.ref.by + ':' + c.ref.value;
    if (seen.has(id)) continue;
    if (!room()) { dropped += 1; continue; }
    seen.add(id);
    channels.push({ channelRef: c.ref, title: c.title, flag: c.flag });
  }
  for (const p of parsed.playlistRows) {
    const id = 'pl:' + p.playlistId;
    if (seen.has(id) || !PLAYLIST_ID.test(String(p.playlistId || ''))) continue;
    if (!room()) { dropped += 1; continue; }
    seen.add(id);
    playlists.push({ playlistId: p.playlistId, title: p.title, flag: p.flag });
  }
  const invalid = [...parsed.invalid];
  for (const f of parsed.folderRows) {
    const id = 'df:' + f.driveFolderId;
    if (seen.has(id)) continue;
    // v1.3.0 — every folder id is checked HERE, before anything can walk it: classify reads any
    // run of id characters out of a folder URL, and a line the export could never have written
    // (canonicalLinkFor uses the same pattern) is an unrecognised line, said as one.
    if (!DRIVE_FOLDER_ID.test(String(f.driveFolderId || ''))) { invalid.push({ kind: 'invalid', raw: f.srcUrl }); continue; }
    if (!room()) { dropped += 1; continue; }
    seen.add(id);
    folders.push({ driveFolderId: f.driveFolderId, srcUrl: f.srcUrl, title: f.title });
  }
  let ordinal = 0;
  for (const v of parsed.videoRows) {
    if (seen.has(v.key)) continue;
    if (!room()) { dropped += 1; continue; }
    seen.add(v.key);
    videos.push({
      key: v.key, type: v.type, id: v.id ?? null, url: v.url ?? null,
      srcUrl: v.srcUrl, driveId: v.driveId ?? null, title: v.title || '', rowIndex: ordinal
    });
    ordinal += 1;
  }

  const counts = {
    channels: channels.length, playlists: playlists.length, folders: folders.length, videos: videos.length,
    invalid: invalid.length, removed: parsed.removedKeys.length, dropped,
    total: channels.length + playlists.length + folders.length + videos.length
  };
  return { channels, playlists, folders, videos, removedKeys: parsed.removedKeys, invalid, counts };
}

/**
 * PURE: several section plans as ONE — deduped across sections, re-capped, and the videos
 * re-numbered so line order is still `rowIndex`. For a single plan it is that plan.
 */
function unionPlans(plans, max) {
  const cap = Math.max(1, max | 0);
  const seen = new Set();
  const channels = [];
  const playlists = [];
  const folders = [];
  const videos = [];
  const removed = new Set();
  const invalid = [];
  let dropped = 0;
  const room = () => channels.length + playlists.length + folders.length + videos.length < cap;
  const take = (id, push) => {
    if (seen.has(id)) return;
    if (!room()) { dropped += 1; return; }
    seen.add(id);
    push();
  };
  for (const p of plans) {
    dropped += p.counts.dropped | 0;
    for (const k of p.removedKeys) removed.add(k);
    invalid.push(...p.invalid);
    for (const c of p.channels) take('ch:' + c.channelRef.by + ':' + c.channelRef.value, () => channels.push(c));
    for (const pl of p.playlists) take('pl:' + pl.playlistId, () => playlists.push(pl));
    for (const f of p.folders || []) take('df:' + f.driveFolderId, () => folders.push(f));
    for (const v of p.videos) take(v.key, () => videos.push({ ...v, rowIndex: videos.length }));
  }
  const counts = {
    channels: channels.length, playlists: playlists.length, folders: folders.length, videos: videos.length,
    invalid: invalid.length, removed: removed.size, dropped,
    total: channels.length + playlists.length + folders.length + videos.length
  };
  return { channels, playlists, folders, videos, removedKeys: [...removed], invalid, counts };
}

/**
 * PURE (v1.0.93): which local profile each section of a multi-profile list goes to, when
 * the parent answers "every list to its own profile".
 *
 * The NAME is the identity — the same whitespace-collapsed comparison profileNameExists
 * uses, because a profile name is unique per Google account (v1.0.22). A name with no local
 * profile is to be CREATED; the caller must have pulled Drive first, or a sibling that
 * exists only on another device would be minted twice. A section with no name (stray
 * lines above the first marker) goes to the active profile.
 * -> [{ section, name, profileId|null, create }]
 */
export function matchSectionTargets({ sections = [], profiles = [], activeId = null } = {}) {
  const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const list = (Array.isArray(profiles) ? profiles : []).filter((p) => p && p.id);
  return (Array.isArray(sections) ? sections : []).filter(Boolean).map((section) => {
    const name = norm(section.name);
    if (!name) return { section, name: '', profileId: activeId || null, create: false };
    const hit = list.find((p) => norm(p.name) === name);
    return hit
      ? { section, name, profileId: hit.id, create: false }
      : { section, name, profileId: null, create: true };
  });
}

/* ================= the Drive FOLDER lines of one import (v1.3.0) =================
 *
 * A folder line is a whole Drive walk, so a links import handles them in two halves around
 * its ONE denied question (CLAUDE.md): LIST every line first (nothing written), ask once about
 * every removed key — the video rows' and the walks' together — then WALK each listed tree
 * with that answer. app.js supplies the I/O (gdrivepub's walk, importDriveFolder); these
 * functions never import it (applyLinksPlan's rule: linksfile.js does not reach Drive).
 */

/**
 * PURE: which folder lines are walked. At most `max` across ALL targets of the import, in list
 * order (a multi-profile list walks a line once per profile); the rest are REFUSED and said.
 * A line for a Drive folder the target's library already holds (`have`) is `existed` — the
 * paste path's own check — and costs no walk; a repeated line in one target counts once.
 * @param targets [{ folders: [{ driveFolderId, … }], have: Set<driveFolderId> }]
 * -> [{ walk: [folder], existed, refused }], in the order of `targets`
 */
export function planLinksFolderWalks(targets, { max = LINKS_FOLDER_IMPORT_MAX } = {}) {
  let left = Math.max(0, Number(max) | 0);
  return (listOf(targets) || []).map((t) => {
    const out = { walk: [], existed: 0, refused: 0 };
    const have = new Set(listOf(t && t.have) || []);
    const seen = new Set();
    for (const f of listOf(t && t.folders) || []) {
      const id = f && f.driveFolderId;
      if (!DRIVE_FOLDER_ID.test(String(id || '')) || seen.has(id)) continue;
      seen.add(id);
      if (have.has(id)) { out.existed += 1; continue; }
      if (left <= 0) { out.refused += 1; continue; }
      left -= 1;
      out.walk.push(f);
    }
    return out;
  });
}

/** PURE: how many files a listed tree holds (media or not) — what the import's valve counts. */
export function driveTreeFileCount(tree) {
  let n = 0;
  for (const node of (tree && Array.isArray(tree.folders) ? tree.folders : [])) {
    n += node && Array.isArray(node.files) ? node.files.length : 0;
  }
  return n;
}

/**
 * The LISTING half, every I/O handed in. Runs BEFORE the denied question and writes nothing.
 * Each planned line is listed with `fetchTree` until the walks have listed `filesMax` files
 * (the valve: the lines after it are `stopped`); a tree that cannot be read is `failed`
 * (never "an empty folder"); `deniedOf(tree, target, folder)` names the files of that tree the
 * TARGET removed before — against its own tombstones — and a throw there names none (those
 * files are then skipped by the walk, never revived without an answer).
 * @param targets [{ folders, have, … }] (each is handed back to deniedOf)
 * -> [{ walks: [{ folder, tree, denied }], existed, refused, failed, stopped }]
 */
export async function listLinksFolderWalks(targets, { fetchTree, deniedOf,
  max = LINKS_FOLDER_IMPORT_MAX, filesMax = LINKS_FOLDER_FILES_MAX } = {}) {
  const list = listOf(targets) || [];
  const planned = planLinksFolderWalks(list, { max });
  let listed = 0;
  const out = [];
  for (const [i, t] of list.entries()) {
    const p = planned[i];
    const r = { walks: [], existed: p.existed, refused: p.refused, failed: 0, stopped: 0 };
    for (const folder of p.walk) {
      if (listed >= filesMax) { r.stopped += 1; continue; }
      let tree = null;
      try { tree = await fetchTree(folder.driveFolderId); } catch { tree = null; }
      if (!tree || !tree.ok) { r.failed += 1; continue; }
      listed += driveTreeFileCount(tree);
      let denied = [];
      try { denied = [...new Set((listOf(deniedOf(tree, t, folder)) || []).filter((k) => typeof k === 'string'))]; } catch { denied = []; }
      r.walks.push({ folder, tree, denied });
    }
    out.push(r);
  }
  return out;
}

/**
 * PURE: the keys ONE target's share of the denied question covers — its video rows that hit
 * its OWN tombstones, and every file its folder walks found removed before — each once.
 * @param videos the target's plan.videos   @param deny its deny set (any iterable)
 * @param walks  listLinksFolderWalks' walks for it
 */
export function linksDeniedHits({ videos = [], deny = null, walks = [] } = {}) {
  const denied = new Set(listOf(deny) || []);
  const out = new Set();
  for (const v of listOf(videos) || []) if (v && denied.has(v.key)) out.add(v.key);
  for (const w of listOf(walks) || []) for (const k of (w && listOf(w.denied)) || []) out.add(k);
  return [...out];
}

/**
 * The WRITING half: each listed tree through `walk(w, yes)` — app.importDriveFolder with that
 * tree — and what came of it, in the fields plan.linksImportOutcome / linksSectionsOutcome say.
 *
 * `answer` is the list's ONE denied answer for this target: the keys the parent said yes to
 * (an empty Set for a no). Each walk receives a Set — its own removed keys the parent revived —
 * and NEVER null: null is what makes importDriveFolder raise its own question, and a links
 * list asks exactly once. A walk that throws or answers not-ok is `foldersFailed`.
 * @param listing one entry of listLinksFolderWalks' answer
 * -> { existed, folders, folderFiles, foldersFailed, foldersTruncated, foldersPartial,
 *      folderSkippedDenied, foldersStopped, foldersRefused }
 */
export async function walkLinksFolders(listing, { walk, answer = null } = {}) {
  const l = listing || {};
  const yesTo = new Set(listOf(answer) || []);
  const out = {
    existed: l.existed | 0, folders: 0, folderFiles: 0, foldersFailed: l.failed | 0,
    foldersTruncated: 0, foldersPartial: 0, folderSkippedDenied: 0,
    foldersStopped: l.stopped | 0, foldersRefused: l.refused | 0
  };
  for (const w of listOf(l.walks) || []) {
    const yes = new Set((listOf(w && w.denied) || []).filter((k) => yesTo.has(k)));
    let r = null;
    try { r = await walk(w, yes); } catch { r = null; }
    if (!r || !r.ok) { out.foldersFailed += 1; continue; }
    out.folders += 1;
    out.folderFiles += Math.max(0, r.added | 0);
    if (r.truncated) out.foldersTruncated += 1;
    if (r.partial) out.foldersPartial += 1;
    out.folderSkippedDenied += Math.max(0, r.skippedDenied | 0);
  }
  return out;
}

/* ============================ the I/O half ============================ */

/**
 * Read what an export needs. The SAME two-scope expression exportProfileSnapshot uses:
 * a profile's content lives in its personal scope and in its (possibly shared) library.
 * -> { subscriptions, channelMeta, videos, folders, denied }
 */
export async function collectLinksExport(profileId) {
  const db = await import('./db.js');
  const src = await db.getSources(profileId);
  const lib = src && src.libraryId;
  const scopes = [db.profScope(profileId), ...(lib ? [lib] : [])];

  const stored = [];
  for (const s of scopes) stored.push(...(await db.loadMergeIndex(s)).values());
  // The custom folders from the SAME scopes: a Drive-imported tree travels as one link.
  const folders = [];
  for (const s of scopes) folders.push(...(await db.listCustomFolders(s)));
  // What THIS device's Drive walks saw, from the same scopes (device-local meta): a Drive file
  // rides on its tree's folder line only if the walk of that tree found it (driveFolderExportPlan).
  const walks = [];
  for (const s of scopes) walks.push(await db.getMeta(driveWalkMetaKey(s)));
  const videos = annotateDriveWalks(stored, walks);
  // The DELETED ones (deny keys) from the same scopes. A deleted Drive file is still on Drive,
  // so a folder line would walk it back onto another device: driveFolderExportPlan holds the trees.
  const denied = new Set();
  for (const s of scopes) for (const k of await db.loadDenySet(s)) denied.add(k);

  const subscriptions = lib ? await db.listLibraryChannels(lib) : [];
  const channelMeta = new Map();
  for (const c of subscriptions) {
    const ch = await db.getChannel(c.channelId);
    if (ch) channelMeta.set(c.channelId, { title: ch.title || '' });
  }
  return { subscriptions, channelMeta, videos, folders, denied: [...denied] };
}

/**
 * Apply a parsed plan to ONE profile. Dialogs live in app.js; this does the writes.
 *
 * NEVER writes a deny row (a removal line in an imported file must not deny a key on every
 * device forever), and never re-classifies by hand — the rows it receives are
 * classifySourceRow output.
 *
 * @param opts { reviveKeys:Set<string>, resolveRef(ref)->channelId|null, onProgress, now }
 * -> { channels, playlists, videos, existed, skippedDenied, revived, failed }
 */
export async function applyLinksPlan(profileId, plan, {
  reviveKeys = new Set(), resolveRef = null, onProgress = () => {}, now = Date.now()
} = {}) {
  const db = await import('./db.js');
  const src = await db.getSources(profileId);
  const scope = (src && src.libraryId) || db.profScope(profileId);
  const out = { channels: 0, playlists: 0, videos: 0, existed: 0, skippedDenied: 0, revived: 0, failed: 0 };

  const known = new Set((await db.listLibraryChannels(scope)).map((c) => c.channelId));
  const total = (plan.channels || []).length + (plan.playlists || []).length + (plan.videos || []).length;
  let done = 0;
  const tick = () => { done += 1; try { onProgress(done, total); } catch {} };

  let order = known.size;
  for (const row of plan.channels || []) {
    let channelId = null;
    try {
      channelId = row.channelRef && row.channelRef.by === 'id'
        ? row.channelRef.value
        : (resolveRef ? await resolveRef(row.channelRef) : null);
    } catch { channelId = null; }
    tick();
    // One bad ref must not kill the import (sync2's rule) — it is counted and named.
    if (!channelId) { out.failed += 1; continue; }
    if (known.has(channelId)) { out.existed += 1; continue; }
    known.add(channelId);
    order += 1;
    await db.putLibraryChannel(channelRowSubscription(
      { channelId, title: row.title, flag: row.flag }, { ...src, libraryId: scope }, { now, order }
    ));
    out.channels += 1;
  }

  for (const row of plan.playlists || []) {
    tick();
    if (known.has(row.playlistId)) { out.existed += 1; continue; }
    known.add(row.playlistId);
    order += 1;
    await db.putLibraryChannel(channelRowSubscription(
      { playlistId: row.playlistId, kind: 'playlist', title: row.title, flag: row.flag },
      { ...src, libraryId: scope }, { now, order }
    ));
    out.playlists += 1;
  }

  // Videos: ONE batch. Per-row puts (and per-row refreshes) are what made addClassifiedRow
  // the wrong helper for a 300-line file.
  const denied = new Set([...(await db.loadDenySet(scope)), ...(await db.loadDenySet(db.profScope(profileId)))]);
  const batch = [];
  for (const row of plan.videos || []) {
    tick();
    if (denied.has(row.key)) {
      if (!reviveKeys.has(row.key)) { out.skippedDenied += 1; continue; }
      // The one sanctioned revoke: unDeny writes `removedAt`, so the revocation is an EVENT
      // that out-merges a peer's stale ACTIVE tombstone (v1.0.10).
      for (const s of new Set([scope, db.profScope(profileId)])) await db.unDeny(s, row.key);
      out.revived += 1;
    }
    if (await db.getVideo(scope, row.key)) { out.existed += 1; continue; }
    const title = row.title || (row.type === 'file' ? titleFromFileUrl(row.srcUrl || row.url) : '');
    batch.push(manualVideoRecord({
      row, scope, title, origin: 'sheet-row', rowIndex: row.rowIndex,
      sortKey: sortKeyFor({ origin: 'sheet-row', rowIndex: row.rowIndex }), now
    }));
  }
  if (batch.length) {
    await db.putVideos(batch);
    out.videos = batch.length;
  }
  return out;
}
