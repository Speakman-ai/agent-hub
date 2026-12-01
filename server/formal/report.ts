/**
 * The machine-readable report `verify:formal --report` prints for Finalize.
 *
 * One line, `::formal-verify-report::<json>`, after the human summary. The
 * human output is unchanged; the line only appears with `--report`. Finalize
 * finds it in a failed step's log (server/formal/finalize-trace.ts) and renders
 * the counterexample. The bundled formal-verification skill's runner prints the
 * same line (formal-lib.mjs), documented in its references/trace-format.md.
 */

import type { TlcResult } from './tlc-output.js';

export const FORMAL_REPORT_MARKER = '::formal-verify-report::';
export const FORMAL_REPORT_SCHEMA = 1;

export interface FormalRunRecord {
  model: string;
  config: string;
  spec: string;
  expectFail: boolean;
  expectedViolation?: string;
  ok: boolean;
  message: string;
  seconds: number;
  /** Plain-words sentence per rule named in this run, from the spec's comments. */
  descriptions?: Record<string, string>;
  result: Omit<TlcResult, 'ending'> & Partial<Pick<TlcResult, 'ending'>>;
}

export interface FormalReport {
  schema: number;
  tlcVersion: string;
  ok: boolean;
  problems: string[];
  runs: FormalRunRecord[];
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The plain-words sentence for a rule, from a comment in the spec:
 *
 *   \* InFlightWithinCap: every scope holds at most its cap of In Progress
 *   \* and Review cards.
 *   InFlightWithinCap == ...
 *
 * The comment starts with `\* <Name>:`; following `\*` lines continue it until
 * a blank comment line or a line that is not a `\*` comment.
 */
export function parseRuleDescription(specText: string, name: string): string | undefined {
  if (!NAME_RE.test(name)) return undefined;
  const lines = specText.split(/\r?\n/);
  const start = new RegExp(`^\\s*\\\\\\*\\s*${name}:\\s*(\\S.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = start.exec(lines[i]);
    if (!m) continue;
    const parts = [m[1].trim()];
    for (let j = i + 1; j < lines.length; j++) {
      const cont = /^\s*\\\*\s*(.*)$/.exec(lines[j]);
      if (!cont || cont[1].trim() === '') break;
      parts.push(cont[1].trim());
    }
    return parts.join(' ');
  }
  return undefined;
}

/** Descriptions for the rules a run names: the one TLC reported and the one the config expects. */
export function ruleDescriptions(
  specText: string,
  names: Array<string | undefined>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const name of names) {
    if (!name || out[name]) continue;
    const d = parseRuleDescription(specText, name);
    if (d) out[name] = d;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function formatReportLine(report: FormalReport): string {
  return `${FORMAL_REPORT_MARKER}${JSON.stringify(report)}`;
}
