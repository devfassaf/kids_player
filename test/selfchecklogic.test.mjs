// selfchecklogic.js — the pure rules of the device's own self-check (v1.3.2).
//
// What is pinned here: the order of the rows and which checks are read-only (the sound and the
// wake checks are NEVER run by the read-only press), the judgement of every probe's answer
// (including the doubt cases: an unreadable answer is a skip, a failing probe is a fail, never a
// silent ok), the one Hebrew line per row, and the report a parent copies or shares — which
// carries no free text from a probe, so no token, key or address can ever reach it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../www/js/selfchecklogic.js';

test('the groups, their order and the read-only split are fixed', () => {
  assert.deepEqual(S.SELF_CHECK_GROUPS.map((g) => g.id), ['database', 'device', 'links', 'sound']);
  assert.deepEqual(S.READ_ONLY_GROUPS, ['device', 'links'], 'the read-only press runs these two and nothing that sounds');
  assert.deepEqual(S.CHECK_ORDER.device, ['version', 'notif', 'media', 'admin', 'location', 'fcm', 'battery']);
  assert.deepEqual(S.CHECK_ORDER.links, ['drive', 'youtube', 'relay']);
  assert.deepEqual(S.CHECK_ORDER.sound, ['ring', 'wake']);
  assert.equal(Object.isFrozen(S.CHECK_ORDER), true);
  assert.equal(S.SELF_RING_MS, 4000, 'the test ring is short: a parent hears it, not a siren');
  assert.equal(S.BATTERY_LOW_PCT, 15);
  for (const g of S.SELF_CHECK_GROUPS) assert.ok(S.groupTitle(g.id).length > 0);
  assert.equal(S.groupTitle('nope'), '');
});

test('judgeNotif / judgeAdmin / judgeFcm / judgeVersion: only a literal answer is taken; a doubt is a skip or a warn', () => {
  assert.deepEqual(S.judgeNotif(true), { level: 'ok', detail: 'granted' });
  assert.deepEqual(S.judgeNotif(false), { level: 'warn', detail: 'denied' });
  assert.deepEqual(S.judgeNotif(null), { level: 'skip', detail: 'unread' });
  assert.deepEqual(S.judgeNotif('yes'), { level: 'skip', detail: 'unread' });

  assert.deepEqual(S.judgeAdmin(true), { level: 'ok', detail: 'on' });
  assert.deepEqual(S.judgeAdmin(false), { level: 'warn', detail: 'off' });
  assert.deepEqual(S.judgeAdmin(undefined), { level: 'skip', detail: 'unread' });

  assert.deepEqual(S.judgeFcm('f1xTk-token'), { level: 'ok', detail: 'present' });
  assert.deepEqual(S.judgeFcm(null), { level: 'warn', detail: 'none' });
  assert.deepEqual(S.judgeFcm(''), { level: 'warn', detail: 'none' });
  assert.deepEqual(S.judgeFcm(42), { level: 'warn', detail: 'none' });

  assert.deepEqual(S.judgeVersion('1.3.2-dev'), { level: 'ok', detail: '1.3.2-dev' });
  assert.deepEqual(S.judgeVersion(''), { level: 'skip', detail: 'unknown' });
  assert.deepEqual(S.judgeVersion('https://example.test/x?token=1'), { level: 'skip', detail: 'unknown' }, 'free text is never a version');
  assert.deepEqual(S.judgeVersion('1.2.3'.repeat(9)), { level: 'skip', detail: 'unknown' }, 'and a long one is not either');
});

test('judgeMedia / judgeLocation: a grant is a literal true for BOTH; an optional feature is a skip, never a warn', () => {
  assert.deepEqual(S.judgeMedia({ camera: true, microphone: true }), { level: 'ok', detail: 'granted' });
  assert.deepEqual(S.judgeMedia({ camera: false, microphone: true }), { level: 'warn', detail: 'denied' });
  assert.deepEqual(S.judgeMedia({ camera: true, microphone: false }), { level: 'warn', detail: 'denied' });
  assert.equal(S.judgeMedia({ camera: 'yes', microphone: true }).level, 'warn', 'only a literal true is a grant');
  assert.deepEqual(S.judgeMedia(null), { level: 'skip', detail: 'unread' });

  assert.deepEqual(S.judgeLocation(true), { level: 'ok', detail: 'granted' });
  assert.deepEqual(S.judgeLocation(false), { level: 'skip', detail: 'optional' });
  assert.deepEqual(S.judgeLocation(undefined), { level: 'skip', detail: 'unread' });
});

test('batteryReading (E1): the native status is read into the judge\'s shape — an unknown level stays unread, and the row can read', () => {
  assert.deepEqual(S.batteryReading({ battery: 80, charging: true }), { batt: 80, chg: true });
  assert.deepEqual(S.batteryReading({ battery: -1, charging: false }), { batt: -1, chg: false }, 'the native -1 is an unread level');
  assert.deepEqual(S.batteryReading({ battery: 50 }), { batt: 50, chg: false }, 'a missing charging flag is not charging');
  assert.deepEqual(S.batteryReading({ battery: '80', charging: 'yes' }), { batt: -1, chg: false }, 'junk is no level, and not charging');
  assert.equal(S.batteryReading(null), null);
  assert.equal(S.batteryReading('80'), null);
  // through the judge: a low battery that is not charging warns — the row could never warn before the mapping (E1)
  assert.deepEqual(S.judgeBattery(S.batteryReading({ battery: 10, charging: false })), { level: 'warn', detail: 'low' });
  assert.equal(S.judgeBattery(S.batteryReading({ battery: -1, charging: false })).level, 'skip');
  assert.equal(S.judgeBattery(S.batteryReading(null)).level, 'skip');
});

test('judgeBattery: a low battery that is not charging warns; the boundary is 15; an unreadable level is a skip', () => {
  assert.deepEqual(S.judgeBattery({ batt: 80, chg: false }), { level: 'ok', detail: '80' });
  assert.deepEqual(S.judgeBattery({ batt: 15, chg: false }), { level: 'ok', detail: '15' });
  assert.deepEqual(S.judgeBattery({ batt: 14, chg: false }), { level: 'warn', detail: 'low' });
  assert.deepEqual(S.judgeBattery({ batt: 3, chg: true }), { level: 'ok', detail: '3' }, 'charging is not a warning');
  assert.equal(S.judgeBattery({}).level, 'skip');
  assert.equal(S.judgeBattery(null).level, 'skip');
  assert.equal(S.judgeBattery({ batt: 'x' }).level, 'skip');
  assert.equal(S.judgeBattery({ batt: 101, chg: false }).level, 'skip', 'a percentage above 100 is not a reading');
  assert.equal(S.judgeBattery({ batt: 50.5, chg: false }).level, 'skip', 'a percentage is a whole number');
});

test('judgeDrive / judgeYoutube / judgeRelay: a link that answers is ok; one that is not connected warns; a broken one fails', () => {
  assert.deepEqual(S.judgeDrive({ ok: true }), { level: 'ok', detail: 'valid' });
  assert.deepEqual(S.judgeDrive({ error: 'no-token' }), { level: 'warn', detail: 'signin' }, 'not signed in is a warning: the backup is off, nothing is broken');
  assert.deepEqual(S.judgeDrive({ error: 'error' }), { level: 'fail', detail: 'error' });
  assert.deepEqual(S.judgeDrive(undefined), { level: 'fail', detail: 'error' });

  assert.deepEqual(S.judgeYoutube({ key: false, result: null }), { level: 'skip', detail: 'nokey' }, 'no key is the normal keyless mode');
  assert.deepEqual(S.judgeYoutube({ key: true, result: { data: { items: [] } } }), { level: 'ok', detail: 'valid' });
  assert.deepEqual(S.judgeYoutube({ key: true, result: { error: 'quota' } }), { level: 'warn', detail: 'quota' });
  assert.deepEqual(S.judgeYoutube({ key: true, result: { error: 'invalid' } }), { level: 'fail', detail: 'invalid' });
  assert.deepEqual(S.judgeYoutube({ key: true, result: { error: 'http-500' } }), { level: 'fail', detail: 'http' });
  assert.deepEqual(S.judgeYoutube({ key: true, result: null }), { level: 'fail', detail: 'error' }, 'a key with no answer is not an ok');

  assert.deepEqual(S.judgeRelay({ configured: true }), { level: 'ok', detail: 'configured' });
  assert.deepEqual(S.judgeRelay({ configured: false }), { level: 'warn', detail: 'missing' });
  assert.deepEqual(S.judgeRelay(null), { level: 'warn', detail: 'missing' });
});

test('judgeRing / judgeWake: the sound checks say what happened; every relay answer has its own line', () => {
  assert.deepEqual(S.judgeRing(true), { level: 'ok', detail: 'played' });
  assert.deepEqual(S.judgeRing(false), { level: 'fail', detail: 'nosound' });
  assert.deepEqual(S.judgeRing(undefined), { level: 'fail', detail: 'nosound' });
  assert.deepEqual(S.judgeRing('busy'), { level: 'skip', detail: 'busy' }, 'a call ring is sounding: the test does not run, and the child\'s ring is not silenced (A5)');
  assert.ok(S.checkLine({ id: 'ring', group: 'device', level: 'skip', detail: 'busy' }).text.includes('מצלצל עכשיו'), 'the busy line says why the test did not run');

  const cases = {
    ok: ['ok', 'sent'],
    unavailable: ['fail', 'relay'],
    unset: ['skip', 'unset'],
    auth: ['fail', 'auth'],
    rate: ['warn', 'rate'],
    fcm: ['fail', 'fcm'],
    gone: ['warn', 'gone'],
    replay: ['warn', 'replay'],
    skew: ['warn', 'skew'],
    bad: ['fail', 'bad'],
    'no-token': ['fail', 'no-token']
  };
  for (const [code, [level, detail]] of Object.entries(cases)) {
    assert.deepEqual(S.judgeWake({ code }), { level, detail }, code);
  }
  assert.deepEqual(S.judgeWake({ code: 'something-new' }), { level: 'fail', detail: 'error' });
  assert.deepEqual(S.judgeWake(null), { level: 'fail', detail: 'error' });
});

test('runChecks: one row per read-only check, in order; a probe that throws is a FAIL, a missing one a skip, and nothing rejects', async () => {
  const probes = {
    version: () => '1.3.2-dev',
    notif: () => true,
    media: () => ({ camera: true, microphone: true }),
    admin: () => false,
    location: () => false,
    fcm: () => 'tok',
    battery: () => ({ batt: 50, chg: false }),
    drive: () => { throw new Error('boom'); },
    // youtube and relay are missing on purpose
    ring: () => true,
    wake: () => ({ code: 'ok' })
  };
  const rows = await S.runChecks(probes, S.READ_ONLY_GROUPS);
  assert.deepEqual(rows.map((r) => r.id), ['version', 'notif', 'media', 'admin', 'location', 'fcm', 'battery', 'drive', 'youtube', 'relay']);
  assert.deepEqual(rows.find((r) => r.id === 'drive'), { id: 'drive', group: 'links', level: 'fail', detail: 'error' });
  assert.deepEqual(rows.find((r) => r.id === 'youtube'), { id: 'youtube', group: 'links', level: 'skip', detail: 'missing' });
  assert.equal(rows.find((r) => r.id === 'admin').level, 'warn');
  assert.equal(rows.some((r) => r.id === 'ring' || r.id === 'wake'), false, 'the read-only press never runs a sound or a wake');
  assert.deepEqual(await S.runChecks(null, S.READ_ONLY_GROUPS).then((r) => r.map((x) => x.level)), Array(10).fill('skip'));
});

test('runOneCheck: a sound check runs only when it is asked for by name; an unknown name is a skip', async () => {
  let rang = 0;
  let woke = 0;
  const probes = {
    ring: () => { rang += 1; return true; },
    wake: async () => { woke += 1; return { code: 'ok' }; }
  };
  assert.deepEqual(await S.runOneCheck(probes, 'ring'), { id: 'ring', group: 'sound', level: 'ok', detail: 'played' });
  assert.deepEqual(await S.runOneCheck(probes, 'wake'), { id: 'wake', group: 'sound', level: 'ok', detail: 'sent' });
  assert.equal(rang, 1);
  assert.equal(woke, 1);
  assert.deepEqual(await S.runOneCheck(probes, 'nope'), { id: 'nope', group: '', level: 'skip', detail: 'unknown' });
  assert.deepEqual(await S.runOneCheck(null, 'ring'), { id: 'ring', group: 'sound', level: 'skip', detail: 'missing' });
});

test('checkLine: one Hebrew line per row, with its kind; an unknown id is shown clipped, junk is empty', () => {
  assert.deepEqual(S.checkLine({ id: 'notif', group: 'device', level: 'ok', detail: 'granted' }), { text: '✅ התראות מותרות — מאושרות', kind: 'ok' });
  assert.deepEqual(S.checkLine({ id: 'version', group: 'device', level: 'ok', detail: '1.3.2-dev' }), { text: '✅ גרסת האפליקציה — 1.3.2-dev', kind: 'ok' });
  assert.equal(S.checkLine({ id: 'battery', group: 'device', level: 'ok', detail: '80' }).text, '✅ סוללה — 80%');
  assert.equal(S.checkLine({ id: 'battery', group: 'device', level: 'warn', detail: 'low' }).kind, 'warn');
  assert.equal(S.checkLine({ id: 'media', group: 'device', level: 'warn', detail: 'denied' }).kind, 'warn');
  assert.equal(S.checkLine({ id: 'drive', group: 'links', level: 'fail', detail: 'error' }).kind, 'err');
  assert.equal(S.checkLine({ id: 'location', group: 'device', level: 'skip', detail: 'optional' }).kind, '');
  assert.ok(S.checkLine({ id: 'location', group: 'device', level: 'skip', detail: 'optional' }).text.includes('אופציונלי'));
  assert.equal(S.checkLine({ id: 'ring', group: 'sound', level: 'ok', detail: 'played' }).text, '✅ צלצול ניסיון — הצליל הופעל, האם נשמע?');
  assert.equal(S.checkLine({ id: 'wake', group: 'sound', level: 'ok', detail: 'sent' }).text, '✅ העירה למכשיר עצמו — נשלחה, האם הופיעה התראה?');
  assert.ok(S.checkLine({ id: 'wake', group: 'sound', level: 'fail', detail: 'relay' }).text.includes('ממסר'));
  // no relay on this device: the self-wake did not run, so its row is "not checked" (➖), never a failure (❌)
  assert.equal(S.checkLine({ id: 'wake', group: 'sound', level: 'skip', detail: 'unset' }).text, '➖ העירה למכשיר עצמו — לא נבדקה — ממסר ההשכמה לא מוגדר במכשיר הזה');
  assert.equal(S.checkLine({ id: 'wake', group: 'sound', level: 'skip', detail: 'unset' }).kind, '');
  // a row of the database check keeps the engine's own reading
  assert.equal(S.checkLine({ id: 'rules-keys', group: 'database', level: 'ok', detail: '' }).text, '✅ שמות הצמתים נאכפים');
  // an id this build does not know is said, not dropped
  assert.ok(S.checkLine({ id: 'new-one', group: 'device', level: 'warn', detail: 'x' }).text.includes('new-one'));
  for (const junk of [null, undefined, {}, { id: 7 }, 'x']) assert.deepEqual(S.checkLine(junk), { text: '', kind: '' });
});

test('reportText: a plain text report, grouped in order, with a time and the version — and no free text from a probe', () => {
  // the rows come in the order the checks run (the database first, then the groups in order): the report keeps that order
  const rows = [
    { id: 'config', group: 'database', level: 'ok', detail: '' },
    { id: 'version', group: 'device', level: 'ok', detail: '1.3.2-dev' },
    { id: 'drive', group: 'links', level: 'fail', detail: 'error' },
    { id: 'wake', group: 'sound', level: 'warn', detail: 'rate' }
  ];
  const text = S.reportText({ when: '27.12.2026 14:05', rows });
  assert.ok(text.startsWith('KidsPlayer — בדיקה עצמית\nזמן: 27.12.2026 14:05\n'), text);
  const at = (title) => text.indexOf(S.groupTitle(title));
  assert.ok(at('database') < at('device') && at('device') < at('links') && at('links') < at('sound'), 'the groups in order');
  assert.ok(text.includes('✅ גרסת האפליקציה — 1.3.2-dev'));
  assert.ok(text.includes('❌ חשבון Google Drive (גיבוי והקלטות) — לא נבדק: שגיאה'));
  assert.equal(S.reportText({ when: '27.12.2026 14:05', rows }), text, 'the same rows make the same report');
});

test('reportText: nothing a probe answers as free text can reach the report', () => {
  const rows = [
    { id: 'version', group: 'device', level: 'ok', detail: 'https://example.test/x?token=SECRETVALUE' },
    { id: 'drive', group: 'links', level: 'fail', detail: 'SECRETVALUE-2' },
    { id: 'wake', group: 'sound', level: 'fail', detail: 'SECRETVALUE-3' },
    { id: 'youtube', group: 'links', level: 'fail', detail: 'key=SECRETVALUE-4' }
  ];
  const text = S.reportText({ rows });
  assert.equal(text.includes('SECRETVALUE'), false, text);
  assert.equal(text.includes('example.test'), false);
  assert.ok(text.includes('גרסת האפליקציה — לא ידועה'), 'a version that is not a version is said as unknown');
});

test('runOneCheck: a probe that does not answer in time is a WARNING, not a fault, and the press moves on', { timeout: 5000 }, async () => {
  const hang = { version: () => new Promise(() => {}) };
  const row = await S.runOneCheck(hang, 'version', { timeoutMs: 20 });
  assert.deepEqual(row, { id: 'version', group: 'device', level: 'warn', detail: 'timeout' });
  const line = S.checkLine(row);
  assert.equal(line.text, '⚠️ גרסת האפליקציה — לא ענה בזמן, נסו שוב');
  assert.equal(line.kind, 'warn');
  // a fast probe is never timed out, and a bound that is junk falls back to the default bound
  assert.equal((await S.runOneCheck({ version: async () => '1.3.2' }, 'version', { timeoutMs: 20 })).detail, '1.3.2');
  assert.equal((await S.runOneCheck({ version: async () => '1.3.2' }, 'version', { timeoutMs: 'soon' })).detail, '1.3.2');
  assert.equal(S.CHECK_TIMEOUT_MS, 15000);
});

test('runChecks: the checks run AT ONCE, so a stalled probe does not hold the others for its whole bound', { timeout: 5000 }, async () => {
  const started = [];
  const probes = {
    version: () => { started.push('version'); return new Promise(() => {}); }, // never answers
    notif: () => { started.push('notif'); return Promise.resolve(true); }
  };
  const pending = S.runChecks(probes, ['device'], { timeoutMs: 200 });
  await new Promise((r) => setImmediate(r));
  assert.ok(started.includes('notif'), 'the second check waited for the first one to time out');
  const rows = await pending;
  assert.deepEqual(rows.slice(0, 2).map((r) => r.id), ['version', 'notif'], 'the rows keep the order of their group');
  assert.equal(rows[0].level, 'warn');
  assert.equal(rows[1].level, 'ok');
});

test('checkLine: a database check that could not run is one line, and says so', () => {
  const line = S.checkLine({ id: 'run', group: 'database', level: 'fail', detail: 'error' });
  assert.equal(line.text, '❌ מסד הנתונים — לא נבדק: שגיאה');
  assert.equal(line.kind, 'err');
});

test('stampText: a local time as DD.MM.YYYY HH:MM; junk is empty', () => {
  assert.equal(S.stampText(new Date(2026, 11, 27, 14, 5).getTime()), '27.12.2026 14:05');
  assert.equal(S.stampText(new Date(2026, 0, 3, 9, 0).getTime()), '03.01.2026 09:00');
  assert.equal(S.stampText(NaN), '');
  assert.equal(S.stampText('27.12.2026'), '');
});

test('reportText: no rows is still a report, and junk rows are left out', () => {
  assert.equal(S.reportText({}), 'KidsPlayer — בדיקה עצמית');
  const text = S.reportText({ rows: [null, 'x', { id: 'version', group: 'device', level: 'ok', detail: '1.3.2-dev' }] });
  assert.equal(text.split('\n').filter((l) => l.startsWith('✅') || l.startsWith('❌') || l.startsWith('⚠') || l.startsWith('➖')).length, 1);
});

test('ranOf / ranValue: only a literal ok is an answer; an answer this build cannot give is NOT_RUN, and a failed call throws', () => {
  assert.equal(S.ranOf({ camera: false, microphone: false, ok: false, error: 'nobridge' }), S.NOT_RUN);
  assert.equal(S.ranOf({ active: false }), S.NOT_RUN, 'an answer with no literal ok is not an answer');
  assert.equal(S.ranOf(null), S.NOT_RUN);
  const ran = { active: true, ok: true };
  assert.equal(S.ranOf(ran), ran);
  assert.throws(() => S.ranOf({ active: false, ok: false, error: 'failed' }), 'a failed call throws, so its row is a fail');
  assert.equal(S.ranValue({ granted: true, ok: true }, (x) => x.granted), true);
  assert.equal(S.ranValue({ granted: null, ok: false, error: 'nobridge' }, (x) => x.granted), S.NOT_RUN);
});

test('runOneCheck: a check this build cannot run is a warning "unchecked"; a failed call is a fail with its fixed reason', async () => {
  const probes = {
    admin: () => S.ranValue({ active: false, ok: false, error: 'nobridge' }, (a) => a.active),
    location: () => S.ranValue({ granted: false, ok: false, error: 'failed' }, (l) => l.granted),
    notif: () => S.ranValue({ granted: true, ok: true }, (n) => n.granted)
  };
  assert.deepEqual(await S.runOneCheck(probes, 'admin'), { id: 'admin', group: 'device', level: 'warn', detail: 'unchecked' });
  assert.deepEqual(await S.runOneCheck(probes, 'location'), { id: 'location', group: 'device', level: 'fail', detail: 'error' });
  assert.deepEqual(await S.runOneCheck(probes, 'notif'), { id: 'notif', group: 'device', level: 'ok', detail: 'granted' });
});

test('checkLine: a check that could not run reads "not checked here"; a failed one reads "not checked: error" — one line each', () => {
  const admin = S.checkLine({ id: 'admin', group: 'device', level: 'warn', detail: 'unchecked' });
  assert.ok(admin.text.startsWith('⚠') && admin.text.includes('מנהל המכשיר') && admin.text.endsWith('לא נבדק כאן'), admin.text);
  assert.equal(admin.kind, 'warn');
  assert.deepEqual(S.checkLine({ id: 'media', group: 'device', level: 'fail', detail: 'error' }), { text: '❌ מצלמה ומיקרופון (לשיחות ולהצצה) — לא נבדק: שגיאה', kind: 'err' });
  assert.equal(S.checkLine({ id: 'relay', group: 'links', level: 'fail', detail: 'error' }).text, '❌ ממסר ההשכמה — לא נבדק: שגיאה');
});

test('dbRunRow: the database line that could not run names why, and is one fixed line', () => {
  assert.deepEqual(S.dbRunRow('no-engine'), { id: 'run', group: 'database', level: 'fail', detail: 'no-engine' });
  assert.deepEqual(S.dbRunRow('anything else'), { id: 'run', group: 'database', level: 'fail', detail: 'error' });
  assert.deepEqual(S.checkLine(S.dbRunRow('no-engine')), { text: '❌ מסד הנתונים — הכתובת לא נקראת — הבדיקה לא רצה', kind: 'err' });
  assert.equal(S.checkLine(S.dbRunRow('error')).text, '❌ מסד הנתונים — לא נבדק: שגיאה');
});

test('the device and links titles say what the press does: never "read-only", never "free of cost" (S3, S4)', () => {
  assert.equal(S.groupTitle('device'), 'המכשיר (בדיקת מצב)');
  assert.equal(S.groupTitle('links'), 'חיבורים (מכסה אחת של YouTube)');
  for (const g of S.SELF_CHECK_GROUPS) {
    assert.equal(g.title.includes('קריאה בלבד'), false, 'a read-only title: ' + g.id);
    assert.equal(/ללא עלות|בחינם/.test(g.title), false, 'a title that claims no cost: ' + g.id);
  }
});
