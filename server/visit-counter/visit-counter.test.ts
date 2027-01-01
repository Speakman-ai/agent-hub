/** The rules that decide what a visit, a sign-up and a source is, from made-up request lines. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LOG_DOMAIN,
  VISITOR_TRACES,
  logLine,
  visitLog,
  type LoggedRequest,
} from '../preview-fixture/visit-log.js';
import { LIVE_SITE_USER_AGENT } from '../security-audit/live-site/transport.js';
import { HEALTH_CHECK_USER_AGENT } from '../deploy/deploy-health.js';
import { BATCH_EVERY_MS, createOutbox } from './counter-outbox.js';
import { MAX_NAMES, VISIT_MS, createVisitCounter } from './visit-counter.js';
import { isProgram, landingPage } from './visit-rules.js';
import { VisitBatchSchema } from './visit-wire.js';

const APP = { org: 'o1', project: 'shop' };
const T = Date.parse('2026-12-22T10:00:00Z');
const MINUTE = 60_000;
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0';
const DAYS = { earlier: '2026-12-20', later: '2026-12-22' };

function count(requests: Array<Partial<LoggedRequest>>, app = APP) {
  const counter = createVisitCounter();
  requests.forEach((r, i) => counter.line(logLine(app, { at: T + i * 1000, ...r })));
  return counter;
}
/** `campaign:x` to visits and sign-ups. */
const figures = (counter: ReturnType<typeof createVisitCounter>) =>
  Object.fromEntries(
    counter
      .waiting()
      .sources.map((s) => [s.name ? `${s.kind}:${s.name}` : s.kind, [s.visits, s.signUps]]),
  );
const own = (page: string) => `https://${LOG_DOMAIN}${page}`;

describe('the fixture log', () => {
  it('gives the visits and sign-ups of three sites and a campaign, and nothing of programs', () => {
    const counter = createVisitCounter();
    for (const line of visitLog(APP, DAYS)) counter.line(line);
    const rows = counter.waiting().sources.map((s) => [s.day, s.kind, s.name, s.visits, s.signUps]);
    expect(rows).toEqual([
      ['2026-12-20', 'referrer', 'news.example', 3, 0],
      ['2026-12-22', 'referrer', 'news.example', 4, 2],
      ['2026-12-22', 'referrer', 'forum.example', 5, 1],
      ['2026-12-22', 'referrer', 'search.example', 2, 0],
      ['2026-12-22', 'campaign', 'spring-launch', 4, 1],
    ]);
  });
});

describe('a visit', () => {
  it('goes on for later pages, also when the app or the browser hides the referrer', () => {
    const news = { referrer: 'https://news.example/a' };
    const counter = count([
      news,
      { uri: '/prices' },
      { uri: '/prices', referrer: own('/') },
      // Back from signing in with another service.
      { uri: '/sign-up', referrer: 'https://accounts.example.net/' },
    ]);
    expect(figures(counter)).toEqual({ 'referrer:news.example': [1, 1] });
  });

  it('is over after half an hour without a request, and then a new one', () => {
    const direct = (at: number) => ({ at });
    expect(figures(count([direct(T), direct(T + VISIT_MS - 1)]))).toEqual({ direct: [1, 0] });
    expect(figures(count([direct(T), direct(T + VISIT_MS)]))).toEqual({ direct: [2, 0] });
  });

  it('cannot be followed into the next day', () => {
    const midnight = Date.parse('2026-12-23T00:00:00Z');
    const counter = count([
      { at: midnight - MINUTE, referrer: 'https://news.example/' },
      { at: midnight + MINUTE, uri: '/sign-up', referrer: own('/') },
      { at: midnight + 2 * MINUTE, referrer: 'https://news.example/' },
    ]);
    expect(counter.waiting().sources.map((s) => [s.day, s.visits, s.signUps])).toEqual([
      ['2026-12-22', 1, 0],
      ['2026-12-23', 1, 0],
    ]);
  });

  it('is told apart by address, browser and app, and kept only while it goes on', () => {
    const counter = count([{ ip: '198.51.100.1' }, { ip: '198.51.100.2' }, { agent: FIREFOX }]);
    counter.line(logLine({ org: 'o1', project: 'other' }, { at: T + 3000 }));
    expect(counter.waiting().sources.map((s) => [s.project, s.visits])).toEqual([
      ['shop', 3],
      ['other', 1],
    ]);
    expect(counter.remembered).toBe(4);
    counter.tick(T + VISIT_MS);
    expect(counter.remembered).toBe(3);
    counter.tick(T + VISIT_MS + MINUTE);
    expect(counter.remembered).toBe(0);
  });

  it('does not count twice when the edge sends it on to the custom domain', () => {
    const uri = '/?utm_campaign=spring';
    const counter = count([
      { uri, status: 307, sentOn: true, host: 'shop.example-apps.com' },
      { uri },
    ]);
    expect(figures(counter)).toEqual({ 'campaign:spring': [1, 0] });
  });

  it('keeps the source when the app itself sends the visitor on', () => {
    const counter = count([
      { uri: '/?utm_campaign=spring', status: 302 },
      { uri: '/en', referrer: 'https://news.example/' },
    ]);
    expect(figures(counter)).toEqual({ 'campaign:spring': [1, 0] });
  });

  it('begins only with a page somebody opened', () => {
    for (const r of [
      { fetch: 'cors empty' },
      { fetch: 'navigate iframe' },
      { fetch: ' ' },
      { method: 'POST' },
      { status: 404 },
      { status: 503 },
      { ahead: 'prefetch;prerender' },
      { referrer: own('/prices') },
    ]) {
      expect(figures(count([r])), JSON.stringify(r)).toEqual({});
    }
  });

  it('ignores lines that are no requests', () => {
    const counter = createVisitCounter();
    for (const text of ['', 'no json', 'null', '{}', '{"ts":"x"}']) counter.line(text);
    expect(counter.waiting()).toEqual({ sources: [], landings: [] });
  });
});

describe('a sign-up', () => {
  it('counts once per visit, also when the visit began there', () => {
    const counter = count([{ uri: '/sign-up/' }, { uri: '/' }, { uri: '/sign-up' }]);
    expect(figures(counter)).toEqual({ direct: [1, 1] });
  });

  it('is seen in an app that changes pages without asking for them', () => {
    const counter = count([
      { uri: '/' },
      { uri: '/api/plans', fetch: 'cors empty', referrer: own('/sign-up') },
    ]);
    expect(figures(counter)).toEqual({ direct: [1, 1] });
  });

  it('counts when the browser had the page already', () => {
    const counter = count([{ uri: '/' }, { uri: '/sign-up', status: 304, referrer: own('/') }]);
    expect(figures(counter)).toEqual({ direct: [1, 1] });
  });

  it('is not one when the page was only loaded ahead, or sent the visitor on', () => {
    const counter = count([
      { uri: '/' },
      { uri: '/sign-up', fetch: 'cors empty', ahead: '1', referrer: own('/') },
      { uri: '/sign-up', status: 302, referrer: own('/') },
    ]);
    expect(figures(counter)).toEqual({ direct: [1, 0] });
  });

  it('is unknown, not zero, while the app declares no sign-up page', () => {
    // Declared while the counts wait: the later visits do not make the earlier ones known.
    expect(figures(count([{ signUp: '' }, { ip: '198.51.100.9' }]))).toEqual({
      direct: [2, null],
    });
    expect(figures(count([{ signUp: '' }, { signUp: '', uri: '/sign-up' }]))).toEqual({
      direct: [1, null],
    });
  });
});

describe('names of sources', () => {
  const from = (r: Partial<LoggedRequest>) => Object.keys(figures(count([r])))[0];

  it('are hosts without www, and a campaign before its site', () => {
    expect(from({ referrer: 'https://WWW.News.example./a/b?c=d' })).toBe('referrer:news.example');
    expect(from({ referrer: 'android-app://com.example.reader/' })).toBe(
      'referrer:com.example.reader',
    );
    expect(from({ referrer: 'https://news.example/', uri: '/?utm_campaign=Spring Launch' })).toBe(
      'campaign:spring-launch',
    );
    expect(from({ uri: '/?utm_source=newsletter' })).toBe('campaign:newsletter');
    expect(from({ uri: '/?token=abc&ref=dana' })).toBe('direct');
  });

  it('are not kept when they could name a person or one machine', () => {
    for (const tag of [
      'dana@visitor.example',
      '4915112345678',
      '9f86d081884c7d659a2feaa0c55ad015',
      'u8x2k9q4m1z7p5w3',
      '3f2b8c1e-5d6a-4b7c',
      'a'.repeat(65),
    ]) {
      expect(from({ uri: `/?utm_campaign=${encodeURIComponent(tag)}` }), tag).toBe('other');
    }
    for (const site of ['http://203.0.113.5/', 'http://[2001:db8::1]/', 'http://danas-laptop/']) {
      expect(from({ referrer: site }), site).toBe('other');
    }
  });

  it('are bounded, whatever strangers send', () => {
    const counter = count(
      Array.from({ length: MAX_NAMES + 20 }, (_, i) => ({
        ...{ ip: `10.0.${i >> 8}.${i & 255}`, referrer: `https://s${i}.example/` },
      })),
    );
    const sources = figures(counter);
    expect(Object.keys(sources)).toHaveLength(MAX_NAMES + 1);
    expect(sources.other).toEqual([20, 0]);
  });
});

it('keeps the first part of a landing page only', () => {
  const pages = ['/', '/Prices/', '/reset/abc123', '/u8x2k9q4m1z7p5w3', '/%F0%9F%98%80'];
  expect(pages.map(landingPage)).toEqual(['/', '/prices', '/reset/*', '', '']);
});

it('leaves out crawlers and every check of the Hub, by what they call themselves', () => {
  for (const agent of [
    LIVE_SITE_USER_AGENT,
    HEALTH_CHECK_USER_AGENT,
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
    'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'curl/8.9.1',
    '',
  ]) {
    expect(isProgram(agent), agent).toBe(true);
  }
  expect(isProgram(FIREFOX)).toBe(false);
});

describe('the source of a visit when there are too many names', () => {
  const from = (i: number) => ({
    ...{ ip: `10.0.${i >> 8}.${i & 255}`, uri: `/?utm_campaign=source-${i}` },
  });
  const signUp = (i: number) => ({ ...from(i), uri: '/sign-up', referrer: own('/') });
  const fill = (counter: ReturnType<typeof createVisitCounter>, first: number, at: number) => {
    for (let i = first; i < first + MAX_NAMES; i++) counter.line(logLine(APP, { at, ...from(i) }));
  };

  it('stays Other for a visit that was counted there, also after the counts were taken', () => {
    const counter = createVisitCounter();
    fill(counter, 0, T);
    counter.line(logLine(APP, { at: T, ...from(MAX_NAMES) }));
    expect(figures(counter).other).toEqual([1, 0]);
    counter.take();
    counter.line(logLine(APP, { at: T + MINUTE, ...signUp(MAX_NAMES) }));
    expect(figures(counter)).toEqual({ other: [0, 1] });
  });

  it('stays the named one when other names fill the next counts', () => {
    const counter = createVisitCounter();
    counter.line(logLine(APP, { at: T, ...from(0) }));
    counter.take();
    fill(counter, 1, T + MINUTE);
    counter.line(logLine(APP, { at: T + 2 * MINUTE, ...signUp(0) }));
    expect(figures(counter)['campaign:source-0']).toEqual([0, 1]);
    expect(figures(counter)).not.toHaveProperty('other');
  });
});

describe('the counts on the disk of the edge', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), 'visits-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const batch = () => VisitBatchSchema.parse(JSON.parse(readFileSync(`${dir}/batch.json`, 'utf8')));
  const visits = () => batch().sources.reduce((n, s) => n + s.visits, 0);
  /** What `edge-visits.sh` does once the Hub has the batch. */
  const sent = () => rmSync(`${dir}/batch.json`);

  it('hold nothing that says who a visitor was', () => {
    const counter = createVisitCounter();
    const outbox = createOutbox(dir, counter);
    const lines = visitLog(APP, DAYS);
    lines.slice(0, 20).forEach(counter.line);
    outbox.tick(0);
    lines.slice(20).forEach(counter.line);
    outbox.tick(MINUTE);
    const written = readdirSync(dir).map((f) => readFileSync(path.join(dir, f), 'utf8'));
    expect(written).toHaveLength(2);
    for (const trace of [...VISITOR_TRACES, '198.51.100.', 'Chrome', 'Safari', '/t/812']) {
      expect(written.join('\n')).not.toContain(trace);
    }
  });

  it('wait behind a batch the Hub has not taken, and then go in one', () => {
    const counter = createVisitCounter();
    const outbox = createOutbox(dir, counter);
    const visit = (n: number) => counter.line(logLine(APP, { at: T + n, ip: `10.0.0.${n}` }));
    visit(1);
    outbox.tick(0);
    const first = batch();
    expect(visits()).toBe(1);
    for (let n = 2; n <= 5; n++) {
      visit(n);
      outbox.tick(n * BATCH_EVERY_MS);
    }
    expect(batch()).toEqual(first);
    sent();
    outbox.tick(6 * BATCH_EVERY_MS);
    expect(visits()).toBe(4);
    expect(batch().id).not.toBe(first.id);
    sent();
    // Without visits too, so that the Hub knows that counting goes on.
    outbox.tick(6 * BATCH_EVERY_MS + MINUTE);
    expect(existsSync(`${dir}/batch.json`)).toBe(false);
    outbox.tick(7 * BATCH_EVERY_MS);
    expect(batch().sources).toEqual([]);
  });

  it.each(['state.json', 'batch.json'])('are kept when %s cannot be written', (name) => {
    const counter = createVisitCounter();
    const outbox = createOutbox(dir, counter);
    counter.line(logLine(APP, { at: T }));
    // A folder in the place of the file it writes first.
    const blocked = path.join(dir, `${name}.new`);
    mkdirSync(blocked);
    for (const at of [0, MINUTE, BATCH_EVERY_MS]) {
      expect(() => outbox.tick(at)).toThrow();
      expect(existsSync(`${dir}/batch.json`)).toBe(false);
    }
    counter.line(logLine(APP, { at: T, ip: '10.0.0.9' }));
    rmSync(blocked, { recursive: true });
    outbox.tick(BATCH_EVERY_MS + MINUTE);
    const first = batch();
    expect(visits()).toBe(1);
    sent();
    outbox.tick(2 * BATCH_EVERY_MS + MINUTE);
    expect(batch().id).not.toBe(first.id);
    expect(visits()).toBe(1);
  });

  it('keep the id of a batch that was saved and not yet handed over', () => {
    const outbox = createOutbox(dir, count([{}]));
    const blocked = path.join(dir, 'batch.json.new');
    mkdirSync(blocked);
    expect(() => outbox.tick(0)).toThrow();
    const saved = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')).batch;
    rmSync(blocked, { recursive: true });
    outbox.tick(MINUTE);
    expect(batch()).toEqual(saved);
    expect(visits()).toBe(1);
  });

  it('survive a restart, and a batch keeps its id', () => {
    const before = createVisitCounter();
    const outbox = createOutbox(dir, before);
    before.line(logLine(APP, { at: T }));
    outbox.tick(0);
    const first = batch();
    before.line(logLine(APP, { at: T, ip: '10.0.0.9' }));
    outbox.save();

    // The Hub has it, or it was never written. The counter cannot know which.
    sent();
    const after = createVisitCounter();
    const again = createOutbox(dir, after);
    expect(batch()).toEqual(first);
    expect(after.waiting().sources).toMatchObject([{ visits: 1 }]);
    sent();
    again.tick(BATCH_EVERY_MS);
    expect(batch().id).not.toBe(first.id);
    expect(visits()).toBe(1);
  });
});
