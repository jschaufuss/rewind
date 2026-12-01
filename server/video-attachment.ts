import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, rename, rm, stat, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const DEFAULT_LIMIT = 10 * 1024 * 1024;

export function attachmentLimit(): number {
  const value = Number(process.env['MAIL_ATTACHMENT_MAX_BYTES']);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_LIMIT;
}

function videoPath(userId: string, year: number): string {
  const database = process.env['REWIND_DATA_PATH'] ?? join(process.cwd(), 'data', 'rewind.sqlite');
  const id = createHash('sha256').update(userId).digest('hex');
  return join(dirname(database), 'videos', `${id}-${year}.mp4`);
}

/** Store only this user's annual export, atomically, on the configured persistent volume. */
export async function saveAnnualVideo(userId: string, year: number, source: string): Promise<boolean> {
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return false;
  const target = videoPath(userId, year);
  const size = (await stat(source)).size;
  if (size > attachmentLimit()) {
    await rm(target, { force: true });
    return false;
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await chmod(dirname(target), 0o700);
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, 'wx', 0o600);
    await file.close();
    await copyFile(source, temp);
    await chmod(temp, 0o600);
    await rename(temp, target);
  } finally { await rm(temp, { force: true }); }
  return true;
}

export async function annualVideoAttachment(userId: string, year: number): Promise<{ filename: string; path: string } | null> {
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
  const path = videoPath(userId, year);
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0 && info.size <= attachmentLimit() ? { filename: `rewind-${year}.mp4`, path } : null;
  } catch { return null; }
}
