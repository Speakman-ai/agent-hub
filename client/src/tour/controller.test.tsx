import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TourOutcome } from './types';

const getMyTours = vi.fn();
const putMyTour = vi.fn();
vi.mock('../utils/api', () => ({ api: { getMyTours, putMyTour } }));
vi.mock('./suppress', () => ({ tourAutoStartSuppressed: () => false }));

type Run = { stepIds: string[]; onEnd: (o: TourOutcome) => void };
const runs: Run[] = [];
vi.mock('./driverTour', () => ({
  resolveTourSteps: (steps: Array<{ id: string }>) =>
    steps.map((step) => ({ step, element: null })),
  runDriverTour: (opts: {
    steps: Array<{ step: { id: string } }>;
    onEnd: (o: TourOutcome) => void;
  }) => {
    runs.push({ stepIds: opts.steps.map((s) => s.step.id), onEnd: opts.onEnd });
    return { stop: () => opts.onEnd('aborted') };
  },
}));

const controller = await import('./controller');
const { setGatewayProjectHint } = await import('../utils/gatewayProject');
const { codeViewWorkbenchHeld } = await import('../components/codeview/codeViewModel');
const { useTourAutoStart, useReplayTourEvent, REPLAY_TOUR_EVENT, isTourRunning } = controller;

const ALL = [
  'welcome',
  'projects',
  'new-session',
  'composer',
  'finalize',
  'board',
  'connections',
  'done',
];

beforeEach(() => {
  setGatewayProjectHint(null, 'local');
  controller.resetTourControllerForTests();
  runs.length = 0;
  getMyTours.mockReset().mockResolvedValue({ tours: [] });
  putMyTour.mockReset().mockResolvedValue({});
});

function autoStart(hasProject: boolean, enabled = true) {
  return renderHook(
    (props: { hasProject: boolean; enabled: boolean }) =>
      useTourAutoStart('main', {
        enabled: props.enabled,
        context: { hasProject: props.hasProject },
      }),
    { initialProps: { hasProject, enabled } },
  );
}

describe('main tour auto-start', () => {
  it('starts once for a user with no state, stores dismissed, and stays away', async () => {
    const hook = autoStart(true);
    await waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0].stepIds).toEqual(ALL);
    expect(isTourRunning()).toBe(true);

    act(() => runs[0].onEnd('dismissed'));
    expect(putMyTour).toHaveBeenCalledWith('main', {
      status: 'dismissed',
      version: 1,
      completedParts: [],
    });
    hook.rerender({ hasProject: true, enabled: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toHaveLength(1);
    hook.unmount();

    // Reload or another device: the server remembers.
    controller.resetTourControllerForTests();
    getMyTours.mockResolvedValue({
      tours: [{ tourId: 'main', status: 'dismissed', version: 1, completedParts: [] }],
    });
    autoStart(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toHaveLength(1);
  });

  it('runs part A with no project, then part B when a project opens', async () => {
    const hook = autoStart(false);
    await waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0].stepIds).toEqual(['welcome', 'projects', 'done']);
    act(() => runs[0].onEnd('completed'));
    expect(putMyTour).toHaveBeenLastCalledWith('main', {
      status: 'completed',
      version: 1,
      completedParts: ['a'],
    });

    hook.rerender({ hasProject: true, enabled: true });
    await waitFor(() => expect(runs).toHaveLength(2));
    expect(runs[1].stepIds).toEqual([
      'new-session',
      'composer',
      'finalize',
      'board',
      'connections',
    ]);
    act(() => runs[1].onEnd('completed'));
    expect(putMyTour).toHaveBeenLastCalledWith('main', {
      status: 'completed',
      version: 1,
      completedParts: ['a', 'b'],
    });
  });

  it('waits while not enabled, and does nothing when state cannot load', async () => {
    const hook = autoStart(true, false);
    await new Promise((r) => setTimeout(r, 20));
    expect(getMyTours).not.toHaveBeenCalled();
    getMyTours.mockRejectedValue(new Error('offline'));
    hook.rerender({ hasProject: true, enabled: true });
    await waitFor(() => expect(getMyTours).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toHaveLength(0);
  });
});

const CODE = ['chat', 'changes', 'commits', 'browser', 'finalize', 'editor'];

describe('code mode tour auto-start', () => {
  function codeAutoStart(enabled = true) {
    return renderHook(
      (props: { enabled: boolean }) =>
        useTourAutoStart('code-mode', { enabled: props.enabled, context: {} }),
      { initialProps: { enabled } },
    );
  }

  it('waits for a running main tour, then starts once and not again after it ends', async () => {
    expect(controller.startTour('main')).toBe(true);
    const hook = codeAutoStart();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toHaveLength(1);
    expect(controller.getRunningTourId()).toBe('main');

    act(() => runs[0].onEnd('completed'));
    await waitFor(() => expect(runs).toHaveLength(2));
    expect(controller.getRunningTourId()).toBe('code-mode');
    expect(runs[1].stepIds).toEqual(CODE);

    act(() => runs[1].onEnd('completed'));
    expect(putMyTour).toHaveBeenCalledWith('code-mode', {
      status: 'completed',
      version: 1,
      completedParts: ['code'],
    });
    hook.rerender({ enabled: false });
    hook.rerender({ enabled: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toHaveLength(2);
    hook.unmount();
  });

  it('stays away for a user who dismissed it, and until Code mode is on screen', async () => {
    const hook = codeAutoStart(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(getMyTours).not.toHaveBeenCalled();
    getMyTours.mockResolvedValue({
      tours: [{ tourId: 'code-mode', status: 'dismissed', version: 1, completedParts: [] }],
    });
    hook.rerender({ enabled: true });
    await waitFor(() => expect(getMyTours).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toHaveLength(0);
  });
});

describe('replay', () => {
  it('replays the surface tour when the event names none', () => {
    let surface = 'code-mode';
    const hook = renderHook(() => useReplayTourEvent(() => surface));
    act(() => {
      window.dispatchEvent(new CustomEvent(REPLAY_TOUR_EVENT, { detail: {} }));
    });
    expect(runs.map((r) => r.stepIds)).toEqual([CODE]);
    surface = 'main';
    act(() => {
      window.dispatchEvent(new CustomEvent(REPLAY_TOUR_EVENT));
    });
    expect(runs[1].stepIds).toEqual(ALL);
    expect(controller.getRunningTourId()).toBe('main');
    hook.unmount();
  });

  it('runs the full tour from the replay event even after it was finished', async () => {
    getMyTours.mockResolvedValue({
      tours: [{ tourId: 'main', status: 'completed', version: 1, completedParts: ['a', 'b'] }],
    });
    const flags = window as unknown as Record<string, unknown>;
    const hook = renderHook(() => useReplayTourEvent());
    expect(flags[controller.REPLAY_TOUR_READY_FLAG]).toBe(true);
    act(() => {
      window.dispatchEvent(new CustomEvent(REPLAY_TOUR_EVENT, { detail: { tourId: 'main' } }));
    });
    expect(runs).toHaveLength(1);
    expect(runs[0].stepIds).toEqual(ALL);
    hook.unmount();
    expect(flags[controller.REPLAY_TOUR_READY_FLAG]).toBeUndefined();
  });

  it('refuses to start a second tour over a running one', () => {
    expect(controller.startTour('main')).toBe(true);
    expect(controller.startTour('main')).toBe(false);
    expect(controller.getRunningTourId()).toBe('main');
  });

  it('holds the desktop workbench while a tour runs, so the native editor cannot cover it', () => {
    expect(codeViewWorkbenchHeld()).toBe(false);
    controller.startTour('main');
    expect(codeViewWorkbenchHeld()).toBe(true);
    act(() => runs[0].onEnd('completed'));
    expect(codeViewWorkbenchHeld()).toBe(false);

    controller.replayTour('main');
    expect(codeViewWorkbenchHeld()).toBe(true);
    controller.stopTour();
    expect(codeViewWorkbenchHeld()).toBe(false);
  });
});

describe('Hub scope', () => {
  const HUB = 'https://hub.example.com';

  it('loads and decides per Hub: a local dismissal does not hide a linked Hub tour', async () => {
    setGatewayProjectHint('local-p', 'local');
    autoStart(true);
    await waitFor(() => expect(runs).toHaveLength(1));
    act(() => runs[0].onEnd('dismissed'));
    expect(putMyTour).toHaveBeenCalledTimes(1);

    act(() => setGatewayProjectHint('hub-p', HUB));
    await waitFor(() => expect(runs).toHaveLength(2));
    expect(getMyTours).toHaveBeenCalledTimes(2);
    expect(runs[1].stepIds).toEqual(ALL);
  });

  it('does not write a run to a Hub other than the one it started on', async () => {
    setGatewayProjectHint('local-p', 'local');
    expect(controller.startTour('main')).toBe(true);
    setGatewayProjectHint('hub-p', HUB);
    act(() => runs[0].onEnd('completed'));
    await Promise.resolve();
    expect(putMyTour).not.toHaveBeenCalled();

    setGatewayProjectHint('local-p', 'local');
    expect(controller.startTour('main')).toBe(true);
    act(() => runs[1].onEnd('completed'));
    expect(putMyTour).toHaveBeenCalledTimes(1);
  });

  it('drops a load that finished after the scope moved', async () => {
    let resolve!: (v: unknown) => void;
    getMyTours.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    setGatewayProjectHint('local-p', 'local');
    const pending = controller.loadTourStates();
    setGatewayProjectHint('hub-p', HUB);
    resolve({ tours: [] });
    expect(await pending).toBeNull();
  });
});
