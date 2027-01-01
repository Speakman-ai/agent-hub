import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENTRY,
  GMAIL,
  MESSAGE,
  NEWS,
  POST,
  UNKNOWN_STATE,
  outreach,
  outreachDraft,
} from '@shared/test/outreach';
import { localDay } from '@shared/utils/outreachView';
import type { OutreachDraftWire } from '@shared/utils/outreach';

const api = vi.hoisted(() => ({
  ...{ getOutreach: vi.fn(), editOutreachDraft: vi.fn(), approveOutreachDraft: vi.fn() },
  ...{ declineOutreachDraft: vi.fn(), markOutreachDraftSent: vi.fn() },
  saveOutreachSettings: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import OutreachPage from './OutreachPage';

const shop = { id: 'p1', name: 'Shop', autonomy: { enabled: true } };
const writeText = vi.fn();
/** What the server has. */
let drafts: OutreachDraftWire[];
const change = (id: string, over: Partial<OutreachDraftWire>) => {
  drafts = drafts.map((d) => (d.id === id ? { ...d, ...over } : d));
};
const card = (id: string) =>
  within(document.querySelector<HTMLElement>(`[data-draft-id="${id}"]`)!);
const press = (id: string, name: string) => fireEvent.click(card(id).getByRole('button', { name }));

beforeEach(() => {
  drafts = [NEWS, ENTRY, MESSAGE, POST];
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({});
  api.getOutreach.mockImplementation(async () => outreach(drafts));
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
const open = async (project: { id: string; name: string; autonomy?: unknown } = shop) => {
  const view = render(<OutreachPage project={project} revision={0} />);
  await screen.findByTestId('outreach-waiting');
  return view;
};

describe('OutreachPage', () => {
  it('shows each kind with its target, its reason and all that would leave', async () => {
    await open();
    for (const draft of drafts) {
      const group = within(screen.getByTestId(`outreach-${draft.kind}`));
      expect(group.getByText(new RegExp(draft.target.name, 'i'), { selector: 'h4' })).toBeVisible();
      expect(group.getByText(draft.reason)).toBeVisible();
    }
    expect(screen.getByText('Show your own tools in the Friday thread only.')).toBeVisible();
    expect(card('m1').getByTestId('outreach-text').textContent).toBe(MESSAGE.fullText);
    expect(card('m1').getByTestId('outreach-from')).toHaveTextContent(GMAIL);
    expect(card('d1').getByTestId('outreach-form')).toHaveTextContent(`Contact: ${GMAIL}`);
    expect(card('a1').getByText('31 people who agreed to news from the app')).toBeVisible();
    expect(card('m1').getByTestId('outreach-on-approval')).toHaveTextContent(
      MESSAGE.onApproval.text,
    );
    expect(card('c1').queryByText('Approve and send')).toBeNull();
    expect(card('c1').getByTestId('outreach-target')).toHaveAttribute(
      'href',
      'https://forum.example/tools',
    );
    expect(screen.getByTestId('outreach-waiting')).toHaveTextContent('4 outreach drafts wait');
  });

  it('shows drafts to answer apart from entries to check, and follows a change', async () => {
    drafts = [MESSAGE, outreachDraft({ id: 'x1', kind: 'directory', state: 'unconfirmed' })];
    const { rerender } = await open();
    const line = screen.getByTestId('outreach-waiting');
    expect(line).toHaveTextContent('1 outreach draft waits for an answer.');
    expect(line).toHaveTextContent('1 was tried and not confirmed: look whether it arrived.');
    drafts = [drafts[1]!];
    rerender(<OutreachPage project={shop} revision={1} />);
    await waitFor(() => expect(line).not.toHaveTextContent('waits for an answer'));
    expect(line).toHaveTextContent('1 was tried and not confirmed');
  });

  it('saves an edit in the version that was read, and copies the edited text', async () => {
    await open();
    press('c1', 'Edit');
    const text = ' Edited before posting.\nTwice. ';
    fireEvent.change(card('c1').getByLabelText('Text'), { target: { value: text } });
    api.editOutreachDraft.mockImplementation(async () =>
      change('c1', { text, fullText: text, revision: 2 }),
    );
    press('c1', 'Save');
    await waitFor(() => expect(card('c1').getByTestId('outreach-text').textContent).toBe(text));
    expect(api.editOutreachDraft).toHaveBeenCalledWith('p1', 'c1', { revision: 1, text });
    press('c1', 'Copy the text');
    await card('c1').findByText('Copied');
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it('keeps what was typed when the server refuses it, and says why', async () => {
    await open();
    press('d1', 'Edit');
    fireEvent.change(card('d1').getByLabelText('Name'), { target: { value: 'evil.example' } });
    api.editOutreachDraft.mockRejectedValue(new Error('Links may only point to the app itself.'));
    press('d1', 'Save');
    expect(await card('d1').findByRole('alert')).toHaveTextContent('Links may only point');
    expect(card('d1').getByLabelText('Name')).toHaveValue('evil.example');
    expect(api.editOutreachDraft.mock.calls[0]![2].form).toEqual({
      ...ENTRY.form,
      fields: [{ ...ENTRY.form!.fields[0], value: 'evil.example' }, ENTRY.form!.fields[1]],
    });
  });

  it('shows an approval, a refusal with its reason and a post that was sent at once', async () => {
    await open();
    api.approveOutreachDraft.mockImplementation(async () =>
      change('m1', { state: 'approved', stateLabel: 'Approved, about to be sent' }),
    );
    press('m1', 'Approve and send');
    await waitFor(() =>
      expect(card('m1').getByTestId('outreach-state')).toHaveTextContent('Approved'),
    );
    expect(api.approveOutreachDraft).toHaveBeenCalledWith('p1', 'm1', {
      ...{ revision: 1, fingerprint: 'as-read' },
    });

    press('d1', 'Decline');
    fireEvent.change(card('d1').getByLabelText(/Why not/), { target: { value: 'Wrong audience' } });
    api.declineOutreachDraft.mockImplementation(async () =>
      change('d1', {
        ...{ state: 'declined', stateLabel: 'Declined' },
        detail: 'A person said no: Wrong audience',
      }),
    );
    press('d1', 'Decline');
    expect(await card('d1').findByTestId('outreach-detail')).toHaveTextContent('Wrong audience');
    expect(api.declineOutreachDraft).toHaveBeenCalledWith('p1', 'd1', { reason: 'Wrong audience' });

    press('c1', 'I sent it myself');
    expect(card('c1').getByLabelText('Sent on')).toHaveValue(localDay());
    const url = 'https://forum.example/tools/123';
    fireEvent.change(card('c1').getByLabelText(/Link to the post/), { target: { value: url } });
    api.markOutreachDraftSent.mockImplementation(async (_p, _d, { sentAt }) =>
      change('c1', {
        ...{ state: 'sent_by_person', stateLabel: 'Sent by a person' },
        result: { ...POST.result, sentAt, url },
      }),
    );
    press('c1', 'Mark as sent');
    expect(await card('c1').findByText('Open what was sent')).toHaveAttribute('href', url);
    expect(card('c1').getByTestId('outreach-state')).toHaveTextContent(/^Sent by a person, \w+ \d/);
    expect(card('c1').getByTestId('outreach-result')).toHaveTextContent('is unknown');
  });

  it('shows what changed elsewhere once it is told', async () => {
    const view = await open();
    change('a1', { state: 'sent_by_hub', stateLabel: 'Sent by Agent Hub' });
    view.rerender(<OutreachPage project={shop} revision={1} />);
    await waitFor(() =>
      expect(card('a1').getByTestId('outreach-state')).toHaveTextContent('Sent by Agent Hub'),
    );
  });

  it('approves all that were shown, and nothing written since or changed meanwhile', async () => {
    drafts.push(outreachDraft({ id: 'm2', target: { name: 'Bob Marsh' } }));
    const view = await open();
    fireEvent.click(screen.getByTestId('outreach-approve-all-start'));
    expect(screen.getByTestId('outreach-approve-all-question')).toHaveTextContent(
      `This sends 2 messages, 1 announcement and 1 directory entry. Messages go out from the Gmail account ${GMAIL}.`,
    );
    // While the person reads the question, one more is written.
    drafts.push(outreachDraft({ id: 'm3', target: { name: 'New Person' } }));
    view.rerender(<OutreachPage project={shop} revision={1} />);
    await screen.findByText('New Person');
    let first = true;
    api.approveOutreachDraft.mockImplementation(async (_p, id, { fingerprint }) => {
      if (fingerprint !== drafts.find((d) => d.id === id)!.fingerprint) {
        throw new Error('The draft was changed since you opened it.');
      }
      if (first) {
        // The sender changes, and the page hears of it, while the first request runs.
        first = false;
        for (const m of ['m1', 'm2']) change(m, { fingerprint: 'other-sender' });
        view.rerender(<OutreachPage project={shop} revision={2} />);
        await new Promise((done) => setTimeout(done, 20));
      }
      change(id, { state: 'approved', stateLabel: 'Approved, about to be sent' });
    });
    fireEvent.click(screen.getByTestId('outreach-approve-all-yes'));
    const outcome = await screen.findByTestId('outreach-outcome');
    expect(api.approveOutreachDraft.mock.calls).toEqual([
      ...['a1', 'd1', 'm1', 'm2'].map((id) => [
        ...['p1', id, { revision: 1, fingerprint: 'as-read' }],
      ]),
    ]);
    expect(outcome).toHaveTextContent('2 of 4 drafts approved.');
    expect(outcome).toHaveTextContent('Nora Field: The draft was changed since you opened it.');
    expect(outcome).toHaveTextContent('Bob Marsh: The draft was changed since you opened it.');
    expect(card('m3').getByTestId('outreach-state')).toHaveTextContent('Drafted');
  });

  it('shows all that would leave before a declined message is approved after all', async () => {
    drafts = [outreachDraft({ state: 'declined' })];
    await open();
    expect(card('m1').queryByText('Approve and send')).toBeNull();
    press('m1', 'Show the draft');
    expect(card('m1').getByTestId('outreach-text').textContent).toBe(MESSAGE.fullText);
    press('m1', 'Approve and send');
    await waitFor(() => expect(api.approveOutreachDraft).toHaveBeenCalled());
  });

  it('does not approve all while something typed is not saved', async () => {
    await open();
    press('m1', 'Edit');
    expect(screen.getByTestId('outreach-approve-all-start')).toBeDisabled();
  });

  it('lets the owner alone send without asking, and says what then leaves', async () => {
    const view = await open();
    const kind = within(screen.getByTestId('outreach-kind-message'));
    fireEvent.click(kind.getByRole('switch'));
    fireEvent.change(kind.getByLabelText(/Most per day/), { target: { value: '5' } });
    expect(
      kind.getByText(new RegExp(`up to 5 messages a day go out from your Gmail account ${GMAIL}`)),
    ).toBeVisible();
    expect(kind.getByText(/you are responsible for every message it sends/)).toBeVisible();
    api.saveOutreachSettings.mockResolvedValue(outreach());
    fireEvent.click(screen.getByTestId('outreach-settings-save'));
    // The server answered that it is still off.
    expect(await kind.findByText(/it waits for an approval/)).toBeVisible();
    expect(api.saveOutreachSettings).toHaveBeenCalledWith('p1', {
      ...{ dailyLimits: { message: 5 }, sendWithoutAsking: { message: true } },
    });
    expect(screen.queryByTestId('outreach-kind-community_post')).toBeNull();
    view.unmount();

    api.getOutreach.mockResolvedValue(outreach(drafts, { canSendWithoutAsking: false }));
    await open();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByLabelText(/Most per day/)).toBeNull();
    expect(screen.getByLabelText(/Run again after days/)).toBeVisible();
  });

  it('says why an approval lapsed, and what to do with one that is not confirmed', async () => {
    const text = 'It was approved for before@gmail.example.';
    const look = 'Look whether it arrived, and mark it as sent if it did.';
    drafts = [
      outreachDraft({ lapse: { code: 'account_changed', text }, detail: text }),
      outreachDraft({
        ...{ id: 'm2', state: 'unconfirmed', detail: 'Gmail did not answer.' },
        onApproval: { action: 'none', code: null, text: look },
      }),
    ];
    await open();
    expect(card('m1').getByTestId('outreach-lapse')).toHaveTextContent(text);
    expect(card('m1').queryByTestId('outreach-detail')).toBeNull();
    expect(card('m2').getByTestId('outreach-state')).toHaveTextContent('Tried, not confirmed');
    expect(card('m2').getByTestId('outreach-detail')).toHaveTextContent('Gmail did not answer.');
    expect(card('m2').getByText(look)).toBeVisible();
    expect(card('m2').queryByText('Approve and send')).toBeNull();
    press('m2', 'I sent it myself');
    press('m2', 'Mark as sent');
    await waitFor(() => expect(api.markOutreachDraftSent).toHaveBeenCalled());
  });

  it('offers nothing to a member who may not decide, or in a state it does not know', async () => {
    drafts = [UNKNOWN_STATE, { ...MESSAGE, canDecide: false }];
    await open();
    expect(card('u1').getByTestId('outreach-state')).toHaveTextContent(
      'Could not confirm, check it yourself',
    );
    for (const id of ['u1', 'm1']) expect(card(id).queryAllByRole('button')).toEqual([]);
  });

  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<OutreachPage project={{ id: 'plain', name: 'Plain' }} />);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    expect(api.getOutreach).not.toHaveBeenCalled();
  });
});
