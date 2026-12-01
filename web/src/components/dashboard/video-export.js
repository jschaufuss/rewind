import { inject } from '@srljs/core';
import { NAVIDROME } from '../../services/navidrome.js';
import { REWIND_RANGE } from '../../shell/rewind-range.js';
import { REWIND_SORT } from '../../shell/rewind-sort.js';
import { STAT_NAVIGATOR } from './stat-navigator.js';
import { rangeSlug } from '../../models/range.js';

/** Prepare each slide without playing the story, then encode the images and songs. */
export async function downloadWrappedVideo() {
  const nav = inject(STAT_NAVIGATOR);
  const range = inject(REWIND_RANGE);
  const sort = inject(REWIND_SORT).current.value;
  const currentRange = range.current.value;
  const params = range.toParams();
  const songs = await inject(NAVIDROME).getSoundtrack(currentRange, sort);
  const { default: html2canvas } = await import('../../../vendor/html2canvas-pro.esm.js');
  /** @type {{image: string, songId: string | null, offset: number}[]} */
  const slides = [];
  /** @type {import('../../models/types.js').SoundtrackSong | null} */
  let previous = null;
  for (const stat of nav.list.value) {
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
      await doc.fonts.ready;
      await Promise.all([...doc.images].map((image) => image.decode().catch(() => undefined)));
      const card = doc.querySelector('app-cards-portrait, app-cards-square, app-cards-landscape');
      if (!card || !('style' in card)) throw new Error('Folie konnte nicht geladen werden.');
      const canvas = await html2canvas(/** @type {HTMLElement} */ (card), { scale: 1, useCORS: true, backgroundColor: '#11101e', ignoreElements: (element) => element.classList.contains('export-ignore'), onclone: (clone) => {
        clone.querySelectorAll('.export-show').forEach((element) => { if ('style' in element) /** @type {HTMLElement} */ (element).style.opacity = '1'; });
      } });
      /** @type {import('../../models/types.js').SoundtrackSong | null} */
      const song = songs[stat.type] ?? previous ?? songs.summary ?? null;
      if (song) previous = song;
      slides.push({ image: canvas.toDataURL('image/png'), songId: song?.id ?? null, offset: song && song.duration >= 90 ? Math.floor(Math.min(song.duration / 4, 60)) : 0 });
    } finally { frame.remove(); }
  }
  const response = await fetch('/api/export-video', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...params, sort, slides }) });
  if (!response.ok) throw new Error('Das Video konnte nicht erstellt werden.');
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `navidrome-rewind-${rangeSlug(currentRange)}.mp4`;
    link.click();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60_000); }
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
