import { isolateCheckoutHome } from '../child-env.js';
import config, { buildSpawnEnv, resolveAgentHubApiBaseForSpawn } from '../config.js';
import {
  mergeProjectAwsSpawnEnv,
  projectHasAwsSsoProfiles,
  withholdProjectAws,
} from '../project-aws-spawn.js';
import type { Project, SessionRow } from '../types.js';

/** Background shells use the same profile files and SSO cache HOME as their owner. */
export function buildBackgroundShellEnv(
  session: SessionRow,
  project: Project | null,
): NodeJS.ProcessEnv {
  const env = buildSpawnEnv(config, {
    userId: session.owner_user_id ?? null,
    sessionId: session.id,
  });
  if (session.worktree_path) isolateCheckoutHome(env, session.worktree_path, session.id);
  env.AGENT_HUB_SESSION_ID = session.id;
  env.AGENT_HUB_URL = resolveAgentHubApiBaseForSpawn(config);
  delete env.PROJECT_ID;
  if (project) {
    env.PROJECT_ID = project.id;
    if (withholdProjectAws(env, project)) return env;
    if (
      projectHasAwsSsoProfiles(project) &&
      !mergeProjectAwsSpawnEnv(env, project, { ownerUserId: session.owner_user_id ?? null })
    ) {
      throw new Error(
        env.AGENT_HUB_AWS_DISABLED_REASON ??
          'Could not prepare the project AWS profiles for this background shell',
      );
    }
  }
  return env;
}
