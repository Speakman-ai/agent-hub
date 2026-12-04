import type { SetupEngineCheck, SetupEngineTest } from '@shared/utils/desktopSetup';
import { getApiBase, getAuthHeaders } from './connection';
import { aiProvidersBridge } from './aiProvidersBridge';

/** Set when the user skipped or finished first-run setup; Help reopens it. */
export const DESKTOP_SETUP_DISMISSED_KEY = 'agenthub.desktopSetup.dismissed';
/** The engine new local sessions use, picked in setup. */
export const DESKTOP_SETUP_ENGINE_KEY = 'agenthub.desktopSetup.engine';

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function isDesktopSetupDismissed(): boolean {
  return storage()?.getItem(DESKTOP_SETUP_DISMISSED_KEY) === '1';
}

export function dismissDesktopSetup(): void {
  storage()?.setItem(DESKTOP_SETUP_DISMISSED_KEY, '1');
}

export function readSetupEngine(): string | null {
  return storage()?.getItem(DESKTOP_SETUP_ENGINE_KEY) || null;
}

export function saveSetupEngine(engine: string): void {
  storage()?.setItem(DESKTOP_SETUP_ENGINE_KEY, engine);
}

export interface EngineChecks {
  platform: string;
  engines: SetupEngineCheck[];
}

/** The shared engine start check, run on the desktop app's local server. */
export async function fetchEngineChecks(
  opts: { recheck?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<EngineChecks> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(
    `${getApiBase()}/desktop-setup/engines${opts.recheck ? '?recheck=1' : ''}`,
    { headers: getAuthHeaders() },
  );
  if (!res.ok) throw new Error(`Engine check failed: ${res.status}`);
  return res.json();
}

/** The one request setup sends anywhere, and only when the user presses Test. */
export async function testEngine(
  engine: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ result: SetupEngineTest; message: string | null }> {
  const res = await fetchImpl(
    `${getApiBase()}/desktop-setup/engines/${encodeURIComponent(engine)}/test`,
    { method: 'POST', headers: getAuthHeaders() },
  );
  if (!res.ok) return { result: 'failed', message: `HTTP ${res.status}` };
  return res.json();
}

export async function providerKeyPresent(): Promise<boolean> {
  const bridge = aiProvidersBridge();
  if (!bridge) return false;
  try {
    const r = await bridge.list();
    return r.ok ? r.providers.some((p) => p.configured) : false;
  } catch {
    return false;
  }
}

/** A remote Hub this install is signed in to. */
export async function hubConnected(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${getApiBase()}/local/remote-hubs`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return Array.isArray(body?.hubs) && body.hubs.some((h: any) => h?.status === 'ok');
  } catch {
    return false;
  }
}
