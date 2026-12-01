import type { Database } from 'better-sqlite3';
import BetterSqlite3 from 'better-sqlite3';
import nodemailer from 'nodemailer';
import { chmodSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { annualVideoAttachment } from './video-attachment.ts';

export type MailSettings = { email: string; month: number; day: number; hour: number; minute: number; timezone: string; enabled: boolean };

type Stored = MailSettings & { userId: string; username: string; lastSentYear: number | null };

export function validateMailSettings(input: unknown): MailSettings {
  if (!input || typeof input !== 'object') throw new Error('Invalid settings');
  const value = input as Record<string, unknown>;
  const email = typeof value['email'] === 'string' ? value['email'].trim() : '';
  if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new Error('Invalid email');
  const number = (name: string, min: number, max: number): number => {
    const n = value[name];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid ${name}`);
    return n;
  };
  const month = number('month', 1, 12);
  const day = number('day', 1, 31);
  if (day > new Date(Date.UTC(2024, month, 0)).getUTCDate()) throw new Error('Invalid day');
  const hour = number('hour', 0, 23);
  const minute = number('minute', 0, 59);
  const timezone = typeof value['timezone'] === 'string' ? value['timezone'] : '';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { throw new Error('Invalid timezone'); }
  if (typeof value['enabled'] !== 'boolean') throw new Error('Invalid enabled');
  return { email, month, day, hour, minute, timezone, enabled: value['enabled'] };
}

/** A schedule is due after its local date and time, including after downtime. */
export function dueYear(settings: MailSettings, now: Date): number | null {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: settings.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const year = read('year');
  const current = [read('month'), read('day'), read('hour'), read('minute')];
  const scheduled = [settings.month, settings.day, settings.hour, settings.minute];
  for (let i = 0; i < current.length; i++) {
    if (current[i]! > scheduled[i]!) return year;
    if (current[i]! < scheduled[i]!) return null;
  }
  return year;
}

export function openMailStore(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new BetterSqlite3(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS wrapped_mail_settings (
    user_id TEXT PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL,
    month INTEGER NOT NULL, day INTEGER NOT NULL, hour INTEGER NOT NULL, minute INTEGER NOT NULL,
    timezone TEXT NOT NULL, enabled INTEGER NOT NULL, last_sent_year INTEGER
  )`);
  const columns = db.pragma('table_info(wrapped_mail_settings)') as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'lease_token')) db.exec('ALTER TABLE wrapped_mail_settings ADD COLUMN lease_token TEXT');
  if (!columns.some((column) => column.name === 'lease_until')) db.exec('ALTER TABLE wrapped_mail_settings ADD COLUMN lease_until INTEGER');
  return db;
}

export function getMailSettings(db: Database, userId: string): MailSettings | null {
  const row = db.prepare('SELECT email, month, day, hour, minute, timezone, enabled FROM wrapped_mail_settings WHERE user_id = ?').get(userId) as (Omit<MailSettings, 'enabled'> & { enabled: number }) | undefined;
  return row ? { ...row, enabled: Boolean(row.enabled) } : null;
}

export function saveMailSettings(db: Database, userId: string, username: string, input: unknown): MailSettings {
  const settings = validateMailSettings(input);
  db.prepare(`INSERT INTO wrapped_mail_settings (user_id, username, email, month, day, hour, minute, timezone, enabled)
    VALUES (@userId, @username, @email, @month, @day, @hour, @minute, @timezone, @enabled)
    ON CONFLICT(user_id) DO UPDATE SET username=excluded.username, email=excluded.email, month=excluded.month,
      day=excluded.day, hour=excluded.hour, minute=excluded.minute, timezone=excluded.timezone, enabled=excluded.enabled`)
    .run({ userId, username, ...settings, enabled: Number(settings.enabled) });
  return settings;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

export type WrappedSummary = { plays: number; hours: number; topSong: string | null; topArtist: string | null };

export function wrappedMessage(username: string, year: number, baseUrl: string, summary?: WrappedSummary): { subject: string; text: string; html: string } {
  const url = new URL('/', baseUrl);
  url.searchParams.set('year', String(year));
  const href = url.toString();
  const downloadUrl = new URL(href);
  downloadUrl.searchParams.set('download', '1');
  const downloadHref = downloadUrl.toString();
  const safeName = escapeHtml(username);
  const safeUrl = escapeHtml(href);
  const safeDownloadUrl = escapeHtml(downloadHref);
  const topSong = summary?.topSong ? escapeHtml(summary.topSong) : 'Deine Musik';
  const topArtist = summary?.topArtist ? escapeHtml(summary.topArtist) : '';
  const stats = summary ? `<p style="font-size:30px;font-weight:bold;margin:0">${summary.plays.toLocaleString('de-DE')} Plays</p><p style="font-size:16px">${summary.hours.toLocaleString('de-DE')} Stunden Musik</p><div style="background:#ff985c;color:#241141;border-radius:20px;padding:20px;margin:24px 0"><p style="font-size:12px;letter-spacing:2px">DEIN TOP-SONG</p><p style="font-size:26px;font-weight:bold;margin:8px 0">${topSong}</p><p>${topArtist}</p></div>` : '';
  return {
    subject: `Dein ${year} Wrapped ist da`,
    text: `Hallo ${username},\n\nHier geht es zu deinem Wrapped: ${href}\n\nVideo herunterladen: ${downloadHref}\n\nMelde dich mit deinem Navidrome-Konto an. Falls das Video noch nicht gespeichert ist, wird es nach der Anmeldung erstellt.`,
    html: `<div style="background:#11101e;padding:40px 20px;font-family:Arial,sans-serif;color:#fff"><div style="max-width:560px;margin:auto;background:#6025c8;border-radius:20px;padding:40px"><p style="font-size:14px;letter-spacing:3px">● &nbsp; REWIND ${year} &nbsp; ✦</p><h1 style="font-size:42px;line-height:1.05">Dein Jahr.<br>Deine Musik.</h1><p>Hallo ${safeName}, dein persönlicher Musikrückblick wartet auf dich.</p>${stats}<p style="margin:32px 0 16px"><a href="${safeUrl}" style="display:inline-block;background:#caff5a;color:#111;padding:16px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Hier geht es zu deinem Wrapped</a></p><p style="margin:0 0 32px"><a href="${safeDownloadUrl}" style="display:inline-block;background:#fff;color:#241141;padding:16px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Video herunterladen</a></p><p style="font-size:13px">Melde dich mit deinem Navidrome-Konto an. Falls das Video noch nicht gespeichert ist, wird es nach der Anmeldung erstellt.</p></div></div>`,
  };
}

function mailTransport() {
  const host = process.env['SMTP_HOST'];
  if (!host) throw new Error('SMTP is not configured');
  const port = Number(process.env['SMTP_PORT'] ?? 587);
  const username = process.env['SMTP_USER'];
  const password = process.env['SMTP_PASSWORD'];
  const secure = process.env['SMTP_SECURE'] === 'true';
  return nodemailer.createTransport({ host, port, secure, requireTLS: !secure && process.env['SMTP_REQUIRE_TLS'] !== 'false', connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000, ...(username && password ? { auth: { user: username, pass: password } } : {}) });
}

async function sendWithOptionalVideo(transport: ReturnType<typeof mailTransport>, from: string, to: string, message: ReturnType<typeof wrappedMessage>, userId: string, year: number): Promise<void> {
  const attachment = await annualVideoAttachment(userId, year);
  try {
    await transport.sendMail({ from, to, ...message, ...(attachment ? { attachments: [attachment] } : {}) });
  } catch (error) {
    // SMTP 552 means the server rejected the oversized message; retry without
    // the attachment so the personal link still reaches the recipient.
    if (!attachment || typeof error !== 'object' || error === null || !('responseCode' in error) || error.responseCode !== 552) throw error;
    console.warn('[wrapped-mail] Attachment rejected as too large; retrying with link only.');
    await transport.sendMail({ from, to, ...message });
  }
}

export async function sendTestWrappedMail(email: string, username: string, year: number, summary: WrappedSummary, userId: string): Promise<void> {
  const from = process.env['SMTP_FROM'];
  const baseUrl = process.env['PUBLIC_URL'];
  if (!from || !baseUrl) throw new Error('SMTP is not configured');
  const message = wrappedMessage(username, year, baseUrl, summary);
  await sendWithOptionalVideo(mailTransport(), from, email, { ...message, subject: `[Test] ${message.subject}` }, userId, year);
}

export function startMailScheduler(db: Database, summaryFor: (userId: string, year: number) => WrappedSummary): void {
  const from = process.env['SMTP_FROM'];
  const baseUrl = process.env['PUBLIC_URL'];
  if (!process.env['SMTP_HOST'] || !from || !baseUrl) return;
  const transport = mailTransport();
  let working = false;
  const tick = async (): Promise<void> => {
    if (working) return;
    working = true;
    try {
      const rows = db.prepare(`SELECT user_id AS userId, username, email, month, day, hour, minute, timezone, enabled, last_sent_year AS lastSentYear FROM wrapped_mail_settings WHERE enabled = 1`).all() as Stored[];
      for (const row of rows) {
        const year = dueYear(row, new Date());
        if (year === null || row.lastSentYear === year) continue;
        const now = Date.now();
        const lease = randomUUID();
        const claimed = db.prepare(`UPDATE wrapped_mail_settings SET lease_token = ?, lease_until = ?
          WHERE user_id = ? AND enabled = 1 AND (last_sent_year IS NULL OR last_sent_year != ?)
          AND (lease_until IS NULL OR lease_until < ?)`).run(lease, now + 5 * 60_000, row.userId, year, now);
        if (!claimed.changes) continue;
        try {
          const message = wrappedMessage(row.username, year, baseUrl, summaryFor(row.userId, year));
          await sendWithOptionalVideo(transport, from, row.email, message, row.userId, year);
          db.prepare('UPDATE wrapped_mail_settings SET last_sent_year = ?, lease_token = NULL, lease_until = NULL WHERE user_id = ? AND lease_token = ?').run(year, row.userId, lease);
        } catch (error) {
          db.prepare('UPDATE wrapped_mail_settings SET lease_token = NULL, lease_until = ? WHERE user_id = ? AND lease_token = ?').run(Date.now() + 15 * 60_000, row.userId, lease);
          console.error('[wrapped-mail] Sending failed:', error instanceof Error ? error.message : String(error));
        }
      }
    } catch (error) {
      console.error('[wrapped-mail] Scheduler failed:', error instanceof Error ? error.message : String(error));
    } finally { working = false; }
  };
  void tick();
  setInterval(() => { void tick(); }, 60_000).unref();
}
