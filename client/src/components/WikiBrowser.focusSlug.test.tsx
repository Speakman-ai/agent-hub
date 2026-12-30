import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import WikiBrowser from './WikiBrowser';

(vi as any).mock('../utils/connection', () => ({
  getApiBase: () => '/api',
  getAuthHeaders: () => ({ Authorization: 'Bearer test-jwt' }),
}));

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

const PAGE = {
  id: 'setup',
  project_id: 'p',
  title: 'Setup',
  slug: 'setup',
  category: 'general',
  content: 'Install it.',
  updated_by: 'user',
  created_at: '2026-09-26 00:00:00',
  updated_at: '2026-09-26 00:00:00',
};

describe('WikiBrowser focusSlug', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith('/projects/p/wiki/setup')) return json(PAGE);
        if (u.endsWith('/projects/p/wiki/gone')) return json({ error: 'Not found' }, 404);
        return json([PAGE]);
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('opens the page a link asked for and reports it consumed', async () => {
    const onFocusSlugConsumed = vi.fn();
    render(
      <WikiBrowser
        projectId="p"
        apiBase="/api"
        focusSlug="setup"
        onFocusSlugConsumed={onFocusSlugConsumed}
      />,
    );
    expect(await screen.findByText('Install it.')).toBeTruthy();
    expect(onFocusSlugConsumed).toHaveBeenCalled();
    expect(screen.getByTestId('wiki-back-to-pages')).toBeTruthy();
  });

  it('keeps the way back when the page cannot load', async () => {
    render(<WikiBrowser projectId="p" apiBase="/api" focusSlug="gone" />);
    expect(await screen.findByTestId('wiki-page-unavailable')).toBeTruthy();
    fireEvent.click(screen.getByTestId('wiki-back-to-pages'));
    await waitFor(() => expect(screen.queryByTestId('wiki-back-to-pages')).toBeNull());
    expect(screen.queryByTestId('wiki-page-unavailable')).toBeNull();
  });

  it('shows why a save was refused and keeps the text', async () => {
    const showToast = vi.fn();
    render(<WikiBrowser projectId="p" apiBase="/api" focusSlug="setup" showToast={showToast} />);
    await screen.findByText('Install it.');
    fireEvent.click(screen.getByText('Edit'));
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ error: 'Page content is blank. Nothing was saved.' }, 400) as unknown as Response,
    );
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith('Page content is blank. Nothing was saved.', 'error'),
    );
    expect(screen.getByDisplayValue('Install it.')).toBeTruthy();
  });
});
