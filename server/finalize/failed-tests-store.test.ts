import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  FAILED_TESTS_SCHEMA_SQL,
  listFailedTests,
  recordFailedTests,
} from './failed-tests-store.js';
import { failedTestsFromJunit, JUNIT_FAILED_TESTS_MAX } from './test-inventory.js';

describe('failedTestsFromJunit', () => {
  it('reads vitest failures with the line from the stack trace', () => {
    const xml = `<testsuites><testsuite name="src/a.test.ts">
      <testcase classname="src/a.test.ts" name="adds &amp; sums"><failure message="expected 1 to be 2" type="AssertionError"><![CDATA[AssertionError: expected 1 to be 2
 ❯ src/a.test.ts:12:7]]></failure></testcase>
      <testcase classname="src/a.test.ts" name="passes"/>
      <testcase classname="src/a.test.ts" name="skipped"><skipped/></testcase>
    </testsuite></testsuites>`;
    expect(failedTestsFromJunit([{ name: 'v.xml', xml }])).toEqual([
      {
        name: 'adds & sums',
        file: 'src/a.test.ts',
        line: 12,
        column: 7,
        message: 'expected 1 to be 2',
      },
    ]);
  });

  it('strips workspace roots from jest-junit file attributes and reads errors', () => {
    const xml = `<testsuites><testsuite name="api" file="/repo/test/api.test.js">
      <testcase classname="api returns 200" name="api returns 200"><error>TypeError: x is undefined
    at Object.&lt;anonymous&gt; (/repo/test/api.test.js:40:3)</error></testcase>
    </testsuite></testsuites>`;
    expect(failedTestsFromJunit([{ name: 'j.xml', xml }], { workspaceRoots: ['/repo'] })).toEqual([
      {
        name: 'api returns 200',
        file: 'test/api.test.js',
        line: 40,
        column: 3,
        message: 'TypeError: x is undefined',
      },
    ]);
  });

  it('uses a line attribute and keeps a failure with no attributable file', () => {
    const xml = `<testsuite name="pytest"><testcase classname="tests.test_api" name="test_login" line="8"><failure message="assert False"/></testcase>
      <testcase classname="Some describe" name="works"><failure message="boom"/></testcase></testsuite>`;
    expect(failedTestsFromJunit([{ name: 'p.xml', xml }])).toEqual([
      {
        name: 'test_login',
        file: 'tests/test_api.py',
        line: 8,
        column: null,
        message: 'assert False',
      },
      { name: 'works', file: null, line: null, column: null, message: 'boom' },
    ]);
  });

  it('applies a path-root sidecar, skips unparsable reports, and caps the count', () => {
    const one = `<testsuite name="a.test.ts"><testcase classname="a.test.ts" name="t"><failure message="m"/></testcase></testsuite>`;
    expect(
      failedTestsFromJunit([
        { name: 'web.xml', xml: one },
        { name: 'web.xml.path-root', xml: 'client' },
        { name: 'broken.xml', xml: '<testsuite><testcase' },
      ]),
    ).toEqual([{ name: 't', file: 'client/a.test.ts', line: null, column: null, message: 'm' }]);
    const many = `<testsuite name="a.test.ts">${'<testcase classname="a.test.ts" name="t"><failure message="m"/></testcase>'.repeat(JUNIT_FAILED_TESTS_MAX + 5)}</testsuite>`;
    expect(failedTestsFromJunit([{ name: 'm.xml', xml: many }])).toHaveLength(
      JUNIT_FAILED_TESTS_MAX,
    );
  });
});

describe('failedTestsFromJunit with a path-root sidecar', () => {
  it('finds the stack-trace line when the frame names the file relative to the report', () => {
    const xml = `<testsuite name="a.test.ts"><testcase classname="a.test.ts" name="t"><failure message="m"><![CDATA[Error: m
 ❯ a.test.ts:12:7]]></failure></testcase></testsuite>`;
    expect(
      failedTestsFromJunit([
        { name: 'web.xml', xml },
        { name: 'web.xml.path-root', xml: 'client' },
      ]),
    ).toEqual([{ name: 't', file: 'client/a.test.ts', line: 12, column: 7, message: 'm' }]);
  });

  it('still matches a frame that names the full repo path', () => {
    const xml = `<testsuite name="a.test.ts"><testcase classname="a.test.ts" name="t"><failure message="m">at /work/repo/client/a.test.ts:4:2</failure></testcase></testsuite>`;
    expect(
      failedTestsFromJunit([
        { name: 'web.xml', xml },
        { name: 'web.xml.path-root', xml: 'client' },
      ]),
    ).toEqual([{ name: 't', file: 'client/a.test.ts', line: 4, column: 2, message: 'm' }]);
  });
});

describe('failed tests store', () => {
  it('replaces an instance on each report and lists by run', () => {
    const db = new Database(':memory:');
    db.exec(FAILED_TESTS_SCHEMA_SQL);
    const test = (name: string) => ({ name, file: 'a.ts', line: 1, column: null, message: 'm' });
    recordFailedTests(db, 'r1', { jobId: 'unit', matrixKey: '1', tests: [test('a'), test('b')] });
    recordFailedTests(db, 'r1', { jobId: 'unit', matrixKey: '1', tests: [test('c')] });
    recordFailedTests(db, 'r1', { jobId: 'unit', matrixKey: '2', tests: [test('d')] });
    recordFailedTests(db, 'r2', { jobId: 'unit', matrixKey: '1', tests: [test('e')] });
    expect(listFailedTests(db, 'r1').map((r) => `${r.matrix_key}:${r.name}`)).toEqual([
      '1:c',
      '2:d',
    ]);
  });
});
