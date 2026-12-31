import React, { useCallback, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { Chips } from './OutcomesPanel';
import PipelineItemsSheet, { type PipelineLinks } from './PipelineItemsSheet';
import { usePipelineMetrics } from '@shared/hooks/usePipelineMetrics';
import type {
  PipelineFigureKey,
  PipelineMetrics,
  PipelineMetricsGroup,
} from '@shared/utils/pipelineMetrics';
import {
  formatPipelineFigure,
  PIPELINE_BUCKET_OPTIONS,
  PIPELINE_FIGURE_HINTS,
  PIPELINE_FIGURE_LABELS,
  PIPELINE_RANGE_OPTIONS,
  pipelineAgentName,
  pipelineCoverage,
  pipelineTrend,
  shownPipelineFigures,
  type PipelineItemsTarget,
} from '@shared/utils/pipelineFigures';

/** Bars per period. One without enough data is a faint stub, never a zero. */
function Trend({ figure, metrics }: { figure: PipelineFigureKey; metrics: PipelineMetrics }) {
  const { bars, summary } = pipelineTrend(figure, metrics);
  return (
    <View
      style={styles.trend}
      accessible
      accessibilityLabel={`Trend. ${summary}`}
      testID={`pipeline-trend-${figure}`}
    >
      <View style={styles.bars}>
        {bars.map((bar) => (
          <View key={bar.start} style={styles.barTrack}>
            <View
              style={
                bar.height === null
                  ? styles.barMissing
                  : [styles.bar, { height: `${bar.height * 100}%` }]
              }
            />
          </View>
        ))}
      </View>
      <View style={styles.axis}>
        <Text style={styles.axisText}>{bars[0]?.label}</Text>
        {bars.length > 1 ? <Text style={styles.axisText}>{bars.at(-1)?.label}</Text> : null}
      </View>
      <Text style={styles.meta}>{summary}</Text>
    </View>
  );
}

/** First-pass rates, human touches, escaped defects and cost, in total and per agent. */
export default function PipelinePanel({
  projectId,
  agents,
  ...links
}: PipelineLinks & {
  projectId: string;
  agents?: ReadonlyArray<{ id: string; name?: string }>;
}) {
  const { data, error, loading, range, setRange, bucket, setBucket } = usePipelineMetrics(
    projectId,
    api,
  );
  const [target, setTarget] = useState<PipelineItemsTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const metrics = data?.pipeline;
  const figures = metrics ? shownPipelineFigures(metrics.overall) : [];

  const countsLink = (name: string, group: PipelineMetricsGroup, next: PipelineItemsTarget) => {
    const { counts } = formatPipelineFigure(next.figure, group);
    return (
      <TouchableOpacity
        onPress={() => setTarget(next)}
        accessibilityRole="button"
        accessibilityLabel={`${name}: ${counts}. Show what is behind it`}
        hitSlop={6}
      >
        <Text style={styles.link}>{counts}</Text>
      </TouchableOpacity>
    );
  };

  return (
    <View style={styles.card} testID="pipeline-panel">
      <Text style={styles.title}>Pipeline</Text>
      <Chips options={PIPELINE_RANGE_OPTIONS} value={range} onChange={setRange} />
      <Chips options={PIPELINE_BUCKET_OPTIONS} value={bucket} onChange={setBucket} />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? <ActivityIndicator color={colors.gray400} style={styles.loading} /> : null}
      {metrics ? (
        <View style={loading ? styles.stale : undefined}>
          <Text style={[styles.meta, styles.coverage]}>{pipelineCoverage(metrics.overall)}</Text>
          {figures.map((figure) => {
            const { value, enough, notes } = formatPipelineFigure(figure, metrics.overall);
            return (
              <View key={figure} style={styles.section} testID={`pipeline-figure-${figure}`}>
                <Text style={styles.label}>{PIPELINE_FIGURE_LABELS[figure]}</Text>
                <Text style={enough ? styles.value : styles.noValue}>{value}</Text>
                {countsLink(PIPELINE_FIGURE_LABELS[figure], metrics.overall, { figure })}
                <Text style={styles.hint}>{PIPELINE_FIGURE_HINTS[figure]}</Text>
                {notes.map((note) => (
                  <Text key={note} style={styles.meta}>
                    {note}
                  </Text>
                ))}
                <Trend figure={figure} metrics={metrics} />
              </View>
            );
          })}
          {metrics.by_agent.map((group) => {
            const name = pipelineAgentName(group.agent_id, agents);
            return (
              <View
                key={group.agent_id ?? ''}
                style={styles.section}
                testID={`pipeline-agent-${group.agent_id ?? 'unknown'}`}
              >
                <Text style={styles.label}>{name}</Text>
                <Text style={styles.meta}>{`Merged cards: ${group.merged_cards}`}</Text>
                {figures.map((figure) => {
                  const { value, enough } = formatPipelineFigure(figure, group);
                  return (
                    <View key={figure} style={styles.agentRow}>
                      <Text style={[styles.meta, styles.agentLabel]}>
                        {PIPELINE_FIGURE_LABELS[figure]}
                      </Text>
                      <View style={styles.agentFigure}>
                        <Text style={enough ? styles.agentValue : styles.meta}>{value}</Text>
                        {countsLink(`${name}, ${PIPELINE_FIGURE_LABELS[figure]}`, group, {
                          figure,
                          agentId: group.agent_id,
                        })}
                      </View>
                    </View>
                  );
                })}
              </View>
            );
          })}
        </View>
      ) : null}
      {target && metrics ? (
        <PipelineItemsSheet
          {...links}
          projectId={projectId}
          target={target}
          window={metrics.window}
          agents={agents}
          onClose={close}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.gray800, borderRadius: 12, padding: 12, marginBottom: 12 },
  title: { color: colors.gray300, fontSize: 13 },
  loading: { marginTop: 8 },
  stale: { opacity: 0.5 },
  coverage: { marginTop: 10 },
  section: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.gray700,
  },
  label: { color: colors.gray200, fontSize: 13 },
  value: { color: colors.white, fontSize: 22, fontWeight: '700' },
  noValue: { color: colors.gray400, fontSize: 16, fontWeight: '600' },
  link: { color: colors.blue400, fontSize: 12 },
  hint: { color: colors.gray500, fontSize: 11, marginTop: 2 },
  meta: { color: colors.gray400, fontSize: 11, marginTop: 2 },
  error: { color: colors.red400, marginTop: 8 },
  trend: { marginTop: 8 },
  bars: { flexDirection: 'row', alignItems: 'flex-end', height: 36, gap: 1 },
  barTrack: {
    flex: 1,
    height: '100%',
    justifyContent: 'flex-end',
    backgroundColor: colors.gray700_40,
    borderRadius: 2,
  },
  bar: { minHeight: 3, backgroundColor: colors.indigo500, borderRadius: 2 },
  barMissing: { height: 2, backgroundColor: colors.gray600 },
  axis: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 2 },
  axisText: { color: colors.gray500, fontSize: 10 },
  agentRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 8, marginTop: 6 },
  agentLabel: { flexShrink: 1 },
  agentFigure: { alignItems: 'flex-end' },
  agentValue: { color: colors.gray200, fontSize: 13 },
});
