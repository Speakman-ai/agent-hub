import { useEffect, useLayoutEffect, useRef } from 'react';
import { codeModeAvailable, openCodeMode } from '../utils/codeMode';

const OVERLAYS = '[aria-modal="true"], [data-workbench-overlay], [data-code-view-hold]';

function popupOpen(): boolean {
  return [...document.querySelectorAll(OVERLAYS)].some((el) => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || node.hasAttribute('hidden'))
        return false;
    }
    return true;
  });
}

/**
 * Native menu navigation shares the title bar's session-view state. Popups
 * retain keyboard ownership even when they do not overlap the workbench.
 * Older desktop apps retain their separate-window Code mode request.
 */
export function useCodeModeMenu(
  session: Parameters<typeof codeModeAvailable>[0],
  projectId: string | null | undefined,
  onError: (message: string) => void,
  hosted?: {
    active: boolean;
    setView(view: 'chat' | 'code' | 'board' | 'epics' | 'wiki'): void;
    /**
     * Project-level navigation for the native view keys (Cmd/Ctrl+1/2/3/4):
     * main prevents those keys reaching the page, so they must work with no
     * session selected and on project pages too, the way the top bar does.
     */
    navigate?(view: 'chat' | 'code' | 'board' | 'repo' | 'epics' | 'wiki'): void;
  },
): void {
  const latest = useRef({ session, projectId, onError, hosted });
  latest.current = { session, projectId, onError, hosted };

  useLayoutEffect(() => {
    const setBlocked = window.electronAPI?.codeView?.setShortcutsBlocked;
    if (!setBlocked) return;
    let previous: boolean | undefined;
    const update = () => {
      const blocked = popupOpen();
      if (blocked !== previous) setBlocked(blocked);
      previous = blocked;
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'aria-modal',
        'data-workbench-overlay',
        'data-code-view-hold',
        'hidden',
        'class',
        'style',
      ],
    });
    return () => {
      observer.disconnect();
      setBlocked(false);
    };
  }, []);

  useEffect(
    () =>
      window.electronAPI?.onSessionViewRequest?.((view) => {
        if (popupOpen()) return;
        const hosted = latest.current.hosted;
        if (hosted?.navigate) hosted.navigate(view);
        else if (hosted?.active && view !== 'repo') hosted.setView(view);
      }),
    [],
  );

  useEffect(() => {
    const subscribe = window.electronAPI?.onCodeModeRequest;
    if (typeof subscribe !== 'function') return undefined;
    return subscribe(() => {
      if (popupOpen()) return;
      const { session: s, projectId: p, onError: report, hosted: view } = latest.current;
      if (view?.active) {
        view.setView('code');
        return;
      }
      // An app that hosts the Code view: same as the Code key (pick a session
      // when none is selected) rather than a separate Code mode window.
      if (view?.navigate && window.electronAPI?.codeView) {
        view.navigate('code');
        return;
      }
      if (s && codeModeAvailable(s)) {
        void openCodeMode(s, p).then((error) => {
          if (error) report(error);
        });
      } else {
        void window.electronAPI?.focusCodeMode?.();
      }
    });
  }, []);
}
