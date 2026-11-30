import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));

const getProjectOutcomes = vi.fn();
vi.mock('../utils/api', () => ({ api: { getProjectOutcomes } }));

const { default: OutcomesPanel } = await import('./OutcomesPanel');

function text(tree: any): string {
  return JSON.stringify(tree.toJSON());
}

const totals = {
  runs: 1,
  passed: 1,
  failed: 0,
  cancelled: 0,
  pass_rate: 1,
  mean_fix_rounds: 2,
  review_findings: 0,
  top_review_categories: [],
  tool_errors: 0,
  top_tool_errors: [],
};

describe('mobile OutcomesPanel', () => {
  it('renders groups, switches grouping, and shows the empty state', async () => {
    getProjectOutcomes.mockResolvedValueOnce({
      group_by: 'agent',
      totals,
      groups: [{ ...totals, key: 'dev' }],
      unattributed_tool_errors: 0,
    });
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(<OutcomesPanel projectId="p1" />);
    });
    expect(text(tree)).toContain('dev');
    expect(text(tree)).toContain('100%');
    expect(getProjectOutcomes).toHaveBeenCalledWith('p1', { groupBy: 'agent', range: '30d' });

    getProjectOutcomes.mockResolvedValueOnce({
      group_by: 'model',
      totals: { ...totals, runs: 0 },
      groups: [],
      unattributed_tool_errors: 0,
    });
    const modelChip = tree.root
      .findAll((n: any) => typeof n.props?.onPress === 'function')
      .find((n: any) => n.findAll((c: any) => c.children?.includes?.('Model')).length > 0);
    await act(async () => {
      modelChip.props.onPress();
    });
    expect(getProjectOutcomes).toHaveBeenLastCalledWith('p1', { groupBy: 'model', range: '30d' });
    expect(text(tree)).toContain('No Finalize runs or tool errors in this range.');
  });

  it('does not call a window with only unattributed tool errors empty', async () => {
    getProjectOutcomes.mockResolvedValueOnce({
      group_by: 'agent',
      totals: { ...totals, runs: 0, tool_errors: 2 },
      groups: [],
      unattributed_tool_errors: 2,
    });
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(<OutcomesPanel projectId="p1" />);
    });
    expect(text(tree)).toContain(
      '2 tool errors from sessions without a Finalize run in this range',
    );
    expect(text(tree)).not.toContain('No Finalize runs or tool errors in this range.');
  });
});
