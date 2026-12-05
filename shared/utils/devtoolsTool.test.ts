import { describe, expect, it } from 'vitest';
import {
  DEVTOOLS_READ_OPS,
  isDevtoolsPerfOp,
  isSecretStorageEntry,
  isSensitiveDevtoolsRead,
  parseDevtoolsAction,
  parseDevtoolsSince,
  renderAxTree,
  selectDevtoolsRecords,
  storageItemForAgent,
  tabSiteOrigin,
  webOriginOf,
  type AxNodeLike,
  type DevtoolsAction,
} from './devtoolsTool.js';
import type { CaptureRecord, ConsoleRecord, NetworkRecord } from './devtoolsCapture.js';

const NOW = Date.parse('2026-12-05T10:00:00Z');
const parse = (raw: Record<string, unknown>) => parseDevtoolsAction(raw, NOW);
const ok = (raw: Record<string, unknown>): DevtoolsAction => {
  const r = parse(raw);
  if (!r.ok) throw new Error(r.detail);
  return r.action;
};

describe('parseDevtoolsAction', () => {
  it('accepts every read op with its defaults', () => {
    const minimal: Record<string, Record<string, unknown>> = {
      network_detail: { id: 3 },
      dom: { selector: '#app' },
    };
    for (const op of DEVTOOLS_READ_OPS) {
      expect(parse({ op, ...(minimal[op] ?? {}) }).ok).toBe(true);
    }
    expect(ok({ op: 'console' })).toEqual({ op: 'console', limit: 50 });
    expect(ok({ op: 'storage' })).toEqual({
      op: 'storage',
      kinds: ['cookies', 'local', 'session', 'indexeddb'],
    });
    expect(ok({ op: 'screenshot' })).toEqual({ op: 'screenshot', mode: 'viewport' });
    expect(ok({ op: 'network_detail', id: '7' })).toEqual({
      op: 'network_detail',
      id: 7,
      body: 'response',
    });
  });

  it('rejects unknown ops and missing operands with a message the model can act on', () => {
    expect(parse({ op: 'evaluate' })).toMatchObject({ ok: false });
    expect(parse({})).toMatchObject({ ok: false, detail: expect.stringContaining('tabs') });
    expect(parse({ op: 'dom' })).toMatchObject({
      ok: false,
      detail: expect.stringContaining('selector'),
    });
    expect(parse({ op: 'network_detail' })).toMatchObject({ ok: false });
    expect(parse({ op: 'screenshot', mode: 'element' })).toMatchObject({ ok: false });
    expect(parse({ op: 'console', level: 'loud' })).toMatchObject({ ok: false });
    expect(parse({ op: 'network', status: 'teapot' })).toMatchObject({ ok: false });
    expect(parse({ op: 'storage', kind: 'disk' })).toMatchObject({ ok: false });
    expect(parse({ op: 'console', tab: 0 })).toMatchObject({ ok: false });
    expect(parse({ op: 'console', since: 'yesterday-ish' })).toMatchObject({ ok: false });
  });

  it('normalises filters', () => {
    expect(
      ok({ op: 'console', level: ['warn', 'error'], text: ' boom ', limit: 999, tab: 2 }),
    ).toEqual({
      op: 'console',
      tab: 2,
      level: ['warning', 'error'],
      text: 'boom',
      limit: 200,
    });
    expect(
      ok({
        op: 'network',
        status: ['404', '5xx', 'failed'],
        type: 'Fetch',
        method: 'post',
        failed: true,
      }),
    ).toEqual({
      op: 'network',
      status: [404, 5, 'failed'],
      type: ['Fetch'],
      method: 'POST',
      failed: true,
      limit: 50,
    });
    expect(ok({ op: 'network', status: 'error' })).toMatchObject({ status: [4, 5, 'failed'] });
    expect(ok({ op: 'dom', selector: 'p', styles: 'all', rules: true, box: false })).toMatchObject({
      styles: 'all',
      rules: true,
      box: false,
    });
    expect(ok({ op: 'screenshot', selector: '.card' })).toEqual({
      op: 'screenshot',
      mode: 'element',
      selector: '.card',
    });
    expect(ok({ op: 'screenshot', fullPage: true })).toMatchObject({ mode: 'full' });
    expect(ok({ op: 'network_detail', id: 'req-1', body: false })).toMatchObject({
      id: 'req-1',
      body: 'none',
    });
  });

  it('parses its own output again (Electron re-validates what the server sends)', () => {
    for (const a of [
      ok({ op: 'console', since: '5m', level: 'error' }),
      ok({ op: 'network', status: ['4xx', 500], since: 12 }),
      ok({ op: 'storage', kind: ['cookies'] }),
    ]) {
      expect(ok(a as unknown as Record<string, unknown>)).toEqual(a);
    }
  });
});

describe('parseDevtoolsSince', () => {
  it('takes ids, relative times and ISO times', () => {
    expect(parseDevtoolsSince(41, NOW)).toEqual({ id: 41 });
    expect(parseDevtoolsSince('41', NOW)).toEqual({ id: 41 });
    expect(parseDevtoolsSince('5m', NOW)).toEqual({ ts: NOW - 300_000 });
    expect(parseDevtoolsSince('2026-12-05T09:00:00Z', NOW)).toEqual({
      ts: Date.parse('2026-12-05T09:00:00Z'),
    });
    expect(parseDevtoolsSince('soon', NOW)).toBeNull();
  });
});

function consoleRec(id: number, level: ConsoleRecord['level'], text: string): ConsoleRecord {
  return {
    id,
    ts: NOW + id,
    pageUrl: 'http://localhost:3000/',
    kind: 'console',
    level,
    type: 'log',
    source: 'console',
    text,
    args: [text],
    truncated: false,
    stack: null,
    url: null,
    contextOrigin: 'http://localhost:3000',
    target: { sessionId: null, type: 'page', url: '' },
  };
}

function netRec(id: number, over: Partial<NetworkRecord>): NetworkRecord {
  return {
    id,
    ts: NOW + id,
    pageUrl: 'http://localhost:3000/',
    kind: 'network',
    requestId: `r${id}`,
    method: 'GET',
    url: `http://localhost:3000/api/${id}`,
    resourceType: 'Fetch',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: 'http/1.1',
    mimeType: 'application/json',
    requestHeaders: {},
    responseHeaders: {},
    initiator: null,
    timing: null,
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: 10,
    hasPostData: false,
    failure: null,
    redirects: [],
    documentUrl: 'http://localhost:3000/',
    target: { sessionId: null, type: 'page', url: '' },
    ...over,
  };
}

const nav = (id: number): CaptureRecord => ({
  id,
  ts: NOW + id,
  pageUrl: '',
  kind: 'marker',
  marker: 'navigation',
  reason: null,
  url: 'http://localhost:3000/',
});

describe('selectDevtoolsRecords', () => {
  it('keeps the newest matches up to the limit, with markers in range', () => {
    const recs: CaptureRecord[] = [
      consoleRec(1, 'log', 'a'),
      nav(2),
      consoleRec(3, 'error', 'boom one'),
      consoleRec(4, 'log', 'b'),
      consoleRec(5, 'error', 'boom two'),
      consoleRec(6, 'error', 'boom three'),
    ];
    const all = selectDevtoolsRecords(recs, { op: 'console', level: ['error'], limit: 50 });
    expect(all.total).toBe(3);
    expect(all.records.map((r) => r.id)).toEqual([2, 3, 5, 6]);
    const cut = selectDevtoolsRecords(recs, { op: 'console', level: ['error'], limit: 2 });
    expect(cut).toMatchObject({ total: 3 });
    expect(cut.records.map((r) => r.id)).toEqual([5, 6]);
    const since = selectDevtoolsRecords(recs, { op: 'console', since: { id: 4 }, limit: 50 });
    expect(since.records.map((r) => r.id)).toEqual([5, 6]);
    const text = selectDevtoolsRecords(recs, { op: 'console', text: 'TWO', limit: 50 });
    expect(text.records.map((r) => r.id)).toEqual([2, 5]);
  });

  it('filters network by status, class, failure, type, method and URL glob', () => {
    const recs: CaptureRecord[] = [
      netRec(1, { status: 404 }),
      netRec(2, { status: 500, resourceType: 'XHR' }),
      netRec(3, {
        state: 'failed',
        status: null,
        url: 'http://localhost:3000/img.png',
        resourceType: 'Image',
      }),
      netRec(4, { method: 'POST', url: 'http://localhost:3000/api/save' }),
      netRec(5, {}),
    ];
    const ids = (a: Record<string, unknown>) =>
      selectDevtoolsRecords(recs, ok({ op: 'network', ...a }) as never).records.map((r) => r.id);
    expect(ids({ status: 404 })).toEqual([1]);
    expect(ids({ status: 'error' })).toEqual([1, 2, 3]);
    expect(ids({ failed: true })).toEqual([3]);
    expect(ids({ type: 'api' })).toEqual([1, 2, 4, 5]);
    expect(ids({ method: 'post' })).toEqual([4]);
    expect(ids({ url: '/api/*' })).toEqual([1, 2, 4, 5]);
    expect(ids({ url: 'IMG' })).toEqual([3]);
  });
});

describe('storage masking', () => {
  it('masks secret-looking keys and JWT values, caps the rest', () => {
    expect(isSecretStorageEntry('authToken', 'x')).toBe(true);
    expect(isSecretStorageEntry('theme', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig')).toBe(true);
    expect(isSecretStorageEntry('theme', 'dark')).toBe(false);
    expect(storageItemForAgent('access_token', 'abc', true)).toEqual({
      key: 'access_token',
      value: '[masked]',
      chars: 3,
    });
    expect(storageItemForAgent('access_token', 'abc', false).value).toBe('abc');
    const long = storageItemForAgent('notes', 'x'.repeat(500), true);
    expect(long.value.length).toBe(201);
    expect(long.chars).toBe(500);
  });

  it('marks storage and body reads as sensitive', () => {
    expect(isSensitiveDevtoolsRead(ok({ op: 'storage' }))).toBe(true);
    expect(isSensitiveDevtoolsRead(ok({ op: 'network_detail', id: 1 }))).toBe(true);
    expect(isSensitiveDevtoolsRead(ok({ op: 'network_detail', id: 1, body: 'none' }))).toBe(false);
    expect(isSensitiveDevtoolsRead(ok({ op: 'console' }))).toBe(false);
  });
});

describe('renderAxTree', () => {
  const n = (
    nodeId: string,
    role: string,
    name: string,
    childIds: string[] = [],
    extra: Partial<AxNodeLike> = {},
  ): AxNodeLike => ({
    nodeId,
    role: { value: role },
    name: { value: name },
    childIds,
    ...extra,
  });
  const nodes: AxNodeLike[] = [
    n('1', 'RootWebArea', 'Shop', ['2']),
    n('2', 'generic', '', ['3', '6'], { parentId: '1' }),
    n('3', 'button', 'Save', ['4'], {
      parentId: '2',
      backendDOMNodeId: 30,
      properties: [{ name: 'disabled', value: { value: true } }],
    }),
    n('4', 'StaticText', 'Save', ['5'], { parentId: '3' }),
    n('5', 'InlineTextBox', 'Save', [], { parentId: '4' }),
    n('6', 'textbox', 'Email', [], { parentId: '2', ignored: false, value: { value: 'a@b.c' } }),
  ];

  it('prunes containers, text boxes and repeated text', () => {
    const tree = renderAxTree(nodes);
    expect(tree.text).toBe(
      ['RootWebArea "Shop"', '  button "Save" [disabled]', '  textbox "Email" value="a@b.c"'].join(
        '\n',
      ),
    );
    expect(tree).toMatchObject({ nodes: 3, shown: 3, found: true });
  });

  it('renders a subtree and caps the node count', () => {
    expect(renderAxTree(nodes, { rootBackendNodeId: 30 }).text).toBe('button "Save" [disabled]');
    expect(renderAxTree(nodes, { rootBackendNodeId: 99 }).found).toBe(false);
    expect(renderAxTree(nodes, { maxNodes: 1 })).toMatchObject({ nodes: 3, shown: 1 });
  });
});

describe('webOriginOf and tabSiteOrigin', () => {
  it('names web origins only', () => {
    expect(webOriginOf('https://a.example.com/x?y')).toBe('https://a.example.com');
    expect(webOriginOf('wss://a.example.com/s')).toBe('wss://a.example.com');
    expect(webOriginOf('blob:https://a.example.com/uuid')).toBe('https://a.example.com');
    for (const v of ['about:blank', 'data:text/html,x', 'null', '', null, 'not a url']) {
      expect(webOriginOf(v)).toBeNull();
    }
  });

  it("prefers the document's own origin over the URL", () => {
    expect(tabSiteOrigin({ url: 'about:blank', documentOrigin: 'https://evil.example.com' })).toBe(
      'https://evil.example.com',
    );
    expect(tabSiteOrigin({ url: 'about:blank', documentOrigin: 'null' })).toBeNull();
    expect(tabSiteOrigin({ url: 'http://localhost:3000/a', documentOrigin: null })).toBe(
      'http://localhost:3000',
    );
  });
});

describe('performance ops', () => {
  it('parses trace and coverage framing, defaulting to a reload', () => {
    expect(parseDevtoolsAction({ op: 'trace' })).toEqual({
      ok: true,
      action: { op: 'trace', mode: 'reload' },
    });
    expect(
      parseDevtoolsAction({ op: 'trace', url: 'http://localhost:3000/x', settleMs: 99999 }),
    ).toEqual({
      ok: true,
      action: { op: 'trace', mode: 'navigate', url: 'http://localhost:3000/x', settleMs: 10_000 },
    });
    expect(parseDevtoolsAction({ op: 'coverage', mode: 'start', durationMs: 5 })).toEqual({
      ok: true,
      action: { op: 'coverage', mode: 'start', durationMs: 1000 },
    });
    expect(parseDevtoolsAction({ op: 'trace', mode: 'start', durationMs: 600_000 })).toMatchObject({
      action: { durationMs: 60_000 },
    });
    expect(parseDevtoolsAction({ op: 'trace', mode: 'stop', tab: 2 })).toEqual({
      ok: true,
      action: { op: 'trace', mode: 'stop', tab: 2 },
    });
  });

  it('rejects a navigate without an http(s) URL and unknown modes', () => {
    expect(parseDevtoolsAction({ op: 'trace', mode: 'navigate' })).toMatchObject({ ok: false });
    expect(parseDevtoolsAction({ op: 'trace', url: 'file:///etc/passwd' })).toMatchObject({
      ok: false,
    });
    expect(parseDevtoolsAction({ op: 'coverage', mode: 'forever' })).toMatchObject({ ok: false });
  });

  it('heap collects garbage unless told not to, and is a sensitive read', () => {
    const on = parseDevtoolsAction({ op: 'heap' });
    expect(on).toEqual({ ok: true, action: { op: 'heap', gc: true } });
    expect(parseDevtoolsAction({ op: 'heap', compare: 'previous' })).toEqual({
      ok: true,
      action: { op: 'heap', gc: true, compare: 'previous' },
    });
    expect(parseDevtoolsAction({ op: 'heap', compare: 'first' })).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/compare must be "previous"/),
    });
    expect(parseDevtoolsAction({ op: 'heap', gc: false })).toEqual({
      ok: true,
      action: { op: 'heap', gc: false },
    });
    expect(on.ok && isSensitiveDevtoolsRead(on.action)).toBe(true);
    const trace = parseDevtoolsAction({ op: 'trace' });
    expect(trace.ok && isSensitiveDevtoolsRead(trace.action)).toBe(false);
    expect(isDevtoolsPerfOp('coverage')).toBe(true);
    expect(isDevtoolsPerfOp('dom')).toBe(false);
  });
});
