import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../utils/connection', () => ({
  getApiBase: () => '/api',
  getAuthHeaders: () => ({}),
}));
vi.mock('@git-diff-view/react', async (importActual) => ({
  highlighter: (await importActual<typeof import('@git-diff-view/react')>()).highlighter,
  DiffView: ({ data, diffViewMode }: { data: { hunks: string[] }; diffViewMode: number }) => (
    <div data-testid="diff-view" data-mode={diffViewMode}>
      {data.hunks[0]}
    </div>
  ),
  DiffModeEnum: { Split: 3, Unified: 4 },
}));
vi.mock('@git-diff-view/react/styles/diff-view.css', () => ({}));

import WebDiffView, { FileEditor } from './WebDiffView';
import { resetDrafts, writeDraft } from './webCodeDrafts';

type Answer = { status?: number; body: unknown };
let route: (url: string, init?: RequestInit) => Answer | Promise<Answer>;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const { status = 200, body } = await route(String(url), init);
  return new Response(JSON.stringify(body), { status });
});

const SUMMARY = {
  diffBase: 'branch',
  baseBranch: 'main',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  branch: 'session',
  dirty: true,
  truncated: false,
  files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, binary: false }],
};

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  resetDrafts();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows the changes, the first diff, and toggles side by side and inline', async () => {
  route = (url) => {
    if (url.endsWith('/changes')) return { body: SUMMARY };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    if (url.includes('/changes/diff?file=src%2Fa.ts')) {
      return {
        body: {
          path: 'src/a.ts',
          binary: false,
          tooLarge: false,
          unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n',
        },
      };
    }
    if (url.includes('/files')) return { body: { path: '', entries: [], truncated: false } };
    throw new Error(url);
  };
  render(<WebDiffView sessionId="s1" onClose={() => {}} />);
  const diff = await screen.findByTestId('diff-view');
  expect(diff.textContent).toContain('+b');
  expect(diff.getAttribute('data-mode')).toBe('3');
  fireEvent.click(screen.getByTestId('web-diff-mode'));
  expect(screen.getByTestId('diff-view').getAttribute('data-mode')).toBe('4');
  expect(screen.getByTestId('changes-base').textContent).toBe('vs main');
});

it('shows a placeholder for a binary diff', async () => {
  route = (url) => {
    if (url.endsWith('/changes')) return { body: SUMMARY };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    if (url.includes('/changes/diff')) {
      return { body: { path: 'src/a.ts', binary: true, tooLarge: false, unifiedDiff: '' } };
    }
    return { body: { entries: [] } };
  };
  render(<WebDiffView sessionId="s1" onClose={() => {}} />);
  expect(await screen.findByText(/Binary file/)).toBeTruthy();
  expect(screen.queryByTestId('diff-view')).toBeNull();
});

function editorRoute(onPut: (body: { content: string; version: string }) => Answer) {
  return (url: string, init?: RequestInit): Answer => {
    if (init?.method === 'PUT') return onPut(JSON.parse(String(init.body)));
    if (url.includes('/file?path=src%2Fa.ts')) {
      return {
        body: {
          path: 'src/a.ts',
          size: 2,
          tooLarge: false,
          binary: false,
          version: 'v1',
          content: 'a\n',
        },
      };
    }
    throw new Error(url);
  };
}

it('saves with the version it read', async () => {
  const puts: unknown[] = [];
  route = editorRoute((body) => {
    puts.push(body);
    return { body: { path: 'src/a.ts', version: 'v2', size: 2 } };
  });
  const onSaved = vi.fn();
  render(
    <FileEditor
      sessionId="s1"
      path="src/a.ts"
      reloadToken={0}
      onSaved={onSaved}
      onClose={() => {}}
    />,
  );
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'b\n' } });
  fireEvent.click(screen.getByTestId('web-file-save'));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(puts).toEqual([{ path: 'src/a.ts', content: 'b\n', version: 'v1' }]);
  expect(screen.getByRole('status').textContent).toBe('Saved');
});

it('colors the file being edited by its language and recolors as it is typed', async () => {
  route = editorRoute(() => ({ body: {} }));
  render(
    <FileEditor
      sessionId="s1"
      path="src/a.ts"
      reloadToken={0}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'const x = "hi";\n' } });
  const colored = screen.getByTestId('code-editor-highlight');
  expect(colored.querySelector('.hljs-keyword')?.textContent).toBe('const');
  expect(colored.querySelector('.hljs-string')?.textContent).toBe('"hi"');
  expect(colored.textContent).toBe('const x = "hi";\n\n');
});

it('explains a save refused for a running background shell and keeps the edits', async () => {
  route = (url, init) =>
    init?.method === 'PUT'
      ? {
          status: 409,
          body: {
            error: 'background_shell_running',
            message:
              'A background shell the agent started is still running in this folder and may be writing files.',
          },
        }
      : editorRoute(() => ({ body: {} }))(url, init);
  const onSaved = vi.fn();
  render(
    <FileEditor
      sessionId="s1"
      path="src/a.ts"
      reloadToken={0}
      onSaved={onSaved}
      onClose={() => {}}
    />,
  );
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'mine\n' } });
  fireEvent.click(screen.getByTestId('web-file-save'));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(/Not saved: A background shell the agent started/);
  expect(onSaved).not.toHaveBeenCalled();
  expect((screen.getByLabelText('Edit src/a.ts') as HTMLTextAreaElement).value).toBe('mine\n');
});

it('refuses a stale save, keeps the edits, and reloads only when asked', async () => {
  const disk = 'agent\n';
  route = (url, init) => {
    if (init?.method === 'PUT') {
      return {
        status: 409,
        body: {
          error: 'stale_version',
          message: 'The file changed since you opened it.',
          currentVersion: 'v9',
        },
      };
    }
    return editorRoute(() => ({ body: {} }))(url, init);
  };
  const onSaved = vi.fn();
  render(
    <FileEditor
      sessionId="s1"
      path="src/a.ts"
      reloadToken={0}
      onSaved={onSaved}
      onClose={() => {}}
    />,
  );
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'mine\n' } });
  fireEvent.click(screen.getByTestId('web-file-save'));
  const conflict = await screen.findByTestId('web-file-conflict');
  expect(conflict.textContent).toMatch(/changed since you opened it/);
  expect(onSaved).not.toHaveBeenCalled();
  expect((screen.getByLabelText('Edit src/a.ts') as HTMLTextAreaElement).value).toBe('mine\n');

  // Declining the reload keeps the edits.
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  fireEvent.click(screen.getByTestId('web-file-reload'));
  expect((screen.getByLabelText('Edit src/a.ts') as HTMLTextAreaElement).value).toBe('mine\n');

  // Accepting loads the disk version.
  route = () => ({
    body: {
      path: 'src/a.ts',
      size: 6,
      tooLarge: false,
      binary: false,
      version: 'v9',
      content: disk,
    },
  });
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByTestId('web-file-reload'));
  await waitFor(() =>
    expect((screen.getByLabelText('Edit src/a.ts') as HTMLTextAreaElement).value).toBe(disk),
  );
});

it('keeps unsaved edits when the agent changes the file on disk', async () => {
  route = editorRoute(() => ({ body: {} }));
  const { rerender } = render(
    <FileEditor
      sessionId="s1"
      path="src/a.ts"
      reloadToken={0}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'mine\n' } });
  route = () => ({
    body: {
      path: 'src/a.ts',
      size: 6,
      tooLarge: false,
      binary: false,
      version: 'v5',
      content: 'agent\n',
    },
  });
  await act(async () => {
    rerender(
      <FileEditor
        sessionId="s1"
        path="src/a.ts"
        reloadToken={1}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
  });
  expect(await screen.findByText(/changed on disk/)).toBeTruthy();
  expect((screen.getByLabelText('Edit src/a.ts') as HTMLTextAreaElement).value).toBe('mine\n');
});

it('shows a placeholder for a file too large to edit', async () => {
  route = () => ({
    body: { path: 'big.json', size: 5_000_000, tooLarge: true, binary: false, version: null },
  });
  render(
    <FileEditor
      sessionId="s1"
      path="big.json"
      reloadToken={0}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );
  expect(await screen.findByText(/too large to edit here/)).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('finishes a save when a refresh arrives before the save answers', async () => {
  let answerPut: (a: Answer) => void = () => {};
  const putAnswer = new Promise<Answer>((resolve) => (answerPut = resolve));
  let disk = { version: 'v1', content: 'a\n' };
  route = (_url, init) =>
    init?.method === 'PUT'
      ? putAnswer
      : { body: { path: 'src/a.ts', size: 2, tooLarge: false, binary: false, ...disk } };
  const onSaved = vi.fn();
  const props = { sessionId: 's1', path: 'src/a.ts', onSaved, onClose: () => {} };
  const { rerender } = render(<FileEditor {...props} reloadToken={0} />);
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'b\n' } });
  fireEvent.click(screen.getByTestId('web-file-save'));
  // The save's own code_changed lands first, and the disk already has the new bytes.
  disk = { version: 'v2', content: 'b\n' };
  await act(async () => {
    rerender(<FileEditor {...props} reloadToken={1} />);
  });
  await act(async () => {
    answerPut({ body: { path: 'src/a.ts', version: 'v2', size: 2 } });
  });
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(screen.getByTestId('web-file-save').textContent).toBe('Save');
  expect(screen.getByRole('status').textContent).toBe('Saved');
  expect(screen.queryByText(/changed on disk/)).toBeNull();
});

it('re-reads the open diff when the change list reloads with the same counts', async () => {
  let patch = '@@ -1 +1 @@\n-a\n+b\n';
  route = (url) => {
    if (url.endsWith('/changes')) return { body: SUMMARY };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    if (url.includes('/changes/diff')) {
      return { body: { path: 'src/a.ts', binary: false, tooLarge: false, unifiedDiff: patch } };
    }
    return { body: { entries: [] } };
  };
  render(<WebDiffView sessionId="s1" onClose={() => {}} />);
  expect((await screen.findByTestId('diff-view')).textContent).toContain('+b');
  // The agent swaps one changed line for another: same head, same +1 −1.
  patch = '@@ -1 +1 @@\n-a\n+c\n';
  fireEvent.click(screen.getByRole('button', { name: 'Refresh changes' }));
  await waitFor(() => expect(screen.getByTestId('diff-view').textContent).toContain('+c'));
});

it('keeps unsaved text when Code is left and reopened', async () => {
  route = (url) => {
    if (url.endsWith('/changes')) return { body: SUMMARY };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    if (url.includes('/changes/diff')) {
      return { body: { path: 'src/a.ts', binary: false, tooLarge: false, unifiedDiff: '+b\n' } };
    }
    if (url.includes('/file?path=')) {
      return {
        body: {
          path: 'src/a.ts',
          size: 2,
          tooLarge: false,
          binary: false,
          version: 'v1',
          content: 'a\n',
        },
      };
    }
    return { body: { entries: [] } };
  };
  const first = render(<WebDiffView sessionId="s-draft" onClose={() => {}} />);
  fireEvent.click(await screen.findByTestId('web-diff-edit'));
  fireEvent.change(await screen.findByLabelText('Edit src/a.ts'), {
    target: { value: 'draft\n' },
  });
  // Chat (or another session) unmounts the view.
  first.unmount();
  render(<WebDiffView sessionId="s-draft" onClose={() => {}} />);
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe('draft\n'));
  expect(screen.getByLabelText('Unsaved changes')).toBeTruthy();
});

it('flags a kept draft whose file moved meanwhile, and refuses to overwrite it', async () => {
  writeDraft('s-moved', { path: 'src/a.ts', original: 'a\n', version: 'v1', text: 'mine\n' });
  route = () => ({
    body: {
      path: 'src/a.ts',
      size: 6,
      tooLarge: false,
      binary: false,
      version: 'v2',
      content: 'agent\n',
    },
  });
  render(
    <FileEditor
      sessionId="s-moved"
      path="src/a.ts"
      reloadToken={0}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  expect(box.value).toBe('mine\n');
  expect(screen.getByText(/changed on disk/)).toBeTruthy();
});

it('still warns before unload after leaving Code with unsaved text', async () => {
  route = () => ({
    body: {
      path: 'src/a.ts',
      size: 2,
      tooLarge: false,
      binary: false,
      version: 'v1',
      content: 'a\n',
    },
  });
  const view = render(
    <FileEditor
      sessionId="s-unload"
      path="src/a.ts"
      reloadToken={0}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );
  fireEvent.change(await screen.findByLabelText('Edit src/a.ts'), { target: { value: 'b\n' } });
  view.unmount();
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
});

it('shows a placeholder for a file that is not UTF-8', async () => {
  route = () => ({
    body: {
      path: 'latin.txt',
      size: 5,
      tooLarge: false,
      binary: false,
      unsupportedEncoding: true,
      version: 'v1',
    },
  });
  render(
    <FileEditor
      sessionId="s1"
      path="latin.txt"
      reloadToken={0}
      onSaved={() => {}}
      onClose={() => {}}
    />,
  );
  expect(await screen.findByText(/not UTF-8 text/)).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('reads open folders again when the files change', async () => {
  let srcEntries = [{ name: 'a.ts', path: 'src/a.ts', directory: false }];
  route = (url) => {
    if (url.endsWith('/changes')) return { body: SUMMARY };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    if (url.includes('/changes/diff')) {
      return { body: { path: 'src/a.ts', binary: false, tooLarge: false, unifiedDiff: '+b\n' } };
    }
    if (url.includes('/files?path=src')) return { body: { path: 'src', entries: srcEntries } };
    if (url.endsWith('/files')) {
      return { body: { path: '', entries: [{ name: 'src', path: 'src', directory: true }] } };
    }
    return { body: {} };
  };
  render(<WebDiffView sessionId="s-tree" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'All files' }));
  const tree = await screen.findByRole('tree', { name: 'All files' });
  const row = (p: string) => tree.querySelector(`[data-file-path="${p}"]`);
  await waitFor(() => expect(row('src')).toBeTruthy());
  fireEvent.click(row('src')!);
  await waitFor(() => expect(row('src/a.ts')).toBeTruthy());
  // The agent adds a file in the open folder.
  srcEntries = [...srcEntries, { name: 'new.ts', path: 'src/new.ts', directory: false }];
  fireEvent.click(screen.getByRole('button', { name: 'Refresh changes' }));
  await waitFor(() => expect(row('src/new.ts')).toBeTruthy());
});

it('keeps a save that finishes after the editor closed', async () => {
  let answerPut: (a: Answer) => void = () => {};
  const putAnswer = new Promise<Answer>((resolve) => (answerPut = resolve));
  let disk = { version: 'v1', content: 'a\n' };
  route = (_url, init) =>
    init?.method === 'PUT'
      ? putAnswer
      : { body: { path: 'src/a.ts', size: 2, tooLarge: false, binary: false, ...disk } };
  const props = { sessionId: 's-gone', path: 'src/a.ts', onSaved: () => {}, onClose: () => {} };
  const first = render(<FileEditor {...props} reloadToken={0} />);
  fireEvent.change(await screen.findByLabelText('Edit src/a.ts'), { target: { value: 'b\n' } });
  fireEvent.click(screen.getByTestId('web-file-save'));
  // Typed after the save was sent, then the person switches to Chat.
  fireEvent.change(screen.getByLabelText('Edit src/a.ts'), { target: { value: 'b\nc\n' } });
  first.unmount();
  disk = { version: 'v2', content: 'b\n' };
  await act(async () => {
    answerPut({ body: { path: 'src/a.ts', version: 'v2', size: 2 } });
  });
  render(<FileEditor {...props} reloadToken={0} />);
  const box = (await screen.findByLabelText('Edit src/a.ts')) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe('b\nc\n'));
  expect(screen.queryByText(/changed on disk/)).toBeNull();
  expect(screen.getByTestId('web-file-save')).not.toBeDisabled();
});

it('reads a change summary without a file list as no changes', async () => {
  route = (url) => {
    if (url.endsWith('/changes')) return { body: { diffBase: 'branch', baseBranch: 'main' } };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    return { body: { entries: [] } };
  };
  render(<WebDiffView sessionId="s-empty" onClose={() => {}} />);
  expect(await screen.findByText('No changes yet.')).toBeTruthy();
});

it('renders its rail into the sidebar slot, so the page has one Changes panel', async () => {
  route = (url) => {
    if (url.endsWith('/changes')) return { body: SUMMARY };
    if (url.endsWith('/changes/commits')) return { body: { commits: [], truncated: false } };
    if (url.includes('/changes/diff')) {
      return {
        body: { path: 'src/a.ts', binary: false, tooLarge: false, unifiedDiff: '@@ -1 +1 @@\n' },
      };
    }
    return { body: { path: '', entries: [], truncated: false } };
  };
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const onRailPick = vi.fn();
  try {
    render(
      <WebDiffView sessionId="s1" onClose={() => {}} railTarget={slot} onRailPick={onRailPick} />,
    );
    await screen.findByTestId('diff-view');
    const rails = screen.getAllByTestId('web-code-rail');
    expect(rails).toHaveLength(1);
    expect(slot.contains(rails[0])).toBe(true);
    expect(screen.getByTestId('web-code-view').contains(rails[0])).toBe(false);
    fireEvent.click(await screen.findByText('a.ts'));
    expect(onRailPick).toHaveBeenCalled();
  } finally {
    slot.remove();
  }
});
