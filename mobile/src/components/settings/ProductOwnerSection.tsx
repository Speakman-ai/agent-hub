import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useProductOwner } from '@shared/hooks/useProductOwner';
import {
  PRODUCT_OWNER_COPY,
  PRODUCT_OWNER_LIMITS,
  PRODUCT_OWNER_SETTING_KEYS,
  PRODUCT_RUN_LABELS,
  epicReviewText,
  leftOutText,
  productCaseParts,
  type ProductRunWire,
} from '@shared/utils/productOwner';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = { get: api.getProductOwner, update: api.updateProject };

function Run({ run }: { run: ProductRunWire }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.run} testID="product-run">
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        testID="product-run-toggle"
      >
        <Text style={styles.title}>{run.epicName ?? PRODUCT_RUN_LABELS[run.state]}</Text>
        <Text style={styles.hint}>
          {run.createdAt.slice(0, 10)}
          {run.epicName ? `, ${PRODUCT_RUN_LABELS[run.state].toLowerCase()}` : ''}
        </Text>
      </TouchableOpacity>
      {open && run.reason ? <Text style={styles.text}>{run.reason}</Text> : null}
      {open && run.leftOut.length > 0 ? (
        <View>
          <Text style={styles.hint}>{PRODUCT_OWNER_COPY.leftOut}</Text>
          <Text style={styles.text}>{leftOutText(run.leftOut)}</Text>
        </View>
      ) : null}
      {open && run.case
        ? productCaseParts(run.case).map(({ label, text }) => (
            <View key={label}>
              <Text style={styles.hint}>{label}</Text>
              <Text style={styles.text}>{text}</Text>
            </View>
          ))
        : null}
      {open && run.result ? <Text style={styles.text}>{epicReviewText(run.result)}</Text> : null}
    </View>
  );
}

/**
 * What the product owner of a self-running project planned and why, and what bounds it,
 * as on the web. Renders nothing for any other project.
 */
export default function ProductOwnerSection({
  project,
  revision,
  onProjectsChange,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onProjectsChange?: () => void;
}) {
  const s = useProductOwner(source, project, revision, onProjectsChange);
  useVisibleIntervalRefresh(s.reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { state } = s;
  const disabled = s.locked || !s.changed || !!s.error;

  return (
    <View style={styles.section} testID="product-owner-section">
      <Text style={styles.heading}>{PRODUCT_OWNER_COPY.title}</Text>
      <Text style={styles.hint}>{PRODUCT_OWNER_COPY.hint}</Text>
      {!state ? (
        <Text style={styles.hint}>
          {s.failed ? 'This could not be loaded. It is tried again every minute.' : 'Loading…'}
        </Text>
      ) : (
        <>
          {state.hold ? (
            <Text style={styles.text} testID="product-owner-hold">
              {state.hold.text}
            </Text>
          ) : null}
          {state.runs.length === 0 ? (
            <Text style={styles.hint}>{PRODUCT_OWNER_COPY.none}</Text>
          ) : null}
          {state.runs.map((run) => (
            <Run key={run.id} run={run} />
          ))}
          {PRODUCT_OWNER_SETTING_KEYS.map((key) => (
            <View key={key} style={styles.row}>
              <View style={styles.textCol}>
                <Text style={styles.title}>{PRODUCT_OWNER_LIMITS[key].label}</Text>
                <Text style={styles.hint}>{PRODUCT_OWNER_LIMITS[key].hint}</Text>
              </View>
              <TextInput
                testID={`product-owner-${key}`}
                accessibilityLabel={PRODUCT_OWNER_LIMITS[key].label}
                style={styles.input}
                value={s.textOf(key)}
                onChangeText={(text) => s.setText(key, text)}
                keyboardType="number-pad"
                editable={!s.locked}
              />
            </View>
          ))}
          {s.error || s.problem ? (
            <Text style={styles.problem} testID="product-owner-problem">
              {s.error ?? `Not saved: ${s.problem}`}
            </Text>
          ) : null}
          <TouchableOpacity
            testID="product-owner-save"
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            disabled={disabled}
            onPress={() => void s.saveSettings()}
            style={[styles.button, disabled && styles.off]}
          >
            <Text style={styles.buttonText}>{PRODUCT_OWNER_COPY.save}</Text>
          </TouchableOpacity>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginTop: 16,
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  run: {
    padding: 10,
    gap: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
  },
  heading: { fontSize: 16, fontWeight: '600', color: colors.white },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  textCol: { flex: 1 },
  title: { fontSize: 14, color: colors.gray200 },
  hint: { fontSize: 12, color: colors.gray500 },
  text: { fontSize: 12, color: colors.gray300 },
  problem: { fontSize: 12, color: colors.red400 },
  input: {
    width: 72,
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.white,
    fontSize: 14,
  },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.blue600,
  },
  off: { opacity: 0.5 },
  buttonText: { fontSize: 13, color: colors.white },
});
