import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { provisionLinkedProjectFolder, type RunGit } from './linked-project-workspace.js';
import { setRemoteHubBridge, type RemoteHub, type RemoteHubBridge } from './remote-hubs.js';
import type { Project } from './types.js';

const KEY = 'ahub_secretkey000000';
const HUB_URL = 'https://hub.example.com';
const HOSTED = `${HUB_URL}/git/acme.git`;

const hub: RemoteHub = {
  id: 'h1',
  url: HUB_URL,
  label: 'hub',
  keyId: 'k1',
  keyPrefix: 'ahub_s',
  mintedByUs: false,
  user: null,
  addedAt: '',
  lastVerifiedAt: null,
  status: 'ok',
  statusMessage: null,
};

let tmp: string;
let origin: string;
let prevBridge: RemoteHubBridge;
let project: Project;
const saveProjects = vi.fn();
let projectEntry: Record<string, unknown>;
let gitHost: Record<string, unknown>;
let hubs: RemoteHub[];

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
}

// Clones the local origin instead of the Hub URL, then points origin at the
// Hub URL, as a real clone would leave it. Records what git was given.
const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
const runGit: RunGit = async (args, opts) => {
  calls.push({ args, env: opts.env });
  const target = args[args.length - 1];
  git(opts.cwd, 'clone', '-q', origin, target);
  git(target, 'remote', 'set-url', 'origin', args[args.length - 2]);
};

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'lpw-')));
  origin = path.join(tmp, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q');
  writeFileSync(path.join(origin, 'a.txt'), 'a');
  git(origin, 'add', 'a.txt');
  git(origin, 'commit', '-q', '-m', 'a');
  calls.length = 0;
  projectEntry = { id: 'acme', name: 'Acme' };
  gitHost = { enabled: true, repoExists: true };
  hubs = [hub];
  saveProjects.mockReset();
  project = {
    id: 'acme',
    name: 'Acme',
    cwd: '',
    ahw: tmp,
    agents: [],
    remoteLink: {
      hubId: 'h1',
      hubUrl: HUB_URL,
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: '',
      linkedAt: '',
      gateway: true,
    },
  } as unknown as Project;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === `${HUB_URL}/api/projects`) {
        return new Response(JSON.stringify([projectEntry]), { status: 200 });
      }
      if (url === `${HUB_URL}/api/projects/acme/git-host`) {
        return new Response(JSON.stringify(gitHost), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }),
  );
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) => {
      if (op === 'list') return hubs;
      if (op === 'getKey') return { url: HUB_URL, hubId: 'h1', key: KEY };
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  rmSync(tmp, { recursive: true, force: true });
});

describe('provisionLinkedProjectFolder', () => {
  it('clones the Hub repo into the runner root and makes it the folder', async () => {
    const root = path.join(tmp, 'checkouts');
    const folder = await provisionLinkedProjectFolder(
      { rootDir: root, saveProjects, runGit },
      project,
    );
    expect(folder).toBe(path.join(root, 'acme'));
    expect(project.cwd).toBe(folder);
    expect(project.workInPlace).toBe(true);
    expect(project.remoteLink?.gitRemoteName).toBe('origin');
    expect(saveProjects).toHaveBeenCalled();
    // The key goes to git for the one command, never into the URL.
    expect(calls[0].args).toContain(HOSTED);
    expect(calls[0].args.join(' ')).not.toContain(KEY);
    expect(calls[0].env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Bearer ${KEY}`);
    expect(git(folder, 'config', '--get', 'remote.origin.url').trim()).toBe(HOSTED);
  });

  it("clones a GitHub repo over SSH when the person's GitHub setup prefers it", async () => {
    gitHost = { enabled: false };
    projectEntry = { id: 'acme', name: 'Acme', githubRepo: 'octo/acme' };
    const root = path.join(tmp, 'checkouts');
    const folder = await provisionLinkedProjectFolder(
      { rootDir: root, saveProjects, runGit, preferredTransport: async () => 'ssh' },
      project,
    );
    expect(calls[0].args).toContain('git@github.com:octo/acme.git');
    // The Hub key never goes to GitHub.
    expect(JSON.stringify(calls[0].env)).not.toContain(KEY);
    expect(project.cwd).toBe(folder);
    expect(project.remoteLink?.gitRemoteName).toBe('origin');
  });

  it('clones GitHub over https when the preference cannot be read', async () => {
    gitHost = { enabled: false };
    projectEntry = { id: 'acme', name: 'Acme', githubRepo: 'octo/acme' };
    await provisionLinkedProjectFolder(
      {
        rootDir: path.join(tmp, 'checkouts'),
        saveProjects,
        runGit,
        preferredTransport: async () => {
          throw new Error('gh missing');
        },
      },
      project,
    );
    expect(calls[0].args).toContain('https://github.com/octo/acme.git');
  });

  it('finds the Hub by URL keeping path case', async () => {
    hubs = [{ ...hub, id: 'lower', url: `${HUB_URL}/team` }];
    project.remoteLink = { ...project.remoteLink!, hubId: '', hubUrl: `${HUB_URL}/Team` };
    await expect(
      provisionLinkedProjectFolder(
        { rootDir: path.join(tmp, 'checkouts'), saveProjects, runGit },
        project,
      ),
    ).rejects.toMatchObject({ code: 'unknown_hub' });
    expect(calls).toHaveLength(0);
  });

  it('reuses a checkout of the right repo already at the target', async () => {
    const root = path.join(tmp, 'checkouts');
    await provisionLinkedProjectFolder({ rootDir: root, saveProjects, runGit }, project);
    project.cwd = '';
    await provisionLinkedProjectFolder({ rootDir: root, saveProjects, runGit }, project);
    expect(calls).toHaveLength(1);
    expect(project.cwd).toBe(path.join(root, 'acme'));
  });

  it('refuses to clone over a folder with other content', async () => {
    const root = path.join(tmp, 'checkouts');
    mkdirSync(path.join(root, 'acme'), { recursive: true });
    writeFileSync(path.join(root, 'acme', 'mine.txt'), 'x');
    await expect(
      provisionLinkedProjectFolder({ rootDir: root, saveProjects, runGit }, project),
    ).rejects.toMatchObject({ code: 'folder_in_use' });
    expect(calls).toHaveLength(0);
    expect(project.cwd).toBe('');
  });

  it('removes a failed clone and keeps the key out of the error', async () => {
    const root = path.join(tmp, 'checkouts');
    const failing: RunGit = async (args) => {
      mkdirSync(args[args.length - 1], { recursive: true });
      throw new Error(`fatal: auth failed with ${KEY}`);
    };
    const err = await provisionLinkedProjectFolder(
      { rootDir: root, saveProjects, runGit: failing },
      project,
    ).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(KEY);
    expect((err as { code?: string }).code).toBe('git_failed');
    expect(project.cwd).toBe('');
  });
});
