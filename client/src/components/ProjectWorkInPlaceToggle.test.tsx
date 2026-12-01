import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ProjectWorkInPlaceToggle from './ProjectWorkInPlaceToggle';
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

describe('ProjectWorkInPlaceToggle', () => {
  it('renders nothing on a hosted Hub', () => {
    (isLocalBundledDeployment as any).mockReturnValue(false);
    const { container } = render(<ProjectWorkInPlaceToggle project={project} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing for a workflow project', () => {
    const { container } = render(
      <ProjectWorkInPlaceToggle project={{ ...project, mode: 'workflow' }} />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('turns work-in-place off on the local app', async () => {
    const onProjectsChange = vi.fn();
    render(<ProjectWorkInPlaceToggle project={project} onProjectsChange={onProjectsChange} />);
    const toggle = screen.getByTestId('project-work-in-place-notes');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    expect(api.updateProject).toHaveBeenCalledWith('notes', { workInPlace: false });
  });
});
