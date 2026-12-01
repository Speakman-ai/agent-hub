import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ReflectorSection from './ReflectorSection';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: { updateProject: vi.fn(async () => ({})) },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ReflectorSection', () => {
  it('defaults off with no cap input, and turns on through updateProject', async () => {
    const onProjectsChange = vi.fn();
    render(<ReflectorSection project={{ id: 'p1' }} onProjectsChange={onProjectsChange} />);
    const toggle = screen.getByTestId('project-reflector-p1');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('project-reflector-cap-p1')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('p1', { reflector: { enabled: true } }),
    );
    expect(onProjectsChange).toHaveBeenCalled();
  });

  it('saves a valid daily cap and resets an invalid one', async () => {
    render(<ReflectorSection project={{ id: 'p1', reflector: { enabled: true } }} />);
    const input = screen.getByTestId('project-reflector-cap-p1') as HTMLInputElement;
    expect(input.value).toBe('3');
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);
    expect(input.value).toBe('3');
    expect(api.updateProject).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '7' } });
    fireEvent.blur(input);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('p1', { reflector: { dailyCap: 7 } }),
    );
  });
});
