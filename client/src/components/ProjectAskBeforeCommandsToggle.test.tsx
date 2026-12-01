import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ProjectAskBeforeCommandsToggle from './ProjectAskBeforeCommandsToggle';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

(vi as any).mock('../utils/api.js', () => ({
  api: { updateProject: vi.fn() },
}));

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => false),
}));

const project = { id: 'notes', cwd: '/Users/me/notes', workInPlace: true };

beforeEach(() => {
  vi.clearAllMocks();
  (isLocalBundledDeployment as any).mockReturnValue(true);
  (api.updateProject as any).mockResolvedValue({});
});

describe('ProjectAskBeforeCommandsToggle', () => {
  it('renders nothing on a hosted Hub or for worktree projects', () => {
    (isLocalBundledDeployment as any).mockReturnValue(false);
    const hosted = render(<ProjectAskBeforeCommandsToggle project={project} />);
    expect(hosted.container.innerHTML).toBe('');
    hosted.unmount();
    (isLocalBundledDeployment as any).mockReturnValue(true);
    const worktree = render(
      <ProjectAskBeforeCommandsToggle project={{ ...project, workInPlace: false }} />,
    );
    expect(worktree.container.innerHTML).toBe('');
  });

  it('is off by default and turns on', async () => {
    const onProjectsChange = vi.fn();
    render(
      <ProjectAskBeforeCommandsToggle project={project} onProjectsChange={onProjectsChange} />,
    );
    const toggle = screen.getByTestId('project-ask-before-commands-notes');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('project-ask-before-commands-engines-notes')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    expect(api.updateProject).toHaveBeenCalledWith('notes', { askBeforeCommands: true });
  });

  it('names the engines it does not support when on', () => {
    render(<ProjectAskBeforeCommandsToggle project={{ ...project, askBeforeCommands: true }} />);
    expect(screen.getByTestId('project-ask-before-commands-engines-notes').textContent).toMatch(
      /Not supported for Cursor, Codex, or Gemini/,
    );
  });
});
