import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../utils/api';
import AcceptanceCasesSettings from './AcceptanceCasesSettings';

vi.mock('../utils/api', () => ({ api: { updateProject: vi.fn().mockResolvedValue({}) } }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const box = () => screen.getByRole('checkbox') as HTMLInputElement;
const select = () => screen.getByRole('combobox') as HTMLSelectElement;

describe('AcceptanceCasesSettings', () => {
  it('starts off, with Approve myself, and turns on', async () => {
    const onProjectsChange = vi.fn();
    render(<AcceptanceCasesSettings project={{ id: 'p' }} onProjectsChange={onProjectsChange} />);
    expect(box().checked).toBe(false);
    expect(select().selectedOptions[0]!.textContent).toBe('Approve myself');
    fireEvent.click(box());
    expect(api.updateProject).toHaveBeenCalledWith('p', { acceptanceCases: 'on' });
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
  });

  it('changes what new sessions start with, and shows a refusal', async () => {
    vi.mocked(api.updateProject).mockRejectedValueOnce(new Error('Only a person can'));
    render(<AcceptanceCasesSettings project={{ id: 'p', acceptanceCases: 'on' }} />);
    expect(box().checked).toBe(true);
    fireEvent.change(select(), { target: { value: 'auto' } });
    expect(api.updateProject).toHaveBeenCalledWith('p', { acceptanceCasesApproval: 'auto' });
    expect((await screen.findByRole('alert')).textContent).toBe('Only a person can');
  });
});
