/**
 * The only module that imports driver.js. Everything else describes tours as
 * plain step data (`types.ts`), so the library can be swapped here alone.
 */
import { driver, type DriveStep } from 'driver.js';
import 'driver.js/dist/driver.css';
import './tour.css';
import type { TourOutcome, TourStep } from './types';

export function tourAnchorSelector(anchor: string): string {
  return `[data-tour="${anchor}"]`;
}

/** The anchor's element when it is rendered and takes up space, else null. */
export function findTourAnchor(anchor: string, root: ParentNode = document): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>(tourAnchorSelector(anchor));
  for (const el of nodes) {
    if (el.getClientRects().length > 0) return el;
  }
  return null;
}

export interface ResolvedTourStep {
  step: TourStep;
  /**
   * The element to highlight, looked up when the step shows: the page can
   * change while the tour runs. Null for a centered card.
   */
  element: (() => HTMLElement | null) | null;
}

/**
 * Pair each step with a lookup of its anchor. A `skip` step whose anchor is not
 * on screen at start is dropped; a `center` step finds its anchor when it shows
 * and falls back to a centered card.
 */
export function resolveTourSteps(
  steps: TourStep[],
  find: (anchor: string) => HTMLElement | null = findTourAnchor,
): ResolvedTourStep[] {
  const out: ResolvedTourStep[] = [];
  for (const step of steps) {
    const anchor = step.anchor;
    if (!anchor) {
      out.push({ step, element: null });
      continue;
    }
    if (find(anchor) || step.whenMissing === 'center') {
      out.push({ step, element: () => find(anchor) });
    }
  }
  return out;
}

export interface TourRunHandle {
  /** End the run without storing anything. */
  stop: () => void;
}

export interface RunTourOptions {
  steps: ResolvedTourStep[];
  desktop: boolean;
  onEnd: (outcome: TourOutcome) => void;
}

export function runDriverTour({ steps, desktop, onEnd }: RunTourOptions): TourRunHandle {
  let explicit: TourOutcome | null = null;
  let ended = false;
  const end = (outcome: TourOutcome) => {
    if (ended) return;
    ended = true;
    onEnd(outcome);
  };

  const driveSteps: DriveStep[] = steps.map(({ step, element }, index) => {
    const first = index === 0;
    const last = index === steps.length - 1;
    const welcome = first && !step.anchor;
    return {
      // driver.js shows a centered card when the lookup returns nothing.
      ...(element ? { element: element as () => Element } : {}),
      popover: {
        title: step.title,
        description: desktop && step.desktopBody ? step.desktopBody : step.body,
        showButtons: first ? ['next'] : ['next', 'previous', 'close'],
        ...(welcome ? { nextBtnText: 'Start' } : {}),
        ...(last ? { doneBtnText: 'Done' } : {}),
        onPopoverRender: (popover, { driver: d }) => {
          popover.wrapper.setAttribute('data-workbench-overlay', '');
          const add = (label: string, testId: string, onClick: () => void) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            btn.className = 'agenthub-tour-extra-btn';
            btn.dataset.testid = testId;
            btn.addEventListener('click', onClick);
            popover.footerButtons.prepend(btn);
          };
          if (step.action) {
            const action = step.action;
            add(action.label, `tour-action-${step.id}`, () => {
              action.run();
              if (action.advance === false) return;
              if (d.hasNextStep()) d.moveNext();
              else {
                explicit = 'completed';
                d.destroy();
              }
            });
          }
          if (first) {
            add('Skip', 'tour-skip', () => {
              explicit = 'dismissed';
              d.destroy();
            });
          }
        },
      },
    };
  });

  const d = driver({
    steps: driveSteps,
    showProgress: steps.length > 1,
    progressText: '{{current}} of {{total}}',
    overlayClickBehavior: 'none',
    allowClose: true,
    popoverClass: 'agenthub-tour',
    stagePadding: 6,
    onDestroyed: (_el, _step, opts) => {
      const reason = opts.reason;
      if (explicit) end(explicit);
      else if (reason === 'done') end('completed');
      else if (reason === 'close' || reason === 'escape' || reason === 'overlay') end('dismissed');
      else end('aborted');
    },
  });

  d.drive();
  return {
    stop: () => {
      if (d.isActive()) d.destroy();
      end('aborted');
    },
  };
}
