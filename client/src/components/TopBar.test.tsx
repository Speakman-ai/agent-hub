import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const TopBar = (await import('./TopBar')).default;

const baseAgent = {
  id: 'agent-1',
  name: 'Hub Frontend',
  color: '#8B5CF6',
  cwd: '/tmp/agent-hub',
};

function renderTopBar(overrides: any = {}) {
  const props = {
    agent: baseAgent,
    onNewSession: () => {},
    onToggleSidebar: () => {},
    sessionEngine: 'claude-code',
    onEngineChange: vi.fn(),
    sessionModel: 'claude-opus-4-8',
    onModelChange: vi.fn(),
    messages: [],
    activeSessionId: 'session-1',
    activeSessionState: 'reviewing',
    projectId: 'proj-a',
    showToast: () => {},
    onOpenForward: () => {},
    canForward: false,
    ...overrides,
  };
  const utils = render(<TopBar {...props} />);
  return { ...utils, props };
}

describe('<TopBar /> engine picker', () => {
  it.each([
    undefined,
    { engineValidModels: { 'claude-code': ['claude-opus-5-5', 'claude-fable-5-2'] } },
  ])('offers Opus 5.5 with and without server model configuration (%j)', (modelConfig) => {
    const onModelChange = vi.fn();
    renderTopBar({ modelConfig, onModelChange, sessionModel: 'claude-fable-5-2' });
    fireEvent.click(screen.getByTitle(/^Model: /));
    fireEvent.click(screen.getByText('Opus 5.5'));
    expect(onModelChange).toHaveBeenCalledWith('claude-opus-5-5');
  });

  it('offers Sonnet 5.5 and hides retired Claude models in the offline fallback list', () => {
    const onModelChange = vi.fn();
    renderTopBar({ onModelChange, sessionModel: 'claude-opus-5-5' });
    fireEvent.click(screen.getByTitle(/^Model: /));
    for (const retired of ['Opus 5', 'Opus 4.8', 'Opus 4.7', 'Opus 4.6', 'Sonnet 5', 'Fable 5.1']) {
      expect(screen.queryByText(retired)).toBeNull();
    }
    expect(screen.getByText('Fable 5.2')).toBeTruthy();
    fireEvent.click(screen.getByText('Sonnet 5.5'));
    expect(onModelChange).toHaveBeenCalledWith('claude-sonnet-5-5');
  });

  it.each([
    ['claude-opus-4-8', 'Opus 4.8', undefined],
    [
      'claude-sonnet-5',
      'Sonnet 5',
      { engineValidModels: { 'claude-code': ['claude-opus-5-5', 'claude-sonnet-5-5'] } },
    ],
  ])('labels a session on retired %s by its real model', (sessionModel, label, modelConfig) => {
    renderTopBar({ modelConfig, sessionModel });
    const trigger = screen.getByTitle(`Model: ${label}`);
    const labelsBeforeOpen = screen.getAllByText(label).length;
    fireEvent.click(trigger);
    // Still labelled correctly, but not offered as a selectable option.
    expect(screen.getAllByText(label)).toHaveLength(labelsBeforeOpen);
    expect(screen.queryByText('✓')).toBeNull();
    expect(screen.getByText('Opus 5.5')).toBeTruthy();
  });

  it.each([
    ['gpt-6-sol', 'GPT-6 Sol'],
    ['gpt-6-luna', 'GPT-6 Luna'],
  ])('offers advertised %s and forwards its model ID', (id, label) => {
    const onModelChange = vi.fn();
    renderTopBar({
      sessionEngine: 'codex-cli',
      sessionModel: 'gpt-6-astra',
      onModelChange,
      modelConfig: { engineValidModels: { 'codex-cli': ['gpt-6-astra', id] } },
    });
    fireEvent.click(screen.getByTitle(/^Model: /));
    fireEvent.click(screen.getByText(label));
    expect(onModelChange).toHaveBeenCalledWith(id);
  });

  it('hides unadvertised GPT-6 tiers', () => {
    renderTopBar({
      sessionEngine: 'codex-cli',
      sessionModel: 'gpt-6-astra',
      modelConfig: { engineValidModels: { 'codex-cli': ['gpt-6-astra'] } },
    });
    fireEvent.click(screen.getByTitle(/^Model: /));
    expect(screen.queryByText('GPT-6 Sol')).toBeNull();
    expect(screen.queryByText('GPT-6 Luna')).toBeNull();
  });

  it('does not render the Ask/Agent mode toggle (removed from the top bar)', () => {
    renderTopBar();
    // The toggle was the only control with an "Ask mode: …" title.
    expect(screen.queryByTitle(/Ask mode/i)).toBeNull();
  });

  it('renders the active session lifecycle icon in the header', () => {
    renderTopBar();
    expect(screen.getByTestId('topbar-session-state-icon')).toHaveAttribute(
      'data-session-state',
      'reviewing',
    );
  });

  it('renders the active session id truncated in the header', () => {
    renderTopBar({ activeSessionId: 'session-debug-123' });
    const sessionId = screen.getByTestId('topbar-session-id');
    expect((sessionId as any).textContent).toContain('Session');
    expect((sessionId as any).textContent).toContain('…ebug-123');
    expect((sessionId as any).textContent).not.toContain('session-debug-123');
    expect(sessionId!).toHaveAttribute('title', 'Copy session id: session-debug-123');
  });

  it('does not show the agent working directory in the header', () => {
    renderTopBar();
    expect(screen.queryByText('/tmp/agent-hub')).toBeNull();
  });

  it('hides the session lifecycle icon when no session is active', () => {
    renderTopBar({ activeSessionId: null });
    expect(screen.queryByTestId('topbar-session-state-icon')).toBeNull();
  });

  it('renders the current engine label in the dropdown trigger', () => {
    renderTopBar({ sessionEngine: 'claude-code' });
    const trigger = screen.getByRole('button', { name: /select engine/i });
    expect((trigger as any).textContent).toMatch(/Claude Code/);
  });

  it('opens the engine dropdown and calls onEngineChange with cursor-agent', () => {
    const onEngineChange = vi.fn();
    renderTopBar({ sessionEngine: 'claude-code', onEngineChange });

    const trigger = screen.getByRole('button', { name: /select engine/i });
    fireEvent.click(trigger as any);

    // Both engine options should now be visible in the dropdown
    expect(screen.getByText('Cursor Agent')).toBeTruthy();

    fireEvent.click(screen.getByText('Cursor Agent' as any) as any);
    expect(onEngineChange!).toHaveBeenCalledWith('cursor-agent');
  });

  it('reflects cursor-agent as the active engine when selected', () => {
    renderTopBar({ sessionEngine: 'cursor-agent', sessionModel: 'composer-2.5' });
    const trigger = screen.getByRole('button', { name: /select engine/i });
    expect((trigger as any).textContent).toMatch(/Cursor Agent/);

    fireEvent.click(trigger as any);
    // Active option should have the checkmark
    const cursorOption = screen
      .getAllByRole('button')
      .find(
        (b: any) =>
          (b as any).textContent.includes('Cursor Agent') && (b as any).textContent.includes('✓'),
      );
    expect(cursorOption!).toBeTruthy();
  });

  it('hides engines with no authenticated models when modelConfig is provided', () => {
    renderTopBar({
      sessionEngine: 'claude-code',
      modelConfig: {
        defaultModel: 'claude-opus-4-8',
        engineDefaultModels: {
          'claude-code': 'claude-opus-4-8',
          'cursor-agent': '',
          'codex-cli': '',
        },
        engineValidModels: {
          'claude-code': ['claude-opus-4-8'],
          'cursor-agent': [],
          'codex-cli': [],
        },
      },
    });
    const trigger = screen.getByRole('button', { name: /select engine/i });
    fireEvent.click(trigger as any);
    expect(screen.queryByText('Cursor Agent')).toBeNull();
    expect(screen.queryByText(/^Codex$/)).toBeNull();
    // Engine label appears on the trigger and again inside the open dropdown.
    expect(screen.getAllByText('Claude Code').length).toBeGreaterThan(0);
  });

  it('does not list Gemini CLI as an engine option', () => {
    renderTopBar({ sessionEngine: 'claude-code' });
    const trigger = screen.getByRole('button', { name: /select engine/i });
    fireEvent.click(trigger as any);
    expect(screen.queryByText('Gemini CLI')).toBeNull();
  });

  it('lists Codex as a selectable engine option and calls onEngineChange with codex-cli', () => {
    const onEngineChange = vi.fn();
    renderTopBar({ sessionEngine: 'claude-code', onEngineChange });
    const trigger = screen.getByRole('button', { name: /select engine/i });
    fireEvent.click(trigger as any);

    // Use getAllByText since "Codex" can appear in the dropdown plus any
    // model-preview text — we only care that at least one option is clickable.
    const codexOption = screen
      .getAllByRole('button')
      .find(
        (b: any) =>
          /^\s*Codex(\s|$)/.test((b as any).textContent || '') &&
          !(b as any).textContent.includes('Model:'),
      );
    expect(codexOption!).toBeTruthy();
    fireEvent.click(codexOption as any);
    expect(onEngineChange!).toHaveBeenCalledWith('codex-cli');
  });

  it('reflects codex-cli as the active engine and exposes current Codex models', () => {
    // Regression: previously the Codex dropdown offered gpt-5, gpt-5-mini,
    // gpt-5-codex, gpt-5.2-codex, and gpt-5.1-codex-max — all rejected with
    // HTTP 400 under ChatGPT OAuth. The current allowlist must only offer
    // models the ChatGPT backend accepts. Sol is capability-gated by the
    // server and included in the offline fallback for the web picker.
    renderTopBar({ sessionEngine: 'codex-cli', sessionModel: 'gpt-5.6-sol' });
    const trigger = screen.getByRole('button', { name: /select engine/i });
    expect((trigger as any).textContent).toMatch(/Codex/);

    const modelTrigger = screen.getByTitle(/^Model: /);
    fireEvent.click(modelTrigger as any);
    // Present:
    expect(screen.getAllByText(/^GPT-5.6 Sol$/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^GPT-5.5$/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^GPT-5.4$/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/GPT-5.4 Mini/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^GPT-5.2$/).length).toBeGreaterThan(0);
    // Absent (deprecated / rejected under ChatGPT OAuth):
    expect(screen.queryByText(/^GPT-5.6$/)).toBeNull();
    expect(screen.queryByText(/GPT-5.3 Codex/)).toBeNull();
    expect(screen.queryByText(/GPT-5.2 Codex/)).toBeNull();
    expect(screen.queryByText(/GPT-5.1 Codex Max/)).toBeNull();
    expect(screen.queryByText(/^GPT-5 Codex$/)).toBeNull();
    expect(screen.queryByText(/^GPT-5$/)).toBeNull();
    expect(screen.queryByText(/GPT-5 Mini/)).toBeNull();
  });

  it.each([
    ['cursor-agent', 'grok-4.7-high', 'grok-4.7-high-fast'],
    ['grok-cli', 'grok-4.7', 'grok-4.7-build-fast'],
  ])(
    'offers Grok 4.7 and Fast for %s and forwards the selected CLI ID',
    (engine, model, fastModel) => {
      const onModelChange = vi.fn();
      renderTopBar({ sessionEngine: engine, sessionModel: model, onModelChange });
      fireEvent.click(screen.getByTitle(/^Model: /));
      expect(screen.getAllByText('Grok 4.7').length).toBeGreaterThan(0);
      fireEvent.click(screen.getByText('Grok 4.7 Fast'));
      expect(onModelChange).toHaveBeenCalledWith(fastModel);
    },
  );

  it('shows Cursor Grok 4.6, Composer 2.5 and Cursor Grok 4.5 for cursor-agent', () => {
    renderTopBar({ sessionEngine: 'cursor-agent', sessionModel: 'cursor-grok-4.6-high' });
    // The model trigger surfaces by its title attribute
    const modelTrigger = screen.getByTitle(/^Model: /);
    fireEvent.click(modelTrigger as any);
    expect(screen.getAllByText('Composer 2.5').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Cursor Grok 4.5').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Cursor Grok 4.6').length).toBeGreaterThan(0);
    // No other cursor models (Codex variants, auto, composer-2-fast, legacy
    // composer-2) should be rendered.
    expect(screen.queryByText(/GPT-5.3 Codex/)).toBeNull();
    expect(screen.queryByText(/Composer 2 Fast/)).toBeNull();
    expect(screen.queryByText(/^Composer 2$/)).toBeNull();
    expect(screen.queryByText(/^Auto$/)).toBeNull();
  });
});

describe('<TopBar /> reviewer-agent "+ New" gating', () => {
  it('renders the "+ New" button for non-reviewer agents', () => {
    renderTopBar({ agent: { ...baseAgent, role: 'lead' } });
    expect(screen.getByRole('button', { name: '+ New' })).toBeTruthy();
  });

  it('hides the "+ New" button when the active agent has role=reviewer', () => {
    renderTopBar({ agent: { ...baseAgent, role: 'reviewer' } });
    // The "+ New" button is the only button whose visible label is "+ New".
    expect(screen.queryByRole('button', { name: '+ New' })).toBeNull();
  });

  it('calls onNewSession when the "+ New" button is clicked', () => {
    const onNewSession = vi.fn();
    renderTopBar({ agent: { ...baseAgent, role: 'lead' }, onNewSession });
    fireEvent.click(screen.getByRole('button', { name: '+ New' } as any) as any);
    expect(onNewSession!).toHaveBeenCalledTimes(1);
  });
});

describe('<TopBar /> retired designs chrome', () => {
  it('does not render the link-a-design button', () => {
    renderTopBar({
      onOpenLinkDesign: vi.fn(),
      canLinkDesign: true,
      linkedDesignActive: true,
    });
    expect(screen.queryByTestId('topbar-link-design')).toBeNull();
    expect(screen.queryByLabelText(/link a design/i)).toBeNull();
  });
});

describe('<TopBar /> accent color', () => {
  it('uses accentColor for the header dot and border when provided', () => {
    const { container } = renderTopBar({
      accentColor: '#10B981',
      agent: { ...baseAgent, color: '#8B5CF6' },
    });
    const header = container.firstChild;
    expect((header as any).style.borderBottomColor).toBe('rgb(16, 185, 129)');
    const dot = container.querySelector('.rounded-full');
    expect((dot as any).style.backgroundColor).toBe('rgb(16, 185, 129)');
  });
});

describe('<TopBar /> computer tool switch', () => {
  it('shows the session state and asks to flip it', () => {
    const onComputerToolChange = vi.fn();
    const { rerender, props } = renderTopBar({ computerToolOn: false, onComputerToolChange });
    const toggle = screen.getByTestId('session-computer-tool-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toContain('Off');
    fireEvent.click(toggle);
    expect(onComputerToolChange).toHaveBeenCalledWith(true);

    rerender(<TopBar {...props} computerToolOn onComputerToolChange={onComputerToolChange} />);
    fireEvent.click(screen.getByTestId('session-computer-tool-toggle'));
    expect(onComputerToolChange).toHaveBeenLastCalledWith(false);
  });

  it('is hidden when no handler is wired', () => {
    renderTopBar();
    expect(screen.queryByTestId('session-computer-tool-toggle')).toBeNull();
  });
  it('marks an inherited value and offers a reset only for a session override', () => {
    const onComputerToolChange = vi.fn();
    const inherited = { enabled: true, overridden: false, agentDefault: true };
    const { rerender, props } = renderTopBar({
      computerToolOn: true,
      computerToolSetting: inherited,
      onComputerToolChange,
    });
    expect(screen.getByTestId('session-computer-tool-source').textContent).toBe('· default');
    expect(screen.queryByTestId('session-computer-tool-reset')).toBeNull();

    const override = { enabled: false, overridden: true, agentDefault: true };
    rerender(
      <TopBar
        {...props}
        computerToolOn={false}
        computerToolSetting={override}
        onComputerToolChange={onComputerToolChange}
      />,
    );
    expect(screen.getByTestId('session-computer-tool-source').textContent).toBe('· this chat');
    const reset = screen.getByTestId('session-computer-tool-reset');
    expect(reset.textContent).toBe('Use agent default (On)');
    fireEvent.click(reset);
    expect(onComputerToolChange).toHaveBeenLastCalledWith(null);
  });
});

describe('<TopBar /> Open in Code mode', () => {
  const session = {
    id: 'session-1',
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
    runner_machine_name: 'Ana Mac',
    runner_online: true,
  };

  function withBridge(bridge: Record<string, unknown> | undefined, run: () => void) {
    const previous = window.electronAPI;
    (window as any).electronAPI = bridge;
    try {
      run();
    } finally {
      (window as any).electronAPI = previous;
    }
  }

  it('keeps Open in Code mode on older desktop apps without codeView and calls the legacy bridge', async () => {
    const openCodeMode = vi.fn().mockResolvedValue({ ok: true });
    const bridge = { desktopRunnerMachineId: 'mac-1', openCodeMode };
    const previous = window.electronAPI;
    (window as any).electronAPI = bridge;
    try {
      renderTopBar({ desktopRunSession: session });
      fireEvent.click(screen.getByTestId('topbar-open-code-mode'));
      expect(openCodeMode).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'proj-a', sessionId: 'session-1' }),
      );
    } finally {
      (window as any).electronAPI = previous;
    }
  });

  it('shows the error when the desktop app refuses', async () => {
    const showToast = vi.fn();
    const openCodeMode = vi.fn().mockResolvedValue({ ok: false, error: 'No folder here.' });
    const previous = window.electronAPI;
    (window as any).electronAPI = { desktopRunnerMachineId: 'mac-1', openCodeMode };
    try {
      renderTopBar({ desktopRunSession: session, showToast });
      fireEvent.click(screen.getByTestId('topbar-open-code-mode'));
      await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('No folder here.', 'error'));
    } finally {
      (window as any).electronAPI = previous;
    }
  });

  it('is hidden in a browser', () => {
    withBridge(undefined, () => {
      renderTopBar({ desktopRunSession: session });
      expect(screen.queryByTestId('topbar-open-code-mode')).toBeNull();
    });
  });

  it('says where it opens, disabled, in the desktop app on another machine', () => {
    withBridge({ desktopRunnerMachineId: 'other', openCodeMode: vi.fn() }, () => {
      renderTopBar({ desktopRunSession: session });
      expect(screen.queryByTestId('topbar-open-code-mode')).toBeNull();
      const elsewhere = screen.getByTestId('topbar-code-mode-elsewhere') as HTMLButtonElement;
      expect(elsewhere.textContent).toBe('Code mode: Opens on Ana Mac');
      expect(elsewhere.disabled).toBe(true);
    });
  });

  it('shows neither in a browser, which never has Code mode', () => {
    withBridge(undefined, () => {
      renderTopBar({ desktopRunSession: session });
      expect(screen.queryByTestId('topbar-code-mode-elsewhere')).toBeNull();
    });
  });

  it('is hidden for sessions the Hub runs', () => {
    withBridge({ desktopRunnerMachineId: 'mac-1', openCodeMode: vi.fn() }, () => {
      renderTopBar({ desktopRunSession: { id: 'session-1', runner_kind: null } });
      expect(screen.queryByTestId('topbar-open-code-mode')).toBeNull();
    });
  });
});

describe('<TopBar /> Review', () => {
  const session = {
    id: 'session-1',
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
    runner_online: true,
  };

  async function withMachine(machineId: string | null, run: () => void | Promise<void>) {
    const { api } = await import('../utils/api');
    const spy = vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: null,
      history: [],
      running: false,
    });
    const previous = window.electronAPI;
    (window as any).electronAPI = machineId ? { desktopRunnerMachineId: machineId } : undefined;
    try {
      await run();
    } finally {
      (window as any).electronAPI = previous;
      spy.mockRestore();
    }
  }

  it('shows for a session that runs on this machine', async () => {
    await withMachine('mac-1', () => {
      renderTopBar({ desktopRunSession: session });
      expect(screen.getByTestId('on-demand-review-start')).toBeTruthy();
    });
  });

  it('is hidden in a browser, on another machine, and in the Code mode panel', async () => {
    await withMachine(null, () => {
      const { unmount } = renderTopBar({ desktopRunSession: session });
      expect(screen.queryByTestId('on-demand-review-start')).toBeNull();
      unmount();
    });
    await withMachine('other', () => {
      const { unmount } = renderTopBar({ desktopRunSession: session });
      expect(screen.queryByTestId('on-demand-review-start')).toBeNull();
      unmount();
    });
    await withMachine('mac-1', () => {
      renderTopBar({ desktopRunSession: session, showOnDemandReview: false });
      expect(screen.queryByTestId('on-demand-review-start')).toBeNull();
    });
  });
});
