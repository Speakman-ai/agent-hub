import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  INFRA_CARD_SEVERITY_OPTIONS,
  INFRA_RULE_CARDS_COPY as COPY,
  infraRuleCardHint,
  infraRuleCondition,
  type InfraCardRulePatch,
  type InfraCardRuleWire,
} from '@shared/utils/infraAlerts';
import { signalSettings } from '@shared/utils/signals';
import { useInfraRuleCards } from '@shared/hooks/useInfraRuleCards';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** Which infra alert rules file a card on the board. */
export default function InfraRuleCards({ projectId }: { projectId: string }) {
  return <RuleCards key={projectId} projectId={projectId} />;
}

function RuleCards({ projectId }: { projectId: string }) {
  const { projects } = useApp();
  const { rules, error, savingId, save } = useInfraRuleCards(api, projectId);
  const project = projects?.find((p: { id: string }) => p.id === projectId);
  const sourceOn = signalSettings(project).sources.infraAlerts.fileCards;

  return (
    <View style={styles.section} testID="infra-rule-cards">
      <Text style={styles.title}>{COPY.title}</Text>
      <Text style={styles.text}>{COPY.intro}</Text>
      {sourceOn ? null : (
        <Text style={styles.warning} testID="infra-rule-cards-off">
          {COPY.sourceOff}
        </Text>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!rules && !error ? <ActivityIndicator color={colors.gray400} /> : null}
      {rules?.length === 0 ? <Text style={styles.text}>{COPY.empty}</Text> : null}
      {rules?.map((rule) => (
        <RuleRow
          key={rule.id}
          rule={rule}
          disabled={!sourceOn || savingId !== null}
          onChange={(patch) => void save(rule.id, patch)}
        />
      ))}
    </View>
  );
}

function RuleRow({
  rule,
  disabled,
  onChange,
}: {
  rule: InfraCardRuleWire;
  disabled: boolean;
  onChange: (patch: InfraCardRulePatch) => void;
}) {
  const hint = infraRuleCardHint(rule);
  return (
    <View style={styles.rule}>
      <View style={styles.row}>
        <View style={styles.grow}>
          <Text style={styles.name}>
            {rule.name} · {rule.severity}
          </Text>
          <Text style={styles.text}>{infraRuleCondition(rule)}</Text>
        </View>
        <TouchableOpacity
          accessibilityRole="switch"
          accessibilityLabel={COPY.switchLabel(rule)}
          accessibilityState={{ checked: rule.fileCard, disabled }}
          disabled={disabled}
          onPress={() => onChange({ fileCard: !rule.fileCard })}
          style={[styles.track, rule.fileCard && styles.trackOn, disabled && styles.disabled]}
          testID={`infra-rule-card-switch-${rule.id}`}
        >
          <View style={styles.thumb} />
        </TouchableOpacity>
      </View>
      {rule.fileCard ? (
        <View
          style={styles.options}
          accessibilityRole="radiogroup"
          accessibilityLabel={COPY.severityLabel(rule)}
        >
          {INFRA_CARD_SEVERITY_OPTIONS.map((option) => {
            const checked = option.value === rule.cardSeverity;
            return (
              <TouchableOpacity
                key={option.value}
                accessibilityRole="radio"
                accessibilityState={{ checked, disabled }}
                disabled={disabled || checked}
                onPress={() => onChange({ cardSeverity: option.value })}
                style={[
                  styles.option,
                  checked && styles.optionChecked,
                  disabled && styles.disabled,
                ]}
                testID={`infra-rule-card-severity-${option.value}-${rule.id}`}
              >
                <Text style={styles.optionText}>{option.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}
      {hint ? <Text style={styles.warning}>{hint}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: 16, gap: 8 },
  title: { color: colors.gray200, fontSize: 15, fontWeight: '600' },
  text: { color: colors.gray500, fontSize: 12 },
  warning: { color: colors.amber400, fontSize: 12 },
  error: { color: colors.red400, fontSize: 12 },
  rule: { gap: 6, paddingVertical: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  grow: { flex: 1 },
  name: { color: colors.gray200, fontSize: 14 },
  track: {
    width: 40,
    height: 22,
    borderRadius: 11,
    padding: 2,
    justifyContent: 'center',
    backgroundColor: colors.gray600,
  },
  trackOn: { backgroundColor: colors.emerald600, alignItems: 'flex-end' },
  thumb: { width: 18, height: 18, borderRadius: 9, backgroundColor: colors.white },
  disabled: { opacity: 0.5 },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  option: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  optionChecked: { borderColor: colors.blue500 },
  optionText: { color: colors.gray200, fontSize: 12 },
});
