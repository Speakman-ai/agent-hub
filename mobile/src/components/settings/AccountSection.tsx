import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { colors } from '../../theme/colors';
import MfaSettingsSection from './MfaSettingsSection';
import MyCliKeysSection from './MyCliKeysSection';
import MembersSection from './MembersSection';

/** Settings → Account. Google and GitHub accounts live on Connections. */
export default function AccountSection() {
  return (
    <View>
      <Text style={styles.title}>Account</Text>
      <Text style={styles.desc}>
        Your personal CLI credentials and engine overrides for agents you run.
      </Text>
      <MfaSettingsSection />
      <MyCliKeysSection />
      <MembersSection />
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 18, fontWeight: '600', color: colors.white, marginBottom: 12 },
  desc: { fontSize: 13, color: colors.gray500, marginBottom: 16 },
});
