import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { colors } from '../../theme/colors';
import MfaSettingsSection from './MfaSettingsSection';
import MyCliKeysSection from './MyCliKeysSection';
import MembersSection from './MembersSection';
import ConnectionsSection from './ConnectionsSection';

/**
 * Settings → Account: MFA, personal CLI credentials, and the Connections
 * area (Google, GitHub, 1Password). `onConnectionsLayout` reports where
 * Connections sits so a link to that section can scroll to it.
 */
export default function AccountSection({
  onConnectionsLayout,
}: {
  onConnectionsLayout?: (y: number) => void;
}) {
  return (
    <View>
      <Text style={styles.title}>Account</Text>
      <Text style={styles.desc}>
        Your personal CLI credentials and engine overrides for agents you run.
      </Text>
      <MfaSettingsSection />
      <MyCliKeysSection />
      <View
        nativeID="account-connections"
        onLayout={(e: any) => onConnectionsLayout?.(e?.nativeEvent?.layout?.y ?? 0)}
      >
        <ConnectionsSection />
      </View>
      <MembersSection />
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 18, fontWeight: '600', color: colors.white, marginBottom: 12 },
  desc: { fontSize: 13, color: colors.gray500, marginBottom: 16 },
});
