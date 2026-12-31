import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defectLink,
  figure,
  group,
  metrics,
  pipelineItem,
  pipelineStats,
} from '../../../shared/test/pipelineMetrics';
import type { PipelineItems, PipelineMetrics } from '@shared/utils/pipelineMetrics';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

vi.mock('react-native', () => {
  const host = (name: string) => (props: any) => React.createElement(name, props, props.children);
  return {
    ...Object.fromEntries(
      ['ActivityIndicator', 'Modal', 'ScrollView', 'Text', 'TouchableOpacity', 'View'].map((n) => [
        n,
        host(n),
      ]),
    ),
    StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  };
});

const api = { getProjectPipelineStats: vi.fn(), getProjectPipelineItems: vi.fn() };
vi.mock('../utils/api', () => ({ api }));

const { default: PipelinePanel } = await import('./PipelinePanel');
const onOpenCard = vi.fn();
const onOpenSession = vi.fn();
let tree: any;

async function show(pipeline?: PipelineMetrics) {
  api.getProjectPipelineStats.mockResolvedValue(pipelineStats(pipeline));
  await act(async () => {
    tree = TestRenderer.create(
      <PipelinePanel
        projectId="p1"
        agents={[{ id: 'dev', name: 'Shop Dev' }]}
        onOpenCard={onOpenCard}
        onOpenSession={onOpenSession}
      />,
    );
  });
}
function textOf(node: any): string {
  return typeof node === 'string' ? node : (node.children ?? []).map(textOf).join('');
}
const view = (testID: string) =>
  tree.root.find((n: any) => n.type === 'View' && n.props.testID === testID);
const text = (testID: string) => textOf(view(testID));
const press = async (match: (label: string, node: any) => boolean) => {
  const button = tree.root.find(
    (n: any) => n.type === 'TouchableOpacity' && match(n.props.accessibilityLabel ?? textOf(n), n),
  );
  await act(async () => button.props.onPress());
};
const pressText = (label: string) => press((l) => l === label);

const items = (more: Partial<PipelineItems>): PipelineItems => ({
  ...{ figure: 'review_first_pass', window: metrics().window },
  ...{ total: more.items?.length ?? 0, items: [], defects: [] },
  ...more,
});

beforeEach(() => vi.clearAllMocks());

describe('mobile PipelinePanel', () => {
  it('shows value, counts and trend of each figure', async () => {
    await show();
    for (const key of ['review_first_pass', 'ci_first_pass', 'qa_first_pass']) {
      expect(text(`pipeline-figure-${key}`)).toMatch(/79%41 of 52 merged changes/);
      expect(text(`pipeline-trend-${key}`)).toContain('From 70% (Oct 2026) to 85% (Dec 2026).');
    }
    expect(text('pipeline-figure-human_touches')).toContain('1 per card');
    expect(text('pipeline-figure-escaped_defects')).toContain('0 defects from 52 merged cards');
    expect(text('pipeline-panel')).not.toContain('Cost per merged card');
    expect(text('pipeline-panel')).toContain('52 merged cards. Every Finalize run');
  });

  it('says so without enough data, in total and per agent', async () => {
    await show(metrics({ overall: group(1, 2), by_agent: [{ agent_id: null, ...group(1, 2) }] }));
    expect(text('pipeline-figure-review_first_pass')).toContain('Not enough data1 of 2 merged');
    expect(text('pipeline-agent-unknown')).toContain('Not enough data1 of 2 merged');
    expect(text('pipeline-agent-unknown')).not.toContain('%');
  });

  it('shows exclusions, provisional defects, the cost and each agent', async () => {
    await show(
      metrics({
        overall: group(20, 24, {
          ci_first_pass: { ...figure(20, 24), excluded: { infra_error: 3, no_checks: 0 } },
          escaped_defects: { ...figure(1, 24), cards_with_defects: 1, provisional: true },
          cost_per_card: {
            ...{ ...figure(84, 24), complete: true, excluded: { no_cost_data: 0 } },
          },
        }),
      }),
    );
    expect(text('pipeline-figure-ci_first_pass')).toContain('3 left out: the run ended');
    expect(text('pipeline-figure-escaped_defects')).toContain('Provisional');
    expect(text('pipeline-figure-cost_per_card')).toContain('$3.50');
    expect(text('pipeline-agent-dev')).toMatch(/^Shop DevMerged cards: 48/);
  });

  it('asks again for another window or period', async () => {
    await show();
    await pressText('12 months');
    await pressText('Weekly');
    const since = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
    expect(api.getProjectPipelineStats).toHaveBeenLastCalledWith('p1', { since, bucket: 'week' });
  });

  it('opens the changes of a stage, with their card and session', async () => {
    api.getProjectPipelineItems.mockResolvedValue(items({ items: [pipelineItem()], total: 11 }));
    await show();
    await press((label) => label.startsWith('Review first pass:'));
    expect(api.getProjectPipelineItems).toHaveBeenCalledWith(
      ...['p1', { figure: 'review_first_pass' }, metrics().window],
    );
    expect(text('pipeline-items')).toContain('Not approved in the first review round');
    expect(text('pipeline-items')).toContain('Shop Dev, merged Dec 10 as #7');
    expect(text('pipeline-items')).toContain('Showing 1 of 11.');
    await pressText('Open session of the Finalize run');
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's1');
    // The sheet would cover the screen it opened.
    expect(tree.root.findAllByProps({ testID: 'pipeline-items' })).toEqual([]);
  });

  it('opens the cards an agent needed help with', async () => {
    api.getProjectPipelineItems.mockResolvedValue(items({ items: [pipelineItem()] }));
    await show();
    await press((label) => label.startsWith('Shop Dev, Human touches per merged card:'));
    expect(api.getProjectPipelineItems).toHaveBeenCalledWith(
      ...['p1', { figure: 'human_touches', agentId: 'dev' }, metrics().window],
    );
    expect(text('pipeline-items')).toContain('2 messages, 1 approval');
  });

  it('opens escaped defects with their signal card and the card that caused them', async () => {
    const list = items({ figure: 'escaped_defects', total: 1, defects: [defectLink('l1')] });
    api.getProjectPipelineItems.mockResolvedValue(list);
    await show();
    await press((label) => label.startsWith('Escaped defects:'));
    await pressText('#9 Log issue: Boom');
    expect(onOpenCard).toHaveBeenLastCalledWith('signal');
    await press((label) => label.startsWith('Escaped defects:'));
    await pressText('#4 Add payments');
    expect(onOpenCard).toHaveBeenLastCalledWith('cause');
  });

  it('says when a list is empty or failed, and when the stats failed', async () => {
    api.getProjectPipelineItems.mockResolvedValueOnce(items({}));
    await show();
    await press((label) => label.startsWith('Checks first pass:'));
    expect(text('pipeline-items')).toContain('No merged change failed its checks.');
    await pressText('Close');
    api.getProjectPipelineItems.mockRejectedValueOnce(new Error('no list'));
    await press((label) => label.startsWith('QA first pass:'));
    expect(text('pipeline-items')).toContain('no list');
    api.getProjectPipelineStats.mockRejectedValueOnce(new Error('no stats'));
    await pressText('30 days');
    expect(text('pipeline-panel')).toContain('no stats');
  });
});
