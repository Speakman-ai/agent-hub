import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeViewWorkbenchHeld, holdCodeViewWorkbench } from './codeViewModel';
import { rectsOverlap, useWorkbenchOverlays, workbenchOverlay } from './workbenchOverlay';

const rect = (x: number, y = 0, width = 100, height = 100) => ({ x, y, width, height });
const domRect = (x: number) => ({ ...rect(x), left: x, top: 0 }) as DOMRect;
afterEach(() => vi.restoreAllMocks());

it('requires positive overlapping area, including partial overlap, not touching edges', () => {
  expect(rectsOverlap(rect(0), rect(99))).toBe(true);
  expect(rectsOverlap(rect(0), rect(100))).toBe(false);
  expect(rectsOverlap(rect(0), rect(-100))).toBe(false);
  expect(rectsOverlap(rect(0), rect(0, 100))).toBe(false);
  expect(rectsOverlap(rect(0), rect(0, 0, 0))).toBe(false);
  expect(rectsOverlap(null, rect(0))).toBe(false);
});

function Harness({ active = true }: { active?: boolean }) {
  const slot = useRef(document.createElement('div'));
  slot.current.getBoundingClientRect = () => domRect(0);
  useWorkbenchOverlays(active, slot);
  return null;
}

describe('overlay registration', () => {
  it('ignores non-overlap, reacts to movement, and holds until the last nested popup closes', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      return domRect(Number(this.getAttribute('data-x') ?? 200));
    });
    const view = render(
      <>
        <Harness />
        <div {...workbenchOverlay} data-testid="outer" data-x="200" />
      </>,
    );
    expect(codeViewWorkbenchHeld()).toBe(false);
    const outer = view.getByTestId('outer');
    act(() => {
      outer.setAttribute('data-x', '50');
      window.dispatchEvent(new Event('resize'));
    });
    expect(codeViewWorkbenchHeld()).toBe(true);
    const nested = document.createElement('div');
    Object.entries(workbenchOverlay).forEach(([k, v]) => nested.setAttribute(k, v));
    nested.setAttribute('data-x', '20');
    await act(async () => {
      document.body.appendChild(nested);
      outer.setAttribute('data-x', '200');
    });
    expect(codeViewWorkbenchHeld()).toBe(true);
    await act(async () => nested.remove());
    expect(codeViewWorkbenchHeld()).toBe(false);
    view.unmount();
  });

  it('does not freeze hidden overlays or inactive Code views; cleans up independent drag holds', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(domRect(20));
    const view = render(
      <>
        <Harness active={false} />
        <div {...workbenchOverlay} />
      </>,
    );
    expect(codeViewWorkbenchHeld()).toBe(false);
    view.rerender(
      <>
        <Harness />
        <div {...workbenchOverlay} style={{ visibility: 'hidden' }} />
      </>,
    );
    expect(codeViewWorkbenchHeld()).toBe(false);
    view.rerender(
      <>
        <Harness />
        <div {...workbenchOverlay} />
      </>,
    );
    await waitFor(() => expect(codeViewWorkbenchHeld()).toBe(true));
    const release = holdCodeViewWorkbench();
    view.unmount();
    expect(codeViewWorkbenchHeld()).toBe(true);
    release();
    release();
    expect(codeViewWorkbenchHeld()).toBe(false);
  });
});

it('confirms page focus only after the opening interaction settles without any hold', async () => {
  const original = window.electronAPI;
  const confirmPageFocus = vi.fn();
  window.electronAPI = { codeView: { confirmPageFocus } } as unknown as NonNullable<
    Window['electronAPI']
  >;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(domRect(20));
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  const tick = () =>
    act(() => {
      const batch = [...frames];
      for (const [id, callback] of batch) {
        if (frames.delete(id)) callback(0);
      }
    });
  const view = render(
    <>
      <Harness />
    </>,
  );
  try {
    fireEvent.pointerDown(document.body);
    tick();
    tick();
    expect(confirmPageFocus).not.toHaveBeenCalled();
    fireEvent.click(document.body);
    view.rerender(
      <>
        <Harness />
        <div {...workbenchOverlay} />
      </>,
    );
    tick();
    tick();
    expect(confirmPageFocus).not.toHaveBeenCalled();
    view.rerender(
      <>
        <Harness />
      </>,
    );
    fireEvent.click(document.body);
    tick();
    tick();
    expect(confirmPageFocus).toHaveBeenCalledTimes(1);
    const release = holdCodeViewWorkbench();
    fireEvent.keyDown(document.body, { key: 'a' });
    tick();
    tick();
    expect(confirmPageFocus).toHaveBeenCalledTimes(1);
    release();
  } finally {
    view.unmount();
    window.electronAPI = original;
  }
});
