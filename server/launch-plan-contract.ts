/**
 * What this Hub's platform asks of an app, as items of the launch plan and of every epic
 * after it. Each text comes from the module that enforces it. Baselines of other areas are
 * imported here too.
 */
import './billing/billing-baseline.js';
import { hostedDeployYamlExample } from './deploy/deploy-config.js';
import './outreach-baseline.js';
import { registerLaunchPlanItem } from './launch-plan-items.js';
import { launchAppSize } from './launch-run-store.js';
import { productionComposeRules } from './preview/production-app-plan.js';
import {
  DEFAULT_PRODUCTION_APP_SIZE,
  PRODUCTION_APP_SIZES,
} from './preview/production-app-size.js';
import { DATABASE_RULE } from './preview/production-database.js';
import { MAIL_RULE } from './preview/production-email.js';
import { mailSetup } from './preview/production-email-settings.js';
import './security-audit/live-site/plan-rule.js';
import './visit-counter/plan-rule.js';
import { MIGRATION_RULE } from '../shared/utils/productionDeploy.js';
import { PROJECT_GOALS_FILE } from '../shared/utils/projectGoals.js';

export { launchPlanItems, livePlanItems } from './launch-plan-items.js';

const composeRules = (projectId: string): string[] => {
  const size = launchAppSize(projectId) ?? DEFAULT_PRODUCTION_APP_SIZE;
  const { cpus, memoryMib } = PRODUCTION_APP_SIZES[size];
  return [
    'The health path answers 200 without a sign-in, and only once the app can serve visitors. The compose file runs built code, not a development server. The rules for it:',
    '',
    ...productionComposeRules().map((rule) => `- ${rule}`),
    `- All services together get ${cpus} CPU cores and ${memoryMib} MiB of memory.`,
  ];
};

registerLaunchPlanItem({
  id: 'runnable_app',
  kind: 'requirement',
  title: 'An app that runs, in the first phase',
  order: 10,
  text: () =>
    'The first phase ends with a small app that really runs: it installs, has one command that runs its tests (with at least one real test) and one command that starts it for development, and shows a page of the product. When that phase is merged, Agent Hub sets up CI, the dev server and QA from what is there. So plan no ticket for `.agent-hub/ci.yaml`, the dev server settings or QA.',
  keep: () =>
    'Every merge to the default branch is deployed to the public. So the app installs, its tests pass and it starts after every single ticket, not only at the end of the epic.',
});

registerLaunchPlanItem({
  id: 'deploy_config',
  kind: 'requirement',
  title: 'The compose file and deploy.yaml, in the first phase',
  order: 20,
  text: ({ project, publicUrl }) =>
    [
      'Production builds and runs the compose file that `preview` in `.agent-hub/deploy.yaml` names. A file like this one has to be in the repository:',
      '',
      '```yaml',
      hostedDeployYamlExample(publicUrl),
      '```',
      '',
      ...composeRules(project.id),
    ].join('\n'),
  keep: ({ project }) =>
    [
      'Production builds and runs the compose file that `preview` in `.agent-hub/deploy.yaml` names. Both files are there and stay valid.',
      '',
      ...composeRules(project.id),
    ].join('\n'),
});

registerLaunchPlanItem({
  id: 'data',
  kind: 'rule',
  title: 'Data',
  order: 30,
  text: () => DATABASE_RULE,
});

registerLaunchPlanItem({
  id: 'migrations',
  kind: 'rule',
  title: 'Migrations',
  order: 40,
  text: () =>
    `The app declares one command that migrates its database, under \`migrate\` in deploy.yaml. It runs before every new version, so running it again must change nothing. The version before serves visitors meanwhile and may get them back. ${MIGRATION_RULE}`,
});

registerLaunchPlanItem({
  id: 'mail',
  kind: 'rule',
  title: 'Mail',
  order: 50,
  applies: () => mailSetup().state === 'ready',
  text: () => MAIL_RULE,
});

registerLaunchPlanItem({
  id: 'no_mail',
  kind: 'rule',
  title: 'Mail',
  order: 50,
  applies: () => mailSetup().state !== 'ready',
  text: () =>
    'This Hub cannot send mail for apps. Plan nothing that needs a mail to be delivered, such as a sign-in link, and write what is left out under **Out of scope**.',
});

registerLaunchPlanItem({
  id: 'no_secrets',
  kind: 'rule',
  title: 'Secrets and accounts',
  order: 60,
  text: () =>
    'Nobody is there to open an account or enter a key. Plan nothing that needs one with another service. Where a feature would profit from one, build it to work without, and name it in the epic description for later. A value the app can make itself, such as the key that signs sessions, it makes at its first start and keeps in its database.',
});

registerLaunchPlanItem({
  id: 'goals_file',
  kind: 'rule',
  title: 'The goals',
  order: 70,
  text: () =>
    `The goals are \`${PROJECT_GOALS_FILE}\`. The plan serves them, and no ticket changes that file.`,
});
