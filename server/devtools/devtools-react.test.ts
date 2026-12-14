import { DEVTOOLS_FLOW_OPS } from '../../shared/utils/devtoolsFlows.js';
import { describe, expect, it, vi } from 'vitest';
import {
  DEVTOOLS_NOT_HERE_MARKDOWN,
  DEVTOOLS_OBSERVATION_MAX_BYTES,
  devtoolsAvailableFor,
  devtoolsPromptSection,
  isLoopbackPageUrl,
  recordRefusal,
  recordUrls,
  runDevtoolsReActStep,
  type DevtoolsDriveFn,
} from './devtools-react.js';
import {
  parseDevtoolsAction,
  type DevtoolsAction,
  type DevtoolsOkData,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import type { BrowserDomainGate } from '../browser-domain-policy.js';
import { DEVTOOLS_CONTROL_OPS } from '../../shared/utils/devtoolsControl.js';
import { DEVTOOLS_DEBUGGER_OPS } from '../../shared/utils/devtoolsDebugger.js';
import {
  gateSnapshot,
  hubDevtoolsSitePolicy,
  localDevtoolsSitePolicy,
  type DevtoolsSitePolicy,
} from './devtools-site-policy.js';
import type {
  CaptureRecord,
  ConsoleRecord,
  ExceptionRecord,
  NetworkRecord,
} from '../../shared/utils/devtoolsCapture.js';

/** The policy the step gets: the local gate's, or an unreachable Hub's for a cloud session. */
function policyOf(opts: {
  gate?: BrowserDomainGate;
  hubPolicyUnavailable?: boolean;
}): DevtoolsSitePolicy | undefined {
  if (opts.hubPolicyUnavailable) return hubDevtoolsSitePolicy('s-1', null);
  return opts.gate ? localDevtoolsSitePolicy(opts.gate) : undefined;
}

const LOCAL = 'http://localhost:5173/app?token=abc';
const SHOP = 'https://shop.example.com/cart';

const action = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};

function tabInfo(id: number, url: string, active = true): DevtoolsTabInfo {
  return {
    id,
    url,
    title: `T${id}`,
    active,
    loading: false,
    capture: { state: 'recording', since: 0 },
  };
}

const page = { sessionId: null, type: 'page', url: '' };

function consoleRec(id: number, text: string): ConsoleRecord {
  return {
    id,
    ts: Date.parse('2026-12-05T10:00:00Z') + id,
    pageUrl: LOCAL,
    kind: 'console',
    level: 'error',
    type: 'error',
    source: 'console',
    text,
    args: [text],
    truncated: false,
    stack: [{ functionName: 'render', url: 'http://localhost:5173/main.js', line: 12, column: 5 }],
    url: null,
    contextOrigin: 'http://localhost:5173',
    target: page,
  };
}

function netRec(id: number, over: Partial<NetworkRecord> = {}): NetworkRecord {
  return {
    id,
    ts: Date.parse('2026-12-05T10:00:00Z') + id,
    pageUrl: LOCAL,
    kind: 'network',
    requestId: `r${id}`,
    method: 'GET',
    url: `http://localhost:5173/api/${id}`,
    resourceType: 'Fetch',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: 'h2',
    mimeType: 'application/json',
    requestHeaders: { authorization: 'Bearer [masked]' },
    responseHeaders: { 'content-type': 'application/json' },
    initiator: {
      type: 'script',
      url: 'http://localhost:5173/main.js',
      line: 3,
      column: 1,
      stack: null,
    },
    timing: {
      queued: 1,
      dns: null,
      connect: null,
      ssl: null,
      send: 1,
      wait: 40,
      receive: 2,
      total: 44,
    },
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: 2048,
    hasPostData: false,
    failure: null,
    redirects: [],
    documentUrl: LOCAL,
    target: page,
    ...over,
  };
}

/** A fake Electron: answers `tabs` from `tabs`, every other op with `answer`. */
function fakeDrive(
  tabs: DevtoolsTabInfo[],
  answer: (a: DevtoolsAction) => DevtoolsResult,
): DevtoolsDriveFn & ReturnType<typeof vi.fn> {
  return vi.fn(async (_sessionId, a) => {
    if (a.op === 'tabs' || a.op === 'probe') {
      return {
        ok: true,
        tab: tabs.find((t) => t.active) ?? null,
        data: { op: 'tabs', tabs },
      } as DevtoolsResult;
    }
    return answer(a as DevtoolsAction);
  }) as never;
}

const ok = (tab: DevtoolsTabInfo, data: DevtoolsOkData): DevtoolsResult => ({
  ok: true,
  tab,
  data,
});

async function step(
  raw: Record<string, unknown>,
  data: DevtoolsOkData | DevtoolsResult,
  opts: {
    url?: string;
    gate?: BrowserDomainGate;
    save?: (b: string, m: string) => string[];
    hubPolicyUnavailable?: boolean;
  } = {},
) {
  const tab = tabInfo(1, opts.url ?? LOCAL);
  const drive = fakeDrive([tab], () => ('ok' in data ? data : ok(tab, data)));
  const audit = vi.fn();
  const out = await runDevtoolsReActStep('s-1', action(raw), {
    context: { drive },
    sitePolicy: policyOf(opts),
    saveScreenshot: opts.save,
    audit,
  });
  return { out, drive, audit };
}

describe('devtools step: availability and errors', () => {
  it('reports the tool unavailable outside the desktop app', async () => {
    const audit = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'console' }), {
      context: null,
      audit,
    });
    expect(out).toMatchObject({ markdown: DEVTOOLS_NOT_HERE_MARKDOWN, hostExit: 2 });
    expect(out.markdown).toContain('switch to Code and open the Browser pane');
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'devtools:console', ok: false }),
    );
  });

  it('passes the no-window error through with its guidance', async () => {
    const drive = vi.fn(async () => ({
      ok: false,
      op: 'tabs',
      code: 'no_window',
      error: 'open the Browser view',
    })) as never;
    const out = await runDevtoolsReActStep('s-1', action({ op: 'errors' }), {
      context: { drive },
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(2);
    expect(out.markdown).toContain('open the Browser view');
    expect(out.markdown).toContain('(no_window)');
  });

  it('reports op errors (no match, body gone) as a failed step', async () => {
    const { out } = await step(
      { op: 'dom', selector: '.x' },
      { ok: false, op: 'dom', code: 'no_match', error: 'No element matches ".x".' },
    );
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'no_match' });
    expect(out.markdown).toContain('No element matches');
  });

  it('answers the probe only when Electron says the window exists, and gives up fast', async () => {
    expect(await devtoolsAvailableFor('s-1', null)).toBe(false);
    expect(await devtoolsAvailableFor('s-1', { drive: fakeDrive([], () => ({}) as never) })).toBe(
      true,
    );
    expect(
      await devtoolsAvailableFor('s-1', {
        drive: async () => ({ ok: false, op: 'probe', code: 'no_window', error: '' }),
      }),
    ).toBe(false);
    vi.useFakeTimers();
    try {
      const pending = devtoolsAvailableFor('s-1', { drive: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(pending).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('devtools step: observations', () => {
  it('lists console messages with counts, capture state and a narrowing hint when cut', async () => {
    const { out, drive, audit } = await step(
      { op: 'console', limit: 2 },
      {
        op: 'console',
        records: [consoleRec(40, 'Uncaught TypeError: x is undefined'), consoleRec(41, 'second')],
        total: 9,
        dropped: 4,
        lastId: 41,
      },
    );
    expect(out.hostExit).toBe(0);
    const md = out.markdown;
    expect(md).toContain('## Devtools: console (tab 1 · http://localhost:5173/app)');
    expect(md).toContain(
      'Showing 2 of 9 matching message(s), newest last · 4 dropped from the buffer · capture: recording',
    );
    expect(md).toContain('Narrow with "level":["error"], "text":"…", "since":39');
    expect(md).toContain(
      '#40 10:00:00.040 error Uncaught TypeError: x is undefined (render (http://localhost:5173/main.js:12:5))',
    );
    // The page URL's query never reaches the observation.
    expect(md).not.toContain('token=abc');
    // Local origin: no expectOrigin skip, the op carries the origin checked.
    expect(drive).toHaveBeenLastCalledWith('s-1', expect.objectContaining({ op: 'console' }), {
      expectOrigin: 'http://localhost:5173',
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'devtools:console',
        ok: true,
        detail: 'shown=2 total=9 dropped=4',
        urlSnippet: 'http://localhost:5173',
      }),
    );
  });

  it('shows paused capture, gap markers and stacks for errors', async () => {
    const tab = { ...tabInfo(1, LOCAL), capture: { state: 'paused' as const, since: 1 } };
    const exc: ExceptionRecord = {
      id: 5,
      ts: Date.parse('2026-12-05T10:00:00Z'),
      pageUrl: LOCAL,
      kind: 'exception',
      type: 'unhandled-rejection',
      message: 'fetch failed',
      stack: [
        { functionName: 'load', url: 'http://localhost:5173/a.js', line: 1, column: 2 },
        { functionName: '', url: 'http://localhost:5173/b.js', line: 3, column: 4 },
      ],
      url: null,
      line: null,
      column: null,
      handledLater: false,
      contextOrigin: 'http://localhost:5173',
      target: page,
    };
    const { out } = await step(
      { op: 'errors' },
      ok(tab, {
        op: 'errors',
        records: [
          {
            id: 4,
            ts: exc.ts,
            pageUrl: '',
            kind: 'marker',
            marker: 'gap',
            reason: 'devtools',
            url: null,
          },
          exc,
        ],
        total: 1,
        dropped: 0,
        lastId: 5,
      }),
    );
    expect(out.markdown).toContain('capture: PAUSED');
    expect(out.markdown).toContain('--- gap: not recorded (devtools) ---');
    expect(out.markdown).toContain('unhandled rejection: fetch failed');
    expect(out.markdown).toContain('    at load (http://localhost:5173/a.js:1:2)');
    expect(out.markdown).toContain('    at http://localhost:5173/b.js:3:4');
  });

  it('lists requests one per line and points to network_detail', async () => {
    const { out } = await step(
      { op: 'network', status: 'error' },
      {
        op: 'network',
        records: [
          netRec(7, { status: 404, statusText: 'Not Found' }),
          netRec(8, {
            state: 'failed',
            status: null,
            failure: {
              errorText: 'net::ERR_CONNECTION_REFUSED',
              canceled: false,
              blockedReason: null,
              corsError: null,
            },
          }),
        ],
        total: 2,
        dropped: 0,
        lastId: 8,
      },
    );
    expect(out.markdown).toContain(
      '#7 10:00:00.007 GET 404 Fetch 44ms 2.0KB http://localhost:5173/api/7',
    );
    expect(out.markdown).toContain('#8 10:00:00.008 GET FAILED net::ERR_CONNECTION_REFUSED Fetch');
    expect(out.markdown).toContain('"op":"network_detail","id":<#id>');
    expect(out.markdown).not.toContain('Narrow with');
  });

  it('shows stack frames in worktree terms when they map, collapsing library frames', async () => {
    const mapped = {
      functionName: 'onClick',
      url: 'http://localhost:5173/src/App.tsx?t=1',
      line: 142,
      column: 17,
      source: { path: 'src/App.tsx', line: 42, column: 17, name: 'handleClick' },
    };
    const lib = {
      functionName: 'invoke',
      url: 'http://localhost:5173/node_modules/.vite/deps/react-dom.js',
      line: 9000,
      column: 3,
      library: true,
    };
    const exc: ExceptionRecord = {
      id: 5,
      ts: Date.parse('2026-12-05T10:00:00Z'),
      pageUrl: LOCAL,
      kind: 'exception',
      type: 'uncaught',
      message: 'boom',
      stack: [
        lib,
        mapped,
        lib,
        lib,
        { ...mapped, asyncBoundary: 'Promise.then' },
        { functionName: '', url: 'https://cdn.example.com/w.js', line: 1, column: 9 },
      ],
      url: null,
      line: null,
      column: null,
      handledLater: false,
      contextOrigin: 'http://localhost:5173',
      target: page,
    };
    const con = { ...consoleRec(6, 'Failed'), stack: [lib, mapped] };
    const { out } = await step(
      { op: 'errors' },
      { op: 'errors', records: [exc], total: 1, dropped: 0, lastId: 5, framesUnmapped: 2 },
    );
    const md = out.markdown;
    expect(md).toContain(
      [
        '    … 1 library frame',
        '    at handleClick (src/App.tsx:42:17)',
        '    … 2 library frames',
        '    -- async: Promise.then --',
        '    at handleClick (src/App.tsx:42:17)',
        '    at https://cdn.example.com/w.js:1:9',
      ].join('\n'),
    );
    expect(md).toContain('2 stack position(s) were not mapped to source files in time');
    const consoleOut = await step(
      { op: 'console' },
      { op: 'console', records: [con], total: 1, dropped: 0, lastId: 6 },
    );
    // The line names the first user-code frame, not the library one above it.
    expect(consoleOut.out.markdown).toContain('Failed (handleClick (src/App.tsx:42:17))');
    const net = await step(
      { op: 'network', failed: true },
      {
        op: 'network',
        records: [
          netRec(8, {
            status: 500,
            statusText: 'Server Error',
            initiator: {
              type: 'script',
              url: null,
              line: null,
              column: null,
              stack: [lib, mapped],
            },
          }),
        ],
        total: 1,
        dropped: 0,
        lastId: 8,
      },
    );
    expect(net.out.markdown).toContain('← script handleClick (src/App.tsx:42:17)');
  });

  it('shows request detail with masked headers, timing and the body', async () => {
    const { out } = await step(
      { op: 'network_detail', id: 7 },
      {
        op: 'network_detail',
        record: netRec(7, { status: 500, statusText: 'Server Error' }),
        body: {
          status: 'ok',
          body: '{"error":"boom"}',
          mimeType: 'application/json',
          size: 16,
          truncated: false,
        },
        bodyPart: 'response',
      },
    );
    const md = out.markdown;
    expect(md).toContain('Status: 500 Server Error · Fetch · application/json · h2');
    expect(md).toContain('Timing: queued 1ms, send 1ms, wait 40ms, receive 2ms, total 44ms');
    expect(md).toContain('Initiator: script http://localhost:5173/main.js:3');
    expect(md).toContain('  authorization: Bearer [masked]');
    expect(md).toContain('Response body (application/json, 16B):\n```text\n{"error":"boom"}\n```');
  });

  it('explains a body that is gone', async () => {
    const { out } = await step(
      { op: 'network_detail', id: 7 },
      {
        op: 'network_detail',
        record: netRec(7),
        body: {
          status: 'unavailable',
          reason: 'navigated',
          message: 'The page navigated since this request.',
        },
        bodyPart: 'response',
      },
    );
    expect(out.markdown).toContain('Response body: unavailable (navigated). The page navigated');
  });

  it('formats dom, accessibility and storage reads', async () => {
    const dom = await step(
      { op: 'dom', selector: '#app' },
      {
        op: 'dom',
        matches: 3,
        index: 0,
        html: '<div id="app"></div>',
        htmlChars: 9000,
        box: {
          content: [0, 0, 10, 10],
          padding: [0, 0, 10, 10],
          border: [0, 0, 10, 10],
          margin: [0, 0, 10, 10],
        },
        styles: { display: 'none' },
        styleCount: 300,
        rules: [{ selector: '#app', origin: 'regular', source: 'line 4', css: 'display: none' }],
      },
    );
    expect(dom.out.markdown).toContain('3 element(s) match; showing index 0.');
    expect(dom.out.markdown).toContain('Box (CSS px, viewport): border x=0 y=0 w=10 h=10');
    expect(dom.out.markdown).toContain(
      'Computed styles (1 of 300; pass "styles":["name"] or "all"):\n  display: none',
    );
    expect(dom.out.markdown).toContain('  #app [regular, line 4] { display: none }');
    expect(dom.out.markdown).toContain('(first 20 of 9000 chars; pass "maxChars" to see more)');

    const ax = await step(
      { op: 'accessibility' },
      { op: 'accessibility', text: 'button "Go"', nodes: 500, shown: 300 },
    );
    expect(ax.out.markdown).toContain('300 of 500 node(s); pass "selector" for a subtree');

    const st = await step(
      { op: 'storage' },
      {
        op: 'storage',
        origin: 'http://localhost:5173',
        masked: true,
        cookies: [
          {
            name: 'sid',
            value: '[masked]',
            domain: 'localhost',
            path: '/',
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: 'Lax',
            size: 3,
          },
        ],
        local: [{ key: 'token', value: '[masked]', chars: 30 }],
        indexeddb: ['cache'],
        totals: { cookies: 1, local: 150, indexeddb: 1 },
      },
    );
    expect(st.out.markdown).toContain('cookie values and secret-looking values are masked');
    expect(st.out.markdown).toContain(
      '  sid=[masked] · localhost/ · expires session · HttpOnly · SameSite=Lax',
    );
    expect(st.out.markdown).toContain('localStorage (1 of 150):');
    expect(st.out.markdown).toContain('IndexedDB databases (1): cache');
  });

  it('saves screenshots and returns the path plus the visible text', async () => {
    const save = vi.fn(() => ['', 'Screenshot saved to `/tmp/x.jpg`.']);
    const { out } = await step(
      { op: 'screenshot', mode: 'full' },
      {
        op: 'screenshot',
        mode: 'full',
        mime: 'image/jpeg',
        width: 800,
        height: 8000,
        clipped: true,
        imageBase64: 'QUJD',
        text: '',
        textChars: 0,
      },
      { save },
    );
    expect(save).toHaveBeenCalledWith('QUJD', 'image/jpeg');
    expect(out.markdown).toContain(
      'full screenshot, 800x8000 CSS px (page cut at the full-page height limit)',
    );
    expect(out.markdown).toContain('Screenshot saved to `/tmp/x.jpg`.');
    expect(out.markdown).toContain('(no visible text: the page may be blank)');
    expect(out.markdown).not.toContain('QUJD');
  });

  it('caps the observation size', async () => {
    const records = Array.from({ length: 200 }, (_, i) => consoleRec(i + 1, 'x'.repeat(400)));
    const { out } = await step(
      { op: 'console', limit: 200 },
      {
        op: 'console',
        records,
        total: 200,
        dropped: 0,
        lastId: 200,
      },
    );
    expect(Buffer.byteLength(out.markdown, 'utf8')).toBeLessThan(
      DEVTOOLS_OBSERVATION_MAX_BYTES + 200,
    );
    expect(out.markdown).toContain('[observation cut at the size limit; narrow the request]');
  });

  it('lists tabs', async () => {
    const tabs = [tabInfo(1, LOCAL), tabInfo(2, SHOP, false)];
    const drive = fakeDrive(tabs, () => {
      throw new Error('unused');
    });
    const out = await runDevtoolsReActStep('s-1', action({ op: 'tabs' }), {
      context: { drive },
      audit: vi.fn(),
    });
    expect(out.markdown).toContain('* 1 [recording] T1 · http://localhost:5173/app');
    expect(out.markdown).toContain('  2 [recording] T2 · https://shop.example.com/cart');
  });
});

describe('devtools step: site policy', () => {
  const SHOP_API = 'https://shop.example.com/api/1';
  const listing: DevtoolsOkData = { op: 'console', records: [], total: 0, dropped: 0, lastId: 0 };
  /** A profile that blocks evil.example.com and asks for everything else. */
  const askGate = (answer: boolean) => {
    const g = vi.fn(async () =>
      answer
        ? { proceed: true as const, host: 'shop.example.com' }
        : {
            proceed: false as const,
            markdown: '## Browser: refused',
            hostDetail: 'approval_deny',
            summary: 'Denied',
            halt: 'denied',
          },
    ) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = (u: string) =>
      new URL(u).hostname === 'evil.example.com' ? 'evil.example.com' : null;
    return g;
  };

  it('never asks for loopback origins', async () => {
    const gate = askGate(true);
    await step(
      { op: 'storage' },
      { op: 'storage', origin: 'http://localhost:5173', masked: true, totals: {} },
      { gate },
    );
    expect(gate).not.toHaveBeenCalled();
    expect(isLoopbackPageUrl('http://127.0.0.1:3000/')).toBe(true);
    expect(isLoopbackPageUrl('http://app.localhost:3000/')).toBe(true);
    expect(isLoopbackPageUrl('https://shop.example.com/')).toBe(false);
    expect(isLoopbackPageUrl('about:blank')).toBe(false);
  });

  it('reads plain data on allowed sites and asks only for storage and bodies', async () => {
    const gate = askGate(true);
    const plain = await step({ op: 'console' }, listing, { url: SHOP, gate });
    expect(plain.out.hostExit).toBe(0);
    expect(gate).not.toHaveBeenCalled();
    await step(
      { op: 'storage' },
      { op: 'storage', origin: 'https://shop.example.com', masked: true, totals: {} },
      { url: SHOP, gate },
    );
    expect(gate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: 'devtools_storage',
        url: 'https://shop.example.com/',
        gated: true,
      }),
    );
    // A body is judged by its request's site: a loopback API call from a
    // public page needs no approval...
    gate.mockClear();
    await step(
      { op: 'network_detail', id: 1 },
      { op: 'network_detail', record: netRec(1), body: null, bodyPart: 'response' },
      { url: SHOP, gate },
    );
    expect(gate).not.toHaveBeenCalled();
    // ...while a cross-origin request from a local page asks about its own site.
    await step(
      { op: 'network_detail', id: 1 },
      {
        op: 'network_detail',
        record: netRec(1, { url: SHOP_API }),
        body: null,
        bodyPart: 'response',
      },
      { url: LOCAL, gate },
    );
    expect(gate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'devtools_body', url: SHOP_API, gated: true }),
    );
  });

  it('refuses a blocked tab without reading it and stops the batch', async () => {
    const { out, drive } = await step({ op: 'storage' }, listing, {
      url: 'https://evil.example.com/',
      gate: askGate(true),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(out.haltRemaining).toBeTruthy();
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it('does not read a body the human denied', async () => {
    const { out, drive } = await step(
      { op: 'network_detail', id: 1 },
      { op: 'network_detail', record: netRec(1, { url: SHOP_API }), body: null, bodyPart: null },
      { url: LOCAL, gate: askGate(false) },
    );
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'approval_deny' });
    expect(drive).toHaveBeenCalledTimes(2);
  });

  it('pins the checked tab and the approved request for the body read', async () => {
    // Two same-origin tabs; the human switches the active one mid-approval.
    const tabs = [tabInfo(1, LOCAL), tabInfo(2, LOCAL, false)];
    const rec = netRec(5, { url: SHOP_API });
    const gate = askGate(true);
    gate.mockImplementation(async () => {
      tabs[0] = { ...tabs[0], active: false };
      tabs[1] = { ...tabs[1], active: true };
      return { proceed: true as const, host: 'shop.example.com' };
    });
    const drive = fakeDrive(tabs, () =>
      ok(tabs[0], { op: 'network_detail', record: rec, body: null, bodyPart: 'response' }),
    );
    await runDevtoolsReActStep('s-1', action({ op: 'network_detail', id: 5 }), {
      context: { drive },
      sitePolicy: localDevtoolsSitePolicy(gate),
      audit: vi.fn(),
    });
    const reads = drive.mock.calls.filter((c) => c[1].op === 'network_detail');
    expect(reads[0][1]).toMatchObject({ tab: 1, body: 'none' });
    expect(reads[1][1]).toMatchObject({ tab: 1, id: 5, body: 'response' });
    expect(reads[1][2]).toEqual({
      expectOrigin: 'http://localhost:5173',
      expectRequestUrl: SHOP_API,
    });
  });

  it('discards a body whose request changed after approval', async () => {
    const tab = tabInfo(1, LOCAL);
    let n = 0;
    const drive = fakeDrive([tab], () =>
      ok(tab, {
        op: 'network_detail',
        record: netRec(5, { url: n++ === 0 ? SHOP_API : 'https://other.example.com/x' }),
        body: { status: 'ok', body: 'secret', mimeType: 'text/plain', size: 6, truncated: false },
        bodyPart: 'response',
      }),
    );
    const out = await runDevtoolsReActStep('s-1', action({ op: 'network_detail', id: 5 }), {
      context: { drive },
      sitePolicy: localDevtoolsSitePolicy(askGate(true)),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'tab_changed' });
    expect(out.markdown).not.toContain('secret');
  });

  it('reads only loopback content for a cloud session run here', async () => {
    const remote = { hubPolicyUnavailable: true };
    const tab = await step({ op: 'dom', selector: 'p' }, listing, { url: SHOP, ...remote });
    expect(tab.out).toMatchObject({ hostExit: 1, hostDetail: 'hub_policy_unavailable' });
    expect(tab.out.markdown).toContain("session's Hub could not be reached");
    expect(tab.drive).toHaveBeenCalledTimes(1);
    const body = await step(
      { op: 'network_detail', id: 1 },
      { op: 'network_detail', record: netRec(1, { url: SHOP_API }), body: null, bodyPart: null },
      remote,
    );
    expect(body.out).toMatchObject({ hostExit: 1, hostDetail: 'hub_policy_unavailable' });
    const list = await step(
      { op: 'network' },
      {
        op: 'network',
        records: [netRec(1, { url: SHOP_API }), netRec(2)],
        total: 2,
        dropped: 0,
        lastId: 2,
      },
      remote,
    );
    expect(list.out.markdown).not.toContain(SHOP_API);
    expect(list.out.markdown).toContain('http://localhost:5173/api/2');
    expect(list.out.markdown).toContain('other than localhost were withheld');
    const local = await step({ op: 'console' }, listing, remote);
    expect(local.out.hostExit).toBe(0);
  });
});

describe('devtools prompt section', () => {
  it('steers UI repros into the debug browser instead of a private Playwright script', () => {
    expect(devtoolsPromptSection(true)).toMatch(
      /reproduce UI bugs there rather than in a Playwright script/,
    );
  });

  it('documents every op on the first turn and stays short after', () => {
    const full = devtoolsPromptSection(true);
    for (const op of [
      'tabs',
      'console',
      'errors',
      'network',
      'network_detail',
      'dom',
      'accessibility',
      'storage',
      'screenshot',
    ]) {
      expect(full).toContain(`"op":"${op}"`);
    }
    expect(full).toContain('<agenthub:react>');
    for (const op of DEVTOOLS_DEBUGGER_OPS) expect(full, op).toContain(op);
    for (const op of DEVTOOLS_CONTROL_OPS) expect(full, op).toMatch(new RegExp(`\\b${op}\\b`));
    for (const op of DEVTOOLS_FLOW_OPS) expect(full, op).toContain(`"op":"${op}"`);
    expect(full).toContain('Never ask for these values in chat');
    const short = devtoolsPromptSection(false);
    expect(short.length).toBeLessThan(560);
    expect(short).toContain('network_detail');
    expect(short).toContain('flow_run');
  });
});

describe('devtools step: records from other sites', () => {
  const BLOCKED = 'https://evil.example.com/page';
  const blockingGate = () => {
    const g = vi.fn(async () => ({
      proceed: true as const,
      host: null,
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = (u: string) =>
      new URL(u).hostname === 'evil.example.com' ? 'evil.example.com' : null;
    return g;
  };

  it('withholds buffered records made on a blocked site after the tab moved to localhost', async () => {
    const onBlocked = { ...consoleRec(3, 'secret from evil'), pageUrl: BLOCKED };
    const { out } = await step(
      { op: 'console' },
      {
        op: 'console',
        records: [onBlocked, consoleRec(4, 'local message')],
        total: 2,
        dropped: 0,
        lastId: 4,
      },
      { url: LOCAL, gate: blockingGate() },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).not.toContain('secret from evil');
    expect(out.markdown).toContain('local message');
    expect(out.markdown).toContain('1 record(s) made on sites the human');
  });

  it('withholds requests to a blocked site and refuses their detail without reading the body', async () => {
    const toBlocked = netRec(9, { url: 'https://evil.example.com/api' });
    const list = await step(
      { op: 'network' },
      { op: 'network', records: [toBlocked, netRec(10)], total: 2, dropped: 0, lastId: 10 },
      { url: LOCAL, gate: blockingGate() },
    );
    expect(list.out.markdown).not.toContain('evil.example.com/api');
    const detail = await step(
      { op: 'network_detail', id: 9 },
      { op: 'network_detail', record: toBlocked, body: null, bodyPart: null },
      { url: LOCAL, gate: blockingGate() },
    );
    expect(detail.out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    // Tab lookup and the body-less head read only; the body was never fetched.
    expect(detail.drive).toHaveBeenCalledTimes(2);
    expect(detail.drive).toHaveBeenLastCalledWith(
      's-1',
      expect.objectContaining({ op: 'network_detail', body: 'none' }),
      expect.anything(),
    );
  });
});

describe('devtools step: the policy after an approval wait', () => {
  const APP = 'https://app.example.org/checkout';
  const SHOP_API = 'https://shop.example.com/api/1';

  /**
   * A Hub-like policy: the human blocks `blockDuringWait` while the approval
   * waits, then allows it. `failAfter` makes the post-approval read fail.
   */
  function changingPolicy(blockDuringWait: string, failAfter = false) {
    const blocked = new Set<string>();
    let reads = 0;
    const policy: DevtoolsSitePolicy = {
      snapshot: vi.fn(async () => {
        reads++;
        if (failAfter && reads > 1) {
          return { applies: true, blockedBy: () => null, unavailable: 'the Hub went away' };
        }
        const now = new Set(blocked);
        return {
          applies: true,
          blockedBy: (u: string) => (now.has(new URL(u).hostname) ? new URL(u).hostname : null),
        };
      }),
      authorize: vi.fn(async () => {
        blocked.add(blockDuringWait);
        return { proceed: true as const, host: null };
      }),
    };
    return policy;
  }

  function bodyRead(policy: DevtoolsSitePolicy) {
    const tab = tabInfo(1, APP);
    const rec = netRec(5, { url: SHOP_API, documentUrl: APP, pageUrl: APP, initiator: undefined });
    const drive = fakeDrive([tab], (a) =>
      ok(tab, {
        op: 'network_detail',
        record: rec,
        body:
          a.op === 'network_detail' && a.body !== 'none'
            ? { status: 'ok', body: 'card=4242', mimeType: 'text/plain', size: 9, truncated: false }
            : null,
        bodyPart: 'response',
      }),
    );
    const run = runDevtoolsReActStep('s-1', action({ op: 'network_detail', id: 5 }), {
      context: { drive },
      sitePolicy: policy,
      audit: vi.fn(),
    });
    return { run, drive };
  }

  it('refuses a body when the page that made the request was blocked during the wait', async () => {
    const { run, drive } = bodyRead(changingPolicy('app.example.org'));
    const out = await run;
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(out.markdown).not.toContain('4242');
    const bodyReads = drive.mock.calls.filter(
      (c) => c[1].op === 'network_detail' && (c[1] as { body?: string }).body !== 'none',
    );
    expect(bodyReads).toEqual([]);
  });

  it('fails closed when the policy cannot be read again after approval', async () => {
    const { run, drive } = bodyRead(changingPolicy('nothing.example', true));
    const out = await run;
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'hub_policy_unavailable' });
    expect(
      drive.mock.calls.some(
        (c) => c[1].op === 'network_detail' && (c[1] as { body?: string }).body !== 'none',
      ),
    ).toBe(false);
  });

  it('refuses storage when its tab site was blocked during the wait', async () => {
    const tab = tabInfo(1, APP);
    const drive = fakeDrive([tab], () =>
      ok(tab, { op: 'storage', origin: 'https://app.example.org', masked: true, totals: {} }),
    );
    const out = await runDevtoolsReActStep('s-1', action({ op: 'storage' }), {
      context: { drive },
      sitePolicy: changingPolicy('app.example.org'),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(drive.mock.calls.some((c) => c[1].op === 'storage')).toBe(false);
  });
});

describe('devtools step: tabs on refused sites', () => {
  it('shows only the host of a tab the session may not read', async () => {
    const tabs = [tabInfo(1, LOCAL), tabInfo(2, 'https://shop.example.com/orders/42?t=1', false)];
    const drive = fakeDrive(tabs, () => {
      throw new Error('unused');
    });
    const out = await runDevtoolsReActStep('s-1', action({ op: 'tabs' }), {
      context: { drive },
      sitePolicy: hubDevtoolsSitePolicy('s-1', null),
      audit: vi.fn(),
    });
    expect(out.markdown).toContain('2 [recording] (not readable here) · https://shop.example.com/');
    expect(out.markdown).not.toContain('orders');
    expect(out.markdown).not.toContain('T2');
  });
});

describe('devtools step: every URL and the document origin', () => {
  const evilGate = () => {
    const g = vi.fn(async () => ({
      proceed: true as const,
      host: null,
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = (u: string) =>
      new URL(u).hostname === 'evil.example.com' ? 'evil.example.com' : null;
    return g;
  };
  const evilFrame = {
    functionName: 'load',
    url: 'https://evil.example.com/lib.js',
    line: 1,
    column: 1,
  };

  it('finds URLs in every field, including an initiator stack', () => {
    const rec = netRec(3, {
      initiator: { type: 'script', url: null, line: null, column: null, stack: [evilFrame] },
    });
    expect(recordUrls(rec).map((u) => u.value)).toContain('https://evil.example.com/lib.js');
    expect(recordRefusal(rec, gateSnapshot(evilGate()))).toEqual({
      site: 'evil.example.com',
      reason: 'blocked',
    });
  });

  it('withholds and refuses a localhost request a blocked script started', async () => {
    const rec = netRec(3, {
      initiator: { type: 'script', url: null, line: null, column: null, stack: [evilFrame] },
    });
    const list = await step(
      { op: 'network' },
      { op: 'network', records: [rec, netRec(4)], total: 2, dropped: 0, lastId: 4 },
      { gate: evilGate() },
    );
    expect(list.out.markdown).not.toContain('evil.example.com');
    expect(list.out.markdown).toContain('1 record(s) made on sites');
    const detail = await step(
      { op: 'network_detail', id: 3 },
      { op: 'network_detail', record: rec, body: null, bodyPart: null },
      { gate: evilGate() },
    );
    expect(detail.out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(detail.out.markdown).not.toContain('lib.js');
  });

  async function onTab(
    tab: DevtoolsTabInfo,
    opts: { gate?: BrowserDomainGate; hubPolicyUnavailable?: boolean },
  ) {
    const drive = fakeDrive([tab], () =>
      ok(tab, { op: 'accessibility', text: 'heading "Secret"', nodes: 1, shown: 1 }),
    );
    const out = await runDevtoolsReActStep('s-1', action({ op: 'accessibility' }), {
      context: { drive },
      audit: vi.fn(),
      sitePolicy: policyOf(opts),
    });
    return { out, drive };
  }

  it('judges an about:blank page by the origin of the document its opener wrote', async () => {
    const blank = (documentOrigin: string | null) => ({
      ...tabInfo(1, 'about:blank'),
      documentOrigin,
      frameOrigins: [],
    });
    const evil = await onTab(blank('https://evil.example.com'), { gate: evilGate() });
    expect(evil.out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(evil.drive).toHaveBeenCalledTimes(1);
    // Its origin could not be read: not read while a policy applies.
    const unknown = await onTab(blank(null), { gate: evilGate() });
    expect(unknown.out).toMatchObject({ hostExit: 1, hostDetail: 'unknown_origin' });
    // An opaque data: document likewise.
    const opaque = await onTab(
      { ...tabInfo(1, 'data:text/html,hi'), documentOrigin: 'null', frameOrigins: [] },
      {
        gate: evilGate(),
      },
    );
    expect(opaque.out.hostDetail).toBe('unknown_origin');
    // A cloud session run here: only loopback, whatever the URL says.
    const cloud = await onTab(blank('https://shop.example.com'), { hubPolicyUnavailable: true });
    expect(cloud.out.hostDetail).toBe('hub_policy_unavailable');
    // A popup a local app wrote is local, and the read is pinned to that origin.
    const local = await onTab(blank('http://localhost:5173'), { gate: evilGate() });
    expect(local.out.hostExit).toBe(0);
    expect(local.drive).toHaveBeenLastCalledWith(
      's-1',
      expect.objectContaining({ op: 'accessibility', tab: 1 }),
      { expectOrigin: 'http://localhost:5173' },
    );
    // With no policy at all there is nothing to protect.
    expect((await onTab(blank(null), {})).out.hostExit).toBe(0);
  });

  it('withholds records made on a page with no identifiable site while a policy applies', async () => {
    const { out } = await step(
      { op: 'console' },
      {
        op: 'console',
        records: [
          { ...consoleRec(1, 'written by opener'), pageUrl: 'about:blank' },
          consoleRec(2, 'ok'),
        ],
        total: 2,
        dropped: 0,
        lastId: 2,
      },
      { gate: evilGate() },
    );
    expect(out.markdown).not.toContain('written by opener');
    expect(out.markdown).toContain('ok');
  });
});

describe('devtools step: frames in screenshots', () => {
  const gate = () => {
    const g = vi.fn(async () => ({
      proceed: true as const,
      host: null,
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = (u: string) =>
      new URL(u).hostname === 'evil.example.com' ? 'evil.example.com' : null;
    return g;
  };
  const shot: DevtoolsOkData = {
    op: 'screenshot',
    mode: 'viewport',
    mime: 'image/jpeg',
    width: 10,
    height: 10,
    imageBase64: 'QUJD',
    text: 'hi',
    textChars: 2,
  };
  async function capture(before: string[] | null, after: string[] | null) {
    const tab = { ...tabInfo(1, LOCAL), frameOrigins: before };
    const save = vi.fn(() => ['saved']);
    const drive = fakeDrive([tab], () => ok({ ...tab, frameOrigins: after }, shot));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'screenshot' }), {
      context: { drive },
      sitePolicy: localDevtoolsSitePolicy(gate()),
      saveScreenshot: save,
      audit: vi.fn(),
    });
    return { out, save, drive };
  }

  it('captures a page whose frames are all readable', async () => {
    const { out, save } = await capture(['http://localhost:5173'], ['http://localhost:5173']);
    expect(out.hostExit).toBe(0);
    expect(save).toHaveBeenCalled();
  });

  it('refuses a page framing a blocked site, before or after the capture', async () => {
    const before = await capture(['https://evil.example.com'], []);
    expect(before.out.hostDetail).toBe('blocked_domain');
    expect(before.drive).toHaveBeenCalledTimes(1);
    const after = await capture([], ['https://evil.example.com']);
    expect(after.out.hostDetail).toBe('blocked_domain');
    expect(after.save).not.toHaveBeenCalled();
    expect(after.out.markdown).not.toContain('Visible text');
    const unknown = await capture(null, null);
    expect(unknown.out.hostDetail).toBe('unknown_origin');
  });
});

describe('devtools step: nothing checked, nothing read', () => {
  it('refuses before dispatch when no tab was found, even if one opens right after', async () => {
    const tabs: DevtoolsTabInfo[] = [];
    const drive = vi.fn(async (_s: string, a: { op: string }) => {
      if (a.op === 'tabs') {
        const listing = { ok: true, tab: null, data: { op: 'tabs', tabs: [...tabs] } };
        // A tab on a blocked site opens between the lookup and the read.
        tabs.push(tabInfo(1, 'https://evil.example.com/'));
        return listing;
      }
      return ok(tabs[0], {
        op: 'storage',
        origin: 'https://evil.example.com',
        masked: false,
        totals: {},
      });
    }) as never;
    const gate = vi.fn() as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    gate.blockedBy = () => 'evil.example.com';
    const out = await runDevtoolsReActStep('s-1', action({ op: 'storage' }), {
      context: { drive },
      sitePolicy: localDevtoolsSitePolicy(gate),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'no_tab' });
    expect(drive).toHaveBeenCalledTimes(1);
    expect(gate).not.toHaveBeenCalled();

    const missing = await runDevtoolsReActStep('s-1', action({ op: 'console', tab: 7 }), {
      context: { drive: fakeDrive([tabInfo(1, LOCAL)], () => ({}) as never) },
      audit: vi.fn(),
    });
    expect(missing).toMatchObject({ hostExit: 1, hostDetail: 'no_tab' });
    expect(missing.markdown).toContain('No tab 7. Open tabs: 1');
  });

  it('does not trust a result for another op', async () => {
    const { out } = await step(
      { op: 'console' },
      { op: 'storage', origin: 'http://localhost:5173', masked: false, totals: {} },
    );
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'failed' });
  });
});

describe('devtools step: frames in the accessibility tree', () => {
  const gate = () => {
    const g = vi.fn(async () => ({
      proceed: true as const,
      host: null,
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = (u: string) =>
      new URL(u).hostname === 'blocked.example.com' ? 'blocked.example.com' : null;
    return g;
  };
  const tree = async (frames: string[] | null) => {
    const tab = { ...tabInfo(1, LOCAL), frameOrigins: frames };
    const drive = fakeDrive([tab], () =>
      ok(tab, { op: 'accessibility', text: 'heading "x"', nodes: 1, shown: 1 }),
    );
    return runDevtoolsReActStep('s-1', action({ op: 'accessibility' }), {
      context: { drive },
      sitePolicy: localDevtoolsSitePolicy(gate()),
      audit: vi.fn(),
    });
  };

  it('refuses a tree that takes in a blocked or unreadable frame', async () => {
    expect((await tree(['http://localhost:5173'])).hostExit).toBe(0);
    expect((await tree(['https://blocked.example.com'])).hostDetail).toBe('blocked_domain');
    expect((await tree(null)).hostDetail).toBe('unknown_origin');
  });
});

describe('devtools step: records are judged by who produced them', () => {
  const APP = 'https://app.example.test/';
  const gate = () => {
    const g = vi.fn(async () => ({
      proceed: true as const,
      host: null,
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = (u: string) =>
      new URL(u).hostname === 'blocked.example.test' ? 'blocked.example.test' : null;
    return g;
  };
  // An allowed parent embeds a same-site blocked iframe, which logs through
  // the parent's own shared script: page, stack and target all look allowed.
  const fromIframe = (id: number, contextOrigin: string | null): ConsoleRecord => ({
    ...consoleRec(id, `private ${id}`),
    pageUrl: APP,
    stack: [{ functionName: 'log', url: `${APP}shared.js`, line: 1, column: 1 }],
    contextOrigin,
  });
  const list = (records: CaptureRecord[], opts: { gate?: BrowserDomainGate } = { gate: gate() }) =>
    step(
      { op: 'console' },
      { op: 'console', records, total: records.length, dropped: 0, lastId: 9 } as DevtoolsOkData,
      { url: APP, ...opts },
    );

  it('withholds a message the blocked iframe logged through an allowed script', async () => {
    const { out } = await list([
      fromIframe(1, 'https://blocked.example.test'),
      fromIframe(2, 'https://app.example.test'),
    ]);
    expect(out.markdown).not.toContain('private 1');
    expect(out.markdown).toContain('private 2');
    expect(out.markdown).toContain('1 record(s) made on sites');
  });

  it('withholds a message whose producing context is unknown while a policy applies', async () => {
    const withPolicy = await list([fromIframe(3, null)]);
    expect(withPolicy.out.markdown).not.toContain('private 3');
    const noPolicy = await list([fromIframe(3, null)], {});
    expect(noPolicy.out.markdown).toContain('private 3');
  });

  it('judges requests by their document and browser messages by the URLs they quote', async () => {
    const request = netRec(4, {
      url: `${APP}api/me`,
      documentUrl: 'https://blocked.example.test/frame',
    });
    const fromBrowser: ConsoleRecord = {
      ...consoleRec(5, 'Refused to frame https://blocked.example.test/pay'),
      source: 'browser',
      stack: null,
      contextOrigin: null,
    };
    expect(recordRefusal(request, gateSnapshot(gate()))).toMatchObject({ reason: 'blocked' });
    expect(recordRefusal(fromBrowser, gateSnapshot(gate()))).toMatchObject({ reason: 'blocked' });
    expect(recordRefusal({ ...request, documentUrl: null }, gateSnapshot(gate()))).toMatchObject({
      reason: 'unknown_origin',
    });
    expect(recordRefusal({ ...request, documentUrl: `${APP}` }, gateSnapshot(gate()))).toBeNull();
  });
});
