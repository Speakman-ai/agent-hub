/**
 * Email of the app. Ready: sign-in mail and approved announcements go out. Missing:
 * the operator or the first build still has to do something, such as asking AWS for
 * production access. Failing: announcements were stopped, or sending does not work.
 */
import { orgIdOfHandle } from '../org-databases.js';
import { mailStatus } from '../preview/production-email.js';
import { registerSetupItem, type SetupCheckResult } from '../setup-status-registry.js';
import type { ProductionEmailState } from '../../shared/utils/productionEmail.js';

const STATE: Record<ProductionEmailState, SetupCheckResult['state']> = {
  not_set_up: 'missing',
  no_app: 'missing',
  limited: 'missing',
  ready: 'ready',
  stopped: 'failing',
  trouble: 'failing',
};

registerSetupItem({
  id: 'app_email',
  label: 'Email',
  order: 65,
  check: ({ project, org }) => {
    const { state, detail } = mailStatus({
      orgId: orgIdOfHandle(org),
      projectId: project.id,
    });
    return { state: STATE[state], reason: detail ?? 'The app can send mail.' };
  },
});
