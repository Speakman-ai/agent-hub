import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { RUN_FOCUS_MAX_PAGES, useFinalizeRunFocus } from './useFinalizeRunFocus';

const meta = (kind: string, runId: string) => JSON.stringify({ kind, runId });
const messages = [
  { id: 'm1', session_id: 'c1', metadata: meta('finalize_run_started', 'run-1') },
  { id: 'm2', session_id: 'c1', metadata: meta('finalize_run_terminal', 'run-1') },
  { id: 'm3', session_id: 'c1', metadata: meta('finalize_run_started', 'run-2') },
  { id: 'm4', session_id: 'c1', metadata: meta('finalize_run_terminal', 'run-2') },
];

function container() {
  const root = document.createElement('div');
  for (const m of messages) {
    const el = document.createElement('div');
    el.setAttribute('data-run-focus', m.id);
    el.scrollIntoView = vi.fn();
    root.appendChild(el);
  }
  return root;
}

describe('useFinalizeRunFocus', () => {
  it('selects the linked run, not the latest one, once its session loads', () => {
    const root = container();
    const onFocus = vi.fn();
    const props = {
      initial: { sessionId: 'c1', runId: 'run-1' },
      activeSessionId: null as string | null,
      messages: [] as typeof messages,
      loading: true,
      loadedSessionId: null as string | null,
      scrollContainer: () => root,
      onFocus,
    };
    const { result, rerender } = renderHook((p) => useFinalizeRunFocus(p), {
      initialProps: props,
    });
    expect(result.current.focusedMessageId).toBeNull();

    rerender({ ...props, activeSessionId: 'c1', messages, loading: false, loadedSessionId: 'c1' });
    expect(result.current.focusedMessageId).toBe('m2');
    expect(onFocus).toHaveBeenCalledTimes(1);
    const target = root.querySelector('[data-run-focus="m2"]') as HTMLElement;
    expect(target.scrollIntoView).toHaveBeenCalled();
    const latest = root.querySelector('[data-run-focus="m4"]') as HTMLElement;
    expect(latest.scrollIntoView).not.toHaveBeenCalled();
  });

  it('waits for the linked session, and reports a run with no messages', () => {
    const onMissing = vi.fn();
    const props = {
      initial: { sessionId: 'c1', runId: 'run-9' },
      activeSessionId: 'other',
      messages: messages.map((m) => ({ ...m, session_id: 'other' })),
      loading: false,
      loadedSessionId: 'other',
      scrollContainer: () => null,
      onMissing,
    };
    const { result, rerender } = renderHook((p) => useFinalizeRunFocus(p), {
      initialProps: props,
    });
    expect(onMissing).not.toHaveBeenCalled();
    rerender({ ...props, activeSessionId: 'c1', messages, loadedSessionId: 'c1' });
    expect(onMissing).toHaveBeenCalledTimes(1);
    expect(result.current.focusedMessageId).toBeNull();
  });

  it('loads older pages until the linked run is found', () => {
    const root = container();
    const onMissing = vi.fn();
    const load = vi.fn();
    let hasMore = true;
    const latestPage = messages.slice(2);
    const props = {
      initial: { sessionId: 'c1', runId: 'run-1' },
      activeSessionId: 'c1',
      messages: latestPage,
      loading: false,
      loadedSessionId: 'c1',
      scrollContainer: () => root,
      onMissing,
      older: { hasMore: () => hasMore, loading: false, load },
    };
    const { result, rerender } = renderHook((p) => useFinalizeRunFocus(p), {
      initialProps: props,
    });
    // Not on the first page: fetch older history instead of giving up.
    expect(load).toHaveBeenCalledTimes(1);
    expect(onMissing).not.toHaveBeenCalled();

    rerender({ ...props, older: { ...props.older, loading: true } });
    expect(load).toHaveBeenCalledTimes(1);

    hasMore = false;
    rerender({ ...props, messages, older: { ...props.older, loading: false } });
    expect(result.current.focusedMessageId).toBe('m2');
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('reports a missing run only after the history ends, and stops at the page cap', () => {
    const onMissing = vi.fn();
    const load = vi.fn();
    const base = {
      initial: { sessionId: 'c1', runId: 'run-9' },
      activeSessionId: 'c1',
      loading: false,
      loadedSessionId: 'c1',
      scrollContainer: () => null,
      onMissing,
    };
    const { rerender } = renderHook((p) => useFinalizeRunFocus(p), {
      initialProps: {
        ...base,
        messages: [...messages],
        older: { hasMore: () => true, loading: false, load },
      },
    });
    // Every new page without the run fetches another, up to the cap.
    for (let i = 0; i < RUN_FOCUS_MAX_PAGES + 5; i++) {
      rerender({
        ...base,
        messages: [...messages],
        older: { hasMore: () => true, loading: false, load },
      });
    }
    expect(load).toHaveBeenCalledTimes(RUN_FOCUS_MAX_PAGES);
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it('reports the run missing for a session that loaded with no messages', () => {
    const onMissing = vi.fn();
    const props = {
      initial: { sessionId: 'c1', runId: 'run-1' },
      activeSessionId: 'c1',
      messages: [] as typeof messages,
      loading: true,
      loadedSessionId: null as string | null,
      scrollContainer: () => null,
      onMissing,
      older: { hasMore: () => false, loading: false, load: vi.fn() },
    };
    const { result, rerender } = renderHook((p) => useFinalizeRunFocus(p), {
      initialProps: props,
    });
    // Still loading: nothing is decided yet.
    expect(onMissing).not.toHaveBeenCalled();
    rerender({ ...props, loading: false, loadedSessionId: 'c1' });
    expect(onMissing).toHaveBeenCalledTimes(1);
    expect(result.current.focusedMessageId).toBeNull();
  });
});
