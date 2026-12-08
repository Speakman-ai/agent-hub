import React, { useContext, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { api } from '../utils/api';
import AppIcon from '../components/AppIcon';
import { SidebarContext } from '../context/SidebarContext';
import { colors } from '../theme/colors';
import { describeDiff } from '../utils/sessionChangesView';
import { DiffBody } from './SessionChangesScreen';
import { fileReadView, type SessionFileView as Loaded } from '../utils/sessionFileView';
import { useHighlightedBlocks } from '../utils/codeHighlight';
import SyntaxTokens from '../components/SyntaxTokens';
import { languageForPath } from '@shared/codeLanguage';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

/**
 * One file from the drawer's Code panel: a commit's diff for a file picked in
 * Commits, or the file's text for one picked in All files.
 */
export default function SessionFileScreen({ navigation, route }: any) {
  const { sessionId, path, commitSha } = route?.params || {};
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const { openSidebar } = useContext(SidebarContext);
  const language = languageForPath(path);
  const text = state.kind === 'text' ? state.text : null;
  const textBlocks = useMemo(() => (text !== null ? [text] : null), [text]);
  const textLines = useHighlightedBlocks(language, textBlocks)?.[0] ?? null;
  useEffect(() => {
    if (!sessionId || !path) return undefined;
    let cancelled = false;
    setState({ kind: 'loading' });
    const request = commitSha
      ? api
          .getSessionCommitDiff(sessionId, commitSha, path)
          .then((body: any): Loaded => ({ kind: 'diff', body }))
      : api.getSessionFile(sessionId, path).then(fileReadView);
    request
      .then((next: Loaded) => {
        if (!cancelled) setState(next);
      })
      .catch((err: any) => {
        if (!cancelled) setState({ kind: 'error', message: err?.message || String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, path, commitSha]);
  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <TouchableOpacity
          onPress={() => navigation?.goBack?.()}
          style={styles.back}
          accessibilityLabel="Go back"
        >
          <Text style={styles.backIcon}>{'←'}</Text>
        </TouchableOpacity>
        <View style={styles.titleBlock}>
          <Text style={styles.title} numberOfLines={1}>
            {path}
          </Text>
          {commitSha ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              Commit {String(commitSha).slice(0, 7)}
            </Text>
          ) : null}
        </View>
        <TouchableOpacity
          testID="session-file-menu"
          onPress={openSidebar}
          style={styles.back}
          accessibilityLabel="Open the sidebar"
        >
          <AppIcon name="menu" size={20} color={colors.gray400} />
        </TouchableOpacity>
      </View>
      {state.kind === 'loading' ? (
        <ActivityIndicator style={styles.center} color={colors.gray400} />
      ) : state.kind === 'error' ? (
        <Text style={styles.notice}>Could not load the file: {state.message}</Text>
      ) : state.kind === 'notice' ? (
        <Text style={styles.notice}>{state.message}</Text>
      ) : state.kind === 'diff' ? (
        <ScrollView>
          <DiffBody body={describeDiff(state.body)} path={path} />
        </ScrollView>
      ) : (
        <ScrollView>
          <ScrollView horizontal>
            <Text style={styles.code} testID="session-file-text">
              {textLines
                ? textLines.map((tokens, i) => (
                    <React.Fragment key={i}>
                      {i > 0 ? '\n' : null}
                      <SyntaxTokens tokens={tokens} />
                    </React.Fragment>
                  ))
                : state.text}
            </Text>
          </ScrollView>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray950 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  back: { padding: 8 },
  backIcon: { fontSize: 18, color: colors.gray300 },
  titleBlock: { flex: 1 },
  title: { fontSize: 14, color: colors.white, fontFamily: MONO },
  subtitle: { fontSize: 12, color: colors.gray500 },
  center: { marginTop: 24 },
  notice: { padding: 16, color: colors.gray400, fontSize: 13 },
  code: { padding: 12, fontFamily: MONO, fontSize: 12, color: colors.gray300 },
});
