import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import { Circle, Globe, KeyRound, RotateCw, Square, Wand2, X } from 'lucide-react-native';
import MobileRoutineDialog from './MobileRoutineDialog';
import { colors } from '../theme/colors';
import { getBrowserWsUrl, getServerBaseUrl, serverAssetSource } from '../utils/config';
import { chromeConnectHubUrl, chromeConnectSteps } from '@shared/utils/chromeConnect';
import {
  BROWSER_LOGIN_BANNER_HINT,
  BROWSER_LOGIN_USE_CHROME_HINT,
  BROWSER_LOGIN_USE_CHROME_LABEL,
  browserLoginUseChromeEnabled,
  BROWSER_PANE_WAITING_HINT,
  browserLoginBannerTitle,
  browserPaneStatusLabel,
  browserPaneFrameSrc,
  browserPaneHasUrlBar,
  browserPaneStateKeepsFrame,
  browserPaneSurfaceBadge,
  fitFrameInBox,
  mapPointerToViewport,
  normalizeUrlBarInput,
  parseBrowserPaneLoginRequest,
  parseBrowserPaneFrameMime,
  parseBrowserPaneSurface,
  type BrowserLoginAnswerFrame,
  type BrowserPaneFrame,
  type BrowserPaneLoginRequest,
  type BrowserPaneStatus,
  type BrowserPaneSurface,
  type BrowserPaneViewport,
} from '@shared/utils/browserPaneInput';
import {
  BROWSER_PANE_RECORDING_IDLE,
  browserPaneRecordingSavedNotice,
  browserPaneSavedRecordingId,
  formatRecordingRemaining,
  parseBrowserPaneRecording,
  type BrowserPaneRecording,
} from '@shared/utils/browserPaneRecording';

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 10000];

/**
 * Mobile twin of the web `SessionBrowserPane`: a live JPEG feed of whichever
 * Chromium the agent is driving (public-web or preview) over
 * `/api/sessions/:id/browser/ws`, with tap → click, a text field → typed
 * input, and a URL bar. Distinct from the iframe preview: this is the agent's
 * Playwright session, so you can watch it verify the running app.
 */
export default function MobileBrowserPane({
  sessionId,
  onClose,
  desktopOwnerLabel,
}: {
  sessionId: string;
  onClose?: () => void;
  /** Whose desktop this is (organization agent chats); shown on the desktop surface. */
  desktopOwnerLabel?: string;
}) {
  const socketRef = useRef<WebSocket | null>(null);
  const connectRef = useRef<() => void>(() => {});
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const intentionalCloseRef = useRef(false);
  const attachedRef = useRef(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [status, setStatus] = useState<BrowserPaneStatus>('connecting');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [frame, setFrame] = useState<BrowserPaneFrame | null>(null);
  const [viewport, setViewport] = useState<BrowserPaneViewport | null>(null);
  const [surface, setSurface] = useState<BrowserPaneSurface | null>(null);
  // The socket handler's view of the current surface (state is stale in its closure).
  const surfaceRef = useRef<BrowserPaneSurface | null>(null);
  const [pageUrl, setPageUrl] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [urlDirty, setUrlDirty] = useState(false);
  const [typed, setTyped] = useState('');
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [loginRequest, setLoginRequest] = useState<BrowserPaneLoginRequest | null>(null);
  const [loginAnswering, setLoginAnswering] = useState(false);
  const [recording, setRecording] = useState<BrowserPaneRecording>(BROWSER_PANE_RECORDING_IDLE);
  const [recordingPending, setRecordingPending] = useState(false);
  // The last recording saved from this pane, offered to Make routine.
  const [savedRecordingId, setSavedRecordingId] = useState<string | null>(null);
  const [routineOpen, setRoutineOpen] = useState(false);
  const [clock, setClock] = useState(() => Date.now());

  const showNotice = useCallback((text: string, ms = 2500) => {
    setNotice(text);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(''), ms);
  }, []);

  useEffect(() => {
    if (!recording.active) return undefined;
    setClock(Date.now());
    const t = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(t);
  }, [recording.active]);

  const sendFrame = useCallback((payload: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== 1 || !attachedRef.current) return false;
    socket.send(JSON.stringify(payload));
    return true;
  }, []);

  const scheduleReconnect = useCallback(() => {
    if (intentionalCloseRef.current || reconnectTimerRef.current) return;
    setStatus('connecting');
    const attempt = reconnectAttemptRef.current;
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttemptRef.current += 1;
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      connectRef.current();
    }, delay);
  }, []);

  useEffect(() => {
    intentionalCloseRef.current = false;
    attachedRef.current = false;
    reconnectAttemptRef.current = 0;
    setStatus('connecting');
    setError('');
    setFrame(null);
    setViewport(null);
    setSurface(null);
    surfaceRef.current = null;
    setPageUrl(null);
    setUrlDirty(false);
    // Nothing from the previous session's surface may linger on this one.
    setLoginRequest(null);
    setSavedRecordingId(null);
    setNotice('');

    const connect = () => {
      if (intentionalCloseRef.current || socketRef.current) return;
      const url = getBrowserWsUrl(sessionId);
      if (!url) {
        setStatus('error');
        setError('No server configured');
        return;
      }
      const socket = new WebSocket(url);
      socketRef.current = socket;

      socket.onopen = () => {
        if (socketRef.current !== socket) return;
        attachedRef.current = true;
        setError('');
        // The server re-sends an open sign-in request and an active recording on attach.
        setLoginRequest(null);
        setRecording(BROWSER_PANE_RECORDING_IDLE);
        setRecordingPending(false);
        socket.send(JSON.stringify({ type: 'attach', maxWidth: 900, maxHeight: 700, quality: 50 }));
      };

      socket.onmessage = (event) => {
        if (socketRef.current !== socket) return;
        let msg: any;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          setStatus('error');
          setError('The browser server sent an invalid frame');
          return;
        }
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'state') {
          reconnectAttemptRef.current = 0;
          setStatus(msg.status);
          setViewport(msg.viewport ?? null);
          const nextSurface = parseBrowserPaneSurface(msg.surface);
          if (!browserPaneStateKeepsFrame(surfaceRef.current, msg.status, nextSurface)) {
            setFrame(null);
          }
          surfaceRef.current = nextSurface;
          setSurface(nextSurface);
          setPageUrl(msg.url ?? null);
        } else if (msg.type === 'frame') {
          setStatus('live');
          setFrame({
            data: msg.data,
            mime: parseBrowserPaneFrameMime(msg.mime),
            width: msg.width,
            height: msg.height,
            viewportWidth: msg.viewportWidth,
            viewportHeight: msg.viewportHeight,
            url: typeof msg.url === 'string' ? msg.url : null,
          });
          if (msg.viewportWidth && msg.viewportHeight) {
            setViewport({ width: msg.viewportWidth, height: msg.viewportHeight });
          }
          if (typeof msg.url === 'string') setPageUrl(msg.url);
        } else if (msg.type === 'input_result') {
          if (msg.ok === false) showNotice(msg.message || 'Input was not accepted');
        } else if (msg.type === 'navigated') {
          if (msg.ok) {
            setUrlDirty(false);
            if (typeof msg.url === 'string') setPageUrl(msg.url);
          } else {
            showNotice(msg.message || 'Navigation refused');
          }
        } else if (msg.type === 'login_request') {
          setLoginRequest(parseBrowserPaneLoginRequest(msg.request));
          setLoginAnswering(false);
        } else if (msg.type === 'login_result') {
          setLoginAnswering(false);
          if (msg.ok) setLoginRequest(null);
          else showNotice(msg.message || 'That sign-in request is no longer open');
        } else if (msg.type === 'recording') {
          setRecording(parseBrowserPaneRecording(msg.state));
          setRecordingPending(false);
        } else if (msg.type === 'recording_saved') {
          setRecordingPending(false);
          setSavedRecordingId(browserPaneSavedRecordingId(msg));
          showNotice(browserPaneRecordingSavedNotice(msg), 6000);
        } else if (msg.type === 'recording_error') {
          setRecordingPending(false);
          showNotice(msg.message || 'Recording failed', 6000);
        } else if (msg.type === 'error') {
          setStatus('error');
          setError(msg.message || 'Browser connection failed');
        }
      };

      socket.onclose = () => {
        if (socketRef.current !== socket) return;
        socketRef.current = null;
        attachedRef.current = false;
        if (!intentionalCloseRef.current) scheduleReconnect();
      };
      socket.onerror = () => {
        /* onclose follows */
      };
    };

    connectRef.current = connect;
    connect();

    return () => {
      intentionalCloseRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      const socket = socketRef.current;
      socketRef.current = null;
      attachedRef.current = false;
      socket?.close();
    };
  }, [sessionId, scheduleReconnect, showNotice]);

  useEffect(() => {
    if (!urlDirty) setUrlInput(pageUrl ?? '');
  }, [pageUrl, urlDirty]);

  const answerLogin = (kind: BrowserLoginAnswerFrame) => {
    if (!loginRequest) return;
    if (!sendFrame({ type: kind, requestId: loginRequest.requestId })) {
      showNotice('Not connected');
      return;
    }
    setLoginAnswering(true);
  };

  const reconnectNow = useCallback(() => {
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    reconnectAttemptRef.current = 0;
    const socket = socketRef.current;
    socketRef.current = null;
    intentionalCloseRef.current = false;
    socket?.close();
    connectRef.current();
  }, []);

  const rendered = fitFrameInBox(frame, box);
  const inputViewport: BrowserPaneViewport | null =
    viewport ?? (frame ? { width: frame.viewportWidth, height: frame.viewportHeight } : null);

  const onTap = (ev: GestureResponderEvent) => {
    const { locationX, locationY } = ev.nativeEvent;
    const p = mapPointerToViewport({ x: locationX, y: locationY }, rendered, inputViewport);
    if (!p) return;
    sendFrame({ type: 'input', input: { kind: 'mouse', type: 'click', ...p } });
  };

  const submitUrl = () => {
    const url = normalizeUrlBarInput(urlInput);
    if (!url) return;
    if (!sendFrame({ type: 'navigate', url })) showNotice('Not connected');
  };

  const sendTyped = () => {
    if (!typed) return;
    if (sendFrame({ type: 'input', input: { kind: 'text', text: typed } })) setTyped('');
    else showNotice('Not connected');
  };

  const sendKey = (key: string) => {
    sendFrame({ type: 'input', input: { kind: 'key', type: 'press', key } });
  };

  const toggleRecording = () => {
    if (!sendFrame({ type: recording.active ? 'record_stop' : 'record_start' })) {
      showNotice('Not connected');
      return;
    }
    setRecordingPending(true);
  };

  const live = status === 'live';
  const canRecord = live && browserPaneHasUrlBar(surface);
  const surfaceBadge = browserPaneSurfaceBadge(surface);
  // The desktop is view-only on mobile: taps and typing go through the web pane.
  const viewOnly = surface === 'desktop';

  return (
    <View style={styles.container} testID="mobile-browser-pane">
      {routineOpen && savedRecordingId ? (
        <MobileRoutineDialog
          sessionId={sessionId}
          artifactId={savedRecordingId}
          onClose={() => setRoutineOpen(false)}
        />
      ) : null}
      <View style={styles.header}>
        <Globe size={15} color={colors.sky400} />
        <Text style={styles.title}>Agent browser</Text>
        {surfaceBadge ? (
          <Text style={styles.badge} testID="mobile-browser-surface">
            {surfaceBadge}
          </Text>
        ) : null}
        <Text style={styles.status} testID="mobile-browser-status">
          {browserPaneStatusLabel(status)}
        </Text>
        {recording.active ? (
          <TouchableOpacity
            onPress={toggleRecording}
            disabled={recordingPending}
            style={[styles.recordBtn, styles.recordStop]}
            accessibilityLabel="Stop recording"
            testID="mobile-browser-record-stop"
          >
            <Square size={9} color={colors.rose400} fill={colors.rose400} />
            <Text style={styles.recordText} testID="mobile-browser-record-remaining">
              Stop {formatRecordingRemaining(recording, clock)}
            </Text>
          </TouchableOpacity>
        ) : canRecord ? (
          <TouchableOpacity
            onPress={toggleRecording}
            disabled={recordingPending}
            style={styles.recordBtn}
            accessibilityLabel="Record a demo"
            testID="mobile-browser-record"
          >
            <Circle size={9} color={colors.rose400} fill={colors.rose400} />
            <Text style={styles.recordText}>Record</Text>
          </TouchableOpacity>
        ) : null}
        {savedRecordingId && !recording.active ? (
          <TouchableOpacity
            onPress={() => setRoutineOpen(true)}
            style={styles.recordBtn}
            accessibilityLabel="Make routine from the last recording"
            testID="mobile-browser-make-routine"
          >
            <Wand2 size={10} color={colors.sky300} />
            <Text style={styles.recordText}>Routine</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity onPress={reconnectNow} accessibilityLabel="Reconnect agent browser">
          <RotateCw size={15} color={colors.gray400} />
        </TouchableOpacity>
        <TouchableOpacity onPress={onClose} accessibilityLabel="Close agent browser">
          <X size={16} color={colors.gray400} />
        </TouchableOpacity>
      </View>
      {viewOnly && desktopOwnerLabel ? (
        <Text style={styles.owner} numberOfLines={1} testID="mobile-browser-desktop-owner">
          {desktopOwnerLabel}
        </Text>
      ) : null}
      {browserPaneHasUrlBar(surface) ? (
        <View style={styles.urlRow}>
          <TextInput
            style={styles.urlInput}
            value={urlInput}
            onChangeText={(t) => {
              setUrlInput(t);
              setUrlDirty(true);
            }}
            onSubmitEditing={submitUrl}
            editable={live}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder={
              live
                ? surface === 'preview'
                  ? 'Enter a preview URL'
                  : 'Enter a public URL'
                : 'No page yet'
            }
            placeholderTextColor={colors.gray600}
            accessibilityLabel="Agent browser URL"
            testID="mobile-browser-url"
          />
          <TouchableOpacity
            onPress={submitUrl}
            disabled={!live}
            style={[styles.goButton, !live && styles.disabled]}
            accessibilityLabel="Go"
          >
            <Text style={styles.goText}>Go</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {loginRequest ? (
        <View style={styles.loginBanner} testID="mobile-browser-login-banner">
          <View style={styles.loginTitleRow}>
            <KeyRound size={13} color={colors.amber400} />
            <Text style={styles.loginTitle} numberOfLines={2}>
              {browserLoginBannerTitle(loginRequest)}
            </Text>
          </View>
          {loginRequest.reason ? <Text style={styles.loginText}>{loginRequest.reason}</Text> : null}
          <Text style={styles.loginHint}>{BROWSER_LOGIN_BANNER_HINT}</Text>
          <View style={styles.loginButtons}>
            <TouchableOpacity
              onPress={() => answerLogin('login_done')}
              disabled={loginAnswering}
              style={[styles.loginDone, loginAnswering && styles.disabled]}
              accessibilityLabel="Done signing in"
              testID="mobile-browser-login-done"
            >
              <Text style={styles.loginDoneText}>Done</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => answerLogin('login_cancel')}
              disabled={loginAnswering}
              style={[styles.key, loginAnswering && styles.disabled]}
              accessibilityLabel="Cancel sign-in"
              testID="mobile-browser-login-cancel"
            >
              <Text style={styles.keyText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => answerLogin('login_use_chrome')}
              disabled={!browserLoginUseChromeEnabled(loginRequest, loginAnswering)}
              style={[
                styles.key,
                !browserLoginUseChromeEnabled(loginRequest, loginAnswering) && styles.disabled,
              ]}
              accessibilityLabel={BROWSER_LOGIN_USE_CHROME_LABEL}
              testID="mobile-browser-login-use-chrome"
            >
              <Text style={styles.keyText}>{BROWSER_LOGIN_USE_CHROME_LABEL}</Text>
            </TouchableOpacity>
          </View>
          {loginRequest.chromeConnected ? null : (
            <View testID="mobile-browser-login-use-chrome-hint">
              <Text style={styles.loginHint}>{BROWSER_LOGIN_USE_CHROME_HINT}</Text>
              {chromeConnectSteps(chromeConnectHubUrl(null, getServerBaseUrl() || 'this Hub')).map(
                (step, i) => (
                  <Text key={step} style={styles.loginHint}>
                    {`${i + 1}. ${step}`}
                  </Text>
                ),
              )}
            </View>
          )}
        </View>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {notice ? (
        <Text style={styles.notice} testID="mobile-browser-notice">
          {notice}
        </Text>
      ) : null}
      <View
        style={styles.viewport}
        onLayout={(e: LayoutChangeEvent) => {
          const { width, height } = e.nativeEvent.layout;
          setBox({ width: Math.floor(width), height: Math.floor(height) });
        }}
      >
        {live && frame && rendered.width > 0 && viewOnly ? (
          <Image
            source={serverAssetSource(browserPaneFrameSrc(frame))}
            style={{ width: rendered.width, height: rendered.height }}
            resizeMode="contain"
            accessibilityLabel="Live view of the agent's desktop"
            testID="mobile-browser-frame"
          />
        ) : live && frame && rendered.width > 0 ? (
          <Pressable
            onPress={onTap}
            accessibilityLabel="Agent browser viewport — tap to click"
            testID="mobile-browser-frame"
          >
            <Image
              source={serverAssetSource(browserPaneFrameSrc(frame))}
              style={{ width: rendered.width, height: rendered.height }}
              resizeMode="contain"
            />
          </Pressable>
        ) : (
          <View style={styles.placeholder}>
            <Globe size={22} color={colors.gray700} />
            <Text style={styles.placeholderText}>{browserPaneStatusLabel(status)}</Text>
            {status === 'waiting' ? (
              <Text style={styles.placeholderHint}>{BROWSER_PANE_WAITING_HINT}</Text>
            ) : null}
          </View>
        )}
      </View>
      {viewOnly ? (
        <Text style={styles.notice} testID="mobile-browser-view-only">
          View only. Use Agent Hub on the web to take over the desktop.
        </Text>
      ) : (
        <View style={styles.inputRow}>
          <TextInput
            style={styles.typeInput}
            value={typed}
            onChangeText={setTyped}
            onSubmitEditing={sendTyped}
            editable={live}
            secureTextEntry={!!loginRequest}
            placeholder={
              loginRequest
                ? 'Type here (hidden while signing in)…'
                : "Type into the agent's browser…"
            }
            placeholderTextColor={colors.gray600}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Text to type into the agent browser"
            testID="mobile-browser-type"
          />
          <TouchableOpacity
            onPress={sendTyped}
            disabled={!live}
            style={[styles.key, !live && styles.disabled]}
            accessibilityLabel="Send text"
          >
            <Text style={styles.keyText}>Send</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => sendKey('Enter')}
            disabled={!live}
            style={[styles.key, !live && styles.disabled]}
            accessibilityLabel="Send Enter"
          >
            <Text style={styles.keyText}>⏎</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => sendKey('Tab')}
            disabled={!live}
            style={[styles.key, !live && styles.disabled]}
            accessibilityLabel="Send Tab"
          >
            <Text style={styles.keyText}>Tab</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    height: 420,
    backgroundColor: colors.gray950,
    borderTopWidth: 1,
    borderColor: colors.gray800,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.gray900,
  },
  title: { color: colors.gray100, fontSize: 13, fontWeight: '600' },
  badge: {
    color: colors.sky300,
    fontSize: 9,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  status: { flex: 1, color: colors.gray500, fontSize: 11 },
  owner: { color: colors.gray400, fontSize: 11, paddingHorizontal: 10, paddingVertical: 4 },
  recordBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  recordStop: { borderColor: colors.rose400, backgroundColor: colors.red900_50 },
  recordText: { color: colors.gray200, fontSize: 11 },
  urlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: colors.gray900,
  },
  urlInput: {
    flex: 1,
    color: colors.gray200,
    fontSize: 12,
    fontFamily: 'monospace',
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 5,
    backgroundColor: colors.gray950,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  goButton: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 5,
    backgroundColor: colors.gray800,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  goText: { color: colors.sky300, fontSize: 11, fontWeight: '600' },
  disabled: { opacity: 0.5 },
  error: {
    color: colors.red400,
    backgroundColor: colors.red900_50,
    fontSize: 11,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  notice: {
    color: colors.amber400,
    backgroundColor: colors.amber900_40,
    fontSize: 11,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  viewport: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#000',
  },
  placeholder: { alignItems: 'center', gap: 6, paddingHorizontal: 20 },
  placeholderText: { color: colors.gray500, fontSize: 12, textAlign: 'center' },
  placeholderHint: { color: colors.gray600, fontSize: 11, textAlign: 'center' },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: colors.gray900,
  },
  typeInput: {
    flex: 1,
    color: colors.gray200,
    fontSize: 12,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 5,
    backgroundColor: colors.gray950,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  key: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 5,
    backgroundColor: colors.gray800,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  keyText: { color: colors.gray200, fontSize: 11, fontFamily: 'monospace' },
  loginBanner: {
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.amber900_40,
  },
  loginTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  loginTitle: { flex: 1, color: colors.amber400, fontSize: 12, fontWeight: '600' },
  loginText: { color: colors.gray200, fontSize: 11 },
  loginHint: { color: colors.gray400, fontSize: 11 },
  loginButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 },
  loginDone: {
    borderWidth: 1,
    borderColor: colors.emerald600,
    borderRadius: 5,
    backgroundColor: colors.emerald700,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  loginDoneText: { color: '#fff', fontSize: 11, fontWeight: '600' },
});
