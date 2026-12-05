import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEVTOOLS_OBSERVATION_MAX_BYTES,
  DEVTOOLS_PERF_TIMEOUT_MS,
  devtoolsPromptSection,
  endDevtoolsTurn,
  runDevtoolsReActStep,
  withholdRefusedText,
  type DevtoolsDriveFn,
} from './devtools-react.js';
import {
  DEVTOOLS_ARTIFACT_MAX_BYTES,
  captureFileOrigins,
  originsInText,
  hubArtifactUpload,
  saveDevtoolsCapture,
  worktreeFileForUrl,
} from './devtools-captures.js';
import {
  COVERAGE_SHOWN_FILES,
  conditionsText,
  formatPerfData,
  perfDigFurther,
} from './devtools-perf-format.js';
import {
  parseDevtoolsAction,
  type DevtoolsAction,
  type DevtoolsPerfData,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import type { NetworkRecord } from '../../shared/utils/devtoolsCapture.js';
import type { HeapComparison, HeapSummary, TraceSummary } from '../../shared/utils/devtoolsPerf.js';
import type { BrowserDomainGate } from '../browser-domain-policy.js';
import { hubDevtoolsSitePolicy, localDevtoolsSitePolicy } from './devtools-site-policy.js';

const LOCAL = 'http://localhost:5173/';
const SHOP = 'https://shop.example.com/';
const EVIL = 'https://evil.example.com/';

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tempFile(text: string, name = 'trace-x.json'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtools-perf-'));
  tmp.push(dir);
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
}

const action = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parseDevtoolsAction(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};

function tabInfo(url: string, over: Partial<DevtoolsTabInfo> = {}): DevtoolsTabInfo {
  return {
    id: 1,
    url,
    title: 'T',
    active: true,
    loading: false,
    capture: { state: 'recording', since: 0 },
    documentOrigin: new URL(url).origin,
    frameOrigins: [],
    ...over,
  };
}

function traceSummary(over: Partial<TraceSummary> = {}): TraceSummary {
  return {
    origin: 'navigation',
    windowMs: 4200,
    navigation: { url: LOCAL, count: 1 },
    timings: { ttfb: 40, domContentLoaded: 500, load: 1200, fcp: 300 },
    lcp: {
      ms: 900,
      type: 'image',
      size: 90000,
      nodeId: 42,
      url: `${LOCAL}hero.jpg`,
      element: 'img#hero',
    },
    cls: {
      score: 0.2,
      shifts: 3,
      windows: 2,
      largest: [
        {
          atMs: 3000,
          score: 0.2,
          nodes: [
            { nodeId: 9, element: 'div#banner', from: [0, 0, 100, 20], to: [0, 120, 100, 20] },
          ],
        },
      ],
    },
    longTasks: {
      count: 2,
      totalMs: 190,
      tbtMs: 20,
      tbtFrom: 'fcp',
      top: [
        {
          atMs: 100,
          durMs: 120,
          functions: [
            { name: 'diff', url: `${LOCAL}src/vdom.js`, line: 10, column: 1, selfMs: 80 },
            { name: 'track', url: `${EVIL}t.js`, line: 1, column: 1, selfMs: 30 },
          ],
        },
      ],
    },
    mainThread: { scripting: 160, rendering: 20, painting: 5, loading: 0, other: 25, totalMs: 210 },
    notes: {
      mainThreadFound: true,
      cpuSamples: 200,
      events: 900,
      eventsSkipped: 0,
      slicesDropped: 0,
    },
    ...over,
  };
}

function net(id: number, url: string, total: number): NetworkRecord {
  return {
    id,
    ts: 1,
    pageUrl: LOCAL,
    kind: 'network',
    requestId: `r${id}`,
    method: 'GET',
    url,
    resourceType: 'Script',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: 'h2',
    mimeType: null,
    requestHeaders: {},
    responseHeaders: {},
    initiator: null,
    timing: {
      queued: null,
      dns: null,
      connect: null,
      ssl: null,
      send: null,
      wait: null,
      receive: null,
      total,
    },
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: 2048,
    hasPostData: false,
    failure: null,
    redirects: [],
    documentUrl: LOCAL,
    target: { sessionId: null, type: 'page', url: '' },
  } as NetworkRecord;
}

function traceDone(
  file: string | null,
  over: Partial<Extract<DevtoolsPerfData, { op: 'trace'; state: 'done' }>> = {},
): DevtoolsPerfData {
  return {
    op: 'trace',
    state: 'done',
    mode: 'reload',
    url: LOCAL,
    recordedMs: 4200,
    tabId: 1,
    documents: ['http://localhost:5173'],
    provenanceComplete: true,
    summary: traceSummary(),
    dataLoss: false,
    requests: {
      slowest: [net(3, `${LOCAL}app.js`, 900), net(4, `${EVIL}x.js`, 800)],
      largest: [],
      total: 12,
    },
    file: file
      ? {
          path: file,
          bytes: fs.statSync(file).size,
          filename: path.basename(file),
          contentType: 'application/json',
        }
      : null,
    ...over,
  } as DevtoolsPerfData;
}

const heapSummary: HeapSummary = {
  totalBytes: 2196,
  nodes: 12,
  edges: 11,
  retained: 'exact',
  constructors: [{ name: '(array)', count: 1, selfBytes: 1000 }],
  constructorCount: 9,
  largest: [
    { name: 'Store', id: 9, selfBytes: 40, retainedBytes: 1440, path: 'Window.store → Store' },
  ],
  unreachable: 1,
  detached: {
    count: 3,
    byType: [
      { type: 'HTMLDivElement', count: 2 },
      { type: 'Text', count: 1 },
    ],
    samples: [{ type: 'HTMLDivElement', id: 11, path: 'Window.leaks → Array[0] → HTMLDivElement' }],
  },
};

/** A drive that lists one tab, then answers the op with `answer`. */
function drive(tab: DevtoolsTabInfo, answer: (a: DevtoolsAction) => DevtoolsResult) {
  return vi.fn(async (_s: string, a: { op: string }) => {
    if (a.op === 'tabs')
      return { ok: true, tab, data: { op: 'tabs', tabs: [tab] } } as DevtoolsResult;
    return answer(a as DevtoolsAction);
  }) as unknown as DevtoolsDriveFn & ReturnType<typeof vi.fn>;
}

const blockEvil = () => {
  const g = vi.fn(async () => ({
    proceed: true as const,
    host: null,
  })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
  g.blockedBy = (u: string) =>
    new URL(u).hostname === 'evil.example.com' ? 'evil.example.com' : null;
  return g;
};

describe('trace step', () => {
  it('leads with headline numbers, saves the trace as an artifact and withholds refused sites', async () => {
    const file = tempFile('{"traceEvents":[]}');
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => ({ ok: true, tab, data: traceDone(file) }));
    const upload = vi.fn(async () => ({ id: 'art-1' }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(0);
    const md = out.markdown;
    expect(md.split('\n')[0]).toBe('## Devtools: trace (tab 1 · http://localhost:5173/)');
    expect(md).toContain(
      'Headline: LCP 900 ms · FCP 300 ms · CLS 0.2 · TBT 20 ms (after FCP) · 2 long task(s)',
    );
    expect(md).toContain('Load: TTFB 40 ms · DOMContentLoaded 500 ms · load 1200 ms');
    expect(md).toContain('LCP element: image img#hero http://localhost:5173/hero.jpg');
    expect(md).toContain('div#banner (0,0 100x20 → 0,120 100x20)');
    expect(md).toContain('diff (http://localhost:5173/src/vdom.js:10:1) 80 ms self');
    expect(md).not.toContain('evil.example.com');
    expect(md).toContain(
      '2 item(s) from sites the policy does not let the agent read were withheld',
    );
    expect(md).toContain('#3 GET 200 Script 900 ms');
    expect(md).toContain("saved to the session's Artifacts panel as trace-x.json");
    expect(md).toContain('Dig further:');
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'trace-x.json', contentType: 'application/json' }),
    );
    expect(fs.existsSync(file)).toBe(false);
    expect(d).toHaveBeenLastCalledWith(
      's-1',
      { op: 'trace', mode: 'reload', tab: 1 },
      expect.objectContaining({
        timeoutMs: DEVTOOLS_PERF_TIMEOUT_MS.trace,
        expectOrigin: 'http://localhost:5173',
      }),
    );
  });

  it('refuses to load a blocked URL before anything runs', async () => {
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => {
      throw new Error('must not run');
    });
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace', url: `${EVIL}page` }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(d).toHaveBeenCalledTimes(1); // the tab listing only
  });

  it('discards a result whose recording showed a refused document, file included', async () => {
    const file = tempFile('{}');
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => ({
      ok: true,
      tab,
      data: traceDone(file, { documents: ['http://localhost:5173', 'https://evil.example.com'] }),
    }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace', mode: 'stop' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'blocked_domain' });
    expect(out.markdown).not.toContain('Headline');
    expect(upload).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a cloud session run here reads only localhost: a result that ends off it is refused', async () => {
    const tab = tabInfo(SHOP);
    const local = tabInfo(LOCAL);
    const d = drive(local, () => ({ ok: true, tab, data: traceDone(null) }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: hubDevtoolsSitePolicy('s-1', null),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'hub_policy_unavailable' });
  });

  it('starts and cancels without a summary; cancel needs no tab', async () => {
    const tab = tabInfo(LOCAL);
    const started = drive(tab, () => ({
      ok: true,
      tab,
      data: { op: 'trace', state: 'started', stopsInMs: 15000 },
    }));
    const a = await runDevtoolsReActStep('s-1', action({ op: 'trace', mode: 'start' }), {
      context: { drive: started },
      audit: vi.fn(),
    });
    expect(a.markdown).toContain('## Devtools: trace started');
    expect(a.markdown).toContain('"mode":"stop"');
    expect(a.markdown).toContain('stops by itself after 15 s');

    const cancel = vi.fn(async () => ({
      ok: true,
      tab: null,
      data: { op: 'trace', state: 'cancelled', stopped: false },
    })) as unknown as DevtoolsDriveFn & ReturnType<typeof vi.fn>;
    const b = await runDevtoolsReActStep('s-1', action({ op: 'trace', mode: 'cancel' }), {
      context: { drive: cancel },
      audit: vi.fn(),
    });
    expect(b.markdown).toContain('No trace was running.');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(
      's-1',
      { op: 'trace', mode: 'cancel' },
      { timeoutMs: 60_000 },
    );
  });

  it('passes a busy answer through', async () => {
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => ({
      ok: false,
      op: 'trace',
      code: 'busy',
      error: "Another session's trace is running in this app.",
      tab,
    }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'busy' });
    expect(out.markdown).toContain("Another session's trace");
  });
});

describe('heap step', () => {
  it('asks for approval on a non-local site and reads nothing when denied', async () => {
    const tab = tabInfo(SHOP);
    const d = drive(tab, () => {
      throw new Error('must not run');
    });
    const gate = vi.fn(async () => ({
      proceed: false as const,
      markdown: '## refused',
      hostDetail: 'approval_deny',
      summary: 'Denied',
      halt: 'denied',
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    gate.blockedBy = () => null;
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(gate),
      audit: vi.fn(),
    });
    expect(gate).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'devtools_heap',
        url: 'https://shop.example.com/',
        gated: true,
      }),
    );
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'approval_deny' });
    expect(d).toHaveBeenCalledTimes(1);
  });

  it('reports detached nodes, retained sizes and keeps an over-limit snapshot on disk', async () => {
    const file = tempFile('{}', 'heap-x.heapsnapshot');
    const tab = tabInfo(LOCAL);
    const data: DevtoolsPerfData = {
      op: 'heap',
      gc: true,
      summary: heapSummary,
      file: {
        path: file,
        bytes: 2,
        filename: 'heap-x.heapsnapshot',
        contentType: 'application/json',
      },
    };
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: d },
      uploadArtifact: null,
      audit: vi.fn(),
    });
    const md = out.markdown;
    expect(md).toContain(
      'Heap: 2.1 KB in 12 objects, after a garbage collection. Retained sizes: exact',
    );
    expect(md).toContain('Detached DOM nodes: 3 (HTMLDivElement 2, Text 1)');
    expect(md).toContain('HTMLDivElement @11 held by: Window.leaks → Array[0] → HTMLDivElement');
    expect(md).toContain('Store @9: retained 1.4 KB, self 40 B · Window.store → Store');
    expect(md).toContain(`It stays on this computer at ${file}`);
    expect(fs.existsSync(file)).toBe(true);
    expect(d).toHaveBeenLastCalledWith(
      's-1',
      expect.anything(),
      expect.objectContaining({ timeoutMs: DEVTOOLS_PERF_TIMEOUT_MS.heap }),
    );
  });
});

describe('coverage observation', () => {
  it('sorts by unused bytes, caps the list, maps local files and withholds refused ones', async () => {
    const files = Array.from({ length: 40 }, (_, i) => ({
      url: `${LOCAL}src/f${i}.js`,
      type: 'js' as const,
      parts: 1,
      totalBytes: 1000,
      unusedBytes: 1000 - i,
    }));
    files.unshift({
      url: `${EVIL}ads.js`,
      type: 'js',
      parts: 1,
      totalBytes: 9000,
      unusedBytes: 9000,
    });
    const tab = tabInfo(LOCAL);
    const data: DevtoolsPerfData = {
      op: 'coverage',
      state: 'done',
      mode: 'reload',
      url: LOCAL,
      recordedMs: 3000,
      tabId: 1,
      documents: ['http://localhost:5173'],
      provenanceComplete: true,
      summary: {
        js: { totalBytes: 49_000, unusedBytes: 48_000, files: 41 },
        css: { totalBytes: 2000, unusedBytes: 500, files: 1 },
        files,
        anonymousScripts: 2,
      },
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devtools-wt-'));
    tmp.push(root);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'f0.js'), '');
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'coverage' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      worktreeRoot: root,
      audit: vi.fn(),
    });
    const md = out.markdown;
    expect(md).toContain('Headline: 49.8 KB of JS and CSS, 47.4 KB (95%) unused.');
    expect(md).not.toContain('evil.example.com');
    expect(md).toContain(`Per file, most unused first (${COVERAGE_SHOWN_FILES} of 42):`);
    expect(md).toContain(`JS 1000 B unused of 1000 B (100%) ${LOCAL}src/f0.js → src/f0.js`);
    expect(md).not.toContain('src/f30.js');
    expect(md).toContain(
      '1 item(s) from sites the policy does not let the agent read were withheld',
    );
    expect(md).toContain('2 script(s) with no URL');
    expect(Buffer.byteLength(md)).toBeLessThan(DEVTOOLS_OBSERVATION_MAX_BYTES);
  });

  it('notes that a start-mode run does not count code that ran before it', () => {
    const lines = formatPerfData({
      op: 'coverage',
      state: 'done',
      mode: 'start',
      url: null,
      recordedMs: 8000,
      autoStopped: true,
      tabId: 1,
      documents: [],
      provenanceComplete: true,
      summary: {
        js: { totalBytes: 0, unusedBytes: 0, files: 0 },
        css: { totalBytes: 0, unusedBytes: 0, files: 0 },
        files: [],
        anonymousScripts: 0,
      },
    });
    expect(lines[0]).toMatch(
      /^Coverage of an action window, recorded 8\.0 s \(it stopped by itself at its duration\)\. /,
    );
    expect(lines).toContain('Code that ran before the start was not counted as used.');
  });
});

describe('capture files', () => {
  it('keeps a file over the artifact limit on disk and says where', async () => {
    const file = tempFile('x');
    const upload = vi.fn();
    const lines = await saveDevtoolsCapture(
      { path: file, bytes: 1, filename: 'trace-x.json', contentType: 'application/json' },
      'trace',
      upload,
      { ...fs.promises, stat: (async () => ({ size: DEVTOOLS_ARTIFACT_MAX_BYTES + 1 })) as never },
    );
    expect(upload).not.toHaveBeenCalled();
    expect(lines[0]).toContain('over the 100.0 MB session artifact limit');
    expect(lines[0]).toContain(file);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps the file when the upload fails', async () => {
    const file = tempFile('x');
    const lines = await saveDevtoolsCapture(
      { path: file, bytes: 1, filename: 'heap.heapsnapshot', contentType: 'application/json' },
      'heap',
      async () => {
        throw new Error('HTTP 500');
      },
    );
    expect(lines[0]).toContain('the upload failed (HTTP 500)');
    expect(lines[0]).toContain('Memory > Load profile');
    expect(fs.existsSync(file)).toBe(true);
  });

  it("uploads to a cloud session's Hub as the user", async () => {
    const fetchHub = vi.fn(async () => new Response(JSON.stringify({ id: 'a9' }), { status: 200 }));
    const up = hubArtifactUpload('https://hub.example.com', 's/1', 'agent-x', fetchHub as never);
    await expect(
      up({ filename: 'trace a.json', contentType: 'application/json', body: Buffer.from('{}') }),
    ).resolves.toEqual({ id: 'a9' });
    expect(fetchHub).toHaveBeenCalledWith(
      'https://hub.example.com',
      '/api/sessions/s%2F1/artifacts',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-filename': 'trace%20a.json',
          'x-agent-id': 'agent-x',
        },
      }),
    );
    const failing = hubArtifactUpload(
      'https://hub.example.com',
      's1',
      null,
      (async () => new Response('too big', { status: 413 })) as never,
    );
    await expect(
      failing({ filename: 'a', contentType: 'application/json', body: Buffer.from('{}') }),
    ).rejects.toThrow(/HTTP 413: too big/);
  });

  it('maps only loopback URLs to existing worktree files, inside the worktree', () => {
    const exists = (p: string) =>
      p.endsWith(`${path.sep}src${path.sep}App.tsx`) ||
      p.endsWith(`${path.sep}public${path.sep}logo.svg`);
    expect(worktreeFileForUrl('http://localhost:5173/src/App.tsx?t=1', '/wt', exists)).toBe(
      'src/App.tsx',
    );
    expect(worktreeFileForUrl('http://127.0.0.1:5173/logo.svg', '/wt', exists)).toBe(
      'public/logo.svg',
    );
    expect(worktreeFileForUrl('https://cdn.example.com/src/App.tsx', '/wt', exists)).toBeNull();
    expect(
      worktreeFileForUrl('http://localhost:5173/..%2F..%2Fetc/passwd', '/wt', () => true),
    ).toBeNull();
    expect(worktreeFileForUrl('http://localhost:5173/src/App.tsx', null, exists)).toBeNull();
  });
});

describe('turn end and prompt', () => {
  it('stops the session runs when its turn ends', async () => {
    const d = vi.fn(async () => ({ ok: true, tab: null, data: { op: 'tabs', tabs: [] } }));
    await endDevtoolsTurn('s-1', { drive: d as never });
    expect(d).toHaveBeenCalledWith('s-1', { op: 'end_turn' }, { timeoutMs: 60_000 });
    await expect(endDevtoolsTurn('s-1', null)).resolves.toBeUndefined();
    const throwing = vi.fn(async () => {
      throw new Error('gone');
    });
    await expect(endDevtoolsTurn('s-1', { drive: throwing as never })).resolves.toBeUndefined();
  });

  it('documents the measuring ops', () => {
    const full = devtoolsPromptSection(true);
    expect(full).toContain('{"op":"trace"}');
    expect(full).toContain('{"op":"heap"}');
    expect(full).toContain('{"op":"coverage"}');
    expect(devtoolsPromptSection(false)).toContain('`trace`, `heap`, `coverage`');
  });
});

describe('raw capture files under a policy', () => {
  it('does not publish a trace whose file names a refused site, even when the summary is clean', async () => {
    // An allowed page, but the browser-wide trace also recorded another tab on a blocked site.
    const events = [
      { name: 'navigationStart', ts: 1, args: { data: { documentLoaderURL: LOCAL } } },
      {
        name: 'ResourceSendRequest',
        ts: 2,
        args: { data: { url: 'https://evil.example.com/a.js' } },
      },
    ];
    const file = tempFile(JSON.stringify({ traceEvents: events }));
    const tab = tabInfo(LOCAL);
    const data = traceDone(file, { requests: { slowest: [], largest: [], total: 0 } });
    (data as any).summary.longTasks.top = [];
    (data as any).summary.lcp.url = null;
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('Headline:');
    expect(out.markdown).toContain('Trace file: not saved, because it names 1 site(s)');
    expect(upload).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('publishes a file that names only allowed sites', async () => {
    const file = tempFile(JSON.stringify({ traceEvents: [{ args: { url: `${LOCAL}x.js` } }] }));
    const tab = tabInfo(LOCAL);
    const data = traceDone(file, { requests: { slowest: [], largest: [], total: 0 } });
    (data as any).summary.longTasks.top = [];
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const upload = vi.fn(async () => ({ id: 'a1' }));
    await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('refuses a result whose provenance could not be tracked whole', async () => {
    const file = tempFile('{}');
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => ({
      ok: true,
      tab,
      data: traceDone(file, { provenanceComplete: false }),
    }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace', mode: 'stop' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'unknown_origin' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('finds origins split across read chunks and in escaped JSON', async () => {
    const text =
      'x'.repeat(10) + 'https://split.example.com/a ' + 'https:\\/\\/esc.example.org\\/b';
    async function* chunks() {
      for (let i = 0; i < text.length; i += 7) yield text.slice(i, i + 7);
    }
    const r = await captureFileOrigins('ignored', () => chunks());
    expect(r.complete).toBe(true);
    expect([...r.origins].sort()).toEqual(['https://esc.example.org', 'https://split.example.com']);
  });
});

describe('capture file origin scan', () => {
  const scanText = async (text: string, step = 5) => {
    async function* chunks() {
      for (let i = 0; i < text.length; i += step) yield text.slice(i, i + step);
    }
    return captureFileOrigins('ignored', () => chunks());
  };

  it('parses the whole authority: userinfo, escapes and quotes cannot hide a host', async () => {
    const r = await scanText(
      [
        '"https://localhost@evil.example.com/private"',
        '"https:\\/\\/localhost\\u0040evil2.example.com\\/x"',
        '"https://localhost\\"@evil3.example.com"',
        '"https://localhost @evil4.example.com/x"',
        '"see https://a.example.com and more"',
        '"https://"',
      ].join(','),
    );
    expect(r.complete).toBe(true);
    for (const o of [
      'https://evil.example.com',
      'https://evil2.example.com',
      'https://evil3.example.com',
      'https://evil4.example.com',
      'https://a.example.com',
    ]) {
      expect(r.origins).toContain(o);
    }
  });

  it('fails closed on an authority it cannot parse', async () => {
    const r = await scanText('"https://example.com:99999999/"');
    expect(r.complete).toBe(false);
  });

  it('a raw trace naming a userinfo-hidden blocked host is not published', async () => {
    const file = tempFile(
      JSON.stringify({ traceEvents: [{ args: { s: 'https://localhost@evil.example.com/p' } }] }),
    );
    const tab = tabInfo(LOCAL);
    const data = traceDone(file, { requests: { slowest: [], largest: [], total: 0 } });
    (data as any).summary.longTasks.top = [];
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out.markdown).toContain('Trace file: not saved');
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('every printed summary string is judged', () => {
  it('withholds element labels, shifted nodes and heap paths that name a refused site', async () => {
    const file = null;
    const tab = tabInfo(LOCAL);
    const data = traceDone(file, { requests: { slowest: [], largest: [], total: 0 } });
    const summary = (data as any).summary;
    summary.lcp.url = `${LOCAL}ok.jpg`;
    summary.lcp.element = 'img#hero src=https://evil.example.com/hero.jpg';
    summary.cls.largest[0].nodes[0].element = 'img src=//evil.example.com/b.png';
    summary.longTasks.top = [];
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      audit: vi.fn(),
    });
    expect(out.markdown).not.toContain('evil.example.com');
    expect(out.markdown).toContain('(withheld: a site the policy does not let the agent read)');
    expect(out.markdown).toContain(
      '2 item(s) from sites the policy does not let the agent read were withheld',
    );

    const heap: DevtoolsPerfData = {
      op: 'heap',
      gc: true,
      file: null,
      summary: {
        ...heapSummary,
        constructors: [{ name: 'https://localhost@evil.example.com/k', count: 1, selfBytes: 9 }],
        largest: [
          {
            name: 'Map',
            id: 3,
            selfBytes: 1,
            retainedBytes: 2,
            path: 'Window.cache["https://evil.example.com/x"] → Map',
          },
        ],
      },
    };
    const h = drive(tab, () => ({ ok: true, tab, data: heap }));
    const hout = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: h },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      audit: vi.fn(),
    });
    expect(hout.markdown).not.toContain('evil.example.com');
    expect(hout.markdown).toContain('Detached DOM nodes: 3');
  });

  it('withholdRefusedText leaves allowed strings and numbers alone', () => {
    const snap = { applies: true, blockedBy: (u: string) => (u.includes('evil') ? 'evil' : null) };
    const r = withholdRefusedText(
      {
        a: 'see http://localhost:3000/x',
        b: 7,
        c: ['https://evil.example.com/'],
        d: { e: 'plain' },
      },
      snap,
    );
    expect(r.count).toBe(1);
    expect(r.value).toEqual({
      a: 'see http://localhost:3000/x',
      b: 7,
      c: ['(withheld: a site the policy does not let the agent read)'],
      d: { e: 'plain' },
    });
  });
});

describe('heap approval covers every document', () => {
  const askAll = () => {
    const g = vi.fn(async () => ({
      proceed: true as const,
      host: null,
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    g.blockedBy = () => null;
    return g;
  };
  const heapData = (file: string | null): DevtoolsPerfData => ({
    op: 'heap',
    gc: true,
    summary: heapSummary,
    file: file
      ? { path: file, bytes: 2, filename: 'h.heapsnapshot', contentType: 'application/json' }
      : null,
  });

  it('asks for the main page and each frame site before the snapshot', async () => {
    const tab = tabInfo('https://app.example.com/', {
      frameOrigins: ['https://widgets.example.com', 'http://localhost:5173'],
    });
    const gate = askAll();
    const d = drive(tab, () => ({ ok: true, tab, data: heapData(null) }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(gate),
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(0);
    const asked = gate.mock.calls.map((c: any[]) => c[0].url).sort();
    expect(asked).toEqual(['https://app.example.com/', 'https://widgets.example.com/']);
  });

  it('refuses when a frame site is denied, before anything is taken', async () => {
    const tab = tabInfo(LOCAL, { frameOrigins: ['https://widgets.example.com'] });
    const gate = vi.fn(async () => ({
      proceed: false as const,
      markdown: '## refused',
      hostDetail: 'approval_deny',
      summary: 'Denied',
      halt: 'denied',
    })) as unknown as BrowserDomainGate & ReturnType<typeof vi.fn>;
    gate.blockedBy = () => null;
    const d = drive(tab, () => {
      throw new Error('must not run');
    });
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(gate),
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'approval_deny' });
  });

  it('discards a snapshot when a document it was not approved for appeared meanwhile', async () => {
    const file = tempFile('{}', 'heap-y.heapsnapshot');
    const before = tabInfo(LOCAL, { frameOrigins: [] });
    const afterTab = tabInfo(LOCAL, { frameOrigins: ['https://late.example.net'] });
    const d = drive(before, () => ({ ok: true, tab: afterTab, data: heapData(file) }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(askAll()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'unknown_origin' });
    expect(out.markdown).not.toContain('Detached DOM nodes');
    expect(upload).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('opaque documents in a recording', () => {
  it('under a policy, a result whose tab passed through a data: page is discarded with its file', async () => {
    const file = tempFile('{"traceEvents":[]}');
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => ({
      ok: true,
      tab,
      data: traceDone(file, { documents: ['http://localhost:5173', 'opaque:data'] }),
    }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace', mode: 'stop' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out).toMatchObject({ hostExit: 1, hostDetail: 'unknown_origin' });
    expect(out.markdown).not.toContain('Headline');
    expect(upload).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('with no site policy (local dev only), the same result is kept', async () => {
    const tab = tabInfo(LOCAL);
    const d = drive(tab, () => ({
      ok: true,
      tab,
      data: traceDone(null, { documents: ['http://localhost:5173', 'opaque:data'] }),
    }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace', mode: 'stop' }), {
      context: { drive: d },
      audit: vi.fn(),
    });
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('Headline');
  });
});

describe('protocol-relative URLs in raw captures', () => {
  it('finds //host in a raw snapshot, and reads the same forms as the summary filter', async () => {
    const r = await captureFileOrigins('x', async function* () {
      yield '{"strings":["//evil.example.com/private","a // comment","img src=//b.example.org/x","\\/\\/esc.example.net"]}';
    });
    expect(r.complete).toBe(true);
    expect([...r.origins].sort()).toEqual([
      'https://b.example.org',
      'https://esc.example.net',
      'https://evil.example.com',
    ]);
  });

  it('a heap snapshot holding a protocol-relative blocked URL is discarded, not uploaded', async () => {
    const file = tempFile(
      '{"snapshot":{},"strings":["//evil.example.com/private"]}',
      'heap-z.heapsnapshot',
    );
    const tab = tabInfo(LOCAL);
    const data: DevtoolsPerfData = {
      op: 'heap',
      gc: true,
      summary: heapSummary,
      file: {
        path: file,
        bytes: 10,
        filename: 'heap-z.heapsnapshot',
        contentType: 'application/json',
      },
    };
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out.markdown).toContain('Heap snapshot file: not saved');
    expect(upload).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('action window wording', () => {
  it('says which times count from where when the window held a navigation', () => {
    const data = traceDone(null, { mode: 'start', url: null });
    (data as any).summary.origin = 'recording';
    const lines = formatPerfData(data);
    expect(lines[0]).toContain(
      'Event times are ms from the start of the recording; load timings are ms from the navigation start',
    );
    expect(lines.some((l) => l.startsWith('Load: TTFB'))).toBe(true);
  });
});

describe('URL punctuation in code and prose', () => {
  const blocked = {
    applies: true,
    blockedBy: (u: string) =>
      new URL(u).hostname === 'evil.example.com' ? 'evil.example.com' : null,
  };

  it('the raw scan finds hosts ended by quotes and parentheses, keeping the userinfo reading', () => {
    for (const text of [
      `"fetch('https://evil.example.com')"`,
      '"(https://evil.example.com)"',
      '"see <https://evil.example.com>; then"',
      "\"x='https://localhost'@evil.example.com'\"",
    ]) {
      const r = originsInText(text);
      expect(r.complete).toBe(true);
      expect(r.origins).toContain('https://evil.example.com');
    }
  });

  it('a raw trace naming a blocked site inside code is not published', async () => {
    const file = tempFile(
      JSON.stringify({ traceEvents: [{ args: { src: "fetch('https://evil.example.com')" } }] }),
    );
    const tab = tabInfo(LOCAL);
    const data = traceDone(file, { requests: { slowest: [], largest: [], total: 0 } });
    (data as any).summary.longTasks.top = [];
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const upload = vi.fn();
    const out = await runDevtoolsReActStep('s-1', action({ op: 'trace' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      uploadArtifact: upload,
      audit: vi.fn(),
    });
    expect(out.markdown).toContain('Trace file: not saved');
    expect(upload).not.toHaveBeenCalled();
  });

  it('the summary filter withholds the same strings', () => {
    const r = withholdRefusedText(
      {
        a: "fetch('https://evil.example.com')",
        b: '(https://evil.example.com)',
        c: 'fine (http://localhost:3000)',
      },
      blocked,
    );
    expect(r.count).toBe(2);
    expect(r.value.c).toBe('fine (http://localhost:3000)');
  });
});

describe('throttling and emulation set by the control ops', () => {
  it('names what was active, says when nothing was, and says when it is unknown', () => {
    expect(
      conditionsText({
        throttle: {
          network: {
            preset: 'slow3g',
            offline: false,
            latency: 2000,
            downloadThroughput: 50_000,
            uploadThroughput: 50_000,
          },
          cpuRate: 4,
        },
        emulation: { device: 'iphone-15', locale: 'fr-FR' },
        interceptRules: 2,
      }),
    ).toMatch(
      /^Active on the tab when recording stopped .*throttling network .*CPU 4x; emulation device .*locale fr-FR; 2 interception rule\(s\)/,
    );
    expect(conditionsText({ throttle: {}, emulation: {}, interceptRules: 0 })).toBe(
      'No throttling, emulation or interception was set on the tab.',
    );
    expect(conditionsText(undefined)).toMatch(/not known/);
  });

  it('a trace observation carries them in its first line', () => {
    const data = traceDone(null, {
      conditions: { throttle: { cpuRate: 6 }, emulation: {}, interceptRules: 0 },
    });
    expect(formatPerfData(data)[0]).toContain('throttling CPU 6x');
  });
});

describe('heap comparison observation', () => {
  const comparison = (over: Partial<HeapComparison> = {}): HeapComparison => ({
    mode: 'objects',
    before: { totalBytes: 1_000_000, nodes: 9_000, detached: 1 },
    after: { totalBytes: 1_250_000, nodes: 9_600, detached: 41 },
    totals: {
      added: 900,
      addedBytes: 300_000,
      freed: 300,
      freedBytes: 50_000,
      netObjects: 600,
      netBytes: 250_000,
    },
    growers: Array.from({ length: 15 }, (_, i) => ({
      name: i === 0 ? 'LeakyItem' : `C${i}`,
      added: 100 - i,
      freed: 1,
      addedBytes: 200_000 - i * 1000,
      freedBytes: 100,
      netObjects: 99 - i,
      netBytes: 199_900 - i * 1000,
    })),
    growerCount: 15,
    shrinkerCount: 4,
    newDetached: { count: 40, byType: [{ type: 'HTMLDivElement', count: 40 }] },
    ...over,
  });
  const heapData = (
    compare: Extract<DevtoolsPerfData, { op: 'heap' }>['compare'],
  ): DevtoolsPerfData => ({
    op: 'heap',
    gc: true,
    file: null,
    summary: heapSummary,
    snapshot: { index: 3, kept: true },
    compare,
  });

  it('leads with the top growers and says how far apart the snapshots are', () => {
    const lines = formatPerfData(
      heapData({ state: 'done', previousIndex: 2, elapsedMs: 42_000, comparison: comparison() }),
    );
    expect(lines[0]).toMatch(
      /^Comparison: snapshot #3 against #2 \(1 snapshot apart, 42 s between them\), objects matched by id\. Garbage was collected/,
    );
    expect(lines[1]).toContain(
      '(+244.1 KB, +600 objects); 900 objects (293.0 KB) allocated, 300 (48.8 KB) freed.',
    );
    expect(lines[2]).toMatch(/^Top growers \(12 of 15 that grew, most net bytes first; 4 shrank\)/);
    expect(lines[3]).toBe(
      '  LeakyItem: +99 objects, +195.2 KB (+100 new 195.3 KB, -1 freed 100 B)',
    );
    const text = lines.join('\n');
    expect(text).not.toContain('C12');
    expect(text).toContain('New detached DOM nodes: 40 (HTMLDivElement 40); 41 detached in all.');
    expect(text).toMatch(/Next: repeat the same action/);
    // The snapshot's own summary follows.
    expect(text.indexOf('This snapshot:')).toBeGreaterThan(text.indexOf('Top growers'));
    expect(text).toContain('Detached DOM nodes: 3');
  });

  it('says when it compares totals only, and why', () => {
    const c = comparison({
      mode: 'aggregate',
      modeNote: 'the page reloaded between the two snapshots',
      totals: {
        ...comparison().totals,
        added: null,
        addedBytes: null,
        freed: null,
        freedBytes: null,
      },
      growers: [
        {
          name: 'Item',
          added: null,
          freed: null,
          addedBytes: null,
          freedBytes: null,
          netObjects: 3,
          netBytes: 120,
        },
      ],
      growerCount: 1,
      newDetached: null,
    });
    const text = formatPerfData(
      heapData({ state: 'done', previousIndex: 2, elapsedMs: 90_500, comparison: c }),
    ).join('\n');
    expect(text).toContain(
      '1 min 31 s between them), constructor totals only (net change, not allocated and freed) because the page reloaded between the two snapshots.',
    );
    expect(text).toContain('  Item: +3 objects, +120 B\n');
    expect(text).toContain('Detached DOM nodes: 1 → 41 (+40).');
  });

  it('with nothing to compare, says the snapshot is kept for the next call', () => {
    const text = formatPerfData(
      heapData({ state: 'none', reason: 'no earlier snapshot of this tab was taken this turn' }),
    ).join('\n');
    expect(text).toMatch(
      /^Comparison: none yet, because no earlier snapshot of this tab was taken this turn\. This snapshot \(#3\) is kept/,
    );
    expect(text).toContain('{"tool":"devtools","op":"heap","compare":"previous"}');
  });

  it('does not promise a baseline when this snapshot was not kept', () => {
    const turnEnded = {
      op: 'heap',
      gc: true,
      file: null,
      summary: heapSummary,
      compare: {
        state: 'none',
        reason: 'the turn ended or the tab stopped recording while the snapshot was taken',
      },
    } as DevtoolsPerfData;
    const a = formatPerfData(turnEnded).join('\n');
    expect(a).not.toContain('is kept');
    expect(a).toContain(
      'This snapshot was not kept as a baseline either, so the next comparison has nothing to compare with.',
    );
    expect(perfDigFurther(turnEnded)).not.toContain('compare');

    const tooBig = heapData({
      state: 'none',
      reason: 'no earlier snapshot of this tab was taken this turn',
    });
    if (tooBig.op !== 'heap') throw new Error('shape');
    tooBig.snapshot = {
      index: 1,
      kept: false,
      keptNote:
        'it was not kept for a comparison: its constructor list alone is larger than the 160 MB kept for comparisons',
    };
    const b = formatPerfData(tooBig).join('\n');
    expect(b).not.toContain('is kept');
    expect(b).toContain('not kept as a baseline either: it was not kept for a comparison');
    // Said once, not repeated as a note.
    expect(b.match(/constructor list alone/g)).toHaveLength(1);

    const compared = heapData({
      state: 'done',
      previousIndex: 1,
      elapsedMs: 1000,
      comparison: comparison(),
    });
    if (compared.op !== 'heap') throw new Error('shape');
    compared.snapshot = {
      index: 2,
      kept: false,
      keptNote: 'it was not kept for a comparison: too big',
    };
    const c = formatPerfData(compared).join('\n');
    expect(c).not.toContain('Next: repeat the same action');
    expect(c).toContain('take a new snapshot with {"tool":"devtools","op":"heap"}');
  });

  it('withholds grower names that name a refused site, and stays under the size cap', async () => {
    const tab = tabInfo(LOCAL);
    const c = comparison();
    c.growers[0] = { ...c.growers[0], name: 'https://evil.example.com/Leak' };
    c.growers[1] = { ...c.growers[1], name: 'x'.repeat(50_000) };
    const data = heapData({ state: 'done', previousIndex: 2, elapsedMs: 1000, comparison: c });
    const d = drive(tab, () => ({ ok: true, tab, data }));
    const out = await runDevtoolsReActStep('s-1', action({ op: 'heap', compare: 'previous' }), {
      context: { drive: d },
      sitePolicy: localDevtoolsSitePolicy(blockEvil()),
      audit: vi.fn(),
    });
    expect(out.markdown).not.toContain('evil.example.com');
    expect(out.markdown).toContain('Top growers');
    expect(Buffer.byteLength(out.markdown, 'utf8')).toBeLessThanOrEqual(
      DEVTOOLS_OBSERVATION_MAX_BYTES + 200,
    );
  });
});
