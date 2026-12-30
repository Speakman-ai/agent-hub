import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../db.js', () => ({
  db: {},
  stmts: { getAgentSkillOverrides: { all: () => [] } },
}));

vi.mock('../wiki.js', () => ({
  getWikiContext: () => '',
}));

vi.mock('../routes/skills.js', () => ({
  collectSkillsFromDir: () => [],
  DEFAULT_SKILLS_DIR: '/tmp/no-skills',
}));

vi.mock('../config.js', () => ({
  default: { defaultModel: 'claude-sonnet-4-20250514' },
  defaultModelForEngine: () => 'claude-sonnet-4-20250514',
  buildSpawnEnv: () => ({}),
}));

const tmpBase = path.join(os.tmpdir(), `finalize-prompt-test-${Date.now()}`);

vi.mock('../project-paths.js', () => ({
  resolveProjectPaths: () => ({ skillsDir: path.join(tmpBase, 'skills'), contextFiles: {} }),
  contextFilePath: (_paths: unknown, filename: string) => {
    const p = path.join(tmpBase, filename);
    return existsSync(p) ? p : null;
  },
}));

const mockFindProject = vi.hoisted(() =>
  vi.fn((_id: string): import('../types.js').Project | null => null),
);

vi.mock('../project-model.js', () => ({
  allAgents: () => [],
  findProject: (id: string) => mockFindProject(id),
}));

import { buildEnrichedPrompt } from '../chat.js';
import { DEFAULT_CI_CONFIG_RELATIVE_PATH } from './finalize-keys.js';

function makeProject(overrides: Record<string, unknown> = {}) {
  return {
    id: 'proj-1',
    cwd: tmpBase,
    ahw: tmpBase,
    githubRepo: 'owner/repo',
    ...overrides,
  };
}

function makeAgent() {
  return {
    id: 'agent-1',
    name: 'Test Agent',
    cwd: tmpBase,
    workspace: tmpBase,
    systemPrompt: '',
  };
}

describe('buildEnrichedPrompt — Finalize configured', () => {
  beforeEach(() => {
    mockFindProject.mockReset();
    mockFindProject.mockImplementation(() => null);
    mkdirSync(path.join(tmpBase, 'skills'), { recursive: true });
    mkdirSync(path.join(tmpBase, '.agent-hub'), { recursive: true });
    writeFileSync(path.join(tmpBase, DEFAULT_CI_CONFIG_RELATIVE_PATH), 'steps: []\n');
  });

  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it('suppresses direct ship instructions when finalizeConfigured is true', () => {
    const prompt = buildEnrichedPrompt(makeProject() as never, makeAgent() as never, {
      isFirstMessage: true,
      finalizeConfigured: true,
    });
    expect(prompt).toContain('Finalize Code Changes — No Direct Ship');
    expect(prompt).toContain('must not run `git push` or `gh pr create`');
    expect(prompt).toContain("Bias to Action — Don't Ask, Just Build");
    expect(prompt).not.toMatch(/commit, push, and open the PR/i);
    expect(prompt).not.toMatch(/open the PR with `gh pr create`/i);
  });

  it('discourages full ci.yaml runs in-session when finalizeConfigured', () => {
    const prompt = buildEnrichedPrompt(makeProject() as never, makeAgent() as never, {
      isFirstMessage: true,
      finalizeConfigured: true,
    });
    expect(prompt).toContain('Do not run the full `.agent-hub/ci.yaml` suite in-session');
    expect(prompt).toContain('only run tests you added or changed');
    expect(prompt).toContain('Existing tests and broader lint/check suites run');
  });

  it('warns agents to commit in the session worktree, not project cwd', () => {
    const wt = path.join(tmpBase, 'session-wt');
    mkdirSync(wt, { recursive: true });
    const prompt = buildEnrichedPrompt(makeProject() as never, makeAgent() as never, {
      isFirstMessage: true,
      finalizeConfigured: true,
      useWorktree: true,
      sessionWorktreePath: wt,
      sessionWorktreeBranch: 'agent-hub/scorecard-dev/session-abc',
    });
    expect(prompt).toContain('Session worktree only');
    expect(prompt).toContain(wt);
    expect(prompt).toContain('agent-hub/scorecard-dev/session-abc');
    expect(prompt).toContain('different');
    expect(prompt).toContain(tmpBase);
  });

  it.each([
    { githubRepo: 'owner/repo' },
    { githubRepo: null, gitHost: 'agenthub' },
    { githubRepo: null },
  ])('requires local commits without CI for %j', (project) => {
    for (const sessionHasLinkedCard of [false, true]) {
      const prompt = buildEnrichedPrompt(makeProject(project) as never, makeAgent() as never, {
        isFirstMessage: true,
        finalizeConfigured: false,
        useWorktree: true,
        sessionHasLinkedCard,
      });
      expect(prompt).toContain('must not run `git push` or `gh pr create`');
      expect(prompt).toContain("Bias to Action — Don't Ask, Just Build");
      expect(prompt).not.toMatch(
        /commit, push|pushing, and opening|and push to the same branch|ship it\./i,
      );
      expect(prompt).toContain('Finalize Code Changes');
    }
  });

  it('closes Bias to Action with "do the work" instead of "ship it" when Finalize is on', () => {
    const prompt = buildEnrichedPrompt(makeProject() as never, makeAgent() as never, {
      isFirstMessage: true,
      finalizeConfigured: true,
    });
    expect(prompt).toContain('Everything else: do the work.');
    expect(prompt).not.toContain('Everything else: ship it.');
  });
});

// Prose for rules the session git guard enforces (branch ops, direct push) was
// cut to one line each. This pins the size of exactly the prompt text that
// carried it, for a first-turn dev session on a Finalize-configured worktree
// with a linked card, so it cannot grow back unnoticed. Only these pieces are
// measured, not whole sections, so unrelated additions elsewhere in a section
// do not trip it. Raise the budget only with a reason.
// Measured with this configuration on the same base, with server/chat.ts
// before and after the cut: these pieces 1,788 -> 1,296 bytes, the whole
// prompt 35,164 -> 34,672 (492 bytes less).
const GUARDED_PIECES_BEFORE_BYTES = 1788;
const GUARDED_PIECES_BUDGET_BYTES = 1296;

/** The prompt text that states rules the git guard now enforces. */
function guardedPieces(prompt: string): Record<string, string> {
  const section = (heading: string) => {
    const start = prompt.indexOf(heading);
    if (start === -1) return '';
    const end = prompt.indexOf('\n\n## ', start + heading.length);
    return prompt.slice(start, end === -1 ? undefined : end);
  };
  const line = (text: string, prefix: string) =>
    text.split('\n').find((l) => l.startsWith(prefix)) ?? '';
  const lifecycle = section('## Development Lifecycle — GitHub-Connected Project');
  const bias = section("## Bias to Action — Don't Ask, Just Build");
  const stepsStart = bias.indexOf('**Just do the work:**');
  const stepsEnd = bias.indexOf('\n\n', stepsStart);
  return {
    noDirectShip: section('## Finalize Code Changes — No Direct Ship'),
    branchStep: line(lifecycle, '2. **Branch**'),
    commitStep: line(lifecycle, '5. **Commit'),
    biasSteps:
      stepsStart === -1 ? '' : bias.slice(stepsStart, stepsEnd === -1 ? undefined : stepsEnd),
  };
}

describe('dev prompt size for rules the git guard enforces', () => {
  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it('keeps the git-guarded shipping and branch text within the trimmed size', () => {
    const prompt = buildEnrichedPrompt(makeProject() as never, makeAgent() as never, {
      isFirstMessage: true,
      finalizeConfigured: true,
      useWorktree: true,
      sessionHasLinkedCard: true,
      sessionWorktreePath: '/tmp/session-wt',
      sessionWorktreeBranch: 'agent-hub/agent-hub-dev/session-abc',
    });
    // The text names the project folder; its length must not depend on the temp folder.
    const pieces = guardedPieces(
      prompt.replaceAll(tmpBase, '/tmp/finalize-prompt-test-1700000000000'),
    );
    for (const [name, text] of Object.entries(pieces)) {
      expect(text, name).not.toBe('');
    }
    const total = Object.values(pieces).reduce((n, t) => n + Buffer.byteLength(t), 0);
    expect(total).toBeLessThanOrEqual(GUARDED_PIECES_BUDGET_BYTES);
    expect(total).toBeLessThan(GUARDED_PIECES_BEFORE_BYTES);
    expect(prompt).not.toContain('missing CI does not authorize');
    expect(prompt).not.toContain('Do not run `git checkout -b`, `git switch -c`');
  });
});
