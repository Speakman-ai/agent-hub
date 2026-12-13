import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { editorLayoutPage } from './editor-layout-page.cjs';
import { createEditorLayouts } from './editor-layout.js';

const URL_A = 'http://127.0.0.1:41681/?workspace=%2Ftmp%2Flayout-probe%2Ftest.code-workspace';
const GLOBAL = 'vscode-web-state-db-global';
const WORKSPACE = 'vscode-web-state-db-7c45cc1b-247a9'; // observed in published ah3
const PINS = 'workbench.panel.pinnedPanels';
const SIDEBAR = 'workbench.sideBar.hidden';
const PANEL = 'workbench.panel.hidden';
const MARKER = 'agentHub.layout.v1';
let db: IDBFactory;
let tmp: string;
const disposers: Array<() => void> = [];
beforeEach(async () => {
  db = new IDBFactory();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'ah-layout-'));
});
afterEach(async () => {
  disposers.splice(0).forEach((dispose) => dispose());
  broadcasts.length = 0;
  await rm(tmp, { recursive: true, force: true });
});

async function contents(name: string, set?: Record<string, unknown>, factory = db) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name);
    req.onupgradeneeded = () => req.result.createObjectStore('ItemTable');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const tx = database.transaction('ItemTable', set ? 'readwrite' : 'readonly');
      const store = tx.objectStore('ItemTable');
      for (const [key, value] of Object.entries(set ?? {})) store.put(value, key);
      const keys = store.getAllKeys();
      const values = store.getAll();
      tx.oncomplete = () =>
        resolve(Object.fromEntries(keys.result.map((key, i) => [key, values.result[i]])));
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    database.close();
  }
}
// localStorage is per origin, like IndexedDB; each fake factory models one origin's storage.
const storages = new WeakMap<IDBFactory, Map<string, string>>();
function storage(factory = db) {
  let map = storages.get(factory);
  if (!map) storages.set(factory, (map = new Map()));
  return map;
}
function localStorageOf(factory = db) {
  const map = storage(factory);
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}
const broadcasts: Array<{ name: string; data: unknown }> = [];
/** What a live editor on the origin does when it receives a profile change notice. */
const liveEditors = new WeakMap<IDBFactory, () => void>();
function context(factory = db, origin = new URL(URL_A).origin) {
  return vm.createContext({
    BroadcastChannel: class {
      constructor(readonly name: string) {}
      postMessage(data: unknown) {
        broadcasts.push({ name: this.name, data });
        liveEditors.get(factory)?.();
      }
      close() {}
    },
    localStorage: localStorageOf(factory),
    indexedDB: factory,
    location: { origin },
    URL,
    setTimeout,
    clearTimeout,
  });
}
function initialize(options = {}, factory = db) {
  return vm.runInContext(
    `(${editorLayoutPage.toString()})(${JSON.stringify({ op: 'initialize', url: URL_A, profileWritable: true, profileOwner: 'profile', workspaceOwner: 'workspace', ...options })})`,
    context(factory),
  );
}
function page(factory = db) {
  let url = 'about:blank';
  return {
    loadURL: vi.fn(async (next: string) => {
      url = next;
    }),
    getURL: () => url,
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async (script: string) =>
      vm.runInContext(script, context(factory, new URL(url).origin)),
    ),
  };
}

describe('published ah3 layout storage contract', () => {
  it('initializes the observed workspace DB and the actual profile pin schema', async () => {
    const result = await initialize();
    expect(result.workspaceDb).toBe(WORKSPACE);
    expect((await contents(WORKSPACE))[SIDEBAR]).toBe('true');
    const values = await contents(GLOBAL);
    const pins = JSON.parse(values[PINS] as string);
    expect(
      pins.filter((p: { pinned: boolean }) => p.pinned).map((p: { id: string }) => p.id),
    ).toEqual(['terminal', 'workbench.panel.markers', 'workbench.view.extension.agentHubCI']);
    expect(
      pins.filter((p: { pinned: boolean }) => !p.pinned).map((p: { id: string }) => p.id),
    ).toEqual([
      'workbench.panel.output',
      'workbench.panel.repl',
      '~remote.forwardedPortsContainer',
    ]);
    expect(JSON.parse(values.__$__targetStorageMarker as string)[PINS]).toBe(0);
    expect(values[MARKER]).toBe('1');
  });
  it('opens the panel, whose default container is the Terminal, in a new workspace', async () => {
    await initialize();
    const values = await contents(WORKSPACE);
    expect(values[PANEL]).toBe('false');
    expect(JSON.parse(values.__$__targetStorageMarker as string)[PANEL]).toBe(1);
  });
  it('keeps a closed panel closed, and leaves a checkpoint without panel state alone', async () => {
    await contents(WORKSPACE, { [PANEL]: 'true' });
    await initialize();
    expect((await contents(WORKSPACE))[PANEL]).toBe('true');
    const fresh = new IDBFactory();
    await initialize({ saved: { workspace: { [SIDEBAR]: 'false', [MARKER]: '1' } } }, fresh);
    const values = await contents(WORKSPACE, undefined, fresh);
    expect(values[SIDEBAR]).toBe('false');
    expect(values).not.toHaveProperty(PANEL);
  });
  it('checkpoints panel visibility so a closed panel stays closed on a new origin', async () => {
    const file = path.join(tmp, 'layout.json');
    const identity = { profile: 'folder', workspace: 'hub/session' };
    const firstPage = page();
    const first = createEditorLayouts(file, vi.fn()).forWorkbench(firstPage, identity);
    disposers.push(first.dispose);
    await first.load(URL_A, firstPage.loadURL);
    await contents(WORKSPACE, { [PANEL]: 'true' });
    await first.prepareClose();
    first.dispose();
    const nextDb = new IDBFactory();
    const nextPage = page(nextDb);
    const next = createEditorLayouts(file, vi.fn()).forWorkbench(nextPage, identity);
    disposers.push(next.dispose);
    await next.load(
      'http://127.0.0.1:42000/?workspace=%2Ftmp%2Fnew.code-workspace',
      nextPage.loadURL,
    );
    const ws = (await nextDb.databases()).find((d) => d.name !== GLOBAL)!;
    expect((await contents(ws.name!, undefined, nextDb))[PANEL]).toBe('true');
  });
  it('migrates absent state in existing profiles without changing unrelated keys or targets', async () => {
    await contents(GLOBAL, { unrelated: 'keep', __$__targetStorageMarker: '{"unrelated":1}' });
    await contents(WORKSPACE, { buffer: 'unsaved' });
    await initialize();
    expect((await contents(GLOBAL)).unrelated).toBe('keep');
    expect(JSON.parse((await contents(GLOBAL)).__$__targetStorageMarker as string).unrelated).toBe(
      1,
    );
    expect((await contents(WORKSPACE)).buffer).toBe('unsaved');
  });
  it('preserves explicit and ambiguous existing defaults, including an empty pin list', async () => {
    await contents(GLOBAL, { [PINS]: '[]' });
    await contents(WORKSPACE, { [SIDEBAR]: 'false' });
    await initialize();
    expect((await contents(GLOBAL))[PINS]).toBe('[]');
    expect((await contents(WORKSPACE))[SIDEBAR]).toBe('false');
  });
  it('does not reset restored tabs or sidebar visibility on repeated initialization', async () => {
    await initialize();
    const initial = await contents(GLOBAL);
    const pins = JSON.parse(initial[PINS] as string);
    pins.find((p: { id: string }) => p.id === 'workbench.panel.output').pinned = true;
    await contents(GLOBAL, { [PINS]: JSON.stringify(pins) });
    await contents(WORKSPACE, { [SIDEBAR]: 'false' });
    const before = await contents(GLOBAL);
    await initialize();
    expect(await contents(GLOBAL)).toEqual(before);
    expect((await contents(WORKSPACE))[SIDEBAR]).toBe('false');
  });
  it.each([
    { [PINS]: 'not JSON' },
    { [PINS]: '[{"id":"terminal","pinned":"yes"}]' },
    { [MARKER]: '2' },
    { __$__targetStorageMarker: 'broken' },
  ])('leaves unknown/corrupt records untouched and reports a recovery path: %j', async (values) => {
    await contents(GLOBAL, values);
    const result = await initialize();
    expect(await contents(GLOBAL)).toEqual(values);
    expect(result.diagnostics.join(' ')).toContain('unchanged');
  });
  it('never edits the live profile when a second hosted workspace opens', async () => {
    const values = { keep: 'live profile' };
    await contents(GLOBAL, values);
    await initialize({ profileWritable: false });
    expect(await contents(GLOBAL)).toEqual(values);
    expect((await contents(WORKSPACE))[SIDEBAR]).toBe('true');
  });
  it('handles named profile databases separately and keeps shared application state untouched', async () => {
    await contents(`${GLOBAL}-named`, { [PINS]: '[]' });
    await contents(`${GLOBAL}-shared`, { keep: 'shared' });
    await initialize();
    expect((await contents(`${GLOBAL}-named`))[PINS]).toBe('[]');
    expect(await contents(`${GLOBAL}-shared`)).toEqual({ keep: 'shared' });
  });
});

describe('hosted layout lifecycle and checkpoint', () => {
  it('carries restored choices across new origins/workspace files and app restart', async () => {
    const file = path.join(tmp, 'layout.json');
    const identity = { profile: 'folder', workspace: 'hub/session' };
    const firstPage = page();
    const first = createEditorLayouts(file, vi.fn()).forWorkbench(firstPage, identity);
    disposers.push(first.dispose);
    await first.load(URL_A, async (url) => {
      await firstPage.loadURL(url);
    });
    const pins = JSON.parse((await contents(GLOBAL))[PINS] as string);
    pins.find((p: { id: string }) => p.id === 'workbench.panel.output').pinned = true;
    await contents(GLOBAL, { [PINS]: JSON.stringify(pins) });
    await contents(WORKSPACE, { [SIDEBAR]: 'false' });
    await first.prepareClose();
    first.dispose();
    const nextDb = new IDBFactory();
    const nextPage = page(nextDb);
    const next = createEditorLayouts(file, vi.fn()).forWorkbench(nextPage, identity);
    disposers.push(next.dispose);
    const url = 'http://127.0.0.1:42000/?workspace=%2Ftmp%2Fnew.code-workspace';
    await next.load(url, async (u) => {
      await nextPage.loadURL(u);
    });
    expect((await contents(GLOBAL, undefined, nextDb))[PINS]).toBe(JSON.stringify(pins));
    const all = await nextDb.databases();
    const ws = all.find((d) => d.name !== GLOBAL)!;
    expect((await contents(ws.name!, undefined, nextDb))[SIDEBAR]).toBe('false');
    expect(firstPage.loadURL.mock.calls.map(([u]) => u)).toEqual([
      new URL(URL_A).origin + '/healthz',
      URL_A,
      new URL(URL_A).origin + '/healthz',
    ]);
  });
  it('serializes concurrent bootstrap and never writes a profile after the first editor starts', async () => {
    const store = createEditorLayouts(path.join(tmp, 'layout.json'), vi.fn());
    const a = page();
    const b = page();
    const first = store.forWorkbench(a, { profile: 'folder', workspace: 'a' });
    const second = store.forWorkbench(b, { profile: 'folder', workspace: 'b' });
    disposers.push(first.dispose, second.dispose);
    await Promise.all([
      first.load(URL_A, a.loadURL),
      second.load(URL_A.replace('test.code', 'two.code'), b.loadURL),
    ]);
    expect(b.executeJavaScript.mock.calls[0][0]).toContain('"profileWritable":false');
  });
  it('keeps an unreadable checkpoint intact, opens the editor and recovers after repair', async () => {
    const file = path.join(tmp, 'layout.json');
    await writeFile(file, '{broken');
    const log = vi.fn();
    const p = page();
    const store = createEditorLayouts(file, log);
    const first = store.forWorkbench(p, { profile: 'p', workspace: 'w' });
    disposers.push(first.dispose);
    await first.load(URL_A, p.loadURL);
    expect(p.getURL()).toBe(URL_A);
    expect(await readFile(file, 'utf8')).toBe('{broken');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Initialization skipped'));
    first.dispose();
    await rm(file);
    const next = store.forWorkbench(p, { profile: 'p', workspace: 'w' });
    disposers.push(next.dispose);
    await next.load(URL_A, p.loadURL);
    expect((await contents(WORKSPACE))[SIDEBAR]).toBe('true');
  });
  it('does not launch an editor after disposal during bootstrap', async () => {
    const p = page();
    const layout = createEditorLayouts(path.join(tmp, 'layout.json'), vi.fn()).forWorkbench(p, {
      profile: 'p',
      workspace: 'w',
    });
    const load = vi.fn(async () => {});
    const opening = layout.load(URL_A, load);
    layout.dispose();
    await opening;
    expect(load).not.toHaveBeenCalled();
  });
});

it('does not initialize a live profile after an earlier bootstrap failure', async () => {
  const file = path.join(tmp, 'layout.json');
  await writeFile(file, '{bad');
  const store = createEditorLayouts(file, vi.fn());
  const a = page();
  const b = page();
  const first = store.forWorkbench(a, { profile: 'p', workspace: 'a' });
  const second = store.forWorkbench(b, { profile: 'p', workspace: 'b' });
  disposers.push(first.dispose, second.dispose);
  await first.load(URL_A, a.loadURL);
  await rm(file);
  await second.load(URL_A.replace('test.code', 'second.code'), b.loadURL);
  expect(b.executeJavaScript.mock.calls[0][0]).toContain('"profileWritable":false');
});

it('finishes an in-flight bootstrap before flushing an accepted close', async () => {
  const p = page();
  const original = p.loadURL;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  p.loadURL = vi.fn(async (url) => {
    await pending;
    await original(url);
  });
  const layout = createEditorLayouts(path.join(tmp, 'layout.json'), vi.fn()).forWorkbench(p, {
    profile: 'p',
    workspace: 'w',
  });
  disposers.push(layout.dispose);
  const load = vi.fn(async () => {});
  const opening = layout.load(URL_A, load);
  await vi.waitFor(() => expect(p.loadURL).toHaveBeenCalled());
  const closing = layout.prepareClose();
  release();
  await Promise.all([opening, closing]);
  expect(load).not.toHaveBeenCalled();
});

it('leaves an unrecognized database version untouched', async () => {
  const opened = await new Promise<IDBDatabase>((resolve) => {
    const req = db.open(GLOBAL, 2);
    req.onupgradeneeded = () => req.result.createObjectStore('ItemTable');
    req.onsuccess = () => resolve(req.result);
  });
  opened.close();
  await contents(GLOBAL, { unknown: 'keep' });
  const result = await initialize();
  expect(result.diagnostics).toContain('global: unknown storage schema; unchanged');
  expect(await contents(GLOBAL)).toEqual({ unknown: 'keep' });
});

it('rejects valid JSON containing unknown checkpoint records without replacing it', async () => {
  const file = path.join(tmp, 'layout.json');
  const original = JSON.stringify({
    version: 1,
    profiles: {},
    workspaces: { old: { unexpected: 'value' } },
  });
  await writeFile(file, original);
  const p = page();
  const log = vi.fn();
  const layout = createEditorLayouts(file, log).forWorkbench(p, { profile: 'p', workspace: 'w' });
  disposers.push(layout.dispose);
  await layout.load(URL_A, p.loadURL);
  await layout.prepareClose();
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Unknown saved layout record'));
});

it('does not adopt another identity when runtime origins are reused after restart', async () => {
  const file = path.join(tmp, 'layout.json');
  const aPage = page();
  const a = createEditorLayouts(file, vi.fn()).forWorkbench(aPage, {
    profile: 'a',
    workspace: 'a',
  });
  disposers.push(a.dispose);
  await a.load(URL_A, aPage.loadURL);
  await contents(GLOBAL, { [PINS]: '[]' });
  await a.prepareClose();
  a.dispose();

  const bDb = new IDBFactory();
  const bPage = page(bDb);
  const b = createEditorLayouts(file, vi.fn()).forWorkbench(bPage, {
    profile: 'b',
    workspace: 'b',
  });
  disposers.push(b.dispose);
  await b.load(URL_A.replace('41681', '41682'), bPage.loadURL);
  await b.prepareClose();
  b.dispose();
  const saved = JSON.parse(await readFile(file, 'utf8')).profiles;
  const originBefore = await contents(GLOBAL);

  const log = vi.fn();
  const reusedPage = page();
  const reused = createEditorLayouts(file, log).forWorkbench(reusedPage, {
    profile: 'b',
    workspace: 'b',
  });
  disposers.push(reused.dispose);
  await reused.load(URL_A.replace('test.code', 'other.code'), reusedPage.loadURL);
  expect(await contents(GLOBAL)).toEqual({
    ...originBefore,
    'agentHub.layout.owner.v1': 'ambiguous',
  });
  await contents(GLOBAL, { [PINS]: '[{"id":"terminal","pinned":true,"visible":true}]' });
  await reused.prepareClose();
  expect(JSON.parse(await readFile(file, 'utf8')).profiles).toEqual(saved);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('ownership'));
  reused.dispose();
  const returningPage = page();
  const returning = createEditorLayouts(file, vi.fn()).forWorkbench(returningPage, {
    profile: 'a',
    workspace: 'a',
  });
  disposers.push(returning.dispose);
  await returning.load(URL_A, returningPage.loadURL);
  await returning.prepareClose();
  expect(JSON.parse(await readFile(file, 'utf8')).profiles).toEqual(saved);
});

it('preserves legacy records without treating an initializer marker as identity proof', async () => {
  const file = path.join(tmp, 'layout.json');
  const legacy = { [PINS]: '[]', [MARKER]: '1' };
  await contents(GLOBAL, legacy);
  const p = page();
  const layout = createEditorLayouts(file, vi.fn()).forWorkbench(p, {
    profile: 'p',
    workspace: 'w',
  });
  disposers.push(layout.dispose);
  await layout.load(URL_A, p.loadURL);
  await layout.prepareClose();
  expect(await contents(GLOBAL)).toEqual(legacy);
  expect(JSON.parse(await readFile(file, 'utf8')).profiles).toEqual({});
});

it('joins simultaneous session close and application shutdown into one final flush', async () => {
  const p = page();
  const layout = createEditorLayouts(path.join(tmp, 'layout.json'), vi.fn()).forWorkbench(p, {
    profile: 'p',
    workspace: 'w',
  });
  disposers.push(layout.dispose);
  await layout.load(URL_A, p.loadURL);
  p.loadURL.mockClear();
  await Promise.all([layout.prepareClose(), layout.prepareClose()]);
  await layout.prepareClose();
  expect(p.loadURL).toHaveBeenCalledExactlyOnceWith(new URL(URL_A).origin + '/healthz');
});

describe('named profile definitions and selection across origins', () => {
  const OWNER = 'agentHub.profiles.owner.v1';
  const LIST = 'userDataProfiles';
  const ASSOC = 'profileAssociations';
  const DEFAULT = '__default__profile__';
  const def = (id: string, name: string) => ({
    location: {
      $mid: 1,
      external: `vscode-remote:/ud/User/profiles/${id}`,
      path: `/ud/User/profiles/${id}`,
      scheme: 'vscode-remote',
    },
    name,
  });
  const ALPHA = '-6bda28d8'; // ids observed in published ah3: hash(uuid).toString(16)
  const BETA = '-5b798faa';
  const definitions = JSON.stringify([def(ALPHA, 'Alpha'), def(BETA, 'Beta')]);
  const uriOf = (url: string) => {
    const u = new URL(url);
    return `vscode-remote://${u.host}${u.searchParams.get('workspace')}`;
  };
  const pinsOf = (id: string) => JSON.stringify([{ id, pinned: true, visible: true, order: 0 }]);
  /** What the running editor writes when the user creates profiles and switches. */
  async function editorSelects(url: string, id: string, factory = db) {
    const ls = storage(factory);
    ls.set(LIST, definitions);
    const assoc = JSON.parse(ls.get(ASSOC) ?? '{"workspaces":{},"emptyWindows":{}}');
    assoc.workspaces[uriOf(url)] = id;
    ls.set(ASSOC, JSON.stringify(assoc));
  }
  async function open(
    file: string,
    identity: { profile: string; workspace: string },
    url: string,
    factory = db,
    log = vi.fn(),
    store = createEditorLayouts(file, log),
  ) {
    const p = page(factory);
    const layout = store.forWorkbench(p, identity);
    disposers.push(layout.dispose);
    await layout.load(url, p.loadURL);
    return { p, layout, log, store };
  }
  const URL_B = URL_A.replace('test.code', 'second.code');

  it('restores both profiles, each workspace selection and each profile pin list on a fresh origin', async () => {
    const file = path.join(tmp, 'layout.json');
    const folder = 'hub\nfolder';
    const a = await open(file, { profile: folder, workspace: 'hub\na' }, URL_A);
    await editorSelects(URL_A, BETA);
    // Switching creates the profile's database after bootstrap; the editor writes its pins.
    await contents(`${GLOBAL}-${BETA}`, { [PINS]: pinsOf('workbench.panel.output') });
    await contents(`${GLOBAL}-${ALPHA}`, { [PINS]: pinsOf('terminal') });
    await a.layout.prepareClose();
    a.layout.dispose();
    const b = await open(file, { profile: folder, workspace: 'hub\nb' }, URL_B);
    await editorSelects(URL_B, ALPHA);
    await b.layout.prepareClose();
    b.layout.dispose();

    // App restart: new IndexedDB/localStorage origin, new port, new workspace files.
    for (const [workspace, selected] of [
      ['hub\na', BETA],
      ['hub\nb', ALPHA],
    ]) {
      const fresh = new IDBFactory();
      const url = `http://127.0.0.1:4${workspace.length}999/?workspace=%2Ftmp%2Fnew-${workspace.slice(-1)}.code-workspace`;
      const next = await open(file, { profile: folder, workspace }, url, fresh);
      const ls = storage(fresh);
      expect(ls.get(LIST)).toBe(definitions);
      expect(JSON.parse(ls.get(ASSOC)!).workspaces).toEqual({ [uriOf(url)]: selected });
      expect((await contents(`${GLOBAL}-${BETA}`, undefined, fresh))[PINS]).toBe(
        pinsOf('workbench.panel.output'),
      );
      expect((await contents(`${GLOBAL}-${ALPHA}`, undefined, fresh))[PINS]).toBe(
        pinsOf('terminal'),
      );
      next.layout.dispose();
    }
  });

  it('keeps a per-profile extension disable, and a later re-enable, across fresh origins', async () => {
    const file = path.join(tmp, 'layout.json');
    const DISABLED = 'extensionsIdentifiers/disabled';
    const ours = JSON.stringify([{ id: 'agent-hub.agent-hub' }]);
    const identity = { profile: 'folder', workspace: 'hub/a' };
    const reopen = async (port: number) => {
      const fresh = new IDBFactory();
      const url = `http://127.0.0.1:${port}/?workspace=%2Ftmp%2Fw${port}.code-workspace`;
      const opened = await open(file, identity, url, fresh);
      return { fresh, opened, url };
    };

    const a = await open(file, identity, URL_A);
    await editorSelects(URL_A, ALPHA);
    // The editor writes the disable into the profile's own database (MACHINE target).
    await contents(`${GLOBAL}-${ALPHA}`, { [DISABLED]: ours });
    await a.layout.prepareClose();
    a.layout.dispose();

    const b = await reopen(43001);
    expect((await contents(`${GLOBAL}-${ALPHA}`, undefined, b.fresh))[DISABLED]).toBe(ours);
    // Only Alpha: Default keeps the extension enabled.
    expect((await contents(GLOBAL, undefined, b.fresh))[DISABLED]).toBeUndefined();
    // Re-enabling removes the key, as ah3 does for an empty list.
    const database = await new Promise<IDBDatabase>((resolve) => {
      const req = b.fresh.open(`${GLOBAL}-${ALPHA}`);
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve) => {
      const tx = database.transaction('ItemTable', 'readwrite');
      tx.objectStore('ItemTable').delete(DISABLED);
      tx.oncomplete = () => resolve();
    });
    database.close();
    await b.opened.layout.prepareClose();
    b.opened.layout.dispose();

    const c = await reopen(43002);
    expect((await contents(`${GLOBAL}-${ALPHA}`, undefined, c.fresh))[DISABLED]).toBeUndefined();
    expect((await contents(`${GLOBAL}-${ALPHA}`, undefined, c.fresh))[PINS]).toBeDefined();
    c.opened.layout.dispose();
  });

  it('rejects a malformed saved extension disable list without replacing the checkpoint', async () => {
    const file = path.join(tmp, 'layout.json');
    const text = JSON.stringify({
      version: 2,
      profiles: { x: { global: { 'extensionsIdentifiers/disabled': '[{"name":1}]' } } },
      workspaces: {},
      definitions: {},
      selections: {},
    });
    await writeFile(file, text);
    const log = vi.fn();
    await open(file, { profile: 'p', workspace: 'w' }, URL_A, db, log);
    expect(log.mock.calls.join('\n')).toMatch(/Invalid saved extension enablement/);
    expect(await readFile(file, 'utf8')).toBe(text);
  });

  const claimed = async (id: string) =>
    (await contents(`${GLOBAL}-${id}`))['agentHub.layout.owner.v1'];
  const savedPins = async (file: string, id: string) =>
    (Object.values(JSON.parse(await readFile(file, 'utf8')).profiles)[0] as Records)?.[
      `global-${id}`
    ]?.[PINS];
  type Records = Record<string, Record<string, string>>;

  it('claims and saves a new profile when sibling views prepare close together', async () => {
    const file = path.join(tmp, 'layout.json');
    const store = createEditorLayouts(file, vi.fn());
    const first = await open(file, { profile: 'p', workspace: 'a' }, URL_A, db, vi.fn(), store);
    const second = await open(file, { profile: 'p', workspace: 'b' }, URL_B, db, vi.fn(), store);
    await editorSelects(URL_B, BETA);
    await contents(`${GLOBAL}-${BETA}`, { [PINS]: pinsOf('terminal') });
    // Application shutdown prepares every view before disposing any of them.
    await Promise.all([first.layout.prepareClose(), second.layout.prepareClose()]);
    expect(await claimed(BETA)).toMatch(/^[a-f0-9]{64}$/);
    expect(await savedPins(file, BETA)).toBe(pinsOf('terminal'));
  });

  it('claims a profile created before a sibling joined, from the surviving sibling', async () => {
    const file = path.join(tmp, 'layout.json');
    const store = createEditorLayouts(file, vi.fn());
    const first = await open(file, { profile: 'p', workspace: 'a' }, URL_A, db, vi.fn(), store);
    // The first editor creates and uses a profile before its next sample.
    await editorSelects(URL_A, BETA);
    await contents(`${GLOBAL}-${BETA}`, { [PINS]: pinsOf('terminal') });
    const second = await open(file, { profile: 'p', workspace: 'b' }, URL_B, db, vi.fn(), store);
    first.layout.dispose();
    await second.layout.prepareClose();
    expect(await claimed(BETA)).toMatch(/^[a-f0-9]{64}$/);
    expect(await savedPins(file, BETA)).toBe(pinsOf('terminal'));
  });

  it('claims a profile the surviving sibling creates after the first view closes', async () => {
    const file = path.join(tmp, 'layout.json');
    const store = createEditorLayouts(file, vi.fn());
    const first = await open(file, { profile: 'p', workspace: 'a' }, URL_A, db, vi.fn(), store);
    const second = await open(file, { profile: 'p', workspace: 'b' }, URL_B, db, vi.fn(), store);
    await first.layout.prepareClose();
    first.layout.dispose();
    await editorSelects(URL_B, ALPHA);
    await contents(`${GLOBAL}-${ALPHA}`, { [PINS]: pinsOf('workbench.panel.output') });
    await second.layout.prepareClose();
    expect(await savedPins(file, ALPHA)).toBe(pinsOf('workbench.panel.output'));
  });

  it('claims nothing once another identity has opened on the origin', async () => {
    const file = path.join(tmp, 'layout.json');
    const store = createEditorLayouts(file, vi.fn());
    const owner = await open(file, { profile: 'p', workspace: 'a' }, URL_A, db, vi.fn(), store);
    const other = await open(file, { profile: 'q', workspace: 'b' }, URL_B, db, vi.fn(), store);
    await editorSelects(URL_A, BETA);
    await contents(`${GLOBAL}-${BETA}`, { [PINS]: pinsOf('terminal') });
    await other.layout.prepareClose();
    expect(await claimed(BETA)).toBeUndefined();
    // Another identity on the origin makes the list's ownership unprovable.
    expect(storage().get(OWNER)).toBe('ambiguous');
    await owner.layout.prepareClose();
    expect(await claimed(BETA)).toBeUndefined();
  });

  it('does not claim a database that predates the lease after the lease ends', async () => {
    await contents(`${GLOBAL}-${BETA}`, { [PINS]: pinsOf('terminal') });
    const file = path.join(tmp, 'layout.json');
    const only = await open(file, { profile: 'p', workspace: 'a' }, URL_A);
    await editorSelects(URL_A, BETA);
    await only.layout.prepareClose();
    expect((await contents(`${GLOBAL}-${BETA}`))['agentHub.layout.owner.v1']).toBeUndefined();
  });

  it('restores a sibling on a live origin and tells live editors to re-read', async () => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'b' }, URL_B);
    await editorSelects(URL_B, BETA);
    await first.layout.prepareClose();
    first.layout.dispose();

    const fresh = new IDBFactory();
    const store = createEditorLayouts(file, vi.fn());
    await open(file, { profile: 'p', workspace: 'a' }, URL_A, fresh, vi.fn(), store);
    await editorSelects(URL_A, ALPHA, fresh);
    const url = URL_A.replace('test.code', 'other.code');
    const sibling = await open(file, { profile: 'p', workspace: 'b' }, url, fresh, vi.fn(), store);
    expect(sibling.p.executeJavaScript.mock.calls[0][0]).toContain('"profileWritable":false');
    expect(JSON.parse(storage(fresh).get(ASSOC)!).workspaces).toEqual({
      [uriOf(URL_A)]: ALPHA,
      [uriOf(url)]: BETA,
    });
    expect(broadcasts).toEqual([
      { name: 'userDataProfiles.changes', data: { added: [], removed: [], updated: [] } },
    ]);
  });

  it('falls back to Default without clobbering when a live editor keeps dropping the entry', async () => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'b' }, URL_B);
    await editorSelects(URL_B, BETA);
    await first.layout.prepareClose();
    first.layout.dispose();

    const fresh = new IDBFactory();
    const log = vi.fn();
    const store = createEditorLayouts(file, log);
    const live = await open(file, { profile: 'p', workspace: 'a' }, URL_A, fresh, vi.fn(), store);
    await editorSelects(URL_A, ALPHA, fresh);
    const stale = storage(fresh).get(ASSOC)!;
    liveEditors.set(fresh, () => storage(fresh).set(ASSOC, stale));
    const url = URL_A.replace('test.code', 'other.code');
    const sibling = await open(file, { profile: 'p', workspace: 'b' }, url, fresh, log, store);
    expect(storage(fresh).get(ASSOC)).toBe(stale);
    expect(broadcasts).toHaveLength(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('opens with the default profile'));
    const assoc = JSON.parse(stale);
    assoc.workspaces[uriOf(url)] = DEFAULT;
    storage(fresh).set(ASSOC, JSON.stringify(assoc));
    await sibling.layout.prepareClose();
    await live.layout.prepareClose();
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(Object.values(saved.selections)).toContain(BETA);
    expect(Object.values(saved.selections)).not.toContain(DEFAULT);
  });

  it('ignores the fallback Default after it was dropped and written again', async () => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'b' }, URL_B);
    await editorSelects(URL_B, BETA);
    await first.layout.prepareClose();
    first.layout.dispose();
    // Drive the two-second sampler by hand; IndexedDB keeps its real timers.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const fresh = new IDBFactory();
      const store = createEditorLayouts(file, vi.fn());
      const live = await open(file, { profile: 'p', workspace: 'a' }, URL_A, fresh, vi.fn(), store);
      // A live editor that keeps writing back its stale copy defeats the restore.
      liveEditors.set(fresh, () => storage(fresh).delete(ASSOC));
      const url = URL_A.replace('test.code', 'other.code');
      const sibling = await open(
        file,
        { profile: 'p', workspace: 'b' },
        url,
        fresh,
        vi.fn(),
        store,
      );
      const assoc = (id?: string) => {
        const value = JSON.parse(storage(fresh).get(ASSOC) ?? '{"workspaces":{}}');
        if (id) value.workspaces[uriOf(url)] = id;
        else delete value.workspaces[uriOf(url)];
        storage(fresh).set(ASSOC, JSON.stringify(value));
      };
      const saved = async () => JSON.parse(await readFile(file, 'utf8')).selections;
      const sample = async () => {
        vi.advanceTimersByTime(2_000);
        await new Promise((resolve) => setTimeout(resolve, 100));
      };
      // Fallback Default, then a sibling's cached write drops it, then it returns.
      assoc(DEFAULT);
      await sample();
      assoc();
      await sample();
      assoc(DEFAULT);
      await sample();
      expect(Object.values(await saved())).toEqual([BETA]);
      // A real choice ends the suppression; switching back to Default is then saved.
      assoc(ALPHA);
      await sample();
      assoc(DEFAULT);
      await sibling.layout.prepareClose();
      await live.layout.prepareClose();
      expect(Object.values(await saved())).toEqual([DEFAULT]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not overwrite a saved selection when another editor dropped the association', async () => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'a' }, URL_A);
    await editorSelects(URL_A, ALPHA);
    await first.layout.prepareClose();
    first.layout.dispose();
    const fresh = new IDBFactory();
    const next = await open(file, { profile: 'p', workspace: 'a' }, URL_B, fresh);
    storage(fresh).set(ASSOC, '{"workspaces":{},"emptyWindows":{}}');
    await next.layout.prepareClose();
    expect(Object.values(JSON.parse(await readFile(file, 'utf8')).selections)).toEqual([ALPHA]);
  });

  it('records a switch back to the default profile', async () => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'a' }, URL_A);
    await editorSelects(URL_A, ALPHA);
    await first.layout.prepareClose();
    first.layout.dispose();
    const fresh = new IDBFactory();
    const next = await open(file, { profile: 'p', workspace: 'a' }, URL_B, fresh);
    await editorSelects(URL_B, DEFAULT, fresh);
    await next.layout.prepareClose();
    expect(Object.values(JSON.parse(await readFile(file, 'utf8')).selections)).toEqual([DEFAULT]);
  });

  it('leaves legacy unowned origin profiles untouched, unsaved, with a recovery diagnostic', async () => {
    const legacy = { [LIST]: definitions, [ASSOC]: JSON.stringify({ workspaces: { x: BETA } }) };
    for (const [k, v] of Object.entries(legacy)) storage().set(k, v);
    const file = path.join(tmp, 'layout.json');
    const { layout, log } = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
    await contents(`${GLOBAL}-${BETA}`, { [PINS]: pinsOf('terminal') });
    await layout.prepareClose();
    expect(Object.fromEntries(storage())).toEqual(legacy);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no proven Agent Hub owner'));
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved.definitions).toEqual({});
    expect(saved.selections).toEqual({});
    expect(JSON.stringify(saved.profiles)).not.toContain(BETA);
  });

  it.each([
    ['unknown fields', JSON.stringify([{ ...def(ALPHA, 'Alpha'), extra: 1 }])],
    [
      'an origin-bound location',
      JSON.stringify([
        { ...def(ALPHA, 'Alpha'), location: { $mid: 1, path: '/x', scheme: 'file' } },
      ]),
    ],
    ['malformed JSON', '[{'],
  ])('leaves an owned but corrupt profile list with %s untouched', async (_label, list) => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
    storage().set(LIST, list);
    await first.layout.prepareClose();
    first.layout.dispose();
    const log = vi.fn();
    const again = await open(file, { profile: 'p', workspace: 'w' }, URL_A, db, log);
    await again.layout.prepareClose();
    expect(storage().get(LIST)).toBe(list);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unchanged and not checkpointed'));
    expect(JSON.parse(await readFile(file, 'utf8')).definitions).toEqual({});
  });

  it.each(['[]', '{"workspaces":[]}', '{"workspaces":{"x":1}}'])(
    'leaves corrupt profile associations %s untouched with a recovery diagnostic',
    async (corrupt) => {
      const file = path.join(tmp, 'layout.json');
      const first = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
      await editorSelects(URL_A, BETA);
      await first.layout.prepareClose();
      first.layout.dispose();
      const fresh = new IDBFactory();
      const ls = storage(fresh);
      ls.set(OWNER, storage().get(OWNER)!);
      ls.set(ASSOC, corrupt);
      const before = Object.fromEntries(ls);
      const next = await open(file, { profile: 'p', workspace: 'w' }, URL_B, fresh);
      expect(Object.fromEntries(ls)).toEqual(before);
      expect(next.log).toHaveBeenCalledWith(
        expect.stringContaining('unknown profile associations; unchanged and not checkpointed'),
      );
      await next.layout.prepareClose();
      expect(Object.values(JSON.parse(await readFile(file, 'utf8')).selections)).toEqual([BETA]);
    },
  );

  it('keeps existing profiles on a proven origin over the checkpoint', async () => {
    const file = path.join(tmp, 'layout.json');
    const first = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
    await editorSelects(URL_A, BETA);
    await first.layout.prepareClose();
    first.layout.dispose();
    const only = JSON.stringify([def(ALPHA, 'Alpha')]);
    const fresh = new IDBFactory();
    storage(fresh).set(OWNER, storage().get(OWNER)!);
    storage(fresh).set(LIST, only);
    const next = await open(file, { profile: 'p', workspace: 'w' }, URL_B, fresh);
    expect(storage(fresh).get(LIST)).toBe(only);
    // Beta is not defined here, so its selection is not applied to this origin.
    expect(storage(fresh).get(ASSOC)).toBeUndefined();
    expect(next.log).toHaveBeenCalledWith(expect.stringContaining('no longer defined'));
  });

  describe('a profile created in a running editor', () => {
    const GAMMA = '-3f1a2b4c';
    const withGamma = JSON.stringify([def(ALPHA, 'Alpha'), def(GAMMA, 'Gamma')]);
    const upstream = JSON.stringify(
      [
        'workbench.panel.markers',
        'workbench.panel.output',
        'workbench.panel.repl',
        'terminal',
        '~remote.forwardedPortsContainer',
        'workbench.view.extension.agentHubCI',
      ].map((id, order) => ({ id, pinned: true, visible: true, order })),
    );
    const pinned = (text: unknown) =>
      (JSON.parse(text as string) as Array<{ id: string; pinned: boolean }>)
        .filter((p) => p.pinned)
        .map((p) => p.id);
    const exists = async (name: string, factory = db) =>
      (await factory.databases()).some((d) => d.name === name);
    /** What ah3 writes to localStorage when the user creates a profile. */
    const editorCreates = (list: string, factory = db) => storage(factory).set(LIST, list);

    it('gets the Agent Hub panel defaults before its first use and keeps later choices', async () => {
      const file = path.join(tmp, 'layout.json');
      const identity = { profile: 'p', workspace: 'w' };
      const first = await open(file, identity, URL_A);
      editorCreates(withGamma);
      expect(await exists(`${GLOBAL}-${GAMMA}`)).toBe(false);
      await first.layout.prepareClose();
      const values = await contents(`${GLOBAL}-${GAMMA}`);
      expect(pinned(values[PINS])).toEqual([
        'terminal',
        'workbench.panel.markers',
        'workbench.view.extension.agentHubCI',
      ]);
      expect(values[MARKER]).toBe('1');
      expect(values['agentHub.layout.owner.v1']).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.parse(values.__$__targetStorageMarker as string)).toMatchObject({
        [PINS]: 0,
        [MARKER]: 1,
      });
      first.layout.dispose();

      // The user restores Output in Gamma; switching and restarting keep it.
      const second = await open(file, identity, URL_A);
      const restored = JSON.parse(values[PINS] as string);
      restored.find((p: { id: string }) => p.id === 'workbench.panel.output').pinned = true;
      await contents(`${GLOBAL}-${GAMMA}`, { [PINS]: JSON.stringify(restored) });
      await editorSelects(URL_A, GAMMA);
      storage().set(LIST, withGamma);
      await second.layout.prepareClose();
      second.layout.dispose();
      const fresh = new IDBFactory();
      await open(file, identity, URL_B, fresh);
      expect(pinned((await contents(`${GLOBAL}-${GAMMA}`, undefined, fresh))[PINS])).toContain(
        'workbench.panel.output',
      );
    });

    it.each([
      ['a copied profile', pinsOf('workbench.panel.output')],
      ['the list ah3 writes on first use', upstream],
    ])(
      'leaves %s untouched when the editor created its database first',
      async (_label, existing) => {
        const file = path.join(tmp, 'layout.json');
        const first = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
        editorCreates(withGamma);
        await contents(`${GLOBAL}-${GAMMA}`, { [PINS]: existing, copied: 'keep' });
        await first.layout.prepareClose();
        const values = await contents(`${GLOBAL}-${GAMMA}`);
        expect(values[PINS]).toBe(existing);
        expect(values.copied).toBe('keep');
        expect(values[MARKER]).toBeUndefined();
        expect(await savedPins(file, GAMMA)).toBe(existing);
      },
    );

    it('does not create databases for a profile list this identity does not own', async () => {
      storage().set(LIST, withGamma);
      const file = path.join(tmp, 'layout.json');
      const first = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
      await first.layout.prepareClose();
      expect(await exists(`${GLOBAL}-${GAMMA}`)).toBe(false);
    });

    it('is seeded by a sibling bootstrap when its database is still absent', async () => {
      const file = path.join(tmp, 'layout.json');
      const store = createEditorLayouts(file, vi.fn());
      await open(file, { profile: 'p', workspace: 'a' }, URL_A, db, vi.fn(), store);
      editorCreates(withGamma);
      const sibling = await open(file, { profile: 'p', workspace: 'b' }, URL_B, db, vi.fn(), store);
      expect(sibling.p.executeJavaScript.mock.calls[0][0]).toContain('"profileWritable":false');
      expect(pinned((await contents(`${GLOBAL}-${GAMMA}`))[PINS])).toEqual([
        'terminal',
        'workbench.panel.markers',
        'workbench.view.extension.agentHubCI',
      ]);
    });

    it('restores the checkpoint instead of defaults for a known profile', async () => {
      storage().set(OWNER, 'profile');
      storage().set(LIST, withGamma);
      const custom = pinsOf('workbench.panel.output');
      const result = await vm.runInContext(
        `(${editorLayoutPage.toString()})(${JSON.stringify({
          op: 'read',
          url: URL_A,
          profileOwner: 'profile',
          workspaceOwner: 'workspace',
          saved: { [`global-${GAMMA}`]: { [PINS]: custom, [MARKER]: '1' } },
        })})`,
        context(),
      );
      expect((await contents(`${GLOBAL}-${GAMMA}`))[PINS]).toBe(custom);
      expect(result.records[`global-${GAMMA}`][PINS]).toBe(custom);
      // Alpha has no checkpoint, so it gets the defaults.
      expect(pinned((await contents(`${GLOBAL}-${ALPHA}`))[PINS])).toEqual([
        'terminal',
        'workbench.panel.markers',
        'workbench.view.extension.agentHubCI',
      ]);
    });

    it('is seeded as soon as the editor announces it, before the next sample', async () => {
      storage().set(OWNER, 'profile');
      storage().set(LIST, JSON.stringify([def(ALPHA, 'Alpha')]));
      await contents(`${GLOBAL}-${ALPHA}`, { [PINS]: pinsOf('terminal') });
      // One editor document: a channel of the same name receives the editor's post.
      const channels: Array<{ name: string; onmessage?: (e: { data: unknown }) => void }> = [];
      const editorDocument = vm.createContext({
        BroadcastChannel: class {
          onmessage?: (e: { data: unknown }) => void;
          constructor(readonly name: string) {
            channels.push(this);
          }
          postMessage() {}
          close() {}
        },
        localStorage: localStorageOf(),
        indexedDB: db,
        location: { origin: new URL(URL_A).origin },
        URL,
        setTimeout,
        clearTimeout,
      });
      const read = () =>
        vm.runInContext(
          `(${editorLayoutPage.toString()})(${JSON.stringify({ op: 'read', url: URL_A, profileOwner: 'profile', workspaceOwner: 'workspace', bootstrapDbs: [] })})`,
          editorDocument,
        );
      await read();
      await read();
      expect(channels.map((c) => c.name)).toEqual(['userDataProfiles.changes']);
      editorCreates(withGamma);
      channels[0].onmessage!({ data: { added: [def(GAMMA, 'Gamma')], removed: [], updated: [] } });
      await vi.waitFor(async () => expect(await exists(`${GLOBAL}-${GAMMA}`)).toBe(true));
      await vi.waitFor(async () =>
        expect((await contents(`${GLOBAL}-${GAMMA}`))[MARKER]).toBe('1'),
      );
      expect((await contents(`${GLOBAL}-${ALPHA}`))[PINS]).toBe(pinsOf('terminal'));
    });
  });

  it('reads a version 1 checkpoint and writes version 2 with profile state', async () => {
    const file = path.join(tmp, 'layout.json');
    await writeFile(file, JSON.stringify({ version: 1, profiles: {}, workspaces: {} }));
    const first = await open(file, { profile: 'p', workspace: 'w' }, URL_A);
    await editorSelects(URL_A, BETA);
    await first.layout.prepareClose();
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved.version).toBe(2);
    expect(Object.values(saved.definitions)).toEqual([definitions]);
    expect(Object.values(saved.selections)).toEqual([BETA]);
  });
});
