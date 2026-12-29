import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { QaHistoryMatch, useQaReport } from '@shared/hooks/useQaHistory';
import {
  QA_REPORT_DEFINITIONS,
  QA_REPORT_PERIODS,
  QA_REPORT_REASON_LABELS,
  QA_REPORT_TEXT as TEXT,
  isEmptyQaReport,
  qaReportAdvice,
  qaReportDetails,
  qaReportNumbers,
  qaReportOutageText,
  type QaReport as Report,
  type QaReportCatch,
  type QaReportGroup,
} from '@shared/utils/qaReport';
import { colors } from '../theme/colors';
import { formatDateTime } from '../utils/time';

const time = (at: number) =>
  formatDateTime(at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** How well Finalize QA works, on top of the QA screen. Each number opens its changes in the list. */
export default function QaReport({
  state: { report, failed, refresh },
  days,
  onDays,
  onMatch,
  onOpenCatch,
}: {
  state: ReturnType<typeof useQaReport>;
  days: number;
  onDays: (days: number) => void;
  onMatch: (match: QaHistoryMatch) => void;
  onOpenCatch: (bug: QaReportCatch) => void;
}) {
  if (!report && !failed) return null;
  if (report && report.mode === 'off' && isEmptyQaReport(report)) return null;
  return (
    <View style={styles.box} testID="qa-report">
      <Text style={styles.title} accessibilityRole="header">
        {TEXT.title}
      </Text>
      <View style={styles.periods} accessibilityRole="radiogroup" accessibilityLabel={TEXT.period}>
        {QA_REPORT_PERIODS.map((value) => (
          <TouchableOpacity
            key={value}
            onPress={() => onDays(value)}
            accessibilityRole="radio"
            accessibilityState={{ checked: value === days }}
            style={[styles.period, value === days && styles.periodOn]}
            testID={`qa-report-days-${value}`}
          >
            <Text style={[styles.periodText, value === days && styles.periodTextOn]}>
              {TEXT.days(value)}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      {failed ? (
        <View accessibilityRole="alert">
          <Text style={styles.error}>{TEXT.loadFailed}</Text>
          <Link label={TEXT.retry} onPress={() => void refresh()} />
        </View>
      ) : null}
      {report ? (
        <Numbers
          report={report}
          // Those of the report on screen, also while another period loads.
          onGroup={(group) => onMatch({ group, days: report.days })}
          onOpenCatch={onOpenCatch}
        />
      ) : null}
    </View>
  );
}

function Link({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <TouchableOpacity accessibilityRole="button" onPress={onPress} style={styles.link}>
      <Text style={styles.linkText}>{label}</Text>
    </TouchableOpacity>
  );
}

function Numbers({
  report,
  onGroup,
  onOpenCatch,
}: {
  report: Report;
  onGroup: (group: QaReportGroup) => void;
  onOpenCatch: (bug: QaReportCatch) => void;
}) {
  const [details, setDetails] = useState(false);
  if (isEmptyQaReport(report)) return <Text style={styles.muted}>{TEXT.empty}</Text>;
  const advice = qaReportAdvice(report);
  const more = report.caught - report.catches.length;
  return (
    <>
      {advice ? (
        <Text style={styles.advice} testID="qa-report-advice">
          {advice.text}
        </Text>
      ) : null}
      {report.partial ? <Text style={styles.muted}>{TEXT.partial}</Text> : null}
      <View style={styles.numbers}>
        {qaReportNumbers(report).map(({ group, label, value, empty }) => (
          <TouchableOpacity
            key={group}
            accessibilityRole="button"
            accessibilityState={{ disabled: empty }}
            disabled={empty}
            onPress={() => onGroup(group)}
            style={styles.number}
            testID={`qa-report-${group}`}
          >
            <Text style={styles.muted}>{label}</Text>
            <Text style={[styles.value, empty && styles.valueEmpty]}>{value}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {report.reasons.length > 0 ? (
        <View style={styles.line}>
          <Text style={styles.muted}>{TEXT.reasons}</Text>
          {report.reasons.map(({ reason, changes }) => (
            <Link
              key={reason}
              label={`${QA_REPORT_REASON_LABELS[reason]}: ${changes}`}
              onPress={() => onGroup(`could_not_test.${reason}`)}
            />
          ))}
        </View>
      ) : null}
      {report.outages.map((outage) => (
        <Text key={outage.from} style={styles.outage} testID="qa-report-outage">
          {qaReportOutageText(outage, time)}
        </Text>
      ))}
      {report.catches.length > 0 ? (
        <View testID="qa-report-catches">
          <Text style={styles.heading} accessibilityRole="header">
            {TEXT.caught}
          </Text>
          {report.catches.map((bug) => (
            <TouchableOpacity
              key={`${bug.entryId} ${bug.caseId} ${bug.at}`}
              accessibilityRole="button"
              onPress={() => onOpenCatch(bug)}
              style={styles.bug}
              testID="qa-report-catch"
            >
              <Text style={styles.bugTitle}>{bug.title}</Text>
              {bug.saw ? (
                <Text style={styles.saw} numberOfLines={3}>
                  {bug.saw}
                </Text>
              ) : null}
              <Text style={styles.muted}>{bug.change}</Text>
              {bug.videoRunId ? <Text style={styles.linkText}>{TEXT.watch}</Text> : null}
            </TouchableOpacity>
          ))}
          {more > 0 ? (
            <Link label={TEXT.moreCaught(more)} onPress={() => onGroup('caught')} />
          ) : null}
          {report.caughtUnchecked > 0 ? (
            <Text style={styles.muted}>{TEXT.unchecked(report.caughtUnchecked)}</Text>
          ) : null}
        </View>
      ) : null}
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityState={{ expanded: details }}
        onPress={() => setDetails(!details)}
        style={styles.link}
        testID="qa-report-details"
      >
        <Text style={styles.linkText}>{TEXT.details}</Text>
      </TouchableOpacity>
      {details ? (
        <View style={styles.details}>
          {qaReportDetails(report).map(({ group, label, value }) => (
            <View key={label} style={styles.line}>
              <Text style={styles.muted}>{label}</Text>
              <Link label={value} onPress={() => onGroup(group)} />
            </View>
          ))}
          {QA_REPORT_DEFINITIONS.map(({ term, meaning }) => (
            <View key={term}>
              <Text style={styles.term}>{term}</Text>
              <Text style={styles.muted}>{meaning}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  box: { gap: 10, padding: 12, borderWidth: 1, borderColor: colors.gray800, borderRadius: 8 },
  title: { fontSize: 14, fontWeight: '500', color: colors.gray100 },
  periods: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  period: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
  },
  periodOn: { borderColor: colors.blue500, backgroundColor: colors.gray800 },
  periodText: { fontSize: 12, color: colors.gray400 },
  periodTextOn: { color: colors.white },
  error: { fontSize: 13, lineHeight: 19, color: colors.red400 },
  advice: { fontSize: 14, lineHeight: 20, color: colors.gray100 },
  numbers: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  number: {
    flexGrow: 1,
    flexBasis: '45%',
    minHeight: 44,
    padding: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  value: { fontSize: 14, lineHeight: 20, color: colors.gray100 },
  valueEmpty: { color: colors.gray400 },
  line: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 14 },
  outage: { fontSize: 12, lineHeight: 17, color: '#fde68a' },
  heading: { fontSize: 12, fontWeight: '500', color: colors.gray400 },
  bug: { gap: 2, paddingVertical: 8 },
  bugTitle: { fontSize: 14, lineHeight: 20, color: colors.gray100 },
  saw: { fontSize: 12, lineHeight: 17, color: colors.gray400 },
  details: { gap: 8 },
  term: { fontSize: 12, lineHeight: 17, fontWeight: '500', color: colors.gray300 },
  muted: { fontSize: 12, lineHeight: 17, color: colors.gray500 },
  link: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  linkText: { fontSize: 13, color: colors.blue400 },
});
