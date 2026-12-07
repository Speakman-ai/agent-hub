/**
 * Builds the unpacked extension into chrome-extension/dist/: bundled
 * service worker, popup and options scripts, plus the manifest, pages and
 * styles. Load that folder with "Load unpacked" on chrome://extensions.
 *
 * Run with `npm run build:chrome-extension` from the repo root.
 */
import { build } from 'esbuild';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'dist');
export const STATIC_FILES = ['popup.html', 'options.html', 'page.css'];

export async function buildExtension(outDir = OUT) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  await build({
    entryPoints: {
      background: path.join(HERE, 'src/background.ts'),
      popup: path.join(HERE, 'src/popup.ts'),
      options: path.join(HERE, 'src/options.ts'),
    },
    outdir: outDir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome125',
    sourcemap: true,
    logLevel: 'warning',
  });
  fs.copyFileSync(path.join(HERE, 'manifest.json'), path.join(outDir, 'manifest.json'));
  for (const f of STATIC_FILES) fs.copyFileSync(path.join(HERE, 'src', f), path.join(outDir, f));
  return outDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await buildExtension();
  console.log(`Built ${path.relative(process.cwd(), out)}`);
}
