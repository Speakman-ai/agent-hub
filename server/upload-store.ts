/**
 * Durable storage adapter for files exposed through `/uploads/<filename>`.
 *
 * AWS deployments already configure `artifactsBucket` for session artifacts
 * and replays. Uploads use that same private bucket under an `uploads/` prefix;
 * local installs keep writing to the configured uploads directory. The public
 * ref stays `/uploads/<filename>` in both cases, so callers and persisted
 * markdown do not need to know which backend owns the bytes.
 */
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import path from 'path';
import type { RequestHandler } from 'express';
import type { AppConfig } from './types.js';
import { getArtifactStore, type ArtifactStore } from './artifacts/artifact-store.js';
import { isInlineSafeUpload, setUploadHeaders } from './active-content-headers.js';

export type UploadStorageKind = 'local' | 's3';

export interface UploadStore {
  readonly kind: UploadStorageKind;
  put(filename: string, body: Buffer, contentType: string): Promise<void>;
  /**
   * Read an upload's bytes back, or `null` when the file does not exist in this
   * backend. Backend/transport errors (S3 network/permission failures) throw so
   * callers can surface them rather than silently dropping the attachment.
   */
  getBytes(filename: string): Promise<Buffer | null>;
  delete(filename: string): Promise<void>;
  presignGet(filename: string): Promise<string | null>;
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertSafeFilename(filename: string): void {
  if (!SAFE_FILENAME_RE.test(filename) || filename.includes('..')) {
    throw new Error(`invalid upload filename: ${filename}`);
  }
}

export function buildUploadKey(filename: string): string {
  assertSafeFilename(filename);
  return `uploads/${filename}`;
}

export class LocalUploadStore implements UploadStore {
  readonly kind = 'local' as const;

  constructor(private readonly root: string) {}

  private resolve(filename: string): string {
    assertSafeFilename(filename);
    return path.join(this.root, filename);
  }

  async put(filename: string, body: Buffer, _contentType: string): Promise<void> {
    const full = this.resolve(filename);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body);
  }

  async getBytes(filename: string): Promise<Buffer | null> {
    try {
      return await readFile(this.resolve(filename));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(filename: string): Promise<void> {
    await rm(this.resolve(filename), { force: true });
  }

  async presignGet(_filename: string): Promise<string | null> {
    return null;
  }
}

/** S3-backed uploads with best-effort cleanup of a same-named legacy local file. */
export class ObjectUploadStore implements UploadStore {
  readonly kind = 's3' as const;

  constructor(
    private readonly objectStore: ArtifactStore,
    private readonly legacyLocalStore: LocalUploadStore,
  ) {}

  async put(filename: string, body: Buffer, contentType: string): Promise<void> {
    await this.objectStore.put(buildUploadKey(filename), body, contentType);
  }

  async getBytes(filename: string): Promise<Buffer | null> {
    // A deployment may have enabled S3 after this ref was written locally, so
    // prefer a same-named legacy local file before hitting the object store.
    const legacy = await this.legacyLocalStore.getBytes(filename);
    if (legacy) return legacy;
    return this.objectStore.getBuffer(buildUploadKey(filename));
  }

  async delete(filename: string): Promise<void> {
    let objectError: unknown;
    try {
      await this.objectStore.delete(buildUploadKey(filename));
    } catch (err) {
      objectError = err;
    }
    // A deployment may have enabled S3 after this ref was written locally.
    // Clean both locations so replacement/deletion does not leave the legacy
    // file publicly reachable.
    await this.legacyLocalStore.delete(filename);
    if (objectError) throw objectError;
  }

  async presignGet(filename: string): Promise<string | null> {
    const key = buildUploadKey(filename);
    if (isInlineSafeUpload(filename)) return this.objectStore.presignGet(key);
    // S3 cannot add a CSP, so anything that is not a raster image or PDF is
    // forced to a generic download the browser will not render.
    return this.objectStore.presignGet(key, {
      responseContentType: 'application/octet-stream',
      responseContentDisposition: 'attachment',
    });
  }
}

export function createUploadStore(config: AppConfig, uploadsDir: string): UploadStore {
  const local = new LocalUploadStore(uploadsDir);
  if (!config.artifactsBucket) return local;
  return new ObjectUploadStore(getArtifactStore(config), local);
}

function isMissingObjectError(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
}

/**
 * Fall through from the local `express.static` mount to object storage.
 * Raster images and PDFs get a short-lived signed redirect, keeping the bucket
 * private and avoiding buffering large uploads in the Hub. Everything else
 * (HTML, SVG, text, archives, ...) is proxied so the response carries the same
 * attachment, nosniff and CSP sandbox headers as the disk path; S3 cannot set
 * a CSP or nosniff on a presigned response.
 */
export function createObjectUploadFallback(store: UploadStore): RequestHandler {
  return async (req, res, next) => {
    const filename = req.path.startsWith('/') ? req.path.slice(1) : req.path;
    if (!filename || filename.includes('/') || !SAFE_FILENAME_RE.test(filename)) {
      next();
      return;
    }
    try {
      if (store.kind === 's3' && !isInlineSafeUpload(filename)) {
        let body: Buffer | null;
        try {
          body = await store.getBytes(filename);
        } catch (err) {
          if (!isMissingObjectError(err)) throw err;
          body = null;
        }
        if (!body) {
          next();
          return;
        }
        setUploadHeaders(res, filename);
        // Same media type express.static gives the disk copy, so an SVG still
        // works in <img>; attachment, nosniff and the sandbox keep it inert
        // when opened directly.
        if (path.extname(filename)) res.type(path.extname(filename));
        else res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(body.length));
        res.status(200).end(body);
        return;
      }
      const signedUrl = await store.presignGet(filename);
      if (!signedUrl) {
        next();
        return;
      }
      setUploadHeaders(res, filename);
      res.redirect(307, signedUrl);
    } catch (err) {
      console.error('[uploads] object-store read failed:', (err as Error).message);
      res.status(502).json({ error: 'Upload storage unavailable' });
    }
  };
}
