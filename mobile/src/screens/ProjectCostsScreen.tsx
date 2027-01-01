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
import { formatUsd } from '@shared/utils/infraSpend';
import {
  COSTS_COPY,
  COST_PARTS,
  costBars,
  costCapPercent,
  costCapText,
  costDayText,
  costDeployName,
  costDeployText,
  costDeployTime,
  costEpicName,
  costEpicStarter,
  costModelEstimateText,
  costMonthName,
  databaseEstimateText,
  hostingEstimateText,
  type CostPartKey,
} from '@shared/utils/projectCosts';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useProjectCosts } from '@shared/hooks/useProjectCosts';
import { useBillingEvents } from '@shared/hooks/useBillingEvents';
import { useProjectRevenue } from '@shared/hooks/useProjectRevenue';
import { REVENUE_COPY } from '@shared/utils/projectRevenue';
import ProjectBillingEvents from '../components/ProjectBillingEvents';
import ProjectRevenueSections from '../components/ProjectRevenueSections';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const PART_COLOR: Record<CostPartKey, string> = {
  modelUsd: colors.sky400,
  hostingUsd: colors.amber400,
  databaseUsd: colors.emerald600,
};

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

function Row({ title, hint, value }: { title: string; hint?: string; value: string }) {
  return (
    <View style={styles.row}>
      <View style={styles.textCol}>
        <Text style={styles.text}>{title}</Text>
        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      </View>
      <Text style={styles.text}>{value}</Text>
    </View>
  );
}

/**
 * What a project created with the self-running option costs, and what its app earns once a
 * Stripe account is connected, with the same figures as the web page. Shows nothing for
 * any other project.
 */
export default function ProjectCostsScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  const { costs, failed, reload } = useProjectCosts(api.getProjectCosts, project, projects);
  const income = useProjectRevenue(api.getProjectRevenue, project, projects);
  const billing = useBillingEvents(api, project, projects);
  const reloadAll = async () => {
    await Promise.all([reload(), income.reload(), billing.reload()]);
  };
  useVisibleIntervalRefresh(reloadAll, AUTONOMY_REFRESH_MS, { enabled: !!project?.autonomy });
  if (!project?.autonomy) return null;

  const { bars, maxUsd, belowZero } = costBars(costs?.days ?? []);
  const percent = costs && costCapPercent(costs);
  const modelEstimate = costs && costModelEstimateText(costs);
  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <ProjectScreenHeader
        title={income.revenue?.connected ? REVENUE_COPY.title : COSTS_COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.content} testID="project-costs-page">
        {failed ? (
          <View testID="costs-failed">
            <Text style={styles.problem}>{COSTS_COPY.failed}</Text>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => void reload()}
              style={styles.button}
            >
              <Text style={styles.text}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : !costs ? (
          <ActivityIndicator color={colors.gray400} />
        ) : null}

        {costs && income.failed ? (
          <View testID="revenue-failed">
            <Text style={styles.problem}>{REVENUE_COPY.failed}</Text>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => void income.reload()}
              style={styles.button}
            >
              <Text style={styles.text}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : null}
        {costs && income.revenue ? <ProjectRevenueSections read={income.revenue} /> : null}
        {costs ? <ProjectBillingEvents billing={billing} /> : null}

        {costs ? (
          <>
            <Section
              title={`${COSTS_COPY.thisMonth}, ${costMonthName(costs.month)}`}
              testID="costs-month"
            >
              <View style={styles.row}>
                <Text style={[styles.hint, styles.textCol]} />
                <Text style={[styles.hint, styles.amount]}>So far</Text>
                <Text style={[styles.hint, styles.amount]}>Forecast</Text>
              </View>
              {[...COST_PARTS, { key: 'totalUsd' as const, label: COSTS_COPY.total }].map(
                ({ key, label }) => (
                  <View key={key} style={styles.row}>
                    {key === 'totalUsd' ? null : (
                      <View style={[styles.dot, { backgroundColor: PART_COLOR[key] }]} />
                    )}
                    <Text style={[styles.text, styles.textCol, key === 'totalUsd' && styles.total]}>
                      {label}
                    </Text>
                    <Text
                      style={[styles.text, styles.amount, key === 'totalUsd' && styles.total]}
                      testID={`costs-month-${key}`}
                    >
                      {formatUsd(costs.monthToDate[key])}
                    </Text>
                    <Text
                      style={[styles.text, styles.amount, key === 'totalUsd' && styles.total]}
                      testID={`costs-forecast-${key}`}
                    >
                      {formatUsd(costs.forecast[key])}
                    </Text>
                  </View>
                ),
              )}
              <Text style={styles.hint}>
                {COSTS_COPY.forecast}: {COSTS_COPY.forecastHint}
              </Text>
              {percent !== null ? (
                <View style={styles.capTrack}>
                  <View
                    testID="costs-cap-bar"
                    style={{
                      height: '100%',
                      width: `${percent}%`,
                      backgroundColor: percent >= 80 ? colors.amber400 : colors.sky400,
                    }}
                  />
                </View>
              ) : null}
              <Text style={costs.capReached ? styles.warn : styles.hint} testID="costs-cap">
                {costCapText(costs)}
              </Text>
              <TouchableOpacity
                testID="costs-cap-settings"
                accessibilityRole="button"
                onPress={() => navigation.navigate('ProjectSettings', { projectId, project })}
                style={styles.button}
              >
                <Text style={styles.text}>{COSTS_COPY.capSettings}</Text>
              </TouchableOpacity>
            </Section>

            <Section title={COSTS_COPY.perDay} testID="costs-days">
              <View style={styles.chart}>
                {bars.map(({ day, parts, credits }) => (
                  <View
                    key={day.day}
                    style={styles.bar}
                    testID="costs-day"
                    accessible
                    accessibilityLabel={costDayText(day)}
                  >
                    <View style={[styles.costs, { height: `${(1 - belowZero) * 100}%` }]}>
                      {COST_PARTS.map(({ key }) => (
                        <View
                          key={key}
                          style={{
                            height: `${parts[key] * 100}%`,
                            backgroundColor: PART_COLOR[key],
                          }}
                        />
                      ))}
                    </View>
                    {belowZero > 0 ? (
                      <View
                        style={[styles.credits, { height: `${belowZero * 100}%` }]}
                        testID="costs-day-credits"
                      >
                        {COST_PARTS.map(({ key }) => (
                          <View
                            key={key}
                            style={{
                              height: `${credits[key] * 100}%`,
                              backgroundColor: PART_COLOR[key],
                            }}
                          />
                        ))}
                      </View>
                    ) : null}
                  </View>
                ))}
              </View>
              {belowZero > 0 ? <Text style={styles.hint}>{COSTS_COPY.credits}</Text> : null}
              <View style={styles.row}>
                <Text style={styles.hint}>{costs.days[0]?.day}</Text>
                <Text style={[styles.hint, styles.textCol, styles.center]}>
                  Highest day {formatUsd(maxUsd)}
                </Text>
                <Text style={styles.hint}>{costs.days[costs.days.length - 1]?.day}</Text>
              </View>
            </Section>

            <Section title={COSTS_COPY.estimatesTitle} testID="costs-estimates">
              <Text style={styles.hint} testID="costs-hosting-estimate">
                {hostingEstimateText(costs)}
              </Text>
              <Text style={styles.hint} testID="costs-database-estimate">
                {databaseEstimateText(costs)}
              </Text>
              {modelEstimate ? (
                <Text style={styles.hint} testID="costs-model-estimate">
                  {modelEstimate}
                </Text>
              ) : null}
              <Text style={styles.hint}>{COSTS_COPY.split}</Text>
            </Section>

            <Section title={COSTS_COPY.epics} testID="costs-epics">
              {costs.monthToDate.modelUsd === 0 ? (
                <Text style={styles.hint}>{COSTS_COPY.noEpics}</Text>
              ) : (
                <>
                  {costs.epics.map((epic) => (
                    <Row
                      key={epic.epicId}
                      title={costEpicName(epic)}
                      hint={costEpicStarter(epic)}
                      value={formatUsd(epic.modelUsd)}
                    />
                  ))}
                  <Row
                    title={COSTS_COPY.outsideEpics}
                    hint={COSTS_COPY.outsideEpicsHint}
                    value={formatUsd(costs.outsideEpicsUsd)}
                  />
                </>
              )}
            </Section>

            <Section title={COSTS_COPY.deploys} testID="costs-deploys">
              {costs.deploys.length === 0 ? (
                <Text style={styles.hint}>{COSTS_COPY.noDeploys}</Text>
              ) : (
                costs.deploys.map((deploy) => (
                  <View key={deploy.id}>
                    <Text style={styles.text}>{costDeployName(deploy)}</Text>
                    <Text style={styles.hint}>{costDeployTime(deploy)}</Text>
                    <Text style={styles.hint}>{costDeployText(deploy)}</Text>
                  </View>
                ))
              )}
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  textCol: { flex: 1 },
  center: { textAlign: 'center' },
  text: { fontSize: 14, color: colors.gray200 },
  total: { fontWeight: '700' },
  amount: { width: 88, textAlign: 'right' },
  hint: { fontSize: 12, color: colors.gray400 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 13, color: colors.red400, marginBottom: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  capTrack: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: colors.gray700_40,
  },
  chart: { flexDirection: 'row', height: 120, gap: 2 },
  bar: { flex: 1, backgroundColor: colors.gray700_40 },
  costs: { flexDirection: 'column-reverse' },
  credits: { borderTopWidth: 1, borderTopColor: colors.gray500 },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
});
