/**
 * One look at the live site for the outreach baseline (`outreach-baseline.ts`): at most
 * {@link OUTREACH_MAX_REQUESTS} ordinary GET requests, one after another, as a visitor who
 * is not signed in.
 *
 * It asks through the transport of the security check, which reaches public addresses only
 * and sends the same user agent, `Agent-Hub-Security-Check`, so that the Hub's own requests
 * can be told from visits. It asks no other host than the site, also where the site's files
 * name one. What it reports names addresses and never quotes a page.
 *
 * Each check ends in one verdict (`SiteVerdict`), and "not seen" is not "not there":
 *
 *   - No answer in time, a failed connection, a 408, 425, 429 or 5xx, and redirects that do
 *     not end decide nothing. The first two kinds are asked again later.
 *   - The transport reads the first 128 KiB of a body. The start of a file shows what is in
 *     it and never what is not. So a title found there is there, and one not found there is
 *     undecided. For what must not be there it is the same the other way round: `noindex` or
 *     a rule that blocks, found in the start, is a fault, and none found there is undecided.
 *   - A block in the start of a cut robots file counts, although a later rule could take it
 *     back. That is the one place where the part that was not read could change a fault.
 *
 * Crawlers read further than that: Google takes the first 500 KiB of a robots file and
 * ignores the rest, RFC 9309 asks every crawler for at least 500 KiB, and Googlebot reads
 * the first 2 MB of a page. So nothing beyond the 128 KiB can be taken as ignored. Nor does
 * the end of the head decide: Google follows a robots `meta` in the body too, and some
 * frameworks send title and description there.
 */
import { INVITE_FEATURE, MADE_WITH_FEATURE, MADE_WITH_SOURCE } from './outreach-baseline.js';
import {
  SITE_CHECKS,
  SITE_CHECK_CODES,
  type OutreachItemId,
  type SiteCheckCode,
  type SiteCheckResult,
} from './outreach-site-store.js';
import { routeOnSite } from './security-audit/live-site/check.js';
import type { LiveSiteTransport, SiteAnswer } from './security-audit/live-site/transport.js';
import type { SiteVerdict } from './site-check-results.js';
import {
  OK,
  asksToSignIn,
  attribute,
  failing,
  isCut,
  isHtml,
  isOk,
  isRedirect,
  missing,
  plainText,
  siteVisitor,
  titleOf,
  tooLong,
  undecided,
  withoutCode,
} from './site-visit.js';

export const OUTREACH_MAX_REQUESTS = 15;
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

/** The `content` of each `<meta name="...">` with this name. */
function metaContents(html: string, name: string): string[] {
  const tags = withoutCode(html).match(/<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi) ?? [];
  return tags
    .filter((tag) => attribute(tag, 'name')?.trim().toLowerCase() === name)
    .map((tag) => plainText(attribute(tag, 'content') ?? ''));
}

/** A page where a file was asked for, such as an app that answers every path with its start. */
const isPage = (answer: SiteAnswer): boolean =>
  /^\s*<(?:!doctype|html)\b/i.test(answer.body) || (isHtml(answer) && !isCut(answer));
const hasRules = (robots: string): boolean => /^\s*user-agent\s*:/im.test(robots);

/** A header may name the crawler it is for. `max-image-preview:none` is another rule. */
const refusesIndex = (rules: string): boolean =>
  rules
    .split(',')
    .some((rule) => /^\s*(?:(?:robots|googlebot|bingbot)\s*:\s*)?(?:noindex|none)\s*$/i.test(rule));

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
  [...xml.matchAll(/<loc\b[^>]*>\s*(?:<!\[CDATA\[)?([^<]*?)(?:\]\]>\s*)?</gi)].map((m) =>
    m[1]!.trim().replace(/&amp;/g, '&'),
  );

/** The address on this site, or null. An app behind a proxy may name itself with `http:`. */
function sameSite(url: string, origin: string): string | null {
  if (!URL.canParse(url, origin)) return null;
  const to = new URL(url, origin);
  if (to.protocol === 'http:' && to.host === new URL(origin).host) to.protocol = 'https:';
  return to.origin === origin ? to.href.split('#')[0]! : null;
}

/** Without a last line that was cut in the middle, which would be another rule. */
const wholeLines = (answer: SiteAnswer): string =>
  isCut(answer) ? answer.body.replace(/[^\r\n]*$/, '') : answer.body;

// The check

/** Throws only what the transport says of the version: `SiteVersionChanged`. */
export async function checkOutreachSite(
  target: OutreachSiteTarget,
  deps: { transport: Pick<LiveSiteTransport, 'get'>; pauseMs?: number },
): Promise<SiteCheckResult> {
  const { origin, leftOut, features } = target;
  // What no step below decides stays undecided.
  const result = Object.fromEntries(
    SITE_CHECK_CODES.map((code) => [code, undecided('the check did not get to it.')]),
  ) as SiteCheckResult;
  const decide = (verdict: SiteVerdict, ...codes: SiteCheckCode[]): void => {
    for (const code of codes) result[code] = verdict;
  };
  const finished = (): SiteCheckResult => {
    const dropped: SiteVerdict = {
      ...{ is: 'undecided', reason: 'the plan had left it out then.', leftOut: true },
    };
    for (const code of SITE_CHECK_CODES) if (leftOut.has(SITE_CHECKS[code])) decide(dropped, code);
    if (leftOut.has('landing_page')) {
      decide(dropped, 'landing-noindex', 'robots-blocks-landing', 'sitemap-without-landing');
    }
    return result;
  };

  const visit = siteVisitor({ origin, ...deps, maxRequests: OUTREACH_MAX_REQUESTS });

  // The landing page

  const landing = await visit('/');
  if (landing.none) {
    decide(landing.none, ...SITE_CHECK_CODES);
    // A site that is down is not asked for the rest of it.
    if (landing.none.is === 'undecided' && landing.none.retry) return finished();
  }
  /** Where visitors read it, or null while nobody knows. */
  let landingUrl: URL | null = null;
  /** Then nothing can be said to leave it out. */
  let elsewhere: SiteVerdict | null = landing.none
    ? undecided('the address of the landing page is not known.')
    : null;
  if (!landing.none) {
    const { url, answer } = landing;
    const type = answer.headers['content-type'];
    const signIn = asksToSignIn(url.pathname, answer);
    if (signIn) {
      decide(failing('The landing page does not answer without sign-in.'), 'landing-needs-sign-in');
      decide(OK, 'landing-missing');
    } else if (isOk(answer) && isHtml(answer)) {
      landingUrl = url;
      decide(
        signIn === null ? undecided(tooLong('the landing page')) : OK,
        'landing-needs-sign-in',
      );
      decide(OK, 'landing-missing');
    } else if (isOk(answer) && !type) {
      elsewhere = undecided('the address of the landing page is not known.');
      decide(
        undecided('the landing page does not say what kind of file it is.'),
        ...(['landing-needs-sign-in', 'landing-missing'] as const),
      );
    } else {
      const what = isRedirect(answer)
        ? 'leads somewhere else instead of answering'
        : isOk(answer)
          ? 'answers with something that is no web page'
          : `answers ${answer.status}`;
      decide(OK, 'landing-needs-sign-in');
      decide(missing(`There is no landing page: ${origin}/ ${what}.`), 'landing-missing');
    }

    if (landingUrl) {
      const { body, headers } = answer;
      const notSeen = (otherwise: SiteVerdict): SiteVerdict =>
        isCut(answer) ? undecided(tooLong('the landing page')) : otherwise;
      decide(
        titleOf(body) ? OK : notSeen(missing('The landing page has no title.')),
        'title-missing',
      );
      decide(
        metaContents(body, 'description').some(Boolean)
          ? OK
          : notSeen(missing('The landing page has no description.')),
        'description-missing',
      );
      const indexRules = [
        ...['robots', ...CRAWLERS].flatMap((name) => metaContents(body, name)),
        headers['x-robots-tag'] ?? '',
      ];
      decide(
        indexRules.some(refusesIndex)
          ? failing('The landing page tells search engines not to list it (noindex).')
          : notSeen(OK),
        'landing-noindex',
      );
    } else {
      decide(
        undecided('there is no landing page to read.'),
        ...(['title-missing', 'description-missing', 'landing-noindex'] as const),
      );
    }
  }

  if (!leftOut.has('sitemap_robots')) {
    const paths = [...new Set(['/', landingUrl?.pathname ?? '/'])];
    const robots = await visit('/robots.txt');
    /** The rules as far as they were read, or null without a robots file. */
    let rules: string | null = null;
    /** Whether all sitemaps it names are known. */
    let allNamed = false;
    if (robots.none) {
      decide(robots.none, 'robots-missing', 'robots-blocks-landing');
    } else if (isRedirect(robots.answer)) {
      decide(
        undecided('/robots.txt leads to another site, which is not asked.'),
        ...(['robots-missing', 'robots-blocks-landing'] as const),
      );
    } else if (!isOk(robots.answer) || (isPage(robots.answer) && !hasRules(robots.answer.body))) {
      allNamed = true;
      decide(missing('There is no robots file at /robots.txt.'), 'robots-missing');
      // Without a file nothing is blocked. A page in its place says nothing of one.
      decide(
        isOk(robots.answer) ? undecided('/robots.txt answers with a web page.') : OK,
        'robots-blocks-landing',
      );
    } else if (isHtml(robots.answer) && isCut(robots.answer) && !hasRules(robots.answer.body)) {
      decide(undecided(tooLong('/robots.txt')), 'robots-missing', 'robots-blocks-landing');
    } else {
      const file = (rules = wholeLines(robots.answer));
      allNamed = !isCut(robots.answer);
      const blocks = (path: string) => CRAWLERS.some((c) => robotsBlocks(file, path, c));
      decide(OK, 'robots-missing');
      decide(
        paths.some(blocks)
          ? failing(
              blocks('/agent-hub-check/any-page')
                ? 'robots.txt blocks the landing page, and with it the whole site, for search engines.'
                : 'robots.txt blocks the landing page for search engines.',
            )
          : isCut(robots.answer)
            ? undecided(tooLong('robots.txt'))
            : (elsewhere ?? OK),
        'robots-blocks-landing',
      );
    }

    const lines = sitemapLines(rules ?? '');
    const named = lines.flatMap((line) => sameSite(line, origin) ?? []);
    const pages: string[] = [];
    let isThere = false;
    /** Why pages or whole sitemaps may be there that were not seen. */
    let unseen: SiteVerdict | null = null;
    const note = (why: SiteVerdict): void => {
      // What can be asked again counts before what stays as it is.
      if (!unseen || (why.is === 'undecided' && why.retry)) unseen = why;
    };
    if (!allNamed) {
      note(
        robots.none ??
          undecided('not all of robots.txt could be read, and it may name another sitemap.'),
      );
    }
    const read = async (url: string, isPart = false): Promise<string[]> => {
      const seen = await visit(url);
      const at = new URL(url, origin).pathname;
      if (seen.none) {
        note(seen.none);
        return [];
      }
      const { answer } = seen;
      const isIndex = /<sitemapindex\b/i.test(answer.body);
      if (isRedirect(answer)) {
        note(undecided(`${at} leads to another site, which is not asked.`));
        return [];
      }
      if (!isOk(answer)) return [];
      if (!isIndex && !/<urlset\b/i.test(answer.body)) {
        if (!isPage(answer))
          note(undecided(`${at} is no sitemap in a form that can be read here.`));
        return [];
      }
      isThere = true;
      if (isCut(answer)) note(undecided(tooLong('the sitemap')));
      if (isIndex && !isPart) return locations(answer.body);
      if (isIndex) note(undecided(`${at} names more sitemaps, which are not read.`));
      else pages.push(...locations(answer.body));
      return [];
    };
    const parts: string[] = [];
    for (const url of named.length > 0 ? named.slice(0, 2) : ['/sitemap.xml']) {
      parts.push(...(await read(url)));
    }
    const onSite = parts.flatMap((url) => sameSite(url, origin) ?? []);
    for (const url of onSite.slice(0, MAX_SITEMAP_PARTS)) await read(url, true);
    if (named.length > 2 || onSite.length > MAX_SITEMAP_PARTS) {
      note(undecided('there are more sitemaps than are read.'));
    }
    if (named.length < lines.length || onSite.length < parts.length) {
      note(undecided('a sitemap is at another address, which is not asked.'));
    }

    const wanted = paths.map((path) => new URL(path, origin).href);
    const lists = pages.some((page) => URL.canParse(page) && wanted.includes(new URL(page).href));
    decide(
      isThere ? OK : (unseen ?? missing('There is no sitemap at /sitemap.xml.')),
      'sitemap-missing',
    );
    decide(
      lists
        ? OK
        : (unseen ??
            elsewhere ??
            // Without a sitemap there is none that leaves the page out.
            (isThere ? failing(`The sitemap does not list the landing page (${origin}/).`) : OK)),
      'sitemap-without-landing',
    );
  }

  /** The page an entry of the feature map names, when the app claims to have the item. */
  const claimed = (
    item: OutreachItemId,
    featureId: typeof MADE_WITH_FEATURE | typeof INVITE_FEATURE,
  ): string | null => {
    if (leftOut.has(item)) return null;
    const own = SITE_CHECK_CODES.filter((code) => SITE_CHECKS[code] === item);
    if (!features) {
      decide(undecided('.agent-hub/features.yaml could not be read.'), ...own);
      return null;
    }
    const entry = features.find((f) => f.id === featureId);
    const route = entry?.route ? routeOnSite(entry.route, origin) : null;
    if (route) {
      decide(OK, `${featureId}-not-claimed`);
      return route;
    }
    // It may have been there and broken. That the app no longer names it repairs nothing.
    decide(undecided('the app names no page of it.'), ...own);
    decide(
      {
        ...{ is: 'fault', state: 'missing', notClaimed: true },
        text: entry
          ? `The entry "${featureId}" in .agent-hub/features.yaml names no page that can be opened.`
          : `The app does not say that it has one: .agent-hub/features.yaml has no entry "${featureId}".`,
      },
      `${featureId}-not-claimed`,
    );
    return null;
  };

  const example = claimed('made_with_link', MADE_WITH_FEATURE);
  if (example) {
    const page = await visit(example);
    if (page.none) {
      decide(page.none, 'made-with-page-closed', 'made-with-link-missing');
    } else {
      const { url, answer } = page;
      const signIn = asksToSignIn(url.pathname, answer);
      const what = `the example page (${example})`;
      if (!isOk(answer) || signIn) {
        decide(
          failing(`The example of a page users create (${example}) does not open without sign-in.`),
          'made-with-page-closed',
        );
        decide(undecided(`${what} could not be opened.`), 'made-with-link-missing');
      } else {
        const targets = [`${origin}/`, ...(landingUrl ? [landingUrl.href.split('?')[0]!] : [])];
        const hasLink = hasMadeWithLink(answer.body, url, targets);
        decide(
          signIn === null && !hasLink ? undecided(tooLong(what)) : OK,
          'made-with-page-closed',
        );
        decide(
          hasLink
            ? OK
            : isCut(answer)
              ? undecided(tooLong(what))
              : elsewhere && isHtml(answer)
                ? elsewhere
                : !isHtml(answer)
                  ? undecided(`${what} answers with something that is no web page.`)
                  : failing(
                      `The example of a page users create (${example}) has no "Made with" link to the landing page.`,
                    ),
          'made-with-link-missing',
        );
      }
    }
  }
  const invite = claimed('invite_flow', INVITE_FEATURE);
  if (invite) {
    const page = await visit(invite);
    const status = page.none ? 0 : page.answer.status;
    decide(
      page.none ??
        (status === 404 || status === 410
          ? failing(`The page where users invite others (${invite}) answers ${status}.`)
          : status < 400 || status === 401 || status === 403
            ? OK
            : undecided(`the page where users invite others (${invite}) answers ${status}.`)),
      'invite-page-missing',
    );
  }
  return finished();
}
