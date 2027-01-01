/** The launch of the project, until the report after it went live. */
import { launchRunWire } from '../launch-run.js';
import { registerReportSection } from '../operations-report-registry.js';
import { viewRoute } from '../../shared/utils/operationsReport.js';
import { LAUNCH_STATE_LABELS } from '../../shared/utils/launchRunView.js';

registerReportSection({
  key: 'launch',
  title: 'Launch',
  order: 10,
  read({ project, from }) {
    const run = launchRunWire(project.id, { mayRetry: false });
    if (!run || (run.state === 'done' && Date.parse(run.endedAt!) < from)) return null;
    const over = run.steps.filter((s) => s.state === 'done' || s.state === 'skipped').length;
    const failed = run.steps.find((s) => s.state === 'failed');
    const step = failed ?? run.steps.find((s) => s.id === run.waitingOn?.step);
    const route = viewRoute(`launch:${project.id}`);
    // Only the fixed text of a reason: its detail can be the output of a command.
    const why = failed?.reason?.text ?? run.waitingOn?.text;
    const status = [
      `${LAUNCH_STATE_LABELS[run.state]}${step ? `, at the step "${step.label}"` : ''}.`,
      ...(why ? [why] : []),
      ...(run.liveUrl ? ['The app is live.'] : []),
    ].join(' ');
    return {
      facts: [`Launch: ${status}`],
      figures: [
        { key: 'steps_done', label: 'Steps done', value: over, unit: 'count' },
        { key: 'steps', label: 'Steps', value: run.steps.length, unit: 'count' },
      ],
      notes: [status],
      waiting:
        run.state === 'failed'
          ? [
              {
                title: `The launch stopped at "${step?.label}"`,
                ...(why && { detail: why }),
                route,
              },
            ]
          : // An open approval request and a pause are listed by their own sections.
            run.waitingOn?.from === 'project_owner' &&
              !run.waitingOn.approvalId &&
              run.waitingOn.code !== 'held'
            ? [{ title: `The launch waits at "${step?.label}"`, detail: why!, route }]
            : [],
    };
  },
});
