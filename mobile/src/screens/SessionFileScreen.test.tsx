import type { ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const host = (name: string) => {
  const C = ({ children, ...props }: any) => React.createElement(name, props, children);
  return C;
};
const api = vi.hoisted(() => ({
  getSessionCommitDiff: vi.fn(),
  getSessionFile: vi.fn(),
  highlightCode: vi.fn(),
}));

vi.mock('react-native', () => ({
  View: host('View'),
  Text: host('Text'),
  TouchableOpacity: host('TouchableOpacity'),
  ScrollView: host('ScrollView'),
  ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: (s: any) => s },
  Platform: { select: (o: any) => o.default, OS: 'ios' },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: host('SafeAreaView') }));
vi.mock('../utils/api', () => ({ api }));
vi.mock('../components/AppIcon', () => ({ default: host('AppIcon') }));
vi.mock('./SessionChangesScreen', async () => {
  // The real DiffBody's coloring, without the rest of the changes screen's imports.
  const { useHighlightedBlocks } = await import('../utils/codeHighlight');
  const { applyDiffHighlight, diffHighlightPlan, languageForPath } =
    await import('@shared/codeLanguage');
  const R = (await import('react')).default;
  return {
    DiffBody: ({ body, path }: any) => {
      const plan = body.kind === 'diff' ? diffHighlightPlan(body.lines) : null;
      const colored = useHighlightedBlocks(languageForPath(path), plan ? plan.blocks : null);
      const syntax = plan && colored ? applyDiffHighlight(body.lines.length, plan, colored) : null;
      return R.createElement('DiffBody', { path, colored: !!syntax?.some(Boolean) });
    },
  };
});

const { default: SessionFileScreen } = await import('./SessionFileScreen');
const { syntax } = await import('@shared/designTokens');
const { fakeHighlightCode } = await import('../utils/fakeHighlight');
api.highlightCode.mockImplementation(fakeHighlightCode);

async function mount(params: Record<string, string>) {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<SessionFileScreen navigation={{}} route={{ params }} />);
  });
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
  return tree;
}

it("passes a commit diff's file path so it is colored by language", async () => {
  api.getSessionCommitDiff.mockResolvedValue({
    unifiedDiff: '@@ -1 +1 @@\n-x = 1\n+def f(): pass\n',
  });
  const tree = await mount({ sessionId: 's1', path: 'tool.py', commitSha: 'abc1234' });
  const body = tree.root.findByType('DiffBody' as any);
  expect(body.props.path).toBe('tool.py');
  expect(body.props.colored).toBe(true);
});

it("colors a file's text by its language", async () => {
  api.getSessionFile.mockResolvedValue({ content: 'const a = "x";\nlet b = 2;\n', version: 'v1' });
  const tree = await mount({ sessionId: 's1', path: 'src/a.ts' });
  const text = tree.root.findByProps({ testID: 'session-file-text' });
  const runs = text
    .findAll((n: any) => n.type === 'Text' && n.props.style?.color)
    .map((n: any) => [n.props.children, n.props.style.color]);
  expect(runs).toContainEqual(['const', syntax.keyword]);
  expect(runs).toContainEqual(['"x"', syntax.string]);
  expect(api.highlightCode).toHaveBeenCalledWith('typescript', ['const a = "x";\nlet b = 2;\n']);
});
