// drivemedia.js — Drive I/O for "a recorded message from the parent" (v1.2.0).
//
// LAYER: I/O, and EVERYTHING it touches is injected (the page's fetch, the token, the ids
// it must never delete), so node drives this very module against an in-memory Drive. It
// imports only the pure rules (medialogic.js); app.js builds the one instance.
//
// WHY THE PAGE'S OWN `fetch` AND NOT platform.httpRequest. A recording is tens of
// megabytes. The native HTTP bridge carries a body as a base64 STRING — the whole file,
// inflated by a third, copied across the bridge — and only from Android 8 up. `fetch`
// takes the File itself and answers with a Blob; neither ever becomes a JS string. It is
// also why nothing here can fall back to a public CORS proxy: there is no such path in
// this file, and a family's recording has no business on a third party's server.
//
// NOTHING HERE THROWS, and nothing here asks a person for anything: the token is whatever
// a SILENT authorization answers. This runs on the child's tablet too — a consent screen
// must never come up there because a parent sent a video.
//
// THE ONE DESTRUCTIVE CALL IS sweep(): it DELETES files, permanently, in the Drive that
// holds the family's backup. WHAT it may name is medialogic.retentionPlan's decision;
// what this module adds is that it removes NOTHING when it could not read which file is
// the backup.

import {
  MEDIA_ONE_REQUEST_MAX, isDriveId, mediaAccept, mediaMetadata, multipartEnds, isUploadSession, mediaTransferTimeoutMs,
  readUploadResult, readMediaInfo, sweepCutoff, sweepQuery, readSweepList, retentionPlan, OPAQUE_MIME,
  MEDIA_NAME_PREFIX, MEDIA_TAG_KEY
} from './medialogic.js';

import {
  PEEK_CLIP_MIME, PEEK_NAME_PREFIX, PEEK_SWEEP_MAX, peekClipsQuery, peekFolderQuery, peekFolderMetadata,
  peekClipMetadata, pickPeekFolder, peekCutoff, peekRetentionPlan, readPeekList, PEEK_TAG_KEY, PEEK_FOLDER_TAG_KEY
} from './peeklogic.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

/** "Is this file a recording, and how large?" — a question the tablet asks before it
 *  fetches anything. Short: the answer to the parent waits on it, and it covers the TOKEN
 *  the question is asked with as well as the question. */
export const INFO_TIMEOUT_MS = 3500;
/** A small call that is not a transfer (opening an upload, listing, removing one file),
 *  and the longest a token is waited for. The recording itself is given a wait that grows
 *  with its size (medialogic.mediaTransferTimeoutMs). */
export const CALL_TIMEOUT_MS = 8000;

/** token() → "nobody answered in time". Told apart from null — "this device has none". */
const SLOW = false;

const UPLOAD_FIELDS = 'id,createdTime';
const INFO_FIELDS = 'id,mimeType,size,trashed,appProperties';
const SWEEP_FIELDS = 'files(id,name,createdTime,appProperties)';
/** The clips a parent sees: their id, name, Drive's own creation stamp, size and tag. */
const CLIP_LIST_FIELDS = 'files(id,name,createdTime,size,appProperties)';

const SEALED_TAG_RE = /^kp[A-Z][A-Za-z]{1,14}$/;
const SEALED_PREFIX_RE = /^kids-player-[a-z]{2,16}-$/;

/** The sealed kinds a door is built with → a frozen { tag: prefix }. An entry whose tag or prefix
 *  is not plain, or is a recording's or a clip's (or a prefix of one / one of them a prefix of
 *  it), is dropped; so is a tag or prefix used twice. Anything else → no kinds at all. */
export function readSealedKinds(x) {
  const out = {};
  if (!x || typeof x !== 'object' || Array.isArray(x)) return Object.freeze(out);
  const taken = [MEDIA_NAME_PREFIX, PEEK_NAME_PREFIX];
  const usedTags = new Set([MEDIA_TAG_KEY, PEEK_TAG_KEY, PEEK_FOLDER_TAG_KEY]);
  let entries;
  try { entries = Object.entries(x); } catch { return Object.freeze(out); }
  for (const [tag, prefix] of entries) {
    if (!SEALED_TAG_RE.test(tag) || typeof prefix !== 'string' || !SEALED_PREFIX_RE.test(prefix)) continue;
    if (usedTags.has(tag) || taken.some((p) => p.startsWith(prefix) || prefix.startsWith(p))) continue;
    usedTags.add(tag);
    taken.push(prefix);
    out[tag] = prefix;
  }
  return Object.freeze(out);
}

/** A fresh, unguessable multipart boundary: the file's own bytes cannot contain it. */
function randomBoundary() {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * @param fetchFn       the page's fetch
 * @param getToken      async → a Drive access token, or null. MUST be silent (no UI).
 * @param dropToken     called on a 401: the token is dead now, whatever its age. May be
 *                      left out: a hook that is not there is a hook that failed, and
 *                      neither is the call's failure.
 * @param protectedIds  async → the ids sweep() must never remove (the family's backup).
 *                      THROWS when they could not be read — and then nothing is removed.
 * @param folderMime    the Drive folder type, handed in (gdrivepub's DRIVE_FOLDER_MIME), so that
 *                      no module but gdrivepub names it. Not a plain MIME type → no clips folder
 *                      is searched for or made, and a clip goes to the Drive root instead.
 */
export function makeDriveMedia({
  fetchFn,
  getToken,
  dropToken,
  protectedIds,
  now = () => Date.now(),
  boundary = randomBoundary,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  folderMime = null,
  sealedKinds = null
} = {}) {
  /** `work()`, or `late` once `ms` have passed — whichever is first. What is still running
   *  is not cut here: every call it makes carries its own timer. */
  async function within(ms, work, late) {
    let timer = null;
    try {
      return await Promise.race([work(), new Promise((resolve) => { timer = setTimer(() => resolve(late), ms); })]);
    } finally {
      if (timer !== null) clearTimer(timer);
    }
  }

  /** → the token, or null: this device is not connected to the family's Drive. (An empty
   *  string is no token either — every caller asks "is there one?", never "is it null?".) */
  async function readToken() {
    try {
      const t = await getToken();
      return typeof t === 'string' ? t : null;
    } catch { return null; }
  }

  /**
   * → the token · null (not connected) · SLOW (nobody answered in CALL_TIMEOUT_MS).
   * ⚠️ THE WAIT IS BOUNDED. A token comes from a native authorization that has no timeout
   * of its own, and a silent request JOINS one already under way — a consent screen a
   * parent left open on this very device. An unbounded wait here was an unbounded wait for
   * the tablet's answer, and a "send" button asleep for ever (review finding).
   */
  const token = () => within(CALL_TIMEOUT_MS, readToken, SLOW);

  /**
   * One call → { status, data, session }. status 0 = there was no HTTP answer (offline, a
   * timeout, a refused preflight). `as`: 'json' (the default) | 'blob' — the body as it
   * came, WHATEVER the status: what a status means is the caller's to say.
   * The timer stays armed while the body is read.
   * `signal`: the caller's own "never mind" — it ends the call at once, body included, and
   * the answer is the one a dead line gives (status 0).
   */
  async function call(tok, method, url, { headers = null, body, timeoutMs = CALL_TIMEOUT_MS, as = 'json', signal = null } = {}) {
    const ctl = new AbortController();
    const timer = setTimer(() => { try { ctl.abort(); } catch { /* already settled */ } }, timeoutMs);
    if (signal) {
      if (signal.aborted) ctl.abort();
      else signal.addEventListener('abort', () => ctl.abort());
    }
    try {
      const init = {
        method, signal: ctl.signal, headers: { Authorization: 'Bearer ' + tok, ...(headers || {}) },
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer'
      };
      if (body !== undefined) init.body = body;
      const res = await fetchFn(url, init);
      const status = res.status;
      if (status === 401) { try { dropToken(); } catch { /* the caller's hook is not our failure */ } }
      let data = null;
      if (as === 'blob') data = await res.blob();
      else { try { data = JSON.parse(await res.text()); } catch { data = null; } }
      let session = null;
      try { session = res.headers && typeof res.headers.get === 'function' ? res.headers.get('Location') : null; } catch { session = null; }
      return { status, data, session };
    } catch {
      return { status: 0, data: null, session: null };
    } finally {
      clearTimer(timer);
    }
  }

  /** readUploadResult, with the HTTP status of a FAILURE kept beside it: a clip's retry must tell
   *  "that folder is gone" (a 404) from every other refusal. The status never leaves this module. */
  function uploadResult(r) {
    const got = readUploadResult(r.status, r.data);
    return got.ok ? got : { ...got, status: r.status };
  }

  /** A file past Drive's one-request size: open an upload session, then send the bytes.
   *  → the upload's result, or null = "no session could be opened" (the caller then sends
   *  it in one request after all: a WebView that cannot READ the session address — the
   *  header is another origin's to expose — must cost a slower upload, not the feature). */
  async function uploadInSession(tok, file, mime, meta) {
    const open = await call(tok, 'POST', `${UPLOAD}/files?uploadType=resumable&fields=${UPLOAD_FIELDS}`, {
      headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(meta)
    });
    if (open.status === 200 && isUploadSession(open.session)) {
      const put = await call(tok, 'PUT', open.session, { headers: { 'Content-Type': mime }, body: file, timeoutMs: mediaTransferTimeoutMs(file.size) });
      return uploadResult(put);
    }
    // a dead token or a full Drive would answer the one-request route the same way —
    // after the whole file had been sent to hear it
    const why = readUploadResult(open.status, open.data);
    return why.error === 'auth' || why.error === 'quota' ? why : null;
  }

  async function uploadInOne(tok, file, mime, meta, opts) {
    const ends = multipartEnds(meta, mime, boundary(), opts);
    if (!ends) return { ok: false, error: 'refused' };
    const r = await call(tok, 'POST', `${UPLOAD}/files?uploadType=multipart&fields=${UPLOAD_FIELDS}`, {
      headers: { 'Content-Type': ends.contentType }, body: new Blob([ends.head, file, ends.tail]), timeoutMs: mediaTransferTimeoutMs(file.size)
    });
    return uploadResult(r);
  }

  /** The moment Drive stamped on a file it has just taken → ms, or null. */
  async function stampOf(tok, id) {
    const r = await call(tok, 'GET', `${DRIVE}/files/${id}?fields=${UPLOAD_FIELDS}`);
    const got = readUploadResult(r.status, r.data);
    return got.ok && got.id === id ? got.at : null;
  }

  /**
   * Put a recording in the family's Drive → { ok: true, id, at } | { ok: false, error }.
   * `at` is the moment DRIVE stamped on it (ms) or null — what sweep() measures age from.
   * error: medialogic.mediaErrorText knows every one of them.
   */
  async function upload(file) {
    const a = mediaAccept(file);
    if (!a.ok) return { ok: false, error: a.error };
    const tok = await token();
    if (tok === SLOW) return { ok: false, error: 'network' };
    if (!tok) return { ok: false, error: 'no-token' };
    const meta = mediaMetadata({ kind: a.kind, mime: a.mime, name: file.name, at: now() });
    let r = a.size > MEDIA_ONE_REQUEST_MAX ? await uploadInSession(tok, file, a.mime, meta) : null;
    if (!r) r = await uploadInOne(tok, file, a.mime, meta);
    if (!r.ok) return { ok: false, error: r.error };
    // Drive's stamp is the only clock the sweep trusts. An answer that came WITHOUT it (the
    // last answer of an upload session describes the file Drive's own way) is asked for it
    // — or nothing would ever be swept after a large upload, and most videos are large.
    const at = r.at === null ? await stampOf(tok, r.id) : r.at;
    return { ok: true, id: r.id, at };
  }

  /**
   * What is the file a `media` command names? → medialogic.readMediaInfo's answer, or
   * { state: 'no-token' } when this device is not signed in to the family's Drive.
   * The id goes into a URL path: one that is not shaped like a Drive id is never sent.
   *
   * ONE deadline for the token AND the question (INFO_TIMEOUT_MS), answered 'unreadable':
   * the tablet's answer to the parent waits on both, and the token's wait used to stand
   * outside it — a slow authorization was reported as a slow TABLET (review finding).
   */
  async function info(id) {
    if (!isDriveId(id)) return { state: 'foreign' };
    return within(INFO_TIMEOUT_MS, async () => {
      const tok = await readToken();
      if (!tok) return { state: 'no-token' };
      const r = await call(tok, 'GET', `${DRIVE}/files/${id}?fields=${INFO_FIELDS}`, { timeoutMs: INFO_TIMEOUT_MS });
      return readMediaInfo(r.status, r.data);
    }, { state: 'unreadable' });
  }

  /**
   * Fetch a recording info() approved → { ok: true, blob } | { ok: false }.
   * A body that is not the size Drive said the file has is a transfer that was cut — or is
   * not that file — and is never handed to a player.
   * `signal` (an AbortSignal) lets the caller give the transfer UP: a card closed while
   * its recording was on its way must not go on pulling up to 64 MB for nobody.
   */
  async function download(inf, { signal = null } = {}) {
    const i = inf && typeof inf === 'object' ? inf : {};
    if (!isDriveId(i.id)) return { ok: false };
    const tok = await token();
    if (!tok) return { ok: false };
    const r = await call(tok, 'GET', `${DRIVE}/files/${i.id}?alt=media`, { timeoutMs: mediaTransferTimeoutMs(i.size), as: 'blob', signal });
    const got = r.status === 200 ? r.data : null; // only a 200 is the file: a refusal has a body too
    if (!got || got.size !== i.size) return { ok: false };
    // the player is told the type DRIVE holds for the file, not whatever the transfer was
    // labelled with on its way
    return { ok: true, blob: got.type === i.mime ? got : got.slice(0, got.size, i.mime) };
  }

  /**
   * Remove recordings older than a day, measured from `uploadedAt` — the moment Drive
   * stamped on OUR upload a moment ago → how many were removed. Best effort and silent:
   * these are transport copies (each parent still has the original on the phone), and they
   * are deleted for good rather than moved to the trash, which would go on counting against
   * the family's storage for a month.
   */
  async function sweep(uploadedAt) {
    const cutoff = sweepCutoff(uploadedAt);
    const q = sweepQuery(cutoff);
    if (!q) return 0;
    let protect;
    try { protect = await protectedIds(); } catch { return 0; }
    if (!Array.isArray(protect)) return 0;
    const tok = await token();
    if (!tok) return 0;
    const list = await call(tok, 'GET', `${DRIVE}/files?q=${encodeURIComponent(q)}&spaces=drive&orderBy=createdTime&pageSize=100&fields=${SWEEP_FIELDS}`);
    // a list that could not be read has no files, and the plan for no files is nothing
    const { files } = readSweepList(list.status, list.data);
    let removed = 0;
    for (const id of retentionPlan(files, cutoff, { protect })) {
      const r = await call(tok, 'DELETE', `${DRIVE}/files/${id}`);
      if (r.status === 204) removed += 1;
      else if (r.status === 0 || r.status === 401) break; // no line, or no token: the rest would hear the same
    }
    return removed;
  }

  /* ---------------- the overt peek's clips (v1.3.0) — the same door, the same rules ----------------
   * A clip is a SEALED file (remotecrypto.sealBytes) in the family's own Drive, tagged with the
   * clip tag. Clips are listed, read and deleted by THAT tag and name prefix only (peeklogic),
   * and the sweep removes nothing when the backup's ids cannot be read. */

  let clipFolderId = null;

  /** → the clips folder's id: found by its tag (the oldest), or made once. null when there is
   *  none and none could be made. A failed LIST is never read as "no folder" — that is how a
   *  second folder would be made beside the first. */
  async function clipFolder() {
    if (clipFolderId) return clipFolderId;
    const query = peekFolderQuery(folderMime);
    const meta = peekFolderMetadata(folderMime);
    if (!query || !meta) return null; // no usable folder type: the clip goes to the root, still tagged
    const tok = await token();
    if (!tok || tok === SLOW) return null;
    const found = await call(tok, 'GET', `${DRIVE}/files?q=${encodeURIComponent(query)}&spaces=drive&orderBy=createdTime&pageSize=10&fields=files(id,mimeType,trashed,appProperties,createdTime)`);
    if (found.status !== 200 || !found.data || !Array.isArray(found.data.files)) return null;
    const existing = pickPeekFolder(found.data.files, folderMime);
    if (existing && isDriveId(existing)) { clipFolderId = existing; return existing; }
    const made = await call(tok, 'POST', `${DRIVE}/files?fields=id`, {
      headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(meta)
    });
    const id = made.status === 200 && made.data && typeof made.data.id === 'string' ? made.data.id : null;
    if (id && isDriveId(id)) { clipFolderId = id; return id; }
    return null;
  }

  /** Put a SEALED clip in the family's Drive → { ok: true, id, at } | { ok: false, error }.
   *  A clip with no folder still goes up (to the root, still tagged): a clip that could not
   *  be filed is never a clip that was dropped. */
  async function uploadClip(sealed, name) {
    if (!(sealed instanceof Uint8Array) || sealed.length === 0) return { ok: false, error: 'empty' };
    if (typeof name !== 'string' || !name.startsWith(PEEK_NAME_PREFIX)) return { ok: false, error: 'refused' };
    const tok = await token();
    if (tok === SLOW) return { ok: false, error: 'network' };
    if (!tok) return { ok: false, error: 'no-token' };
    let folderId = await clipFolder();
    let r = await sendClip(tok, sealed, name, folderId);
    // The folder this device remembers may have been deleted in Drive since it was found: Drive
    // answers 404 for a parent it no longer has, and every later clip would be refused the same
    // way. Find the folder again (or make it) and send the clip once more, into that one.
    if (!r.ok && r.status === 404 && folderId) {
      clipFolderId = null;
      folderId = await clipFolder();
      r = await sendClip(tok, sealed, name, folderId);
    }
    if (!r.ok) return { ok: false, error: r.error };
    const at = r.at === null ? await stampOf(tok, r.id) : r.at;
    return { ok: true, id: r.id, at };
  }

  /** One clip, sent into the given folder (null = the root) → the upload's result. */
  async function sendClip(tok, sealed, name, folderId) {
    const file = new Blob([sealed], { type: PEEK_CLIP_MIME });
    const meta = peekClipMetadata({ name, folderId });
    let r = file.size > MEDIA_ONE_REQUEST_MAX ? await uploadInSession(tok, file, PEEK_CLIP_MIME, meta) : null;
    if (!r) r = await uploadInOne(tok, file, PEEK_CLIP_MIME, meta, { opaque: true });
    return r;
  }

  /** The newest clips (up to 100), read the way peeklogic.readPeekList reads them → { ok, files }. */
  async function listClips() {
    const tok = await token();
    if (!tok || tok === SLOW) return { ok: false, files: [] };
    const r = await call(tok, 'GET', `${DRIVE}/files?q=${encodeURIComponent(peekClipsQuery())}&spaces=drive&orderBy=createdTime%20desc&pageSize=100&fields=${CLIP_LIST_FIELDS}`);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.files)) return { ok: false, files: [] };
    return { ok: true, files: readPeekList(r.data.files) };
  }

  /** A clip's SEALED bytes (listClips' entry) → { ok, bytes } | { ok: false }. Only a 200 whose
   *  size is the one Drive listed is the clip. */
  async function downloadClip(clip) {
    const c = clip && typeof clip === 'object' ? clip : {};
    if (!isDriveId(c.id)) return { ok: false };
    const tok = await token();
    if (!tok || tok === SLOW) return { ok: false };
    const r = await call(tok, 'GET', `${DRIVE}/files/${c.id}?alt=media`, { timeoutMs: mediaTransferTimeoutMs(Number(c.size) || 0), as: 'blob' });
    if (r.status !== 200 || !r.data) return { ok: false };
    const got = r.data;
    if (Number(c.size) > 0 && got.size !== Number(c.size)) return { ok: false };
    return { ok: true, bytes: new Uint8Array(await got.arrayBuffer()) };
  }

  /** Remove the clips older than the keep period, measured by DRIVE's creation stamp → how many
   *  were removed. What may be named is peekRetentionPlan's decision; the backup's ids are passed
   *  in as protected, and NOTHING is removed when they cannot be read (the message sweep's rule). */
  async function sweepClips(nowMs = now()) {
    const cutoff = peekCutoff(nowMs);
    if (!Number.isFinite(cutoff)) return 0;
    let protect;
    try { protect = await protectedIds(); } catch { return 0; }
    if (!Array.isArray(protect)) return 0;
    const tok = await token();
    if (!tok || tok === SLOW) return 0;
    const list = await call(tok, 'GET', `${DRIVE}/files?q=${encodeURIComponent(peekClipsQuery())}&spaces=drive&orderBy=createdTime&pageSize=100&fields=${SWEEP_FIELDS}`);
    if (list.status !== 200 || !list.data || !Array.isArray(list.data.files)) return 0;
    let removed = 0;
    for (const id of peekRetentionPlan(list.data.files, cutoff, { protect, max: PEEK_SWEEP_MAX })) {
      const r = await call(tok, 'DELETE', `${DRIVE}/files/${id}`);
      if (r.status === 204) removed += 1;
      else if (r.status === 0 || r.status === 401) break; // no line, or no token: the rest would hear the same
    }
    return removed;
  }

  /* ---------------- other SEALED files (v1.3.x: the location point) — the same door ----------------
   * A sealed file is opaque bytes (OPAQUE_MIME, admitted by multipartEnds only as {opaque: true})
   * carrying EXACTLY ONE appProperty, its kind's tag. The kinds are a closed table, tag → name
   * prefix, handed in ONCE when the door is built (`sealedKinds`; app.js passes locationlogic's
   * LOC_TAG → LOC_PREFIX) and checked here: a kind may not reuse a recording's or a clip's tag or
   * prefix. A file listed or deleted here must carry its kind's tag AND prefix AND no other
   * property — the backup carries two of its own, so it can never pass, whatever its id or name.
   * Deciding WHICH old files go is the caller's pure plan (with the backup's ids protected); this
   * door only refuses to touch anything that is not provably that kind. */

  const SEALED_KINDS = readSealedKinds(sealedKinds);
  /** A point is a few hundred bytes; anything near this is not one. */
  const SEALED_MAX_BYTES = 64 * 1024;
  const SEALED_NAME_RE = /^[A-Za-z0-9._-]{1,160}$/;
  const SEALED_LIST_FIELDS = 'files(id,name,createdTime,size,appProperties)';

  /** Is (tag, prefix) one of the table's kinds? */
  const sealedKind = (tag, prefix) => typeof tag === 'string'
    && Object.prototype.hasOwnProperty.call(SEALED_KINDS, tag) && SEALED_KINDS[tag] === prefix;

  /** Does this Drive file carry exactly the kind's tag, the kind's name, and nothing else? */
  function isSealedOf(f, tag, prefix) {
    if (!f || typeof f !== 'object' || !isDriveId(f.id) || f.trashed === true) return false;
    if (typeof f.name !== 'string' || !f.name.startsWith(prefix) || !SEALED_NAME_RE.test(f.name)) return false;
    const p = f.appProperties;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
    const keys = Object.keys(p);
    return keys.length === 1 && keys[0] === tag && p[tag] === '1';
  }

  const sealedQuery = (tag) => "appProperties has { key='" + tag + "' and value='1' } and trashed = false";

  /** Put a SEALED file of a known kind in the family's Drive (root, tagged) →
   *  { ok: true, id, at } | { ok: false, error }. Refused before the network: an unknown kind,
   *  a name outside its prefix, empty or oversized bytes. */
  async function uploadSealedFile({ tag, prefix, name, bytes } = {}) {
    if (!sealedKind(tag, prefix)) return { ok: false, error: 'refused' };
    if (typeof name !== 'string' || !name.startsWith(prefix) || !SEALED_NAME_RE.test(name)) return { ok: false, error: 'refused' };
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { ok: false, error: 'empty' };
    if (bytes.length > SEALED_MAX_BYTES) return { ok: false, error: 'size' };
    const tok = await token();
    if (tok === SLOW) return { ok: false, error: 'network' };
    if (!tok) return { ok: false, error: 'no-token' };
    const meta = { name, mimeType: OPAQUE_MIME, appProperties: { [tag]: '1' } };
    const r = await uploadInOne(tok, new Blob([bytes], { type: OPAQUE_MIME }), OPAQUE_MIME, meta, { opaque: true });
    if (!r.ok) return { ok: false, error: r.error };
    const at = r.at === null ? await stampOf(tok, r.id) : r.at;
    return { ok: true, id: r.id, at };
  }

  /** The sweep's pages: at most this many pages of 100, oldest first, per call (per launch). */
  const SEALED_SWEEP_PAGES = 5;

  /** One listed entry → { id, name, createdAt, size }, or null when it is not provably the kind. */
  function sealedEntry(f, tag, prefix) {
    if (!isSealedOf(f, tag, prefix)) return null;
    const at = typeof f.createdTime === 'string' ? Date.parse(f.createdTime) : NaN;
    const size = Number(f.size);
    return {
      id: f.id, name: f.name,
      createdAt: Number.isFinite(at) && at > 0 ? at : null,
      size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0
    };
  }

  /** The sealed files of a kind → { ok: true, files: [{ id, name, createdAt, size }] } or
   *  { ok: false, files: [] } — a list that could not be read is never an empty one. createdAt is
   *  DRIVE's creation stamp in ms, or null when it cannot be read.
   *  Default: the newest 100, newest first (the phone's history).
   *  `oldestFirst: true` (the launch sweep): OLDEST first, paged, at most SEALED_SWEEP_PAGES pages
   *  of 100 — a newest-first page would never reach the files that are due. A page that cannot be
   *  read fails the whole list. */
  async function listSealedFiles({ tag, prefix, oldestFirst } = {}) {
    if (!sealedKind(tag, prefix)) return { ok: false, files: [] };
    const tok = await token();
    if (!tok || tok === SLOW) return { ok: false, files: [] };
    const old = oldestFirst === true;
    const base = `${DRIVE}/files?q=${encodeURIComponent(sealedQuery(tag))}&spaces=drive`
      + `&orderBy=${old ? 'createdTime' : 'createdTime%20desc'}&pageSize=100`
      + `&fields=${old ? 'nextPageToken,' : ''}${SEALED_LIST_FIELDS}`;
    const files = [];
    let pageToken = '';
    for (let page = 0; page < (old ? SEALED_SWEEP_PAGES : 1); page += 1) {
      const r = await call(tok, 'GET', pageToken ? `${base}&pageToken=${encodeURIComponent(pageToken)}` : base);
      if (r.status !== 200 || !r.data || !Array.isArray(r.data.files)) return { ok: false, files: [] };
      for (const f of r.data.files) {
        const e = sealedEntry(f, tag, prefix);
        if (e) files.push(e);
      }
      pageToken = old && typeof r.data.nextPageToken === 'string' ? r.data.nextPageToken : '';
      if (!pageToken) break;
    }
    const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    files.sort(old
      ? (a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || byId(a, b)
      : (a, b) => (b.createdAt || 0) - (a.createdAt || 0) || byId(a, b));
    return { ok: true, files };
  }

  /** A sealed file's bytes ({ id, size? } from listSealedFiles) → { ok: true, bytes } | { ok: false }.
   *  Only a 200 — of the listed size, when one was listed — is the file. */
  async function downloadSealedFile(entry) {
    const e = entry && typeof entry === 'object' ? entry : {};
    if (!isDriveId(e.id)) return { ok: false };
    const tok = await token();
    if (!tok || tok === SLOW) return { ok: false };
    const r = await call(tok, 'GET', `${DRIVE}/files/${e.id}?alt=media`, { as: 'blob' });
    if (r.status !== 200 || !r.data) return { ok: false };
    const got = r.data;
    if (Number(e.size) > 0 && got.size !== Number(e.size)) return { ok: false };
    if (got.size > SEALED_MAX_BYTES) return { ok: false };
    return { ok: true, bytes: new Uint8Array(await got.arrayBuffer()) };
  }

  /** Delete ONE sealed file for good → { ok: true } | { ok: false, error }. Drive is asked what
   *  the id IS first, and the file is removed only when it carries the kind's tag and prefix and
   *  no other property (never the backup, whatever a caller's plan said). */
  async function deleteSealedFile({ tag, prefix, id } = {}) {
    if (!sealedKind(tag, prefix) || !isDriveId(id)) return { ok: false, error: 'refused' };
    const tok = await token();
    if (tok === SLOW) return { ok: false, error: 'network' };
    if (!tok) return { ok: false, error: 'no-token' };
    const look = await call(tok, 'GET', `${DRIVE}/files/${id}?fields=id,name,trashed,appProperties`);
    if (look.status === 0) return { ok: false, error: 'network' };
    if (look.status !== 200 || !look.data || look.data.id !== id || !isSealedOf(look.data, tag, prefix)) return { ok: false, error: 'refused' };
    const r = await call(tok, 'DELETE', `${DRIVE}/files/${id}`);
    if (r.status === 204) return { ok: true };
    return { ok: false, error: r.status === 0 ? 'network' : r.status === 401 ? 'auth' : 'refused' };
  }

  return {
    upload, info, download, sweep, uploadClip, listClips, downloadClip, sweepClips,
    uploadSealedFile, listSealedFiles, downloadSealedFile, deleteSealedFile
  };
}
