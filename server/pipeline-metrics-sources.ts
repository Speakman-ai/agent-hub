/** What `loadPipelineFacts` needs to know about a project and the people of this Hub. */
import { getAuthRecord } from './auth-store.js';
import { getOrgsDb } from './orgs.js';
import type { PipelineFactsOptions } from './pipeline-metrics.js';
import type { Project } from './types.js';
import { listUsers } from './users-store.js';

/**
 * The names under which a pull request review of a person can be stored. Without
 * accounts everybody is `user`, or `local` in the desktop app. Once there are
 * accounts, `user` is the global API key, which only agents and scripts use.
 */
function personReviewerNames(): string[] {
  const names = listUsers().flatMap((user) => [user.username, user.id]);
  return getAuthRecord() ? [...names, 'local'] : [...names, 'local', 'user'];
}

export const pipelineFactSources = (
  project: Project,
): Pick<PipelineFactsOptions, 'projectId' | 'marksPersonMessages' | 'orgsDb' | 'personNames'> => ({
  projectId: project.id,
  marksPersonMessages: Boolean(project.autonomy),
  orgsDb: getOrgsDb(),
  personNames: personReviewerNames(),
});
