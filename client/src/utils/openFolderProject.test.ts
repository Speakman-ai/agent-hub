import { describe, it, expect } from 'vitest';
import { buildOpenFolderOnboardBody } from './openFolderProject';

describe('buildOpenFolderOnboardBody', () => {
  it('uses the picked folder as cwd with one dev agent and work-in-place on', () => {
    const body = buildOpenFolderOnboardBody({
      projectId: 'notes',
      name: 'Notes',
      path: ' /Users/me/notes ',
      color: '#6366F1',
      engine: '',
    });
    expect(body.project).toEqual({
      id: 'notes',
      name: 'Notes',
      cwd: '/Users/me/notes',
      color: '#6366F1',
      workInPlace: true,
    });
    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({ id: 'notes-dev', engine: 'claude-code' });
  });

  it('falls back to the id when the name is blank and keeps a chosen engine', () => {
    const body = buildOpenFolderOnboardBody({
      projectId: 'notes',
      name: '  ',
      path: '/x',
      color: '#000',
      engine: 'cursor-agent',
    });
    expect(body.project.name).toBe('notes');
    expect(body.agents[0].engine).toBe('cursor-agent');
  });
});
