import { describe, expect, it } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { dueYear, getMailSettings, saveMailSettings, validateMailSettings, wrappedMessage } from '../server/wrapped-mail.ts';

const settings = { email: 'listener@example.com', month: 12, day: 1, hour: 10, minute: 0, timezone: 'Europe/Berlin', enabled: true };

describe('wrapped mail foundations', () => {
  it('uses the user timezone and catches up after the scheduled time', () => {
    expect(dueYear(settings, new Date('2026-12-01T08:59:00Z'))).toBeNull();
    expect(dueYear(settings, new Date('2026-12-01T09:00:00Z'))).toBe(2026);
    expect(dueYear(settings, new Date('2026-12-02T09:00:00Z'))).toBe(2026);
  });
  it('validates input and keeps user settings separate', () => {
    expect(() => validateMailSettings({ ...settings, email: 'a\nb@example.com' })).toThrow();
    expect(() => validateMailSettings({ ...settings, timezone: 'invalid' })).toThrow();
    const db = new BetterSqlite3(':memory:');
    db.exec(`CREATE TABLE wrapped_mail_settings (user_id TEXT PRIMARY KEY, username TEXT, email TEXT, month INTEGER, day INTEGER, hour INTEGER, minute INTEGER, timezone TEXT, enabled INTEGER, last_sent_year INTEGER)`);
    saveMailSettings(db, 'one', 'alice', settings);
    expect(getMailSettings(db, 'one')).toEqual(settings);
    expect(getMailSettings(db, 'two')).toBeNull();
    db.close();
  });
  it('always includes a year-specific link and escapes HTML', () => {
    const message = wrappedMessage('<Alice>', 2026, 'https://rewind.example.com');
    expect(message.text).toContain('https://rewind.example.com/?year=2026');
    expect(message.text).toContain('https://rewind.example.com/?year=2026&download=1');
    expect(message.html).toContain('Hier geht es zu deinem Wrapped');
    expect(message.html).toContain('href="https://rewind.example.com/?year=2026&amp;download=1"');
    expect(message.html).toContain('Video herunterladen');
    expect(message.html).toContain('&lt;Alice&gt;');
    expect(message.html).not.toContain('<Alice>');
  });
});

it('sends a due message once and includes the personal recap link', async () => {
  const { vi } = await import('vitest');
  const nodemailer = (await import('nodemailer')).default;
  const sendMail = vi.fn().mockResolvedValue({});
  const create = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as never);
  vi.stubEnv('SMTP_HOST', 'smtp.example.com');
  vi.stubEnv('SMTP_FROM', 'rewind@example.com');
  vi.stubEnv('PUBLIC_URL', 'https://rewind.example.com');
  const { openMailStore, startMailScheduler } = await import('../server/wrapped-mail.ts');
  const db = openMailStore(':memory:');
  saveMailSettings(db, 'one', 'alice', { ...settings, month: 1, day: 1, hour: 0, minute: 0, timezone: 'UTC' });
  startMailScheduler(db, () => ({ plays: 123, hours: 10, topSong: 'The Song', topArtist: 'The Artist' }));
  await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
  const message = sendMail.mock.calls[0]?.[0];
  expect(message.to).toBe('listener@example.com');
  expect(message.html).toContain('The Song');
  expect(message.html).toContain('Hier geht es zu deinem Wrapped');
  expect(db.prepare('SELECT last_sent_year FROM wrapped_mail_settings WHERE user_id = ?').get('one')).toEqual({ last_sent_year: new Date().getUTCFullYear() });
  create.mockRestore();
  vi.unstubAllEnvs();
  db.close();
});

it('sends an explicit test without marking the annual mail as sent', async () => {
  const { vi } = await import('vitest');
  const nodemailer = (await import('nodemailer')).default;
  const sendMail = vi.fn().mockResolvedValue({});
  const create = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as never);
  vi.stubEnv('SMTP_HOST', 'smtp.example.com');
  vi.stubEnv('SMTP_FROM', 'rewind@example.com');
  vi.stubEnv('PUBLIC_URL', 'https://rewind.example.com');
  const { openMailStore, saveMailSettings, sendTestWrappedMail } = await import('../server/wrapped-mail.ts');
  const db = openMailStore(':memory:');
  saveMailSettings(db, 'one', 'alice', settings);
  await sendTestWrappedMail(settings.email, 'alice', 2026, { plays: 4, hours: 2, topSong: 'Song', topArtist: 'Artist' }, 'one');
  expect(sendMail).toHaveBeenCalledOnce();
  expect(sendMail.mock.calls[0]?.[0].subject).toContain('[Test]');
  expect(db.prepare('SELECT last_sent_year FROM wrapped_mail_settings WHERE user_id = ?').get('one')).toEqual({ last_sent_year: null });
  db.close();
  create.mockRestore();
  vi.unstubAllEnvs();
});

it('attaches only the matching user and year, and retries a size rejection with the link', async () => {
  const { vi } = await import('vitest');
  const { mkdtempSync, writeFileSync, rmSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const temp = mkdtempSync(join(tmpdir(), 'rewind-mail-video-'));
  const nodemailer = (await import('nodemailer')).default;
  const sendMail = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Message too large'), { responseCode: 552 })).mockResolvedValueOnce({});
  const create = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as never);
  vi.stubEnv('REWIND_DATA_PATH', join(temp, 'rewind.sqlite'));
  vi.stubEnv('MAIL_ATTACHMENT_MAX_BYTES', '100');
  vi.stubEnv('SMTP_HOST', 'smtp.example.com');
  vi.stubEnv('SMTP_FROM', 'rewind@example.com');
  vi.stubEnv('PUBLIC_URL', 'https://rewind.example.com');
  try {
    const { saveAnnualVideo, annualVideoAttachment } = await import('../server/video-attachment.ts');
    const { sendTestWrappedMail } = await import('../server/wrapped-mail.ts');
    const source = join(temp, 'video.mp4');
    writeFileSync(source, 'test video');
    expect(await saveAnnualVideo('one', 2026, source)).toBe(true);
    expect(statSync((await annualVideoAttachment('one', 2026))!.path).mode & 0o777).toBe(0o600);
    expect(await annualVideoAttachment('two', 2026)).toBeNull();
    expect(await annualVideoAttachment('one', 2025)).toBeNull();
    await sendTestWrappedMail(settings.email, 'alice', 2026, { plays: 4, hours: 2, topSong: 'Song', topArtist: 'Artist' }, 'one');
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail.mock.calls[0]?.[0].attachments).toHaveLength(1);
    expect(sendMail.mock.calls[1]?.[0].attachments).toBeUndefined();
    expect(sendMail.mock.calls[1]?.[0].html).toContain('Hier geht es zu deinem Wrapped');
    writeFileSync(source, Buffer.alloc(101));
    expect(await saveAnnualVideo('one', 2026, source)).toBe(false);
    expect(await annualVideoAttachment('one', 2026)).toBeNull();
  } finally {
    create.mockRestore();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});
