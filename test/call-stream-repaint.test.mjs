// test/call-stream-repaint.test.mjs — a remote stream repaints the room at once (v1.3.2, found by the browser check of the
// call screen): a tile that arrives after the room's last paint had no name, no words and no mute button until the next
// paint. The room's paint is driven by callroom.js (renderRoom), and the pair's attachRemote is the one place a stream
// reaches the screen, so the guard pins that the stream repaints the room.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOM = readFileSync(join(here, '..', 'www', 'js', 'callroom.js'), 'utf8');

test('a remote stream repaints the room at once, so a tile that arrives after the last paint carries its name, words and mute button (v1.3.2)', () => {
  assert.match(
    ROOM,
    /attachRemote: \(s\) => \{ callUi\('attachRemote', s, rec\.peerId\); renderRoom\(false\); \},/,
    'the pair\'s attachRemote does not repaint the room: a tile that arrives after the last paint has no name, no words and no mute button until the next paint'
  );
});
