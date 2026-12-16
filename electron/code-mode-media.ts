/**
 * Images the page opens in a session's editor: chat attachments, inline chat
 * images and image artifacts. They live on the Hub, not in the worktree, so
 * the page sends the bytes and main writes them to a private directory under
 * userData for the editor's image viewer. The directory is per session,
 * removed when its window closes and cleared at startup.
 */
import { createHash, randomBytes } from 'crypto';
import { promises as fsp } from 'fs';
import path from 'path';

export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_NAME_LENGTH = 120;

/** Types the editor's image preview shows, and the extension each is saved with. */
// A Map, so names like `constructor` or `__proto__` never match an inherited property.
const IMAGE_EXTENSIONS = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
  ['image/x-icon', 'ico'],
  ['image/vnd.microsoft.icon', 'ico'],
  ['image/avif', 'avif'],
  ['image/svg+xml', 'svg'],
]);

const KNOWN_EXTENSIONS = new Set([...IMAGE_EXTENSIONS.values(), 'jpeg']);

export interface MediaOpenRequest {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/** A file name safe on every platform, ending in the extension of its type. */
export function mediaFileName(name: string, contentType: string): string {
  const ext = IMAGE_EXTENSIONS.get(contentType) ?? 'img';
  const base = path.basename(name.replace(/\\/g, '/'));
  let safe = base
    .replace(/[^\w.\- ()]+/g, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  const dot = safe.lastIndexOf('.');
  const current = dot > 0 ? safe.slice(dot + 1).toLowerCase() : '';
  if (!KNOWN_EXTENSIONS.has(current)) safe = `${safe || 'image'}.${ext}`;
  if (safe.length > MAX_NAME_LENGTH) {
    const suffix = safe.slice(safe.lastIndexOf('.'));
    safe = safe.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
  }
  return safe;
}

/** Validates the page's image payload: an image type, at most MAX_MEDIA_BYTES. */
export function parseMediaOpenRequest(
  raw: unknown,
): { ok: true; value: MediaOpenRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Missing image.' };
  const r = raw as Record<string, unknown>;
  const contentType =
    typeof r.contentType === 'string' ? r.contentType.split(';')[0]!.trim().toLowerCase() : '';
  if (!IMAGE_EXTENSIONS.has(contentType)) {
    return { ok: false, error: 'Only images open in the editor from here.' };
  }
  const bytes = toBytes(r.bytes);
  if (!bytes || bytes.byteLength === 0) return { ok: false, error: 'The image is empty.' };
  if (bytes.byteLength > MAX_MEDIA_BYTES) {
    return { ok: false, error: 'The image is too large to open in the editor.' };
  }
  const name = typeof r.name === 'string' ? r.name.slice(0, 1024) : '';
  return { ok: true, value: { name: mediaFileName(name, contentType), contentType, bytes } };
}

function sessionDirName(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

/** The file operations the store uses; tests pass slow ones to interleave. */
export interface MediaFs {
  mkdir(dir: string): Promise<unknown>;
  writeFile(file: string, bytes: Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(dir: string): Promise<void>;
}

const nodeFs: MediaFs = {
  mkdir: (dir) => fsp.mkdir(dir, { recursive: true, mode: 0o700 }),
  writeFile: (file, bytes) => fsp.writeFile(file, bytes, { mode: 0o600 }),
  rename: (from, to) => fsp.rename(from, to),
  rm: (dir) => fsp.rm(dir, { recursive: true, force: true }),
};

export function createCodeModeMedia(dir: string, fs: MediaFs = nodeFs) {
  let clearing: Promise<void> = Promise.resolve();
  // Per session, writes and removal run one after another: a removal waits for
  // the writes queued before it, and a write queued after it lands after it.
  const queues = new Map<string, Promise<unknown>>();

  function queued<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
    const settled = run.catch(() => {});
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  }

  /**
   * Write an image for a session and resolve with its path. The same bytes
   * land on the same path, so opening a photo twice reuses its editor tab.
   */
  function write(sessionId: string, request: MediaOpenRequest): Promise<string> {
    const key = sessionDirName(sessionId);
    return queued(key, async () => {
      await clearing;
      const hash = createHash('sha256').update(request.bytes).digest('hex').slice(0, 16);
      const folder = path.join(dir, key, hash);
      await fs.mkdir(folder);
      const file = path.join(folder, request.name);
      // A unique temp name per write: two opens of the same photo race to the same `file`.
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, request.bytes);
      await fs.rename(tmp, file);
      return file;
    });
  }

  /** Remove a session's images once the writes queued before this call are done. */
  function remove(sessionId: string): Promise<void> {
    const key = sessionDirName(sessionId);
    return queued(key, () => fs.rm(path.join(dir, key)));
  }

  /** Drop images left by an earlier run. */
  function clear(): Promise<void> {
    clearing = clearing.then(() => fs.rm(dir));
    return clearing;
  }

  return { write, remove, clear };
}

export type CodeModeMedia = ReturnType<typeof createCodeModeMedia>;
