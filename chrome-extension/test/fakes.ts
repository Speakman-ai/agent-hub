import type { ChromeDebuggerApi, DebuggeeLike } from '../src/debugger-target.js';
import type { TabLike, TabGroupsApi, TabsApi } from '../src/session-tabs.js';

type EventFn = (source: DebuggeeLike, method: string, params?: object) => void;
type DetachFn = (source: DebuggeeLike, reason: string) => void;

export interface FakePageStorage {
  local: Record<string, string>;
  session: Record<string, string>;
  idb: string[];
  /** Where the page is now, which may differ from the tab's recorded URL. */
  origin?: string;
}

export function fakeDebugger(
  urls: Map<number, string>,
  storage = new Map<number, FakePageStorage>(),
) {
  const onEvent = new Set<EventFn>();
  const onDetach = new Set<DetachFn>();
  const attached = new Set<number>();
  const commands: Array<{ tabId?: number; method: string }> = [];
  const api: ChromeDebuggerApi = {
    attach: vi.fn(async (t: DebuggeeLike) => {
      attached.add(t.tabId!);
    }),
    detach: vi.fn(async (t: DebuggeeLike) => {
      attached.delete(t.tabId!);
    }),
    sendCommand: vi.fn(async (t: DebuggeeLike, method: string, params?: any) => {
      commands.push({ tabId: t.tabId, method });
      if (!attached.has(t.tabId!)) throw new Error('Debugger is not attached to the tab');
      // As in Chrome: these domains are not exposed to extensions.
      if (method.startsWith('DOMStorage.') || method.startsWith('IndexedDB.')) {
        throw new Error(`{"code":-32000,"message":"'${method}' wasn't found"}`);
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
      if (method === 'Runtime.evaluate') {
        const page = storage.get(t.tabId!) ?? { local: {}, session: {}, idb: [] };
        const origin = page.origin ?? new URL(urls.get(t.tabId!) ?? 'about:blank').origin;
        const expr = String(params?.expression ?? '');
        if (params?.contextId !== 77) throw new Error('evaluated outside the isolated world');
        if (expr.includes('indexedDB.databases')) {
          return { result: { value: { origin, names: page.idb } } };
        }
        const area = expr.includes('sessionStorage') ? page.session : page.local;
        return { result: { value: { origin, entries: Object.entries(area) } } };
      }
      if (method === 'Page.getFrameTree') {
        const url = urls.get(t.tabId!) ?? 'about:blank';
        return {
          frameTree: {
            frame: { id: `f${t.tabId}`, url, securityOrigin: new URL(url).origin },
            childFrames: [],
          },
        };
      }
      if (method === 'Network.getResponseBody') {
        return { body: btoa('{"user":"ana"}'), base64Encoded: true };
      }
      return {};
    }),
    onEvent: { addListener: (fn) => onEvent.add(fn), removeListener: (fn) => onEvent.delete(fn) },
    onDetach: {
      addListener: (fn) => onDetach.add(fn),
      removeListener: (fn) => onDetach.delete(fn),
    },
  };
  return {
    api,
    attached,
    commands,
    emit(tabId: number, method: string, params: object) {
      for (const fn of [...onEvent]) fn({ tabId }, method, params);
    },
    detach(tabId: number, reason: string) {
      attached.delete(tabId);
      for (const fn of [...onDetach]) fn({ tabId }, reason);
    },
    listenerCount: () => onEvent.size,
  };
}

export function fakeTabs(initial: Record<number, TabLike>) {
  const tabs = new Map<number, TabLike>(
    Object.entries(initial).map(([id, t]) => [Number(id), { id: Number(id), groupId: -1, ...t }]),
  );
  let nextGroup = 100;
  let nextTab = 500;
  const api: TabsApi = {
    create: vi.fn(async ({ url }) => {
      const id = nextTab++;
      const t = { id, url, title: '', status: 'loading', groupId: -1 };
      tabs.set(id, t);
      return t;
    }),
    get: vi.fn(async (id: number) => {
      const t = tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}.`);
      return { ...t };
    }),
    group: vi.fn(async ({ tabIds, groupId }) => {
      const g = groupId ?? nextGroup++;
      for (const id of tabIds) tabs.get(id)!.groupId = g;
      return g;
    }),
    ungroup: vi.fn(async (ids: number[]) => {
      for (const id of ids) if (tabs.has(id)) tabs.get(id)!.groupId = -1;
    }),
    remove: vi.fn(async (ids: number[]) => {
      for (const id of ids) tabs.delete(id);
    }),
  };
  const groups: TabGroupsApi = { update: vi.fn(async () => ({})) };
  return { api, groups, tabs };
}
