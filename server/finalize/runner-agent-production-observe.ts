/**
 * Reads what the apps of a production host print and use, and sends it to the Hub over
 * the agent's own connection. The apps have no part in it and no way to the Hub.
 *
 * It only looks. A loop of its own (`superviseProductionHost` is the other one) keeps a
 * slow `docker logs` or `docker stats` from holding up the restart of a container.
 *
 * Docker keeps the last 30 MB of each container's output, so what is printed while the
 * Hub is down is sent once it is back. The Hub knows which line it has last, so an agent
 * that was started again sends nothing twice.
 */
import { sleepUnlessAborted } from './abortable-sleep.js';
import {
  DOCKER_PIECE_BYTES,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_LINES,
  OUTPUT_TIME,
  type ProductionAppUsage,
  type ProductionOutputBatch,
  type ProductionOutputLine,
  wholeLineOrNote,
} from './production-job-wire.js';
import {
  APP_LABELS,
  MIGRATION_SERVICE,
  RUN_OUTPUT_LIMIT,
  dockerLogTimes,
  type ProductionDocker,
} from './runner-agent-production.js';

const SECOND = 1000;
export const OBSERVE_EVERY_MS = 10 * SECOND;
export const USAGE_EVERY_MS = 60 * SECOND;
/** Docker walks the files of a container for this. */
export const DISK_EVERY_MS = 5 * 60 * SECOND;

export interface ObservationTransport {
  /** Resolves with the time of the last line the Hub has now, null when it has none. */
  postProductionOutput(batch: ProductionOutputBatch): Promise<{ after: string | null }>;
  postProductionUsage(apps: ProductionAppUsage[]): Promise<void>;
}

interface AppContainer {
  id: string;
  instanceId: string;
  service: string;
  running: boolean;
}

const UNITS: Record<string, number> = {
  B: 1,
  ...{ kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 },
  ...{ KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, TiB: 2 ** 40 },
};

/** `12.3MiB` and the like, as Docker prints sizes. Null when it is not one. */
export function dockerSizeMib(text: string): number | null {
  const m = /^([\d.]+)\s*([A-Za-z]+)/.exec(text.trim());
  const unit = m && UNITS[m[2]!];
  const value = m ? Number(m[1]) : NaN;
  return unit && Number.isFinite(value) ? (value * unit) / 2 ** 20 : null;
}

interface StreamRead {
  lines: ProductionOutputLine[];
  /** Time of the first row when it was left out, since it may be the rest of a line. */
  leftOut: string | null;
  /** It ends with a piece of a line whose end is not written yet. Null without any row. */
  unfinished: boolean | null;
}

/**
 * Whole lines only, since the Hub cannot recognize half a secret. `beginsAnywhere`: the
 * output may begin in the middle of a line that Docker has in pieces.
 */
function parseLines(
  output: string,
  stream: ProductionOutputLine['stream'],
  beginsAnywhere: boolean,
): StreamRead {
  if (!output) return { lines: [], leftOut: null, unfinished: null };
  const timeOf = (row: string): string => row.split(' ', 1)[0]!;
  const rows = output.split('\n');
  // Text after the last line break: the end of what a program printed before it ended,
  // the first piece of a line that is still written, or where reading was given up.
  const rest = rows.pop()!;
  const pieceOfMore = Buffer.byteLength(rest.slice(rest.indexOf(' ') + 1)) >= DOCKER_PIECE_BYTES;
  const unfinished = rest !== '' && (pieceOfMore || output.length >= RUN_OUTPUT_LIMIT);
  if (rest && !unfinished) rows.push(rest);
  const first = beginsAnywhere ? rows.shift() : undefined;
  const lines: ProductionOutputLine[] = [];
  for (const row of rows) {
    const at = timeOf(row);
    if (!OUTPUT_TIME.test(at)) continue;
    const text = row.slice(at.length + 1).replace(/\r$/, '');
    if (text.trim()) lines.push({ at, stream, text: wholeLineOrNote(text) });
  }
  return { lines, leftOut: first === undefined ? null : timeOf(first), unfinished };
}

/** The newest lines that fit one batch, oldest first. */
function fitting(lines: ProductionOutputLine[]): ProductionOutputLine[] {
  let chars = 0;
  let first = lines.length;
  while (first > 0 && (chars += lines[first - 1]!.text.length) <= MAX_OUTPUT_CHARS) first--;
  return lines.slice(first);
}

export function createProductionObserver(deps: {
  docker: ProductionDocker;
  transport: ObservationTransport;
  now?: () => number;
}) {
  const { docker, transport } = deps;
  const now = deps.now ?? Date.now;
  /** Per container id: the last line the Hub has. No entry until the Hub was asked. */
  const cursors = new Map<string, string | null>();
  /** Per container id: streams whose last read ended inside a line. No entry: not known. */
  const unfinished = new Map<string, { stdout: boolean; stderr: boolean }>();
  let usageAt = -Infinity;
  let diskAt = -Infinity;

  async function containers(): Promise<AppContainer[]> {
    const format = `{{.ID}}\t{{.Label "${APP_LABELS.instance}"}}\t{{.Label "${APP_LABELS.service}"}}\t{{.State}}`;
    const res = await docker.run([
      ...['docker', 'ps', '-a', '--no-trunc', '--filter', `label=${APP_LABELS.instance}`],
      ...['--format', format],
    ]);
    if (!res.ok) throw new Error(`could not list containers: ${res.stderr.trim().slice(-600)}`);
    return res.stdout
      .split('\n')
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length === 4)
      .map(([id, instanceId, service, state]) => ({
        id: id!,
        instanceId: instanceId!,
        service: service === MIGRATION_SERVICE ? 'migration' : service!,
        running: state === 'running',
      }));
  }

  async function sendOutput(c: AppContainer): Promise<void> {
    const about = { instanceId: c.instanceId, service: c.service };
    if (!cursors.has(c.id)) {
      const { after } = await transport.postProductionOutput({ ...about, lines: [], cut: false });
      cursors.set(c.id, after);
    }
    const after = cursors.get(c.id) ?? null;
    const read = (tail: number) =>
      docker.run(['docker', 'logs', '--timestamps', '--tail', String(tail), c.id]);
    if (after !== null) {
      const newest = await read(1);
      if (!newest.ok || !dockerLogTimes(newest).some((at) => at > after)) return;
    }
    // Always the newest part of the log, and never `--since` the last line sent. That could
    // begin in the middle of a line in pieces whose first one came before a line of the
    // other stream, and the rest of it, half a secret perhaps, would look like a new line.
    // Here the beginning of every line is seen, or it is known that it may be missing.
    const res = await read(MAX_OUTPUT_LINES);
    // It went away meanwhile.
    if (!res.ok) return;
    const times = dockerLogTimes(res);
    const more = times.length >= MAX_OUTPUT_LINES;
    // Whether there was something between the last line sent and the first one read.
    const gap = more && (after === null || !times.some((at) => at <= after));
    const before = unfinished.get(c.id);
    const streams = (['stdout', 'stderr'] as const).map((stream) => {
      // Without a gap a stream goes on where the last read left it.
      const read = parseLines(res[stream], stream, more && (gap || before?.[stream] !== false));
      return { stream, ...read };
    });
    unfinished.set(c.id, {
      stdout: streams[0]!.unfinished ?? before?.stdout ?? more,
      stderr: streams[1]!.unfinished ?? before?.stderr ?? more,
    });
    const isNew = (at: string): boolean => after === null || at > after;
    const missing = gap || streams.some((s) => s.leftOut !== null && isNew(s.leftOut));
    const fresh = streams
      .flatMap((s) => s.lines)
      .filter((l) => isNew(l.at))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    if (!fresh.length) return;
    const lines = fitting(fresh);
    const cut = missing || lines.length < fresh.length;
    cursors.set(c.id, (await transport.postProductionOutput({ ...about, lines, cut })).after);
  }

  async function sendUsage(all: readonly AppContainer[]): Promise<void> {
    if (now() - usageAt < USAGE_EVERY_MS) return;
    const running = new Map(all.filter((c) => c.running).map((c) => [c.id, c]));
    if (!running.size) return;
    usageAt = now();
    const stats = await docker.run([
      ...['docker', 'stats', '--no-stream', '--no-trunc'],
      ...['--format', '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}', ...running.keys()],
    ]);
    const apps = new Map<string, ProductionAppUsage>();
    for (const line of stats.stdout.split('\n')) {
      const [id, cpu, memory] = line.split('\t');
      const c = running.get(id ?? '');
      const percent = parseFloat(cpu ?? '');
      const memoryMib = dockerSizeMib(memory ?? '');
      if (!c || !Number.isFinite(percent) || memoryMib === null) continue;
      const app = apps.get(c.instanceId) ?? {
        ...{ instanceId: c.instanceId, cpus: 0, memoryMib: 0, diskMib: null },
      };
      app.cpus += percent / 100;
      app.memoryMib += memoryMib;
      apps.set(c.instanceId, app);
    }
    if (!apps.size) return;
    if (now() - diskAt >= DISK_EVERY_MS) {
      diskAt = now();
      const sizes = await docker.run([
        ...['docker', 'ps', '-a', '--size', '--filter', `label=${APP_LABELS.instance}`],
        ...['--format', `{{.Label "${APP_LABELS.instance}"}}\t{{.Size}}`],
      ]);
      for (const line of sizes.stdout.split('\n')) {
        const [instanceId, size] = line.split('\t');
        const app = apps.get(instanceId ?? '');
        const mib = dockerSizeMib(size ?? '');
        if (app && mib !== null) app.diskMib = (app.diskMib ?? 0) + mib;
      }
    }
    await transport.postProductionUsage([...apps.values()]);
  }

  return {
    /** One look at every app. Rejects with the first failure after trying them all. */
    async round(): Promise<void> {
      const all = await containers();
      const present = new Set(all.map((c) => c.id));
      for (const known of [cursors, unfinished]) {
        for (const id of known.keys()) if (!present.has(id)) known.delete(id);
      }
      const done = await Promise.allSettled([...all.map(sendOutput), sendUsage(all)]);
      const failed = done.find((d) => d.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}

/** Observe the host until `shutdown`. */
export async function observeProductionHost(
  observer: ReturnType<typeof createProductionObserver>,
  shutdown: AbortSignal,
  everyMs = OBSERVE_EVERY_MS,
): Promise<void> {
  let last: string | null = null;
  while (!shutdown.aborted) {
    const failure = await observer.round().then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    if (failure && failure !== last) console.error(`[runner-agent] app output: ${failure}`);
    last = failure;
    await sleepUnlessAborted(everyMs, shutdown);
  }
}
