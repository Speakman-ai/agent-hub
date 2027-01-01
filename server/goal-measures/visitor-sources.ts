/** Visits the production edge counted, and how many of them reached the sign-up page. */
import { registerGoalMeasureSource, type GoalMeasureContext } from '../goal-measure-registry.js';
import { projectAcquisition } from '../project-acquisition.js';
import { conversionOf, sourcePeriod } from '../../shared/utils/projectAcquisition.js';

const NEVER = 'No visit of the live app was counted yet.';

function week({ project, orgId, now }: GoalMeasureContext) {
  const read = projectAcquisition(project, sourcePeriod(7, now), orgId);
  return read?.countedUntil ? read : null;
}

registerGoalMeasureSource({
  key: 'visits',
  label: 'Visits',
  description: 'Visits to the live app in the last 7 days, today included, without known crawlers.',
  unit: 'visits',
  order: 12,
  read: (ctx) => {
    const read = week(ctx);
    return read ? { value: read.totals.visits } : { unreadable: NEVER };
  },
});

registerGoalMeasureSource({
  key: 'sign_ups',
  label: 'Sign-ups',
  description:
    'Visits that reached the sign-up page in the last 7 days, today included. Not completed accounts.',
  unit: 'sign-ups',
  order: 14,
  read: (ctx) => {
    const read = week(ctx);
    if (!read) return { unreadable: NEVER };
    if (read.signUpPage.problem) return { unreadable: read.signUpPage.problem };
    return { value: read.totals.signUps ?? 0 };
  },
});

registerGoalMeasureSource({
  key: 'sign_up_conversion',
  label: 'Sign-up conversion',
  description:
    'Share of the visits of the last 7 days, today included, that reached the sign-up page.',
  unit: 'percent',
  order: 16,
  read: (ctx) => {
    const read = week(ctx);
    if (!read) return { unreadable: NEVER };
    if (read.signUpPage.problem) return { unreadable: read.signUpPage.problem };
    const value = conversionOf(read.totals);
    return value === null ? { unreadable: 'There were no visits in the last 7 days.' } : { value };
  },
});
