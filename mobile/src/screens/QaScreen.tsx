import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQaHistory, useQaReport, type QaHistoryMatch } from '@shared/hooks/useQaHistory';
import {
  QA_HISTORY_DEFAULT_FILTER,
  QA_HISTORY_FILTERS,
  QA_HISTORY_FILTER_LABELS,
  QA_HISTORY_TEXT as TEXT,
  qaHistoryVideoText,
  type QaHistoryEntry,
  type QaHistoryFilter,
} from '@shared/utils/qaHistory';
import { QA_REPORT_DEFAULT_DAYS, QA_REPORT_TEXT, qaReportGroupLabel } from '@shared/utils/qaReport';
import AppIcon from '../components/AppIcon';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import QaHistoryDetail, {
  QaEntryLinks,
  QaEntryResult,
  type QaHistoryLinks,
} from '../components/QaHistoryDetail';
import QaReport from '../components/QaReport';
import QaSetupSummary from '../components/QaSetupSummary';
import { useApp } from '../context/AppContext';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { useQaHistorySource } from '../hooks/useQaHistorySource';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import type { QaLinkTarget } from '../utils/notificationRouting';
import { relativeTime } from '../utils/time';

const SEARCH_DELAY_MS = 300;

interface Opened {
  entryId: string;
  video: { runId: string; caseId: string | null } | null;
}

/** What Finalize QA tested in a project, and how well it works. */
export default function QaScreen({ route, navigation }: any) {
  const { projects } = useApp();
  const projectId: string | undefined = route?.params?.projectId || projects?.[0]?.id;
  const project = projects?.find((p: any) => p.id === projectId) ?? route?.params?.project;
  return (
    <SafeAreaView style={styles.container} edges={['top']} testID="qa-screen">
      {projectId ? (
        // Nothing of one project may show under another.
        <ProjectQa
          key={projectId}
          projectId={projectId}
          project={project}
          link={route?.params?.link ?? null}
          navigation={navigation}
        />
      ) : (
        <ProjectScreenHeader title="QA" />
      )}
    </SafeAreaView>
  );
}

function ProjectQa({
  projectId,
  project,
  link,
  navigation,
}: {
  projectId: string;
  project: any;
  /** A result to open, from a link or notification. */
  link: QaLinkTarget | null;
  navigation: any;
}) {
  const { handleOpenHandoffSession } = useApp();
  const source = useQaHistorySource();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<QaHistoryFilter>(QA_HISTORY_DEFAULT_FILTER);
  const [days, setDays] = useState(QA_REPORT_DEFAULT_DAYS);
  /** The number of the report whose changes the list shows. */
  const [match, setMatch] = useState<QaHistoryMatch | null>(null);
  const list = useRef<FlatList<QaHistoryEntry>>(null);
  /** Where the search and the results start, below the report. */
  const listTop = useRef(0);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const latestLink = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  useEffect(() => {
    if (!link) return;
    const nth = ++latestLink.current;
    const { runId, caseId } = link;
    setOpened(null);
    setNotice(null);
    api
      .resolveQaHistoryLink(projectId, link)
      .then((target) => {
        if (nth !== latestLink.current) return;
        if (target.kind === 'entry') {
          setOpened({ entryId: target.id, video: runId ? { runId, caseId } : null });
        } else {
          setNotice(target.kind === 'removed_plan' ? TEXT.removedPlan : TEXT.linkNotFound);
        }
      })
      .catch(() => {
        if (nth === latestLink.current) setNotice(TEXT.loadFailed);
      });
    // Opened once, so that coming back to the screen does not open it again.
    navigation?.setParams?.({ link: undefined });
  }, [link, projectId, navigation]);
  useEffect(
    () => () => {
      latestLink.current += 1;
    },
    [],
  );

  const open = (entryId: string, video: Opened['video'] = null) => {
    latestLink.current += 1;
    setNotice(null);
    setOpened({ entryId, video });
  };
  const show = (next: QaHistoryMatch | null) => {
    setMatch(next);
    setFilter(next ? 'all' : QA_HISTORY_DEFAULT_FILTER);
    if (!next) return;
    setTyped('');
    setSearch('');
    list.current?.scrollToOffset({ offset: listTop.current, animated: true });
  };
  const links: QaHistoryLinks = {
    onOpenSession: (agentId, sessionId) => {
      handleOpenHandoffSession(agentId, sessionId);
      navigation?.navigate('Chat');
    },
    onOpenPull: (prNumber) =>
      navigation?.navigate('PullRequests', { projectId, project, prNumber }),
  };

  const { page, failed, loadingMore, loadMore, refresh } = useQaHistory(source, projectId, {
    filter,
    search,
    match,
  });
  const report = useQaReport(source, projectId, days);
  const refreshReport = report.refresh;
  // The spinner is about the list; the report can take longer.
  const refreshAll = useCallback(() => {
    void refreshReport();
    return refresh();
  }, [refresh, refreshReport]);
  const refreshControl = usePullToRefresh(refreshAll);
  const narrowed = search !== '' || filter !== QA_HISTORY_DEFAULT_FILTER;

  const header = (
    <View style={styles.header}>
      <QaSetupSummary
        projectId={projectId}
        settings={project?.finalizeQa}
        onOpenSettings={() => navigation?.navigate('Runners', { projectId, project })}
      />
      {notice ? (
        <Text style={styles.notice} accessibilityLiveRegion="polite" testID="qa-link-notice">
          {notice}
        </Text>
      ) : null}
      <QaReport
        state={report}
        days={days}
        onDays={(next) => {
          setDays(next);
          if (match) setMatch({ ...match, days: next });
        }}
        onMatch={show}
        onOpenCatch={({ entryId, caseId, videoRunId }) =>
          open(entryId, videoRunId ? { runId: videoRunId, caseId } : null)
        }
      />
      <View
        style={styles.search}
        onLayout={(e) => {
          listTop.current = e.nativeEvent.layout.y;
        }}
      >
        <AppIcon name="search" size={16} color={colors.gray500} />
        <TextInput
          value={typed}
          onChangeText={setTyped}
          placeholder={TEXT.search}
          placeholderTextColor={colors.gray500}
          accessibilityLabel={TEXT.search}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
          style={styles.searchInput}
        />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        accessibilityRole="radiogroup"
        accessibilityLabel={TEXT.filter}
        contentContainerStyle={styles.filters}
      >
        {QA_HISTORY_FILTERS.map((value) => {
          const on = value === filter;
          return (
            <TouchableOpacity
              key={value}
              onPress={() => {
                setMatch(null);
                setFilter(value);
              }}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              style={[styles.filter, on && styles.filterOn]}
              testID={`qa-filter-${value}`}
            >
              <Text style={[styles.filterText, on && styles.filterTextOn]}>
                {QA_HISTORY_FILTER_LABELS[value]}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>
      {match ? (
        <View style={styles.match} testID="qa-match">
          <Text style={styles.matchText}>{qaReportGroupLabel(match.group, match.days)}</Text>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => show(null)}
            style={styles.retry}
          >
            <Text style={styles.link}>{QA_REPORT_TEXT.clear}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {failed ? (
        <View accessibilityRole="alert" testID="qa-load-failed">
          <Text style={styles.error}>{TEXT.loadFailed}</Text>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => void refresh()}
            style={styles.retry}
          >
            <Text style={styles.link}>{TEXT.retry}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {page && page.open.length > 0 ? (
        <View style={styles.open} testID="qa-open">
          <Text style={styles.openTitle} accessibilityRole="header">
            {TEXT.open}
          </Text>
          {page.open.map((entry) => (
            <EntryRow key={entry.id} entry={entry} onOpen={open} {...links} />
          ))}
        </View>
      ) : null}
    </View>
  );

  return (
    <>
      <ProjectScreenHeader
        title="QA"
        project={project}
        onBack={opened ? () => setOpened(null) : undefined}
        backLabel={TEXT.back}
      />
      <View style={styles.main}>
        {/* The list stays under an open result, so its place is kept. */}
        <View
          style={styles.main}
          accessibilityElementsHidden={!!opened}
          importantForAccessibility={opened ? 'no-hide-descendants' : 'auto'}
        >
          <FlatList
            ref={list}
            data={page?.entries ?? []}
            keyExtractor={(entry) => entry.id}
            renderItem={({ item }) => <EntryRow entry={item} onOpen={open} {...links} />}
            ListHeaderComponent={header}
            ListEmptyComponent={
              page?.open.length ? undefined : page ? (
                <Text style={styles.empty} testID="qa-empty">
                  {narrowed ? TEXT.noMatch : TEXT.empty}
                </Text>
              ) : failed ? undefined : (
                <ActivityIndicator color={colors.gray400} accessibilityLabel="Loading" />
              )
            }
            ListFooterComponent={
              page && page.nextCursor !== null ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityState={{ busy: loadingMore }}
                  disabled={loadingMore}
                  onPress={loadMore}
                  style={styles.older}
                  testID="qa-older"
                >
                  {loadingMore ? <ActivityIndicator size="small" color={colors.gray400} /> : null}
                  <Text style={styles.olderText}>{TEXT.older}</Text>
                </TouchableOpacity>
              ) : undefined
            }
            // After a failure the button is there to try again.
            onEndReached={() => {
              if (!failed) loadMore();
            }}
            onEndReachedThreshold={0.5}
            refreshControl={refreshControl}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.list}
            testID="qa-results"
          />
        </View>
        {opened ? (
          <View style={styles.cover}>
            <QaHistoryDetail
              key={`${opened.entryId} ${opened.video?.runId} ${opened.video?.caseId}`}
              source={source}
              projectId={projectId}
              entryId={opened.entryId}
              openVideo={opened.video}
              {...links}
            />
          </View>
        ) : null}
      </View>
    </>
  );
}

function EntryRow({
  entry,
  onOpen,
  ...links
}: { entry: QaHistoryEntry; onOpen: (entryId: string) => void } & QaHistoryLinks) {
  return (
    <View style={[styles.row, entry.open && styles.rowOpen]} testID="qa-entry">
      <TouchableOpacity
        accessibilityRole="button"
        onPress={() => onOpen(entry.id)}
        style={styles.rowMain}
        testID="qa-entry-open"
      >
        <Text style={styles.name}>{entry.name}</Text>
        <QaEntryResult entry={entry} />
        {entry.reason ? <Text style={styles.muted}>{entry.reason}</Text> : null}
        <View style={styles.when}>
          {entry.videoMs !== null ? (
            <View style={styles.video}>
              <AppIcon name="film-outline" size={12} color={colors.gray500} />
              <Text style={styles.muted}>{qaHistoryVideoText(entry.videoMs)}</Text>
            </View>
          ) : null}
          <Text style={styles.muted}>{relativeTime(entry.at)}</Text>
        </View>
      </TouchableOpacity>
      <QaEntryLinks entry={entry} {...links} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray900 },
  main: { flex: 1 },
  cover: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: colors.gray900,
  },
  list: { padding: 12, paddingBottom: 40 },
  header: { gap: 10, marginBottom: 10 },
  notice: {
    fontSize: 13,
    lineHeight: 19,
    color: '#fde68a',
    borderWidth: 1,
    borderColor: 'rgba(146, 64, 14, 0.5)',
    backgroundColor: 'rgba(69, 26, 3, 0.2)',
    borderRadius: 6,
    padding: 10,
  },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray950,
  },
  searchInput: { flex: 1, paddingVertical: 8, fontSize: 14, color: colors.gray100 },
  filters: { gap: 8 },
  filter: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
  },
  filterOn: { borderColor: colors.blue500, backgroundColor: colors.gray800 },
  filterText: { fontSize: 13, color: colors.gray400 },
  filterTextOn: { color: colors.white },
  error: { fontSize: 13, lineHeight: 19, color: colors.red400 },
  retry: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  link: { fontSize: 13, color: colors.blue400 },
  match: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 14 },
  matchText: { fontSize: 13, color: colors.gray300 },
  open: { gap: 2 },
  openTitle: { fontSize: 12, fontWeight: '500', color: colors.gray400, marginBottom: 4 },
  row: {
    marginBottom: 8,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  rowOpen: { borderColor: 'rgba(55, 48, 163, 0.5)' },
  rowMain: { gap: 3, paddingVertical: 10 },
  name: { fontSize: 14, lineHeight: 20, color: colors.gray100 },
  muted: { fontSize: 12, lineHeight: 17, color: colors.gray500, flexShrink: 1 },
  when: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 12 },
  video: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  empty: { fontSize: 13, lineHeight: 19, color: colors.gray500 },
  older: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
  },
  olderText: { fontSize: 13, color: colors.gray400 },
});
