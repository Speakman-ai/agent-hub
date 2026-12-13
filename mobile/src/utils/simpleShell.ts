import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Which shell the app opens in: Full Hub, or Channels (stored as 'simple',
 * the name it had before it became Channels, so saved choices keep working).
 */
export const SHELL_MODE_KEY = 'agenthub.shellMode';

export type ShellMode = 'hub' | 'simple';

/** A chat the old Simple view opened. Those stay off the Hub sidebar. */
export function isSimpleViewChat(
  session: { simple_chat?: number | boolean | null } | null | undefined,
): boolean {
  return Boolean(session?.simple_chat);
}

function isHiddenFromHubSidebar(session: {
  simple_chat?: number | boolean | null;
  spawned_from_session_id?: string | null;
}): boolean {
  return isSimpleViewChat(session) || Boolean(session.spawned_from_session_id);
}

/** The rows the full Hub sidebar lists: not Simple chats, not Orchestrate workers. */
export function hubSidebarSessions<
  T extends { simple_chat?: number | boolean | null; spawned_from_session_id?: string | null },
>(sessions: T[]): T[] {
  return sessions.some(isHiddenFromHubSidebar)
    ? sessions.filter((s) => !isHiddenFromHubSidebar(s))
    : sessions;
}

/** Where Full Hub returns to: the session open when Channels was entered. */
export const PRE_SIMPLE_TARGET_KEY = 'agenthub.preSimpleTarget';

export type PreSimpleTarget = { agentId: string; sessionId: string };

export async function readShellMode(): Promise<ShellMode> {
  try {
    return (await AsyncStorage.getItem(SHELL_MODE_KEY)) === 'simple' ? 'simple' : 'hub';
  } catch {
    return 'hub';
  }
}

export async function writeShellMode(mode: ShellMode): Promise<void> {
  try {
    await AsyncStorage.setItem(SHELL_MODE_KEY, mode);
  } catch {
    // The route still changes when storage is unavailable.
  }
}

/**
 * Record where Full Hub should return when the user enters the simple view
 * from the full app. One target for the whole shell, not per agent: the
 * Server Agent and every chat change the active agent, so a key on the agent
 * active at exit would miss. Entering from a consult, Orchestrate, or Hub
 * thread clears it.
 */
export async function rememberPreSimpleTarget(
  agentId: string | null | undefined,
  sessionId: string | null | undefined,
  sessionMode: string | null | undefined,
): Promise<void> {
  try {
    if (
      !agentId ||
      !sessionId ||
      sessionMode === 'consult' ||
      sessionMode === 'orchestrate' ||
      sessionMode === 'hub'
    ) {
      await AsyncStorage.removeItem(PRE_SIMPLE_TARGET_KEY);
      return;
    }
    await AsyncStorage.setItem(PRE_SIMPLE_TARGET_KEY, JSON.stringify({ agentId, sessionId }));
  } catch {
    // Full Hub still opens; it just keeps the current thread.
  }
}

/** Read and clear the session Full Hub should restore. */
export async function takePreSimpleTarget(): Promise<PreSimpleTarget | null> {
  try {
    const raw = await AsyncStorage.getItem(PRE_SIMPLE_TARGET_KEY);
    if (!raw) return null;
    await AsyncStorage.removeItem(PRE_SIMPLE_TARGET_KEY);
    const parsed = JSON.parse(raw);
    if (typeof parsed?.agentId !== 'string' || typeof parsed?.sessionId !== 'string') return null;
    return { agentId: parsed.agentId, sessionId: parsed.sessionId };
  } catch {
    return null;
  }
}
