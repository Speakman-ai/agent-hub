import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeViewToggle } from './CodeViewFrame';
import { useCodeView } from './useCodeView';
import { sessionViewKey, writeSessionView } from './sessionViewStorage';
import { sessionCodeViewChoice } from './sessionViews';
import { codeViewOffered, type CodeViewApi } from './codeViewModel';

vi.mock('../LocalSessionAction', () => ({ currentHubUrl: () => window.location.origin }));
const original = window.electronAPI;
afterEach(() => {
  window.electronAPI = original;
  localStorage.clear();
});

const desktop = {
  id: 's',
  runner_kind: 'desktop',
  runner_machine_id: 'this-machine',
  runner_machine_name: 'Office laptop',
};
const api = {} as CodeViewApi;

describe('session view choices', () => {
  it.each([
    ['local worktree', { id: 's', worktree_path: '/work/tree' }, true, true, true],
    ['local in-place folder', { id: 's', use_worktree: 0 }, true, true, true],
    ['desktop on this machine', desktop, false, true, true],
    [
      'desktop on another machine',
      { ...desktop, runner_machine_id: 'elsewhere' },
      false,
      true,
      false,
    ],
    ['cloud', { id: 's', runner_kind: null }, false, false, false],
  ])('%s has the expected Code entry', (_name, session, localUi, visible, enabled) => {
    window.electronAPI = {
      isElectron: true,
      openCodeMode: vi.fn(),
      codeModeLocalUi: localUi,
      desktopRunnerMachineId: 'this-machine',
    };
    const onChange = vi.fn();
    const offered = codeViewOffered(session, api);
    render(
      <CodeViewToggle
        view="chat"
        onChange={onChange}
        {...sessionCodeViewChoice(session, offered)}
      />,
    );
    for (const label of ['Chat', 'Board', 'Wiki'])
      expect(screen.getByRole('button', { name: label })).toBeEnabled();
    const code = screen.queryByRole('button', { name: 'Code' });
    if (!visible) {
      expect(code).toBeNull();
      return;
    }
    if (enabled) {
      expect(code).toBeEnabled();
      fireEvent.click(code!);
      expect(onChange).toHaveBeenCalledWith('code');
    } else {
      expect(code).toBeDisabled();
      expect(code).toHaveAttribute('title', 'Opens on Office laptop');
      fireEvent.click(code!);
      expect(onChange).not.toHaveBeenCalled();
    }
  });

  it('keeps an older desktop usable and explains why Code cannot be hosted', () => {
    window.electronAPI = {
      isElectron: true,
      desktopRunnerMachineId: 'this-machine',
      openCodeMode: vi.fn(),
    };
    render(
      <CodeViewToggle
        view="board"
        onChange={vi.fn()}
        {...sessionCodeViewChoice(desktop, codeViewOffered(desktop, null))}
      />,
    );
    expect(screen.getByRole('button', { name: 'Code' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Code' })).toHaveAttribute(
      'title',
      expect.stringContaining('Update the desktop app'),
    );
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
  });
});

it.each(['elsewhere', 'cloud', 'web'] as const)(
  'restores Code as Chat when the session is %s',
  async (place) => {
    window.electronAPI =
      place === 'web'
        ? undefined
        : {
            openCodeMode: vi.fn(),
            desktopRunnerMachineId: 'this-machine',
          };
    writeSessionView(sessionViewKey(window.location.origin, 'p', 's'), 'code');
    const { result } = renderHook(() =>
      useCodeView({
        api: place === 'web' ? null : api,
        enabled: true,
        session:
          place === 'cloud'
            ? { id: 's', runner_kind: null }
            : { ...desktop, runner_machine_id: 'elsewhere' },
        projectId: 'p',
        onSessionPage: true,
        insertIntoComposer: () => false,
        sendToAgent: vi.fn(),
        notify: vi.fn(),
        openView: vi.fn(),
        openLog: vi.fn(),
      }),
    );
    await act(async () => {});
    expect(result.current.view).toBe('chat');
    expect(result.current.onScreen).toBe(false);
  },
);
