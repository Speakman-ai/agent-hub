import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { createUseQaSetupOffer } from '@shared/hooks/useQaSetupOffer';
import { QA_SETUP_EVENT_ACTION, QA_SETUP_OFFER_TEXT } from '@shared/utils/qaSetup';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const useQaSetupOffer = createUseQaSetupOffer({ useCallback, useEffect, useRef, useState });

/** Mobile mirror of the web `QaSetupOffer`. */
export default function QaSetupOffer({
  projectId,
  onOpenSession,
  onNothing,
}: {
  projectId: string | null | undefined;
  onOpenSession: (session: { sessionId: string; agentId: string }) => void;
  onNothing?: () => void;
}) {
  const { subscribeQaUpdates } = useApp();
  const { offer, busy, error, start, dismiss } = useQaSetupOffer({
    projectId,
    api,
    subscribe: (changed) =>
      subscribeQaUpdates?.((event: { projectId?: string | null; action?: string | null }) => {
        if (event.action === QA_SETUP_EVENT_ACTION) changed(event.projectId ?? null);
      }),
    onOpenSession,
    onNothing,
  });
  if (!offer) return null;
  const button = (label: string, onPress: () => unknown, primary = false) => (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy}
      onPress={() => void onPress()}
      style={[styles.button, primary && styles.primary, busy && styles.disabled]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View style={styles.box} testID="qa-setup-offer">
      <Text style={styles.text}>{QA_SETUP_OFFER_TEXT[offer]}</Text>
      <View style={styles.buttons}>
        {offer === 'ready' ? button(busy ? 'Starting…' : 'Set up QA', start, true) : null}
        {button(offer === 'ready' ? 'Not now' : 'Dismiss', dismiss)}
      </View>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray900,
  },
  text: { fontSize: 13, color: colors.gray200 },
  buttons: { flexDirection: 'row', gap: 8 },
  button: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 8 },
  primary: { borderWidth: 1, borderColor: colors.gray700 },
  disabled: { opacity: 0.4 },
  buttonText: { fontSize: 13, color: colors.gray200 },
  error: { fontSize: 12, color: colors.red400 },
});
