import { describe, expect, it } from 'vitest';
import { drawerContentFor } from './drawerContent';

describe('drawerContentFor', () => {
  it('follows the Chat, Code and Board tabs', () => {
    expect(drawerContentFor('Chat', undefined)).toBe('sessions');
    expect(drawerContentFor('SessionChanges', { sessionId: 's1' })).toBe('code-changes');
    expect(drawerContentFor('SessionChanges', { projectId: 'p1' })).toBe('code-pick');
    expect(drawerContentFor('SessionFile', { sessionId: 's1', path: 'a.ts' })).toBe('code-changes');
    expect(drawerContentFor('Kanban', { projectId: 'p1' })).toBe('board');
    expect(drawerContentFor('Epics', { projectId: 'p1' })).toBe('board');
  });

  it('lists the Hub destinations on Hub screens', () => {
    expect(drawerContentFor('Hub', { pane: 'todos' })).toBe('hub');
    expect(drawerContentFor('Gmail', undefined)).toBe('hub');
  });

  it('keeps the sessions list elsewhere', () => {
    expect(drawerContentFor('Settings', undefined)).toBe('sessions');
    expect(drawerContentFor(undefined, undefined)).toBe('sessions');
  });
});
