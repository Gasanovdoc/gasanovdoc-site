import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';

const pauses = [5000, 30000, 120000, 600000, 1800000];

// Nodemailer may label any socket error CONN, even after SMTP DATA.
// Only reconnect if we know that no part of the message could have been sent.
function reason(e) {
  if (e.syscall === 'connect' || /^connect (?:E[A-Z]+)\b/.test(e.message) ||
      e.message === 'Connection timeout' || e.message === 'Greeting never received' ||
      e.message === 'Client network socket disconnected before secure TLS connection was established') return 'connect';
  if (e.code === 'EDNS') return 'dns';
  if (e.code === 'EAUTH') return 'auth';
  if (e.code === 'EENVELOPE') return 'envelope';
  if (e.code === 'ETLS') return 'tls';
  if (e.responseCode >= 400) return 'rejected';
  return 'uncertain';
}

export async function smtpOptions(env, attempt = 0, resolve = lookup) {
  const name = env.SMTP_HOST || 'smtp.yandex.ru';
  let ips;
  try {
    ips = (await resolve(name, { family: 4, all: true })).map(x => x.address).filter(isIPv4);
    if (!ips.length) throw new Error();
  } catch {
    throw Object.assign(new Error('SMTP IPv4 lookup failed'), { code: 'EDNS' });
  }
  return {
    host: ips[attempt % ips.length], port: Number(env.SMTP_PORT || 465),
    secure: true, servername: name, tls: { servername: name, rejectUnauthorized: true },
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 60000,
    disableFileAccess: true, disableUrlAccess: true,
  };
}

export async function deliver(message, attempt) {
  if (!process.env.SMTP_PASS || !process.env.SMTP_USER) {
    throw Object.assign(new Error('SMTP not configured'), { code: 'EAUTH' });
  }
  const transport = nodemailer.createTransport(await smtpOptions(process.env, attempt));
  try {
    const result = await transport.sendMail(message);
    if (!result.accepted?.length) throw new Error('Unconfirmed delivery');
  } finally { transport.close(); }
}

// One API process. Persist only the reference to a safe retry, never a copy of the message.
// Remove the marker BEFORE sending. If interrupted after that, never blindly replay SMTP DATA.
export function createNotifier({ dir, file, compose, send = deliver, wait = delay, log = console.info }) {
  const folder = path.join(dir, 'mail-retry');
  const marker = id => path.join(folder, id + '.json');
  const active = new Set();

  async function notify(rec, attempt = 0, due = 0) {
    const id = rec.id;
    if (!Number.isSafeInteger(id) || id < 1 || active.has(id)) return;
    active.add(id);
    try {
      const message = compose(rec);
      for (;;) {
        if (attempt > 0) {
          await wait(Math.max(0, due - Date.now()));
          fs.unlinkSync(marker(id));
        }
        try {
          await send(message, attempt);
          log('mail #' + id + ' accepted attempt=' + (attempt + 1));
          return;
        } catch (e) {
          const why = reason(e);
          if (!['connect', 'dns'].includes(why) || attempt >= pauses.length) {
            log('mail #' + id + ' failed: ' + why);
            return;
          }
          due = Date.now() + pauses[attempt++];
          fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
          fs.writeFileSync(marker(id), JSON.stringify({ received: rec.received_at, attempt, due }), { flag: 'wx', mode: 0o600 });
          log('mail #' + id + ' retry: ' + why + ' attempt=' + attempt);
        }
      }
    } catch {
      log('mail #' + id + ' failed: internal');
    } finally { active.delete(id); }
  }

  function resume() {
    try {
      if (!fs.existsSync(folder)) return;
      const names = fs.readdirSync(folder).filter(n => /^[1-9]\d*\.json$/.test(n));
      if (!names.length) return;
      const pending = new Map();
      for (const n of names) {
        try {
          const job = JSON.parse(fs.readFileSync(path.join(folder, n), 'utf8'));
          if (!Number.isInteger(job.attempt) || job.attempt < 1 || job.attempt > pauses.length ||
              !Number.isSafeInteger(job.due) || job.due > Date.now() + pauses.at(-1) ||
              job.due < Date.now() - 86400000) throw new Error();
          pending.set(Number(n.slice(0, -5)), job);
        } catch { log('mail invalid or expired marker'); }
      }
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        const job = pending.get(rec?.id);
        if (!job || job.received !== rec.received_at || !rec.consent) continue;
        pending.delete(rec.id);
        void notify(rec, job.attempt, job.due);
      }
      if (pending.size) log('mail unmatched marker');
    } catch { log('mail resume failed'); }
  }
  return { notify, resume };
}
