/**
 * Migrating a link made before linking uploaded local data: the project's
 * history is uploaded once through the link transfer, desktop runner rows for
 * Hub sessions are kept running instead of copied, and the Hub gateway takes
 * the project only when the upload is confirmed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { getDb, getStmts } from './db.js';
import {
  legacyLinkCandidates,
  runLegacyLinkMigrationPass,
  startLegacyLinkMigration,
} from './legacy-link-migration.js';
import { migrateLegacyLink, unlinkLocalProject } from './remote-project-link.js';
import {
  beginLocalProjectTurn,
  getLinkTransfer,
  isRunnerSession,
  localProjectTurnRefusal,
  saveLinkTransfer,
} from './project-link-transfer.js';
import { importProjectBundle } from './project-transfer.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import type { Project, ProjectRemoteLink } from './types.js';

const db = getDb();
const HUB = 'https://hub.test';
let project: Project;
let target: Project;
let legacyLink: ProjectRemoteLink;
let localSession: string;
let runnerSession: string;
let bridge: RemoteHubBridge;
let mode: string | undefined;
let hubDown: boolean;
let projectGone: boolean;
let importFails: boolean;
let onSessionCheck: (() => void) | null;
let runnerMachine: { machineId: string; machineName: string } | null;
const uploads: string[] = [];
const saveProjects = vi.fn();
const broadcast = vi.fn();
const deps = () => ({ saveProjects, broadcast, getProjects: () => [project], log: () => {} });

function insertSession(id: string, name: string) {
  getStmts().createSession.run(id, project.agents[0].id, name, 'claude-code', 'auto', 0, 0, 1);
  db.prepare("INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', ?)").run(
    randomUUID(),
    id,
    `${name} history`,
  );
}

function hubSessionsNamed(name: string): number {
  const agents = JSON.stringify(target.agents.map((a) => a.id));
  return (
    db
      .prepare(
        'SELECT COUNT(*) AS n FROM sessions WHERE name = ? AND agent_id IN (SELECT value FROM json_each(?))',
      )
      .get(name, agents) as { n: number }
  ).n;
}

beforeEach(() => {
  mode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  const id = `legacy-${randomUUID()}`;
  legacyLink = {
    hubId: 'hub',
    hubUrl: HUB,
    projectId: `remote-${randomUUID()}`,
    projectName: 'Hub project',
    gitRemoteName: 'agenthub',
    linkedAt: '2026-11-01T00:00:00.000Z',
  };
  project = {
    id,
    name: 'Legacy',
    cwd: '/tmp/legacy',
    ahw: '/tmp/legacy',
    workInPlace: true,
    agents: [{ id: `${id}-dev`, name: 'Dev', role: 'dev' }],
    remoteLink: { ...legacyLink },
  } as unknown as Project;
  target = {
    id: legacyLink.projectId,
    name: 'Hub project',
    agents: [{ id: `${id}-hub-dev`, name: 'Dev', role: 'dev' }],
  } as unknown as Project;
  localSession = randomUUID();
  runnerSession = randomUUID();
  insertSession(localSession, 'Local work');
  // Made by the desktop runner for a Hub session before runner rows were marked.
  insertSession(runnerSession, 'Cloud session');
  hubDown = false;
  projectGone = false;
  importFails = false;
  onSessionCheck = null;
  uploads.length = 0;
  saveProjects.mockReset();
  broadcast.mockReset();
  bridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) =>
      op === 'list'
        ? [{ id: 'hub', url: HUB, status: 'ok' }]
        : op === 'runnerMachine'
          ? runnerMachine
          : { key: 'test-key', hubId: 'hub' }) as RemoteHubBridge['request'],
  });
  runnerMachine = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (hubDown) throw new TypeError('fetch failed');
      const path = new URL(url).pathname;
      if (path === `/api/projects/${target.id}`)
        return projectGone ? Response.json({}, { status: 404 }) : Response.json({ id: target.id });
      if (path.startsWith('/api/sessions/')) onSessionCheck?.();
      if (path === `/api/sessions/${runnerSession}`) return Response.json({ id: runnerSession });
      if (path.startsWith('/api/sessions/')) return Response.json({}, { status: 404 });
      if (path.endsWith('/transfer/import')) {
        // The gateway must not serve the project before the Hub has its data.
        expect(project.remoteLink?.gateway).toBeUndefined();
        let body = '';
        for await (const chunk of init.body as unknown as AsyncIterable<string>) body += chunk;
        uploads.push(body);
        if (importFails) return Response.json({ error: 'boom' }, { status: 500 });
        async function* lines() {
          yield* body.trim().split('\n');
        }
        const machineId = new URL(url).searchParams.get('runnerMachineId');
        return Response.json(
          await importProjectBundle(
            {
              db,
              project: target,
              importingUserId: machineId ? 'hub-user' : null,
              userExists: () => false,
              runnerMachine: machineId
                ? {
                    machineId,
                    machineName: new URL(url).searchParams.get('runnerMachineName') ?? '',
                  }
                : null,
            },
            lines(),
          ),
        );
      }
      return Response.json({}, { status: 404 });
    }),
  );
});

afterEach(() => {
  setRemoteHubBridge(bridge);
  vi.unstubAllGlobals();
  if (mode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = mode;
});

describe('legacy link migration', () => {
  it('uploads local history once, keeps runner rows running and hands the project to the gateway', async () => {
    expect(legacyLinkCandidates([project]).map((p) => p.id)).toEqual([project.id]);
    expect(await migrateLegacyLink({ saveProjects, broadcast }, project)).toEqual({
      status: 'migrated',
    });

    // One project row, same link identity, now served by the Hub.
    expect(project.remoteLink).toEqual({
      ...legacyLink,
      gateway: true,
      archiveBundleId: getLinkTransfer(project.id)!.bundleId,
    });
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    expect(saveProjects).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith({
      type: 'projects_updated',
      reason: 'project-remote-link',
    });
    expect(legacyLinkCandidates([project])).toEqual([]);

    // The local history reached the Hub; the runner row did not.
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toContain('Local work history');
    expect(uploads[0]).not.toContain(runnerSession);
    expect(hubSessionsNamed('Local work')).toBe(1);
    expect(hubSessionsNamed('Cloud session')).toBe(0);

    // Archive stays read-only; the runner row keeps taking Hub turns.
    expect(() =>
      db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(localSession),
    ).toThrow(/read-only/);
    expect(isRunnerSession(project.id, runnerSession)).toBe(true);
    db.prepare(
      "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'user', 'next turn')",
    ).run(randomUUID(), runnerSession);
    const turn = beginLocalProjectTurn(project.id, {
      sessionId: runnerSession,
      hubRunnerTurn: true,
    });
    expect(turn).not.toBeNull();
    turn!();
    expect(
      beginLocalProjectTurn(project.id, { sessionId: localSession, hubRunnerTurn: true }),
    ).toBeNull();
  });

  it('lets the migrated project start and run new local sessions on its local agents', async () => {
    expect(await migrateLegacyLink({ saveProjects, broadcast }, project)).toEqual({
      status: 'migrated',
    });
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    const fresh = randomUUID();
    insertSession(fresh, 'After link');
    db.prepare(
      "INSERT INTO messages(id, session_id, role, content) VALUES (?, ?, 'assistant', 'reply')",
    ).run(randomUUID(), fresh);
    const turn = beginLocalProjectTurn(project.id, { sessionId: fresh, hubRunnerTurn: false });
    expect(turn).not.toBeNull();
    turn!();
    // The pre-link session stays read-only and takes no local turn.
    expect(
      beginLocalProjectTurn(project.id, { sessionId: localSession, hubRunnerTurn: false }),
    ).toBeNull();
    expect(() =>
      db.prepare("UPDATE sessions SET name = 'x' WHERE id = ?").run(localSession),
    ).toThrow(/read-only/);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(fresh);
  });

  it("uploads the migrated history as this computer's Local sessions", async () => {
    runnerMachine = { machineId: 'mac-1', machineName: 'Studio Mac' };
    expect(await migrateLegacyLink({ saveProjects, broadcast }, project)).toEqual({
      status: 'migrated',
    });
    expect(uploads[0]).not.toContain(runnerSession);
    const agents = JSON.stringify(target.agents.map((a) => a.id));
    expect(
      db
        .prepare(
          `SELECT owner_user_id, runner_kind, runner_machine_id, runner_machine_name FROM sessions
            WHERE name = 'Local work' AND agent_id IN (SELECT value FROM json_each(?))`,
        )
        .all(agents),
    ).toEqual([
      {
        owner_user_id: 'hub-user',
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Studio Mac',
      },
    ]);
  });

  it('changes nothing while the Hub is unreachable or the Hub project is gone', async () => {
    hubDown = true;
    expect(await migrateLegacyLink({ saveProjects }, project)).toMatchObject({
      status: 'pending',
      code: 'remote_unreachable',
    });
    hubDown = false;
    projectGone = true;
    expect(await migrateLegacyLink({ saveProjects }, project)).toMatchObject({
      status: 'blocked',
      code: 'unknown_remote_project',
    });
    expect(getLinkTransfer(project.id)).toBeNull();
    expect(isRunnerSession(project.id, runnerSession)).toBe(false);
    expect(project.remoteLink).toEqual(legacyLink);
    // Local work continues as before until the Hub answers.
    expect(beginLocalProjectTurn(project.id)).not.toBeNull();
    db.prepare("UPDATE sessions SET name = 'renamed' WHERE id = ?").run(localSession);
  });

  it('refuses an unlink while it talks to the Hub, and never restores a link removed meanwhile', async () => {
    let unlinkError: unknown = null;
    onSessionCheck = () => {
      onSessionCheck = null;
      try {
        unlinkLocalProject({ saveProjects }, project);
      } catch (err) {
        unlinkError = err;
      }
    };
    expect(await migrateLegacyLink({ saveProjects }, project)).toEqual({ status: 'migrated' });
    expect(unlinkError).toMatchObject({ code: 'link_in_progress' });

    // A link removed by another path while the Hub answers is left removed.
    const otherId = `${project.id}-b`;
    const other = {
      ...project,
      id: otherId,
      agents: [{ id: `${otherId}-dev`, name: 'Dev', role: 'dev' }],
      remoteLink: { ...legacyLink },
    } as unknown as Project;
    getStmts().createSession.run(
      randomUUID(),
      `${otherId}-dev`,
      'x',
      'claude-code',
      'auto',
      0,
      0,
      1,
    );
    onSessionCheck = () => {
      onSessionCheck = null;
      delete other.remoteLink;
    };
    expect(await migrateLegacyLink({ saveProjects }, other)).toMatchObject({
      status: 'pending',
      code: 'link_changed',
    });
    expect(other.remoteLink).toBeUndefined();
    expect(getLinkTransfer(other.id)).toBeNull();
  });

  it('waits for running local work, then continues on the next pass', async () => {
    const running = beginLocalProjectTurn(project.id)!;
    expect(await runLegacyLinkMigrationPass(deps())).toEqual({
      [project.id]: expect.objectContaining({ status: 'pending', code: 'sessions_running' }),
    });
    expect(getLinkTransfer(project.id)?.phase).toBe('waiting');
    expect(project.remoteLink?.gateway).toBeUndefined();
    running();
    expect(await runLegacyLinkMigrationPass(deps())).toEqual({
      [project.id]: { status: 'migrated' },
    });
    expect(hubSessionsNamed('Local work')).toBe(1);
  });

  it('retries a failed upload with the same bytes and never imports twice', async () => {
    importFails = true;
    expect(await migrateLegacyLink({ saveProjects }, project)).toMatchObject({
      status: 'pending',
    });
    expect(getLinkTransfer(project.id)?.phase).toBe('failed');
    expect(project.remoteLink).toEqual(legacyLink);

    importFails = false;
    expect(await migrateLegacyLink({ saveProjects }, project)).toEqual({ status: 'migrated' });
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toBe(uploads[0]);

    // A crash after the import but before the archive was recorded: the next
    // pass resends the stored bundle, which the Hub has already imported.
    const state = getLinkTransfer(project.id)!;
    saveLinkTransfer(project.id, { ...state, phase: 'uploading' });
    project.remoteLink = { ...legacyLink };
    expect(await migrateLegacyLink({ saveProjects }, project)).toEqual({ status: 'migrated' });
    expect(uploads[2]).toBe(uploads[0]);
    expect(hubSessionsNamed('Local work')).toBe(1);
    expect(project.remoteLink?.gateway).toBe(true);
  });

  it('keeps Hub sessions running while the upload fails, then finishes on a later pass', async () => {
    importFails = true;
    expect(await runLegacyLinkMigrationPass(deps())).toEqual({
      [project.id]: expect.objectContaining({ status: 'pending' }),
    });
    const failed = getLinkTransfer(project.id)!;
    expect(failed.phase).toBe('failed');
    expect(failed.error).toContain('HTTP 500');
    expect(failed.error).toContain('boom');

    // The desktop runner's row for a Hub session is not part of the upload:
    // its turns run while the migration is failing.
    expect(isRunnerSession(project.id, runnerSession)).toBe(true);
    const runnerTurn = beginLocalProjectTurn(project.id, {
      sessionId: runnerSession,
      hubRunnerTurn: true,
    });
    expect(runnerTurn).not.toBeNull();
    // Archived history stays read-only, and its refusal names the upload error.
    expect(
      beginLocalProjectTurn(project.id, { sessionId: localSession, hubRunnerTurn: true }),
    ).toBeNull();
    expect(beginLocalProjectTurn(project.id)).toBeNull();
    expect(localProjectTurnRefusal(project.id)).toContain('boom');
    expect(() =>
      db.prepare("UPDATE sessions SET name = 'changed' WHERE id = ?").run(localSession),
    ).toThrow(/read-only/);

    // A retry in flight holds new turns back but lets the running one continue.
    saveLinkTransfer(project.id, { ...failed, phase: 'uploading' });
    expect(
      beginLocalProjectTurn(project.id, { sessionId: runnerSession, hubRunnerTurn: true }),
    ).toBeNull();
    const continued = runnerTurn!.retain();
    expect(continued).not.toBeNull();
    continued!();
    runnerTurn!();
    saveLinkTransfer(project.id, failed);

    // The Hub is fixed: the next pass resends the saved bundle and finishes.
    importFails = false;
    expect(await runLegacyLinkMigrationPass(deps())).toEqual({
      [project.id]: { status: 'migrated' },
    });
    expect(uploads[1]).toBe(uploads[0]);
    expect(getLinkTransfer(project.id)).toMatchObject({ phase: 'archived', error: null });
    expect(project.remoteLink?.gateway).toBe(true);
    expect(hubSessionsNamed('Local work')).toBe(1);
    const after = beginLocalProjectTurn(project.id, {
      sessionId: runnerSession,
      hubRunnerTurn: true,
    });
    expect(after).not.toBeNull();
    after!();
  });

  it('finishes a migration that stopped between saving the project and recording the archive', async () => {
    await migrateLegacyLink({ saveProjects }, project);
    const state = getLinkTransfer(project.id)!;
    saveLinkTransfer(project.id, { ...state, phase: 'imported' });
    expect(legacyLinkCandidates([project]).map((p) => p.id)).toEqual([project.id]);
    expect(await runLegacyLinkMigrationPass(deps())).toEqual({
      [project.id]: { status: 'migrated' },
    });
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    expect(uploads).toHaveLength(1);
  });

  it('skips unlinked projects and links that already use the gateway', () => {
    const plain = { ...project, id: 'plain', remoteLink: undefined } as Project;
    const gateway = {
      ...project,
      id: 'gw',
      remoteLink: { ...legacyLink, gateway: true },
    } as Project;
    expect(legacyLinkCandidates([plain, gateway])).toEqual([]);
  });

  it('runs a pass at start and logs each outcome once', async () => {
    hubDown = true;
    const log = vi.fn();
    const stop = startLegacyLinkMigration({ ...deps(), log }, 60_000);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    stop();
    expect(log.mock.calls[0][0]).toContain(`${project.id}: pending (remote_unreachable)`);
  });
});
