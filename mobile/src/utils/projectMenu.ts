/**
 * Per-project page groups for the drawer and the More sheet. The model lives in
 * `shared/utils/projectDestinations.ts` so web and mobile list the same pages
 * under the same rules.
 */
import { projectDestinationGroups } from '@shared/utils/projectDestinations';

export function projectNavGroups(project: any, agents?: any[], opts?: { omit?: string[] }) {
  return projectDestinationGroups(project, agents, opts);
}
