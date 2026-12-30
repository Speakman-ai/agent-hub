import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../utils/api';
import LogSpikeSetting from './LogSpikeSetting';

vi.mock('../../utils/api', () => ({
  api: { getLogSettings: vi.fn(), updateLogSettings: vi.fn() },
}));

beforeEach(() => {
  vi.mocked(api.getLogSettings).mockResolvedValue({ spikeThreshold: 20 });
});

it('shows the threshold and saves a changed one that is in range', async () => {
  vi.mocked(api.updateLogSettings).mockResolvedValue({});
  const showToast = vi.fn();
  render(<LogSpikeSetting projectId="p1" showToast={showToast} />);
  const input = await screen.findByLabelText('Errors in 10 minutes');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(input).toHaveValue(20);
  expect(save).toBeDisabled();
  fireEvent.change(input, { target: { value: '0' } });
  expect(save).toBeDisabled();
  fireEvent.change(input, { target: { value: '5' } });
  fireEvent.click(save);
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('Spike threshold saved', 'success'));
  expect(api.updateLogSettings).toHaveBeenCalledWith('p1', { spikeThreshold: 5 });
  expect(save).toBeDisabled();
});

it('says why the threshold was not saved', async () => {
  vi.mocked(api.updateLogSettings).mockRejectedValue(new Error('403: Admin only'));
  const showToast = vi.fn();
  render(<LogSpikeSetting projectId="p1" showToast={showToast} />);
  fireEvent.change(await screen.findByLabelText('Errors in 10 minutes'), {
    target: { value: '5' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('403: Admin only', 'error'));
});
