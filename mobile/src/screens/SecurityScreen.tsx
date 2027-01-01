import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  autofixControl,
  autofixStartedMessage,
  filterFindingsByTab,
  findingCategory,
  fixAllMessage,
  fixCategoriesForTab,
  hasAutofixSettings,
  openCountsByTab,
  readSecurityAiTriage,
  buildSecurityAiTriagePatch,
  buildSecurityCategoryPatch,
  scanInProgress,
  scanNowControl,
  SECURITY_EMPTY_HINT,
  SELF_RUNNING_SCAN_NOTE,
  tabLabel,
  tabShowsAiTriage,
  tabShowsDependencyRescan,
  tabShowsFixActions,
  withCategoryEnabled,
  type SecurityCategory,
  type SecurityTab,
} from '@shared/utils/securityScanner';
import { readSecretsAllowlist, secretsAllowlistActive } from '@shared/utils/secretsAllowlist';
import {
  buildSecurityAutofixCategoryPatch,
  isSecurityAutofixCategory,
  readSecurityAutofixCategory,
  type SecurityAutofixCategory,
} from '@shared/utils/securityAutofix';
import { useApp } from '../context/AppContext';
import { SidebarContext } from '../context/SidebarContext';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { countBySeverity, openCriticalHigh, sortFindings } from '../utils/securityFindings';
import { openFixSession } from '../utils/securityScannerUi';
import DependencyFindingCard from '../components/security/DependencyFindingCard';
import ScanFindingRow from '../components/security/ScanFindingRow';
import ScanFindingDetailSheet from '../components/security/ScanFindingDetailSheet';
import SecurityCategoryChips from '../components/security/SecurityCategoryChips';
import SecurityAutomationControls from '../components/security/SecurityAutomationControls';
import {
  AllCategoriesRunSummary,
  CategoryRunHeader,
} from '../components/security/SecurityRunPanel';
import {
  AiTriageToggle,
  AutofixTabToggle,
  ConnectAwsEmptyState,
  SecretsAllowlistNote,
} from '../components/security/SecurityExtras';

// Server lifecycle statuses, mapped to the single-value `status` query the
// findings endpoint accepts (omit for "All").
const STATUS_FILTERS = [
  { key: 'open', label: 'Open', status: 'open' },
  { key: 'fixed', label: 'Fixed', status: 'fixed' },
  { key: 'dismissed', label: 'Dismissed', status: 'dismissed' },
  { key: 'all', label: 'All', status: undefined },
];
const SEVERITY_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'critical', label: 'Critical' },
  { key: 'high', label: 'High' },
  { key: 'medium', label: 'Medium' },
  { key: 'low', label: 'Low' },
];
// "Fix all" options. `minSeverity` is a threshold the server applies to the
// batch fix (null = every fixable finding). High includes critical, etc.
const FIX_ALL_OPTIONS: { key: string; label: string; minSeverity: string | null }[] = [
  { key: 'critical', label: 'Critical', minSeverity: 'critical' },
  { key: 'high', label: 'Crit & High', minSeverity: 'high' },
  { key: 'medium', label: 'Med & up', minSeverity: 'medium' },
  { key: 'all', label: 'All', minSeverity: null },
];

// One screen instance per project, so a pending request or save for the
// previous project can never write into the one now shown.
export default function SecurityScreen(props: any) {
  const { projects } = useApp();
  const projectId = props?.route?.params?.projectId || projects?.[0]?.id || '';
  return <SecurityScreenForProject key={projectId} projectId={projectId} {...props} />;
}

function SecurityScreenForProject({ projectId, navigation }: any) {
  const {
    projects,
    kanbanRefreshKey,
    lastSecurityScanEvent,
    refreshSecurityOpenCounts,
    handleOpenHandoffSession,
    setActiveSessionId,
    applyProjectUpdate,
  } = useApp();
  const { openSidebar } = useContext(SidebarContext);
  const project = projects?.find((p: any) => p.id === projectId);

  const [findings, setFindings] = useState<any[]>([]);
  const [findingsResponse, setFindingsResponse] = useState<any>(null);
  const [runs, setRuns] = useState<any>(null);
  const [statusFilter, setStatusFilter] = useState('open');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [tab, setTab] = useState<SecurityTab>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [savingSetting, setSavingSetting] = useState(false);
  const [scanStarting, setScanStarting] = useState(false);
  // Optimistic AI triage value while its save is in flight; null once the
  // project in context holds the saved value.
  const [aiTriageSaved, setAiTriageSaved] = useState<boolean | null>(null);
  const [tabAutofixSaved, setTabAutofixSaved] = useState<{
    tab: SecurityAutofixCategory;
    on: boolean;
  } | null>(null);
  const activeStatus = STATUS_FILTERS.find((f) => f.key === statusFilter) || STATUS_FILTERS[0];

  // Requests resolve out of order (mount, scan events, actions). A generation
  // per loader lets only the newest one write state.
  const findingsGenRef = useRef(0);
  const runsGenRef = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!projectId) return;
    const gen = ++findingsGenRef.current;
    const stale = () => !aliveRef.current || gen !== findingsGenRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api.listSecurityFindings(projectId, activeStatus.status);
      if (stale()) return;
      setFindings(sortFindings(Array.isArray(data?.findings) ? data.findings : []));
      setFindingsResponse(data);
      // Keep the drawer badge in sync with the freshly-fetched counts.
      if (data?.openCounts) refreshSecurityOpenCounts(projectId);
    } catch (err: any) {
      if (!stale()) setError(err?.message || 'Failed to load security findings');
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [projectId, activeStatus.status, refreshSecurityOpenCounts]);

  // Run state loads apart from the findings so a failure here never hides them.
  const loadRuns = useCallback(async () => {
    if (!projectId) return;
    const gen = ++runsGenRef.current;
    const stale = () => !aliveRef.current || gen !== runsGenRef.current;
    try {
      const data = await api.getSecurityScanRuns(projectId);
      if (!stale()) setRuns(data ?? null);
    } catch {
      if (!stale()) setRuns(null);
    }
  }, [projectId]);

  // Actions finish after the filter may have changed; refresh through refs
  // that always hold the loaders for the filter shown now.
  const loadRef = useRef(load);
  loadRef.current = load;
  const loadRunsRef = useRef(loadRuns);
  loadRunsRef.current = loadRuns;
  const refreshFindings = useCallback(
    () => (aliveRef.current ? loadRef.current() : Promise.resolve()),
    [],
  );
  const refreshRuns = useCallback(
    () => (aliveRef.current ? loadRunsRef.current() : Promise.resolve()),
    [],
  );

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    loadRuns();
  }, [loadRuns]);
  // A dependency scan signals through kanban_update; a full scan sends
  // security_scan_update when it starts and finishes.
  useEffect(() => {
    if (!kanbanRefreshKey) return;
    refreshFindings();
  }, [kanbanRefreshKey, refreshFindings]);
  useEffect(() => {
    if (!lastSecurityScanEvent || lastSecurityScanEvent.projectId !== projectId) return;
    refreshRuns();
    refreshFindings();
  }, [lastSecurityScanEvent, projectId, refreshRuns, refreshFindings]);

  const handleDismissed = useCallback(
    (id: any) => {
      if (!aliveRef.current) return;
      setSelectedId(null);
      setFindings((prev) => prev.filter((f: any) => f.id !== id));
      refreshFindings();
    },
    [refreshFindings],
  );

  const openSession = useCallback(
    ({ sessionId, agentId }: { sessionId: string; agentId?: string | null }) => {
      setSelectedId(null);
      openFixSession(
        { sessionId, agentId },
        {
          openSessionForAgent: handleOpenHandoffSession,
          setActiveSessionId,
          navigate: (screen) => navigation?.navigate?.(screen),
        },
      );
    },
    [navigation, handleOpenHandoffSession, setActiveSessionId],
  );

  // Rescan / Autofix / Fix all share one in-flight flag.
  const [scanMode, setScanMode] = useState<null | 'rescan' | 'autofix' | 'fixall'>(null);
  const runScan = async (mode: 'rescan' | 'autofix') => {
    if (scanMode) return;
    setScanMode(mode);
    try {
      const result: any = await api.runSecurityScan(projectId, { autoPr: mode === 'autofix' });
      if (mode === 'autofix') {
        const fs = result?.fixSession;
        const n = fs?.findingCount ?? 0;
        Alert.alert(
          'Autofix',
          result?.fixSessionError
            ? result.fixSessionError
            : !fs
              ? 'No fixable findings to resolve.'
              : fs.reused
                ? 'A fix session is already running. See the sessions list.'
                : `Started a session to resolve ${n} dependenc${n === 1 ? 'y' : 'ies'}. See the sessions list.`,
        );
      }
      await Promise.all([refreshFindings(), refreshRuns()]);
    } catch (err: any) {
      Alert.alert(
        mode === 'autofix' ? 'Autofix failed' : 'Rescan failed',
        err?.message || 'Scan request failed',
      );
    } finally {
      setScanMode(null);
    }
  };

  const [fixMenuOpen, setFixMenuOpen] = useState(false);
  const fixAll = async (minSeverity: string | null) => {
    if (scanMode) return;
    setFixMenuOpen(false);
    setScanMode('fixall');
    try {
      const result: any = await api.fixAllSecurityFindings(projectId, {
        minSeverity,
        categories: fixCategoriesForTab(tab),
      });
      Alert.alert('Fix all', fixAllMessage(result, minSeverity).text);
      await refreshFindings();
    } catch (err: any) {
      Alert.alert('Fix all failed', err?.message || 'Failed to start a fix session');
    } finally {
      setScanMode(null);
    }
  };

  const scanControl = scanNowControl(tab, runs);
  const scanning = scanStarting || scanInProgress(runs);

  // Scan what the open chip shows, then fix it. Dependencies alone use the
  // synchronous scan, which reports the session it started; anything else scans
  // in the background and the sessions appear when it ends.
  const autofix = autofixControl(tab, runs);
  const runAutofix = async () => {
    if (scanning || scanMode || autofix.blocked) return;
    if (tab === 'dependency') return runScan('autofix');
    setScanMode('autofix');
    try {
      await api.startSecurityScan(projectId, autofix.categories, { autoPr: true });
      Alert.alert('Autofix', autofixStartedMessage(autofix.categories));
    } catch (err: any) {
      Alert.alert('Autofix failed', err?.message || 'Scan request failed');
    } finally {
      await refreshRuns();
      if (aliveRef.current) setScanMode(null);
    }
  };

  // Scan the current chip's category, or every enabled one on All. The request
  // returns at once; security_scan_update refreshes the screen when it ends.
  const scanNow = async () => {
    if (scanning || scanMode || scanControl.blocked) return;
    const categories = scanControl.categories;
    setScanStarting(true);
    try {
      await api.startSecurityScan(projectId, categories);
    } catch (err: any) {
      Alert.alert('Scan failed', err?.message || 'Failed to start the scan');
    } finally {
      await refreshRuns();
      if (aliveRef.current) setScanStarting(false);
    }
  };

  const persistSecurityScan = async (
    patch: Record<string, unknown>,
    failure: string,
    key: 'securityScan' | 'securityAutoPr' = 'securityScan',
  ) => {
    setSavingSetting(true);
    try {
      const updated: any = await api.updateProject(projectId, { [key]: patch });
      // The project in context is what every security control reads, here and
      // when it next mounts, so the save goes there, not into local state.
      if (aliveRef.current) applyProjectUpdate(projectId, updated, [key]);
      return updated ?? {};
    } catch (err: any) {
      Alert.alert('Could not save', err?.message || failure);
      return null;
    } finally {
      if (aliveRef.current) setSavingSetting(false);
    }
  };

  const toggleCategory = async (category: SecurityCategory, enabled: boolean) => {
    if (savingSetting) return;
    // Optimistic; older /runs requests in flight must not undo the flip.
    runsGenRef.current += 1;
    setRuns((prev: any) => withCategoryEnabled(prev, category, enabled));
    await persistSecurityScan(
      buildSecurityCategoryPatch(category, enabled),
      'Failed to update scan categories',
    );
    await refreshRuns();
  };

  const aiTriage = aiTriageSaved ?? readSecurityAiTriage(project);
  const toggleAiTriage = async (next: boolean) => {
    if (savingSetting) return;
    const before = aiTriage;
    setAiTriageSaved(next);
    const updated = await persistSecurityScan(
      buildSecurityAiTriagePatch(next),
      'Failed to update AI triage',
    );
    if (!aliveRef.current) return;
    // A rejected save (e.g. 403 for a non-Admin) puts the persisted value back.
    if (!updated) setAiTriageSaved(before);
    else if (updated.securityScan) setAiTriageSaved(null);
  };

  const autofixTab = isSecurityAutofixCategory(tab) ? tab : null;
  const tabAutofix =
    autofixTab && tabAutofixSaved?.tab === autofixTab
      ? tabAutofixSaved.on
      : autofixTab
        ? readSecurityAutofixCategory(project, autofixTab)
        : false;
  const toggleTabAutofix = async (next: boolean) => {
    if (savingSetting || !autofixTab) return;
    setTabAutofixSaved({ tab: autofixTab, on: next });
    await persistSecurityScan(
      buildSecurityAutofixCategoryPatch(autofixTab, next),
      'Failed to update auto-fix for this tab',
      'securityAutoPr',
    );
    if (!aliveRef.current) return;
    // Saved: the project in context has the value. Rejected: it still has the old one.
    setTabAutofixSaved(null);
  };

  const tabCounts = openCountsByTab(findingsResponse);
  const inTab = filterFindingsByTab(findings, tab);
  const visible =
    severityFilter === 'all' ? inTab : inTab.filter((f: any) => f.severity === severityFilter);
  const severityCounts = countBySeverity(inTab);
  const totalCriticalHigh = openCriticalHigh(tabCounts.all);
  const showDependencyRescan = tabShowsDependencyRescan(tab);
  const showFixActions = tabShowsFixActions(tab);
  const showCloudConnect = tab === 'cloud' && scanControl.cloudMissingProfile;
  const selected = selectedId ? (findings.find((f: any) => f.id === selectedId) ?? null) : null;

  const header = (
    <View>
      {runs?.categories?.live_site ? (
        <Text style={styles.selfRunningNote} testID="security-self-running-note">
          {SELF_RUNNING_SCAN_NOTE}
        </Text>
      ) : null}
      <SecurityCategoryChips active={tab} counts={tabCounts} runs={runs} onChange={setTab} />

      <View style={[styles.actionRow, styles.wrap]}>
        <TouchableOpacity
          testID="security-scan-now"
          onPress={scanNow}
          disabled={scanning || !!scanMode || scanControl.blocked}
          accessibilityHint={scanControl.hint}
          style={[
            styles.actionButton,
            styles.scanButton,
            (scanning || !!scanMode || scanControl.blocked) && styles.actionDisabled,
          ]}
        >
          <Text style={styles.actionText}>{scanning ? 'Scanning...' : scanControl.label}</Text>
        </TouchableOpacity>
        {showFixActions ? (
          <>
            <TouchableOpacity
              testID="security-fixall"
              onPress={() => setFixMenuOpen((v) => !v)}
              disabled={!!scanMode || scanning}
              style={[
                styles.actionButton,
                styles.autofixButton,
                (!!scanMode || scanning) && styles.actionDisabled,
              ]}
            >
              <Text style={[styles.actionText, styles.autofixText]}>
                {scanMode === 'fixall' ? 'Fixing...' : 'Fix all ▾'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID="security-autofix"
              onPress={runAutofix}
              disabled={!!scanMode || scanning || autofix.blocked}
              accessibilityHint={autofix.hint}
              style={[
                styles.actionButton,
                styles.autofixButton,
                (!!scanMode || scanning || autofix.blocked) && styles.actionDisabled,
              ]}
            >
              <Text style={[styles.actionText, styles.autofixText]}>
                {scanMode === 'autofix' ? 'Fixing...' : 'Autofix'}
              </Text>
            </TouchableOpacity>
          </>
        ) : null}
        {showDependencyRescan ? (
          <TouchableOpacity
            testID="security-rescan"
            onPress={() => runScan('rescan')}
            disabled={!!scanMode || scanning}
            style={[styles.actionButton, (!!scanMode || scanning) && styles.actionDisabled]}
          >
            <Text style={styles.actionText}>
              {scanMode === 'rescan' ? 'Scanning...' : 'Rescan'}
            </Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {fixMenuOpen && showFixActions ? (
        <View style={styles.fixMenuRow} testID="security-fixall-menu">
          {FIX_ALL_OPTIONS.map((opt) => (
            <TouchableOpacity
              key={opt.key}
              testID={`security-fixall-${opt.key}`}
              onPress={() => fixAll(opt.minSeverity)}
              disabled={!!scanMode}
              style={[styles.fixMenuButton, !!scanMode && styles.actionDisabled]}
            >
              <Text style={styles.fixMenuText}>{opt.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}

      {showDependencyRescan ? (
        <SecurityAutomationControls project={project} projectId={projectId} />
      ) : null}

      <View style={styles.filterRow}>
        {STATUS_FILTERS.map((f) => (
          <TouchableOpacity
            key={f.key}
            testID={`status-filter-${f.key}`}
            onPress={() => setStatusFilter(f.key)}
            style={[styles.filterButton, statusFilter === f.key && styles.filterButtonActive]}
          >
            <Text style={[styles.filterText, statusFilter === f.key && styles.filterTextActive]}>
              {f.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {runs ? (
        tab === 'all' ? (
          <AllCategoriesRunSummary runs={runs} onSelect={setTab} />
        ) : (
          <CategoryRunHeader
            runs={runs}
            category={tab}
            canToggle={!!project}
            savingToggle={savingSetting}
            onToggleEnabled={toggleCategory}
          />
        )
      ) : null}

      {project && tab === 'secret' ? (
        <SecretsAllowlistNote active={secretsAllowlistActive(readSecretsAllowlist(project))} />
      ) : null}
      {autofixTab && project?.gitHost === 'agenthub' && hasAutofixSettings(project) ? (
        <AutofixTabToggle
          label={tabLabel(autofixTab)}
          enabled={tabAutofix}
          saving={savingSetting}
          onChange={toggleTabAutofix}
        />
      ) : null}
      {project && tabShowsAiTriage(tab) ? (
        <AiTriageToggle enabled={aiTriage} saving={savingSetting} onChange={toggleAiTriage} />
      ) : null}

      {showCloudConnect ? null : (
        <View style={styles.filterRow} testID="severity-breakdown">
          <Text style={styles.filterLabel}>Severity</Text>
          {SEVERITY_FILTERS.map((f) => {
            const active = severityFilter === f.key;
            return (
              <TouchableOpacity
                key={f.key}
                testID={`severity-filter-${f.key}`}
                onPress={() => setSeverityFilter(f.key)}
                style={[styles.filterButton, active && styles.filterButtonActive]}
              >
                <Text style={[styles.filterText, active && styles.filterTextActive]}>
                  {f.label}{' '}
                  <Text
                    testID={`severity-count-${f.key}`}
                    style={[styles.filterCount, active && styles.filterCountActive]}
                  >
                    {severityCounts[f.key] ?? 0}
                  </Text>
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}
    </View>
  );

  const empty = showCloudConnect ? (
    <ConnectAwsEmptyState
      onOpenInfrastructure={() => navigation?.navigate?.('Infrastructure', { projectId })}
    />
  ) : loading ? (
    <View style={styles.centerState}>
      <ActivityIndicator size="small" color={colors.gray400} />
    </View>
  ) : error ? (
    <View style={styles.centerState}>
      <Text style={styles.errorText}>{error}</Text>
    </View>
  ) : (
    <View style={styles.centerState} testID="security-empty">
      <Text style={styles.emptyTitle}>No security findings</Text>
      <Text style={styles.emptyDesc}>{SECURITY_EMPTY_HINT[tab]}</Text>
    </View>
  );

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={openSidebar} style={styles.menuButton}>
          <Text style={styles.menuIcon}>{'☰'}</Text>
        </TouchableOpacity>
        <Text style={styles.title}>Security</Text>
        {totalCriticalHigh > 0 ? (
          <View style={styles.headerBadge} testID="security-header-badge">
            <Text style={styles.headerBadgeText}>{totalCriticalHigh} open critical/high</Text>
          </View>
        ) : null}
        {project && (
          <Text style={styles.projectLabel} numberOfLines={1}>
            {project.name}
          </Text>
        )}
      </View>

      <FlatList
        data={showCloudConnect || loading || error ? [] : visible}
        keyExtractor={(item: any) => item.id}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        contentContainerStyle={styles.list}
        refreshing={false}
        onRefresh={() => {
          refreshFindings();
          refreshRuns();
        }}
        renderItem={({ item }: any) => (
          <View style={styles.item}>
            {findingCategory(item) === 'dependency' ? (
              <DependencyFindingCard
                item={item}
                projectId={projectId}
                onDismissed={handleDismissed}
                onFixed={refreshFindings}
                onOpenSession={openSession}
              />
            ) : (
              <ScanFindingRow finding={item} onPress={() => setSelectedId(item.id)} />
            )}
          </View>
        )}
      />

      {selected ? (
        <ScanFindingDetailSheet
          finding={selected}
          projectId={projectId}
          onClose={() => setSelectedId(null)}
          onDismissed={handleDismissed}
          onOpenSession={openSession}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray950 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    gap: 8,
  },
  menuButton: { padding: 4 },
  menuIcon: { fontSize: 22, color: colors.gray400 },
  title: { fontSize: 17, fontWeight: '600', color: colors.white, flexShrink: 1 },
  projectLabel: { marginLeft: 'auto', fontSize: 12, color: colors.gray500, maxWidth: 120 },
  actionRow: {
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 8,
  },
  actionButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  autofixButton: { backgroundColor: 'rgba(16,185,129,0.12)' },
  actionDisabled: { opacity: 0.5 },
  actionText: { fontSize: 12, color: colors.gray200, fontWeight: '600' },
  autofixText: { color: colors.emerald400 || '#6ee7b7' },
  fixMenuRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 8,
  },
  fixMenuButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.4)',
    backgroundColor: 'rgba(16,185,129,0.08)',
  },
  fixMenuText: { fontSize: 12, color: colors.emerald400 || '#6ee7b7', fontWeight: '600' },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
  },
  filterButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  filterButtonActive: { backgroundColor: colors.gray700 },
  filterText: { fontSize: 12, color: colors.gray500 },
  filterTextActive: { color: colors.gray200, fontWeight: '600' },
  centerState: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: colors.gray400, marginBottom: 6 },
  emptyDesc: { fontSize: 13, color: colors.gray600, textAlign: 'center', lineHeight: 18 },
  errorText: { fontSize: 13, color: colors.red400, textAlign: 'center' },
  headerBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.red500,
  },
  headerBadgeText: { fontSize: 10, fontWeight: '700', color: colors.red400 },
  scanButton: { borderWidth: 1, borderColor: colors.gray700, backgroundColor: 'transparent' },
  filterLabel: { fontSize: 11, color: colors.gray600, marginRight: 2 },
  filterCount: { fontSize: 10, fontWeight: '600', color: colors.gray500 },
  filterCountActive: { color: colors.gray200 },
  list: { paddingBottom: 12 },
  selfRunningNote: {
    fontSize: 11,
    color: colors.gray400,
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  item: { paddingHorizontal: 12 },
  wrap: { flexWrap: 'wrap' },
});
