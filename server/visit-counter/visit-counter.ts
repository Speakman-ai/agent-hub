/**
 * Counts visits and sign-ups per source from the request lines of the production edge.
 * It runs on the edge and hands out counts only (`counter-main.ts`); the preview fixture
 * and the tests feed it a made-up log.
 *
 * A visit begins when somebody opens a page from outside the app. To tell that a later
 * request is of the same visit it keeps, in memory, a keyed hash of the address, the
 * browser name and the app. The key is random, never leaves this module and is replaced
 * at midnight UTC, when all hashes go too. A hash goes earlier, {@link VISIT_MS} after
 * the last request of its visit. So no two days can be joined, and a visit that goes on
 * over midnight is counted on the day it began, without what it did afterwards.
 */
import { createHmac, randomBytes } from 'node:crypto';
import {
  isProgram,
  landingPage,
  pagePath,
  referrerHost,
  sourceOf,
  type Source,
} from './visit-rules.js';
import { BATCH_ROWS, type LandingCount, type SourceCount } from './visit-wire.js';

export const VISIT_MS = 30 * 60_000;
/** Visits remembered at once, over all apps. The longest idle ones go first. */
export const MAX_VISITS = 200_000;
/** Names of sources, and of landing pages, kept per app and day until they are handed out. */
export const MAX_NAMES = 500;

/** A line of the edge's visit stream (`visitFields` in `production-edge-config.ts`). */
interface RequestLine {
  ts: string;
  status: number;
  org: string;
  project: string;
  uri: string;
  referrer: string;
  /** `User-Agent`. */
  agent: string;
  /** `Sec-Fetch-Mode` and `Sec-Fetch-Dest`. */
  mode: string;
  dest: string;
  /** Each says that a browser loads something nobody opened yet. */
  sec_purpose: string;
  purpose: string;
  next_prefetch: string;
  /** Every hostname of the app, with spaces between them. */
  hosts: string;
  sign_up: string;
  /** The edge sent the visitor on to another address of the app. */
  sent_on: string;
  request: { method: string; host: string; remote_ip: string };
}

interface Visit {
  seen: number;
  source: Source;
  signedUp: boolean;
}

export interface Counts {
  sources: SourceCount[];
  landings: LandingCount[];
}

export interface VisitCounter {
  /** One line of the log. Anything else is ignored. */
  line: (text: string) => void;
  /** Forget visits that are over. */
  tick: (now: number) => void;
  /** The counts since the last call, at most {@link BATCH_ROWS} of each kind. */
  take: () => Counts;
  /** Put counts back, as after a restart. */
  restore: (counts: Counts) => void;
  /** Counts that were not taken. They stay. */
  waiting: () => Counts;
  /** Visits remembered now. */
  readonly remembered: number;
}

/** Unknown for some of the visits is unknown for the sum. */
const add = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : a + b;

const headOf = <T>(rows: Map<string, T>): T[] => {
  const taken = [...rows].slice(0, BATCH_ROWS);
  for (const [key] of taken) rows.delete(key);
  return taken.map(([, row]) => row);
};

export function createVisitCounter(): VisitCounter {
  let today = '';
  let key = randomBytes(32);
  /** By hash, the longest idle first. */
  const visits = new Map<string, Visit>();
  const sources = new Map<string, SourceCount>();
  const landings = new Map<string, LandingCount>();
  /** Names in use per app and day. */
  const names = new Map<string, number>();

  const turnTo = (day: string) => {
    if (day <= today) return;
    today = day;
    key = randomBytes(32);
    visits.clear();
  };
  const forget = (now: number) => {
    for (const [hash, visit] of visits) {
      if (now - visit.seen < VISIT_MS && visits.size <= MAX_VISITS) return;
      visits.delete(hash);
    }
  };
  /** False when the app has too many names for a new one. */
  const hasRoom = (group: string): boolean => {
    const used = names.get(group) ?? 0;
    if (used >= MAX_NAMES) return false;
    names.set(group, used + 1);
    return true;
  };

  /**
   * Gives the source it was counted under: a landing whose name is one too many goes to
   * Other. What has its source already keeps it, so a sign-up never leaves its landing.
   */
  function countSource(row: SourceCount, isLanding = false): Source {
    const group = JSON.stringify(['source', row.org, row.project, row.day]);
    const id = (r: SourceCount) => JSON.stringify([group, r.kind, r.name]);
    let known = sources.get(id(row));
    if (!known && row.name && !hasRoom(group) && isLanding) {
      row = { ...row, kind: 'other', name: '' };
      known = sources.get(id(row));
    }
    if (known) {
      known.visits += row.visits;
      known.signUps = add(known.signUps, row.signUps);
    } else {
      sources.set(id(row), { ...row });
    }
    return { kind: row.kind, name: row.name };
  }

  function countLanding(row: LandingCount): void {
    const group = JSON.stringify(['landing', row.org, row.project, row.day]);
    const id = (r: LandingCount) => JSON.stringify([group, r.page]);
    let known = landings.get(id(row));
    if (!known && row.page && !hasRoom(group)) {
      row = { ...row, page: '' };
      known = landings.get(id(row));
    }
    if (!known) return void landings.set(id(row), { ...row });
    known.visits += row.visits;
  }

  function count(l: RequestLine): void {
    const at = Date.parse(l.ts);
    if (!l.org || !l.project || !Number.isFinite(at)) return;
    if (l.status >= 400 || l.sent_on || isProgram(l.agent ?? '')) return;
    if (l.sec_purpose || l.purpose || l.next_prefetch) return;
    turnTo(new Date(at).toISOString().slice(0, 10));
    forget(at);

    const url = new URL(l.uri, 'https://app.invalid');
    const from = referrerHost(l.referrer ?? '');
    const within = from !== null && [l.request.host, ...(l.hosts ?? '').split(' ')].includes(from);
    const opened = l.request.method === 'GET' && l.mode === 'navigate' && l.dest === 'document';
    const hash = createHmac('sha256', key)
      .update(JSON.stringify([l.org, l.project, l.request.remote_ip, l.agent]))
      .digest('base64');
    const app = { org: l.org, project: l.project, day: today };
    const signUpPage = l.sign_up ? pagePath(l.sign_up) : null;

    let visit = visits.get(hash);
    if (!visit) {
      if (!opened || within) return;
      const landing = { ...sourceOf(from, url.searchParams), visits: 1 };
      const source = countSource({ ...app, ...landing, signUps: signUpPage ? 0 : null }, true);
      visit = { seen: at, source, signedUp: false };
      countLanding({ ...app, page: landingPage(url.pathname), visits: 1 });
    }
    visit.seen = at;
    visits.delete(hash);
    visits.set(hash, visit);

    // An app that changes pages in the browser asks for no page, but what the sign-up
    // page loads or sends names it as the referrer.
    // One that is sent on from there did not see it, as people who are signed in.
    const seen = l.status < 300 || l.status === 304;
    const reached =
      (opened && seen && pagePath(url.pathname) === signUpPage) ||
      (within && pagePath(new URL(l.referrer).pathname) === signUpPage);
    if (signUpPage && reached && !visit.signedUp) {
      visit.signedUp = true;
      countSource({ ...app, ...visit.source, visits: 0, signUps: 1 });
    }
  }

  return {
    line(text) {
      try {
        count(JSON.parse(text) as RequestLine);
      } catch {
        // Not a request line. Its text may name a visitor, so nothing is said of it.
      }
    },
    tick(now) {
      turnTo(new Date(now).toISOString().slice(0, 10));
      forget(now);
    },
    take() {
      const taken = { sources: headOf(sources), landings: headOf(landings) };
      if (sources.size === 0 && landings.size === 0) names.clear();
      return taken;
    },
    restore(counts) {
      counts.sources.forEach((row) => countSource(row));
      counts.landings.forEach(countLanding);
    },
    waiting: () => ({ sources: [...sources.values()], landings: [...landings.values()] }),
    get remembered() {
      return visits.size;
    },
  };
}
