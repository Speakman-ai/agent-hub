/**
 * Every commit message the Hub writes, checked against the repo's own
 * banned-token list. Real git on one local repo: the engine only needs refs.
 */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BANNED_TOKENS_PATH } from '../banned-tokens.js';
import { buildPrDetails } from '../finalize/push-and-create-pr.js';
import { bannedTokensFile } from '../test/banned-tokens-fixture.js';
import { mergePullRequest } from './merge.js';
import { revertPullRequest } from './revert.js';
import { updatePullRequestBranch } from './update-branch.js';

let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(file: string, content: string, message: string): string {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), content);
  git('add', file);
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}

function makeBranch(name: string, file: string, content: string): void {
  git('checkout', '-q', '-b', name, 'main');
  commit(file, content, `change ${file}`);
  git('checkout', '-q', 'main');
}

describe('commit messages in a repo with a banned-token list and no commitRedactions', () => {
  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'commit-message-check-'));
    execFileSync('git', ['init', '-q', '--initial-branch=main', repo]);
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    commit('base.txt', 'base\n', 'initial');
    commit(BANNED_TOKENS_PATH, bannedTokensFile('acmetracker'), 'ban list');
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const land = (headBranch: string, over: Partial<Parameters<typeof mergePullRequest>[0]>) =>
    mergePullRequest({
      repoPath: repo,
      baseBranch: 'main',
      headBranch,
      prNumber: 5,
      prTitle: 'Add x',
      prBody: '',
      method: 'squash',
      actor: 'u1',
      ...over,
    });
  const mainMessage = () => git('log', '--format=%B', '-n1', 'refs/heads/main');

  it('redacts a card description that reaches the squash message through the PR body', async () => {
    makeBranch('feat-x', 'x.txt', 'X\n');
    const { title, body } = buildPrDetails(
      {
        card: {
          id: 'card-1',
          title: 'Cache layers',
          description: 'Seen while running Acme Tracker on dev.',
        },
        branch: 'feat-x',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
      } as unknown as Parameters<typeof buildPrDetails>[0],
      [{ subject: 'Reuse the layer cache', body: '' }],
      '',
    );
    expect(body).toContain('Acme Tracker');

    const result = await land('feat-x', { prTitle: title, prBody: body });
    expect(result).toMatchObject({ ok: true, messageRedactions: ['test name'] });
    expect(mainMessage()).toContain('Seen while running [redacted] on dev.');
    expect(mainMessage()).not.toMatch(/acme/i);
  });

  it('redacts the title of a merge commit', async () => {
    makeBranch('feat-x', 'x.txt', 'X\n');
    const result = await land('feat-x', { prTitle: 'Fix ACME_TRACKER sync', method: 'merge' });
    expect(result).toMatchObject({ ok: true, messageRedactions: ['test name'] });
    expect(mainMessage()).toContain('Fix [redacted] sync');
  });

  it('redacts the subject a revert quotes from a commit that already leaked', async () => {
    git('checkout', 'main');
    const leaked = commit('leak.txt', 'L\n', 'Import acme-tracker cards');
    const result = await revertPullRequest({
      repoPath: repo,
      baseBranch: 'main',
      mergedSha: leaked,
      prNumber: 5,
      actor: 'u1@private.example',
    });
    expect(result.ok).toBe(true);
    expect(mainMessage()).toContain('Revert "Import [redacted] cards"');
    expect(mainMessage()).toContain('Reverted-by: Agent Hub (u1)');
  });

  it('redacts a branch name quoted when the base is merged into the head', async () => {
    makeBranch('fix-acme-tracker', 'x.txt', 'X\n');
    git('checkout', 'main');
    commit('later.txt', 'L\n', 'later');
    const result = await updatePullRequestBranch({
      repoPath: repo,
      baseBranch: 'main',
      headBranch: 'fix-acme-tracker',
      actor: 'u1',
    });
    expect(result.ok).toBe(true);
    expect(git('log', '--format=%s', '-n1', 'refs/heads/fix-acme-tracker')).toBe(
      "Merge branch 'main' into fix-[redacted]",
    );
  });

  it('finds the list when the project folder is a subdirectory of its repo', async () => {
    commit('app/a.txt', 'a\n', 'app');
    makeBranch('feat-x', 'x.txt', 'X\n');
    const result = await land('feat-x', {
      repoPath: path.join(repo, 'app'),
      prBody: 'For Acme Tracker.',
    });
    expect(result).toMatchObject({ ok: true, messageRedactions: ['test name'] });
  });

  it('writes a clean message unchanged', async () => {
    makeBranch('feat-x', 'x.txt', 'X\n');
    const result = await land('feat-x', { prBody: 'Acme tracking.\n\n- one\n- two' });
    expect(result).toMatchObject({ ok: true, messageRedactions: [] });
    expect(mainMessage()).toBe(
      'Add x (#5)\n\nAcme tracking.\n\n- one\n- two\n\nMerged-by: Agent Hub (u1)',
    );
  });

  it('uses the list the merge lands, so a branch adding a token is checked against it', async () => {
    makeBranch('feat-x', BANNED_TOKENS_PATH, bannedTokensFile('widgetcorp', 'new name'));
    const result = await land('feat-x', { prBody: 'Ban Widget Corp.' });
    expect(result).toMatchObject({ ok: true, messageRedactions: ['new name'] });
    expect(mainMessage()).toContain('Ban [redacted].');
  });

  it('refuses the merge, leaving the base alone, when the list is invalid', async () => {
    makeBranch('feat-x', BANNED_TOKENS_PATH, '{"tokens":[{"label":"x"}]}');
    const before = git('rev-parse', 'refs/heads/main');
    const result = await land('feat-x', {});
    expect(result).toMatchObject({ ok: false, reason: 'refused' });
    expect(!result.ok && result.detail).toContain(BANNED_TOKENS_PATH);
    expect(git('rev-parse', 'refs/heads/main')).toBe(before);
  });

  it('refuses at once a list with an absurd token length, even for a clean message', async () => {
    const list = JSON.parse(bannedTokensFile('acmetracker')) as { tokens: { length: number }[] };
    list.tokens[0].length = 1_000_000_000_000;
    makeBranch('feat-x', BANNED_TOKENS_PATH, JSON.stringify(list));
    const result = await land('feat-x', {});
    expect(result).toMatchObject({ ok: false, reason: 'refused' });
  });

  it('refuses when the placeholder itself is banned', async () => {
    makeBranch('feat-x', BANNED_TOKENS_PATH, bannedTokensFile('redacted'));
    const result = await land('feat-x', { prBody: 'was redacted' });
    expect(result).toMatchObject({ ok: false, reason: 'refused' });
  });
});
