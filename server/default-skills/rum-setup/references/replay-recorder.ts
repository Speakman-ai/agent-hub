/**
 * Session replay for this app. Records the page with rrweb and sends the last minutes
 * to Agent Hub when something fails. When continuous recording is turned on for the
 * project in Agent Hub, it sends the whole visit instead.
 *
 * Before anything is kept or sent, in the first picture of the page and in every change:
 *
 * Never recorded: the value of an input of any type, hidden ones and buttons included, or
 * any other `value` attribute (only how long it is); comments; code in attributes; the
 * document in a `srcdoc`; the query, fragment and password of an address.
 *
 * Masked, a star for each character but spaces: all text of the page, in frames and shadow
 * roots too, and every attribute that is not in the lists below, such as `title`, `alt`,
 * `aria-label`, `placeholder`, `content` and most `data-` attributes.
 *
 * Recorded as it is, since a replay does not look or work like the page without it. Do not
 * put anything private there:
 * - names of elements and attributes, `id`, `class`, `name` and the rest of
 *   `RECORDED_ATTRIBUTES`, and a `data-` attribute whose value is one of `STATES`
 * - styles, with the text in them (`content: "..."`)
 * - the rest of an address: its host and path, and the recipient of a `mailto:` or `tel:`.
 *   A password whose `@` or `:` is percent-encoded counts as a part of the path
 * - which boxes are checked, and which options an app marks with `selected`
 * - images by their address, and those embedded in the page
 * - where the visitor points, clicks and scrolls, and what is selected, but not its text
 *
 * An event the app itself adds with rrweb's `addCustomEvent` only has its addresses cleaned.
 *
 * Requests carry no cookie of any site. Visitors whose browser sends Global Privacy Control
 * or Do Not Track are not recorded.
 *
 * The key is public. It can only add recordings to this project.
 */
type ReplayEvent = { type: number; timestamp: number; data: unknown };

interface RecordFunction {
  // rrweb's own option types differ between its versions.
  (options: any): (() => void) | undefined;
  takeFullSnapshot?: (isCheckout?: boolean) => void;
}

export interface ReplayOptions {
  /** `record` of the rrweb package. */
  record: RecordFunction;
  /** The recording address of Agent Hub. */
  endpoint: string;
  key: string;
  /** Host names where nothing is recorded. Names under them count too. */
  testHosts: string[];
}

const FULL_SNAPSHOT = 2;
const INCREMENTAL = 3;
const META = 4;
const CUSTOM = 5;
/** Of nodes, not of events. */
const TEXT_NODE = 3;
const COMMENT_NODE = 5;
const MINUTE = 60_000;
const KEPT_MS = 3 * MINUTE;
const BETWEEN_ERRORS_MS = 30_000;
/** Agent Hub takes no more events in one part. */
const MAX_EVENTS = 10_000;
/** Below what Agent Hub takes in one request. */
const MAX_BYTES = 12 * 1024 * 1024;
/** Half of what one recording may hold. A page that is larger is not recorded. */
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
/** Recordings in a row of which Agent Hub stored nothing, before the recorder gives up. */
const MAX_REFUSED = 3;
/**
 * What a request may hold that has to outlive the page. Browsers refuse more than 64 KiB
 * for all such requests together.
 */
const LEAVING_BYTES = 60 * 1024;
/** With this much waiting, a part is sent before its time. */
const EARLY_BYTES = 32 * 1024;
const CONFIG_LIMIT_MS = 5000;
const SEND_LIMIT_MS = 20_000;

const isTestHost = (testHosts: string[]): boolean => {
  const { hostname, protocol } = window.location;
  if (!protocol.startsWith('http')) return true;
  return ['localhost', '127.0.0.1', '[::1]', ...testHosts].some(
    (host) => hostname === host || hostname.endsWith(`.${host}`),
  );
};

const optedOut = (): boolean => {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl === true || nav.doNotTrack === '1';
};

/** The key does not count any more. */
const isRevoked = (status: number): boolean => status === 401 || status === 403;
/** Sent again it would be refused again, unlike when Agent Hub is busy or away. */
const isRefusal = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

// Addresses
//
// An address can carry a sign-in link, a reset token or a search. So every address in an
// event loses its whole query, its fragment and a user name or password, before the event
// is kept or sent. There is no list of secret parameter names: one would always miss some.
//
// Addresses can be written in too many ways to find them all. So this works the other way
// round: a value is cut at the first character that could begin a query, a fragment or a
// password, however it is written, unless it is in one of the few harmless forms below.
// When in doubt the replay loses something, not the visitor.
//
// The price: an image or font whose address needs its query (a resized or signed one) may
// be missing in the replay.
//
// What stays: a bare `#name` that points into the same page (SVG `use`, `usemap`, CSS
// `url(#name)`), colors, embedded `data:` images, fonts and media (an SVG only
// when it links to nothing outside of it that could be cut), and paths.

/**
 * Attributes that hold one address and that a replay uses. The last is rrweb's name for the
 * address of a frame it cannot look into.
 */
const URL_ATTRIBUTES = new Set(
  'action background formaction href poster src usemap xlink:href xml:base rr_src'.split(' '),
);
/** Attributes that hold several addresses, with spaces between them. */
const URL_LIST_ATTRIBUTES = new Set(['imagesrcset', 'srcset']);
/**
 * All other attributes that are recorded, in lower case: how a page is laid out, drawn and
 * what state it is in. What is missing here is masked, so when in doubt leave it out.
 */
const RECORDED_ATTRIBUTES = new Set(
  // Structure and state. Without `name` radio buttons and slots do not find each other.
  (
    'id class name for form slot part exportparts is style _csstext type role dir lang hidden ' +
    'tabindex open popover inert disabled readonly required multiple checked selected ' +
    'indeterminate contenteditable draggable ' +
    'aria-atomic aria-busy aria-checked aria-current aria-disabled aria-expanded ' +
    'aria-haspopup aria-hidden aria-invalid aria-live aria-modal aria-multiline ' +
    'aria-multiselectable aria-orientation aria-pressed aria-readonly aria-required ' +
    'aria-selected aria-sort ' +
    'data-align data-orientation data-side data-size data-slot data-state data-theme data-variant ' +
    // Tables, lists and sizes, old ways to style included.
    'width height size cols rows wrap colspan rowspan span start reversed align valign bgcolor ' +
    'color face border bordercolor cellpadding cellspacing nowrap hspace vspace clear compact ' +
    'noshade frame rules frameborder marginwidth marginheight scrolling ' +
    // How styles, images, frames and media load.
    'rel as media sizes charset http-equiv crossorigin referrerpolicy loading sandbox controls ' +
    'autoplay loop muted playsinline preload shape coords ' +
    // SVG.
    'xmlns xmlns:xlink xml:space version viewbox preserveaspectratio d points pathlength ' +
    'x y x1 x2 y1 y2 cx cy r rx ry fx fy fr dx dy z rotate transform transform-origin offset ' +
    'gradientunits gradienttransform spreadmethod patternunits patterncontentunits ' +
    'patterntransform maskunits maskcontentunits clippathunits filterunits primitiveunits ' +
    'markerunits markerwidth markerheight refx refy orient textlength lengthadjust startoffset ' +
    'in in2 result operator mode values stddeviation basefrequency numoctaves seed stitchtiles ' +
    'scale xchannelselector ychannelselector radius order kernelmatrix divisor bias targetx ' +
    'targety edgemode preservealpha surfacescale specularconstant specularexponent ' +
    'diffuseconstant limitingconeangle azimuth elevation pointsatx pointsaty pointsatz ' +
    'tablevalues slope intercept amplitude exponent k1 k2 k3 k4 ' +
    'attributename attributetype begin dur end repeatcount repeatdur calcmode keytimes ' +
    'keysplines keypoints additive accumulate ' +
    'fill-opacity fill-rule stroke-width stroke-opacity stroke-linecap stroke-linejoin ' +
    'stroke-miterlimit stroke-dasharray stroke-dashoffset opacity display visibility overflow ' +
    'clip clip-rule stop-color stop-opacity flood-color flood-opacity lighting-color ' +
    'color-interpolation color-interpolation-filters font-family font-size font-size-adjust ' +
    'font-stretch font-style font-variant font-weight letter-spacing word-spacing text-anchor ' +
    'text-decoration text-rendering dominant-baseline alignment-baseline baseline-shift ' +
    'writing-mode direction unicode-bidi shape-rendering image-rendering vector-effect ' +
    'paint-order pointer-events ' +
    // What rrweb adds.
    'rr_width rr_height rr_open_mode rr_mediastate'
  ).split(' '),
);
/** What a `data-` attribute may say, since styles often depend on it. */
const STATES =
  /^(?:|true|false|on|off|open|opened|closed|active|inactive|checked|unchecked|indeterminate|mixed|selected|visible|hidden|enabled|disabled|expanded|collapsed|loading|loaded|entering|entered|exiting|exited|top|right|bottom|left|center|start|end|horizontal|vertical|light|dark|auto|none)$/i;
const PAGE_REFERENCE_ATTRIBUTES = new Set(['href', 'usemap', 'xlink:href']);
const STYLE_ATTRIBUTES = /^(?:fill|stroke|filter|clip-path|mask|cursor|marker(?:-\w+)?)$/;
/** Code and whole documents. A replay does not use them: it has the frame's own nodes. */
const DROPPED_ATTRIBUTES = /^(?:on\w+|srcdoc)$/;

/** Text without any of these has nothing to remove. Nearly all text ends here. */
const MAY_HOLD_SECRET = /[?#@\\%&]|data:|[a-z][\t\n\r]+[a-z:]/i;
/** The end of what may stay of an address. The encoded forms are of an address inside it. */
const URL_END = /(?:[?#]|%(?:25)*(?:3f|23|2f%(?:25)*2f))[^]*$/i;
/**
 * Where text may go on with a secret: `?` unless nothing follows it, `#` unless it begins a
 * color, a password (browsers allow spaces in it), a `data:` address inside of text, any
 * backslash (`\u003f`), and the same as percent codes or entities.
 */
const SUSPECT =
  /\?(?!\s*$)|([^\s:;=,(['"])#|#(?!(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\w-]))|\/\/[^/]*@|\/[^/:]*:[^/]*@|:[^:/]*@|\\|%(?:25)*(?:3f|23|40|2f%(?:25)*2f)|data:[\w.+-]*[/,;]|&(?:quest|num|commat|colon|sol|bsol|percnt);/i;
/** At the end of what is left: maybe a password whose `@` was what the text was cut at. */
const OPEN_PASSWORD = /[\\/](?:[\\/][^\\/]*|[^\\/:]*:[^\\/]*)$/;
/** A size in a `srcset`, or an address from its beginning. */
const LIST_PART = /^(?:[\d.]+[wxh],?|(?:[a-z][a-z0-9+.-]*:|\.{0,2}\/)\S*)$/i;
const PAGE_REFERENCE = /^\s*#[\w.:-]*\s*$/;
const DATA_URL = /^\s*data:/i;
/** What an image, a font or a recording begins with that is not text. */
const BINARY_DATA_URL =
  /^\s*data:(?:(?:image|font|audio|video)\/(?!svg)[\w.-]+|application\/(?:(?:x-)?font[\w-]*|vnd\.ms-fontobject))(?:;charset=[\w-]+)?;base64,/i;
const NOT_BASE64 = /[^\w+/=\s%-]|%(?!2b|2f|3d)/i;
const SVG_DATA_URL =
  /^\s*data:image\/svg\+xml(?:;(?:charset=)?(?:utf-?8|us-ascii|iso-8859-1))?(;base64)?,/i;
/** The prolog of an SVG, and names of its own parts. */
const SVG_HARMLESS =
  /^\s*<\?xml [^?<>]*\?>|url\((["']?)#[\w.:-]+\1\)|\bhref\s*=\s*(["'])#[\w.:-]+\2/gi;
/** Comments, entities, scripts and bytes that are no text in the usual encoding. */
const SVG_UNREADABLE = /<!|<\s*(?:\w+:)?script|[^\t\n\r\x20-￿]/i;
/** The whole text is one address. */
const ONLY_URL = /^\s*(?:[a-z][a-z0-9+.-]*:[\\/]|\.{0,2}\/|\?)\S*\s*$/i;

const CSS_ESCAPE = /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[^]))/gi;
/** What an escape may stand for in a value, outside of `url(...)` and strings. */
const CSS_PLAIN_ESCAPE = /[^?#@%/:\\;&=0-9]/;
/** In this order, with a name for each part that is looked at. The rest separates them. */
const CSS_PARTS = new RegExp(
  [
    /(?<escape>\\(?:[0-9a-f]{1,6}(?:\r\n|[ \t\r\n\f])?|\r\n|[^]))/,
    /(?<comment>\/\*[^]*?(?:\*\/|$))/,
    /(?<open>url\(\s*)(?<url>"[^"\\]*(?:\\[^][^"\\]*)*"?|'[^'\\]*(?:\\[^][^'\\]*)*'?|[^)"'\s][^)]*)/,
    /(?<text>"[^"\\\n]*(?:\\[^][^"\\\n]*)*"?|'[^'\\\n]*(?:\\[^][^'\\\n]*)*'?)/,
    /(?<end>[;{}])/,
    // Minified styles write `1px solid#fff`.
    /(?<color>(?:solid|dashed|dotted|double|groove|ridge|inset|outset|[\d.]{1,12}(?:px|r?em|%)?)?#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\w\\-]))/,
    /(?<embedded>data\s*:|base64\s*,)/,
    /(?<word>u\+[0-9a-f]*\?+|[\w-]+)/,
    /(?<path>\/[^\s"'<>;{})\\]*)/,
    /(?<hash>#)/,
    /(?<at>@)/,
    /(?<query>\?|%(?:25)*(?:3f|23|40|2f))/,
  ]
    .map((part) => part.source)
    .join('|'),
  'gi',
);

const cutUrl = (url: string): string =>
  /^\s*javascript:/i.test(url)
    ? 'javascript:'
    : url
        .replace(URL_END, '')
        .replace(/([\\/][\\/])[^\\/]*@/g, '$1')
        .replace(/^(\s*(?:https?|wss?|ftp):[\\/]?)[^\\/]*@/i, '$1');

/** No link, in any spelling. It is text with addresses of its own, unlike other images. */
const isPlainSvg = (url: string, header: RegExpExecArray): boolean => {
  const body = url.slice(header[0].length);
  const svg = header[1]
    ? atob(decodeURIComponent(body))
    : decodeURIComponent(body.replace(/%(?![0-9a-f]{2})/gi, '%25'));
  return !SVG_UNREADABLE.test(svg) && !SUSPECT.test(svg.replace(SVG_HARMLESS, ''));
};

/** Embedded images, fonts and media stay as they are, or go when that is not safe. */
const cleanDataUrl = (url: string): string => {
  const binary = BINARY_DATA_URL.exec(url);
  if (binary && !NOT_BASE64.test(url.slice(binary[0].length))) return url;
  try {
    const svg = SVG_DATA_URL.exec(url);
    if (svg && isPlainSvg(url, svg)) return url;
  } catch {
    // Not what it says it is.
  }
  return 'data:,';
};

/** Without line breaks and tabs, and without control characters before it. */
const asBrowsersRead = (url: string): string =>
  url.replace(/[\t\n\r]+/g, '').replace(/^[\0-\x20]+/, '');

const cleanUrl = (url: string): string => {
  const read = asBrowsersRead(url);
  const clean = DATA_URL.test(read) ? cleanDataUrl(read) : cutUrl(read);
  return clean === read ? url : clean;
};

const cleanUrlOrReference = (url: string): string =>
  PAGE_REFERENCE.test(url) ? url : cleanUrl(url);

/** Text of any kind that may be an address or have some in it. */
const cleanText = (text: string): string => {
  if (!MAY_HOLD_SECRET.test(text)) return text;
  if (DATA_URL.test(asBrowsersRead(text))) return cleanUrl(text);
  const rest = ONLY_URL.test(text) ? cutUrl(text) : text;
  const found = SUSPECT.exec(rest);
  if (!found) return rest;
  return rest.slice(0, found.index + (found[1]?.length ?? 0)).replace(OPEN_PASSWORD, '');
};

/**
 * A `srcset` may end an address with a comma, which separates it from the next one. After
 * an address that was cut, words are left out until one is surely not the rest of it.
 */
const cleanUrlList = (urls: string): string => {
  let cut = false;
  return urls
    .replace(/\/\/[^/]*@/g, '//')
    .split(/(\s+)/)
    .map((part) => {
      if (!part.trim() || (cut && !LIST_PART.test(part))) return part.trim() ? '' : part;
      const clean = cleanText(cleanUrl(part));
      cut = clean !== part;
      return cut && part.endsWith(',') ? `${clean},` : clean;
    })
    .join('');
};

/** Without its class names a page looks wrong, so what cannot be of an address stays. */
const cleanClass = (names: string): string => {
  let cut = false;
  return names.replace(/\/\/[^/]*@[^]*$/, '').replace(/\S+/g, (name) => {
    cut ||= /[?%&@\\]|[\w./-]#|data:/i.test(name) && (name.includes('?') || SUSPECT.test(name));
    return cut || SUSPECT.test(name) ? '' : name;
  });
};

const unescapeCss = (css: string, wanted: RegExp): string =>
  css.replace(CSS_ESCAPE, (escape, hex?: string, char?: string) => {
    const code = hex ? parseInt(hex, 16) : 0;
    const plain = hex ? String.fromCodePoint(code > 0x10ffff ? 0xfffd : code) : char!;
    return wanted.test(plain) ? plain : escape;
  });

/** The inside of `url(...)` or of a string. */
const cleanCssValue = (value: string, isUrl: boolean): string => {
  if (PAGE_REFERENCE.test(value)) return value;
  const plain = unescapeCss(value, /[^]/);
  const clean = isUrl ? cleanUrl(plain) : cleanText(/\s/.test(plain) ? plain : cleanUrl(plain));
  if (clean === plain) return value;
  // Without its escapes, a quote or a bracket would end it early.
  return plain === value ? clean : clean.replace(/["'()\\\s][^]*$/, '');
};

/**
 * Addresses belong in `url(...)` and strings, which are cleaned in place. Whatever else in
 * a declaration could be a part of one takes the whole declaration with it. A selector may
 * hold `#name` and escapes, and is told apart by the `{` after it.
 */
const cleanCss = (css: string, isAttribute = false): string => {
  // Letters first: `u\72l(` is `url(` too.
  const plain = unescapeCss(css, /^[a-z]$/i);
  const done: string[] = [];
  let current = '';
  let isEmpty = true;
  let doubt = 0;
  const finish = (end: string) => {
    const isSelector = end === '{' && !isAttribute && !/^\s*--/.test(current);
    done.push(doubt > (isSelector ? 1 : 0) ? '' : current, end);
    current = '';
    isEmpty = true;
    doubt = 0;
  };
  let last = 0;
  for (const match of plain.matchAll(CSS_PARTS)) {
    const part = match[0];
    const is = match.groups!;
    const between = plain.slice(last, match.index);
    const before = plain[match.index - 1] ?? ' ';
    last = match.index + part.length;
    current += between;
    isEmpty &&= !between.trim();
    if (is.end) {
      finish(part);
    } else if (is.comment) {
      // rrweb marks with this one where the text of a style element was split.
      current += part === '/* rr_split */' ? part : '/**/';
    } else {
      const inside = is.url ?? is.text;
      if (inside !== undefined) {
        const quote = /^["']/.test(inside) ? inside[0]! : '';
        const closed = quote && inside.length > 1 && inside.endsWith(quote) ? quote : '';
        const value = inside.slice(quote.length, inside.length - closed.length);
        current += (is.open ?? '') + quote + cleanCssValue(value, !!is.open) + closed;
      } else {
        current += part;
      }
      const isDoubtful =
        is.hash ||
        is.embedded ||
        (is.color && !/[\s:,(]/.test(before)) ||
        (is.escape && !CSS_PLAIN_ESCAPE.test(unescapeCss(part, /[^]/)));
      const isWrong =
        is.query ||
        (is.at && !isEmpty) ||
        (is.path && (cutUrl(part) !== part || SUSPECT.test(part)));
      doubt = Math.max(doubt, isWrong ? 2 : isDoubtful ? 1 : 0);
      isEmpty = false;
    }
  }
  current += plain.slice(last);
  finish('');
  return done.join('');
};

const cleanDeclaration = (property: string, value: string): string => {
  const before = `${property}:`;
  const clean = cleanCss(before + value, true);
  return clean.startsWith(before) ? clean.slice(before.length) : '';
};

// Text and values
//
// Nothing here looks at what a text says. rrweb masks most text itself, but not the value of
// hidden inputs and buttons, not what is directly in a shadow root, and no attribute. So all
// of it is masked here again, and what rrweb has masked stays as it is.

/** No other type than text is expected, so nothing of it is kept. `null` says it was removed. */
const maskWith =
  (mask: (text: string) => string) =>
  (value: unknown): unknown =>
    typeof value === 'string' ? mask(value) : value == null ? value : '';
/** As rrweb masks text. The spaces keep the lines of a paragraph where they are. */
const starWords = (text: string): string => text.replace(/\S/g, '*');
const maskText = maskWith(starWords);
/** As rrweb masks inputs. */
const maskValue = maskWith((text) => '*'.repeat(text.length));

const cleanAttribute = (name: string, value: string): string => {
  const lower = name.toLowerCase();
  if (DROPPED_ATTRIBUTES.test(lower)) return '';
  // Before the quick check, which reads less carefully than a browser reads an address.
  if (PAGE_REFERENCE_ATTRIBUTES.has(lower)) return cleanUrlOrReference(value);
  if (URL_ATTRIBUTES.has(lower)) return cleanUrl(value);
  const isRecorded =
    RECORDED_ATTRIBUTES.has(lower) ||
    URL_LIST_ATTRIBUTES.has(lower) ||
    STYLE_ATTRIBUTES.test(lower) ||
    (lower.startsWith('data-') && STATES.test(value));
  if (!isRecorded) return starWords(value);
  if (!MAY_HOLD_SECRET.test(value)) return value;
  if (lower === 'style' || lower === '_csstext') return cleanCss(value, lower === 'style');
  if (STYLE_ATTRIBUTES.test(lower)) return cleanDeclaration(lower, value);
  if (URL_LIST_ATTRIBUTES.has(lower)) return cleanUrlList(value);
  if (lower === 'class') return cleanClass(value);
  return cleanText(value);
};

/** What cannot be cleaned is left out. */
const cleaned = (value: string, clean: (value: string) => string): string => {
  try {
    return clean(value);
  } catch {
    return '';
  }
};

/**
 * The value with its members changed, without those whose name is doubtful: broken markup
 * can make a piece of an address the name of an attribute. A copy when any did change:
 * rrweb still uses the objects it hands out.
 */
const mapped = <T>(value: T, change: (member: any, key: string) => unknown): T => {
  if (!value || typeof value !== 'object') return value;
  let copy: any;
  for (const key of Object.keys(value)) {
    const before = (value as any)[key];
    const isNameClean = !MAY_HOLD_SECRET.test(key) || cleanText(key) === key;
    const after = isNameClean ? change(before, key) : undefined;
    if (after === before && isNameClean) continue;
    copy ??= Array.isArray(value) ? [...value] : { ...value };
    if (isNameClean) copy[key] = after;
    else delete copy[key];
  }
  return copy ?? value;
};

const cleanAll = (value: unknown, clean: (value: string) => string): unknown =>
  typeof value === 'string'
    ? MAY_HOLD_SECRET.test(value)
      ? cleaned(value, (text) => clean(text))
      : value
    : mapped(value, (member) => cleanAll(member, clean));

const cleanAttributes = (attributes: unknown): unknown =>
  mapped(attributes, (value, name) => {
    // Of any element: a change does not say whether it is of an input.
    if (name.toLowerCase() === 'value') return maskValue(value);
    if (typeof value === 'string') return cleaned(value, (text) => cleanAttribute(name, text));
    if (!value || typeof value !== 'object') return value;
    // Changed styles come as an object of properties.
    if (name !== 'style') return '';
    return mapped(value, (style, property) =>
      cleanAll(style, (css) => cleanDeclaration(property, css)),
    );
  });

/** Of everything that has no meaning known here, and so of whatever rrweb may add. */
const cleanRest = (value: unknown): unknown => cleanAll(value, cleanText);

/**
 * The numbers of the style elements seen so far. Their text is CSS and stays, but rrweb
 * hands out what is added to one later as plain text, with the number of its parent.
 */
type StyleIds = Set<unknown>;

/** Documents of frames and shadow roots are children like any other. */
const cleanNode = (node: any, styles: StyleIds, isInStyle = false): unknown => {
  const isStyleElement = String(node?.tagName).toLowerCase() === 'style';
  if (isStyleElement) styles.add(node.id);
  return mapped(node, (value, key) => {
    if (key === 'attributes') return cleanAttributes(value);
    if (key === 'childNodes') {
      return mapped(value, (child) => cleanNode(child, styles, isStyleElement && !child?.isShadow));
    }
    if (key === 'systemId') return cleanAll(value, cleanUrl);
    if (key !== 'textContent') return cleanRest(value);
    // Nobody sees a comment in a replay.
    if (node.type === COMMENT_NODE) return '';
    const isCss = node.type === TEXT_NODE && (isInStyle || node.isStyle === true);
    return isCss && typeof value === 'string' ? cleaned(value, cleanCss) : maskText(value);
  });
};

const cleanAdded = (added: any, styles: StyleIds): unknown =>
  mapped(added, (value, key) => {
    if (key !== 'node') return cleanRest(value);
    const isInStyle = value?.type === TEXT_NODE && !value.isShadow && styles.has(added.parentId);
    const node = cleanNode(value, styles, isInStyle) as object;
    // rrweb's own mark. Agent Hub cleans each part of a visit again without the ones before.
    return isInStyle ? { ...node, isStyle: true } : node;
  });

const cleanMutation = (data: unknown, styles: StyleIds): unknown =>
  mapped(data, (list, kind) => {
    if (kind === 'adds') return mapped(list, (added) => cleanAdded(added, styles));
    if (kind === 'attributes') {
      return mapped(list, (change) =>
        mapped(change, (value, key) =>
          key === 'attributes' ? cleanAttributes(value) : cleanRest(value),
        ),
      );
    }
    if (kind !== 'texts') return cleanRest(list);
    return mapped(list, (change) =>
      mapped(change, (value, key) => (key === 'value' ? maskText(value) : cleanRest(value))),
    );
  });

/** What was entered, or set by a script. rrweb leaves that of hidden inputs and boxes as it is. */
const cleanInput = (data: unknown): unknown =>
  mapped(data, (value, key) => (key === 'text' ? maskValue(value) : cleanRest(value)));

const cleanStyleChange = (data: unknown): unknown =>
  mapped(data, (set, name) =>
    name === 'set'
      ? mapped(set, (value, key) =>
          key === 'value'
            ? cleanAll(value, (css) => cleanDeclaration(String(set.property), css))
            : cleanRest(value),
        )
      : cleanRest(set),
  );

const cleanData = (type: number, data: any, styles: StyleIds): unknown => {
  if (type === FULL_SNAPSHOT) {
    // It names every node again.
    styles.clear();
    return mapped(data, (value, key) =>
      key === 'node' ? cleanNode(value, styles) : cleanRest(value),
    );
  }
  if (type === META) return cleanAll(data, cleanUrl);
  if (type !== INCREMENTAL) return cleanRest(data);
  if (data?.source === MUTATION) return cleanMutation(data, styles);
  if (data?.source === INPUT) return cleanInput(data);
  if (data?.source === STYLE_DECLARATION) return cleanStyleChange(data);
  return ONLY_CSS.has(data?.source) ? cleanAll(data, cleanCss) : cleanRest(data);
};

/** Sources of rrweb's incremental events. */
const MUTATION = 0;
const INPUT = 5;
const STYLE_DECLARATION = 13;
/** Style sheet rules, fonts and adopted style sheets. */
const ONLY_CSS = new Set([8, 10, 15]);

/**
 * Makes a function that returns an event without what the head of this file says is not
 * recorded. One for each recording, since it remembers which elements hold styles; without
 * that it masks more. Kinds this recorder does not turn on (custom events, and plugins such
 * as console or network) only have their addresses cleaned.
 * Never throws: an event that cannot be cleaned becomes an empty one.
 */
export function createEventCleaner(): <T extends { type: number; data?: unknown }>(event: T) => T {
  const styles: StyleIds = new Set();
  return (event) => {
    try {
      return mapped(event, (value, key) =>
        key === 'data' ? cleanData(event.type, value, styles) : cleanRest(value),
      );
    } catch {
      // Still an event, since parts of a recording are numbered by their events.
      return { ...event, type: CUSTOM, data: { tag: 'not-recorded', payload: {} } };
    }
  };
}

/** Resolves with a function that stops recording. Never rejects and never throws. */
export async function startReplayRecorder(options: ReplayOptions): Promise<() => void> {
  const { record, endpoint, key, testHosts } = options;
  const nothing = () => {};
  if (typeof window === 'undefined' || isTestHost(testHosts) || optedOut()) return nothing;
  const headers = { 'Content-Type': 'application/json', 'X-RUM-Token': key };
  // `omit`: the browser sends no cookie to Agent Hub and keeps none from it.
  const common = { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' } as const;

  let policy: {
    /** Of all visits, when the project samples in two steps. */
    effectiveReplaySampleRate?: number | null;
    sampleRate?: number | null;
    continuous?: boolean;
    flushIntervalMs?: number | null;
  };
  try {
    const res = await fetch(`${endpoint}/config`, {
      ...{ ...common, headers },
      signal: AbortSignal.timeout(CONFIG_LIMIT_MS),
    });
    // Turned off for this key, or Agent Hub is away: the page goes on without it.
    if (!res.ok) return nothing;
    policy = await res.json();
  } catch {
    return nothing;
  }
  if (Math.random() >= (policy.effectiveReplaySampleRate ?? policy.sampleRate ?? 1)) return nothing;

  const sizeOf = (text: string) => new TextEncoder().encode(text).length;
  const bodyOf = (events: ReplayEvent[]) =>
    JSON.stringify({ events, meta: { page: window.location.pathname } });
  const post = (path: string, body: string, keepalive: boolean) =>
    fetch(endpoint + path, {
      ...common,
      ...{ method: 'POST', headers, body, keepalive },
      signal: AbortSignal.timeout(SEND_LIMIT_MS),
    });
  const hasSnapshot = (events: ReplayEvent[]) => events.some((e) => e.type === FULL_SNAPSHOT);

  /** Not sent, or sent and not confirmed. */
  let kept: ReplayEvent[] = [];
  let stopRecording: (() => void) | undefined;
  const clean = createEventCleaner();
  let stopped = false;

  const snapshotNow = () => {
    try {
      record.takeFullSnapshot?.(true);
    } catch {
      // The recording has ended.
    }
  };

  let soon: ReturnType<typeof setTimeout> | undefined;
  /**
   * Events arrive in the middle of rrweb's own work, a new snapshot included. What can ask
   * for another snapshot must not happen inside of that, or one would nest in the other.
   */
  const afterEvent = (work: () => unknown) => {
    soon ??= setTimeout(() => {
      soon = undefined;
      if (!stopped) work();
    }, 0);
  };

  // When something fails: the last minutes

  let nextErrorAt = -Infinity;
  /** Errors in a row whose recording was not stored, and those that were refused. */
  let errorsLost = 0;
  let errorsRefused = 0;

  const keepLastMinutes = () => {
    const oldest = Date.now() - KEPT_MS;
    const starts = kept.flatMap((e, i) => (e.type === FULL_SNAPSHOT ? [i] : []));
    const from = starts.filter((i) => kept[i]!.timestamp <= oldest).pop();
    if (from) kept = kept.slice(kept[from - 1]?.type === META ? from - 1 : from);
    if (kept.length > MAX_EVENTS) {
      kept = [];
      afterEvent(snapshotNow);
    }
  };

  const onError = async () => {
    if (Date.now() < nextErrorAt || !hasSnapshot(kept)) return;
    // Set before the answer, which can take a while: a page can fail many times a second.
    nextErrorAt = Date.now() + BETWEEN_ERRORS_MS * 2 ** Math.min(errorsLost, 6);
    let events = kept;
    let body = bodyOf(events);
    // Too much for one request: leave out the oldest part, up to the next snapshot.
    while (sizeOf(body) > MAX_BYTES) {
      const first = events.findIndex((e) => e.type === FULL_SNAPSHOT);
      const next = events.findIndex((e, i) => i > first && e.type === FULL_SNAPSHOT);
      if (next < 0) return;
      events = events.slice(next);
      body = bodyOf(events);
    }
    let status = 0;
    try {
      status = (await post('', body, sizeOf(body) <= LEAVING_BYTES)).status;
    } catch {
      // No answer.
    }
    if (status >= 200 && status < 300) {
      errorsLost = 0;
      errorsRefused = 0;
      return;
    }
    // A later failure sends it, after a wait that grows.
    errorsLost++;
    if (isRefusal(status)) errorsRefused++;
    if (isRevoked(status) || errorsRefused >= MAX_REFUSED) stop();
  };

  // Continuous: the whole visit, in parts of one recording

  let stream = crypto.randomUUID();
  /** Of all in `kept`, and of what came since the last try. */
  let allBytes = 0;
  let keptBytes = 0;
  let lastFlush = -Infinity;
  let sending = false;
  /** Tries in a row without an answer, or with one that says Agent Hub is busy. */
  let failures = 0;
  /** A large request that failed is not repeated before this. */
  let retryAt = 0;
  let refused = 0;
  /** An ordinary request ends with the page. One that outlives it takes up room meanwhile. */
  let onItsWay = { count: 0, outlivingBytes: 0 };
  /**
   * How many events Agent Hub has confirmed: the number of the first one in `kept`. Every
   * request says which event it begins with, and Agent Hub leaves out what it has. So what
   * had no answer is sent again, and it does not matter which request arrives first.
   */
  let confirmed = 0;

  const path = () => `/${stream}/events?from=${confirmed}`;

  /** Go on in a new recording. Not for ever: what refuses each new one will not change. */
  const startAfresh = () => {
    refused = confirmed === 0 ? refused + 1 : 0;
    if (refused >= MAX_REFUSED) return stop();
    stream = crypto.randomUUID();
    kept = [];
    allBytes = 0;
    keptBytes = 0;
    confirmed = 0;
    sending = false;
    failures = 0;
    retryAt = 0;
    lastFlush = -Infinity;
    snapshotNow();
  };

  const isFull = () => kept.length >= MAX_EVENTS || allBytes >= MAX_BYTES;

  /** Send what is waiting. It is kept until Agent Hub has confirmed it. */
  const flush = async (): Promise<void> => {
    if (stopped) return;
    // Agent Hub has been away for long.
    if (isFull()) return startAfresh();
    if (Date.now() < retryAt) return;
    // The first request has to hold the snapshot everything else builds on.
    if (sending || !kept.length || (confirmed === 0 && !hasSnapshot(kept))) return;
    const count = kept.length;
    const body = bodyOf(kept);
    const bytes = sizeOf(body);
    if (bytes > MAX_BYTES) return startAfresh();
    const outlives = bytes <= LEAVING_BYTES;
    const to = stream;
    sending = true;
    onItsWay = { count, outlivingBytes: outlives ? bytes : 0 };
    keptBytes = 0;
    lastFlush = Date.now();
    let status = 0;
    try {
      status = (await post(path(), body, outlives)).status;
    } catch {
      // No answer. It may be stored all the same.
    }
    // Another recording has begun meanwhile.
    if (stopped || to !== stream) return;
    sending = false;
    if (status >= 200 && status < 300) {
      kept = kept.slice(count);
      confirmed += count;
      allBytes = keptBytes;
      failures = 0;
    } else if (isRevoked(status)) {
      // The key was revoked.
      stop();
    } else if (isRefusal(status)) {
      // This recording is full or closed. Go on in a new one.
      startAfresh();
    } else {
      failures++;
      if (!outlives) retryAt = Date.now() + MINUTE * 2 ** Math.min(failures - 1, 4);
    }
  };

  const addToVisit = (event: ReplayEvent) => {
    const size = JSON.stringify(event).length;
    keptBytes += size;
    allBytes += size;
    const waiting =
      confirmed === 0 || failures > 0 || keptBytes >= EARLY_BYTES || kept.length >= MAX_EVENTS / 2;
    // The first snapshot goes at once: it is often too large to be sent when the page is
    // left, and without it a short visit leaves nothing.
    if (isFull() || (waiting && Date.now() - lastFlush >= MINUTE)) afterEvent(flush);
  };

  /** The page is still there and may come back, so an ordinary request is safe. */
  const onHidden = () => {
    if (document.visibilityState === 'hidden') void flush();
  };

  /** As many events as fit, from the beginning: a replay cannot skip any. */
  const beginningOf = (events: ReplayEvent[], room: number): ReplayEvent[] => {
    let left = room - sizeOf(bodyOf([]));
    const fits = events.findIndex((e) => (left -= sizeOf(JSON.stringify(e)) + 1) < 0);
    return fits < 0 ? events : events.slice(0, fits);
  };

  const onLeave = (leaving: { persisted?: boolean }) => {
    // Kept by the browser for the back button, and goes on from there.
    if (leaving.persisted) return void flush();
    // One request, with all that is not confirmed or its beginning. What is on its way may
    // still arrive, before this one or after it, or end with the page.
    const last = beginningOf(kept, LEAVING_BYTES - (sending ? onItsWay.outlivingBytes : 0));
    const known = sending && onItsWay.outlivingBytes ? onItsWay.count : 0;
    if (last.length <= known || (confirmed === 0 && !hasSnapshot(last))) return;
    void post(path(), bodyOf(last), true).catch(() => {});
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearTimeout(soon);
    kept = [];
    window.removeEventListener('pagehide', onLeave);
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onError);
    stopRecording?.();
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    stopRecording = record({
      emit: (recorded: ReplayEvent) => {
        if (stopped) return;
        // Too large to be of use, and to be captured again and again on a visitor's machine.
        if (
          recorded.type === FULL_SNAPSHOT &&
          sizeOf(JSON.stringify(recorded)) > MAX_SNAPSHOT_BYTES
        ) {
          return stop();
        }
        const event = clean(recorded);
        kept.push(event);
        if (policy.continuous) addToVisit(event);
        else if (event.type === FULL_SNAPSHOT || kept.length > MAX_EVENTS) keepLastMinutes();
      },
      // The parts of a visit build on one snapshot. More of them only make it larger.
      ...(policy.continuous ? {} : { checkoutEveryNms: MINUTE }),
      // Not relied on: `clean` masks all of it again, with what rrweb leaves out.
      maskAllInputs: true,
      maskTextSelector: '*',
    });
  } catch {
    return nothing;
  }
  // The first snapshot is taken before `record` returns.
  if (stopped) {
    stopRecording?.();
    return nothing;
  }

  if (policy.continuous) {
    timer = setInterval(() => void flush(), Math.max(MINUTE, policy.flushIntervalMs ?? 5 * MINUTE));
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onHidden);
  } else {
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onError);
  }
  return stop;
}
