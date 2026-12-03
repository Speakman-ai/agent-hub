import { describe, expect, it } from 'vitest';
import { buildEnrichedPrompt } from './chat.js';
import { buildEpicManagerPreamble } from './orchestrate-mode-prompt.js';
import { buildScopingModePreamble } from './scoping-mode-prompt.js';
import {
  EPIC_SCOPING_SPEC_COVERAGE_RULE,
  EPIC_SCOPING_SPEC_COVERAGE_STEP,
  EPIC_WORKER_SPEC_GAP_NOTE,
  buildEpicCompleteSpecAuditSection,
  formatEpicSpecForWorker,
  joinEpicWorkerContext,
} from './epic-spec-coverage.js';
import type { KanbanEpicRow } from './types.js';

describe('epic spec coverage', () => {
  it('requires a spec coverage list before the scoping session offers to start the epic', () => {
    const text = buildScopingModePreamble({
      projectName: 'P',
      linkedEpic: { id: 'e1', name: 'Epic' } as KanbanEpicRow,
    });
    expect(text).toContain(EPIC_SCOPING_SPEC_COVERAGE_RULE);
    const step = text.indexOf(EPIC_SCOPING_SPEC_COVERAGE_STEP);
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(text.indexOf('agenthub:ask'));
  });

  it('gives epic workers the spec-gap rule, and no one else', () => {
    const project = { id: 'p', name: 'P', cwd: '/tmp', ahw: '/tmp' } as Parameters<
      typeof buildEnrichedPrompt
    >[0];
    const agent = { id: 'a', name: 'A' } as Parameters<typeof buildEnrichedPrompt>[1];
    expect(buildEnrichedPrompt(project, agent, { epicWorker: true })).toContain(
      EPIC_WORKER_SPEC_GAP_NOTE,
    );
    expect(buildEnrichedPrompt(project, agent, { epicWorker: false })).not.toContain(
      EPIC_WORKER_SPEC_GAP_NOTE,
    );
  });

  it('tells the worker a wiki note or code comment does not replace a follow-up card', () => {
    expect(EPIC_WORKER_SPEC_GAP_NOTE).toContain('create a follow-up card in the same epic');
    expect(EPIC_WORKER_SPEC_GAP_NOTE).toContain('does not count');
  });

  it('puts the epic description in the worker context ahead of locked decisions', () => {
    const spec = formatEpicSpecForWorker({
      name: 'Desktop-run sessions',
      description: 'Spec: wiki desktop-run-sessions-spec',
    });
    expect(spec).toContain('## Epic spec: Desktop-run sessions');
    expect(spec).toContain('Spec: wiki desktop-run-sessions-spec');
    const joined = joinEpicWorkerContext(spec, '## Epic spec decisions\n\nX');
    expect(joined!.indexOf('## Epic spec: ')).toBeLessThan(
      joined!.indexOf('## Epic spec decisions'),
    );
  });

  it('skips an epic with no description and shortens a very long one', () => {
    expect(formatEpicSpecForWorker({ name: 'E', description: '  ' })).toBeNull();
    expect(formatEpicSpecForWorker(null)).toBeNull();
    expect(joinEpicWorkerContext(null, '', undefined)).toBeNull();
    const long = formatEpicSpecForWorker({ name: 'E', description: 'x'.repeat(20_000) })!;
    expect(long.length).toBeLessThan(9_000);
    expect(long).toContain('Spec shortened');
  });

  it('asks the manager to file cards for spec gaps without starting workers', () => {
    const text = buildEpicCompleteSpecAuditSection([{ id: 'c1', title: 'A' }]).join('\n');
    expect(text).toContain('1 card(s) that shipped');
    expect(text).toContain('create a card in this epic');
    expect(text).toContain('Do not start workers');
  });

  it('adds the spec coverage section to the epic manager preamble', () => {
    const text = buildEpicManagerPreamble({
      project: { id: 'p', name: 'P' },
      epic: { id: 'e1', name: 'Epic' },
      maxWorkerAttempts: 3,
      holdLabel: 'hold',
    });
    expect(text).toContain('### Spec coverage');
    expect(text).toContain('Briefs must not narrow the spec');
  });
});
