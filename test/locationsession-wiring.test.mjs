// Source guards for the location read (docs/REMOTE_CONTROL.md §14.3) — what node cannot run:
// the session module's imports, that no browser location API exists anywhere under www/js (the
// native bridge is the only source of a fix), and that the drive/v3 literal stays in its three
// modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const JS_DIR = join(ROOT, 'www/js');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : (p.endsWith('.js') ? [p] : []);
  });
}
const CODE = new Map(walk(JS_DIR).filter((p) => !p.endsWith('keys.local.js'))
  .map((p) => [relative(ROOT, p).split('\\').join('/'), stripComments(readFileSync(p, 'utf8'))]));
const SESSION = 'www/js/locationsession.js';

test('locationsession.js imports only locationlogic.js and names nothing of the DOM, the network, the native bridge or the cipher', () => {
  const src = CODE.get(SESSION);
  assert.ok(src, 'the module exists');
  const imports = [...src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(imports, ['./locationlogic.js']);
  assert.doesNotMatch(src, /\bdocument\b|\bwindow\b|\bfetch\s*\(|XMLHttpRequest|Capacitor|KidsNative|platform\b|crypto\.subtle|localStorage|indexedDB/,
    'every effect is injected');
  assert.doesNotMatch(src, /requestPermissions?|locationRequest|requestLocation/, 'this path never asks for a permission');
  assert.doesNotMatch(src, /kpApp|kpKind|kpMsg|kpPeek/, 'it cannot name the backup\'s, a recording\'s or a clip\'s tag');
});

test('no module under www/js names a browser location API — the native bridge is the only source of a fix', () => {
  for (const [file, src] of CODE) {
    assert.doesNotMatch(src, /navigator\s*\.\s*geolocation|\bgeolocation\b|getCurrentPosition|watchPosition/, file);
  }
});

test('the readLocationPoint judge runs before the fix is read, and the permission is read, never requested', () => {
  const src = CODE.get(SESSION);
  const body = src.slice(src.indexOf('export async function readLocationPoint'), src.indexOf('async function readAndSeal'));
  const judge = body.indexOf('judgeLocate(');
  const refusal = body.indexOf('if (refusal) return');
  const read = body.indexOf('readAndSeal(deps)');
  assert.ok(judge > 0 && refusal > judge && read > refusal, 'judge → return on refusal → read');
  assert.match(body, /permitted: await yes\(deps, 'permitted'\)/);
  // covered: only an answer of exactly false lets the read happen (v1.3.0 review)
  assert.match(body, /covered: !\(await no\(deps, 'covered'\)\)/);
});

test('the drive/v3 REST literal stays in exactly its three modules', () => {
  const carriers = [...CODE].filter(([, b]) => /googleapis\.com\/drive\/v3/.test(b)).map(([p]) => p).sort();
  assert.deepEqual(carriers, ['www/js/drive.js', 'www/js/drivemedia.js', 'www/js/gdrivepub.js']);
  assert.doesNotMatch(CODE.get(SESSION), /googleapis|drive\/v3/);
});
