import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CodeViewOpenBrowserButton from './CodeViewOpenBrowserButton';

vi.mock('../utils/previewRouting', () => ({
  fetchPreviewRouting: async () => ({ subdomainBase: null, insecure: false }),
}));
vi.mock('../utils/connection', () => ({
  getServerBase: () => 'http://localhost:3052',
}));

const ready = {
  type: 'agenthub_preview',
  kind: 'preview',
  sessionId: 's1',
  fullUrl: 'http://localhost:4200',
};

describe('CodeViewOpenBrowserButton', () => {
  it('opens the running preview in the Browser tab with focus', async () => {
    const openUrl = vi.fn(async () => ({ ok: true as const }));
    const showBrowser = vi.fn(async () => ({ ok: true as const }));
    render(
      <CodeViewOpenBrowserButton
        variant="menu"
        previewEvent={ready}
        openUrl={openUrl}
        showBrowser={showBrowser}
      />,
    );
    fireEvent.click(screen.getByTestId('code-view-open-browser-button'));
    await waitFor(() =>
      expect(openUrl).toHaveBeenCalledWith('http://localhost:4200', { focus: true }),
    );
    expect(showBrowser).not.toHaveBeenCalled();
  });

  it('shows the Browser tab when no preview is running, and reports a refusal', async () => {
    const openUrl = vi.fn(async () => ({ ok: true as const }));
    const showBrowser = vi.fn(async () => ({
      ok: false as const,
      error: 'The editor is not ready yet.',
    }));
    const onError = vi.fn();
    render(
      <CodeViewOpenBrowserButton
        previewEvent={{ kind: 'preview_starting', sessionId: 's1' }}
        openUrl={openUrl}
        showBrowser={showBrowser}
        onError={onError}
      />,
    );
    fireEvent.click(screen.getByText('Open browser'));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('The editor is not ready yet.'));
    expect(openUrl).not.toHaveBeenCalled();
    expect(showBrowser).toHaveBeenCalledTimes(1);
  });
});

describe('Code mode tour browser anchor', () => {
  function anchorOf(previewEvent: unknown, variant: 'toolbar' | 'menu' = 'toolbar') {
    cleanup();
    render(
      <CodeViewOpenBrowserButton
        variant={variant}
        previewEvent={previewEvent}
        openUrl={null}
        showBrowser={vi.fn(async () => ({ ok: true as const }))}
      />,
    );
    return screen.getByTestId('code-view-open-browser-button').dataset.tour;
  }

  it('marks the toolbar button only while the running app is there to show', () => {
    expect(anchorOf({ kind: 'preview' })).toBe('code-browser');
    // No running app: no anchor, so the tour skips the browser step.
    expect(anchorOf(null)).toBeUndefined();
    expect(anchorOf({ kind: 'stopped' })).toBeUndefined();
    expect(anchorOf({ kind: 'preview' }, 'menu')).toBeUndefined();
  });
});
