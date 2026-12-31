/** What a production host reads of its apps, with Docker and the Hub as fakes. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeProductionDocker } from '../test/fake-production-docker.js';
import {
  MAX_OUTPUT_LINES,
  type ProductionAppUsage,
  type ProductionOutputBatch,
} from './production-job-wire.js';
import {
  DISK_EVERY_MS,
  OBSERVE_EVERY_MS,
  USAGE_EVERY_MS,
  createProductionObserver,
  dockerSizeMib,
  observeProductionHost,
} from './runner-agent-production-observe.js';

let clock: number;
let docker: FakeProductionDocker;
let batches: ProductionOutputBatch[];
let usage: ProductionAppUsage[][];
/** What the Hub has, by app and service. */
let known: Map<string, string | null>;
let hubTakes: boolean;
let observer: ReturnType<typeof createProductionObserver>;

const newAgent = () =>
  (observer = createProductionObserver({
    docker,
    now: () => clock,
    transport: {
      async postProductionOutput(batch) {
        if (!hubTakes) throw new Error('the Hub answered 503');
        batches.push(batch);
        const key = `${batch.instanceId}/${batch.service}`;
        const last = batch.lines.at(-1)?.at;
        if (last) known.set(key, last);
        return { after: known.get(key) ?? null };
      },
      async postProductionUsage(apps) {
        usage.push(apps);
      },
    },
  }));

const runContainer = (instance: string, service: string) =>
  docker.run([
    ...['docker', 'run', '--name', `${instance}-${service}`],
    ...['--label', `agent-hub.app.instance=${instance}`],
    ...['--label', `agent-hub.app.service=${service}`],
  ]);
const texts = () => batches.flatMap((b) => b.lines.map((l) => l.text));

beforeEach(async () => {
  clock = Date.UTC(2026, 11, 30);
  docker = new FakeProductionDocker(() => clock);
  [batches, usage, known, hubTakes] = [[], [], new Map(), true];
  newAgent();
  await runContainer('app-1', 'web');
});

describe('output', () => {
  it('goes to the Hub in the order it was printed, each line once', async () => {
    docker.print('web', 'one');
    docker.print('web', 'two', 'stderr');
    docker.print('web', 'three');
    await observer.round();
    docker.print('web', 'four');
    await observer.round();
    await observer.round();
    expect(texts()).toEqual(['one', 'two', 'three', 'four']);
    expect(batches[1]).toMatchObject({ instanceId: 'app-1', service: 'web', cut: false });
    expect(batches[1]!.lines[1]!.stream).toBe('stderr');
    // The question for the last line, and one batch per look that found something.
    expect(batches).toHaveLength(3);
  });

  it('is not sent again by an agent that was started again', async () => {
    docker.print('web', 'one');
    await observer.round();
    newAgent();
    docker.print('web', 'two');
    await observer.round();
    expect(texts()).toEqual(['one', 'two']);
  });

  it('is kept while the Hub is away, and sent once it is back', async () => {
    await observer.round();
    hubTakes = false;
    docker.print('web', 'one');
    await expect(observer.round()).rejects.toThrow('503');
    docker.print('web', 'two');
    hubTakes = true;
    await observer.round();
    expect(texts()).toEqual(['one', 'two']);
  });

  it('of a container that ended is read too, and one slow app holds up no other', async () => {
    await runContainer('app-2', 'worker');
    docker.print('worker', 'last words');
    docker.end(docker.service('worker'));
    const run = docker.run.bind(docker);
    docker.run = async (argv, opts) => {
      if (argv[1] === 'logs' && argv.at(-1) === docker.service('web').id) throw new Error('stuck');
      return run(argv, opts);
    };
    await expect(observer.round()).rejects.toThrow('stuck');
    expect(texts()).toEqual(['last words']);
    expect(usage).toHaveLength(1);
  });

  it('that is too much for one batch says so, and keeps the newest', async () => {
    for (let i = 0; i < MAX_OUTPUT_LINES + 50; i++) docker.print('web', `line ${i}`);
    await observer.round();
    const last = batches.at(-1)!;
    expect(last.cut).toBe(true);
    // The first can be the rest of a line that Docker has in pieces.
    expect(last.lines).toHaveLength(MAX_OUTPUT_LINES - 1);
    expect(last.lines.at(-1)!.text).toBe(`line ${MAX_OUTPUT_LINES + 49}`);
    docker.printed = [];
    for (let i = 0; i < 100; i++) docker.print('web', 'x'.repeat(16_000));
    clock += 1000;
    known.clear();
    newAgent();
    await observer.round();
    expect(batches.at(-1)!.cut).toBe(true);
    expect(JSON.stringify(batches.at(-1)).length).toBeLessThan(600_000);
  });
});

describe('a line longer than Docker keeps in one piece', () => {
  const SECRET = 'correct-horse-battery-staple';
  const PIECE = 16 * 1024;
  /** What `docker logs` prints. Only the last piece of a line ends it. */
  const prints = (stdout: string) => {
    const run = docker.run.bind(docker);
    docker.run = async (argv, opts) =>
      argv[1] === 'logs' ? { ok: true, stdout, stderr: '' } : run(argv, opts);
  };
  const at = (n: number) => `2026-12-30T00:00:00.${String(n).padStart(9, '0')}Z`;
  const line = 'x'.repeat(PIECE - 10) + SECRET;
  const [first, rest] = [line.slice(0, PIECE), line.slice(PIECE)];
  const leaks = () => texts().some((t) => t.includes(SECRET.slice(0, 8)) || t.includes(rest));

  it('is replaced by a note, with no part of it', async () => {
    prints(`${at(1)} ${first}${at(2)} ${rest}\n${at(3)} next\n`);
    await observer.round();
    expect(texts()).toEqual(['(A line longer than 16 KB was left out.)', 'next']);
    expect(leaks()).toBe(false);
  });

  it('is not sent while its end is not written yet', async () => {
    prints(`${at(1)} before\n${at(2)} ${first}`);
    await observer.round();
    expect(texts()).toEqual(['before']);
  });

  it('is not sent from its middle, where reading the newest lines can begin', async () => {
    const more = Array.from({ length: MAX_OUTPUT_LINES }, (_, n) => `${at(n + 3)} line ${n}\n`);
    prints(`${at(2)} ${rest}\n${more.join('')}`);
    await observer.round();
    expect(leaks()).toBe(false);
    expect(texts()).toHaveLength(MAX_OUTPUT_LINES);
  });

  describe('while the other stream goes on', () => {
    const out: Array<[number, 'stdout' | 'stderr', string]> = [];
    /** As Docker does: the newest entries of both streams, `--since` a time if asked. */
    const reads = () => {
      const run = docker.run.bind(docker);
      docker.run = async (argv, opts) => {
        if (argv[1] !== 'logs') return run(argv, opts);
        const since = argv.includes('--since') ? argv[argv.indexOf('--since') + 1]! : '';
        const tail = Number(argv[argv.indexOf('--tail') + 1]);
        const shown = out.filter(([n]) => at(n) >= since).slice(-tail);
        const of = (stream: string) =>
          shown.flatMap(([n, s, text]) => (s === stream ? [`${at(n)} ${text}`] : [])).join('');
        return { ok: true, stdout: of('stdout'), stderr: of('stderr') };
      };
    };
    beforeEach(() => {
      out.length = 0;
      reads();
    });

    it.each([false, true])(
      'is not sent from its second piece, agent new: %s',
      async (restarted) => {
        out.push([1, 'stdout', first], [2, 'stderr', 'meanwhile\n']);
        await observer.round();
        expect(texts()).toEqual(['meanwhile']);
        if (restarted) newAgent();
        out.push([3, 'stdout', `${rest}\n`], [4, 'stdout', 'after\n']);
        await observer.round();
        await observer.round();
        expect(texts()).toEqual(['meanwhile', 'after']);
        expect(leaks()).toBe(false);
      },
    );

    it('is not sent either once its beginning is out of reach', async () => {
      out.push([1, 'stdout', first], [2, 'stderr', 'meanwhile\n']);
      await observer.round();
      out.push([3, 'stdout', `${rest}\n`]);
      for (let n = 4; n < MAX_OUTPUT_LINES + 3; n++) out.push([n, 'stderr', `line ${n}\n`]);
      await observer.round();
      expect(leaks()).toBe(false);
      expect(texts().at(-1)).toBe(`line ${MAX_OUTPUT_LINES + 2}`);
      expect(batches.at(-1)!.cut).toBe(true);
    });

    it('and a first error among thousands of lines arrives, or is said to be missing', async () => {
      // Seen from its start, so that nothing on stderr can have begun before.
      out.push([1, 'stdout', 'started\n']);
      await observer.round();
      for (let n = 2; n <= MAX_OUTPUT_LINES; n++) out.push([n, 'stdout', `line ${n}\n`]);
      await observer.round();
      // The window still reaches the last line sent, and has no other line on stderr.
      out.push([MAX_OUTPUT_LINES + 1, 'stderr', 'the one error\n']);
      await observer.round();
      expect(texts().at(-1)).toBe('the one error');
      expect(batches.at(-1)!.cut).toBe(false);

      // An agent that was started again cannot tell whether it is a whole line.
      newAgent();
      out.splice(0, out.length, ...out.filter(([, stream]) => stream === 'stdout'));
      out.push([MAX_OUTPUT_LINES + 2, 'stderr', `${rest}\n`]);
      out.push([MAX_OUTPUT_LINES + 3, 'stdout', 'next\n']);
      await observer.round();
      expect(batches.at(-1)).toMatchObject({ cut: true, lines: [{ text: 'next' }] });
      expect(leaks()).toBe(false);
    });

    it('and a busy app is not said to miss lines while each read reaches the last one', async () => {
      for (let n = 1; n <= MAX_OUTPUT_LINES; n++) out.push([n, 'stdout', `line ${n}\n`]);
      await observer.round();
      for (let k = 1; k <= 3; k++) {
        for (let n = 1; n <= 100; n++) {
          out.push([MAX_OUTPUT_LINES + k * 100 + n, 'stdout', `more ${k}.${n}\n`]);
        }
        await observer.round();
        expect(batches.at(-1)).toMatchObject({ cut: false });
        expect(batches.at(-1)!.lines).toHaveLength(100);
      }
    });
  });

  it('is told from the last words of a program, which can end without a line break', async () => {
    prints(`${at(1)} one\n${at(2)} last words`);
    await observer.round();
    expect(texts()).toEqual(['one', 'last words']);
  });
});

describe('usage', () => {
  it('is the sum of all containers of an app, once a minute', async () => {
    await runContainer('app-1', 'db');
    await runContainer('app-2', 'web');
    await observer.round();
    clock += OBSERVE_EVERY_MS;
    await observer.round();
    expect(usage).toHaveLength(1);
    expect(usage[0]).toEqual([
      { instanceId: 'app-1', cpus: 0.25, memoryMib: 200, diskMib: expect.closeTo(4.005, 2) },
      { instanceId: 'app-2', cpus: 0.125, memoryMib: 100, diskMib: expect.closeTo(2.003, 2) },
    ]);
    clock += USAGE_EVERY_MS;
    await observer.round();
    // Docker walks the files for the disk, so that is asked less often.
    expect(usage[1]![0]!.diskMib).toBeNull();
    clock += DISK_EVERY_MS;
    await observer.round();
    expect(usage[2]![0]!.diskMib).toBeGreaterThan(0);
  });

  it('reads the sizes Docker prints', () => {
    expect(dockerSizeMib('1.5GiB / 2GiB')).toBe(1536);
    expect(dockerSizeMib('0B (virtual 5MB)')).toBe(0);
    expect(dockerSizeMib('1.048576MB')).toBe(1);
    expect(dockerSizeMib('--')).toBeNull();
  });
});

it('goes on after a failure until the agent ends', async () => {
  const stop = new AbortController();
  const said = vi.spyOn(console, 'error').mockImplementation(() => {});
  const round = vi
    .fn()
    .mockRejectedValueOnce(new Error('no'))
    .mockRejectedValueOnce(new Error('no'))
    .mockImplementationOnce(async () => stop.abort());
  await observeProductionHost({ round }, stop.signal, 1);
  expect(round).toHaveBeenCalledTimes(3);
  expect(said).toHaveBeenCalledTimes(1);
  said.mockRestore();
});
