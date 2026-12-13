import { describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
      setItem: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        store.delete(key);
      }),
    },
  };
});

import {
  hubSidebarSessions,
  isSimpleViewChat,
  rememberPreSimpleTarget,
  takePreSimpleTarget,
  writeShellMode,
  readShellMode,
} from './simpleShell';

describe('shell mode', () => {
  it('remembers the shell and restores a stashed build session once', async () => {
    await writeShellMode('simple');
    expect(await readShellMode()).toBe('simple');
    await rememberPreSimpleTarget('ada', 'build-1', 'build');
    expect(await takePreSimpleTarget()).toEqual({ agentId: 'ada', sessionId: 'build-1' });
    expect(await takePreSimpleTarget()).toBeNull();
  });

  it('clears the return target when Channels is entered from a consult or Hub thread', async () => {
    await rememberPreSimpleTarget('ada', 'build-1', 'build');
    await rememberPreSimpleTarget('ada', 'chat-1', 'consult');
    expect(await takePreSimpleTarget()).toBeNull();
    await rememberPreSimpleTarget('ada', 'build-1', 'build');
    await rememberPreSimpleTarget(null, 'hub-1', 'hub');
    expect(await takePreSimpleTarget()).toBeNull();
  });
});

describe('hubSidebarSessions', () => {
  it('leaves Simple view chats out of the Hub sidebar', () => {
    const rows = [
      { id: 'a', session_mode: 'consult', simple_chat: 1 },
      { id: 'b', session_mode: 'consult', simple_chat: 0 },
      { id: 'c', session_mode: 'chat' },
    ];
    expect(hubSidebarSessions(rows).map((row) => row.id)).toEqual(['b', 'c']);
    expect(isSimpleViewChat(rows[0])).toBe(true);
    expect(isSimpleViewChat(rows[1])).toBe(false);
    expect(isSimpleViewChat(null)).toBe(false);
  });

  it('returns the same array when nothing is filtered', () => {
    const rows = [{ id: 'a' }, { id: 'b', simple_chat: 0 }];
    expect(hubSidebarSessions(rows)).toBe(rows);
  });
});
