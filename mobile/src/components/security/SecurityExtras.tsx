import React from 'react';
import { Switch, Text, TouchableOpacity, View, StyleSheet } from 'react-native';
import { colors } from '../../theme/colors';

/**
 * Cloud chip when the project has no AWS monitoring profile: the cloud scan
 * reuses the Infrastructure profile, so that is where the user connects AWS.
 */
export function ConnectAwsEmptyState({
  onOpenInfrastructure,
}: {
  onOpenInfrastructure?: () => void;
}) {
  return (
    <View style={styles.connect} testID="security-cloud-connect">
      <Text style={styles.connectTitle}>Connect AWS in Infrastructure</Text>
      <Text style={styles.connectDesc}>
        Cloud checks use the project&apos;s AWS monitoring profile and its regions. Designate a
        profile on the Infrastructure page, then scan Cloud here.
      </Text>
      {onOpenInfrastructure ? (
        <TouchableOpacity
          testID="security-cloud-connect-link"
          onPress={onOpenInfrastructure}
          style={styles.connectButton}
        >
          <Text style={styles.connectButtonText}>Open Infrastructure</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

/** AI triage switch with what it does spelled out, since it sends code to an agent. */
export function AiTriageToggle({
  enabled,
  saving,
  onChange,
}: {
  enabled: boolean;
  saving: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <View style={styles.triage} testID="security-ai-triage">
      <View style={styles.triageRow}>
        <Text style={styles.triageLabel}>✦ AI triage</Text>
        <Switch
          testID="security-ai-triage-toggle"
          value={enabled}
          disabled={saving}
          onValueChange={onChange}
          trackColor={{ false: colors.gray700, true: colors.purple500 }}
          style={styles.switch}
        />
      </View>
      <Text style={styles.triageDesc}>
        Each scan sends open high and critical code, secret and IaC findings that have no verdict
        yet, with the nearby code, to this project&apos;s agent for an advisory verdict and
        explanation, a limited number per scan. It never dismisses a finding. The agent must run on
        Claude Code.
      </Text>
    </View>
  );
}

/** Per-tab Auto-fix switch. It only takes effect while Auto-fix itself is on. */
export function AutofixTabToggle({
  label,
  enabled,
  saving,
  onChange,
}: {
  label: string;
  enabled: boolean;
  saving: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <View style={styles.triage} testID="security-autofix-tab">
      <View style={styles.triageRow}>
        <Text style={styles.triageLabel}>Auto-fix {label}</Text>
        <Switch
          testID="security-autofix-tab-toggle"
          value={enabled}
          disabled={saving}
          onValueChange={onChange}
          trackColor={{ false: colors.gray700, true: colors.emerald500 }}
          style={styles.switch}
        />
      </View>
      <Text style={styles.triageDesc}>
        While Auto-fix is on, each scan hands this tab's open findings that no fix session has had
        yet to a fix session, the same one Autofix starts. A finding that comes back is handed
        again.
      </Text>
    </View>
  );
}

/** Secrets tab: whether the project's allowlist suppresses findings. Edited on the web. */
export function SecretsAllowlistNote({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <View style={styles.triage} testID="security-secrets-allowlist">
      <Text style={styles.triageDesc}>
        Allowlist active: matching secrets are listed under Dismissed. Edit it on the Security page
        on the web.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  connect: { alignItems: 'center', justifyContent: 'center', padding: 32 },
  connectTitle: { fontSize: 15, fontWeight: '600', color: colors.gray300, marginBottom: 6 },
  connectDesc: { fontSize: 13, color: colors.gray500, textAlign: 'center', lineHeight: 18 },
  connectButton: {
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.blue700,
  },
  connectButtonText: { fontSize: 12, color: colors.blue300, fontWeight: '600' },
  triage: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    gap: 4,
  },
  triageRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  triageLabel: { fontSize: 12, color: colors.gray300, fontWeight: '600' },
  switch: { marginLeft: 'auto' },
  triageDesc: { fontSize: 11, color: colors.gray500, lineHeight: 15 },
});
