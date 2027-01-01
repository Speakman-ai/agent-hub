/**
 * Finalize job `release-images`: really builds, without pushing, the Docker images
 * whose files a change touches. What is built for which change, and what is too slow
 * for that, is in release-image-checks.ts.
 *
 *   npm run build:changed-images            # what differs from the merge base
 *   npm run build:changed-images -- --all
 *
 * The base is FINALIZE_BASE_SHA, else the merge base with origin/main. Without one
 * every image is built.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkflowImages, type ImageReport, type WorkflowImage } from './image-build-inputs.js';
import { type FinalizeBuild, RELEASE_IMAGES } from './release-image-checks.js';

interface ImageBuild {
  dockerfile: string;
  context: string;
  stage?: string;
}

/** The builds `changed` asks for (null: every one), and the affected images left out. */
export function changedImageBuilds(
  reports: Map<string, ImageReport & WorkflowImage>,
  images: Record<string, { finalizeBuild: FinalizeBuild }>,
  changed: string[] | null,
): { build: ImageBuild[]; leftOut: Array<{ dockerfile: string; reason: string }> } {
  const build: ImageBuild[] = [];
  const leftOut: Array<{ dockerfile: string; reason: string }> = [];
  for (const { dockerfile, context, inputs } of reports.values()) {
    const used = new Set(inputs);
    if (changed && !changed.some((file) => used.has(file))) continue;
    const plan = images[dockerfile].finalizeBuild;
    if (plan === 'whole' || !changed || plan.wholeFor.some((file) => changed.includes(file))) {
      build.push({ dockerfile, context });
    } else if ('stage' in plan.otherwise) {
      build.push({ dockerfile, context, stage: plan.otherwise.stage });
    } else {
      leftOut.push({ dockerfile, reason: plan.otherwise.leftOut });
    }
  }
  return { build, leftOut };
}

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/** Files that differ from the base, or null when there is no base to compare with. */
function changedFiles(root: string): string[] | null {
  const base = process.env.FINALIZE_BASE_SHA || git(root, ['merge-base', 'HEAD', 'origin/main']);
  if (!base || base === 'unresolved') return null;
  const diff = git(root, ['diff', '--name-only', '--no-renames', '-z', base, '--']);
  const added = git(root, ['ls-files', '-z', '-o', '--exclude-standard']);
  if (diff === null || added === null) return null;
  console.log(`Comparing with ${base.slice(0, 12)}`);
  return `${diff}\0${added}`.split('\0').filter(Boolean);
}

async function main(): Promise<number> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const { problems, reports } = await checkWorkflowImages(root, RELEASE_IMAGES);
  for (const problem of problems) console.error(`error: ${problem}`);
  if (problems.length > 0) return 1;

  const changed = process.argv.includes('--all') ? null : changedFiles(root);
  const { build, leftOut } = changedImageBuilds(reports, RELEASE_IMAGES, changed);
  for (const { dockerfile, reason } of leftOut) {
    console.log(`${dockerfile}: affected, not built here: ${reason}`);
  }
  if (build.length === 0) console.log('No image to build for this change');

  let failed = 0;
  for (const { dockerfile, context, stage } of build) {
    const what = stage ? `${dockerfile}, stage ${stage}` : dockerfile;
    console.log(`\nBuilding ${what}`);
    const started = Date.now();
    // `cacheonly` leaves no image behind.
    const args = ['buildx', 'build', '--progress=plain', '--output=type=cacheonly'];
    if (stage) args.push('--target', stage);
    const { status, error } = spawnSync('docker', [...args, '-f', dockerfile, context], {
      cwd: root,
      stdio: 'inherit',
    });
    const seconds = Math.round((Date.now() - started) / 1000);
    if (status === 0) {
      console.log(`Built ${what} in ${seconds}s`);
    } else {
      failed++;
      console.error(`error: ${what} did not build (${error?.message ?? `exit ${status}`})`);
    }
  }
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
