/** The `preview:` block this repo commits must match the compose file it names. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseDeployConfig } from './deploy-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

interface ComposeService {
  build?: { context: string; dockerfile: string; target: string };
  image?: string;
  container_name?: string;
  ports?: unknown;
  volumes?: unknown;
  env_file?: unknown;
  environment?: Record<string, string>;
  expose?: string[];
  command?: string[];
  healthcheck?: { interval: string; retries: number };
}

describe("this repo's preview stack", () => {
  const config = parseDeployConfig(read('.agent-hub/deploy.yaml'));
  const preview = config.preview!;
  const composeText = () => read(preview.compose);
  const compose = () =>
    parse(composeText()) as { name?: string; services: Record<string, ComposeService> };
  const service = () => compose().services[preview.service];

  it('names a compose file, service and port that exist', () => {
    expect(preview).not.toBeNull();
    expect(existsSync(path.join(root, preview.compose))).toBe(true);
    expect(service()).toBeDefined();
    expect(service().expose).toContain(String(preview.port));
    expect(service().environment?.AGENT_HUB_PORT).toBe(String(preview.port));
  });

  it('builds a stage that exists and has no agent CLI installed', () => {
    const { dockerfile, target } = service().build!;
    const stages = read(dockerfile).split(/^FROM /m);
    const stage = stages.find((s) => s.split('\n')[0].endsWith(` AS ${target}`));
    expect(stage).toBeDefined();
    expect(stage).not.toMatch(/npm install -g|curl /);
    // `docker build` without a target must still produce the production image.
    expect(stages.at(-1)!.split('\n')[0]).toMatch(/ AS runtime$/);
  });

  it('can run beside other copies of itself', () => {
    expect(compose().name).toBeUndefined();
    for (const s of Object.values(compose().services)) {
      expect(s.container_name).toBeUndefined();
      expect(s.ports).toBeUndefined();
      expect(s.volumes).toBeUndefined();
      if (s.build) expect(s.image).toBeUndefined();
    }
  });

  it('seeds the fixture, uses the stand-in CLI and takes nothing from the host env', () => {
    const env = service().environment!;
    expect(env.AGENT_HUB_PREVIEW_FIXTURE).toBe('1');
    expect(env.CLAUDE_BIN.replace(/^\/app\//, '')).toBe('server/preview-fixture/fake-agent-cli.sh');
    expect(existsSync(path.join(root, 'server/preview-fixture/fake-agent-cli.sh'))).toBe(true);
    expect(preview.secrets).toEqual([]);
    expect(service().env_file).toBeUndefined();
    const live = composeText().replace(/^\s*#.*$/gm, '');
    expect(live).not.toContain('$');
  });

  it('makes the generated Hub before the server starts, and only here', () => {
    expect(service().environment!.AGENT_HUB_PREVIEW_BULK).toBe('1');
    // Otherwise the Hub downloads a model for the generated wiki pages.
    expect(service().environment!.AGENT_HUB_EMBEDDING_PROVIDER).toBe('off');
    const command = service().command!.at(-1)!;
    const [create, start] = command.split(' && ');
    const script = create!.split(' ').at(-1)!;
    expect(existsSync(path.join(root, 'server', script))).toBe(true);
    // The server ends as the image's own command does, and gets its signals.
    expect(start).toBe('exec node_modules/.bin/tsx index.ts');
    expect(read('.agent-hub/preview.json')).not.toContain('AGENT_HUB_PREVIEW_BULK');
  });

  it('does not count as unhealthy while the step still waits for the data', () => {
    const wait = preview.steps.map((s) => / --wait-timeout (\d+)/.exec(s.run)?.[1]).find(Boolean);
    const { interval, retries } = service().healthcheck!;
    expect(interval).toMatch(/^\d+s$/);
    expect(parseInt(interval, 10) * retries).toBeGreaterThanOrEqual(Number(wait));
  });

  it('keeps the release environments', () => {
    expect([...config.environments.keys()]).toEqual(['production', 'mobile-production']);
  });
});
