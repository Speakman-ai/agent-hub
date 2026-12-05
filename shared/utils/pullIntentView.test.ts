import { describe, it, expect } from 'vitest';
import {
  buildPullIntentView,
  INTENT_PREVIEW_CHARS,
  INTENT_PREVIEW_LINES,
  type PullIntentRecord,
} from './pullIntentView';

function intent(over: Partial<PullIntentRecord> = {}): PullIntentRecord {
  return {
    sessionId: 's1',
    sessionName: 'Show intent on PRs',
    agentId: 'dev',
    agentName: 'Dev Agent',
    createdAt: '2026-12-01 09:00:00',
    promptVisible: true,
    prompt: 'Add an Intent panel',
    promptTruncated: false,
    promptAt: '2026-12-01 09:00:01',
    followUpCount: 0,
    ...over,
  };
}

describe('buildPullIntentView', () => {
  it('shows a short prompt in full with no footnote', () => {
    const v = buildPullIntentView(intent());
    expect(v.heading).toBe('Asked of Dev Agent in “Show intent on PRs”');
    expect(v.preview).toBe('Add an Intent panel');
    expect(v.collapsible).toBe(false);
    expect(v.footnote).toBeNull();
  });

  it('collapses prompts over the line limit', () => {
    const prompt = Array.from({ length: INTENT_PREVIEW_LINES + 3 }, (_, i) => `line ${i}`).join(
      '\n',
    );
    const v = buildPullIntentView(intent({ prompt }));
    expect(v.collapsible).toBe(true);
    expect(v.preview?.split('\n')).toHaveLength(INTENT_PREVIEW_LINES);
    expect(v.preview?.endsWith('…')).toBe(true);
    expect(v.prompt).toBe(prompt);
  });

  it('collapses one long line at the character limit', () => {
    const v = buildPullIntentView(intent({ prompt: 'a'.repeat(INTENT_PREVIEW_CHARS * 2) }));
    expect(v.collapsible).toBe(true);
    expect(v.preview).toHaveLength(INTENT_PREVIEW_CHARS + 1);
  });

  it('explains a hidden prompt and drops follow-up counts', () => {
    const v = buildPullIntentView(intent({ promptVisible: false, prompt: null, followUpCount: 3 }));
    expect(v.prompt).toBeNull();
    expect(v.footnote).toBe('The prompt is private to the session owner.');
  });

  it('notes follow-ups and server-side truncation', () => {
    const v = buildPullIntentView(intent({ followUpCount: 2, promptTruncated: true }));
    expect(v.footnote).toBe(
      '2 follow-up messages in the session. Prompt shortened; open the session for the rest.',
    );
  });

  it('falls back to the agent id when the agent has no name', () => {
    expect(buildPullIntentView(intent({ agentName: null, sessionName: '' })).heading).toBe(
      'Asked of dev',
    );
  });
});
