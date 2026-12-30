import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { signalSettings } from '@shared/utils/signals';
import InfraAlertCardsSection from './InfraAlertCardsSection';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({
  api: { listInfraAlertRules: vi.fn(), updateInfraAlertRule: vi.fn() },
}));

const list = vi.mocked(api.listInfraAlertRules);
const update = vi.mocked(api.updateInfraAlertRule);

const rule = {
  id: 'r1',
  name: 'CPU high',
  severity: 'warning' as const,
  metricName: 'CPUUtilization',
  stat: 'Average',
  comparisonOperator: 'GreaterThanThreshold' as const,
  threshold: 90,
  evaluationPeriods: 2,
  datapointsToAlarm: null,
  periodS: 60,
  enabled: true,
  fileCard: false,
  cardSeverity: 'info' as const,
};
const settings = signalSettings(null);
const on = {
  id: 'p1',
  signals: {
    ...settings,
    sources: {
      ...settings.sources,
      infraAlerts: { ...settings.sources.infraAlerts, fileCards: true },
    },
  },
};

describe('InfraAlertCardsSection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    list.mockResolvedValue({ rules: [rule] });
    update.mockImplementation(async (_project, _rule, patch) => ({
      ...rule,
      fileCard: true,
      ...patch,
    }));
  });

  it('turns the switch on, and says when the chosen severity leaves the rule out', async () => {
    render(<InfraAlertCardsSection project={on} />);
    const toggle = await screen.findByRole('switch', { name: 'File a card for CPU high' });
    expect(screen.getByText('CPUUtilization Average > 90 for 2 × 60s')).toBeInTheDocument();
    expect(screen.queryByTestId('infra-alert-cards-off')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(toggle);
    expect(update).toHaveBeenCalledWith('p1', 'r1', { fileCard: true });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'critical' } });
    expect(update).toHaveBeenLastCalledWith('p1', 'r1', { cardSeverity: 'critical' });
    expect(await screen.findByText(/has severity warning, so it files no cards/)).toBeVisible();
  });

  it('disables the switch and says why while the project files no cards for infra alerts', async () => {
    render(<InfraAlertCardsSection project={{ id: 'p1' }} />);
    expect(await screen.findByRole('switch')).toBeDisabled();
    expect(screen.getByTestId('infra-alert-cards-off')).toHaveTextContent(
      'This project files no cards for infra alerts',
    );
  });

  it('keeps the old value and shows the error when saving fails', async () => {
    update.mockRejectedValue(new Error('No access'));
    render(<InfraAlertCardsSection project={on} />);
    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent('No access');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).toBeEnabled();
  });
});
