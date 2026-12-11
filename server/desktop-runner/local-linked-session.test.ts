/**
 * A Local session of a linked project never starts Finalize on this
 * computer: kickoff refuses it whoever asks (button route, automation, an
 * agent's block), and the move to the Hub is the only way it finalizes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from '../db.js';
import type { KanbanCardRow, Project, RouteDeps, SessionRow, Stmts } from '../types.js';
import { startFinalizeRunBackground } from '../finalize/trigger-run.js';
import { LOCAL_LINKED_FINALIZE_ERROR, isLocalLinkedSession } from './local-linked-session.js';

let prevMode: string | undefined;
beforeAll(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
});
afterAll(() => {
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

function project(gateway: boolean): Project {
  const id = `ll-${uuidv4().slice(0, 8)}`;
  return {
    id,
    name: 'Linked',
    cwd: '/tmp',
    agents: [{ id: `${id}-dev`, name: 'Dev', role: 'dev', local: true }],
    remoteLink: {
      hubId: 'h',
      hubUrl: 'http://127.0.0.1:9',
      projectId: 'remote',
      projectName: 'R',
      gitRemoteName: 'origin',
      linkedAt: '2026-12-01',
      gateway,
    },
  } as unknown as Project;
}

describe('Local sessions of linked projects and local Finalize', () => {
  it('recognizes only a local, non-runner session of a gateway-linked project', () => {
    const p = project(true);
    const s = { id: 's1', agent_id: p.agents[0]!.id };
    expect(isLocalLinkedSession(p, s, () => false)).toBe(true);
    expect(isLocalLinkedSession(p, s, () => true)).toBe(false);
    expect(isLocalLinkedSession(project(false), s, () => false)).toBe(false);
    expect(
      isLocalLinkedSession(
        p,
        { ...s, runner_kind: 'desktop', runner_machine_id: 'm' },
        () => false,
      ),
    ).toBe(false);
    expect(isLocalLinkedSession(p, { ...s, agent_id: 'hub~abc~dev' }, () => false)).toBe(false);
  });

  it('refuses to start a Finalize run on this computer, as automation would at turn end', async () => {
    const p = project(true);
    const stmts = getStmts() as Stmts;
    const id = uuidv4();
    getDb()
      .prepare(
        `INSERT INTO sessions (id, agent_id, name, engine, model, worktree_path, worktree_branch, finalize_automation)
         VALUES (?, ?, 'Local', 'claude-code', 'opus', '/tmp/wt', 'feat/x', 'merge')`,
      )
      .run(id, p.agents[0]!.id);
    const out = await startFinalizeRunBackground(
      { stmts, broadcast: () => {} } as unknown as RouteDeps,
      {
        project: p,
        card: { id: 'card-1' } as KanbanCardRow,
        session: stmts.getSession.get(id) as SessionRow,
        triggerSource: 'agent_block',
        triggeredByUserId: 'automation',
      },
    );
    expect(out).toMatchObject({ ok: false, error: LOCAL_LINKED_FINALIZE_ERROR });
    expect(stmts.getLatestFinalizeRunForSession.get(id)).toBeUndefined();
  });
});
