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
