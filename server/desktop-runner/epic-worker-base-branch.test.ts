import { describe, it, expect, vi } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import { runDesktopRunnerTurn, type DesktopTurnArgs, type DesktopTurnDeps } from './cloud-turn.js';
import {
  encodeFrame,
  parseHubToRunnerFrame,
  type HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { resolveSessionPrBaseBranch } from '../kanban-pr-base.js';
import type { ActiveChatProcess } from '../active-chat-process.js';

// An epic worker on a machine run target: the Hub resolves the worker's base
// from its card's epic and sends it with the turn, so the machine cuts the
// worktree from it (local-worktree.test.ts covers the git side).

function stmtsFor(rows: {
  card?: { epic_id: string | null; pr_base_branch: string | null } | null;
  epic?: { pr_base_branch: string | null } | null;
}) {
  return {
    getKanbanCardBySession: { get: vi.fn(() => rows.card ?? undefined) },
    getKanbanEpic: { get: vi.fn(() => rows.epic ?? undefined) },
  } as never;
}

describe('worker base branch on a machine run target', () => {
  it("resolves the epic's target for a worker with no card or session override", () => {
    const stmts = stmtsFor({
      card: { epic_id: 'e1', pr_base_branch: null },
      epic: { pr_base_branch: 'feature/epic' },
    });
    expect(resolveSessionPrBaseBranch(stmts, { id: 's1', pr_base_branch: null })).toBe(
      'feature/epic',
    );
  });

  it('keeps a pinned session base over the epic target', () => {
    const stmts = stmtsFor({
      card: { epic_id: 'e1', pr_base_branch: null },
      epic: { pr_base_branch: 'feature/new' },
    });
    expect(resolveSessionPrBaseBranch(stmts, { id: 's1', pr_base_branch: 'feature/old' })).toBe(
      'feature/old',
    );
  });

  it('is null when nothing names a base, so the machine uses the default branch', () => {
    const stmts = stmtsFor({ card: null });
    expect(resolveSessionPrBaseBranch(stmts, { id: 's1', pr_base_branch: null })).toBeNull();
  });

  it('sends the base with the turn, and the frame survives the wire', async () => {
    const registry = new DesktopRunnerRegistry();
    const sent: HubToRunnerFrame[] = [];
    const reg = registry.register(
      {
        userId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        appVersion: '1',
        folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
      },
      { send: (f) => (sent.push(f), true), close: () => {} },
    );
    const deps: DesktopTurnDeps = {
      registry,
      stmts: {
        addMessage: { run: vi.fn() },
        addSessionEvent: { run: vi.fn() },
        touchSession: { run: () => {} },
        insertActiveTask: { run: vi.fn() },
        deleteActiveTask: { run: vi.fn() },
      },
      broadcast: () => {},
      activeProcesses: new Map<string, ActiveChatProcess>(),
      recomputeState: vi.fn(),
      drainQueue: vi.fn(),
      logger: { warn: () => {} },
    };
    const args: DesktopTurnArgs = {
      sessionId: 's1',
      ownerUserId: 'alice',
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Alice Mac' },
      remoteProjectId: 'proj',
      agent: { id: 'proj-dev' },
      engine: 'claude-code',
      model: null,
      message: 'go',
      content: 'go',
      systemPrompt: 'SYSTEM',
      cliSessionId: null,
      baseBranch: 'feature/epic',
    };
    const run = runDesktopRunnerTurn(deps, args);
    await new Promise((r) => setImmediate(r));
    const turn = sent.find((f) => f.type === 'turn') as { turnId: string; baseBranch?: string };
    expect(turn.baseBranch).toBe('feature/epic');
    const parsed = parseHubToRunnerFrame(encodeFrame(turn as HubToRunnerFrame));
    expect(parsed).toMatchObject({ ok: true, frame: { baseBranch: 'feature/epic' } });
    reg.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' });
    expect(await run).toEqual({ status: 'completed' });
  });

  it('refuses a turn frame whose base is not a branch name', () => {
    const frame = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'm',
      systemPrompt: 's',
      baseBranch: '--upload-pack=x',
    };
    expect(parseHubToRunnerFrame(JSON.stringify(frame)).ok).toBe(false);
  });
});
