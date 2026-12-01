import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { saveAnnualVideo } from './video-attachment.ts';

let busy = false;
const MAX_SLIDES = 14;
const MAX_IMAGE_BYTES = 2_000_000;
const SLIDE_SECONDS = 10;
const CROSSFADE_SECONDS = 1.2;
type Slide = { image: string; songId: string | null; offset: number };

const EXPECTED_PIPE_CLOSE = new Set(['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECANCELED']);

/** A closed input pipe is safe only when FFmpeg succeeded and produced usable audio. */
export function audioDecodeSucceeded(exit: number | null, errorCode: string | undefined, bytes: number, duration: number, sourceEnded: boolean): boolean {
  if (exit !== 0 || bytes < 8_820) return false; // At least 50 ms of 44.1 kHz stereo s16 audio.
  if (!errorCode) return true;
  if (!EXPECTED_PIPE_CLOSE.has(errorCode)) return false;
  // A complete short song may legitimately end early. If the source did not
  // end, FFmpeg must have written (within one frame of) the requested duration.
  return sourceEnded || bytes >= Math.max(0, duration - 0.25) * 44_100 * 2 * 2;
}

/** Decode a bounded stream rather than treating an arbitrary byte prefix as an MP3. */
async function prepareAudio(response: globalThis.Response, output: string, duration: number): Promise<void> {
  if (!response.body) throw new Error('Empty soundtrack');
  const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', 'pipe:0', '-t', String(duration), '-vn', '-af', 'aresample=44100,aformat=sample_fmts=s16:channel_layouts=stereo', '-c:a', 'pcm_s16le', output], { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString()).slice(-4000); });
  let bytes = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) callback(new Error('Soundtrack exceeds the processing limit'));
    else callback(null, chunk);
  } });
  const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  let sourceEnded = false;
  source.once('end', () => { sourceEnded = true; });
  const pumping = pipeline(source, limit, child.stdin).catch((error: NodeJS.ErrnoException) => {
    // ffmpeg closes stdin once the required audio has been decoded.
    if (!error.code || !EXPECTED_PIPE_CLOSE.has(error.code)) child.kill();
    return error;
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => clearTimeout(timeout));
  const inputError = await pumping;
  const outputBytes = await stat(output).then((info) => info.size, () => 0);
  if (!audioDecodeSucceeded(exit, inputError?.code, outputBytes, duration, sourceEnded)) {
    throw new Error(`Soundtrack decoding failed: ${stderr || inputError?.message || 'unknown error'}`);
  }
}

/** Render the images supplied by the signed-in browser; audio is fetched through its session. */
export async function exportVideo(req: Request, res: Response, allowedSongIds: Set<string>, userId?: string): Promise<void> {
  const slides: unknown = req.body?.slides;
  if (!Array.isArray(slides) || slides.length < 1 || slides.length > MAX_SLIDES) {
    res.status(400).json({ error: 'Invalid slides' }); return;
  }
  const parsed: Array<{ image: Buffer; songId: string | null; offset: number }> = [];
  for (const raw of slides as Slide[]) {
    if (!raw || typeof raw.image !== 'string' || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(raw.image) || raw.image.length > 2_700_000 ||
      (raw.songId !== null && (typeof raw.songId !== 'string' || !allowedSongIds.has(raw.songId))) ||
      !Number.isInteger(raw.offset) || raw.offset < 0 || raw.offset > 60) {
      res.status(400).json({ error: 'Invalid slide data' }); return;
    }
    const image = Buffer.from(raw.image.slice(raw.image.indexOf(',') + 1), 'base64');
    const isPng = raw.image.startsWith('data:image/png;') && image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const isJpeg = raw.image.startsWith('data:image/jpeg;') && image.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    if (image.length > MAX_IMAGE_BYTES || !(isPng || isJpeg)) {
      res.status(400).json({ error: 'Invalid image' }); return;
    }
    parsed.push({ image, songId: raw.songId, offset: raw.offset });
  }
  if (busy) { res.status(429).json({ error: 'Another video is being prepared. Please try again.' }); return; }
  busy = true;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), 'rewind-video-'));
    // Consecutive slides with the same song form one continuous audio run.
    const runs: Array<{ songId: string | null; offset: number; first: number; end: number }> = [];
    for (let i = 0; i < parsed.length; i++) {
      const slide = parsed[i]!;
      const last = runs[runs.length - 1];
      if (last && last.songId === slide.songId) last.end = i + 1;
      else runs.push({ songId: slide.songId, offset: slide.offset, first: i, end: i + 1 });
    }
    const bounds = (run: typeof runs[number]) => {
      const start = Math.max(0, run.first * SLIDE_SECONDS - CROSSFADE_SECONDS / 2);
      const end = Math.min(parsed.length * SLIDE_SECONDS, run.end * SLIDE_SECONDS + CROSSFADE_SECONDS / 2);
      return { start, duration: end - start };
    };
    const audioCache = new Map<string, string>();
    const needed = new Map<string, { songId: string; offset: number; duration: number }>();
    for (const run of runs) {
      if (!run.songId) continue;
      const key = `${run.songId}:${run.offset}`;
      const duration = Math.max(needed.get(key)?.duration ?? 0, bounds(run).duration);
      needed.set(key, { songId: run.songId, offset: run.offset, duration });
    }
    const uniqueSongs = [...needed.entries()];
    for (let start = 0; start < uniqueSongs.length; start += 3) {
      const outcomes = await Promise.allSettled(uniqueSongs.slice(start, start + 3).map(async ([key, slide], index) => {
        const url = new URL(`/api/stream/${encodeURIComponent(slide.songId!)}`, `http://127.0.0.1:${process.env['PORT'] || 4000}`);
        url.searchParams.set('format', 'mp3');
        url.searchParams.set('offset', String(slide.offset));
        const response = await fetch(url, { headers: { cookie: req.headers.cookie ?? '' }, signal: AbortSignal.timeout(60_000) });
        const contentType = response.headers.get('content-type') ?? '';
        if (!response.ok || !response.body || !(contentType.startsWith('audio/') || contentType.startsWith('application/octet-stream'))) throw new Error('Could not load a soundtrack');
        const audioPath = join(dir!, `audio-${start + index}.wav`);
        await prepareAudio(response, audioPath, slide.duration);
        return [key, audioPath] as const;
      }));
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
        audioCache.set(outcome.value[0], outcome.value[1]);
      }
    }
    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    const filters: string[] = [];
    const videos: string[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const slide = parsed[i]!;
      const imagePath = join(dir, `${i}.${slide.image[0] === 0xff ? 'jpg' : 'png'}`);
      await writeFile(imagePath, slide.image, { mode: 0o600 });
      args.push('-loop', '1', '-framerate', '10', '-t', String(SLIDE_SECONDS), '-i', imagePath);
      filters.push(`[${i}:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=10,format=yuv420p,setpts=PTS-STARTPTS[v${i}]`);
      videos.push(`[v${i}]`);
    }
    const audios: string[] = [];
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!;
      const { start, duration } = bounds(run);
      if (run.songId) {
        const audioPath = audioCache.get(`${run.songId}:${run.offset}`);
        if (!audioPath) throw new Error('Soundtrack not loaded');
        args.push('-i', audioPath);
      } else {
        args.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=44100:cl=stereo');
      }
      const fadeIn = i > 0 ? `,afade=t=in:st=0:d=${CROSSFADE_SECONDS}` : '';
      const fadeOut = i < runs.length - 1 ? `,afade=t=out:st=${duration - CROSSFADE_SECONDS}:d=${CROSSFADE_SECONDS}` : '';
      const delay = Math.round(start * 1000);
      filters.push(`[${parsed.length + i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,aloop=loop=-1:size=${Math.ceil(duration * 44100)},apad,atrim=duration=${duration},asetpts=PTS-STARTPTS${fadeIn}${fadeOut},adelay=${delay}|${delay}[a${i}]`);
      audios.push(`[a${i}]`);
    }
    filters.push(`${videos.join('')}concat=n=${parsed.length}:v=1:a=0[v]`);
    filters.push(`${audios.join('')}amix=inputs=${runs.length}:duration=longest:normalize=0,atrim=duration=${parsed.length * SLIDE_SECONDS}[a]`);
    const output = join(dir, 'wrapped.mp4');
    args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output);
    await new Promise<void>((resolve, reject) => {
      const process = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      process.stderr.on('data', (data: Buffer) => { error = (error + data.toString()).slice(-4000); });
      const timer = setTimeout(() => process.kill('SIGKILL'), 300_000);
      process.on('error', (cause) => { clearTimeout(timer); reject(cause); });
      process.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`Video encoder failed: ${error}`)); });
    });
    // Only a completed annual export is eligible for the user's later mail.
    const year = req.body?.year;
    let mailAttachment = 'not-annual';
    if (userId && typeof year === 'string' && /^\d{4}$/.test(year) && !req.body?.from && !req.body?.to) {
      try { mailAttachment = await saveAnnualVideo(userId, Number(year), output) ? 'saved' : 'too-large'; }
      catch (error) { mailAttachment = 'unavailable'; console.error('[video-export] Could not store video for mail:', error instanceof Error ? error.message : String(error)); }
    }
    res.setHeader('X-Rewind-Mail-Attachment', mailAttachment);
    await new Promise<void>((resolve, reject) => {
      res.download(output, 'rewind-wrapped.mp4', (error) => error ? reject(error) : resolve());
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('[video-export]', detail);
    const message = /soundtrack/i.test(detail)
      ? 'Ein Musikausschnitt konnte nicht verarbeitet werden. Bitte prüfe die Rewind-Serverlogs.'
      : 'Das Video konnte nicht erstellt werden. Bitte prüfe die Rewind-Serverlogs.';
    if (!res.headersSent) res.status(500).json({ error: message });
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
    busy = false;
  }
}
