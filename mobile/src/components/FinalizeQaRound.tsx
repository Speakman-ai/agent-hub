/**
 * One round of the Finalize QA stage, running or finished: the app starting,
 * the cases with their verdicts, and on demand what QA saw. Ports the web
 * `FinalizeQaRoundBlock` and `FinalizeQaLiveBlock`; the state and the words
 * come from `@shared/utils/finalizeQaProgress`.
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  FINALIZE_QA_TEXT,
  finalizeQaAttemptHeading,
  finalizeQaAttemptsOf,
  finalizeQaRoundView,
  finalizeQaVideoCases,
  parseFinalizeQaRoundMetadata,
  showsLiveFinalizeQa,
  type FinalizeQaAttemptWire,
  type FinalizeQaCaseView,
  type FinalizeQaProgress,
  type FinalizeQaRoundResponse,
} from '@shared/utils/finalizeQaProgress';
import { qaRunVideoTries } from '@shared/utils/qaRunVideo';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import AppIcon from './AppIcon';
import { RawLogTail } from './FinalizeChecksCard';
import FinalizeQaBrowserView from './FinalizeQaBrowserView';
import { useQaRunVideos, type QaRunVideos } from './QaRunVideo';
import { QaScreenshotGallery } from './QaScreenshotGallery';
import { QA_TONE_COLOR, QaToneIcon } from './QaTone';

/** Where what QA saw is read from. Must keep its identity between renders. */
export interface FinalizeQaEvidence {
  /** Names the source. */
  key: string;
  readRound: (qaRunId: string) => Promise<FinalizeQaRoundResponse>;
  readLog: (environmentId: string) => Promise<{ lines: string[] }>;
  /** Where under the API base the image is. */
  screenshotPath: (qaRunId: string, artifactId: string) => string;
}

const sessionEvidence = (sessionId: string): FinalizeQaEvidence => ({
  key: sessionId,
  readRound: (qaRunId) => api.getFinalizeQaRound(sessionId, qaRunId),
  readLog: (environmentId) => api.getFinalizeQaEnvironmentLog(sessionId, environmentId),
  screenshotPath: (qaRunId, artifactId) =>
    `/sessions/${encodeURIComponent(sessionId)}/finalize-qa/${encodeURIComponent(qaRunId)}/screenshots/${encodeURIComponent(artifactId)}`,
});

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

/**
 * The QA round of the running Finalize run, in the chat. `messages` holds the
 * round's own timeline message once it is over, which replaces this.
 */
export function FinalizeQaLiveBlock({
  sessionId,
  projectId = null,
  progress,
  run,
  messages,
}: {
  sessionId: string;
  projectId?: string | null;
  progress: FinalizeQaProgress | null;
  run: { id?: string; status?: string | null; phase?: string | null } | null;
  messages: Array<{ metadata?: unknown }>;
}) {
  const recorded = useMemo(() => {
    if (!progress || progress.active) return false;
    return messages.some((m) => {
      if (!m.metadata) return false;
      const past = parseFinalizeQaRoundMetadata(m.metadata);
      return past?.runId === progress.runId && past.round === progress.round;
    });
  }, [messages, progress]);
  if (recorded || !showsLiveFinalizeQa(progress, run)) return null;
  return (
    <View style={styles.liveFrame} testID="finalize-qa-live-block">
      <FinalizeQaRound progress={progress} sessionId={sessionId} projectId={projectId} />
    </View>
  );
}

export default function FinalizeQaRound({
  progress,
  sessionId,
  projectId = null,
  evidence: givenEvidence = null,
  openVideo = null,
}: {
  progress: FinalizeQaProgress;
  /** The session being finalized. Without it nothing can be watched live. */
  sessionId: string | null;
  /** Instead of reading the evidence through the session, which may be gone. */
  evidence?: FinalizeQaEvidence | null;
  /** Open this video from the start. */
  openVideo?: { runId: string; caseId: string | null } | null;
  /** Without it there are no videos to open. */
  projectId?: string | null;
}) {
  const view = useMemo(() => finalizeQaRoundView(progress), [progress]);
  const evidence = useMemo(
    () => givenEvidence ?? (sessionId ? sessionEvidence(sessionId) : null),
    [givenEvidence, sessionId],
  );
  const tries = qaRunVideoTries(progress.outcome?.qaRunId ? progress.outcome : progress);
  const videos = useQaRunVideos({
    projectId,
    // While it runs, "Watch live" is what there is to see.
    tries: progress.active || view.quiet ? [] : tries,
    title: view.title,
    casesOf: (runId) => finalizeQaVideoCases(view.cases, runId, tries.length > 1),
    openAt: openVideo,
  });
  const [logOpen, setLogOpen] = useState(false);
  const [watching, setWatching] = useState(false);
  const { logEnvironmentId } = view;

  if (view.quiet) {
    return (
      <Text style={styles.quiet} testID="finalize-qa-skipped">
        {`${view.headline}. ${view.reason ?? ''}`.trim()}
      </Text>
    );
  }

  const canWatch = progress.active && !!sessionId && (progress.watchable || watching);
  return (
    <View testID="finalize-qa-round">
      <View style={styles.header}>
        <QaToneIcon tone={view.tone} />
        <Text style={styles.title}>{view.title}</Text>
        <Text
          style={[styles.headline, { color: QA_TONE_COLOR[view.tone] }]}
          testID="finalize-qa-headline"
        >
          {view.headline}
        </Text>
        {videos.controls}
      </View>
      {canWatch ? (
        <LinkButton
          icon="eye-outline"
          label={watching ? FINALIZE_QA_TEXT.stopWatching : FINALIZE_QA_TEXT.watch}
          expanded={watching}
          onPress={() => setWatching((w) => !w)}
          testID="finalize-qa-watch-toggle"
        />
      ) : null}
      {view.reason ? (
        <Text style={styles.muted} selectable testID="finalize-qa-reason">
          {view.reason}
        </Text>
      ) : null}

      {view.stages.map((stage) => (
        <View key={stage.key} style={styles.row} testID={`finalize-qa-stage-${stage.key}`}>
          <QaToneIcon tone={stage.tone} />
          <View style={styles.grow}>
            <Text style={styles.body}>{stage.text}</Text>
            {stage.detail ? (
              <Text style={styles.muted} selectable>
                {stage.detail}
              </Text>
            ) : null}
            {stage.key === 'app' && logEnvironmentId && evidence ? (
              <>
                <LinkButton
                  icon="document-text-outline"
                  label={logOpen ? 'Hide start log' : FINALIZE_QA_TEXT.openLog}
                  color={view.appDidNotStart ? QA_TONE_COLOR.bad : undefined}
                  expanded={logOpen}
                  onPress={() => setLogOpen((o) => !o)}
                  testID="finalize-qa-open-log"
                />
                {logOpen ? (
                  <StartLog
                    key={logEnvironmentId}
                    evidence={evidence}
                    environmentId={logEnvironmentId}
                  />
                ) : null}
              </>
            ) : null}
          </View>
        </View>
      ))}

      {watching && canWatch ? <FinalizeQaBrowserView sessionId={sessionId} /> : null}

      {view.cases.length > 0 ? (
        <View style={styles.cases} testID="finalize-qa-cases">
          {view.cases.map((c, i) => (
            <CaseRow
              key={c.caseId}
              qaCase={c}
              evidence={evidence}
              first={i === 0}
              videos={videos}
            />
          ))}
        </View>
      ) : null}

      {view.consequence ? (
        <Text style={[styles.body, styles.spaced]} selectable testID="finalize-qa-consequence">
          {view.consequence}
        </Text>
      ) : null}
      {videos.dialog}
    </View>
  );
}

function LinkButton({
  icon,
  label,
  color = colors.gray400,
  expanded,
  onPress,
  testID,
}: {
  icon: string;
  label: string;
  color?: string;
  expanded: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <TouchableOpacity
      style={styles.link}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      hitSlop={8}
      testID={testID}
    >
      <AppIcon name={icon} size={12} color={color} />
      <Text style={[styles.linkText, { color }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function StartLog({
  evidence,
  environmentId,
}: {
  evidence: FinalizeQaEvidence;
  environmentId: string;
}) {
  const [log, setLog] = useState<string[] | { error: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    evidence
      .readLog(environmentId)
      .then((res) => {
        if (!cancelled) setLog(res.lines);
      })
      .catch((err: any) => {
        if (!cancelled) setLog({ error: err?.message || 'Failed to load the start log' });
      });
    return () => {
      cancelled = true;
    };
  }, [evidence, environmentId]);
  if (!log) return <ActivityIndicator size="small" color={colors.gray400} />;
  if ('error' in log) return <Text style={styles.error}>{log.error}</Text>;
  return <RawLogTail lines={log} empty={FINALIZE_QA_TEXT.emptyLog} />;
}

function CaseRow({
  qaCase,
  evidence,
  first,
  videos,
}: {
  qaCase: FinalizeQaCaseView;
  evidence: FinalizeQaEvidence | null;
  first: boolean;
  videos: QaRunVideos;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View style={first ? null : styles.divider} testID="finalize-qa-case">
      <TouchableOpacity
        style={styles.caseHeader}
        onPress={() => setOpen((o) => !o)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID="finalize-qa-case-toggle"
      >
        <QaToneIcon tone={qaCase.tone} />
        <View style={styles.grow}>
          <Text style={styles.caseTitle}>{`${qaCase.number}. ${qaCase.title}`}</Text>
          {qaCase.origin ? (
            <Text
              style={[styles.origin, qaCase.origin.kind === 'approved' && styles.originApproved]}
              testID="finalize-qa-case-origin"
            >
              {qaCase.origin.label}
            </Text>
          ) : null}
          <Text style={[styles.label, { color: QA_TONE_COLOR[qaCase.tone] }]}>{qaCase.label}</Text>
        </View>
        <AppIcon
          name={open ? 'chevron-down' : 'chevron-forward'}
          size={14}
          color={colors.gray500}
        />
      </TouchableOpacity>
      {videos.caseLinks(qaCase.caseId, qaCase.title)}
      {open ? (
        <View style={styles.caseBody} testID="finalize-qa-case-body">
          {qaCase.screen ? <Field label={FINALIZE_QA_TEXT.screen} text={qaCase.screen} /> : null}
          <Field label={FINALIZE_QA_TEXT.steps} text={qaCase.steps} />
          <Field label={FINALIZE_QA_TEXT.expected} text={qaCase.expected} />
          {qaCase.dispute ? (
            <View style={styles.dispute} testID="finalize-qa-dispute">
              <Field label={FINALIZE_QA_TEXT.disputeFinding} text={qaCase.dispute.finding} />
              <Field label={FINALIZE_QA_TEXT.disputeReason} text={qaCase.dispute.reason} />
              <Field label={FINALIZE_QA_TEXT.disputeAnswer} text={qaCase.dispute.answer} />
            </View>
          ) : null}
          {evidence ? <Attempts qaCase={qaCase} evidence={evidence} /> : null}
        </View>
      ) : null}
    </View>
  );
}

/** What QA saw, read when the case is opened and again when a verdict arrives. */
function Attempts({
  qaCase,
  evidence,
}: {
  qaCase: FinalizeQaCaseView;
  evidence: FinalizeQaEvidence;
}) {
  const judged = qaCase.attempts.filter((a) => a.verdict !== null);
  const qaRunId = judged[0]?.qaRunId ?? null;
  const [attempts, setAttempts] = useState<FinalizeQaAttemptWire[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!qaRunId) return undefined;
    let cancelled = false;
    setFailed(false);
    evidence
      .readRound(qaRunId)
      .then((res) => {
        if (!cancelled) setAttempts(finalizeQaAttemptsOf(res, qaCase.number));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [evidence, qaRunId, qaCase.number, judged.length]);

  if (!qaRunId) return null;
  if (failed) return <Text style={styles.error}>{FINALIZE_QA_TEXT.evidenceFailed}</Text>;
  if (!attempts) {
    return (
      <View style={styles.row}>
        <QaToneIcon tone="active" />
        <Text style={[styles.muted, styles.grow]}>{FINALIZE_QA_TEXT.evidenceLoading}</Text>
      </View>
    );
  }
  return attempts.map((attempt, i) => (
    <AttemptDetail
      key={attempt.qaRunId}
      attempt={attempt}
      heading={finalizeQaAttemptHeading(attempts, i)}
      source={evidence}
    />
  ));
}

function AttemptDetail({
  attempt,
  heading,
  source,
}: {
  attempt: FinalizeQaAttemptWire;
  heading: string | null;
  source: FinalizeQaEvidence;
}) {
  const { qaRunId, evidence } = attempt;
  const screenshots = useMemo(
    () =>
      attempt.screenshots.map((shot) => ({
        ...shot,
        contentPath: source.screenshotPath(qaRunId, shot.id),
      })),
    [attempt.screenshots, source, qaRunId],
  );
  return (
    <View style={styles.attempt} testID="finalize-qa-attempt">
      {heading ? <Text style={styles.attemptHeading}>{heading}</Text> : null}
      <Field label={FINALIZE_QA_TEXT.missingData} text={attempt.missingData ?? ''} />
      <Field label={FINALIZE_QA_TEXT.actual} text={attempt.actual} />
      <Field label={FINALIZE_QA_TEXT.notes} text={attempt.notes} />
      <Field
        label={FINALIZE_QA_TEXT.consoleErrors}
        text={evidence?.consoleErrors.join('\n') ?? ''}
        mono
      />
      <Field
        label={FINALIZE_QA_TEXT.failedRequests}
        text={evidence?.failedRequests.join('\n') ?? ''}
        mono
      />
      <QaScreenshotGallery sessionId={source.key} screenshots={screenshots} />
    </View>
  );
}

function Field({ label, text, mono = false }: { label: string; text: string; mono?: boolean }) {
  if (!text.trim()) return null;
  return (
    <View>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={[styles.body, mono && styles.mono]} selectable>
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  liveFrame: {
    alignSelf: 'center',
    width: '95%',
    marginBottom: 12,
    borderWidth: 1,
    borderColor: 'rgba(67, 56, 202, 0.4)',
    borderRadius: 12,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  quiet: { fontSize: 12, color: colors.gray500, textAlign: 'center' },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6 },
  title: { fontSize: 13, fontWeight: '600', color: colors.gray200, flexShrink: 1 },
  headline: { fontSize: 12, flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: 6 },
  grow: { flex: 1, minWidth: 0 },
  body: { fontSize: 12, lineHeight: 17, color: colors.gray300 },
  muted: { fontSize: 12, lineHeight: 17, color: colors.gray400 },
  spaced: { marginTop: 8 },
  mono: { fontFamily: MONO, fontSize: 11 },
  error: { fontSize: 12, color: QA_TONE_COLOR.warn },
  link: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    paddingVertical: 6,
  },
  linkText: { fontSize: 12, textDecorationLine: 'underline', flexShrink: 1 },
  cases: {
    marginTop: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
  },
  divider: { borderTopWidth: 1, borderTopColor: colors.gray700 },
  caseHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  caseTitle: { fontSize: 12, lineHeight: 17, color: colors.gray200 },
  label: { fontSize: 12, lineHeight: 17 },
  origin: { fontSize: 11, lineHeight: 16, color: colors.gray400 },
  originApproved: { color: colors.indigo300 },
  caseBody: { gap: 10, paddingHorizontal: 10, paddingBottom: 12 },
  dispute: {
    gap: 8,
    padding: 8,
    borderWidth: 1,
    borderRadius: 6,
    borderColor: 'rgba(180, 83, 9, 0.4)',
    backgroundColor: 'rgba(69, 26, 3, 0.2)',
  },
  attempt: { gap: 8 },
  attemptHeading: { fontSize: 12, fontWeight: '600', color: colors.gray300 },
  fieldLabel: { fontSize: 11, color: colors.gray500 },
});
