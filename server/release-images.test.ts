import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkWorkflowImages, type ImageCheck, workflowImages } from './test/image-build-inputs.js';
import { changedImageBuilds } from './test/build-changed-images.js';
import { RELEASE_IMAGES } from './test/release-image-checks.js';

const REPO = path.resolve(import.meta.dirname, '..');

describe('Docker images the workflows build', () => {
  let result: Awaited<ReturnType<typeof checkWorkflowImages>>;
  const changed = (file: string) => changedImageBuilds(result.reports, RELEASE_IMAGES, [file]);
  beforeAll(async () => {
    result = await checkWorkflowImages(REPO, RELEASE_IMAGES);
  }, 120_000);

  it('have every file, script and package their build and their program need', () => {
    expect(
      result.problems,
      'The release would fail on these, or ship an image that cannot run. Fix the Dockerfile, ' +
        'or list a new image in server/test/release-image-checks.ts.',
    ).toEqual([]);
  });

  it('are built in Finalize when a file they use changes', () => {
    const builds = (file: string) =>
      changed(file).build.map((b) => [b.dockerfile, b.stage].filter(Boolean).join(' '));
    const runner = 'server/finalize/runner/Dockerfile';
    expect(builds('server/disk-space.ts')).toEqual([`${runner} runner-agent-build`]);
    expect(builds(runner)).toEqual([runner]);
    expect(builds('server/mail-relay/relay-main.ts')).toEqual(['ops/mail-relay/Dockerfile']);
    expect(builds('ops/edge/hubcredentials/go.mod')).toEqual(['ops/edge/Dockerfile']);
    expect(builds('server/Dockerfile')).toEqual(['server/Dockerfile']);
    expect(builds('server/chat.ts')).toEqual([]);
    expect(builds('README.md')).toEqual([]);
    expect(changed('server/chat.ts').leftOut.map((l) => l.dockerfile)).toEqual([
      'server/Dockerfile',
    ]);
  });

  it('name only files and stages that exist in what Finalize builds', () => {
    for (const [dockerfile, { finalizeBuild }] of Object.entries(RELEASE_IMAGES)) {
      if (finalizeBuild === 'whole') continue;
      const { inputs } = result.reports.get(dockerfile)!;
      expect(inputs).toEqual(expect.arrayContaining(finalizeBuild.wholeFor));
      if ('stage' in finalizeBuild.otherwise) {
        const text = readFileSync(path.join(REPO, dockerfile), 'utf8');
        expect(text).toMatch(new RegExp(`^FROM .* AS ${finalizeBuild.otherwise.stage}$`, 'm'));
      }
    }
  });
});

describe('the image check, on a small repo', () => {
  let root = '';
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const WORKFLOW = (file = 'agent/Dockerfile') => `
jobs:
  push:
    steps:
      - name: Push agent
        uses: docker/build-push-action@v5
        with: { context: ., file: ${file} }
`;
  const DOCKERFILE = `FROM node:22 AS build
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --ignore-scripts
COPY server/ ./
COPY shared/ /src/shared/
RUN npx --no-install esbuild agent.ts \\
    --bundle --banner:js="import x from 'y';const z=1;" \\
    --outfile=out/agent.mjs

FROM node:22
COPY --from=build /src/server/out/agent.mjs /app/agent.mjs
CMD ["node", "/app/agent.mjs"]
`;
  const FILES: Record<string, string> = {
    '.github/workflows/release.yml': WORKFLOW(),
    'agent/Dockerfile': DOCKERFILE,
    'server/package.json': '{"scripts":{"build":"node scripts/build.mjs"}}',
    'server/package-lock.json': '{"packages":{"":{},"node_modules/ws":{}}}',
    'server/agent.ts': "import { free } from './disk-space.js';\nfree();",
    'server/disk-space.ts':
      "import fs from 'fs';\nimport ws from 'ws';\nimport { size } from '../shared/size.js';\n" +
      'export const free = () => size(fs, ws);',
    'shared/size.ts': 'export const size = (...a: unknown[]) => a.length;',
  };
  const CHECKS: Record<string, ImageCheck> = {
    'agent/Dockerfile': { programs: ['server/agent.ts'] },
  };

  async function problems(
    changes: Record<string, string | null> = {},
    checks: Record<string, ImageCheck> = CHECKS,
  ): Promise<string[]> {
    root = mkdtempSync(path.join(tmpdir(), 'image-check-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    for (const [file, text] of Object.entries({ ...FILES, ...changes })) {
      if (text === null) continue;
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    return (await checkWorkflowImages(root, checks)).problems;
  }
  const dockerfile = (from: string, to: string) => {
    expect(DOCKERFILE).toContain(from);
    return { 'agent/Dockerfile': DOCKERFILE.replace(from, to) };
  };
  /** An image that runs the server from source instead of a bundle. */
  const FROM_SOURCE = {
    'agent/Dockerfile':
      'FROM node:22\nWORKDIR /app\nCOPY server/ ./server/\nCOPY shared/ ./shared/\n' +
      'RUN cd server && npm ci\nWORKDIR /app/server\n' +
      'ENTRYPOINT ["/usr/bin/tini", "--"]\nCMD ["node_modules/.bin/tsx", "agent.ts"]\n',
  };

  it('passes a complete one', async () => {
    expect(await problems()).toEqual([]);
  });

  it('names a file imported from outside the copied folders', async () => {
    expect(await problems(dockerfile('COPY shared/ /src/shared/\n', ''))).toEqual([
      'agent/Dockerfile:6 needs shared/size.ts (imported by server/disk-space.ts), ' +
        'which is not at /src/shared/size.ts',
    ]);
  });

  it('wants the folder at the place the import points to, before the bundle is made', async () => {
    const elsewhere = await problems(dockerfile('/src/shared/', './shared/'));
    expect(elsewhere.join()).toContain('needs shared/size.ts');
    rmSync(root, { recursive: true });
    const late = DOCKERFILE.replace('COPY shared/ /src/shared/\n', '').replace(
      '\nFROM node:22\n',
      'COPY shared/ /src/shared/\n\nFROM node:22\n',
    );
    expect((await problems({ 'agent/Dockerfile': late })).join()).toContain('needs shared/size.ts');
  });

  it('names a COPY source that does not exist', async () => {
    expect(
      await problems({
        'shared/size.ts': null,
        'server/disk-space.ts': 'export const free = () => 1;',
      }),
    ).toEqual(['agent/Dockerfile:6: COPY source shared/ does not exist in the repo']);
  });

  it('names a COPY source that .dockerignore leaves out', async () => {
    expect((await problems({ '.dockerignore': 'shared\n!shared/other' }))[0]).toBe(
      'agent/Dockerfile:6: COPY source shared/ is left out by .dockerignore',
    );
  });

  it('names a path taken from a stage that does not make it', async () => {
    expect((await problems(dockerfile('--outfile=out/agent.mjs', '--outfile=out/a.mjs')))[0]).toBe(
      'agent/Dockerfile:12: COPY --from=build takes /src/server/out/agent.mjs, which that stage does not have',
    );
  });

  it('names a package that is not installed there', async () => {
    expect(await problems({ 'server/package-lock.json': '{"packages":{}}' })).toEqual([
      'agent/Dockerfile:7 needs the package ws (imported by server/disk-space.ts), not installed there',
    ]);
  });

  it('names a file that is read at run time and not copied', async () => {
    const source = {
      'docs/api.yaml': 'a: 1',
      'server/agent.ts':
        "import path from 'path';\n" +
        "readFileSync(path.join(import.meta.dirname, '..', 'docs/api.yaml'));",
    };
    expect(await problems({ ...FROM_SOURCE, ...source })).toEqual([
      'CMD of agent/Dockerfile:8 needs docs/api.yaml (read by server/agent.ts) at /app/docs/api.yaml',
    ]);
    rmSync(root, { recursive: true });
    // In a bundle the same path starts from where the bundle is.
    expect(await problems(source)).toEqual([
      'CMD of agent/Dockerfile:13 needs docs/api.yaml (read by server/agent.ts) at /docs/api.yaml',
    ]);
  });

  it('names a folder that is read at run time and that .dockerignore leaves out', async () => {
    const changes = {
      '.dockerignore': 'server/data',
      'server/data/a.json': '1',
      'server/agent.ts': "readdirSync(new URL('./data', import.meta.url));",
    };
    expect(await problems({ ...FROM_SOURCE, ...changes })).toEqual([
      'CMD of agent/Dockerfile:8 needs server/data/ (read by server/agent.ts) at /app/server/data',
    ]);
  });

  it('names a script of package.json that is not copied', async () => {
    const text = DOCKERFILE.replace('RUN npx', 'RUN npm run build\nRUN npx');
    expect((await problems({ 'agent/Dockerfile': text })).join()).toContain(
      'agent/Dockerfile:7 runs /src/server/scripts/build.mjs, which the stage does not have',
    );
  });

  it('fails for a workflow image that has no check', async () => {
    const second = { 'tool/Dockerfile': 'FROM node:22\n' };
    expect(
      await problems({ ...second, '.github/workflows/tool.yaml': WORKFLOW('tool/Dockerfile') }),
    ).toEqual(['tool/Dockerfile has no check, but "tool.yaml: Push agent" builds it']);
  });

  it('fails for a check whose image or program is gone', async () => {
    const checks = {
      'agent/Dockerfile': { programs: ['server/agent.ts', 'server/other.ts'] },
      'old/Dockerfile': { programs: [] },
    };
    expect(await problems({}, checks)).toEqual([
      'agent/Dockerfile runs [server/agent.ts], but its check lists [server/agent.ts, server/other.ts]',
      'old/Dockerfile has a check, but no workflow builds it',
    ]);
  });

  describe('finding the images in the workflows', () => {
    const images = async (step: string, extra = {}) => {
      await problems({
        '.github/workflows/release.yml': `jobs:\n  a:\n    steps:\n      - ${step}\n`,
        ...extra,
      }).catch(() => {});
      return workflowImages(root).map((i) => [i.dockerfile, i.context]);
    };

    it('reads docker build commands and the scripts a step calls', async () => {
      expect(await images('run: docker buildx build --push -f agent/Dockerfile .')).toEqual([
        ['agent/Dockerfile', '.'],
      ]);
      rmSync(root, { recursive: true });
      const script = { 'scripts/push.sh': '# docker build x\ndocker build \\\n  -t a agent\n' };
      expect(await images('run: scripts/push.sh v1', script)).toEqual([
        ['agent/Dockerfile', 'agent'],
      ]);
    });

    it('finds every build of a step and of the scripts below it', async () => {
      const two = 'docker build -f first/Dockerfile .\ndocker build -f second/Dockerfile . > log';
      const script = { 'scripts/a.sh': 'scripts/b.sh', 'scripts/b.sh': `echo hi && ${two}` };
      const run = `run: |\n          ${two.replace('\n', '\n          ')}\n          scripts/a.sh`;
      const both = [
        ['first/Dockerfile', '.'],
        ['second/Dockerfile', '.'],
      ];
      expect(await images(run, script)).toEqual([...both, ...both]);
    });

    it('fails for a second build of a step that has no check', async () => {
      const found = await problems({
        'tool/Dockerfile': 'FROM node:22\n',
        '.github/workflows/release.yml':
          'jobs:\n  a:\n    steps:\n      - name: Push\n        run: |\n' +
          '          docker build -f agent/Dockerfile .\n          docker build -f tool/Dockerfile .\n',
      });
      expect(found).toEqual(['tool/Dockerfile has no check, but "release.yml: Push" builds it']);
    });

    it('reads paths from the working directory of the step', async () => {
      const step = 'run: docker build .\n        working-directory: agent';
      expect(await images(step)).toEqual([['agent/Dockerfile', 'agent']]);
    });

    it('ignores a command that is only printed', async () => {
      expect(await images('run: echo "docker build -f x ."')).toEqual([]);
    });

    it('takes the Dockerfile of the context when the step names none', async () => {
      const step = 'uses: docker/build-push-action@v5\n        with: { context: agent }';
      expect(await images(step)).toEqual([['agent/Dockerfile', 'agent']]);
    });

    it.each([
      'run: docker build -f "$FILE" .',
      'run: docker compose build app',
      'run: docker build -f agent/Dockerfile . && docker compose up --build',
      'run: bash -c "docker build ."',
      'run: docker --debug build .',
      'uses: docker/bake-action@v5',
      'uses: docker/build-push-action@v5\n        with: { file: "${{ matrix.file }}" }',
    ])('refuses what it cannot read: %s', async (step) => {
      await expect(images(step)).rejects.toThrow(/cannot read|from an expression/);
    });
  });
});
