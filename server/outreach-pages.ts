/**
 * Reads one public page the way a visitor without an account would: an ordinary GET to a
 * public address, each redirect looked at again. Used to check that an address or a rule is
 * really on the page the agent named. Never opens a social platform.
 */
import { Agent } from 'undici';
import { validateBrowserNavigationUrl } from './browser-navigation-url.js';
import { publicLookup } from './deploy/deploy-health.js';
import { addressKey } from './outreach-rules.js';
import { socialPlatformOf } from './outreach-platforms.js';

const TIMEOUT_MS = 15_000;
const MAX_BODY = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
let publicOnly: Agent | null = null;

/** The HTML of the page. Throws with a sentence when it cannot be read. */
export async function readPublicPage(start: string): Promise<string> {
  publicOnly ??= new Agent({ connect: { lookup: publicLookup } });
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const allowed = validateBrowserNavigationUrl(url, {});
    if (!allowed.ok) throw new Error('the page is not at a public address');
    if (socialPlatformOf(allowed.href)) throw new Error('the page is on a social platform');
    const init: RequestInit & { dispatcher: Agent } = {
      redirect: 'manual',
      headers: { 'user-agent': 'Agent-Hub-Outreach-Check', accept: 'text/html,text/plain;q=0.9' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      dispatcher: publicOnly,
    };
    const res = await fetch(allowed.href, init);
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (next) {
      await res.body?.cancel().catch(() => {});
      url = new URL(next, allowed.href).href;
      continue;
    }
    if (!res.ok) throw new Error(`the page answered ${res.status}`);
    return startOf(res);
  }
  throw new Error('the page redirects too often');
}

async function startOf(res: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader && size < MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  await reader?.cancel().catch(() => {});
  return Buffer.concat(parts).subarray(0, MAX_BODY).toString('utf8');
}

const NAMED: Record<string, string> = {
  ...{ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', commat: '@', period: '.' },
  ...{ rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' },
};
const decoded = (html: string): string =>
  html.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (all, dec, hex, name) => {
    const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : null;
    if (code !== null) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    return NAMED[String(name).toLowerCase()] ?? all;
  });

/** Whether a page shows this address, as text or as a mail link. */
export function pageHasAddress(html: string, address: string): boolean {
  const text = decoded(html.replace(/<!--[\s\S]*?-->/g, ' ')).replace(/%40/gi, '@');
  const found = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g) ?? [];
  const key = addressKey(address);
  return found.some((a) => addressKey(a) === key);
}

const words = (text: string): string =>
  (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');

/** Whether the page has every quote, apart from markup, punctuation and case. */
export function pageHasQuotes(html: string, quotes: readonly string[]): boolean {
  const text = words(
    decoded(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')),
  );
  return quotes.every((quote) => text.includes(words(quote)));
}
