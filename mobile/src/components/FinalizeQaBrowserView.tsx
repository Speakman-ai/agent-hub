import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, StyleSheet, Text, View } from 'react-native';
import {
  browserPaneFrameSrc,
  parseBrowserPaneFrameMime,
  type BrowserPaneFrame,
} from '@shared/utils/browserPaneInput';
import { FINALIZE_QA_TEXT } from '@shared/utils/finalizeQaProgress';
import { useAppActive } from '../hooks/useAppActive';
import { colors } from '../theme/colors';
import { getFinalizeQaWatchWsUrl, serverAssetSource } from '../utils/config';

const RECONNECT_MS = 3_000;

/**
 * The browser the QA agent is testing in, live. View only: the socket takes no
 * input, so this has none to offer. The server moves on to the second attempt's
 * browser by itself. Disconnected while the app is in the background.
 */
export default function FinalizeQaBrowserView({ sessionId }: { sessionId: string }) {
  const appActive = useAppActive();
  const [frame, setFrame] = useState<Pick<
    BrowserPaneFrame,
    'data' | 'mime' | 'width' | 'height'
  > | null>(null);
  const [path, setPath] = useState<string | null>(null);

  useEffect(() => {
    if (!appActive) return undefined;
    let stopped = false;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const url = getFinalizeQaWatchWsUrl(sessionId);
      if (!url) return;
      const ws = new WebSocket(url);
      socket = ws;
      ws.onopen = () =>
        ws.send(JSON.stringify({ type: 'attach', maxWidth: 900, maxHeight: 700, quality: 50 }));
      ws.onmessage = (event) => {
        if (stopped) return;
        let msg: any;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg?.type === 'frame' && typeof msg.data === 'string') {
          setFrame({
            data: msg.data,
            mime: parseBrowserPaneFrameMime(msg.mime),
            width: msg.width,
            height: msg.height,
          });
          setPath(typeof msg.url === 'string' ? msg.url : null);
        } else if (msg?.type === 'state' && msg.status !== 'live') {
          setFrame(null);
          setPath(null);
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        setFrame(null);
        retry = setTimeout(connect, RECONNECT_MS);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [sessionId, appActive]);

  const aspectRatio =
    frame && frame.width > 0 && frame.height > 0 ? frame.width / frame.height : 1.6;
  return (
    <View style={styles.frame} testID="finalize-qa-watch">
      {frame ? (
        <Image
          source={serverAssetSource(browserPaneFrameSrc(frame))}
          style={{ width: '100%', aspectRatio }}
          resizeMode="contain"
          accessibilityLabel={FINALIZE_QA_TEXT.watchFrame}
          testID="finalize-qa-watch-frame"
        />
      ) : (
        <View style={styles.waiting}>
          <ActivityIndicator size="small" color={colors.gray500} />
          <Text style={styles.waitingText}>{FINALIZE_QA_TEXT.watchWaiting}</Text>
        </View>
      )}
      <View style={styles.caption}>
        <Text style={styles.path} numberOfLines={1}>
          {path ?? ''}
        </Text>
        <Text style={styles.captionText}>{FINALIZE_QA_TEXT.viewOnly}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {
    marginTop: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: '#000',
  },
  waiting: {
    aspectRatio: 1.6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 12,
  },
  waitingText: { fontSize: 12, color: colors.gray500, textAlign: 'center' },
  caption: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  path: { flex: 1, fontSize: 11, color: colors.gray500 },
  captionText: { fontSize: 11, color: colors.gray500 },
});
