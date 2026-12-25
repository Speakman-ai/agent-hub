import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const host = (name: string) => {
  const C = ({ children, ...props }: any) => React.createElement(name, props, children);
  return C;
};
const list = vi.hoisted(() => ({ scrollToIndex: vi.fn(), scrollToOffset: vi.fn() }));
const api = vi.hoisted(() => ({
  getSessionChanges: vi.fn(),
  getSessionWorktreeChanges: vi.fn(),
  getSessionChangesDiff: vi.fn(),
  highlightCode: vi.fn(),
}));

vi.mock('react-native', async () => {
  const R = (await import('react')).default;
  return {
    View: host('View'),
    Text: host('Text'),
    TouchableOpacity: host('TouchableOpacity'),
    ScrollView: host('ScrollView'),
    ActivityIndicator: host('ActivityIndicator'),
    RefreshControl: host('RefreshControl'),
    StyleSheet: { create: (s: any) => s },
    Platform: { select: (o: any) => o.default, OS: 'ios' },
    FlatList: R.forwardRef(({ data, renderItem, keyExtractor }: any, ref: any) => {
      R.useImperativeHandle(ref, () => list);
      return R.createElement(
        'FlatList',
        null,
        (data || []).map((item: any, index: number) =>
          R.createElement(R.Fragment, { key: keyExtractor(item) }, renderItem({ item, index })),
        ),
      );
    }),
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: host('SafeAreaView') }));
vi.mock('../utils/api', () => ({ api }));
vi.mock('../components/ProjectViewTabs', () => ({ default: host('ProjectViewTabs') }));
vi.mock('../components/CodePickSession', () => ({ default: host('CodePickSession') }));
vi.mock('../components/VerificationEvidenceCard', () => ({
  SessionVerificationEvidenceCard: host('Evidence'),
}));
vi.mock('../components/FinalizeChecksCard', () => ({ default: host('FinalizeChecksCard') }));
vi.mock('../components/FinalizeQaRound', () => ({ default: host('FinalizeQaRound') }));
vi.mock('../components/ReviewerThreadsCard', () => ({ default: host('ReviewerThreadsCard') }));
vi.mock('../hooks/useFinalizeRunPoll', () => ({
  useFinalizeRunPoll: () => ({ steps: [], run: null }),
}));

const { default: SessionChangesScreen, DiffBody } = await import('./SessionChangesScreen');
const { describeDiff } = await import('../utils/sessionChangesView');
const { syntax } = await import('@shared/designTokens');
const { fakeHighlightCode } = await import('../utils/fakeHighlight');

const file = (path: string) => ({ path, status: 'modified', additions: 1, deletions: 0 });
const summary = (paths: string[]) => ({
  diffBase: 'branch',
  baseBranch: 'main',
  files: paths.map(file),
  totals: { additions: paths.length, deletions: 0 },
});

beforeEach(() => {
  vi.clearAllMocks();
  api.getSessionWorktreeChanges.mockResolvedValue(null);
  api.highlightCode.mockImplementation(fakeHighlightCode);
  api.getSessionChangesDiff.mockImplementation(async (_id: string, path: string) => ({
    unifiedDiff: `@@ -1 +1 @@\n-old\n+new ${path}\n`,
  }));
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

it('reloads the changes for a file the drawer saw after this screen loaded, then opens it', async () => {
  api.getSessionChanges.mockResolvedValueOnce(summary(['a.ts']));
  const navigation = { setParams: vi.fn(), goBack: vi.fn(), navigate: vi.fn() };
  const params = { sessionId: 's1', sessionName: 'Fix', projectId: null };
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<SessionChangesScreen navigation={navigation} route={{ params }} />);
  });
  await flush();
  expect(api.getSessionChanges).toHaveBeenCalledTimes(1);

  // The agent changed another file; the drawer lists it and the user picks it.
  api.getSessionChanges.mockResolvedValueOnce(summary(['a.ts', 'new.ts']));
  await act(async () => {
    tree.update(
      <SessionChangesScreen
        navigation={navigation}
        route={{ params: { ...params, focusPath: 'new.ts' } }}
      />,
    );
  });
  await flush();
  await flush();

  expect(api.getSessionChanges).toHaveBeenCalledTimes(2);
  expect(api.getSessionChangesDiff).toHaveBeenCalledWith('s1', 'new.ts');
  expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  expect(navigation.setParams).toHaveBeenCalledWith({ focusPath: undefined });
});

it('opens a file the current list has without reloading', async () => {
  api.getSessionChanges.mockResolvedValue(summary(['a.ts', 'b.ts']));
  const navigation = { setParams: vi.fn(), goBack: vi.fn(), navigate: vi.fn() };
  await act(async () => {
    TestRenderer.create(
      <SessionChangesScreen
        navigation={navigation}
        route={{ params: { sessionId: 's1', focusPath: 'b.ts' } }}
      />,
    );
  });
  await flush();
  expect(api.getSessionChanges).toHaveBeenCalledTimes(1);
  expect(api.getSessionChangesDiff).toHaveBeenCalledWith('s1', 'b.ts');
  expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
});

it('refetches the diff of an open file after a reload instead of leaving it on Loading', async () => {
  api.getSessionChanges.mockResolvedValueOnce(summary(['a.ts']));
  const navigation = { setParams: vi.fn(), goBack: vi.fn(), navigate: vi.fn() };
  const params = { sessionId: 's1' };
  const render = (focusPath?: string) => (
    <SessionChangesScreen navigation={navigation} route={{ params: { ...params, focusPath } }} />
  );
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(render('a.ts'));
  });
  await flush();
  const diffCalls = (path: string) =>
    api.getSessionChangesDiff.mock.calls.filter(([, p]) => p === path).length;
  expect(diffCalls('a.ts')).toBe(1);

  // b.ts is new to this screen, so opening it reloads the list (and the diff cache).
  api.getSessionChanges.mockResolvedValueOnce(summary(['a.ts', 'b.ts']));
  await act(async () => {
    tree.update(render('b.ts'));
  });
  await flush();
  await flush();
  expect(api.getSessionChanges).toHaveBeenCalledTimes(2);
  expect(diffCalls('b.ts')).toBe(1);
  // a.ts is still open, so its diff is fetched again for the new list.
  expect(diffCalls('a.ts')).toBe(2);

  await act(async () => {
    tree.update(render(undefined));
  });
  await act(async () => {
    tree.update(render('a.ts'));
  });
  await flush();
  // A highlighted line is split into runs; read the screen's text as a person would.
  const texts: string[] = [];
  const walk = (node: any) => {
    if (typeof node === 'string') texts.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node?.children) node.children.forEach(walk);
  };
  walk(tree.toJSON());
  expect(texts.join('')).toContain('+new a.ts');
  expect(api.getSessionChanges).toHaveBeenCalledTimes(2);
});

it("colors a diff by the file language with the Hub's answer, and leaves unknown files plain", async () => {
  const diff = { unifiedDiff: '@@ -1 +1 @@\n-const a = 1;\n+const b = "x";\n' };
  const colorsOf = async (path: string) => {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<DiffBody body={describeDiff(diff)} path={path} />);
    });
    // Colors come from the Hub; wait for that answer and the re-render.
    await flush();
    return tree.root
      .findAll((n: any) => n.type === 'Text' && typeof n.props.children === 'string')
      .map((n: any) => [n.props.children, [n.props.style].flat(3).filter(Boolean).at(-1)?.color]);
  };
  const ts = await colorsOf('src/a.ts');
  expect(ts).toContainEqual(['const', syntax.keyword]);
  expect(ts).toContainEqual(['"x"', syntax.string]);
  const plain = await colorsOf('notes.unknownext');
  expect(api.highlightCode).toHaveBeenCalledTimes(1);
  expect(api.highlightCode).toHaveBeenCalledWith('typescript', ['const a = 1;', 'const b = "x";']);
  expect(plain.some(([text]) => text === 'const')).toBe(false);
  expect(plain.map(([text]) => text)).toContain('+const b = "x";');
});
