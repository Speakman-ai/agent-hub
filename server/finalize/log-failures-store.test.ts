import Database from 'better-sqlite3';
import {
  LOG_FAILURES_PER_JOB_MAX,
  LOG_FAILURES_PER_RUN_MAX,
  LOG_FAILURES_SCHEMA_SQL,
  listLogFailures,
  recordLogFailures,
} from './log-failures-store.js';
import { LOG_FAILURE_MESSAGE_MAX, type LogFailure } from './log-failures.js';

const fail = (n: number, kind: LogFailure['kind'] = 'lint'): LogFailure => ({
  kind,
  file: `src/f${n}.ts`,
  line: n,
  column: 1,
  message: `m${n}`,
});
const many = (count: number): LogFailure[] => Array.from({ length: count }, (_, i) => fail(i + 1));

describe('log failures store', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(LOG_FAILURES_SCHEMA_SQL);
  });
  afterEach(() => db.close());

  const report = (jobId: string, failures: LogFailure[], truncated = false) => ({
    jobId,
    matrixKey: '',
    stepIndex: 2,
    failures,
    truncated,
  });

  it('replaces an instance on a later failure and keeps runs apart', () => {
    recordLogFailures(db, 'r1', report('lint', [fail(1), fail(2)]));
    recordLogFailures(db, 'r1', report('lint', [fail(3, 'typecheck')]));
    recordLogFailures(db, 'r2', report('lint', [fail(4)]));
    expect(listLogFailures(db, 'r1')).toEqual([
      {
        job_id: 'lint',
        matrix_key: '',
        seq: 0,
        step_index: 2,
        kind: 'typecheck',
        file: 'src/f3.ts',
        line: 3,
        col: 1,
        message: 'm3',
        omitted: 0,
      },
    ]);
    recordLogFailures(db, 'r1', report('lint', []));
    expect(listLogFailures(db, 'r1')).toEqual([]);
    expect(listLogFailures(db, 'r2')).toHaveLength(1);
  });

  it('caps each job and marks what it left out', () => {
    recordLogFailures(db, 'r1', report('lint', many(LOG_FAILURES_PER_JOB_MAX + 7)));
    const rows = listLogFailures(db, 'r1');
    expect(rows.filter((r) => r.kind !== 'omitted')).toHaveLength(LOG_FAILURES_PER_JOB_MAX);
    expect(rows.filter((r) => r.kind === 'omitted')).toMatchObject([{ omitted: 7 }]);
  });

  it('caps the run so one job cannot crowd out the rest', () => {
    const jobs = Math.ceil(LOG_FAILURES_PER_RUN_MAX / LOG_FAILURES_PER_JOB_MAX);
    for (let j = 0; j < jobs; j += 1) {
      recordLogFailures(db, 'r1', report(`job${j}`, many(LOG_FAILURES_PER_JOB_MAX)));
    }
    recordLogFailures(db, 'r1', report('late', many(5)));
    const rows = listLogFailures(db, 'r1');
    expect(rows.filter((r) => r.kind !== 'omitted')).toHaveLength(LOG_FAILURES_PER_RUN_MAX);
    expect(rows.filter((r) => r.job_id === 'late')).toMatchObject([
      { kind: 'omitted', omitted: 5 },
    ]);
  });

  it('stores messages within the cap whatever the caller passes', () => {
    recordLogFailures(db, 'r1', report('lint', [{ ...fail(1), message: 'z'.repeat(5000) }]));
    expect(listLogFailures(db, 'r1')[0].message.length).toBeLessThanOrEqual(
      LOG_FAILURE_MESSAGE_MAX,
    );
  });

  it('marks a truncated log that still yielded failures', () => {
    recordLogFailures(db, 'r1', report('lint', [fail(1)], true));
    expect(listLogFailures(db, 'r1').map((r) => r.kind)).toEqual(['lint', 'omitted']);
    recordLogFailures(db, 'r1', report('lint', [], true));
    expect(listLogFailures(db, 'r1')).toEqual([]);
  });
});
