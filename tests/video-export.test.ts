import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { audioDecodeSucceeded, exportVideo } from '../server/video-export.ts';

describe('audio stream closure', () => {
  const tenSeconds = 10 * 44_100 * 2 * 2 + 78;
  it('accepts a cancelled encoder pipe only after successful complete output', () => {
    expect(audioDecodeSucceeded(0, 'ECANCELED', tenSeconds, 10, false)).toBe(true);
    expect(audioDecodeSucceeded(0, 'ECANCELED', tenSeconds / 2, 10, false)).toBe(false);
    expect(audioDecodeSucceeded(1, 'ECANCELED', tenSeconds, 10, false)).toBe(false);
    expect(audioDecodeSucceeded(0, 'ECONNRESET', tenSeconds, 10, false)).toBe(false);
  });
  it('allows a short song only if its stream actually ended', () => {
    expect(audioDecodeSucceeded(0, 'EPIPE', 44_100 * 2 * 2, 10, true)).toBe(true);
    expect(audioDecodeSucceeded(0, 'EPIPE', 44_100 * 2 * 2, 10, false)).toBe(false);
    expect(audioDecodeSucceeded(0, 'ECANCELED', 78, 10, true)).toBe(false);
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const describeWithFfmpeg = hasFfmpeg ? describe : describe.skip;

describeWithFfmpeg('video export with ffmpeg', () => {
  let server: Server;
  let base: string;
  let temp: string;
  let oldPort: string | undefined;
  let oldDataPath: string | undefined;
  let png: string;
  let jpeg: string;
  let streamRequests = 0;
  const rangeHeaders: Array<string | undefined> = [];
  let largeMetadata: Buffer;
  beforeAll(async () => {
    temp = mkdtempSync(join(tmpdir(), 'rewind-video-test-'));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.1', '-frames:v', '1', join(temp, 'slide.png')]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.1', '-frames:v', '1', join(temp, 'slide.jpg')]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-af', 'volume=0.15+0.8*t/30:eval=frame', '-c:a', 'libmp3lame', join(temp, 'tone.mp3')]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=30', '-c:a', 'libmp3lame', join(temp, 'tone2.mp3')]);
    const tagSize = 300_000;
    const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, (tagSize >> 21) & 127, (tagSize >> 14) & 127, (tagSize >> 7) & 127, tagSize & 127]);
    largeMetadata = Buffer.concat([header, Buffer.alloc(tagSize), readFileSync(join(temp, 'tone.mp3'))]);
    png = `data:image/png;base64,${readFileSync(join(temp, 'slide.png')).toString('base64')}`;
    jpeg = `data:image/jpeg;base64,${readFileSync(join(temp, 'slide.jpg')).toString('base64')}`;
    const app = express();
    app.use(express.json({ limit: '32mb' }));
    app.get('/api/stream/:id', (req, res) => {
      streamRequests++;
      rangeHeaders.push(req.headers.range);
      if (req.params['id'] === 'broken') {
        res.type('audio/mpeg');
        res.write(readFileSync(join(temp, 'tone.mp3')).subarray(0, 20_000));
        setTimeout(() => res.destroy(), 50);
        return;
      }
      res.type('audio/mpeg').send(req.params['id'] === 'metadata' ? largeMetadata : readFileSync(join(temp, req.params['id'] === 'song2' ? 'tone2.mp3' : 'tone.mp3')));
    });
    app.post('/export', (req, res) => { void exportVideo(req, res, new Set(['song', 'metadata', 'song2', 'song3', 'broken']), 'test-user'); });
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    oldPort = process.env['PORT'];
    oldDataPath = process.env['REWIND_DATA_PATH'];
    process.env['REWIND_DATA_PATH'] = join(temp, 'mail-data', 'rewind.sqlite');
    process.env['PORT'] = String(address.port);
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (oldPort === undefined) delete process.env['PORT']; else process.env['PORT'] = oldPort;
    if (oldDataPath === undefined) delete process.env['REWIND_DATA_PATH']; else process.env['REWIND_DATA_PATH'] = oldDataPath;
    rmSync(temp, { recursive: true, force: true });
  });
  it('creates an MP4 with sound and ten seconds per slide', async () => {
    const response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year: '2026', slides: [{ image: png, songId: 'song', offset: 0 }, { image: jpeg, songId: 'song', offset: 0 }] }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Rewind-Mail-Attachment')).toBe('saved');
    const file = join(temp, 'result.mp4');
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    const probe = spawnSync('ffmpeg', ['-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(probe.stderr).toMatch(/Duration: 00:00:20\.0/);
    expect(probe.stderr).toMatch(/720x1280/);
    expect(probe.stderr).toContain('Audio: aac');
    expect(rangeHeaders).toEqual([undefined]);
    expect(streamRequests).toBe(1);
    // The test tone grows louder over time. A restart at ten seconds would
    // return to its initial volume instead of continuing to grow.
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 2_000_000 });
    const rms = (second: number) => {
      let sum = 0;
      for (let i = second * 8000; i < (second + 1) * 8000; i++) sum += pcm.readFloatLE(i * 4) ** 2;
      return Math.sqrt(sum / 8000);
    };
    expect(rms(11)).toBeGreaterThan(rms(1) * 1.5);
    const { annualVideoAttachment } = await import('../server/video-attachment.ts');
    expect(await annualVideoAttachment('test-user', 2026)).not.toBeNull();
    expect(await annualVideoAttachment('different-user', 2026)).toBeNull();
  }, 30_000);
  it('rejects songs outside the user soundtrack', async () => {
    const response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: [{ image: png, songId: 'other', offset: 0 }] }) });
    expect(response.status).toBe(400);
  });
  it('decodes an audio stream with metadata larger than the former byte limit', async () => {
    let response: Response;
    do {
      response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: [{ image: png, songId: 'metadata', offset: 0 }] }) });
      if (response.status === 429) await new Promise((resolve) => setTimeout(resolve, 50));
    } while (response.status === 429);
    expect(response.status).toBe(200);
    const file = join(temp, 'metadata-result.mp4');
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    const probe = spawnSync('ffmpeg', ['-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(probe.stderr).toContain('Audio: aac');
  }, 30_000);
  it('creates a complete fourteen-slide video', async () => {
    let response: Response;
    do {
      response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: Array.from({ length: 14 }, (_, i) => ({ image: png, songId: ['song', 'metadata', 'song2', 'song3'][i % 4], offset: 0 })) }) });
      if (response.status === 429) await new Promise((resolve) => setTimeout(resolve, 50));
    } while (response.status === 429);
    expect(response.status).toBe(200);
    const file = join(temp, 'full-result.mp4');
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    const probe = spawnSync('ffmpeg', ['-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(probe.stderr).toMatch(/Duration: 00:02:20\.0/);
    const volume = spawnSync('ffmpeg', ['-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
    const peak = /max_volume: ([-\d.]+) dB/.exec(volume.stderr);
    expect(peak).not.toBeNull();
    expect(Number(peak?.[1])).toBeGreaterThan(-40);
  }, 60_000);
  it('crossfades different songs across the slide boundary', async () => {
    let response: Response;
    do {
      response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: [{ image: png, songId: 'song', offset: 0 }, { image: png, songId: 'song2', offset: 0 }] }) });
      if (response.status === 429) await new Promise((resolve) => setTimeout(resolve, 50));
    } while (response.status === 429);
    expect(response.status).toBe(200);
    const file = join(temp, 'crossfade.mp4');
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 2_000_000 });
    const magnitude = (frequency: number, start: number) => {
      let sin = 0, cos = 0;
      const count = 3200;
      for (let i = 0; i < count; i++) {
        const sample = pcm.readFloatLE((start + i) * 4);
        const phase = 2 * Math.PI * frequency * i / 8000;
        sin += sample * Math.sin(phase);
        cos += sample * Math.cos(phase);
      }
      return 2 * Math.hypot(sin, cos) / count;
    };
    // In the 400 ms centered on the transition, both frequencies must be audible.
    expect(magnitude(440, 9.8 * 8000)).toBeGreaterThan(0.005);
    expect(magnitude(880, 9.8 * 8000)).toBeGreaterThan(0.005);
  }, 30_000);
  it('rejects a genuinely interrupted soundtrack', async () => {
    let response: Response;
    do {
      response = await fetch(`${base}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides: [{ image: png, songId: 'broken', offset: 0 }] }) });
      if (response.status === 429) await new Promise((resolve) => setTimeout(resolve, 50));
    } while (response.status === 429);
    expect(response.status).toBe(500);
  }, 30_000);
});
