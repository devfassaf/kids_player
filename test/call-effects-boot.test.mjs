// call-effects-boot.test.mjs — the boot read of the call-effects switch (v1.3.2, the A2 / C2 review finding): a read
// that FAILED is OFF, so what could not be read is never taken for an empty, allowed switch (CLAUDE.md). A read that
// failed is also UNREAD: no parent chose that OFF, so the call's screen says so in its own sentence (v1.3.2, the
// call-effects line). Pure rules only: app.js applies the result (initCalls, wiring-pinned by call-effects-wiring.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fxOffAtBoot, effectsOffOf, fxUnreadAtBoot } from '../www/js/callfx.js';

test('fxOffAtBoot (A2): a read that answered decides; a read that FAILED is OFF', () => {
  assert.equal(fxOffAtBoot({ ok: true, raw: '1' }), true, 'stored OFF');
  assert.equal(fxOffAtBoot({ ok: true, raw: '0' }), false, 'stored allowed');
  assert.equal(fxOffAtBoot({ ok: true, raw: null }), false, 'nothing stored is the device default: allowed');
  assert.equal(fxOffAtBoot({ ok: false }), true, 'a read that failed is OFF, never the default');
  assert.equal(fxOffAtBoot({ ok: true }), false, 'an answer with no raw value is the default, not a failure');
});

test('fxOffAtBoot is TOTAL: anything that is not a read that answered is OFF', () => {
  for (const junk of [undefined, null, 0, 'yes', [], { ok: 'true', raw: '0' }, { ok: 1, raw: '0' }]) {
    assert.equal(fxOffAtBoot(junk), true, JSON.stringify(junk));
  }
});

test('fxOffAtBoot agrees with effectsOffOf on every read that answered', () => {
  for (const raw of ['1', '0', '', null, undefined, 'x', 1, true]) {
    assert.equal(fxOffAtBoot({ ok: true, raw }), effectsOffOf(raw), String(raw));
  }
});

test('fxUnreadAtBoot: a read that FAILED is unread (no parent chose that OFF); a read that answered never is', () => {
  assert.equal(fxUnreadAtBoot({ ok: false }), true, 'a read that failed');
  for (const raw of ['1', '0', null, undefined, 'x']) {
    assert.equal(fxUnreadAtBoot({ ok: true, raw }), false, 'an answer, whatever it holds: ' + String(raw));
  }
  assert.equal(fxUnreadAtBoot({ ok: true }), false, 'an answer with no raw value is an answer, not a failure');
});

test('fxUnreadAtBoot is TOTAL, and unread implies OFF: the call never says "unread" for an ON switch', () => {
  for (const junk of [undefined, null, 0, 'yes', [], { ok: 'true', raw: '0' }, { ok: 1, raw: '0' }]) {
    assert.equal(fxUnreadAtBoot(junk), true, JSON.stringify(junk));
  }
  for (const read of [{ ok: false }, undefined, null, { ok: 'true', raw: '0' }, { ok: true, raw: '1' }, { ok: true, raw: '0' }]) {
    if (fxUnreadAtBoot(read)) assert.equal(fxOffAtBoot(read), true, JSON.stringify(read));
  }
});
