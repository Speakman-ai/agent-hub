import { SessionTabs, groupTitle } from '../src/session-tabs.js';
import { createExtensionHost, NO_SESSION_TABS_ERROR } from '../src/extension-host.js';
import type { ChromeExtensionToHubFrame } from '../../shared/utils/chromeExtensionProtocol.js';
import { fakeDebugger, fakeTabs, type FakePageStorage } from './fakes.js';

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(storage = new Map<number, FakePageStorage>()) {
  const urls = new Map<number, string>([
    [1, 'https://mail.test/inbox'],
    [2, 'https://bank.test/'],
    [3, 'https://news.test/'],
  ]);
  const dbg = fakeDebugger(urls, storage);
  const t = fakeTabs({
    1: { url: urls.get(1), title: 'Inbox' },
    2: { url: urls.get(2), title: 'Bank' },
    3: { url: urls.get(3), title: 'News' },
  });
  const saved: unknown[] = [];
  const tabs = new SessionTabs({
    tabs: t.api,
    tabGroups: t.groups,
    debuggerApi: dbg.api,
    save: (s) => saved.push(s),
  });
  const sent: ChromeExtensionToHubFrame[] = [];
  const host = createExtensionHost({ tabs, send: (f) => (sent.push(f), true) });
  return { dbg, t, tabs, host, sent, saved };
}

async function op(h: ReturnType<typeof setup>, sessionId: string, action: object, id = 'op-1') {
  h.host.onFrame({ type: 'op', id, request: { sessionId, action: action as never } });
  await vi.waitFor(() =>
    expect(h.sent.find((f) => f.type === 'op-result' && f.id === id)).toBeTruthy(),
  );
  const f = h.sent.find((x) => x.type === 'op-result' && x.id === id)!;
  return (f as Extract<ChromeExtensionToHubFrame, { type: 'op-result' }>).result;
}

describe('session tab groups', () => {
  it('puts an attached tab in a titled group for its session and starts debugging it', async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'Fix login' });
    expect(h.t.api.group).toHaveBeenCalledWith({ tabIds: [1] });
    expect(h.t.groups.update).toHaveBeenCalledWith(100, {
      title: 'Agent Hub: Fix login',
      color: 'purple',
    });
    await flush();
    expect(h.dbg.attached.has(1)).toBe(true);
    // A second tab joins the same group.
    await h.tabs.attachTab('s1', 2, { label: 'Fix login' });
    expect(h.t.api.group).toHaveBeenLastCalledWith({ tabIds: [2], groupId: 100 });
    expect(h.tabs.sessionOfTab(2)).toBe('s1');
    expect(groupTitle('x'.repeat(60))).toHaveLength('Agent Hub: '.length + 40);
  });

  it("lets an op read only its own session's tabs", async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'One' });
    await h.tabs.attachTab('s2', 2, { label: 'Two' });
    const r = await op(h, 's1', { op: 'tabs' });
    expect(r.ok).toBe(true);
    if (r.ok && r.data.op === 'tabs') {
      expect(r.data.tabs.map((t) => t.id)).toEqual([1]);
      expect(r.data.tabs[0].url).toBe('https://mail.test/inbox');
    }
    // Tab 3 is in no session; asking for it by id finds nothing.
    const other = await op(h, 's1', { op: 'console', tab: 2 }, 'op-2');
    expect(other).toMatchObject({ ok: false });
    const none = await op(h, 'nobody', { op: 'tabs' }, 'op-3');
    expect(none).toMatchObject({ ok: false, code: 'no_tab', error: NO_SESSION_TABS_ERROR });
  });

  it('records console output of a session tab and reads it back', async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'One' });
    await flush();
    h.dbg.emit(1, 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'login failed' }],
      executionContextId: 1,
      timestamp: Date.now(),
    });
    const r = await op(h, 's1', { op: 'console' });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).toContain('login failed');
  });

  it('reads a response body in a worker without Node Buffer', async () => {
    vi.stubGlobal('Buffer', undefined);
    try {
      const h = setup();
      await h.tabs.attachTab('s1', 1, { label: 'One' });
      await flush();
      const ts = Date.now() / 1000;
      h.dbg.emit(1, 'Network.requestWillBeSent', {
        requestId: 'r1',
        loaderId: 'l1',
        documentURL: 'https://mail.test/inbox',
        request: { url: 'https://mail.test/api/me', method: 'GET', headers: {} },
        timestamp: ts,
        wallTime: ts,
        type: 'Fetch',
        frameId: 'f1',
      });
      h.dbg.emit(1, 'Network.responseReceived', {
        requestId: 'r1',
        loaderId: 'l1',
        timestamp: ts,
        type: 'Fetch',
        response: {
          url: 'https://mail.test/api/me',
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          mimeType: 'application/json',
        },
        frameId: 'f1',
      });
      h.dbg.emit(1, 'Network.loadingFinished', {
        requestId: 'r1',
        timestamp: ts,
        encodedDataLength: 14,
      });
      const list = await op(h, 's1', { op: 'network' }, 'net');
      expect(list.ok).toBe(true);
      const rec =
        list.ok && list.data.op === 'network'
          ? list.data.records.find((r) => r.kind === 'network')
          : undefined;
      expect(rec).toBeTruthy();
      const detail = await op(
        h,
        's1',
        { op: 'network_detail', id: rec!.id, body: 'response' },
        'det',
      );
      expect(JSON.stringify(detail)).toContain('\\"user\\":\\"ana\\"');
      expect(JSON.stringify(detail)).not.toContain('Buffer is not defined');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens an agent tab in the session's group, titled from the Hub", async () => {
    const h = setup();
    h.host.onFrame({
      type: 'op',
      id: 'open-1',
      request: {
        sessionId: 's7',
        sessionName: 'Check invoices',
        action: { op: 'new_tab', url: 'https://billing.test/' } as never,
      },
    });
    await vi.waitFor(() => expect(h.sent.some((f) => f.type === 'op-result')).toBe(true));
    const r = (h.sent[0] as Extract<ChromeExtensionToHubFrame, { type: 'op-result' }>).result;
    expect(r).toMatchObject({ ok: true, data: { op: 'tabs' } });
    expect(h.t.api.create).toHaveBeenCalledWith({ url: 'https://billing.test/', active: false });
    expect(h.t.groups.update).toHaveBeenCalledWith(expect.any(Number), {
      title: 'Agent Hub: Check invoices',
      color: 'purple',
    });
    const id = r.ok ? r.tab!.id : -1;
    expect(h.tabs.sessionOfTab(id)).toBe('s7');
    // Another session still sees none of it.
    expect(h.tabs.resolve('s1')).toBeNull();
    const bad = await op(h, 's7', { op: 'new_tab', url: 'file:///etc/passwd' }, 'open-2');
    expect(bad).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('reads local, session and IndexedDB storage though chrome.debugger lacks those domains', async () => {
    const page: FakePageStorage = {
      local: { theme: 'dark', authToken: 'secret-value-123' },
      session: { step: '2' },
      idb: ['mail-cache'],
    };
    const h = setup(new Map([[1, page]]));
    await h.tabs.attachTab('s1', 1, { label: 'One' });
    await flush();
    const r = await op(h, 's1', { op: 'storage', kind: ['local', 'session', 'indexeddb'] }, 'st');
    expect(r.ok).toBe(true);
    const data = r.ok && r.data.op === 'storage' ? (r.data as any) : null;
    expect(data.errors).toBeUndefined();
    expect(data.totals).toMatchObject({ local: 2, session: 1, indexeddb: 1 });
    expect(data.indexeddb).toEqual(['mail-cache']);
    const json = JSON.stringify(data.local);
    expect(json).toContain('dark');
    // Masking is still the inspector's: a secret-looking value is not shown.
    expect(json).not.toContain('secret-value-123');
    // The page moved to another origin: nothing of it is read.
    page.origin = 'https://evil.test';
    const moved = await op(h, 's1', { op: 'storage', kind: ['local'] }, 'st2');
    const md = moved.ok && moved.data.op === 'storage' ? (moved.data as any) : null;
    expect(md.errors?.local).toMatch(/not read/);
    expect(JSON.stringify(md)).not.toContain('dark');
  });

  it('closes tabs the agent opened and releases tabs the person attached when the session ends', async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'One' });
    const opened = await h.tabs.openTab('s1', 'https://docs.test/', 'One');
    await flush();
    h.host.onFrame({ type: 'session-closed', sessionId: 's1' });
    await vi.waitFor(() => expect(h.t.api.remove).toHaveBeenCalledWith([opened]));
    expect(h.t.api.ungroup).toHaveBeenCalledWith([1]);
    expect(h.tabs.sessionIds()).toEqual([]);
    expect(h.dbg.attached.size).toBe(0);
    expect(h.t.tabs.has(1)).toBe(true);
  });

  it('closes a tab whose creation was still pending when the session closed', async () => {
    const h = setup();
    let finishCreate!: () => void;
    const created = new Promise<void>((r) => (finishCreate = r));
    const realCreate = h.t.api.create;
    h.t.api.create = vi.fn(async (p) => {
      await created;
      return realCreate(p);
    });
    const opening = h.tabs.openTab('s1', 'https://slow.test/', 'Slow');
    const closing = h.tabs.closeSession('s1');
    finishCreate();
    const tabId = await opening;
    await closing;
    expect(h.tabs.sessionIds()).toEqual([]);
    expect(h.tabs.sessionOfTab(tabId)).toBeNull();
    expect(h.t.tabs.has(tabId)).toBe(false);
    expect(h.dbg.attached.has(tabId)).toBe(false);
  });

  it('does not attach a tab Chrome closed while it was being grouped', async () => {
    const h = setup();
    const realGroup = h.t.api.group;
    h.t.api.group = vi.fn(async (p) => {
      h.tabs.onTabRemoved(2);
      return realGroup(p);
    });
    await expect(h.tabs.attachTab('s1', 2, { label: 'x' })).rejects.toThrow(/closed/);
    expect(h.tabs.sessionOfTab(2)).toBeNull();
    // An opened tab that fails to attach is not left behind.
    h.t.api.group = vi.fn(async () => {
      throw new Error('no window');
    });
    await expect(h.tabs.openTab('s1', 'https://x.test/', 'x')).rejects.toThrow();
    expect([...h.t.tabs.keys()].filter((id) => id >= 500)).toEqual([]);
  });

  it('drops a tab the person dragged out, closed, or stopped debugging', async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'One' });
    await h.tabs.attachTab('s1', 2, { label: 'One' });
    await h.tabs.attachTab('s1', 3, { label: 'One' });
    await flush();
    h.tabs.onTabUpdated(1, { groupId: -1 }, { groupId: -1 });
    expect(h.tabs.sessionOfTab(1)).toBeNull();
    h.tabs.onTabRemoved(2);
    expect(h.tabs.sessionOfTab(2)).toBeNull();
    h.dbg.detach(3, 'canceled_by_user');
    expect(h.tabs.sessionOfTab(3)).toBeNull();
    expect(h.t.api.ungroup).toHaveBeenCalledWith([3]);
  });

  it('keeps a tab in its session when Chrome refuses to close it, and says so', async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'Mail' });
    (h.t.api.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Tabs cannot be edited right now'),
    );
    await expect(h.tabs.closeTab('s1', 1)).rejects.toThrow(/did not close the tab/);
    expect(h.tabs.tabOf('s1', 1)).not.toBeNull();
    expect(
      h.tabs
        .resolve('s1')
        ?.browser.listTabs()
        .map((t) => t.id),
    ).toEqual([1]);
    // A removal that works drops it.
    expect(await h.tabs.closeTab('s1', 1)).toBe(true);
    expect(h.tabs.tabOf('s1', 1)).toBeNull();
  });

  it('picks its tabs up again after the worker restarts', async () => {
    const h = setup();
    await h.tabs.attachTab('s1', 1, { label: 'One' });
    const snapshot = h.tabs.snapshot();
    const fresh = new SessionTabs({ tabs: h.t.api, tabGroups: h.t.groups, debuggerApi: h.dbg.api });
    await fresh.restore({
      sessions: [
        ...snapshot.sessions,
        { sessionId: 's9', label: 'x', groupId: 7, tabs: [{ tabId: 99, opened: true }] },
      ],
    });
    expect(fresh.sessionOfTab(1)).toBe('s1');
    expect(fresh.sessionIds()).toEqual(['s1']);
  });
});
