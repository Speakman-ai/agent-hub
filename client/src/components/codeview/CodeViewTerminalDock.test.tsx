import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import CodeViewTerminalDock, {
  CODE_VIEW_TERMINAL_DEFAULT_HEIGHT,
  CODE_VIEW_TERMINAL_HEIGHT_KEY,
  CODE_VIEW_TERMINAL_MIN_HEIGHT,
} from './CodeViewTerminalDock';
import { clampPaneHeight, parseStoredPaneHeight } from '../../hooks/useResizablePaneHeight';

function setViewportHeight(h: number, fire = false) {
  window.innerHeight = h;
  if (fire) act(() => void window.dispatchEvent(new Event('resize')));
}

function renderDock() {
  render(
    <CodeViewTerminalDock>
      <div data-testid="term" />
    </CodeViewTerminalDock>,
  );
  return {
    dock: screen.getByTestId('code-view-terminal'),
    handle: screen.getByTestId('code-view-terminal-resize-handle'),
  };
}

describe('CodeViewTerminalDock', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    setViewportHeight(1000);
  });

  it('starts at the default height and renders the terminal', () => {
    const { dock } = renderDock();
    expect(dock.style.height).toBe(`${CODE_VIEW_TERMINAL_DEFAULT_HEIGHT}px`);
    expect(screen.getByTestId('term')).toBeInTheDocument();
  });

  it('grows when the top-edge handle is dragged up and saves the height', () => {
    const { dock, handle } = renderDock();
    fireEvent.pointerDown(handle, { button: 0, clientY: 600, pointerId: 1 });
    expect(document.body.style.cursor).toBe('row-resize');
    fireEvent.pointerMove(handle, { clientY: 500, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(dock.style.height).toBe(`${CODE_VIEW_TERMINAL_DEFAULT_HEIGHT + 100}px`);
    expect(window.localStorage.getItem(CODE_VIEW_TERMINAL_HEIGHT_KEY)).toBe(
      String(CODE_VIEW_TERMINAL_DEFAULT_HEIGHT + 100),
    );
    expect(document.body.style.cursor).toBe('');
  });

  it('never shrinks below the minimum or above 75% of the viewport', () => {
    const { dock, handle } = renderDock();
    fireEvent.pointerDown(handle, { button: 0, clientY: 600, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 2000, pointerId: 1 });
    expect(dock.style.height).toBe(`${CODE_VIEW_TERMINAL_MIN_HEIGHT}px`);
    fireEvent.pointerMove(handle, { clientY: -2000, pointerId: 1 });
    expect(dock.style.height).toBe('750px');
  });

  it('restores a saved height, caps it to a small window, and resets on double-click', () => {
    window.localStorage.setItem(CODE_VIEW_TERMINAL_HEIGHT_KEY, '600');
    const { dock, handle } = renderDock();
    expect(dock.style.height).toBe('600px');
    setViewportHeight(400, true);
    expect(dock.style.height).toBe('300px');
    setViewportHeight(1000, true);
    expect(dock.style.height).toBe('600px');
    fireEvent.doubleClick(handle);
    expect(dock.style.height).toBe(`${CODE_VIEW_TERMINAL_DEFAULT_HEIGHT}px`);
  });

  it('resizes from the keyboard', () => {
    const { dock, handle } = renderDock();
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(dock.style.height).toBe(`${CODE_VIEW_TERMINAL_DEFAULT_HEIGHT + 16}px`);
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(dock.style.height).toBe(`${CODE_VIEW_TERMINAL_MIN_HEIGHT}px`);
    fireEvent.keyDown(handle, { key: 'End' });
    expect(dock.style.height).toBe('750px');
    expect(handle.getAttribute('aria-valuenow')).toBe('750');
  });
});

describe('pane height helpers', () => {
  it('parses stored values without applying the viewport cap', () => {
    expect(parseStoredPaneHeight(null, 120, 320)).toBe(320);
    expect(parseStoredPaneHeight('abc', 120, 320)).toBe(320);
    expect(parseStoredPaneHeight('50', 120, 320)).toBe(120);
    expect(parseStoredPaneHeight('5000', 120, 320)).toBe(5000);
  });

  it('clamps to the viewport fraction', () => {
    const opts = { min: 120, viewportHeight: 800, maxViewportFraction: 0.75 };
    expect(clampPaneHeight(900, opts)).toBe(600);
    expect(clampPaneHeight(10, opts)).toBe(120);
    expect(clampPaneHeight(10, { ...opts, viewportHeight: 100 })).toBe(120);
  });
});
