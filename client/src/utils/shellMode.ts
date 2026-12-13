/**
 * Persisted shell: the full Hub, or Channels (the chat-only shell with the
 * user's hub assistant). Channels is stored and linked as `simple`, so old
 * `shell=simple` links and saved choices still open it.
 */
export const SHELL_MODE_KEY = 'agenthub.shellMode';

export type ShellMode = 'hub' | 'simple';

/** Where Full Hub returns to: the session open when Channels was entered. */
export const PRE_SIMPLE_TARGET_KEY = 'agenthub.preSimpleTarget';

/** Keys the agent-contact Simple view kept; Channels has no contacts. */
const RETIRED_KEYS = ['agenthub.simpleRosterOrder'];
const RETIRED_KEY_PREFIXES = ['agenthub.simpleSession:'];

export type PreSimpleTarget = { agentId: string; sessionId: string };

/**
 * The rows the full Hub sidebar lists for an agent: everything except
 * Orchestrate workers, which their parent chat lists. Chats the retired
 * agent-contact Simple view opened (`simple_chat`) are listed like any other
 * chat, since Channels has no place to reopen them.
 */
export function hubSidebarSessions<
  T extends { id: string; spawned_from_session_id?: string | null },
>(sessions: T[]): T[] {
  return sessions.some((s) => s.spawned_from_session_id)
    ? sessions.filter((s) => !s.spawned_from_session_id)
    : sessions;
}

/**
 * Record where Full Hub should return when the user enters Channels from the
 * full Hub. A hub-assistant thread is Channels itself, so entering from one
 * clears any older target.
 */
export function rememberPreSimpleTarget(
  agentId: string | null | undefined,
  sessionId: string | null | undefined,
  sessionMode: string | null | undefined,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = defaultStorage(),
): void {
  try {
    if (!agentId || !sessionId || sessionMode === 'hub') {
      storage?.removeItem(PRE_SIMPLE_TARGET_KEY);
      return;
    }
    storage?.setItem(PRE_SIMPLE_TARGET_KEY, JSON.stringify({ agentId, sessionId }));
  } catch {
    // Best-effort.
  }
}

/** Read and clear the session Full Hub should restore. */
export function takePreSimpleTarget(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | null = defaultStorage(),
): PreSimpleTarget | null {
  try {
    const raw = storage?.getItem(PRE_SIMPLE_TARGET_KEY) ?? null;
    if (!raw) return null;
    storage?.removeItem(PRE_SIMPLE_TARGET_KEY);
    const parsed = JSON.parse(raw);
    if (typeof parsed?.agentId !== 'string' || typeof parsed?.sessionId !== 'string') return null;
    return { agentId: parsed.agentId, sessionId: parsed.sessionId };
  } catch {
    return null;
  }
}

export function readShellMode(
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): ShellMode {
  try {
    return storage?.getItem(SHELL_MODE_KEY) === 'simple' ? 'simple' : 'hub';
  } catch {
    return 'hub';
  }
}

/**
 * The shell a launch opens in. A URL naming Channels (`shell=simple`) opens
 * it. A launch with any other explicit destination (a session, page or
 * project link, a desktop session window) opens Full Hub so it reaches that
 * destination. Only an ordinary launch with no destination uses the stored
 * choice.
 */
export function initialShellMode(input: {
  urlShell: string | null | undefined;
  hasExplicitDestination: boolean;
  stored: ShellMode;
}): ShellMode {
  if (input.urlShell === 'simple') return 'simple';
  if (input.hasExplicitDestination) return 'hub';
  return input.stored;
}

export function writeShellMode(
  mode: ShellMode,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(SHELL_MODE_KEY, mode);
  } catch {
    // Preference is best-effort; the in-memory toggle still works.
  }
}

/** Drop the agent-contact view's saved order and per-agent chat ids. */
export function clearRetiredSimpleKeys(
  storage: Pick<Storage, 'length' | 'key' | 'removeItem'> | null = defaultStorage(),
): void {
  try {
    if (!storage) return;
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key) continue;
      if (RETIRED_KEYS.includes(key) || RETIRED_KEY_PREFIXES.some((p) => key.startsWith(p))) {
        doomed.push(key);
      }
    }
    for (const key of doomed) storage.removeItem(key);
  } catch {
    // Leftover keys are harmless.
  }
}

function defaultStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
