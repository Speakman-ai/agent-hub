/**
 * GitHub Actions workflow scanner: zizmor over the workflow files of the
 * exported repo (`.github/workflows/*.yml` and `*.yaml`). `scanner-exec.ts`
 * runs it offline (no GitHub API lookups, no online audits) in a private
 * tree holding only those files, with zizmor's config loading and ignore
 * comments switched off and `zizmor: ignore` comments rewritten, so the repo
 * cannot hide a finding. Category `iac`, scanner `zizmor`: its runs and fixed
 * sweep are independent of Trivy's.
 *
 * Kept: the audits for the four workflow risks the scan is about (privileged
 * triggers running pull request code, template injection from event data,
 * actions not pinned to a commit SHA, over-broad token permissions) from
 * medium severity up, every other audit from high up.
 *
 * Fingerprints hash the file, the audit and the flagged YAML exactly as
 * written, plus an occurrence index for identical spans, so a finding
 * survives lines moving above it.
 */

import { createHash } from 'crypto';
import { readdir } from 'fs/promises';
import path from 'path';
import config from '../../config.js';
import type { Severity } from '../types.js';
import type { ScanContext, ScanFindingInput, ScanRunResult, Scanner } from '../scan-types.js';
import { runScanner } from '../scanner-exec.js';
import { WORKFLOWS_DIR, isWorkflowPath } from '../scan-tree.js';
import { toolVersion, type ToolFailureReason } from '../tool-runner.js';
import { SOC2_CHANGE_MANAGEMENT } from './sast.js';

/** Lowest severity kept for audits outside {@link ZIZMOR_KEY_AUDITS}. */
export const ACTIONS_SEVERITY_FLOOR: Severity = 'high';
/** Lowest severity kept for the key audits (a job with no `permissions:` is medium). */
export const ACTIONS_KEY_SEVERITY_FLOOR: Severity = 'medium';

export interface KeyAudit {
  title: string;
  fix: string;
}

const UNSAFE_CHECKOUT: KeyAudit = {
  title: 'Pull request code checked out in a privileged workflow',
  fix: 'Remove allow-unsafe-pr-checkout and do not check out the pull request head in a pull_request_target or workflow_run job.',
};

/** zizmor audit ids for the workflow risks the scan must cover. */
export const ZIZMOR_KEY_AUDITS: Readonly<Record<string, KeyAudit>> = {
  'dangerous-triggers': {
    title: 'Privileged trigger (pull_request_target, workflow_run, issue_comment)',
    fix: 'Use pull_request or workflow_call instead; if the trigger must stay, never check out or run code from the pull request in it.',
  },
  // The pinned release reports its checkout audit as `unsafe-checkout`; its
  // docs name it `dangerous-checkout`. Both ids are kept.
  'unsafe-checkout': UNSAFE_CHECKOUT,
  'dangerous-checkout': UNSAFE_CHECKOUT,
  'template-injection': {
    title: 'Script injection from workflow expression',
    fix: 'Pass the value through an env: variable and reference it as "$VAR" in the script instead of expanding ${{ }} inside run:.',
  },
  'unpinned-uses': {
    title: 'Action not pinned to a commit SHA',
    fix: 'Pin the action to a full 40-character commit SHA (keep the version in a trailing comment).',
  },
  'excessive-permissions': {
    title: 'Over-broad GITHUB_TOKEN permissions',
    fix: 'Set a top-level permissions: {} (or contents: read) and grant each job only the scopes it needs; never use write-all.',
  },
};

const SEVERITY_RANK: Record<Severity, number> = {
  unknown: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const MAX_SNIPPET_CHARS = 300;

/** A workflow scan that failed for a reason other than a missing binary. */
export class ActionsScanError extends Error {
  constructor(
    readonly reason: ToolFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'ActionsScanError';
  }
}

interface ZizmorPoint {
  row?: number;
  column?: number;
}

/** One `locations[]` entry of zizmor's `json-v1` output, the parts read here. */
export interface ZizmorLocation {
  symbolic?: {
    key?: { Local?: { verbatim_path?: string } } & Record<string, unknown>;
    annotation?: string;
    kind?: string;
  };
  concrete?: {
    location?: { start_point?: ZizmorPoint; end_point?: ZizmorPoint };
    feature?: string;
  };
}

/** One finding of zizmor's `json-v1` output. */
export interface ZizmorFinding {
  ident?: string;
  desc?: string;
  url?: string;
  determinations?: { confidence?: string; severity?: string; persona?: string };
  locations?: ZizmorLocation[];
  ignored?: boolean;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function zizmorSeverity(level: string | undefined): Severity {
  switch (level?.toLowerCase()) {
    case 'high':
      return 'high';
    case 'medium':
      return 'medium';
    case 'low':
    case 'informational':
      return 'low';
    default:
      return 'unknown';
  }
}

function normalizePath(file: string): string {
  return file.replace(/^(\.\/)+/, '');
}

/**
 * zizmor runs in the tree on `.`, so paths are repo-relative. Anything else
 * (an absolute path, a climb out, a remote input) is not a repo file.
 */
function repoPath(loc: ZizmorLocation): string {
  const raw = str(loc.symbolic?.key?.Local?.verbatim_path);
  if (!raw) throw new ActionsScanError('failed', 'zizmor finding is not in a local file');
  const rel = normalizePath(raw);
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
    throw new ActionsScanError('failed', 'zizmor finding path is not inside the repo');
  }
  return rel;
}

export function actionsFingerprint(
  filePath: string,
  ruleId: string,
  anchor: string,
  occurrence: number,
): string {
  return createHash('sha256')
    .update(`${filePath}\0${ruleId}\0${anchor}\0${occurrence}`)
    .digest('hex');
}

function snippetOf(feature: string): string | undefined {
  const line = feature.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_SNIPPET_CHARS ? `${trimmed.slice(0, MAX_SNIPPET_CHARS)}…` : trimmed;
}

/** Whether a finding of `ident` at `severity` is kept. */
export function keepsZizmorFinding(ident: string, severity: Severity): boolean {
  const floor = ident in ZIZMOR_KEY_AUDITS ? ACTIONS_KEY_SEVERITY_FLOOR : ACTIONS_SEVERITY_FLOOR;
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[floor];
}

interface Mapped {
  finding: Omit<ScanFindingInput, 'fingerprint'> & { filePath: string };
  anchor: string;
}

/** Map zizmor `--format json-v1` output (a list of findings) to scan findings. */
export function mapZizmorReport(report: unknown): ScanFindingInput[] {
  if (!Array.isArray(report)) throw new ActionsScanError('failed', 'zizmor report is not a list');
  const mapped: Mapped[] = [];
  for (const raw of report as unknown[]) {
    if (!raw || typeof raw !== 'object') {
      throw new ActionsScanError('failed', 'zizmor finding is not an object');
    }
    const f = raw as ZizmorFinding;
    const ruleId = str(f.ident);
    if (!ruleId) throw new ActionsScanError('failed', 'zizmor finding has no audit id');
    const severity = zizmorSeverity(f.determinations?.severity);
    if (!keepsZizmorFinding(ruleId, severity)) continue;
    const locations = Array.isArray(f.locations) ? f.locations : [];
    const primary = locations.find((l) => l?.symbolic?.kind === 'Primary') ?? locations[0];
    if (!primary) throw new ActionsScanError('failed', `zizmor finding ${ruleId} has no location`);
    const filePath = repoPath(primary);
    const row = primary.concrete?.location?.start_point?.row;
    const line = typeof row === 'number' && row >= 0 ? row + 1 : undefined;
    const feature = (primary.concrete?.feature ?? '').replace(/\r\n?/g, '\n');
    const annotation = str(primary.symbolic?.annotation);

    const key = ZIZMOR_KEY_AUDITS[ruleId];
    const desc = str(f.desc);
    const url = str(f.url);
    const confidence = str(f.determinations?.confidence);
    const description = [
      desc ? `${desc.charAt(0).toUpperCase()}${desc.slice(1)}` : `zizmor audit ${ruleId}`,
      annotation ? `: ${annotation}.` : '.',
      line !== undefined ? ` (line ${line})` : '',
      confidence ? ` Confidence: ${confidence.toLowerCase()}.` : '',
      key ? ` Fix: ${key.fix}` : '',
      url ? ` See ${url}` : '',
    ].join('');
    const snippet = snippetOf(feature);

    mapped.push({
      finding: {
        ruleId,
        severity,
        title: `${key?.title ?? desc ?? `zizmor audit ${ruleId}`} in ${filePath}`,
        description,
        filePath,
        ...(line !== undefined ? { line } : {}),
        controls: [SOC2_CHANGE_MANAGEMENT],
        ...(snippet ? { snippet } : {}),
      },
      anchor: feature || annotation || '',
    });
  }

  // Identical spans in one file (two equal steps) are told apart by order.
  mapped.sort(
    (a, b) =>
      a.finding.filePath.localeCompare(b.finding.filePath) ||
      (a.finding.line ?? 0) - (b.finding.line ?? 0),
  );
  const seen = new Map<string, number>();
  const byFingerprint = new Map<string, ScanFindingInput>();
  for (const m of mapped) {
    const { filePath, ruleId } = m.finding;
    const identity = JSON.stringify([filePath, ruleId, m.anchor]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    const fingerprint = actionsFingerprint(filePath, ruleId, m.anchor, occurrence);
    byFingerprint.set(fingerprint, { ...m.finding, fingerprint });
  }
  return [...byFingerprint.values()].sort(
    (a, b) =>
      (a.filePath ?? '').localeCompare(b.filePath ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.ruleId.localeCompare(b.ruleId),
  );
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Workflows zizmor finished auditing, from its `completed <path>` log lines.
 * A file it could not parse is only warned about without its path, so
 * coverage is what it says it completed, never what it was given.
 */
export function completedPathsOf(stderr: string): Set<string> {
  const done = new Set<string>();
  for (const m of stderr.replace(ANSI_RE, '').matchAll(/\bcompleted (.+?)\s*$/gm)) {
    done.add(normalizePath(m[1]!));
  }
  return done;
}

/** Workflow files of the export, repo-relative. Symlinks are not followed. */
export async function listWorkflowFiles(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(path.join(root, WORKFLOWS_DIR), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile())
    .map((e) => `${WORKFLOWS_DIR}/${e.name}`)
    .filter(isWorkflowPath)
    .sort();
}

export interface ActionsScannerOptions {
  /** Binary override; defaults to `config.zizmorBin`. */
  bin?: string;
  timeoutMs?: number;
}

export function createActionsScanner(opts: ActionsScannerOptions = {}): Scanner {
  return {
    category: 'iac',
    scanner: 'zizmor',
    async run(ctx: ScanContext): Promise<ScanRunResult> {
      const workdir = ctx.workdir;
      if (!workdir) return { findings: [], unavailable: 'no repo export to scan' };
      const bin = opts.bin ?? config.zizmorBin;
      const workflows = await listWorkflowFiles(workdir);
      const version = await toolVersion(bin, ['--version']);
      if (workflows.length === 0) {
        // zizmor refuses to run on no input; with no workflows there is
        // nothing to find, as long as the engine is here at all.
        if (!version) return { findings: [], unavailable: 'zizmor not installed' };
        return { findings: [], toolVersion: version };
      }
      const result = await runScanner<unknown>({
        engine: 'zizmor',
        bin,
        target: workdir,
        timeoutMs: opts.timeoutMs,
        signal: ctx.signal,
      });
      let findings: ScanFindingInput[];
      let completed: Set<string>;
      if (result.ok) {
        findings = mapZizmorReport(result.json);
        completed = completedPathsOf(result.stderr);
        for (const f of findings) if (f.filePath) completed.add(f.filePath);
      } else if (result.reason === 'unavailable') {
        return { findings: [], unavailable: 'zizmor not installed' };
      } else if (result.reason === 'failed' && /no inputs collected/.test(result.message)) {
        // Every workflow failed to parse (or was too large to hand over).
        findings = [];
        completed = new Set();
      } else {
        throw new ActionsScanError(result.reason, result.message);
      }
      const incomplete = workflows.filter((w) => !completed.has(w));
      return {
        findings,
        ...(incomplete.length ? { incompletePaths: incomplete } : {}),
        ...(version ? { toolVersion: version } : {}),
      };
    },
  };
}
