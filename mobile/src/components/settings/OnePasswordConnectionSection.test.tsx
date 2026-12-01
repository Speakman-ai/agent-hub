import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactTestRenderer } from 'react-test-renderer';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const alertMock = vi.fn();
const openURLMock = vi.fn();
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: (...args: unknown[]) => alertMock(...args) },
  Linking: { openURL: (...args: unknown[]) => openURLMock(...args) },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../utils/api', () => ({
  api: {
    getMyOnePassword: vi.fn(),
    putMyOnePassword: vi.fn(),
    deleteMyOnePassword: vi.fn(),
  },
}));

const { api } = await import('../../utils/api');
const {
  default: OnePasswordConnectionSection,
  INVALID_TOKEN_MESSAGE,
  ONEPASSWORD_SETUP_URL,
} = await import('./OnePasswordConnectionSection');

type AlertButton = { text: string; style?: string; onPress?: () => void };

const RAW_TOKEN = 'ops_eyJzaWduSW5BZGRyZXNzIjoibXkuMXBhc3N3b3JkLmNvbSJ9secretpart';

const disconnected = {
  connected: false,
  token: null,
  signInAddress: null,
  email: null,
  updatedAt: null,
};

const connected = {
  connected: true,
  token: 'ops_eyJz…',
  signInAddress: 'my.1password.com',
  email: 'agents@sa.1password.com',
  updatedAt: '2026-11-30T12:00:00.000Z',
};

async function mount(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<OnePasswordConnectionSection />);
  });
  return renderer;
}

function text(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

function byTestId(renderer: ReactTestRenderer, testID: string) {
  return renderer.root.findByProps({ testID });
}

function queryByTestId(renderer: ReactTestRenderer, testID: string) {
  return renderer.root.findAllByProps({ testID }).length > 0;
}

async function press(renderer: ReactTestRenderer, testID: string) {
  await act(async () => {
    byTestId(renderer, testID).props.onPress();
  });
}

async function typeToken(renderer: ReactTestRenderer, value: string) {
  await act(async () => {
    byTestId(renderer, 'onepassword-token-input').props.onChangeText(value);
  });
}

describe('mobile OnePasswordConnectionSection', () => {
  beforeEach(() => {
    alertMock.mockReset();
    openURLMock.mockReset();
    vi.mocked(api.getMyOnePassword).mockReset();
    vi.mocked(api.putMyOnePassword).mockReset();
    vi.mocked(api.deleteMyOnePassword).mockReset();
  });

  it('shows the explainer, setup link and a masked input when disconnected', async () => {
    vi.mocked(api.getMyOnePassword).mockResolvedValue(disconnected);
    const r = await mount();
    expect(text(r)).toContain('vaults this');
    const input = byTestId(r, 'onepassword-token-input');
    expect(input.props.secureTextEntry).toBe(true);
    expect(input.props.placeholder).toBe('ops_…');
    expect(queryByTestId(r, 'onepassword-disconnect')).toBe(false);
    await press(r, 'onepassword-setup-link');
    expect(openURLMock).toHaveBeenCalledWith(ONEPASSWORD_SETUP_URL);
  });

  it('shows status, masked token and actions when connected', async () => {
    vi.mocked(api.getMyOnePassword).mockResolvedValue(connected);
    const r = await mount();
    const out = text(r);
    expect(out).toContain('my.1password.com');
    expect(out).toContain('agents@sa.1password.com');
    expect(out).toContain('ops_eyJz…');
    expect(out).toContain('Updated');
    expect(queryByTestId(r, 'onepassword-token-input')).toBe(false);
    expect(queryByTestId(r, 'onepassword-replace')).toBe(true);
    expect(queryByTestId(r, 'onepassword-disconnect')).toBe(true);
  });

  it('saves, clears the input and never renders the raw token', async () => {
    vi.mocked(api.getMyOnePassword).mockResolvedValue(disconnected);
    vi.mocked(api.putMyOnePassword).mockResolvedValue(connected);
    const r = await mount();
    await typeToken(r, ` ${RAW_TOKEN} `);
    await press(r, 'onepassword-save');
    expect(api.putMyOnePassword).toHaveBeenCalledWith(RAW_TOKEN);
    expect(text(r)).toContain('my.1password.com');
    expect(text(r)).not.toContain(RAW_TOKEN);
    expect(queryByTestId(r, 'onepassword-token-input')).toBe(false);

    await press(r, 'onepassword-replace');
    expect(byTestId(r, 'onepassword-token-input').props.value).toBe('');
  });

  it('refuses a second save while one is pending', async () => {
    vi.mocked(api.getMyOnePassword).mockResolvedValue(disconnected);
    let resolveSave!: (v: unknown) => void;
    vi.mocked(api.putMyOnePassword).mockReturnValue(new Promise((r) => (resolveSave = r)));
    const r = await mount();
    await typeToken(r, RAW_TOKEN);
    const onPress = byTestId(r, 'onepassword-save').props.onPress;
    await act(async () => {
      onPress();
      onPress();
    });
    expect(api.putMyOnePassword).toHaveBeenCalledTimes(1);
    expect(byTestId(r, 'onepassword-token-input').props.editable).toBe(false);
    await act(async () => {
      resolveSave(connected);
    });
    expect(text(r)).toContain('my.1password.com');
    expect(api.putMyOnePassword).toHaveBeenCalledTimes(1);
  });

  it('maps invalid_onepassword_token to friendly copy', async () => {
    vi.mocked(api.getMyOnePassword).mockResolvedValue(disconnected);
    vi.mocked(api.putMyOnePassword).mockRejectedValue(
      Object.assign(new Error('Invalid token'), { status: 400, code: 'invalid_onepassword_token' }),
    );
    const r = await mount();
    await typeToken(r, 'nope');
    await press(r, 'onepassword-save');
    expect(byTestId(r, 'onepassword-error').props.children).toBe(INVALID_TOKEN_MESSAGE);
  });

  it('disconnects only after the destructive confirm', async () => {
    vi.mocked(api.getMyOnePassword).mockResolvedValue(connected);
    vi.mocked(api.deleteMyOnePassword).mockResolvedValue(disconnected);
    const r = await mount();
    await press(r, 'onepassword-disconnect');
    expect(api.deleteMyOnePassword).not.toHaveBeenCalled();

    const buttons = alertMock.mock.calls[0][2] as AlertButton[];
    const confirm = buttons.find((b) => b.text === 'Disconnect');
    expect(confirm?.style).toBe('destructive');
    await act(async () => {
      confirm?.onPress?.();
    });
    expect(api.deleteMyOnePassword).toHaveBeenCalledTimes(1);
    expect(text(r)).not.toContain('ops_eyJz…');
    expect(queryByTestId(r, 'onepassword-token-input')).toBe(true);
  });
});
