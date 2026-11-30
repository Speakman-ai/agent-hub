import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  FEATURE_MAP_RELATIVE_PATH,
  type FeatureEntry,
  type FeatureMapError,
} from '@shared/utils/featureMap';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';
import {
  FEATURE_MAP_EXAMPLE,
  featureMapSaveError,
  formatFeatureMapError,
} from '../../utils/featureMapUi';

/**
 * Project setting: edit the repo's feature map. The server parses and
 * validates; this shows its parsed entries and any error with line and path.
 */
export default function FeatureMapSection({ projectId }: { projectId: string }) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [exists, setExists] = useState(false);
  const [features, setFeatures] = useState<FeatureEntry[]>([]);
  const [parseError, setParseError] = useState<FeatureMapError | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const data = await api.getFeatureMap(projectId);
      if (mine !== seq.current) return;
      const raw = data.exists ? (data.content ?? '') : FEATURE_MAP_EXAMPLE;
      setExists(data.exists);
      setContent(raw);
      setSavedContent(data.exists ? raw : '');
      setFeatures(Array.isArray(data.features) ? data.features : []);
      setParseError(data.error ?? null);
      setLoadError(null);
    } catch (e: any) {
      if (mine !== seq.current) return;
      setLoadError(e?.message || 'Failed to load the feature map');
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    return () => {
      seq.current += 1;
    };
  }, [load]);

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    setSavedNotice(false);
    try {
      const res = await api.saveFeatureMap(projectId, content);
      setFeatures(Array.isArray(res?.features) ? res.features : []);
      setParseError(null);
      setExists(true);
      setSavedContent(content);
      setSavedNotice(true);
    } catch (e: any) {
      const invalid = featureMapSaveError(e);
      if (invalid) setParseError(invalid);
      else setSaveError(e?.message || 'Failed to save the feature map');
    } finally {
      setSaving(false);
    }
  };

  const dirty = content !== savedContent;

  return (
    <View testID="feature-map-section">
      <Text style={styles.title}>Feature map</Text>
      <Text style={styles.desc}>
        Features named from the user&apos;s point of view, each with the route to open, the steps a
        user takes, and the proof that it works. Stored in the repo at {FEATURE_MAP_RELATIVE_PATH};
        agents look entries up by name or alias.
      </Text>
      {loading ? (
        <ActivityIndicator size="small" color={colors.gray400} style={{ marginTop: 8 }} />
      ) : loadError ? (
        <Text style={styles.error} testID="feature-map-load-error">
          {loadError}
        </Text>
      ) : (
        <View>
          {features.length > 0 ? (
            <View style={styles.list} testID="feature-map-list">
              {features.map((f) => (
                <View key={f.id} style={styles.listRow} testID={`feature-map-entry-${f.id}`}>
                  <Text style={styles.featureName}>{f.name}</Text>
                  <Text style={styles.mono}>
                    {f.id}
                    {f.route ? `  ${f.route}` : ''}
                  </Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={styles.muted} testID="feature-map-empty">
              {exists
                ? 'No features parsed from the file.'
                : 'No feature map yet. Edit the example below and save to create it.'}
            </Text>
          )}
          <TextInput
            testID="feature-map-content"
            style={styles.editor}
            value={content}
            onChangeText={(next: string) => {
              setContent(next);
              setSavedNotice(false);
            }}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            editable={!saving}
            textAlignVertical="top"
          />
          {parseError ? (
            <Text style={styles.error} testID="feature-map-error">
              {formatFeatureMapError(parseError)}
            </Text>
          ) : null}
          {saveError ? (
            <Text style={styles.error} testID="feature-map-save-error">
              {saveError}
            </Text>
          ) : null}
          <TouchableOpacity
            testID="feature-map-save"
            style={[styles.saveBtn, (saving || !dirty) && styles.saveBtnDisabled]}
            disabled={saving || !dirty}
            onPress={() => void save()}
          >
            <Text style={styles.saveBtnText}>{saving ? 'Saving...' : 'Save feature map'}</Text>
          </TouchableOpacity>
          <Text style={styles.muted}>
            {savedNotice
              ? `Saved to ${FEATURE_MAP_RELATIVE_PATH} in the project checkout. Commit it so agents and other checkouts see it.`
              : 'Saving writes the file in the project checkout; it still needs a commit. Requires the Admin role.'}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 14, color: colors.gray200 },
  desc: { fontSize: 12, color: colors.gray500, marginTop: 2, marginBottom: 8 },
  muted: { fontSize: 12, color: colors.gray500, marginTop: 6 },
  list: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    marginBottom: 8,
    overflow: 'hidden',
  },
  listRow: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  featureName: { fontSize: 13, color: colors.gray200 },
  mono: { fontSize: 11, color: colors.gray400, fontFamily: 'monospace' },
  editor: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    padding: 10,
    color: colors.white,
    fontSize: 12,
    fontFamily: 'monospace',
    minHeight: 200,
    marginTop: 8,
  },
  error: {
    fontSize: 12,
    color: colors.red400,
    backgroundColor: colors.red900_50,
    borderRadius: 6,
    padding: 8,
    marginTop: 8,
  },
  saveBtn: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.blue600,
  },
  saveBtnDisabled: { opacity: 0.5 },
  saveBtnText: { fontSize: 13, color: colors.white },
});
