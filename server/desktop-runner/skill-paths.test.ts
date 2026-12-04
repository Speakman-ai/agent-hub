import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSkillInjection, loadSkillBody, type LoadedSkillBody } from '../skill-invoke.js';
import { DEFAULT_SKILLS_DIR } from '../routes/skills.js';
import {
  RUNNER_SKILL_FILE_MAX_BYTES,
  parseHubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  placeholderRunnerSkillPaths,
  removeRunnerSkillCache,
  resolveRunnerSkillPaths,
  runnerSkillCacheDir,
  writeDeliveredSkillFiles,
} from './skill-paths.js';

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `skill-paths-${prefix}-`));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Write `<root>/<name>/` with SKILL.md, references and scripts. */
function makeSkill(
  root: string,
  name: string,
  refs: Record<string, string>,
  scripts: Record<string, string>,
): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test\n---\n\n# ${name}\n\nRun \`/app/server/x\` here.\n`,
  );
  for (const [f, body] of Object.entries(refs)) {
    fs.writeFileSync(path.join(dir, 'references', f), body);
  }
  if (Object.keys(scripts).length) fs.mkdirSync(path.join(dir, 'scripts'));
  for (const [f, body] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(dir, 'scripts', f), body, { mode: 0o755 });
  }
  return dir;
}

function injectionFor(root: string, name: string): string {
  const loaded = loadSkillBody(name, { skillsDir: root }) as LoadedSkillBody;
  expect(loaded).toBeTruthy();
  return buildSkillInjection(loaded);
}

function listedPaths(prompt: string): string[] {
  return [...prompt.matchAll(/`([^`]+)`/g)].map((m) => m[1]!).filter((p) => p.includes('/'));
}

describe('runner skill paths', () => {
  it('maps a bundled default skill to the laptop copy (skill-creator references stay readable)', () => {
    const loaded = loadSkillBody('skill-creator', { skillsDir: '' }) as LoadedSkillBody;
    expect(loaded.source).toBe('default');
    const hubPrompt = `AGENT PROMPT\n\n${buildSkillInjection(loaded)}\n\nTAIL`;

    const { systemPrompt, skillFiles } = placeholderRunnerSkillPaths(hubPrompt, {
      defaultSkillsDir: DEFAULT_SKILLS_DIR,
      repoDir: null,
    });
    expect(skillFiles).toEqual([]);
    expect(systemPrompt).not.toContain(DEFAULT_SKILLS_DIR);
    expect(systemPrompt).toContain(
      '`{{agent-hub-skill-root:default}}/skill-creator/references/authoring-best-practices.md`',
    );

    // The laptop's copy of the default skills lives somewhere else.
    const laptopDefaults = tmp('laptop-defaults');
    fs.cpSync(
      path.join(DEFAULT_SKILLS_DIR, 'skill-creator'),
      path.join(laptopDefaults, 'skill-creator'),
      {
        recursive: true,
      },
    );
    const local = resolveRunnerSkillPaths(systemPrompt, {
      defaultSkillsDir: laptopDefaults,
      worktree: null,
      deliveredDir: null,
    });
    expect(local).not.toContain('{{agent-hub-skill-root');
    const paths = listedPaths(local.split('## Loaded Skill')[1]!.split('### References')[1]!);
    expect(paths.length).toBe(loaded.references.length);
    for (const p of paths) {
      expect(p.startsWith(laptopDefaults)).toBe(true);
      expect(fs.existsSync(p)).toBe(true);
    }
    expect(local).toContain('AGENT PROMPT');
    expect(local.endsWith('TAIL')).toBe(true);
  });

  it('drops entries the laptop copy lacks and says so on one line', () => {
    const hubDefaults = tmp('hub-defaults');
    makeSkill(
      hubDefaults,
      'demo',
      { 'a.md': 'A', 'new.md': 'N' },
      { 'run.sh': '#!/bin/sh\n', 'new.sh': 'x' },
    );
    const loaded = loadSkillBody('demo', { skillsDir: hubDefaults }) as LoadedSkillBody;
    const { systemPrompt } = placeholderRunnerSkillPaths(buildSkillInjection(loaded), {
      defaultSkillsDir: hubDefaults,
    });

    const laptopDefaults = tmp('laptop-defaults');
    makeSkill(laptopDefaults, 'demo', { 'a.md': 'A' }, { 'run.sh': '#!/bin/sh\n' });
    const local = resolveRunnerSkillPaths(systemPrompt, {
      defaultSkillsDir: laptopDefaults,
      worktree: null,
      deliveredDir: null,
    });
    expect(local).toContain(`\`${path.join(laptopDefaults, 'demo', 'references', 'a.md')}\``);
    expect(local).not.toContain('new.md —');
    expect(local).toContain(
      'Not available on this machine (the desktop app has a different copy): references/new.md',
    );
    expect(local).toContain(`Directory: \`${path.join(laptopDefaults, 'demo', 'scripts')}\``);
    expect(local).toContain('- run.sh (executable)');
    expect(local).not.toContain('- new.sh');
    expect(local).toContain(
      'Not available on this machine (the desktop app has a different copy): scripts/new.sh',
    );
  });

  it('maps a project skill inside the repo into the session worktree', () => {
    const repo = tmp('hub-repo');
    const skillsRoot = path.join(repo, '.agent-hub', 'skills');
    makeSkill(skillsRoot, 'repo-skill', { 'guide.md': 'G' }, { 'go.sh': 'echo' });
    const { systemPrompt, skillFiles } = placeholderRunnerSkillPaths(
      injectionFor(skillsRoot, 'repo-skill'),
      { defaultSkillsDir: tmp('defaults'), repoDir: repo },
    );
    // The Hub's copy travels along as a fallback for a branch without it.
    expect(skillFiles.map((f) => f.path)).toEqual([
      '.worktree/.agent-hub/skills/repo-skill/references/guide.md',
      '.worktree/.agent-hub/skills/repo-skill/scripts/go.sh',
    ]);
    expect(systemPrompt).toContain(
      '`{{agent-hub-skill-root:worktree}}/.agent-hub/skills/repo-skill/references/guide.md`',
    );

    const worktree = tmp('laptop-worktree');
    makeSkill(
      path.join(worktree, '.agent-hub', 'skills'),
      'repo-skill',
      { 'guide.md': 'G' },
      { 'go.sh': 'echo' },
    );
    const local = resolveRunnerSkillPaths(systemPrompt, {
      defaultSkillsDir: tmp('defaults'),
      worktree,
      deliveredDir: null,
    });
    const guide = path.join(
      worktree,
      '.agent-hub',
      'skills',
      'repo-skill',
      'references',
      'guide.md',
    );
    expect(local).toContain(`\`${guide}\``);
    expect(local).toContain(
      `Directory: \`${path.join(worktree, '.agent-hub', 'skills', 'repo-skill', 'scripts')}\``,
    );
  });

  it('falls back to the Hub copy of a repo skill the laptop worktree lacks', () => {
    const repo = tmp('hub-repo');
    const skillsRoot = path.join(repo, '.agent-hub', 'skills');
    makeSkill(skillsRoot, 'new-skill', { 'guide.md': 'HUB GUIDE' }, { 'go.sh': '#!/bin/sh\n' });
    const { systemPrompt, skillFiles } = placeholderRunnerSkillPaths(
      injectionFor(skillsRoot, 'new-skill'),
      { defaultSkillsDir: tmp('defaults'), repoDir: repo },
    );

    // The laptop's branch predates the skill.
    const worktree = tmp('laptop-worktree');
    const cacheDir = path.join(tmp('cache'), 's1');
    const delivered = writeDeliveredSkillFiles(cacheDir, skillFiles);
    const local = resolveRunnerSkillPaths(systemPrompt, {
      defaultSkillsDir: tmp('defaults'),
      worktree,
      deliveredDir: delivered,
    });
    const base = path.join(cacheDir, '.worktree', '.agent-hub', 'skills', 'new-skill');
    const guide = path.join(base, 'references', 'guide.md');
    expect(local).toContain(`\`${guide}\``);
    expect(fs.readFileSync(guide, 'utf-8')).toBe('HUB GUIDE');
    expect(local).toContain(`Directory: \`${path.join(base, 'scripts')}\``);
    expect(local).toContain('- go.sh (executable)');
    expect(fs.statSync(path.join(base, 'scripts', 'go.sh')).mode & 0o111).not.toBe(0);
    expect(local).not.toContain('Not available on this machine');
    expect(local).not.toContain(worktree);
  });

  it('delivers Hub-only skill files with the size cap and the executable bit', () => {
    const workspace = tmp('hub-workspace');
    const big = 'x'.repeat(RUNNER_SKILL_FILE_MAX_BYTES + 1);
    const dir = makeSkill(
      workspace,
      'ws-skill',
      { 'notes.md': 'NOTES' },
      { 'tool.sh': '#!/bin/sh\necho hi\n' },
    );
    // References are listed from the body the loader read; a file that grows
    // past the delivery cap afterwards is still listed by the Hub.
    const injection = injectionFor(workspace, 'ws-skill');
    fs.writeFileSync(path.join(dir, 'references', 'notes.md'), big);
    fs.writeFileSync(path.join(dir, 'scripts', 'plain.txt'), 'data');

    const prompt = `${injection}\n- plain.txt`;
    const { systemPrompt, skillFiles } = placeholderRunnerSkillPaths(prompt, {
      defaultSkillsDir: tmp('defaults'),
      repoDir: tmp('repo'),
    });
    expect(systemPrompt).not.toContain(workspace);
    expect(systemPrompt).toContain(
      '`{{agent-hub-skill-root:delivered}}/ws-skill/references/notes.md`',
    );
    expect(skillFiles).toEqual([
      { path: 'ws-skill/scripts/tool.sh', content: '#!/bin/sh\necho hi\n', executable: true },
      { path: 'ws-skill/scripts/plain.txt', content: 'data' },
    ]);

    // The frame carries the files through the protocol parser unchanged.
    const parsed = parseHubToRunnerFrame({
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'p',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'm',
      systemPrompt,
      skillFiles,
    });
    expect(parsed.ok && parsed.frame.type === 'turn' && parsed.frame.skillFiles).toEqual(
      skillFiles,
    );

    const cacheRoot = tmp('cache');
    const cacheDir = runnerSkillCacheDir(cacheRoot, 's1')!;
    const delivered = writeDeliveredSkillFiles(cacheDir, skillFiles);
    expect(delivered).toBe(cacheDir);
    const toolPath = path.join(cacheDir, 'ws-skill', 'scripts', 'tool.sh');
    expect(fs.statSync(toolPath).mode & 0o111).not.toBe(0);
    expect(fs.statSync(path.join(cacheDir, 'ws-skill', 'scripts', 'plain.txt')).mode & 0o111).toBe(
      0,
    );

    const local = resolveRunnerSkillPaths(systemPrompt, {
      defaultSkillsDir: tmp('defaults'),
      worktree: null,
      deliveredDir: delivered,
    });
    expect(local).toContain(`Directory: \`${path.join(cacheDir, 'ws-skill', 'scripts')}\``);
    expect(local).toContain('- tool.sh (executable)');
    // Over the cap: not delivered, so not listed.
    expect(local).toContain(
      'Not available on this machine (the desktop app has a different copy): references/notes.md',
    );

    removeRunnerSkillCache(cacheRoot, 's1');
    expect(fs.existsSync(cacheDir)).toBe(false);
  });

  it('replaces an earlier turn’s delivered files and refuses unsafe paths', () => {
    const cacheDir = path.join(tmp('cache'), 's1');
    writeDeliveredSkillFiles(cacheDir, [{ path: 'old/references/a.md', content: 'old' }]);
    const out = writeDeliveredSkillFiles(cacheDir, [
      { path: '../escape.md', content: 'no' },
      { path: 'new/references/b.md', content: 'new' },
    ]);
    expect(out).toBe(cacheDir);
    expect(fs.existsSync(path.join(cacheDir, 'old'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(cacheDir), 'escape.md'))).toBe(false);
    expect(fs.readFileSync(path.join(cacheDir, 'new', 'references', 'b.md'), 'utf-8')).toBe('new');
    expect(runnerSkillCacheDir('/c', '../x')).toBeNull();
    expect(
      parseHubToRunnerFrame({
        type: 'turn',
        turnId: 't1',
        sessionId: 's1',
        remoteProjectId: 'p',
        agentId: 'a',
        engine: 'claude-code',
        model: null,
        message: 'm',
        systemPrompt: 'p',
        skillFiles: [{ path: 'a/../../b', content: 'x' }],
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/skillFiles/) });
  });

  it('leaves the body and prompts without skill listings untouched', () => {
    const hubDefaults = tmp('hub-defaults');
    makeSkill(hubDefaults, 'demo', { 'a.md': 'A' }, {});
    const injection = injectionFor(hubDefaults, 'demo');
    const { systemPrompt } = placeholderRunnerSkillPaths(injection, {
      defaultSkillsDir: hubDefaults,
    });
    // Only the listing line changed; the body's own paths are not rewritten.
    expect(systemPrompt).toContain('Run `/app/server/x` here.');
    const changed = injection.split('\n').filter((l, i) => systemPrompt.split('\n')[i] !== l);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatch(/^- references\/a\.md — /);

    const plain = 'no skills here\n### References\n- references/x.md — 3 bytes — `relative/x.md`';
    expect(placeholderRunnerSkillPaths(plain, { defaultSkillsDir: hubDefaults }).systemPrompt).toBe(
      plain,
    );
    expect(
      resolveRunnerSkillPaths(injection, {
        defaultSkillsDir: '/x',
        worktree: null,
        deliveredDir: null,
      }),
    ).toBe(injection);
  });
});
