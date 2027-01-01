/** Restore tests of the app's database that failed. */
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { listRestoreDrillResults } from '../preview/production-database.js';

registerReportSection({
  key: 'restore_drills',
  title: 'Database restore tests',
  order: 90,
  read({ project, orgId, from, to }) {
    const results = listRestoreDrillResults(project.id, from, to, orgId);
    if (results.length === 0) return null;
    const failed = results.filter((r) => !r.ok);
    return {
      facts: [`Database restore tests: ${results.length}, of which ${failed.length} failed.`],
      figures: [
        { key: 'done', label: 'Tests', value: results.length, unit: 'count' },
        { key: 'failed', label: 'Of these, failed', value: failed.length, unit: 'count' },
      ],
      lists: reportList(
        'Failed',
        failed.map(({ detail, checkedAt }) => ({
          title: project.name,
          detail,
          at: new Date(checkedAt).toISOString(),
        })),
      ),
    };
  },
});
