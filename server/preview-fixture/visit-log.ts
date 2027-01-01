/**
 * Two days of requests to a made-up app, as the production edge hands them to its visit
 * counter. The Sources pages of the preview and the tests are counted from it.
 *
 * Later day: news.example 4 visits, of which 2 reach the sign-up page, forum.example 5 and
 * 1, search.example 2 and 0, and the campaign spring-launch 4 and 1. Earlier day:
 * news.example 3 and 0. The rest of it must not count: crawlers, the Hub's own checks,
 * pages a browser loads ahead, refused pages and the way from one address of the app to
 * another.
 */
export const LOG_HOST = 'shop.example-apps.com';
export const LOG_DOMAIN = 'shop.example';
export const LOG_SIGN_UP = '/sign-up';

/** What the two visitors behind the campaign would be known by. */
export const VISITOR_TRACES = [
  '203.0.113.77',
  'VisitorProbe',
  'dana@visitor.example',
  'visitor-4711',
] as const;

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
const PROBE = `${CHROME} VisitorProbe/1.0`;
const GOOGLEBOT =
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

export interface LoggedRequest {
  /** Epoch ms. */
  at: number;
  uri?: string;
  referrer?: string;
  ip?: string;
  agent?: string;
  /** `Sec-Fetch-Mode` and `Sec-Fetch-Dest`. */
  fetch?: string;
  /** `Sec-Purpose`. */
  ahead?: string;
  status?: number;
  method?: string;
  host?: string;
  sentOn?: boolean;
  signUp?: string;
}

/** One line, with every field the edge writes to the counter. */
export function logLine(app: { org: string; project: string }, r: LoggedRequest): string {
  const host = r.host ?? LOG_DOMAIN;
  const [mode, dest] = (r.fetch ?? 'navigate document').split(' ');
  return JSON.stringify({
    ...{ level: 'info', ts: new Date(r.at).toISOString(), logger: 'http.log.access' },
    msg: 'handled request',
    request: {
      ...{ remote_ip: r.ip ?? '198.51.100.1', proto: 'HTTP/2.0' },
      ...{ method: r.method ?? 'GET', host },
    },
    ...{ bytes_read: 0, duration: 0.02, size: 5120, status: r.status ?? 200 },
    ...{ org: app.org, project: app.project },
    ...{ uri: r.uri ?? '/', referrer: r.referrer ?? '' },
    ...{ agent: r.agent ?? CHROME, mode, dest },
    ...{ sec_purpose: r.ahead ?? '', purpose: '', next_prefetch: '' },
    ...{ hosts: `${LOG_HOST} ${LOG_DOMAIN} www.${LOG_DOMAIN}`, sign_up: r.signUp ?? LOG_SIGN_UP },
    ...(r.sentOn && { sent_on: 'yes' }),
  });
}

/** `later` and `earlier` are UTC days, `YYYY-MM-DD`. */
export function visitLog(
  app: { org: string; project: string },
  days: { earlier: string; later: string },
): string[] {
  const lines: Array<{ at: number; text: string }> = [];
  const add = (r: LoggedRequest) => lines.push({ at: r.at, text: logLine(app, r) });
  const own = (path: string) => `https://${LOG_DOMAIN}${path}`;
  let visitor = 0;
  /** One visitor's requests, a minute apart. */
  const visit = (
    day: string,
    landing: LoggedRequest | Omit<LoggedRequest, 'at'>,
    then: string[],
  ) => {
    const n = ++visitor;
    const who = { ip: `198.51.100.${n}`, agent: n % 3 ? CHROME : SAFARI };
    let at = Date.parse(`${day}T09:00:00Z`) + n * 7 * 60_000;
    add({ ...who, ...landing, at });
    const known = { ip: landing.ip ?? who.ip, agent: landing.agent ?? who.agent };
    let page = (landing.uri ?? '/').split('?')[0]!;
    for (const uri of then) {
      add({ ...known, at: (at += 60_000), uri, referrer: own(page) });
      add({
        ...{ ...known, at: at + 400, uri: '/assets/app.js', referrer: own(uri) },
        fetch: 'no-cors script',
      });
      page = uri;
    }
  };

  const news = { referrer: 'https://news.example/front' };
  const forum = { referrer: 'https://www.forum.example/t/812' };
  const search = { referrer: 'https://search.example/' };
  const { earlier, later } = days;
  visit(earlier, news, ['/prices']);
  visit(earlier, news, []);
  visit(earlier, { ...news, uri: '/prices' }, ['/', '/prices']);

  visit(later, news, ['/prices', LOG_SIGN_UP]);
  visit(later, news, [LOG_SIGN_UP, '/prices', LOG_SIGN_UP]);
  visit(later, news, ['/prices']);
  visit(later, { ...news, uri: '/prices' }, []);
  visit(later, forum, [LOG_SIGN_UP]);
  for (let i = 0; i < 4; i++) visit(later, forum, i % 2 ? ['/prices'] : []);
  visit(later, search, ['/prices', '/']);
  visit(later, search, []);
  const spring = '/?utm_campaign=spring-launch&utm_medium=post';
  visit(
    later,
    {
      uri: `${spring}&email=dana@visitor.example&uid=visitor-4711`,
      ...{ ip: '203.0.113.77', agent: PROBE },
    },
    ['/prices', LOG_SIGN_UP],
  );
  visit(
    later,
    { uri: `${spring}&uid=visitor-4711`, ip: '203.0.113.77', agent: `${PROBE} Edg/143.0` },
    [],
  );
  visit(later, { uri: spring }, ['/prices']);
  visit(later, { uri: spring }, []);

  const noon = Date.parse(`${later}T12:00:00Z`);
  const crawler = { agent: GOOGLEBOT, ip: '192.0.2.10' };
  const only = { referrer: 'https://crawler-only.example/list' };
  add({ ...crawler, ...news, at: noon });
  add({ ...crawler, ...news, at: noon + 1_000, uri: LOG_SIGN_UP });
  add({ ...crawler, ...only, at: noon + 2_000 });
  add({ ...crawler, ...only, at: noon + 3_000, uri: LOG_SIGN_UP });
  add({ ...only, at: noon + 4_000, agent: 'python-requests/2.32', fetch: ' ' });
  for (const [i, agent] of ['Agent-Hub-Health-Check', 'Agent-Hub-Security-Check'].entries()) {
    // Also if they asked as a browser does.
    for (const [j, fetch] of [' ', 'navigate document'].entries()) {
      const at = noon + 10_000 * (i + 1) + j * 1_000;
      add({ at, agent, fetch, ip: '192.0.2.20' });
      add({ at: at + 500, agent, fetch, ip: '192.0.2.20', uri: LOG_SIGN_UP });
    }
  }
  add({ ...only, at: noon + 40_000, ip: '192.0.2.30', ahead: 'prefetch' });
  add({ ...only, at: noon + 41_000, ip: '192.0.2.31', status: 404, uri: '/gone' });
  const moved = { ip: '192.0.2.32', host: LOG_HOST, status: 307, sentOn: true };
  add({ ...only, ...moved, at: noon + 42_000 });

  return lines.sort((a, b) => a.at - b.at).map((l) => l.text);
}
