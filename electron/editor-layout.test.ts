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
function context(factory = db, origin = new URL(URL_A).origin) {
  return vm.createContext({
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
