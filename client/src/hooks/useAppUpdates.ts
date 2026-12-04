import { useCallback, useEffect, useState } from 'react';
import type { AppUpdatesSnapshot } from '../utils/appUpdatesBridge';

/**
 * The desktop app's update state, kept current from main. Null outside the
 * desktop app, or in an older one without auto-update.
 */
export function useAppUpdates() {
  const bridge = typeof window !== 'undefined' ? window.electronAPI?.appUpdates : undefined;
  const [snapshot, setSnapshot] = useState<AppUpdatesSnapshot | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    bridge
      .get()
      .then((s) => {
        if (!cancelled) setSnapshot(s);
      })
      .catch(() => {});
    const off = bridge.onChange((s) => {
      if (!cancelled) setSnapshot(s);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [bridge]);

  const check = useCallback(async () => {
    if (!bridge) return;
    setChecking(true);
    try {
      setSnapshot(await bridge.check());
    } catch {
      // The state shows the error main recorded.
    } finally {
      setChecking(false);
    }
  }, [bridge]);

  /** Show a snapshot main returned to this page (main also broadcasts it to every page). */
  const apply = useCallback((next: AppUpdatesSnapshot) => setSnapshot(next), []);

  return { snapshot, checking, check, apply };
}
