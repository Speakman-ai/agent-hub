/**
 * Desktop Hub gateway, uploaded files: `/uploads/<file>` that this server does
 * not hold is fetched from the Hubs of gateway projects.
 *
 * A Hub-served session's attachments live in its Hub's upload store, whether
 * the desktop sent them (the gateway forwards `/api/upload` for such a
 * session) or someone attached them in the Hub's web app. Messages refer to
 * them as `/uploads/<file>`, the same name the Hub's turn stages them by, so
 * the reference is never rewritten; retrieval falls back to the Hubs instead.
 * Upload names are random, so asking each Hub cannot return another file.
 *
 * A Hub's answer alone does not mean it has the file. One with object storage
 * signs a redirect for any name without looking, and one without answers an
 * unknown path with its web page. So a redirect is followed here and its bytes
 * streamed, and either false answer moves on to the next Hub.
 *
 * Mounted after the local static and object-store handlers, so a file held
 * here always wins. Local mode only. The Hub key stays in this process and is
 * never sent to the storage a Hub redirects to.
 */
import { Readable } from 'node:stream';
import type { NextFunction, Request, Response } from 'express';
import { isLocalBundledServer } from './local-mode.js';
import { setUploadHeaders } from './active-content-headers.js';
import { gatewayTargets, hubGatewayFetch, normHub, type GatewayTarget } from './hub-gateway.js';
import type { Project } from './types.js';

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PASS_HEADERS = ['content-type', 'content-length', 'etag', 'last-modified', 'cache-control'];
const MAX_REMEMBERED = 2000;
// Covers the whole download: the deadline holds until the body is read.
const DEFAULT_TIMEOUT_MS = 120_000;

/** One gateway project per Hub: any of them reaches the Hub's uploads with the same sign-in. */
function onePerHub(getProjects: () => Project[]): GatewayTarget[] {
  const byHub = new Map<string, GatewayTarget>();
  for (const t of gatewayTargets(getProjects)) {
    const key = normHub(t.link.hubUrl);
    if (!byHub.has(key)) byHub.set(key, t);
  }
  return [...byHub.values()];
}

/** A redirect to signed storage: another origin, over https. */
function externalLocation(location: string | null, hubUrl: string): string | null {
  if (!location) return null;
  try {
    const target = new URL(location, hubUrl);
    if (target.protocol !== 'https:' || target.origin === new URL(hubUrl).origin) return null;
    return target.toString();
  } catch {
    return null;
  }
}

/** The Hub's web page, served for a path it does not know. An uploaded HTML file is an attachment. */
function isWebPage(res: globalThis.Response): boolean {
  return (
    /^text\/html\b/i.test(res.headers.get('content-type') ?? '') &&
    !/^attachment\b/i.test(res.headers.get('content-disposition') ?? '')
  );
}

function discard(res: globalThis.Response): void {
  void res.body?.cancel().catch(() => {});
}

/**
 * The file's response from one Hub, or null when that Hub does not have it.
 * Always a GET: a URL signed for GET is refused for HEAD.
 */
async function fetchFromHub(
  target: GatewayTarget,
  path: string,
  timeoutMs: number,
): Promise<{ file: globalThis.Response; done: () => void } | null> {
  const { res, done } = await hubGatewayFetch(target, path, {}, { timeoutMs });
  if (res.ok && !isWebPage(res)) return { file: res, done };
  done();
  discard(res);
  if (res.status < 300 || res.status >= 400) return null;
  const location = externalLocation(res.headers.get('location'), target.link.hubUrl);
  if (!location) return null;
  const file = await fetch(location, {
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (file.ok) return { file, done: () => {} };
  discard(file);
  return null;
}

export function createHubUploadFallback(
  deps: { getProjects: () => Project[] },
  opts: { timeoutMs?: number } = {},
) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Which Hub served a file last, so the next view asks it first.
  const ownerByFile = new Map<string, string>();

  return async function hubUploadFallback(req: Request, res: Response, next: NextFunction) {
    if (!isLocalBundledServer() || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
    const filename = req.path.startsWith('/') ? req.path.slice(1) : req.path;
    if (!filename || !SAFE_FILENAME_RE.test(filename)) return next();
    const hubs = onePerHub(deps.getProjects);
    if (!hubs.length) return next();
    const known = ownerByFile.get(filename);
    if (known)
      hubs.sort(
        (a, b) =>
          Number(normHub(b.link.hubUrl) === known) - Number(normHub(a.link.hubUrl) === known),
      );

    const path = `/uploads/${encodeURIComponent(filename)}`;
    for (const target of hubs) {
      let found: Awaited<ReturnType<typeof fetchFromHub>>;
      try {
        found = await fetchFromHub(target, path, timeoutMs);
      } catch {
        // Hub offline or signed out (its status is recorded), or its storage
        // unreachable: try the next Hub.
        continue;
      }
      if (!found) continue;
      const { file, done } = found;
      if (ownerByFile.size >= MAX_REMEMBERED) ownerByFile.clear();
      ownerByFile.set(filename, normHub(target.link.hubUrl));
      // This server's own rules for uploads, whatever the Hub sent.
      setUploadHeaders(res, filename);
      res.status(file.status);
      for (const name of PASS_HEADERS) {
        const v = file.headers.get(name);
        if (v) res.setHeader(name, v);
      }
      if (!file.body || req.method === 'HEAD') {
        done();
        discard(file);
        res.end();
        return;
      }
      const source = Readable.fromWeb(file.body as import('node:stream/web').ReadableStream);
      source.on('end', done);
      source.on('error', () => {
        done();
        res.destroy();
      });
      res.on('close', () => {
        if (!res.writableFinished) source.destroy();
      });
      source.pipe(res);
      return;
    }
    next();
  };
}
