import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Text, TouchableOpacity, View, StyleSheet } from 'react-native';
import { api } from '../../utils/api';
import { useApp } from '../../context/AppContext';
import { colors } from '../../theme/colors';
import {
  buildSecurityScanPatch,
  nextScheduleConfig,
  readSecurityScheduleConfig,
  SECURITY_SCHEDULE_OPTIONS,
  type SecurityScheduleConfig,
} from '../../utils/securitySchedule';
import {
  buildSecurityAutofixPatch,
  nextAutofixConfig,
  readSecurityAutofixConfig,
  securityAutofixMode,
  SECURITY_AUTOFIX_OPTIONS,
  type SecurityAutofixConfig,
} from '@shared/utils/securityAutofix';
import { hasAutofixSettings } from '@shared/utils/securityScanner';

/**
 * Dependency scan automation: cadence, on push, and auto-fix. Only Hub-hosted
 * (`agenthub`) projects get scheduled scans, so other projects render nothing.
 */
export default function SecurityAutomationControls({
  project,
  projectId,
}: {
  project: any;
  projectId: string;
}) {
  const { applyProjectUpdate } = useApp();
  // Automatic-scan schedule (cadence + on-push). Only meaningful for Hub-hosted
  // (`agenthub`) projects, since the scheduled scanner only runs for those.
  const hosted = project?.gitHost === 'agenthub';
  const [scheduleConfig, setScheduleConfig] = useState<SecurityScheduleConfig>(() =>
    readSecurityScheduleConfig(project),
  );
  const [scheduleSaving, setScheduleSaving] = useState(false);
  // Re-sync when the project record's securityScan changes (context refresh).
  // Skip while a save is in flight so a context re-render that recreates the
  // nested object can't clobber the optimistic update mid-write.
  useEffect(() => {
    if (scheduleSaving) return;
    setScheduleConfig(readSecurityScheduleConfig(project));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.securityScan]);
  const persistSchedule = useCallback(
    async (next: SecurityScheduleConfig) => {
      if (!projectId || scheduleSaving) return;
      const prev = scheduleConfig;
      setScheduleConfig(next); // optimistic
      setScheduleSaving(true);
      try {
        // Send the FULL intended state, not just the changed key, defensive
        // against the route replacing securityScan wholesale (it merges today).
        const updated: any = await api.updateProject(projectId, {
          securityScan: buildSecurityScanPatch(next),
        });
        setScheduleConfig(readSecurityScheduleConfig(updated));
        // This control unmounts on scanner chips; the context copy is what it
        // reads when it comes back.
        applyProjectUpdate(projectId, updated, ['securityScan']);
      } catch (err: any) {
        setScheduleConfig(prev); // revert on failure (e.g. 403 not an Admin)
        Alert.alert('Could not update schedule', err?.message || 'Failed to update scan schedule');
      } finally {
        setScheduleSaving(false);
      }
    },
    [projectId, scheduleSaving, scheduleConfig, applyProjectUpdate],
  );
  const setSchedule = (value: string) => {
    const next = nextScheduleConfig(scheduleConfig, value);
    if (next) persistSchedule(next);
  };
  const toggleOnPush = () => {
    persistSchedule({ ...scheduleConfig, onPush: !scheduleConfig.onPush });
  };
  // Auto-fix writes a different project key (`securityAutoPr`), so it gets its
  // own optimistic write rather than riding along with the schedule patch.
  const [autofixConfig, setAutofixConfig] = useState<SecurityAutofixConfig>(() =>
    readSecurityAutofixConfig(project),
  );
  useEffect(() => {
    if (scheduleSaving) return;
    setAutofixConfig(readSecurityAutofixConfig(project));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.securityAutoPr]);
  const persistAutofix = useCallback(
    async (next: SecurityAutofixConfig) => {
      if (!projectId || scheduleSaving) return;
      const prev = autofixConfig;
      setAutofixConfig(next); // optimistic
      setScheduleSaving(true);
      try {
        const updated: any = await api.updateProject(projectId, {
          securityAutoPr: buildSecurityAutofixPatch(securityAutofixMode(next)),
        });
        setAutofixConfig(readSecurityAutofixConfig(updated));
        applyProjectUpdate(projectId, updated, ['securityAutoPr']);
      } catch (err: any) {
        setAutofixConfig(prev); // revert on failure (e.g. 403 not an Admin)
        Alert.alert(
          'Could not update auto-fix',
          err?.message || 'Failed to update auto-fix setting',
        );
      } finally {
        setScheduleSaving(false);
      }
    },
    [projectId, scheduleSaving, autofixConfig, applyProjectUpdate],
  );
  const setAutofixMode = (value: string) => {
    const next = nextAutofixConfig(autofixConfig, value);
    if (next) persistAutofix(next);
  };
  if (!hosted) return null;
  return (
    <>
      <View style={styles.scheduleRow} testID="security-schedule">
        <Text style={styles.scheduleLabel}>Auto-scan</Text>
        {SECURITY_SCHEDULE_OPTIONS.map((opt) => (
          <TouchableOpacity
            key={opt.value}
            testID={`security-schedule-${opt.value}`}
            onPress={() => setSchedule(opt.value)}
            disabled={scheduleSaving}
            style={[
              styles.scheduleButton,
              scheduleConfig.schedule === opt.value && styles.scheduleButtonActive,
              scheduleSaving && styles.actionDisabled,
            ]}
          >
            <Text
              style={[
                styles.scheduleButtonText,
                scheduleConfig.schedule === opt.value && styles.scheduleButtonTextActive,
              ]}
            >
              {opt.label}
            </Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity
          testID="security-onpush-toggle"
          onPress={toggleOnPush}
          disabled={scheduleSaving}
          style={[
            styles.scheduleButton,
            scheduleConfig.onPush && styles.scheduleButtonActive,
            scheduleSaving && styles.actionDisabled,
          ]}
        >
          <Text
            style={[
              styles.scheduleButtonText,
              scheduleConfig.onPush && styles.scheduleButtonTextActive,
            ]}
          >
            {scheduleConfig.onPush ? '☑' : '☐'} On push
          </Text>
        </TouchableOpacity>
      </View>

      {hasAutofixSettings(project) ? (
        <View style={styles.scheduleRow} testID="security-autofix-mode">
          <Text style={styles.scheduleLabel}>Auto-fix</Text>
          {SECURITY_AUTOFIX_OPTIONS.map((opt) => (
            <TouchableOpacity
              key={opt.value}
              testID={`security-autofix-mode-${opt.value}`}
              onPress={() => setAutofixMode(opt.value)}
              disabled={scheduleSaving}
              style={[
                styles.scheduleButton,
                securityAutofixMode(autofixConfig) === opt.value && styles.scheduleButtonActive,
                scheduleSaving && styles.actionDisabled,
              ]}
            >
              <Text
                style={[
                  styles.scheduleButtonText,
                  securityAutofixMode(autofixConfig) === opt.value &&
                    styles.scheduleButtonTextActive,
                ]}
              >
                {opt.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  scheduleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 6,
  },
  scheduleLabel: { fontSize: 12, color: colors.gray500, marginRight: 2 },
  scheduleButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.gray800,
  },
  scheduleButtonActive: { backgroundColor: colors.gray700 },
  scheduleButtonText: { fontSize: 12, color: colors.gray500 },
  scheduleButtonTextActive: { color: colors.gray200, fontWeight: '600' },
  actionDisabled: { opacity: 0.5 },
});
