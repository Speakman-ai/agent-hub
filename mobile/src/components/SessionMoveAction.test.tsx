import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactTestRenderer } from 'react-test-renderer';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const alert = vi.fn();
vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Alert: { alert: (...args: unknown[]) => alert(...args) },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
vi.mock('../utils/api', () => ({ api: {} }));

const { SessionMoveAction } = await import('./SessionMoveAction');

const hubSession = { id: 's1', owner_user_id: 'u1', session_mode: 'chat', runner_kind: null };
const runners = ['m1', 'm2', 'm3', 'm4'].map((id) => ({
  machineId: id,
  machineName: `Computer ${id}`,
  linked: true,
}));

let renderer: ReactTestRenderer;
afterEach(() => {
  alert.mockReset();
  act(() => renderer?.unmount());
});

const byId = (id: string) => renderer.root.findAll((n) => n.props.testID === id)[0];

describe('SessionMoveAction', () => {
  it('lists every linked computer and Cancel, not an Alert capped at three buttons', async () => {
    const move = vi.fn().mockResolvedValue({ ok: true, message: 'Moving' });
    await act(async () => {
      renderer = TestRenderer.create(
        <SessionMoveAction
          session={hubSession}
          projectId="p1"
          currentUserId="u1"
          loadRunners={async () => ({ runners })}
          move={move}
        />,
      );
    });
    await act(async () => {
      byId('session-move-to-computer').props.onPress();
    });
    expect(alert).not.toHaveBeenCalled();
    for (const r of runners) expect(byId(`session-move-target-${r.machineId}`)).toBeDefined();
    expect(byId('session-move-cancel')).toBeDefined();

    await act(async () => {
      byId('session-move-target-m4').props.onPress();
    });
    expect(move).toHaveBeenCalledWith('s1', { to: 'machine', machineId: 'm4' });
    expect(byId('session-move-picker')).toBeUndefined();
  });

  it('closes the list on Cancel without moving', async () => {
    const move = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(
        <SessionMoveAction
          session={hubSession}
          projectId="p1"
          currentUserId="u1"
          loadRunners={async () => ({ runners })}
          move={move}
        />,
      );
    });
    await act(async () => {
      byId('session-move-to-computer').props.onPress();
    });
    await act(async () => {
      byId('session-move-cancel').props.onPress();
    });
    expect(byId('session-move-picker')).toBeUndefined();
    expect(move).not.toHaveBeenCalled();
  });
});
