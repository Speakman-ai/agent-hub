/**
 * One row per item of the outreach baseline. Ready: the last check of the live site found
 * it. Missing: it was not there, or no check could look yet. Failing: it is there and does
 * not do its job. Unknown: the last check could not tell. Not needed: the plan of an epic left it out, with its reason.
 */
import { OUTREACH_BASELINE, outreachStanding } from '../outreach-baseline.js';
import { registerSetupItem } from '../setup-status-registry.js';

OUTREACH_BASELINE.forEach(({ id, title }, i) =>
  registerSetupItem({
    ...{ id, label: title, order: 100 + i * 10 },
    check: ({ project, org }) => {
      const { state, reason } = outreachStanding(org.db, project.id).find((s) => s.id === id)!;
      return { state, reason };
    },
    epicHasToBring: (project, org) =>
      outreachStanding(org.db, project.id).some((s) => s.id === id && s.seenMissing),
  }),
);
