/**
 * The bundled `qa-setup` skill against the code it drives: its examples must be
 * accepted by the routes, and the feature map it shows must parse.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { parseFeatureMap } from './feature-map.js';
import {
  CompleteQaSetupRequestSchema,
  SaveQaSetupAccountsRequestSchema,
} from './routes/qa-setup-wizard.openapi.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'default-skills');
const skill = readFileSync(path.join(DIR, 'qa-setup', 'SKILL.md'), 'utf8');
/** Bodies sent to a route of the setup, as written in the skill. */
const bodies = (route: string) =>
  [...skill.matchAll(new RegExp(`qa-setup/${route}"[^']*-d '([^']+)'`, 'g'))].map(
    ([, body]) => JSON.parse(body!) as unknown,
  );

describe('qa-setup skill', () => {
  it('is named like its folder, which the first message asks for', () => {
    expect(skill).toMatch(/^---\nname: qa-setup\n/);
  });

  it('shows requests the routes accept', () => {
    expect(bodies('complete')).toHaveLength(2);
    for (const body of bodies('complete')) {
      expect(CompleteQaSetupRequestSchema.safeParse(body).success).toBe(true);
    }
    expect(bodies('accounts')).toHaveLength(1);
    expect(SaveQaSetupAccountsRequestSchema.safeParse(bodies('accounts')[0]).success).toBe(true);
  });

  it('shows a feature map that parses', () => {
    const yaml = /```yaml\n([^]*?)```/.exec(skill)![1]!;
    expect(parseFeatureMap(yaml)).toMatchObject({ ok: true });
  });

  it('names sections of the dev server skill that exist', () => {
    const devServer = readFileSync(path.join(DIR, 'dev-server-setup', 'SKILL.md'), 'utf8');
    expect(devServer).toContain('**Persist, then verify**');
    expect(devServer).toContain('\n## Finish\n');
  });

  it('stays short enough to load with the dev server skill', () => {
    expect(skill.length).toBeLessThan(10_000);
  });
});
