import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock('lucide-react-native', () => ({ X: 'X' }));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const getSessionContextUsage = vi.fn();
vi.mock('../utils/api', () => ({ api: { getSessionContextUsage } }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: MobileContextUsagePanel } = await import('./MobileContextUsagePanel');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

function text(renderer: ReactTestRenderer, testID: string): string {
  const node = renderer.root.findByProps({ testID });
  return ([] as unknown[]).concat(node.props.children).join('');
}

describe('MobileContextUsagePanel', () => {
  it('renders the breakdown and closes', async () => {
    getSessionContextUsage.mockResolvedValue({
      sessionId: 's1',
      engine: 'claude-code',
      model: 'opus',
      source: 'reported',
      totalTokens: 146_000,
      contextWindow: 200_000,
      percent: 73,
      categories: [
        { key: 'system', label: 'System prompt', tokens: 1700 },
        { key: 'wiki', label: 'Wiki & retrieval', tokens: 0 },
        { key: 'conversation', label: 'Conversation', tokens: 144_300 },
      ],
      updatedAt: null,
    });
    const onClose = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <MobileContextUsagePanel sessionId="s1" onClose={onClose} pollMs={60_000} />,
      );
    });
    expect(getSessionContextUsage).toHaveBeenCalledWith('s1');
    expect(text(renderer, 'mobile-context-usage-percent')).toBe('73% Full');
    expect(text(renderer, 'mobile-context-usage-total')).toBe('146K / 200K Tokens');
    expect(
      renderer.root.findAllByProps({ testID: 'mobile-context-usage-row-system' }),
    ).toHaveLength(1);
    expect(renderer.root.findAllByProps({ testID: 'mobile-context-usage-row-wiki' })).toHaveLength(
      0,
    );
    act(() => renderer.root.findByProps({ testID: 'mobile-context-usage-close' }).props.onPress());
    expect(onClose).toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('lists loaded rules, the warning and the indexed rules on request', async () => {
    getSessionContextUsage.mockResolvedValue({
      sessionId: 's9',
      engine: 'cursor-agent',
      model: 'auto',
      source: 'estimated',
      totalTokens: 5000,
      contextWindow: null,
      percent: null,
      categories: [{ key: 'rules', label: 'Rules & context files', tokens: 5000 }],
      updatedAt: null,
      rules: {
        alwaysBytes: 13_000,
        warnings: ['Always-on rules total 12.7 KB, over the 12 KB budget.'],
        loaded: [
          {
            name: 'server-ts',
            source: 'agent-hub',
            path: '.agent-hub/rules/server-ts.md',
            reason: 'glob',
            file: 'server/chat.ts',
            bytes: 800,
          },
          {
            name: 'deploy',
            source: 'agent-hub',
            path: '.agent-hub/rules/deploy.md',
            reason: 'requested',
            file: null,
            bytes: 2048,
          },
        ],
        indexed: [{ name: 'client', source: 'cursor', mode: 'auto', globs: ['client/**'] }],
        nativeSkipped: [],
      },
    });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <MobileContextUsagePanel sessionId="s9" onClose={() => {}} pollMs={60_000} />,
      );
    });
    const rows = renderer.root.findAllByProps({ testID: 'mobile-context-usage-rule' });
    expect(rows).toHaveLength(2);
    const rowText = (i: number) =>
      rows[i]
        .findAllByType('Text' as any)
        .map((t) => ([] as unknown[]).concat(t.props.children).join(''))
        .join(' ');
    expect(rowText(0)).toContain('Matched server/chat.ts');
    expect(rowText(0)).toContain('800 B');
    expect(rowText(1)).toContain('Requested by agent');
    expect(rowText(1)).toContain('2 KB');
    expect(text(renderer, 'mobile-context-usage-rules-warning')).toContain('12 KB');
    expect(
      renderer.root.findAllByProps({ testID: 'mobile-context-usage-rule-indexed' }),
    ).toHaveLength(0);
    await act(async () => {
      renderer.root
        .findByProps({ testID: 'mobile-context-usage-rules-indexed-toggle' })
        .props.onPress();
    });
    expect(text(renderer, 'mobile-context-usage-rule-indexed')).toBe(
      'client (.cursor/rules, files: client/**)',
    );
  });

  it('scrolls the body within half the window so long rule lists stay reachable', async () => {
    getSessionContextUsage.mockResolvedValue({
      sessionId: 's10',
      engine: 'cursor-agent',
      model: 'auto',
      source: 'estimated',
      totalTokens: 10,
      contextWindow: null,
      percent: null,
      categories: [{ key: 'rules', label: 'Rules & context files', tokens: 10 }],
      updatedAt: null,
      rules: {
        alwaysBytes: 0,
        warnings: [],
        loaded: Array.from({ length: 60 }, (_, i) => ({
          name: `r${i}`,
          source: 'agent-hub',
          path: `.agent-hub/rules/r${i}.md`,
          reason: 'always',
          file: null,
          bytes: 10,
        })),
        indexed: [],
        nativeSkipped: [],
      },
    });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <MobileContextUsagePanel sessionId="s10" onClose={() => {}} pollMs={60_000} />,
      );
    });
    const body = renderer.root.findByProps({ testID: 'mobile-context-usage-body' });
    expect(body.type).toBe('ScrollView');
    expect(body.props.style).toEqual({ maxHeight: 400 });
    expect(body.findAllByProps({ testID: 'mobile-context-usage-rule' })).toHaveLength(60);
    // The header and close button sit outside the scrolling body.
    expect(body.findAllByProps({ testID: 'mobile-context-usage-close' })).toHaveLength(0);
  });
});
