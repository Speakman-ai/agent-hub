import { describe, expect, it } from 'vitest';
import { sidebarContentFor } from './sidebarContent';

describe('sidebarContentFor', () => {
  it('follows the top bar view', () => {
    expect(sidebarContentFor({ view: 'chat', hasCodeSession: false })).toBe('sessions');
    expect(sidebarContentFor({ view: 'code', hasCodeSession: true })).toBe('code-changes');
    expect(sidebarContentFor({ view: 'code', hasCodeSession: false })).toBe('code-pick');
    expect(sidebarContentFor({ view: 'board', hasCodeSession: true })).toBe('board');
  });

  it('keeps the sessions list beside a Code view that shows the editor sidebar', () => {
    expect(
      sidebarContentFor({ view: 'code', hasCodeSession: true, codeSessionUsesEditorSidebar: true }),
    ).toBe('sessions');
    expect(
      sidebarContentFor({
        view: 'code',
        hasCodeSession: false,
        codeSessionUsesEditorSidebar: true,
      }),
    ).toBe('code-pick');
  });

  it('shows the Hub destinations while a Hub pane is open', () => {
    expect(sidebarContentFor({ view: null, hasCodeSession: false, hubActive: true })).toBe('hub');
    expect(sidebarContentFor({ view: 'chat', hasCodeSession: false, hubActive: false })).toBe(
      'sessions',
    );
  });

  it('keeps the sessions list on project pages like Wiki or QA', () => {
    expect(sidebarContentFor({ view: null, hasCodeSession: false })).toBe('sessions');
  });

  it('hides the sessions list while the Repository view is open', () => {
    expect(sidebarContentFor({ view: 'repo', hasCodeSession: false })).toBe('empty');
    expect(sidebarContentFor({ view: 'repo', hasCodeSession: true })).toBe('empty');
  });
});
