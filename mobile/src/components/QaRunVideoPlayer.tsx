/**
 * Plays the video of a QA run. The shared controller runs here and drives two
 * video elements in a web view (`../utils/qaVideoFrame`).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { WebView } from 'react-native-webview';
import {
  formatQaVideoTime,
  parseQaRunVideoPrefs,
  QA_RUN_VIDEO_DEFAULT_PREFS,
  QA_RUN_VIDEO_PREFS_KEY,
  QA_RUN_VIDEO_SPEEDS,
  QA_RUN_VIDEO_TEXT as TEXT,
  QA_VIDEO_SEEK_STEP_MS,
  QA_VIDEO_SKIPPED_NOTE_MS,
  qaVideoCaseAt,
  qaVideoCaseStart,
  qaVideoSkippedText,
  type QaRunVideo,
  type QaRunVideoCaseItem,
  type QaRunVideoPrefs,
} from '@shared/utils/qaRunVideo';
import {
  createQaVideoPlayer,
  type QaVideoPlayer,
  type QaVideoPlayerState,
} from '@shared/utils/qaRunVideoPlayer';
import { useAppActive } from '../hooks/useAppActive';
import { colors } from '../theme/colors';
import { getServerBaseUrl } from '../utils/config';
import { clearQaVideoFiles, qaVideoPartUrl, shareQaVideoPart } from '../utils/qaVideoFile';
import { buildQaVideoPage, createQaVideoFrame, isQaVideoPage } from '../utils/qaVideoFrame';
import { formatInjectedBytes } from '../utils/sessionExtras';
import AppIcon from './AppIcon';
import { QA_TONE_COLOR, QaToneIcon } from './QaTone';

/** Waiting this long without a picture is worth saying something about. */
const SLOW_MS = 15_000;
const SLOW_TEXT = 'The video has not started yet. You can keep waiting, try again, or download it.';
const TAP_TEXT = 'Tap the picture to play';
const AWAKE_TAG = 'qa-run-video';
/** Large text stops growing here in the controls, or they would push the picture away. */
const MAX_FONT = 1.6;

/** Speed and skipping, kept on the device. */
function usePrefs(): [QaRunVideoPrefs, (patch: Partial<QaRunVideoPrefs>) => void] {
  const [prefs, setPrefs] = useState(QA_RUN_VIDEO_DEFAULT_PREFS);
  const changed = useRef(false);
  useEffect(() => {
    AsyncStorage.getItem(QA_RUN_VIDEO_PREFS_KEY)
      .then((raw) => {
        if (!changed.current) setPrefs(parseQaRunVideoPrefs(raw));
      })
      .catch(() => {});
  }, []);
  const change = (patch: Partial<QaRunVideoPrefs>) => {
    changed.current = true;
    const next = { ...prefs, ...patch };
    setPrefs(next);
    AsyncStorage.setItem(QA_RUN_VIDEO_PREFS_KEY, JSON.stringify(next)).catch(() => {});
  };
  return [prefs, change];
}

export default function QaRunVideoPlayer({
  video,
  cases,
  startCaseId,
  reload,
}: {
  video: QaRunVideo;
  cases: QaRunVideoCaseItem[];
  startCaseId: string | null;
  reload: (runId: string) => Promise<QaRunVideo>;
}) {
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const active = useAppActive();
  const webView = useRef<React.ComponentRef<typeof WebView>>(null);
  const player = useRef<QaVideoPlayer | null>(null);
  const [prefs, changePrefs] = usePrefs();
  const [caseId, setCaseId] = useState(startCaseId);
  // The controller keeps the video it was made with and asks for new links itself.
  const [first] = useState(video);
  /** A new `id` loads the page again, for instance after the system ended its process. */
  const [page, setPage] = useState(() => ({
    id: 0,
    atMs: startCaseId ? (qaVideoCaseStart(video, startCaseId) ?? 0) : 0,
    play: false,
  }));
  const [state, setState] = useState<QaVideoPlayerState | null>(null);
  const [playable, setPlayable] = useState(true);
  const [needsTap, setNeedsTap] = useState(false);

  const timeMs = state?.timeMs ?? page.atMs;
  const now = useRef(timeMs);
  now.current = timeMs;
  const restart = useCallback(
    (play: boolean) => setPage(({ id }) => ({ id: id + 1, atMs: now.current, play })),
    [],
  );
  const toggle = useCallback(() => player.current?.toggle(), []);

  const source = useMemo(() => ({ uri: buildQaVideoPage(getServerBaseUrl()) }), []);
  const frame = useMemo(
    () =>
      createQaVideoFrame({
        inject: (script) => webView.current?.injectJavaScript(script),
        ready: setPlayable,
        tap: toggle,
        refused: () => setNeedsTap(true),
        lost: () => restart(false),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new page gets a new frame
    [page.id, toggle, restart],
  );
  const prefsNow = useRef(prefs);
  prefsNow.current = prefs;
  useEffect(() => {
    const created = createQaVideoPlayer({
      video: first,
      elements: frame.elements,
      prefs: prefsNow.current,
      startAtMs: page.atMs,
      refresh: () => reload(first.runId),
      resolveUrl: qaVideoPartUrl,
      onChange: setState,
    });
    player.current = created;
    setState(null);
    setNeedsTap(false);
    if (page.play) created.play();
    return () => {
      player.current = null;
      created.destroy();
    };
  }, [frame, page, first, reload]);

  useEffect(() => player.current?.setPrefs(prefs), [prefs]);
  useEffect(() => {
    if (!active) player.current?.pause();
  }, [active]);
  useEffect(() => void clearQaVideoFiles().catch(() => {}), []);

  const playing = state?.playing ?? false;
  const slot = state?.started ? state.slot : -1;
  useEffect(() => frame.show(slot), [frame, slot]);
  useEffect(() => {
    if (!playing) return undefined;
    setNeedsTap(false);
    // The video has no sound, so the phone would lock itself while it plays.
    activateKeepAwakeAsync(AWAKE_TAG).catch(() => {});
    return () => void deactivateKeepAwake(AWAKE_TAG).catch(() => {});
  }, [playing]);

  const waiting = playing && !!state?.waiting;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waiting, page]);

  const skip = state?.skipped ?? null;
  const [skipped, setSkipped] = useState<string | null>(null);
  useEffect(() => {
    if (!skip) return undefined;
    setSkipped(qaVideoSkippedText(skip.ms));
    const timer = setTimeout(() => setSkipped(null), QA_VIDEO_SKIPPED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [skip]);

  const current = qaVideoCaseAt(video, timeMs, caseId);
  const problem = !playable
    ? TEXT.unsupportedDevice
    : state?.failed
      ? TEXT.loadFailed
      : slow
        ? SLOW_TEXT
        : null;

  return (
    <View style={[styles.root, landscape && styles.rootWide]} testID="qa-video-player">
      <View style={landscape ? styles.mainWide : null}>
        <View style={landscape ? styles.pictureWide : styles.picture}>
          <WebView
            key={page.id}
            ref={webView}
            source={source}
            onMessage={(e) => frame.receive(e.nativeEvent.data)}
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={({ url }) => isQaVideoPage(url)}
            onContentProcessDidTerminate={() => restart(false)}
            onRenderProcessGone={() => restart(false)}
            setSupportMultipleWindows={false}
            allowsInlineMediaPlayback
            allowsFullscreenVideo={false}
            allowsPictureInPictureMediaPlayback={false}
            mediaPlaybackRequiresUserAction={false}
            domStorageEnabled={false}
            scrollEnabled={false}
            bounces={false}
            // The controls below say all of it to a screen reader.
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.web}
            testID="qa-video-webview"
          />
          {/* Taps go through to the page: there they count as a wish to play. */}
          <View style={styles.over} pointerEvents="none" accessibilityElementsHidden>
            {playable && !playing && !problem ? (
              <View style={styles.bigPlay} importantForAccessibility="no-hide-descendants">
                <AppIcon name="play" size={30} color={colors.white} />
              </View>
            ) : null}
            {waiting && !problem ? <ActivityIndicator size="large" color={colors.white} /> : null}
          </View>
          {skipped || (needsTap && !playing) ? (
            <View style={styles.note} pointerEvents="none">
              <Text
                style={styles.noteText}
                maxFontSizeMultiplier={MAX_FONT}
                accessibilityLiveRegion="polite"
                testID="qa-video-note"
              >
                {needsTap && !playing ? TAP_TEXT : skipped}
              </Text>
            </View>
          ) : null}
          {problem ? (
            <View style={styles.problem} pointerEvents="box-none" testID="qa-video-problem">
              <Text
                style={styles.problemText}
                accessibilityRole="alert"
                maxFontSizeMultiplier={MAX_FONT}
              >
                {problem}
              </Text>
              {playable ? (
                <TouchableOpacity
                  onPress={() => (state?.failed ? toggle() : restart(true))}
                  accessibilityRole="button"
                  style={styles.retry}
                  testID="qa-video-retry"
                >
                  <Text style={styles.problemText} maxFontSizeMultiplier={MAX_FONT}>
                    {TEXT.retry}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}
        </View>

        {playable ? (
          <View style={styles.controls}>
            <Timeline
              video={video}
              cases={cases}
              current={current}
              timeMs={timeMs}
              onSeek={(ms) => player.current?.seek(ms)}
            />
            <View style={styles.buttons}>
              <TouchableOpacity
                onPress={toggle}
                accessibilityRole="button"
                accessibilityLabel={playing ? TEXT.pause : TEXT.play}
                style={styles.play}
                testID="qa-video-play"
              >
                <AppIcon name={playing ? 'pause' : 'play'} size={20} color={colors.white} />
              </TouchableOpacity>
              <Text style={styles.time} maxFontSizeMultiplier={MAX_FONT} testID="qa-video-time">
                {`${formatQaVideoTime(timeMs)} / ${formatQaVideoTime(video.durationMs)}`}
              </Text>
              <View style={styles.speeds}>
                {QA_RUN_VIDEO_SPEEDS.map((speed) => {
                  const selected = prefs.speed === speed;
                  return (
                    <TouchableOpacity
                      key={speed}
                      onPress={() => changePrefs({ speed })}
                      accessibilityRole="button"
                      accessibilityLabel={`${TEXT.speed} ${speed}x`}
                      accessibilityState={{ selected }}
                      style={[styles.speed, selected && styles.speedOn]}
                      testID={`qa-video-speed-${speed}`}
                    >
                      <Text style={styles.label} maxFontSizeMultiplier={MAX_FONT}>
                        {`${speed}x`}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              <View style={styles.skip}>
                <Text style={styles.label} maxFontSizeMultiplier={MAX_FONT}>
                  {TEXT.skipPauses}
                </Text>
                <Switch
                  value={prefs.skipPauses}
                  onValueChange={(skipPauses) => changePrefs({ skipPauses })}
                  accessibilityLabel={TEXT.skipPauses}
                  accessibilityHint={TEXT.skipPausesHint}
                  testID="qa-video-skip"
                />
              </View>
            </View>
          </View>
        ) : null}
      </View>

      <ScrollView
        style={landscape ? styles.sideWide : styles.side}
        contentContainerStyle={styles.sideContent}
      >
        {video.reason ? <Text style={styles.reason}>{video.reason}</Text> : null}
        <Downloads video={video} reload={reload} />
        {cases.length > 0 ? (
          <Text style={styles.heading} accessibilityRole="header">
            {TEXT.cases}
          </Text>
        ) : null}
        {cases.map((c) => {
          const start = qaVideoCaseStart(video, c.caseId);
          const disabled = start === null || !playable;
          return (
            <TouchableOpacity
              key={c.caseId}
              disabled={disabled}
              onPress={() => {
                setCaseId(c.caseId);
                player.current?.jumpToCase(c.caseId);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: c.caseId === current, disabled }}
              style={[styles.case, c.caseId === current && styles.caseOn]}
              testID="qa-video-case"
            >
              <QaToneIcon tone={c.tone} />
              <View style={styles.caseText}>
                <Text style={styles.caseTitle}>{c.title}</Text>
                <Text style={[styles.caseResult, { color: QA_TONE_COLOR[c.tone] }]}>
                  {c.result.charAt(0).toUpperCase() + c.result.slice(1)}
                </Text>
              </View>
              <Text style={styles.caseTime}>
                {start === null ? TEXT.notRecorded : formatQaVideoTime(start)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>
    </View>
  );
}

function Timeline({
  video,
  cases,
  current,
  timeMs,
  onSeek,
}: {
  video: QaRunVideo;
  cases: QaRunVideoCaseItem[];
  current: string | null;
  timeMs: number;
  onSeek: (ms: number) => void;
}) {
  const [width, setWidth] = useState(0);
  /** Where the finger is; the video goes there when it lets go. */
  const [dragMs, setDragMs] = useState<number | null>(null);
  const grab = useRef(0);
  const total = Math.max(1, video.durationMs);
  const shownMs = dragMs ?? timeMs;
  const percent = (ms: number) => `${(Math.min(Math.max(0, ms), total) / total) * 100}%` as const;
  const span = (r: { startMs: number; endMs: number }) => ({
    left: percent(r.startMs),
    width: percent(r.endMs - r.startMs),
  });
  const msAt = (x: number) => (width > 0 ? (Math.min(Math.max(0, x), width) / width) * total : 0);
  const title = cases.find((c) => c.caseId === current)?.title;
  const text = `${formatQaVideoTime(shownMs)} / ${formatQaVideoTime(video.durationMs)}`;
  return (
    <View
      style={styles.timeline}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={({ nativeEvent: { locationX, pageX } }) => {
        grab.current = pageX - locationX;
        setDragMs(msAt(locationX));
      }}
      onResponderMove={({ nativeEvent: { pageX } }) => setDragMs(msAt(pageX - grab.current))}
      onResponderRelease={({ nativeEvent: { pageX } }) => {
        setDragMs(null);
        onSeek(msAt(pageX - grab.current));
      }}
      onResponderTerminate={() => setDragMs(null)}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={TEXT.timeline}
      accessibilityValue={{ text: title ? `${text}, ${title}` : text }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={({ nativeEvent: { actionName } }) =>
        onSeek(
          Math.min(
            Math.max(0, timeMs + QA_VIDEO_SEEK_STEP_MS * (actionName === 'decrement' ? -1 : 1)),
            video.durationMs,
          ),
        )
      }
      testID="qa-video-timeline"
    >
      <View style={styles.track} pointerEvents="none">
        {cases.flatMap((c) =>
          (video.cases.find((v) => v.caseId === c.caseId)?.ranges ?? []).map((r) => (
            <View
              key={`${c.caseId}-${r.startMs}`}
              style={[styles.marker, c.caseId === current && styles.markerOn, span(r)]}
            />
          )),
        )}
        {video.pauses.map((p) => (
          <View key={p.startMs} style={[styles.pauseMark, span(p)]} />
        ))}
      </View>
      <View style={[styles.thumb, { left: percent(shownMs) }]} pointerEvents="none" />
    </View>
  );
}

/** Each file, to save or to open in another app. */
function Downloads({
  video,
  reload,
}: {
  video: QaRunVideo;
  reload: (runId: string) => Promise<QaRunVideo>;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const several = video.parts.length > 1;

  const download = async (part: number) => {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(part);
    setError(null);
    try {
      await shareQaVideoPart(video, part, {
        refresh: () => reload(video.runId),
        signal: controller.signal,
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : 'The download failed.');
      }
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  };

  return (
    <View>
      {several ? <Text style={styles.files}>{TEXT.severalFiles(video.parts.length)}</Text> : null}
      <View style={styles.downloads}>
        {video.parts.map((p, i) => {
          const name = several ? TEXT.file(i + 1) : TEXT.download;
          return (
            <TouchableOpacity
              key={p.index}
              onPress={() => void download(i)}
              disabled={busy !== null}
              accessibilityRole="button"
              accessibilityLabel={several ? `${TEXT.download}, ${name}` : name}
              accessibilityState={{ busy: busy === i, disabled: busy !== null }}
              style={styles.download}
              testID="qa-video-download"
            >
              {busy === i ? (
                <ActivityIndicator size="small" color={colors.blue400} />
              ) : (
                <AppIcon name="download-outline" size={16} color={colors.blue400} />
              )}
              <Text style={styles.downloadText}>
                {`${name} (${formatInjectedBytes(p.sizeBytes)})`}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {error ? (
        <Text style={styles.reason} accessibilityRole="alert" testID="qa-video-download-error">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  rootWide: { flexDirection: 'row' },
  mainWide: { flex: 1 },
  picture: { width: '100%', aspectRatio: 16 / 9, backgroundColor: '#000' },
  pictureWide: { flex: 1, backgroundColor: '#000' },
  web: { flex: 1, backgroundColor: '#000' },
  over: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bigPlay: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.black60,
  },
  note: { position: 'absolute', top: 12, left: 12, right: 12, alignItems: 'center' },
  noteText: {
    fontSize: 12,
    color: colors.white,
    backgroundColor: 'rgba(0, 0, 0, 0.8)',
    borderRadius: 4,
    overflow: 'hidden',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  problem: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    padding: 16,
    backgroundColor: colors.black60,
  },
  problemText: { fontSize: 14, color: colors.white, textAlign: 'center' },
  retry: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.4)',
    borderRadius: 8,
  },
  controls: { paddingHorizontal: 12, paddingBottom: 4 },
  timeline: { height: 44, justifyContent: 'center' },
  track: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: colors.gray700,
  },
  marker: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    borderLeftWidth: 2,
    borderLeftColor: colors.gray950,
    backgroundColor: colors.gray500,
  },
  markerOn: { backgroundColor: colors.blue400 },
  pauseMark: { position: 'absolute', top: 0, bottom: 0, backgroundColor: 'rgba(0, 0, 0, 0.4)' },
  thumb: {
    position: 'absolute',
    top: 12,
    width: 6,
    height: 20,
    marginLeft: -3,
    borderRadius: 3,
    backgroundColor: colors.gray100,
  },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 12 },
  play: {
    width: 44,
    height: 44,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.blue600,
  },
  time: { fontSize: 13, color: colors.gray200, fontVariant: ['tabular-nums'] },
  speeds: { flexDirection: 'row' },
  speed: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  speedOn: { backgroundColor: colors.gray700 },
  skip: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  label: { fontSize: 13, color: colors.gray200 },
  side: { flex: 1, borderTopWidth: 1, borderTopColor: colors.gray800 },
  sideWide: { width: '32%', flexGrow: 0, borderLeftWidth: 1, borderLeftColor: colors.gray800 },
  sideContent: { paddingVertical: 8 },
  reason: { fontSize: 12, color: colors.amber400, paddingHorizontal: 12, paddingVertical: 4 },
  files: { fontSize: 12, color: colors.gray400, paddingHorizontal: 12 },
  downloads: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 12, columnGap: 16 },
  download: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  downloadText: { fontSize: 13, color: colors.blue400, flexShrink: 1 },
  heading: { fontSize: 12, color: colors.gray400, paddingHorizontal: 12, paddingVertical: 4 },
  case: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
  },
  caseOn: { backgroundColor: colors.gray800 },
  caseText: { flex: 1, minWidth: 0 },
  caseTitle: { fontSize: 13, lineHeight: 18, color: colors.gray200 },
  caseResult: { fontSize: 12, lineHeight: 17 },
  caseTime: { fontSize: 12, lineHeight: 18, color: colors.gray400, fontVariant: ['tabular-nums'] },
});
