/**
 * Code scanner (SAST): Opengrep over the exported repo tree, with only the
 * rule pack in `../rules/opengrep` (written for this repo; no registry rules,
 * nothing fetched). `scanner-exec.ts` runs it offline in a private mirror of
 * the tree with suppression comments and `.semgrepignore` switched off, so
 * the repo cannot hide a finding. False positives are dismissed on the
 * Security page instead.
 *
 * Fingerprints hash the file, the rule and the matched code exactly as
 * written (see `normalizeCode`), plus an occurrence index for identical
 * matches in one file, so a finding survives edits that only move it and
 * changes whenever its code does.
 */

import { createHash } from 'crypto';
import { open, readdir, realpath } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import config from '../../config.js';
import type { Severity } from '../types.js';
import type { ScanContext, ScanFindingInput, ScanRunResult, Scanner } from '../scan-types.js';
import { isInside, runScanner } from '../scanner-exec.js';
import { toolVersion, type ToolFailureReason } from '../tool-runner.js';

/** The bundled rule pack, the only config Opengrep gets. */
export const SAST_RULES_DIR = fileURLToPath(new URL('../rules/opengrep', import.meta.url));

/**
 * Paths not scanned: dependencies, build output, minified and generated
 * bundles, fixtures and tests. Opengrep matches a bare name at any depth (`tests` excludes
 * `a/tests/b.py`) and globs against the file name.
 */
export const SAST_EXCLUDES: readonly string[] = [
  'node_modules',
  'vendor',
  'dist',
  'build',
  '.next',
  'coverage',
  '*.min.js',
  '*.generated.*',
  '__fixtures__',
  'fixtures',
  '__mocks__',
  '__tests__',
  'test',
  'tests',
  'e2e',
  '*.test.*',
  '*.spec.*',
];

/** Secure development / change management: every code finding maps here. */
export const SOC2_CHANGE_MANAGEMENT = 'SOC2-CC8.1';

const CONTROL_ID = /^[A-Z][A-Z0-9]*(-[A-Za-z0-9.]+)+$/;
const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low'];
const MAX_SNIPPET_CHARS = 300;
/** Opengrep skips files over 1 MB by default; never read more than this for a match. */
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/** A code scan that failed for a reason other than a missing binary. */
export class SastScanError extends Error {
  constructor(
    readonly reason: ToolFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'SastScanError';
  }
}

interface Position {
  line?: number;
  col?: number;
  offset?: number;
}

/** The parts of one `results[]` entry of `opengrep scan --json` this module reads. */
export interface OpengrepResult {
  check_id?: string;
  path?: string;
  start?: Position;
  end?: Position;
  extra?: {
    message?: string;
    severity?: string;
    lines?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface OpengrepError {
  level?: string;
  type?: unknown;
  message?: string;
}

export interface OpengrepReport {
  results?: OpengrepResult[];
  errors?: OpengrepError[];
  /** `scanned`: every file the engine actually read, relative to the scan root. */
  paths?: { scanned?: unknown };
  version?: string;
}

/**
 * Opengrep prefixes a rule's id with the directories of its config file
 * (`tmp.rules.opengrep.js-eval-dynamic`). Rule ids in the pack never contain
 * a dot, so the id is the last segment.
 */
export function ruleIdFromCheckId(checkId: string): string {
  const dot = checkId.lastIndexOf('.');
  return dot === -1 ? checkId : checkId.slice(dot + 1);
}

/**
 * The matched code as it is hashed: exactly as written, with only CRLF and
 * CR line endings turned into LF (neither JS nor Python tells them apart).
 * Any other rewrite can merge different programs: whitespace separates
 * operators (`a + ++b` is not `a++ + b`), ends statements in JS (`return\nx`)
 * and decides block membership in Python. So reformatting a match gives it a
 * new identity, and a dismissed finding comes back for review, never the
 * other way round.
 */
export function normalizeCode(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function sastFingerprint(
  filePath: string,
  ruleId: string,
  matchedCode: string,
  occurrence: number,
): string {
  const code = normalizeCode(matchedCode);
  return createHash('sha256')
    .update(`${filePath}\0${ruleId}\0${code}\0${occurrence}`)
    .digest('hex');
}

/**
 * Opengrep runs in the tree on Linux and reports `/`-separated paths, maybe
 * with a leading `./`. Only that prefix is removed: a backslash is a legal
 * character in a file name there, so `a\b.ts` and `a/b.ts` stay apart.
 */
function normalizePath(file: string): string {
  return file.replace(/^(\.\/)+/, '');
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** The pack's severity, else Opengrep's own level. */
export function sastSeverity(
  metadata: Record<string, unknown>,
  level: string | undefined,
): Severity {
  const own = str(metadata.severity)?.toLowerCase();
  if (own && (SEVERITIES as readonly string[]).includes(own)) return own as Severity;
  switch (level?.toUpperCase()) {
    case 'CRITICAL':
      return 'critical';
    case 'ERROR':
    case 'HIGH':
      return 'high';
    case 'WARNING':
    case 'MEDIUM':
      return 'medium';
    case 'INFO':
    case 'LOW':
      return 'low';
    default:
      return 'unknown';
  }
}

function sastControls(metadata: Record<string, unknown>): string[] {
  const raw = Array.isArray(metadata.controls) ? metadata.controls : [];
  const ids = raw.filter((c): c is string => typeof c === 'string' && CONTROL_ID.test(c));
  if (!ids.includes(SOC2_CHANGE_MANAGEMENT)) ids.push(SOC2_CHANGE_MANAGEMENT);
  return ids;
}

function snippetLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const trimmed = line.trim();
  return trimmed.length > MAX_SNIPPET_CHARS ? `${trimmed.slice(0, MAX_SNIPPET_CHARS)}…` : trimmed;
}

/**
 * Reads source files of the export for match text. Only regular files that
 * resolve inside the export are read, so a symlink in it cannot point the
 * scanner at a file elsewhere on the host.
 */
class SourceReader {
  private cache = new Map<string, Buffer | null>();
  private rootReal: Promise<string | null>;

  constructor(private readonly root: string) {
    this.rootReal = realpath(root).catch(() => null);
  }

  async read(rel: string): Promise<Buffer | null> {
    if (this.cache.has(rel)) return this.cache.get(rel)!;
    const buf = await this.load(rel);
    this.cache.set(rel, buf);
    return buf;
  }

  private async load(rel: string): Promise<Buffer | null> {
    const rootReal = await this.rootReal;
    if (!rootReal || path.isAbsolute(rel)) return null;
    try {
      const real = await realpath(path.join(this.root, rel));
      if (!isInside(real, rootReal)) return null;
      const fh = await open(real, 'r');
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return null;
        return await fh.readFile();
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }
}

function sourceLine(buf: Buffer, line: number): string | undefined {
  const lines = buf.toString('utf8').split('\n');
  return lines[line - 1];
}

function matchedText(buf: Buffer | null, entry: OpengrepResult): string | undefined {
  const start = entry.start?.offset;
  const end = entry.end?.offset;
  if (!buf || typeof start !== 'number' || typeof end !== 'number') return undefined;
  if (start < 0 || end <= start || end > buf.length) return undefined;
  return buf.subarray(start, end).toString('utf8');
}

interface Mapped {
  finding: Omit<ScanFindingInput, 'fingerprint'> & { filePath: string };
  code: string;
  offset: number;
}

/**
 * Engine warnings that name a file: files Opengrep read only partly (a
 * syntax error, partial parsing, a per-file timeout or memory limit). An
 * error at level `error` (a rule that did not load, a fatal engine error) or
 * any error that names no file has unknown reach, so the whole report is
 * refused: findings from a partial scan would otherwise be marked fixed.
 */
export function warnedPathsOf(report: unknown): string[] {
  const errors = (report as OpengrepReport | null)?.errors;
  if (errors === undefined) return [];
  if (!Array.isArray(errors)) {
    throw new SastScanError('failed', 'opengrep report errors is not a list');
  }
  const paths = new Set<string>();
  const unscoped: string[] = [];
  for (const raw of errors as unknown[]) {
    const e = (raw && typeof raw === 'object' ? raw : {}) as OpengrepError & { path?: unknown };
    const type =
      typeof e.type === 'string' ? e.type : Array.isArray(e.type) ? String(e.type[0]) : 'error';
    const file = typeof e.path === 'string' && e.path ? normalizePath(e.path) : '';
    if (e.level === 'error' || !file) {
      unscoped.push(type);
      continue;
    }
    paths.add(file);
  }
  if (unscoped.length) {
    throw new SastScanError(
      'failed',
      `opengrep reported ${unscoped.length} error(s) that may affect the whole scan: ${[
        ...new Set(unscoped),
      ]
        .slice(0, 5)
        .join(', ')}`,
    );
  }
  return [...paths].sort();
}

/** The files the engine read, from the report's `paths.scanned`; without it coverage is unknown. */
export function scannedPathsOf(report: unknown): Set<string> {
  const scanned = (report as OpengrepReport | null)?.paths?.scanned;
  if (!Array.isArray(scanned) || scanned.some((p) => typeof p !== 'string')) {
    throw new SastScanError('failed', 'opengrep report does not list the scanned files');
  }
  return new Set((scanned as string[]).map(normalizePath));
}

/**
 * Files of the export the run is no evidence about: every file the engine
 * did not report as scanned (its size limit, binary detection, a file the
 * scan tree did not hand over, an exclude) plus every file it warned about.
 * Coverage comes from what the engine read, not from a list of known ways
 * to skip a file, so a new skip reason cannot turn into a false "fixed".
 * Over-reporting is safe: it only keeps open findings open.
 */
export function incompletePathsOf(report: unknown, exportFiles: Iterable<string>): string[] {
  const scanned = scannedPathsOf(report);
  const out = new Set(warnedPathsOf(report));
  for (const file of exportFiles) if (!scanned.has(file)) out.add(file);
  return [...out].sort();
}

/** Most files listed from an export; past this coverage is unknown and the run fails. */
const MAX_EXPORT_FILES = 1_000_000;

/** Regular files of the export, repo-relative with `/`. Symlinks are not followed. */
export async function listExportFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile()) {
        files.push(childRel);
        if (files.length > MAX_EXPORT_FILES) {
          throw new SastScanError('failed', `repo export has more than ${MAX_EXPORT_FILES} files`);
        }
      }
    }
  };
  await walk(root, '');
  return files;
}

/**
 * Map an `opengrep scan --json` report to findings. `workdir` is the scanned
 * export: the matched code (the fingerprint's input) and the snippet line are
 * read from it by the engine's byte offsets. A result whose code cannot be
 * read there refuses the report: hashing anything else (Opengrep's printed
 * lines) would give the same finding another identity. Reports
 * {@link warnedPathsOf} refuses are refused here too.
 */
export interface MapOpengrepOptions {
  /**
   * Where the snippet comes from: the whole source line (default) or only
   * the matched span, for rule packs whose lines can carry other values
   * (a flow-style YAML mapping holds a whole service on one line).
   */
  snippetFrom?: 'line' | 'match';
}

export async function mapOpengrepReport(
  report: unknown,
  workdir: string,
  opts: MapOpengrepOptions = {},
): Promise<ScanFindingInput[]> {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new SastScanError('failed', 'opengrep report is not a JSON object');
  }
  const { results } = report as OpengrepReport;
  if (!Array.isArray(results)) {
    throw new SastScanError('failed', 'opengrep report has no results list');
  }
  warnedPathsOf(report);

  const reader = new SourceReader(workdir);
  const mapped: Mapped[] = [];
  for (const raw of results as unknown[]) {
    if (!raw || typeof raw !== 'object') {
      throw new SastScanError('failed', 'opengrep report has a result that is not an object');
    }
    const entry = raw as OpengrepResult;
    const checkId = str(entry.check_id);
    const filePath = str(entry.path) ? normalizePath(entry.path!) : '';
    if (!checkId || !filePath) {
      throw new SastScanError('failed', 'opengrep result has no rule id or path');
    }
    const ruleId = ruleIdFromCheckId(checkId);
    const metadata = (entry.extra?.metadata ?? {}) as Record<string, unknown>;
    const line =
      typeof entry.start?.line === 'number' && entry.start.line > 0 ? entry.start.line : undefined;
    const buf = await reader.read(filePath);
    const code = matchedText(buf, entry);
    if (code === undefined) {
      throw new SastScanError('failed', 'opengrep result points at code the export does not hold');
    }
    const lineText = buf && line !== undefined ? sourceLine(buf, line) : undefined;
    const snippet = snippetLine(opts.snippetFrom === 'match' ? code : (lineText ?? code));

    const label = str(metadata.title) ?? ruleId;
    const message = str(entry.extra?.message) ?? `opengrep rule ${ruleId} matched`;
    const cwe = str(metadata.cwe);
    const fix = str(metadata.fix);
    const description = [message, cwe ? `(${cwe})` : '', fix ? `Fix: ${fix}` : '']
      .filter(Boolean)
      .join(' ');

    mapped.push({
      finding: {
        ruleId,
        severity: sastSeverity(metadata, entry.extra?.severity),
        title: `${label} in ${filePath}`,
        description,
        filePath,
        ...(line !== undefined ? { line } : {}),
        controls: sastControls(metadata),
        ...(snippet ? { snippet } : {}),
      },
      code: normalizeCode(code),
      offset: entry.start?.offset ?? (line ?? 0) * 1e6,
    });
  }

  // Identical matches in one file are told apart by their order in it.
  mapped.sort((a, b) => a.offset - b.offset);
  const seen = new Map<string, number>();
  const byFingerprint = new Map<string, ScanFindingInput>();
  for (const m of mapped) {
    const { filePath, ruleId } = m.finding;
    const identity = JSON.stringify([filePath, ruleId, m.code]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    const fingerprint = sastFingerprint(filePath, ruleId, m.code, occurrence);
    // Two results for the same span (overlapping patterns) are one finding.
    if (!byFingerprint.has(fingerprint))
      byFingerprint.set(fingerprint, { ...m.finding, fingerprint });
  }
  return [...byFingerprint.values()].sort(
    (a, b) =>
      (a.filePath ?? '').localeCompare(b.filePath ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.ruleId.localeCompare(b.ruleId),
  );
}

export interface SastScannerOptions {
  /** Binary override; defaults to `config.opengrepBin`. */
  bin?: string;
  /** Rule pack override (tests); defaults to {@link SAST_RULES_DIR}. */
  rulesDir?: string;
  timeoutMs?: number;
}

export function createSastScanner(opts: SastScannerOptions = {}): Scanner {
  return {
    category: 'code',
    scanner: 'opengrep',
    async run(ctx: ScanContext): Promise<ScanRunResult> {
      const workdir = ctx.workdir;
      if (!workdir) return { findings: [], unavailable: 'no repo export to scan' };
      const bin = opts.bin ?? config.opengrepBin;
      const result = await runScanner<unknown>({
        engine: 'opengrep',
        bin,
        target: workdir,
        rulesPaths: [opts.rulesDir ?? SAST_RULES_DIR],
        excludes: [...SAST_EXCLUDES],
        timeoutMs: opts.timeoutMs,
        signal: ctx.signal,
      });
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          return { findings: [], unavailable: 'opengrep not installed' };
        }
        throw new SastScanError(result.reason, result.message);
      }
      const findings = await mapOpengrepReport(result.json, workdir);
      const incomplete = incompletePathsOf(result.json, await listExportFiles(workdir));
      const version = await toolVersion(bin, ['--version']);
      return {
        findings,
        ...(incomplete.length ? { incompletePaths: incomplete } : {}),
        ...(version ? { toolVersion: version } : {}),
      };
    },
  };
}
