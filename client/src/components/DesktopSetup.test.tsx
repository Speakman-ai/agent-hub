import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import DesktopSetup from './DesktopSetup';
import type { EngineChecks } from '../utils/desktopSetup';
import { DESKTOP_SETUP_ENGINE_KEY } from '../utils/desktopSetup';

const NONE: EngineChecks = {
  platform: 'darwin',
  engines: [
    { engine: 'claude-code', status: 'not_installed' },
    { engine: 'codex-cli', status: 'not_installed' },
    { engine: 'cursor-agent', status: 'not_installed' },
    { engine: 'grok-cli', status: 'not_installed' },
  ],
};

const SIGNED_IN: EngineChecks = {
  platform: 'darwin',
  engines: [
    { engine: 'claude-code', status: 'ready', auth: 'signed_in' },
    { engine: 'codex-cli', status: 'ready', auth: 'api_key' },
    { engine: 'cursor-agent', status: 'not_installed' },
    { engine: 'grok-cli', status: 'not_installed' },
  ],
};

function setup(overrides: Partial<Parameters<typeof DesktopSetup>[0]> = {}) {
  const props = {
    onOpenFolder: vi.fn(),
    onConnectHub: vi.fn(),
    onOpenSettings: vi.fn(),
    onClose: vi.fn(),
    loadChecks: vi.fn(async () => NONE),
    runTest: vi.fn(async () => ({ result: 'passed' as const, message: null })),
    loadProviderKey: vi.fn(async () => false),
    claimImport: vi.fn(async () => false),
    openImport: vi.fn(),
    ...overrides,
  };
  render(<DesktopSetup {...props} />);
  return props;
}

beforeEach(() => localStorage.clear());

describe('DesktopSetup', () => {
  it('offers the two paths, and opening a folder works with no agent CLI', async () => {
    const p = setup();
    await screen.findByTestId('setup-row-agent-cli');
    expect(screen.getByTestId('setup-row-agent-cli').dataset.state).toBe('action');
    expect(screen.getByTestId('setup-row-sign-in').dataset.state).toBe('waiting');
    expect(screen.getByText(/claude\.ai\/install\.sh/)).toBeTruthy();
    expect(screen.getByText(/do not see your shell PATH/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('setup-open-folder'));
    expect(p.onOpenFolder).toHaveBeenCalledWith(null);
    fireEvent.click(screen.getByTestId('setup-connect-hub'));
    expect(p.onConnectHub).toHaveBeenCalled();
  });

  it('Recheck runs the check again and updates the rows', async () => {
    const loadChecks = vi.fn(async (recheck: boolean) => (recheck ? SIGNED_IN : NONE));
    const p = setup({ loadChecks });
    await screen.findByTestId('setup-row-agent-cli');
    fireEvent.click(screen.getByTestId('setup-recheck-agent-cli'));
    await waitFor(() =>
      expect(screen.getByTestId('setup-row-agent-cli').dataset.state).toBe('done'),
    );
    expect(loadChecks).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId('setup-row-sign-in').dataset.state).toBe('done');
    fireEvent.change(screen.getByTestId('setup-engine'), { target: { value: 'codex-cli' } });
    expect(localStorage.getItem(DESKTOP_SETUP_ENGINE_KEY)).toBe('codex-cli');
    fireEvent.click(screen.getByTestId('setup-open-folder'));
    expect(p.onOpenFolder).toHaveBeenCalledWith('codex-cli');
    expect(screen.getByTestId('setup-skip').textContent).toBe('Done');
  });

  it('labels editor AI as separate from agent chat and opens AI providers', async () => {
    const p = setup();
    const row = await screen.findByTestId('setup-row-editor-ai');
    expect(row.textContent).toMatch(/not needed for agent chat/);
    fireEvent.click(screen.getByText('Add a key in AI providers'));
    expect(p.onOpenSettings).toHaveBeenCalledWith('settings:ai-providers');
  });

  it('tests an engine with no cheap sign-in check only when pressed', async () => {
    const checks: EngineChecks = {
      platform: 'linux',
      engines: [{ engine: 'grok-cli', status: 'ready', auth: 'unknown' }],
    };
    const p = setup({ loadChecks: vi.fn(async () => checks) });
    await screen.findByTestId('setup-row-sign-in');
    expect(screen.getByTestId('setup-row-sign-in').dataset.state).toBe('unknown');
    expect(p.runTest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('setup-test-grok-cli'));
    await waitFor(() => expect(screen.getByTestId('setup-row-sign-in').dataset.state).toBe('done'));
    expect(p.runTest).toHaveBeenCalledWith('grok-cli');
  });

  it('shows the import row only when the shared offer is claimed, once', async () => {
    const claimImport = vi.fn(async () => true);
    const p = setup({ claimImport });
    fireEvent.click(await screen.findByText('Import'));
    expect(p.openImport).toHaveBeenCalled();
    expect(claimImport).toHaveBeenCalledTimes(1);
  });

  it('leaving before the checklist loads does not use up the import offer', async () => {
    let finish: (c: EngineChecks) => void = () => {};
    const loadChecks = vi.fn(
      () =>
        new Promise<EngineChecks>((resolve) => {
          finish = resolve;
        }),
    );
    const claimImport = vi.fn(async () => true);
    const p = setup({ loadChecks, claimImport });
    fireEvent.click(screen.getByTestId('setup-open-folder'));
    expect(p.onOpenFolder).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(claimImport).not.toHaveBeenCalled();
    finish(NONE);
    await screen.findByTestId('setup-row-import');
    expect(claimImport).toHaveBeenCalledTimes(1);
  });

  it('setup closed before the checklist loads never claims the import offer', async () => {
    let finish: (c: EngineChecks) => void = () => {};
    const claimImport = vi.fn(async () => true);
    const view = render(
      <DesktopSetup
        onOpenFolder={vi.fn()}
        onConnectHub={vi.fn()}
        onOpenSettings={vi.fn()}
        onClose={vi.fn()}
        loadChecks={() =>
          new Promise<EngineChecks>((resolve) => {
            finish = resolve;
          })
        }
        loadProviderKey={async () => false}
        claimImport={claimImport}
      />,
    );
    view.unmount();
    finish(NONE);
    await new Promise((r) => setTimeout(r, 10));
    expect(claimImport).not.toHaveBeenCalled();
  });

  it('hides the import row when it was asked before', async () => {
    setup({ claimImport: vi.fn(async () => false) });
    await screen.findByTestId('setup-row-agent-cli');
    expect(screen.queryByTestId('setup-row-import')).toBeNull();
  });

  it('can be skipped', async () => {
    const p = setup();
    fireEvent.click(screen.getByTestId('setup-skip'));
    expect(p.onClose).toHaveBeenCalled();
  });
});
