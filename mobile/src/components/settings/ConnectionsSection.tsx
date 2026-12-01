import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { colors } from '../../theme/colors';
import GoogleConnectionSection from './GoogleConnectionSection';
import GitHubSettingsSection from './GitHubSettingsSection';
import OnePasswordConnectionSection from './OnePasswordConnectionSection';

/**
 * Settings → Connections: one card per personal account provider, mirroring
 * the web Connections tab. Server-wide OAuth app config stays on web.
 */
export default function ConnectionsSection() {
  return (
    <View>
      <Text style={styles.title}>Connections</Text>
      <Text style={styles.desc}>
        Personal accounts linked to your Agent Hub user. Agents act through these when you ask them
        to read your mail or open a pull request.
      </Text>
      <View style={styles.card} accessibilityLabel="Google">
        <GoogleConnectionSection />
      </View>
      <View style={styles.card} accessibilityLabel="GitHub">
        <GitHubSettingsSection />
      </View>
      <View style={styles.card} accessibilityLabel="1Password">
        <OnePasswordConnectionSection />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 18, fontWeight: '600', color: colors.white, marginBottom: 12 },
  desc: { fontSize: 13, color: colors.gray500, marginBottom: 16 },
  card: { marginBottom: 20 },
});
