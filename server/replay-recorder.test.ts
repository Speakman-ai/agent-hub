/**
 * The recorder the replay setup copies into an app (`default-skills/rum-setup`), in a
 * browser made of fakes, and what the Hub answers to the address it runs on.
 */
import path from 'path';
import type supertest from 'supertest';
import { pathToFileURL } from 'url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import './test/setup.js';
import { findProject } from './project-model.js';
import { mintRumClient } from './rum-clients-store.js';
import { autonomy } from './test/autonomy.js';
import { createProject, getRequest } from './test/helpers.js';

const FILE = path.join(
  import.meta.dirname,
  'default-skills/rum-setup/references/replay-recorder.ts',
);
const endpoint = 'https://hub.example.com/api/replays';
const key = `rum_${'k'.repeat(43)}`;

let start: (options: object) => Promise<() => void>;
type Clean = <T extends { type: number; data?: unknown }>(event: T) => T;
let createEventCleaner: () => Clean;
let clean: Clean;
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
  ({ startReplayRecorder: start, createEventCleaner } = await import(
    /* @vite-ignore */ pathToFileURL(FILE).href
  ));
});

beforeEach(() => {
  clean = createEventCleaner();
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

/** A page with a reset link, then a change of it, as rrweb 2 hands them out. */
const resetPage = () => [
  {
    type: 2,
    timestamp: Date.now(),
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [
          {
            type: 2,
            id: 2,
            tagName: 'a',
            attributes: { href: 'https://shop.example-apps.com/reset?token=secret' },
            childNodes: [{ type: 3, id: 3, textContent: '*****' }],
          },
        ],
      },
      initialOffset: { top: 0, left: 0 },
    },
  },
  {
    type: 3,
    timestamp: Date.now(),
    data: {
      source: 0,
      texts: [],
      removes: [],
      adds: [],
      attributes: [{ id: 2, attributes: { href: 'https://shop.example-apps.com/a#t=secret' } }],
    },
  },
];

/** What rrweb leaves unmasked with all masking turned on. */
const unmaskedForm = () => [
  {
    type: 3,
    timestamp: Date.now(),
    data: {
      ...{ source: 0, texts: [], removes: [] },
      adds: [
        {
          ...{ parentId: 2, nextId: null },
          node: {
            ...{ type: 2, id: 9, tagName: 'input', childNodes: [] },
            attributes: { type: 'hidden', value: 'secret', title: 'secret' },
          },
        },
        {
          ...{ parentId: 2, nextId: null },
          node: { type: 3, id: 10, textContent: 'secret', isShadow: true },
        },
      ],
      attributes: [{ id: 9, attributes: { value: 'secret' } }],
    },
  },
  {
    type: 3,
    timestamp: Date.now(),
    data: { source: 5, id: 9, text: 'secret', isChecked: false },
  },
];

/** What is sent of an attribute, which is the same in a snapshot and in a change. */
const attribute = (name: string, value: unknown) => {
  const attributes = { [name]: value };
  const element = { type: 2, id: 2, tagName: 'a', attributes, childNodes: [] };
  const mutation = (part: object) => ({
    type: 3,
    data: { source: 0, texts: [], removes: [], adds: [], attributes: [], ...part },
  });
  const root = { type: 0, id: 1, childNodes: [element] };
  const snapshotted = clean({ type: 2, data: { node: root } }).data.node;
  const changed = clean(mutation({ attributes: [{ id: 2, attributes }] })) as any;
  const added = clean(mutation({ adds: [{ parentId: 1, nextId: null, node: element }] })) as any;
  const all = [
    snapshotted.childNodes[0]!.attributes[name],
    changed.data.attributes[0].attributes[name],
    added.data.adds[0].node.attributes[name],
  ];
  expect(all[1]).toEqual(all[0]);
  expect(all[2]).toEqual(all[0]);
  return all[0];
};

describe('text and values in a recording', () => {
  const mutation = (part: object) => ({ type: 3, data: { source: 0, ...part } });
  const snapshotOf = (node: object) => ({ type: 2, data: { node } });
  const cleanMutation = (part: object) => clean(mutation(part)).data as any;

  it.each([
    ...['title', 'alt', 'aria-label', 'aria-description', 'placeholder', 'label', 'summary'],
    ...['content', 'data-email', 'data-props', 'data-src', 'hx-get', 'nonce', 'cite', 'data'],
    ...['ping', 'profile', 'rr_dataURL', 'text', 'x-of-an-app', 'xlink:title', 'ALT'],
  ])('are masked in %s, whatever they say', (name) => {
    expect(attribute(name, 'Jane Doe, 42')).toBe('**** **** **');
    expect(attribute(name, 'https://a.example/x?q')).toBe('*'.repeat(21));
    if (!name.startsWith('data-')) expect(attribute(name, 'open')).toBe('****');
  });

  it.each(['value', 'VALUE'])('are masked in %s of every element', (name) => {
    expect(attribute(name, 'tok en')).toBe('******');
    expect(attribute(name, 'true')).toBe('****');
    for (const odd of [42, true, { a: 'secret' }, ['secret']])
      expect(attribute(name, odd)).toBe('');
    // Removed by the page.
    expect(attribute(name, null)).toBe(null);
  });

  it.each([
    ['class', 'card md:w-1/2'],
    ['class', 'md:text-[#fff] [&_svg]:p-2 w-[50%] @container'],
    ['id', 'user-7'],
    ['xmlns', 'http://www.w3.org/2000/svg'],
    ['type', 'image/svg+xml'],
    ['media', '(min-width: 600px)'],
    ['values', '0%;50%'],
    ['color', '#fff'],
    ['name', 'csrf'],
    ['type', 'hidden'],
    ['aria-expanded', 'false'],
    ['data-state', 'open'],
    ['data-active', 'true'],
    ['data-v-7ba5bd90', ''],
    ['viewBox', '0 0 24 24'],
    ['d', 'M4 12l5 5L20 6'],
    ['stroke-width', '2'],
    ['rr_width', '10px'],
    ['rr_mediaState', 'paused'],
    ['checked', ''],
  ])('leave what the page looks like: %s="%s"', (name, value) => {
    expect(attribute(name, value)).toBe(value);
  });

  it('are masked in names too where they are not written as names are', () => {
    expect(attribute('id', 'a?b=c')).toBe('*****');
    expect(attribute('name', 'me@a.example')).toBe('*'.repeat(12));
    expect(attribute('class', 'a /x?secret b')).toBe('a ********* b');
    // Only names may have a colon: elsewhere it could begin an address.
    expect(attribute('values', 'data:text/plain,secret')).toBe('*'.repeat(22));
    expect(attribute('?secret', 'a')).toBe(undefined);
  });

  it('take no object for an attribute but changed styles', () => {
    expect(attribute('title', { a: 'secret' })).toBe('');
    expect(attribute('id', ['secret'])).toBe('');
  });

  it.each(['secret', 'on', 'https://a.example/x?secret'])('are masked in input: %s', (text) => {
    const event = { type: 3, data: { source: 5, id: 1, text, isChecked: true } };
    expect(clean(event).data).toEqual({ ...event.data, text: '*'.repeat(text.length) });
  });

  it('are masked in every kind of node but styles, at any depth', () => {
    const text = (more: object = {}) => ({ type: 3, id: 9, textContent: 'a secret', ...more });
    const element = (tagName: string, childNodes: object[], more: object = {}) => ({
      ...{ type: 2, id: 5, tagName, attributes: {}, childNodes },
      ...more,
    });
    const nodes = [
      element('p', [text()]),
      element('x-card', [text({ isShadow: true })], { isShadowHost: true }),
      element('iframe', [{ type: 0, id: 6, childNodes: [element('body', [text()])] }]),
      element('style', [text({ isShadow: true })]),
      element('script', [text()]),
      { type: 4, id: 7, textContent: 'a secret' },
      { type: 5, id: 7, textContent: 'a secret' },
      { type: 42, id: 7, textContent: 'a secret', isStyle: true },
      { textContent: 'a secret' },
      { type: 3, textContent: { a: 'secret' } },
    ];
    for (const node of nodes) {
      expect(JSON.stringify(clean(snapshotOf(node)))).not.toContain('secret');
      expect(JSON.stringify(cleanMutation({ adds: [{ parentId: 1, node }] }))).not.toContain(
        'secret',
      );
    }
    const { texts } = cleanMutation({ texts: [{ id: 1, value: 'a secret' }, { value: null }] });
    expect(texts).toEqual([{ id: 1, value: '* ******' }, { value: null }]);
  });

  it('leave styles that are added later, and only where they are', () => {
    const css = '.a{color:red;background:url(/x?secret)}';
    const cleanedCss = '.a{color:red;background:url("/x")}';
    const text = (id: number, more: object = {}) => ({ type: 3, id, textContent: css, ...more });
    const style = (id: number) => ({
      type: 2,
      id,
      tagName: 'style',
      attributes: {},
      childNodes: [],
    });
    const page = { type: 0, id: 1, childNodes: [{ ...style(2), childNodes: [text(3)] }] };
    expect((clean(snapshotOf(page)).data.node as any).childNodes[0].childNodes[0].textContent).toBe(
      cleanedCss,
    );
    const adds = [
      { parentId: 2, node: text(4) },
      { parentId: 8, node: style(5) },
      { parentId: 5, node: text(6) },
      { parentId: 8, node: text(7) },
      { parentId: 5, node: text(8, { isShadow: true }) },
    ];
    const once = clean(mutation({ adds }));
    const added = (once.data as any).adds.map((add: any) => add.node.textContent);
    const stars = css.replace(/\S/g, '*');
    expect(added).toEqual([cleanedCss, undefined, cleanedCss, stars, stars]);
    // Agent Hub gets the change in a request of its own, without the page before it.
    expect(createEventCleaner()(once)).toEqual(once);
    // A new page has numbers of its own.
    clean(snapshotOf({ type: 0, id: 1, childNodes: [] }));
    expect(cleanMutation({ adds: [adds[0]] }).adds[0].node.textContent).toBe(stars);
  });
});

describe('addresses in a recording', () => {
  it('are cleaned before anything is sent, on a failure and continuously', async () => {
    for (const continuous of [false, true]) {
      fetched.mockClear();
      policy = { continuous };
      await run();
      for (const event of resetPage()) emit(event);
      if (!continuous) listeners.get('error')!();
      await settle();
      expect(sent()).toHaveLength(1);
      expect(sent()[0]!.events).toHaveLength(2);
      const body = JSON.stringify(sent());
      expect(body).not.toContain('secret');
      expect(body).toContain('https://shop.example-apps.com/reset"');
    }
  });

  const PLACES = (
    'action formaction href poster src usemap background xlink:href xml:base rr_src ' +
    'imagesrcset srcset'
  ).split(' ');

  /** An address as it is written, and what is recorded of it. */
  const PLAIN = [
    ['https://a.example/x/y.png', 'https://a.example/x/y.png'],
    ['http://a.example:8080/x', 'http://a.example:8080/x'],
    ['https://a.example/x?SECRET', 'https://a.example/x'],
    ['https://a.example/x#SECRET', 'https://a.example/x'],
    ['https://SECRET@a.example/x', 'https://a.example/x'],
    ['https://user:SECRET@a.example/x?SECRET#SECRET', 'https://a.example/x'],
    // A delimiter that is encoded does not end the password.
    ['https://user:SECRET%23suffix@example.com/image.png', 'https://example.com/image.png'],
    ['https://user:SECRET%3Fsuffix@example.com/image.png', 'https://example.com/image.png'],
    ['https://user:SECRET%2Fsuffix@example.com/image.png', 'https://example.com/image.png'],
    ['https://user:SECRET%40suffix@example.com/image.png', 'https://example.com/image.png'],
    ['//user:SECRET@a.example/x', 'https://a.example/x'],
    // Relative to the page, in which case the path is all there is.
    ['/x?SECRET#SECRET', '/x'],
    ['y.png?SECRET', '/shop/y.png'],
    ['../y.png', '/y.png'],
    ['?SECRET', '/shop/cart'],
    ['#token=SECRET', '/shop/cart'],
    // Alone, this path would be read as another host.
    ['/a/..//assets.example/image.png?SECRET', 'https://shop.example//assets.example/image.png'],
  ];
  /** Replaced whatever is in it. */
  const OTHER = [
    'data:image/png;base64,SECRET',
    'data:image/svg+xml,<svg/>',
    'data:,',
    'blob:https://a.example/SECRET',
    'javascript:go("SECRET")',
    'mailto:SECRET@a.example',
    'tel:SECRET',
    'ftp://a.example/SECRET',
    'file:///SECRET',
    'made-up:SECRET',
    // No address at all.
    'https://',
    'https://a b.example/SECRET',
    'https://user%3ASECRET%40a.example/x',
    'http:user:SECRET@/x',
    // As browsers read them, these are the first one again.
    'da\nta:image/png;base64,SECRET',
    'data\n:image/png;base64,SECRET',
    '\x01 data:image/png;base64,SECRET',
  ];
  const NOTHING = 'about:blank';
  const onPage = () =>
    clean({
      type: 4,
      data: { href: 'https://shop.example/shop/cart?SECRET', width: 1, height: 1 },
    });

  it.each(PLAIN)('are recorded with host and path only: %s', (address, recorded) => {
    expect(onPage().data.href).toBe('https://shop.example/shop/cart');
    for (const name of PLACES) expect(attribute(name, address), name).toBe(recorded);
  });

  it.each(OTHER)('are replaced when they are no plain web address: %j', (address) => {
    onPage();
    for (const name of PLACES) {
      // A list has spaces between its addresses, so it is another list with these.
      if (name.endsWith('srcset') && /\s/.test(address)) {
        expect(attribute(name, address)).not.toContain('base64');
      } else expect(attribute(name, address), name).toBe(NOTHING);
    }
  });

  it('are recorded with all of their path, an address in it included', () => {
    const path = '/go/https%3A%2F%2Fa.example%2Fx%3Fy';
    expect(attribute('href', `https://b.example${path}?SECRET`)).toBe(`https://b.example${path}`);
  });

  it('are the same when Agent Hub cleans them again, with or without the page', () => {
    onPage();
    for (const [, recorded] of PLAIN) {
      for (const name of [...PLACES, 'fill']) {
        const once = attribute(name, name === 'fill' ? `url(${recorded})` : recorded) as string;
        clean = createEventCleaner();
        expect(attribute(name, once)).toBe(once);
      }
    }
    expect(attribute('src', NOTHING)).toBe(NOTHING);
    expect(attribute('src', '')).toBe('');
  });

  it.each([
    ['/a.png?s=1 1x, /b,c.png?s=2 2x', '/a.png 1x, /b,c.png 2x'],
    ['/a.png?s=1, /b.png?s=2 100w', '/a.png, /b.png 100w'],
    ['data:image/png;base64,SECRET 1x, /b.png 2x', 'about:blank 1x, /b.png 2x'],
    ['/a.png SECRET, /b.png 1x', '/a.png, /b.png 1x'],
    ['/a,?SECRET 1x, /b.png 2x', '/a%2C 1x, /b.png 2x'],
  ])('are recorded one by one in a list: %s', (list, recorded) => {
    for (const name of ['srcset', 'imagesrcset']) {
      expect(attribute(name, list)).toBe(recorded);
      expect(attribute(name, recorded)).toBe(recorded);
    }
  });

  /** Every way to write a reference in CSS, each around one address. */
  const REFERENCES: Array<[(address: string) => string, before: string, after: string]> = [
    [(a) => `url("${a}")`, 'url(', ')'],
    [(a) => `url( '${a}' )`, 'url( ', ' )'],
    [(a) => `URL("${a}")`, 'url(', ')'],
    [(a) => `url( ${a} )`, 'url(', ')'],
    [(a) => `u\\72l(${a})`, 'url(', ')'],
    [(a) => `src("${a}")`, 'src(', ')'],
    [(a) => `image-set("${a}" 1x)`, 'image-set(', ' 1x)'],
    [(a) => `-webkit-image-set(url("${a}") 1x)`, '-webkit-image-set(url(', ') 1x)'],
    [(a) => `\\69mage-set("${a}" 1x)`, '\\69mage-set(', ' 1x)'],
  ];
  const escapeAll = (text: string) =>
    text.replace(/[^\w]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);

  it.each(REFERENCES)('follow the same rule in styles: %s', (write, before, after) => {
    onPage();
    const check = (address: string, recorded: string) => {
      const value = write(address);
      const expected = `${before}"${recorded}"${after}`;
      const data = (type: number, content: object) => clean({ type, data: content }).data as any;
      const rule = `a{background:${value};color:#fff}`;
      const cleanRule = `a{background:${expected};color:#fff}`;
      expect(attribute('style', `background:${value}`)).toBe(`background:${expected}`);
      expect(attribute('style', { background: [value, 'important'] })).toEqual({
        background: [expected, 'important'],
      });
      expect(attribute('fill', value)).toBe(expected);
      expect(attribute('_cssText', rule)).toBe(cleanRule);
      const text = { type: 3, id: 1, isStyle: true, textContent: rule };
      expect(data(2, { node: text }).node.textContent).toBe(cleanRule);
      for (const change of [
        { source: 8, id: 1, adds: [{ rule, index: 0 }] },
        { source: 8, styleId: 1, replaceSync: rule },
        { source: 8, styleId: 1, replace: rule },
        { source: 15, id: 1, styleIds: [1], styles: [{ styleId: 1, rules: [{ rule }] }] },
      ]) {
        expect(JSON.stringify(data(3, change))).toBe(
          JSON.stringify(change).replace(JSON.stringify(rule), () => JSON.stringify(cleanRule)),
        );
      }
      const set = { property: 'background', value, priority: 'important' };
      expect(data(3, { source: 13, id: 1, index: [0], set }).set).toEqual({
        ...set,
        value: expected,
      });
    };
    for (const [address, recorded] of PLAIN) {
      check(address!, recorded!);
      // The same address to a browser, but not written plainly.
      check(escapeAll(address!), NOTHING);
    }
    for (const address of OTHER) check(escapeAll(address), NOTHING);
    // A line that goes on in the next one.
    check('da\\\nta:image/png;base64,SECRET', NOTHING);
  });

  it.each([
    ["@import 'a.css?SECRET';b{color:#fff}", '@import "/shop/a.css";b{color:#fff}'],
    ['@import url(data:text/css,SECRET) print;', '@import url("about:blank") print;'],
    [
      '@namespace svg "http://www.w3.org/2000/svg";',
      '@namespace svg "http://www.w3.org/2000/svg";',
    ],
    ["a{background:url( '/a(1).png?s=)1' )}", 'a{background:url( "about:blank" )}'],
    ["/* it's /?SECRET */a{color:#abc}", '/**/a{color:#abc}'],
    // An address outside of a reference takes its declaration along.
    ['a{--next:/x?SECRET;margin:0}', 'a{;margin:0}'],
    ['a{--next:/x#abcdef;margin:0}', 'a{;margin:0}'],
    ['a{--next:x\\23 SECRET;margin:0}', 'a{;margin:0}'],
    ['a{--next:https://SECRET;margin:0}', 'a{;margin:0}'],
    ['a{--next:x%3fSECRET;margin:0}', 'a{;margin:0}'],
    ['a{--next:data:text/plain;base64,SECRET;margin:0}', 'a{;;margin:0}'],
    // All of a value goes, whatever brackets and ends are in it.
    ['a{--next:{"email":"SECRET";b:c};margin:0}', 'a{;margin:0}'],
    ['a{--next:[b;c:SECRET];margin:0}', 'a{;margin:0}'],
    ['a{--next:url(b;c:SECRET);margin:0}', 'a{;margin:0}'],
    ['a{--next:"}c:SECRET";margin:0}', 'a{;margin:0}'],
    ['a{--next:(b;c:SECRET', 'a{'],
    ['a{--next:b)SECRET;margin:0}', 'a{;margin:0}'],
    ['a{--next:"/x?SECRET";margin:0}', 'a{;margin:0}'],
    ['a{b:image-set(var(--a,"data:,SECRET") 1x)}', 'a{b:image-set(var(--a,"************") 1x)}'],
    ['a{color:red\n"SECRET\n;margin:0}', 'a{;margin:0}'],
    // And in a selector its rule, which browsers skip without one.
    ['.x\\?SECRET{color:red}b{margin:0}', '{color:red}b{margin:0}'],
  ])('leave the rest of a style as it was: %s', (css, recorded) => {
    onPage();
    expect(attribute('_cssText', css)).toBe(recorded);
    expect(attribute('_cssText', recorded)).toBe(recorded);
  });

  /** One of each kind of character that no plain address has. */
  const REFUSED = [
    '"',
    "'",
    '\\',
    '(',
    ')',
    '*',
    ' ',
    '\t',
    '\n',
    '<',
    '\x01',
    '\x7f',
    '\xa0',
    'é',
  ];

  it.each(REFUSED)('are replaced unseen with this character in them: %j', (character) => {
    onPage();
    const address = `https://a.example/x${character}SECRET`;
    expect(attribute('href', address)).toBe(NOTHING);
    // A line break ends a string.
    if (character !== '\n') {
      const quote = character === '"' ? "'" : '"';
      const escaped = character === '\\' ? '\\\\' : character;
      const written = `${quote}${address.replace(character, escaped)}${quote}`;
      expect(attribute('style', `a:url(${written});b:c`)).toBe(`a:url("${NOTHING}");b:c`);
      expect(attribute('style', `a:image-set(${written} 1x);b:c`)).toBe(
        `a:image-set("${NOTHING}" 1x);b:c`,
      );
    }
    // Without quotes these leave open where it ends, so the declaration goes.
    const isUnclear = ['"', "'", '(', ')'].includes(character);
    const style = attribute('style', `a:url(${address});b:c`);
    if (character === ')') expect(style).toBe(';b:c');
    else expect(style).toBe(isUnclear ? ';b:c' : `a:url("${NOTHING}");b:c`);
  });

  it('stay as they are when they name a part of the page, where it is drawn by them', () => {
    onPage();
    for (const name of ['href', 'xlink:href']) {
      for (const icon of ['#icon', '#icon-a_1.b', '#:r1:'])
        expect(attribute(name, icon)).toBe(icon);
      for (const other of ['#', '#a=b', '#a/b', '#a?b', '#a%20', '#a&b'])
        expect(attribute(name, other)).toBe('/shop/cart');
      expect(attribute(name, '#a b')).toBe(NOTHING);
      expect(attribute(name, '/sprite.svg#icon')).toBe('/sprite.svg');
    }
    for (const name of ['fill', 'mask', 'filter', 'clip-path', 'marker-end']) {
      expect(attribute(name, 'url(#a-1)')).toBe('url("#a-1")');
      expect(attribute(name, 'url("#a=1")')).toBe('url("/shop/cart")');
    }
    expect(attribute('style', 'fill:url(#a-1)')).toBe('fill:url("#a-1")');
    for (const name of ['src', 'action', 'poster', 'srcset'])
      expect(attribute(name, '#icon')).toBe('/shop/cart');
  });

  /** A custom property is recorded as it is, or not at all. */
  const CUSTOM = [
    ...[
      '#abc',
      '#aabbcc80',
      'red',
      'rgb(0 0 0/.5)',
      'hsl(210, 50%, 40%)',
      'color(display-p3 1 0 0)',
    ],
    ...['0', '-1.5', '+2', '1e3', '12px', '.5rem', '50%', '0.2s', '16/9'],
    ...['ease-in-out', '-apple-system', '', ' ', 'bold !important', '""'],
    // What style libraries make of them.
    ...[
      '222.2 84% 4.9%',
      '0 0 #0000',
      'var(--a-1, 1px)',
      'calc(var(--a)*4 - 1px)',
      'spin 1s linear',
    ],
    ...[
      'rgb(1 2 3/var(--a,1))',
      'cubic-bezier(.4,0,.2,1)',
      'rotateX(45deg) scale3d(1,1,1)',
      'linear-gradient(to right,#fff 0%,red)',
      'Arial,"Source Sans 3",\'Noto\',serif',
    ],
  ];
  const NOT_CUSTOM = [
    // A function that is not in the list, whatever is in it.
    ...['url("reset token")', 'url(reset)', 'url()', 'URL("reset")', 'src("reset token")'],
    ...['image-set("reset token" 1x)', '-webkit-image-set("reset" 1x)', 'image("reset")'],
    ...['var(--a, url("reset token"))', 'calc(url(reset))', 'attr(a)', 'made-up(1)', '--a(1)'],
    ...['var(--url("reset"))', 'u\\72l("reset")', 'red url("reset")'],
    ...[
      '/x',
      'x/y',
      'https://a.example',
      '//a.example',
      'a.example',
      'a?b',
      'a#b',
      '#abcde',
      'a\\23 b',
    ],
    ...[
      'abc123',
      'a_b',
      '12abcdef',
      '1-2-3',
      'a@b',
      '--a',
      'é',
      '"/x"',
      '"a.b"',
      '"abc123"',
      '"a\\62 "',
    ],
    ...[
      'url(/x)',
      'url("/x")',
      'url(data:,a)',
      '{}',
      '{a:b}',
      '[a]',
      'rgb(1',
      '1)',
      '"a',
      'a:b',
      '1%2',
    ],
  ];

  it('are never in a custom property, which is colors, numbers and keywords or left out', () => {
    const of = (css: string) => attribute('_cssText', css);
    for (const value of CUSTOM) {
      expect(of(`a{--b:${value};c:d}`), value).toBe(`a{--b:${value};c:d}`);
      expect(attribute('style', { '--b': value }), value).toEqual({ '--b': value });
    }
    expect(of('a{--b:1px/* x */ 2px;--c:/* rr_split */3px}')).toBe(
      'a{--b:1px/**/ 2px;--c:/* rr_split */3px}',
    );
    for (const value of NOT_CUSTOM) {
      // What is open until the end takes that along, as in a browser.
      const isOpen = value === 'rgb(1';
      expect(of(`a{--b:${value}\n;c:d}`), value).toBe(isOpen ? 'a{' : 'a{;c:d}');
      expect(attribute('style', { '--b': value }), value).toEqual({ '--b': '' });
    }
    expect(of('a{\\2d-b:SECRET1;--\\62:/SECRET}')).toBe('a{;}');
  });

  it('are kept when they are plain, with spaces around them', () => {
    onPage();
    expect(attribute('href', ' \n/x-1_~,+=&;@y:%20z?SECRET ')).toBe('/x-1_~,+=&;@y:%20z');
    expect(attribute('style', 'a:url( /x?SECRET#SECRET )')).toBe('a:url("/x")');
    expect(attribute('style', 'a:url(" /x?SECRET#SECRET ")')).toBe('a:url("/x")');
  });

  it.each([
    // What a browser rejects as a whole must not become the path of an address.
    ['a{background:url(/**/"data:image/png;base64,SECRET")}b{color:red}', 'a{}b{color:red}'],
    ['a{background:url(/x"y)SECRET");margin:0}b{color:red}', ''],
    ['a{background:url("/x" SECRET);margin:0}', 'a{;margin:0}'],
    ['a{background:url("/x""SECRET");margin:0}', 'a{;margin:0}'],
    // Nothing closes the parenthesis or the string.
    ['a{color:red;background:url(/SECRET', 'a{color:red;'],
    ['a{color:red;background:url("/SECRET', 'a{color:red;'],
    ['a{color:red;background:url("/SECRET"', 'a{color:red;'],
    ['a{color:red;background:image-set("/SECRET" 1x;margin:0}', 'a{color:red;;margin:0}'],
    ['a{color:red;background:url("/SECRET"));margin:0}', 'a{color:red;;margin:0}'],
    ['@import "/SECRET', ''],
  ])('take their declaration along when the CSS around them is broken: %s', (css, recorded) => {
    onPage();
    const clean = attribute('_cssText', css) as string;
    expect(clean).not.toContain('SECRET');
    if (recorded) expect(clean).toBe(recorded);
    expect(attribute('_cssText', clean)).toBe(clean);
  });

  it.each([
    'a{color:red}/* rr_split */b{color:#fff}',
    '.md\\:w-1\\/2,.bg-\\[\\#fff\\],.\\[\\&_svg\\]\\:p-1,#a{--c:#abc;--d: 1px;font:12px/1.5 a}',
    'a::before{content:"\\2318"}b{content:"More"}',
    '@media (min-width:600px){a:hover>b[href^="x"]{width:calc(50% - 1px)!important}}',
    '@keyframes a{0%{opacity:0}50.5%{opacity:1}}',
    '.a{&:hover{color:red}}@font-face{unicode-range:U+26??,U+0-7F}',
    '@container (width>1px){.a{border:1px solid#abc}}',
  ])('are not seen where there are none: %s', (css) => {
    expect(attribute('_cssText', css)).toBe(css);
  });

  it('leave other attributes and values alone', () => {
    for (const [name, value] of [
      ['fill', '#fff'],
      ['checked', true],
      ['rr_scrollTop', 12],
      ['title', null],
    ] as const) {
      expect(attribute(name, value)).toBe(value);
    }
    expect(attribute('srcdoc', '<a href="/reset#SECRET">reset</a>')).toBe('');
    expect(attribute('onclick', 'open("reset?token=1")')).toBe('');
  });

  it.each([
    [
      'a canvas',
      3,
      { source: 9, id: 1, type: 0, commands: [{ args: [{ src: '/x?SECRET' }, 'SECRET'] }] },
    ],
    ['a font', 3, { source: 10, family: 'SECRET', fontSource: 'url(/x?SECRET)', buffer: false }],
    ['a kind of change it does not know', 3, { source: 99, url: '/x?SECRET' }],
    ['a custom event', 5, { tag: 'nav', payload: { to: 'SECRET' } }],
    [
      'the console',
      6,
      { plugin: 'rrweb/console@1', payload: { level: 'log', payload: ['SECRET'] } },
    ],
    ['the network', 6, { plugin: 'rrweb/network@1', payload: { requests: [{ name: 'SECRET' }] } }],
    ['an asset', 7, { url: 'https://a.example/x?SECRET', failed: { message: 'SECRET' } }],
  ])('and all other text are masked in %s', (_name, type, data) => {
    const before = structuredClone(data);
    const event = clean({ type, data });
    expect(JSON.stringify(event)).not.toMatch(/SECRET/);
    expect(JSON.stringify(event)).toContain('******');
    // rrweb still uses what it handed out.
    expect(data).toEqual(before);
  });

  it('are cleaned in every member of an event and of a node', () => {
    const secret = 'https://a.example/x?token=SECRET';
    const doctype = { type: 1, id: 2, name: 'html', publicId: secret, systemId: secret };
    const node = {
      ...{ type: 2, id: 3, tagName: secret, isSVG: secret, rootId: secret, more: { a: [secret] } },
      attributes: { [secret]: 'a', '?SECRET': '', id: 'b' },
      childNodes: [],
    };
    const root = { type: 0, id: 1, compatMode: secret, childNodes: [doctype, node] };
    const rest = { more: secret, [secret]: 1, deep: [{ [secret]: secret }] };
    const events: Array<{ type: number; data: object }> = [
      { type: 2, data: { node: root, initialOffset: rest, ...rest } },
      {
        type: 3,
        data: {
          ...{ source: 0, removes: [rest], texts: [rest], ...rest },
          adds: [{ parentId: 1, nextId: null, node: doctype, ...rest }, { node }],
          attributes: [{ id: 3, attributes: node.attributes, ...rest }],
        },
      },
      {
        type: 3,
        data: {
          source: 13,
          set: { property: 'a', value: 'b', priority: secret },
          remove: { property: secret },
        },
      },
    ];
    for (let source = 1; source < 18; source++) {
      events.push({ type: 3, data: { source, positions: [rest], ...rest } });
    }
    for (const type of [0, 1, 4, 5, 6, 7, 8]) events.push({ type, data: rest });
    // Text where rrweb has none.
    for (const data of [
      ...[
        { source: 13, set: secret, remove: secret },
        { source: 8, adds: [secret] },
      ],
      ...[{ source: 0, texts: [secret], adds: [secret], attributes: secret }, [secret]],
    ]) {
      events.push({ type: 3, data });
    }
    for (const event of events) {
      expect(JSON.stringify(clean({ ...event, more: secret }))).not.toContain('SECRET');
    }
    const kept = clean(events[0]!).data as any;
    expect(kept.node.childNodes[0]).toMatchObject({
      name: 'html',
      systemId: 'https://a.example/x',
    });
    expect(kept.node.childNodes[1].attributes).toEqual({ id: 'b' });
  });

  it('never throw, and leave nothing behind that could not be cleaned', () => {
    const bad = [
      undefined,
      null,
      0,
      '',
      [],
      {},
      'x?secret',
      '\ud800?secret',
      "url('?secret",
      '"?secret',
    ];
    for (const type of [0, 1, 2, 3, 4, 5, 6, 7, 99, NaN]) {
      for (const value of bad) {
        const shapes: unknown[] = [
          value,
          { source: value },
          { node: value, href: value },
          { node: { attributes: value, childNodes: value, textContent: value } },
          {
            node: {
              isStyle: true,
              textContent: value,
              attributes: { style: value, srcset: value },
            },
          },
          { source: 0, adds: value, attributes: value, texts: value },
          { source: 0, adds: [value], attributes: [value], texts: [value] },
          { source: 8, adds: value },
          { source: 5, text: value },
          { source: 0, adds: [{ node: value }], attributes: [{ attributes: value }] },
          { source: 0, texts: [{ value }], adds: [{ node: { type: 3, textContent: value } }] },
          { node: { type: 2, tagName: value, attributes: { value }, childNodes: [value] } },
        ];
        for (const data of shapes) expect(() => clean({ type, data })).not.toThrow();
      }
    }
    let deep: object = { attributes: { href: '/x?secret' } };
    for (let n = 0; n < 100_000; n++) deep = { childNodes: [deep] };
    const event = clean({ type: 2, timestamp: 5, data: { node: deep } });
    expect(event).toEqual({ type: 5, timestamp: 5, data: { tag: 'not-recorded', payload: {} } });
  });

  it('cleaning large pages grows with their size', () => {
    vi.useRealTimers();
    const measure = (size: number) => {
      const pieces = [
        'a'.repeat(size),
        '?'.repeat(size),
        '//'.repeat(size / 2),
        '#a'.repeat(size / 2),
        '@'.repeat(size),
      ];
      for (const unit of [
        '-',
        '1.',
        '--a:',
        '"',
        '\\',
        '%25',
        '%2f',
        '/a:',
        ':',
        'http:/',
        'u+1',
        '1 ',
        '--a:(',
        '--a:1;',
      ]) {
        pieces.push(unit.repeat(size) + '?');
      }
      pieces.push(`data:image/png;base64,${'A'.repeat(size)}`);
      pieces.push(
        `data:image/svg+xml,${'%3Ca href='.repeat(size)}`,
        `${'data:'.repeat(size / 2)}?`,
      );
      for (const unit of ['a', 'a-', '1', '1 ', '(', '[', '/*', '"', 'var(', 'a ', '"a '])
        pieces.push(`--a:${unit.repeat(size)}?`);
      pieces.push(
        ' '.repeat(size) + '?',
        'url('.repeat(size / 2) + '?',
        '/*'.repeat(size / 2) + '?',
      );
      const from = process.cpuUsage();
      for (const piece of pieces)
        for (const name of ['title', 'href', 'srcset', 'style']) {
          attribute(name, piece);
        }
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000;
    };
    // Warm up the same parsing paths before comparing them on this processor.
    measure(1_000);
    const small = measure(10_000);
    const large = measure(100_000);
    // Ten times the input permits thirty times the CPU, allowing for allocation and GC.
    // Quadratic backtracking would take about a hundred times as much instead.
    expect(large).toBeLessThan(small * 30);
  }, 60_000);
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

  it.each([true, false])(
    'cleans what an older recorder sends, only for a self-running project: %s',
    async (selfRunning) => {
      const { id } = await createProject({ cwd: '/tmp' });
      if (selfRunning) findProject(id as string)!.autonomy = autonomy();
      const { token } = mintRumClient(id as string, 'app');
      const events = [...resetPage(), ...unmaskedForm()];
      const post = (url: string, rumKey: object = { 'X-RUM-Token': token }) =>
        request
          .post(url)
          .set({ ...rumKey, 'Content-Type': 'application/octet-stream' })
          .send(Buffer.from(JSON.stringify({ events })));
      const visit = `visit-${id}-${selfRunning}`;
      const whole = await post('/api/replays');
      const part = await post(`/api/replays/${visit}/events?from=0`);
      const segment = await post(`/api/replays/sessions/${visit}/views/v1/segments/0`);
      expect([whole.status, part.status, segment.status]).toEqual([201, 201, 201]);
      for (const url of [
        `/api/replays/${whole.body.replayId}/events`,
        `/api/replays/${visit}/events`,
        `/api/replays/sessions/${visit}/segments/${segment.body.segmentId}/events`,
      ]) {
        const { body } = await request.get(url);
        expect(body.events).toEqual(selfRunning ? events.map(createEventCleaner()) : events);
        expect(JSON.stringify(body).includes('secret')).toBe(!selfRunning);
      }
      // The recorder of an attended setup has no key, and may record text if a person chose so.
      const attended = `attended-${visit}`;
      expect((await post(`/api/replays/${attended}/events?from=0`, {})).status).toBe(201);
      const { body } = await request.get(`/api/replays/${attended}/events`);
      expect(body.events).toEqual(events);
    },
  );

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
