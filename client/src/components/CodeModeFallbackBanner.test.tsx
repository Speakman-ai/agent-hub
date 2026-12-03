import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import CodeModeFallbackBanner from './CodeModeFallbackBanner';

describe('CodeModeFallbackBanner', () => {
  it('shows the reason and retries Code mode', async () => {
    const onRetry = vi.fn(async () => {});
    const onDismiss = vi.fn();
    render(
      <CodeModeFallbackBanner
        error="Could not download the code editor: offline"
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByText('Could not download the code editor: offline')).toBeTruthy();
    fireEvent.click(screen.getByTestId('code-mode-fallback-retry'));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByTestId('code-mode-fallback-retry') as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByLabelText('Dismiss'));
    expect(onDismiss).toHaveBeenCalled();
  });
});
