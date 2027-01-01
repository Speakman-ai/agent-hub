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
  SOURCES_COPY,
  SOURCE_PERIODS,
  conversionText,
  countedUntilText,
  landingPageName,
  signUpPageText,
  signUpsText,
  sourceHint,
  sourceName,
  type SourceFigures,
  type SourceTotals,
} from '@shared/utils/projectAcquisition';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useProjectAcquisition } from '@shared/hooks/useProjectAcquisition';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

function Section({
  title,
  testID,
  children,
}: {
  title: string;
  testID: string;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.section} testID={testID}>
      <Text style={styles.heading}>{title}</Text>
      {children}
    </View>
  );
}

function Figures({ of, total }: { of: SourceTotals; total?: boolean }) {
  return (
    <>
      {[String(of.visits), signUpsText(of.signUps), conversionText(of)].map((text, i) => (
        <Text key={i} style={[styles.text, styles.amount, total && styles.total]}>
          {text}
        </Text>
      ))}
    </>
  );
}

function SourceTable({ sources, totals }: { sources: SourceFigures[]; totals: SourceTotals }) {
  return (
    <View>
      <View style={styles.row}>
        <Text style={[styles.hint, styles.name]}>{SOURCES_COPY.source}</Text>
        {[SOURCES_COPY.visits, SOURCES_COPY.signUps, SOURCES_COPY.conversion].map((label) => (
          <Text key={label} style={[styles.hint, styles.amount]}>
            {label}
          </Text>
        ))}
      </View>
      {sources.map((source) => (
        <View key={source.key} style={styles.row} testID="sources-row">
          <View style={styles.name}>
            <Text style={styles.text}>{sourceName(source)}</Text>
            <Text style={styles.hint}>{sourceHint(source)}</Text>
          </View>
          <Figures of={source} />
        </View>
      ))}
      <View style={[styles.row, styles.totalRow]} testID="sources-total">
        <Text style={[styles.text, styles.name, styles.total]}>{SOURCES_COPY.total}</Text>
        <Figures of={totals} total />
      </View>
    </View>
  );
}

/**
 * Where visitors of the app of a project created with the self-running option come from,
 * with the same figures as the web page. Shows nothing for any other project.
 */
export default function ProjectSourcesScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  const { period, setPeriod, sources, failed, reload } = useProjectAcquisition(
    api.getProjectAcquisition,
    project,
    projects,
  );
  useVisibleIntervalRefresh(reload, AUTONOMY_REFRESH_MS, { enabled: !!project?.autonomy });
  if (!project?.autonomy) return null;

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <ProjectScreenHeader
        title={SOURCES_COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.content} testID="project-sources-page">
        <View style={styles.periods}>
          {SOURCE_PERIODS.map((days) => (
            <TouchableOpacity
              key={days}
              accessibilityRole="button"
              accessibilityState={{ selected: days === period }}
              onPress={() => setPeriod(days)}
              style={[styles.button, days === period && styles.chosen]}
            >
              <Text style={styles.text}>{`${days} days`}</Text>
            </TouchableOpacity>
          ))}
        </View>
        {failed ? (
          <View testID="sources-failed">
            <Text style={styles.problem}>{SOURCES_COPY.failed}</Text>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => void reload()}
              style={styles.button}
            >
              <Text style={styles.text}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : !sources ? (
          <ActivityIndicator color={colors.gray400} />
        ) : null}

        {sources ? (
          <>
            <Section
              title={`${SOURCES_COPY.period}, ${sources.from} to ${sources.to}`}
              testID="sources-period"
            >
              {sources.sources.length === 0 ? (
                <Text style={styles.text}>{SOURCES_COPY.none}</Text>
              ) : (
                <SourceTable sources={sources.sources} totals={sources.totals} />
              )}
              <Text style={styles.hint} testID="sources-status">
                {`${countedUntilText(sources)} ${signUpPageText(sources)}`}
              </Text>
            </Section>

            {sources.days.length > 0 ? (
              <Section title={SOURCES_COPY.perDay} testID="sources-days">
                <Text style={styles.hint}>{SOURCES_COPY.daysHint}</Text>
                {sources.days.map((day) => (
                  <View key={day.day} testID={`sources-day-${day.day}`}>
                    <Text style={styles.heading}>{day.day}</Text>
                    <SourceTable sources={day.sources} totals={day} />
                  </View>
                ))}
              </Section>
            ) : null}

            {sources.landingPages.length > 0 ? (
              <Section title={SOURCES_COPY.landingPages} testID="sources-landing">
                <Text style={styles.hint}>{SOURCES_COPY.landingHint}</Text>
                {sources.landingPages.map(({ page, visits }) => (
                  <View key={page} style={styles.row}>
                    <Text style={[styles.text, styles.name]}>{landingPageName(page)}</Text>
                    <Text style={styles.text}>{String(visits)}</Text>
                  </View>
                ))}
              </Section>
            ) : null}

            <Section title={SOURCES_COPY.aboutTitle} testID="sources-about">
              {SOURCES_COPY.about.map((text) => (
                <Text key={text} style={styles.hint}>
                  {text}
                </Text>
              ))}
            </Section>
          </>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray900 },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  section: {
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  heading: { fontSize: 15, fontWeight: '600', color: colors.white },
  periods: { flexDirection: 'row', gap: 8 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingVertical: 4 },
  totalRow: { borderTopWidth: 1, borderTopColor: colors.gray800 },
  name: { flex: 1 },
  text: { fontSize: 14, color: colors.gray200 },
  total: { fontWeight: '700' },
  amount: { width: 68, textAlign: 'right' },
  hint: { fontSize: 12, color: colors.gray400 },
  problem: { fontSize: 13, color: colors.red400, marginBottom: 8 },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
  chosen: { backgroundColor: colors.sky400 },
});
