import { describe, expect, it } from 'vitest';
import { CODE_MODE_TOUR } from './steps/codeMode';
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
