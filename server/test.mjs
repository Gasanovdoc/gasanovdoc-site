import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNotifier, smtpOptions } from './mail.mjs';
import { setImmediate as tick } from 'node:timers/promises';

// Tests must not send email or Telegram notifications even on a configured machine.
delete process.env.SMTP_PASS;
delete process.env.TG_TOKEN;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gd-'));
process.env.DATA_DIR = dir;
const { server } = await import('./index.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (b, ip = '1.1.1.1') => fetch(base + '/api/zayavka', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip }, body: JSON.stringify(b) });

test('сохраняет корректную заявку', async () => {
  const r = await post({ name: 'Иван', contact: '@ivanov', text: 'Болит спина', consent: true });
  assert.equal(r.status, 200);
  const j = await r.json(); assert.equal(j.id, 1);
  const line = JSON.parse(fs.readFileSync(path.join(dir, 'zayavki.jsonl'), 'utf8').trim());
  assert.equal(line.name, 'Иван'); assert.equal(line.consent, true);
  assert.equal((fs.statSync(path.join(dir, 'zayavki.jsonl')).mode & 0o777), 0o600);
});
test('без согласия — 422', async () => {
  const r = await post({ name: 'Иван', contact: '@ivan' }, '2.2.2.2'); assert.equal(r.status, 422);
});
test('без контактов — 422', async () => {
  const r = await post({ name: 'Иван', consent: true }, '3.3.3.3'); assert.equal(r.status, 422);
});
test('ловушка для ботов не сохраняет', async () => {
  const before = fs.readFileSync(path.join(dir, 'zayavki.jsonl'), 'utf8');
  const r = await post({ name: 'bot', contact: 'x', consent: true, website: 'spam' }, '4.4.4.4');
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(path.join(dir, 'zayavki.jsonl'), 'utf8'), before);
});
test('ограничение частоты', async () => {
  let last;
  for (let i = 0; i < 6; i++) last = await post({ name: 'A', contact: 'a@b.ru', consent: true }, '5.5.5.5');
  assert.equal(last.status, 429);
});
test('длинные поля обрезаются', async () => {
  await post({ name: 'x'.repeat(500), contact: 'c@d.ru', consent: true }, '6.6.6.6');
  const lines = fs.readFileSync(path.join(dir, 'zayavki.jsonl'), 'utf8').trim().split('\n');
  assert.equal(JSON.parse(lines.at(-1)).name.length, 100);
});
test('неправильная почта или телефон — 422', async () => {
  assert.equal((await post({ name: 'A', contact: 'ivan@mail', consent: true }, '7.7.7.1')).status, 422);
  assert.equal((await post({ name: 'A', phone: '12345', consent: true }, '7.7.7.2')).status, 422);
  assert.equal((await post({ name: 'A', contact: 'a@b.ru', phone: '+7 963 050-35-39', consent: true }, '7.7.7.3')).status, 200);
  assert.equal((await post({ name: 'A', contact: '@gasanov_doc', consent: true }, '7.7.7.4')).status, 200);
  assert.equal((await post({ name: 'A', phone: '8 963 050 35 39', consent: true }, '7.7.7.5')).status, 200);
});
test.after(() => server.close());

test('IPv4 failover keeps the original TLS name and verifies the certificate', async () => {
  const resolve = async (name, opts) => {
    assert.equal(name, 'smtp.yandex.ru');
    assert.deepEqual(opts, { all: true, family: 4 });
    return ['::1', '192.0.2.1', '192.0.2.2'].map(address => ({ address }));
  };
  const opts = await smtpOptions({}, 0, resolve);
  assert.equal(opts.host, '192.0.2.1');
  assert.equal(opts.secure, true);
  assert.equal(opts.port, 465);
  assert.equal(opts.tls.rejectUnauthorized, true);
  assert.equal(opts.tls.servername, 'smtp.yandex.ru');
  assert.equal((await smtpOptions({}, 1, resolve)).host, '192.0.2.2');
  await assert.rejects(smtpOptions({}, 0, async () => [{address: '::1'}]), { code: 'EDNS' });
});

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'saved');
  const rec = { id: 8, received_at: new Date().toISOString(), consent: true, text: 'test-secret' };
  const marker = path.join(folder, 'mail-retry', '8.json');
  fs.writeFileSync(file, JSON.stringify(rec) + '\n');
  const events = [], calls = [], pauses = [];
  const make = (send, wait = async ms => pauses.push(ms)) => createNotifier({
    dir: folder, file, compose: r => r.text, wait, log: x => events.push(x),
    send: async (body, i) => { calls.push(i); assert.equal(body, rec.text); await send(i); },
  });
  return { make, rec, marker, calls, events, pauses };
}

test('retries only proven pre-send failures and stops at acceptance', async t => {
  const { make, rec, marker, calls, events } = fixture(t);
  const api = make(async i => {
    if (!i) throw Object.assign(new Error('connect ENETUNREACH'), { code:'ESOCKET', syscall:'connect' });
    if (i === 1) throw Object.assign(new Error('test-secret'), { code:'EDNS' });
  }, async () => {
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(marker, 'utf8').includes(rec.text));
  });
  await Promise.all([api.notify(rec), api.notify(rec)]);
  assert.deepEqual(calls, [0,1,2]);
  assert.match(events.at(-1), /accepted/);
  assert.ok(!events.join('').includes(rec.text));
  assert.ok(!fs.existsSync(marker));
});

test('no replay of ambiguous socket failures, rejected credentials or SMTP DATA', async t => {
  for (const [code, message] of [['ESOCKET','read ECONNRESET'], ['ETIMEDOUT','Timeout'],
    ['ECONNECTION','Connection closed unexpectedly'], ['EAUTH','test-secret'], ['EMESSAGE','DATA']]) {
    const { make, rec, calls, events } = fixture(t);
    await make(async () => { throw Object.assign(new Error(message), { code, command:'CONN' }); }).notify(rec);
    assert.deepEqual(calls, [0]);
    assert.match(events[0], /failed/);
    assert.ok(!events[0].includes(rec.text));
  }
});

test('retry budget is bounded and removes the last marker', async t => {
  const { make, rec, marker, calls, events, pauses } = fixture(t);
  await make(async () => { throw new Error('Connection timeout'); }).notify(rec);
  assert.equal(calls.length, 6);
  assert.equal(pauses.length, 5);
  assert.match(events.at(-1), /failed: connect/);
  assert.ok(!fs.existsSync(marker));
});

test('restart resumes only a matching pending retry once, never the existing archive', async t => {
  const { make, rec, marker, calls } = fixture(t);
  const api = make(async () => {});
  api.resume();
  assert.equal(calls.length, 0);
  fs.mkdirSync(path.dirname(marker));
  const job = { received: 'mismatch', attempt: 2, due: Date.now() };
  fs.writeFileSync(marker, JSON.stringify(job));
  api.resume(); assert.equal(calls.length, 0);
  job.received = rec.received_at;
  fs.writeFileSync(marker, JSON.stringify(job));
  api.resume(); api.resume();
  await tick(); api.resume(); await tick();
  assert.deepEqual(calls, [2]);
  assert.ok(!fs.existsSync(marker));
});
