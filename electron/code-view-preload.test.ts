import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import { SESSION_VIEWS } from './code-view-shortcuts.js';
import {
  CODE_VIEW_ACTIVE_REF_CHANNEL,
  CODE_VIEW_ALLOWED_CHANNEL,
  CODE_VIEW_CLOSE_CHANNEL,
  CODE_VIEW_EVENT,
  CODE_VIEW_OPEN_FILE_CHANNEL,
  CODE_VIEW_OPEN_IMAGE_CHANNEL,
  CODE_VIEW_RECT_CHANNEL,
  CODE_VIEW_SEARCH_REFS_CHANNEL,
  CODE_VIEW_SHOW_CHANNEL,
  CODE_VIEW_SNAPSHOT_CHANNEL,
  CODE_VIEW_STATE_CHANNEL,
  CODE_VIEW_STATE_EVENT,
} from './code-view-host.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

type Listener = (event: unknown, data: unknown) => void;

function run(allowed: boolean, legacyWidth: number | null = null) {
  let api: Record<string, any> = {};
  const listeners = new Map<string, Listener[]>();
  const invoke = vi.fn(async () => ({ ok: true }));
  const send = vi.fn();
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_k: string, v: Record<string, unknown>) => {
        api = v;
      },
    },
    ipcRenderer: {
      invoke,
      send,
      on: (channel: string, l: Listener) =>
        listeners.set(channel, [...(listeners.get(channel) ?? []), l]),
      removeListener: (channel: string, l: Listener) =>
        listeners.set(
          channel,
          (listeners.get(channel) ?? []).filter((x) => x !== l),
        ),
      // Every other gate stays closed, so only the Code view API is in question.
      sendSync: (channel: string) =>
        channel === CODE_VIEW_ALLOWED_CHANNEL
          ? allowed
          : channel === 'code-view:legacy-chat-width'
            ? legacyWidth
            : null,
    },
  };
  new Function('require', 'process', src)(() => electron, { platform: 'darwin' });
  const emit = (channel: string, data: unknown) => {
    for (const l of listeners.get(channel) ?? []) l({}, data);
  };
  return { api, codeView: api.codeView, invoke, send, emit };
}

describe('preload codeView API', () => {
  it('is present only where main allows it', () => {
    expect('codeView' in run(false).api).toBe(false);
    expect(Object.keys(run(true).codeView).sort()).toEqual([
      'activeEditorRef',
      'automation',
      'chatLayoutMigrated',
      'close',
      'confirmPageFocus',
      'files',
      'getState',
      'legacyChatWidth',
      'onEditorState',
      'onFilesChanged',
      'onFocusPanelTab',
      'onInsertIntoComposer',
      'onPaneFocus',
      'onState',
      'onToggleChat',
      'openFile',
      'openImage',
      'openUrl',
      'searchRefs',
      'setOverlayHidden',
      'setRect',
      'setShortcutsBlocked',
      'show',
      'showAgentBrowser',
      'showBrowser',
      'showChanges',
      'snapshot',
    ]);
  });

  it('sends its calls to main on the Code view channels', () => {
    const { codeView, invoke, send } = run(true);
    const ref = { hubUrl: 'https://hub.example.com', projectId: 'p', sessionId: 's' };
    void codeView.show(ref);
    codeView.setRect({ x: 1, y: 2, width: 3, height: 4 });
    codeView.setRect(null);
    void codeView.close(ref);
    void codeView.getState();
    void codeView.snapshot();
    codeView.confirmPageFocus();
    expect(send).toHaveBeenCalledWith('code-view:confirm-page-focus');
    void codeView.setOverlayHidden(true);
    void codeView.setOverlayHidden(false);
    expect(invoke).toHaveBeenCalledWith('code-view:overlay', true);
    expect(invoke).toHaveBeenCalledWith('code-view:overlay', false);
    void codeView.openFile({ ...ref, path: 'src/a.ts', line: 3 });
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_OPEN_FILE_CHANNEL, {
      ...ref,
      path: 'src/a.ts',
      line: 3,
    });
    const bytes = new ArrayBuffer(4);
    void codeView.openImage({ ...ref, name: 'shot.png', contentType: 'image/png', bytes });
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_OPEN_IMAGE_CHANNEL, {
      ...ref,
      name: 'shot.png',
      contentType: 'image/png',
      bytes,
    });
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_SHOW_CHANNEL, ref);
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_CLOSE_CHANNEL, ref);
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_STATE_CHANNEL);
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_SNAPSHOT_CHANNEL);
    expect(send).toHaveBeenCalledWith(CODE_VIEW_RECT_CHANNEL, { x: 1, y: 2, width: 3, height: 4 });
    expect(send).toHaveBeenCalledWith(CODE_VIEW_RECT_CHANNEL, null);
  });

  it('sends the composer reference searches with their session to main', () => {
    const { codeView, invoke } = run(true);
    const ref = { hubUrl: 'https://hub.example.com', projectId: 'p', sessionId: 's' };
    void codeView.searchRefs({ ...ref, query: 'ren', kind: 'all' });
    void codeView.activeEditorRef(ref);
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_SEARCH_REFS_CHANNEL, {
      ...ref,
      query: 'ren',
      kind: 'all',
    });
    expect(invoke).toHaveBeenCalledWith(CODE_VIEW_ACTIVE_REF_CHANNEL, ref);
  });

  it('delivers state and editor events, holding inserts until the page subscribes', () => {
    const { codeView, emit } = run(true);
    const insert = { type: 'insertIntoComposer', sessionId: 's', insert: { prompt: 'hi' } };
    emit(CODE_VIEW_EVENT, insert);
    const inserts: unknown[] = [];
    const off = codeView.onInsertIntoComposer((e: unknown) => inserts.push(e));
    expect(inserts).toEqual([insert]);
    const tabs: unknown[] = [];
    codeView.onFocusPanelTab((e: unknown) => tabs.push(e));
    emit(CODE_VIEW_EVENT, { type: 'focusPanelTab', sessionId: 's', tab: 'board' });
    emit(CODE_VIEW_EVENT, { type: 'unknown' });
    expect(tabs).toEqual([{ type: 'focusPanelTab', sessionId: 's', tab: 'board' }]);
    off();
    emit(CODE_VIEW_EVENT, insert);
    expect(inserts).toHaveLength(1);
    const states: unknown[] = [];
    const stop = codeView.onState((s: unknown) => states.push(s));
    emit(CODE_VIEW_STATE_EVENT, { shown: null, visible: false, loaded: [] });
    stop();
    emit(CODE_VIEW_STATE_EVENT, { shown: null, visible: false, loaded: [] });
    expect(states).toHaveLength(1);
  });
});

it('carries shortcut blocking, pane focus and session view requests through preload', () => {
  const { api, codeView, send, emit } = run(true);
  codeView.setShortcutsBlocked(true);
  expect(send).toHaveBeenCalledWith('code-view:shortcuts-blocked', true);
  const pane = vi.fn();
  const view = vi.fn();
  const offPane = codeView.onPaneFocus(pane);
  const offView = api.onSessionViewRequest(view);
  const payload = { sessionId: 's', hubUrl: 'https://hub.example.com', pane: 'panel' };
  emit('code-view:pane-focus', payload);
  emit('menu:session-view', 'wiki');
  emit('menu:session-view', 'untrusted-value');
  expect(pane).toHaveBeenCalledWith(payload);
  expect(view).toHaveBeenCalledExactlyOnceWith('wiki');
  offPane();
  offView();
  emit('code-view:pane-focus', payload);
  emit('menu:session-view', 'code');
  expect(pane).toHaveBeenCalledTimes(1);
  expect(view).toHaveBeenCalledTimes(1);
});

it('delivers every view the main-window menu and keys send', () => {
  const { api, emit } = run(true);
  const view = vi.fn();
  const off = api.onSessionViewRequest(view);
  for (const v of SESSION_VIEWS) emit('menu:session-view', v);
  expect(view.mock.calls.flat()).toEqual([...SESSION_VIEWS]);
  off();
});

it('subscribes before advertising hosted open support and withdraws it on cleanup', () => {
  const { api, emit, send } = run(true);
  const receive = vi.fn();
  const off = api.onOpenCodeViewRequest(receive);
  expect(send).toHaveBeenCalledWith('code-view:open-ready', true);
  const target = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
  emit('code-view:open-request', target);
  expect(receive).toHaveBeenCalledWith(target);
  off();
  expect(send).toHaveBeenLastCalledWith('code-view:open-ready', false);
  emit('code-view:open-request', target);
  expect(receive).toHaveBeenCalledOnce();
});

it('forwards scoped Files operations and removes both live subscriptions', async () => {
  const { codeView, invoke, emit } = run(true);
  const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
  await codeView.files({ ...ref, op: 'list', path: 'src' });
  expect(invoke).toHaveBeenCalledWith('code-view:files', { ...ref, op: 'list', path: 'src' });
  for (const [method, channel] of [
    ['onFilesChanged', 'code-view:files-changed'],
    ['onEditorState', 'code-view:editor-state'],
  ]) {
    const listener = vi.fn();
    const off = codeView[method](listener);
    emit(channel, ref);
    expect(listener).toHaveBeenCalledWith(ref);
    off();
    emit(channel, ref);
    expect(listener).toHaveBeenCalledTimes(1);
  }
});

it('scopes automation reads and Stop requests through the trusted Code view API', async () => {
  const { codeView, invoke } = run(true);
  const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
  await codeView.automation(ref);
  expect(invoke).toHaveBeenLastCalledWith('code-view:automation', ref);
  await codeView.automation({ ...ref, stop: true });
  expect(invoke).toHaveBeenLastCalledWith('code-view:automation', { ...ref, stop: true });
});

it('exposes only the hosted migration and acknowledges persisted chat layout', () => {
  const { api, codeView, send } = run(true, 512);
  expect(api.codeMode).toBeUndefined();
  expect(codeView.legacyChatWidth).toBe(512);
  codeView.chatLayoutMigrated();
  expect(send).toHaveBeenCalledWith('code-view:chat-layout-migrated');
  expect(run(false, 512).api.codeView).toBeUndefined();
});
