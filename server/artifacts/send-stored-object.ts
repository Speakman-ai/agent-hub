/**
 * Send a stored object over HTTP, whole or one byte range of it (RFC 9110,
 * section 14), streamed from the store. A video player needs ranges to seek.
 */
import type { Request, Response } from 'express';
import { pipeline } from 'stream/promises';
import type { ArtifactStore, ByteRange } from './artifact-store.js';

/**
 * The one range a `Range` header asks for. `null`: send the whole object, also
 * for several ranges and for anything that is not a byte range, which a server
 * may ignore. `'unsatisfiable'`: answer 416.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length > 0 ? { start: size - length, end: size - 1 } : 'unsatisfiable';
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  return start < size ? { start, end } : 'unsatisfiable';
}

/**
 * Sets the length and range headers; the caller sets the others. Rejects when
 * the object cannot be opened, with nothing sent yet. `etag` must change
 * whenever the bytes do.
 */
export async function sendStoredObject(
  req: Request,
  res: Response,
  object: { store: ArtifactStore; key: string; size: number; etag: string },
): Promise<void> {
  const { store, key, size } = object;
  const etag = `"${object.etag}"`;
  res.setHeader('Accept-Ranges', 'bytes');
  const ifRange = req.headers['if-range'];
  const wanted = ifRange === undefined || ifRange === etag ? req.headers.range : undefined;
  const range = parseByteRange(wanted, size);
  if (range === 'unsatisfiable') {
    res.status(416).setHeader('Content-Range', `bytes */${size}`);
    // An error has none of the object's own headers.
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Disposition');
    res.end();
    return;
  }
  const body = req.method === 'HEAD' ? null : await store.openRead(key, range ?? undefined);
  res.setHeader('ETag', etag);
  res.setHeader('Content-Length', String(range ? range.end - range.start + 1 : size));
  if (range) {
    res.status(206).setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  }
  if (!body) {
    res.end();
    return;
  }
  // A player closes the connection whenever it seeks.
  await pipeline(body, res).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.warn(`[artifacts] sending ${key} stopped: ${err.message}`);
    }
  });
}
