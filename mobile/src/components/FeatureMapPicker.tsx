import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  FEATURE_MAP_RELATIVE_PATH,
  type FeatureEntry,
  type FeatureMapError,
} from '@shared/utils/featureMap';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { formatFeatureMapError } from '../utils/featureMapUi';

/** Inline list of the project's features with toggles; confirm hands back the selection in map order. */
export default function FeatureMapPicker({
  projectId,
  busy,
  onConfirm,
  onCancel,
}: {
  projectId: string;
  busy: boolean;
  /** Resolves to how many of the features were saved, in the order given. */
  onConfirm: (features: FeatureEntry[]) => Promise<number>;
  onCancel: () => void;
}) {
  const [features, setFeatures] = useState<FeatureEntry[] | null>(null);
  const [mapError, setMapError] = useState<FeatureMapError | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    let live = true;
    api
      .getFeatureMap(projectId)
      .then((data) => {
        if (!live) return;
        setFeatures(Array.isArray(data.features) ? data.features : []);
        setMapError(data.error ?? null);
      })
      .catch((e: any) => {
        if (live) setLoadError(e?.message || 'Failed to load the feature map');
      });
    return () => {
      live = false;
    };
  }, [projectId]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const chosen = (features ?? []).filter((f) => selected.has(f.id));

  return (
    <View style={styles.box} testID="qa-feature-picker">
      <Text style={styles.title}>Add from feature map</Text>
      {loadError ? (
        <Text style={styles.error}>{loadError}</Text>
      ) : features === null ? (
        <ActivityIndicator color={colors.gray400} />
      ) : (
        <>
          {mapError ? (
            <Text style={styles.error} testID="qa-feature-picker-map-error">
              {formatFeatureMapError(mapError)}
            </Text>
          ) : null}
          {features.length === 0 && !mapError ? (
            <Text style={styles.muted} testID="qa-feature-picker-empty">
              No features in {FEATURE_MAP_RELATIVE_PATH}. Add some in project settings.
            </Text>
          ) : null}
          {features.map((f) => {
            const on = selected.has(f.id);
            return (
              <TouchableOpacity
                key={f.id}
                testID={`qa-feature-option-${f.id}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                onPress={() => toggle(f.id)}
                style={[styles.option, on && styles.optionOn]}
              >
                <Text style={styles.check}>{on ? '[x]' : '[ ]'}</Text>
                <View style={{ flex: 1 }}>
                  <Text style={styles.name}>{f.name}</Text>
                  <Text style={styles.muted}>
                    {f.id}
                    {f.route ? `  ${f.route}` : ''}
                  </Text>
                </View>
              </TouchableOpacity>
            );
          })}
        </>
      )}
      <View style={styles.actions}>
        <TouchableOpacity
          testID="qa-feature-picker-confirm"
          disabled={busy || chosen.length === 0}
          onPress={async () => {
            const added = await onConfirm(chosen);
            if (added > 0) {
              const saved = new Set(chosen.slice(0, added).map((f) => f.id));
              setSelected((prev) => new Set([...prev].filter((id) => !saved.has(id))));
            }
          }}
          style={[styles.button, styles.primary, (busy || chosen.length === 0) && styles.disabled]}
        >
          <Text style={styles.primaryText}>
            Add {chosen.length} case{chosen.length === 1 ? '' : 's'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="qa-feature-picker-cancel"
          disabled={busy}
          onPress={onCancel}
          style={styles.button}
        >
          <Text style={styles.buttonText}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    gap: 6,
    padding: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  title: { fontSize: 13, color: colors.gray200 },
  muted: { fontSize: 12, color: colors.gray500 },
  error: {
    fontSize: 12,
    color: colors.red400,
    backgroundColor: colors.red900_50,
    borderRadius: 6,
    padding: 8,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray800,
  },
  optionOn: { borderColor: colors.blue500 },
  check: { fontSize: 12, color: colors.gray300, fontFamily: 'monospace' },
  name: { fontSize: 13, color: colors.gray100 },
  actions: { flexDirection: 'row', gap: 6, marginTop: 4 },
  button: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  primary: { backgroundColor: colors.blue600, borderColor: colors.blue600 },
  disabled: { opacity: 0.5 },
  buttonText: { fontSize: 13, color: colors.gray300 },
  primaryText: { fontSize: 13, color: colors.white },
});
