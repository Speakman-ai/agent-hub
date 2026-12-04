import { describe, expect, it } from 'vitest';
import {
  buildEpicManagerPreamble,
  buildEpicModeManagerLead,
  buildOrchestrateModePreamble,
} from './orchestrate-mode-prompt.js';

describe('buildEpicModeManagerLead', () => {
  it('keeps the chat in Epic mode and names the agent as the manager', () => {
    const out = buildEpicModeManagerLead();
    expect(out).toContain('## Epic mode');
    expect(out).toContain('Planning is off');
    expect(out).toContain('epic manager');
    expect(out).toContain('Do not switch this session to Orchestrate');
  });
});

describe('buildOrchestrateModePreamble', () => {
  it('tells the parent chat to start work with a forward card and not to ship', () => {
    const out = buildOrchestrateModePreamble({
      project: {
        id: 'agent-hub',
        name: 'Agent Hub',
        mode: 'dev',
        agents: [
          { id: 'docs', name: 'Docs', role: 'docs', engine: 'claude-code' },
          { id: 'dev', name: 'Dev', role: 'dev', engine: 'claude-code' },
          { id: 'writer', name: 'Writer', role: 'sub', engine: 'claude-code', isDev: false },
        ],
      },
      agentId: 'docs',
    });
    expect(out).toContain('Orchestrate');
    expect(out).toContain('```agenthub:forward');
    expect(out).toContain('"agentId": "dev"');
    expect(out).toContain('`dev` — Dev');
    expect(out).not.toContain('`docs`');
    expect(out).not.toContain('`writer`');
    expect(out).toContain('"mode": "manual"');
    expect(out).toContain('Do not start a session yourself.');
    expect(out).not.toContain('sessions.sh dispatch');
    expect(out).toContain('Do not** edit application source');
    expect(out).toContain('marked **Dev**');
  });

  it('offers only consult on a workflow project', () => {
    const out = buildOrchestrateModePreamble({
      project: { id: 'ops', name: 'Ops', mode: 'workflow', agents: [] },
      agentId: 'ops-agent',
    });
    expect(out).toContain('"mode": "consult"');
    expect(out).not.toContain('"mode": "manual"');
  });
});

describe('buildEpicManagerPreamble', () => {
  it('holds back a ready card that changes the same files as another', () => {
    const out = buildEpicManagerPreamble({
      project: { id: 'agent-hub', name: 'agent-hub' },
      epic: { id: 'e1', name: 'Code Mode' },
      maxWorkerAttempts: 3,
      holdLabel: 'hold',
    });
    expect(out).toContain('Do not start two ready cards that change the same source files');
    expect(out).toContain('add a blocker on the other');
  });
});
