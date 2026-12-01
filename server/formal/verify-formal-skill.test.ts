/**
 * The verify-formal project skill is checked in at
 * .agent-hub/skills/verify-formal/SKILL.md and uploaded to the Hub by hand.
 * It points at formal/ for anything per-model, so adding or changing a model
 * never makes the live copy stale. These tests keep it that way.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { validateAndComposeSkill } from '../skill-write.js';
import { discoverModels } from './verify-formal.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const skillPath = path.join(repoRoot, '.agent-hub', 'skills', 'verify-formal', 'SKILL.md');
const skill = readFileSync(skillPath, 'utf8');
const { models } = discoverModels(path.join(repoRoot, 'formal'));

describe('verify-formal skill', () => {
  it('passes the project skill validator', () => {
    const res = validateAndComposeSkill({ content: skill }, { expectedSlug: 'verify-formal' });
    expect(res.ok, 'error' in res ? res.error : '').toBe(true);
  });

  it('points at the per-model sources of truth', () => {
    expect(existsSync(path.join(repoRoot, 'formal', 'README.md'))).toBe(true);
    for (const ref of [
      'formal/README.md',
      'formal/<model>/README.md',
      'formal/<model>/covers.json',
    ]) {
      expect(skill).toContain(ref);
    }
  });

  it('every model with covered files has the README the skill points at', () => {
    expect(models.length).toBeGreaterThan(0);
    for (const m of models.filter((m) => m.covers)) {
      expect(existsSync(path.join(repoRoot, 'formal', m.name, 'README.md')), m.name).toBe(true);
    }
  });

  it('does not duplicate per-model lists that change with each model', () => {
    for (const m of models) {
      if (m.name.startsWith('_')) continue;
      expect(skill, `names model ${m.name}`).not.toContain(m.name);
      for (const f of m.covers?.files ?? [])
        expect(skill, `lists covered file ${f}`).not.toContain(f);
    }
    expect(skill).not.toMatch(/server\/[\w/-]+-conformance\.test\.ts/);
  });

  it('only names npm scripts that exist', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const used = [...skill.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const s of used) expect(pkg.scripts, s).toHaveProperty([s]);
  });

  it('keeps the re-upload command', () => {
    expect(skill).toContain('ah-api.sh PUT /api/projects/agent-hub/skills/verify-formal');
  });
});
