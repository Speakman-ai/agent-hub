import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const getQaReleaseSweepSettings = vi.fn();
const updateQaReleaseSweepSettings = vi.fn();
const startQaReleaseSweep = vi.fn();
vi.mock('../utils/api', () => ({
  api: {
    getQaReleaseSweepSettings: (...a: unknown[]) => getQaReleaseSweepSettings(...a),
    updateQaReleaseSweepSettings: (...a: unknown[]) => updateQaReleaseSweepSettings(...a),
    startQaReleaseSweep: (...a: unknown[]) => startQaReleaseSweep(...a),
  },
}));

import QaReleaseSweepSettings from './QaReleaseSweepSettings';

const SETTINGS = {
  autoFix: false,
  featureCap: 20,
  tokenBudget: 3_000_000,
  targets: [],
  environments: ['staging'],
};

beforeEach(() => {
  getQaReleaseSweepSettings.mockReset().mockResolvedValue({ settings: SETTINGS });
  updateQaReleaseSweepSettings.mockReset();
  startQaReleaseSweep.mockReset();
});

describe('QaReleaseSweepSettings', () => {
  it('shows auto-fix off by default and saves an opted-in environment with its URL', async () => {
    updateQaReleaseSweepSettings.mockImplementation(async (_p: string, input: object) => ({
      settings: { ...SETTINGS, ...input },
    }));
    render(<QaReleaseSweepSettings projectId="proj" />);
    const autoFix = (await screen.findByLabelText('Auto-fix sweep findings')) as HTMLInputElement;
    expect(autoFix.checked).toBe(false);

    fireEvent.click(screen.getByLabelText('Sweep after deploys to staging'));
    fireEvent.click(screen.getByTestId('qa-release-sweep-save'));
    expect(await screen.findByText(/Set a target URL for staging/)).toBeInTheDocument();
    expect(updateQaReleaseSweepSettings).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Target URL for staging'), {
      target: { value: 'https://staging.example.com' },
    });
    fireEvent.click(screen.getByTestId('qa-release-sweep-save'));
    await waitFor(() =>
      expect(updateQaReleaseSweepSettings).toHaveBeenCalledWith('proj', {
        autoFix: false,
        featureCap: 20,
        tokenBudget: 3_000_000,
        targets: [
          { environment: 'staging', enabled: true, targetUrl: 'https://staging.example.com' },
        ],
      }),
    );
  });

  it("never saves one project's values to another while the new project loads or fails", async () => {
    let resolveB!: (v: unknown) => void;
    getQaReleaseSweepSettings.mockImplementation((p: string) =>
      p === 'a'
        ? Promise.resolve({ settings: { ...SETTINGS, autoFix: true, featureCap: 7 } })
        : p === 'b'
          ? new Promise((r) => (resolveB = r))
          : Promise.reject(new Error('settings unavailable')),
    );
    const { rerender } = render(<QaReleaseSweepSettings projectId="a" />);
    await screen.findByTestId('qa-release-sweep-save');

    rerender(<QaReleaseSweepSettings projectId="b" />);
    expect(screen.queryByTestId('qa-release-sweep-save')).toBeNull();
    expect(screen.queryByLabelText('Auto-fix sweep findings')).toBeNull();
    resolveB({ settings: SETTINGS });
    const autoFix = (await screen.findByLabelText('Auto-fix sweep findings')) as HTMLInputElement;
    expect(autoFix.checked).toBe(false);
    expect((screen.getByLabelText('Feature cap per run') as HTMLInputElement).value).toBe('20');

    rerender(<QaReleaseSweepSettings projectId="c" />);
    expect(await screen.findByText('settings unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('qa-release-sweep-save')).toBeNull();
    expect(updateQaReleaseSweepSettings).not.toHaveBeenCalled();
  });

  it('drops a save response that lands after a project switch', async () => {
    let resolveSave!: (v: unknown) => void;
    getQaReleaseSweepSettings.mockImplementation((p: string) =>
      Promise.resolve({ settings: p === 'a' ? { ...SETTINGS, featureCap: 7 } : SETTINGS }),
    );
    updateQaReleaseSweepSettings.mockImplementation(() => new Promise((r) => (resolveSave = r)));
    const { rerender } = render(<QaReleaseSweepSettings projectId="a" />);
    fireEvent.click(await screen.findByTestId('qa-release-sweep-save'));
    expect(updateQaReleaseSweepSettings).toHaveBeenCalledWith('a', expect.anything());

    rerender(<QaReleaseSweepSettings projectId="b" />);
    await screen.findByTestId('qa-release-sweep-save');
    resolveSave({ settings: { ...SETTINGS, featureCap: 7 } });
    await new Promise((r) => setTimeout(r, 0));
    expect((screen.getByLabelText('Feature cap per run') as HTMLInputElement).value).toBe('20');
    expect(screen.queryByText('Saved.')).toBeNull();
    expect(screen.getByTestId('qa-release-sweep-save')).not.toBeDisabled();
  });
});
