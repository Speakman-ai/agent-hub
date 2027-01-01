/**
 * One check of a live site: at most {@link LIVE_SITE_MAX_REQUESTS} ordinary GET requests,
 * one after another with a pause between them, and a TLS handshake per address. It sends
 * no form, guesses nothing and follows redirects only within the site.
 *
 * Nothing a visitor typed is kept: findings name headers, cookies and routes, never a
 * cookie's value or the text of a page.
 */
import { setTimeout as pause } from 'node:timers/promises';
import type { ScanFindingInput, ScanNotEvaluated, ScanRunResult } from '../scan-types.js';
import { LIVE_SITE_RULES, type LiveSiteRuleId } from './rules.js';
import type { LiveSiteTransport, SiteAnswer } from './transport.js';

export const LIVE_SITE_MAX_REQUESTS = 20;
export const LIVE_SITE_MAX_ROUTES = 12;
export const LIVE_SITE_PAUSE_MS = 250;
const MAX_REDIRECTS = 2;
/** Certificates of the Hub are renewed with about a month left. */
const EXPIRES_SOON_MS = 14 * 86_400_000;
const YEAR_SECONDS = 31_536_000;
/** A path no app has. The same one each time, so that it is easy to find in a log. */
export const MISSING_PAGE = '/agent-hub-check/no-such-page';

export interface LiveSiteTarget {
  /** `https://<host>`, as the Hub has it stored. The first one is where visitors end up. */
  origins: string[];
  /** Routes the feature map marks as needing sign-in. Only the ones on the site are asked. */
  signInRoutes: string[];
}

const SESSION_COOKIE = /sess|sid\b|(?:^|[-_.])sid|auth|token|jwt|login|remember/i;

const STACK_TRACES = [
  /\bat [^\n<]{0,200}\((?:file:|node:|\/|[A-Za-z]:\\)[^)\n]{1,300}:\d+:\d+\)/,
  /Traceback \(most recent call last\)/,
  /\bat [\w$.]+\([\w$]+\.(?:java|kt|scala):\d+\)/,
  /\bin [A-Za-z]:\\[^\n<]{1,300}:line \d+/,
  /#\d+ \/[^\n<]{1,300}\.php\(\d+\)/,
  /\bgoroutine \d+ \[running\]/,
  /\.rb:\d+:in [`']/,
];

interface Cookie {
  /** The page that set it. */
  url: string;
  name: string;
  session: boolean;
  secure: boolean;
  httpOnly: boolean;
  sameSite: boolean;
}

function parseCookie(header: string, url: string): Cookie | null {
  const [pair = '', ...rest] = header.split(';');
  const name = pair.split('=')[0]!.trim();
  // One that is being removed protects nothing.
  const attributes = new Map(
    rest.map((part) => {
      const [key = '', value = ''] = part.split('=');
      return [key.trim().toLowerCase(), value.trim()] as const;
    }),
  );
  const expires = Date.parse(attributes.get('expires') ?? '');
  const removed = Number(attributes.get('max-age') ?? 1) <= 0 || expires <= Date.now();
  if (!name || removed) return null;
  return {
    ...{ url, name, session: SESSION_COOKIE.test(name) },
    secure: attributes.has('secure'),
    httpOnly: attributes.has('httponly'),
    sameSite: attributes.has('samesite'),
  };
}

/** What a page says, without what changes at every request. */
const sameText = (a: string, b: string): boolean => {
  const plain = (html: string) =>
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  return plain(a) === plain(b);
};

const isData = (answer: SiteAnswer): boolean => {
  if (!/\bjson\b/i.test(answer.headers['content-type'] ?? '')) return false;
  return !['', '{}', '[]', 'null', 'false'].includes(answer.body.trim());
};

const asksToSignIn = ({ body }: SiteAnswer): boolean =>
  /type\s*=\s*["']?password/i.test(body) || /<title>[^<]*(?:sign|log)[ -]?in/i.test(body);

/** The path on this site, or null when the route is no address of it a request can ask for. */
export function routeOnSite(route: string, origin: string): string | null {
  if (!route.startsWith('/') || route.startsWith('//') || route.includes('\\')) return null;
  // A part of a page, or a pattern.
  if (route.includes('#') || /[*<>{}[\]]|\/:/.test(route)) return null;
  const url = URL.canParse(route, origin) ? new URL(route, origin) : null;
  return url?.origin === origin ? `${url.pathname}${url.search}` : null;
}

const message = (err: unknown): string => {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return cause instanceof Error ? cause.message : String(cause);
};

/** Throws when the site does not answer: that says nothing about earlier findings. */
export async function checkLiveSite(
  target: LiveSiteTarget,
  deps: { transport: LiveSiteTransport; now?: () => number; pauseMs?: number },
): Promise<ScanRunResult> {
  const { transport } = deps;
  const now = (deps.now ?? Date.now)();
  const main = target.origins[0]!;
  const findings = new Map<string, ScanFindingInput>();
  const notEvaluated: ScanNotEvaluated[] = [];
  const cookies: Cookie[] = [];
  let asked = 0;

  /** `about` names the thing on the site, and with the rule it is the finding's identity. */
  const report = (ruleId: LiveSiteRuleId, url: string, about = '', detail = ''): void => {
    const rule = LIVE_SITE_RULES[ruleId];
    if (findings.has(`${ruleId}:${about}`)) return;
    findings.set(`${ruleId}:${about}`, {
      ...{ ruleId, severity: rule.severity, controls: [...rule.controls] },
      title: about ? `${rule.title}: ${about}` : rule.title,
      description: `${[rule.why, detail].filter(Boolean).join(' ')} Fix: ${rule.fix}`,
      ...{ resource: url, fingerprint: about || 'site' },
    });
  };

  const ask = async (url: string): Promise<SiteAnswer> => {
    if (asked >= LIVE_SITE_MAX_REQUESTS) throw new Error('the limit of requests was reached');
    if (asked > 0) await pause(deps.pauseMs ?? LIVE_SITE_PAUSE_MS);
    asked += 1;
    const answer = await transport.get(url);
    cookies.push(...answer.cookies.flatMap((header) => parseCookie(header, url) ?? []));
    return answer;
  };

  for (const origin of target.origins) {
    const { hostname } = new URL(origin);
    const { validTo, problem } = await transport.certificate(hostname);
    const until = new Date(validTo).toISOString().slice(0, 10);
    if (problem || validTo <= now) {
      const why = validTo <= now ? `It expired on ${until}.` : `A browser says: ${problem}.`;
      report('tls-certificate-invalid', origin, hostname, why);
    } else if (validTo - now < EXPIRES_SOON_MS) {
      report('tls-certificate-expiring', origin, hostname, `It expires on ${until}.`);
    }
  }
  if (findings.has(`tls-certificate-invalid:${new URL(main).hostname}`)) {
    const reason = 'the certificate of the site is not valid';
    const rest = Object.keys(LIVE_SITE_RULES).filter((id) => !id.startsWith('tls-'));
    return {
      findings: [...findings.values()],
      notEvaluated: rest.map((ruleId) => ({ ruleId, reason })),
    };
  }

  let homeUrl = `${main}/`;
  let home = await ask(homeUrl);
  for (let i = 0; i < MAX_REDIRECTS && home.status >= 300 && home.status < 400; i++) {
    const next = URL.canParse(home.headers.location ?? '', homeUrl)
      ? new URL(home.headers.location!, homeUrl)
      : null;
    if (next?.origin !== main) break;
    homeUrl = next.href;
    home = await ask(homeUrl);
  }
  if (home.status >= 500) throw new Error(`the site answered ${home.status}`);

  const { headers } = home;
  const hsts = headers['strict-transport-security'];
  const maxAge = Number(/max-age\s*=\s*"?(\d+)/i.exec(hsts ?? '')?.[1] ?? 0);
  if (maxAge === 0) report('hsts-missing', homeUrl);
  else if (maxAge < YEAR_SECONDS) {
    report('hsts-short', homeUrl, '', `It is set for ${Math.floor(maxAge / 86_400)} days.`);
  }
  const csp = headers['content-security-policy'];
  if (!csp) report('csp-missing', homeUrl);
  if (!/frame-ancestors/i.test(csp ?? '') && !headers['x-frame-options']) {
    report('framing-allowed', homeUrl);
  }
  if (!/nosniff/i.test(headers['x-content-type-options'] ?? '')) report('nosniff-missing', homeUrl);
  if (!headers['referrer-policy']) report('referrer-policy-missing', homeUrl);
  if (headers['x-powered-by']) report('technology-disclosed', homeUrl);

  try {
    const plain = await ask(`http://${new URL(main).host}/`);
    if (plain.status < 300 || plain.status >= 400) report('http-not-redirected', main);
  } catch {
    // Nothing answers on plain HTTP, which is as good as a redirect.
  }

  const errorPages: Array<[string, SiteAnswer]> = [[homeUrl, home]];
  const missing = await ask(`${main}${MISSING_PAGE}`);
  errorPages.push([MISSING_PAGE, missing]);

  const routes = [...new Set(target.signInRoutes.flatMap((r) => routeOnSite(r, main) ?? []))];
  const unasked: string[] = routes.slice(LIVE_SITE_MAX_ROUTES);
  let routeProblem = unasked.length > 0 ? `only ${LIVE_SITE_MAX_ROUTES} routes are asked` : null;
  for (const route of routes.slice(0, LIVE_SITE_MAX_ROUTES)) {
    try {
      const answer = await ask(`${main}${route}`);
      errorPages.push([route, answer]);
      if (answer.status >= 500) routeProblem ??= `${route} answered ${answer.status}`;
      if (answer.status < 200 || answer.status >= 300) continue;
      const url = `${main}${route}`;
      if (isData(answer)) report('data-without-sign-in', url, route);
      // The same page everywhere is the shell of an app that signs in later, in the browser.
      else if (
        /\bhtml\b/i.test(answer.headers['content-type'] ?? '') &&
        !asksToSignIn(answer) &&
        ![home, missing].some((other) => sameText(other.body, answer.body))
      ) {
        report('page-without-sign-in', url, route);
      }
    } catch (err) {
      routeProblem ??= `${route}: ${message(err)}`;
    }
  }
  if (routeProblem) {
    for (const ruleId of ['data-without-sign-in', 'page-without-sign-in']) {
      notEvaluated.push({ ruleId, reason: routeProblem });
    }
  }

  for (const [where, answer] of errorPages) {
    if (answer.status >= 400 && STACK_TRACES.some((trace) => trace.test(answer.body))) {
      report('stack-trace-shown', new URL(where, main).href);
    }
  }

  // Every one that was set counts. Cookies of one name can exist side by side for other
  // paths or domains, and a safe one that follows does not take back what was sent before.
  for (const { url, name, session, ...cookie } of cookies) {
    if (!cookie.secure) {
      report(session ? 'session-cookie-not-secure' : 'cookie-not-secure', url, name);
    }
    if (session && !cookie.httpOnly) report('session-cookie-not-httponly', url, name);
    if (session && !cookie.sameSite) report('cookie-samesite-missing', url, name);
  }
  return { findings: [...findings.values()], notEvaluated };
}
