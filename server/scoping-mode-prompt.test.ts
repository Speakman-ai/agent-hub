import { describe, expect, it } from 'vitest';
import { buildScopingModePreamble } from './scoping-mode-prompt.js';

describe('buildScopingModePreamble', () => {
  const base = { projectName: 'agent-hub', projectId: 'agent-hub' };

  it('mandates at least one phase per epic in the hierarchy contract', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('at least one phase');
  });

  it('rules the agent must never leave an epic with zero phases', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('Never leave an epic with zero phases.');
    expect(out).toMatch(/always create at least one phase/);
  });

  it('requires sequential phases and verifies prerequisite order before dispatch', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('Phase 2 must not start until every card in Phase 1 is Done');
    expect(out).toContain('sortByDependencies');
    expect(out).toContain('/api/projects/agent-hub/board/phases/reorder');
    expect(out).toContain('split or regroup');
  });

  it('keeps tickets that change the same source files out of one phase', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain("Name each ticket's main files");
    expect(out).toContain('put them in different phases or add a blocker between them');
    expect(out).toContain('`.agent-hub/features.yaml`');
  });

  it('still requires every implementation ticket to belong to a phase', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('Every implementation ticket should belong to a phase');
  });

  it('forbids manual testing or verification tickets', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('Do not create tickets, phases, or blockers for manual testing');
    expect(out).toContain('manual testing steps when the epic completes');
  });

  it('lets the planner file spikes that close by locking their spec item', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('Every ticket must ship code, except a spike');
    expect(out).toContain('### Spikes');
    expect(out).toContain('POST /api/projects/agent-hub/board/spec-items/<specItemId>/spike');
    expect(out).toContain('A spike closes itself');
    expect(out).toContain('The epic manager can also close it');
  });

  it('leaves spike filing guidance out of a spike session', () => {
    const out = buildScopingModePreamble({ ...base, spikeCodeAllowed: true });
    expect(out).not.toContain('### Spikes');
  });

  it('asks to start the epic in this session once scoping is done', () => {
    const out = buildScopingModePreamble({
      ...base,
      linkedEpic: { id: 'epic-1', name: 'Connections' } as import('./types.js').KanbanEpicRow,
    });
    expect(out).toContain('## Epic mode');
    expect(out).toContain('Planning is on');
    expect(out).toContain('"askId": "start-epic"');
    expect(out).toContain('Start the epic');
    expect(out).toContain('same Epic mode session');
    expect(out).toContain('does not switch to Orchestrate');
    expect(out).toContain('do not open another session');
  });

  it('does not offer to start the epic from a spike session', () => {
    const out = buildScopingModePreamble({
      ...base,
      linkedEpic: { id: 'epic-1', name: 'Connections' } as import('./types.js').KanbanEpicRow,
      spikeCodeAllowed: true,
    });
    expect(out).not.toContain('"askId": "start-epic"');
    expect(out).not.toContain('### When scoping is done');
  });

  it('forbids building in a plain scoping session, even one with a worktree', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('**Do not build anything.**');
    expect(out).toMatch(/do not edit, create, or delete repo files/);
    expect(out).toContain('agenthub:forward');
  });

  it('tells an unlinked scoping session to create the epic before any ticket', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('**No epic is linked yet. Create it before anything else.**');
    expect(out).toContain('without waiting to be asked');
    expect(out).toContain('epics.sh create');
    expect(out).toContain('Never leave scoped tickets loose on the board without an epic.');
  });

  it('forbids a forward card before the epic exists', () => {
    const out = buildScopingModePreamble(base);
    expect(out).toContain('Never offer a forward card before the epic exists');
    expect(out).toContain(
      'Do not offer an `agenthub:forward` card or start any session until the epic exists',
    );
  });

  it('drops the create-epic steps once an epic is linked', () => {
    const out = buildScopingModePreamble({
      ...base,
      linkedEpic: { id: 'epic-1', name: 'Connections' } as import('./types.js').KanbanEpicRow,
    });
    expect(out).not.toContain('No epic is linked yet');
    expect(out).toContain('Tickets you create from this session join it automatically.');
  });

  it('lets a spike edit code instead of forbidding it', () => {
    const out = buildScopingModePreamble({ ...base, spikeCodeAllowed: true });
    expect(out).not.toContain('Do not build anything');
    expect(out).toContain('**This is a spike:**');
  });

  describe('linked spec item', () => {
    const linkedSpecItem = {
      id: 'spec-1',
      tag: 'RETAIN',
      title: 'Keep spike code?',
    } as import('./types.js').KanbanEpicSpecItemRow;

    it('keeps decide-for-me sessions code-free', () => {
      const out = buildScopingModePreamble({ ...base, linkedSpecItem });
      expect(out).toContain('**No code, no PRs, no Finalize.**');
      expect(out).toContain('**research-only**');
    });

    it('lets a spike with a worktree run code but never ship it', () => {
      const out = buildScopingModePreamble({ ...base, linkedSpecItem, spikeCodeAllowed: true });
      expect(out).not.toContain('No code');
      expect(out).not.toContain('research-only');
      expect(out).toMatch(/may edit and run code in this worktree/);
      expect(out).toMatch(/No Finalize, no push, no PRs/);
    });
  });

  it('asks nobody anything when nobody is there', () => {
    const out = buildScopingModePreamble({ ...base, unattended: true });
    expect(out).toContain('This run is unattended');
    expect(out).not.toContain('agenthub:ask');
    expect(out).not.toContain('/spike');
    expect(out).toContain('Every implementation ticket should belong to a phase');
  });
});
