/**
 * The ReAct `terminal` tool is listed only when this session can have a shared
 * terminal: a Hub with hosted shells turned off must not tell the agent to ask
 * the human to open one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import path from 'path';
import os from 'os';

const tmpBase = path.join(os.tmpdir(), `terminal-tool-prompt-${Date.now()}`);

vi.mock('./db.js', () => ({
  db: {},
  stmts: {
    getAgentSkillOverrides: { all: () => [] },
  },
}));

vi.mock('./wiki.js', () => ({
  getWikiContext: () => '',
}));

vi.mock('./routes/skills.js', () => ({
  collectSkillsFromDir: () => [],
  DEFAULT_SKILLS_DIR: '/tmp/no-default-skills',
}));

vi.mock('./config.js', () => ({
  default: { defaultModel: 'claude-sonnet-4-20250514' },
  defaultModelForEngine: () => 'claude-sonnet-4-20250514',
  buildSpawnEnv: () => ({}),
}));

vi.mock('./project-paths.js', () => ({
  resolveProjectPaths: () => ({
    skillsDir: path.join(tmpBase, 'project-skills'),
    contextFiles: {},
  }),
  contextFilePath: () => null,
}));

vi.mock('./project-model.js', () => ({
  allAgents: () => [],
  findProject: () => null,
}));

import { buildEnrichedPrompt } from './chat.js';

const TERMINAL_LINE = '- `terminal` — co-observe';
const project = { id: 'p', name: 'P', cwd: tmpBase, ahw: tmpBase, agents: [] };
const agent = {
  id: 'a',
  name: 'A',
  engine: 'claude-code',
  systemPrompt: 'test',
  role: 'member' as const,
};

describe('buildEnrichedPrompt: terminal tool', () => {
  beforeEach(() => mkdirSync(tmpBase, { recursive: true }));
  afterEach(() => rmSync(tmpBase, { recursive: true, force: true }));

  it('lists the terminal tool when the session can have a terminal', () => {
    const prompt = buildEnrichedPrompt(project, agent, {
      isFirstMessage: true,
      terminalAvailable: true,
    });
    expect(prompt).toContain(TERMINAL_LINE);
  });

  it('omits it when hosted shells are off for this session', () => {
    const prompt = buildEnrichedPrompt(project, agent, {
      isFirstMessage: true,
      terminalAvailable: false,
    });
    expect(prompt).not.toContain(TERMINAL_LINE);
  });
});
