/**
 * Rules wiring in handleChat: rules are resolved from the checkout the turn
 * actually runs in (the session worktree, not project.cwd), and the `rule`
 * ReAct action loads committed and owner-scoped personal rules. Drives real
 * handleChat turns against a stub CLI script (never the real `claude`).
 */
import './test/setup.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getDb, getStmts } from './db.js';
import { initOrgsDb, setOrgsDbPathForTests } from './orgs.js';
import { createUserRule } from './user-rules.js';
import { createUser } from './users-store.js';
import { clearProjectRulesCache, SESSION_RULES_PLACEHOLDER } from './session-rules.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
  setDesktopRunnerWorktree,
} from './desktop-runner/turn-context.js';
import type { TurnRulesContext } from '../shared/utils/desktopRunnerProtocol.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import type { Agent, ChatMessage, EnrichedAgent, Project } from './types.js';
import { clientChatFrameForHandleChat } from './ws-chat-frame.js';
import { isTurnTailPending } from './session-turn-tail.js';

// Real turns against a stub CLI; each wait ends on a signal, so this is only
// the ceiling for a loaded CI runner.
vi.setConfig({ testTimeout: 90_000 });

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const prefix = `rules-${randomUUID().slice(0, 8)}`;
const agentId = `${prefix}-agent`;
const projectId = `${prefix}-project`;
const personalName = 'terse';
let owner: string;
let stranger: string;
let root: string;
let projectCwd: string;
let worktree: string;
let ahw: string;

function writeRule(dir: string, name: string, frontmatter: string, body: string): void {
  const file = path.join(dir, '.agent-hub', 'rules', `${name}.md`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `---\n${frontmatter}\n---\n${body}\n`);
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'chat-session-rules-'));
  setOrgsDbPathForTests(path.join(root, 'orgs.db'));
  initOrgsDb();
  projectCwd = path.join(root, 'project');
  worktree = path.join(root, 'worktree');
  ahw = path.join(root, 'ahw');
  for (const d of [projectCwd, worktree, ahw]) mkdirSync(d, { recursive: true });
  writeRule(projectCwd, 'where', 'alwaysApply: true', 'PROJECT-CHECKOUT-RULE');
  writeRule(worktree, 'where', 'alwaysApply: true', 'WORKTREE-RULE');
  writeRule(worktree, 'testing', 'description: How to write tests', 'TESTING-RULE-BODY');
  clearProjectRulesCache();
  owner = createUser({ username: `${prefix}-owner`, passwordHash: 'x' }).id;
  stranger = createUser({ username: `${prefix}-stranger`, passwordHash: 'x' }).id;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Appends each spawn's argv, system prompt file and stdin to `record`; the first spawn also
 * prints `firstReply` as Claude Code stream JSON.
 */
function makeCli(record: string, firstReply: string | null): string {
  const once = path.join(root, `${randomUUID()}.once`);
  const bin = path.join(root, `${randomUUID()}-cli.sh`);
  const emit = firstReply
    ? `printf '%s\\n' ${JSON.stringify(
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: firstReply }] },
        }),
      )}\n`
    : '';
  writeFileSync(
    bin,
    `#!/bin/sh\n` +
      `echo "=== SPAWN" >> "${record}"\n` +
      `prev=''\n` +
      `for a in "$@"; do printf '%s\\n' "$a" >> "${record}"; ` +
      `if [ "$prev" = "--system-prompt-file" ]; then cat "$a" >> "${record}"; fi; prev="$a"; done\n` +
      `cat >> "${record}" 2>/dev/null\n` +
      `if [ ! -f "${once}" ]; then\n  : > "${once}"\n${emit}fi\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function makeDeps(bin: string, activeProcesses: Map<string, ActiveChatProcess>): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Rules agent', engine: 'claude-code' } as Agent;
  const project = {
    id: projectId,
    name: 'Rules project',
    cwd: projectCwd,
    ahw,
    mode: 'dev',
    agents: [],
  } as unknown as Project;
  const enriched = {
    id: agentId,
    name: 'Rules agent',
    engine: 'claude-code',
    projectId,
    cwd: projectCwd,
    ahw,
    workspace: ahw,
  } as unknown as EnrichedAgent;
  return {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => bin,
    getCursorBin: () => bin,
    getGeminiBin: () => bin,
    getCodexBin: () => bin,
    getGrokBin: () => bin,
    uploadsDir: root,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => worktree),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
    worktreeSettleMs: 0,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 40_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function readSpawns(record: string): string[] {
  return existsSync(record) ? readFileSync(record, 'utf8').split('=== SPAWN').slice(1) : [];
}

/**
 * Resolves once `count` CLI spawns ran and the turn-end tail finished. The tail
 * holds a ReAct continuation back for over a second, so no process running does
 * not mean the turn is over.
 */
async function waitForTurnEnd(
  record: string,
  count: number,
  sessionId: string,
  deps: ChatHandlerDeps,
): Promise<string[]> {
  await waitFor(
    () =>
      readSpawns(record).length >= count &&
      deps.activeProcesses.size === 0 &&
      vi.mocked(deps.drainQueue).mock.calls.length >= count &&
      !isTurnTailPending(sessionId),
  );
  return readSpawns(record);
}

async function runTurn(
  firstReply: string | null,
  owner: string | null,
  desktop?: { worktree: string; rules: TurnRulesContext },
  content = 'Go.',
): Promise<string[]> {
  const sessionId = `${prefix}-${randomUUID().slice(0, 8)}`;
  if (desktop) {
    // A desktop-run turn: the Hub's prompt with the rules left to this machine.
    setDesktopRunnerSystemPrompt(
      sessionId,
      `# You are Hub agent${SESSION_RULES_PLACEHOLDER}`,
      null,
      {
        rules: desktop.rules,
      },
    );
    setDesktopRunnerWorktree(sessionId, desktop.worktree);
  }
  getStmts().createSession.run(sessionId, agentId, 'Rules', 'claude-code', 'auto', 1, 0, 1);
  if (owner) {
    getDb().prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(owner, sessionId);
  }
  const record = path.join(root, `${sessionId}.txt`);
  const deps = makeDeps(makeCli(record, firstReply), new Map());
  const { handleChat } = createChatHandler(deps);
  await handleChat(null, { type: 'chat', agentId, sessionId, content });
  // Every `firstReply` here is a ReAct block, which the host answers with one continuation.
  const spawns = await waitForTurnEnd(record, firstReply ? 2 : 1, sessionId, deps);
  if (desktop) {
    clearDesktopRunnerSystemPrompt(sessionId);
    setDesktopRunnerWorktree(sessionId, null);
  }
  return spawns;
}

describe('handleChat session rules', () => {
  it('resolves rules from the session worktree, not project.cwd', async () => {
    const [first] = await runTurn(null, null);
    expect(first).toContain('## Project rules');
    expect(first).toContain('WORKTREE-RULE');
    expect(first).not.toContain('PROJECT-CHECKOUT-RULE');
    expect(first).not.toContain('<!-- agent-hub:session-rules -->');
    // The description-only rule is indexed, not inlined.
    expect(first).toContain('**testing**: How to write tests');
    expect(first).not.toContain('TESTING-RULE-BODY');
  });

  it('the rule ReAct action loads a committed rule and the owner’s personal rule', async () => {
    createUserRule(owner, {
      projectId,
      name: personalName,
      description: 'Keep replies short',
      body: 'PERSONAL-TERSE-BODY',
    });
    const block = `<agenthub:react>${JSON.stringify({
      actions: [
        { tool: 'rule', name: 'testing' },
        { tool: 'rule', name: `personal:${personalName}` },
      ],
    })}</agenthub:react>`;
    const spawns = await runTurn(block, owner);
    expect(spawns.length).toBeGreaterThanOrEqual(2);
    const continuation = spawns.slice(1).join('\n');
    expect(continuation).toContain('TESTING-RULE-BODY');
    expect(continuation).toContain('PERSONAL-TERSE-BODY');
  });

  it('a session without that owner cannot load the personal rule', async () => {
    const block = `<agenthub:react>${JSON.stringify({
      actions: [{ tool: 'rule', name: `personal:${personalName}` }],
    })}</agenthub:react>`;
    const spawns = await runTurn(block, stranger);
    const continuation = spawns.slice(1).join('\n');
    expect(continuation).toContain(`No rule named \`personal:${personalName}\``);
    expect(continuation).not.toContain('PERSONAL-TERSE-BODY');
  });

  it("resolves a desktop-run turn's rules on the machine's worktree and loads Hub personal rules", async () => {
    const desktopWorktree = path.join(root, 'desktop-worktree');
    writeRule(desktopWorktree, 'where', 'alwaysApply: true', 'DESKTOP-WORKTREE-RULE');
    const hubRule = {
      name: 'personal:hub-only',
      source: 'personal' as const,
      path: '',
      description: 'From the Hub owner',
      globs: [],
      alwaysApply: false,
      mode: 'agent' as const,
      bytes: 13,
      parseError: null,
      body: 'HUB-ONLY-BODY',
    };
    const block = `<agenthub:react>${JSON.stringify({
      actions: [{ tool: 'rule', name: 'personal:hub-only' }],
    })}</agenthub:react>`;
    const [first, ...rest] = await runTurn(block, null, {
      worktree: desktopWorktree,
      rules: { personalRules: [hubRule], cardDescription: null },
    });
    expect(first).toContain('DESKTOP-WORKTREE-RULE');
    expect(first).not.toContain('PROJECT-CHECKOUT-RULE');
    expect(first).not.toContain(SESSION_RULES_PLACEHOLDER);
    expect(first).toContain('**personal:hub-only**: From the Hub owner');
    expect(first).not.toContain('HUB-ONLY-BODY');
    expect(rest.join('\n')).toContain('HUB-ONLY-BODY');
  });

  it('a field-only pick reaches a desktop-run turn through the message the Hub hands over', async () => {
    const desktopWorktree = path.join(root, 'desktop-worktree-picked');
    writeRule(desktopWorktree, 'where', 'alwaysApply: true', 'DESKTOP-PICK-WORKTREE');
    writeFileSync(
      path.join(desktopWorktree, '.agent-hub', 'rules', 'desk-picked.md'),
      'DESK-PICKED-BODY\n',
    );
    clearProjectRulesCache();
    // The Hub's socket folds the field into the text; the runner gets that text
    // as the turn's message (local-host.ts handleChat content: frame.message).
    const folded = clientChatFrameForHandleChat({
      type: 'chat',
      agentId,
      sessionId: 'x',
      content: 'Ship it',
      manualRules: ['desk-picked'],
    }).content as string;
    const [first] = await runTurn(
      null,
      null,
      { worktree: desktopWorktree, rules: { personalRules: [], cardDescription: null } },
      folded,
    );
    expect(first).toContain('DESKTOP-PICK-WORKTREE');
    expect(first).toContain('DESK-PICKED-BODY');
  });

  it('pages rule text into the capped follow-up context instead of truncating it', async () => {
    for (let i = 0; i < 5; i++) {
      writeRule(
        worktree,
        `big${i}`,
        `description: Big ${i}`,
        `BIG${i}-START ${'b'.repeat(30 * 1024)} BIG${i}-END`,
      );
    }
    writeRule(
      worktree,
      'huge',
      'description: Huge',
      `HUGE-START ${'h'.repeat(200 * 1024)} HUGE-END`,
    );
    clearProjectRulesCache();
    const block = `<agenthub:react>${JSON.stringify({
      actions: [
        { tool: 'rule', name: 'huge' },
        ...Array.from({ length: 5 }, (_, i) => ({ tool: 'rule', name: `big${i}` })),
      ],
    })}</agenthub:react>`;
    const spawns = await runTurn(block, null);
    const continuation = spawns.slice(1).join('\n');
    expect(continuation).not.toContain('[Truncated: pending context byte cap reached]');
    expect(continuation).not.toContain('observation clipped to fit the engine argv cap');
    expect(continuation).toContain('HUGE-START');
    expect(continuation).not.toContain('HUGE-END');
    expect(continuation).toMatch(
      /Rule continues: load the rest with \{"tool":"rule","name":"huge","offset":\d+\}/,
    );
    // Whatever did not fit this batch says how to load the rest, rather than vanishing.
    let partial = 0;
    for (let i = 0; i < 5; i++) {
      const loaded = continuation.includes(`BIG${i}-END`);
      const more = new RegExp(`"tool":"rule","name":"big${i}","offset":\\d+`).test(continuation);
      if (!loaded) partial += 1;
      expect(loaded || more).toBe(true);
    }
    expect(partial).toBeGreaterThan(0);
  });

  it('keeps an @rule from the user message on the ReAct continuation', async () => {
    writeRule(worktree, 'release', 'description: ""', 'RELEASE-MANUAL-BODY');
    // No description, no globs: a manual rule, loaded only by @name.
    writeFileSync(
      path.join(worktree, '.agent-hub', 'rules', 'release.md'),
      'RELEASE-MANUAL-BODY\n',
    );
    clearProjectRulesCache();
    const block = `<agenthub:react>${JSON.stringify({
      actions: [{ tool: 'features', op: 'list' }],
    })}</agenthub:react>`;
    const spawns = await runTurn(block, null, undefined, 'Ship it with @release');
    expect(spawns.length).toBeGreaterThanOrEqual(2);
    expect(spawns[0]).toContain('RELEASE-MANUAL-BODY');
    // The continuation's prompt is "continue", but the request is still @release.
    expect(spawns[1]).toContain('RELEASE-MANUAL-BODY');
  });

  it('inlines rules from the chat frame manualRules field for that turn only', async () => {
    writeFileSync(path.join(worktree, '.agent-hub', 'rules', 'picked.md'), 'PICKED-MANUAL-BODY\n');
    clearProjectRulesCache();
    const newSession = () => {
      const id = `${prefix}-${randomUUID().slice(0, 8)}`;
      getStmts().createSession.run(id, agentId, 'Rules', 'claude-code', 'auto', 1, 0, 1);
      // The mocked ensureWorktree does not record the path; later turns read it here.
      getDb().prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(worktree, id);
      return id;
    };
    // A client frame as the socket hands it to handleChat (websocket.ts).
    const turn = async (
      sessionId: string,
      frame: Record<string, unknown>,
      reply: string | null = null,
    ) => {
      const record = path.join(root, `${sessionId}-${randomUUID().slice(0, 4)}.txt`);
      const deps = makeDeps(makeCli(record, reply), new Map());
      const { handleChat } = createChatHandler(deps);
      const msg = clientChatFrameForHandleChat({ type: 'chat', agentId, sessionId, ...frame });
      await handleChat(null, msg as unknown as ChatMessage);
      return waitForTurnEnd(record, reply ? 2 : 1, sessionId, deps);
    };
    const react = `<agenthub:react>${JSON.stringify({
      actions: [{ tool: 'features', op: 'list' }],
    })}</agenthub:react>`;
    // The field alone attaches the rule, with no @ in the text, and the
    // ReAct continuation keeps it. An unknown name is ignored.
    const chained = await turn(
      newSession(),
      { content: 'Ship it please', manualRules: ['picked', 'no-such-rule'] },
      react,
    );
    expect(chained.length).toBeGreaterThanOrEqual(2);
    expect(chained[0]).toContain('PICKED-MANUAL-BODY');
    expect(chained[1]).toContain('PICKED-MANUAL-BODY');
    // In one session, the next turn picks nothing and gets nothing.
    const sessionId = newSession();
    const [picked] = await turn(sessionId, { content: 'Ship it', manualRules: ['picked'] });
    expect(picked).toContain('PICKED-MANUAL-BODY');
    const [next] = await turn(sessionId, { content: 'And now the docs.' });
    expect(next).toContain('WORKTREE-RULE');
    expect(next).not.toContain('PICKED-MANUAL-BODY');
  });

  it('inlines a rule picked as a token in the message text for that turn only', async () => {
    writeFileSync(
      path.join(worktree, '.agent-hub', 'rules', 'tokened.md'),
      'TOKENED-MANUAL-BODY\n',
    );
    clearProjectRulesCache();
    const [picked] = await runTurn(null, null, undefined, 'Ship it with @[tokened](rule:tokened)');
    expect(picked).toContain('TOKENED-MANUAL-BODY');
    const [plain] = await runTurn(null, null, undefined, 'Ship it');
    expect(plain).not.toContain('TOKENED-MANUAL-BODY');
  });

  it('keeps a field-only pick on a message queued behind a running turn', async () => {
    writeFileSync(path.join(worktree, '.agent-hub', 'rules', 'queued.md'), 'QUEUED-MANUAL-BODY\n');
    clearProjectRulesCache();
    const sessionId = `${prefix}-${randomUUID().slice(0, 8)}`;
    getStmts().createSession.run(sessionId, agentId, 'Rules', 'claude-code', 'auto', 1, 0, 1);
    // The mocked ensureWorktree does not record the path; later turns read it here.
    getDb().prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(worktree, sessionId);
    // A CLI that holds the turn open until the second message has queued.
    const slow = path.join(root, `${randomUUID()}-slow.sh`);
    const release = path.join(root, `${sessionId}-release`);
    const busyRecord = path.join(root, `${sessionId}-busy.txt`);
    writeFileSync(
      slow,
      `#!/bin/sh\necho "=== SPAWN" >> "${busyRecord}"\nwhile [ -d "${root}" ] && [ ! -f "${release}" ]; do sleep 0.1; done\nexit 0\n`,
    );
    chmodSync(slow, 0o755);
    const busyProcs = new Map<string, ActiveChatProcess>();
    const busyDeps = makeDeps(slow, busyProcs);
    const busy = createChatHandler(busyDeps);
    await busy.handleChat(null, { type: 'chat', agentId, sessionId, content: 'Long task' });
    await waitFor(() => existsSync(busyRecord) && busyProcs.size > 0);

    const frame = clientChatFrameForHandleChat({
      type: 'chat',
      agentId,
      sessionId,
      content: 'Ship it',
      manualRules: ['queued'],
    });
    await busy.handleChat(null, frame as unknown as ChatMessage);
    // The queued message carries the pick in its own text.
    const row = getDb()
      .prepare('SELECT id, content FROM message_queue WHERE session_id = ?')
      .get(sessionId) as { id: string; content: string } | undefined;
    writeFileSync(release, '');
    expect(row?.content).toBe('Ship it\n\n@[queued](rule:queued)');
    await waitForTurnEnd(busyRecord, 1, sessionId, busyDeps);

    // Drain it the way server/index.ts does.
    getDb().prepare('DELETE FROM message_queue WHERE id = ?').run(row!.id);
    const record = path.join(root, `${sessionId}-drained.txt`);
    const deps = makeDeps(makeCli(record, null), new Map());
    const { handleChat } = createChatHandler(deps);
    await handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: row!.content,
      _fromQueue: true,
      _existingMsgId: row!.id,
    } as ChatMessage);
    const [drained] = await waitForTurnEnd(record, 1, sessionId, deps);
    expect(drained).toContain('QUEUED-MANUAL-BODY');
  });
});

describe('handleChat GitHub guidance', () => {
  it('follows the remotes as git resolves them, for a project without githubRepo', async () => {
    const heading = 'Development Lifecycle — GitHub-Connected Project';
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: projectCwd, stdio: 'pipe' });
    git('init', '--quiet');
    git('remote', 'add', 'origin', 'work:owner/repo.git');
    try {
      expect((await runTurn(null, null))[0]).not.toContain(heading);
      git('config', 'url.https://github.com/.insteadOf', 'work:');
      expect((await runTurn(null, null))[0]).toContain(heading);
    } finally {
      rmSync(path.join(projectCwd, '.git'), { recursive: true, force: true });
    }
  });
});
