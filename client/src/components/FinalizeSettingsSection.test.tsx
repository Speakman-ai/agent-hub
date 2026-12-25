import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import FinalizeSettingsSection from './FinalizeSettingsSection';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    startFinalizeWizard: vi.fn(),
    getFinalizeEnvironmentDraft: vi.fn().mockResolvedValue({ draft: null }),
    getProjectSecrets: vi.fn().mockResolvedValue({ secrets: [] }),
    getFinalizeQaSetup: vi.fn(),
    getQaReadiness: vi.fn().mockResolvedValue({ level: null, result: null, running: null }),
    getQaSetup: vi.fn().mockResolvedValue({ notApplicable: null, turnOn: null }),
    getQaSetupLink: vi.fn().mockResolvedValue({ mayStart: true, hidden: false, offered: false }),
    listQaEnvironments: vi.fn(),
    getCiRunnerOptions: vi.fn().mockResolvedValue({ spotChoiceAvailable: false, spot: true }),
  },
}));

const projects = [
  { id: 'demo', name: 'Demo' },
  { id: 'other', name: 'Other' },
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FinalizeSettingsSection', () => {
  it('renders the empty-state when there are no projects', () => {
    render(<FinalizeSettingsSection projects={[]} />);
    expect(screen.getByText(/no projects yet/i)).toBeInTheDocument();
  });

  it('renders the Finalize CI heading and the Set up CI button', () => {
    render(<FinalizeSettingsSection projects={projects} />);
    expect(screen.getByRole('heading', { name: 'Finalize CI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Set up CI/i })).toBeInTheDocument();
  });

  it('no longer renders the default-automation panel (moved to project settings)', () => {
    render(<FinalizeSettingsSection projects={projects} />);
    expect(screen.queryByText('Your default automation')).not.toBeInTheDocument();
  });

  it('calls startFinalizeWizard and opens the session on success', async () => {
    (api.startFinalizeWizard as any).mockResolvedValueOnce({
      sessionId: 'sess-1',
      agentId: 'agent-1',
      target: null,
    });
    const onOpenSession = vi.fn();
    render(<FinalizeSettingsSection projects={projects} onOpenSession={onOpenSession} />);

    fireEvent.click(screen.getByRole('button', { name: /Set up CI/i } as any) as any);

    await waitFor(() => {
      expect(api.startFinalizeWizard).toHaveBeenCalledWith('demo');
    });
    await waitFor(() => {
      expect(onOpenSession!).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        agentId: 'agent-1',
      });
    });
  });

  it('shows an inline error when the wizard call rejects', async () => {
    (api.startFinalizeWizard as any).mockRejectedValueOnce(new Error('boom'));
    render(<FinalizeSettingsSection projects={projects} />);

    fireEvent.click(screen.getByRole('button', { name: /Set up CI/i } as any) as any);
    await waitFor(() => {
      expect(screen.getByText('boom')).toBeInTheDocument();
    });
  });

  it('shows an inline error when the response has no sessionId', async () => {
    (api.startFinalizeWizard as any).mockResolvedValueOnce({});
    render(<FinalizeSettingsSection projects={projects} />);

    fireEvent.click(screen.getByRole('button', { name: /Set up CI/i } as any) as any);
    await waitFor(() => {
      expect(screen.getByText(/server did not return a wizard session id/i)).toBeInTheDocument();
    });
  });

  it('describes the normal worktree session flow after the wizard starts', async () => {
    (api.startFinalizeWizard as any).mockResolvedValueOnce({
      sessionId: 'sess-1',
      agentId: 'agent-1',
      target: null,
    });
    render(<FinalizeSettingsSection projects={projects} onOpenSession={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Set up CI/i } as any) as any);

    await waitFor(() => {
      expect(screen.getByText(/opens a chat session that reads the repo/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/then opens a PR/i)).toBeInTheDocument();
    // The setup session owns its worktree — no separate commit target UI.
    expect(screen.queryByText(/proposed commit target/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no worktree-bearing session/i)).not.toBeInTheDocument();
  });

  it('does not promise commits to "the current session" in user-facing copy (PR #1179 fix)', () => {
    render(<FinalizeSettingsSection projects={projects} />);
    // The original copy said "commits the file to the current session's
    // worktree" and "Committed to your active session's worktree branch"
    // — both lies when the wizard is spawned from Settings (no active
    // session). Make sure neither phrasing has snuck back.
    expect(screen.queryByText(/current session's worktree/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/your active session's worktree/i)).not.toBeInTheDocument();
  });

  it('does not describe the retired v1 pipeline', () => {
    render(<FinalizeSettingsSection projects={projects} />);
    expect(screen.queryByText(/v1 config/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no env:/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/session worktree/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/4 hours of active time/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/overwrites the existing file/i)).not.toBeInTheDocument();
  });

  it('shows the QA settings and says which project a setup link belongs to', async () => {
    (api.getFinalizeQaSetup as any).mockResolvedValue({
      branch: 'main',
      environment: 'preview',
      gaps: [{ code: 'browser_tools_off', message: 'Browser tools are off.' }],
      configError: null,
    });
    (api.listQaEnvironments as any).mockResolvedValue({ environments: [] });
    const onOpenPage = vi.fn();
    render(
      <FinalizeSettingsSection
        projects={[{ id: 'demo', name: 'Demo', finalizeQa: { mode: 'advisory' } }]}
        onOpenPage={onOpenPage}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Turn on browser tools/ }));
    expect(onOpenPage).toHaveBeenCalledWith('agents', 'demo');
  });
});
