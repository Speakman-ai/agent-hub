/**
 * docker-compose scanner: Opengrep with the rule pack in
 * `../rules/opengrep-compose` (written for this repo, like the SAST pack)
 * over compose files only (`compose*.yml`, `docker-compose*.yaml`, ...).
 * Trivy has no compose scanner and no maintained OSS engine exists for it, so
 * the proven engine is Opengrep and the rules are ours. It runs through the
 * same path as the SAST scan (offline, `nosemgrep` and `.semgrepignore`
 * switched off), as category `iac` and scanner `opengrep-compose`, so its
 * fixed sweep is independent of both the SAST and the Trivy runs.
 *
 * Fingerprints follow the SAST scanner (file, rule, matched YAML, occurrence)
 * except for literal secrets in `environment:`, which hash the variable name
 * instead of the value and whose snippet is masked. Snippets are the matched
 * span, never the whole line, so no finding carries a value it did not match
 * (a flow-style service on one line holds every key at once).
 *
 * The engine choice (Opengrep with rules written here, since Trivy has no
 * compose scanner and no maintained OSS engine exists) is the epic's locked
 * spec decision `compose-gha-engine`.
 */

import { fileURLToPath } from 'url';
import config from '../../config.js';
import type { ScanContext, ScanFindingInput, ScanRunResult, Scanner } from '../scan-types.js';
import { runScanner } from '../scanner-exec.js';
import { toolVersion } from '../tool-runner.js';
import {
  SastScanError,
  incompletePathsOf,
  listExportFiles,
  mapOpengrepReport,
  sastFingerprint,
} from './sast.js';

/** The bundled compose rule pack, the only config Opengrep gets for this scan. */
export const COMPOSE_RULES_DIR = fileURLToPath(
  new URL('../rules/opengrep-compose', import.meta.url),
);

/** Compose file names Opengrep is given (`--include`, matched at any depth). */
export const COMPOSE_INCLUDES: readonly string[] = [
  'compose*.yml',
  'compose*.yaml',
  'docker-compose*.yml',
  'docker-compose*.yaml',
];

/** Directories whose compose files are not the project's own. */
export const COMPOSE_EXCLUDES: readonly string[] = [
  'node_modules',
  'vendor',
  '__fixtures__',
  'fixtures',
  'testdata',
];

/** Rule whose match holds a secret value: hashed by name, snippet masked. */
export const COMPOSE_SECRET_RULE = 'compose-environment-secret';

const COMPOSE_NAME_RE = /^(docker-)?compose[^/]*\.ya?ml$/;

/** Whether the export file at `relPath` is one the compose scan reads. */
export function isComposePath(relPath: string): boolean {
  const parts = relPath.split('/');
  const name = parts[parts.length - 1]!;
  if (!COMPOSE_NAME_RE.test(name)) return false;
  return !parts.slice(0, -1).some((dir) => COMPOSE_EXCLUDES.includes(dir));
}

const ENV_KEY_RE = /^\s*(?:-\s*)?["']?([A-Za-z0-9_.-]+)["']?\s*[:=]/;

/** The variable name of an `environment:` entry, from its matched span. */
export function environmentKey(line: string): string | null {
  return ENV_KEY_RE.exec(line)?.[1] ?? null;
}

/**
 * Re-key literal-secret findings by variable name and mask their snippet;
 * every other finding is returned as is.
 */
export function redactComposeSecrets(findings: ScanFindingInput[]): ScanFindingInput[] {
  const seen = new Map<string, number>();
  return findings.map((f) => {
    if (f.ruleId !== COMPOSE_SECRET_RULE) return f;
    const key = environmentKey(f.snippet ?? '');
    if (!key) {
      throw new SastScanError('failed', 'compose secret finding has no variable name');
    }
    const identity = JSON.stringify([f.filePath, key]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    return {
      ...f,
      fingerprint: sastFingerprint(f.filePath ?? '', f.ruleId, `env:${key}`, occurrence),
      snippet: `${key}=****`,
    };
  });
}

export interface ComposeScannerOptions {
  /** Binary override; defaults to `config.opengrepBin`. */
  bin?: string;
  /** Rule pack override (tests); defaults to {@link COMPOSE_RULES_DIR}. */
  rulesDir?: string;
  timeoutMs?: number;
}

export function createComposeScanner(opts: ComposeScannerOptions = {}): Scanner {
  return {
    category: 'iac',
    scanner: 'opengrep-compose',
    async run(ctx: ScanContext): Promise<ScanRunResult> {
      const workdir = ctx.workdir;
      if (!workdir) return { findings: [], unavailable: 'no repo export to scan' };
      const bin = opts.bin ?? config.opengrepBin;
      const result = await runScanner<unknown>({
        engine: 'opengrep',
        bin,
        target: workdir,
        rulesPaths: [opts.rulesDir ?? COMPOSE_RULES_DIR],
        includes: [...COMPOSE_INCLUDES],
        excludes: [...COMPOSE_EXCLUDES],
        timeoutMs: opts.timeoutMs,
        signal: ctx.signal,
      });
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          return { findings: [], unavailable: 'opengrep not installed' };
        }
        throw new SastScanError(result.reason, result.message);
      }
      // Snippets are the matched span only: a flow-style line can hold a
      // secret next to the match.
      const findings = redactComposeSecrets(
        await mapOpengrepReport(result.json, workdir, { snippetFrom: 'match' }),
      );
      const composeFiles = (await listExportFiles(workdir)).filter(isComposePath);
      const incomplete = incompletePathsOf(result.json, composeFiles);
      const version = await toolVersion(bin, ['--version']);
      return {
        findings,
        ...(incomplete.length ? { incompletePaths: incomplete } : {}),
        ...(version ? { toolVersion: version } : {}),
      };
    },
  };
}
