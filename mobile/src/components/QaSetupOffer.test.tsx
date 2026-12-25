import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QA_SETUP_EVENT_ACTION, QA_SETUP_OFFER_TEXT } from '@shared/utils/qaSetup';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
const mocks = vi.hoisted(() => ({
  api: { getQaSetupOffer: vi.fn(), dismissQaSetupOffer: vi.fn(), startQaSetup: vi.fn() },
  listeners: new Set<(event: object) => void>(),
}));
vi.mock('../utils/api', () => ({ api: mocks.api }));
vi.mock('../context/AppContext', () => ({
  useApp: () => ({
    subscribeQaUpdates: (listener: (event: object) => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
  }),
}));

const { default: QaSetupOffer } = await import('./QaSetupOffer');
const { api } = mocks;
const onOpenSession = vi.fn();
const onNothing = vi.fn();

async function show() {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <QaSetupOffer projectId="p1" onOpenSession={onOpenSession} onNothing={onNothing} />,
    );
  });
  return r;
}
const press = (r: ReactTestRenderer, label: string) =>
  act(async () => r.root.findByProps({ accessibilityLabel: label }).props.onPress());

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listeners.clear();
  api.getQaSetupOffer.mockResolvedValue({ offer: 'ready' });
});

describe('QaSetupOffer (mobile)', () => {
  it('starts setup and opens its session', async () => {
    api.startQaSetup.mockResolvedValue({ sessionId: 's', agentId: 'a' });
    const r = await show();
    expect(JSON.stringify(r.toJSON())).toContain(QA_SETUP_OFFER_TEXT.ready);
    await press(r, 'Set up QA');
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's', agentId: 'a' });
    expect(r.toJSON()).toBeNull();
  });

  it('is dismissed for good with "Not now"', async () => {
    api.dismissQaSetupOffer.mockResolvedValue({ offer: null });
    const r = await show();
    await press(r, 'Not now');
    expect(api.dismissQaSetupOffer).toHaveBeenCalledWith('p1');
    expect(onNothing).toHaveBeenCalledTimes(1);
    expect(r.toJSON()).toBeNull();
  });

  it('appears once the server says the project has it', async () => {
    api.getQaSetupOffer.mockResolvedValueOnce({ offer: null });
    const r = await show();
    expect(r.toJSON()).toBeNull();
    api.getQaSetupOffer.mockResolvedValueOnce({ offer: 'after_merge' });
    await act(async () => {
      for (const tell of mocks.listeners) tell({ projectId: 'p1', action: QA_SETUP_EVENT_ACTION });
    });
    expect(JSON.stringify(r.toJSON())).toContain(QA_SETUP_OFFER_TEXT.after_merge);
    expect(r.root.findAllByProps({ accessibilityLabel: 'Set up QA' })).toHaveLength(0);
  });
});
