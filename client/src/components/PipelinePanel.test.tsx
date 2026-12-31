import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  defectLink,
  figure,
  group,
  metrics,
  pipelineItem,
  pipelineStats,
} from '../../../shared/test/pipelineMetrics';
import type { PipelineItems, PipelineMetrics } from '@shared/utils/pipelineMetrics';
import PipelinePanel from './PipelinePanel';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({
  api: { getProjectPipelineStats: vi.fn(), getProjectPipelineItems: vi.fn() },
}));

const getPipeline = vi.mocked(api.getProjectPipelineStats);
const getItems = vi.mocked(api.getProjectPipelineItems);
const onOpenCard = vi.fn();
const onOpenRun = vi.fn();

async function show(pipeline?: PipelineMetrics) {
  getPipeline.mockResolvedValue(pipelineStats(pipeline));
  render(
    <PipelinePanel
      projectId="p1"
      agents={[{ id: 'dev', name: 'Shop Dev' }]}
      onOpenCard={onOpenCard}
      onOpenRun={onOpenRun}
    />,
  );
  await screen.findByTestId('pipeline-metrics');
}
const text = (testId: string) => screen.getByTestId(testId).textContent ?? '';
const tile = (key: string) => screen.getByTestId(`pipeline-figure-${key}`);

const items = (more: Partial<PipelineItems>): PipelineItems => ({
  figure: 'review_first_pass',
  window: metrics().window,
  total: more.items?.length ?? 0,
  items: [],
  defects: [],
  ...more,
});

beforeEach(() => vi.clearAllMocks());

describe('the figures', () => {
  it('show value, counts and trend, without cost when there is none', async () => {
    await show();
    for (const key of ['review_first_pass', 'ci_first_pass', 'qa_first_pass']) {
      expect(tile(key).textContent).toMatch(/79%.*41 of 52 merged changes/);
      const bars = [
        ...screen.getByTestId(`pipeline-trend-${key}`).querySelectorAll('[data-enough]'),
      ];
      expect(bars.map((bar) => bar.getAttribute('data-enough'))).toEqual(['true', 'false', 'true']);
      expect(tile(key).textContent).toContain('From 70% (Oct 2026) to 85% (Dec 2026).');
    }
    expect(tile('human_touches').textContent).toContain('1 per card');
    expect(tile('escaped_defects').textContent).toContain('0 defects from 52 merged cards');
    expect(screen.queryByTestId('pipeline-figure-cost_per_card')).toBeNull();
    expect(text('pipeline-coverage')).toMatch(/^52 merged cards\. Every Finalize run/);
  });

  it('show one review rate, that of merged changes', async () => {
    await show();
    expect(screen.queryByText('Review approved first round')).toBeNull();
    expect(screen.queryByText(/163 of 448/)).toBeNull();
    expect(tile('review_first_pass').textContent).toContain(
      'Merged changes approved in their very first review round.',
    );
  });

  it('say so without enough data, and never show a rate', async () => {
    const few = group(1, 2);
    const { series } = metrics();
    await show(metrics({ overall: few, by_agent: [], series: [{ ...series[0]!, ...few }] }));
    for (const key of ['review_first_pass', 'human_touches', 'escaped_defects']) {
      expect(tile(key).textContent).toContain('Not enough data');
      expect(tile(key).textContent).toContain('No month has enough data for a trend.');
    }
    expect(text('pipeline-metrics')).not.toContain('%');
    expect(tile('review_first_pass').textContent).toContain('1 of 2 merged changes');
  });

  it('show what was left out, what is provisional, and the cost', async () => {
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
    expect(tile('ci_first_pass').textContent).toContain('3 left out: the run ended with an infra');
    expect(tile('escaped_defects').textContent).toMatch(/Provisional: .* 14 days/);
    expect(tile('cost_per_card').textContent).toContain('$3.50');
  });

  it('come per agent, with the same rule', async () => {
    await show();
    const [, dev, unknown] = within(screen.getByTestId('pipeline-agents')).getAllByRole('row');
    expect(dev!.textContent).toMatch(/^Shop Dev48/);
    expect(dev!.textContent).toContain('79%38 of 48 merged changes');
    expect(unknown!.textContent).toContain('Not enough data3 of 4 merged changes');
    expect(unknown!.textContent).not.toContain('%');
  });
});

describe('the window', () => {
  it('changes the request', async () => {
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    await show();
    expect(getPipeline).toHaveBeenLastCalledWith('p1', { since: day(90), bucket: 'month' });
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    expect(getPipeline).toHaveBeenLastCalledWith('p1', { since: day(30), bucket: 'month' });
    fireEvent.click(screen.getByRole('button', { name: 'Weekly' }));
    expect(getPipeline).toHaveBeenLastCalledWith('p1', { since: day(30), bucket: 'week' });
    await screen.findByTestId('pipeline-metrics');
  });
});

describe('what is behind a figure', () => {
  it('lists the changes of a stage, each with its card and Finalize run', async () => {
    getItems.mockResolvedValue(items({ items: [pipelineItem()], total: 11 }));
    await show();
    fireEvent.click(within(tile('review_first_pass')).getByRole('button'));
    const dialog = await screen.findByRole('dialog', {
      name: 'Not approved in the first review round',
    });
    expect(getItems).toHaveBeenCalledWith('p1', { figure: 'review_first_pass' }, metrics().window);
    fireEvent.click(await within(dialog).findByText('SH-4 Add payments'));
    expect(onOpenCard).toHaveBeenCalledWith('p1', 'c1');
    fireEvent.click(within(dialog).getByText('Open Finalize run'));
    expect(onOpenRun).toHaveBeenCalledWith('dev', 's1', 'run-1');
    expect(dialog.textContent).toContain('Shop Dev, merged Dec 10 as #7');
    expect(dialog.textContent).toContain('Showing 1 of 11.');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lists the cards with the most touches, for one agent', async () => {
    getItems.mockResolvedValue(items({ items: [pipelineItem({ session: null })] }));
    await show();
    fireEvent.click(
      screen.getByRole('button', { name: /^Unknown agent, Human touches per merged card/ }),
    );
    const dialog = await screen.findByRole('dialog');
    const target = { figure: 'human_touches', agentId: null };
    expect(getItems).toHaveBeenCalledWith('p1', target, metrics().window);
    expect(await within(dialog).findByText('2 messages, 1 approval.')).toBeTruthy();
    expect(within(dialog).getByText('Session deleted')).toBeTruthy();
    expect(within(dialog).queryByText('Open Finalize run')).toBeNull();
  });

  it('lists escaped defects with their signal card and the card that caused them', async () => {
    const none = { cardId: null, cardTitle: null, cardShortId: null };
    getItems.mockResolvedValue(
      items({
        ...{ figure: 'escaped_defects', total: 2 },
        defects: [
          defectLink('l1'),
          defectLink('l2', { kind: 'rollback', id: 'd', title: 'Rollback to 1.9', ...none }),
        ],
      }),
    );
    await show();
    fireEvent.click(within(tile('escaped_defects')).getByRole('button'));
    const [signal, rollback] = await screen.findAllByTestId('pipeline-defect');
    fireEvent.click(within(signal!).getByText('#9 Log issue: Boom'));
    expect(onOpenCard).toHaveBeenLastCalledWith('p1', 'signal');
    fireEvent.click(within(signal!).getByText('#4 Add payments'));
    expect(onOpenCard).toHaveBeenLastCalledWith('p1', 'cause');
    expect(rollback!.textContent).toContain('Rollback to 1.9');
    expect(within(rollback!).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText(/^Showing/)).toBeNull();
  });

  it('says when there is nothing, or when it did not load', async () => {
    getItems.mockResolvedValueOnce(items({}));
    await show();
    fireEvent.click(within(tile('ci_first_pass')).getByRole('button'));
    expect(await screen.findByText('No merged change failed its checks.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    getItems.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(within(tile('qa_first_pass')).getByRole('button'));
    expect(await screen.findByText('boom')).toBeTruthy();
  });
});

describe('the year of commits, pull requests and infrastructure', () => {
  it('shows agent share, merge rate and infra failures', async () => {
    await show();
    expect(text('pipeline-agent-share')).toMatch(
      /90%.*180 agent · 15 no agent marker · 5 automation, of 200 commits on main/,
    );
    expect(text('pipeline-merge-rate')).toMatch(/97%/);
    expect(text('pipeline-infra')).toMatch(/12%.*435 infra errors/);
    expect(text('pipeline-reasons')).toMatch(/run interrupted/);
    expect(text('pipeline-unmarked-note')).toMatch(/upper bound/);
  });

  it('says so when there is no git history', async () => {
    const stats = pipelineStats();
    getPipeline.mockResolvedValueOnce({
      ...stats,
      commits: { ...stats.commits, history_available: false, total: 0, agent: 0, unmarked: 0 },
    });
    render(<PipelinePanel projectId="p1" />);
    expect(await screen.findByText('No git history found for this project.')).toBeTruthy();
    expect(screen.queryByTestId('pipeline-unmarked-note')).toBeNull();
  });

  it('shows the error when the request fails', async () => {
    getPipeline.mockRejectedValueOnce(new Error('boom'));
    render(<PipelinePanel projectId="p1" />);
    expect(await screen.findByText('boom')).toBeTruthy();
  });
});
