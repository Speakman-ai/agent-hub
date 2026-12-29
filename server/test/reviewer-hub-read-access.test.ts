/**
 * A guarded Finalize reviewer reads the project's wiki with the bundled
 * scripts, in the environment its CLI is really started with, against the real
 * app with authentication on. It must not be able to change anything.
 */
import './setup.js';
import { execFile, spawnSync } from 'child_process';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createProject, getApp } from './helpers.js';
import config from '../config.js';
import { getStmts } from '../db.js';
import { getActualPort, setActualPort } from '../server-port.js';
import { generateJwtSecret, saveAuthRecord } from '../auth-store.js';
import { createUser, setUserCodexAuth } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { createApiKey } from '../api-keys-store.js';
import { runReviewerTurn } from '../finalize/in-session-reviewer.js';
import { ReviewerHubAccessError } from '../finalize/reviewer-hub-access.js';
import { LANDLOCK_EXEC_PATH } from '../finalize/reviewer-read-access.js';
import type { AppConfig, EnrichedAgent, KanbanCardRow, Project } from '../types.js';

const APPROVED =
  'Fine.\n\n<agenthub:review-verdict>\n{"verdict":"approved","threads":[]}\n</agenthub:review-verdict>';

const landlockWorks =
  process.platform === 'linux' &&
  spawnSync('python3', ['-I', LANDLOCK_EXEC_PATH, '--rw', '/dev', '--', 'true']).status === 0;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs a bundled script the way a tool call of the running reviewer would. */
type Tool = (command: string[], opts?: { launcher?: boolean }) => Promise<Run>;

let server: http.Server;
let base: string;
let worktree: string;
let project: Project;
let otherProjectId: string;
let ownerId: string;
let ownerKey: string;
const previousPort = getActualPort();

beforeAll(async () => {
  const app = await getApp();
  project = (await createProject()) as unknown as Project;
  otherProjectId = (await createProject()).id as string;

  saveAuthRecord({
    username: 'review-owner@example.com',
    passwordHash: 'scrypt$ignored',
    jwtSecret: generateJwtSecret(),
    role: 'Owner',
  });
  const owner = createUser({ username: 'reviewed-dev@example.com', passwordHash: 'h' });
  ownerId = owner.id;
  createMembership(ownerId, getActiveOrgId(), 'Owner');
  setUserCodexAuth(ownerId, { apiKey: 'test-codex-key' });
  ownerKey = createApiKey(ownerId, 'test').token;

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  setActualPort(port);
  base = `http://127.0.0.1:${port}`;

  worktree = path.join(config.dataDir, 'review-worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const page = await asOwner('POST', `/api/projects/${project.id}/wiki`, {
    title: 'Quokka release notes',
    content: 'The quokka ships on Tuesday.',
    category: 'general',
  });
  expect(page.status).toBeLessThan(300);
}, 60_000);

afterAll(async () => {
  setActualPort(previousPort);
  await new Promise((resolve) => server.close(resolve));
});

function asOwner(method: string, url: string, body?: unknown): Promise<Response> {
  return fetch(`${base}${url}`, {
    method,
    headers: { 'x-api-key': ownerKey, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Run a guarded Codex review whose CLI is a fake that runs `duringTurn`. */
async function review(
  duringTurn: (tool: Tool, env: NodeJS.ProcessEnv) => Promise<void>,
  by = ownerId,
) {
  let launches = 0;
  let failure: unknown = null;
  const spawnFn = ((
    _bin: string,
    args: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv },
  ) => {
    launches++;
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: null,
      pid: undefined,
      kill: () => true,
    });
    const tool: Tool = (command, o) =>
      new Promise((resolve) => {
        const argv = o?.launcher
          ? ['python3', ...args.slice(0, args.indexOf('--') + 1), ...command]
          : command;
        execFile(argv[0]!, argv.slice(1), { cwd: opts.cwd, env: opts.env }, (err, stdout, stderr) =>
          resolve({ code: err ? Number(err.code) || 1 : 0, stdout, stderr }),
        );
      });
    void duringTurn(tool, opts.env)
      .catch((err: unknown) => (failure = err))
      .finally(() => {
        const text = { type: 'agent_message', text: APPROVED, id: 'm' };
        for (const ev of [{ type: 'item.completed', item: text }, { type: 'turn.completed' }]) {
          proc.stdout.emit('data', Buffer.from(`${JSON.stringify(ev)}\n`));
        }
        proc.emit('close', 0);
      });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;

  const reviewer = {
    id: 'rev-1',
    name: 'Reviewer',
    engine: 'codex-cli',
    role: 'reviewer',
    cwd: worktree,
  } as unknown as EnrichedAgent;
  const result = await runReviewerTurn(
    {
      stmts: {
        addSessionAgent: { run: vi.fn() },
        removeSessionAgent: { run: vi.fn() },
        getSessionAgents: { all: () => [] },
        addMessage: { run: vi.fn() },
        touchSession: { run: vi.fn() },
        getSession: {
          get: () => ({ id: 'sess-review', worktree_path: worktree, owner_user_id: by }),
        },
      } as never,
      broadcast: vi.fn(),
      getEnrichedAgent: () => reviewer,
      buildEnrichedPrompt: () => 'PROMPT',
      getClaudeBin: () => '/fake/claude',
      getCursorBin: () => '/fake/cursor',
      getGeminiBin: () => '/fake/gemini',
      getCodexBin: () => '/fake/codex',
      getGrokBin: () => '/fake/grok',
      getConfig: () => config as AppConfig,
      spawn: spawnFn,
      timeoutMs: 60_000,
      log: vi.fn(),
      readAccess: { check: async () => ({ mode: 'guarded' as const, file: 'x' }) },
    },
    {
      runId: 'run-1',
      worktreePath: worktree,
      card: {
        id: 'card-1',
        session_id: 'sess-review',
        description: '',
      } as unknown as KanbanCardRow,
      project: { ...project, agents: [reviewer] } as unknown as Project,
      inputs: {
        baseSha: 'aaa1111',
        headSha: 'bbb2222',
        changedFiles: ['a.ts'],
        unifiedDiff: 'diff --git a/a.ts b/a.ts\n+x\n',
      },
      sessionId: 'sess-review',
    },
  ).catch((err: unknown) => err);
  if (failure) throw failure;
  return { result, launches };
}

it('asks for a login whatever the case of the API path', async () => {
  for (const url of ['/api/projects', '/API/projects', `/Api/projects/${project.id}/wiki`]) {
    expect((await fetch(`${base}${url}`)).status, url).toBe(401);
  }
});

describe('guarded reviewer and the Hub API', () => {
  it('reads the wiki and the board with the bundled scripts', async () => {
    const { result } = await review(async (tool) => {
      const search = await tool(['wiki-search.sh', 'quokka', 'fts']);
      expect(search.stderr).toBe('');
      expect(JSON.parse(search.stdout)).toEqual([
        expect.objectContaining({ title: 'Quokka release notes' }),
      ]);
      const page = await tool(['wiki.sh', 'read', 'quokka-release-notes']);
      expect(page.stdout).toContain('The quokka ships on Tuesday.');
      expect((await tool(['board.sh', 'get'])).code).toBe(0);
    });
    expect(result).toMatchObject({ verdict: 'approved' });
  });

  it.skipIf(!landlockWorks)('reads the wiki under the kernel launcher too', async () => {
    await review(async (tool) => {
      const search = await tool(['wiki-search.sh', 'quokka', 'fts'], { launcher: true });
      expect(search.stdout).toContain('Quokka release notes');
    });
  });

  it('cannot change anything, or read past the project and its review material', async () => {
    const p = `/api/projects/${project.id}`;
    await review(async (tool, env) => {
      const refused = async (method: string, url: string, ...rest: string[]) => {
        const r = await tool(['ah-api.sh', method, url, ...rest]);
        expect(r.stderr, `${method} ${url}`).toContain('HTTP 403');
      };
      await refused('POST', `${p}/board/cards`, '-d', '{"title":"by the reviewer"}');
      await refused('PUT', `${p}/wiki/quokka-release-notes`, '-d', '{"content":"changed"}');
      await refused('DELETE', `${p}/wiki/quokka-release-notes`);
      await refused('POST', '/api/auth/keys', '-d', '{"name":"mine"}');
      await refused('GET', `/api/projects/${otherProjectId}/wiki`);
      await refused('GET', `${p}/wiki/../export`, '--path-as-is');
      await refused('GET', `${p}/export`);
      await refused('GET', '/api/config');
      await refused('POST', `/API/projects/${project.id}/board/cards`, '-d', '{"title":"x"}');
      // The Hub's git host does not take the key either.
      const git = await fetch(`${base}/git/${project.id}.git/info/refs?service=git-receive-pack`, {
        headers: {
          authorization: `Basic ${Buffer.from(`x:${env.AGENT_HUB_API_KEY}`).toString('base64')}`,
        },
      });
      expect(git.status).not.toBe(200);
    });
    const board = await (await asOwner('GET', `${p}/board`)).text();
    expect(board).not.toContain('by the reviewer');
    const page = await (await asOwner('GET', `${p}/wiki/quokka-release-notes`)).text();
    expect(page).toContain('The quokka ships on Tuesday.');
  });

  it("cannot reach another project's records through its own project's paths", async () => {
    const card = async (projectId: string): Promise<string> => {
      const board = (await (await asOwner('GET', `/api/projects/${projectId}/board`)).json()) as {
        columns: Array<{ id: string }>;
      };
      const res = await asOwner('POST', `/api/projects/${projectId}/board/cards`, {
        columnId: board.columns[0]!.id,
        title: `card of ${projectId}`,
      });
      expect(res.status).toBe(200);
      const { id } = (await res.json()) as { id: string };
      await asOwner('POST', `/api/projects/${projectId}/board/cards/${id}/comments`, {
        author: 'dev',
        content: `comment in ${projectId}`,
      });
      return id;
    };
    const own = await card(project.id);
    const foreign = await card(otherProjectId);
    getStmts().createNoteProcessing.run(
      'foreign-processing',
      otherProjectId,
      '2026-01-01',
      'secret',
      'wiki',
      null,
    );
    const p = `/api/projects/${project.id}`;
    await review(async (tool) => {
      const mine = await tool(['ah-api.sh', 'GET', `${p}/board/cards/${own}/comments`]);
      expect(mine.stdout).toContain(`comment in ${project.id}`);
      for (const url of [
        `${p}/board/cards/${foreign}/comments`,
        `${p}/notes/processings/foreign-processing`,
      ]) {
        const r = await tool(['ah-api.sh', 'GET', url]);
        expect(r.stderr, url).toContain('HTTP 404');
        expect(r.stdout, url).toBe('');
      }
    });
  });

  it('ends the key with the turn', async () => {
    let key = '';
    await review(async (_tool, env) => {
      key = env.AGENT_HUB_API_KEY ?? '';
    });
    const res = await fetch(`${base}/api/projects/${project.id}/wiki`, {
      headers: { 'x-api-key': key },
    });
    expect(key.length > 0).toBe(true);
    expect(res.status).toBe(401);
  });

  it('stops before the CLI starts when the Hub refuses the key', async () => {
    const outsider = createUser({ username: 'left-the-org@example.com', passwordHash: 'h' });
    setUserCodexAuth(outsider.id, { apiKey: 'test-codex-key' });
    const { result, launches } = await review(async () => {}, outsider.id);
    expect(result).toBeInstanceOf(ReviewerHubAccessError);
    expect((result as Error).message).toContain('HTTP 403');
    expect(launches).toBe(0);
  });
});
