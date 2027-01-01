import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  EVIDENCE_COPY,
  EVIDENCE_KIND_LABELS,
  EVIDENCE_RETENTION_DAYS,
  dayStart,
  evidenceControls,
  evidenceFileName,
  evidenceTime,
  hasEvidenceLog,
  personText,
  retentionNote,
  retentionText,
  type EvidenceEntry,
} from '@shared/utils/securityEvidence';
import { useEvidenceLog, type EvidenceLogSource } from '@shared/hooks/useEvidenceLog';
import OptionPicker from '../components/OptionPicker';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { shareArtifact } from '../utils/artifactContent';
import { projectLinkToNavigation } from '../utils/notificationRouting';
import { colors } from '../theme/colors';

const source: EvidenceLogSource = {
  read: (projectId, query) => api.getEvidenceLog(projectId, query),
  saveRetention: (projectId, days) => api.saveEvidenceRetention(projectId, days),
  save: (projectId, query, format, log) =>
    shareArtifact('evidence', {
      id: 'evidence',
      filename: evidenceFileName(log, format),
      contentType: format === 'csv' ? 'text/csv' : 'application/json',
      contentPath: api.evidenceExportPath(projectId, query, format),
    }),
};

function Entry({ entry, open }: { entry: EvidenceEntry; open: (() => void) | null }) {
  const controls = evidenceControls(entry);
  return (
    <View style={styles.card} testID="evidence-entry">
      <View style={styles.row}>
        <Text style={styles.chip}>{EVIDENCE_KIND_LABELS[entry.kind]}</Text>
        <Text style={styles.hint}>{evidenceTime(entry)}</Text>
      </View>
      {open ? (
        <TouchableOpacity accessibilityRole="link" onPress={open}>
          <Text style={styles.link}>{entry.title}</Text>
        </TouchableOpacity>
      ) : (
        <Text style={styles.text}>{entry.title}</Text>
      )}
      <Text style={styles.text} testID="evidence-result">
        {entry.result}
      </Text>
      {entry.people.length > 0 ? (
        <Text style={styles.hint}>{entry.people.map(personText).join(', ')}</Text>
      ) : null}
      {entry.details.map((detail) => (
        <Text key={detail} style={styles.hint}>
          {detail}
        </Text>
      ))}
      {controls.length > 0 ? <Text style={styles.hint}>{controls.join(', ')}</Text> : null}
      {entry.reference ? (
        <Text style={styles.hint} selectable>
          {entry.reference}
        </Text>
      ) : null}
    </View>
  );
}

/** Takes a day as typed and hands it on once it is one. */
function DayField({
  label,
  value,
  onChange,
  testID,
}: {
  label: string;
  value: string;
  onChange: (day: string) => void;
  testID: string;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <View style={styles.field}>
      <Text style={styles.hint}>{label}</Text>
      <TextInput
        style={styles.input}
        value={typed ?? value}
        placeholder="YYYY-MM-DD"
        placeholderTextColor={colors.gray500}
        keyboardType="numbers-and-punctuation"
        accessibilityLabel={label}
        onChangeText={(text) => {
          const day = dayStart(text) !== null;
          setTyped(day ? null : text);
          if (day) onChange(text);
        }}
        onBlur={() => setTyped(null)}
        testID={testID}
      />
    </View>
  );
}

function EvidenceLog({ project, navigation }: { project: any; navigation: any }) {
  const s = useEvidenceLog(source, project);
  const { log, days } = s;
  const button = (label: string, onPress: () => void, testID: string, disabled = false) => (
    <TouchableOpacity
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      style={[styles.button, disabled && styles.disabled]}
      testID={testID}
    >
      <Text style={styles.text}>{label}</Text>
    </TouchableOpacity>
  );
  const changeRetention = (value: number): void => {
    if (!log || value >= log.retentionDays) return void s.setRetention(value);
    Alert.alert(EVIDENCE_COPY.title, EVIDENCE_COPY.shorten(value), [
      { text: 'Cancel', style: 'cancel' },
      { text: 'OK', style: 'destructive', onPress: () => void s.setRetention(value) },
    ]);
  };
  return (
    <>
      <View style={styles.row}>
        <DayField
          label={EVIDENCE_COPY.from}
          value={days.first}
          onChange={(first) => s.setDays({ ...days, first })}
          testID="evidence-from"
        />
        <DayField
          label={EVIDENCE_COPY.to}
          value={days.last}
          onChange={(last) => s.setDays({ ...days, last })}
          testID="evidence-to"
        />
      </View>
      <View style={styles.row}>
        {button(EVIDENCE_COPY.previous, () => s.shift(-7), 'evidence-previous')}
        {button(EVIDENCE_COPY.next, () => s.shift(7), 'evidence-next')}
        {button(
          EVIDENCE_COPY.exportCsv,
          () => void s.exportAs('csv'),
          'evidence-export-csv',
          !log || s.busy,
        )}
        {button(
          EVIDENCE_COPY.exportJson,
          () => void s.exportAs('json'),
          'evidence-export-json',
          !log || s.busy,
        )}
      </View>
      <Text style={styles.hint}>{EVIDENCE_COPY.utc}</Text>
      {s.problem ? (
        <Text style={styles.problem} testID="evidence-problem">
          {s.problem}
        </Text>
      ) : null}
      {s.loading ? <ActivityIndicator color={colors.gray400} /> : null}
      {log ? (
        <>
          <Text style={styles.hint} testID="evidence-retention-note">
            {retentionNote(log.retentionDays)}
          </Text>
          <OptionPicker
            label={EVIDENCE_COPY.keep}
            testID="evidence-retention"
            value={String(log.retentionDays)}
            options={EVIDENCE_RETENTION_DAYS.map((value) => ({
              value: String(value),
              label: retentionText(value),
            }))}
            onChange={(value: string) => changeRetention(Number(value))}
            disabled={s.busy}
          />
          {log.entries.length === 0 ? (
            <Text style={styles.hint} testID="evidence-none">
              {EVIDENCE_COPY.none}
            </Text>
          ) : null}
          {log.entries.map((entry) => {
            const target = entry.route ? projectLinkToNavigation(entry.route, project) : null;
            return (
              <Entry
                key={entry.id}
                entry={entry}
                open={target && (() => navigation.navigate(target.screen, target.params))}
              />
            );
          })}
        </>
      ) : null}
    </>
  );
}

/** What was scanned, changed, deployed and approved. Nothing on a project without the option. */
export default function EvidenceLogScreen({ navigation, route }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  if (!hasEvidenceLog(project)) return null;
  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <ProjectScreenHeader
        title={EVIDENCE_COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.body} testID="evidence-log-page">
        <Text style={styles.hint}>{EVIDENCE_COPY.hint}</Text>
        <EvidenceLog key={project.id} project={project} navigation={navigation} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray900 },
  body: { padding: 16, gap: 12 },
  card: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  field: { flex: 1, gap: 4 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.gray200,
  },
  chip: { fontSize: 11, color: colors.gray400 },
  text: { fontSize: 14, color: colors.gray200 },
  hint: { fontSize: 12, color: colors.gray500 },
  link: { fontSize: 14, color: colors.sky400 },
  problem: { fontSize: 14, color: colors.red400 },
  button: {
    backgroundColor: colors.gray800,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  disabled: { opacity: 0.5 },
});
