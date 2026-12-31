/**
 * Docker on a production host, as far as `runner-agent-production.ts` uses it: it
 * remembers every call and keeps the containers those calls would have made.
 */
import type { ProductionDocker } from '../finalize/runner-agent-production.js';

export interface FakeContainer {
  id: string;
  name: string;
  image: string;
  labels: Record<string, string>;
  /** The whole `docker run`. */
  argv: string[];
  running: boolean;
  exitCode: number;
  oom: boolean;
  startedAt: number;
  finishedAt: number;
  health: string | null;
  ip: string;
}

/** Every value of a flag. */
export const flagValues = (argv: readonly string[], flag: string): string[] =>
  argv.filter((_, i) => argv[i - 1] === flag);

const labelsOf = (argv: string[]) =>
  Object.fromEntries(
    flagValues(argv, '--label').map((l) => [
      l.slice(0, l.indexOf('=')),
      l.slice(l.indexOf('=') + 1),
    ]),
  );

export class FakeProductionDocker implements ProductionDocker {
  calls: string[][] = [];
  envs: Array<Record<string, string> | undefined> = [];
  containers: FakeContainer[] = [];
  networks: Array<{ id: string; argv: string[]; labels: Record<string, string> }> = [];
  images = new Set<string>();
  loaded: string[] = [];
  /** What the archive at a URL holds. */
  archives = new Map<string, string[]>();
  /** Images with a HEALTHCHECK of their own. */
  checkedImages = new Set<string>();
  /** Containers of this service end right after they start. */
  crashing = new Set<string>();
  /** One-shot services by exit code. */
  finishes = new Map<string, number>();
  onRun: (argv: string[]) => void = () => {};
  logOutput = (container: string): string => `output of ${container}`;
  /** What each service printed, for whoever asks by container id. */
  printed: Array<{ service: string; at: string; stream: 'stdout' | 'stderr'; text: string }> = [];
  /** `docker stats` of every running container. */
  stats = { cpu: '12.50%', memory: '100MiB / 512MiB' };
  size = '2.1MB (virtual 190MB)';
  private next = 1;

  constructor(private readonly now: () => number) {}

  /** As Docker decides it: the flags first, then what the image declares. */
  private isChecked(argv: string[]): boolean {
    if (argv.includes('--no-healthcheck')) return false;
    return argv.includes('--health-cmd') || argv.some((a) => this.checkedImages.has(a));
  }

  service(name: string): FakeContainer {
    const c = this.containers.find((x) => x.labels['agent-hub.app.service'] === name);
    if (!c) throw new Error(`no container of ${name}`);
    return c;
  }

  end(c: FakeContainer, exitCode = 1, oom = false): void {
    Object.assign(c, { running: false, exitCode, oom, finishedAt: this.now() });
  }

  /** Docker's time format, with a number of its own for each line. */
  print(service: string, text: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    const nth = String(this.printed.length + 1).padStart(6, '0');
    const at = new Date(this.now()).toISOString().replace('Z', `${nth}Z`);
    this.printed.push({ service, at, stream, text });
  }

  private readPrinted(c: FakeContainer, argv: string[]) {
    const since = flagValues(argv, '--since')[0] ?? '';
    const tail = Number(flagValues(argv, '--tail')[0]);
    const lines = this.printed
      .filter((l) => l.service === c.labels['agent-hub.app.service'] && l.at >= since)
      .slice(-tail);
    const of = (stream: string) =>
      lines
        .filter((l) => l.stream === stream)
        .map((l) => `${l.at} ${l.text}\n`)
        .join('');
    return { ok: true, stdout: of('stdout'), stderr: of('stderr') };
  }

  private begin(c: FakeContainer): void {
    Object.assign(c, { running: true, startedAt: this.now() });
    const service = c.labels['agent-hub.app.service']!;
    if (this.crashing.has(service)) this.end(c);
    if (this.finishes.has(service)) this.end(c, this.finishes.get(service));
  }

  async load(url: string): Promise<string> {
    this.loaded.push(url);
    const images = this.archives.get(url);
    if (!images) throw new Error('downloading the images failed (HTTP 404)');
    for (const image of images) this.images.add(image);
    return images.map((i) => `Loaded image: ${i}\n`).join('');
  }

  async run(argv: string[], opts: { env?: Record<string, string> } = {}) {
    this.calls.push(argv);
    this.envs.push(opts.env);
    const ok = (stdout = '') => ({ ok: true, stdout, stderr: '' });
    const no = (stderr: string) => ({ ok: false, stdout: '', stderr });
    const [, what, verb] = argv;
    const label = flagValues(argv, '--filter')[0]?.replace(/^label=/, '');
    const matches = (labels: Record<string, string>) =>
      label!.includes('=')
        ? labels[label!.split('=')[0]!] === label!.split('=')[1]
        : label! in labels;
    if (what === 'ps' && argv.includes('--format')) {
      const all = this.containers.filter((c) => matches(c.labels));
      const app = (c: FakeContainer) => c.labels['agent-hub.app.instance'];
      const row = (c: FakeContainer) =>
        argv.includes('--size')
          ? [app(c), this.size]
          : [c.id, app(c), c.labels['agent-hub.app.service'], c.running ? 'running' : 'exited'];
      return ok(all.map((c) => `${row(c).join('\t')}\n`).join(''));
    }
    if (what === 'stats') {
      const { cpu, memory } = this.stats;
      const asked = this.containers.filter((c) => argv.includes(c.id));
      return ok(asked.map((c) => `${c.id}\t${cpu}\t${memory}\n`).join(''));
    }
    if (what === 'ps') {
      return ok(
        this.containers
          .filter((c) => matches(c.labels))
          .map((c) => `${c.id}\n`)
          .join(''),
      );
    }
    if (what === 'inspect') {
      const found = this.containers.filter((c) => argv.includes(c.id));
      return ok(JSON.stringify(found.map(inspected)));
    }
    if (what === 'network') {
      if (verb === 'create') {
        this.networks.push({ id: `n${this.next++}`, argv, labels: labelsOf(argv) });
        return ok();
      }
      if (verb === 'ls') {
        return ok(
          this.networks
            .filter((n) => matches(n.labels))
            .map((n) => `${n.id}\n`)
            .join(''),
        );
      }
      this.networks = this.networks.filter((n) => !argv.includes(n.id));
      return ok();
    }
    if (what === 'image' && verb === 'inspect') {
      return argv.slice(5).every((i) => this.images.has(i)) ? ok() : no('No such image');
    }
    if (what === 'image' && verb === 'ls') {
      return ok([...this.images].map((i) => `${i}\n`).join(''));
    }
    if (what === 'image' && verb === 'rm') {
      for (const i of argv.slice(3)) this.images.delete(i);
      return ok();
    }
    if (what === 'run') {
      this.onRun(argv);
      const labels = labelsOf(argv);
      const n = this.next++;
      const c: FakeContainer = {
        id: `c${n}`,
        name: flagValues(argv, '--name')[0]!,
        image: argv.find((a) => a.startsWith('agent-hub-app/')) ?? '',
        labels,
        argv,
        running: false,
        exitCode: 0,
        oom: false,
        startedAt: 0,
        finishedAt: 0,
        health: this.isChecked(argv) ? 'healthy' : null,
        ip: `172.30.0.${n}`,
      };
      this.containers.push(c);
      this.begin(c);
      return ok(c.id);
    }
    if (what === 'start') {
      this.begin(this.containers.find((c) => c.name === argv[2])!);
      return ok();
    }
    const byId = what === 'logs' && this.containers.find((c) => c.id === argv.at(-1));
    if (byId) return this.readPrinted(byId, argv);
    if (what === 'logs') return ok(`${this.logOutput(argv.at(-1)!)}\n`);
    if (what === 'rm') {
      this.containers = this.containers.filter((c) => !argv.includes(c.id));
      return ok();
    }
    return no(`the fake does not know: ${argv.join(' ')}`);
  }
}

function portBindings(argv: string[]) {
  return Object.fromEntries(
    flagValues(argv, '--publish').map((p) => {
      const [HostIp, HostPort, inside] = p.split(':');
      return [inside, [{ HostIp, HostPort }]];
    }),
  );
}

const inspected = (c: FakeContainer) => ({
  Id: c.id,
  Name: `/${c.name}`,
  Config: { Image: c.image, Labels: c.labels },
  HostConfig: { PortBindings: portBindings(c.argv) },
  State: {
    Running: c.running,
    ExitCode: c.exitCode,
    OOMKilled: c.oom,
    StartedAt: new Date(c.startedAt).toISOString(),
    FinishedAt: new Date(c.finishedAt).toISOString(),
    ...(c.health ? { Health: { Status: c.health } } : {}),
  },
  NetworkSettings: { Networks: { app: { IPAddress: c.running ? c.ip : '' } } },
});
