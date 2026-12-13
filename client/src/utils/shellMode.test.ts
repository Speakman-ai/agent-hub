import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearRetiredSimpleKeys,
  initialShellMode,
  hubSidebarSessions,
  PRE_SIMPLE_TARGET_KEY,
  SHELL_MODE_KEY,
  readShellMode,
  rememberPreSimpleTarget,
  takePreSimpleTarget,
  writeShellMode,
} from './shellMode';

describe('shellMode', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults to the full Hub and reads the stored simple value as Channels', () => {
    expect(readShellMode()).toBe('hub');
    localStorage.setItem(SHELL_MODE_KEY, 'nope');
    expect(readShellMode()).toBe('hub');
    writeShellMode('simple');
    expect(readShellMode()).toBe('simple');
    expect(localStorage.getItem(SHELL_MODE_KEY)).toBe('simple');
  });

  it('lets an explicit launch destination beat the stored Channels choice', () => {
    expect(
      initialShellMode({ urlShell: 'simple', hasExplicitDestination: true, stored: 'hub' }),
    ).toBe('simple');
    expect(
      initialShellMode({ urlShell: null, hasExplicitDestination: true, stored: 'simple' }),
    ).toBe('hub');
    expect(
      initialShellMode({ urlShell: null, hasExplicitDestination: false, stored: 'simple' }),
    ).toBe('simple');
    expect(initialShellMode({ urlShell: null, hasExplicitDestination: false, stored: 'hub' })).toBe(
      'hub',
    );
  });

  it('remembers one return target for the shell and hands it back once', () => {
    rememberPreSimpleTarget('ada', 'build-1', 'chat');
    rememberPreSimpleTarget('cam', 'consult-2', 'consult');
    expect(takePreSimpleTarget()).toEqual({ agentId: 'cam', sessionId: 'consult-2' });
    expect(takePreSimpleTarget()).toBeNull();
  });

  it('clears the target when Channels is entered from a hub-assistant thread', () => {
    rememberPreSimpleTarget('ada', 'build-1', 'chat');
    rememberPreSimpleTarget(null, 'hub-1', 'hub');
    expect(takePreSimpleTarget()).toBeNull();
  });

  it('drops the agent-contact keys and keeps everything else', () => {
    localStorage.setItem('agenthub.simpleRosterOrder', '["a"]');
    localStorage.setItem('agenthub.simpleSession:agent-1', 's1');
    localStorage.setItem('agenthub.simpleSession:agent-2', 's2');
    localStorage.setItem(SHELL_MODE_KEY, 'simple');
    localStorage.setItem(PRE_SIMPLE_TARGET_KEY, '{}');
    clearRetiredSimpleKeys();
    expect(localStorage.getItem('agenthub.simpleRosterOrder')).toBeNull();
    expect(localStorage.getItem('agenthub.simpleSession:agent-1')).toBeNull();
    expect(localStorage.getItem('agenthub.simpleSession:agent-2')).toBeNull();
    expect(localStorage.getItem(SHELL_MODE_KEY)).toBe('simple');
    expect(localStorage.getItem(PRE_SIMPLE_TARGET_KEY)).toBe('{}');
  });
});

describe('hubSidebarSessions', () => {
  it('lists chats the retired Simple view opened, so they stay reachable in Full Hub', () => {
    const rows = [
      { id: 'a', session_mode: 'consult', simple_chat: 1 },
      { id: 'b', session_mode: 'consult', simple_chat: 0 },
      { id: 'c', session_mode: 'chat' },
    ];
    expect(hubSidebarSessions(rows).map((row) => row.id)).toEqual(['a', 'b', 'c']);
  });

  it('leaves Orchestrate workers out of the Hub sidebar', () => {
    const rows = [
      { id: 'parent', session_mode: 'orchestrate' },
      { id: 'worker', spawned_from_session_id: 'parent' },
    ];
    expect(hubSidebarSessions(rows).map((row) => row.id)).toEqual(['parent']);
  });

  it('returns the same array when nothing is filtered', () => {
    const rows = [{ id: 'a' }, { id: 'b', simple_chat: 0 }];
    expect(hubSidebarSessions(rows)).toBe(rows);
  });
});
