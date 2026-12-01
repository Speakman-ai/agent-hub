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
    vi.unstubAllGlobals();
    sessionStorage.removeItem(NEW_PROJECT_WIZARD_DRAFT_KEY);
  });

  it('creates the project from the picked folder without calling analyze', async () => {
    const onProjectCreated = vi.fn();
    const onClose = vi.fn();
    render(<OpenProjectWizard onClose={onClose} onProjectCreated={onProjectCreated} />);
    fireEvent.change(screen.getByPlaceholderText('/path/to/your/project'), {
      target: { value: '/Users/me/notes' },
    });
    fireEvent.change(screen.getByPlaceholderText('My Project'), { target: { value: 'Notes' } });
    fireEvent.click(screen.getByTestId('open-folder-without-analysis'));

    await waitFor(() => expect(onProjectCreated).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    const urls = fetchMock.mock.calls.map((c: any[]) => String(c[0]));
    expect(urls.some((u) => u.endsWith('/projects/analyze'))).toBe(false);
    expect(urls.some((u) => u.endsWith('/projects/onboard'))).toBe(false);
    const openFolder = fetchMock.mock.calls.find((c: any[]) =>
      String(c[0]).endsWith('/projects/open-folder'),
    );
    const body = JSON.parse(openFolder![1].body);
    expect(body).toMatchObject({ path: '/Users/me/notes', name: 'Notes' });
  });

  it('is not offered on a hosted Hub', () => {
    (isLocalBundledDeployment as any).mockReturnValue(false);
    render(<OpenProjectWizard onClose={() => {}} onProjectCreated={() => {}} />);
    expect(screen.queryByTestId('open-folder-without-analysis')).toBeNull();
  });
});
