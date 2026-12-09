import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import SessionContextUsagePanel from './SessionContextUsagePanel';
import { api } from '../utils/api';

describe('SessionContextUsagePanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the total, percent, and non-empty categories', async () => {
    vi.spyOn(api, 'getSessionContextUsage').mockResolvedValue({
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
    render(<SessionContextUsagePanel sessionId="s1" onClose={() => {}} pollMs={60_000} />);
    await waitFor(() =>
      expect(screen.getByTestId('context-usage-percent').textContent).toBe('73% Full'),
    );
    expect(screen.getByTestId('context-usage-total').textContent).toBe('146K / 200K Tokens');
    expect(screen.getByTestId('context-usage-row-system').textContent).toContain('1.7K');
    expect(screen.queryByTestId('context-usage-row-wiki')).toBeNull();
  });

  it('marks estimates and closes on the X button', async () => {
    vi.spyOn(api, 'getSessionContextUsage').mockResolvedValue({
      sessionId: 's2',
      engine: 'cursor-agent',
      model: 'auto',
      source: 'estimated',
      totalTokens: 2000,
      contextWindow: null,
      percent: null,
      categories: [{ key: 'conversation', label: 'Conversation', tokens: 2000 }],
      updatedAt: null,
    });
    const onClose = vi.fn();
    render(<SessionContextUsagePanel sessionId="s2" onClose={onClose} pollMs={60_000} />);
    await waitFor(() =>
      expect(screen.getByTestId('context-usage-total').textContent).toBe('~2K Tokens'),
    );
    expect(screen.getByText(/Estimated from message size/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Close context usage/i }));
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps the current session when a slow response for the previous one lands late', async () => {
    const make = (id: string, total: number) => ({
      sessionId: id,
      engine: 'claude-code',
      model: 'opus',
      source: 'reported' as const,
      totalTokens: total,
      contextWindow: 200_000,
      percent: (total / 200_000) * 100,
      categories: [{ key: 'conversation' as const, label: 'Conversation', tokens: total }],
      updatedAt: null,
    });
    let resolveA!: (v: ReturnType<typeof make>) => void;
    vi.spyOn(api, 'getSessionContextUsage').mockImplementation((id: string) =>
      id === 'A'
        ? new Promise((r) => {
            resolveA = r;
          })
        : Promise.resolve(make('B', 20_000)),
    );
    const { rerender } = render(
      <SessionContextUsagePanel sessionId="A" onClose={() => {}} pollMs={60_000} />,
    );
    rerender(<SessionContextUsagePanel sessionId="B" onClose={() => {}} pollMs={60_000} />);
    await waitFor(() =>
      expect(screen.getByTestId('context-usage-total').textContent).toBe('20K / 200K Tokens'),
    );
    await act(async () => {
      resolveA(make('A', 150_000));
    });
    expect(screen.getByTestId('context-usage-total').textContent).toBe('20K / 200K Tokens');
  });

  it('lists loaded rules with source, reason and size, the index and the warning', async () => {
    vi.spyOn(api, 'getSessionContextUsage').mockResolvedValue({
      sessionId: 's3',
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
            name: 'CLAUDE.md',
            source: 'claude-md',
            path: 'CLAUDE.md',
            reason: 'always',
            file: null,
            bytes: 13_000,
          },
          {
            name: 'server-ts',
            source: 'agent-hub',
            path: '.agent-hub/rules/server-ts.md',
            reason: 'glob',
            file: 'server/chat.ts',
            bytes: 800,
          },
          {
            name: 'personal:tone',
            source: 'personal',
            path: '',
            reason: 'requested',
            file: null,
            bytes: 120,
          },
        ],
        indexed: [{ name: 'deploy', source: 'agent-hub', mode: 'agent', globs: [] }],
        nativeSkipped: [],
      },
    });
    render(<SessionContextUsagePanel sessionId="s3" onClose={() => {}} pollMs={60_000} />);
    await waitFor(() => expect(screen.getAllByTestId('context-usage-rule')).toHaveLength(3));
    const rows = screen.getAllByTestId('context-usage-rule').map((r) => r.textContent);
    expect(rows[0]).toContain('CLAUDE.md');
    expect(rows[0]).toContain('Always applies');
    expect(rows[0]).toContain('12.7 KB');
    expect(rows[1]).toContain('Matched server/chat.ts');
    expect(rows[1]).toContain('.agent-hub/rules');
    expect(rows[2]).toContain('Personal');
    expect(rows[2]).toContain('Requested by agent');
    expect(screen.getByTestId('context-usage-rules-warning').textContent).toContain('12 KB');
    expect(screen.getByTestId('context-usage-rules-indexed').textContent).toContain(
      '1 indexed, not loaded',
    );
    expect(screen.getByTestId('context-usage-rules-indexed').textContent).toContain('deploy');
  });

  it('shows no rules group when the turn did not resolve rules', async () => {
    vi.spyOn(api, 'getSessionContextUsage').mockResolvedValue({
      sessionId: 's4',
      engine: 'claude-code',
      model: 'opus',
      source: 'estimated',
      totalTokens: 10,
      contextWindow: null,
      percent: null,
      categories: [{ key: 'conversation', label: 'Conversation', tokens: 10 }],
      updatedAt: null,
      rules: null,
    });
    render(<SessionContextUsagePanel sessionId="s4" onClose={() => {}} pollMs={60_000} />);
    await waitFor(() => expect(screen.getByTestId('context-usage-total')).toBeTruthy());
    expect(screen.queryByTestId('context-usage-rules')).toBeNull();
  });

  it('bounds the panel height and scrolls the body below a fixed header', async () => {
    vi.spyOn(api, 'getSessionContextUsage').mockResolvedValue({
      sessionId: 's5',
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
          source: 'agent-hub' as const,
          path: `.agent-hub/rules/r${i}.md`,
          reason: 'always' as const,
          file: null,
          bytes: 10,
        })),
        indexed: [],
        nativeSkipped: [],
      },
    });
    render(<SessionContextUsagePanel sessionId="s5" onClose={() => {}} pollMs={60_000} />);
    await waitFor(() => expect(screen.getAllByTestId('context-usage-rule')).toHaveLength(60));
    const panel = screen.getByTestId('session-context-usage-panel');
    const body = screen.getByTestId('context-usage-body');
    expect(panel.className).toMatch(/max-h-\[/);
    expect(body.className).toContain('overflow-y-auto');
    expect(body.contains(screen.getAllByTestId('context-usage-rule')[59])).toBe(true);
    expect(body.contains(screen.getByRole('button', { name: /Close context usage/i }))).toBe(false);
  });
});
