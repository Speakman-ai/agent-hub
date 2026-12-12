/**
 * Tests for the bundled macOS skills (`default-skills/apple-{notes,calendar,mail}`).
 *
 * The real osascript never runs: stub `osascript` and `uname` executables sit
 * first on PATH. The osascript stub records its argv and the program it read
 * on stdin, then answers with canned stdout, stderr and exit code from env.
 */
import { spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import matter from 'gray-matter';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS = path.join(__dirname, 'default-skills');

const NOTES = path.join(SKILLS, 'apple-notes', 'scripts', 'apple-notes.sh');
const CALENDAR = path.join(SKILLS, 'apple-calendar', 'scripts', 'apple-calendar.sh');
const MAIL = path.join(SKILLS, 'apple-mail', 'scripts', 'apple-mail.sh');

const SKILL_CASES = [
  { skill: 'apple-notes', app: 'Notes', script: NOTES, listArgs: ['list'] },
  { skill: 'apple-calendar', app: 'Calendar', script: CALENDAR, listArgs: ['calendars'] },
  { skill: 'apple-mail', app: 'Mail', script: MAIL, listArgs: ['list'] },
] as const;

const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin';

let tmp = '';
let bashPath = '';
let stubDir = '';
let unameOnlyDir = '';
let argvLog = '';
let stdinLog = '';

function writeExec(file: string, lines: string[]) {
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o755 });
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'apple-skills-'));
  stubDir = path.join(tmp, 'stubs');
  unameOnlyDir = path.join(tmp, 'uname-only');
  mkdirSync(stubDir);
  mkdirSync(unameOnlyDir);
  argvLog = path.join(tmp, 'osascript.argv');
  stdinLog = path.join(tmp, 'osascript.stdin');

  // The missing-osascript case runs with only unameOnlyDir on PATH, so a Mac's
  // /usr/bin/osascript can't be found; its stubs need an absolute bash and
  // the scripts still need dirname.
  bashPath = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf-8' }).stdout.trim();
  const uname = [`#!${bashPath}`, 'printf "%s\\n" "${FAKE_UNAME:-Darwin}"'];
  writeExec(path.join(stubDir, 'uname'), uname);
  writeExec(path.join(unameOnlyDir, 'uname'), uname);
  const dirname = spawnSync('bash', ['-c', 'command -v dirname'], {
    encoding: 'utf-8',
  }).stdout.trim();
  symlinkSync(dirname, path.join(unameOnlyDir, 'dirname'));
  writeExec(path.join(stubDir, 'osascript'), [
    '#!/usr/bin/env bash',
    'for a in "$@"; do printf "ARG<%s>\\n" "$a"; done > "$OSA_ARGV_LOG"',
    'cat > "$OSA_STDIN_LOG"',
    'printf "%s" "${OSA_STDOUT:-}"',
    'printf "%s" "${OSA_STDERR:-}" >&2',
    'exit "${OSA_EXIT:-0}"',
  ]);
});

afterAll(() => {
  if (tmp && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  for (const f of [argvLog, stdinLog]) if (existsSync(f)) rmSync(f);
});

interface RunOpts {
  uname?: string;
  stdout?: string;
  stderr?: string;
  exit?: number;
  binDir?: string;
  /** Leave the system bin dirs off PATH. */
  isolated?: boolean;
}

function run(script: string, args: string[], opts: RunOpts = {}) {
  const bin = opts.binDir ?? stubDir;
  // spawnSync looks the command up on the child's PATH, which may lack bash.
  const bash = opts.isolated ? bashPath : 'bash';
  const res = spawnSync(bash, [script, ...args], {
    encoding: 'utf-8',
    env: {
      PATH: opts.isolated ? bin : `${bin}:${SYSTEM_PATH}`,
      HOME: tmp,
      TMPDIR: tmp,
      FAKE_UNAME: opts.uname ?? 'Darwin',
      OSA_ARGV_LOG: argvLog,
      OSA_STDIN_LOG: stdinLog,
      OSA_STDOUT: opts.stdout ?? '[]',
      OSA_STDERR: opts.stderr ?? '',
      OSA_EXIT: String(opts.exit ?? 0),
    },
  });
  const called = existsSync(argvLog);
  const argv = called
    ? [...readFileSync(argvLog, 'utf-8').matchAll(/ARG<([\s\S]*?)>\n/g)].map((m) => m[1])
    : [];
  const program = existsSync(stdinLog) ? readFileSync(stdinLog, 'utf-8') : '';
  return { ...res, called, argv, program };
}

describe('platform and environment checks', () => {
  it.each(SKILL_CASES)('$skill refuses to run off macOS', ({ skill, script, listArgs }) => {
    const r = run(script, [...listArgs], { uname: 'Linux' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`${skill} only works in the Agent Hub desktop app on macOS.`);
    expect(r.called).toBe(false);
  });

  it.each(SKILL_CASES)('$skill explains a missing osascript', ({ skill, script, listArgs }) => {
    const r = run(script, [...listArgs], { binDir: unameOnlyDir, isolated: true });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`${skill}: osascript was not found`);
  });
});

describe('osascript error mapping', () => {
  it.each(SKILL_CASES)(
    '$skill maps -1743 to the Automation guidance',
    ({ app, script, listArgs }) => {
      const r = run(script, [...listArgs], {
        exit: 1,
        stderr: `execution error: Not authorized to send Apple events to ${app}. (-1743)`,
      });
      expect(r.status).toBe(3);
      expect(r.stderr.trim()).toBe(
        `Agent Hub is not allowed to control ${app}. Open System Settings > Privacy & Security > Automation, find Agent Hub, and turn on ${app}. Then try again.`,
      );
    },
  );

  it.each(SKILL_CASES)('$skill maps an unreachable app to exit 4', ({ app, script, listArgs }) => {
    const r = run(script, [...listArgs], {
      exit: 1,
      stderr: `execution error: Application isn't running. (-600)`,
    });
    expect(r.status).toBe(4);
    expect(r.stderr).toContain(`could not reach the ${app} app`);
  });

  it('strips osascript wrapping from a thrown script error', () => {
    const r = run(NOTES, ['read', 'x-coredata://nope'], {
      exit: 1,
      stderr: 'execution error: Error: Error: note not found: x-coredata://nope (-2700)',
    });
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toBe('apple-notes: note not found: x-coredata://nope');
  });
});

describe('destructive commands need --confirm', () => {
  it.each([
    ['apple-notes delete', NOTES, ['delete', 'x-coredata://n/ICNote/p1']],
    ['apple-calendar delete', CALENDAR, ['delete', 'EV-1', '--calendar', 'Work']],
    ['apple-mail send', MAIL, ['send', '--to', 'a@x.com', '--subject', 'Hi', '--body', 'Yo']],
    ['apple-mail send reply', MAIL, ['send', '--reply-to', '42', '--body', 'Yo']],
  ])('%s refuses without --confirm and never calls osascript', (_label, script, args) => {
    const r = run(script, args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refusing without --confirm');
    expect(r.stderr).toContain('approval');
    expect(r.called).toBe(false);
  });

  it('apple-notes delete runs once confirmed', () => {
    const r = run(NOTES, ['delete', 'x-coredata://n/ICNote/p1', '--confirm'], {
      stdout: '{"deleted":true}',
    });
    expect(r.status).toBe(0);
    expect(r.argv).toEqual(['-l', 'JavaScript', '-', 'x-coredata://n/ICNote/p1']);
  });

  it('apple-mail draft and reply never send', () => {
    const d = run(MAIL, ['draft', '--to', 'a@x.com', '--subject', 'S', '--body', 'B']);
    expect(d.status).toBe(0);
    expect(d.program).not.toMatch(/\.send\(/);
    const r = run(MAIL, ['reply', '42', '--body', 'B']);
    expect(r.status).toBe(0);
    expect(r.program).not.toMatch(/\.send\(/);
  });
});

describe('apple-notes read', () => {
  it('reports a locked note as unreadable without failing', () => {
    const locked =
      '{"id":"x-coredata://n/ICNote/p9","name":"Secrets","locked":true,"error":"note is locked"}';
    const r = run(NOTES, ['read', 'x-coredata://n/ICNote/p9'], { stdout: locked });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ locked: true, error: 'note is locked' });
    expect(r.program).toContain('passwordProtected()');
    expect(r.program).toContain("error: 'note is locked'");
  });
});

describe('user text travels as argv, not script source', () => {
  const evil = `'); Application('Finder').delete(Path('/')); ("`;

  it.each([
    ['apple-notes create', NOTES, ['create', '--title', 'T', '--body', evil]],
    ['apple-notes search', NOTES, ['search', evil]],
    [
      'apple-calendar create',
      CALENDAR,
      [
        'create',
        '--calendar',
        'Work',
        '--title',
        evil,
        '--start',
        '2026-06-30T10:00:00Z',
        '--end',
        '2026-06-30T11:00:00Z',
      ],
    ],
    ['apple-mail draft', MAIL, ['draft', '--to', 'a@x.com', '--subject', evil, '--body', 'B']],
    ['apple-mail search', MAIL, ['search', evil]],
  ])('%s', (_label, script, args) => {
    const r = run(script, args);
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv.slice(0, 3)).toEqual(['-l', 'JavaScript', '-']);
    expect(r.argv).toContain(evil);
    expect(r.program).toContain('function run(argv)');
    expect(r.program).not.toContain(evil);
  });

  it('joins repeated --to into one argv entry', () => {
    const r = run(MAIL, [
      'draft',
      '--to',
      'a@x.com',
      '--to',
      'b@x.com',
      '--subject',
      'S',
      '--body',
      'B',
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv.slice(3)).toEqual(['a@x.com\nb@x.com', '', 'S', 'B']);
  });
});

describe('happy paths', () => {
  it('apple-notes list prints the JSON osascript returned', () => {
    const rows =
      '[{"id":"x-coredata://n/ICNote/p1","name":"Groceries","folder":"Notes","modified":"2026-06-30T10:00:00.000Z"}]';
    const r = run(NOTES, ['list', '--folder', 'Notes', '--limit', '5'], { stdout: rows });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(JSON.parse(rows));
    expect(r.argv.slice(3)).toEqual(['Notes', '5']);
  });

  it('apple-calendar events passes the range through', () => {
    const r = run(CALENDAR, [
      'events',
      '--from',
      '2026-06-30',
      '--to',
      '2026-07-01T00:00:00-07:00',
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv.slice(3)).toEqual(['2026-06-30', '2026-07-01T00:00:00-07:00', '']);
  });

  it('apple-calendar rejects a non ISO time before calling osascript', () => {
    const r = run(CALENDAR, ['events', '--from', 'next tuesday', '--to', '2026-07-01']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('ISO 8601');
    expect(r.called).toBe(false);
  });

  it('every JXA program parses as JavaScript', () => {
    const cases: Array<[string, string[]]> = [
      [NOTES, ['folders']],
      [NOTES, ['list']],
      [NOTES, ['search', 'x']],
      [NOTES, ['read', 'id']],
      [NOTES, ['create', '--title', 'T', '--body', 'B']],
      [NOTES, ['append', 'id', '--body', 'B']],
      [NOTES, ['replace', 'id', '--body', 'B']],
      [NOTES, ['move', 'id', '--folder', 'F']],
      [NOTES, ['delete', 'id', '--confirm']],
      [CALENDAR, ['calendars']],
      [CALENDAR, ['events', '--from', '2026-06-30', '--to', '2026-07-01']],
      [
        CALENDAR,
        [
          'create',
          '--calendar',
          'W',
          '--title',
          'T',
          '--start',
          '2026-06-30',
          '--end',
          '2026-06-30',
          '--all-day',
        ],
      ],
      [CALENDAR, ['update', 'U', '--title', 'T']],
      [CALENDAR, ['delete', 'U', '--confirm']],
      [MAIL, ['accounts']],
      [MAIL, ['list', '--unread']],
      [MAIL, ['search', 'x']],
      [MAIL, ['read', '42']],
      [MAIL, ['draft', '--to', 'a@x.com', '--subject', 'S', '--body', 'B']],
      [MAIL, ['reply', '42', '--body', 'B']],
      [MAIL, ['send', '--to', 'a@x.com', '--subject', 'S', '--body', 'B', '--confirm']],
    ];
    for (const [script, args] of cases) {
      const r = run(script, args);
      expect(r.status, `${path.basename(script)} ${args[0]}: ${r.stderr}`).toBe(0);
      expect(() => new Function(r.program), `${path.basename(script)} ${args[0]}`).not.toThrow();
    }
  });
});

describe('apple-calendar update', () => {
  // Runs the JXA program the wrapper sent against a fake Calendar that records
  // every property write, to prove a rejected update writes nothing.
  function runUpdate(args: string[]) {
    const r = run(CALENDAR, ['update', 'EV1', ...args]);
    expect(r.called).toBe(true);
    const writes: string[] = [];
    const ev: any = {
      startDate: () => new Date('2026-06-30T09:00:00Z'),
      endDate: () => new Date('2026-06-30T10:00:00Z'),
      summary: () => 'Old',
      location: () => '',
      description: () => '',
      alldayEvent: () => false,
      uid: () => 'EV1',
    };
    const proxy = new Proxy(ev, {
      set(target, key) {
        writes.push(String(key));
        return true;
      },
    });
    const cal: any = {
      name: () => 'Work',
      writable: () => true,
      events: { whose: () => () => [proxy] },
    };
    const app: any = { calendars: Object.assign(() => [cal], { whose: () => () => [cal] }) };
    let error: Error | null = null;
    try {
      // osascript's own args come first: -l JavaScript - <script argv...>
      const scriptArgv = r.argv.slice(r.argv.indexOf('-') + 1);
      new Function('Application', `${r.program}\nreturn run(arguments[1]);`)(() => app, scriptArgv);
    } catch (e) {
      error = e as Error;
    }
    return { error, writes };
  }

  it('regression: a reversed range is refused before anything is written', () => {
    const { error, writes } = runUpdate([
      '--title',
      'New',
      '--start',
      '2026-06-30T12:00:00Z',
      '--end',
      '2026-06-30T11:00:00Z',
    ]);
    expect(error?.message).toMatch(/ends before it starts/);
    expect(writes).toEqual([]);
  });

  it('refuses a new start after the current end without writing the title', () => {
    const { error, writes } = runUpdate(['--title', 'New', '--start', '2026-06-30T11:00:00Z']);
    expect(error?.message).toMatch(/ends before it starts/);
    expect(writes).toEqual([]);
  });

  it('writes a valid move with the end first', () => {
    const { error, writes } = runUpdate([
      '--title',
      'New',
      '--start',
      '2026-06-30T12:00:00Z',
      '--end',
      '2026-06-30T13:00:00Z',
    ]);
    expect(error).toBeNull();
    expect(writes).toEqual(['summary', 'endDate', 'startDate']);
  });
});

describe('apple-calendar dates', () => {
  // Executes the wrapper's JXA with a fake Calendar that records writes.
  function exec(args: string[]) {
    const r = run(CALENDAR, args);
    if (!r.called)
      return {
        status: r.status,
        error: null as Error | null,
        writes: [] as string[],
        result: null,
      };
    const writes: string[] = [];
    const ev = new Proxy(
      {
        startDate: () => new Date('2026-06-30T09:00:00Z'),
        endDate: () => new Date('2026-06-30T10:00:00Z'),
        summary: () => 'Old',
        location: () => '',
        description: () => '',
        alldayEvent: () => false,
        uid: () => 'EV1',
      } as any,
      {
        set(_t, key) {
          writes.push(String(key));
          return true;
        },
      },
    );
    const cal: any = {
      name: () => 'Work',
      writable: () => true,
      events: Object.assign(() => [], {
        whose: () => () => [ev],
        push: () => writes.push('push'),
      }),
    };
    const app: any = {
      calendars: Object.assign(() => [cal], { whose: () => () => [cal] }),
      Event: (props: any) => ({
        ...props,
        uid: () => 'NEW',
        summary: () => props.summary,
        startDate: () => props.startDate,
        endDate: () => props.endDate,
        alldayEvent: () => props.alldayEvent,
        location: () => '',
        description: () => '',
      }),
    };
    const scriptArgv = r.argv.slice(r.argv.indexOf('-') + 1);
    let error: Error | null = null;
    let result: any = null;
    try {
      result = new Function('Application', `${r.program}\nreturn run(arguments[1]);`)(
        () => app,
        scriptArgv,
      );
    } catch (e) {
      error = e as Error;
    }
    return { status: r.status, error, writes, result };
  }

  it.each([
    '2026-02-30T10:00:00',
    '2026-13-01T10:00:00',
    '2026-04-31',
    '2026-06-30T24:00:00',
    '2026-06-30T10:60:00Z',
    '2026-06-30T10:00:00+15:00',
  ])('regression: create refuses the impossible date %s and writes nothing', (bad) => {
    const r = exec([
      'create',
      '--calendar',
      'Work',
      '--title',
      'X',
      '--start',
      bad,
      '--end',
      '2026-12-31T10:00:00',
    ]);
    expect(r.error?.message).toMatch(/invalid start time/);
    expect(r.writes).toEqual([]);
  });

  it('regression: update refuses an impossible date before writing the title', () => {
    const r = exec(['update', 'EV1', '--title', 'New', '--end', '2026-02-30T11:00:00']);
    expect(r.error?.message).toMatch(/invalid end time/);
    expect(r.writes).toEqual([]);
  });

  it('reads offsets and Z exactly', () => {
    const r = exec([
      'create',
      '--calendar',
      'Work',
      '--title',
      'X',
      '--start',
      '2026-06-30T09:00:00-07:00',
      '--end',
      '2026-06-30T17:30:00Z',
    ]);
    expect(r.error).toBeNull();
    const out = JSON.parse(r.result);
    expect(out.start).toBe('2026-06-30T16:00:00.000Z');
    expect(out.end).toBe('2026-06-30T17:30:00.000Z');
    expect(r.writes).toEqual(['push']);
  });

  it('regression: a reversed all-day range is refused, not stretched to a day', () => {
    const r = exec([
      'create',
      '--calendar',
      'Work',
      '--title',
      'X',
      '--start',
      '2026-07-02',
      '--end',
      '2026-07-01',
      '--all-day',
    ]);
    expect(r.error?.message).toMatch(/the event ends before it starts/);
    expect(r.writes).toEqual([]);
  });

  it('reads an all-day event with equal start and end as that one day', () => {
    const r = exec([
      'create',
      '--calendar',
      'Work',
      '--title',
      'X',
      '--start',
      '2026-07-02T00:00:00Z',
      '--end',
      '2026-07-02T00:00:00Z',
      '--all-day',
    ]);
    expect(r.error).toBeNull();
    const out = JSON.parse(r.result);
    expect(out.end).toBe('2026-07-03T00:00:00.000Z');
  });

  it.each([
    ['spring forward', '2027-03-14', '2027-03-15T07:00:00.000Z'],
    ['fall back', '2027-11-07', '2027-11-08T08:00:00.000Z'],
  ])(
    'regression: a one-day all-day event ends at the next local midnight across %s',
    (_label, day, nextMidnight) => {
      const tz = process.env.TZ;
      process.env.TZ = 'America/Los_Angeles';
      try {
        const r = exec([
          'create',
          '--calendar',
          'Work',
          '--title',
          'X',
          '--start',
          day,
          '--end',
          day,
          '--all-day',
        ]);
        expect(r.error).toBeNull();
        expect(JSON.parse(r.result).end).toBe(nextMidnight);
      } finally {
        if (tz === undefined) delete process.env.TZ;
        else process.env.TZ = tz;
      }
    },
  );

  it('refuses an events range that ends before it starts', () => {
    const r = exec(['events', '--from', '2026-07-02', '--to', '2026-07-01']);
    expect(r.error?.message).toMatch(/--from\/--to range ends before it starts/);
  });
});

describe('apple-mail recipients', () => {
  it.each(['bob', 'a@b', 'Ana <ana@example.com>', 'a@example.com,b@example.com', ''])(
    'regression: refuses %j before calling osascript',
    (addr) => {
      for (const args of [
        ['draft', '--to', addr, '--subject', 'S', '--body', 'B'],
        [
          'send',
          '--to',
          'ok@example.com',
          '--cc',
          addr,
          '--subject',
          'S',
          '--body',
          'B',
          '--confirm',
        ],
      ]) {
        const r = run(MAIL, args);
        expect(r.status).toBe(2);
        expect(r.called).toBe(false);
      }
    },
  );

  it('accepts plain addresses', () => {
    const r = run(
      MAIL,
      ['draft', '--to', 'ana.b+x@mail.example.com', '--subject', 'S', '--body', 'B'],
      {
        stdout: '{}',
      },
    );
    expect(r.status).toBe(0);
    expect(r.called).toBe(true);
  });
});

describe('SKILL.md frontmatter', () => {
  it.each(SKILL_CASES)('$skill is gated to local macOS', ({ skill }) => {
    const { data } = matter(readFileSync(path.join(SKILLS, skill, 'SKILL.md'), 'utf-8'));
    expect(data.name).toBe(skill);
    expect(data.category).toBe('integration');
    expect(data.version).toBe('1.0.0');
    expect(data['keep-coding-instructions']).toBe(true);
    expect(data.platforms).toEqual(['darwin']);
    expect(data['local-only']).toBe(true);
    expect(data.description).toContain('TRIGGER');
    expect(data.description).toContain('DO NOT TRIGGER');
  });

  it.each(SKILL_CASES)('$skill routes its risky command through the approval tool', ({ skill }) => {
    const body = readFileSync(path.join(SKILLS, skill, 'SKILL.md'), 'utf-8').replace(/\s+/g, ' ');
    const action = skill === 'apple-mail' ? 'send' : 'delete';
    expect(body).toContain(`{"tool":"approval","op":"request","action":"${action}"`);
    expect(body).toContain('System Settings > Privacy & Security > Automation');
    expect(body).toContain('Settings > Account > Connections');
  });

  it('no skill file uses em or en dashes', () => {
    for (const { skill, script } of SKILL_CASES) {
      for (const file of [
        path.join(SKILLS, skill, 'SKILL.md'),
        script,
        path.join(SKILLS, skill, 'scripts', '_common.sh'),
      ]) {
        expect(readFileSync(file, 'utf-8'), file).not.toMatch(new RegExp('[\\u2013\\u2014]'));
      }
    }
  });
});
