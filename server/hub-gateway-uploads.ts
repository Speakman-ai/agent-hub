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
 * Mounted after the local static and object-store handlers, so a file held
 * here always wins. Local mode only. The Hub key stays in this process: a Hub
 * that answers with a redirect to signed storage has the browser follow it
 * without any Hub credential.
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

/** A redirect the browser may follow without a credential: another origin, over https. */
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
      let upstream: globalThis.Response;
      let done: () => void;
      try {
        ({ res: upstream, done } = await hubGatewayFetch(
          target,
          path,
          { method: req.method },
          { timeoutMs },
        ));
      } catch {
        // Offline or signed out: its status is recorded; try the next Hub.
        continue;
      }
      const redirect =
        upstream.status >= 300 && upstream.status < 400
          ? externalLocation(upstream.headers.get('location'), target.link.hubUrl)
          : null;
      if (!upstream.ok && !redirect) {
        done();
        void upstream.body?.cancel().catch(() => {});
        continue;
      }
      if (ownerByFile.size >= MAX_REMEMBERED) ownerByFile.clear();
      ownerByFile.set(filename, normHub(target.link.hubUrl));
      // This server's own rules for uploads, whatever the Hub sent.
      setUploadHeaders(res, filename);
      if (redirect) {
        done();
        void upstream.body?.cancel().catch(() => {});
        res.redirect(307, redirect);
        return;
      }
      res.status(upstream.status);
      for (const name of PASS_HEADERS) {
        const v = upstream.headers.get(name);
        if (v) res.setHeader(name, v);
      }
      if (!upstream.body || req.method === 'HEAD') {
        done();
        res.end();
        return;
      }
      const source = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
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
