import { describe, it, expect } from 'vitest';
import { analysisApplyPlan, githubPatchFromDetect } from './projectSetupFollowups';

describe('githubPatchFromDetect', () => {
  it('links the detected GitHub repo', () => {
    expect(githubPatchFromDetect({ hasRemote: true, owner: 'acme', repo: 'app' })).toEqual({
      githubRepo: 'acme/app',
      repoUrl: 'https://github.com/acme/app.git',
    });
  });

  it('returns null without a GitHub remote', () => {
    expect(githubPatchFromDetect({ hasRemote: false })).toBeNull();
    expect(githubPatchFromDetect({ hasRemote: true, owner: null, repo: null })).toBeNull();
  });
});

describe('analysisApplyPlan', () => {
  it('keeps non-empty commands and Hub context files, never CLAUDE.md', () => {
    const plan = analysisApplyPlan({
      commands: { install: 'npm ci', build: '', test: 'npm test', lint: null },
      contextFiles: { 'AGENTS.md': '# a', 'CLAUDE.md': '# c', 'SOUL.md': '  ', 'notes.txt': 'x' },
    });
    expect(plan.commands).toEqual({ install: 'npm ci', test: 'npm test' });
    expect(plan.contextFiles).toEqual([{ filename: 'AGENTS.md', content: '# a' }]);
  });

  it('handles an empty result', () => {
    expect(analysisApplyPlan(null)).toEqual({ commands: null, contextFiles: [] });
  });
});
