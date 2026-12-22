import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: {
    listSlackConnections: vi.fn(),
    connectSlack: vi.fn(),
    disconnectSlack: vi.fn(),
    listSlackConversations: vi.fn(),
    setSlackInboxChannel: vi.fn(),
    listSlackMentions: vi.fn(),
    listSlackMessages: vi.fn(),
    sendSlackMessage: vi.fn(),
    listSlackDrafts: vi.fn(),
    approveSlackDraft: vi.fn(),
    discardSlackDraft: vi.fn(),
    createTodo: vi.fn(),
  },
}));
vi.mock('./StartSessionModal', () => ({
  default: ({ seedMessage }: any) => <pre data-testid="seed">{seedMessage}</pre>,
}));
vi.mock('./CaptureToTicketModal', () => ({
  default: ({ draft }: any) => <div data-testid="ticket">{draft.title}</div>,
}));

import { api as realApi } from '../utils/api';
import SlackInboxPage from './SlackInboxPage';

const api = realApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const connection = (id: string, teamName: string) => ({
  id,
  teamId: `T-${id}`,
  teamName,
  teamUrl: 'https://acme.slack.com/',
  slackUserId: 'UME',
  slackUserName: 'me',
});
const message = (text: string, over = {}) => ({
  ts: '1700000001.000100',
  threadTs: null,
  channelId: 'D1',
  channelName: null,
  userName: 'Ana',
  isSelf: false,
  text,
  replyCount: 0,
  fileCount: 0,
  permalink: 'https://acme.slack.com/archives/D1/p1',
  ...over,
});
const conversation = (id: string, name: string, kind = 'dm', inInbox = true) => ({
  id,
  name,
  kind,
  inInbox,
  isPrivate: false,
  lastMessage: null,
});

beforeEach(() => {
  vi.resetAllMocks();
  api.listSlackConnections.mockResolvedValue({
    connections: [connection('w1', 'Work'), connection('w2', 'Home')],
  });
  api.listSlackConversations.mockImplementation(async (id: string) => ({
    conversations: [
      conversation('D1', id === 'w1' ? 'Ana' : 'Mum'),
      conversation('C1', 'support', 'channel', false),
    ],
    truncated: false,
  }));
  api.listSlackMentions.mockResolvedValue({ messages: [] });
  api.listSlackMessages.mockResolvedValue({ messages: [message('hello')], hasOlder: false });
  api.listSlackDrafts.mockResolvedValue({ drafts: [] });
  api.sendSlackMessage.mockResolvedValue({ ts: '1' });
  api.createTodo.mockResolvedValue({});
});

describe('SlackInboxPage', () => {
  it('shows the connect steps when nothing is linked, and links a workspace', async () => {
    api.listSlackConnections
      .mockResolvedValueOnce({ connections: [] })
      .mockResolvedValue({ connections: [connection('w1', 'Work')] });
    api.connectSlack.mockResolvedValue({ connection: connection('w1', 'Work') });
    render(<SlackInboxPage />);
    const link = await screen.findByRole('link', { name: /Create the Slack app/ });
    expect(link).toHaveAttribute('href', expect.stringContaining('manifest_json='));
    fireEvent.change(screen.getByLabelText('User OAuth Token'), { target: { value: 'xoxp-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Ana')).toBeInTheDocument();
    expect(api.connectSlack).toHaveBeenCalledWith('xoxp-1');
  });

  it('switches between workspaces', async () => {
    render(<SlackInboxPage />);
    await screen.findByText('Ana');
    fireEvent.click(screen.getByRole('button', { name: 'Home' }));
    expect(await screen.findByText('Mum')).toBeInTheDocument();
    expect(screen.queryByText('Ana')).not.toBeInTheDocument();
  });

  it('sends a DM message to an agent, a ticket and todos', async () => {
    render(<SlackInboxPage />);
    fireEvent.click(await screen.findByText('Ana'));
    await screen.findByText('hello');
    fireEvent.click(screen.getByRole('button', { name: 'Send to agent' }));
    expect(screen.getByTestId('seed')).toHaveTextContent('slack.sh send w1 D1');
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
    expect(screen.getByTestId('ticket')).toHaveTextContent('hello');
    fireEvent.click(screen.getByRole('button', { name: 'Add to todos' }));
    expect(await screen.findByText('Added to todos')).toBeInTheDocument();
  });

  it('keeps the text when a send fails and clears it when it works', async () => {
    api.sendSlackMessage.mockRejectedValueOnce(new Error('Slack did not answer.'));
    render(<SlackInboxPage />);
    fireEvent.click(await screen.findByText('Ana'));
    const box = await screen.findByLabelText('Message');
    fireEvent.change(box, { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Slack did not answer.');
    expect(box).toHaveValue('hi');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(box).toHaveValue(''));
  });

  it('loads older messages from the oldest one shown', async () => {
    api.listSlackMessages.mockImplementation(async (_w: string, _c: string, opts: any) =>
      opts.before
        ? { messages: [message('older', { ts: '1700000000.000100' })], hasOlder: false }
        : { messages: [message('hello')], hasOlder: true },
    );
    render(<SlackInboxPage />);
    fireEvent.click(await screen.findByText('Ana'));
    fireEvent.click(await screen.findByRole('button', { name: 'Load older messages' }));
    expect(await screen.findByText('older')).toBeInTheDocument();
    expect(api.listSlackMessages).toHaveBeenLastCalledWith('w1', 'D1', {
      before: '1700000001.000100',
    });
    expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();
  });

  it('replies in a thread', async () => {
    render(<SlackInboxPage />);
    fireEvent.click(await screen.findByText('Ana'));
    fireEvent.click(await screen.findByRole('button', { name: 'Reply in thread' }));
    fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(api.sendSlackMessage).toHaveBeenCalledWith('w1', 'D1', {
        text: 'ok',
        threadTs: '1700000001.000100',
      }),
    );
  });

  it('shows an agent reply when it arrives and sends the edited text', async () => {
    render(<SlackInboxPage />);
    await screen.findByText('Ana');
    const draft = {
      id: 'd1',
      connectionId: 'w1',
      channelId: 'D1',
      channelName: 'Ana',
      teamName: 'Work',
      threadTs: null,
      text: 'Fixed',
      revision: 3,
      status: 'pending',
      error: null,
    };
    api.listSlackDrafts.mockResolvedValue({
      drafts: [draft, { ...draft, id: 'd2', connectionId: 'w2' }],
    });
    act(() => void window.dispatchEvent(new CustomEvent('slack_draft_update')));
    const box = await screen.findByLabelText('Slack reply');
    fireEvent.change(box, { target: { value: 'Fixed now' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve and send' }));
    await waitFor(() => expect(api.approveSlackDraft).toHaveBeenCalledWith('d1', 3, 'Fixed now'));
  });
});
