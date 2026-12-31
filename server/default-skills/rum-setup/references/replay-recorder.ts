/**
 * Session replay for this app. Records the page with rrweb and sends the last minutes
 * to Agent Hub when something fails. When continuous recording is turned on for the
 * project in Agent Hub, it sends the whole visit instead.
 *
 * Before anything is kept or sent, in the first picture of the page and in every change:
 *
 * Addresses. Where a page holds an address (a link, an image, a form, a reference in a
 * style), only a plain web address is recorded: `http` or `https`, with its host, port and
 * path. User name, password, query and fragment are never copied. An address relative to the
 * page is recorded as its path. Everything else there is replaced by `about:blank` without
 * looking into it: `data:`, `blob:`, `javascript:`, `mailto:`, any other scheme, and what is
 * no address at all.
 * An address, in an attribute or in CSS, is parsed only if it consists of plain address
 * characters (`PLAIN_ADDRESS`). With any other character in it, such as a quote, a backslash, a
 * parenthesis, a space or a letter that is not ASCII, it is replaced unseen. CSS whose strings
 * or parentheses do not close loses the declaration.
 * So images embedded in the page stay blank in a replay, and so does what a page draws by a
 * reference into itself (`#icon`). An image or font whose address needs its query, or is
 * written with other characters, may be missing.
 *
 * Never recorded: the value of an input of any type, hidden ones and buttons included, or
 * any other `value` attribute (only how long it is); comments; code in attributes; the
 * document in a `srcdoc`.
 *
 * Masked, a star for each character but spaces: all text of the page, in frames and shadow
 * roots too, every attribute that is not in the lists below, such as `title`, `alt`,
 * `aria-label`, `placeholder`, `content` and most `data-` attributes, and all text in events
 * this recorder does not turn on, such as those of rrweb's `addCustomEvent` or its plugins.
 *
 * Recorded as it is, since a replay does not look or work like the page without it. Do not
 * put anything private there:
 * - names of elements and attributes, `id`, `class`, `name` and the rest of
 *   `RECORDED_ATTRIBUTES`, unless they hold a character that a query, a fragment or a password
 *   needs (`isPlain`), and a `data-` attribute whose value is one of `STATES`
 * - styles, with the text in them (`content: "..."`) under the same condition
 * - the path of an address, with all that is written in it, another address included
 * - which boxes are checked, and which options an app marks with `selected`
 * - where the visitor points, clicks and scrolls, and what is selected, but not its text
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
// The rule is at the head of this file. The browser's own parser says what an address is, and
// what is recorded is put together from its parts. Nothing is searched for secrets, so there
// is no way of writing one that has to be known here.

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
/** Of the recorded ones, those where a colon is usual. In others it could begin an address. */
const COLON_ATTRIBUTES =
  /^(?:id|class|name|for|form|slot|part|exportparts|media|sizes|xmlns(?::xlink)?|attributename)$/;
const STYLE_ATTRIBUTES = /^(?:fill|stroke|filter|clip-path|mask|cursor|marker(?:-\w+)?)$/;
/** What an element, an attribute or a style property is called. */
const NAME = /^[\w:.-]+$/;
/** What a node, a changed style or a custom event is called. All other text is masked. */
const NODE_NAMES = /^(?:tagName|name|compatMode)$/;
const STYLE_NAMES = /^(?:property|priority)$/;
const EVENT_NAMES = /^tag$/;
/** Code and whole documents. A replay does not use them: it has the frame's own nodes. */
const DROPPED_ATTRIBUTES = /^(?:on\w+|srcdoc)$/;

const NOT_RECORDED = 'about:blank';

/** What one recording has shown so far. */
interface Seen {
  /**
   * The numbers of the style elements. Their text is CSS and stays, but rrweb hands out what
   * is added to one later as plain text, with the number of its parent.
   */
  styles: Set<unknown>;
  /** The page's own address, for those relative to it. */
  page: URL;
}

/**
 * What an address may consist of, with spaces around it. The parser would make a valid path of
 * almost anything else. Every address that is recorded passes this again.
 */
const PLAIN_ADDRESS = /^[ \t\r\n\f]*([\w.~/:%@+,=&;?#-]*)[ \t\r\n\f]*$/;

/** The rule for addresses. Every address in a recording comes from here. */
const cleanUrl = (value: string, { page }: Seen): string => {
  const address = PLAIN_ADDRESS.exec(value)?.[1];
  if (!address) return address ?? NOT_RECORDED;
  try {
    // With a colon in its first part it is not relative, whatever the parser makes of it.
    const isRelative = !/^[^/?#]*:/.test(address);
    const url = isRelative ? new URL(address, page) : new URL(address);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return NOT_RECORDED;
    // A path that begins with two slashes would be read as a host the next time.
    const isPath = isRelative && url.origin === page.origin && !url.pathname.startsWith('//');
    return isPath ? url.pathname : url.origin + url.pathname;
  } catch {
    return NOT_RECORDED;
  }
};

/** A `srcset`: addresses, each with a size after it, and commas between them. */
const cleanUrlList = (urls: string, seen: Seen): string =>
  [...urls.matchAll(/([^\s,](?:\S*[^\s,])?)(?:\s+([^,]*))?/g)]
    .map(([, url, size = '']) => {
      const isSize = /^[\d.]+[wxh]\s*$/.test(size);
      // A comma at its end, once the query is gone, would separate it from its size.
      const clean = cleanUrl(url!, seen).replace(/,$/, '%2C');
      return clean + (isSize ? ` ${size.trim()}` : '');
    })
    .join(', ');

/** In class names, colors and sizes: `[#fff]`, `[&_svg]`, `@container`, `50%`. */
const USUAL =
  /(^|[\s:,([])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\[&|^@|\d%(?![\da-f]{2})/gi;

/**
 * Whether text that is no address is written without the characters that a query, a fragment
 * or a password needs, plain or encoded. A colon is one more where no name has it.
 */
const isPlain = (text: string, mayHaveColon = false): boolean => {
  const wrong = mayHaveColon ? /[?#@%&\\]/ : /[?#@%&\\:]/;
  return !wrong.test(text) || !wrong.test(text.replace(USUAL, '$1'));
};

// Styles
//
// Read in the pieces the CSS syntax has, so that a string or a reference ends here where it
// ends for a browser. An address is taken as it is written, escapes included, so one with an
// escape in it is not plain. What is not understood takes its whole declaration along.

const CSS_TOKEN = new RegExp(
  [
    /(?<comment>\/\*[^]*?(?:\*\/|$))/,
    /(?<text>"[^"\\\n]*(?:\\[^][^"\\\n]*)*"?|'[^'\\\n]*(?:\\[^][^'\\\n]*)*'?)/,
    /(?<color>#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w\\\u0080-\uffff-]))/,
    // Of a `unicode-range`.
    /u\+[\da-f?]{1,6}(?![\w?-])/,
    /(?<word>(?:[\w\u0080-\uffff-]+|\\(?:[\da-f]{1,6}[ \t\n]?|[^\n\da-f]))+)/,
    /%(?![\w\\%])/,
    /[\s.,>+~*=!|[\]]+/,
    /(?<other>[^])/,
  ]
    .map((part) => part.source)
    .join('|'),
  'giy',
);
/** What follows `url(` without quotes. */
const CSS_BARE_URL = /[ \t\n]*([^)\\]*(?:\\[^][^)\\]*)*)(\)?)/y;
/** What follows the string in `url("...")`. */
const CSS_URL_END = /[ \t\n]*\)/y;
/** Functions and rules in which a string is an address. */
const CSS_ADDRESS_FUNCTIONS = /^(?:url|src|image|(?:-webkit-)?image-set)$/;
const CSS_ADDRESS_RULES = /^@(?:import|namespace)$/;

const unescapeCss = (css: string): string =>
  css.replace(/\\(?:([\da-f]{1,6})[ \t\n]?|(\n)|([^]))/gi, (_, hex, line, char) => {
    if (!hex) return line ? '' : char;
    const code = parseInt(hex, 16);
    return String.fromCodePoint(code > 0x10ffff ? 0xfffd : code);
  });

/** What `cleanUrl` returns has no quote, backslash or line break that could end the string. */
const cssUrl = (written: string, seen: Seen): string => `"${cleanUrl(written, seen)}"`;

const cleanCss = (css: string, seen: Seen, isAttribute = false): string => {
  const all = css.replace(/\r\n?|\f/g, '\n');
  const done: string[] = [];
  /** Of the declaration, the selector or the rule that is being read. */
  let current = '';
  let first = '';
  let colons = 0;
  /** 1: fine in a selector only. 2: nowhere. */
  let doubt = 0;
  let functions: string[] = [];
  const finish = (end: string) => {
    if (functions.length) doubt = 2;
    const isSelector = end === '{' && !isAttribute && !first.startsWith('--');
    const isFine = isSelector
      ? doubt < 2
      : !first || (doubt === 0 && (first.startsWith('@') || colons === 1));
    done.push(isFine ? current : '', end);
    current = first = '';
    colons = doubt = 0;
    functions = [];
  };
  for (let at = 0; at < all.length; ) {
    CSS_TOKEN.lastIndex = at;
    const match = CSS_TOKEN.exec(all)!;
    const token = match[0];
    const is = match.groups!;
    const before = all[at - 1] ?? ' ';
    at += token.length;
    if (is.comment) {
      // rrweb marks with this one where the text of a style element was split.
      current += token === '/* rr_split */' ? token : '/**/';
      continue;
    }
    if (/^[;{}]$/.test(token)) {
      finish(token);
      continue;
    }
    if (is.text) {
      const quote = token[0]!;
      const isClosed = token.length > 1 && token.endsWith(quote);
      const inside = token.slice(1, isClosed ? -1 : undefined);
      const inFunction = functions[functions.length - 1] ?? '';
      CSS_URL_END.lastIndex = at;
      if (!isClosed || (inFunction === 'url' && !CSS_URL_END.test(all))) doubt = 2;
      const isAddress = CSS_ADDRESS_FUNCTIONS.test(inFunction) || CSS_ADDRESS_RULES.test(first);
      if (isAddress) current += cssUrl(inside, seen);
      else if (isPlain(unescapeCss(inside))) current += quote + inside + quote;
      else current += quote + inside.replace(/[^]/g, '*') + quote;
    } else if (is.word) {
      const word = unescapeCss(token).toLowerCase();
      if (word === 'url' && all[at] === '(') {
        CSS_BARE_URL.lastIndex = at + 1;
        const [bare, url, end] = CSS_BARE_URL.exec(all)!;
        if (/^["']/.test(url!)) {
          // The string comes next.
          functions.push(word);
          current += 'url(';
          at++;
        } else {
          current += `url(${cssUrl(url!, seen)})`;
          // Browsers do not read these, and where the author meant them to end is unknown.
          if (!end || /["'(]/.test(url!)) doubt = 2;
          at += 1 + bare.length;
        }
      } else {
        current += token;
        if (!isPlain(word)) doubt = Math.max(doubt, isPlain(word, true) ? 1 : 2);
        if (all[at] === '(') {
          functions.push(word);
          current += '(';
          at++;
        }
      }
      if (!first || first === '@') first += word;
      continue;
    } else {
      current += token;
      if (token === '(') functions.push('');
      else if (token === ')') {
        if (functions.pop() === undefined) doubt = 2;
      } else if (token === ':') colons++;
      else if (token === '&' || token === '#') doubt ||= 1;
      else if (is.color) {
        // The end of an address, if an app keeps one in a property of its own.
        if (first.startsWith('--') && !/[\s:,(]/.test(before)) doubt ||= 1;
      } else if (/^[?%\\]$/.test(is.other ?? '') || (token === '@' && first)) doubt = 2;
    }
    if (token.trim()) first ||= token;
  }
  finish('');
  return done.join('');
};

const cleanDeclaration = (property: string, value: string, seen: Seen): string => {
  const before = `${property}:`;
  const clean = cleanCss(before + value, seen, true);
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

const cleanAttribute = (name: string, value: string, seen: Seen): string => {
  const lower = name.toLowerCase();
  if (DROPPED_ATTRIBUTES.test(lower)) return '';
  if (URL_ATTRIBUTES.has(lower)) return cleanUrl(value, seen);
  if (URL_LIST_ATTRIBUTES.has(lower)) return cleanUrlList(value, seen);
  if (lower === 'style' || lower === '_csstext') return cleanCss(value, seen, lower === 'style');
  if (STYLE_ATTRIBUTES.test(lower)) return cleanDeclaration(lower, value, seen);
  const isRecorded =
    RECORDED_ATTRIBUTES.has(lower) || (lower.startsWith('data-') && STATES.test(value));
  if (!isRecorded) return starWords(value);
  const plainOrStars = (text: string) =>
    isPlain(text, COLON_ATTRIBUTES.test(lower)) ? text : starWords(text);
  // Without its other class names a page looks wrong.
  return lower === 'class' ? value.replace(/\S+/g, plainOrStars) : plainOrStars(value);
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
 * The value with its members changed, without those that have no usual name: broken markup
 * can make a piece of an address the name of an attribute. A copy when any did change:
 * rrweb still uses the objects it hands out. Text where none is expected is masked.
 */
const mapped = <T>(value: T, change: (member: any, key: string) => unknown): T => {
  if (typeof value === 'string') return starWords(value) as T;
  if (!value || typeof value !== 'object') return value;
  let copy: any;
  for (const key of Object.keys(value)) {
    const before = (value as any)[key];
    const isName = NAME.test(key);
    const after = isName ? change(before, key) : undefined;
    if (after === before && isName) continue;
    copy ??= Array.isArray(value) ? [...value] : { ...value };
    if (isName) copy[key] = after;
    else delete copy[key];
  }
  return copy ?? value;
};

const cleanAll = (value: unknown, clean: (value: string) => string): unknown =>
  typeof value === 'string'
    ? cleaned(value, clean)
    : mapped(value, (member) => cleanAll(member, clean));

/** Of everything that has no meaning known here, and so of whatever rrweb may add. */
const maskRest = (value: unknown): unknown => mapped(value, maskRest);
const maskUnlessName = (value: unknown, key: string, names: RegExp): unknown =>
  names.test(key) && typeof value === 'string' && NAME.test(value) ? value : maskRest(value);

const cleanAttributes = (attributes: unknown, seen: Seen): unknown =>
  mapped(attributes, (value, name) => {
    // Of any element: a change does not say whether it is of an input.
    if (name.toLowerCase() === 'value') return maskValue(value);
    if (typeof value === 'string') {
      return cleaned(value, (text) => cleanAttribute(name, text, seen));
    }
    if (!value || typeof value !== 'object') return value;
    // Changed styles come as an object of properties.
    if (name !== 'style') return '';
    return mapped(value, (style, property) =>
      cleanAll(style, (css) => cleanDeclaration(property, css, seen)),
    );
  });

/** Documents of frames and shadow roots are children like any other. */
const cleanNode = (node: any, seen: Seen, isInStyle = false): unknown => {
  const isStyleElement = String(node?.tagName).toLowerCase() === 'style';
  if (isStyleElement) seen.styles.add(node.id);
  return mapped(node, (value, key) => {
    if (key === 'attributes') return cleanAttributes(value, seen);
    if (key === 'childNodes') {
      return mapped(value, (child) => cleanNode(child, seen, isStyleElement && !child?.isShadow));
    }
    if (key === 'systemId') return cleanAll(value, (url) => cleanUrl(url, seen));
    if (key !== 'textContent') return maskUnlessName(value, key, NODE_NAMES);
    // Nobody sees a comment in a replay.
    if (node.type === COMMENT_NODE) return '';
    const isCss = node.type === TEXT_NODE && (isInStyle || node.isStyle === true);
    return isCss && typeof value === 'string'
      ? cleaned(value, (css) => cleanCss(css, seen))
      : maskText(value);
  });
};

const cleanAdded = (added: any, seen: Seen): unknown =>
  mapped(added, (value, key) => {
    if (key !== 'node') return maskRest(value);
    const isInStyle =
      value?.type === TEXT_NODE && !value.isShadow && seen.styles.has(added.parentId);
    const node = cleanNode(value, seen, isInStyle) as object;
    // rrweb's own mark. Agent Hub cleans each part of a visit again without the ones before.
    return isInStyle ? { ...node, isStyle: true } : node;
  });

const cleanMutation = (data: unknown, seen: Seen): unknown =>
  mapped(data, (list, kind) => {
    if (kind === 'adds') return mapped(list, (added) => cleanAdded(added, seen));
    if (kind === 'attributes') {
      return mapped(list, (change) =>
        mapped(change, (value, key) =>
          key === 'attributes' ? cleanAttributes(value, seen) : maskRest(value),
        ),
      );
    }
    if (kind !== 'texts') return maskRest(list);
    return mapped(list, (change) =>
      mapped(change, (value, key) => (key === 'value' ? maskText(value) : maskRest(value))),
    );
  });

/** What was entered, or set by a script. rrweb leaves that of hidden inputs and boxes as it is. */
const cleanInput = (data: unknown): unknown =>
  mapped(data, (value, key) => (key === 'text' ? maskValue(value) : maskRest(value)));

const cleanStyleChange = (data: unknown, seen: Seen): unknown =>
  mapped(data, (set, name) =>
    name === 'set'
      ? mapped(set, (value, key) =>
          key === 'value'
            ? cleanAll(value, (css) => cleanDeclaration(String(set.property), css, seen))
            : maskUnlessName(value, key, STYLE_NAMES),
        )
      : mapped(set, (value, key) => maskUnlessName(value, key, STYLE_NAMES)),
  );

/** Changed rules of a style sheet, also those of an adopted one. */
const cleanSheets = (data: unknown, seen: Seen): unknown =>
  mapped(data, (value, key) =>
    CSS_MEMBERS.has(key) && typeof value === 'string'
      ? cleaned(value, (css) => cleanCss(css, seen))
      : typeof value === 'object'
        ? cleanSheets(value, seen)
        : maskRest(value),
  );

const cleanMeta = (data: unknown, seen: Seen): unknown =>
  mapped(data, (value, key) => {
    if (key !== 'href' || typeof value !== 'string') return maskRest(value);
    const href = cleanUrl(value, seen);
    if (href.startsWith('http')) seen.page = new URL(href);
    return href;
  });

const cleanData = (type: number, data: any, seen: Seen): unknown => {
  if (type === FULL_SNAPSHOT) {
    // It names every node again.
    seen.styles.clear();
    return mapped(data, (value, key) =>
      key === 'node' ? cleanNode(value, seen) : maskRest(value),
    );
  }
  if (type === META) return cleanMeta(data, seen);
  if (type === CUSTOM) return mapped(data, (value, key) => maskUnlessName(value, key, EVENT_NAMES));
  if (type !== INCREMENTAL) return maskRest(data);
  if (data?.source === MUTATION) return cleanMutation(data, seen);
  if (data?.source === INPUT) return cleanInput(data);
  if (data?.source === STYLE_DECLARATION) return cleanStyleChange(data, seen);
  return SHEETS.has(data?.source) ? cleanSheets(data, seen) : maskRest(data);
};

/** Sources of rrweb's incremental events. */
const MUTATION = 0;
const INPUT = 5;
const STYLE_DECLARATION = 13;
/** Style sheet rules and adopted style sheets, and where the CSS is in them. */
const SHEETS = new Set([8, 15]);
const CSS_MEMBERS = new Set(['rule', 'replace', 'replaceSync']);

/**
 * Makes a function that returns an event without what the head of this file says is not
 * recorded. One for each recording, since it remembers the page's address and which elements
 * hold styles; without that it masks more. The recorder and Agent Hub both use this one.
 * Never throws: an event that cannot be cleaned becomes an empty one.
 */
export function createEventCleaner(): <T extends { type: number; data?: unknown }>(event: T) => T {
  // Until the recording names its page. Only the path of what is relative to it is recorded.
  const seen: Seen = { styles: new Set(), page: new URL('http://localhost') };
  return (event) => {
    try {
      return mapped(event, (value, key) =>
        key === 'data' ? cleanData(event.type, value, seen) : maskRest(value),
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
