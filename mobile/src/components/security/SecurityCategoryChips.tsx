import React from 'react';
import { ScrollView, Text, TouchableOpacity, View, StyleSheet } from 'react-native';
import { securityTabs, type SecurityTab, type SeverityCounts } from '@shared/utils/securityScanner';
import { colors } from '../../theme/colors';
import { nonZeroSeverities, severityColor } from '../../utils/securityScannerUi';

/** Category chips, each with its open findings counted by severity. */
export default function SecurityCategoryChips({
  active,
  counts,
  runs,
  onChange,
}: {
  active: SecurityTab;
  counts: Record<SecurityTab, SeverityCounts>;
  /** The /runs answer, which says whether the project has a Live site chip. */
  runs?: unknown;
  onChange: (tab: SecurityTab) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.scroll}
      contentContainerStyle={styles.row}
    >
      {securityTabs(runs).map((t) => {
        const selected = active === t.key;
        const nonZero = nonZeroSeverities(counts[t.key]);
        return (
          <TouchableOpacity
            key={t.key}
            testID={`security-tab-${t.key}`}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => onChange(t.key)}
            style={[styles.chip, selected && styles.chipActive]}
          >
            <Text style={[styles.label, selected && styles.labelActive]}>{t.label}</Text>
            {nonZero.length === 0 ? (
              <View style={styles.zero}>
                <Text style={styles.zeroText}>0</Text>
              </View>
            ) : (
              nonZero.map(({ severity, count }) => (
                <View
                  key={severity}
                  testID={`security-tab-count-${t.key}-${severity}`}
                  style={[styles.count, { borderColor: severityColor(severity) }]}
                >
                  <Text style={[styles.countText, { color: severityColor(severity) }]}>
                    {count}
                  </Text>
                </View>
              ))
            )}
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flexGrow: 0, borderBottomWidth: 1, borderBottomColor: colors.gray800 },
  row: { paddingHorizontal: 12, paddingVertical: 8, gap: 6 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.gray900,
  },
  chipActive: { backgroundColor: colors.gray700 },
  label: { fontSize: 12, color: colors.gray400 },
  labelActive: { color: colors.gray100, fontWeight: '600' },
  zero: { paddingHorizontal: 5, borderRadius: 8, backgroundColor: colors.gray800 },
  zeroText: { fontSize: 10, color: colors.gray500 },
  count: { paddingHorizontal: 5, borderRadius: 8, borderWidth: 1, minWidth: 18 },
  countText: { fontSize: 10, fontWeight: '700', textAlign: 'center' },
});
