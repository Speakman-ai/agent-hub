import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import OpenProjectWizard, { NEW_PROJECT_WIZARD_DRAFT_KEY } from './OpenProjectWizard';
import { isLocalBundledDeployment } from '../utils/auth';

(vi as any).mock('../utils/connection.js', () => ({
  getApiBase: () => 'http://localhost:3051/api',
  getAuthHeaders: () => ({}),
  getConnectionConfig: () => ({ mode: 'local' }),
}));

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => true),
}));

describe('OpenProjectWizard open folder without analysis', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sessionStorage.removeItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
    (isLocalBundledDeployment as any).mockReturnValue(true);
    (window as any).electronAPI = { selectDirectory: vi.fn() };
    fetchMock = vi.fn(async (url: string) => {
      if (String(url).endsWith('/projects/open-folder')) {
        return new Response(JSON.stringify({ id: 'notes', cwd: '/Users/me/notes' }), {
          status: 201,
        });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    delete (window as any).electronAPI;
    vi.unstubAllGlobals();
    sessionStorage.removeItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
  });

  it('hands the typed folder to the shared Open Folder flow without analysis', async () => {
    const onOpenFolder = vi.fn().mockResolvedValue(true);
    sessionStorage.setItem(NEW_PROJECT_WIZARD_DRAFT_KEY, '{}');
    render(
      <OpenProjectWizard
        onClose={() => {}}
        onProjectCreated={() => {}}
        onOpenFolder={onOpenFolder}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('/path/to/your/project'), {
      target: { value: '/Users/me/notes' },
    });
    fireEvent.change(screen.getByPlaceholderText('My Project'), { target: { value: 'Notes' } });
    fireEvent.click(screen.getByTestId('open-folder-without-analysis'));

    await waitFor(() => expect(onOpenFolder).toHaveBeenCalledTimes(1));
    expect(onOpenFolder.mock.calls[0][0]).toMatchObject({ path: '/Users/me/notes', name: 'Notes' });
    await waitFor(() => expect(sessionStorage.getItem(NEW_PROJECT_WIZARD_DRAFT_KEY)).toBeNull());
    const urls = fetchMock.mock.calls.map((c: any[]) => String(c[0]));
    expect(urls.some((u) => u.endsWith('/projects/analyze'))).toBe(false);
    expect(urls.some((u) => u.endsWith('/projects/onboard'))).toBe(false);
  });

  it('keeps the draft when opening the folder fails', async () => {
    const onOpenFolder = vi.fn().mockResolvedValue(false);
    sessionStorage.setItem(NEW_PROJECT_WIZARD_DRAFT_KEY, '{}');
    render(
      <OpenProjectWizard
        onClose={() => {}}
        onProjectCreated={() => {}}
        onOpenFolder={onOpenFolder}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('/path/to/your/project'), {
      target: { value: '/Users/me/notes' },
    });
    fireEvent.click(screen.getByTestId('open-folder-without-analysis'));
    await waitFor(() => expect(onOpenFolder).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByTestId('open-folder-without-analysis').textContent).toContain(
        'Open folder without analysis',
      ),
    );
    expect(sessionStorage.getItem(NEW_PROJECT_WIZARD_DRAFT_KEY)).not.toBeNull();
  });

  it('is not offered when the host has no Open Folder flow', () => {
    render(<OpenProjectWizard onClose={() => {}} onProjectCreated={() => {}} />);
    expect(screen.queryByTestId('open-folder-without-analysis')).toBeNull();
  });

  it('is not offered on a hosted Hub', () => {
    (isLocalBundledDeployment as any).mockReturnValue(false);
    render(
      <OpenProjectWizard onClose={() => {}} onProjectCreated={() => {}} onOpenFolder={vi.fn()} />,
    );
    expect(screen.queryByTestId('open-folder-without-analysis')).toBeNull();
  });

  it('is not offered on a local server opened in a browser without Electron', () => {
    delete (window as any).electronAPI;
    render(
      <OpenProjectWizard onClose={() => {}} onProjectCreated={() => {}} onOpenFolder={vi.fn()} />,
    );
    expect(screen.queryByTestId('open-folder-without-analysis')).toBeNull();
  });
});
