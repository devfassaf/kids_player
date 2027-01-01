// ui/peekbubble.js — the parent's sticky note that a peek's clip is ready, or was not saved (docs/REMOTE_CONTROL.md §14.2).
//
// It STAYS until it is tapped: a parent may be away from the screen when the clip comes, and a toast goes away by itself
// and cannot be tapped away. Its lines are the outcomes not yet tapped away, the newest PEEK_NOTE_MAX. Those outcomes are kept
// on this phone (remote.peek.notes, a device preference, never synced), so a note the parent did not tap before the app closed
// is shown again at the next start. A tap stores the empty list. It is not the toast (#toast is never interactive).
//
// Writes. Nothing is written before the stored notes have been read, so a write cannot overwrite them; a stored list that cannot
// be read is never overwritten in that run. The writes run one after another, in the order they were asked for, so the store
// ends with the newest list. A store that refuses a write costs the note its persistence, and nothing on the screen.
//
// Imports only the pure rules (the wording from remotelogic.js, the stored list from peeklogic.js). The page's DOM is read and
// written only here, and every I/O is handed in.

import { peekBubbleText } from '../remotelogic.js';
import { readPeekNotes, peekNotesText, PEEK_NOTE_MAX } from '../peeklogic.js';

/**
 * deps: load() → the stored text, or null · save(text) → anything (a promise is awaited; a refusal is absorbed).
 * Returns { show(kind), clear(), restore() }. show takes an outcome kind ('ready' | 'failed' | 'expired'); any other kind is no note.
 */
export function createPeekBubble(deps = {}) {
  const load = deps.load || (async () => null);
  const save = deps.save || (async () => {});

  let kinds = [];        // the outcomes on the note, oldest first
  let node = null;       // the one element: made when the first outcome comes, never rebuilt
  let restored = false;  // the stored notes have been read: until then nothing is written
  let restoring = null;  // the one read of the stored notes
  let writing = Promise.resolve();

  function paint() {
    if (!node) {
      if (kinds.length === 0) return;
      node = document.createElement('button');
      node.type = 'button';
      node.id = 'peek-bubble';
      node.className = 'peek-bubble hidden';
      node.setAttribute('role', 'status');
      node.setAttribute('aria-live', 'polite');
      node.addEventListener('click', () => clear());
      document.body.appendChild(node);
    }
    node.textContent = '';
    for (const kind of kinds) {
      const line = document.createElement('span');
      line.className = 'peek-bubble-line';
      line.textContent = peekBubbleText(kind);
      node.appendChild(line);
    }
    node.classList.toggle('hidden', kinds.length === 0);
  }

  /** Queues the list as it is now: each write asks for the list at its own moment, and runs after the one before it. */
  function persist() {
    if (!restored) return;
    const text = peekNotesText(kinds);
    writing = writing.then(() => save(text)).catch(() => {});
  }

  function show(kind) {
    if (!peekBubbleText(kind)) return;
    kinds = [...kinds, kind].slice(-PEEK_NOTE_MAX);
    paint();
    persist();
  }

  /** The parent has seen the note: a tap on it does the same. */
  function clear() {
    kinds = [];
    paint();
    persist();
  }

  /** Once per instance: the stored notes are read, and the outcomes that came before the read go after them. Never rejects. */
  function restore() {
    if (!restoring) {
      restoring = (async () => {
        let raw;
        try { raw = await load(); } catch { return; } // unread: the stored notes stay as they are, and nothing is written
        kinds = [...readPeekNotes(raw), ...kinds].slice(-PEEK_NOTE_MAX);
        restored = true;
        paint();
        persist();
      })();
    }
    return restoring;
  }

  return { show, clear, restore };
}
