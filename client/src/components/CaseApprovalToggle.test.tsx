import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CaseApprovalToggle from './CaseApprovalToggle';

afterEach(cleanup);

function show(session: Record<string, unknown>, onChange = vi.fn().mockResolvedValue(undefined)) {
  const onError = vi.fn();
  render(
    <CaseApprovalToggle
      session={{ id: 's1', session_mode: 'chat', acceptance_case_state: 'none', ...session }}
      onChange={onChange}
      onError={onError}
    />,
  );
  return { onChange, onError, toggle: screen.queryByRole('switch') as HTMLButtonElement };
}

describe('CaseApprovalToggle', () => {
  it('reads Approve myself without a stored value, and switches to auto', async () => {
    const { toggle, onChange } = show({});
    expect(toggle.textContent).toContain('Approve myself');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith({ acceptance_case_approval: 'auto' });
    await waitFor(() => expect(toggle.disabled).toBe(false));
  });

  it('switches back from Auto approve', async () => {
    const { toggle, onChange } = show({ acceptance_case_approval: 'auto' });
    expect(toggle.textContent).toContain('Auto approve');
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith({ acceptance_case_approval: 'person' });
    await waitFor(() => expect(toggle.disabled).toBe(false));
  });

  it('is settled once the cases are approved, and open again when they are stale', () => {
    expect(show({ acceptance_case_state: 'approved' }).toggle.disabled).toBe(true);
    cleanup();
    expect(show({ acceptance_case_state: 'stale' }).toggle.disabled).toBe(false);
  });

  it('is not shown in a session that writes no code', () => {
    expect(show({ session_mode: 'consult' }).toggle).toBeNull();
  });

  it('reports a refused change', async () => {
    const { toggle, onError } = show({}, vi.fn().mockRejectedValue(new Error('Refused')));
    fireEvent.click(toggle);
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Refused'));
  });
});
