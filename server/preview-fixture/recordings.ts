/**
 * Recordings that arrive the way the recorder of an app sends them, with the project's key:
 *
 *   self-running-setup-ready   one page that failed (Replays) and one continuous visit
 *                              (Sessions). Their addresses and a hidden input carry the
 *                              word SECRET, and their text can be read, as from a recorder
 *                              older than its masking, so the Hub has to do it.
 *                              A second visit, to /sign-up, has readable words where rrweb
 *                              does not mask them by itself, and gets a style in its
 *                              second part.
 *                              A second page that failed, /offers, has links that are no
 *                              web addresses, a box styled by utility classes and an
 *                              event of the app's own.
 *                              A third, /broken-styles, has references in its styles that
 *                              browsers reject, next to ones they accept.
 *                              A fourth, /odd-addresses, has links written with unusual
 *                              characters, and styles that do not close.
 *                              A fifth, /menu, has a click on a button, an icon drawn by
 *                              reference, and colors and sizes in custom properties, next
 *                              to properties that hold addresses.
 *   harbor-ledger              one page that failed, in an ordinary project, whose
 *                              addresses and text the Hub leaves as they are.
 *
 * Uploaded over the network and not written to the database, because the cleaning is a
 * part of the upload. Nothing here looks at a recording.
 */
import { findProject } from '../project-model.js';
import { listRumClients, mintRumClient } from '../rum-clients-store.js';
import type { HubRequest } from './seed.js';

const SELF_RUNNING = 'self-running-setup-ready';
const ORDINARY = 'harbor-ledger';
/** Of the key, which says that the upload was done. */
const KEY_NAME = 'Recordings of the test data';
const SIGN_UP_KEY_NAME = 'Sign-up visit of the test data';
const OFFERS_KEY_NAME = 'Offers page of the test data';
const BROKEN_STYLES_KEY_NAME = 'Broken styles page of the test data';
const ODD_ADDRESSES_KEY_NAME = 'Odd addresses page of the test data';

const MENU_KEY_NAME = 'Menu page of the test data';

const RECORDED_AGO_MS = 5 * 60_000;
const PAGE = { width: 960, height: 600 };
/** Orange and green stripes. */
const EMBEDDED_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAASUlEQVR42u3XMREAMAgEQVQgKnYiCZV00UAVip05AdvxRN9cVQABAQEBAQ1BWWdVQEBAQEBAU5BrDwQEBATkLzM/gICAgIC+9gC6Dlcm4qIWsAAAAABJRU5ErkJggg==';

const STYLES = [
  'body{margin:0;font-family:sans-serif;color:#111827;background:#ffffff}',
  '.top{background:#1d4ed8;color:#ffffff;padding:16px 24px;font-size:22px}',
  '.columns{display:flex;gap:24px;padding:24px}',
  '.column{flex:1}',
  '.card{border:1px solid #ccc;border-radius:6px;padding:16px;margin-bottom:16px}',
  '.banner{height:60px;background:#fef3c7 url("/banner.png?t=SECRET")}',
].join('\n');

type Attributes = Record<string, string | number | boolean>;
type RecordedNode = { type: number; id: number; [field: string]: unknown };

/** Nodes as rrweb writes them, numbered in the order they are made. */
function nodes() {
  let id = 0;
  const text = (textContent: string, more: object = {}): RecordedNode => ({
    ...{ type: 3, textContent, id: ++id },
    ...more,
  });
  const element = (
    tagName: string,
    attributes: Attributes = {},
    childNodes: RecordedNode[] = [],
    more: object = {},
  ): RecordedNode => ({ type: 2, tagName, attributes, childNodes, id: ++id, ...more });
  const page = (title: string, styles: string, body: RecordedNode[]): RecordedNode => {
    const style = element('style', { _cssText: styles }, [text('', { isStyle: true })]);
    const head = element('head', {}, [element('title', {}, [text(title)]), style]);
    const html = element('html', { lang: 'en' }, [head, element('body', {}, body)]);
    const doctype = { type: 1, name: 'html', publicId: '', systemId: '', id: ++id };
    return { type: 0, childNodes: [doctype, html], id: ++id };
  };
  return { text, element, page };
}

const opening = (at: number, href: string, node: RecordedNode) => [
  { type: 4, timestamp: at, data: { href, ...PAGE } },
  { type: 2, timestamp: at + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
];

const change = (timestamp: number, what: object) => ({
  type: 3,
  timestamp,
  data: { source: 0, texts: [], attributes: [], removes: [], adds: [], ...what },
});

/** So that there is something to play up to the end. */
const mouseMoves = (from: number, id: number) =>
  [0, 1, 2, 3].map((n) => ({
    type: 3,
    timestamp: from + n * 500,
    data: { source: 1, positions: [{ x: 100 + n * 90, y: 90 + n * 50, id, timeOffset: 0 }] },
  }));

/** A page that failed, and what changed on it before that. */
export function failedPage(at: number) {
  const { text, element, page } = nodes();
  const svg = { isSVG: true };
  const reset = element('a', { href: '/reset?token=SECRET#SECRET' }, [text('Reset password')]);
  const picture = element('img', {
    ...{ src: '/i.png?sig=SECRET', srcset: '/i.png?sig=SECRET 1x, /i@2x.png?sig=SECRET 2x' },
    ...{ alt: 'Product', width: '80', height: '48' },
  });
  const added = element('div', { class: 'card' }, [
    element('a', { href: '/orders/1042?token=SECRET' }, [text('Added later')]),
  ]);
  // Passwords with an encoded delimiter in them.
  const withPassword = (delimiter: string, name: string) =>
    `https://user:SECRET${delimiter}suffix@example.com/${name}.png`;
  const hash = element('a', { href: withPassword('%23', 'image') }, [text('First picture')]);
  const query = element('a', { href: withPassword('%3F', 'image') }, [text('Second picture')]);
  const icon = element('path', { d: 'M4 12l5 5L20 6', fill: 'none', stroke: '#16a34a' }, [], svg);
  const left = element('div', { class: 'column' }, [
    element('div', { class: 'card' }, [reset]),
    element('div', { class: 'card' }, [
      element('a', { href: 'https://u:SECRET@a.example/x' }, [text('Partner')]),
    ]),
    element('div', { class: 'card' }, [hash, query]),
    element('div', { class: 'card' }, [picture]),
  ]);
  const right = element('div', { class: 'column' }, [
    element('div', { class: 'card' }, [
      element('img', { src: EMBEDDED_IMAGE, alt: 'Stripes', width: '48', height: '48' }),
      element(
        'svg',
        { width: '48', height: '48', viewBox: '0 0 24 24' },
        [
          element('symbol', { id: 'icon', viewBox: '0 0 24 24' }, [icon], svg),
          element('use', { href: '#icon' }, [], svg),
        ],
        svg,
      ),
    ]),
    element('form', { class: 'card', action: '/search?t=SECRET', method: 'post' }, [
      element('input', { type: 'hidden', name: 'csrf', value: 'SECRET' }),
      element('button', { type: 'submit' }, [text('Search')]),
    ]),
    element('div', { class: 'banner' }),
    element('div', { style: "height:40px;background:#dcfce7 url('/bg.png?t=SECRET')" }),
  ]);
  const body = [
    element('header', { class: 'top' }, [text('Corner Shop')]),
    element('main', { class: 'columns' }, [left, right]),
  ];
  const href = 'https://shop.example.com/account?token=SECRET#SECRET';
  return [
    ...opening(at, href, page('Corner Shop', STYLES, body)),
    change(at + 1000, {
      attributes: [
        { id: reset.id, attributes: { href: '/reset?token=SECRET#SECRET', title: 'Reset' } },
      ],
    }),
    change(at + 2000, {
      attributes: [{ id: picture.id, attributes: { srcset: '/i.png?t=SECRET 1x' } }],
    }),
    change(at + 2500, {
      attributes: [
        { id: hash.id, attributes: { href: withPassword('%23', 'changed-hash') } },
        { id: query.id, attributes: { href: withPassword('%3F', 'changed-query') } },
      ],
    }),
    // rrweb sends each added node on its own, its children after it.
    change(at + 3000, { adds: addsOf(left.id, added) }),
    ...mouseMoves(at + 3500, left.id),
  ];
}

function addsOf(parentId: number, node: RecordedNode): object[] {
  const children = (node.childNodes as RecordedNode[] | undefined) ?? [];
  const alone = { ...node, ...(node.childNodes ? { childNodes: [] } : {}) };
  return [
    { parentId, nextId: null, node: alone },
    ...children.flatMap((child) => addsOf(node.id, child)),
  ];
}

/** The parts of a continuous visit, in order. */
export function visitParts(at: number) {
  const { text, element, page } = nodes();
  const picture = element('img', { src: '/first.png', alt: 'Product', width: '80', height: '48' });
  const card = element('div', { class: 'card' }, [
    element('a', { href: '/reset?token=SECRET' }, [text('Reset password')]),
    picture,
  ]);
  const body = [
    element('header', { class: 'top' }, [text('Corner Shop visit')]),
    element('main', { class: 'columns' }, [element('div', { class: 'column' }, [card])]),
  ];
  const root = page('Corner Shop visit', STYLES, body);
  return [
    [
      ...opening(at, 'https://shop.example.com/visit?token=SECRET', root),
      ...mouseMoves(at + 500, card.id),
    ],
    [
      change(at + 3000, {
        attributes: [{ id: picture.id, attributes: { src: '/i.png?sig=SECRET' } }],
      }),
      ...mouseMoves(at + 3500, card.id),
    ],
  ];
}

/**
 * The parts of a visit whose words the Hub has to mask: ShadowWord, LabelWord, HolderWord,
 * ButtonWord, CheckboxWord and CommentWord. The second part turns the blue header red.
 */
export function signUpParts(at: number) {
  const { text, element, page } = nodes();
  const row = (...children: RecordedNode[]) => element('div', { class: 'card' }, children);
  const card = row(
    element('x-greeting', {}, [text('ShadowWord', { isShadow: true })], { isShadowHost: true }),
  );
  const form = element('form', { class: 'column', action: '/sign-up', method: 'post' }, [
    row(element('span', { 'aria-label': 'LabelWord' }, [text('Your details')])),
    row(element('input', { type: 'text', placeholder: 'HolderWord' })),
    row(element('input', { type: 'checkbox', value: 'CheckboxWord', checked: true })),
    row(element('input', { type: 'submit', value: 'ButtonWord' })),
    text('CommentWord', { type: 5 }),
  ]);
  const root = page('Corner Shop sign-up', STYLES, [
    element('header', { class: 'top' }, [text('Corner Shop sign-up')]),
    element('main', { class: 'columns' }, [element('div', { class: 'column' }, [card]), form]),
  ]);
  const html = (root.childNodes as RecordedNode[])[1]!;
  const head = (html.childNodes as RecordedNode[])[0]!;
  const style = element('style', { id: 'later' }, [
    text('.top{background:#b91c1c}', { isStyle: true }),
  ]);
  return [
    [
      ...opening(at, 'https://shop.example.com/sign-up', root),
      ...[500, 2500, 4500].flatMap((after) => mouseMoves(at + after, card.id)),
    ],
    [
      change(at + 7000, { adds: addsOf(head.id, style) }),
      ...[7500, 9500, 11_500].flatMap((after) => mouseMoves(at + after, card.id)),
    ],
  ];
}

/** Links of every kind, a blue box of half the width, and a custom event with private text. */
export function offersPage(at: number) {
  const { text, element, page } = nodes();
  const styles = [
    'body{margin:0;font-family:sans-serif}',
    '.bg-\\[\\#1d4ed8\\]{background:#1d4ed8}',
    '@media (min-width:768px){.md\\:w-1\\/2{width:50%}}',
  ].join('\n');
  const box = element('div', { class: 'bg-[#1d4ed8] md:w-1/2', style: 'height:100px' });
  const links = [
    ['mailto:SECRET@example.com', 'Write to us'],
    ['tel:SECRET', 'Call us'],
    ["javascript:open('SECRET')", 'Open'],
    ['blob:https://shop.example.com/SECRET', 'Download'],
    ['https://partner.example.com:8443/offers?token=SECRET#SECRET', 'Partner offers'],
  ].map(([href, label]) => element('p', {}, [element('a', { href: href! }, [text(label!)])]));
  const payload = {
    note: 'PrivateNote for Dana',
    link: 'https://example.com/pay?token=SECRET',
  };
  return [
    ...opening(
      at,
      'https://shop.example.com/offers',
      page('Corner Shop offers', styles, [box, ...links]),
    ),
    { type: 5, timestamp: at + 1000, data: { tag: 'checkout', payload } },
    ...mouseMoves(at + 1500, box.id),
  ];
}

/** Boxes whose backgrounds are malformed references or valid ones, and a blue header. */
export function brokenStylesPage(at: number) {
  const { text, element, page } = nodes();
  const malformed = 'background:url(/**/"data:image/png;base64,SECRET")';
  const styles = [
    'body{margin:0;font-family:sans-serif}',
    `.broken{${malformed}}`,
    '.top{background:#1d4ed8;color:#ffffff;padding:16px 24px;font-size:22px}',
    'main div{height:40px;margin:8px 24px;border:1px solid #ccc}',
  ].join('\n');
  const boxes = [
    malformed,
    "background:url(/a'SECRETSINGLE.png)",
    'background:url(/a(SECRETPAREN.png)',
    'background:url(/a SECRETSPACE.png)',
    'background:url(/plain.png?t=SECRET)',
    'background:url( "/quoted.png" )',
    'background:url(/esc\\"aped.png)',
  ].map((style) => element('div', { style }));
  const main = element('main', {}, boxes);
  const body = [element('header', { class: 'top' }, [text('Corner Shop styles')]), main];
  return [
    ...opening(
      at,
      'https://shop.example.com/broken-styles',
      page('Corner Shop styles', styles, body),
    ),
    ...mouseMoves(at + 1000, main.id),
  ];
}

/** Links that are not written plainly next to ones that are, and boxes with broken styles. */
export function oddAddressesPage(at: number) {
  const { text, element, page } = nodes();
  // The last rule stays open, so it has to be the end of the style element.
  const styles = [
    '.top{background:#1d4ed8;color:#ffffff;padding:16px 24px;font-size:22px}',
    'body{margin:0;font-family:sans-serif}',
    '.last{color:red;background:url(/CSSLAST',
  ].join('\n');
  const links = [
    '/a LINKSPACE',
    '/caféLINKACCENT',
    "/a'LINKQUOTE",
    '/a(LINKPAREN)',
    '/a\\LINKBACKSLASH',
    '/plain-1_~,+=&;@y:%20z?token=SECRET',
    ' /trimmed?token=SECRET ',
  ].map((href) => element('p', {}, [element('a', { href }, [text('Link')])]));
  const picture = element('img', {
    ...{ src: '/p(PICTUREPAREN).png', alt: 'Product', width: '80', height: '48' },
  });
  const boxes = [
    'background-image:url("/x" CSSAFTER);background-color:#16a34a',
    'background-color:#16a34a;background-image:url(/CSSOPEN',
    'background-color:#16a34a;background-image:url("/CSSSTRING',
    'background-image:url("/CSSEXTRA"));background-color:#16a34a',
    'background-image:url("/a(CSSQUOTEDPAREN).png");background-color:#16a34a',
  ].map((style) => element('div', { style: `height:40px;margin:8px;${style}` }));
  const main = element('main', {}, [...boxes, ...links, picture]);
  const body = [element('header', { class: 'top' }, [text('Corner Shop addresses')]), main];
  return [
    ...opening(
      at,
      'https://shop.example.com/odd-addresses',
      page('Corner Shop addresses', styles, body),
    ),
    ...mouseMoves(at + 1000, main.id),
  ];
}

/** A page drawn with custom properties, on whose orange button the visitor clicks. */
export function menuPage(at: number) {
  const { text, element, page } = nodes();
  const svg = { isSVG: true };
  const styles = [
    ':root{--brand:#1d4ed8;--accent:24 95% 53%;--gap:16px;--next:https://shop.example.com/x?token=SECRET}',
    'body{margin:0;font-family:sans-serif;--props:{"reset":"SECRET"}}',
    '.top{background:var(--brand);color:#ffffff;padding:var(--gap) 24px;font-size:22px}',
    'main{padding:var(--gap) 24px}',
    '.buy{background:hsl(var(--accent));border:0;width:200px;height:60px}',
  ].join('\n');
  const check = element('path', { d: 'M4 12l5 5L20 6', fill: 'none', stroke: '#16a34a' }, [], svg);
  const icon = element(
    'svg',
    { width: '96', height: '96', viewBox: '0 0 24 24' },
    [
      element('symbol', { id: 'check', viewBox: '0 0 24 24' }, [check], svg),
      element('use', { href: '#check' }, [], svg),
    ],
    svg,
  );
  const handler = { onclick: "buy('SECRET')", 'data-props': '{"next":"/x?SECRET"}' };
  const button = element('button', { type: 'button', class: 'buy', ...handler }, [text('Order')]);
  const main = element('main', {}, [element('p', {}, [button]), icon]);
  const body = [element('header', { class: 'top' }, [text('Corner Shop menu')]), main];
  const over = { x: 120, y: 120, id: button.id };
  // rrweb's numbers for the button going down, up, and the click.
  const clicks = [1, 0, 2].map((type, n) => ({
    type: 3,
    timestamp: at + 4000 + n * 50,
    data: { source: 2, type, ...over, pointerType: 0 },
  }));
  return [
    ...opening(at, 'https://shop.example.com/menu', page('Corner Shop menu', styles, body)),
    ...mouseMoves(at + 1000, main.id),
    {
      type: 3,
      timestamp: at + 3500,
      data: { source: 1, positions: [{ ...over, timeOffset: 0 }] },
    },
    ...clicks,
    ...mouseMoves(at + 5500, main.id),
  ];
}

export function ordinaryPage(at: number) {
  const { text, element, page } = nodes();
  const card = element('div', { class: 'card' }, [
    element('a', { href: '/list?page=2#row-5' }, [text('Page 2 of the list')]),
    element('img', { src: '/i.png?size=large', alt: 'Ledger', width: '80', height: '48' }),
  ]);
  const styles = STYLES.replace('?t=SECRET', '?v=3');
  const body = [
    element('header', { class: 'top' }, [text('Harbor Ledger')]),
    element('main', { class: 'columns' }, [element('div', { class: 'column' }, [card])]),
  ];
  return [
    ...opening(at, 'https://ledger.example.com/list?page=1', page('Harbor Ledger', styles, body)),
    ...mouseMoves(at + 1000, card.id),
  ];
}

/** Once for each key: a container that restarts has them. */
async function upload(
  request: HubRequest,
  projectId: string,
  keyName: string,
  url: string,
  uploads: Array<[path: string, events: object[]]>,
): Promise<void> {
  if (!findProject(projectId)) return;
  if (listRumClients(projectId).some((client) => client.name === keyName)) return;
  const { token } = mintRumClient(projectId, keyName);
  for (const [path, events] of uploads) {
    // Not as JSON: a part of a visit is read as the bytes that arrive.
    const body = { ndjson: JSON.stringify({ events, meta: { url } }) };
    const res = await request('POST', path, body, { 'X-RUM-Token': token });
    if (res.status !== 201) {
      throw new Error(
        `Preview fixture: uploading a recording failed with ${res.status}: ${JSON.stringify(res.body)}`,
      );
    }
  }
}

const segmentsOf = (visit: string, view: string, parts: object[][]) =>
  parts.map((events, index): [string, object[]] => [
    `/api/replays/sessions/${SELF_RUNNING}-${visit}/views/${view}/segments/${index}`,
    events,
  ]);

export async function seedRecordings(request: HubRequest, now = Date.now()): Promise<void> {
  const at = now - RECORDED_AGO_MS;
  await upload(request, SELF_RUNNING, KEY_NAME, 'https://shop.example.com/account', [
    ['/api/replays', failedPage(at)],
    ...segmentsOf('visit', 'account', visitParts(at)),
  ]);
  await upload(request, ORDINARY, KEY_NAME, 'https://ledger.example.com/list', [
    ['/api/replays', ordinaryPage(at)],
  ]);
}

export async function seedSignUpVisit(request: HubRequest, now = Date.now()): Promise<void> {
  const parts = signUpParts(now - RECORDED_AGO_MS);
  await upload(
    request,
    SELF_RUNNING,
    SIGN_UP_KEY_NAME,
    'https://shop.example.com/sign-up',
    segmentsOf('sign-up', 'sign-up', parts),
  );
}

export async function seedOffersPage(request: HubRequest, now = Date.now()): Promise<void> {
  await upload(request, SELF_RUNNING, OFFERS_KEY_NAME, 'https://shop.example.com/offers', [
    ['/api/replays', offersPage(now - RECORDED_AGO_MS)],
  ]);
}

export async function seedBrokenStylesPage(request: HubRequest, now = Date.now()): Promise<void> {
  const url = 'https://shop.example.com/broken-styles';
  await upload(request, SELF_RUNNING, BROKEN_STYLES_KEY_NAME, url, [
    ['/api/replays', brokenStylesPage(now - RECORDED_AGO_MS)],
  ]);
}

export async function seedOddAddressesPage(request: HubRequest, now = Date.now()): Promise<void> {
  const url = 'https://shop.example.com/odd-addresses';
  await upload(request, SELF_RUNNING, ODD_ADDRESSES_KEY_NAME, url, [
    ['/api/replays', oddAddressesPage(now - RECORDED_AGO_MS)],
  ]);
}

export async function seedMenuPage(request: HubRequest, now = Date.now()): Promise<void> {
  await upload(request, SELF_RUNNING, MENU_KEY_NAME, 'https://shop.example.com/menu', [
    ['/api/replays', menuPage(now - RECORDED_AGO_MS)],
  ]);
}
