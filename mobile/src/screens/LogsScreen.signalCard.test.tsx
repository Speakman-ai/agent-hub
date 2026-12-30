import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  FlatList: 'FlatList',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: any) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({}) }));
vi.mock('./LogSourcesScreen', () => ({ LogSourcesPanel: 'LogSourcesPanel' }));
vi.mock('../hooks/useLogTail', () => ({ useLogTail: () => ({ records: [] }) }));
vi.mock('../utils/api', () => ({
  api: { clearLogs: vi.fn(), queryLogs: vi.fn(), bulkSetLogIssueStatus: vi.fn() },
}));

import { LogSpikeForm } from '../components/LogSpikeSetting';
import { IssueSignalCard } from './LogsScreen';

const signalCard = {
  cardId: 'card-1',
  cardTitle: 'Log issue: boom',
  cardShortId: 12,
  cardColumn: 'To Do',
  cardState: 'open' as const,
  sessionId: null,
  heldReason: 'session_limit' as const,
  heldDetail: null,
};

describe('IssueSignalCard', () => {
  it('names the card, opens it, and says why it has no session', () => {
    const onOpenCard = vi.fn();
    const html = renderToStaticMarkup(<IssueSignalCard issue={{ signalCard }} />);
    expect(html).toContain('Card #12 · To Do');
    expect(html).toContain('Waiting for a running signal session to finish');

    const [card] = IssueSignalCard({ issue: { signalCard }, onOpenCard }).props.children;
    card.props.onPress();
    expect(onOpenCard).toHaveBeenCalledWith('card-1');
  });

  it('shows nothing for an issue without a signal', () => {
    expect(renderToStaticMarkup(<IssueSignalCard issue={{ signalCard: null }} />)).toBe('');
  });
});

it('shows the spike threshold with Save off until it changed', () => {
  const html = renderToStaticMarkup(
    <LogSpikeForm text="20" onChangeText={() => {}} canSave={false} onSave={() => {}} />,
  );
  expect(html).toContain('value="20"');
  expect(html).toContain('at least this many errors in 10');
  expect(html).toMatch(/<TouchableOpacity disabled/);
});
