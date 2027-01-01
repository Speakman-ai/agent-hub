/** A number a person enters in the project settings. */
import { registerGoalMeasureSource } from '../goal-measure-registry.js';
import { latestGoalReading, measureKey } from '../project-goals-store.js';
import { ENTERED_NUMBER_SOURCE } from '../../shared/utils/projectGoals.js';

registerGoalMeasureSource({
  key: ENTERED_NUMBER_SOURCE,
  label: 'A number a person enters',
  description: 'Entered by an Admin or Owner in the project settings.',
  unit: '',
  order: 1000,
  entered: true,
  read: ({ project, org, measure }) => {
    const row = latestGoalReading(org.db, project.id, measureKey(measure));
    return row && row.value !== null
      ? { value: row.value, enteredAt: row.readAt, enteredBy: row.enteredBy }
      : { unreadable: 'Nobody has entered a number yet.' };
  },
});
