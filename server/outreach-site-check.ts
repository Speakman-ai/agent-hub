/**
 * One look at the live site for the outreach baseline (`outreach-baseline.ts`): at most
 * {@link OUTREACH_MAX_REQUESTS} ordinary GET requests, one after another, as a visitor who
 * is not signed in.
 *
 * It asks through the transport of the security check, which reaches public addresses only
 * and sends the same user agent, `Agent-Hub-Security-Check`, so that the Hub's own requests
 * can be told from visits. It asks no other host than the site, also where the site's files
 * name one. What it reports names addresses and never quotes a page.
 */
import { setTimeout as pause } from 'node:timers/promises';
import { INVITE_FEATURE, MADE_WITH_FEATURE, MADE_WITH_SOURCE } from './outreach-baseline.js';
import type { OutreachItemId, SiteCheckResult, SiteFault } from './outreach-site-store.js';
import { LIVE_SITE_PAUSE_MS, routeOnSite } from './security-audit/live-site/check.js';
import {
  LIVE_SITE_MAX_BODY,
  type LiveSiteTransport,
  type SiteAnswer,
} from './security-audit/live-site/transport.js';

export const OUTREACH_MAX_REQUESTS = 15;
const MAX_REDIRECTS = 2;
const MAX_SITEMAP_PARTS = 3;
const CRAWLERS = ['googlebot', 'bingbot'];

export interface OutreachSiteTarget {
  /** `https://<host>` where visitors end up. */
  origin: string;
  /** Items the plan left out. */
  leftOut: ReadonlySet<OutreachItemId>;
  /** The app's feature map, or null when it could not be read. */
  features: ReadonlyArray<{ id: string; route: string | null }> | null;
}

// Reading a page

const withoutCode = (html: string): string =>
  html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|svg|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');

const plainText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const titleOf = (html: string): string =>
  plainText(/<title\b[^>]*>([\s\S]*?)(?:<\/title|$)/i.exec(withoutCode(html))?.[1] ?? '');

function attribute(tag: string, key: string): string | null {
  const found = new RegExp(`\\s${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return found ? (found[1] ?? found[2] ?? found[3] ?? '') : null;
}

/** The `content` of each `<meta name="...">` with this name. */
function metaContents(html: string, name: string): string[] {
  const tags = withoutCode(html).match(/<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi) ?? [];
  return tags
    .filter((tag) => attribute(tag, 'name')?.trim().toLowerCase() === name)
    .map((tag) => plainText(attribute(tag, 'content') ?? ''));
}

const isHtml = (answer: SiteAnswer): boolean =>
  /\bhtml\b/i.test(answer.headers['content-type'] ?? '');
/** An app that answers every path with its start page. */
const looksLikeHtml = (answer: SiteAnswer): boolean =>
  /^\s*<(?:!doctype|html)\b/i.test(answer.body);

const SIGN_IN_PATH = /(?:^|\/)(?:(?:sign|log)[-_]?in|auth)(?:[/.]|$)/i;
const SIGN_IN_TITLE = /^(?:sign|log)[ -]?in\b|[-|:·–—]\s*(?:sign|log)[ -]?in$/i;

function asksToSignIn(path: string, answer: SiteAnswer): boolean {
  if (answer.status === 401 || answer.status === 403) return true;
  if (SIGN_IN_PATH.test(path) || SIGN_IN_TITLE.test(titleOf(answer.body))) return true;
  // A page that is only a form. One that explains the app may have the form as well.
  const body = withoutCode(answer.body).replace(/<head\b[\s\S]*?<\/head\s*>/i, '');
  return /type\s*=\s*["']?password/i.test(body) && plainText(body).length < 200;
}

const refusesIndex = (rules: string): boolean => /\b(?:noindex|none)\b/i.test(rules);

/** Whether the page links to one of these addresses with the campaign of "made with" links. */
function hasMadeWithLink(html: string, page: URL, targets: readonly string[]): boolean {
  const [key = '', value = ''] = MADE_WITH_SOURCE.split('=');
  const tags = withoutCode(html).match(/<a\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi) ?? [];
  return tags.some((tag) => {
    const href = attribute(tag, 'href')
      ?.trim()
      .replace(/&(?:amp|#38);/gi, '&');
    if (!href || !URL.canParse(href, page)) return false;
    const to = new URL(href, page);
    return targets.includes(`${to.origin}${to.pathname}`) && to.searchParams.get(key) === value;
  });
}

// robots.txt, as RFC 9309 and Google read it

interface RobotsRule {
  allow: boolean;
  path: string;
}

function rulesFor(robots: string, crawler: string): RobotsRule[] {
  const groups = new Map<string, RobotsRule[]>();
  let agents: string[] = [];
  let inRules = false;
  for (const raw of robots.split(/\r\n?|\n/)) {
    const [, key = '', value = ''] =
      /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(raw.replace(/#.*$/, '')) ?? [];
    const field = key.toLowerCase();
    if (field === 'user-agent') {
      if (inRules) agents = [];
      inRules = false;
      const agent = value.toLowerCase();
      agents.push(agent);
      if (!groups.has(agent)) groups.set(agent, []);
    } else if (field === 'allow' || field === 'disallow') {
      inRules = true;
      // An empty one says nothing.
      if (value) {
        for (const agent of agents)
          groups.get(agent)!.push({ allow: field === 'allow', path: value });
      }
    }
  }
  return groups.get(crawler) ?? groups.get('*') ?? [];
}

/** `*` is any text and a `$` at the end is the end. No regular expression: the site wrote it. */
function matches(pattern: string, path: string): boolean {
  const toEnd = pattern.endsWith('$');
  const parts = (toEnd ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  const last = parts.length - 1;
  for (let i = 1; i <= last; i++) {
    if (toEnd && i === last)
      return path.length - parts[i]!.length >= at && path.endsWith(parts[i]!);
    const found = path.indexOf(parts[i]!, at);
    if (found === -1) return false;
    at = found + parts[i]!.length;
  }
  return !toEnd || at === path.length;
}

/** The longest rule decides, and between two of one length the one that allows. */
export function robotsBlocks(robots: string, path: string, crawler: string): boolean {
  const hits = rulesFor(robots, crawler)
    .filter((rule) => matches(rule.path, path))
    .sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return hits.length > 0 && !hits[0]!.allow;
}

const sitemapLines = (robots: string): string[] =>
  [...robots.matchAll(/^[ \t]*sitemap[ \t]*:[ \t]*(\S+)/gim)].map((m) => m[1]!);

const locations = (xml: string): string[] =>
  [...xml.matchAll(/<loc\b[^>]*>([^<]*)</gi)].map((m) => m[1]!.trim().replace(/&amp;/g, '&'));

const sameSite = (url: string, origin: string): string | null =>
  URL.canParse(url, origin) && new URL(url, origin).origin === origin
    ? new URL(url, origin).href.split('#')[0]!
    : null;

const isCut = (answer: SiteAnswer): boolean =>
  Buffer.byteLength(answer.body) >= LIVE_SITE_MAX_BODY - 4;

// The check

/** Throws when the site does not answer, which says nothing about what it has. */
export async function checkOutreachSite(
  target: OutreachSiteTarget,
  deps: { transport: Pick<LiveSiteTransport, 'get'>; pauseMs?: number },
): Promise<SiteCheckResult> {
  const { origin, leftOut, features } = target;
  const faults: SiteFault[] = [];
  const unknown: SiteCheckResult['unknown'] = {};
  // Nothing of it is looked at, so nothing may say later that it was found.
  for (const id of leftOut) unknown[id] = { reason: 'the plan had left it out then.', codes: [] };
  const undecided = (item: OutreachItemId, reason: string, codes: string[]): void => {
    const other = unknown[item];
    unknown[item] = {
      reason: other ? `${other.reason} ${reason}` : reason,
      codes: [...(other?.codes ?? []), ...codes],
    };
  };
  const fault = (
    item: OutreachItemId,
    state: SiteFault['state'],
    code: string,
    text: string,
    more: Pick<SiteFault, 'notClaimed'> = {},
  ): void => {
    if (!leftOut.has(item)) faults.push({ item, state, code, text, ...more });
  };

  let asked = 0;
  /** The answer after redirects within the site, and the address that gave it. */
  const visit = async (path: string): Promise<{ url: URL; answer: SiteAnswer }> => {
    let url = new URL(path, origin);
    for (let hops = 0; ; hops++) {
      if (asked >= OUTREACH_MAX_REQUESTS) throw new Error('the limit of requests was reached');
      if (asked > 0) await pause(deps.pauseMs ?? LIVE_SITE_PAUSE_MS);
      asked += 1;
      const answer = await deps.transport.get(url.href);
      if (answer.status >= 500 || answer.status === 429) {
        throw new Error(`${url.pathname} answered ${answer.status}`);
      }
      const to = answer.status >= 300 && answer.status < 400 ? answer.headers.location : null;
      const next = to && URL.canParse(to, url) ? new URL(to, url) : null;
      if (next?.origin !== origin || hops === MAX_REDIRECTS) return { url, answer };
      url = next;
    }
  };

  const landing = await visit('/');
  const { status } = landing.answer;
  const landed = status >= 200 && status < 300 && isHtml(landing.answer);
  const walled = asksToSignIn(landing.url.pathname, landing.answer);
  if (walled) {
    fault(
      'landing_page',
      'failing',
      'landing-needs-sign-in',
      'The landing page does not answer without sign-in.',
    );
  } else if (!landed) {
    const what =
      status >= 300 && status < 400
        ? 'leads somewhere else instead of answering'
        : status >= 400
          ? `answers ${status}`
          : 'answers with something that is no web page';
    fault(
      'landing_page',
      'missing',
      'landing-missing',
      `There is no landing page: ${origin}/ ${what}.`,
    );
  }

  if (landed && !walled) {
    const { body, headers } = landing.answer;
    if (!titleOf(body)) {
      fault('page_descriptions', 'missing', 'title-missing', 'The landing page has no title.');
    }
    if (!metaContents(body, 'description').some(Boolean)) {
      fault(
        ...(['page_descriptions', 'missing', 'description-missing'] as const),
        'The landing page has no description.',
      );
    }
    const indexRules = [
      ...['robots', ...CRAWLERS].flatMap((name) => metaContents(body, name)),
      headers['x-robots-tag'] ?? '',
    ];
    if (!leftOut.has('landing_page') && indexRules.some(refusesIndex)) {
      fault(
        ...(['sitemap_robots', 'failing', 'landing-noindex'] as const),
        'The landing page tells search engines not to list it (noindex).',
      );
    }
  } else {
    const reason = 'there is no landing page to read.';
    if (!leftOut.has('page_descriptions')) {
      undecided('page_descriptions', reason, ['title-missing', 'description-missing']);
    }
    if (!leftOut.has('sitemap_robots') && !leftOut.has('landing_page')) {
      undecided('sitemap_robots', reason, ['landing-noindex']);
    }
  }

  if (!leftOut.has('sitemap_robots')) {
    const paths = [...new Set(['/', landed && !walled ? landing.url.pathname : '/'])];
    const { answer: robots } = await visit('/robots.txt');
    const hasRobots = robots.status >= 200 && robots.status < 300 && !looksLikeHtml(robots);
    if (!hasRobots) {
      fault(
        'sitemap_robots',
        'missing',
        'robots-missing',
        'There is no robots file at /robots.txt.',
      );
    } else if (!leftOut.has('landing_page')) {
      const blocks = (path: string) => CRAWLERS.some((c) => robotsBlocks(robots.body, path, c));
      if (paths.some(blocks)) {
        fault(
          ...(['sitemap_robots', 'failing', 'robots-blocks-landing'] as const),
          blocks('/agent-hub-check/any-page')
            ? 'robots.txt blocks the landing page, and with it the whole site, for search engines.'
            : 'robots.txt blocks the landing page for search engines.',
        );
      }
    }

    const named = hasRobots
      ? sitemapLines(robots.body).flatMap((line) => sameSite(line, origin) ?? [])
      : [];
    const pages: string[] = [];
    let isThere = false;
    let allRead = true;
    const read = async (url: string): Promise<string[]> => {
      const { answer } = await visit(url);
      const parts = /<sitemapindex\b/i.test(answer.body);
      if (answer.status >= 300 || !(parts || /<urlset\b/i.test(answer.body))) return [];
      isThere = true;
      if (isCut(answer)) allRead = false;
      if (parts) return locations(answer.body);
      pages.push(...locations(answer.body));
      return [];
    };
    const parts: string[] = [];
    for (const url of named.length > 0 ? named.slice(0, 2) : ['/sitemap.xml']) {
      parts.push(...(await read(url)));
    }
    const onSite = parts.flatMap((url) => sameSite(url, origin) ?? []);
    if (named.length > 2 || onSite.length > MAX_SITEMAP_PARTS) allRead = false;
    for (const url of onSite.slice(0, MAX_SITEMAP_PARTS)) await read(url);

    const wanted = paths.map((path) => new URL(path, origin).href);
    const lists = pages.some((page) => URL.canParse(page) && wanted.includes(new URL(page).href));
    if (!isThere) {
      fault('sitemap_robots', 'missing', 'sitemap-missing', 'There is no sitemap at /sitemap.xml.');
    } else if (!lists && !leftOut.has('landing_page')) {
      if (allRead) {
        fault(
          ...(['sitemap_robots', 'failing', 'sitemap-without-landing'] as const),
          `The sitemap does not list the landing page (${origin}/).`,
        );
      } else {
        undecided(
          'sitemap_robots',
          'the sitemap is too long to read, and its start does not list the landing page.',
          ['sitemap-without-landing'],
        );
      }
    }
  }

  /** The page an entry of the feature map names, when the app claims to have the item. */
  const claimed = (item: OutreachItemId, featureId: string): string | null => {
    if (leftOut.has(item)) return null;
    if (!features) {
      unknown[item] = { reason: '.agent-hub/features.yaml could not be read.' };
      return null;
    }
    const entry = features.find((f) => f.id === featureId);
    const route = entry?.route ? routeOnSite(entry.route, origin) : null;
    if (route) return route;
    fault(
      ...([item, 'missing', `${featureId}-not-claimed`] as const),
      entry
        ? `The entry "${featureId}" in .agent-hub/features.yaml names no page that can be opened.`
        : `The app does not say that it has one: .agent-hub/features.yaml has no entry "${featureId}".`,
      { notClaimed: true },
    );
    return null;
  };

  const example = claimed('made_with_link', MADE_WITH_FEATURE);
  if (example) {
    const { url, answer } = await visit(example);
    if (answer.status >= 300 || asksToSignIn(url.pathname, answer)) {
      fault(
        ...(['made_with_link', 'failing', 'made-with-page-closed'] as const),
        `The example of a page users create (${example}) does not open without sign-in.`,
      );
    } else if (
      !hasMadeWithLink(answer.body, url, [`${origin}/`, landing.url.href.split('?')[0]!])
    ) {
      if (isCut(answer)) {
        undecided(
          'made_with_link',
          `the example page (${example}) is too long to read to its end.`,
          ['made-with-link-missing'],
        );
      } else {
        fault(
          ...(['made_with_link', 'failing', 'made-with-link-missing'] as const),
          `The example of a page users create (${example}) has no "Made with" link to the landing page.`,
        );
      }
    }
  }
  const invite = claimed('invite_flow', INVITE_FEATURE);
  if (invite) {
    const { answer } = await visit(invite);
    if (answer.status === 404 || answer.status === 410) {
      fault(
        ...(['invite_flow', 'failing', 'invite-page-missing'] as const),
        `The page where users invite others (${invite}) answers ${answer.status}.`,
      );
    }
  }
  return { faults, unknown };
}
