import { describe, expect, it } from 'vitest';
import {
  MASK,
  captureSiteOf,
  formatConsoleArgs,
  maskCaptureRecord,
  maskCookieHeader,
  maskHeaderValue,
  maskHeaders,
  maskSetCookie,
  maskUrl,
  renderRemoteObject,
  toCaptureStack,
  truncationMarker,
  type NetworkRecord,
} from './devtoolsCapture';

const M = encodeURIComponent(MASK);

describe('header masking', () => {
  it('masks Authorization and Proxy-Authorization, keeping the scheme', () => {
    expect(
      maskHeaders({
        Authorization: 'Bearer abc.def',
        'proxy-authorization': 'Basic dXNlcjpwYXNz',
        Accept: 'application/json',
      }),
    ).toEqual({
      Authorization: `Bearer ${MASK}`,
      'proxy-authorization': `Basic ${MASK}`,
      Accept: 'application/json',
    });
  });

  it('keeps cookie names and drops their values', () => {
    expect(maskCookieHeader('sid=abc; theme=dark;csrf=xyz')).toBe(
      `sid=${MASK}; theme=${MASK}; csrf=${MASK}`,
    );
    expect(maskHeaders({ cookie: 'a=1; b=2' })).toEqual({ cookie: `a=${MASK}; b=${MASK}` });
  });

  it('masks each Set-Cookie line, keeping the name and attributes', () => {
    expect(maskSetCookie('sid=abc; Path=/; HttpOnly\ntheme=dark; Max-Age=60')).toBe(
      `sid=${MASK}; Path=/; HttpOnly\ntheme=${MASK}; Max-Age=60`,
    );
    expect(maskHeaders({ 'Set-Cookie': 'x=1' })).toEqual({ 'Set-Cookie': `x=${MASK}` });
  });

  it('masks token-bearing headers by name', () => {
    const out = maskHeaders({
      'x-api-key': 'k1',
      'X-Auth-Token': 't1',
      'x-csrf-token': 'c1',
      'X-Client-Secret': 's1',
      'Sec-WebSocket-Key': 'not-a-secret',
      'WWW-Authenticate': 'Bearer realm="x"',
      'content-type': 'text/html',
    });
    expect(out['x-api-key']).toBe(MASK);
    expect(out['X-Auth-Token']).toBe(MASK);
    expect(out['x-csrf-token']).toBe(MASK);
    expect(out['X-Client-Secret']).toBe(MASK);
    expect(out['Sec-WebSocket-Key']).toBe('not-a-secret');
    expect(out['WWW-Authenticate']).toBe('Bearer realm="x"');
    expect(out['content-type']).toBe('text/html');
  });
});

describe('maskUrl', () => {
  it('masks secret query parameters and keeps the rest', () => {
    expect(maskUrl('https://api.example.com/v1?access_token=abc&page=2&api_key=k')).toBe(
      `https://api.example.com/v1?access_token=${M}&page=2&api_key=${M}`,
    );
  });

  it('masks signed URL parameters and fragment tokens', () => {
    const out = maskUrl(
      'https://bucket.s3.amazonaws.com/f?X-Amz-Signature=sig&X-Amz-Credential=cred&v=1#id_token=t&state=s',
    );
    expect(out).toContain(`X-Amz-Signature=${M}`);
    expect(out).toContain(`X-Amz-Credential=${M}`);
    expect(out).toContain('v=1');
    expect(out).toContain(`#id_token=${M}&state=s`);
  });

  it('masks a password in the URL', () => {
    expect(maskUrl('https://user:hunter2@example.com/')).toBe('https://user:masked@example.com/');
  });

  it('leaves URLs without secrets and non-URLs alone', () => {
    expect(maskUrl('http://localhost:3000/a?b=1')).toBe('http://localhost:3000/a?b=1');
    expect(maskUrl('not a url')).toBe('not a url');
    expect(maskUrl('data:text/plain,token=1')).toBe('data:text/plain,token=1');
  });
});

describe('maskCaptureRecord', () => {
  const record: NetworkRecord = {
    id: 1,
    ts: 0,
    pageUrl: 'http://localhost:3000/?token=page',
    kind: 'network',
    requestId: 'r1',
    method: 'GET',
    url: 'https://api.example.com/?token=t',
    resourceType: 'Fetch',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: 'h2',
    mimeType: 'application/json',
    requestHeaders: { authorization: 'Bearer x', cookie: 'a=1' },
    responseHeaders: { 'set-cookie': 'b=2; Path=/' },
    initiator: {
      type: 'script',
      url: 'http://localhost:3000/app.js?key=k',
      line: 1,
      column: 1,
      stack: null,
    },
    timing: null,
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: 10,
    hasPostData: false,
    failure: null,
    redirects: [
      {
        url: 'https://api.example.com/old?code=c',
        status: 302,
        responseHeaders: { 'Set-Cookie': 'c=3' },
      },
    ],
    documentUrl: 'http://localhost:3000/?token=doc',
    target: { sessionId: null, type: 'page', url: 'http://localhost:3000/' },
  };

  it('masks headers and URLs everywhere in a network record without changing the original', () => {
    const masked = maskCaptureRecord(record);
    expect(masked.requestHeaders).toEqual({ authorization: `Bearer ${MASK}`, cookie: `a=${MASK}` });
    expect(masked.responseHeaders).toEqual({ 'set-cookie': `b=${MASK}; Path=/` });
    expect(masked.url).toBe(`https://api.example.com/?token=${M}`);
    expect(masked.pageUrl).toBe(`http://localhost:3000/?token=${M}`);
    expect(masked.initiator?.url).toBe(`http://localhost:3000/app.js?key=${M}`);
    expect(masked.documentUrl).toBe(`http://localhost:3000/?token=${M}`);
    expect(masked.redirects[0]).toEqual({
      url: `https://api.example.com/old?code=${M}`,
      status: 302,
      responseHeaders: { 'Set-Cookie': `c=${MASK}` },
    });
    expect(record.requestHeaders.authorization).toBe('Bearer x');
  });

  it('judges each credential by its own site when some sites are unmasked', () => {
    const onlyLocal = (site: string) => site === 'http://localhost:3000';
    const masked = maskCaptureRecord(
      {
        ...record,
        url: 'http://localhost:3000/after?token=local',
        pageUrl: 'https://app.example.com/?token=page',
        requestHeaders: { authorization: 'Bearer local' },
        responseHeaders: { 'set-cookie': 'l=1' },
        redirects: [
          {
            url: 'https://auth.example.com/login?code=c',
            status: 302,
            responseHeaders: {
              'Set-Cookie': 'authsid=SECRET; HttpOnly',
              Location: 'http://localhost:3000/after?token=local',
            },
          },
        ],
      },
      onlyLocal,
    );
    // The unmasked site keeps its values.
    expect(masked.url).toBe('http://localhost:3000/after?token=local');
    expect(masked.requestHeaders.authorization).toBe('Bearer local');
    expect(masked.responseHeaders['set-cookie']).toBe('l=1');
    expect(masked.redirects[0].responseHeaders.Location).toBe(
      'http://localhost:3000/after?token=local',
    );
    expect(masked.initiator?.url).toBe('http://localhost:3000/app.js?key=k');
    // Every other site stays masked inside the same record.
    expect(masked.redirects[0].url).toBe(`https://auth.example.com/login?code=${M}`);
    expect(masked.redirects[0].responseHeaders['Set-Cookie']).toBe(`authsid=${MASK}; HttpOnly`);
    expect(masked.pageUrl).toBe(`https://app.example.com/?token=${M}`);
  });

  it('masks a cross-origin request from an unmasked page', () => {
    const masked = maskCaptureRecord(
      {
        ...record,
        pageUrl: 'http://localhost:3000/?token=page',
        target: { sessionId: null, type: 'page', url: 'http://localhost:3000/?token=page' },
      },
      (site) => site === 'http://localhost:3000',
    );
    expect(masked.pageUrl).toBe('http://localhost:3000/?token=page');
    expect(masked.target.url).toBe('http://localhost:3000/?token=page');
    expect(masked.url).toBe(`https://api.example.com/?token=${M}`);
    expect(masked.requestHeaders).toEqual({ authorization: `Bearer ${MASK}`, cookie: `a=${MASK}` });
  });

  it('names the site by origin: scheme, lower-case host and port', () => {
    expect(captureSiteOf('http://LocalHost:3000/a?b=c')).toBe('http://localhost:3000');
    expect(captureSiteOf('http://[::1]:3000/')).toBe('http://[::1]:3000');
    expect(captureSiteOf('https://app.example.com:443/x')).toBe('https://app.example.com');
    expect(captureSiteOf('http://example.com:80/')).toBe('http://example.com');
    // WebSockets share the site of the page origin on the same host and port.
    expect(captureSiteOf('ws://localhost:3000/socket')).toBe('http://localhost:3000');
    expect(captureSiteOf('wss://example.com/socket')).toBe('https://example.com');
    // Different port, scheme or subdomain: a different site.
    expect(captureSiteOf('http://localhost:5173/')).not.toBe(
      captureSiteOf('http://localhost:3000/'),
    );
    expect(captureSiteOf('https://localhost:3000/')).not.toBe(
      captureSiteOf('http://localhost:3000/'),
    );
    expect(captureSiteOf('https://app.example.com/')).not.toBe(
      captureSiteOf('https://example.com/'),
    );
    expect(captureSiteOf('')).toBe('');
    expect(captureSiteOf('file:///etc/passwd')).toBe('');
    expect(captureSiteOf('about:blank')).toBe('');
  });
});

describe('URL-valued headers', () => {
  it('masks tokens in Location, Referer, Content-Location, Refresh and Link', () => {
    const out = maskHeaders(
      {
        Location: 'https://example.com/callback?code=secret&state=s',
        Referer: 'https://example.com/?token=secret',
        'Content-Location': '/doc?api_key=k',
        Refresh: '0; url=https://example.com/next?access_token=t',
        Link: '<https://cdn.example.com/a.js?sig=x>; rel=preload',
      },
      'https://example.com/start',
    );
    expect(out.Location).toBe(`https://example.com/callback?code=${M}&state=s`);
    expect(out.Referer).toBe(`https://example.com/?token=${M}`);
    expect(out['Content-Location']).toBe(`/doc?api_key=${M}`);
    expect(out.Refresh).toBe(`0; url=https://example.com/next?access_token=${M}`);
    expect(out.Link).toBe(`<https://cdn.example.com/a.js?sig=${M}>; rel=preload`);
  });

  it('masks the HTTP/2 :path and any header whose value is a URL or a path with a query', () => {
    const out = maskHeaders(
      {
        ':path': '/callback?code=TEST_SECRET&state=s',
        ':authority': 'example.com',
        'X-Original-URL': '/admin?token=t',
        'X-Forwarded-Uri': 'https://example.com/a?api_key=k',
        Accept: 'text/html',
        'X-Plain-Path': '/static/app.js',
      },
      'https://example.com/callback',
    );
    expect(out[':path']).toBe(`/callback?code=${M}&state=s`);
    expect(out['X-Original-URL']).toBe(`/admin?token=${M}`);
    expect(out['X-Forwarded-Uri']).toBe(`https://example.com/a?api_key=${M}`);
    expect(out[':authority']).toBe('example.com');
    expect(out.Accept).toBe('text/html');
    expect(out['X-Plain-Path']).toBe('/static/app.js');
  });

  it('masks relative and scheme-relative Location values', () => {
    expect(maskHeaderValue('location', '/cb?code=abc#id_token=t', 'https://a.example/')).toBe(
      `/cb?code=${M}#id_token=${M}`,
    );
    expect(maskHeaderValue('location', '?token=x', 'https://a.example/')).toBe(`?token=${M}`);
    expect(maskHeaderValue('location', '//b.example/x?token=y', 'https://a.example/')).toBe(
      `//b.example/x?token=${M}`,
    );
    expect(maskHeaderValue('location', '/plain', 'https://a.example/')).toBe('/plain');
  });

  it('keeps a relative Location of an unmasked site, judging an absolute one by its own host', () => {
    const local = (site: string) => site === 'http://localhost:3000';
    expect(maskHeaderValue('Location', '/cb?code=abc', 'http://localhost:3000/', local)).toBe(
      '/cb?code=abc',
    );
    expect(
      maskHeaderValue(
        'Location',
        'https://auth.example.com/?code=abc',
        'http://localhost:3000/',
        local,
      ),
    ).toBe(`https://auth.example.com/?code=${M}`);
  });
});

describe('scheme-relative URLs', () => {
  const ref = '//example.com/cb?code=TEST_SECRET';
  const masked = `//example.com/cb?code=${M}`;

  it('judges the site by the owner URL scheme', () => {
    const httpsOnly = (site: string) => site === 'https://example.com';
    const httpOnly = (site: string) => site === 'http://example.com';
    expect(maskHeaderValue('Location', ref, 'http://example.com/login', httpsOnly)).toBe(masked);
    expect(maskHeaderValue('Location', ref, 'http://example.com/login', httpOnly)).toBe(ref);
    expect(maskHeaderValue('Location', ref, 'https://example.com/login', httpsOnly)).toBe(ref);
    expect(maskHeaderValue('Location', ref, 'https://example.com/login', httpOnly)).toBe(masked);
    // A WebSocket owner shares its http(s) origin.
    expect(maskHeaderValue('Location', ref, 'ws://example.com/socket', httpOnly)).toBe(ref);
  });

  it('masks when the scheme is unknown', () => {
    const all = () => true;
    expect(maskUrl(ref, all)).toBe(masked);
    expect(maskHeaderValue('Location', ref, '', all)).toBe(masked);
  });
});

describe('console rendering', () => {
  it('renders primitives, previews and errors shallowly', () => {
    expect(renderRemoteObject({ type: 'string', value: 'hi' })).toBe('hi');
    expect(renderRemoteObject({ type: 'number', value: 3 })).toBe('3');
    expect(renderRemoteObject({ type: 'number', unserializableValue: 'NaN' })).toBe('NaN');
    expect(renderRemoteObject({ type: 'undefined' })).toBe('undefined');
    expect(renderRemoteObject({ type: 'object', subtype: 'null', value: null })).toBe('null');
    expect(
      renderRemoteObject({
        type: 'object',
        className: 'Object',
        objectId: '1',
        preview: {
          overflow: true,
          properties: [
            { name: 'a', type: 'number', value: '1' },
            { name: 'b', type: 'string', value: 'x' },
          ],
        },
      }),
    ).toBe('{a: 1, b: "x", ...}');
    expect(
      renderRemoteObject({
        type: 'object',
        subtype: 'array',
        description: 'Array(2)',
        preview: {
          properties: [
            { name: '0', type: 'number', value: '1' },
            { name: '1', type: 'object', value: 'Object' },
          ],
        },
      }),
    ).toBe('Array(2) [1, Object]');
    expect(
      renderRemoteObject({ type: 'object', subtype: 'error', description: 'Error: x\n    at f' }),
    ).toBe('Error: x\n    at f');
    expect(renderRemoteObject({ type: 'function', description: 'function f() {\n}' })).toBe(
      'function f() {',
    );
    expect(renderRemoteObject(null)).toBe('null');
  });

  it('applies format specifiers and drops %c styles', () => {
    expect(formatConsoleArgs(['%cHello %s', 'color: red', 'world', 'extra'])).toBe(
      'Hello world extra',
    );
    expect(formatConsoleArgs(['n=%d', '3.7'])).toBe('n=3');
    expect(formatConsoleArgs(['a', 'b'])).toBe('a b');
    expect(formatConsoleArgs(['100%% %s'])).toBe('100% %s');
  });

  it('turns protocol stacks into 1-based capped frames', () => {
    expect(
      toCaptureStack(
        {
          callFrames: [
            { functionName: 'f', url: 'http://x/a.js', lineNumber: 0, columnNumber: 4 },
            { functionName: '', url: 'http://x/b.js', lineNumber: 9, columnNumber: 0 },
          ],
        },
        1,
      ),
    ).toEqual([{ functionName: 'f', url: 'http://x/a.js', line: 1, column: 5 }]);
    expect(toCaptureStack(undefined, 5)).toBeNull();
    expect(toCaptureStack({ callFrames: [] }, 5)).toBeNull();
  });

  it('follows async parent stacks and marks where each starts', () => {
    const stack = {
      callFrames: [{ functionName: 'inner', url: 'http://x/a.js', lineNumber: 1, columnNumber: 0 }],
      parent: {
        description: 'Promise.then',
        callFrames: [
          { functionName: 'load', url: 'http://x/b.js', lineNumber: 4, columnNumber: 2 },
          { functionName: 'main', url: 'http://x/b.js', lineNumber: 8, columnNumber: 0 },
        ],
        parent: { callFrames: [{ functionName: 'x', url: 'http://x/c.js' }] },
      },
    };
    expect(toCaptureStack(stack, 10)).toEqual([
      { functionName: 'inner', url: 'http://x/a.js', line: 2, column: 1 },
      {
        functionName: 'load',
        url: 'http://x/b.js',
        line: 5,
        column: 3,
        asyncBoundary: 'Promise.then',
      },
      { functionName: 'main', url: 'http://x/b.js', line: 9, column: 1 },
      { functionName: 'x', url: 'http://x/c.js', line: 0, column: 0, asyncBoundary: 'async' },
    ]);
    // The cap counts parent frames too.
    expect(toCaptureStack(stack, 2)).toHaveLength(2);
  });

  it('names the shown and full sizes in the truncation marker', () => {
    expect(truncationMarker(10, 50)).toBe('\n[truncated: showing the first 10 of 50 bytes]');
  });
});
