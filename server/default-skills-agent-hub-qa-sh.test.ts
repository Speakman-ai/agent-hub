/**
 * Behavioural guard for `default-skills/agent-hub-qa/scripts/qa.sh`, the
 * wrapper QA sessions report on a run with. Requests go to
 * a loopback HTTP stub that records method, path, and body, so the tests pin
 * the wire shape the wrapper sends without touching the real routes.
 */
import { spawn, spawnSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';
import { QA_SKILL_ID } from './qa-mode-prompt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(__dirname, 'default-skills', QA_SKILL_ID);
const SCRIPT = path.join(SKILL_DIR, 'scripts', 'qa.sh');

const BASE_ENV = { PATH: process.env.PATH || '', HOME: os.tmpdir(), PROJECT_ID: 'proj' };

interface Seen {
  method: string;
  url: string;
  body: unknown;
}

function runSync(args: string[], env: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    env: { ...BASE_ENV, AGENT_HUB_URL: 'http://127.0.0.1:9', ...env },
    encoding: 'utf-8',
  });
}

/** Runs qa.sh against a loopback stub server, recording every request it receives. */
async function runAgainstStub(args: string[], stdin?: string) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({
        method: req.method || '',
        url: req.url || '',
        body: raw ? JSON.parse(raw) : null,
      });
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn('bash', [SCRIPT, ...args], {
          env: { ...BASE_ENV, AGENT_HUB_URL: `http://127.0.0.1:${port}` },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => (stdout += c));
        child.stderr.on('data', (c) => (stderr += c));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
        // It may exit before it reads stdin.
        child.stdin.on('error', () => {});
        child.stdin.end(stdin ?? '');
      },
    );
    return { ...result, seen };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** Runs qa.sh against the stub and returns the single request it made. */
async function capture(args: string[], stdin?: string) {
  const result = await runAgainstStub(args, stdin);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.seen).toHaveLength(1);
  return result.seen[0];
}

const PLANS = '/api/projects/proj/qa/plans';

describe('agent-hub-qa skill layout', () => {
  it('ships SKILL.md with matching frontmatter name and an executable qa.sh', () => {
    const md = readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf-8');
    expect(md).toMatch(new RegExp(`^---\\nname: ${QA_SKILL_ID}\\n`));
    for (const topic of [
      'Executing a run',
      'Screenshots',
      'Reporting a result',
      'Missing test data',
      'Signing in fails',
    ]) {
      expect(md).toContain(topic);
    }
    // Everything it documents exists, and nothing else.
    const documented = [...md.matchAll(/^qa\.sh (\w+ ?\w*)/gm)].map((m) => m[1]!.trim());
    expect([...new Set(documented)].sort()).toEqual([
      'env list',
      'login',
      'result post',
      'run finish',
      'run get',
    ]);
    expect(existsSync(SCRIPT)).toBe(true);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it('prints usage for help', () => {
    const r = runSync(['help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('result post');
  });
});

describe('qa.sh argument validation', () => {
  it.each([
    [['bogus'], /unknown command/],
    [['run', 'get', 'p1'], /invalid runId/],
    [['run', 'delete', 'p1', 'r1'], /unknown run subcommand/],
    [['result', 'post', 'p1', 'r1', '--verdict', 'pass'], /invalid --case/],
    [['result', 'post', 'p1', 'r1', '--case', 'c1', '--verdict', 'ok'], /--verdict must be/],
    [
      [
        'result',
        'post',
        'p1',
        'r1',
        '--case',
        'c1',
        '--verdict',
        'blocked',
        '--blocked-reason',
        'missing_test_data',
      ],
      /needs --missing-data/,
    ],
    [
      [
        'result',
        'post',
        'p1',
        'r1',
        '--case',
        'c1',
        '--verdict',
        'fail',
        '--blocked-reason',
        'missing_test_data',
        '--missing-data',
        'x',
      ],
      /only goes with --verdict blocked/,
    ],
    [
      ['result', 'post', 'p1', 'r1', '--case', 'c1', '--verdict', 'blocked', '--missing-data', 'x'],
      /needs --blocked-reason/,
    ],
    [
      ['result', 'post', 'p1', 'r1', '--case', 'c1', '--verdict', 'pass', '--screenshot', 'a/b'],
      /invalid screenshot/,
    ],
    [['run', 'get', '../x', 'r1'], /invalid planId/],
    [['login', 'p1', 'r1', '--result', 'refused'], /invalid --account/],
    [['login', 'p1', 'r1', '--account', 'acc_1', '--result', 'no'], /--result must be/],
    [
      'result post p1 r1 --case c1 --verdict blocked --blocked-reason login_refused'.split(' '),
      /invalid --account/,
    ],
    [
      'result post p1 r1 --case c1 --verdict blocked --blocked-reason login_broken --account a --account b'.split(
        ' ',
      ),
      /repeats only with --blocked-reason login_refused/,
    ],
    [
      'result post p1 r1 --case c1 --verdict blocked --all-remaining'.split(' '),
      /need --blocked-reason login_refused/,
    ],
  ])('rejects %j', (args, message) => {
    const r = runSync(args);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(message);
  });

  it('requires PROJECT_ID', () => {
    const r = runSync(['env', 'list'], { PROJECT_ID: '' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/PROJECT_ID/);
  });
});

describe('commands of the removed QA plans', () => {
  it.each([
    ['plan', 'list'],
    ['plan', 'get', 'p1'],
    ['case', 'add', 'p1'],
    ['run', 'begin', 'p', 'r'],
  ])('%s %s says what to do instead, and sends nothing', async (...args) => {
    const r = await runAgainstStub(args);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/was removed.*first message/);
    expect(r.seen).toHaveLength(0);
  });
});

describe('qa.sh sign-ins', () => {
  it('reports an account', async () => {
    const message = 'User "x" not found';
    const args = 'login p1 r1 --account acc_1 --result refused --message'.split(' ');
    expect(await capture([...args, message])).toEqual({
      method: 'POST',
      url: `${PLANS}/p1/runs/r1/sign-ins`,
      body: { accountId: 'acc_1', result: 'refused', message },
    });
  });

  it('names every account that could do the case', async () => {
    const args =
      'result post p1 r1 --case c1 --verdict blocked --blocked-reason login_refused --account acc_1 --account acc_2 --account acc_3';
    expect((await capture(args.split(' '))).body).toEqual({
      caseId: 'c1',
      verdict: 'blocked',
      blockedReason: 'login_refused',
      accountId: 'acc_1',
      otherAccountIds: ['acc_2', 'acc_3'],
    });
  });

  it('records every remaining case as blocked by the login', async () => {
    const args =
      'result post p1 r1 --case c1 --all-remaining --verdict blocked --blocked-reason login_refused --account acc_1';
    expect((await capture(args.split(' '))).body).toEqual({
      caseId: 'c1',
      verdict: 'blocked',
      blockedReason: 'login_refused',
      accountId: 'acc_1',
      allRemaining: true,
    });
  });
});

describe('qa.sh @file reads', () => {
  const cases: Array<[string, (file: string) => string[]]> = [
    [
      'result post --actual',
      (f) => [
        'result',
        'post',
        'p1',
        'r1',
        '--case',
        'c1',
        '--verdict',
        'fail',
        '--actual',
        `@${f}`,
      ],
    ],
    [
      'result post --notes',
      (f) => [
        'result',
        'post',
        'p1',
        'r1',
        '--case',
        'c1',
        '--verdict',
        'fail',
        '--notes',
        `@${f}`,
      ],
    ],
  ];

  it.each(cases)('%s with a missing file exits nonzero and sends nothing', async (_, build) => {
    const r = await runAgainstStub(build('/nonexistent/qa-sh-missing.md'));
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/file not found/);
    expect(r.seen).toHaveLength(0);
  });

  // Root ignores file modes, so the unreadable case only means something as a normal user.
  it.skipIf(process.getuid?.() === 0)(
    'an unreadable file exits nonzero and sends nothing',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'qa-sh-'));
      try {
        const file = path.join(dir, 'locked.md');
        writeFileSync(file, 'secret steps');
        chmodSync(file, 0o000);
        const r = await runAgainstStub(
          `result post p1 r1 --case c1 --verdict fail --actual @${file}`.split(' '),
        );
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/not readable/);
        expect(r.seen).toHaveLength(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('qa.sh requests', () => {
  it('env list', async () => {
    expect(await capture(['env', 'list'])).toMatchObject({
      method: 'GET',
      url: PLANS.replace(/plans$/, 'environments'),
    });
  });

  it('run get / finish', async () => {
    expect(await capture(['run', 'get', 'p1', 'r1'])).toMatchObject({
      method: 'GET',
      url: `${PLANS}/p1/runs/r1`,
    });
    expect(await capture(['run', 'finish', 'p1', 'r1'])).toMatchObject({
      method: 'POST',
      url: `${PLANS}/p1/runs/r1/finish`,
    });
  });

  it('result post sends what test data is missing', async () => {
    const args = [
      'result',
      'post',
      'p1',
      'r1',
      '--case',
      'c1',
      '--verdict',
      'blocked',
      '--blocked-reason',
      'missing_test_data',
    ];
    const req = await capture([...args, '--missing-data', '-'], 'An "overdue"\ninvoice');
    expect(req).toMatchObject({
      body: {
        caseId: 'c1',
        verdict: 'blocked',
        blockedReason: 'missing_test_data',
        missingData: 'An "overdue"\ninvoice',
      },
    });
  });

  it('result post collects repeated and comma-separated screenshots', async () => {
    const seen = await capture([
      'result',
      'post',
      'p1',
      'r1',
      '--case',
      'c1',
      '--verdict',
      'needs_change',
      '--actual',
      'Button says "Ok"',
      '--screenshot',
      'a1',
      '--screenshot',
      'a2, a3',
    ]);
    expect(seen).toEqual({
      method: 'POST',
      url: `${PLANS}/p1/runs/r1/results`,
      body: {
        caseId: 'c1',
        verdict: 'needs_change',
        actual: 'Button says "Ok"',
        screenshotArtifactIds: ['a1', 'a2', 'a3'],
      },
    });
  });
});
