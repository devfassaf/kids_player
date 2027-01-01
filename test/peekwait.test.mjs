// test/peekwait.test.mjs — the parent's wait for a peek's clip (docs/REMOTE_CONTROL.md §14.2): the phone's state machine, with a
// fake monotonic clock, a scripted mailbox and a scripted timer; each look is one call of look(). What is pinned: a mark is found
// at the next look; a wait ends on a mark, or expires only after PEEK_WAIT_MS of LIVE time AND a read that found no mark; a read
// that failed says nothing; a gap longer than one look is not live time; a clock that goes back adds nothing; the waits survive a
// restart; the mark is removed on every outcome; the newest wait owns the live box's line; the stored list is never written over
// before it is read; at most PEEK_WAIT_MAX waits are kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../www/js/peeklogic.js';
import { createPeekWait } from '../www/js/peekwait.js';

const sess = (i) => 's' + i.toString(36).padStart(19, '0');
const SESSION = sess(1);
const LOOKS_TO_EXPIRE = P.PEEK_WAIT_MS / P.PEEK_WAIT_POLL_MS;   // 180 looks of 5 s: fifteen minutes

/** A wait with its own clock, mailbox and timer. The store answers `stored` at the start. */
async function world({ stored = null, onDone = null } = {}) {
  const clock = { t: 0 };
  const marks = new Map();   // 'session/k' → the value the mailbox holds
  const log = { saves: [], removed: [], done: [], states: 0 };
  const st = { timer: null, reply: (s, k) => ({ ok: true, value: marks.get(s + '/' + k) }) };
  const pw = createPeekWait({
    load: async () => stored,
    save: (text) => { log.saves.push(text); return true; },
    sigGet: async (s, k) => st.reply(s, k),
    sigRemove: (s, k) => { log.removed.push(s + '/' + k); marks.delete(s + '/' + k); },
    mono: () => clock.t,
    setTimer: (fn, ms) => { st.timer = { fn, ms }; return 1; },
    onState: () => { log.states += 1; },
    onDone: onDone || ((kind, s) => { log.done.push([kind, s]); })
  });
  await pw.resume();
  return { pw, clock, marks, log, st };
}

/** One look: the clock moves on by `ms`, then the scheduled look runs. */
async function look(w, ms = P.PEEK_WAIT_POLL_MS) {
  const timer = w.st.timer;
  assert.ok(timer, 'a look is scheduled');
  w.clock.t += ms;
  w.st.timer = null;
  await timer.fn();
}

test('a ready mark is found at the next look: the wait ends, the mark is removed, the parent is told once, and no look is left', async () => {
  const w = await world();
  assert.equal(w.pw.begin(SESSION), true);
  assert.deepEqual(w.pw.state(), { session: SESSION, kind: 'waiting' });
  const copy = w.pw.state();
  copy.kind = 'failed';
  assert.equal(w.pw.state().kind, 'waiting', 'a caller that changes what it was given changes nothing');
  await look(w);
  assert.deepEqual(w.log.done, [], 'nothing there yet: the wait goes on');
  w.marks.set(SESSION + '/peekclip', P.peekClipMark('ready'));
  await look(w);
  assert.deepEqual(w.log.done, [['ready', SESSION]]);
  assert.deepEqual(w.pw.state(), { session: SESSION, kind: 'ready' });
  assert.deepEqual(w.log.removed, [SESSION + '/peekclip']);
  assert.equal(w.pw.open(), 0);
  assert.equal(w.st.timer, null, 'no look is left once every wait is over');
  assert.equal(w.log.saves.at(-1), '[]', 'and the empty list is stored');
});

test('a failed mark ends the wait the same way, as failed', async () => {
  const w = await world();
  w.pw.begin(SESSION);
  w.marks.set(SESSION + '/peekclip', P.peekClipMark('failed'));
  await look(w);
  assert.deepEqual(w.log.done, [['failed', SESSION]]);
  assert.deepEqual(w.log.removed, [SESSION + '/peekclip']);
});

test('a wait expires only after 15 minutes of LIVE time AND a read that found no mark — and its mark is removed then too', async () => {
  const w = await world();
  w.pw.begin(SESSION);
  for (let i = 1; i < LOOKS_TO_EXPIRE; i += 1) await look(w);
  assert.deepEqual(w.log.done, [], 'at fourteen minutes and fifty-five seconds the wait is still open');
  await look(w);
  assert.deepEqual(w.log.done, [['expired', SESSION]]);
  assert.deepEqual(w.log.removed, [SESSION + '/peekclip'], 'an expired wait removes its node too');
});

test('a look that could not read the mailbox says nothing about the clip: however long it lasts, it expires no wait it could not check', async () => {
  const w = await world();
  w.pw.begin(SESSION);
  w.st.reply = () => ({ ok: false, error: 'unusable' });
  for (let i = 0; i < 2 * LOOKS_TO_EXPIRE; i += 1) await look(w);
  assert.deepEqual(w.log.done, [], 'half an hour of live time, and no read: still waiting');
  assert.equal(w.pw.open(), 1);
  w.st.reply = (s, k) => ({ ok: true, value: w.marks.get(s + '/' + k) });
  await look(w);
  assert.deepEqual(w.log.done, [['expired', SESSION]], 'once the mailbox answers and holds no mark, the time already spent decides');
});

test('a mailbox value that opens under no name (noise) is a read that found no mark: the wait expires, and does not stay open for ever', async () => {
  const w = await world();
  w.pw.begin(SESSION);
  w.st.reply = () => ({ ok: false, error: 'noise' });
  for (let i = 0; i < LOOKS_TO_EXPIRE; i += 1) await look(w);
  assert.deepEqual(w.log.done, [['expired', SESSION]]);
});

test('a read that throws is a failed read: it neither ends the wait nor expires it', async () => {
  const w = await world();
  w.pw.begin(SESSION);
  w.st.reply = () => { throw new Error('the network is down'); };
  for (let i = 0; i < LOOKS_TO_EXPIRE + 5; i += 1) await look(w);
  assert.deepEqual(w.log.done, []);
  assert.equal(w.pw.open(), 1);
});

test('a wait the app was closed in is taken up again at the next start, with the time it had spent — and a mark that came meanwhile is found before it expires', async () => {
  const first = await world();
  first.pw.begin(SESSION);
  for (let i = 0; i < 60; i += 1) await look(first);            // five minutes of live time; the list is saved every 30 s
  assert.equal(first.log.saves.length, 12, 'written when the list is read and when the wait begins, then once every 30 s of live time: never more often');
  const saved = first.log.saves.at(-1);
  assert.deepEqual(P.readPeekWaits(saved), [{ session: SESSION, spent: 300000 }]);
  // the process ends here; the next one starts from the stored list, on a clock of its own
  const second = await world({ stored: saved });
  assert.deepEqual(second.pw.state(), { session: SESSION, kind: 'waiting' });
  for (let i = 0; i < 119; i += 1) await look(second);          // 895 s of live time in all: still waiting
  assert.deepEqual(second.log.done, []);
  second.marks.set(SESSION + '/peekclip', P.peekClipMark('ready'));
  await look(second);                                            // the look that would have expired it
  assert.deepEqual(second.log.done, [['ready', SESSION]], 'the mark decides first');
});

test('a stored list that is junk starts nothing', async () => {
  const w = await world({ stored: '{not json' });
  assert.equal(w.pw.open(), 0);
  assert.equal(w.pw.state(), null);
  assert.equal(w.st.timer, null);
});

test('a wait begun before the stored list is read is not written over it: nothing is saved until the read, and the two are kept together', async () => {
  const stored = P.peekWaitsText([{ session: sess(2), spent: 600000 }]);
  const clock = { t: 0 };
  const log = { saves: [] };
  let answerLoad = null;
  const loading = new Promise((resolve) => { answerLoad = resolve; });
  const pw = createPeekWait({
    load: () => loading,
    save: (text) => { log.saves.push(text); return true; },
    sigGet: async () => ({ ok: true, value: undefined }),
    sigRemove: () => {},
    mono: () => clock.t,
    setTimer: () => 1,
    onState: () => {},
    onDone: () => {}
  });
  assert.equal(pw.begin(SESSION), true, 'a wait begun while the stored list is still loading');
  assert.deepEqual(log.saves, [], 'nothing is written before the stored list has been read');
  answerLoad(stored);
  await pw.resume();
  const merged = P.readPeekWaits(log.saves.at(-1));
  assert.deepEqual(merged.map((x) => x.session), [sess(2), SESSION], 'the stored wait is kept, and the new one follows it');
  assert.equal(merged[0].spent, 600000, 'with the time it had spent');
  assert.equal(pw.state().session, SESSION, 'and the newest wait is the one the live box shows');
});

test('at most five waits are kept: a sixth takes the place of the oldest, whose mark is no longer read', async () => {
  const w = await world();
  for (let i = 1; i <= P.PEEK_WAIT_MAX + 1; i += 1) w.pw.begin(sess(i));
  assert.equal(w.pw.open(), P.PEEK_WAIT_MAX);
  w.marks.set(sess(1) + '/peekclip', P.peekClipMark('ready'));
  await look(w);
  assert.deepEqual(w.log.done, [], 'the dropped wait is not read any more');
  w.marks.set(sess(6) + '/peekclip', P.peekClipMark('ready'));
  await look(w);
  assert.deepEqual(w.log.done, [['ready', sess(6)]]);
});

test('a session that is not a peek is refused: nothing is watched and nothing is written for it', async () => {
  const w = await world();
  const saves = w.log.saves.length;
  assert.equal(w.pw.begin('not-a-session'), false);
  assert.equal(w.pw.begin(undefined), false);
  assert.equal(w.pw.open(), 0);
  assert.equal(w.st.timer, null);
  assert.equal(w.log.saves.length, saves);
});

test('a gap longer than one look is not live time: an hour asleep counts for one look, and a clock that goes back adds nothing', async () => {
  const w = await world();
  w.pw.begin(SESSION);
  await look(w, 60 * 60 * 1000);                                // an hour asleep: one look of time, at most
  assert.deepEqual(w.log.done, [], 'an hour asleep is not an hour of live time');
  for (let i = 0; i < 177; i += 1) await look(w);               // 10 s + 177 looks: 895 s, still short of fifteen minutes
  assert.deepEqual(w.log.done, []);
  await look(w);                                                 // 900 s
  assert.deepEqual(w.log.done, [['expired', SESSION]]);

  const back = await world();
  back.clock.t = 100000;
  back.pw.begin(SESSION);
  await look(back, -50000);                                      // the clock was set back: no time at all
  for (let i = 0; i < LOOKS_TO_EXPIRE - 1; i += 1) await look(back);
  assert.deepEqual(back.log.done, [], 'a clock set back adds nothing: 179 looks of 5 s are not yet fifteen minutes');
  await look(back);
  assert.deepEqual(back.log.done, [['expired', SESSION]]);
});

test('the newest wait owns the live box\'s line: an older wait that ends does not replace it', async () => {
  const w = await world();
  w.pw.begin(sess(1));
  w.pw.begin(sess(2));
  w.marks.set(sess(1) + '/peekclip', P.peekClipMark('ready'));
  await look(w);
  assert.deepEqual(w.log.done, [['ready', sess(1)]], 'the older one is found and told');
  assert.deepEqual(w.pw.state(), { session: sess(2), kind: 'waiting' }, 'and the live box keeps the newer wait');
});

test('the live box is repainted when a wait begins and when one ends', async () => {
  const w = await world();
  const before = w.log.states;
  w.pw.begin(SESSION);
  assert.equal(w.log.states, before + 1);
  w.marks.set(SESSION + '/peekclip', P.peekClipMark('ready'));
  await look(w);
  assert.equal(w.log.states, before + 2);
});

test('a wait begun after an earlier one ended counts from nothing: the hour in between was not live time', async () => {
  const w = await world();
  w.pw.begin(sess(2));
  w.marks.set(sess(2) + '/peekclip', P.peekClipMark('ready'));
  await look(w);                                   // the first wait ends at this look, and nothing is open after it
  assert.equal(w.pw.open(), 0);
  w.clock.t += 60 * 60 * 1000;                     // an hour with no wait open
  w.pw.begin(SESSION);
  for (let i = 0; i < LOOKS_TO_EXPIRE - 1; i += 1) await look(w);   // 895 s of its own live time: not yet
  assert.deepEqual(w.log.done.filter(([, s]) => s === SESSION), [], 'the hour before it was not counted');
  await look(w);                                   // 900 s of its own live time
  assert.deepEqual(w.log.done.filter(([, s]) => s === SESSION), [['expired', SESSION]]);
});

test('a restored wait repaints the live box once the stored list is read: the line comes back without a tap', async () => {
  const w = await world({ stored: P.peekWaitsText([{ session: SESSION, spent: 1000 }]) });
  assert.equal(w.log.states, 1, 'one repaint, when the restored wait comes back');
  assert.deepEqual(w.pw.state(), { session: SESSION, kind: 'waiting' });
});

test('a listener that throws never stops a wait: the wait still ends, and the state is still right', async () => {
  const w = await world({ onDone: () => { throw new Error('the bubble failed'); } });
  w.pw.begin(SESSION);
  w.marks.set(SESSION + '/peekclip', P.peekClipMark('ready'));
  await look(w);
  assert.deepEqual(w.pw.state(), { session: SESSION, kind: 'ready' });
  assert.equal(w.pw.open(), 0);
});
