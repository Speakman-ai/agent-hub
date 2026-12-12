import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { colors } from '../../theme/colors';
import { isAdminPlus } from '../../utils/auth';
import GoogleConnectionSection from './GoogleConnectionSection';
import GoogleOAuthConfigSection from './GoogleOAuthConfigSection';
import GitHubSettingsSection from './GitHubSettingsSection';
import OnePasswordConnectionSection from './OnePasswordConnectionSection';

/**
 * Settings → Account → Connections: one card per personal account provider,
 * mirroring the web Account page. Admins and Owners also configure the
 * server-wide Google OAuth app here; the Apple app cards exist only in the
 * Mac desktop app.
 */
export default function ConnectionsSection() {
  // The server's role check is the real gate; this only hides the card.
  const showOAuthConfig = isAdminPlus();
  return (
    <View>
      <Text style={styles.title}>Connections</Text>
      <Text style={styles.desc}>
        Personal accounts linked to your Agent Hub user. Agents act through these when you ask them
        to read your mail or open a pull request.
      </Text>
      <View style={styles.card} accessibilityLabel="Google">
        <GoogleConnectionSection />
        {showOAuthConfig ? (
          <View style={styles.subCard}>
            <GoogleOAuthConfigSection />
          </View>
        ) : null}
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
  subCard: {
    marginTop: 16,
    paddingTop: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.gray700,
  },
});
