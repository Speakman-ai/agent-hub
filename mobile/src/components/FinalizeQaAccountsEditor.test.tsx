import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  draftFromQaEnvironment,
  emptyFinalizeQaEnvironment,
  type QaEnvironmentWire,
} from '@shared/utils/qaEnvironments';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const alert = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  Alert: { alert },
  StyleSheet: { create: (s: any) => s },
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
const api = vi.hoisted(() => ({
  createQaEnvironment: vi.fn(),
  updateQaEnvironment: vi.fn(),
  deleteQaEnvironment: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const { default: FinalizeQaAccountsEditor } = await import('./FinalizeQaAccountsEditor');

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
  projectId: 'p1',
  name: 'Finalize QA',
  baseUrl: '',
  purpose: 'finalize',
  notes: '',
  position: 0,
  createdAt: '',
  updatedAt: '',
  accounts: [admin],
};

let tree: ReactTestRenderer;
const onDeleted = vi.fn();
const edit = (env: QaEnvironmentWire | null) =>
  act(async () => {
    tree = TestRenderer.create(
      <FinalizeQaAccountsEditor
        projectId="p1"
        initial={env ? draftFromQaEnvironment(env) : emptyFinalizeQaEnvironment()}
        onSaved={vi.fn()}
        onDeleted={onDeleted}
      />,
    );
  });
const by = (match: (props: any) => boolean) =>
  tree.root.findAll((n) => typeof n.type === 'string' && match(n.props))[0]!;
const labelled = (label: string) => by((p) => p.accessibilityLabel === label);
const notes = () => by((p) => /Build or version/.test(p.placeholder ?? ''));
const save = () => act(async () => by((p) => p.testID === 'qa-env-save').props.onPress());

beforeEach(() => vi.clearAllMocks());

describe('FinalizeQaAccountsEditor', () => {
  it('creates the entry with a test account, and has nothing about deployed servers', async () => {
    api.createQaEnvironment.mockResolvedValue({ environment: saved });
    await edit(null);
    const shown = JSON.stringify(tree.toJSON());
    expect(shown).not.toMatch(/Base URL|Default|Other QA runs/);
    for (const [field, value] of [
      ['label', 'Admin'],
      ['username', 'a@x.com'],
      ['password', 'pw'],
    ]) {
      await act(async () => labelled(`Account 1 ${field}`).props.onChangeText(value));
    }
    await save();
    expect(api.createQaEnvironment).toHaveBeenCalledWith('p1', {
      purpose: 'finalize',
      name: 'Finalize QA',
      baseUrl: '',
      notes: '',
      accounts: [{ label: 'Admin', username: 'a@x.com', password: 'pw', notes: '' }],
    });
  });

  it('keeps a saved password when editing other fields', async () => {
    api.updateQaEnvironment.mockResolvedValue({ environment: saved });
    await edit(saved);
    await act(async () => notes().props.onChangeText('v2.5'));
    await save();
    const [, id, input] = api.updateQaEnvironment.mock.calls[0]!;
    expect(id).toBe('env-1');
    expect(input.notes).toBe('v2.5');
    expect(input.accounts[0]).not.toHaveProperty('password');
  });

  it('locks edits while a save is in flight so none are dropped', async () => {
    let resolve!: (v: unknown) => void;
    api.updateQaEnvironment.mockReturnValue(new Promise((r) => (resolve = r)));
    await edit(saved);
    await act(async () => notes().props.onChangeText('v2.5'));
    await save();
    expect(notes().props.editable).toBe(false);
    await act(async () => notes().props.onChangeText('typed during save'));
    expect(notes().props.value).toBe('v2.5');
    await act(async () => resolve({ environment: { ...saved, notes: 'v2.5' } }));
    expect(notes().props.editable).toBe(true);
  });

  it('marks another account as the main one', async () => {
    const env = { ...saved, accounts: [admin, { ...admin, id: 'acc_2', label: 'Clerk' }] };
    api.updateQaEnvironment.mockResolvedValue({ environment: env });
    await edit(env);
    const main = (n: number) => labelled(`Account ${n} is the main account`);
    expect(main(1).props.value).toBe(true);
    await act(async () => main(2).props.onValueChange(true));
    expect(main(1).props.value).toBe(false);
    await save();
    const { accounts } = api.updateQaEnvironment.mock.calls[0]![2];
    expect(accounts.map((a: { main?: boolean }) => !!a.main)).toEqual([false, true]);
  });

  it('asks before it deletes the accounts', async () => {
    api.deleteQaEnvironment.mockResolvedValue({ ok: true });
    await edit(saved);
    await act(async () =>
      tree.root
        .findAll((n) => (n.type as unknown) === 'TouchableOpacity')
        .at(-1)!
        .props.onPress(),
    );
    expect(api.deleteQaEnvironment).not.toHaveBeenCalled();
    await act(async () => alert.mock.calls[0]![2][1].onPress());
    expect(api.deleteQaEnvironment).toHaveBeenCalledWith('p1', 'env-1');
    expect(onDeleted).toHaveBeenCalled();
  });
});
