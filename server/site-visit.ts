/**
 * Asking the live site of an app for pages as a visitor who is not signed in, and what one
 * answer can show. The checks of the outreach baseline (`outreach-site-check.ts`) and of
 * billing (`billing/billing-site-check.ts`) are built from it.
 */
import { setTimeout as pause } from 'node:timers/promises';
import { LIVE_SITE_PAUSE_MS } from './security-audit/live-site/check.js';
import {
  LIVE_SITE_MAX_BODY,
  type LiveSiteTransport,
  type SiteAnswer,
} from './security-audit/live-site/transport.js';
import type { SiteVerdict } from './site-check-results.js';

const MAX_REDIRECTS = 2;

/** Thrown by a transport when visitors got another version meanwhile. Nothing seen counts. */
export class SiteVersionChanged extends Error {}

export const OK: SiteVerdict = { is: 'ok' };
export const undecided = (reason: string): SiteVerdict => ({ is: 'undecided', reason });
export const noAnswer = (reason: string): SiteVerdict => ({ is: 'undecided', reason, retry: true });
export const missing = (text: string): SiteVerdict => ({ is: 'fault', state: 'missing', text });
export const failing = (text: string): SiteVerdict => ({ is: 'fault', state: 'failing', text });

// Reading a page

export const withoutCode = (html: string): string =>
  html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|svg|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');

export const plainText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const titleOf = (html: string): string =>
  plainText(/<title\b[^>]*>([\s\S]*?)(?:<\/title|$)/i.exec(withoutCode(html))?.[1] ?? '');

export function attribute(tag: string, key: string): string | null {
  const found = new RegExp(`\\s${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return found ? (found[1] ?? found[2] ?? found[3] ?? '') : null;
}

export const isHtml = (answer: SiteAnswer): boolean =>
  /\bx?html\b/i.test(answer.headers['content-type'] ?? '');

export const SIGN_IN_PATH = /(?:^|\/)(?:(?:sign|log)[-_]?in|auth)(?:[/.]|$)/i;
export const SIGN_IN_TITLE = /^(?:sign|log)[ -]?in\b|[-|:·–—]\s*(?:sign|log)[ -]?in$/i;

export const isCut = (answer: SiteAnswer): boolean =>
  Buffer.byteLength(answer.body) >= LIVE_SITE_MAX_BODY - 4;

export const tooLong = (what: string): string =>
  `${what} is too long to read to its end: only its first ${LIVE_SITE_MAX_BODY / 1024} KiB were read.`;

/** Null when the part that was read does not say. */
export function asksToSignIn(path: string, answer: SiteAnswer): boolean | null {
  if (answer.status === 401 || answer.status === 403) return true;
  const title = titleOf(answer.body);
  if (SIGN_IN_PATH.test(path) || SIGN_IN_TITLE.test(title)) return true;
  // A page that is only a form. One that explains the app may have the form as well.
  const body = withoutCode(answer.body).replace(/<head\b[\s\S]*?<\/head\s*>/i, '');
  const saysMore = plainText(body.replace(/<[^>]*$/, '')).length >= 200;
  if (isCut(answer)) return title && saysMore ? false : null;
  return !saysMore && /type\s*=\s*["']?password/i.test(body);
}

// Asking

export type Visit =
  /** The answer after redirects within the site, and the address that gave it. */
  | { url: URL; answer: SiteAnswer; none?: undefined }
  /** Why there is none that says anything. */
  | { none: SiteVerdict };

export const isOk = ({ status }: SiteAnswer): boolean => status >= 200 && status < 300;
export const isRedirect = ({ status }: SiteAnswer): boolean => status >= 300 && status < 400;
/** The server had no time or had a fault of its own, which passes. */
export const isBusy = ({ status }: SiteAnswer): boolean =>
  status >= 500 || status === 408 || status === 425 || status === 429;

/**
 * Asks for one path after another, `maxRequests` in all with redirects within the site. It
 * asks no other host, and throws only what the transport says of the version:
 * `SiteVersionChanged`.
 */
export function siteVisitor({
  origin,
  transport,
  maxRequests,
  pauseMs,
}: {
  origin: string;
  transport: Pick<LiveSiteTransport, 'get'>;
  maxRequests: number;
  pauseMs?: number;
}): (path: string) => Promise<Visit> {
  let asked = 0;
  return async (path) => {
    let url = new URL(path, origin);
    for (let hops = 0; ; hops++) {
      if (asked >= maxRequests) {
        return { none: undecided('the limit of requests was reached.') };
      }
      if (asked > 0) await pause(pauseMs ?? LIVE_SITE_PAUSE_MS);
      asked += 1;
      let answer: SiteAnswer;
      try {
        answer = await transport.get(url.href);
      } catch (err) {
        if (err instanceof SiteVersionChanged) throw err;
        return { none: noAnswer(`${url.pathname} did not answer.`) };
      }
      if (isBusy(answer)) {
        return { none: noAnswer(`${url.pathname} answered ${answer.status}.`) };
      }
      if (!isRedirect(answer)) return { url, answer };
      const to = answer.headers.location;
      const next = to && URL.canParse(to, url) ? new URL(to, url) : null;
      if (!next) {
        return { none: undecided(`${url.pathname} answered ${answer.status} and names no page.`) };
      }
      if (next.origin !== origin) return { url, answer };
      if (hops === MAX_REDIRECTS) {
        // Wherever it ends, a visitor is asked to sign in.
        if (SIGN_IN_PATH.test(next.pathname)) return { url: next, answer };
        return { none: undecided(`${path} redirects more than ${MAX_REDIRECTS} times.`) };
      }
      url = next;
    }
  };
}
