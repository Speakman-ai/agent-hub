/** SlackInboxScreen mounted: pick a workspace, open a DM, reply as yourself. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  AppState: { currentState: 'active' },
  FlatList: ({ data, renderItem }: any) => {
    const R = require('react');
    return R.createElement(
      'View',
      null,
      (data || []).map((item: any, index: number) =>
        R.createElement(R.Fragment, { key: index }, renderItem({ item, index })),
      ),
    );
  },
  Linking: { openURL: vi.fn() },
  Modal: 'Modal',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../components/CaptureToTicketModal', () => ({ default: 'CaptureToTicketModal' }));
vi.mock('../components/WindowKeyboardAvoidingView', () => ({ default: 'View' }));
vi.mock('../components/SlackDrafts', () => ({ default: 'SlackDrafts' }));
vi.mock('../context/AppContext', () => ({
  useApp: () => ({ setActiveAgentId: vi.fn(), setActiveSessionId: vi.fn() }),
}));
vi.mock('../hooks/useHubChat', () => ({ useHubChatSnapshot: () => ({ account: 'a' }) }));
vi.mock('../utils/api', () => ({
  api: {
    listSlackConnections: vi.fn(),
    listSlackConversations: vi.fn(),
    listSlackMentions: vi.fn(),
    listSlackMessages: vi.fn(),
    sendSlackMessage: vi.fn(),
    getProjects: vi.fn(),
    getAgents: vi.fn(),
    createSession: vi.fn(),
  },
}));

import React from 'react';
import type { ReactTestRenderer } from 'react-test-renderer';
import { api as realApi } from '../utils/api';
import { Alert } from 'react-native';
import SlackInboxScreen from './SlackInboxScreen';

const TestRenderer = (await import('react-test-renderer')).default;
const { act } = await import('react-test-renderer');

const api = realApi as unknown as Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  api.listSlackConnections.mockResolvedValue({
    connections: [
      { id: 'w1', teamName: 'Work' },
      { id: 'w2', teamName: 'Home' },
    ],
  });
  api.listSlackConversations.mockImplementation(async (id: string) => ({
    conversations: [{ id: `D-${id}`, kind: 'dm', name: 'Ana', inInbox: true, lastMessage: null }],
  }));
  api.listSlackMentions.mockResolvedValue({ messages: [] });
  api.listSlackMessages.mockResolvedValue({ messages: [], hasOlder: false });
  api.sendSlackMessage.mockResolvedValue({ ts: '1' });
});

describe('SlackInboxScreen', () => {
  it('replies in the workspace that was picked', async () => {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<SlackInboxScreen navigation={{}} />);
    });
    const byId = (testID: string) => tree.root.findByProps({ testID });
    await act(async () => byId('slack-workspace-w2').props.onPress());
    await act(async () => byId('slack-conversation-D-w2').props.onPress());
    await act(async () => byId('slack-input').props.onChangeText(' hi '));
    await act(async () => byId('slack-send').props.onPress());
    expect(api.sendSlackMessage).toHaveBeenCalledWith('w2', 'D-w2', { text: 'hi' });
    expect(byId('slack-input').props.value).toBe('');
    await act(async () => tree.unmount());
  });

  it('starts the agent on the message, not just an idle session', async () => {
    api.listSlackMessages.mockResolvedValue({
      messages: [
        {
          ts: '1700000001.000100',
          threadTs: null,
          channelId: 'D-w1',
          userName: 'Ana',
          text: 'help',
        },
      ],
      hasOlder: false,
    });
    api.getProjects.mockResolvedValue([{ id: 'p1', name: 'P' }]);
    api.getAgents.mockResolvedValue([{ id: 'a1', name: 'Dev', projectId: 'p1' }]);
    api.createSession.mockResolvedValue({ id: 's1', agent_id: 'a1' });
    const navigate = vi.fn();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<SlackInboxScreen navigation={{ navigate }} />);
    });
    const press = (testID: string) =>
      act(async () => tree.root.findByProps({ testID }).props.onPress());
    await press('slack-conversation-D-w1');
    await press('slack-actions-1700000001.000100');
    const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
    await act(async () => buttons.find((b) => b.text === 'Send to agent')!.onPress!());
    await press('start-session-submit');
    expect(api.createSession).toHaveBeenCalledWith('a1', 'help', {
      seedMessage: expect.stringContaining('slack.sh send w1 D-w1'),
      autoStart: true,
    });
    expect(navigate).toHaveBeenCalledWith('Chat');
    await act(async () => tree.unmount());
  });
});
