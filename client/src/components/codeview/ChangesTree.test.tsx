import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import ChangesSidebar from './ChangesTree';
import type { CodeViewApi, CodeViewSessionRef } from './codeViewModel';

const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's1' };
const BASE = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const PARENT = 'd'.repeat(40);

const summary = (files: unknown[], over: Record<string, unknown> = {}) => ({
  diffBase: 'branch',
  notGitRepo: false,
  baseBranch: 'main',
  baseSha: BASE,
  headSha: COMMIT,
  branch: 'agent-hub/dev/session-s1',
  dirty: true,
  files,
  truncated: false,
  ...over,
});

const FILES = [
  { path: 'src/a.ts', status: 'modified', additions: 2, deletions: 1, binary: false },
  { path: 'src/new.ts', status: 'added', additions: 5, deletions: 0, binary: false },
  { path: 'gone.md', status: 'deleted', additions: 0, deletions: 3, binary: false },
];

type Route = (url: string) => unknown | Promise<unknown>;
let route: Route;
const fetchMock = vi.fn(async (url: string) => {
  const body = await route(String(url));
  if (body instanceof Error)
    return new Response(JSON.stringify({ error: body.message }), { status: 500 });
  return new Response(JSON.stringify(body), { status: 200 });
});

function defaultRoute(changes = summary(FILES)): Route {
  return (url) => {
    if (url.includes(`/changes/commits/${COMMIT}`))
      return {
        sha: COMMIT,
        parentSha: PARENT,
        files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }],
        truncated: false,
      };
    if (url.endsWith('/changes/commits'))
      return {
        baseBranch: 'main',
        baseSha: BASE,
        commits: [
          { sha: COMMIT, shortSha: 'ccccccc', subject: 'Add feature', author: 'A', date: '' },
        ],
        truncated: false,
      };
    if (url.endsWith('/changes')) return changes;
    throw new Error(`unexpected ${url}`);
  };
}

function makeApi() {
  let changed: (event: CodeViewSessionRef) => void = () => {};
  const files = vi.fn(async (req: { op: string; path?: string }) =>
    req.op === 'list' ? { ok: true, entries: [], changes: 0 } : { ok: true },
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
    onEditorState: vi.fn(() => vi.fn()),
    openFile: vi.fn(async () => ({ ok: true })),
  } as unknown as CodeViewApi;
  return { api, files, changed: (session = ref) => act(() => changed(session)) };
}

const changeCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/changes'));
const diffCalls = (files: ReturnType<typeof vi.fn>) =>
  files.mock.calls.map(([req]) => req).filter((req) => req.op === 'diff');

beforeEach(() => {
  route = defaultRoute();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('opens on Changes grouped by folder, then Commits, with All files collapsed and the base shown', async () => {
  const { api } = makeApi();
  render(<ChangesSidebar api={api} session={ref} />);
  expect(await screen.findByText('new.ts')).toBeTruthy();
  expect(screen.getByTestId('changes-base').textContent).toBe('vs main');
  const sections = [...document.querySelectorAll('[data-section]')].map((s) =>
    s.getAttribute('data-section'),
  );
  expect(sections).toEqual(['changes', 'commits', 'files']);
  const folder = document.querySelector('[data-change-folder="src"]') as HTMLElement;
  expect(within(folder).getByText('1A')).toBeTruthy();
  expect(within(folder).getByText('1M')).toBeTruthy();
  expect(screen.getByLabelText('Deleted').textContent).toBe('D');
  expect(await screen.findByText('Add feature')).toBeTruthy();
  const files = document.querySelector('[data-section="files"]')!;
  expect(files.querySelector('[hidden]')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /All files/ }));
  expect(files.querySelector('[hidden]')).toBeNull();
  expect(screen.getByRole('tree', { name: 'Files' })).toBeTruthy();
});

it('opens a change as a diff from the session base in the editor', async () => {
  const { api, files } = makeApi();
  render(<ChangesSidebar api={api} session={ref} />);
  fireEvent.click(await screen.findByText('a.ts'));
  await waitFor(() =>
    expect(diffCalls(files)).toEqual([{ ...ref, op: 'diff', path: 'src/a.ts', base: BASE }]),
  );
});

it("opens a commit's file as that commit's diff", async () => {
  const { api, files } = makeApi();
  render(<ChangesSidebar api={api} session={ref} />);
  fireEvent.click(await screen.findByText('Add feature'));
  const commit = document.querySelector(`[data-commit="${COMMIT}"]`) as HTMLElement;
  fireEvent.click(await within(commit).findByText('src/a.ts'));
  await waitFor(() =>
    expect(diffCalls(files)).toEqual([
      { ...ref, op: 'diff', path: 'src/a.ts', base: PARENT, head: COMMIT },
    ]),
  );
});

it('shows a diff error from the editor', async () => {
  const { api, files } = makeApi();
  files.mockImplementation(async (req: { op: string }) =>
    req.op === 'diff' ? { ok: false, error: 'The editor did not answer.' } : { ok: true },
  );
  render(<ChangesSidebar api={api} session={ref} />);
  fireEvent.click(await screen.findByText('a.ts'));
  expect(await screen.findByText('The editor did not answer.')).toBeTruthy();
});

it('reloads live on file changes of this session only, and on a reload token', async () => {
  const { api, changed } = makeApi();
  const { rerender } = render(<ChangesSidebar api={api} session={ref} reloadToken={0} />);
  await screen.findByText('a.ts');
  expect(changeCalls()).toHaveLength(1);
  route = defaultRoute(
    summary([...FILES, { path: 'lib/x.ts', status: 'added', additions: 1, deletions: 0 }]),
  );
  changed({ ...ref, sessionId: 'other' });
  changed();
  changed();
  expect(await screen.findByText('x.ts', {}, { timeout: 2000 })).toBeTruthy();
  expect(changeCalls()).toHaveLength(2);
  rerender(<ChangesSidebar api={api} session={ref} reloadToken={1} />);
  await waitFor(() => expect(changeCalls()).toHaveLength(3));
});

it('reloads when the target branch changes and shows the new base', async () => {
  const { api } = makeApi();
  const { rerender } = render(<ChangesSidebar api={api} session={ref} baseHint={null} />);
  await screen.findByText('a.ts');
  route = defaultRoute(summary([], { baseBranch: 'release', baseSha: 'e'.repeat(40) }));
  rerender(<ChangesSidebar api={api} session={ref} baseHint="release" />);
  expect(await screen.findByText('No changes yet.')).toBeTruthy();
  expect(screen.getByTestId('changes-base').textContent).toBe('vs release');
});

it("never shows a previous session's late answer", async () => {
  const { api } = makeApi();
  let release: (value: unknown) => void = () => {};
  route = (url) =>
    url.includes('/sessions/s1/')
      ? new Promise((resolve) => {
          release = resolve;
        })
      : defaultRoute(summary([{ path: 'mine.ts', status: 'added', additions: 1, deletions: 0 }]))(
          url,
        );
  const { rerender } = render(<ChangesSidebar api={api} session={ref} />);
  await waitFor(() => expect(changeCalls()).toHaveLength(1));
  const other = { ...ref, sessionId: 's2' };
  rerender(<ChangesSidebar api={api} session={other} />);
  expect(await screen.findByText('mine.ts')).toBeTruthy();
  await act(async () => release(summary(FILES)));
  expect(screen.queryByText('a.ts')).toBeNull();
  expect(screen.getByText('mine.ts')).toBeTruthy();
});

it('shows a load error', async () => {
  const { api } = makeApi();
  route = () => new Error('boom');
  render(<ChangesSidebar api={api} session={ref} />);
  expect(await screen.findByText('Could not load changes: boom')).toBeTruthy();
});

it('expands a commit and opens its file under StrictMode', async () => {
  const { api, files } = makeApi();
  render(
    <StrictMode>
      <ChangesSidebar api={api} session={ref} />
    </StrictMode>,
  );
  fireEvent.click(await screen.findByText('Add feature'));
  const commit = document.querySelector(`[data-commit="${COMMIT}"]`) as HTMLElement;
  fireEvent.click(await within(commit).findByText('src/a.ts'));
  await waitFor(() =>
    expect(diffCalls(files)).toEqual([
      { ...ref, op: 'diff', path: 'src/a.ts', base: PARENT, head: COMMIT },
    ]),
  );
});

it('picks up repeated edits to a nested changed file with no file-watch events', async () => {
  const { api } = makeApi();
  const edit = (additions: number) =>
    defaultRoute(summary([{ path: 'src/deep/a.ts', status: 'modified', additions, deletions: 0 }]));
  route = edit(1);
  render(<ChangesSidebar api={api} session={ref} pollMs={40} />);
  expect(await screen.findByText('+1')).toBeTruthy();
  route = edit(7);
  expect(await screen.findByText('+7')).toBeTruthy();
  route = edit(12);
  expect(await screen.findByText('+12')).toBeTruthy();
  expect(api.onFilesChanged).toHaveBeenCalled();
  // The commit list is only read again when head or base moves.
  const commitReads = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/changes/commits'));
  expect(commitReads).toHaveLength(1);
});

it('moves to a new epic target on a board reload with no file edits', async () => {
  const { api, files } = makeApi();
  const { rerender } = render(<ChangesSidebar api={api} session={ref} reloadToken={0} />);
  await screen.findByText('a.ts');
  const epicBase = 'e'.repeat(40);
  route = defaultRoute(summary(FILES, { baseBranch: 'epic/target', baseSha: epicBase }));
  // The page bumps reloadToken on kanban_update for the project; nothing else changes.
  rerender(<ChangesSidebar api={api} session={ref} reloadToken={1} />);
  await waitFor(() =>
    expect(screen.getByTestId('changes-base').textContent).toBe('vs epic/target'),
  );
  fireEvent.click(screen.getByText('a.ts'));
  await waitFor(() =>
    expect(diffCalls(files)).toEqual([{ ...ref, op: 'diff', path: 'src/a.ts', base: epicBase }]),
  );
});
