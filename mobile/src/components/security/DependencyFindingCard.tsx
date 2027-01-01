import React, { useState } from 'react';
import { Alert, Linking, Text, TouchableOpacity, View, StyleSheet } from 'react-native';
import { api } from '../../utils/api';
import { AUTOMATIC_FIX_LABEL, automaticFixOf } from '@shared/utils/securityScanner';
import { colors } from '../../theme/colors';
import { relativeTime, severityColor } from '../../utils/securityScannerUi';

const STATUS_LABEL: Record<string, any> = { open: 'Open', fixed: 'Fixed', dismissed: 'Dismissed' };

/** A vulnerable dependency: package, advisory, fixed version, Fix and Dismiss. */
export default function DependencyFindingCard({
  item,
  projectId,
  onDismissed,
  onFixed,
  onOpenSession,
}: any) {
  const color = severityColor(item.severity);
  const [dismissing, setDismissing] = useState(false);
  const [fixing, setFixing] = useState(false);
  // Dispatch an agent session to resolve the project's open findings (not just
  // this row: the session fixes them all in one branch, one PR). The agent
  // bumps + re-resolves the lockfile + runs tests; Finalize opens the PR.
  const handleFix = async () => {
    if (fixing) return;
    setFixing(true);
    try {
      const result: any = await api.fixSecurityFinding(projectId, item.id);
      if (result?.sessionId) {
        const n = result.findingCount ?? 0;
        const buttons: any[] = [{ text: 'Close', style: 'cancel' }];
        if (onOpenSession) {
          buttons.push({
            text: 'Open session',
            onPress: () => onOpenSession({ sessionId: result.sessionId, agentId: result.agentId }),
          });
        }
        if (result.reused) {
          Alert.alert(
            'Fix session already running',
            'A fix session is already running for this project.',
            buttons,
          );
        } else {
          Alert.alert(
            'Fix session started',
            `Started a session to resolve ${n} dependenc${n === 1 ? 'y' : 'ies'}.`,
            buttons,
          );
        }
      } else {
        Alert.alert('Nothing to resolve', `No open findings to resolve for ${item.package_name}.`);
      }
      onFixed?.();
    } catch (err: any) {
      Alert.alert('Fix failed', err?.message || 'Failed to start a fix session');
    } finally {
      setFixing(false);
    }
  };
  const performDismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      await api.dismissSecurityFinding(projectId, item.id);
      onDismissed?.(item.id);
    } catch (err: any) {
      Alert.alert('Could not dismiss', err?.message || 'Failed to dismiss finding');
      setDismissing(false);
    }
  };
  const handleDismiss = () => {
    if (dismissing) return;
    Alert.alert('Dismiss finding?', 'This suppresses the advisory on future re-scans.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Dismiss', style: 'destructive', onPress: performDismiss },
    ]);
  };
  return (
    <View style={styles.card} testID="security-finding-card">
      <View style={styles.badgeRow}>
        <View style={[styles.severityBadge, { borderColor: color }]}>
          <Text style={[styles.severityText, { color: color }]}>{item.severity}</Text>
        </View>
        <Text style={styles.pkg} testID="finding-package">
          {item.package_name}@{item.package_version}
        </Text>
        <View style={styles.statusBadge}>
          <Text style={styles.statusText}>{STATUS_LABEL[item.status] || item.status}</Text>
        </View>
        <Text style={styles.time}>{relativeTime(item.last_seen_at)}</Text>
      </View>

      {item.summary ? <Text style={styles.summary}>{item.summary}</Text> : null}

      {automaticFixOf(item) ? (
        <Text style={styles.summary} testID="finding-automatic-fix">
          {`${AUTOMATIC_FIX_LABEL} ${automaticFixOf(item)!.text}`}
        </Text>
      ) : null}

      <View style={styles.metaRow}>
        {item.advisory_url ? (
          <TouchableOpacity
            testID="advisory-link"
            onPress={() => Linking.openURL(item.advisory_url).catch(() => {})}
          >
            <Text style={styles.advisoryLink}>{item.advisory_id || 'advisory'}</Text>
          </TouchableOpacity>
        ) : (
          <Text style={styles.advisoryPlain}>{item.advisory_id || 'advisory'}</Text>
        )}
        <Text style={styles.fixText} testID="finding-fix">
          {item.fixed_version ? `Fix: upgrade to ${item.fixed_version}` : 'No fix published yet'}
        </Text>
      </View>

      <View style={styles.footerRow}>
        <Text style={styles.manifest}>{item.manifest_path}</Text>
        {item.status === 'open' ? (
          <View style={styles.footerActions}>
            {item.fixed_version ? (
              <TouchableOpacity
                onPress={handleFix}
                disabled={fixing}
                testID="finding-fix-button"
                style={[styles.fixButton, fixing && styles.disabled]}
              >
                <Text style={styles.fixButtonText}>{fixing ? 'Starting…' : 'Fix'}</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              onPress={handleDismiss}
              disabled={dismissing}
              testID="dismiss-finding"
              style={[styles.dismissButton, dismissing && styles.disabled]}
            >
              <Text style={styles.dismissText}>{dismissing ? 'Dismissing…' : 'Dismiss'}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    paddingHorizontal: 12,
    paddingVertical: 12,
    marginBottom: 8,
  },
  badgeRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  severityBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, borderWidth: 1 },
  severityText: { fontSize: 10, fontWeight: '700', textTransform: 'uppercase' },
  pkg: { fontSize: 13, color: colors.gray100, fontWeight: '600', fontFamily: 'monospace' },
  statusBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.gray700_40,
  },
  statusText: { fontSize: 10, color: colors.gray500 },
  time: { fontSize: 11, color: colors.gray600, marginLeft: 'auto' },
  summary: { fontSize: 13, color: colors.gray300, marginTop: 8 },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 8,
  },
  advisoryLink: { fontSize: 12, color: colors.blue400 },
  advisoryPlain: { fontSize: 12, color: colors.gray500 },
  fixText: { fontSize: 12, color: colors.emerald400 },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 8,
  },
  manifest: { fontSize: 11, color: colors.gray600, fontFamily: 'monospace', flexShrink: 1 },
  footerActions: { marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 8 },
  fixButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.5)',
    backgroundColor: 'rgba(16,185,129,0.12)',
  },
  fixButtonText: { fontSize: 12, color: colors.emerald400 || '#6ee7b7', fontWeight: '600' },
  dismissButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  dismissText: { fontSize: 12, color: colors.gray300, fontWeight: '600' },
  disabled: { opacity: 0.5 },
});
