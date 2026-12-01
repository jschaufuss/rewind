import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { exportVideo } from '../server/video-export.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const describeWithFfmpeg = hasFfmpeg ? describe : describe.skip;

describeWithFfmpeg('video export with ffmpeg', () => {
  let server: Server;
  let base: string;
  let temp: string;
  let oldPort: string | undefined;
  let png: string;
  let streamRequests = 0;
  beforeAll(async () => {
    temp = mkdtempSync(join(tmpdir(), 'rewind-video-test-'));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.1', '-frames:v', '1', join(temp, 'slide.png')]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:a', 'libmp3lame', join(temp, 'tone.mp3')]);
    png = `data:image/png;base64,${readFileSync(join(temp, 'slide.png')).toString('base64')}`;
    const app = express();
    app.use(express.json({ limit: '32mb' }));
    app.get('/api/stream/:id', (_req, res) => { streamRequests++; res.type('audio/mpeg').send(readFileSync(join(temp, 'tone.mp3'))); });
    app.post('/export', (req, res) => { void exportVideo(req, res, new Set(['song'])); });
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    oldPort = process.env['PORT'];
    process.env['PORT'] = String(address.port);
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (oldPort === undefined) delete process.env['PORT']; else process.env['PORT'] = oldPort;
    rmSync(temp, { recursive: true, force: true });
  });
  it('creates an MP4 with sound and five seconds per slide', async () => {
    const response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: [{ image: png, songId: 'song', offset: 0 }, { image: png, songId: 'song', offset: 0 }] }) });
    expect(response.status).toBe(200);
    const file = join(temp, 'result.mp4');
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    const probe = spawnSync('ffmpeg', ['-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(probe.stderr).toMatch(/Duration: 00:00:10\.0/);
    expect(probe.stderr).toContain('Audio: aac');
    expect(streamRequests).toBe(1);
  }, 30_000);
  it('rejects songs outside the user soundtrack', async () => {
    const response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: [{ image: png, songId: 'other', offset: 0 }] }) });
    expect(response.status).toBe(400);
  });
});
