import React from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  REPORTS_COPY,
  REPORT_FREQUENCIES,
  REPORT_FREQUENCY_LABELS,
  WEEKDAYS,
  countText,
  hasReports,
  reportFigureText,
  reportHourLabel,
  reportMoreText,
  reportPeriod,
  reportScheduleText,
  reportTime,
  reportWaitingNote,
  type ReportFrequency,
  type ReportItem,
} from '@shared/utils/operationsReport';
import {
  REPORT_SETTLING_REFRESH_MS,
  reportsSourceFrom,
  useOperationsReport,
  useOperationsReports,
} from '@shared/hooks/useOperationsReports';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import OptionPicker from '../components/OptionPicker';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { projectLinkToNavigation, sessionOfLink } from '../utils/notificationRouting';
import { colors } from '../theme/colors';

const source = reportsSourceFrom(api);

function Card({
  title,
  testID,
  children,
}: {
  title: string;
  testID: string;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.card} testID={testID}>
      <Text style={styles.heading}>{title}</Text>
      {children}
    </View>
  );
}

function Failed({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <View testID="reports-failed">
      <Text style={styles.problem}>{text}</Text>
      <TouchableOpacity accessibilityRole="button" onPress={onRetry} style={styles.button}>
        <Text style={styles.text}>Try again</Text>
      </TouchableOpacity>
    </View>
  );
}

function Items({
  items,
  project,
  navigation,
}: {
  items: ReportItem[];
  project: any;
  navigation: any;
}) {
  const { setActiveAgentId, setActiveSessionId } = useApp();
  /** What opens the item's page, or null when this app has no screen for it. */
  const opener = (route: string | undefined): (() => void) | null => {
    const session = sessionOfLink(route);
    if (session) {
      return () => {
        setActiveAgentId(session.agentId);
        setActiveSessionId(session.sessionId);
        navigation.navigate('Chat');
      };
    }
    const target = projectLinkToNavigation(route, project);
    return target && (() => navigation.navigate(target.screen, target.params));
  };
  return (
    <>
      {items.map((item, i) => {
        const open = opener(item.route);
        return (
          <View key={i}>
            {open ? (
              <TouchableOpacity accessibilityRole="link" onPress={open} testID="report-link">
                <Text style={styles.link}>{item.title}</Text>
              </TouchableOpacity>
            ) : (
              <Text style={styles.text}>{item.title}</Text>
            )}
            {item.at ? <Text style={styles.hint}>{reportTime(item.at)}</Text> : null}
            {item.detail ? <Text style={styles.hint}>{item.detail}</Text> : null}
          </View>
        );
      })}
    </>
  );
}

function Report({
  project,
  reportId,
  revision,
  navigation,
}: {
  project: any;
  reportId: string;
  revision: unknown;
  navigation: any;
}) {
  const { report, settling, failed, reload } = useOperationsReport(
    source,
    project,
    reportId,
    revision,
  );
  useVisibleIntervalRefresh(reload, REPORT_SETTLING_REFRESH_MS, { enabled: settling });
  const back = (
    <TouchableOpacity
      accessibilityRole="link"
      onPress={() => navigation.setParams({ reportId: undefined })}
      testID="reports-back"
    >
      <Text style={styles.link}>{REPORTS_COPY.back}</Text>
    </TouchableOpacity>
  );
  if (!report) {
    return (
      <>
        {back}
        {failed ? (
          <Failed text={REPORTS_COPY.reportFailed} onRetry={() => void reload()} />
        ) : (
          <ActivityIndicator color={colors.gray400} />
        )}
      </>
    );
  }
  const { content } = report;
  const waitingNote = reportWaitingNote(content);
  const items = (list: ReportItem[]) => (
    <Items items={list} project={project} navigation={navigation} />
  );
  return (
    <>
      {back}
      <View>
        <Text style={styles.heading} testID="report-period">
          {reportPeriod(report)}
        </Text>
        <Text style={styles.hint}>{`${reportTime(report.createdAt)}. ${REPORTS_COPY.asSent}`}</Text>
        {report.emailNote ? (
          <Text style={styles.warn} testID="report-email-note">
            {report.emailNote}
          </Text>
        ) : null}
      </View>
      {report.summary ? (
        <Text style={styles.text} testID="report-summary">
          {report.summary}
        </Text>
      ) : null}
      {report.summaryNote ? (
        <Text style={styles.hint} testID="report-summary-note">
          {report.summaryNote}
        </Text>
      ) : null}
      <Card title={REPORTS_COPY.waiting} testID="report-waiting">
        {items(content.waiting)}
        {waitingNote ? <Text style={styles.hint}>{waitingNote}</Text> : null}
      </Card>
      {content.sections.map((section) => (
        <Card key={section.key} title={section.title} testID={`report-section-${section.key}`}>
          {section.unavailable ? <Text style={styles.warn}>{section.unavailable}</Text> : null}
          {section.figures.map((figure) => (
            <View key={figure.key} style={styles.row}>
              <View style={styles.textCol}>
                <Text style={styles.text}>{figure.label}</Text>
                {figure.note ? <Text style={styles.hint}>{figure.note}</Text> : null}
              </View>
              <Text style={styles.text} testID={`report-figure-${section.key}-${figure.key}`}>
                {reportFigureText(figure)}
              </Text>
            </View>
          ))}
          {section.lists.map((list) => (
            <View key={list.title} style={styles.list}>
              <Text style={styles.hint}>{list.title}</Text>
              {items(list.items)}
              {list.more > 0 ? <Text style={styles.hint}>{reportMoreText(list.more)}</Text> : null}
            </View>
          ))}
          {section.notes.map((note) => (
            <Text key={note} style={styles.hint}>
              {note}
            </Text>
          ))}
        </Card>
      ))}
    </>
  );
}

function ReportsList({
  project,
  revision,
  navigation,
}: {
  project: any;
  revision: unknown;
  navigation: any;
}) {
  const s = useOperationsReports(source, project, revision);
  useVisibleIntervalRefresh(s.reload, AUTONOMY_REFRESH_MS);
  const { data, draft } = s;
  const problem = s.failed ? (
    <Failed text={REPORTS_COPY.failed} onRetry={() => void s.reload()} />
  ) : null;
  if (!data || !draft) return problem ?? <ActivityIndicator color={colors.gray400} />;
  const locked = !data.canChange || s.busy;
  return (
    <>
      {problem}
      <Card title={REPORTS_COPY.schedule} testID="reports-schedule">
        <Text style={styles.hint} testID="reports-schedule-text">
          {`${reportScheduleText(data.schedule)}. Next: ${reportTime(data.nextAt)}.`}
        </Text>
        <Text style={styles.hint}>{REPORTS_COPY.every}</Text>
        <OptionPicker
          label={REPORTS_COPY.every}
          value={draft.every}
          options={REPORT_FREQUENCIES.map((value) => ({
            value,
            label: REPORT_FREQUENCY_LABELS[value],
          }))}
          onChange={(value) => s.change({ every: value as ReportFrequency })}
          disabled={locked}
          testID="reports-every"
        />
        {draft.every === 'week' ? (
          <>
            <Text style={styles.hint}>{REPORTS_COPY.weekday}</Text>
            <OptionPicker
              label={REPORTS_COPY.weekday}
              value={String(draft.weekday)}
              options={WEEKDAYS.map((label, i) => ({ value: String(i), label }))}
              onChange={(value) => s.change({ weekday: Number(value) })}
              disabled={locked}
              testID="reports-weekday"
            />
          </>
        ) : null}
        <Text style={styles.hint}>{REPORTS_COPY.hour}</Text>
        <OptionPicker
          label={REPORTS_COPY.hour}
          value={String(draft.hour)}
          options={Array.from({ length: 24 }, (_, hour) => ({
            value: String(hour),
            label: reportHourLabel(hour),
          }))}
          onChange={(value) => s.change({ hour: Number(value) })}
          disabled={locked}
          testID="reports-hour"
        />
        {data.canChange ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityState={{ disabled: locked || !s.changed }}
            disabled={locked || !s.changed}
            onPress={() => void s.saveSchedule()}
            style={[styles.button, (locked || !s.changed) && styles.off]}
            testID="reports-save"
          >
            <Text style={styles.text}>{REPORTS_COPY.save}</Text>
          </TouchableOpacity>
        ) : (
          <Text style={styles.hint}>{REPORTS_COPY.scheduleAsk}</Text>
        )}
        {s.problem ? <Text style={styles.problem}>{s.problem}</Text> : null}
      </Card>
      {data.reports.length === 0 ? (
        <Text style={styles.hint} testID="reports-none">
          {REPORTS_COPY.none}
        </Text>
      ) : (
        data.reports.map((report) => (
          <TouchableOpacity
            key={report.id}
            accessibilityRole="link"
            onPress={() => navigation.setParams({ reportId: report.id })}
            style={styles.card}
            testID="reports-item"
          >
            <Text style={styles.text}>{reportPeriod(report)}</Text>
            <Text style={styles.hint}>{report.headline}</Text>
            {report.waiting > 0 ? (
              <Text style={styles.warn}>
                {`${countText(report.waiting, 'thing')} waiting for you`}
              </Text>
            ) : null}
          </TouchableOpacity>
        ))
      )}
    </>
  );
}

/**
 * The operations reports of a project with the self-running option on, with the same
 * fields as the web page. Shows nothing for any other project.
 */
export default function OperationsReportsScreen({ route, navigation }: any) {
  const { projectId, project: routeProject, reportId } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  if (!hasReports(project)) return null;
  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <ProjectScreenHeader
        title={REPORTS_COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.content} testID="operations-reports-page">
        {reportId ? (
          <Report
            key={reportId}
            project={project}
            reportId={reportId}
            revision={projects}
            navigation={navigation}
          />
        ) : (
          <>
            <Text style={styles.hint}>{REPORTS_COPY.hint}</Text>
            <ReportsList
              key={project.id}
              project={project}
              revision={projects}
              navigation={navigation}
            />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray900 },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  card: {
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  list: { gap: 4 },
  heading: { fontSize: 15, fontWeight: '600', color: colors.white },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  textCol: { flex: 1 },
  text: { fontSize: 14, color: colors.gray200 },
  link: { fontSize: 14, color: colors.sky400 },
  hint: { fontSize: 12, color: colors.gray400 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 13, color: colors.red400, marginBottom: 8 },
  off: { opacity: 0.5 },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
});
