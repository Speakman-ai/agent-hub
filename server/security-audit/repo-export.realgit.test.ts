/**
 * Real-git integration for the scan repo export: a throwaway bare repo (git
 * and tar only, no CLI engines), exported through the real archive pipe.
 */
import '../test/setup.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'fs';
import path from 'path';
import os from 'os';
import { exportRepoAtRef, RepoExportError, withRepoExport } from './repo-export.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString('utf8');
}

const projectId = 'rg-scan-export';
let dataDir: string;
let tmpRoot: string;
let headSha: string;

beforeAll(() => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'scan-export-data-'));
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'scan-export-tmp-'));
  const work = mkdtempSync(path.join(os.tmpdir(), 'scan-export-work-'));
  git(work, ['init', '-q', '-b', 'main']);
  git(work, ['config', 'user.email', 'test@test.dev']);
  git(work, ['config', 'user.name', 'Test']);
  mkdirSync(path.join(work, 'src'));
  writeFileSync(path.join(work, 'src', 'app.py'), 'print("hi")\n');
  writeFileSync(path.join(work, 'big.txt'), 'x'.repeat(4096));
  // A repo must not be able to hide files from the scan or rewrite them.
  writeFileSync(
    path.join(work, '.gitattributes'),
    'secrets.env export-ignore\nversion.txt export-subst\n',
  );
  writeFileSync(path.join(work, 'secrets.env'), 'API_TOKEN=abc123\n');
  writeFileSync(path.join(work, 'version.txt'), '$Format:%H$\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'init']);
  headSha = git(work, ['rev-parse', 'HEAD']).trim();
  mkdirSync(path.join(dataDir, 'git'), { recursive: true });
  git(dataDir, ['clone', '-q', '--bare', work, path.join(dataDir, 'git', `${projectId}.git`)]);
});

function leftovers(): string[] {
  return readdirSync(tmpRoot);
}

describe('exportRepoAtRef', () => {
  it('exports the tree at a ref into a private dir and resolves the commit', async () => {
    const exported = await exportRepoAtRef(projectId, 'main', { dataDir, tmpRoot });
    try {
      expect(exported.commit).toBe(headSha);
      expect(statSync(exported.dir).mode & 0o777).toBe(0o700);
      expect(readFileSync(path.join(exported.dir, 'src', 'app.py'), 'utf8')).toBe('print("hi")\n');
      expect(existsSync(path.join(exported.dir, '.git'))).toBe(false);
      expect(readFileSync(path.join(exported.dir, 'secrets.env'), 'utf8')).toBe(
        'API_TOKEN=abc123\n',
      );
      expect(readFileSync(path.join(exported.dir, 'version.txt'), 'utf8')).toBe('$Format:%H$\n');
    } finally {
      await exported.cleanup();
    }
    expect(existsSync(exported.dir)).toBe(false);
  });

  it('refuses a tree over the size cap and leaves nothing behind', async () => {
    await expect(
      exportRepoAtRef(projectId, 'main', { dataDir, tmpRoot, maxBytes: 1024 }),
    ).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(leftovers()).toEqual([]);
  });

  it('rejects an unknown ref and option-looking refs', async () => {
    await expect(exportRepoAtRef(projectId, 'nope', { dataDir, tmpRoot })).rejects.toBeInstanceOf(
      RepoExportError,
    );
    await expect(
      exportRepoAtRef(projectId, '--output=/tmp/x', { dataDir, tmpRoot }),
    ).rejects.toMatchObject({
      code: 'bad_ref',
    });
    expect(leftovers()).toEqual([]);
  });

  it('removes the dir when the export is aborted mid-way', async () => {
    const ac = new AbortController();
    const pending = exportRepoAtRef(projectId, 'main', { dataDir, tmpRoot, signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    expect(leftovers()).toEqual([]);
  });
});

describe('withRepoExport', () => {
  it('cleans up after success', async () => {
    let seen = '';
    const files = await withRepoExport(
      projectId,
      'main',
      async ({ dir }) => {
        seen = dir;
        return readdirSync(dir).sort();
      },
      { dataDir, tmpRoot },
    );
    expect(files).toEqual(['.gitattributes', 'big.txt', 'secrets.env', 'src', 'version.txt']);
    expect(existsSync(seen)).toBe(false);
  });

  it('cleans up when the callback throws', async () => {
    let seen = '';
    await expect(
      withRepoExport(
        projectId,
        headSha,
        async ({ dir }) => {
          seen = dir;
          throw new Error('scanner blew up');
        },
        { dataDir, tmpRoot },
      ),
    ).rejects.toThrow('scanner blew up');
    expect(seen).not.toBe('');
    expect(existsSync(seen)).toBe(false);
    expect(leftovers()).toEqual([]);
  });
});
