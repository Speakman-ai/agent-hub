import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../utils/api', () => ({ api: { getPullIntent: vi.fn() } }));

const { api } = await import('../utils/api');
const { PullIntentCard } = await import('./PullIntentCard');
const getPullIntent = api.getPullIntent as unknown as ReturnType<typeof vi.fn>;

const intent = (over: Record<string, unknown> = {}) => ({
  sessionId: 's1',
  sessionName: 'Show intent on PRs',
  agentId: 'dev',
  agentName: 'Dev Agent',
  createdAt: '2026-12-01 09:00:00',
  promptVisible: true,
  prompt: 'Add an Intent panel',
  promptTruncated: false,
  promptAt: null,
  followUpCount: 0,
  ...over,
});

async function mount(props: Record<string, unknown>) {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(React.createElement(PullIntentCard, props as any));
  });
  return tree;
}

const textOf = (tree: ReactTestRenderer, id: string) =>
  [tree.root.findByProps({ testID: id }).props.children].flat().join('');

describe('PullIntentCard', () => {
  beforeEach(() => getPullIntent.mockReset());

  it('shows the prompt and opens the session', async () => {
    getPullIntent.mockResolvedValue({ intent: intent() });
    const onOpenSession = vi.fn();
    const tree = await mount({ projectId: 'proj', prNumber: 7, onOpenSession });
    expect(textOf(tree, 'pr-intent-prompt')).toBe('Add an Intent panel');
    await act(async () => {
      tree.root.findByProps({ testID: 'pr-intent-open-session' }).props.onPress();
    });
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's1');
  });

  it('expands a long prompt', async () => {
    const prompt = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
    getPullIntent.mockResolvedValue({ intent: intent({ prompt }) });
    const tree = await mount({ projectId: 'proj', prNumber: 7 });
    expect(textOf(tree, 'pr-intent-prompt')).not.toContain('line 9');
    await act(async () => {
      tree.root.findByProps({ testID: 'pr-intent-toggle' }).props.onPress();
    });
    expect(textOf(tree, 'pr-intent-prompt')).toContain('line 9');
  });

  it('renders nothing when the PR has no session', async () => {
    getPullIntent.mockResolvedValue({ intent: null });
    const tree = await mount({ projectId: 'proj', prNumber: 7 });
    expect(tree.toJSON()).toBeNull();
  });
});
