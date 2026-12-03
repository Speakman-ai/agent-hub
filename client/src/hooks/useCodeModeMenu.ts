import { useEffect, useRef } from 'react';
import { codeModeAvailable, openCodeMode } from '../utils/codeMode';

/**
 * View > Code mode in the desktop app: open the current session's editor when
 * it runs on this machine, otherwise bring back the last Code mode window.
 */
export function useCodeModeMenu(
  session: Parameters<typeof codeModeAvailable>[0],
  projectId: string | null | undefined,
  onError: (message: string) => void,
): void {
  const latest = useRef({ session, projectId, onError });
  latest.current = { session, projectId, onError };

  useEffect(() => {
    const subscribe = window.electronAPI?.onCodeModeRequest;
    if (typeof subscribe !== 'function') return undefined;
    return subscribe(() => {
      const { session: s, projectId: p, onError: report } = latest.current;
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
