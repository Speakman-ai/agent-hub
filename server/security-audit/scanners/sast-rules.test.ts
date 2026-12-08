/**
 * Static checks on the bundled Opengrep rule pack: every rule carries the
 * metadata the SAST scanner maps into findings, and has positive and
 * negative cases in its test file. The cases themselves run against the
 * real engine in `sast.realengine.test.ts`.
 */
import '../../test/setup.js';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { SAST_RULES_DIR, SOC2_CHANGE_MANAGEMENT } from './sast.js';

interface Rule {
  id?: unknown;
  'pattern-sanitizers'?: Array<Record<string, unknown>>;
  languages?: unknown;
  severity?: unknown;
  message?: unknown;
  metadata?: Record<string, unknown>;
}

const TESTS_DIR = path.join(SAST_RULES_DIR, 'tests');
const ruleFiles = readdirSync(SAST_RULES_DIR).filter((f) => /\.ya?ml$/.test(f));
const testFiles = readdirSync(TESTS_DIR);

function rulesOf(file: string): Rule[] {
  const doc = parse(readFileSync(path.join(SAST_RULES_DIR, file), 'utf8')) as { rules?: Rule[] };
  return doc.rules ?? [];
}

const LANGUAGE_EXT: Record<string, string[]> = {
  javascript: ['.js', '.ts'],
  typescript: ['.ts', '.js'],
  python: ['.py'],
};

describe('opengrep rule pack', () => {
  it('has rules for every required class in JS/TS and Python', () => {
    const ids = ruleFiles.flatMap(rulesOf).map((r) => String(r.id));
    expect(ids.length).toBeGreaterThanOrEqual(22);
    for (const stem of [
      'command-injection',
      'code-eval',
      'sql-injection',
      'ssrf',
      'path-traversal',
      'insecure-deserialization',
      'tls-verification-disabled',
      'jwt',
      'weak-password-hash',
      'cors',
      'hardcoded-crypto-key',
    ]) {
      const rules = rulesOf(`${stem}.yaml`);
      const langs = new Set(rules.flatMap((r) => r.languages as string[]));
      expect(langs, stem).toContain('typescript');
      expect(langs, stem).toContain('python');
    }
  });

  it.each(ruleFiles)('%s states the rules are original to this repo', (file) => {
    const head = readFileSync(path.join(SAST_RULES_DIR, file), 'utf8').split('\n')[0];
    expect(head).toMatch(/^# Original rules written for Agent Hub/);
  });

  it.each(ruleFiles)(
    '%s: every rule has id, languages, severity, CWE, fix and controls',
    (file) => {
      const rules = rulesOf(file);
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        const where = `${file}: ${String(rule.id)}`;
        // Opengrep prefixes ids with the config path; the scanner takes the last dot segment.
        expect(rule.id, where).toMatch(/^[a-z0-9-]+$/);
        expect(Array.isArray(rule.languages) && rule.languages.length > 0, where).toBe(true);
        expect(['ERROR', 'WARNING', 'INFO'], where).toContain(rule.severity);
        expect(typeof rule.message === 'string' && rule.message.length > 20, where).toBe(true);
        const meta = rule.metadata ?? {};
        expect(meta.cwe, where).toMatch(/^CWE-\d+$/);
        expect(['critical', 'high', 'medium', 'low'], where).toContain(meta.severity);
        expect(typeof meta.fix === 'string' && meta.fix.length > 10, where).toBe(true);
        expect(typeof meta.title === 'string' && meta.title.length > 0, where).toBe(true);
        expect(meta.controls, where).toContain(SOC2_CHANGE_MANAGEMENT);
        for (const c of meta.controls as string[])
          expect(c, where).toMatch(/^[A-Z0-9]+(-[\w.]+)+$/);
      }
    },
  );

  it.each(ruleFiles)('%s: every sanitizer clears only its own result (exact: true)', (file) => {
    // Non-exact sanitizers also clear every subexpression inside the call, so
    // Number(db.exec(req.body.sql)) would hide the query that runs first.
    for (const rule of rulesOf(file)) {
      for (const sanitizer of rule['pattern-sanitizers'] ?? []) {
        expect(sanitizer.exact, `${String(rule.id)}: ${JSON.stringify(sanitizer)}`).toBe(true);
      }
    }
  });

  it('has unique rule ids', () => {
    const ids = ruleFiles.flatMap(rulesOf).map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(ruleFiles)('%s: every rule has a positive and a negative test case', (file) => {
    const stem = file.replace(/\.ya?ml$/, '');
    const targets = testFiles.filter((t) => t.startsWith(`${stem}.`));
    expect(targets.length, file).toBeGreaterThan(0);
    for (const rule of rulesOf(file)) {
      const exts = (rule.languages as string[]).flatMap((l) => LANGUAGE_EXT[l] ?? []);
      const text = targets
        .filter((t) => exts.includes(path.extname(t)))
        .map((t) => readFileSync(path.join(TESTS_DIR, t), 'utf8'))
        .join('\n');
      const id = String(rule.id);
      const annotated = (kind: string) =>
        new RegExp(`(//|#) ${kind}: ([\\w-]+, )*${id}\\b`).test(text);
      expect(annotated('ruleid'), `${id} has no ruleid: case`).toBe(true);
      expect(annotated('ok'), `${id} has no ok: case`).toBe(true);
    }
  });
});
