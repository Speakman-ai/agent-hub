import React, { useMemo } from 'react';
import {
  ActivityIndicator,
  Linking,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useQaHistoryDetail, type QaHistorySource } from '@shared/hooks/useQaHistory';
import {
  QA_HISTORY_TEXT as TEXT,
  qaHistoryFacts,
  qaHistoryPullText,
  type QaHistoryEntry,
} from '@shared/utils/qaHistory';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';
import AppIcon from './AppIcon';
import FinalizeQaRound, { type FinalizeQaEvidence } from './FinalizeQaRound';
import QaMissedMark from './QaMissedMark';
import { QA_TONE_COLOR, QaToneIcon } from './QaTone';

export interface QaHistoryLinks {
  onOpenSession: (agentId: string, sessionId: string) => void;
  onOpenPull: (prNumber: number) => void;
}

/** Links to the pull request and the session of a change, as far as they are there. */
export function QaEntryLinks({
  entry: { pullRequest, session },
  onOpenSession,
  onOpenPull,
}: { entry: QaHistoryEntry } & QaHistoryLinks) {
  if (!pullRequest && !session) return null;
  return (
    <View style={styles.links}>
      {pullRequest ? (
        <EntryLink
          icon="git-pull-request-outline"
          label={qaHistoryPullText(pullRequest)}
          onPress={() => {
            if (pullRequest.number !== null) onOpenPull(pullRequest.number);
            else void Linking.openURL(pullRequest.url).catch(() => {});
          }}
        />
      ) : null}
      {session ? (
        <EntryLink
          icon="chatbubble-outline"
          label={TEXT.session}
          onPress={() => onOpenSession(session.agentId, session.id)}
        />
      ) : null}
    </View>
  );
}

function EntryLink({ icon, label, onPress }: { icon: string; label: string; onPress: () => void }) {
  return (
    <TouchableOpacity accessibilityRole="link" onPress={onPress} style={styles.link}>
      <AppIcon name={icon} size={13} color={colors.blue400} />
      <Text style={styles.linkText}>{label}</Text>
    </TouchableOpacity>
  );
}

/** The result of a change and what there is to say next to it. */
export function QaEntryResult({ entry, more = [] }: { entry: QaHistoryEntry; more?: string[] }) {
  return (
    <View style={styles.result}>
      <QaToneIcon tone={entry.tone} />
      <Text style={[styles.fact, { color: QA_TONE_COLOR[entry.tone] }]}>{entry.headline}</Text>
      {[...qaHistoryFacts(entry), ...more].map((text) => (
        <Text key={text} style={styles.fact}>
          {text}
        </Text>
      ))}
    </View>
  );
}

/** One QA result with every round of it, and whether QA missed something. */
export default function QaHistoryDetail({
  source,
  projectId,
  entryId,
  openVideo = null,
  ...links
}: {
  source: QaHistorySource;
  projectId: string;
  entryId: string;
  /** The video a link named, to open from the start. */
  openVideo?: { runId: string; caseId: string | null } | null;
} & QaHistoryLinks) {
  const { data, problem, refresh } = useQaHistoryDetail(source, projectId, entryId);
  const refreshControl = usePullToRefresh(refresh);
  const evidence = useMemo(
    (): FinalizeQaEvidence => ({
      key: entryId,
      readRound: (qaRunId) => api.getQaRunEvidence(projectId, qaRunId),
      readLog: (environmentId) => api.getQaRunEnvironmentLog(projectId, environmentId),
      screenshotPath: (qaRunId, artifactId) =>
        `/projects/${encodeURIComponent(projectId)}/qa/runs/${encodeURIComponent(qaRunId)}/screenshots/${encodeURIComponent(artifactId)}`,
    }),
    [projectId, entryId],
  );
  const entry = data?.entry;
  // A pass can be kept for later rounds, which then name the same QA run. The
  // oldest is the one that was tested; only it opens the player.
  const videoRound =
    openVideo &&
    data?.rounds
      .filter(({ progress: p }) => [p.qaRunId, p.recheckQaRunId].includes(openVideo.runId))
      .at(-1)?.key;

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.body}
      refreshControl={refreshControl}
      testID="qa-detail"
    >
      {problem && !data ? (
        <View accessibilityRole="alert">
          <Text style={styles.message}>
            {problem === 'missing' ? TEXT.linkNotFound : TEXT.loadFailed}
          </Text>
          {problem === 'failed' ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => void refresh()}
              style={styles.link}
            >
              <Text style={styles.linkText}>{TEXT.retry}</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : !data || !entry ? (
        <ActivityIndicator color={colors.gray400} accessibilityLabel="Loading" />
      ) : (
        <>
          <View style={styles.head}>
            <Text style={styles.name} accessibilityRole="header" selectable>
              {entry.name}
            </Text>
            <QaEntryResult entry={entry} more={[formatDateTime(entry.at)]} />
            <QaEntryLinks entry={entry} {...links} />
            <QaMissedMark projectId={projectId} entry={entry} onChanged={refresh} />
            {!entry.session ? <Text style={styles.muted}>{TEXT.sessionGone}</Text> : null}
          </View>
          {data.rounds.length === 0 ? (
            <Text style={styles.message}>{TEXT.noRounds}</Text>
          ) : (
            data.rounds.map(({ key, at, progress }) => (
              <View key={key} style={styles.round} testID="qa-detail-round">
                <FinalizeQaRound
                  progress={progress}
                  sessionId={entry.session?.id ?? null}
                  projectId={projectId}
                  evidence={evidence}
                  openVideo={key === videoRound ? openVideo : null}
                />
                <Text style={styles.roundTime}>{formatDateTime(at)}</Text>
              </View>
            ))
          )}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  body: { padding: 12, paddingBottom: 40, gap: 12 },
  head: { gap: 6 },
  name: { fontSize: 17, lineHeight: 23, fontWeight: '600', color: colors.gray100 },
  result: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8 },
  fact: { fontSize: 12, lineHeight: 18, color: colors.gray400, flexShrink: 1 },
  links: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 20 },
  link: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    minHeight: 44,
    paddingRight: 4,
  },
  linkText: { fontSize: 13, color: colors.blue400, flexShrink: 1 },
  message: { fontSize: 14, lineHeight: 20, color: colors.gray300 },
  muted: { fontSize: 12, lineHeight: 17, color: colors.gray500 },
  round: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  roundTime: { marginTop: 8, fontSize: 11, color: colors.gray500 },
});
