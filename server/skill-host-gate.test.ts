import { afterEach, describe, expect, it, vi } from 'vitest';
import { skillFrontmatterFitsHost } from './skill-host-gate.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { listGlobalCatalogSkills, listMergedSkills } from './agent-skills-list.js';
import { readCredentialsSchemaForSkill } from './skill-credentials-resolve.js';
import { loadSkillBody } from './skill-invoke.js';
import { resolveSkillScriptsDirs } from './config.js';

const APPLE = ['apple-notes', 'apple-calendar', 'apple-mail'];
const realPlatform = process.platform;

function onHost(platform: NodeJS.Platform, local: boolean) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  vi.stubEnv('AGENT_HUB_MODE', local ? 'local' : '');
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  vi.unstubAllEnvs();
});

describe('skillFrontmatterFitsHost', () => {
  const mac = { platform: 'darwin' as const, local: true };
  it('allows skills with no host requirements anywhere', () => {
    expect(skillFrontmatterFitsHost({ name: 'x' }, { platform: 'linux', local: false })).toBe(true);
    expect(skillFrontmatterFitsHost(null, mac)).toBe(true);
  });
  it('requires a listed platform and, when local-only, the local server', () => {
    const fm = { platforms: ['darwin'], 'local-only': true };
    expect(skillFrontmatterFitsHost(fm, mac)).toBe(true);
    expect(skillFrontmatterFitsHost(fm, { platform: 'linux', local: true })).toBe(false);
    expect(skillFrontmatterFitsHost(fm, { platform: 'darwin', local: false })).toBe(false);
    expect(skillFrontmatterFitsHost({ platforms: 'darwin' }, mac)).toBe(true);
  });
});

describe('Apple app skills', () => {
  it('regression: a Linux Hub does not offer, load or put them on PATH', () => {
    onHost('linux', false);
    const ids = listGlobalCatalogSkills().map((s) => s.id);
    expect(ids).toContain('google');
    for (const id of APPLE) {
      expect(ids).not.toContain(id);
      expect(loadSkillBody(id, { skillsDir: '' })).toBeNull();
    }
    expect(resolveSkillScriptsDirs().some((d) => /apple-/.test(d))).toBe(false);
  });

  it('are not offered by a cloud Hub running on macOS either', () => {
    onHost('darwin', false);
    const ids = listGlobalCatalogSkills().map((s) => s.id);
    for (const id of APPLE) expect(ids).not.toContain(id);
  });

  it('are offered in the desktop app on macOS', () => {
    onHost('darwin', true);
    const ids = listGlobalCatalogSkills().map((s) => s.id);
    for (const id of APPLE) {
      expect(ids).toContain(id);
      expect(loadSkillBody(id, { skillsDir: '' })?.skillMd).toContain('platforms: [darwin]');
    }
    expect(resolveSkillScriptsDirs().filter((d) => /apple-/.test(d))).toHaveLength(3);
  });
});

describe('a host-restricted skill in a higher tier', () => {
  let projectDir = '';
  afterEach(() => {
    if (projectDir) rmSync(projectDir, { recursive: true, force: true });
    projectDir = '';
  });

  function projectSkill(id: string, extra: string) {
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'host-gate-'));
    mkdirSync(path.join(projectDir, id));
    writeFileSync(
      path.join(projectDir, id, 'SKILL.md'),
      `---\nname: ${id}\ndescription: mac copy\nplatforms: [darwin]\n${extra}---\n\nMAC ONLY BODY\n`,
    );
  }

  it('regression: lists, loads and reads credentials from the bundled skill it shadows', () => {
    onHost('linux', false);
    projectSkill('github', 'credentials:\n  - name: MAC_ONLY_TOKEN\n    label: Mac\n');
    const listed = listMergedSkills(projectDir).find((s) => s.id === 'github');
    expect(listed?.source).toBe('default');
    const loaded = loadSkillBody('github', { skillsDir: projectDir });
    expect(loaded?.source).toBe('default');
    expect(loaded?.skillMd).not.toContain('MAC ONLY BODY');
    const creds = readCredentialsSchemaForSkill('github', { projectSkillsDirs: [projectDir] });
    expect(creds.credentials.map((c) => c.name)).toEqual(['GH_TOKEN']);
  });

  it('uses the project copy where the host fits', () => {
    onHost('darwin', false);
    projectSkill('github', '');
    expect(listMergedSkills(projectDir).find((s) => s.id === 'github')?.source).toBe('project');
    expect(loadSkillBody('github', { skillsDir: projectDir })?.skillMd).toContain('MAC ONLY BODY');
  });
});
