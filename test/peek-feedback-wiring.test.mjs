// test/peek-feedback-wiring.test.mjs — the parent's feedback on a peek (docs/REMOTE_CONTROL.md §14.2): what node cannot run (the
// page's wiring, the bubble's element, the rules file, the panel) is pinned by its text, the way the other wiring guards pin it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../www/js/peeklogic.js';

const src = (rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const js = (p) => src('www/js/' + p);
const count = (text, re) => [...text.matchAll(re)].length;

/** The text of the function (or object) whose head is given, through its matching closing brace. Strings and comments are
 *  not parsed: none of the bodies read here carries a brace inside one. */
function body(text, head) {
  const at = text.indexOf(head);
  assert.ok(at >= 0, `lost the code: ${head}`);
  const open = text.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') { depth -= 1; if (depth === 0) return text.slice(at, i + 1); }
  }
  assert.fail('unbalanced braces after: ' + head);
}

test('the tablet writes its mark ONLY from markClip, UNLISTED, and only once the clip is in Drive or has failed', () => {
  const peek = js('peek.js');
  assert.match(body(peek, 'async function markClip('), /env\.sigPut\(c\.session, PEEK_CLIP, peekClipMark\(state\), \{ journal: false \}\)/, 'the mark is written unlisted');
  const save = body(peek, 'async function saveClip(');
  assert.ok(save.indexOf('uploadClip') < save.indexOf("markClip(c, 'ready')"), 'ready comes after the upload');
  assert.ok(save.indexOf("markClip(c, 'ready')") < save.indexOf('catch'), 'and inside the try, so nothing after the upload can make it ready');
  assert.match(body(peek, 'async function finish('), /else markClip\(c, 'failed'\);/, 'an empty recording is announced as failed');
  assert.equal(count(peek, /markClip\(c, '(ready|failed)'\)/g), 5, 'five ways to write the mark: no seal, a refused upload, a throw, the success, an empty recording');
});

test('the viewer tells the parent AFTER the tablet acknowledges, and before the stop check — a stop said during the acknowledgement still begins the wait', () => {
  const peek = js('peek.js');
  const start = body(peek, 'async function start(tabletId)');
  const accepted = start.indexOf('env.accepted(sid, tabletId)');
  assert.ok(accepted > 0, 'the acceptance is announced');
  assert.ok(start.indexOf('ack.ok !== true') < accepted, 'only after the tablet answered ok');
  assert.ok(accepted < start.indexOf('if (l.stopped)'), 'before the stop check');
  assert.ok(accepted < start.indexOf('negotiate(l)'), 'and before the live view is tried');
  assert.match(peek, /accepted: deps\.accepted \|\| \(\(\) => \{\}\)/, 'a listener is optional: absent means nothing is told');
});

test('the engine writes an unlisted node without listing it, and lists every other one as before', () => {
  const remote = js('remote.js');
  const put = body(remote, 'async function sigPut(');
  assert.match(put, /if \(!\(opts && opts\.journal === false\)\) await sigJournalAdd\(session, k\);/, 'only an unlisted write skips the journal');
  assert.equal(count(remote, /await sigJournalAdd\(/g), 1, 'the journal is added to from one place only');
});

test('the page wires the wait: the acceptance begins it, the live box reads it, the stored waits are taken up after the engine starts, and the mark\'s option reaches the engine', () => {
  const app = js('app.js');
  assert.equal(count(app, /accepted: \(session\) => peekWait\.begin\(session\),/g), 1, 'the acceptance begins the wait, once');
  assert.equal(count(app, /wait: \(\) => peekWait\.state\(\),/g), 1, 'the live box reads the newest wait, once');
  assert.match(app, /sigPut: \(session, k, v, opts\) => \{ const r = remoteNow\(\); return r \? r\.sigPut\(session, k, v, opts\)/, 'the option is passed on to the engine');
  assert.match(app, /initRemote\(\);\n[\s\S]*?peekWait\.resume\(\)/, 'the stored waits are taken up after the engine starts');
  assert.match(app, /load: \(\) => prefGet\(PEEK_WAIT_PREF\),/);
  assert.match(app, /save: \(text\) => prefSet\(PEEK_WAIT_PREF, text\),/);
  assert.match(app, /peekBubble\.show\(kind\)/, 'the outcome goes to the note');
  assert.match(app, /mono: \(\) => performance\.now\(\),/, 'the live time is the monotonic clock');
  assert.doesNotMatch(body(app, 'const peekWait = createPeekWait('), /Date\.now|new Date\(/, 'the wait names no wall clock');
  const wait = body(app, 'const peekWait = createPeekWait(');
  assert.match(wait, /onState: \(\) => \{ if \(typeof remotePanelRefresh === 'function'\)/, 'the live box repaints when a wait changes');
  assert.match(wait, /if \(kind === 'ready' && remotePanel && typeof remotePanel\.refreshClips === 'function'\) remotePanel\.refreshClips\(\);/, 'the clip list is read again when a clip is ready, and only then');
  assert.match(wait, /try \{ peekBubble\.show\(kind\); \}/, 'the outcome goes to the note, inside its guard');
  assert.match(app, /import \{ createPeekBubble \} from '\.\/ui\/peekbubble\.js';/, 'the page imports the note');
  assert.equal(count(app, /const peekBubble = createPeekBubble\(\{/g), 1, 'the note is made once');
  assert.match(app, /load: \(\) => prefGet\(PEEK_NOTE_PREF\),/, 'the note reads its stored outcomes from this device\'s preferences');
  assert.match(app, /save: \(text\) => prefSet\(PEEK_NOTE_PREF, text\)/, 'and writes them there');
  assert.match(app, /import \{[^}]*\bPEEK_NOTE_PREF\b[^}]*\} from '\.\/peeklogic\.js';/, 'the page imports that preference');
  assert.match(app, /initRemote\(\);\n[\s\S]*?peekBubble\.restore\(\)/, 'the stored outcomes are read again after the engine starts');
  assert.match(app, /import \{ createPeekWait \} from '\.\/peekwait\.js';/, 'the page imports the wait');
  assert.match(app, /import \{[^}]*\bPEEK_WAIT_PREF\b[^}]*\} from '\.\/peeklogic\.js';/, 'the page imports the preference the stored waits live in');
});

test('the new modules name no capture API; the wait reads its time only from its injected clock and imports only the pure rules; the bubble imports only the pure rules', () => {
  const capture = /getUserMedia|mediaDevices|MediaRecorder|getDisplayMedia|ImageCapture|RTCPeerConnection|geolocation|watchPosition|getCurrentPosition/;
  for (const file of ['peekwait.js', 'ui/peekbubble.js']) assert.doesNotMatch(js(file), capture, `${file} names a capture API`);
  const wait = js('peekwait.js');
  assert.doesNotMatch(wait, /Date\.now|new Date\(|performance\.now/, 'the wait reads its time only from its injected clock');
  assert.deepEqual([...wait.matchAll(/^import [\s\S]*?from '([^']+)';/gm)].map((m) => m[1]), ['./peeklogic.js'], 'the wait imports only the pure rules');
  assert.doesNotMatch(wait, /from '\.\/peek\.js'/, 'and never the capture module');
  assert.deepEqual([...js('ui/peekbubble.js').matchAll(/^import [\s\S]*?from '([^']+)';/gm)].map((m) => m[1]), ['../remotelogic.js', '../peeklogic.js'], 'the bubble imports only the pure rules');
});

test('the rules admit the mark\'s name: the sig node\'s name rule is the one the mark is checked against', () => {
  const rules = src('firebase/database.rules.json');
  assert.ok(rules.includes('$k.length >= 8 && $k.length <= 40 && $k.matches(/^[a-z][0-9a-z]+$/)'), 'the name rule the mark is checked against is in the rules');
  assert.match(P.PEEK_CLIP, /^[a-z][0-9a-z]+$/);
  assert.ok(P.PEEK_CLIP.length >= 8 && P.PEEK_CLIP.length <= 40);
});

test('the panel reads the wait from the handed peek, shows it in its own line, and says a failure or an expiry as an error only', () => {
  const rp = js('ui/remotepanel.js');
  assert.match(rp, /els\.peekClip = msgLine\(\);/);
  assert.match(rp, /els\.peekPhase, els\.peekClip,/, 'the line sits in the live box');
  assert.match(rp, /typeof deps\.peek\.wait === 'function' \? deps\.peek\.wait\(\) : null/);
  assert.match(rp, /kind: waitKind === 'failed' \|\| waitKind === 'expired' \? 'err' : ''/, 'a failure and an expiry are errors, the rest are not');
  assert.match(rp, /const waitKind = wait && typeof wait\.kind === 'string' \? wait\.kind : '';/, "the line reads the newest wait's kind, and only a string kind counts");
  assert.match(rp, /setMsg\(els\.peekClip, \{ text: waitLine,/, 'the line shows the words of the wait');
  assert.match(rp, /showIf\(els\.peekClip, waitLine !== ''\);/, 'the line is shown only while it has words');
  assert.match(rp, /refreshClips: \(\) => loadPeekClips\(\)\.catch/, 'the clip list can be read again when a clip is ready');
});

test('the bubble is one element, mounted once, and a tap on it clears it', () => {
  const bubble = js('ui/peekbubble.js');
  assert.match(bubble, /node\.id = 'peek-bubble';/);
  assert.match(bubble, /node\.addEventListener\('click', \(\) => clear\(\)\);/);
  assert.match(bubble, /if \(!node\) \{/, 'created once');
  assert.match(bubble, /if \(!restored\) return;/, 'nothing is written before the stored notes are read');
  assert.match(bubble, /writing = writing\.then\(\(\) => save\(text\)\)\.catch\(\(\) => \{\}\);/, 'the writes run one after another');
  assert.match(src('www/css/styles.css'), /\.peek-bubble \{/, 'the note has its style');
  assert.match(src('www/css/styles.css'), /^\.hidden \{ display: none !important; \}$/m, "the note is hidden by the global .hidden rule, which must stay !important: the note sets a display of its own");
});

test('the outcome texts come from the pure rules, and the page reads them from there', () => {
  assert.match(js('remotelogic.js'), /export function peekWaitText\(kind\)/);
  assert.match(js('remotelogic.js'), /export function peekBubbleText\(kind\)/);
  assert.match(js('ui/peekbubble.js'), /import \{ peekBubbleText \} from '\.\.\/remotelogic\.js';/, 'the note reads its wording from the pure rules');
  assert.match(js('ui/remotepanel.js'), /peekWaitText,/);
});
