import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveTourSteps, runDriverTour, type TourRunHandle } from './driverTour';
import type { TourStep } from './types';

const steps: TourStep[] = [
  { id: 'hello', part: 'a', title: 'Hello', body: 'Welcome body' },
  { id: 'two', part: 'a', anchor: 'two', title: 'Two', body: 'Second body' },
  {
    id: 'bye',
    part: 'a',
    title: 'Bye',
    body: 'Web bye',
    desktopBody: 'Desktop bye',
  },
];

let handle: TourRunHandle | null = null;
afterEach(() => {
  handle?.stop();
  handle = null;
  document.body.innerHTML = '';
});

async function flush() {
  await vi.waitFor(() => expect(document.querySelector('.driver-popover')).not.toBeNull());
}

function popoverText() {
  return document.querySelector('.driver-popover-description')?.textContent;
}

function start(onEnd = vi.fn(), desktop = false) {
  const anchor = document.createElement('div');
  anchor.dataset.tour = 'two';
  document.body.appendChild(anchor);
  handle = runDriverTour({
    steps: resolveTourSteps(steps, (a) => (a === 'two' ? anchor : null)),
    desktop,
    onEnd,
  });
  return onEnd;
}

describe('resolveTourSteps', () => {
  it('drops a skip step whose anchor is missing and centers a center step', () => {
    const resolved = resolveTourSteps(
      [
        { id: 'x', part: 'a', anchor: 'gone', title: 'X', body: 'x' },
        { id: 'y', part: 'a', anchor: 'gone', whenMissing: 'center', title: 'Y', body: 'y' },
      ],
      () => null,
    );
    expect(resolved.map((r) => r.step.id)).toEqual(['y']);
    expect(resolved[0].element?.()).toBeNull();
  });

  it('looks a center step anchor up again when the step shows', () => {
    let el: HTMLElement | null = null;
    const [r] = resolveTourSteps(
      [{ id: 'y', part: 'a', anchor: 'late', whenMissing: 'center', title: 'Y', body: 'y' }],
      () => el,
    );
    expect(r.element?.()).toBeNull();
    el = document.createElement('div');
    expect(r.element?.()).toBe(el);
  });
});

describe('runDriverTour', () => {
  it('shows Start and Skip on the first card; Skip dismisses', async () => {
    const onEnd = start();
    await flush();
    expect(popoverText()).toBe('Welcome body');
    expect(document.querySelector('.driver-popover-next-btn')?.textContent).toBe('Start');
    expect(document.querySelector('.driver-popover')?.hasAttribute('data-workbench-overlay')).toBe(
      true,
    );
    (document.querySelector('[data-testid="tour-skip"]') as HTMLButtonElement).click();
    expect(onEnd).toHaveBeenCalledWith('dismissed');
  });

  it('completes on Done after the last step, with the desktop copy in the app', async () => {
    const onEnd = start(vi.fn(), true);
    await flush();
    const next = () =>
      (document.querySelector('.driver-popover-next-btn') as HTMLButtonElement).click();
    next();
    await vi.waitFor(() => expect(popoverText()).toBe('Second body'));
    expect(document.querySelector('[data-testid="tour-skip"]')).toBeNull();
    next();
    await vi.waitFor(() => expect(popoverText()).toBe('Desktop bye'));
    expect(document.querySelector('.driver-popover-next-btn')?.textContent).toBe('Done');
    next();
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith('completed'));
  });

  it('Esc dismisses', async () => {
    const onEnd = start();
    await flush();
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith('dismissed'));
  });

  it('runs a step action and moves on', async () => {
    const run = vi.fn();
    const onEnd = vi.fn();
    handle = runDriverTour({
      steps: [
        {
          step: { id: 'only', part: 'a', title: 'T', body: 'B', action: { label: 'Go', run } },
          element: null,
        },
      ],
      desktop: false,
      onEnd,
    });
    await flush();
    (document.querySelector('[data-testid="tour-action-only"]') as HTMLButtonElement).click();
    expect(run).toHaveBeenCalled();
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith('completed'));
  });

  it('stop() ends as aborted', async () => {
    const onEnd = start();
    await flush();
    handle!.stop();
    expect(onEnd).toHaveBeenCalledWith('aborted');
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});
