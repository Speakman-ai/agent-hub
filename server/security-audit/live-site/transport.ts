/**
 * How the live site check asks a site. Passive: ordinary GET requests and one TLS
 * handshake, as a browser makes them, to public addresses only. Every address is looked
 * at again when its name is resolved, as for the deploy health check, and redirects are
 * left to the caller.
 */
import tls from 'node:tls';
import { Agent } from 'undici';
import { validateBrowserNavigationUrl } from '../../browser-navigation-url.js';
import { publicLookup } from '../../deploy/deploy-health.js';

export interface SiteAnswer {
  status: number;
  /** Lower-case names. `set-cookie` is in `cookies` instead. */
  headers: Record<string, string>;
  /** Raw `Set-Cookie` values. Only names and attributes are ever kept. */
  cookies: string[];
  /** The start of the body. */
  body: string;
}

export interface SiteCertificate {
  /** Epoch ms. */
  validTo: number;
  /** Why a browser would refuse it, or null. */
  problem: string | null;
}

export interface LiveSiteTransport {
  get: (url: string) => Promise<SiteAnswer>;
  certificate: (hostname: string) => Promise<SiteCertificate>;
}

export const LIVE_SITE_TIMEOUT_MS = 10_000;
export const LIVE_SITE_MAX_BODY = 128 * 1024;
export const LIVE_SITE_USER_AGENT = 'Agent-Hub-Security-Check';

let publicOnly: Agent | null = null;

async function startOfBody(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  while (size < LIVE_SITE_MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(parts).subarray(0, LIVE_SITE_MAX_BODY).toString('utf8');
}

async function get(url: string): Promise<SiteAnswer> {
  const allowed = validateBrowserNavigationUrl(url);
  if (!allowed.ok) throw new Error('not a public http(s) address');
  publicOnly ??= new Agent({ connect: { lookup: publicLookup } });
  const init: RequestInit & { dispatcher: Agent } = {
    redirect: 'manual',
    headers: {
      'user-agent': LIVE_SITE_USER_AGENT,
      accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(LIVE_SITE_TIMEOUT_MS),
    dispatcher: publicOnly,
  };
  const res = await fetch(allowed.href, init);
  const headers = Object.fromEntries([...res.headers].filter(([name]) => name !== 'set-cookie'));
  return {
    ...{ status: res.status, headers, cookies: res.headers.getSetCookie() },
    body: await startOfBody(res),
  };
}

function certificate(hostname: string): Promise<SiteCertificate> {
  if (!validateBrowserNavigationUrl(`https://${hostname}/`).ok) {
    return Promise.reject(new Error('not a public address'));
  }
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      ...{ host: hostname, servername: hostname, port: 443, lookup: publicLookup },
      // Read also when it is wrong, to say what is wrong. Nothing is sent over it.
      rejectUnauthorized: false,
    });
    socket.setTimeout(LIVE_SITE_TIMEOUT_MS, () => socket.destroy(new Error('no answer in time')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const { valid_to: validTo } = socket.getPeerCertificate();
      const problem = socket.authorized ? null : String(socket.authorizationError);
      socket.end();
      const at = Date.parse(validTo);
      if (Number.isNaN(at)) reject(new Error('the site showed no certificate'));
      else resolve({ validTo: at, problem });
    });
  });
}

const real: LiveSiteTransport = { get, certificate };
let current = real;

export const liveSiteTransport = (): LiveSiteTransport => current;

/** Stand-in answers for the preview's test data. Returns a function that puts the real one back. */
export function setLiveSiteTransport(transport: LiveSiteTransport): () => void {
  current = transport;
  return () => {
    if (current === transport) current = real;
  };
}
