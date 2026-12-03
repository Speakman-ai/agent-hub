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
const { desktopRunComposerBlock } = await import('@shared/utils/desktopRunSession');

const lastInput = () => inputRenders[inputRenders.length - 1];

async function mount(props: Record<string, unknown>) {
  await act(async () => {
    TestRenderer.create(
      React.createElement(MessageInput, { onSend: vi.fn(), skills: [], disabled: false, ...props }),
    );
  });
}

const desktopSession = {
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
  runner_online: true,
};
// The phone has no desktop machine id.
const locked = desktopRunComposerBlock(desktopSession, null);

describe('MessageInput disabledReason (mobile)', () => {
  it('shows a desktop-run session read-only, naming the machine, even mid-turn', async () => {
    await mount({ disabledReason: locked, isProcessing: true });
    expect(lastInput().editable).toBe(false);
    expect(lastInput().placeholder).toBe(
      'Runs on Alice Mac. Send messages from the desktop app there.',
    );
  });

  it('unlocks once the session is handed off to the Hub (no runner target)', async () => {
    const handedOff = { ...desktopSession, runner_kind: null, runner_machine_id: null };
    await mount({ disabledReason: desktopRunComposerBlock(handedOff, null) });
    expect(lastInput().editable).toBe(true);
  });

  it('still lets the user type to queue mid-turn without a reason', async () => {
    await mount({ disabled: true, isProcessing: true });
    expect(lastInput().editable).toBe(true);
  });
});
