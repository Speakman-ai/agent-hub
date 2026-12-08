import { describe, expect, it } from 'vitest';
import { sidebarContentFor } from './sidebarContent';

describe('sidebarContentFor', () => {
  it('follows the top bar view', () => {
    expect(sidebarContentFor({ view: 'chat', hasCodeSession: false })).toBe('sessions');
    expect(sidebarContentFor({ view: 'code', hasCodeSession: true })).toBe('code-changes');
    expect(sidebarContentFor({ view: 'code', hasCodeSession: false })).toBe('code-pick');
    expect(sidebarContentFor({ view: 'board', hasCodeSession: true })).toBe('board');
  });

  it('keeps the sessions list on pages reached from More', () => {
    expect(sidebarContentFor({ view: null, hasCodeSession: false })).toBe('sessions');
  });
});
