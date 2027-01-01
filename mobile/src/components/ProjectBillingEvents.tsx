import React from 'react';
import { Linking, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  BILLING_EVENTS_COPY,
  RATE_LABELS,
  billingEventLines,
  billingEventTitle,
  rateHint,
  rateValue,
} from '@shared/utils/billingEvents';
import type { useBillingEvents } from '@shared/hooks/useBillingEvents';
import { colors } from '../theme/colors';

/** The sections of the web page, field for field. Nothing without a Stripe account. */
export default function ProjectBillingEvents({
  billing,
}: {
  billing: ReturnType<typeof useBillingEvents>;
}) {
  const { data } = billing;
  if (billing.failed && !data) {
    return (
      <View testID="billing-events-failed">
        <Text style={styles.problem}>{BILLING_EVENTS_COPY.failed}</Text>
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => void billing.reload()}
          style={styles.button}
        >
          <Text style={styles.text}>{BILLING_EVENTS_COPY.retry}</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (!data?.connected) return null;
  const { events, total, rates, problem } = data;
  const canSave = !billing.locked && billing.changed;
  return (
    <>
      <View style={styles.section} testID="billing-events">
        <Text style={styles.heading}>{BILLING_EVENTS_COPY.title}</Text>
        <Text style={styles.hint}>{BILLING_EVENTS_COPY.hint}</Text>
        {problem ? (
          <Text style={styles.warn} testID="billing-events-problem">
            {problem}
          </Text>
        ) : null}
        {data.sharedAccount ? <Text style={styles.warn}>{BILLING_EVENTS_COPY.shared}</Text> : null}
        {events.map((e) => (
          <View key={`${e.kind} ${e.id}`} testID="billing-event">
            <Text style={styles.text}>{billingEventTitle(e)}</Text>
            {billingEventLines(e).map((line) => (
              <Text key={line} style={styles.hint}>
                {line}
              </Text>
            ))}
            <TouchableOpacity
              accessibilityRole="link"
              onPress={() => void Linking.openURL(e.link).catch(() => {})}
            >
              <Text style={styles.link}>{BILLING_EVENTS_COPY.open}</Text>
            </TouchableOpacity>
          </View>
        ))}
        {events.length === 0 && !problem ? (
          <Text style={styles.hint}>{BILLING_EVENTS_COPY.none}</Text>
        ) : null}
        {total > events.length ? (
          <Text style={styles.hint}>{total - events.length} earlier ones are not shown.</Text>
        ) : null}
        <Text style={styles.hint}>{BILLING_EVENTS_COPY.who}</Text>
        <Text style={styles.hint} testID="billing-events-escalations">
          {BILLING_EVENTS_COPY.escalations}
        </Text>
      </View>

      <View style={styles.section} testID="billing-rates">
        <Text style={styles.heading}>{BILLING_EVENTS_COPY.rates}</Text>
        <Text style={styles.hint}>{BILLING_EVENTS_COPY.ratesHint}</Text>
        {rates.map((r) => (
          <View key={r.kind}>
            <View style={styles.row}>
              <Text style={[styles.text, styles.label]}>{RATE_LABELS[r.kind]}</Text>
              <Text style={styles.text} testID={`billing-rate-${r.kind}`}>
                {rateValue(r)}
              </Text>
            </View>
            <Text style={styles.hint}>{rateHint(r)}</Text>
          </View>
        ))}
        {rates.map(({ kind }) => (
          <View key={kind}>
            <Text style={styles.hint}>{RATE_LABELS[kind]}, level in %</Text>
            <TextInput
              accessibilityLabel={`${RATE_LABELS[kind]}, level in %`}
              keyboardType="decimal-pad"
              value={billing.levelText(kind)}
              editable={!billing.locked}
              onChangeText={(text) => billing.setLevelText(kind, text)}
              style={[styles.input, billing.locked && styles.off]}
              testID={`billing-level-${kind}`}
            />
          </View>
        ))}
        {data.canChange ? (
          <TouchableOpacity
            accessibilityRole="button"
            disabled={!canSave}
            onPress={() => void billing.saveLevels()}
            style={[styles.button, !canSave && styles.off]}
            testID="billing-levels-save"
          >
            <Text style={styles.text}>{BILLING_EVENTS_COPY.save}</Text>
          </TouchableOpacity>
        ) : null}
        {billing.problem ? <Text style={styles.problem}>{billing.problem}</Text> : null}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  section: {
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  heading: { fontSize: 15, fontWeight: '600', color: colors.white },
  row: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  label: { flex: 1 },
  text: { fontSize: 14, color: colors.gray200 },
  hint: { fontSize: 12, color: colors.gray400 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 13, color: colors.red400, marginBottom: 8 },
  link: { fontSize: 12, color: colors.sky400, paddingVertical: 4 },
  input: {
    marginTop: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: colors.white,
  },
  off: { opacity: 0.5 },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
});
