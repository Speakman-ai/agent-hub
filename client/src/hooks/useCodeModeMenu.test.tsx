import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCodeModeMenu } from './useCodeModeMenu';
vi.mock('../utils/codeMode', () => ({ codeModeAvailable: () => true, openCodeMode: vi.fn() }));
afterEach(() => {
  delete window.electronAPI;
  document.body.innerHTML = '';
});

it('blocks native shortcuts for popups even when they do not overlap the workbench', async () => {
  let request!: (view: 'chat' | 'code' | 'board' | 'wiki') => void;
  const setShortcutsBlocked = vi.fn();
  const setView = vi.fn();
  const unsubscribe = vi.fn();
  window.electronAPI = {
    onSessionViewRequest: (cb) => {
      request = cb;
      return unsubscribe;
    },
    codeView: { setShortcutsBlocked } as never,
  };
  const { unmount } = renderHook(() =>
    useCodeModeMenu(null, 'p', vi.fn(), { active: true, setView }),
  );
  expect(setShortcutsBlocked).toHaveBeenLastCalledWith(false);
  const popup = document.createElement('div');
  popup.setAttribute('data-workbench-overlay', '');
  document.body.appendChild(popup);
  await waitFor(() => expect(setShortcutsBlocked).toHaveBeenLastCalledWith(true));
  act(() => request('board'));
  expect(setView).not.toHaveBeenCalled();
  const wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  wrapper.appendChild(popup);
  wrapper.hidden = true;
  await waitFor(() => expect(setShortcutsBlocked).toHaveBeenLastCalledWith(false));
  act(() => request('wiki'));
  expect(setView).toHaveBeenCalledWith('wiki');
  unmount();
  expect(unsubscribe).toHaveBeenCalled();
  expect(setShortcutsBlocked).toHaveBeenLastCalledWith(false);
});

it('sends native view keys to project navigation with no session view active, unless a popup is open', () => {
  let request!: (view: 'chat' | 'code' | 'board' | 'wiki') => void;
  window.electronAPI = {
    onSessionViewRequest: (cb) => {
      request = cb;
      return () => {};
    },
  };
  const setView = vi.fn();
  const navigate = vi.fn();
  renderHook(() => useCodeModeMenu(null, 'p', vi.fn(), { active: false, setView, navigate }));
  act(() => request('code'));
  act(() => request('board'));
  expect(navigate.mock.calls).toEqual([['code'], ['board']]);
  expect(setView).not.toHaveBeenCalled();

  const popup = document.createElement('div');
  popup.setAttribute('aria-modal', 'true');
  document.body.appendChild(popup);
  act(() => request('chat'));
  expect(navigate).toHaveBeenCalledTimes(2);
});

it('opens the Code view from the Code mode menu item in an app that hosts it, with no session view', () => {
  let codeModeRequest!: () => void;
  const focusCodeMode = vi.fn();
  window.electronAPI = {
    onCodeModeRequest: (cb: () => void) => {
      codeModeRequest = cb;
      return () => {};
    },
    focusCodeMode,
    codeView: {} as never,
  } as never;
  const navigate = vi.fn();
  renderHook(() =>
    useCodeModeMenu(null, 'p', vi.fn(), { active: false, setView: vi.fn(), navigate }),
  );
  act(() => codeModeRequest());
  expect(navigate).toHaveBeenCalledWith('code');
  expect(focusCodeMode).not.toHaveBeenCalled();
});
