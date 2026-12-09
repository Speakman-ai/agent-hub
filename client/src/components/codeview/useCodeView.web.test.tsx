import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCodeView, type UseCodeViewParams } from './useCodeView';
import { readSessionView, sessionViewKey } from './sessionViewStorage';

vi.mock('../../utils/currentHubUrl', () => ({ currentHubUrl: () => 'https://hub.test' }));
afterEach(() => {
  cleanup();
  localStorage.clear();
});

// The browser: no desktop editor, so Code is the session's changes.
function params(overrides: Partial<UseCodeViewParams> = {}): UseCodeViewParams {
  return {
    api: null,
    enabled: true,
    session: { id: 's1' },
    projectId: 'p',
    onSessionPage: true,
    currentView: 'chat',
    hubUrl: 'https://hub.test',
    insertIntoComposer: () => true,
    sendToAgent: vi.fn(),
    notify: vi.fn(),
    openView: vi.fn(),
    openLog: vi.fn(),
    ...overrides,
  };
}

describe('session views in the browser', () => {
  it('offers Code as the changes view and remembers it per session', () => {
    const { result, rerender } = renderHook((p) => useCodeView(p), { initialProps: params() });
    expect(result.current.codeKind).toBe('changes');
    act(() => result.current.setView('code'));
    expect(result.current.view).toBe('code');
    expect(result.current.changesOnScreen).toBe(true);
    expect(result.current.onScreen).toBe(false);
    expect(readSessionView(sessionViewKey('https://hub.test', 'p', 's1'))).toBe('code');

    rerender(params({ session: { id: 's2' } }));
    expect(result.current.view).toBe('chat');
    rerender(params());
    expect(result.current.view).toBe('code');
  });

  it('reopens the board when a session whose last view was Board is selected again', () => {
    const openView = vi.fn();
    const { result, rerender } = renderHook((p) => useCodeView(p), {
      initialProps: params({ openView }),
    });
    act(() => result.current.setView('board'));
    expect(openView).toHaveBeenLastCalledWith({ view: 'kanban:p' });

    // Another session in chat, then back to the first one.
    rerender(params({ openView, session: { id: 's2' } }));
    rerender(params({ openView, onSessionPage: false, currentView: 'settings' }));
    openView.mockClear();
    rerender(params({ openView }));
    expect(openView).toHaveBeenCalledWith({ view: 'kanban:p' });
  });

  it('keeps every session on Chat when the view switch is off (simple shell)', () => {
    const { result } = renderHook(() => useCodeView(params({ enabled: false })));
    expect(result.current.codeKind).toBeNull();
    act(() => result.current.setView('code'));
    expect(result.current.view).toBe('chat');
  });
});
