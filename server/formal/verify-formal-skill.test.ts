/**
 * The verify-formal project skill is checked in at
 * .agent-hub/skills/verify-formal/SKILL.md. Keep it loadable by the skills
 * write API and in step with the models it documents.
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

describe('verify-formal skill', () => {
  it('passes the project skill validator', () => {
    const res = validateAndComposeSkill({ content: skill }, { expectedSlug: 'verify-formal' });
    expect(res.ok, 'error' in res ? res.error : '').toBe(true);
  });

  const { models } = discoverModels(path.join(repoRoot, 'formal'));

  it('names every formal model', () => {
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(skill).toContain(`\`${m.name}\``);
  });

  it('lists every covered file', () => {
    for (const m of models) {
      for (const f of m.covers?.files ?? []) expect(skill, `${m.name}: ${f}`).toContain(f);
    }
  });

  it('points at conformance tests that exist', () => {
    const tests = [...skill.matchAll(/`(server\/[\w-]+-conformance\.test\.ts)`/g)].map((m) => m[1]);
    expect(tests.length).toBeGreaterThan(0);
    for (const t of tests) expect(existsSync(path.join(repoRoot, t)), t).toBe(true);
  });
});
