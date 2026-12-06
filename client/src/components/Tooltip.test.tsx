import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import Tooltip, { TOOLTIP_DELAY_MS } from './Tooltip';

function setup(onFocus = vi.fn()) {
  render(
    <Tooltip label="New folder">
      <button type="button" aria-label="New folder" onFocus={onFocus}>
        x
      </button>
    </Tooltip>,
  );
  return screen.getByRole('button', { name: 'New folder' });
}

describe('Tooltip', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([false, true])(
    'carries Code styling into its portal only for a Code trigger (%s)',
    (code) => {
      render(
        <div className={code ? 'code-view-surface' : undefined}>
          <Tooltip label="Layout">
            <button>Layout</button>
          </Tooltip>
        </div>,
      );
      fireEvent.focus(screen.getByRole('button', { name: 'Layout' }));
      act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
      expect(screen.getByRole('tooltip').classList.contains('code-view-surface')).toBe(code);
      expect(screen.getByRole('tooltip')).toHaveAttribute('data-workbench-overlay');
    },
  );

  it('shows on hover only after the delay and wires aria-describedby', () => {
    const btn = setup();
    fireEvent.mouseEnter(btn);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(btn).not.toHaveAttribute('aria-describedby');

    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('New folder');
    expect(btn.getAttribute('aria-describedby')).toBe(tip.id);
  });

  it('hides on mouse leave', () => {
    const btn = setup();
    fireEvent.mouseEnter(btn);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
    fireEvent.mouseLeave(btn);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('does not show if the pointer leaves before the delay', () => {
    const btn = setup();
    fireEvent.mouseEnter(btn);
    fireEvent.mouseLeave(btn);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS * 2));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows on keyboard focus, keeps the child handler, and hides on blur', () => {
    const onFocus = vi.fn();
    const btn = setup(onFocus);
    fireEvent.focus(btn);
    expect(onFocus).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.blur(btn);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(btn).not.toHaveAttribute('aria-describedby');
  });

  it('hides on Escape', () => {
    const btn = setup();
    fireEvent.focus(btn);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('renders into document.body so scrolling containers do not clip it', () => {
    const btn = setup();
    fireEvent.mouseEnter(btn);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
    expect(screen.getByRole('tooltip').parentElement).toBe(document.body);
  });
});
