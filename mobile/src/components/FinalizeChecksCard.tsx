/**
 * FinalizeChecksCard — the mobile "CI card".
 *
 * Renders the current finalize run's CI steps (lint / typecheck / tests / …)
 * as a GitHub-Actions-style card. Ports the web `FinalizeChecksRoundBlock` /
 * `ChecksPanel` step list. Step data comes from the screen's
 * `useFinalizeRunPoll` (no separate fetch).
 */
import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ActivityIndicator,
  Platform,
  TouchableOpacity,
} from 'react-native';
import AppIcon from './AppIcon';
import FormalTraceView from './FormalTraceView';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { summarizeChecks } from '../utils/finalizeView';
import { isFormalTraceView, type FormalTraceView as FormalTrace } from '@shared/utils/formalTrace';
import { notSelectedStepReason, type TestSelectionWire } from '@shared/utils/testSelectionDisplay';
import { TestSelectionManifestView } from './TestSelectionViews';
const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });
/** How much of a raw step log the card shows: the end, where failures land. */
const RAW_TAIL_LINES = 80;
const STATE_ICON: Record<string, any> = {
  passed: { name: 'checkmark-circle', color: colors.emerald400 },
  failed: { name: 'close-circle', color: colors.red400 },
  skipped: { name: 'remove-circle-outline', color: colors.gray500 },
  not_selected: { name: 'remove-circle-outline', color: colors.gray600 },
};
function StepIcon({ state }: any) {
  if (state === 'running' || state === 'queued') {
    return <ActivityIndicator size="small" color={colors.amber400} />;
  }
  const meta = STATE_ICON[state] || { name: 'ellipse-outline', color: colors.gray500 };
  return <AppIcon name={meta.name} size={16} color={meta.color} />;
}
type StepOutput = { lines: string[]; trace: FormalTrace | null } | { error: string };

/** The end of a log, with how much of it is left out. */
export function RawLogTail({ lines, empty }: { lines: string[]; empty: string }) {
  return (
    <View testID="finalize-raw-log-tail">
      {lines.length > RAW_TAIL_LINES ? (
        <Text style={styles.stepReason}>
          Last {RAW_TAIL_LINES} of {lines.length} lines
        </Text>
      ) : null}
      <Text style={styles.rawLog} selectable>
        {lines.length === 0 ? empty : lines.slice(-RAW_TAIL_LINES).join('\n')}
      </Text>
    </View>
  );
}

/**
 * A failed step's details: the formal counterexample when the step printed
 * one, otherwise (or on request) the end of the raw log.
 */
export function FailedStepDetails({
  projectId,
  runId,
  stepIndex,
}: {
  projectId: string;
  runId: string;
  stepIndex: number;
}) {
  const [output, setOutput] = useState<StepOutput | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .getFinalizeStepOutput(projectId, runId, stepIndex)
      .then((d: any) => {
        if (cancelled) return;
        const lines = Array.isArray(d?.lines)
          ? d.lines.map((l: any) => (typeof l?.text === 'string' ? l.text : String(l ?? '')))
          : [];
        setOutput({ lines, trace: isFormalTraceView(d?.formal_trace) ? d.formal_trace : null });
      })
      .catch((err: any) => {
        if (!cancelled) setOutput({ error: err?.message || 'Failed to load step output' });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, runId, stepIndex]);
  if (!output) return <ActivityIndicator size="small" color={colors.gray400} />;
  if ('error' in output) return <Text style={styles.detailError}>{output.error}</Text>;
  if (output.trace && !showRaw) {
    return <FormalTraceView trace={output.trace} onShowRawLog={() => setShowRaw(true)} />;
  }
  return (
    <View testID="finalize-step-raw-log">
      {output.trace ? (
        <TouchableOpacity onPress={() => setShowRaw(false)} accessibilityRole="button">
          <Text style={styles.detailLink}>View trace</Text>
        </TouchableOpacity>
      ) : null}
      <RawLogTail lines={output.lines} empty="No output captured for this step." />
    </View>
  );
}

export default function FinalizeChecksCard({
  steps,
  round,
  selection = null,
  projectId = null,
  runId = null,
}: {
  steps: any;
  round?: number;
  selection?: TestSelectionWire | null;
  /** With `runId`, a failed step can be opened to show its trace or log. */
  projectId?: string | null;
  runId?: string | null;
}) {
  const [openStep, setOpenStep] = useState<number | null>(null);
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) return null;
  const sum = summarizeChecks(list);
  const tone = sum.failed > 0 ? colors.red400 : sum.allPassed ? colors.emerald400 : colors.amber400;
  return (
    <View style={styles.card} testID="finalize-checks-card">
      <View style={styles.header}>
        <AppIcon name="construct-outline" size={14} color={colors.gray300} />
        <Text style={styles.title}>
          Checks{typeof round === 'number' && round > 0 ? ` · round ${round}` : ''}
        </Text>
        <Text style={[styles.headline, { color: tone }]}>{sum.headline}</Text>
      </View>
      <View style={styles.steps}>
        {list.map((s: any, i: any) => {
          const reason = notSelectedStepReason(s, selection);
          const stepIndex = typeof s.step_index === 'number' ? s.step_index : s.index;
          const openable =
            s.state === 'failed' && !!projectId && !!runId && typeof stepIndex === 'number';
          const isOpen = openable && openStep === stepIndex;
          return (
            <View key={`${s.name || 'step'}-${i}`}>
              <View style={[styles.stepRow, reason ? styles.stepDim : null]}>
                <StepIcon state={s.state} />
                <View style={styles.stepText}>
                  <Text style={styles.stepName} numberOfLines={1}>
                    {s.name || `Step ${i + 1}`}
                  </Text>
                  {reason ? (
                    <Text style={styles.stepReason} testID="finalize-step-not-selected-reason">
                      not selected · {reason}
                    </Text>
                  ) : null}
                </View>
                {typeof s.exitCode === 'number' && s.state === 'failed' ? (
                  <Text style={styles.exit}>exit {s.exitCode}</Text>
                ) : null}
                {openable ? (
                  <TouchableOpacity
                    onPress={() => setOpenStep(isOpen ? null : stepIndex)}
                    accessibilityRole="button"
                    testID="finalize-step-details-toggle"
                  >
                    <Text style={styles.detailLink}>{isOpen ? 'Hide' : 'Details'}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              {isOpen ? (
                <View style={styles.details}>
                  <FailedStepDetails projectId={projectId!} runId={runId!} stepIndex={stepIndex} />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
      {selection ? (
        <View style={styles.manifestWrap}>
          <TestSelectionManifestView selection={selection} />
        </View>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    marginBottom: 10,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  title: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.gray200,
    flex: 1,
  },
  headline: {
    fontSize: 12,
    fontWeight: '600',
  },
  steps: {
    paddingVertical: 4,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  stepDim: { opacity: 0.6 },
  stepText: { flex: 1 },
  stepReason: { fontSize: 11, color: colors.gray500, marginTop: 2 },
  manifestWrap: {
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
  },
  stepName: {
    fontSize: 13,
    color: colors.gray300,
    fontFamily: MONO,
  },
  details: { paddingHorizontal: 12, paddingBottom: 10 },
  detailLink: { fontSize: 11, color: colors.sky400 },
  detailError: { fontSize: 11, color: colors.amber400 },
  rawLog: { fontSize: 10, color: colors.gray400, fontFamily: MONO, marginTop: 4 },
  exit: {
    fontSize: 11,
    color: colors.red400,
    fontFamily: MONO,
  },
});
