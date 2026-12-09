import React from 'react';
import { Text, TouchableOpacity, View, StyleSheet } from 'react-native';
import { findingCategory, tabLabel, triageVerdict } from '@shared/utils/securityScanner';
import { colors } from '../../theme/colors';
import {
  findingRowSubtitle,
  relativeTime,
  severityColor,
  TRIAGE_TONE_COLOR,
} from '../../utils/securityScannerUi';

const STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  fixed: 'Fixed',
  dismissed: 'Dismissed',
};

/** A secret, code, IaC or cloud finding in the list. Tapping opens the detail sheet. */
export default function ScanFindingRow({
  finding,
  onPress,
}: {
  finding: any;
  onPress: () => void;
}) {
  const category = findingCategory(finding);
  const color = severityColor(finding.severity);
  const verdict = triageVerdict(finding.triage);
  return (
    <TouchableOpacity style={styles.card} onPress={onPress} testID="scan-finding-card">
      <View style={styles.badgeRow}>
        <View style={[styles.badge, { borderColor: color }]}>
          <Text style={[styles.severity, { color }]}>{finding.severity}</Text>
        </View>
        <View style={styles.category}>
          <Text style={styles.categoryText}>{tabLabel(category)}</Text>
        </View>
        {verdict ? (
          <View
            style={[styles.badge, { borderColor: TRIAGE_TONE_COLOR[verdict.tone] }]}
            testID="scan-finding-verdict"
          >
            <Text style={[styles.verdictText, { color: TRIAGE_TONE_COLOR[verdict.tone] }]}>
              ✦ {verdict.label}
            </Text>
          </View>
        ) : null}
        <View style={styles.category}>
          <Text style={styles.categoryText}>{STATUS_LABEL[finding.status] || finding.status}</Text>
        </View>
        <Text style={styles.time}>{relativeTime(finding.last_seen_at)}</Text>
      </View>
      <Text style={styles.title} testID="scan-finding-title">
        {finding.title}
      </Text>
      <Text style={styles.subtitle} numberOfLines={2}>
        {findingRowSubtitle(finding)}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 12,
    marginBottom: 8,
    gap: 6,
  },
  badgeRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  badge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, borderWidth: 1 },
  severity: { fontSize: 10, fontWeight: '700', textTransform: 'uppercase' },
  verdictText: { fontSize: 10, fontWeight: '600' },
  category: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.gray800,
  },
  categoryText: { fontSize: 10, color: colors.gray400 },
  time: { fontSize: 11, color: colors.gray600, marginLeft: 'auto' },
  title: { fontSize: 13, color: colors.gray100 },
  subtitle: { fontSize: 11, color: colors.gray500, fontFamily: 'monospace' },
});
