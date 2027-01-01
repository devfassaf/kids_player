// test/peekbubble.test.mjs — the parent's outcome note (ui/peekbubble.js): one sticky element, the newest three outcomes, kept on the
// phone until a tap. Node has no page and no preferences: the element is a small fake of what the module uses, and the store is a
// fake whose writes can be held back, refused, or made to fail on the read. Each test builds its own note over its own store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeekBubble } from '../www/js/ui/peekbubble.js';
import * as L from '../www/js/remotelogic.js';

function element(tag) {
  const el = {
    tagName: tag.toUpperCase(), id: '', type: '', attrs: {}, listeners: {}, children: [], text: '', classes: new Set(),
    classList: {
      toggle(c, force) { const on = force === undefined ? !el.classes.has(c) : !!force; if (on) el.classes.add(c); else el.classes.delete(c); return on; }
    },
    appendChild(c) { el.children.push(c); return c; },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    addEventListener(type, fn) { el.listeners[type] = fn; },
    get className() { return [...el.classes].join(' '); },
    set className(v) { el.classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
    get textContent() { return el.children.length ? el.children.map((c) => c.textContent).join('') : el.text; },
    set textContent(v) { el.children = []; el.text = String(v); }
  };
  return el;
}

globalThis.document = { body: element('body'), createElement: (tag) => element(tag) };
const reset = () => { document.body.children = []; };
const settle = () => new Promise((r) => setImmediate(r));
const lines = (note) => note.children.map((c) => c.textContent);
const words = (...kinds) => kinds.map((k) => L.peekBubbleText(k));
const noteEl = () => document.body.children[0];

/** A store: `text` is what it holds, `saves` every text it was asked to write, in order. */
function store(text = null) {
  const s = { text, saves: [], loads: 0, refuse: false, failLoad: false, held: null };
  s.load = async () => { s.loads += 1; if (s.failLoad) throw new Error('unreadable'); return s.text; };
  // while `held` is a list, a write waits there until the test answers it; a refusal throws at once
  s.save = (t) => {
    s.saves.push(t);
    if (s.held) return new Promise((resolve) => s.held.push(() => { s.text = t; resolve(true); }));
    if (s.refuse) throw new Error('refused');
    s.text = t;
    return true;
  };
  return s;
}

/** A note over a store, read once — the page does this at its start. An empty page first, as a fresh start has. */
async function started(s) {
  reset();
  const b = createPeekBubble({ load: s.load, save: s.save });
  await b.restore();
  return b;
}

test('an empty or unknown outcome shows nothing, makes no element and writes nothing', async () => {
  const s = store();
  const b = await started(s);
  const before = s.saves.length;
  for (const k of ['', 'waiting', 'nonsense', undefined, null, 42, '__proto__', 'toString']) b.show(k);
  await settle();
  assert.equal(document.body.children.length, 0, 'no element');
  assert.equal(s.saves.length, before, 'no write for an outcome the note does not name');
});

test('an outcome is one sticky element: a status for the screen reader, a button, and its wording', async () => {
  const b = await started(store());
  b.show('ready');
  assert.equal(document.body.children.length, 1);
  const note = noteEl();
  assert.equal(note.id, 'peek-bubble');
  assert.equal(note.type, 'button');
  assert.equal(note.attrs.role, 'status');
  assert.equal(note.attrs['aria-live'], 'polite');
  assert.ok(note.classes.has('peek-bubble'));
  assert.equal(note.classes.has('hidden'), false, 'it is up');
  assert.deepEqual(lines(note), words('ready'));
  assert.ok(note.children.every((c) => c.classes.has('peek-bubble-line')), 'each outcome has its own line');
});

test('the note keeps the newest three outcomes, each on its own line, oldest first; the stored list is the same three', async () => {
  const s = store();
  const b = await started(s);
  b.show('ready'); b.show('failed'); b.show('expired'); b.show('ready');
  assert.deepEqual(lines(noteEl()), words('failed', 'expired', 'ready'));
  await settle();
  assert.equal(s.text, '["failed","expired","ready"]');
});

test('the note is one element: a further outcome adds a line to it, it is not a second note', async () => {
  const b = await started(store());
  b.show('ready'); b.show('failed');
  assert.equal(document.body.children.length, 1);
});

test('a tap takes the note away: it is hidden and empty, and the next outcome starts it again without the cleared lines', async () => {
  const b = await started(store());
  b.show('ready');
  const note = noteEl();
  note.listeners.click();
  assert.equal(note.classes.has('hidden'), true, 'hidden after the tap');
  assert.equal(note.children.length, 0);
  assert.equal(note.textContent, '');
  b.show('failed');
  assert.equal(note.classes.has('hidden'), false);
  assert.deepEqual(lines(note), words('failed'), 'the cleared line does not come back');
});

test('a tap writes the empty list, so the next start shows no note', async () => {
  const s = store();
  const b = await started(s);
  b.show('ready'); b.show('failed');
  await settle();
  noteEl().listeners.click();
  await settle();
  assert.equal(s.text, '[]');
  await started(s); // a second start over the same store
  assert.equal(document.body.children.length, 0, 'the tapped note is not shown again');
});

test('the outcomes stay on the phone: a second start shows them, oldest first, until a tap', async () => {
  const s = store();
  const b1 = await started(s);
  b1.show('ready'); b1.show('failed');
  await settle();
  assert.equal(s.text, '["ready","failed"]');
  await started(s); // the app is closed and opened again
  const note = noteEl();
  assert.deepEqual(lines(note), words('ready', 'failed'), 'the stored outcomes come back, oldest first');
  assert.equal(note.classes.has('hidden'), false, 'and they are up');
  note.listeners.click();
  await settle();
  assert.equal(s.text, '[]', 'the tap clears them for the next start too');
});

test('a new outcome in a restarted note is stored after the stored ones', async () => {
  const s = store('["ready"]');
  const b = await started(s);
  b.show('expired');
  await settle();
  assert.equal(s.text, '["ready","expired"]');
  assert.deepEqual(lines(noteEl()), words('ready', 'expired'));
});

test('nothing is written before the stored outcomes are read, so a write cannot overwrite them', async () => {
  const s = store('["expired"]');
  reset();
  const b = createPeekBubble({ load: s.load, save: s.save });
  b.show('ready');
  await settle();
  assert.deepEqual(s.saves, [], 'no write before the read');
  assert.equal(s.text, '["expired"]', 'the stored outcome is untouched');
  assert.deepEqual(lines(noteEl()), words('ready'), 'the new outcome is on the screen all the same');
  await b.restore();
  await settle();
  assert.deepEqual(lines(noteEl()), words('expired', 'ready'), 'the stored outcome goes first, the new one after it');
  assert.equal(s.text, '["expired","ready"]', 'the merged list is stored');
  assert.equal(s.saves.length, 1, 'and it is written once, by the read');
});

test('a restart puts the stored outcomes first, then the ones that came before the read, and keeps the newest three', async () => {
  const s = store('["ready","failed"]');
  reset();
  const b = createPeekBubble({ load: s.load, save: s.save });
  b.show('expired');
  b.show('ready');
  await b.restore();
  await settle();
  assert.deepEqual(lines(noteEl()), words('failed', 'expired', 'ready'));
  assert.equal(s.text, '["failed","expired","ready"]');
});

test('junk in the stored text reads as no note, and only the outcomes the note names are kept', async () => {
  for (const raw of ['', 'not json', '{}', '"ready"', '7', 'null', '[]']) {
    await started(store(raw));
    assert.equal(document.body.children.length, 0, `${JSON.stringify(raw)} shows no note`);
  }
  await started(store('[1,null,"waiting","failed",{"k":"ready"},"__proto__"]'));
  assert.deepEqual(lines(noteEl()), words('failed'), 'only the outcome the note names');
});

test('a read that fails shows nothing stored, writes nothing in this run, and keeps the outcomes that came in this run', async () => {
  const s = store('["expired"]');
  s.failLoad = true;
  reset();
  const b = createPeekBubble({ load: s.load, save: s.save });
  await assert.doesNotReject(b.restore());
  b.show('ready');
  await settle();
  assert.deepEqual(lines(noteEl()), words('ready'), 'the outcome of this run is shown');
  assert.deepEqual(s.saves, [], 'and nothing is written over the stored list');
  assert.equal(s.text, '["expired"]');
});

test('a store that refuses a write loses nothing on the screen, and the next write still carries the whole list', async () => {
  const s = store();
  const b = await started(s);
  const before = s.saves.length;
  s.refuse = true;
  b.show('ready');
  await settle();
  assert.deepEqual(lines(noteEl()), words('ready'), 'the note is up all the same');
  s.refuse = false;
  b.show('failed');
  await settle();
  assert.equal(s.text, '["ready","failed"]', 'the next write carries the whole list');
  assert.equal(s.saves.length - before, 2, 'both writes were asked for');
});

test('the writes land in the order they were asked for, even when the store answers late', async () => {
  const s = store();
  const b = await started(s);
  s.held = [];
  b.show('ready');
  b.show('failed');
  await settle();
  assert.equal(s.held.length, 1, 'the second write waits for the first to answer');
  s.held.shift()();
  await settle();
  assert.equal(s.held.length, 1, 'and is asked once the first has answered');
  s.held.shift()();
  await settle();
  assert.equal(s.text, '["ready","failed"]', 'the store ends with the newest list');
});

test('the stored outcomes are read once, however often the note is asked to restore', async () => {
  const s = store('["ready"]');
  reset();
  const b = createPeekBubble({ load: s.load, save: s.save });
  const first = b.restore();
  const second = b.restore();
  assert.equal(first, second, 'the same read');
  await first;
  assert.equal(s.loads, 1);
  assert.deepEqual(lines(noteEl()), words('ready'));
});
