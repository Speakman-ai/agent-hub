import { describe, expect, it, vi } from 'vitest';

/**
 * Tool-result thumbnails load from the server's /uploads. On a desktop with
 * network access on, that request must carry the pairing token like any API
 * call, or the desktop refuses it and the thumbnail stays blank.
 */

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  ScrollView: 'ScrollView',
  Image: 'Image',
  Linking: { openURL: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-markdown-display', () => ({ default: () => null }));
vi.mock('../utils/api', () => ({ api: {} }));
vi.mock('./DiffView', () => ({ default: () => null }));
vi.mock('./SubagentCard', () => ({ default: () => null }));
vi.mock('./AskUserQuestion', () => ({ default: () => null }));
vi.mock('./CredentialRequestPrompt', () => ({ default: () => null }));
vi.mock('./BrowserActivityPanel', () => ({ default: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
  },
}));
vi.mock('../utils/auth', () => ({ getToken: () => null }));

process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;
const { saveConnectionConfig } = await import('../utils/config');
const { default: SessionTail } = await import('./SessionTail');

describe('native SessionTail tool-result images', () => {
  it('sends the pairing token with a thumbnail served by the paired desktop', async () => {
    await saveConnectionConfig({ remoteUrl: 'http://100.88.1.2:3051', apiKey: 'ahpair_tok' });
    const events = [
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a.png' } },
      { type: 'tool_result', toolUseId: 't1', content: 'ok', images: [{ url: '/uploads/a.png' }] },
      { type: 'result', durationMs: 10 },
    ].map((event, seq) => ({ seq, event }));

    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(SessionTail, {
          message: { id: 'm1', session_id: 's1', role: 'assistant' },
          events,
        }),
      );
    });
    const bar = renderer!.root.find(
      (n) => String(n.type) === 'TouchableOpacity' && typeof n.props.onPress === 'function',
    );
    await act(async () => {
      bar.props.onPress();
    });
    const image = renderer!.root.find((n) => String(n.type) === 'Image');
    expect(image.props.source).toEqual({
      uri: 'http://100.88.1.2:3051/uploads/a.png',
      headers: { 'X-API-Key': 'ahpair_tok' },
    });
  });
});
