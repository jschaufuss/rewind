import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';

let busy = false;
const MAX_SLIDES = 14;
const MAX_IMAGE_BYTES = 2_000_000;
type Slide = { image: string; songId: string | null; offset: number };

/** Render the images supplied by the signed-in browser; audio is fetched through its session. */
export async function exportVideo(req: Request, res: Response, allowedSongIds: Set<string>): Promise<void> {
  const slides: unknown = req.body?.slides;
  if (!Array.isArray(slides) || slides.length < 1 || slides.length > MAX_SLIDES) {
    res.status(400).json({ error: 'Invalid slides' }); return;
  }
  const parsed: Array<{ image: Buffer; songId: string | null; offset: number }> = [];
  for (const raw of slides as Slide[]) {
    if (!raw || typeof raw.image !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(raw.image) || raw.image.length > 2_700_000 ||
      (raw.songId !== null && (typeof raw.songId !== 'string' || !allowedSongIds.has(raw.songId))) ||
      !Number.isInteger(raw.offset) || raw.offset < 0 || raw.offset > 60) {
      res.status(400).json({ error: 'Invalid slide data' }); return;
    }
    const image = Buffer.from(raw.image.slice('data:image/png;base64,'.length), 'base64');
    if (image.length > MAX_IMAGE_BYTES || !image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
      res.status(400).json({ error: 'Invalid image' }); return;
    }
    parsed.push({ image, songId: raw.songId, offset: raw.offset });
  }
  if (busy) { res.status(429).json({ error: 'Another video is being prepared. Please try again.' }); return; }
  busy = true;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), 'rewind-video-'));
    const audioCache = new Map<string, Buffer>();
    const uniqueSongs = [...new Map(parsed.filter((slide) => slide.songId !== null).map((slide) => [`${slide.songId}:${slide.offset}`, slide])).entries()];
    for (let start = 0; start < uniqueSongs.length; start += 3) {
      const outcomes = await Promise.allSettled(uniqueSongs.slice(start, start + 3).map(async ([key, slide]) => {
        const url = new URL(`/api/stream/${encodeURIComponent(slide.songId!)}`, `http://127.0.0.1:${process.env['PORT'] || 4000}`);
        url.searchParams.set('format', 'mp3');
        url.searchParams.set('offset', String(slide.offset));
        const response = await fetch(url, { headers: { cookie: req.headers.cookie ?? '', range: 'bytes=0-196607' }, signal: AbortSignal.timeout(30_000) });
        const contentType = response.headers.get('content-type') ?? '';
        if (!response.ok || !response.body || !(contentType.startsWith('audio/') || contentType.startsWith('application/octet-stream'))) throw new Error('Could not load a soundtrack');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (size < 196_608) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value); size += value.length;
          }
        } finally { await reader.cancel().catch(() => undefined); }
        return [key, Buffer.concat(chunks).subarray(0, 196_608)] as const;
      }));
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
        audioCache.set(outcome.value[0], outcome.value[1]);
      }
    }
    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    const filters: string[] = [];
    const pairs: string[] = [];
    let input = 0;
    for (let i = 0; i < parsed.length; i++) {
      const slide = parsed[i]!;
      const imagePath = join(dir, `${i}.png`);
      await writeFile(imagePath, slide.image, { mode: 0o600 });
      args.push('-loop', '1', '-framerate', '10', '-t', '5', '-i', imagePath);
      const videoIndex = input++;
      if (slide.songId) {
        const audioPath = join(dir, `${i}.mp3`);
        const audio = audioCache.get(`${slide.songId}:${slide.offset}`);
        if (!audio) throw new Error('Soundtrack not loaded');
        await writeFile(audioPath, audio, { mode: 0o600 });
        args.push('-i', audioPath);
      } else {
        args.push('-f', 'lavfi', '-t', '5', '-i', 'anullsrc=r=44100:cl=stereo');
      }
      const audioIndex = input++;
      filters.push(`[${videoIndex}:v]scale=540:960:force_original_aspect_ratio=decrease,pad=540:960:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=10,format=yuv420p,setpts=PTS-STARTPTS[v${i}]`);
      filters.push(`[${audioIndex}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=5,asetpts=PTS-STARTPTS[a${i}]`);
      pairs.push(`[v${i}][a${i}]`);
    }
    filters.push(`${pairs.join('')}concat=n=${parsed.length}:v=1:a=1[v][a]`);
    const output = join(dir, 'wrapped.mp4');
    args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', output);
    await new Promise<void>((resolve, reject) => {
      const process = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      process.stderr.on('data', (data: Buffer) => { error = (error + data.toString()).slice(-4000); });
      const timer = setTimeout(() => process.kill('SIGKILL'), 300_000);
      process.on('error', (cause) => { clearTimeout(timer); reject(cause); });
      process.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`Video encoder failed: ${error}`)); });
    });
    await new Promise<void>((resolve, reject) => {
      res.download(output, 'rewind-wrapped.mp4', (error) => error ? reject(error) : resolve());
    });
  } catch (error) {
    console.error('[video-export]', error instanceof Error ? error.message : String(error));
    if (!res.headersSent) res.status(500).json({ error: 'Video could not be created.' });
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
    busy = false;
  }
}
