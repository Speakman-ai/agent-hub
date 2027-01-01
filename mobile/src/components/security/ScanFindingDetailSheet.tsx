import React, { useEffect, useState } from 'react';
import {
  Alert,
  Linking,
  Modal,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  StyleSheet,
} from 'react-native';
import {
  canFixWithAgent,
  cloudResourceRegion,
  controlChips,
  findingCategory,
  AUTOMATIC_FIX_LABEL,
  automaticFixOf,
  findingLocationLabel,
  findingPage,
  fixFailureText,
  fixWithAgentMessage,
  parseFindingDescription,
  tabLabel,
  triageVerdict,
} from '@shared/utils/securityScanner';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';
import {
  CONTROL_FRAMEWORK_COLOR,
  cweUrl,
  relativeTime,
  severityColor,
  TRIAGE_TONE_COLOR,
} from '../../utils/securityScannerUi';

/**
 * Detail of a secret, code, IaC or cloud finding: rule, CWE, controls,
 * location, fix hint, AI triage, and the Fix with agent / Dismiss actions.
 */
export default function ScanFindingDetailSheet({
  finding,
  projectId,
  onClose,
  onDismissed,
  onOpenSession,
}: {
  finding: any | null;
  projectId: string;
  onClose: () => void;
  onDismissed: (id: string) => void;
  onOpenSession: (result: { sessionId: string; agentId?: string | null }) => void;
}) {
  const [dismissOpen, setDismissOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [dismissing, setDismissing] = useState(false);
  const [fixing, setFixing] = useState(false);

  useEffect(() => {
    setDismissOpen(false);
    setReason('');
    setDismissing(false);
    setFixing(false);
  }, [finding?.id]);

  if (!finding) return null;

  const category = findingCategory(finding);
  const color = severityColor(finding.severity);
  const { summary, fixHint, cwes } = parseFindingDescription(finding.description);
  const controls = controlChips(finding.controls);
  const location = findingLocationLabel(finding);
  const region = category === 'cloud' ? cloudResourceRegion(finding.resource) : null;
  const verdict = triageVerdict(finding.triage);

  const dismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      await api.dismissSecurityFinding(projectId, finding.id, { reason: reason.trim() });
      onDismissed(finding.id);
    } catch (err: any) {
      Alert.alert('Could not dismiss', err?.message || 'Failed to dismiss finding');
      setDismissing(false);
    }
  };

  const fix = async () => {
    if (fixing) return;
    setFixing(true);
    try {
      const result: any = await api.fixSecurityFinding(projectId, finding.id);
      const buttons: any[] = [{ text: 'Close', style: 'cancel' }];
      if (result?.sessionId) {
        buttons.push({
          text: 'Open session',
          onPress: () => onOpenSession({ sessionId: result.sessionId, agentId: result.agentId }),
        });
      }
      Alert.alert(
        result?.reused ? 'Fix session already running' : 'Fix session started',
        fixWithAgentMessage(result),
        buttons,
      );
    } catch (err: any) {
      Alert.alert('Fix failed', fixFailureText(err));
    } finally {
      setFixing(false);
    }
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet} testID="scan-finding-detail">
          <View style={styles.header}>
            <View style={[styles.badge, { borderColor: color }]}>
              <Text style={[styles.severity, { color }]}>{finding.severity}</Text>
            </View>
            <View style={styles.chip}>
              <Text style={styles.chipText}>{tabLabel(category)}</Text>
            </View>
            <Text style={styles.time}>{relativeTime(finding.last_seen_at)}</Text>
            <TouchableOpacity onPress={onClose} testID="scan-finding-close" style={styles.close}>
              <Text style={styles.closeText}>✕</Text>
            </TouchableOpacity>
          </View>
          <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            <Text style={styles.title}>{finding.title}</Text>

            <View style={styles.row}>
              <Text style={styles.label}>Rule</Text>
              <Text style={[styles.value, styles.mono]} testID="scan-finding-rule">
                {finding.rule_id}
              </Text>
              <Text style={styles.muted}>({finding.scanner})</Text>
              {cwes.map((cwe) => (
                <TouchableOpacity
                  key={cwe}
                  testID="scan-finding-cwe"
                  onPress={() => Linking.openURL(cweUrl(cwe)).catch(() => {})}
                  style={styles.cwe}
                >
                  <Text style={styles.link}>{cwe}</Text>
                </TouchableOpacity>
              ))}
            </View>

            {controls.length > 0 ? (
              <View style={styles.row} testID="scan-finding-controls">
                <Text style={styles.label}>Controls</Text>
                {controls.map((c) => (
                  <View
                    key={c.id}
                    style={[styles.badge, { borderColor: CONTROL_FRAMEWORK_COLOR[c.framework] }]}
                    testID="scan-finding-control"
                  >
                    <Text
                      style={[styles.controlText, { color: CONTROL_FRAMEWORK_COLOR[c.framework] }]}
                    >
                      {c.label}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {location ? (
              <Text style={[styles.value, styles.mono]} testID="scan-finding-file" selectable>
                {location}
              </Text>
            ) : null}

            {category === 'cloud' && finding.resource ? (
              <View testID="scan-finding-resource">
                <Text style={[styles.value, styles.mono]} selectable>
                  {finding.resource}
                </Text>
                {region ? <Text style={styles.muted}>in {region}</Text> : null}
              </View>
            ) : null}

            {findingPage(finding) ? (
              <Text style={[styles.value, styles.mono]} testID="scan-finding-page" selectable>
                {findingPage(finding)}
              </Text>
            ) : null}

            {summary ? <Text style={styles.value}>{summary}</Text> : null}

            {finding.snippet ? (
              <Text style={styles.snippet} testID="scan-finding-snippet">
                {finding.snippet}
              </Text>
            ) : null}

            {fixHint ? (
              <Text style={styles.fixHint} testID="scan-finding-fix-hint">
                <Text style={styles.bold}>
                  {category === 'cloud' ? 'Fix in AWS: ' : 'How to fix: '}
                </Text>
                {fixHint}
              </Text>
            ) : null}

            {verdict ? (
              <View style={styles.triage} testID="scan-finding-triage">
                <View style={styles.row}>
                  <Text style={styles.muted}>✦ AI triage (advisory):</Text>
                  <View style={[styles.badge, { borderColor: TRIAGE_TONE_COLOR[verdict.tone] }]}>
                    <Text style={[styles.controlText, { color: TRIAGE_TONE_COLOR[verdict.tone] }]}>
                      {verdict.label}
                    </Text>
                  </View>
                </View>
                {finding.triage?.explanation ? (
                  <Text style={styles.value}>{finding.triage.explanation}</Text>
                ) : null}
                {finding.triage?.suggestedFix ? (
                  <Text style={styles.muted}>Suggested fix: {finding.triage.suggestedFix}</Text>
                ) : null}
              </View>
            ) : null}

            {automaticFixOf(finding) ? (
              <Text style={styles.value} testID="finding-automatic-fix">
                <Text style={styles.bold}>{AUTOMATIC_FIX_LABEL} </Text>
                {automaticFixOf(finding)!.text}
              </Text>
            ) : null}

            {finding.status === 'dismissed' && finding.dismiss_reason ? (
              <Text style={styles.muted}>Dismissed: {finding.dismiss_reason}</Text>
            ) : null}

            {finding.status === 'open' ? (
              <View style={styles.actions}>
                {canFixWithAgent(finding) ? (
                  <TouchableOpacity
                    testID="scan-finding-fix"
                    onPress={fix}
                    disabled={fixing}
                    style={[styles.fixButton, fixing && styles.disabled]}
                  >
                    <Text style={styles.fixText}>{fixing ? 'Starting...' : 'Fix with agent'}</Text>
                  </TouchableOpacity>
                ) : null}
                {dismissOpen ? (
                  <View style={styles.dismissBox}>
                    <TextInput
                      testID="scan-finding-dismiss-reason"
                      value={reason}
                      onChangeText={setReason}
                      placeholder="Reason (false positive, accepted risk...)"
                      placeholderTextColor={colors.gray500}
                      maxLength={500}
                      autoFocus
                      style={styles.input}
                    />
                    <View style={styles.row}>
                      <TouchableOpacity
                        testID="scan-finding-dismiss-confirm"
                        onPress={dismiss}
                        disabled={dismissing}
                        style={[styles.button, dismissing && styles.disabled]}
                      >
                        <Text style={styles.buttonText}>
                          {dismissing ? 'Dismissing...' : 'Dismiss'}
                        </Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => setDismissOpen(false)}
                        disabled={dismissing}
                        style={styles.button}
                      >
                        <Text style={styles.buttonText}>Cancel</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : (
                  <TouchableOpacity
                    testID="scan-finding-dismiss"
                    onPress={() => setDismissOpen(true)}
                    style={styles.button}
                  >
                    <Text style={styles.buttonText}>Dismiss</Text>
                  </TouchableOpacity>
                )}
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: colors.black60, justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '85%',
    backgroundColor: colors.gray900,
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
    borderWidth: 1,
    borderColor: colors.gray800,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  close: { padding: 4, marginLeft: 8 },
  closeText: { fontSize: 16, color: colors.gray400 },
  body: { padding: 14, gap: 10, paddingBottom: 32 },
  title: { fontSize: 15, color: colors.gray100, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  label: { fontSize: 12, color: colors.gray500 },
  value: { fontSize: 13, color: colors.gray300 },
  muted: { fontSize: 12, color: colors.gray500 },
  mono: { fontFamily: 'monospace', fontSize: 12 },
  bold: { fontWeight: '600' },
  link: { fontSize: 11, color: colors.blue400 },
  cwe: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  badge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, borderWidth: 1 },
  severity: { fontSize: 10, fontWeight: '700', textTransform: 'uppercase' },
  controlText: { fontSize: 10, fontWeight: '600' },
  chip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.gray800,
  },
  chipText: { fontSize: 10, color: colors.gray400 },
  time: { fontSize: 11, color: colors.gray600, marginLeft: 'auto' },
  snippet: {
    fontFamily: 'monospace',
    fontSize: 11,
    color: colors.gray300,
    backgroundColor: colors.gray950,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 4,
    padding: 8,
  },
  fixHint: { fontSize: 13, color: colors.emerald300 },
  triage: {
    gap: 4,
    padding: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  actions: { gap: 8, marginTop: 4 },
  fixButton: {
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.emerald700,
    backgroundColor: colors.emerald900_40,
  },
  fixText: { fontSize: 13, color: colors.emerald300, fontWeight: '600' },
  button: {
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  buttonText: { fontSize: 13, color: colors.gray300, fontWeight: '600' },
  dismissBox: { gap: 8 },
  input: {
    backgroundColor: colors.gray800,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    color: colors.gray200,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  disabled: { opacity: 0.5 },
});
