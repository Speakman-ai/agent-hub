import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

const repoRoot = path.join(__dirname, '..');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');

interface Job {
  uses?: string;
  permissions?: Record<string, string>;
  steps?: { uses?: string }[];
}
interface Workflow {
  permissions?: Record<string, string> | string;
  jobs: Record<string, Job>;
}

const LOCAL = './.github/workflows/';
const files = readdirSync(path.join(repoRoot, '.github/workflows')).filter((f) =>
  /\.ya?ml$/.test(f),
);
const workflows = new Map(
  files.map((f) => [f, YAML.parse(read(`.github/workflows/${f}`)) as Workflow]),
);
const jobs = [...workflows].flatMap(([file, wf]) =>
  Object.entries(wf.jobs).map(([name, job]) => ({ file, wf, job, id: `${file} ${name}` })),
);

describe('GitHub workflows', () => {
  it('pins every action to a commit SHA with its version in a comment', () => {
    const loose = files.flatMap((f) =>
      read(`.github/workflows/${f}`)
        .split('\n')
        .filter((line) => /^\s*(- )?uses:/.test(line) && !line.includes(LOCAL))
        .filter((line) => !/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line))
        .map((line) => `${f}: ${line.trim()}`),
    );
    expect(loose).toEqual([]);
  });

  it('grants no write scope to a whole workflow', () => {
    for (const [file, { permissions }] of workflows) {
      expect(typeof permissions, `${file} needs a permissions block`).toBe('object');
      expect(Object.values(permissions!), file).not.toContain('write');
    }
  });

  it('gives id-token to each job that assumes an AWS role', () => {
    const assuming = jobs.filter(({ job }) =>
      job.steps?.some((s) => s.uses?.startsWith('aws-actions/configure-aws-credentials@')),
    );
    expect(assuming.length).toBeGreaterThan(0);
    for (const { id, job } of assuming) {
      expect(job.permissions, id).toMatchObject({ 'id-token': 'write', contents: 'read' });
    }
  });

  it('grants a reusable workflow every scope its jobs ask for', () => {
    // GitHub refuses to start the run otherwise.
    const callers = jobs.filter(({ job }) => job.uses?.startsWith(LOCAL));
    expect(callers.length).toBeGreaterThan(0);
    for (const { id, wf, job } of callers) {
      const granted = job.permissions ?? (wf.permissions as Record<string, string>);
      const called = workflows.get(job.uses!.slice(LOCAL.length))!;
      for (const inner of Object.values(called.jobs)) {
        const wanted = inner.permissions ?? (called.permissions as Record<string, string>);
        for (const [scope, level] of Object.entries(wanted)) {
          expect([level, 'write'], `${id}: ${scope}`).toContain(granted[scope]);
        }
      }
    }
  });
});

describe('client image', () => {
  it('runs nginx as a non-root user on the port compose publishes', () => {
    const stage = read('client/Dockerfile')
      .split(/^FROM /m)
      .at(-1)!;
    expect(stage.match(/^USER (.+)$/m)?.[1]).toBe('nginx');
    const port = stage.match(/^EXPOSE (\d+)$/m)![1]!;
    expect(Number(port)).toBeGreaterThanOrEqual(1024);

    const listens = [...read('client/nginx.conf').matchAll(/^\s*listen (\d+)/gm)].map((m) => m[1]);
    expect(new Set(listens)).toEqual(new Set([port]));

    const compose = YAML.parse(read('docker-compose.yml'));
    expect(compose.services.client.ports).toEqual([`\${AGENT_HUB_WEB_PORT:-80}:${port}`]);
  });
});

describe('Hub instance in Terraform', () => {
  it('encrypts the root volume of new instances without replacing the live one', () => {
    const main = read('ops/terraform/main.tf');
    const instance = main.slice(main.indexOf('resource "aws_instance" "app"'));
    const root = instance.match(/\n {2}root_block_device \{([\s\S]*?)\n {2}\}/)?.[1] ?? '';
    expect(root).toMatch(/^\s*encrypted\s*=\s*true$/m);
    // `encrypted` forces a replacement, which would wipe the Hub host.
    expect(instance.match(/^\s*ignore_changes = \[(.*)\]$/m)?.[1]).toContain(
      'root_block_device[0].encrypted',
    );
  });

  it('requires IMDSv2 and still lets the bridged Hub container reach it', () => {
    const main = read('ops/terraform/main.tf');
    const instance = main.slice(main.indexOf('resource "aws_instance" "app"'));
    const metadata = instance.match(/\n {2}metadata_options \{([\s\S]*?)\n {2}\}/)?.[1] ?? '';
    expect(metadata).toMatch(/http_tokens\s*=\s*"required"/);
    expect(metadata).toMatch(/http_put_response_hop_limit\s*=\s*2\b/);
  });
});
