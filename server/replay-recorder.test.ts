/**
 * The recorder the replay setup copies into an app (`default-skills/rum-setup`), in a
 * browser made of fakes, and what the Hub answers to the address it runs on.
 */
import path from 'path';
import type supertest from 'supertest';
import { pathToFileURL } from 'url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import './test/setup.js';
import { mintRumClient } from './rum-clients-store.js';
import { createProject, getRequest } from './test/helpers.js';

const FILE = path.join(
  import.meta.dirname,
  'default-skills/rum-setup/references/replay-recorder.ts',
);
const endpoint = 'https://hub.example.com/api/replays';
const key = `rum_${'k'.repeat(43)}`;

let start: (options: object) => Promise<() => void>;
let listeners: Map<string, (event?: object) => void>;
let emit: (event: object) => void;
let recordOptions: Record<string, unknown> | null;
let policy: object;
let hubAnswers: () => number | Promise<number>;
const fetched = vi.fn();
const takeFullSnapshot = vi.fn();
const stopRecording = vi.fn();
const realFetch = globalThis.fetch;

beforeAll(async () => {
  ({ startReplayRecorder: start } = await import(/* @vite-ignore */ pathToFileURL(FILE).href));
});

beforeEach(() => {
  vi.useFakeTimers();
  listeners = new Map();
  recordOptions = null;
  policy = { sampleRate: null, continuous: false };
  hubAnswers = () => 200;
  fetched.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith('/config')) return { ok: true, json: async () => policy };
    // As browsers do.
    if (init.keepalive && Buffer.byteLength(init.body as string) > 64 * 1024) {
      throw new TypeError('Failed to fetch');
    }
    const status = await hubAnswers();
    return { ok: status < 300, status };
  });
  takeFullSnapshot.mockReset();
  stopRecording.mockReset();
  globalThis.fetch = fetched as never;
  page('shop.example-apps.com');
  vi.stubGlobal('navigator', {});
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function page(hostname: string, protocol = 'https:') {
  vi.stubGlobal('window', {
    location: { hostname, protocol, pathname: '/cart' },
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  });
}

const record = Object.assign(
  (options: { emit: typeof emit }) => {
    recordOptions = options;
    emit = options.emit;
    return stopRecording;
  },
  { takeFullSnapshot },
);
const run = () => start({ record, endpoint, key, testHosts: ['preview.example.com'] });
const snapshot = (bytes = 0) => {
  const timestamp = Date.now();
  emit({ type: 4, timestamp, data: { href: 'https://shop.example-apps.com/in?token=abc#x' } });
  emit({ type: 2, timestamp, data: { page: 'x'.repeat(bytes) } });
};
const sent = () =>
  fetched.mock.calls.slice(1).map(([url, init]) => ({
    url: url.split('?')[0],
    from: Number(new URL(url).searchParams.get('from') ?? -1),
    ...{ keepalive: init.keepalive, ...JSON.parse(init.body) },
  }));
/** Something the visitor did, with this much to record. */
const step = (n: number, bytes = 0) =>
  emit({ type: 3, timestamp: Date.now(), data: { n, more: 'x'.repeat(bytes) } });
const steps = (part: { events: Array<{ type: number; data: { n: number } }> }) =>
  part.events.filter((e) => e.type === 3).map((e) => e.data.n);
const settle = () => vi.advanceTimersByTimeAsync(0);
const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const MINUTE = 60_000;

it('sends the last minutes when something fails, and nothing before', async () => {
  await run();
  for (let minute = 0; minute < 10; minute++) {
    snapshot();
    emit({ type: 3, timestamp: Date.now(), data: { minute } });
    await vi.advanceTimersByTimeAsync(60_000);
  }
  expect(sent()).toEqual([]);
  listeners.get('error')!();
  listeners.get('unhandledrejection')!();
  // A page that fails again and again sends one recording in half a minute.
  expect(sent()).toHaveLength(1);
  const [{ url, events, meta }] = sent();
  expect(url).toBe(endpoint);
  expect(meta).toEqual({ page: '/cart' });
  expect(events[0]).toMatchObject({ type: 4, data: { href: 'https://shop.example-apps.com/in' } });
  expect(events[1].type).toBe(2);
  const span = Date.now() - events[0].timestamp;
  expect(span).toBeGreaterThanOrEqual(3 * 60_000);
  expect(span).toBeLessThanOrEqual(5 * 60_000);
});

it('masks all text and inputs, and sends no cookie with any request', async () => {
  await run();
  expect(recordOptions).toMatchObject({ maskAllInputs: true, maskTextSelector: '*' });
  snapshot();
  listeners.get('error')!();
  expect(fetched).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetched.mock.calls) {
    expect(url.startsWith(endpoint)).toBe(true);
    expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(init.headers['X-RUM-Token']).toBe(key);
  }
});

it.each([
  ['in a preview', () => page('s1.preview.example.com')],
  ['on a developer machine', () => page('localhost', 'http:')],
  ['for Global Privacy Control', () => vi.stubGlobal('navigator', { globalPrivacyControl: true })],
  ['for Do Not Track', () => vi.stubGlobal('navigator', { doNotTrack: '1' })],
])('records nothing and calls nobody %s', async (_name, set) => {
  set();
  await run();
  expect(fetched).not.toHaveBeenCalled();
  expect(recordOptions).toBeNull();
});

it.each([
  ['the project turned it off', async () => ({ ok: true, json: async () => ({ sampleRate: 0 }) })],
  ['its key was revoked', async () => ({ ok: false, status: 401 })],
  [
    'the Hub is away',
    async () => {
      throw new TypeError('Failed to fetch');
    },
  ],
])('leaves the page alone when %s', async (_name, answer) => {
  fetched.mockImplementation(answer);
  await run();
  expect(recordOptions).toBeNull();
});

describe('sampling in two steps', () => {
  const recordsAt = async (draw: number, rates: object) => {
    recordOptions = null;
    policy = { ...rates };
    vi.spyOn(Math, 'random').mockReturnValue(draw);
    await run();
    vi.mocked(Math.random).mockRestore();
    return recordOptions !== null;
  };

  it('goes by the rate both steps come to, before the plain one', async () => {
    expect(await recordsAt(0, { sampleRate: 1, effectiveReplaySampleRate: 0 })).toBe(false);
    expect(await recordsAt(0.19, { sampleRate: 0, effectiveReplaySampleRate: 0.2 })).toBe(true);
    expect(await recordsAt(0.2, { sampleRate: 1, effectiveReplaySampleRate: 0.2 })).toBe(false);
  });

  it('goes by the plain rate without it, and records when none is set', async () => {
    expect(await recordsAt(0.4, { sampleRate: 0.5, effectiveReplaySampleRate: null })).toBe(true);
    expect(await recordsAt(0.5, { sampleRate: 0.5, effectiveReplaySampleRate: null })).toBe(false);
    expect(await recordsAt(0.99, { sampleRate: null })).toBe(true);
  });
});

it('sends a failure again when the Hub was busy, and leaves out what is too large', async () => {
  await run();
  snapshot(4.5 * 1024 * 1024);
  await passes(MINUTE);
  snapshot(4.5 * 1024 * 1024);
  await passes(MINUTE);
  snapshot(4.5 * 1024 * 1024);
  hubAnswers = () => 503;
  listeners.get('error')!();
  await settle();
  hubAnswers = () => 200;
  await passes(MINUTE);
  listeners.get('error')!();
  await settle();
  listeners.get('error')!();
  expect(sent()).toHaveLength(2);
  for (const { events, keepalive } of sent()) {
    expect(events.filter((e: { type: number }) => e.type === 2)).toHaveLength(2);
    expect(keepalive).toBe(false);
  }
});

describe('a page that fails again and again', () => {
  const fails = async (times: number, everyMs: number) => {
    for (let n = 0; n < times; n++) {
      listeners.get(n % 2 ? 'unhandledrejection' : 'error')?.();
      await passes(everyMs);
    }
  };

  it.each([0, 429, 503])('waits longer after each answer of %s', async (status) => {
    await run();
    snapshot();
    hubAnswers = () => {
      if (!status) throw new TypeError('Failed to fetch');
      return status;
    };
    await fails(10, 0);
    expect(sent()).toHaveLength(1);
    await fails(3600, 1000);
    // After half a minute, then 1, 2, 4, 8, 16 and 32.
    expect(sent().length).toBeLessThanOrEqual(8);
    expect(stopRecording).not.toHaveBeenCalled();
    hubAnswers = () => 200;
    await fails(40, MINUTE);
    const before = sent().length;
    await fails(4, 31_000);
    expect(sent()).toHaveLength(before + 4);
  });

  it.each([401, 403])('stops at once after a %s', async (status) => {
    await run();
    snapshot();
    hubAnswers = () => status;
    await fails(10, MINUTE);
    expect(sent()).toHaveLength(1);
    expect(stopRecording).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('stops after three refusals in a row', async () => {
    await run();
    snapshot();
    hubAnswers = () => 413;
    await fails(60, MINUTE);
    expect(sent()).toHaveLength(3);
    expect(stopRecording).toHaveBeenCalledTimes(1);
  });
});

describe('with continuous recording turned on for the project', () => {
  beforeEach(() => {
    policy = { sampleRate: 1, continuous: true, flushIntervalMs: 5 * MINUTE };
  });

  it('has a page larger than 64 KiB stored while it is open, and the end of a short visit', async () => {
    await run();
    snapshot(200 * 1024);
    await settle();
    step(1);
    await passes(5000);
    step(2);
    listeners.get('pagehide')!({ persisted: false });
    await settle();
    const [opening, end] = sent();
    expect(opening).toMatchObject({ keepalive: false, events: [{ type: 4 }, { type: 2 }] });
    expect(end).toMatchObject({ keepalive: true, url: opening!.url });
    expect(steps(end!)).toEqual([1, 2]);
    expect(opening!.url).toMatch(/\/api\/replays\/[0-9a-f-]{36}\/events$/);
    for (const { type } of fetched.mock.settledResults) expect(type).toBe('fulfilled');
  });

  it('keeps what it sends when the page is left inside what browsers allow', async () => {
    await run();
    snapshot();
    await settle();
    for (let n = 0; n < 10; n++) step(n, 9000);
    listeners.get('pagehide')!({ persisted: false });
    await settle();
    const last = fetched.mock.calls.at(-1)![1];
    expect(Buffer.byteLength(last.body)).toBeLessThanOrEqual(60 * 1024);
    // The beginning, since a replay cannot skip events.
    expect(steps(sent().at(-1)!)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('sends one request when it is left, which stands for one on its way too', async () => {
    await run();
    snapshot();
    await settle();
    hubAnswers = () => new Promise(() => {});
    step(1, 10 * 1024);
    vi.stubGlobal('document', { ...document, visibilityState: 'hidden' });
    listeners.get('visibilitychange')!();
    for (let n = 2; n < 6; n++) step(n, 10 * 1024);
    listeners.get('pagehide')!({ persisted: false });
    const [, onItsWay, end, ...more] = sent();
    expect(more).toEqual([]);
    // Whichever of the two arrives, first or alone, nothing before it is missing.
    expect([onItsWay!.from, end!.from]).toEqual([2, 2]);
    expect([steps(onItsWay!), steps(end!)]).toEqual([[1], [1, 2, 3, 4]]);
    const together = fetched.mock.calls.slice(-2).map(([, init]) => Buffer.byteLength(init.body));
    expect(together[0]! + together[1]!).toBeLessThanOrEqual(64 * 1024);
  });

  it('sends nothing more when what is on its way leaves no room for anything new', async () => {
    await run();
    snapshot();
    await settle();
    hubAnswers = () => new Promise(() => {});
    step(1, 40 * 1024);
    vi.stubGlobal('document', { ...document, visibilityState: 'hidden' });
    listeners.get('visibilitychange')!();
    step(2);
    listeners.get('pagehide')!({ persisted: false });
    expect(sent()).toHaveLength(2);
  });

  it('sends a lot of activity before its time, at most once a minute', async () => {
    await run();
    snapshot();
    await settle();
    for (let second = 1; second <= 120; second++) {
      await passes(1000);
      step(second, 2000);
    }
    await settle();
    expect(sent()).toHaveLength(3);
    expect(sent().flatMap(steps)).toEqual(Array.from({ length: 120 }, (_, n) => n + 1));
  });

  it.each([0, 429, 503])('loses nothing while the Hub answers %s', async (status) => {
    await run();
    hubAnswers = () => {
      if (!status) throw new TypeError('Failed to fetch');
      return status;
    };
    snapshot(100 * 1024);
    await settle();
    step(1);
    hubAnswers = () => 200;
    await passes(5 * MINUTE);
    const [lost, again] = sent();
    expect(again).toMatchObject({ url: lost!.url, from: 0 });
    expect(again!.events.map((e: { type: number }) => e.type)).toEqual([4, 2, 3]);
    expect(sent()).toHaveLength(2);
    expect(takeFullSnapshot).not.toHaveBeenCalled();
  });

  it('sends what had no answer again when the page is left, with the rest behind it', async () => {
    await run();
    snapshot();
    await settle();
    hubAnswers = () => 503;
    step(1);
    vi.stubGlobal('document', { ...document, visibilityState: 'hidden' });
    listeners.get('visibilitychange')!();
    await settle();
    step(2);
    listeners.get('pagehide')!({ persisted: false });
    expect(sent().map((s) => `${s.from}: ${steps(s)}`)).toEqual(['0: ', '2: 1', '2: 1,2']);
  });

  it.each([400, 409, 413])('goes on in a new recording after a %s', async (status) => {
    await run();
    hubAnswers = () => status;
    snapshot();
    await settle();
    expect(takeFullSnapshot).toHaveBeenCalledTimes(1);
    hubAnswers = () => 200;
    snapshot();
    await settle();
    const [first, second] = sent();
    expect(second!.url).not.toBe(first!.url);
  });

  describe('does not go on for ever', () => {
    /** As rrweb does: the new snapshot arrives before the call returns. */
    const capturesAgain = (bytes = 0) => takeFullSnapshot.mockImplementation(() => snapshot(bytes));

    it.each([true, false])(
      'capturing a page that is too large, continuous: %s',
      async (continuous) => {
        policy = { continuous };
        await run();
        capturesAgain(13 * 1024 * 1024);
        snapshot(13 * 1024 * 1024);
        await passes(10 * MINUTE);
        expect(takeFullSnapshot).not.toHaveBeenCalled();
        expect(stopRecording).toHaveBeenCalledTimes(1);
        expect(listeners.size).toBe(0);
        expect(sent()).toEqual([]);
      },
    );

    it('also when the page was too large from the start', async () => {
      const large = Object.assign(
        (options: { emit: typeof emit }) => {
          options.emit({ type: 2, timestamp: 1, data: 'x'.repeat(6 * 1024 * 1024) });
          return stopRecording;
        },
        { takeFullSnapshot },
      );
      await start({ record: large, endpoint, key, testHosts: [] });
      expect(stopRecording).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);
    });

    it.each([400, 409, 413])(
      'beginning anew while each recording is refused with %s',
      async (status) => {
        await run();
        capturesAgain();
        hubAnswers = () => status;
        snapshot();
        await passes(10 * MINUTE);
        expect(sent()).toHaveLength(3);
        expect(takeFullSnapshot).toHaveBeenCalledTimes(2);
        expect(stopRecording).toHaveBeenCalledTimes(1);
      },
    );

    it('but goes on when only later parts are refused, since the recordings are full', async () => {
      await run();
      capturesAgain();
      hubAnswers = () => (sent().at(-1)!.from === 0 ? 200 : 413);
      snapshot();
      for (let n = 0; n < 12; n++) {
        await passes(5 * MINUTE);
        step(n);
      }
      expect(takeFullSnapshot.mock.calls.length).toBeGreaterThan(3);
      expect(stopRecording).not.toHaveBeenCalled();
    });

    it.each([
      ['many events have', true, 12_000, 0],
      ['large events have', true, 14, 1024 * 1024],
      ['many events have, waiting for a failure,', false, 12_000, 0],
    ])(
      'nesting one capture in another when %s piled up',
      async (_name, continuous, count, bytes) => {
        policy = { continuous };
        await run();
        hubAnswers = () => 503;
        snapshot();
        await settle();
        let inEvent = false;
        const nested: boolean[] = [];
        takeFullSnapshot.mockImplementation(() => {
          nested.push(inEvent);
          inEvent = true;
          snapshot(1024 * 1024);
          inEvent = false;
        });
        for (let n = 0; n < count; n++) {
          inEvent = true;
          step(n, bytes);
          inEvent = false;
        }
        await passes(1000);
        expect(nested).toEqual([false]);
        expect(stopRecording).not.toHaveBeenCalled();
      },
    );

    it('when the page has grown too large by the time its recording is full', async () => {
      await run();
      snapshot();
      await settle();
      capturesAgain(13 * 1024 * 1024);
      hubAnswers = () => 413;
      step(1);
      await passes(5 * MINUTE);
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1);
      expect(stopRecording).toHaveBeenCalledTimes(1);
    });

    it('uploading a large part again and again on a bad connection', async () => {
      await run();
      hubAnswers = () => 503;
      snapshot(1024 * 1024);
      for (let second = 0; second < 3600; second += 10) {
        await passes(10_000);
        step(second);
      }
      // After 1, 2, 4, 8 and then every 16 minutes.
      expect(sent().length).toBeLessThanOrEqual(8);
      expect(sent().length).toBeGreaterThan(4);
    });
  });

  it('stops when its key was revoked', async () => {
    await run();
    hubAnswers = () => 401;
    snapshot();
    await settle();
    expect(stopRecording).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('never sends more events in a part than the Hub takes', async () => {
    await run();
    hubAnswers = () => 503;
    snapshot();
    for (let n = 0; n < 25_000; n++) step(n);
    await passes(5 * MINUTE);
    for (const { events } of sent()) expect(events.length).toBeLessThanOrEqual(10_000);
    expect(takeFullSnapshot).toHaveBeenCalled();
  });

  it('goes on after the page came back from the back button', async () => {
    await run();
    snapshot();
    await settle();
    step(1);
    listeners.get('pagehide')!({ persisted: true });
    await settle();
    step(2);
    await passes(5 * MINUTE);
    expect(sent().slice(1).map(steps)).toEqual([[1], [2]]);
  });
});

it('stops when asked to', async () => {
  const stop = await run();
  stop();
  expect(stopRecording).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
});

describe('the Hub, asked by the page of an app', () => {
  let request: supertest.Agent;
  beforeAll(async () => {
    vi.useRealTimers();
    request = await getRequest();
  }, 60_000);
  beforeEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    globalThis.fetch = realFetch;
  });

  it('answers any site, without cookies and without allowing them', async () => {
    const origin = 'https://shop.example-apps.com';
    const answers = [
      await request.options('/api/replays').set('Origin', origin),
      await request.get('/api/replays/config').set('Origin', origin),
      await request.post('/api/replays').set('Origin', origin).send({}),
    ];
    for (const { headers } of answers) {
      expect(headers['access-control-allow-origin']).toBe('*');
      expect(headers['access-control-allow-credentials']).toBeUndefined();
      expect(headers['set-cookie']).toBeUndefined();
    }
  });

  it('stores a visit once when an answer is lost after the part was stored', async () => {
    const project = await createProject({ cwd: '/tmp' });
    const { token } = mintRumClient(project.id as string, 'app');
    page('shop.example-apps.com');
    vi.stubGlobal('navigator', {});
    policy = { continuous: true };
    let lose = 1;
    fetched.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/config')) return { ok: true, json: async () => policy };
      const res = await request
        .post(url.slice('https://hub.example.com'.length))
        .set('X-RUM-Token', token)
        .send(JSON.parse(init.body as string));
      if (lose-- > 0) throw new TypeError('Failed to fetch');
      return { ok: res.status < 300, status: res.status };
    });
    globalThis.fetch = fetched as never;
    await start({ record, endpoint, key: token, testHosts: [] });
    vi.stubGlobal('document', { ...document, visibilityState: 'hidden' });
    const stored = async (): Promise<number[]> => {
      const { body } = await request.get(new URL(fetched.mock.calls[1]![0]).pathname);
      return (body.events ?? []).map(
        (e: { type: number; data: { n?: number } }) => e.data.n ?? e.type,
      );
    };
    /** Hide the page, which sends what waits, until this much is stored. */
    const hiddenUntil = (events: number[]) =>
      vi.waitFor(async () => {
        listeners.get('visibilitychange')!();
        expect(await stored()).toEqual(events);
      });
    snapshot();
    await vi.waitFor(async () => expect(await stored()).toEqual([4, 2]));
    step(10);
    await hiddenUntil([4, 2, 10]);
    lose = 1;
    step(11);
    await hiddenUntil([4, 2, 10, 11]);
    step(12);
    await hiddenUntil([4, 2, 10, 11, 12]);
    const times = (from: number) => sent().filter((s) => s.from === from).length;
    expect([times(0), times(3)]).toEqual([2, 2]);
  });

  it.each([false, true])(
    'stores the end of a visit whole when the last request arrives first: %s',
    async (lastFirst) => {
      const project = await createProject({ cwd: '/tmp' });
      const { token } = mintRumClient(project.id as string, 'app');
      page('shop.example-apps.com');
      vi.stubGlobal('navigator', {});
      policy = { continuous: true };
      const waiting: Array<() => Promise<{ status: number }>> = [];
      let hold = false;
      fetched.mockImplementation(async (url: string, init: RequestInit) => {
        if (url.endsWith('/config')) return { ok: true, json: async () => policy };
        const deliver = async () =>
          request
            .post(url.slice('https://hub.example.com'.length))
            .set('X-RUM-Token', token)
            .send(JSON.parse(init.body as string));
        if (!hold) return deliver();
        waiting.push(deliver);
        return new Promise(() => {});
      });
      globalThis.fetch = fetched as never;
      await start({ record, endpoint, key: token, testHosts: [] });
      vi.stubGlobal('document', { ...document, visibilityState: 'hidden' });
      const stored = async () => {
        const { body } = await request.get(new URL(fetched.mock.calls[1]![0]).pathname);
        return (body.events ?? []).map(
          (e: { type: number; data: { n?: number } }) => e.data.n ?? e.type,
        );
      };
      snapshot();
      await vi.waitFor(async () => expect(await stored()).toEqual([4, 2]));
      hold = true;
      step(10);
      await vi.waitFor(() => {
        listeners.get('visibilitychange')!();
        expect(waiting).toHaveLength(1);
      });
      step(11);
      listeners.get('pagehide')!({ persisted: false });
      expect(waiting).toHaveLength(2);
      for (const deliver of lastFirst ? waiting.reverse() : waiting) {
        expect((await deliver()).status).toBe(200);
      }
      expect(await stored()).toEqual([4, 2, 10, 11]);
    },
  );
});
