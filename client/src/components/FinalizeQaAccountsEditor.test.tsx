import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const createQaEnvironment = vi.fn();
const updateQaEnvironment = vi.fn();
vi.mock('../utils/api', () => ({
  api: {
    createQaEnvironment: (...a: unknown[]) => createQaEnvironment(...a),
    updateQaEnvironment: (...a: unknown[]) => updateQaEnvironment(...a),
  },
}));

import {
  draftFromQaEnvironment,
  emptyFinalizeQaEnvironment,
  type QaEnvironmentWire,
} from '@shared/utils/qaEnvironments';
import FinalizeQaAccountsEditor from './FinalizeQaAccountsEditor';

const admin = {
  id: 'acc_1',
  label: 'Admin',
  username: 'a@x.com',
  password: '••••••••',
  hasPassword: true,
  notes: '',
};
const saved: QaEnvironmentWire = {
  id: 'env-1',
  projectId: 'proj',
  name: 'Finalize QA',
  baseUrl: '',
  purpose: 'finalize',
  notes: '',
  position: 0,
  createdAt: '',
  updatedAt: '',
  accounts: [admin],
};
const edit = (env: QaEnvironmentWire | null) =>
  render(
    <FinalizeQaAccountsEditor
      projectId="proj"
      initial={env ? draftFromQaEnvironment(env) : emptyFinalizeQaEnvironment()}
      onSaved={vi.fn()}
      onDeleted={vi.fn()}
    />,
  );
const save = () => fireEvent.click(screen.getByTestId('qa-env-save'));

beforeEach(() => vi.clearAllMocks());

describe('FinalizeQaAccountsEditor', () => {
  it('creates the entry with a test account, and has nothing about deployed servers', async () => {
    createQaEnvironment.mockResolvedValue({ environment: saved });
    edit(null);
    expect(screen.queryByText('Base URL')).toBeNull();
    expect(screen.queryByText('Default')).toBeNull();
    for (const [label, value] of [
      ['label', 'Admin'],
      ['username', 'a@x.com'],
      ['password', 'pw'],
    ]) {
      fireEvent.change(screen.getByLabelText(`Account 1 ${label}`), { target: { value } });
    }
    save();
    await waitFor(() => expect(createQaEnvironment).toHaveBeenCalled());
    expect(createQaEnvironment.mock.calls[0]![1]).toEqual({
      purpose: 'finalize',
      name: 'Finalize QA',
      baseUrl: '',
      notes: '',
      accounts: [{ label: 'Admin', username: 'a@x.com', password: 'pw', notes: '' }],
    });
  });

  it('keeps a saved password when editing other fields', async () => {
    updateQaEnvironment.mockResolvedValue({ environment: saved });
    edit(saved);
    fireEvent.change(screen.getByPlaceholderText(/Build or version/), { target: { value: 'v2' } });
    save();
    await waitFor(() => expect(updateQaEnvironment).toHaveBeenCalled());
    const [, id, input] = updateQaEnvironment.mock.calls[0]!;
    expect(id).toBe('env-1');
    expect(input.notes).toBe('v2');
    expect(input.accounts[0]).not.toHaveProperty('password');
  });

  it('locks edits while a save is in flight so none are dropped', async () => {
    let resolve!: (v: unknown) => void;
    updateQaEnvironment.mockImplementation(() => new Promise((r) => (resolve = r)));
    edit(saved);
    const notes = screen.getByPlaceholderText<HTMLTextAreaElement>(/Build or version/);
    fireEvent.change(notes, { target: { value: 'v2.5' } });
    save();
    await waitFor(() => expect(notes.closest('fieldset')?.disabled).toBe(true));
    fireEvent.change(notes, { target: { value: 'typed during save' } });
    expect(notes.value).toBe('v2.5');
    resolve({ environment: { ...saved, notes: 'v2.5' } });
    await waitFor(() => expect(notes.closest('fieldset')?.disabled).toBe(false));
  });

  it('marks another account as the main one', async () => {
    const env = { ...saved, accounts: [admin, { ...admin, id: 'acc_2', label: 'Clerk' }] };
    updateQaEnvironment.mockResolvedValue({ environment: env });
    edit(env);
    const radio = (n: number) => screen.getByLabelText(`Account ${n} is the main account`);
    expect(radio(1)).toBeChecked();
    fireEvent.click(radio(2));
    expect(radio(1)).not.toBeChecked();
    save();
    await waitFor(() => expect(updateQaEnvironment).toHaveBeenCalled());
    const { accounts } = updateQaEnvironment.mock.calls[0]![2];
    expect(accounts.map((a: { main?: boolean }) => !!a.main)).toEqual([false, true]);
  });
});
