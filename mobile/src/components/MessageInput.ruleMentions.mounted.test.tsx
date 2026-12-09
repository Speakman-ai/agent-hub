import { describe, expect, it, vi } from 'vitest';

// A TextInput stand-in that records the props of every render, so a test can
// see whether a `selection` was ever sent to the native field.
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
  api: {
    hubChat: { searchRefs: vi.fn().mockResolvedValue({ suggestions: [] }) },
    getProjectRules: vi.fn().mockResolvedValue({
      rules: [
        {
          name: 'style/react',
          source: 'agent-hub',
          path: '.agent-hub/rules/style/react.md',
          description: 'React conventions',
          globs: [],
          alwaysApply: false,
          mode: 'agent',
          bytes: 1,
          parseError: null,
        },
      ],
    }),
    listPersonalRules: vi.fn().mockResolvedValue({
      rules: [
        {
          id: 'p1',
          projectId: null,
          name: 'terse',
          description: 'Short commit messages',
          globs: [],
          alwaysApply: false,
          mode: 'agent',
          body: 'x',
          enabled: true,
          createdAt: '',
          updatedAt: '',
        },
      ],
    }),
  },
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

async function fire(...events: Array<(props: any) => void>) {
  const props = lastInput();
  await act(async () => {
    for (const f of events) f(props);
  });
}
const text = (t: string) => (p: any) => p.onChangeText(t);
const caret = (n: number) => (p: any) =>
  p.onSelectionChange({ nativeEvent: { selection: { start: n, end: n } } });
const flush = () =>
  act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });

async function mount(onSend: any, rulesProjectId = 'web') {
  inputRenders.length = 0;
  let r: any;
  await act(async () => {
    r = TestRenderer.create(
      React.createElement(MessageInput, {
        onSend,
        skills: [],
        disabled: false,
        rulesProjectId,
        rulesSessionId: 's1',
      }),
    );
  });
  await flush();
  return r;
}

const ruleRows = (r: any) =>
  r.root.findAll(
    (n: any) =>
      typeof n.props?.accessibilityLabel === 'string' &&
      n.props.accessibilityLabel.startsWith('Rule ') &&
      n.props.onPress,
  );

describe('mobile composer @rule mentions (mounted)', () => {
  it('suggests rules on @, filters by the typed text, and sends the pick as a rule token', async () => {
    const { api } = (await import('../utils/api')) as any;
    const onSend = vi.fn();
    const r = await mount(onSend);
    expect(api.getProjectRules).toHaveBeenCalledWith('web', 's1');
    expect(api.listPersonalRules).toHaveBeenCalledWith('web');

    await fire(text('Fix @'), caret(5));
    expect(ruleRows(r).map((n: any) => n.props.accessibilityLabel)).toEqual([
      'Rule personal:terse',
      'Rule style/react',
    ]);
    const detail = r.root.findAll(
      (n: any) => n.type === 'Text' && n.props.children === 'React conventions',
    );
    expect(detail.length).toBeGreaterThan(0);

    await fire(text('Fix @ter'), caret(8));
    const rows = ruleRows(r);
    expect(rows).toHaveLength(1);
    await act(async () => rows[0].props.onPress());
    expect(lastInput().value).toBe('Fix @personal:terse ');
    // `@` rules never go to the server search.
    expect(api.hubChat.searchRefs).not.toHaveBeenCalled();

    await act(async () => lastInput().onSubmitEditing());
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('Fix @[personal\\:terse](rule:personal:terse)');
    r.unmount();
  });

  it('reloads the rules when @ opens after a failed load', async () => {
    const { api } = (await import('../utils/api')) as any;
    api.getProjectRules.mockRejectedValueOnce(new Error('offline'));
    const calls = api.getProjectRules.mock.calls.length;
    const r = await mount(vi.fn(), 'web-retry');
    expect(api.getProjectRules.mock.calls.length).toBe(calls + 1);
    await fire(text('Fix @sty'), caret(8));
    await flush();
    expect(api.getProjectRules.mock.calls.length).toBe(calls + 2);
    expect(ruleRows(r).map((n: any) => n.props.accessibilityLabel)).toEqual(['Rule style/react']);
    r.unmount();
  });

  it('reloads the rules for a new @ after a pick', async () => {
    const { api } = (await import('../utils/api')) as any;
    const now = vi.spyOn(Date, 'now');
    let t = 5_000_000;
    now.mockImplementation(() => t);
    try {
      const r = await mount(vi.fn(), 'web-pick');
      await fire(text('a @sty'), caret(6));
      await act(async () => ruleRows(r)[0].props.onPress());
      expect(lastInput().value).toBe('a @style/react ');
      const calls = api.getProjectRules.mock.calls.length;
      t += 20_000;
      await fire(text('a @style/react @'), caret(16));
      await flush();
      expect(api.getProjectRules.mock.calls.length).toBe(calls + 1);
      r.unmount();
    } finally {
      now.mockRestore();
    }
  });
});
