import { afterAll, beforeAll, expect, it } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { videoDownloadRouter } from '../server/video-download.ts';
import { saveAnnualVideo } from '../server/video-attachment.ts';

let server: Server;
let root: string;
let base: string;
let previousPath: string | undefined;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'rewind-private-video-'));
  previousPath = process.env['REWIND_DATA_PATH'];
  process.env['REWIND_DATA_PATH'] = join(root, 'rewind.sqlite');
  const file = join(root, 'video.mp4');
  writeFileSync(file, 'alice private video');
  await saveAnnualVideo('alice-id', 2026, file);
  const app = express();
  app.use('/api/wrapped-video', videoDownloadRouter((req, res) => {
    const uid = req.get('X-Test-User');
    if (!uid) { res.status(401).end(); return null; }
    return { uid };
  }));
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  base = `http://127.0.0.1:${address.port}/api/wrapped-video`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (previousPath === undefined) delete process.env['REWIND_DATA_PATH']; else process.env['REWIND_DATA_PATH'] = previousPath;
  rmSync(root, { recursive: true, force: true });
});

it('requires authentication and never gives another user the saved video', async () => {
  expect((await fetch(`${base}/2026`)).status).toBe(401);
  expect((await fetch(`${base}/2026`, { headers: { 'X-Test-User': 'bob-id' } })).status).toBe(404);
  expect((await fetch(`${base}/2025`, { headers: { 'X-Test-User': 'alice-id' } })).status).toBe(404);
  expect((await fetch(`${base}/oops`, { headers: { 'X-Test-User': 'alice-id' } })).status).toBe(400);
  const response = await fetch(`${base}/2026`, { headers: { 'X-Test-User': 'alice-id' } });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-disposition')).toContain('rewind-2026.mp4');
  expect(await response.text()).toBe('alice private video');
});
