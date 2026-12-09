/**
 * Builds the private tree one scanner engine actually reads. The repo export
 * is untrusted input, and each engine has its own ways of letting files in
 * the scanned tree steer it: ignore files it loads from the scan root,
 * suppression comments, and for Trivy, Terraform module sources it downloads
 * (the download cannot be turned off from its CLI, and Go skips proxies for
 * loopback hosts). So no engine scans the export itself. Each gets a mirror
 * in its own run dir where those inputs are neutralized:
 *
 * - every engine: symlinks are dropped, so nothing outside the tree is read
 *   (their targets inside the tree are scanned as ordinary files);
 * - gitleaks: `.gitleaksignore` files are emptied (gitleaks loads the scan
 *   root's one whatever `--gitleaks-ignore-path` says);
 * - Opengrep: `.semgrepignore` files are emptied;
 * - Trivy: `trivy.yaml` / `.trivyignore*` are emptied, inline `trivy:ignore`
 *   / `tfsec:ignore` markers are rewritten, and every Terraform module
 *   source that is not a local `./` or `../` path is replaced by a local
 *   path that does not exist, so no download starts.
 * - zizmor: the tree holds only the workflow files (`.github/workflows/*.yml`
 *   and `*.yaml`), so no `zizmor.yml`, `.github/zizmor.yml` or ignore file
 *   reaches it, and inline `zizmor: ignore[...]` comments are rewritten.
 *
 * Unchanged files are hard links (copies across filesystems); changed files
 * are private copies. The export is never modified.
 */

import { copyFile, link, mkdir, readdir, readFile, stat, writeFile } from 'fs/promises';
import path from 'path';
import { DISABLED_MODULE_SOURCE, neutralizeTerraformSources } from './hcl-module-sources.js';
import { checkModuleSourcesWithHclParser } from './hcl-parser-check.js';
import { TfJsonError, neutralizeTerraformJsonSources } from './tf-json-sources.js';

export type ScanTreeEngine = 'gitleaks' | 'opengrep' | 'trivy' | 'zizmor';

export { DISABLED_MODULE_SOURCE, neutralizeTerraformJsonSources, neutralizeTerraformSources };

const TRIVY_INLINE_IGNORE_RE = /(trivy|tfsec):(ignore)/gi;
/** Same length as the marker, so lines and columns in findings do not move. */
const TRIVY_INLINE_IGNORE_NEUTRAL = '$1_$2';
/** `# zizmor: ignore[rule]`; the colon becomes `_`, so offsets stay put. */
const ZIZMOR_INLINE_IGNORE_RE = /(zizmor):(?=\s*ignore)/gi;
const ZIZMOR_INLINE_IGNORE_NEUTRAL = '$1_';
// ignoreBOM keeps a BOM in the text, so the checks see the exact bytes Trivy reads.
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const EMPTIED_FILES: Record<ScanTreeEngine, ReadonlySet<string>> = {
  gitleaks: new Set(['.gitleaksignore']),
  opengrep: new Set(['.semgrepignore']),
  trivy: new Set(['trivy.yaml', 'trivy.yml', '.trivyignore', '.trivyignore.yaml']),
  // Config files never enter zizmor's tree: it takes workflow files only.
  zizmor: new Set(),
};

/** Directory holding the workflows zizmor audits, from the repo root. */
export const WORKFLOWS_DIR = '.github/workflows';

/** A GitHub Actions workflow file: directly in `.github/workflows`, `.yml` or `.yaml`. */
export function isWorkflowPath(relPath: string): boolean {
  if (!relPath.startsWith(`${WORKFLOWS_DIR}/`)) return false;
  const name = relPath.slice(WORKFLOWS_DIR.length + 1);
  return !name.includes('/') && /\.ya?ml$/i.test(name);
}

/**
 * Whether `relPath` enters the engine's tree. Directories are asked too, so
 * zizmor's walk only descends towards `.github/workflows`.
 */
function admits(engine: ScanTreeEngine, relPath: string, isDir: boolean): boolean {
  if (engine !== 'zizmor') return true;
  if (isDir) return relPath === '.github' || relPath === WORKFLOWS_DIR;
  return isWorkflowPath(relPath);
}

/** The tree could not be made safe; the scan must fail, not run on less input. */
export class ScanTreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanTreeError';
  }
}

/** New content for a file, or null to keep it as is. */
async function transform(
  engine: ScanTreeEngine,
  name: string,
  content: Buffer,
): Promise<Buffer | null> {
  if (EMPTIED_FILES[engine].has(name)) return Buffer.alloc(0);
  if (engine === 'zizmor') {
    const original = content.toString('latin1');
    const text = original.replace(ZIZMOR_INLINE_IGNORE_RE, ZIZMOR_INLINE_IGNORE_NEUTRAL);
    return text === original ? null : Buffer.from(text, 'latin1');
  }
  if (engine !== 'trivy') return null;
  const lower = name.toLowerCase();
  if (lower.endsWith('.tf') || lower.endsWith('.tofu')) {
    // HCL is UTF-8; decoding it any other way would hide non-ASCII
    // identifiers from the lexer.
    let original: string;
    try {
      original = UTF8_STRICT.decode(content);
    } catch {
      throw new ScanTreeError('Terraform file is not valid UTF-8');
    }
    const result = neutralizeTerraformSources(
      original.replace(TRIVY_INLINE_IGNORE_RE, TRIVY_INLINE_IGNORE_NEUTRAL),
    );
    if (!result.ok) throw new ScanTreeError(result.message);
    // Whatever Trivy will read, rewritten or not, must also pass HashiCorp's
    // parser: the lexer above is not the last word.
    const checked = await checkModuleSourcesWithHclParser(name, result.text);
    if (!checked.ok) throw new ScanTreeError(checked.message);
    return result.text === original ? null : Buffer.from(result.text, 'utf8');
  }
  if (lower.endsWith('.tf.json') || lower.endsWith('.tofu.json')) {
    let original: string;
    try {
      original = UTF8_STRICT.decode(content);
    } catch {
      throw new ScanTreeError('Terraform JSON file is not valid UTF-8');
    }
    let text: string;
    try {
      text = neutralizeTerraformJsonSources(
        original.replace(TRIVY_INLINE_IGNORE_RE, TRIVY_INLINE_IGNORE_NEUTRAL),
      );
    } catch (err) {
      if (err instanceof TfJsonError) throw new ScanTreeError(err.message);
      throw err;
    }
    return text === original ? null : Buffer.from(text, 'utf8');
  }
  // latin1 round-trips every byte, so binary files survive unchanged.
  const original = content.toString('latin1');
  const text = original.replace(TRIVY_INLINE_IGNORE_RE, TRIVY_INLINE_IGNORE_NEUTRAL);
  return text === original ? null : Buffer.from(text, 'latin1');
}

async function transformOrThrow(
  engine: ScanTreeEngine,
  from: string,
  name: string,
  content: Buffer,
): Promise<Buffer | null> {
  try {
    return await transform(engine, name, content);
  } catch (err) {
    if (err instanceof ScanTreeError) throw new ScanTreeError(`${from}: ${err.message}`);
    throw err;
  }
}

/**
 * Largest file Trivy's (and zizmor's) tree takes. Rewriting a file means reading it whole,
 * and IaC files are small; anything bigger is left out and reported.
 */
export const MAX_TRIVY_FILE_BYTES = 2 * 1024 * 1024;

export type SkipReason = 'archive' | 'too_large';

export interface SkippedFile {
  /** Repo-relative path. */
  path: string;
  reason: SkipReason;
}

export interface ScanTreeReport {
  /** Files the engine did not get, so callers can say what went unscanned. */
  skipped: SkippedFile[];
}

/**
 * Compressed or archive content cannot be checked byte by byte (Trivy unpacks
 * plan snapshots and packaged Helm charts and would read whatever is inside),
 * so it never reaches Trivy's tree.
 */
export function isArchive(head: Buffer): boolean {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  return (
    starts(0x1f, 0x8b) || // gzip
    starts(0x50, 0x4b) || // zip (local header, empty, spanned)
    starts(0x42, 0x5a, 0x68) || // bzip2
    starts(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00) || // xz
    starts(0x28, 0xb5, 0x2f, 0xfd) || // zstd
    starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c) || // 7z
    head.subarray(257, 262).toString('latin1') === 'ustar' // tar
  );
}

/** Mirror `src` into the existing empty dir `dest` for `engine`. */
export async function buildScanTree(
  engine: ScanTreeEngine,
  src: string,
  dest: string,
  rel = '',
  report: ScanTreeReport = { skipped: [] },
): Promise<ScanTreeReport> {
  // Only Trivy's and zizmor's transforms look at content; the others go by name.
  const needsContent = engine === 'trivy' || engine === 'zizmor';
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (!admits(engine, relPath, entry.isDirectory())) continue;
    if (entry.isDirectory()) {
      await mkdir(to, { mode: 0o700 });
      await buildScanTree(engine, from, to, relPath, report);
      continue;
    }
    if (!entry.isFile()) continue; // symlinks, sockets, devices
    let content: Buffer | null = null;
    if (needsContent) {
      if ((await stat(from)).size > MAX_TRIVY_FILE_BYTES) {
        report.skipped.push({ path: relPath, reason: 'too_large' });
        continue;
      }
      content = await readFile(from);
      if (isArchive(content.subarray(0, 512))) {
        report.skipped.push({ path: relPath, reason: 'archive' });
        continue;
      }
    }
    const replaced =
      needsContent || EMPTIED_FILES[engine].has(entry.name)
        ? await transformOrThrow(engine, from, entry.name, content ?? Buffer.alloc(0))
        : null;
    if (replaced) {
      await writeFile(to, replaced, { mode: 0o600 });
      continue;
    }
    try {
      await link(from, to);
    } catch {
      await copyFile(from, to);
    }
  }
  return report;
}
