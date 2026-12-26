/**
 * The video of a QA run: the button or state beside a result, the links on its
 * cases, and the full screen dialog around the player. Same behavior and words
 * as web's `QaRunVideo`; the rules are in `@shared/utils/qaRunVideo`.
 */
import React, { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQaRunVideoEntries, type QaRunVideoSource } from '@shared/hooks/useQaRunVideoEntries';
import {
  QA_RUN_VIDEO_TEXT as TEXT,
  qaRunVideoScreen,
  qaRunVideoStatus,
  qaRunVideoTriesOfCase,
  qaRunVideoTryText,
  type QaRunVideo,
  type QaRunVideoCaseItem,
  type QaRunVideoEntry,
  type QaRunVideoTry,
} from '@shared/utils/qaRunVideo';
import { useApp } from '../context/AppContext';
import { useAppActive } from '../hooks/useAppActive';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { allowRotation } from '../utils/screenOrientation';
import AppIcon from './AppIcon';
import QaRunVideoPlayer from './QaRunVideoPlayer';

/** Reads videos from the Hub, again when the app or its connection comes back. */
function useVideoSource(): QaRunVideoSource {
  const { subscribeQaUpdates, connected } = useApp();
  const live = useAppActive() && !!connected;
  const wasLive = useRef(live);
  const [listeners] = useState(() => new Set<() => void>());
  useEffect(() => {
    if (live && !wasLive.current) for (const onMissed of [...listeners]) onMissed();
    wasLive.current = live;
  }, [live, listeners]);
  return useMemo(
    () => ({
      read: (projectId, runId) => api.getQaRunVideo(projectId, runId),
      subscribe: (onEvent, onMissed) => {
        const off = subscribeQaUpdates?.(onEvent);
        listeners.add(onMissed);
        return () => {
          off?.();
          listeners.delete(onMissed);
        };
      },
    }),
    [subscribeQaUpdates, listeners],
  );
}

export interface QaRunVideos {
  /** One button per video, or why there is none. */
  controls: ReactNode;
  /** Opens the player at this case, for each video that shows it. */
  caseLinks: (caseId: string, title: string) => ReactNode;
  dialog: ReactNode;
}

/** The videos that belong to one QA result. */
export function useQaRunVideos({
  projectId,
  tries,
  title,
  casesOf,
  finished = true,
  enabled = true,
}: {
  projectId: string | null;
  tries: QaRunVideoTry[];
  title: string;
  /** The cases to list with a run's video, with their results. */
  casesOf: (runId: string) => QaRunVideoCaseItem[];
  finished?: boolean;
  /** Nothing is read before this is true. */
  enabled?: boolean;
}): QaRunVideos {
  const [open, setOpen] = useState<{ runId: string; caseId: string | null } | null>(null);
  const { entries, reload } = useQaRunVideoEntries(
    useVideoSource(),
    projectId,
    tries.map((t) => t.runId),
    enabled || open !== null,
  );

  const controls = tries.flatMap((shown) => {
    const { runId } = shown;
    const entry = entries[runId];
    const status = entry && 'video' in entry ? qaRunVideoStatus(entry.video, finished) : null;
    if (!status) return [];
    const text = qaRunVideoTryText(status.text, shown);
    if (status.kind === 'watch') {
      return [
        <TouchableOpacity
          key={runId}
          onPress={() => setOpen({ runId, caseId: null })}
          accessibilityRole="button"
          accessibilityLabel={text}
          style={styles.watch}
          testID="qa-video-watch"
        >
          <AppIcon name="play-circle" size={16} color={colors.gray200} />
          <Text style={styles.watchText}>{text}</Text>
        </TouchableOpacity>,
      ];
    }
    return [
      <View key={runId} style={styles.status} testID="qa-video-status">
        {status.kind === 'busy' ? <ActivityIndicator size="small" color={colors.gray400} /> : null}
        <Text style={styles.statusText} accessibilityLiveRegion="polite">
          {status.detail ? `${text}. ${status.detail}` : text}
        </Text>
      </View>,
    ];
  });

  const caseLinks = (caseId: string, caseTitle: string) => {
    const links = qaRunVideoTriesOfCase(tries, entries, caseId);
    if (links.length === 0) return null;
    return (
      <View style={styles.links}>
        {links.map(({ runId, label }) => (
          <TouchableOpacity
            key={runId}
            onPress={() => setOpen({ runId, caseId })}
            accessibilityRole="button"
            accessibilityLabel={`${qaRunVideoTryText(TEXT.watch, { label })}: ${caseTitle}`}
            style={styles.link}
            testID="qa-video-case-link"
          >
            <AppIcon name="play-circle" size={14} color={colors.gray400} />
            <Text style={styles.linkText}>{label ?? TEXT.watchCase}</Text>
          </TouchableOpacity>
        ))}
      </View>
    );
  };

  return {
    controls: controls.length > 0 ? <View style={styles.controls}>{controls}</View> : null,
    caseLinks,
    dialog: open ? (
      <QaRunVideoDialog
        title={title}
        tries={tries}
        entry={entries[open.runId]}
        cases={casesOf(open.runId)}
        finished={finished}
        at={open}
        onTry={(runId) => setOpen({ runId, caseId: null })}
        reload={reload}
        onClose={() => setOpen(null)}
      />
    ) : null,
  };
}

/** The button and player on their own, where the cases have no rows. */
export function QaRunVideoButton({
  projectId,
  runId,
  title,
}: {
  projectId: string;
  runId: string;
  title: string;
}) {
  const videos = useQaRunVideos({
    projectId,
    tries: [{ runId, label: null }],
    title,
    casesOf: () => [],
  });
  return (
    <>
      {videos.controls}
      {videos.dialog}
    </>
  );
}

function QaRunVideoDialog({
  title,
  tries,
  entry,
  cases,
  finished,
  at,
  onTry,
  reload,
  onClose,
}: {
  title: string;
  tries: QaRunVideoTry[];
  entry: QaRunVideoEntry | undefined;
  cases: QaRunVideoCaseItem[];
  finished: boolean;
  at: { runId: string; caseId: string | null };
  onTry: (runId: string) => void;
  reload: (runId: string) => Promise<QaRunVideo>;
  onClose: () => void;
}) {
  useEffect(allowRotation, []);
  const shown = qaRunVideoScreen(entry, finished);
  return (
    <Modal
      visible
      animationType="fade"
      supportedOrientations={['portrait', 'landscape']}
      onRequestClose={onClose}
    >
      <SafeAreaView
        style={styles.dialog}
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        testID="qa-video-dialog"
      >
        <View style={styles.header}>
          <Text
            style={styles.title}
            numberOfLines={2}
            maxFontSizeMultiplier={1.6}
            accessibilityRole="header"
          >
            {`${TEXT.title} · ${title}`}
          </Text>
          {tries.length > 1
            ? tries.map(({ runId, label }) => {
                const selected = runId === at.runId;
                return (
                  <TouchableOpacity
                    key={runId}
                    onPress={() => {
                      if (!selected) onTry(runId);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={[styles.choice, selected && styles.choiceOn]}
                    testID="qa-video-try"
                  >
                    <Text style={styles.choiceText} maxFontSizeMultiplier={1.6}>
                      {label}
                    </Text>
                  </TouchableOpacity>
                );
              })
            : null}
          <TouchableOpacity
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={TEXT.close}
            style={styles.close}
            testID="qa-video-close"
          >
            <AppIcon name="close" size={24} color={colors.gray300} />
          </TouchableOpacity>
        </View>
        {shown.kind === 'play' ? (
          <QaRunVideoPlayer
            key={at.runId}
            video={shown.video}
            cases={cases}
            startCaseId={at.caseId}
            reload={reload}
          />
        ) : (
          <View style={styles.message}>
            {shown.kind === 'busy' ? <ActivityIndicator color={colors.gray300} /> : null}
            <Text
              style={styles.messageText}
              accessibilityLiveRegion="polite"
              testID="qa-video-message"
            >
              {shown.text}
            </Text>
            {shown.kind === 'failed' ? (
              <TouchableOpacity
                onPress={() => void reload(at.runId).catch(() => {})}
                accessibilityRole="button"
                style={styles.watch}
                testID="qa-video-reload"
              >
                <Text style={styles.watchText}>{TEXT.retry}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  controls: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  watch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
  },
  watchText: { fontSize: 13, color: colors.gray200, flexShrink: 1 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
  statusText: { fontSize: 12, lineHeight: 17, color: colors.gray400, flexShrink: 1 },
  links: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 16, paddingLeft: 34 },
  link: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44, paddingRight: 8 },
  linkText: { fontSize: 12, color: colors.gray300, textDecorationLine: 'underline' },
  dialog: { flex: 1, backgroundColor: colors.gray950 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  title: { flex: 1, fontSize: 14, fontWeight: '600', color: colors.gray100 },
  choice: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 8 },
  choiceOn: { backgroundColor: colors.gray700 },
  choiceText: { fontSize: 13, color: colors.gray200 },
  close: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  message: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  messageText: { fontSize: 14, lineHeight: 20, color: colors.gray300, textAlign: 'center' },
});
