import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../utils/api';
import type { GoogleStatusLike } from '../utils/googleSurface';

/**
 * Fetches the calling user's Google connection status (`/api/auth/google/status`).
 *
 * Used to connection-gate the global Google Workspace surfaces (Calendar today;
 * Gmail / Sheets / Drive later). Best-effort: failures resolve to a
 * disconnected status so navigation simply hides the surface rather than
 * throwing. Re-fetches whenever `nonce` changes so callers can refresh after an
 * OAuth round-trip, and whenever `scope` (the server answering Hub-level calls,
 * see `gatewayHubScope`) changes, dropping any answer from the earlier one.
 */
export function useGoogleStatus(nonce: number = 0, scope: string = 'local') {
  const [status, setStatus] = useState<GoogleStatusLike>(null);
  const [loading, setLoading] = useState(true);
  // Bumped per fetch: only the newest request may set state.
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const next = await api.getGoogleStatus();
      if (request === requestRef.current) setStatus(next);
      return next;
    } catch {
      if (request === requestRef.current) setStatus({ connected: false });
      return null;
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setStatus(null);
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [nonce, scope, load]);

  return { status, loading, refresh: load };
}
