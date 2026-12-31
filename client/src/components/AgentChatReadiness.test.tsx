import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AgentChatReadinessRow, { useAgentChatReadiness } from './AgentChatReadiness';
import type { EngineChecks } from '../utils/desktopSetup';

function Harness({
  engine,
  enabled,
  load,
  onOpenSettings = vi.fn(),
}: {
  engine: string;
  enabled: boolean;
  load: (recheck: boolean) => Promise<EngineChecks>;
  onOpenSettings?: (view: string) => void;
}) {
  const state = useAgentChatReadiness(engine, enabled, load);
  return (
    <>
      <AgentChatReadinessRow state={state} onOpenSettings={onOpenSettings} />
      <div data-testid="block">{state.block ?? ''}</div>
    </>
  );
}

const noCli: EngineChecks = {
  platform: 'darwin',
  engines: [{ engine: 'claude-code', status: 'not_installed' }],
};
const ready: EngineChecks = {
  platform: 'darwin',
  engines: [{ engine: 'claude-code', status: 'ready', auth: 'signed_in' }],
};

describe('AgentChatReadiness', () => {
  it('with no agent CLI, says what agent chat needs instead of letting a send fail', async () => {
    const onOpenSettings = vi.fn();
    render(
      <Harness
        engine="claude-code"
        enabled
        load={vi.fn(async () => noCli)}
        onOpenSettings={onOpenSettings}
      />,
    );
    const row = await screen.findByTestId('agent-chat-readiness');
    expect(row.textContent).toMatch(/Claude Code, which is not installed/);
    expect(row.textContent).toMatch(/claude\.ai\/install\.sh/);
    expect(screen.getByTestId('block').textContent).toMatch(/Agent chat needs/);
    fireEvent.click(screen.getByText(/Set the CLI path/));
    expect(onOpenSettings).toHaveBeenCalledWith('settings:general');
  });

  it('Recheck clears the row once the CLI starts', async () => {
    const load = vi.fn(async (recheck: boolean) => (recheck ? ready : noCli));
    render(<Harness engine="claude-code" enabled load={load} />);
    await screen.findByTestId('agent-chat-readiness');
    fireEvent.click(screen.getByTestId('setup-recheck-agent-cli'));
    await waitFor(() => expect(screen.queryByTestId('agent-chat-readiness')).toBeNull());
    expect(screen.getByTestId('block').textContent).toBe('');
  });

  it('a late answer to an older check does not overwrite the latest one', async () => {
    const pending: Array<(c: EngineChecks) => void> = [];
    const load = vi.fn(
      () =>
        new Promise<EngineChecks>((resolve) => {
          pending.push(resolve);
        }),
    );
    const { rerender } = render(<Harness engine="codex-cli" enabled load={load} />);
    rerender(<Harness engine="claude-code" enabled load={load} />);
    await waitFor(() => expect(pending).toHaveLength(2));
    // The latest check (claude-code) answers first: ready.
    pending[1](ready);
    await waitFor(() => expect(screen.getByTestId('block').textContent).toBe(''));
    // The older one answers late with Claude Code missing; it is ignored.
    pending[0](noCli);
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByTestId('agent-chat-readiness')).toBeNull();
    expect(screen.getByTestId('block').textContent).toBe('');
  });

  it('does nothing off the desktop app local server', async () => {
    const load = vi.fn(async () => noCli);
    render(<Harness engine="claude-code" enabled={false} load={load} />);
    await new Promise((r) => setTimeout(r, 10));
    expect(load).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-chat-readiness')).toBeNull();
  });

  it('unblocks when switching from a blocked local session to one that runs elsewhere', async () => {
    const load = vi.fn(async () => noCli);
    const { rerender } = render(<Harness engine="claude-code" enabled load={load} />);
    await screen.findByTestId('agent-chat-readiness');
    rerender(<Harness engine="claude-code" enabled={false} load={load} />);
    expect(screen.queryByTestId('agent-chat-readiness')).toBeNull();
    expect(screen.getByTestId('block').textContent).toBe('');
  });
});
