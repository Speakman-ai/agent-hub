import { build } from 'esbuild';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Directories the runner image's bundling stage copies from the repo. */
function copiedDirectories(): string[] {
  const dockerfile = readFileSync(path.join(repoRoot, 'server/finalize/runner/Dockerfile'), 'utf8');
  const stage = dockerfile.split(/^FROM /m).find((s) => /AS runner-agent-build\b/.test(s));
  if (!stage) throw new Error('runner-agent-build stage not found in the runner Dockerfile');
  return [...stage.matchAll(/^COPY (.+)$/gm)]
    .flatMap((match) => match[1].trim().split(/\s+/).slice(0, -1))
    .filter((source) => source.endsWith('/'));
}

describe('runner agent bundle in the runner image', () => {
  it('only needs files the Dockerfile stage has', async () => {
    const { metafile } = await build({
      absWorkingDir: repoRoot,
      entryPoints: ['server/finalize/runner-agent-cli.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const copied = copiedDirectories();
    // The stage installs server/node_modules only.
    const missing = Object.keys(metafile.inputs).filter((file) =>
      file.includes('node_modules/')
        ? !file.startsWith('server/node_modules/')
        : !copied.some((dir) => file.startsWith(dir)),
    );

    expect(missing, 'COPY these into the runner-agent-build stage').toEqual([]);
  });
});
