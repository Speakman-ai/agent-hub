/** The goals, with each measure now and by week. */
import {
  goalMeasureHistory,
  readProjectGoals,
  type ProjectGoalsReading,
} from '../project-goals.js';
import { sameBasis } from '../goal-measure-registry.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import {
  formatMeasureValue,
  measureReadText,
  measureValueText,
} from '../../shared/utils/projectGoals.js';

const DAY_MS = 86_400_000;
const WEEKS_SHOWN = 8;
/** Only the income of the app has a basis that changes. */
const OTHER_ACCOUNT =
  '. Earlier values are left out: they are not known to be of the Stripe account as it is connected now, and do not compare';

registerProductInput<ProjectGoalsReading | null>({
  key: 'goals',
  title: 'Goals and their measures',
  order: 30,
  read: ({ project }) => readProjectGoals(project, { fresh: true }),
  render: (reading, { project, now }) => {
    const goals = reading?.document?.goals;
    if (!goals) {
      const broken = reading?.document?.parseError;
      return broken
        ? `The goals file could not be parsed: ${broken}. A person has to repair it.`
        : 'The project has no goals file. Plan from the other inputs.';
    }
    const day = (ago: number) => new Date(now - ago * DAY_MS).toISOString().slice(0, 10);
    const measures = reading.measures.map((m) => {
      const all = goalMeasureHistory(project, m, day(7 * WEEKS_SHOWN), day(0));
      const byDay = all.filter((v) => sameBasis(m.source, v.basis, all.at(-1)!.basis));
      const weekly = byDay.filter((_v, i) => (byDay.length - 1 - i) % 7 === 0);
      const history = weekly
        .map(
          (v) =>
            `${v.day}: ${v.value === null ? 'not readable' : formatMeasureValue(v.value, m.valueUnit)}`,
        )
        .join(', ');
      const why = m.value === null ? ` (${measureReadText(m)})` : '';
      return `- \`${m.id}\` ${m.name} (${m.sourceLabel ?? m.source}): ${measureValueText(m)}${why}. By week: ${history || 'no value yet'}${byDay.length < all.length ? OTHER_ACCOUNT : ''}`;
    });
    // The measures first: a long text may be cut at its end.
    return [
      measures.length > 0 ? `**Measures**\n\n${measures.join('\n')}` : 'The goals have no measure.',
      `**Who it is for**: ${goals.audience}`,
      `**What it must do**: ${goals.must}`,
      ...(goals.notes ? [`**Notes**: ${goals.notes}`] : []),
    ].join('\n\n');
  },
});
