// The account-switch audit, G4 and G3: a backup FOUND BY SEARCH is read before it is written (decidePush and
// pushDrive), and a stored file id that is gone (404) is searched for before a pull concludes "no backup yet".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decidePush, needRemoteRead } from '../www/js/drive.js';

const SRC = readFileSync(new URL('../www/js/drive.js', import.meta.url), 'utf8');

/** The text of one top-level function: from its header to the brace that closes it at column 0. */
function fnText(header) {
  const start = SRC.indexOf(header);
  assert.ok(start >= 0, header + ' exists');
  const end = SRC.indexOf('\n}\n', start);
  assert.ok(end > start, header + ' closes');
  return SRC.slice(start, end + 3);
}

test('G4: a file FOUND BY SEARCH is read before it is written, whatever its version says', () => {
  // The planted regression: the "same version as our last write" shortcut ran for a searched file, so a file of
  // another account (or a re-created backup) at the same version number was PATCHed with our doc UNREAD.
  const found = { fileId: 'f', remoteVersion: '7', lastRemoteVersion: '7', searched: true };
  assert.equal(needRemoteRead(found), true, 'a searched file is read');
  assert.equal(decidePush({ ...found, remoteRead: null }).action, 'abort', 'a searched file that was not read is never written');
  const merged = decidePush({ ...found, remoteRead: { ok: true, doc: { kind: 'kids-player-db', libraries: {} } } });
  assert.equal(merged.action, 'write');
  assert.equal(merged.useRemote, true, 'the searched file is merged into, not replaced');
});

test('G4: our own file at the version we last wrote keeps the free shortcut — no read, no merge', () => {
  const own = { fileId: 'f', remoteVersion: '7', lastRemoteVersion: '7' };
  assert.equal(needRemoteRead(own), false);
  assert.deepEqual(decidePush(own), { action: 'write', useRemote: false, reason: 'unchanged-since-our-write' });
  assert.equal(needRemoteRead({ fileId: 'f', remoteVersion: '8', lastRemoteVersion: '7' }), true, 'a remote that moved on is read');
  assert.equal(needRemoteRead({ fileId: null, searched: true, remoteVersion: null, lastRemoteVersion: '7' }), false, 'no file, nothing to read');
});

test('G4 wiring: pushDrive marks a searched file and takes the read decision through needRemoteRead', () => {
  const push = fnText('export async function pushDrive(');
  assert.match(push, /let searched = false;/, 'the search flag exists');
  assert.match(push, /remoteVersion = found\.version; searched = true; \}/, 'a file the search found sets the flag');
  assert.match(push, /const needRemote = needRemoteRead\(\{ fileId, searched, remoteVersion, lastRemoteVersion: meta\.lastRemoteVersion \}\) \|\| settingsNeedRemote;/,
    'the read decision takes the flag (and the family key entries, which may need the account\'s own document too)');
  assert.match(push, /decidePush\(\{ fileId, remoteVersion, lastRemoteVersion: meta\.lastRemoteVersion, remoteRead, searched \}\)/,
    'the plan takes the flag as well — a read alone would still be discarded by the unchanged shortcut');
});

test('G3: a stored file id that is GONE is searched for before a pull says "no backup yet"', () => {
  // The planted regression: the 404 of the stored id read as "empty" at once, so a backup re-created by another
  // device was never found, and the device believed the family had no backup (and could mint a second key).
  const pull = fnText('export async function pullDrive(');
  const read = pull.indexOf('readDbFile(token, fileId)');
  const search = pull.indexOf('findDbFile(token)');
  assert.ok(read >= 0 && search > read, 'the stored file is read first, and the search follows a gone one');
  assert.match(pull, /if \(!read \|\| \(read\.ok && !read\.doc\)\) \{/, 'a gone stored file (a 404 reads ok with no doc) enters the search');
  assert.doesNotMatch(pull, /if \(!fileId\) \{/, 'no shortcut that skips the search when the stored id is gone');
  assert.match(pull, /if \(!read\.doc\) return searched \?/, 'a file the search found that vanishes again is never "empty"');
});
