/**
 * What a turn of the outreach agent can do in chat.ts: which tools its CLI gets, which
 * actions run, and with which browser. A fake claude-code CLI writes down its arguments and
 * emits the actions; the browser step is mocked, so nothing is opened.
 */
import './test/setup.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ActiveChatProcess } from './active-chat-process.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getDb, getStmts } from './db.js';
import { initOrgsDb, setOrgsDbPathForTests } from './orgs.js';
import { insertOutreachRun, listDrafts, patchOutreachRun } from './outreach-drafts-store.js';
import { setOutreachPlatform } from './outreach-platform.js';
import { autonomy } from './test/autonomy.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const steps = vi.hoisted(() => ({ browser: vi.fn() }));
vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));
vi.mock('./browser-tools.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./browser-tools.js')>()),
  runBrowserReActStep: steps.browser,
}));

const projectId = `confined-${randomUUID().slice(0, 8)}`;
const agentId = `${projectId}-outreach`;
let tmpRoot: string;
let restore = () => {};

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'confined-'));
  setOrgsDbPathForTests(path.join(tmpRoot, 'orgs.db'));
  initOrgsDb();
  restore = setOutreachPlatform({
    ownHosts: () => ['shop.example'],
    readPage: async () => 'ada@market.org',
  });
});
afterAll(() => {
  restore();
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  steps.browser.mockReset();
  steps.browser.mockResolvedValue({ markdown: '## page', hostExit: 0, hostDetail: 'ok' });
  getDb().prepare('DELETE FROM outreach_runs WHERE project_id = ?').run(projectId);
});

async function turn(actions: unknown[], opts: { engine?: string; run?: boolean } = {}) {
  const { engine = 'claude-code', run = true } = opts;
  const sessionId = `${projectId}-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Drafts', engine, 'auto', 0, 0, 1);
  getStmts().updateSessionMode.run('consult', sessionId);
  getDb().prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run('owner-1', sessionId);
  if (run) {
    getDb().prepare('DELETE FROM outreach_runs WHERE project_id = ?').run(projectId);
    const row = insertOutreachRun({ project_id: projectId, trigger: 'schedule', created_at: 1 });
    patchOutreachRun(row.id, { session_id: sessionId });
  }
  const argsFile = path.join(tmpRoot, `${sessionId}.args`);
  const bin = path.join(tmpRoot, `${sessionId}.sh`);
  const text = `<agenthub:react>${JSON.stringify({ actions })}</agenthub:react>`;
  const line = JSON.stringify({
    ...{ type: 'assistant', message: { content: [{ type: 'text', text }] } },
  });
  writeFileSync(path.join(tmpRoot, `${sessionId}.out`), `${line}\n`);
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ ! -f "${argsFile}" ]; then\n  for a in "$@"; do printf '%s\\n' "$a"; done > "${argsFile}"\n  cat "${path.join(tmpRoot, `${sessionId}.out`)}"\nfi\ncat >/dev/null 2>&1\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  const agent = { id: agentId, name: 'Outreach', engine, role: 'outreach' } as Agent;
  const project = {
    ...{ id: projectId, name: 'Shop', cwd: tmpRoot, ahw: tmpRoot, mode: 'dev', agents: [agent] },
    autonomy: autonomy(),
  } as unknown as Project;
  const enriched = {
    ...{ ...agent, projectId, cwd: tmpRoot, ahw: tmpRoot, workspace: tmpRoot },
  } as unknown as EnrichedAgent;
  const active = new Map<string, ActiveChatProcess>();
  const designs: string[] = [];
  const { handleChat } = createChatHandler({
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id: string) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id: string) => (id === agentId ? enriched : null),
    activeProcesses: active,
    autonomousProjects: new Set(),
    ...{ getClaudeBin: () => bin, getCursorBin: () => bin, getGeminiBin: () => bin },
    ...{ getCodexBin: () => bin, getGrokBin: () => bin },
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    drainQueue: vi.fn(),
    renderDesign: async (_id: string, html: string) => {
      designs.push(html);
      return { ok: false, error: 'no' };
    },
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  } as unknown as ChatHandlerDeps);
  await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Write drafts.' });
  for (let i = 0; i < 400 && (active.size > 0 || i < 20); i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const args = existsSync(argsFile) ? readFileSync(argsFile, 'utf8').split('\n') : null;
  return { args, designs };
}

describe('a turn of the outreach agent', () => {
  it('gets one tool, and no server of somebody else', async () => {
    const { args } = await turn([]);
    expect(args![args!.indexOf('--tools') + 1]).toBe('WebSearch');
    expect(args).toContain('--strict-mcp-config');
    expect(args!.filter((a) => a === '--tools')).toHaveLength(1);
    expect(args).not.toContain('--mcp-config');
  });

  it('reads pages without the sign-ins of its owner, and cannot act on them', async () => {
    await turn([
      { tool: 'browser', op: 'navigate', url: 'https://forum.example/' },
      { tool: 'browser', op: 'click', target: '#post' },
      { tool: 'browser', op: 'type', target: '#text', text: 'Buy' },
      { tool: 'browser', op: 'request_login', domain: 'forum.example' },
    ]);
    // Asking a person to sign in ends such a run before any step.
    expect(steps.browser).not.toHaveBeenCalled();
    await turn([
      { tool: 'browser', op: 'navigate', url: 'https://forum.example/' },
      { tool: 'browser', op: 'click', target: '#post' },
      { tool: 'browser', op: 'type', target: '#text', text: 'Buy' },
    ]);
    expect(steps.browser.mock.calls.map((c) => c[1].op)).toEqual(['navigate']);
    const [, , launch, , , gate] = steps.browser.mock.calls[0]!;
    expect(launch.profile).toBeUndefined();
    expect(await gate({ op: 'navigate', url: 'https://x.com/home' })).toMatchObject({
      proceed: false,
    });
    expect(gate.blockedBy('https://www.reddit.com/')).toBe('reddit.com');
  }, 60_000);

  it('hands in drafts and has no other action', async () => {
    const { designs } = await turn([
      { tool: 'design', op: 'render', html: '<p>x</p>' },
      { tool: 'google', surface: 'gmail', query: 'in:sent' },
      {
        ...{ tool: 'outreach', op: 'draft' },
        input: {
          ...{ kind: 'message', target: 'Ada Lovelace', address: 'ada@market.org' },
          ...{ sourceUrl: 'https://market.org/contact', reason: 'She runs the market.' },
          ...{ subject: 'Orders for your stalls', text: 'See https://shop.example/' },
        },
      },
    ]);
    expect(designs).toEqual([]);
    expect(listDrafts(projectId)).toMatchObject([{ kind: 'message', state: 'drafted' }]);
  }, 60_000);

  it('does not start on an engine that keeps its tools', async () => {
    const { args } = await turn([], { engine: 'cursor-agent' });
    expect(args).toBeNull();
  });

  it('does not start outside a run, whoever asks', async () => {
    const { args } = await turn([], { run: false });
    expect(args).toBeNull();
  });
});
