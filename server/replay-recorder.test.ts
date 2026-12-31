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
    ['id', 'user-7'],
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
    const cleanedCss = '.a{color:red;background:url(/x)}';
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

  it.each(
    (
      'action formaction href poster src usemap background xlink:href xml:base rr_src ' +
      'imagesrcset srcset'
    ).split(' '),
  )('lose query, fragment and password in %s', (name) => {
    expect(attribute(name, 'https://a.example/x?secret')).toBe('https://a.example/x');
    expect(attribute(name, 'https://a.example/x#secret')).toBe('https://a.example/x');
    expect(attribute(name, '/x?a=1&secret#more')).toBe('/x');
    expect(attribute(name, 'https://me:secret@a.example/x')).toBe('https://a.example/x');
  });

  it.each([
    ['srcset', '/a.png?s=1 1x, /b,c.png?s=2 2x', '/a.png 1x, /b,c.png 2x'],
    ['srcset', '/a.png?s=1, /b.png?s=2 2x', '/a.png, /b.png 2x'],
    ['srcdoc', '<a href="/reset#SECRET">reset</a>', ''],
    [
      'style',
      'background:image-set("image.png#SECRET" 1x)',
      'background:image-set("image.png" 1x)',
    ],
    ['style', 'background:image-set("a.png\\23 SECRET" 1x)', 'background:image-set("a.png" 1x)'],
    ['_cssText', "@import 'a.css#SECRET';b{color:#fff}", "@import 'a.css';b{color:#fff}"],
    ['onclick', 'open("reset?token=1")', ''],
    ['srcdoc', '<a href="/x?token=1">x</a>', ''],
    ['href', 'mailto:a@b.example?body=secret', 'mailto:a@b.example'],
    ['href', '/a\n?token=\nsecret', '/a'],
    ['style', 'background:url(/a.png?s=1)', 'background:url(/a.png)'],
    ['style', "background:url( '/a(1).png?s=)1' )", "background:url( '/a(1).png' )"],
    ['style', 'background:url(/a.png\\3f s=1)', 'background:url(/a.png)'],
    ['fill', 'url(/sprite.svg?s=1#a)', 'url(/sprite.svg)'],
    ['_cssText', '@import "/a.css?s=1"; a{color:#fff}', '@import "/a.css"; a{color:#fff}'],
    ['_cssText', "/* it's https://a.example/?s=1*/a{color:#abc}", '/**/a{color:#abc}'],
    ['_cssText', 'a{background:image-set("a.png?s" 1x)}', 'a{background:image-set("a.png" 1x)}'],
    [
      'style',
      { 'background-image': 'url("/a.png?s=1")', color: ['#fff', 'important'], top: false },
      { 'background-image': 'url("/a.png")', color: ['#fff', 'important'], top: false },
    ],
  ])('are found in %s: %j', (name, value, expected) => {
    expect(attribute(name, value)).toEqual(expected);
  });

  it.each([
    ['href', '#icon'],
    ['xlink:href', '#icon'],
    ['usemap', '#map'],
    ['fill', 'url(#gradient)'],
    ['fill', '#fff'],
    ['class', 'md:text-[#fff] a [&>*]:p-2 w-1/2'],
    ['_cssText', 'a{color:red}/* rr_split */b{color:#fff}'],
    ['_cssText', '.md\\:w-1\\/2,#a\\#b{--c:#abc;--d: 1px;font:12px/1.5 a}'],
    ['_cssText', 'a::before{content:"\\2318"}'],
    [
      'src',
      'data:image/svg+xml;utf8,<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" fill="#fff"/>',
    ],
    ['src', 'data:image/png;base64,iVBORw0KGgo//+8='],
    [
      '_cssText',
      '.a\\?b #c>a[href^="#d"]{color:#fff;fill:url("#e")}@font-face{unicode-range:U+26??}',
    ],
    [
      '_cssText',
      'a{background:url("data:image/svg+xml;utf8,<svg xmlns=\\"http://www.w3.org/2000/svg\\" fill=\\"#fff\\"/>")}',
    ],
    ['src', 'data:font/woff2;charset=utf-8;base64,d09GMg+/%3D'],
    ['checked', true],
    ['rr_scrollTop', 12],
    ['title', null],
  ])('leave alone what is none, in %s: %j', (name, value) => {
    expect(attribute(name, value)).toBe(value);
  });

  it.each([
    ['the page', 4, { href: 'https://a.example/x?secret', width: 1, height: 1 }],
    ['a rule', 3, { source: 8, id: 1, adds: [{ rule: 'a{background:url(/x?secret)}', index: 0 }] }],
    [
      'a replaced sheet',
      3,
      { source: 8, styleId: 1, replaceSync: 'a{background:url("/x?secret")}' },
    ],
    [
      'a canvas',
      3,
      {
        source: 9,
        id: 1,
        type: 0,
        commands: [
          { property: 'drawImage', args: [{ rr_type: 'HTMLImageElement', src: '/x?secret' }] },
        ],
      },
    ],
    ['a font', 3, { source: 10, family: 'a', fontSource: 'url(/x?secret)', buffer: false }],
    [
      'a declaration',
      3,
      {
        source: 13,
        id: 1,
        index: [0],
        set: { property: 'background', value: 'url(/x?secret)', priority: '' },
      },
    ],
    [
      'an adopted sheet',
      3,
      {
        source: 15,
        id: 1,
        styleIds: [1],
        styles: [{ styleId: 1, rules: [{ rule: 'a{background:url(/x?secret)}' }] }],
      },
    ],
    ['a kind of change it does not know', 3, { source: 99, url: '/x?secret' }],
    ['a custom event', 5, { tag: 'nav', payload: { to: '/x?secret' } }],
    [
      'the console',
      6,
      {
        plugin: 'rrweb/console@1',
        payload: { level: 'log', trace: [], payload: ['at https://a.example/x?secret'] },
      },
    ],
    [
      'the network',
      6,
      {
        plugin: 'rrweb/network@1',
        payload: { requests: [{ name: 'https://a.example/x?secret' }] },
      },
    ],
    ['an asset', 7, { url: 'https://a.example/x?secret', failed: { message: 'no' } }],
  ])('are cleaned in %s', (_name, type, data) => {
    const before = structuredClone(data);
    const event = clean({ type, data });
    expect(JSON.stringify(event)).toBe(JSON.stringify({ type, data }).replaceAll('?secret', ''));
    // rrweb still uses what it handed out.
    expect(data).toEqual(before);
  });

  /** One secret, in the ways a page can write it. Each is one address to some reader. */
  const ADDRESSES = [
    '/reset?SECRET',
    '/reset#SECRET',
    'reset?t=SECRET',
    'reset#SECRET',
    'https://a.example/x?t=SECRET#SECRET',
    'https://SECRET@a.example/x',
    'https://SECRET:SECRET@a.example/x',
    '//u:SECRET@a.example/x',
    'https:/u:SECRET@a.example/x',
    '/login/https://u:SECRET@a.example/',
    'https%3A%2F%2Fa.example%2Fx%3Ft%3DSECRET',
    '/go/https%3A%2F%2Fu%3ASECRET%40a.example',
    '/go/%252Freset%2523SECRET',
    // Browsers accept spaces in an address.
    '/reset? SECRET',
    '/reset? &token=SECRET',
    'https://a.example/i? &token=SECRET',
    'reset# SECRET',
    'https://u:SEC SECRET@a.example/x',
    '/my file?a b SECRET',
  ];
  const CSS_FORMS = [
    (a: string) => `background:url(${a})`,
    (a: string) => `background:url( "${a}" )`,
    (a: string) => `background:URL('${a}'`,
    (a: string) => `background:u\\72l(${a})`,
    (a: string) => `background:\\000075 r\\6C\n("${a}")`,
    (a: string) => `background:\\u\\r\\l(${a})`,
    (a: string) => `background:image-set("${a}" 1x)`,
    (a: string) => `background:\\69mage-set('${a}' 1x`,
    (a: string) => `background:src("${a}")`,
    (a: string) => `--next:${a}`,
    (a: string) => `--next: "${a}";color:red`,
    (a: string) => `--next: ${a} fallback;`,
    (a: string) => `--next: one ${a} var(--a), "b"`,
    (a: string) => `--next: { a: ${a} b }`,
    (a: string) => `--next: f(${a}, 1px) url(a.png)`,
    (a: string) => `--next:/**/${a}`,
    (a: string) => `color: ${a} fallback;margin:0`,
    (a: string) =>
      `--next: ${a.replace(/[?#@:/]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)} fallback;`,
    (a: string) => `--next: ${a.replace(/[?#@:/]/g, (c) => `\\${c}`)} fallback;`,
    (a: string) => `color:red/* ${a} */`,
    (a: string) =>
      `background:url(${a.replace(/[?#@:/]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)})`,
    (a: string) => `background:u\\rl("${a.replace(/[?#@:/]/g, (c) => `\\${c}`)}")`,
    (a: string) =>
      `background:image-set("${a.replace(/[?#@:/]/g, (c) => `\\0000${c.charCodeAt(0).toString(16)}`)}" 1x)`,
  ];
  const TEXT_FORMS = [
    (a: string) => a,
    (a: string) => `see ${a} now`,
    (a: string) => JSON.stringify({ color: '#fff', next: a }),
    (a: string) => JSON.stringify({ next: a }).replaceAll('/', '\\/'),
    (a: string) =>
      `{"next":"${a.replace(/[?#@]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`)}"}`,
    (a: string) => `<a href='${a}'>x</a>`,
    (a: string) => `<a href="${a.replace(/[?#@]/g, (c) => `&#${c.charCodeAt(0)};`)}">x</a>`,
    (a: string) =>
      `<a href="${a.replace('?', '&quest;').replace('#', '&num;').replaceAll('@', '&commat;')}">x</a>`,
    (a: string) => `javascript:go('${a}')`,
  ];

  it('hold no secret, however the address is written', () => {
    const kept: string[] = [];
    const check = (where: string, value: string, result: unknown) => {
      expect(value).toContain('SECRET');
      if (JSON.stringify(result).includes('SECRET')) kept.push(`${where}: ${value}`);
    };
    const data = (type: number, content: object) => clean({ type, data: content }).data;
    for (const address of ADDRESSES) {
      for (const form of CSS_FORMS) {
        const css = form(address);
        const rule = `a{${css}`;
        for (const name of ['style', 'fill']) check(name, css, attribute(name, css));
        check('_cssText', rule, attribute('_cssText', rule));
        const [property, value] = [css.slice(0, css.indexOf(':')), css.slice(css.indexOf(':') + 1)];
        check('style object', value, attribute('style', { [property]: value }));
        check('style object', value, attribute('style', { [property]: [value, 'important'] }));
        check(
          'declaration',
          value,
          data(3, { source: 13, id: 1, index: [0], set: { property, value } }),
        );
        check('rule', rule, data(3, { source: 8, id: 1, adds: [{ rule }] }));
        check(
          'style text',
          rule,
          data(2, { node: { type: 3, id: 1, isStyle: true, textContent: rule } }),
        );
      }
      for (const form of TEXT_FORMS) {
        const text = form(address);
        for (const name of ['title', 'data-x', 'onclick', 'srcdoc', 'class', 'content', 'value']) {
          check(name, text, attribute(name, text));
        }
        check('text', text, data(3, { source: 0, texts: [{ id: 1, value: text }] }));
        check('comment', text, data(2, { node: { type: 5, id: 1, textContent: text } }));
        check('custom', text, data(5, { tag: 'a', payload: [text] }));
      }
      for (const name of ['href', 'src', 'action', 'data', 'ping', 'poster', 'srcset', 'rr_src']) {
        check(name, address, attribute(name, address));
        check(name, address, attribute(name, `data:text/html,<a href="${address}">`));
        check(name, address, attribute(name, `javascript:go("${address}")`));
      }
    }
    expect(kept).toEqual([]);
  });

  const LOGO =
    '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100%">' +
    '<path id="a" fill="#fff" stroke="url(#b)"/><use xlink:href="#a"/></svg>';
  const SVG_FORMS = [
    (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`,
    (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    (svg: string) => `data:image/svg+xml;utf8,${svg}`,
    (svg: string) => `data:image/svg+xml;base64,${btoa(svg)}`,
    (svg: string) => `DATA:image/svg+xml;base64,${encodeURIComponent(btoa(svg))}`,
  ];
  /** What an embedded image can hide in is encoded, so the whole of it has to go. */
  const embeddedIn = (url: string) => {
    const inCss = url.replace(/["\\\n]/g, (c) => `\\${c}`);
    return [
      attribute('src', url),
      attribute('href', url),
      attribute('poster', url),
      attribute('style', `background:url("${inCss}")`),
      attribute('style', { 'background-image': `url("${inCss}")` }),
      attribute('_cssText', `a{background:image-set("${inCss}" 1x)}`),
    ];
  };

  it('keep the styles around a declaration that is dropped', () => {
    const rules = (next: string) =>
      `@media print{#a>b:hover{color:#fff;${next}border:1px solid#abc}}.md\\:x{margin:0}`;
    expect(attribute('_cssText', rules('--next: reset#SECRET fallback;'))).toBe(rules(';'));
    expect(attribute('_cssText', rules('--next: reset\\23 SECRET fallback;'))).toBe(rules(';'));
    expect(attribute('style', 'color:red;--a: /x?SECRET b;margin:0')).toBe('color:red;;margin:0');
  });

  it('leave class names and sizes that are surely not of an address', () => {
    expect(attribute('class', "a before:content-['#'] b")).toBe('a  b');
    expect(attribute('class', 'a /reset? SECRET b')).toBe('a   ');
    expect(attribute('srcset', '/a? &t=SECRET 1x, /b 2x')).toBe('/a  1x, /b 2x');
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
    for (const event of events) {
      expect(JSON.stringify(clean({ ...event, more: secret }))).not.toContain('SECRET');
    }
    const kept = clean(events[0]!).data as any;
    expect(kept.node.childNodes[0]).toMatchObject({
      name: 'html',
      systemId: 'https://a.example/x',
    });
    expect(kept.node.childNodes[1].attributes).toEqual({ id: 'b' });
    const usual = {
      ...{ type: 1, id: 2, name: 'html', publicId: '-//W3C//DTD XHTML 1.0 Strict//EN' },
      systemId: 'http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd',
    };
    const page = { type: 2, data: { node: { type: 0, id: 1, childNodes: [usual] } } };
    expect(clean(page)).toBe(page);
  });

  it.each(SVG_FORMS)('stay with an embedded SVG that links to nothing: %s', (form) => {
    const url = form(LOGO);
    expect(attribute('src', url)).toBe(url);
    const inCss = `url("${url.replace(/["\\]/g, (c) => `\\${c}`)}")`;
    expect(attribute('style', inCss)).toBe(inCss);
  });

  it.each(SVG_FORMS)('take an embedded SVG with a secret along: %s', (form) => {
    for (const address of ADDRESSES) {
      for (const svg of [
        `<svg><image href="${address}"/></svg>`,
        `<svg><image href="${address.replace(/[?#@:/]/g, (c) => `&#${c.charCodeAt(0)};`)}"/></svg>`,
        `<svg><style>a{fill:u\\72l(${address})}</style></svg>`,
        `<svg><!-- ${address} --></svg>`,
        `<svg><image href="data:image/svg+xml;base64,${btoa(`<a href="${address}"/>`)}"/></svg>`,
        `<!DOCTYPE svg [<!ENTITY q "${address}">]><svg><a href="&q;"/></svg>`,
      ]) {
        for (const result of embeddedIn(form(svg))) {
          expect(JSON.stringify(result)).toMatch(/data:,/);
          expect(JSON.stringify(result)).not.toMatch(/svg|SECRET/i);
        }
        expect(attribute('class', `a bg-[url(${form(svg).replace(/\s/g, '_')})]`)).toBe('a ');
      }
    }
  });

  it.each([
    'data:image/png;base64,iVBORw0KGgo=?SECRET',
    'data:image/png;base64,iVBORw0KGgo=#SECRET',
    'data:image/png,SECRET',
    'data:image/png;token=SECRET;base64,iVBORw0KGgo=',
    'data:image/svg+xml;base64,%%%SECRET',
    'data:image/svg+xml;charset=utf-16,SECRET',
    'data:image/svg+xml,<svg/>#SECRET',
    `data:image/svg+xml;base64,${Buffer.from('<a href="/x?SECRET"/>', 'utf16le').toString('base64')}`,
    'data:text/plain;base64,SECRET#',
    'data:text/plain;base64,SECRET',
  ])('take along embedded data that is not what it says: %s', (url) => {
    for (const result of embeddedIn(url)) expect(JSON.stringify(result)).toMatch(/data:,/);
  });

  it.each([
    'da\nta:image/svg+xml;base64,SECRET',
    'data\n:image/svg+xml;base64,SECRET',
    'd\r\nata\t:image/svg+xml;base64,SECRET',
    '\x01 data:image/svg+xml;base64,SECRET',
    'data\n:text/plain,SECRET',
    'java\tscript:go("SECRET")',
    '/\n/u:SECRET@a',
  ])('are read as browsers do, without line breaks: %j', (url) => {
    for (const name of ['poster', 'action', 'src', 'href']) {
      expect(attribute(name, url)).not.toContain('SECRET');
    }
    // Not an attribute a browser follows, so code in it is only text.
    if (!url.includes('script')) expect(attribute('data-src', url)).not.toContain('SECRET');
  });

  it('cost no copy when there is nothing to remove', () => {
    const event = {
      type: 2,
      data: { node: { type: 0, childNodes: [{ attributes: { href: '/b' } }] } },
    };
    expect(clean(event)).toBe(event);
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

  it('are cleaned fast enough for a large page', () => {
    vi.useRealTimers();
    const pieces = [
      'a'.repeat(1e5),
      '?'.repeat(1e5),
      '//'.repeat(5e4),
      '#a'.repeat(5e4),
      '@'.repeat(1e5),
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
    ]) {
      pieces.push(unit.repeat(1e5) + '?');
    }
    pieces.push(`data:image/png;base64,${'A'.repeat(1e5)}`);
    pieces.push(`data:image/svg+xml,${'%3Ca href='.repeat(1e5)}`, `${'data:'.repeat(5e4)}?`);
    pieces.push(' '.repeat(1e5) + '?', 'url('.repeat(5e4) + '?', '/*'.repeat(5e4) + '?');
    // Seconds for all of them. With time that grows by the square it would be hours.
    const from = performance.now();
    for (const piece of pieces)
      for (const name of ['title', 'href', 'srcset', 'style']) {
        attribute(name, piece);
      }
    expect(performance.now() - from).toBeLessThan(20_000);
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
