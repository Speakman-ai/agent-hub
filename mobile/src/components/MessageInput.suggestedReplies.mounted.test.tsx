import { describe, expect, it, vi } from 'vitest';

// A TextInput stand-in that records the props of every render.
const inputRenders: any[] = [];
vi.mock('react-native', () => {
  function TextInput(props: any) {
    inputRenders.push(props);
    return null;
  }
  return {
    Linking: { openURL: vi.fn() },
    ScrollView: 'ScrollView',
    StyleSheet: { create: (s: any) => s },
    Text: 'Text',
    TextInput,
    TouchableOpacity: 'TouchableOpacity',
    View: 'View',
    Platform: { OS: 'ios' },
    Image: 'Image',
    Alert: { alert: vi.fn() },
    ActionSheetIOS: { showActionSheetWithOptions: vi.fn() },
    ActivityIndicator: 'ActivityIndicator',
  };
});
vi.mock('react-native-markdown-display', () => ({
  default: () => null,
  MarkdownIt: () => ({ use: () => ({}) }),
}));
vi.mock('../utils/api', () => ({
  api: { hubChat: { searchRefs: vi.fn().mockResolvedValue({ suggestions: [] }) } },
}));
vi.mock('./AppIcon', () => ({ default: () => null }));
vi.mock('expo-image-picker', () => ({}));
vi.mock('expo-document-picker', () => ({}));
vi.mock('../hooks/useVoiceTranscription', () => ({
  useVoiceTranscription: () => ({
    isRecording: false,
    isTranscribing: false,
    micDisabled: true,
    handleMicClick: () => {},
  }),
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = await import('react-test-renderer');
const MessageInput = (await import('./MessageInput')).default;
process.env.NODE_ENV = originalNodeEnv;

const lastInput = () => inputRenders[inputRenders.length - 1];

async function mount(props: Record<string, unknown>) {
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(MessageInput, { onSend: vi.fn(), skills: [], disabled: false, ...props }),
    );
  });
  return renderer;
}

const chips = (r: ReturnType<typeof TestRenderer.create>) =>
  r.root.findAll((n) => n.props.testID === 'suggested-reply' && typeof n.type === 'string');
const REPLIES = ['Yes', 'No'];

describe('MessageInput suggested replies (mobile)', () => {
  it('sends once and hides the chips before the server echoes the reply', async () => {
    const onSend = vi.fn(() => true);
    const r = await mount({ onSend, suggestedReplies: REPLIES, suggestedRepliesKey: 'm1' });
    await act(async () => chips(r)[0].props.onPress());
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Yes', []);
    expect(chips(r)).toHaveLength(0);
  });

  it('dismisses the chips on an ordinary typed send', async () => {
    const onSend = vi.fn(() => true);
    const r = await mount({ onSend, suggestedReplies: REPLIES, suggestedRepliesKey: 'm1' });
    await act(async () => lastInput().onChangeText?.('Later'));
    await act(async () => lastInput().onChangeText?.(''));
    expect(chips(r)).toHaveLength(2);
    await act(async () => lastInput().onChangeText?.('Later'));
    await act(async () => lastInput().onSubmitEditing?.());
    expect(onSend).toHaveBeenCalledTimes(1);
    await act(async () => lastInput().onChangeText?.(''));
    expect(chips(r)).toHaveLength(0);
  });

  it('brings the chips back when the send did not leave the phone', async () => {
    const onSend = vi.fn(() => Promise.resolve(false));
    const r = await mount({ onSend, suggestedReplies: REPLIES, suggestedRepliesKey: 'm1' });
    await act(async () => {
      chips(r)[0].props.onPress();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(chips(r)).toHaveLength(2);
  });
});
