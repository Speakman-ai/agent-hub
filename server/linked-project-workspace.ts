/**
 * The desktop runner's own checkout for a project added from a Hub without a
 * folder. The first Local session that needs a folder clones the project's
 * repo into `<root>/<project id>` and makes it the project's folder, so the
 * person never has to pick one. A Hub-hosted repo is cloned with the saved
 * key, passed to git for that one command only (never in the remote URL or
 * `.git/config`); a GitHub repo with the person's own git setup.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { execGit } from './git-exec.js';
import {
  checkFolderLink,
  fetchRemoteProjectInfo,
  gitRemoteKey,
  githubRemoteUrl,
  hubProjectGitUrl,
  parseGithubRepo,
  ProjectLinkError,
} from './remote-project-link.js';
import { getRemoteHubBridge, getRemoteHubCredential, type RemoteHub } from './remote-hubs.js';
import type { Project } from './types.js';

const CLONE_TIMEOUT_MS = 10 * 60_000;

export type RunGit = (
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<void>;

const defaultRunGit: RunGit = async (args, opts) => {
  try {
    await execGit(args, {
      cwd: opts.cwd,
      env: opts.env,
      timeout: opts.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (err) {
    const { stderr, message } = err as Error & { stderr?: string };
    const lines = String(stderr || '')
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter((l) => /^(fatal|error|remote):/i.test(l));
    throw new Error(lines.join(' ') || message);
  }
};

export type GitTransport = 'https' | 'ssh';

/** `gh config get git_protocol` output as a transport; anything else is null. */
export function parseGhGitProtocol(stdout: string): GitTransport | null {
  const value = stdout.trim().toLowerCase();
  return value === 'ssh' || value === 'https' ? value : null;
}

/** The transport the person's GitHub setup prefers, as the desktop clone flow reads it. */
const defaultPreferredTransport = (): Promise<GitTransport | null> =>
  new Promise((resolve) => {
    execFile(
      'gh',
      ['config', 'get', 'git_protocol', '-h', 'github.com'],
      { timeout: 5_000, windowsHide: true },
      (err, stdout) => resolve(err ? null : parseGhGitProtocol(String(stdout))),
    );
  });

export interface WorkspaceDeps {
  rootDir: string;
  /** GitHub transport preference; any failure means https. */
  preferredTransport?: () => Promise<GitTransport | null>;
  saveProjects: () => void;
  broadcast?: (data: Record<string, unknown>) => void;
  runGit?: RunGit;
}

/** Folder name for a checkout: the project id, safe on every OS. */
export function checkoutFolderName(projectId: string): string {
  return projectId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'project';
}

function redact(text: string, secret: string): string {
  let out = text.replace(/Authorization:\s*\S+(\s+\S+)?/gi, 'Authorization: [redacted]');
  if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

async function hubOf(project: Project): Promise<RemoteHub> {
  const link = project.remoteLink!;
  const hubs = await getRemoteHubBridge().request<RemoteHub[]>('list');
  // Host case is folded by the key; path case is kept (/Team is not /team).
  const want = gitRemoteKey(link.hubUrl);
  const hub =
    hubs.find((h) => link.hubId && h.id === link.hubId) ??
    hubs.find((h) => want !== null && gitRemoteKey(h.url) === want);
  if (!hub) {
    throw new ProjectLinkError(
      'unknown_hub',
      404,
      `This app is not signed in to ${link.hubUrl}. Sign in under Settings, Remote Hubs.`,
    );
  }
  return hub;
}

/**
 * Give a folderless linked project its runner checkout and return the folder.
 * An existing checkout of the right repo at the target is reused.
 */
export async function provisionLinkedProjectFolder(
  deps: WorkspaceDeps,
  project: Project,
): Promise<string> {
  const link = project.remoteLink;
  if (!link?.projectId) {
    throw new ProjectLinkError('not_linked', 400, `${project.name} is not linked to a Hub.`);
  }
  if (project.cwd) return project.cwd;
  const hub = await hubOf(project);
  const target = path.join(deps.rootDir, checkoutFolderName(project.id));
  let check = existsSync(target) ? await checkFolderLink(hub, target, link.projectId) : null;
  if (check?.verdict !== 'matched') {
    if (existsSync(target) && readdirSync(target).length > 0) {
      throw new ProjectLinkError(
        'folder_in_use',
        409,
        `${target} already exists and is not a checkout of ${link.projectName}. Remove it, or give the project a folder in its settings.`,
      );
    }
    const info = await fetchRemoteProjectInfo(hub, link.projectId);
    let url: string;
    let env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    let secret = '';
    if (info.source === 'hub') {
      url = hubProjectGitUrl(hub.url, link.projectId);
      const { key } = await getRemoteHubCredential(hub.url);
      secret = key;
      env = {
        ...env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${key}`,
      };
    } else if (info.source === 'github') {
      let transport: GitTransport = 'https';
      try {
        if ((await (deps.preferredTransport ?? defaultPreferredTransport)()) === 'ssh') {
          transport = 'ssh';
        }
      } catch {
        // https it is.
      }
      url = githubRemoteUrl(parseGithubRepo(info.githubRepo)!, transport);
    } else {
      throw new ProjectLinkError(
        'not_hosted',
        409,
        `${info.name} has no repository hosted on ${hub.url} and no GitHub repository set, so there is nothing to clone for a Local session.`,
      );
    }
    mkdirSync(deps.rootDir, { recursive: true });
    try {
      await (deps.runGit ?? defaultRunGit)(['clone', '--origin', 'origin', url, target], {
        cwd: deps.rootDir,
        env,
        timeoutMs: CLONE_TIMEOUT_MS,
      });
    } catch (err) {
      rmSync(target, { recursive: true, force: true });
      throw new ProjectLinkError(
        'git_failed',
        502,
        `Could not clone ${info.name}: ${redact((err as Error)?.message || 'git failed', secret)}`,
      );
    }
    check = await checkFolderLink(hub, target, link.projectId);
    if (check.verdict !== 'matched') {
      throw new ProjectLinkError('git_remote_missing', 409, check.message);
    }
  }
  // Another call may have set a folder while this one cloned.
  if (project.cwd) return project.cwd;
  project.cwd = target;
  project.workInPlace = true;
  project.remoteLink = { ...link, gitRemoteName: check.matchedRemote ?? 'origin' };
  deps.saveProjects();
  deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
  return target;
}
