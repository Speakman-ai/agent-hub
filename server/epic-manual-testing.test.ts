import { describe, expect, it } from 'vitest';
import { buildEpicManagerPreamble } from './orchestrate-mode-prompt.js';
import { buildEnrichedPrompt } from './chat.js';
import {
  EPIC_WORKER_MANUAL_TESTING_NOTE,
  buildEpicCompleteManualTestingSection,
} from './epic-manual-testing.js';

describe('epic manual testing guidance', () => {
  it('tells the epic manager not to hold the epic for verification', () => {
    const text = buildEpicManagerPreamble({
      project: { id: 'p', name: 'P' },
      epic: { id: 'e1', name: 'Epic' },
      maxWorkerAttempts: 3,
      holdLabel: 'hold',
    });
    expect(text).toContain('### Manual testing');
    expect(text).toContain('Never hold the epic for testing or verification');
  });

  it('tells the epic manager how to use and close spikes', () => {
    const text = buildEpicManagerPreamble({
      project: { id: 'p', name: 'P' },
      epic: { id: 'e1', name: 'Epic' },
      maxWorkerAttempts: 3,
      holdLabel: 'hold',
    });
    expect(text).toContain('### Spikes');
    expect(text).toContain('rewrite the build cards it affects');
    expect(text).toContain('Close a spike yourself');
    expect(text).toContain('PUT /api/projects/p/board/spec-items/<specItemId>');
  });

  it('lists shipped cards with their PR links in the completion section', () => {
    const text = buildEpicCompleteManualTestingSection([
      { id: 'c1', title: 'Payment form', pr_url: 'https://hub/pulls/7' },
      { id: 'c2', title: 'Receipt email', pr_url: null },
    ]).join('\n');
    expect(text).toContain('- `c1` Payment form (https://hub/pulls/7)');
    expect(text).toContain('- `c2` Receipt email');
    expect(text).toContain('Do not start workers');
  });

  it('adds the worker note only for sessions on an epic card', () => {
    const project = { id: 'p', name: 'P', cwd: '/tmp', ahw: '/tmp' } as Parameters<
      typeof buildEnrichedPrompt
    >[0];
    const agent = { id: 'a', name: 'A' } as Parameters<typeof buildEnrichedPrompt>[1];
    expect(buildEnrichedPrompt(project, agent, { epicWorker: true })).toContain(
      EPIC_WORKER_MANUAL_TESTING_NOTE,
    );
    expect(buildEnrichedPrompt(project, agent, { epicWorker: false })).not.toContain(
      EPIC_WORKER_MANUAL_TESTING_NOTE,
    );
  });
});
