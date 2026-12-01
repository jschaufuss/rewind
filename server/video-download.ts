import express from 'express';
import { annualVideoAttachment } from './video-attachment.ts';

type RequireAuth = (req: express.Request, res: express.Response) => { uid: string } | null;

/** A saved export is addressed only by the authenticated user and the year. */
export function videoDownloadRouter(requireAuth: RequireAuth): express.Router {
  const router = express.Router();
  router.get('/:year', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const auth = requireAuth(req, res);
    if (!auth) return;
    const year = req.params['year'];
    if (!/^\d{4}$/.test(year)) { res.status(400).json({ error: 'Invalid year' }); return; }
    const video = await annualVideoAttachment(auth.uid, Number(year));
    if (!video) { res.status(404).json({ error: 'No saved video' }); return; }
    res.download(video.path, video.filename, (error) => {
      if (!error) return;
      if (!res.headersSent) res.status(500).json({ error: 'Video download failed' });
      else res.destroy(error);
    });
  });
  return router;
}
