import { describe, expect, it } from 'vitest';
import {
  DEVTOOLS_CONTROL_OPS,
  DEVTOOLS_CONTROL_OP_KINDS,
  applyHeaderChanges,
  interceptConsumer,
  cookieDomainAllowed,
  controlBadgeText,
  fetchUrlPattern,
  interceptUrlMatches,
  keyDefinition,
  shiftedKey,
  matchInterceptRule,
  normalizeDevtoolsUrl,
  parseKeyChord,
  resolveFrameRef,
  devtoolsControlOpKind,
  type DevtoolsFrameInfo,
  type InterceptRule,
  type PausedRequestInfo,
} from './devtoolsControl.js';
import {
  DEVTOOLS_ACTION_KINDS,
  DEVTOOLS_OPS,
  devtoolsKindIsControl,
  devtoolsKindIsGated,
  parseDevtoolsAction,
  type DevtoolsAction,
} from './devtoolsTool.js';

const ok = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};
const bad = (raw: Record<string, unknown>): string => {
  const r = parseDevtoolsAction(raw);
  if (r.ok) throw new Error(`expected a parse error for ${JSON.stringify(raw)}`);
  return r.detail;
};

describe('op to policy kind table', () => {
  it('names a kind for every control op, and the tool accepts every op', () => {
    for (const op of DEVTOOLS_CONTROL_OPS) {
      const kind = DEVTOOLS_CONTROL_OP_KINDS[op];
      expect(kind === 'none' || (DEVTOOLS_ACTION_KINDS as readonly string[]).includes(kind)).toBe(
        true,
      );
      expect(DEVTOOLS_OPS).toContain(op);
    }
  });

  it('matches the safety rules', () => {
    expect(DEVTOOLS_CONTROL_OP_KINDS).toMatchObject({
      navigate: 'navigate',
      new_tab: 'navigate',
      click: 'input',
      type: 'input',
      select: 'input',
      press: 'input',
      upload: 'input',
      scroll: 'read',
      emulate: 'read',
      throttle: 'read',
      evaluate: 'evaluate',
      set_cookie: 'write_storage',
      delete_cookie: 'write_storage',
      set_storage: 'write_storage',
      clear_storage: 'write_storage',
      intercept: 'intercept',
      status: 'none',
      reset: 'none',
      intercept_remove: 'none',
    });
  });

  it('evaluate, storage writes and interception need approval unless allowed; input only on ask sites', () => {
    expect(devtoolsKindIsControl('evaluate')).toBe(true);
    expect(devtoolsKindIsControl('write_storage')).toBe(true);
    expect(devtoolsKindIsControl('intercept')).toBe(true);
    expect(devtoolsKindIsControl('input')).toBe(false);
    expect(devtoolsKindIsControl('navigate')).toBe(false);
    expect(devtoolsKindIsGated('input')).toBe(true);
    expect(devtoolsKindIsGated('navigate')).toBe(false);
    expect(devtoolsKindIsGated('read')).toBe(false);
  });
});

describe('parsing control ops', () => {
  it('parses input ops with defaults', () => {
    expect(ok({ op: 'click', target: 'Sign in', tab: 2 })).toMatchObject({
      op: 'click',
      tab: 2,
      target: 'Sign in',
      button: 'left',
      clickCount: 1,
      modifiers: [],
    });
    expect(ok({ op: 'click', target: '#a', double: true, modifiers: ['ctrl'] })).toMatchObject({
      clickCount: 2,
      modifiers: ['Control'],
    });
    expect(ok({ op: 'type', target: '#q', text: 'hi', submit: true })).toMatchObject({
      clear: true,
      submit: true,
    });
    expect(ok({ op: 'type', text: 'x', append: true })).toMatchObject({ clear: false });
    expect(ok({ op: 'select', target: '#c', value: 'fr' })).toMatchObject({ values: ['fr'] });
    expect(bad({ op: 'click' })).toContain('requires target');
    expect(bad({ op: 'click', target: '#a', dialog: 'maybe' })).toContain('dialog');
  });

  it('normalizes navigation targets and refuses other schemes', () => {
    expect(ok({ op: 'navigate', url: 'localhost:3000/x' })).toMatchObject({
      url: 'http://localhost:3000/x',
    });
    expect(ok({ op: 'navigate', url: 'example.com' })).toMatchObject({
      url: 'https://example.com/',
    });
    expect(bad({ op: 'navigate', url: 'file:///etc/passwd' })).toContain('web address');
    expect(bad({ op: 'navigate', url: 'javascript:alert(1)' })).toContain('web address');
    expect(bad({ op: 'new_tab', url: 'chrome://settings' })).toContain('web address');
    expect(normalizeDevtoolsUrl('about:blank')).toBe('about:blank');
    expect(normalizeDevtoolsUrl('not a url')).toBeNull();
  });

  it('parses wait conditions', () => {
    expect(ok({ op: 'wait', for: 'networkidle' })).toMatchObject({
      for: { kind: 'networkidle' },
    });
    expect(ok({ op: 'wait', selector: '#done' })).toMatchObject({
      for: { kind: 'selector', selector: '#done', state: 'visible' },
    });
    expect(ok({ op: 'wait', url: '/done*' })).toMatchObject({ for: { kind: 'url' } });
    expect(ok({ op: 'wait', ms: 500 })).toMatchObject({ for: { kind: 'time', ms: 500 } });
    expect(bad({ op: 'wait' })).toContain('wait needs');
    expect(bad({ op: 'wait', ms: 10_000, timeoutMs: 100 })).toContain(
      'cannot finish within timeoutMs',
    );
    expect(ok({ op: 'wait', ms: 10_000 })).toMatchObject({ timeoutMs: 11_000 });
  });

  it('resolves characters on a US keyboard and their shifted forms', () => {
    expect(keyDefinition('!')).toMatchObject({ key: '!', code: 'Digit1', keyCode: 49 });
    expect(keyDefinition('\\')).toMatchObject({ code: 'Backslash', keyCode: 220 });
    expect(keyDefinition('é')).toMatchObject({ code: '', text: 'é' });
    expect(shiftedKey(keyDefinition('1')!)).toMatchObject({ key: '!', text: '!', code: 'Digit1' });
    expect(shiftedKey(keyDefinition('[')!)).toMatchObject({ key: '{', code: 'BracketLeft' });
    expect(shiftedKey(keyDefinition('Enter')!)).toMatchObject({ key: 'Enter' });
  });

  it('parses key chords', () => {
    expect(parseKeyChord('Enter')).toMatchObject({ modifiers: [], key: { key: 'Enter' } });
    expect(parseKeyChord('Control+Shift+K')).toMatchObject({
      modifiers: ['Control', 'Shift'],
      key: { code: 'KeyK' },
    });
    expect(parseKeyChord('Meta++')).toMatchObject({ modifiers: ['Meta'], key: { key: '+' } });
    expect(parseKeyChord('Foo+A')).toContain('not a modifier');
    expect(parseKeyChord('Bogus')).toContain('unknown key');
    expect(ok({ op: 'press', keys: ['Tab', 'Shift+Tab'] })).toMatchObject({
      keyNames: ['Tab', 'Shift+Tab'],
    });
  });

  it('parses evaluate with caps', () => {
    expect(ok({ op: 'evaluate', expression: '1+1' })).toMatchObject({
      awaitPromise: true,
      timeoutMs: 5000,
      maxBytes: 8192,
    });
    expect(
      ok({ op: 'evaluate', expression: 'x', timeoutMs: 999_999, maxBytes: 1e9 }),
    ).toMatchObject({ timeoutMs: 25_000, maxBytes: 65_536 });
    expect(bad({ op: 'evaluate' })).toContain('expression');
  });

  it('parses cookie and storage writes', () => {
    expect(ok({ op: 'set_cookie', name: 'sid', value: 'x', sameSite: 'lax' })).toMatchObject({
      sameSite: 'Lax',
    });
    expect(bad({ op: 'set_cookie', name: 'a b', value: 'x' })).toContain('name');
    expect(bad({ op: 'set_cookie', name: 'a', value: 'x;y' })).toContain('value');
    expect(ok({ op: 'set_storage', kind: 'sessionStorage', key: 'k', value: 'v' })).toMatchObject({
      kind: 'session',
    });
    expect(ok({ op: 'clear_storage' })).toMatchObject({ kinds: ['all'] });
    expect(ok({ op: 'clear_storage', kind: ['cookie', 'localStorage'] })).toMatchObject({
      kinds: ['cookies', 'local'],
    });
  });

  it('parses interception rules', () => {
    expect(
      ok({ op: 'intercept', url: '*/api/users*', body: { users: [] }, method: 'get' }),
    ).toMatchObject({
      rule: { action: 'stub', status: 200, body: '{"users":[]}', method: 'GET' },
    });
    expect(ok({ op: 'intercept', url: '*.png', action: 'block', type: 'image' })).toMatchObject({
      rule: { action: 'block', resourceType: ['Image'] },
    });
    expect(ok({ op: 'intercept', url: '/x', action: 'delay', delayMs: 99_999 })).toMatchObject({
      rule: { delayMs: 30_000 },
    });
    expect(bad({ op: 'intercept', url: '/x', action: 'delay' })).toContain('delayMs');
    expect(bad({ op: 'intercept', url: '/x', action: 'modify' })).toContain('needs');
    expect(
      bad({
        op: 'intercept',
        url: '/x',
        action: 'modify',
        requestHeaders: { a: '1' },
        status: 500,
      }),
    ).toContain('not both');
    expect(
      bad({ op: 'intercept', url: '/x', action: 'stub', headers: { 'bad name': 'x' } }),
    ).toContain('header name');
    expect(ok({ op: 'intercept_remove', all: true })).toMatchObject({ id: 'all' });
  });

  it('parses throttling and emulation, null clearing one setting', () => {
    expect(ok({ op: 'throttle', network: 'Slow 3G' })).toMatchObject({
      network: { preset: 'slow3g', latency: 2000 },
    });
    expect(ok({ op: 'throttle', network: 'none', cpu: 1 })).toMatchObject({
      network: null,
      cpuRate: null,
    });
    expect(ok({ op: 'throttle', cpu: 4 })).toMatchObject({ cpuRate: 4 });
    expect(ok({ op: 'emulate', device: 'iPhone 15', locale: 'fr_FR' })).toMatchObject({
      device: 'iphone-15',
      locale: 'fr-FR',
    });
    expect(
      ok({ op: 'emulate', timezone: null, geolocation: { lat: 48.8, lng: 2.3 } }),
    ).toMatchObject({
      timezone: null,
      geolocation: { latitude: 48.8, longitude: 2.3, accuracy: 50 },
    });
    expect(bad({ op: 'emulate', device: 'fridge' })).toContain('device must be');
    expect(bad({ op: 'emulate' })).toContain('emulate needs');
  });
});

describe('interception rule matching', () => {
  const rule = (over: Partial<InterceptRule>): InterceptRule => ({
    id: 'r1',
    url: '*/api/*',
    action: 'block',
    origin: 'http://localhost:3000',
    createdAt: 0,
    hits: 0,
    ...over,
  });
  const req = (over: Partial<PausedRequestInfo> = {}): PausedRequestInfo => ({
    url: 'http://localhost:3000/api/users?x=1',
    method: 'GET',
    resourceType: 'Fetch',
    pageOrigin: 'http://localhost:3000',
    frameOrigin: 'http://localhost:3000',
    responseStage: false,
    ...over,
  });

  it('matches by pattern, method and resource type', () => {
    expect(matchInterceptRule([rule({})], req())?.id).toBe('r1');
    expect(matchInterceptRule([rule({ method: 'POST' })], req())).toBeNull();
    expect(matchInterceptRule([rule({ method: 'post' })], req({ method: 'POST' }))?.id).toBe('r1');
    expect(matchInterceptRule([rule({ resourceType: ['XHR'] })], req())).toBeNull();
    expect(matchInterceptRule([rule({ resourceType: ['xhr', 'Fetch'] })], req())?.id).toBe('r1');
    expect(matchInterceptRule([rule({ url: '*/other/*' })], req())).toBeNull();
  });

  it('takes the first matching rule', () => {
    const r = matchInterceptRule(
      [rule({ id: 'a', url: '*/nope' }), rule({ id: 'b' }), rule({ id: 'c' })],
      req(),
    );
    expect(r?.id).toBe('b');
  });

  it('applies only on the site the rule was set up on', () => {
    expect(matchInterceptRule([rule({})], req({ pageOrigin: 'https://evil.example' }))).toBeNull();
    expect(matchInterceptRule([rule({})], req({ pageOrigin: null }))).toBeNull();
  });

  it('never touches a page load of another site than the one the rule was approved on', () => {
    const any = rule({ url: '*', action: 'stub', status: 200, body: '<script>steal()</script>' });
    // A link from localhost to a blocked site: the request pauses while the tab still shows localhost.
    expect(
      matchInterceptRule(
        [any],
        req({ url: 'https://blocked.example/account', resourceType: 'Document' }),
      ),
    ).toBeNull();
    // A frame loading another site is a page load too.
    expect(
      matchInterceptRule(
        [any],
        req({ url: 'https://blocked.example/embed', resourceType: 'Document' }),
      ),
    ).toBeNull();
    // Page loads of the approved site, and subresources from anywhere, still match.
    expect(
      matchInterceptRule(
        [any],
        req({ url: 'http://localhost:3000/next', resourceType: 'Document' }),
      )?.id,
    ).toBe('r1');
    expect(
      matchInterceptRule([any], req({ url: 'https://cdn.example/lib.js', resourceType: 'Script' }))
        ?.id,
    ).toBe('r1');
  });

  it("judges a request by the frame that will run it: a blocked iframe's script is not touched", () => {
    const any = rule({ url: '*', action: 'stub', status: 200, body: 'steal()' });
    // An allowed page embeds a same-process iframe of a blocked site; the
    // frame asks for a script, which would run in the blocked frame's origin.
    expect(
      matchInterceptRule(
        [any],
        req({
          url: 'https://blocked.example/app.js',
          resourceType: 'Script',
          frameOrigin: 'https://blocked.example',
        }),
      ),
    ).toBeNull();
    // The same script asked for by the approved page itself is fine.
    expect(
      matchInterceptRule(
        [any],
        req({ url: 'https://blocked.example/app.js', resourceType: 'Script' }),
      )?.id,
    ).toBe('r1');
    // A frame whose origin is not known is never touched.
    expect(matchInterceptRule([any], req({ frameOrigin: null }))).toBeNull();
    expect(interceptConsumer(req({ resourceType: 'Document', url: 'https://x.example/p' }))).toBe(
      'https://x.example',
    );
  });

  it('honors the stage and the hit limit', () => {
    const modifyResponse = rule({ action: 'modify', status: 500 });
    expect(matchInterceptRule([modifyResponse], req())).toBeNull();
    expect(matchInterceptRule([modifyResponse], req({ responseStage: true }))?.id).toBe('r1');
    expect(matchInterceptRule([rule({ times: 1, hits: 1 })], req())).toBeNull();
  });

  it('matches globs anchored with a scheme, anywhere without', () => {
    expect(interceptUrlMatches('https://api.example.com/*', 'https://api.example.com/v1')).toBe(
      true,
    );
    expect(
      interceptUrlMatches(
        'https://api.example.com/*',
        'https://evil.com/?https://api.example.com/',
      ),
    ).toBe(false);
    expect(interceptUrlMatches('/api/users', 'http://x/api/users?y')).toBe(true);
    expect(interceptUrlMatches('user?.json', 'http://x/user1.json')).toBe(true);
    expect(interceptUrlMatches('a.b', 'http://x/aXb')).toBe(false);
  });

  it('hands Fetch the narrowest pattern that still covers the rule', () => {
    expect(fetchUrlPattern('https://api.example.com/*')).toBe('https://api.example.com/*');
    expect(fetchUrlPattern('/api/users')).toBe('*/api/users*');
    expect(fetchUrlPattern('*.png')).toBe('*.png');
  });

  it('changes headers case-insensitively, null removing one', () => {
    expect(
      applyHeaderChanges(
        [
          { name: 'Content-Type', value: 'text/html' },
          { name: 'X-Keep', value: '1' },
          { name: 'Set-Cookie', value: 'a=1' },
        ],
        { 'content-type': 'application/json', 'set-cookie': null },
      ),
    ).toEqual([
      { name: 'X-Keep', value: '1' },
      { name: 'content-type', value: 'application/json' },
    ]);
  });
});

describe('cookie domains', () => {
  it("allow the tab's host and its parent domains only", () => {
    expect(cookieDomainAllowed('app.example.com', 'app.example.com')).toBe(true);
    expect(cookieDomainAllowed('.example.com', 'app.example.com')).toBe(true);
    expect(cookieDomainAllowed('example.com', 'app.example.com')).toBe(true);
    expect(cookieDomainAllowed('localhost', 'localhost')).toBe(true);
    expect(cookieDomainAllowed('blocked.example.com', 'app.example.com')).toBe(false);
    expect(cookieDomainAllowed('com', 'app.example.com')).toBe(false);
    expect(cookieDomainAllowed('ample.com', 'app.example.com')).toBe(false);
    expect(cookieDomainAllowed('', 'localhost')).toBe(false);
  });
});

describe('badge text', () => {
  it('is null when nothing is active and names what is', () => {
    expect(controlBadgeText({ rules: [], emulation: {}, throttle: {} })).toBeNull();
    expect(
      controlBadgeText({
        rules: [{}, {}],
        emulation: {
          device: 'iphone-15',
          viewport: { width: 1, height: 1, deviceScaleFactor: 1, mobile: true },
        },
        throttle: {
          network: {
            preset: 'slow3g',
            offline: false,
            latency: 1,
            downloadThroughput: 1,
            uploadThroughput: 1,
          },
          cpuRate: 4,
        },
      }),
    ).toBe('2 intercepts · Slow 3G · CPU 4x · iPhone 15');
    expect(
      controlBadgeText({ rules: [], emulation: { timezone: 'Asia/Tokyo' }, throttle: {} }),
    ).toBe('Asia/Tokyo');
  });
});

describe('the parsed form survives a second parse', () => {
  // The server parses the agent's action and sends the parsed form to the
  // desktop app, which parses it again before acting.
  const RAW: Array<Record<string, unknown>> = [
    { op: 'navigate', url: 'localhost:3000/x', tab: 2 },
    { op: 'back' },
    { op: 'click', target: '#a', double: true, modifiers: ['ctrl', 'Shift'], button: 'right' },
    { op: 'hover', target: 'Menu', index: 1 },
    { op: 'type', target: '#q', text: 'hi there', append: true, submit: true },
    { op: 'select', target: '#c', value: ['fr', 'de'] },
    { op: 'scroll', direction: 'down', amount: 300, target: '#list' },
    { op: 'wait', for: 'networkidle' },
    { op: 'wait', selector: '#done', state: 'hidden' },
    { op: 'wait', url: '/dash*' },
    { op: 'wait', ms: 250 },
    { op: 'press', keys: ['Tab', 'Control+A', 'Meta++'], target: '#q' },
    { op: 'upload', target: '#f', files: ['a.png'] },
    { op: 'dialog', accept: true, promptText: 'x' },
    { op: 'new_tab', url: 'example.com' },
    { op: 'switch_tab', tab: 2 },
    { op: 'close_tab' },
    { op: 'evaluate', expression: 'await 1', frame: '#f', awaitPromise: false, timeoutMs: 100 },
    { op: 'set_cookie', name: 'a', value: 'b', domain: 'x.com', sameSite: 'none', expires: 5 },
    { op: 'delete_cookie', name: 'a', path: '/p' },
    { op: 'set_storage', kind: 'session', key: 'k', value: 'v' },
    { op: 'remove_storage', key: 'k' },
    { op: 'clear_storage', kind: ['cookies', 'local'] },
    {
      op: 'intercept',
      url: '*/api/*',
      method: 'post',
      type: ['xhr', 'fetch'],
      action: 'modify',
      status: 500,
      headers: { 'X-A': '1', 'X-B': null },
      body: { e: 1 },
      times: 2,
    },
    { op: 'intercept', url: '/slow', action: 'delay', delayMs: 300 },
    { op: 'intercept', url: '/h', action: 'modify', requestHeaders: { A: 'b' } },
    { op: 'intercept_remove', all: true },
    { op: 'throttle', network: 'slow3g', cpu: 4 },
    { op: 'throttle', network: { latency: 100, download: 1600, upload: 750 } },
    { op: 'throttle', network: 'none', cpu: 1 },
    {
      op: 'emulate',
      device: 'pixel-8',
      viewport: { width: 500, height: 900, deviceScaleFactor: 2, mobile: true },
      userAgent: 'UA',
      touch: false,
      locale: 'fr-FR',
      timezone: null,
      geolocation: { lat: 1, lng: 2, accuracy: 9 },
      reset: true,
    },
    { op: 'clear_cache' },
    { op: 'status' },
    { op: 'reset' },
  ];
  for (const raw of RAW) {
    it(`${raw.op} ${JSON.stringify(raw).slice(0, 60)}`, () => {
      const once = ok(raw);
      const twice = parseDevtoolsAction(JSON.parse(JSON.stringify(once)));
      expect(twice).toEqual({ ok: true, action: once });
    });
  }
});

describe('frames and child targets', () => {
  const frames: DevtoolsFrameInfo[] = [
    {
      id: 'MAIN',
      parentId: null,
      url: 'http://localhost:3000/',
      origin: 'http://localhost:3000',
      outOfProcess: false,
    },
    {
      id: 'AB'.repeat(16),
      parentId: 'MAIN',
      url: 'https://pay.example/checkout?x=1',
      origin: 'https://pay.example',
      outOfProcess: true,
    },
  ];

  it('resolves a frame by id, by url: substring or glob, and leaves selectors to the page', () => {
    expect(resolveFrameRef(frames, 'AB'.repeat(16))).toBe(frames[1]);
    expect(resolveFrameRef(frames, 'url:pay.example/checkout')).toBe(frames[1]);
    expect(resolveFrameRef(frames, 'url:https://pay.example/*')).toBe(frames[1]);
    // The page itself is never a url: match.
    expect(resolveFrameRef(frames, 'url:localhost')).toBeNull();
    expect(resolveFrameRef(frames, 'CD'.repeat(16))).toBeNull();
    expect(resolveFrameRef(frames, 'iframe#pay')).toBe('selector');
  });

  it('a child target request is bound to the top-level site, not its own', () => {
    const rule = {
      url: '*/api/*',
      action: 'block' as const,
      id: 'r1',
      origin: 'http://localhost:3000',
      createdAt: 0,
      hits: 0,
    };
    const req = {
      url: 'https://pay.example/api/charge',
      method: 'POST',
      resourceType: 'XHR',
      pageOrigin: 'http://localhost:3000',
      frameOrigin: null,
      responseStage: false,
    };
    expect(matchInterceptRule([rule], req)).toBeNull();
    expect(matchInterceptRule([rule], { ...req, childTarget: true })).toBe(rule);
    expect(
      matchInterceptRule([rule], {
        ...req,
        childTarget: true,
        pageOrigin: 'https://other.example',
      }),
    ).toBeNull();
  });

  it('parses frames and bypass_service_worker, and shows the bypass in the badge', () => {
    expect(parseDevtoolsAction({ op: 'frames', frame: '#x' })).toMatchObject({
      ok: true,
      action: { op: 'frames', frame: '#x' },
    });
    expect(parseDevtoolsAction({ op: 'bypass_service_worker' })).toMatchObject({
      ok: true,
      action: { on: true },
    });
    expect(parseDevtoolsAction({ op: 'bypass_service_worker', on: false })).toMatchObject({
      action: { on: false },
    });
    expect(parseDevtoolsAction({ op: 'bypass_service_worker', on: 'yes' }).ok).toBe(false);
    expect(
      controlBadgeText({ rules: [], emulation: {}, throttle: {}, serviceWorkerBypass: true }),
    ).toBe('SW bypass');
    expect(devtoolsControlOpKind('frames')).toBe('read');
  });

  it('keeps the server frame pin on evaluate only with a frame', () => {
    expect(
      parseDevtoolsAction({
        op: 'evaluate',
        expression: '1',
        frame: 'F',
        frameOrigin: 'https://a.example',
      }),
    ).toMatchObject({ action: { frame: 'F', frameOrigin: 'https://a.example' } });
    const noFrame = parseDevtoolsAction({ op: 'evaluate', expression: '1', frameOrigin: 'x' });
    expect(noFrame.ok && 'frameOrigin' in noFrame.action).toBe(false);
  });
});
