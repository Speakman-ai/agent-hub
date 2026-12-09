import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import OpenProjectWizard, { NEW_PROJECT_WIZARD_DRAFT_KEY } from './OpenProjectWizard';

(vi as any).mock('../utils/connection.js', () => ({
  getApiBase: () => 'https://hub.example.com/api',
  getAuthHeaders: () => ({}),
  getConnectionConfig: () => ({ mode: 'remote', remoteUrl: 'https://hub.example.com' }),
}));

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => false),
}));

describe('OpenProjectWizard on a Hub page in the desktop app', () => {
  beforeEach(() => {
    sessionStorage.removeItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
  });

  afterEach(() => {
    delete (window as any).electronAPI;
    vi.unstubAllGlobals();
  });

  it('offers This Computer next to Browse Server and closes once the folder opens locally', async () => {
    const openLocalFolder = vi.fn().mockResolvedValue({ ok: true, path: '/Users/me/app' });
    (window as any).electronAPI = { isElectron: true, selectDirectory: vi.fn(), openLocalFolder };
    const onClose = vi.fn();
    render(<OpenProjectWizard onClose={onClose} onProjectCreated={() => {}} />);

    expect(screen.getByText('Browse Server')).toBeTruthy();
    fireEvent.click(screen.getByTestId('open-on-this-computer'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(openLocalFolder).toHaveBeenCalledTimes(1);
  });

  it('shows why the folder could not open and stays open', async () => {
    const openLocalFolder = vi
      .fn()
      .mockResolvedValue({ ok: false, error: 'The local Agent Hub server is restarting.' });
    (window as any).electronAPI = { isElectron: true, openLocalFolder };
    const onClose = vi.fn();
    render(<OpenProjectWizard onClose={onClose} onProjectCreated={() => {}} />);

    fireEvent.click(screen.getByTestId('open-on-this-computer'));

    expect((await screen.findByRole('alert')).textContent).toContain('restarting');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays quiet when the pick is cancelled', async () => {
    const openLocalFolder = vi
      .fn()
      .mockResolvedValue({ ok: false, cancelled: true, error: 'No folder was picked.' });
    (window as any).electronAPI = { isElectron: true, openLocalFolder };
    const onClose = vi.fn();
    render(<OpenProjectWizard onClose={onClose} onProjectCreated={() => {}} />);

    fireEvent.click(screen.getByTestId('open-on-this-computer'));

    await waitFor(() => expect(openLocalFolder).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('has no This Computer button in a plain browser', () => {
    render(<OpenProjectWizard onClose={() => {}} onProjectCreated={() => {}} />);
    expect(screen.queryByTestId('open-on-this-computer')).toBeNull();
  });
});

describe('OpenProjectWizard with a folder handed in', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.removeItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
  });

  it('fills the local path over a saved draft', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    sessionStorage.setItem(
      NEW_PROJECT_WIZARD_DRAFT_KEY,
      JSON.stringify({ v: 1, step: 1, sourceMode: 'clone', path: '/old' }),
    );
    render(
      <OpenProjectWizard
        onClose={() => {}}
        onProjectCreated={() => {}}
        initialPath="/Users/me/code/app"
      />,
    );
    await waitFor(() =>
      expect((screen.getByPlaceholderText('/path/to/your/project') as HTMLInputElement).value).toBe(
        '/Users/me/code/app',
      ),
    );
  });
});

describe('OpenProjectWizard handed a folder over an unfinished draft', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.removeItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
  });

  it('starts a new import and drops the other project draft', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    sessionStorage.setItem(
      NEW_PROJECT_WIZARD_DRAFT_KEY,
      JSON.stringify({
        v: 1,
        step: 1,
        sourceMode: 'local',
        path: '/old/project',
        name: 'Old Project',
        nameManuallyEdited: true,
        projectId: 'old-project',
        idManuallyEdited: true,
        repoOwner: 'someone',
        repoName: 'old-repo',
        previewDecision: { enabled: true, command: 'npm run dev' },
      }),
    );
    render(
      <OpenProjectWizard
        onClose={() => {}}
        onProjectCreated={() => {}}
        initialPath="/Users/me/code/app"
      />,
    );
    await waitFor(() =>
      expect((screen.getByPlaceholderText('/path/to/your/project') as HTMLInputElement).value).toBe(
        '/Users/me/code/app',
      ),
    );
    expect((screen.getByPlaceholderText('My Project') as HTMLInputElement).value).toBe('app');
    expect(screen.queryByDisplayValue('Old Project')).toBeNull();
    expect(screen.queryByDisplayValue('old-project')).toBeNull();
    await waitFor(() => {
      const raw = sessionStorage.getItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
      const saved = raw ? JSON.parse(raw) : {};
      expect(saved.repoOwner ?? '').toBe('');
      expect(saved.repoName ?? '').toBe('');
      expect(saved.previewDecision ?? null).toBeNull();
    });
  });
});
