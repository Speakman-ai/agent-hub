import { describe, expect, it, vi } from 'vitest';
import type { CodeViewApi } from '../components/codeview/codeViewModel';
import { CODE_MODE_TOUR, codeModeTour, openEditorWalkthroughAction } from './steps/codeMode';
import { getTour, surfaceTourId } from './tours';

describe('Code mode tour', () => {
  it('is registered and follows the guide map', () => {
    expect(getTour('code-mode')).toBe(CODE_MODE_TOUR);
    expect(
      CODE_MODE_TOUR.steps.map((s) => [s.anchor, s.title, s.body, s.whenMissing ?? 'skip']),
    ).toEqual([
      ['code-chat', 'Chat', 'Same chat, next to the code.', 'skip'],
      [
        'code-changes',
        'Changes',
        'Everything this session changed compared with the target branch.',
        'skip',
      ],
      [
        'code-commits',
        'Commits',
        'The agent commits as it works. Each commit is listed here.',
        'skip',
      ],
      [
        'code-browser',
        'Open browser',
        'Your running app. The agent can see and drive it too.',
        'skip',
      ],
      ['finalize-button', 'Finalize', "Ship from here when you're happy.", 'skip'],
      ['code-editor', 'Editor', "There's more inside the editor.", 'center'],
    ]);
    expect(new Set(CODE_MODE_TOUR.steps.map((s) => s.part))).toEqual(new Set(['code']));
  });

  it('replays the tour of the surface on screen', () => {
    expect(surfaceTourId({ codeOnScreen: true })).toBe('code-mode');
    expect(surfaceTourId({ codeOnScreen: false })).toBe('main');
  });
});

describe('Code mode tour editor walkthrough button', () => {
  const editorStep = (def: ReturnType<typeof codeModeTour>) =>
    def.steps.find((s) => s.id === 'editor')!;
  const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };

  it('is absent on the web and where the desktop app has no editor bridge', () => {
    expect(CODE_MODE_TOUR.steps.find((s) => s.id === 'editor')!.action).toBeUndefined();
    expect(editorStep(codeModeTour(null)).action).toBeUndefined();
    const noFiles = { getState: vi.fn() } as unknown as CodeViewApi;
    expect(editorStep(codeModeTour(noFiles)).action).toBeUndefined();
  });

  it('opens the walkthrough in the shown session through the editor bridge', async () => {
    const files = vi.fn(async () => ({ ok: true as const }));
    const desktop = {
      files,
      getState: vi.fn(async () => ({
        shown: { ...ref, status: { state: 'ready' } },
        visible: true,
        loaded: [],
      })),
    } as unknown as CodeViewApi;
    const action = editorStep(codeModeTour(desktop)).action!;
    expect(action.label).toBe('Open editor walkthrough');
    expect(action.advance).toBeUndefined();
    action.run();
    await vi.waitFor(() => expect(files).toHaveBeenCalledWith({ ...ref, op: 'walkthrough' }));
  });

  it('does nothing when no session is shown', async () => {
    const files = vi.fn();
    const getState = vi.fn(async () => ({ shown: null, visible: false, loaded: [] }));
    const action = openEditorWalkthroughAction({ files, getState } as unknown as CodeViewApi)!;
    action.run();
    await vi.waitFor(() => expect(getState).toHaveBeenCalled());
    await Promise.resolve();
    expect(files).not.toHaveBeenCalled();
  });
});
