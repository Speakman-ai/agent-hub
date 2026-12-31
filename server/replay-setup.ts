/**
 * What the unattended replay setup needs from the Hub and is held to by it
 * (`unattended-setup.ts` runs it, the `rum-setup` skill says how).
 *
 * The recorder runs in the browsers of an app's visitors and sends to the Hub's public
 * recording address, which answers any site and reads no cookie. App and Hub are
 * different registered domains (`preview/production-edge-settings.ts` serves no app
 * otherwise), and the recorder leaves cookies out of its requests, so neither side sees
 * one of the other. The key in the app can add recordings to its project and nothing else.
 */
import { isIP } from 'net';
import config from './config.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import type { QaSetupCommit } from './finalize/qa-setup.js';
import { hubHosts } from './preview/production-edge-settings.js';
import { listRumClients, mintRumClient, revokeRumClient } from './rum-clients-store.js';
import { collectRumSetupDraft } from './rum-setup-draft.js';
import type { Project } from './types.js';

/** Names only a private network resolves, and addresses no public certificate is for. */
const isPrivateName = (host: string): boolean =>
  isIP(host.replace(/^\[|\]$/g, '')) !== 0 ||
  !host.includes('.') ||
  /\.(local|localhost|internal|intranet|lan|test|home\.arpa)$/.test(host);

/** Where recordings go, or null when browsers of strangers cannot reach this Hub. */
export function recordingEndpoint(publicUrl: unknown = config.publicUrl): string | null {
  try {
    const url = new URL(String(publicUrl ?? ''));
    if (url.protocol !== 'https:' || isPrivateName(url.hostname)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}/api/replays`;
  } catch {
    return null;
  }
}

export const collectReplaySetupDraft = (cwd: string, endpoint: string) =>
  collectRumSetupDraft(cwd, { ingestOrigin: new URL(endpoint).origin });

/** The key of a run is found again by its name. */
const keyName = (sessionId: string): string => `Production app (setup ${sessionId})`;

/** What the agent writes into the app. Makes the key. */
export function recordingValues(project: Project, sessionId: string, endpoint: string) {
  const { token } = mintRumClient(project.id, keyName(sessionId), project.autonomy?.ownerUserId);
  // Previews and test environments are under the Hub's own names.
  return { endpoint, key: token, testHosts: hubHosts() };
}

/** Take back the key of a run whose change was never shipped. */
export function revokeKeyOfRun(projectId: string, sessionId: string): void {
  const name = keyName(sessionId);
  for (const client of listRumClients(projectId)) {
    if (client.name === name) revokeRumClient(projectId, client.id);
  }
}

/** What is wrong with the committed recorder, or null. */
export async function replaySetupProblem(
  commit: QaSetupCommit,
  endpoint: string | null,
  isKeyOfProject: (key: string) => boolean,
): Promise<string | null> {
  if (!endpoint) return 'Agent Hub has no public HTTPS address for recordings.';
  const git = worktreeGitRunner(commit.repoPath);
  /** Every match in the commit. Git ends with 1 when there is none. */
  const find = async (...args: string[]): Promise<string[]> => {
    const out = await git(['grep', '-h', '-I', ...args, commit.headSha]).catch(() => '');
    return out.split('\n').filter(Boolean);
  };
  const keys = await find('-o', '-E', '-e', 'rum_[A-Za-z0-9_-]{40,}');
  if (!keys.some(isKeyOfProject)) {
    return 'No recording key of this project is in the committed code.';
  }
  if (!(await find('-F', '-e', endpoint)).length) {
    return `The committed code does not send recordings to ${endpoint}.`;
  }
  const masks = await Promise.all([
    find('-E', '-e', 'maskAllInputs[^A-Za-z]*(true|!0)'),
    find('-E', '-e', `maskTextSelector[^A-Za-z]*\\*`),
  ]);
  if (masks.some((found) => !found.length)) {
    return 'The committed recorder does not mask all text and input values.';
  }
  return null;
}
