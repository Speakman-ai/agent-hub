import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  AUTOMATIC_FIX_LABEL,
  automaticFixOf,
  findingStateNote,
  FIX_SCANS_LABEL,
  fixScanLines,
} from '@shared/utils/securityScanner';
import { colors } from '../../theme/colors';

/** How the fix of a finding stands, why, and what the scans since its merge saw. */
export default function FindingFixNotes({ finding }: { finding: any }) {
  const fix = automaticFixOf(finding);
  const note = findingStateNote(finding);
  const scans = fixScanLines(finding);
  return (
    <>
      {fix ? (
        <Text style={styles.text} testID="finding-automatic-fix">
          <Text style={styles.bold}>{AUTOMATIC_FIX_LABEL} </Text>
          {fix.text}
        </Text>
      ) : null}
      {note ? (
        <Text style={styles.text} testID="finding-state-note">
          {note}
        </Text>
      ) : null}
      {scans.length > 0 ? (
        <View testID="finding-fix-scans">
          <Text style={styles.scan}>{FIX_SCANS_LABEL}</Text>
          {scans.map(({ at, text }) => (
            <Text key={at} style={styles.scan}>
              {`${new Date(at).toLocaleString()}: ${text}`}
            </Text>
          ))}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  text: { fontSize: 13, color: colors.gray300 },
  bold: { fontWeight: '700' },
  scan: { fontSize: 12, color: colors.gray400, marginTop: 2 },
});
