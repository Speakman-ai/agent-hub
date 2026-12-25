import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LAYERS_RESTORED,
  buildLayerCacheRestoreCommand,
  buildLayerCacheSaveCommand,
  buildLayerCachedBuildCommand,
  layerCacheEnv,
  saveEnvironmentLayers,
} from './environment-layer-cache.js';
import { LAYER_CACHE_OVERRIDE_SCRIPT } from './environment-layer-cache-script.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'layer-cache-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const SECRETS = { DB_PASSWORD: 'hunter2-long', PIN: 'abc', FLAG: '1' };

describe('override script', () => {
  function run(mode: 'from' | 'to', services: object, secrets: Record<string, string> = SECRETS) {
    const script = path.join(root, 'override.cjs');
    for (const name of ['web', 'api']) {
      mkdirSync(path.join(root, 'commit', name), { recursive: true });
      writeFileSync(path.join(root, 'commit', name, 'Dockerfile'), '');
    }
    writeFileSync(path.join(root, 'commit', 'Dockerfile'), '');
    const out = path.join(root, 'out.yml');
    writeFileSync(script, LAYER_CACHE_OVERRIDE_SCRIPT);
    const res = spawnSync(process.execPath, [script, mode, root, out], {
      cwd: path.join(root, 'commit'),
      input: JSON.stringify({ services }),
      env: { ...process.env, ...secrets, ...layerCacheEnv(secrets) },
      encoding: 'utf8',
    });
    return {
      status: res.status,
      names: res.stdout.split('\n').filter(Boolean),
      stderr: res.stderr,
      yaml: existsSync(out) ? readFileSync(out, 'utf8') : null,
    };
  }

  it('exports every layer of each built service, sharing one directory', () => {
    const res = run('to', {
      web: { build: { context: './web' } },
      api: { build: { context: './api', args: { DEBUG: '0' } } },
      db: { image: 'postgres:16' },
    });
    expect(res.status).toBe(0);
    expect(res.names).toEqual(['web', 'api']);
    expect(res.yaml).toBe(
      [
        'services:',
        '  "web":',
        '    build:',
        `      cache_to: !override ["type=local,dest=${root},mode=max,compression=zstd,tag=web"]`,
        '  "api":',
        '    build:',
        `      cache_to: !override ["type=local,dest=${root},mode=max,compression=zstd,tag=api"]`,
        '',
      ].join('\n'),
    );
  });

  it('imports only what the archive holds', () => {
    const tag = { annotations: { 'org.opencontainers.image.ref.name': 'web' } };
    writeFileSync(path.join(root, 'index.json'), JSON.stringify({ manifests: [tag] }));
    const res = run('from', { web: { build: {} }, added: { build: {} } });
    expect(res.yaml).toBe(
      `services:\n  "web":\n    build:\n      cache_from: ["type=local,src=${root},tag=web"]\n`,
    );
    expect(run('from', { added: { build: {} } }).status).toBe(3);
  });

  it.each([
    ['an argument with a secret value', { args: { PW: 'hunter2-long' } }],
    ['an argument that contains one', { args: { URL: 'postgres://u:hunter2-long@db/x' } }],
    ['an argument with a short secret value', { args: { X: '1' } }],
    ['an argument that contains a short one', { args: { URL: 'postgres://u:abc@db/app' } }],
    ['an argument with a short one inside a word', { args: { X: 'xabcy' } }],
    ['a context that contains a short one', { context: 'https://abc@git.test/r.git' }],
    ['an argument named like a secret', { args: { DB_PASSWORD: null } }],
    ['a secret in the inline Dockerfile', { dockerfile_inline: 'RUN echo hunter2-long' }],
    ['a secret in a label', { labels: { l: 'hunter2-long' } }],
    ['a secret mount', { secrets: [{ source: 'npmrc' }] }],
    ['an SSH mount', { ssh: ['default'] }],
    ['the image of a service that is left out', { additional_contexts: { b: 'service:bad' } }],
  ])('leaves out a service given %s', (_what, build) => {
    const bad = { build: { args: { PW: 'hunter2-long' } } };
    const res = run('to', { app: { build }, bad, ok: { build: { args: { V: '22' } } } });
    expect(res.names).toEqual(['ok']);
    expect(res.stderr).toContain('app is not saved');
    expect(res.stderr + res.yaml).not.toContain('hunter2');
  });

  it('does not mistake the checkout path for a secret', () => {
    const context = path.join(root, 'commit', 'web');
    const res = run('to', { web: { build: { context } } }, { PART: 'commit' });
    expect(res.names).toEqual(['web']);
  });

  it('leaves out services that read local files outside the commit', () => {
    const outside = path.join(root, 'checkout');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'Dockerfile'), '');
    mkdirSync(path.join(root, 'commit'));
    symlinkSync(outside, path.join(root, 'commit', 'link'));
    const res = run('to', {
      absolute: { build: { context: outside } },
      parent: { build: { context: '../checkout' } },
      symlink: { build: { context: path.join(root, 'commit', 'link') } },
      dockerfile: { build: { dockerfile: path.join(outside, 'Dockerfile') } },
      extra: { build: { additional_contexts: { x: outside } } },
      layout: { build: { additional_contexts: { x: `oci-layout://${outside}` } } },
      uses: { build: { additional_contexts: { x: 'service:absolute' } } },
      ok: {
        build: {
          context: './web',
          additional_contexts: { x: 'docker-image://alpine', y: './api' },
        },
      },
      remote: { build: { context: 'https://git.test/r.git' } },
    });
    expect(res.names).toEqual(['ok', 'remote']);
    expect(res.stderr).toContain('absolute is not saved');
  });

  it('has nothing to do when no service qualifies', () => {
    expect(run('to', { app: { build: { no_cache: true } }, db: {} })).toMatchObject({
      status: 3,
      yaml: null,
    });
  });
});

/** Runs the container commands for real, with `docker` and `curl` replaced by scripts. */
describe.skipIf(process.platform !== 'linux')('container commands', () => {
  let dir: string;
  let repo: string;
  let bin: string;
  let calls: string;

  const stub = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  const CONFIG = JSON.stringify({ services: { web: { build: { context: './web' } } } });
  /** `extra` runs first and can answer a command itself. */
  const stubDocker = (extra = '') =>
    stub(
      'docker',
      `echo "$COMPOSE_FILE | $*" >> ${calls}
${extra}
case "$*" in
  info*) echo '[[driver-type io.containerd.snapshotter.v1]]' ;;
  'compose config'*) echo '${CONFIG}' ;;
  'compose build --print'*) { cat web/app.txt; stat -c ' %a' web/app.txt; } > ${root}/built-from; echo '{}' ;;
  'buildx bake'*) mkdir -p ${dir}/new/blobs/sha256; echo '{}' > ${dir}/new/index.json
    echo '{}' > ${dir}/new/oci-layout; echo layer > ${dir}/new/blobs/sha256/abc ;;
esac`,
    );
  const sh = (command: string, env: Record<string, string> = {}) => {
    const res = spawnSync('bash', ['-euo', 'pipefail', '-c', command], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        COMPOSE_FILE: 'compose.yml',
        ...env,
      },
    });
    return { status: res.status, out: res.stdout + res.stderr };
  };
  const called = (text: string) =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter((l) => l.includes(text));

  /** An archive like the ones a save makes. */
  function archive(corrupt = false): string {
    const from = path.join(root, 'archive-src');
    const blobs = path.join(from, 'blobs', 'sha256');
    mkdirSync(blobs, { recursive: true });
    const digest = createHash('sha256').update('layer').digest('hex');
    writeFileSync(path.join(blobs, digest), corrupt ? 'lay' : 'layer');
    const tag = { annotations: { 'org.opencontainers.image.ref.name': 'web' } };
    writeFileSync(path.join(from, 'index.json'), JSON.stringify({ manifests: [tag] }));
    const file = path.join(root, 'saved.tar');
    execFileSync('tar', ['-cf', file, '-C', from, '.']);
    return file;
  }
  const restore = (url?: string) =>
    sh(buildLayerCacheRestoreCommand(dir), url ? { AH_LAYER_CACHE_URL: url } : {});

  beforeEach(() => {
    dir = path.join(root, 'cache');
    repo = path.join(root, 'repo');
    bin = path.join(root, 'bin');
    calls = path.join(root, 'calls');
    mkdirSync(bin);
    mkdirSync(path.join(repo, 'web'), { recursive: true });
    writeFileSync(calls, '');
    writeFileSync(path.join(repo, 'web', 'app.txt'), 'committed');
    writeFileSync(path.join(repo, 'web', 'Dockerfile'), 'FROM scratch');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x', '--no-gpg-sign');
    stubDocker();
    // The last argument is the URL, here a file.
    stub('curl', 'cat "${@: -1}"');
    stub('df', 'echo 99999M');
    // No mounts in a test: the archive then goes to disk.
    stub('sudo', 'exit 1');
  });

  it('restores a saved archive and builds from it without touching the project', () => {
    const res = restore(archive());
    expect(res).toMatchObject({ status: 0, out: expect.stringContaining(LAYERS_RESTORED) });
    expect(sh(buildLayerCachedBuildCommand(dir)).status).toBe(0);
    expect(called('compose build')).toEqual([`compose.yml:${dir}/from.yml | compose build`]);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString()).toBe('');
  });

  it.each([
    ['nothing was saved', () => restore()],
    ['the download fails', () => restore('/nonexistent')],
    [
      'the archive is cut short',
      () => {
        const file = archive();
        writeFileSync(file, readFileSync(file).subarray(0, 700));
        return restore(file);
      },
    ],
    ['a layer is damaged', () => restore(archive(true))],
    [
      'the image store cannot export layers',
      () => {
        stubDocker('[ "$1" = info ] && { echo "[[Backing Filesystem xfs]]"; exit 0; }');
        return restore(archive());
      },
    ],
  ])('builds normally when %s', (_what, attempt) => {
    const res = attempt();
    expect(res.status).toBe(0);
    expect(res.out).toContain('[layer cache]');
    expect(res.out).not.toContain(LAYERS_RESTORED);
    expect(sh(buildLayerCachedBuildCommand(dir)).status).toBe(0);
    expect(called('compose build')).toEqual(['compose.yml | compose build']);
  });

  it('builds again without the layers when the build with them fails', () => {
    restore(archive());
    stubDocker('[[ "$COMPOSE_FILE" == *from.yml && "$2" = build ]] && exit 17');
    expect(sh(buildLayerCachedBuildCommand(dir)).status).toBe(0);
    expect(called('| compose build')).toHaveLength(2);
    // A build that fails either way is still the app's failure.
    stubDocker('[ "$2" = build ] && exit 17');
    expect(sh(buildLayerCachedBuildCommand(dir)).status).toBe(17);
  });

  describe('save', () => {
    const save = () => sh(buildLayerCacheSaveCommand(dir), { AH_LAYER_CACHE_URL: 'https://up' });
    beforeEach(() => {
      stub('curl', `while [ "$1" != -T ]; do shift; done; cat > ${root}/uploaded; printf 200`);
    });

    it('uploads the layers of the commit, not of what the app wrote to the checkout', () => {
      restore();
      writeFileSync(path.join(repo, 'web', 'app.txt'), 'PASSWORD=hunter2');
      expect(save()).toMatchObject({ status: 0, out: expect.stringMatching(/saved \d+ MiB/) });
      // Another mode would be another BuildKit cache key, and rebuild every layer.
      const { mode } = statSync(path.join(repo, 'web', 'app.txt'));
      expect(readFileSync(path.join(root, 'built-from'), 'utf8')).toBe(
        `committed ${(mode & 0o777).toString(8)}\n`,
      );
      expect(called('compose build --print')).toEqual([
        `compose.yml:${dir}/to.yml | compose build --print web`,
      ]);
      expect(called('buildx bake')[0]).toContain('--set *.output=type=cacheonly');
      const listed = execFileSync('tar', ['-tf', path.join(root, 'uploaded')]).toString();
      expect(listed.split('\n').filter((l) => l && !l.endsWith('/'))).toEqual([
        'index.json',
        'oci-layout',
        'blobs/sha256/abc',
      ]);
      expect(existsSync(path.join(dir, 'new'))).toBe(false);
      expect(existsSync(path.join(dir, 'src'))).toBe(false);
    });

    it('uploads nothing of a service that builds from the running checkout', () => {
      restore();
      writeFileSync(path.join(repo, 'web', 'app.txt'), 'PASSWORD=hunter2');
      const config = JSON.stringify({ services: { web: { build: { context: repo } } } });
      stubDocker(`[[ "$*" == 'compose config'* ]] && { echo '${config}'; exit 0; }`);
      expect(save().out).toContain('no image qualifies; not saved');
      expect(called('buildx bake')).toEqual([]);
      expect(existsSync(path.join(root, 'uploaded'))).toBe(false);
    });

    describe('after a restore', () => {
      const index = (tags: Array<[string, string]>, created = 'then') =>
        JSON.stringify({
          schemaVersion: 2,
          manifests: tags.map(([tag, digest]) => ({
            digest,
            size: 1,
            annotations: {
              'org.opencontainers.image.created': created,
              'org.opencontainers.image.ref.name': tag,
            },
          })),
        });
      const WEB: [string, string] = ['web', 'sha256:abc'];
      const API: [string, string] = ['api', 'sha256:def'];

      /** Both exports hold blob `abc`; null leaves an index out. */
      function saveOver(saved: string | null, exported: string | null, blob = 'abc') {
        restore();
        mkdirSync(path.join(dir, 'saved', 'blobs', 'sha256'), { recursive: true });
        writeFileSync(path.join(dir, 'saved', 'blobs', 'sha256', blob), '');
        if (saved !== null) writeFileSync(path.join(dir, 'saved', 'index.json'), saved);
        writeFileSync(path.join(dir, 'restored'), '');
        const next = path.join(root, 'next-index.json');
        if (exported !== null) writeFileSync(next, exported);
        stubDocker(`if [ "$1" = buildx ]; then
  mkdir -p ${dir}/new/blobs/sha256; echo layer > ${dir}/new/blobs/sha256/abc
  echo '{}' > ${dir}/new/oci-layout; cp ${next} ${dir}/new/index.json; exit 0
fi`);
        const res = save();
        expect(res.status).toBe(0);
        return { out: res.out, uploaded: existsSync(path.join(root, 'uploaded')) };
      }

      it('uploads nothing when the export holds the same, in whatever order', () => {
        const res = saveOver(index([WEB, API]), index([API, WEB], 'now'));
        expect(res).toEqual({ out: expect.stringContaining('unchanged'), uploaded: false });
      });

      it.each<[string, Array<[string, string]>]>([
        ['was renamed', [['site', WEB[1]]]],
        ['was added with an identical build', [WEB, ['worker', WEB[1]]]],
        ['has another manifest', [['web', API[1]]]],
      ])('uploads the same layers when a service %s', (_what, tags) => {
        const res = saveOver(index([WEB]), index(tags));
        expect(res).toEqual({ out: expect.stringMatching(/saved \d+ MiB/), uploaded: true });
        expect(
          execFileSync('tar', ['-xOf', path.join(root, 'uploaded'), 'index.json']).toString(),
        ).toBe(index(tags));
      });

      it('uploads other layers under the same tags', () => {
        expect(saveOver(index([WEB]), index([WEB]), 'old').uploaded).toBe(true);
      });

      it.each<[string, string | null, string]>([
        ['the saved index is missing', null, index([WEB])],
        ['the saved index is damaged', '{"manifests": [', index([WEB])],
        ['neither index names a service', '{"manifests": []}', '{"manifests": []}'],
      ])('uploads when %s', (_what, saved, exported) => {
        expect(saveOver(saved, exported).uploaded).toBe(true);
      });

      it('never replaces the archive with an export that has no index', () => {
        const res = saveOver(index([WEB]), null);
        expect(res.out).toContain('not saved');
        expect(res.uploaded).toBe(false);
      });
    });

    it.each([
      ['the export fails', () => stubDocker('[ "$1" = buildx ] && exit 1')],
      ['the disk is nearly full', () => stub('df', 'echo 900M')],
    ])('uploads nothing and still succeeds when %s', (_what, arrange) => {
      restore();
      arrange();
      expect(save()).toMatchObject({ status: 0, out: expect.stringContaining('not saved') });
      expect(existsSync(path.join(root, 'uploaded'))).toBe(false);
    });

    it('reports a refused upload', () => {
      restore();
      stub('curl', 'printf 403');
      expect(save()).toMatchObject({ status: 0, out: expect.stringContaining('HTTP 403') });
    });
  });
});

it('a save never rejects', async () => {
  const log: string[] = [];
  await saveEnvironmentLayers({
    exec: async () => {
      throw new Error('docker is gone');
    },
    env: {},
    secrets: {},
    url: 'u',
    phase: 0,
    log: (l) => log.push(l),
    signal: new AbortController().signal,
  });
  expect(log).toEqual(['[layer cache] not saved: docker is gone']);
});
