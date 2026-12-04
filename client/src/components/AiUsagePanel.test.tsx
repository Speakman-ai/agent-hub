import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import AiUsagePanel from './AiUsagePanel';
import type { AiProvidersBridge } from '../utils/aiProvidersBridge';

const totals = (requests: number, inputTokens: number, outputTokens: number, errors = 0) => ({
  requests,
  inputTokens,
  outputTokens,
  cachedInputTokens: 0,
  errors,
});

const SUMMARY = {
  today: '2026-12-04',
  providers: [
    {
      provider: 'openai' as const,
      today: totals(3, 1200, 40),
      last30Days: totals(10, 5000, 300, 2),
      breakdown: [
        {
          model: 'gpt-4.1-mini',
          purpose: 'completion' as const,
          today: totals(3, 1200, 40),
          last30Days: totals(10, 5000, 300, 2),
        },
      ],
    },
  ],
};

function bridgeWith(overrides: Partial<AiProvidersBridge> = {}) {
  return {
    usage: vi.fn().mockResolvedValue({ ok: true, usage: SUMMARY }),
    resetUsage: vi
      .fn()
      .mockResolvedValue({ ok: true, usage: { today: '2026-12-04', providers: [] } }),
    ...overrides,
  } as unknown as AiProvidersBridge;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AiUsagePanel', () => {
  it('shows requests and tokens today and for the last 30 days per provider', async () => {
    render(<AiUsagePanel bridge={bridgeWith()} />);
    const row = await screen.findByTestId('ai-usage-openai');
    expect(row.textContent).toContain('OpenAI');
    expect(row.textContent).toContain('gpt-4.1-mini');
    expect(row.textContent).toContain('3 requests, 1,200 in / 40 out tokens');
    expect(row.textContent).toContain('10 requests, 5,000 in / 300 out tokens');
  });

  it('resets one provider after confirming', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const bridge = bridgeWith();
    render(<AiUsagePanel bridge={bridge} providerNames={{ openai: 'OpenAI' }} />);
    fireEvent.click(await screen.findByTestId('ai-usage-reset-openai'));
    await waitFor(() => expect(bridge.resetUsage).toHaveBeenCalledWith('openai'));
    expect(await screen.findByTestId('ai-usage-empty')).toBeTruthy();
  });

  it('does nothing when the reset is not confirmed', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const bridge = bridgeWith();
    render(<AiUsagePanel bridge={bridge} />);
    fireEvent.click(await screen.findByTestId('ai-usage-reset-all'));
    expect(bridge.resetUsage).not.toHaveBeenCalled();
  });

  it('shows an error from the desktop app', async () => {
    render(
      <AiUsagePanel
        bridge={bridgeWith({
          usage: vi
            .fn()
            .mockResolvedValue({ ok: false, error: 'No.', errorKind: 'provider_error' }),
        })}
      />,
    );
    expect((await screen.findByRole('alert')).textContent).toBe('No.');
  });
});
