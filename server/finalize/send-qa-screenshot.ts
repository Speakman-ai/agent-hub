import type { Response } from 'express';
import {
  ArtifactStoreUnavailableError,
  getArtifactStoreForLocation,
} from '../artifacts/artifact-store.js';
import type { ArtifactRow, RouteDeps } from '../types.js';

/** Answer with a screenshot the QA agent attached; null: there is none to read. */
export async function sendQaScreenshot(
  res: Response,
  row: ArtifactRow | null,
  config: RouteDeps['config'],
): Promise<unknown> {
  // The QA agent uploaded it, so its type is checked before it is served.
  if (!row || !/^image\/(png|jpeg|webp|gif)$/.test(row.content_type)) {
    return res.status(404).json({ error: 'Screenshot not found' });
  }
  try {
    const body = await getArtifactStoreForLocation(row, config).getBuffer(row.storage_key);
    res.setHeader('Content-Type', row.content_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(body);
  } catch (err) {
    if (err instanceof ArtifactStoreUnavailableError) {
      return res.status(503).json({ error: err.message });
    }
    console.error(`[finalize-qa] reading screenshot ${row.id} failed:`, err);
    return res.status(500).json({ error: 'Failed to read screenshot' });
  }
}
