import type { GoalMeasureReading, ProjectGoalsWire } from './projectGoals.js';

const reading = (id: string, over: Partial<GoalMeasureReading> = {}): GoalMeasureReading => ({
  ...{ id, name: `Name of ${id}`, source: `source_${id}`, unit: null },
  ...{ sourceLabel: `Label of ${id}`, sourceDescription: `About ${id}.`, valueUnit: 'visits' },
  ...{ value: 1204, readAt: '2026-12-31T14:05:09.000Z', reason: null },
  ...{ entered: false, enteredBy: null },
  ...over,
});

/** One answer of the server that the web and the mobile test both render. */
export const goalsExample = (over: Partial<ProjectGoalsWire> = {}): ProjectGoalsWire => {
  const measures = [
    reading('visits'),
    reading('uptime', { valueUnit: 'percent', value: 99.93 }),
    reading('gone', {
      ...{ sourceLabel: null, sourceDescription: null, value: null, readAt: null },
      reason: 'Agent Hub has no source called source_gone.',
    }),
    reading('traders', {
      ...{ source: 'entered_number', unit: 'traders', valueUnit: 'traders', value: 37 },
      ...{ entered: true, enteredBy: 'ana' },
    }),
  ];
  return {
    ...{ projectId: 'p1', canEdit: true, pending: null, measures },
    document: {
      ...{ version: 'v1', parseError: null, raw: null },
      goals: {
        ...{ audience: 'Traders.', must: 'List the orders.', mustNot: 'A till.', notes: '' },
        measures: measures.map(({ id, name, source, unit }) => ({ id, name, source, unit })),
      },
    },
    sources: [
      { key: 'source_visits', label: 'Label of visits', description: 'About visits.' },
      { key: 'entered_number', label: 'A number a person enters', description: 'Typed.' },
    ],
    ...over,
  };
};

export const malformedGoalsExample = (): ProjectGoalsWire =>
  goalsExample({
    measures: [],
    document: { version: 'v2', goals: null, parseError: 'must is missing', raw: '---\nx: 1\n---' },
  });

/** What both clients show of {@link goalsExample}: test id and text. */
export const GOALS_EXAMPLE_TEXTS: ReadonlyArray<[testId: string, texts: string[]]> = [
  ['goals-audience', ['Who it is for', 'Traders.']],
  ['goals-must', ['What it must do', 'List the orders.']],
  ['goals-mustNot', ['What it must not become', 'A till.']],
  ['goals-notes', ['Notes', 'Nothing written.']],
  [
    'goal-measure-visits',
    [
      'Name of visits',
      '1,204 visits',
      'Label of visits. About visits.',
      'Read 2026-12-31 14:05 UTC',
    ],
  ],
  ['goal-measure-uptime', ['99.93%']],
  [
    'goal-measure-gone',
    ['Not readable', 'Unknown source "source_gone"', 'Agent Hub has no source called source_gone.'],
  ],
  ['goal-measure-traders', ['37 traders', 'Entered 2026-12-31 14:05 UTC by ana']],
];
