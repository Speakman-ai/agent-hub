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
  Platform: { select: (o: any) => o.default },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('./AppIcon', () => ({ default: () => null }));

const getFinalizeStepOutput = vi.fn();
vi.mock('../utils/api', () => ({ api: { getFinalizeStepOutput } }));

const { default: FinalizeChecksCard } = await import('./FinalizeChecksCard');

const longValue = `[${Array.from({ length: 40 }, (_, i) => `job${i} |-> "queued"`).join(', ')}]`;

const formalTrace = {
  schema: 1,
  problems: [],
  failures: [
    {
      model: 'counter',
      config: 'Counter.cfg',
      spec: 'Counter.tla',
      state: 'violation',
      kind: 'invariant',
      rule: 'Small',
      ruleText: 'The counter stays below 2, so at most one job is ever in flight.',
      message: 'violation (invariant Small)',
      steps: [
        {
          step: 1,
          action: 'Initial predicate',
          changes: [
            { name: 'count', after: '0' },
            { name: 'jobs', after: longValue },
          ],
        },
        { step: 2, action: 'Increment', changes: [{ name: 'count', before: '0', after: '1' }] },
      ],
      ending: null,
      notes: [],
    },
  ],
};

const text = (tree: any) => JSON.stringify(tree.toJSON());
const press = async (tree: any, label: string) => {
  const node = tree.root
    .findAll((n: any) => typeof n.props?.onPress === 'function')
    .find((n: any) => n.findAll((c: any) => c.children?.includes?.(label)).length > 0);
  await act(async () => node.props.onPress());
};

describe('mobile FinalizeChecksCard formal trace', () => {
  it('opens a failed step to the rule in words and its steps, with the raw log a tap away', async () => {
    getFinalizeStepOutput.mockResolvedValueOnce({
      lines: [{ stream: 'stdout', text: 'FAIL counter/Counter.cfg', created_at: 'x' }],
      formal_trace: formalTrace,
    });
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(
        <FinalizeChecksCard
          projectId="p1"
          runId="run-1"
          steps={[
            { name: 'lint', state: 'passed', step_index: 1 },
            { name: 'formal-verify', state: 'failed', exitCode: 1, step_index: 2 },
          ]}
        />,
      );
    });
    expect(
      tree.root.findAll(
        (n: any) =>
          typeof n.type === 'string' && n.props?.testID === 'finalize-step-details-toggle',
      ),
    ).toHaveLength(1);
    await press(tree, 'Details');
    expect(getFinalizeStepOutput).toHaveBeenCalledWith('p1', 'run-1', 2);
    const out = text(tree);
    expect(out).toContain('Rule broken');
    expect(out).toContain('The counter stays below 2, so at most one job is ever in flight.');
    expect(out).toContain('count: 0 -> 1');
    expect(out).not.toContain('job39');
    await press(tree, 'Show more');
    expect(text(tree)).toContain('job39');
    await press(tree, 'View raw log');
    expect(text(tree)).toContain('FAIL counter/Counter.cfg');
    await press(tree, 'View trace');
    expect(text(tree)).toContain('Rule broken');
  });

  it('shows the raw log tail for a failed step without a trace, and no toggle without a run', async () => {
    getFinalizeStepOutput.mockResolvedValueOnce({
      lines: [{ stream: 'stdout', text: '3 tests failed', created_at: 'x' }],
    });
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(
        <FinalizeChecksCard
          projectId="p1"
          runId="run-1"
          steps={[{ name: 'test', state: 'failed', index: 1 }]}
        />,
      );
    });
    await press(tree, 'Details');
    expect(text(tree)).toContain('3 tests failed');
    expect(text(tree)).not.toContain('Rule broken');

    await act(async () => {
      tree = TestRenderer.create(
        <FinalizeChecksCard steps={[{ name: 'test', state: 'failed', index: 1 }]} />,
      );
    });
    expect(text(tree)).not.toContain('Details');
  });
});
