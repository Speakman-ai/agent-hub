import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FilesTree from './FilesTree';
import { ancestorFolders, visibleFiles, readFilesSplit, saveFilesSplit } from './filesTreeModel';
import type { CodeViewApi, CodeViewSessionRef } from './codeViewModel';
import type { CodeFileEntry, CodeEditorState } from '@shared/codeViewFiles';

const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's1' };
const entry = (path: string, directory = false): CodeFileEntry => ({
  path,
  name: path.split('/').at(-1)!,
  directory,
  exists: true,
  ignored: false,
  status: null,
});
function setup() {
  let editor: (event: CodeViewSessionRef & { state: CodeEditorState }) => void = () => {};
  let changed: (event: CodeViewSessionRef) => void = () => {};
  const files = vi.fn(async (req) =>
    req.op === 'list'
      ? {
          ok: true,
          entries: req.path === '' ? [entry('src', true), entry('a.ts')] : [entry('src/nested.ts')],
          changes: 2,
        }
      : { ok: true },
  );
  const api = {
    getState: vi.fn(async () => ({
      shown: { ...ref, status: { state: 'ready' as const } },
      loaded: [{ ...ref, status: { state: 'ready' as const } }],
      visible: true,
    })),
    onState: vi.fn(() => () => {}),
    files,
    onFilesChanged: vi.fn((cb) => {
      changed = cb;
      return vi.fn();
    }),
    onEditorState: vi.fn((cb) => {
      editor = cb;
      return vi.fn();
    }),
    openFile: vi.fn(async () => ({ ok: true })),
  } as unknown as CodeViewApi;
  return {
    api,
    files,
    editor: (s: CodeEditorState, session = ref) => act(() => editor({ ...session, state: s })),
    changed: (session = ref) => act(() => changed(session)),
  };
}
const state = {
  path: 'src/nested.ts',
  dirty: true,
  line: 2,
  column: 4,
  language: 'typescript',
  problems: 1,
};
afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('keeps nested entries lazy and models expansion and saved split bounds', () => {
  const children = new Map([
    ['', [entry('src', true)]],
    ['src', [entry('src/file')]],
  ]);
  expect(visibleFiles(children, new Set()).map((r) => r.path)).toEqual(['src']);
  expect(visibleFiles(children, new Set(['src'])).map((r) => r.depth)).toEqual([1, 2]);
  expect(ancestorFolders('a/b/c')).toEqual(['a', 'a/b']);
  expect(readFilesSplit()).toBe(50);
  expect(saveFilesSplit(90)).toBe(80);
  expect(readFilesSplit()).toBe(80);
});
it('loads folders on expansion, previews a click and pins a double click', async () => {
  const { api, files } = setup();
  render(<FilesTree api={api} session={ref} />);
  await screen.findByText('a.ts');
  expect(files).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'list', path: 'src' }));
  fireEvent.click(screen.getByText('src'));
  await screen.findByText('nested.ts');
  fireEvent.click(screen.getByText('a.ts'));
  fireEvent.doubleClick(screen.getByText('a.ts'));
  expect(api.openFile).toHaveBeenCalledWith({ ...ref, path: 'a.ts', preview: true });
  expect(api.openFile).toHaveBeenCalledWith({ ...ref, path: 'a.ts', preview: false });
});
it('reveals the active dirty file and ignores other Hub, project and session events', async () => {
  const s = setup();
  render(<FilesTree api={s.api} session={ref} />);
  await screen.findByText('a.ts');
  s.editor(state, { ...ref, sessionId: 'background' });
  s.editor(state, { ...ref, projectId: 'other' });
  s.editor(state, { ...ref, hubUrl: 'https://other.test' });
  expect(screen.queryByText('nested.ts')).toBeNull();
  s.editor(state);
  await screen.findByText('nested.ts');
  expect(screen.getByLabelText('Unsaved changes')).toBeTruthy();
  expect(
    screen.getByText('nested.ts').closest('[role="treeitem"]')?.getAttribute('aria-selected'),
  ).toBe('true');
  s.changed();
  await waitFor(() =>
    expect(
      s.files.mock.calls.filter(([req]) => req.op === 'list' && req.path === 'src').length,
    ).toBeGreaterThan(1),
  );
});
it('drops late directory reads after switching sessions and unsubscribes the previous watcher', async () => {
  const a = setup();
  const b = setup();
  const next = { ...ref, sessionId: 's2' };
  let resolve!: (value: unknown) => void;
  a.files.mockImplementation(async (req) =>
    req.op === 'list'
      ? ((await new Promise<unknown>((r) => {
          resolve = r;
        })) as never)
      : ({ ok: true } as never),
  );
  const view = render(<FilesTree api={a.api} session={ref} />);
  await waitFor(() => expect(resolve).toBeTypeOf('function'));
  b.api.getState = vi.fn(async () => ({
    shown: { ...next, status: { state: 'ready' as const } },
    visible: true,
    loaded: [{ ...next, status: { state: 'ready' as const } }],
  }));
  view.rerender(<FilesTree api={b.api} session={next} />);
  await screen.findByText('a.ts');
  await act(async () => resolve({ ok: true, entries: [entry('wrong-session')] }));
  expect(screen.queryByText('wrong-session')).toBeNull();
  expect(a.files).toHaveBeenCalledWith({ ...ref, op: 'unwatch' });
});
it('supports keyboard navigation, rename and confirmed trash with popup ownership', async () => {
  const s = setup();
  render(<FilesTree api={s.api} session={ref} />);
  await screen.findByText('a.ts');
  const tree = screen.getByRole('tree');
  fireEvent.keyDown(tree, { key: 'End' });
  fireEvent.keyDown(tree, { key: 'F2' });
  expect(screen.getByRole('dialog').hasAttribute('data-workbench-overlay')).toBe(true);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'renamed.ts' } });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() =>
    expect(s.files).toHaveBeenCalledWith({
      ...ref,
      op: 'rename',
      path: 'a.ts',
      destination: 'renamed.ts',
    }),
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.keyDown(tree, { key: 'Delete' });
  expect(s.files).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'trash' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }));
  await waitFor(() =>
    expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'trash', path: 'a.ts', confirmed: true }),
  );
});
it('opens and closes editor views through the same scoped bridge', async () => {
  const s = setup();
  render(<FilesTree api={s.api} session={ref} />);
  await screen.findByText('a.ts');
  fireEvent.click(screen.getByLabelText('Source Control (2)'));
  await waitFor(() =>
    expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'sidebar', view: 'scm', visible: true }),
  );
  fireEvent.click(screen.getByLabelText('Source Control (2)'));
  await waitFor(() =>
    expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'sidebar', view: 'scm', visible: false }),
  );
});

it('allows menu and keyboard operations on an existing folder decorated with a deleted child', async () => {
  const s = setup();
  s.files.mockImplementation(async (req) =>
    req.op === 'list'
      ? { ok: true, entries: [{ ...entry('src', true), status: 'D' as const }], changes: 1 }
      : { ok: true },
  );
  render(<FilesTree api={s.api} session={ref} />);
  const folder = await screen.findByText('src');
  fireEvent.contextMenu(folder);
  for (const name of [
    'Rename',
    'Delete…',
    'Reveal in File Manager',
    'Copy Path',
    'Copy Relative Path',
  ]) {
    expect((screen.getByRole('menuitem', { name }) as HTMLButtonElement).disabled).toBe(false);
  }
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  fireEvent.keyDown(screen.getByRole('tree'), { key: 'F2' });
  expect(screen.getByLabelText('Name')).toBeTruthy();
  fireEvent.click(screen.getByText('Cancel'));
  fireEvent.keyDown(screen.getByRole('tree'), { key: 'Delete' });
  expect(screen.getByRole('dialog', { name: 'Move to Trash' })).toBeTruthy();
});
it('keeps path copying available for missing entries while disabling physical operations', async () => {
  const s = setup();
  s.files.mockImplementation(async (req) =>
    req.op === 'list'
      ? {
          ok: true,
          entries: [{ ...entry('gone'), exists: false, status: 'D' as const }],
          changes: 1,
        }
      : { ok: true },
  );
  render(<FilesTree api={s.api} session={ref} />);
  fireEvent.contextMenu(await screen.findByText('gone'));
  expect((screen.getByRole('menuitem', { name: 'Rename' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(
    (screen.getByRole('menuitem', { name: 'Copy Relative Path' }) as HTMLButtonElement).disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Relative Path' }));
  await waitFor(() =>
    expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'copyRelativePath', path: 'gone' }),
  );
});

it('refreshes a directory invalidated while its first read is still in flight', async () => {
  const s = setup();
  let finish!: (value: never) => void;
  let reads = 0;
  s.files.mockImplementation(async (req) => {
    if (req.op !== 'list') return { ok: true };
    if (++reads === 1)
      return new Promise<never>((resolve) => {
        finish = resolve;
      });
    return { ok: true, entries: [entry('latest.ts')], changes: 0 };
  });
  render(<FilesTree api={s.api} session={ref} />);
  await waitFor(() => expect(reads).toBe(1));
  s.changed();
  await screen.findByText('latest.ts');
  await act(async () => finish({ ok: true, entries: [entry('stale.ts')] } as never));
  expect(screen.queryByText('stale.ts')).toBeNull();
});

it.each(['rail rename', 'rail trash', 'terminal rename', 'terminal trash', 'replace with file'])(
  'retires an expanded folder and descendants after %s, including on later changes',
  async (operation) => {
    const s = setup();
    const listings = new Map<string, CodeFileEntry[]>([
      ['', [entry('src', true)]],
      ['src', [entry('src/sub', true)]],
      ['src/sub', [entry('src/sub/old.ts')]],
    ]);
    const remove = () => {
      listings.set(
        '',
        operation.includes('rename')
          ? [entry('renamed', true)]
          : operation === 'replace with file'
            ? [entry('src')]
            : [],
      );
      listings.delete('src');
      listings.delete('src/sub');
    };
    s.files.mockImplementation(async (req) => {
      if (req.op === 'rename' || req.op === 'trash') remove();
      if (req.op !== 'list') return { ok: true };
      return (
        listings.get(req.path)
          ? { ok: true, entries: listings.get(req.path), changes: 0 }
          : { ok: false, error: `Missing directory: ${req.path}` }
      ) as never;
    });
    render(<FilesTree api={s.api} session={ref} />);
    fireEvent.click(await screen.findByText('src'));
    fireEvent.click(await screen.findByText('sub'));
    await screen.findByText('old.ts');
    s.files.mockClear();
    if (operation.startsWith('rail')) {
      fireEvent.contextMenu(screen.getByText('src'));
      fireEvent.click(
        screen.getByRole('menuitem', { name: operation.endsWith('rename') ? 'Rename' : 'Delete…' }),
      );
      if (operation.endsWith('rename')) {
        fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'renamed' } });
        fireEvent.click(screen.getByText('Save'));
      } else fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } else {
      remove();
      s.changed();
    }
    await waitFor(() => expect(screen.queryByText('old.ts')).toBeNull());
    listings.get('')!.push(entry('later.ts'));
    s.changed();
    await screen.findByText('later.ts');
    s.editor({ ...state, path: 'src/sub/old.ts' });
    expect(
      s.files.mock.calls.filter(([req]) => req.op === 'list').map(([req]) => req.path),
    ).not.toContain('src');
    expect(
      s.files.mock.calls.filter(([req]) => req.op === 'list').map(([req]) => req.path),
    ).not.toContain('src/sub');
    expect(screen.queryByText(/Missing directory/)).toBeNull();
  },
);

it.each(['resolve', 'reject'])('ignores a retired folder read that later %ss', async (outcome) => {
  const s = setup();
  let finish!: (value: never) => void;
  let fail!: (reason: Error) => void;
  let removed = false;
  s.files.mockImplementation(async (req) => {
    if (req.op !== 'list') return { ok: true };
    if (req.path === '')
      return {
        ok: true,
        entries: removed ? [entry('later.ts')] : [entry('src', true)],
        changes: 0,
      };
    return new Promise<never>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  });
  render(<FilesTree api={s.api} session={ref} />);
  fireEvent.click(await screen.findByText('src'));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  removed = true;
  s.changed();
  await screen.findByText('later.ts');
  await act(async () => {
    if (outcome === 'resolve') finish({ ok: false, error: 'Missing directory: src' } as never);
    else fail(new Error('Missing directory: src'));
  });
  expect(screen.queryByText(/Missing directory/)).toBeNull();
  s.files.mockClear();
  s.changed();
  await waitFor(() => expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'list', path: '' }));
  expect(s.files).not.toHaveBeenCalledWith({ ...ref, op: 'list', path: 'src' });
});

it('recovers directory read errors and retains virtual deleted folders until their parent retires them', async () => {
  const s = setup();
  let broken = true;
  let gone = false;
  s.files.mockImplementation(async (req) => {
    if (req.op !== 'list') return { ok: true };
    if (req.path === '')
      return {
        ok: true,
        entries: gone ? [] : [{ ...entry('src', true), exists: false, status: 'D' as const }],
        changes: 1,
      };
    if (broken) return { ok: false, error: 'Temporary read failure' } as never;
    return {
      ok: true,
      entries: [{ ...entry('src/deleted.ts'), exists: false, status: 'D' as const }],
      changes: 1,
    };
  });
  render(<FilesTree api={s.api} session={ref} />);
  fireEvent.click(await screen.findByText('src'));
  await screen.findByText('Temporary read failure');
  broken = false;
  s.changed();
  await screen.findByText('deleted.ts');
  expect(screen.queryByText('Temporary read failure')).toBeNull();
  broken = true;
  s.changed();
  await screen.findByText('Temporary read failure');
  gone = true;
  s.files.mockClear();
  s.changed();
  await waitFor(() => expect(screen.queryByText('src')).toBeNull());
  expect(screen.queryByText('Temporary read failure')).toBeNull();
  expect(s.files).not.toHaveBeenCalledWith({ ...ref, op: 'list', path: 'src' });
});

it('does not resurrect a retired read when a directory with the same path is recreated', async () => {
  const s = setup();
  let finish!: (value: never) => void;
  let present = true;
  let pending = true;
  s.files.mockImplementation(async (req) => {
    if (req.op !== 'list') return { ok: true };
    if (req.path === '')
      return { ok: true, entries: present ? [entry('src', true)] : [], changes: 0 };
    if (pending)
      return new Promise<never>((resolve) => {
        finish = resolve;
      });
    return { ok: true, entries: [entry('src/new.ts')], changes: 0 };
  });
  render(<FilesTree api={s.api} session={ref} />);
  fireEvent.click(await screen.findByText('src'));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  present = false;
  s.changed();
  await waitFor(() => expect(screen.queryByText('src')).toBeNull());
  present = true;
  pending = false;
  s.changed();
  fireEvent.click(await screen.findByText('src'));
  await screen.findByText('new.ts');
  await act(async () => finish({ ok: true, entries: [entry('src/stale.ts')] } as never));
  expect(screen.queryByText('stale.ts')).toBeNull();
  expect(screen.getByText('new.ts')).toBeTruthy();
});

it('does not hide another directory read error when a sibling refresh succeeds', async () => {
  const s = setup();
  let broken = false;
  s.files.mockImplementation(async (req) => {
    if (req.op !== 'list') return { ok: true };
    if (req.path === '')
      return { ok: true, entries: [entry('bad', true), entry('good', true)], changes: 0 };
    if (req.path === 'bad' && broken) return { ok: false, error: 'Cannot read bad' } as never;
    return { ok: true, entries: [entry(`${req.path}/child.ts`)], changes: 0 };
  });
  render(<FilesTree api={s.api} session={ref} />);
  fireEvent.click(await screen.findByText('bad'));
  await screen.findByText('child.ts');
  broken = true;
  s.changed();
  await screen.findByText('Cannot read bad');
  fireEvent.click(screen.getByText('good'));
  await waitFor(() => expect(screen.getAllByText('child.ts')).toHaveLength(2));
  expect(screen.getByText('Cannot read bad')).toBeTruthy();
});

it('reveals newly created ancestors before a watch event without letting an older reveal steal selection', async () => {
  const s = setup();
  let created = false;
  let finish!: (value: never) => void;
  s.files.mockImplementation(async (req) => {
    if (req.op !== 'list') return { ok: true };
    if (req.path === '')
      return {
        ok: true,
        entries: created ? [entry('src', true), entry('current.ts')] : [entry('current.ts')],
        changes: 0,
      };
    return new Promise<never>((resolve) => {
      finish = resolve;
    });
  });
  render(<FilesTree api={s.api} session={ref} />);
  await screen.findByText('current.ts');
  created = true;
  s.editor(state);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  s.editor({ ...state, path: 'current.ts' });
  await act(async () => finish({ ok: true, entries: [entry('src/nested.ts')] } as never));
  expect(
    screen.getByText('current.ts').closest('[role="treeitem"]')?.getAttribute('aria-selected'),
  ).toBe('true');
  s.editor(state);
  await screen.findByText('nested.ts');
});

it('portals only the registered menu box and dismisses it on an outside click', async () => {
  const s = setup();
  render(<FilesTree api={s.api} session={ref} />);
  fireEvent.contextMenu(await screen.findByText('a.ts'));
  const menu = screen.getByRole('menu');
  expect(menu.parentElement).toBe(document.body);
  expect(menu.hasAttribute('data-workbench-overlay')).toBe(true);
  fireEvent.mouseDown(screen.getByRole('menuitem', { name: 'Rename' }));
  expect(screen.getByRole('menu')).toBe(menu);
  fireEvent.mouseDown(screen.getByRole('tree'));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('tree'));
});

it('scrolls the active file after a same-path editor event expands its cached collapsed folder', async () => {
  const s = setup();
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  const scrolled: string[] = [];
  const scrollIntoView = vi.fn(function (this: HTMLElement) {
    // Record only attached rows, so scrolling before expansion cannot pass.
    if (this.isConnected) scrolled.push(this.dataset.filePath!);
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoView,
  });
  try {
    render(<FilesTree api={s.api} session={ref} />);
    await screen.findByText('a.ts');
    s.editor(state);
    await screen.findByText('nested.ts');
    fireEvent.click(screen.getByText('src'));
    expect(screen.queryByText('nested.ts')).toBeNull();
    const tree = screen.getByRole('tree');
    tree.scrollTop = 500;
    s.files.mockClear();
    scrollIntoView.mockClear();
    scrolled.length = 0;

    s.editor({ ...state, line: 3 });
    await screen.findByText('nested.ts');
    await waitFor(() => expect(scrolled).toEqual(['src/nested.ts']));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    expect(s.files).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'list' }));

    // Cursor changes on an already expanded cached folder also reveal the row.
    scrolled.length = 0;
    s.editor({ ...state, line: 4 });
    await waitFor(() => expect(scrolled).toEqual(['src/nested.ts']));
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});

it.each(
  ['constructor', 'toString', '__proto__'].flatMap((folder) =>
    ['expand', 'reveal'].map((action) => ({ folder, action })),
  ),
)(
  'loads and refreshes $folder via $action without inheriting object properties',
  async ({ folder, action }) => {
    const s = setup();
    const nested = `${folder}/nested`;
    const file = `${nested}/file.ts`;
    let finish!: (value: never) => void;
    let firstRead = true;
    let removed = false;
    let failed = false;
    s.files.mockImplementation(async (req) => {
      if (req.op !== 'list') return { ok: true };
      if (req.path === '')
        return {
          ok: true,
          entries: removed ? [entry('later.ts')] : [entry(folder, true)],
          changes: 0,
        };
      if (req.path === folder) {
        if (firstRead) {
          firstRead = false;
          return new Promise<never>((resolve) => {
            finish = resolve;
          });
        }
        if (failed) return { ok: false, error: 'Directory temporarily unavailable' } as never;
        return { ok: true, entries: [entry(nested, true)], changes: 0 };
      }
      return { ok: true, entries: [entry(file)], changes: 0 };
    });
    render(<FilesTree api={s.api} session={ref} />);
    const row = await screen.findByText(folder);
    if (action === 'expand') fireEvent.click(row);
    else s.editor({ ...state, path: file });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    // The expanded tree must remain renderable while this key has no cached listing.
    expect(screen.getByRole('tree')).toBeTruthy();
    expect(screen.queryByText('file.ts')).toBeNull();
    await act(async () => finish({ ok: true, entries: [entry(nested, true)] } as never));
    if (action === 'expand') fireEvent.click(await screen.findByText('nested'));
    await screen.findByText('file.ts');
    expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'list', path: folder });
    expect(s.files).toHaveBeenCalledWith({ ...ref, op: 'list', path: nested });

    failed = true;
    s.changed();
    await screen.findByText('Directory temporarily unavailable');
    failed = false;
    s.changed();
    await waitFor(() => expect(screen.queryByText('Directory temporarily unavailable')).toBeNull());
    removed = true;
    s.changed();
    await screen.findByText('later.ts');
    expect(screen.queryByText(folder)).toBeNull();
    s.files.mockClear();
    s.changed();
    await act(async () => {});
    expect(s.files).not.toHaveBeenCalledWith({ ...ref, op: 'list', path: folder });
    expect(s.files).not.toHaveBeenCalledWith({ ...ref, op: 'list', path: nested });
  },
);
