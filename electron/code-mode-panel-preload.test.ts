import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  CODE_MODE_ACTIVE_REF_CHANNEL,
  CODE_MODE_INSERT_CHANNEL,
  CODE_MODE_SEARCH_REFS_CHANNEL,
  CODE_MODE_OPEN_FILE_CHANNEL,
  CODE_MODE_PANEL_ALLOWED_CHANNEL,
} from './code-mode-panel.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');

type CodeModeApi = {
  openFile(p: unknown): unknown;
  onInsertIntoComposer(cb: (s: unknown) => void): () => void;
};

function run(allowed: boolean) {
  let api: Record<string, unknown> = {};
  const listeners = new Map<string, (event: unknown, data: unknown) => void>();
  const invoke = vi.fn(async () => ({ ok: true }));
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_k: string, v: Record<string, unknown>) => {
        api = v;
      },
    },
    ipcRenderer: {
      invoke,
      on: (channel: string, l: (event: unknown, data: unknown) => void) =>
        listeners.set(channel, l),
      send: vi.fn(),
      removeListener: vi.fn(),
      // Every other gate stays closed, so only the panel API is in question.
      sendSync: (channel: string) => (channel === CODE_MODE_PANEL_ALLOWED_CHANNEL ? allowed : null),
    },
  };
  new Function('require', 'process', src)(() => electron, { platform: 'darwin' });
  const emit = (data: unknown) => listeners.get(CODE_MODE_INSERT_CHANNEL)?.({}, data);
  return { api, invoke, emit, codeMode: api.codeMode as CodeModeApi | undefined };
}

describe('preload codeMode API', () => {
  it('is absent unless main says this page is a Code mode panel on its Hub', () => {
    expect('codeMode' in run(false).api).toBe(false);
    expect(run(true).codeMode).toBeDefined();
  });

  it('never exposes a token or port, only the panel methods', () => {
    expect(Object.keys(run(true).codeMode!).sort()).toEqual([
      'activeEditorRef',
      'onInsertIntoComposer',
      'openFile',
      'searchRefs',
    ]);
  });

  it('sends reference searches and active editor reads to main', () => {
    const { codeMode, invoke } = run(true);
    const api = codeMode as unknown as {
      searchRefs(p: unknown): unknown;
      activeEditorRef(): unknown;
    };
    void api.searchRefs({ query: 'ren', kind: 'all' });
    void api.activeEditorRef();
    expect(invoke).toHaveBeenCalledWith(CODE_MODE_SEARCH_REFS_CHANNEL, {
      query: 'ren',
      kind: 'all',
    });
    expect(invoke).toHaveBeenCalledWith(CODE_MODE_ACTIVE_REF_CHANNEL);
  });

  it('sends openFile to main', () => {
    const { codeMode, invoke } = run(true);
    void codeMode!.openFile({ path: 'src/a.ts', line: 3 });
    expect(invoke).toHaveBeenCalledWith(CODE_MODE_OPEN_FILE_CHANNEL, { path: 'src/a.ts', line: 3 });
  });

  it('holds a selection that arrives before the page subscribes, then delivers live ones', () => {
    const { codeMode, emit } = run(true);
    emit({ path: 'early.ts' });
    const got: unknown[] = [];
    const off = codeMode!.onInsertIntoComposer((s) => got.push(s));
    expect(got).toEqual([{ path: 'early.ts' }]);
    emit({ path: 'live.ts' });
    expect(got).toEqual([{ path: 'early.ts' }, { path: 'live.ts' }]);
    off();
    emit({ path: 'after.ts' });
    expect(got).toHaveLength(2);
  });
});
