import React, { useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSignalList } from '@shared/hooks/useSignalList';
import { signalCardLabel } from '@shared/utils/logIssueSignal';
import {
  SIGNAL_LIST_COPY as COPY,
  signalListEmptyText,
  signalRowTitle,
  signalsAreOff,
} from '@shared/utils/signalListText';
import {
  SIGNAL_HELD_LABELS,
  SIGNAL_SOURCES,
  SIGNAL_SOURCE_LABELS,
  signalSourceOf,
  type SignalListItem,
  type SignalSource,
} from '@shared/utils/signals';
import OptionPicker from '../components/OptionPicker';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import SignalSourceBadge from '../components/SignalSourceBadge';
import { useApp } from '../context/AppContext';
import { useSignalEvents } from '../hooks/useSignalEvents';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { relativeTime } from '../utils/time';

const SOURCE_OPTIONS = [
  { value: '', label: COPY.allSources },
  ...SIGNAL_SOURCES.map((value) => ({ value, label: SIGNAL_SOURCE_LABELS[value] })),
];
const HELD_OPTIONS = [
  { value: '', label: COPY.heldAny },
  { value: 'true', label: COPY.heldOnly },
  { value: 'false', label: COPY.notHeld },
];

/** What the Hub noticed in production, and what it did with it. */
export default function SignalsScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: { id: string }) => p.id === projectId) || routeProject;
  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ProjectScreenHeader
        title={COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <Signals key={projectId} projectId={projectId} project={project} navigation={navigation} />
    </SafeAreaView>
  );
}

function Signals({ projectId, project, navigation }: any) {
  const { setActiveAgentId, setActiveSessionId } = useApp();
  const [source, setSource] = useState<SignalSource | null>(null);
  const [held, setHeld] = useState<boolean | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const { list, error, loadingMore, loadMore, reload } = useSignalList(projectId, {
    ...{ source, held, api, subscribe: useSignalEvents() },
  });
  const filtered = source !== null || held !== null;
  const openSettings = () => navigation.navigate('SignalsSettings', { projectId, project });

  const openSession = async (sessionId: string) => {
    setOpenError(null);
    try {
      const session = await api.getSession(sessionId);
      setActiveAgentId(session.agent_id);
      setActiveSessionId(sessionId);
      navigation.navigate('Chat');
    } catch {
      setOpenError(COPY.sessionUnavailable);
    }
  };

  const header = (
    <View style={styles.header}>
      <Text style={styles.note}>{COPY.intro}</Text>
      <TouchableOpacity onPress={openSettings} testID="signals-open-settings">
        <Text style={styles.link}>{COPY.openSettings}</Text>
      </TouchableOpacity>
      <OptionPicker
        testID="signals-filter-source"
        label={COPY.sourceFilter}
        value={source ?? ''}
        options={SOURCE_OPTIONS}
        onChange={(value) => setSource(signalSourceOf(value))}
      />
      <OptionPicker
        testID="signals-filter-held"
        label={COPY.heldFilter}
        value={held === null ? '' : String(held)}
        options={HELD_OPTIONS}
        onChange={(value) => setHeld(value === '' ? null : value === 'true')}
      />
      {list ? (
        <Text style={styles.note} testID="signals-total">
          {COPY.shown(list.signals.length, list.total)}
        </Text>
      ) : null}
      {error ? (
        <TouchableOpacity onPress={() => void reload()} testID="signals-reload">
          <Text style={styles.error}>{error} Tap to try again.</Text>
        </TouchableOpacity>
      ) : null}
      {openError ? <Text style={styles.error}>{openError}</Text> : null}
      {!list && !error ? <ActivityIndicator color={colors.gray400} /> : null}
    </View>
  );

  return (
    <FlatList
      contentContainerStyle={styles.content}
      data={list?.signals ?? []}
      keyExtractor={(signal: SignalListItem) => signal.id}
      ListHeaderComponent={header}
      renderItem={({ item }: { item: SignalListItem }) => (
        <SignalRow
          signal={item}
          onOpenCard={(cardId) => navigation.navigate('Kanban', { projectId, project, cardId })}
          onOpenSession={(id) => void openSession(id)}
        />
      )}
      ListEmptyComponent={
        list ? (
          <View style={styles.empty} testID="signals-empty">
            <Text style={styles.emptyText}>{signalListEmptyText(project, filtered)}</Text>
            {!filtered && signalsAreOff(project) ? (
              <TouchableOpacity onPress={openSettings} testID="signals-turn-on">
                <Text style={styles.link}>{COPY.turnOn}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : undefined
      }
      ListFooterComponent={
        list?.nextCursor ? (
          <TouchableOpacity
            disabled={loadingMore}
            onPress={() => void loadMore()}
            style={styles.more}
            testID="signals-more"
          >
            <Text style={styles.moreText}>{loadingMore ? 'Loading…' : COPY.more}</Text>
          </TouchableOpacity>
        ) : undefined
      }
    />
  );
}

function SignalRow({
  signal,
  onOpenCard,
  onOpenSession,
}: {
  signal: SignalListItem;
  onOpenCard: (cardId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { cardId, sessionId, heldReason, heldDetail } = signal;
  return (
    <View style={styles.item} testID="signal-row">
      <View style={styles.line}>
        <SignalSourceBadge source={signal.source} />
        <Text style={styles.note}>
          {COPY.count(signal.count)} · {COPY.lastSeen(relativeTime(signal.lastSeen))}
        </Text>
      </View>
      <Text style={styles.title}>{signalRowTitle(signal)}</Text>
      <View style={styles.line}>
        {cardId ? (
          <TouchableOpacity onPress={() => onOpenCard(cardId)} testID="signal-card">
            <Text style={styles.link}>{signalCardLabel({ signalCard: signal })}</Text>
          </TouchableOpacity>
        ) : (
          <Text style={styles.note}>{COPY.noCard}</Text>
        )}
        {sessionId ? (
          <TouchableOpacity onPress={() => onOpenSession(sessionId)} testID="signal-session">
            <Text style={styles.link}>{COPY.openSession}</Text>
          </TouchableOpacity>
        ) : (
          <Text style={styles.note}>{COPY.noSession}</Text>
        )}
        {signal.resolvedAt ? <Text style={styles.resolved}>{COPY.resolved}</Text> : null}
      </View>
      {heldReason ? (
        <View style={styles.held} testID="signal-held">
          <Text style={styles.heldText}>{SIGNAL_HELD_LABELS[heldReason]}</Text>
          {heldDetail ? <Text style={styles.note}>{heldDetail}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.gray950 },
  content: { padding: 16, paddingBottom: 32, gap: 10 },
  header: { gap: 10 },
  note: { color: colors.gray400, fontSize: 12 },
  link: { color: colors.sky300, fontSize: 13 },
  error: { color: colors.red400, fontSize: 13 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 32 },
  emptyText: { color: colors.gray400, fontSize: 14, textAlign: 'center' },
  item: {
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 10,
    backgroundColor: colors.gray900,
    padding: 12,
  },
  line: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  title: { color: colors.gray200, fontSize: 14 },
  resolved: { color: colors.emerald300, fontSize: 12 },
  held: { gap: 4, borderRadius: 6, backgroundColor: colors.amber900_40, padding: 8 },
  heldText: { color: colors.amber400, fontSize: 12 },
  more: {
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingVertical: 10,
  },
  moreText: { color: colors.gray200, fontSize: 13 },
});
