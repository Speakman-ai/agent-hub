/**
 * The "When unattended" sections of the setup skills: only an unattended run
 * uses them, they cover the points where the walkthrough asks, and they name
 * reasons the setup record accepts.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { SETUP_AGENT_STOP_REASONS } from '../shared/utils/setupRecord.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'default-skills');
const HEADING = '\n## When unattended\n';

/** Points where each walkthrough asks or waits, by the row that decides them. */
const POINTS = {
  'finalize-setup': [
    'Step 2, existing config',
    'Step 3, monorepo',
    'Step 4, pipeline',
    'Step 4, custom jobs',
    'CI replacement mode',
    'Step 5, env vars and secrets',
    'Step 6, confirm',
    'Steps 9 and 10',
  ],
  'dev-server-setup': [
    'Start command',
    'Existing config',
    'Monorepo and `cwd`',
    'Build command',
    'Seed command',
    'Ports and labels',
    'Health path',
    'Env or secret',
    'Loosening hosts or origins',
    'A ready preview needs a restart',
    'Giving up on a fix',
  ],
  'qa-setup': [
    'Step 1, does QA apply',
    'Step 2, environment',
    'Step 3, existing dump',
    'Step 4, roles',
    'Step 4, passwords',
    'Step 5, main screens',
    'Step 7, turn QA on',
  ],
  'rum-setup': [
    'Step 1, target file',
    'Step 1, already instrumented',
    'Step 2, which recorder',
    'Step 2, masking',
    'Step 3, CSP',
    'Step 4, verify',
    'Step 4, commit',
    'Finalize, close-card',
  ],
};

describe.each(Object.entries(POINTS))('%s', (id, points) => {
  const skill = readFileSync(path.join(DIR, id, 'SKILL.md'), 'utf8');
  const [guided, unattended] = skill.split(HEADING) as [string, string];

  it('keeps unattended rules in one section that says when it applies', () => {
    expect(skill.split(HEADING)).toHaveLength(2);
    expect(guided).not.toMatch(/unattended/i);
    expect(guided).toContain('agenthub:ask');
    const intro = unattended.replace(/\s+/g, ' ');
    expect(intro).toContain('Applies only when the first message of the session says');
    expect(intro).toContain('In every other session ignore this section and ask');
  });

  it('decides every point the walkthrough asks about', () => {
    const rows = unattended.split('\n').filter((line) => line.startsWith('| '));
    for (const point of points) {
      expect(
        rows.some((row) => row.startsWith(`| ${point}`)),
        point,
      ).toBe(true);
    }
  });

  it('stops only with reasons the record accepts', () => {
    const named = [...unattended.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map(([, code]) => code!);
    const other = ['no_qa_agent', 'browser_tools_off', 'ci_config_invalid'];
    const reasons = named.filter((code) => !other.includes(code));
    expect(reasons.length).toBeGreaterThan(0);
    for (const code of reasons) expect(SETUP_AGENT_STOP_REASONS).toHaveProperty(code);
  });
});
