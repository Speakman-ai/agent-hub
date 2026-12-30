import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signalSettings, type SignalOwnerList, type SignalSettings } from '@shared/utils/signals';
import { api } from '../utils/api';
import SignalsSettingsTab from './SignalsSettingsTab';

vi.mock('../utils/api', () => ({
  api: { getProject: vi.fn(), updateProject: vi.fn(), getSignalOwners: vi.fn(), getEpics: vi.fn() },
}));
const update = vi.mocked(api.updateProject);
const onNavigate = vi.fn();

let stored: SignalSettings;
let owners: SignalOwnerList;
const ANA = { userId: 'u1', name: 'Ana' };
const BEN = { userId: 'u2', name: 'Ben' };

beforeEach(() => {
  vi.resetAllMocks();
  stored = signalSettings(null);
  owners = { owners: [ANA, BEN], current: { ...ANA, available: true }, canChange: true };
  vi.mocked(api.getProject).mockImplementation(async () => ({ id: 'p1', signals: stored }) as any);
  vi.mocked(api.getSignalOwners).mockImplementation(async () => owners);
  vi.mocked(api.getEpics).mockResolvedValue([
    { id: 'e1', name: 'Problems', state: null },
    { id: 'e2', name: 'Old', state: 'done' },
  ]);
  // What the server does with a patch, as far as the tab depends on it.
  update.mockImplementation(async (_id, { signals: patch }: any) => {
    const next = structuredClone(stored);
    const { sources = {}, ...rest } = patch;
    Object.assign(next, rest);
    for (const [key, change] of Object.entries<any>(sources)) {
      Object.assign((next.sources as any)[key], change);
    }
    stored = signalSettings({ signals: next });
    return { id: 'p1', signals: stored } as any;
  });
});

async function show() {
  render(<SignalsSettingsTab project={{ id: 'p1', signals: stored }} onNavigate={onNavigate} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
}
const block = (title: string) => within(screen.getByRole('region', { name: title }));
const cards = (title = 'Log issues') => block(title).getByRole('switch', { name: 'File cards' });
const sessions = (title = 'Log issues') =>
  block(title).getByRole('switch', { name: 'Auto create sessions' });
const level = (title = 'Log issues') =>
  block(title).getByRole('combobox', { name: 'Build level' }) as HTMLSelectElement;
const refuse = (code: string) =>
  update.mockRejectedValueOnce(Object.assign(new Error('raw'), { code }));
const withSessions = (key: 'logIssues' | 'bugReports') => {
  stored.sessionOwnerUserId = 'u1';
  Object.assign(stored.sources[key], { fileCards: true, autoCreateSessions: true });
};

describe('SignalsSettingsTab', () => {
  it('starts with everything off, the owner above the three sources and the limits below', async () => {
    await show();
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      ...['Sessions run as', 'Log issues', 'Bug reports', 'Infra alerts', 'Limits and grouping'],
    ]);
    for (const title of ['Log issues', 'Bug reports', 'Infra alerts']) {
      expect(cards(title)).toHaveAttribute('aria-checked', 'false');
      expect(sessions(title)).toHaveAttribute('aria-checked', 'false');
      expect(sessions(title)).toBeDisabled();
      expect(block(title).getByText('Turn on File cards first.')).toBeVisible();
      expect(level(title)).toBeDisabled();
      expect([...level(title).options].map((o) => o.text)).toEqual([
        ...['Build', 'Build and Review', 'Build and Push', 'Auto Merge'],
      ]);
    }
    expect(screen.getByLabelText('Cards per day')).toHaveValue(20);
    expect(screen.getByLabelText('Sessions at once')).toHaveValue(2);
    expect(screen.getByLabelText('Epic')).toHaveValue('');
  });

  it('allows sessions once cards are on and an owner is chosen', async () => {
    owners.current = null;
    await show();
    fireEvent.click(cards());
    expect(await block('Log issues').findByText('Choose a session owner first.')).toBeVisible();
    expect(sessions()).toBeDisabled();
    expect(update).toHaveBeenLastCalledWith('p1', {
      signals: { sources: { logIssues: { fileCards: true } } },
    });

    owners = { ...owners, current: { ...BEN, available: true } };
    fireEvent.change(screen.getByLabelText('Session owner'), { target: { value: 'u2' } });
    await waitFor(() => expect(sessions()).toBeEnabled());
    expect(update).toHaveBeenLastCalledWith('p1', { signals: { sessionOwnerUserId: 'u2' } });
    fireEvent.click(sessions());
    await waitFor(() => expect(level()).toBeEnabled());
    fireEvent.change(level(), { target: { value: 'review' } });
    await waitFor(() => expect(level()).toHaveValue('review'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('shows sessions off after File cards is turned off', async () => {
    withSessions('logIssues');
    await show();
    expect(sessions()).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(cards());
    await waitFor(() => expect(sessions()).toHaveAttribute('aria-checked', 'false'));
    expect(sessions()).toBeDisabled();
  });

  it.each([
    ['push', 'Build and Push'],
    ['merge', 'Auto Merge'],
  ])('asks before saving %s, and Cancel brings the old level back', async (value, label) => {
    withSessions('logIssues');
    await show();
    fireEvent.change(level(), { target: { value } });
    const dialog = within(screen.getByRole('alertdialog'));
    expect(dialog.getByText(/will ship without a person starting it/)).toBeVisible();
    expect(level()).toHaveValue(value);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(level()).toHaveValue('manual');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(update).not.toHaveBeenCalled();

    fireEvent.change(level(), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: `Use ${label}` }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('p1', {
        signals: { sources: { logIssues: { buildLevel: value } } },
      }),
    );
    await waitFor(() => expect(level()).toHaveValue(value));
  });

  it('asks again when sessions are turned on at a level that ships', async () => {
    withSessions('bugReports');
    Object.assign(stored.sources.bugReports, { autoCreateSessions: false, buildLevel: 'merge' });
    await show();
    fireEvent.click(sessions('Bug reports'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('public intake form');
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use Auto Merge' }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('p1', {
        signals: { sources: { bugReports: { autoCreateSessions: true } } },
      }),
    );
  });

  it('shows a refusal beside its control and keeps the old value', async () => {
    withSessions('logIssues');
    stored.sources.logIssues.autoCreateSessions = false;
    await show();
    const beside = (field: string) => within(screen.getByTestId(`signals-setting-${field}`));

    refuse('signals_owner_requires_admin');
    fireEvent.change(screen.getByLabelText('Session owner'), { target: { value: 'u2' } });
    expect(await beside('owner').findByRole('alert')).toHaveTextContent('Only an Admin or Owner');
    expect(screen.getByLabelText('Session owner')).toHaveValue('u1');

    for (const [code, text] of [
      ['signals_sessions_need_cards', 'need File cards on'],
      ['signals_owner_required', 'Choose a session owner first'],
      ['signals_owner_not_member', 'can no longer open this project'],
    ]) {
      refuse(code);
      fireEvent.click(sessions());
      await waitFor(() =>
        expect(beside('logIssues.autoCreateSessions').getByRole('alert')).toHaveTextContent(text),
      );
      expect(sessions()).toHaveAttribute('aria-checked', 'false');
    }

    refuse('signals_epic_unknown');
    fireEvent.change(screen.getByLabelText('Epic'), { target: { value: 'e1' } });
    expect(await beside('epicId').findByRole('alert')).toHaveTextContent('no longer on the board');

    refuse('signals_invalid');
    fireEvent.change(screen.getByLabelText('Cards per day'), { target: { value: '30' } });
    fireEvent.blur(screen.getByLabelText('Cards per day'));
    expect(await beside('cardsPerDay').findByRole('alert')).toHaveTextContent('does not accept');
  });

  it('saves limits in range and the epic, and says the range for others', async () => {
    await show();
    const input = screen.getByLabelText('Sessions at once');
    fireEvent.change(input, { target: { value: '21' } });
    fireEvent.blur(input);
    expect(screen.getByRole('alert')).toHaveTextContent('from 1 to 20');
    expect(update).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const epic = screen.getByLabelText('Epic') as HTMLSelectElement;
    expect([...epic.options].map((o) => o.text)).toEqual(['No epic', 'Problems']);
    // Both are saved, also when the second comes before the first is answered.
    fireEvent.change(epic, { target: { value: 'e1' } });
    await waitFor(() => expect(epic).toHaveValue('e1'));
    expect(update.mock.calls.map((c) => c[1])).toEqual([
      { signals: { maxSessions: 3 } },
      { signals: { epicId: 'e1' } },
    ]);
    expect(input).toHaveValue(3);
  });

  it('shows the stored limit again after a refusal, also once another change is saved', async () => {
    await show();
    const input = screen.getByLabelText('Sessions at once');
    refuse('signals_invalid');
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.blur(input);
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was saved');
    expect(input).toHaveValue(2);
    fireEvent.click(cards());
    await waitFor(() => expect(cards()).toHaveAttribute('aria-checked', 'true'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input).toHaveValue(2);
  });

  it('shows the owner without a dropdown to people who cannot change it', async () => {
    owners.canChange = false;
    await show();
    expect(screen.queryByRole('combobox', { name: 'Session owner' })).toBeNull();
    expect(screen.getByTestId('signals-owner-name')).toHaveTextContent('Ana');
    expect(screen.getByText(/Only an Admin or Owner can change this/)).toBeVisible();
  });

  it('warns when the owner is gone, and still lets sessions be turned off', async () => {
    withSessions('logIssues');
    stored.sources.bugReports.fileCards = true;
    owners = { ...owners, owners: [BEN], current: { ...ANA, available: false } };
    await show();
    expect(screen.getByTestId('signals-owner-gone')).toHaveTextContent('no sessions start');
    expect(screen.getByLabelText('Session owner')).toHaveDisplayValue('Ana (no access)');
    expect(sessions('Bug reports')).toBeDisabled();
    expect(sessions()).toBeEnabled();
  });

  it('reads the settings again after an event of this project', async () => {
    await show();
    stored.sources.logIssues.fileCards = true;
    const send = (projectId: string) =>
      act(async () => {
        window.dispatchEvent(
          new CustomEvent('agenthub:signals_updated', { detail: { projectId } }),
        );
      });
    await send('p2');
    expect(cards()).toHaveAttribute('aria-checked', 'false');
    await send('p1');
    expect(cards()).toHaveAttribute('aria-checked', 'true');
  });

  it('links to the list and to where each source is set up', async () => {
    await show();
    for (const [name, ...target] of [
      ['Open the Signals list', 'signals:p1'],
      ['Set the spike threshold in Logs, Sources', 'logs:p1:sources'],
      ['Open Customer Issues', 'support', 'p1'],
      ['Choose the alert rules', 'project-settings:p1:alerts'],
    ]) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(onNavigate).toHaveBeenLastCalledWith(...target);
    }
  });
});
