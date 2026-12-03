import { statusText, statusTooltip } from './status.js';

const card = { id: 'abcdef1234', shortId: 'abcdef12', title: 'Fix the thing' };

describe('statusText', () => {
  it('shows the card and the branch', () => {
    expect(statusText(card, 'main')).toBe(
      '$(checklist) abcdef12 Fix the thing  $(git-branch) main',
    );
  });

  it('shows the branch alone without a card', () => {
    expect(statusText(null, 'agent-hub/dev/session-1')).toBe(
      '$(git-branch) agent-hub/dev/session-1',
    );
  });

  it('falls back to the name with neither', () => {
    expect(statusText(null, null)).toBe('$(comment-discussion) Agent Hub');
  });

  it('truncates long titles and keeps Hub text from rendering as icons', () => {
    const text = statusText({ ...card, title: `$(alert) ${'x'.repeat(80)}` }, null);
    expect(text).not.toContain('$(alert)');
    expect(text.length).toBeLessThan(70);
    expect(text.endsWith('…')).toBe(true);
  });

  it('puts the full title in the tooltip', () => {
    expect(statusTooltip(card, 'main')).toBe(
      'Agent Hub: click to focus the session chat\nCard abcdef12: Fix the thing\nBranch: main',
    );
  });
});
