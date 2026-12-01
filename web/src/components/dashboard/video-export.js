import { inject } from '@srljs/core';
import { NAVIDROME } from '../../services/navidrome.js';
import { REWIND_RANGE } from '../../shell/rewind-range.js';
import { REWIND_SORT } from '../../shell/rewind-sort.js';
import { STAT_NAVIGATOR } from './stat-navigator.js';
import { rangeSlug } from '../../models/range.js';

/** @param {(message: string) => void} progress @param {boolean} [preferSaved] */
export async function downloadWrappedVideo(progress, preferSaved = false) {
  const nav = inject(STAT_NAVIGATOR);
  const range = inject(REWIND_RANGE);
  const sort = inject(REWIND_SORT).current.value;
  const currentRange = range.current.value;
  const params = range.toParams();
  if (preferSaved && currentRange.kind === 'year') {
    progress('Gespeichertes Video wird geladen …');
    const saved = await fetch(`/api/wrapped-video/${encodeURIComponent(currentRange.year)}`, { cache: 'no-store' });
    if (saved.ok) {
      downloadBlob(await saved.blob(), `navidrome-rewind-${rangeSlug(currentRange)}.mp4`);
      return 'Der Download deines gespeicherten Jahresvideos wurde gestartet.';
    }
    if (saved.status !== 404) throw new Error('Das gespeicherte Video konnte nicht geladen werden. Bitte melde dich erneut an.');
  }
  progress('Musik wird vorbereitet …');
  const songs = await inject(NAVIDROME).getSoundtrack(currentRange, sort);
  const { default: html2canvas } = await import('../../../vendor/html2canvas-pro.esm.js');
  const stats = [...nav.list.value];
  /** @type {Array<import('../../models/types.js').SoundtrackSong | null>} */
  const soundtrack = [];
  /** @type {import('../../models/types.js').SoundtrackSong | null} */
  let previous = null;
  for (const stat of stats) {
    /** @type {import('../../models/types.js').SoundtrackSong | null} */
    const song = songs[stat.type] ?? previous ?? songs.summary ?? null;
    if (song) previous = song;
    soundtrack.push(song);
  }
  /** @type {{image: string, songId: string | null, offset: number}[]} */
  const slides = [];
  let completed = 0;
  progress(`Folien werden vorbereitet: 0/${stats.length}`);
  // Limit parallel browsers to keep memory and server load bounded.
  for (let start = 0; start < stats.length; start += 3) {
    const batch = stats.slice(start, start + 3);
    const outcomes = await Promise.allSettled(batch.map(async (stat, index) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) if (value !== null) query.set(key, value);
      query.set('stat', stat.type);
      query.set('export', '1');
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.style.cssText = 'position:fixed;left:-2000px;top:0;width:540px;height:960px;border:0;pointer-events:none';
      frame.src = `/?${query.toString()}`;
      document.body.append(frame);
      try {
        const doc = await waitForSlide(frame);
        const card = doc.querySelector('app-cards-portrait, app-cards-square, app-cards-landscape');
        if (!card || !('style' in card)) throw new Error('Folie konnte nicht geladen werden.');
        await withTimeout(doc.fonts.ready, 8000, 'Schriftarten konnten nicht geladen werden.');
        // The export iframe is outside the viewport. Lazy images there may never
        // start loading, so explicitly request the covers needed by this card.
        const images = [...card.querySelectorAll('img')];
        for (const image of images) image.loading = 'eager';
        await withTimeout(Promise.all(images.map((image) => image.decode().catch(() => undefined))), 8000, 'Cover timeout').catch(() => undefined);
        for (const image of images) {
          if (!image.complete || image.naturalWidth === 0) image.setAttribute('data-export-skip', '');
        }
        const canvas = await withTimeout(html2canvas(/** @type {HTMLElement} */ (card), { scale: 4 / 3, useCORS: true, imageTimeout: 8000, backgroundColor: '#11101e', ignoreElements: (element) => element.classList.contains('export-ignore') || element.hasAttribute('data-export-skip') || (element.tagName === 'IMG' && !card.contains(element)), onclone: (clone) => {
          clone.querySelectorAll('.export-show').forEach((element) => { if ('style' in element) /** @type {HTMLElement} */ (element).style.opacity = '1'; });
        } }), 30_000, 'Das Rendern einer Folie hat zu lange gedauert.');
        const song = soundtrack[start + index] ?? null;
        completed += 1;
        progress(`Folien werden vorbereitet: ${completed}/${stats.length}`);
        return { image: canvas.toDataURL('image/jpeg', 0.92), songId: song?.id ?? null, offset: song && song.duration >= 90 ? Math.floor(Math.min(song.duration / 4, 60)) : 0 };
      } finally { frame.remove(); }
    }));
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
      slides.push(outcome.value);
    }
  }
  progress('Musik wird geladen und Video erstellt …');
  const response = await fetch('/api/export-video', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...params, sort, slides }) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error === 'string' ? body.error : 'Das Video konnte nicht erstellt werden.');
  }
  const mailAttachment = response.headers.get('X-Rewind-Mail-Attachment');
  downloadBlob(await response.blob(), `navidrome-rewind-${rangeSlug(currentRange)}.mp4`);
  if (mailAttachment === 'saved') return 'Das Jahresvideo wurde für die nächste Wrapped-Mail gespeichert.';
  if (mailAttachment === 'too-large') return 'Das Video ist für den Mailanhang zu groß; die Mail enthält den Link.';
  if (mailAttachment === 'unavailable') return 'Video heruntergeladen; für die Mail konnte es nicht gespeichert werden.';
  return 'Video heruntergeladen. Für einen Mailanhang wähle ein einzelnes Jahr.';
}

/** @param {Blob} blob @param {string} filename */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}

/** @template T @param {Promise<T>} promise @param {number} ms @param {string} message @returns {Promise<T>} */
async function withTimeout(promise, ms, message) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]); }
  finally { clearTimeout(timer); }
}

/** @param {HTMLIFrameElement} frame @returns {Promise<Document>} */
async function waitForSlide(frame) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const doc = frame.contentDocument;
    if (doc?.querySelector('#rewind-export-ready')) return doc;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Das Laden einer Folie hat zu lange gedauert.');
}
