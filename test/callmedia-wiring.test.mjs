// callmedia-wiring.test.mjs — the source rules of the call's picture and quality (v1.3.2, docs/REMOTE_CONTROL.md §14.4).
// Node cannot run a WebRTC link, so these read the source. What they pin:
//   · the decision modules of the call import NOTHING, so they can be tested in node and cannot reach a page API;
//   · the calls that read or steer a link (statistics, sender parameters, the track a sender carries) live in peek.js,
//     the one module that may touch a capture or a peer connection (CLAUDE.md, "ONLY ONE MODULE CAN CAPTURE").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../www/js/', import.meta.url);
const read = (f) => readFileSync(new URL(f, DIR), 'utf8');
const MODULES = readdirSync(DIR).filter((f) => f.endsWith('.js'));

test('the decision modules of the call import nothing', () => {
  for (const f of ['callquality.js', 'callfx.js', 'callroomlogic.js']) {
    assert.doesNotMatch(read(f), /^\s*import\s/m, f + ' must import nothing');
  }
});

test('only peek.js reads or steers a peer link: statistics, sender parameters and the track a sender carries', () => {
  for (const name of ['getStats', 'getParameters', 'setParameters', 'replaceTrack']) {
    for (const f of MODULES) {
      if (f === 'peek.js') continue;
      assert.equal(read(f).includes(name), false, f + ' must not name ' + name);
    }
  }
  assert.match(read('peek.js'), /pc\.getStats\(\)/, 'the statistics are read in peek.js');
  assert.match(read('peek.js'), /s\.setParameters\(params\)/, 'the sender limits are applied in peek.js');
  assert.match(read('peek.js'), /s\.replaceTrack\(track\)/, 'the sent track is swapped in peek.js');
});

test('peek.js builds the picture from the pure rules: the mode, the level plan and the look drawing, not its own', () => {
  const peek = read('peek.js');
  assert.match(peek, /from '\.\/callquality\.js'/, 'the quality policy is the pure module');
  assert.match(peek, /from '\.\/callfx\.js'/, 'the look is drawn by the pure module');
  assert.match(peek, /pictureMode\(\{ avatar: look\.avatar, level: qstate\.level, canvasPath/, 'the picture is decided by pictureMode');
  assert.match(peek, /nextQuality\(qstate, mergeSamples\(list\)\)/, 'one step per tick, the worst link decides');
});
