/**
 * Visits the production edge counted, and how many of them reached the sign-up page.
 * Sign-ups can be read only when they were measured for every visit of the week. The
 * counted part alone would be too low, and a 0 would be a baseline nobody measured.
 */
import { registerGoalMeasureSource, type GoalMeasureContext } from '../goal-measure-registry.js';
import { projectAcquisition } from '../project-acquisition.js';
import {
  conversionOf,
  lastUnmeasuredDay,
  sourcePeriod,
  unmeasuredText,
  type ProjectAcquisitionWire,
} from '../../shared/utils/projectAcquisition.js';

/** The days a figure covers, today included. */
export const VISIT_WINDOW_DAYS = 7;
export const SIGN_UP_MEASURES: readonly string[] = ['sign_ups', 'sign_up_conversion'];

const NEVER = 'No visit of the live app was counted yet.';

function week({ project, orgId, now }: GoalMeasureContext) {
  const read = projectAcquisition(project, sourcePeriod(VISIT_WINDOW_DAYS, now), orgId);
  return read?.countedUntil ? read : null;
}

/** Null when the sign-ups of every visit were measured, also when there was none. */
function unknownSignUps(read: ProjectAcquisitionWire): string | null {
  if (read.signUpPage.problem) return read.signUpPage.problem;
  const day = lastUnmeasuredDay(read);
  if (!day) return null;
  const from = new Date(Date.parse(day) + VISIT_WINDOW_DAYS * 86_400_000);
  return `${unmeasuredText(read)} Can be read from ${from.toISOString().slice(0, 10)} on.`;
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
    const { signUps } = read.totals;
    const unknown = unknownSignUps(read);
    return unknown === null && signUps !== null
      ? { value: signUps }
      : { unreadable: unknown ?? 'Sign-ups were not measured.' };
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
    const unknown = unknownSignUps(read);
    if (unknown) return { unreadable: unknown };
    const value = conversionOf(read.totals);
    return value === null ? { unreadable: 'There were no visits in the last 7 days.' } : { value };
  },
});
