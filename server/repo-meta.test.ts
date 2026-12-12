/**
 * Repo-meta regression guards.
 *
 * Consolidates a cluster of tiny static-file inspection tests that each used
 * to live in their own file. Folding them into one file pays the vitest
 * cold-start tax (~430ms per file) once instead of five times. Each describe
 * block below was previously a standalone file:
 *
 *   typecheck-preflight.test.ts   — npm `typecheck` script shape
 *   run-eslint-script.test.ts     — npm `lint` script + scripts/run-eslint.mjs
 *   husky-precommit-path.test.ts  — .husky/pre-commit + .npmrc
 *   native-load.test.ts           — better-sqlite3 native ABI smoke test
 *   dockerfile.test.ts            — server/Dockerfile regression guards
 */
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(serverDir, '..');

type PackageJson = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

type PackageLockJson = {
  packages?: Record<string, { version?: string }>;
};

function parseVersion(version: string): [number, number, number] {
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`Expected semver-like version, got ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(version: string, floor: string): boolean {
  const actual = parseVersion(version);
  const minimum = parseVersion(floor);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== minimum[i]) return actual[i] > minimum[i];
  }
  return true;
}

describe('typecheck preflight', () => {
  it('runs assert-dev-types before tsc so missing devDeps fail with a clear message', () => {
    const pkg = JSON.parse(readFileSync(path.join(serverDir, 'package.json'), 'utf8')) as {
      scripts?: { typecheck?: string };
    };
    expect(pkg.scripts?.typecheck).toContain('assert-dev-types.mjs');
    expect(pkg.scripts?.typecheck).toContain('tsc --noEmit');
  });
});

describe('scripts/run-eslint.mjs', () => {
  it('npm lint script ends with `.` so `npm run lint -- <flags>` still lints the repo root (matches eslint . + tail)', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts.lint).toBe('node scripts/run-eslint.mjs .');
  });

  it('guards missing eslint and runs the package bin via node (portable PATH)', () => {
    const src = readFileSync(path.join(repoRoot, 'scripts', 'run-eslint.mjs'), 'utf8');
    expect(src).toContain('node_modules/eslint');
    expect(src).toContain('spawnSync(process.execPath');
    expect(src).toContain('ESLint is not installed');
    expect(src).toContain('check-agent-guardrails.mjs');
    expect(src.split(/from ['"]fs['"]/).length - 1).toBe(1);
  });
});

describe('.husky/pre-commit — GUI / Electron PATH bootstrap', () => {
  it('exports PATH with repo node_modules/.bin and common Node locations before lint-staged', () => {
    const script = readFileSync(path.join(repoRoot, '.husky', 'pre-commit'), 'utf-8');
    expect(script).toContain('ROOT="$(cd "$(dirname "$0")/.." && pwd)"');
    expect(script).toContain('node_modules/.bin');
    expect(script).toContain('/opt/homebrew/bin');
    expect(script).toContain('node_modules/.bin/eslint');
    expect(script).toContain('exec npx --no-install lint-staged');
  });
});

describe('.npmrc — devDependencies for hooks', () => {
  it('includes dev so eslint/husky install with npm install', () => {
    const rc = readFileSync(path.join(repoRoot, '.npmrc'), 'utf-8');
    expect(rc).toMatch(/include\s*=\s*dev/);
  });
});

/**
 * Smoke test: better-sqlite3's native addon loads against the current Node
 * runtime's ABI. If this fails with ERR_DLOPEN_FAILED / NODE_MODULE_VERSION
 * mismatch, the compiled `.node` binary is stale for the current Node version.
 *
 * Recovery: `npm run rebuild:native` (or `npm rebuild better-sqlite3`).
 *
 * Pairs with the `.nvmrc` + `engines.node` constraint in the repo root.
 */
describe('native module ABI', () => {
  it('loads better-sqlite3 against the current Node runtime', async () => {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(':memory:');
    try {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
      expect(row.ok).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('Electron native dependency contract', () => {
  it('keeps better-sqlite3 new enough for the Electron runtime', () => {
    const rootPkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as PackageJson;
    const serverPkg = JSON.parse(
      readFileSync(path.join(serverDir, 'package.json'), 'utf8'),
    ) as PackageJson;
    const rootLock = JSON.parse(
      readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
    ) as PackageLockJson;
    const serverLock = JSON.parse(
      readFileSync(path.join(serverDir, 'package-lock.json'), 'utf8'),
    ) as PackageLockJson;

    const electronSpec = rootPkg.devDependencies?.electron;
    const electronMajor = electronSpec ? parseVersion(electronSpec)[0] : 0;
    const requiredSqliteFloor = electronMajor >= 39 ? '12.11.1' : '0.0.0';

    const rootSqlite = rootPkg.dependencies?.['better-sqlite3'];
    const serverSqlite = serverPkg.dependencies?.['better-sqlite3'];
    const rootLockedSqlite = rootLock.packages?.['node_modules/better-sqlite3']?.version;
    const serverLockedSqlite = serverLock.packages?.['node_modules/better-sqlite3']?.version;

    expect(rootSqlite).toBe(`^${rootLockedSqlite}`);
    expect(serverSqlite).toBe(`^${serverLockedSqlite}`);
    expect(isAtLeast(rootSqlite ?? '0.0.0', requiredSqliteFloor)).toBe(true);
    expect(isAtLeast(serverSqlite ?? '0.0.0', requiredSqliteFloor)).toBe(true);
    expect(isAtLeast(rootLockedSqlite ?? '0.0.0', requiredSqliteFloor)).toBe(true);
    expect(isAtLeast(serverLockedSqlite ?? '0.0.0', requiredSqliteFloor)).toBe(true);
  });
});

/**
 * Regression guard for server/Dockerfile.
 *
 * Context: the runtime loads `better-sqlite3` from /app/server/node_modules
 * (Node module resolution walks from the cwd /app/server upward). That copy
 * must have its native .node binding present. We install server deps with
 * `--ignore-scripts` for build-speed/supply-chain reasons, so the postinstall
 * hook that fetches/compiles the binding is skipped. We MUST follow the
 * server install with `npm rebuild better-sqlite3` — otherwise the server
 * crash-loops with "Could not locate the bindings file".
 */
describe('server/Dockerfile — better-sqlite3 native binding', () => {
  const dockerfile = readFileSync(path.join(serverDir, 'Dockerfile'), 'utf8');

  it('rebuilds better-sqlite3 after the root npm ci', () => {
    expect(dockerfile).toMatch(
      /^\s*RUN\s+npm\s+ci\s+--ignore-scripts\s+&&\s+npm\s+rebuild\s+better-sqlite3\s*$/m,
    );
  });

  it('rebuilds better-sqlite3 after the server npm ci too', () => {
    // This is the regression that caused production to crash-loop:
    // the server install ran with --ignore-scripts but never rebuilt,
    // so /app/server/node_modules/better-sqlite3 had no .node binary.
    // node-pty (the other native server addon) is rebuilt on the same line;
    // allow additional package names after better-sqlite3. The comprehensive
    // "every native addon is rebuilt" guard lives in dockerfile.test.ts.
    expect(dockerfile).toMatch(
      /^\s*RUN\s+cd\s+server\s+&&\s+npm\s+ci\s+--ignore-scripts\s+&&\s+npm\s+rebuild\s+better-sqlite3(?:\s+[\w-]+)*\s*$/m,
    );
  });

  it('still installs native-module build toolchain in the build stage', () => {
    // `npm rebuild better-sqlite3` falls back to compiling from source if the
    // prebuilt binary isn't available for the current Node version. That
    // fallback requires python3/make/g++ — make sure we don't accidentally
    // drop those without also moving to a Node version with guaranteed
    // prebuilts.
    expect(dockerfile).toMatch(/apt-get\s+install[\s\S]*?python3[\s\S]*?make[\s\S]*?g\+\+/);
  });
});

describe('server/Dockerfile — git (husky / lint-staged in Docker)', () => {
  const dockerfile = readFileSync(path.join(serverDir, 'Dockerfile'), 'utf8');

  it('sets safe.directory so mounted clones are not rejected as dubious ownership', () => {
    expect(dockerfile).toContain("git config --system --add safe.directory '*'");
  });
});

describe('server/Dockerfile — local embedding runtime', () => {
  const dockerfile = readFileSync(path.join(serverDir, 'Dockerfile'), 'utf8');

  it('prunes onnxruntime to the image platform after the final server install', () => {
    const install = dockerfile.lastIndexOf('cd server && npm ci --ignore-scripts');
    const prune = dockerfile.indexOf(
      'node server/scripts/prune-onnxruntime.mjs server/node_modules',
    );
    expect(install).toBeGreaterThan(-1);
    expect(prune).toBeGreaterThan(install);
  });
});

/**
 * AWS CLI v2 ships as a bundled zip; the Dockerfile maps Debian dpkg architecture
 * to AWS's x86_64/aarch64 bundle names. Regressions here break multi-arch builds.
 */
describe('server/Dockerfile — AWS CLI v2', () => {
  const dockerfile = readFileSync(path.join(serverDir, 'Dockerfile'), 'utf8');

  it('maps dpkg amd64/arm64 to AWS bundle arch names and rejects unknown arches', () => {
    expect(dockerfile).toMatch(/amd64\)\s+aws_arch=x86_64\s*;;/);
    expect(dockerfile).toMatch(/arm64\)\s+aws_arch=aarch64\s*;;/);
    expect(dockerfile).toMatch(/aws-cli:\s+unsupported architecture/);
  });

  it('uses the official bundled zip URL and runs the upstream installer', () => {
    expect(dockerfile).toMatch(
      /curl[^\n]*https:\/\/awscli\.amazonaws\.com\/awscli-exe-linux-\$\{aws_arch\}\.zip/s,
    );
    expect(dockerfile).toMatch(/unzip\s+-q\s+\/tmp\/awscliv2\.zip\s+-d\s+\/tmp/);
    expect(dockerfile).toMatch(/^\s*&&\s+\/tmp\/aws\/install\s*\\/m);
    expect(dockerfile).toMatch(/rm\s+-rf\s+\/tmp\/aws\s+\/tmp\/awscliv2\.zip/);
  });
});

/**
 * Hub container defaults (`server/config.ts`) expect `codex` at /usr/local/bin and
 * Cursor's `agent` at ~/.local/bin/agent for HOME=/home/node. The prod Dockerfile
 * must bake both in so shipped environments don't require manual bin paths.
 */
describe('server/Dockerfile — Cursor Agent + Codex CLI', () => {
  const dockerfile = readFileSync(path.join(serverDir, 'Dockerfile'), 'utf8');

  it('installs @openai/codex globally (npm bin matches codexBin fallback)', () => {
    expect(dockerfile).toMatch(/npm\s+install\s+-g\s+@openai\/codex/);
  });

  it('runs the Cursor installer as node before Playwright so ~/.local/bin/agent exists', () => {
    expect(dockerfile).toMatch(
      /USER node\s*\nRUN\s+curl[^\n]*cursor\.com\/install[^\n]*\|\s*bash/s,
    );
    const curlInstall = dockerfile.search(/RUN\s+curl[^\n]*cursor\.com\/install[^\n]*\|\s*bash/);
    const playwright = dockerfile.indexOf('playwright install chromium');
    expect(curlInstall).toBeGreaterThan(-1);
    expect(playwright).toBeGreaterThan(curlInstall);
  });
});

/**
 * Browser tool reliability: the prod image must install Chromium in a way that
 * can't drift between build and runtime. These guards lock in the fixes for the
 * ECONNREFUSED launch failures — a pinned browser path, the pinned playwright
 * doing the install, and Playwright-managed system deps.
 */
describe('server/Dockerfile — Playwright Chromium install hardening', () => {
  const dockerfile = readFileSync(path.join(serverDir, 'Dockerfile'), 'utf8');

  it('pins PLAYWRIGHT_BROWSERS_PATH so executablePath() resolves identically at build and run time', () => {
    expect(dockerfile).toMatch(/ENV\s+PLAYWRIGHT_BROWSERS_PATH=\/ms-playwright/);
  });

  it('downloads Chromium with the pinned server playwright (cd /app/server), not `npx --yes playwright`', () => {
    // Pinned form → browser revision matches the runtime playwright lib.
    expect(dockerfile).toMatch(/cd\s+\/app\/server\s+&&\s+npx\s+playwright\s+install\s+chromium/);
    // `npx --yes` at /app fetches the LATEST playwright + a mismatched revision.
    expect(dockerfile).not.toMatch(/npx\s+--yes\s+playwright\s+install\s+chromium/);
  });

  it('installs Chromium system deps via Playwright (install-deps), not a hand-maintained apt list', () => {
    expect(dockerfile).toMatch(/npx\s+playwright\s+install-deps\s+chromium/);
    // The old hand-maintained lib list must be gone so it can't drift.
    expect(dockerfile).not.toMatch(/libnss3 libatk1\.0-0 libatk-bridge2\.0-0/);
  });
});

describe('community-health files', () => {
  const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

  it('ships the core community-health files at the repo root', () => {
    for (const f of ['CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md', 'CLA.md']) {
      expect(readFileSync(path.join(repoRoot, f), 'utf8').length).toBeGreaterThan(0);
    }
  });

  it('ships GitHub issue templates (bug + feature) and a PR template', () => {
    for (const f of [
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/ISSUE_TEMPLATE/feature_request.yml',
      '.github/ISSUE_TEMPLATE/config.yml',
      '.github/pull_request_template.md',
    ]) {
      expect(readFileSync(path.join(repoRoot, f), 'utf8').length).toBeGreaterThan(0);
    }
  });

  it('SECURITY.md documents a private reporting channel and supported versions', () => {
    const sec = read('SECURITY.md');
    expect(sec).toMatch(/privately reporting a security vulnerability|Report a vulnerability/i);
    expect(sec).toMatch(/Supported Versions/i);
  });

  it('SECURITY.md states the trusted-team shell threat model honestly', () => {
    const sec = read('SECURITY.md');
    // The core honesty requirement: agents run a shell as the server OS user.
    expect(sec).toMatch(/shell/i);
    expect(sec).toMatch(/server OS user/i);
    expect(sec).toMatch(/trusted team/i);
    // And that this is deliberately not a public multi-tenant product.
    expect(sec).toMatch(/multi-tenant/i);
  });

  it('CONTRIBUTING.md points at the CoC, Security Policy, CLA, and the test rule', () => {
    const c = read('CONTRIBUTING.md');
    expect(c).toMatch(/CODE_OF_CONDUCT\.md/);
    expect(c).toMatch(/SECURITY\.md/);
    expect(c).toMatch(/CLA\.md/);
    expect(c).toMatch(/at least one test/i);
  });

  it('pull request template requires the CLA statement, not only a checkbox', () => {
    const pr = read('.github/pull_request_template.md');
    expect(pr).toMatch(/CLA\.md/);
    expect(pr).toMatch(/copyright assignment/i);
    expect(pr).toMatch(/must not merge/i);
    expect(pr).toContain('Legal name:');
    expect(pr).toContain('Ryan Speakman');
    expect(pr).toContain('Checking a box is not a substitute');
    expect(pr).toContain('You may open this pull request before the CLA is completed');
  });

  it('issue templates do not use GitHub Actions expression syntax (it never interpolates there)', () => {
    // `${{ ... }}` is only evaluated in workflow files. In an issue-form YAML
    // or its config.yml it renders literally, producing dead links. Guard so a
    // future edit that reintroduces `${{ github.repository }}` fails loudly.
    for (const f of [
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/ISSUE_TEMPLATE/feature_request.yml',
      '.github/ISSUE_TEMPLATE/config.yml',
      '.github/pull_request_template.md',
    ]) {
      expect(read(f)).not.toMatch(/\$\{\{/);
    }
  });
});

/**
 * Single-license PolyForm Noncommercial metadata guard.
 *
 * Agent Hub ships under one license: PolyForm Noncommercial 1.0.0. Every
 * workspace manifest must carry that SPDX identifier and must not reintroduce
 * the retired mixed-license `SEE LICENSE IN LICENSE` value or any Apache-2.0
 * dual-license metadata. (The license text / notice / docs are guarded in
 * licensing.test.ts; this keeps the manifest metadata honest alongside the
 * other repo-meta regression checks.)
 */
describe('package.json license metadata (single-license PolyForm)', () => {
  const pkgPaths = [
    'package.json',
    'server/package.json',
    'client/package.json',
    'mobile/package.json',
    'shared/package.json',
  ];

  for (const rel of pkgPaths) {
    it(`${rel} declares PolyForm-Noncommercial-1.0.0 and rejects the retired mixed/Apache metadata`, () => {
      const raw = readFileSync(path.join(repoRoot, rel), 'utf8');
      const pkg = JSON.parse(raw) as { license?: string };
      expect(pkg.license).toBe('PolyForm-Noncommercial-1.0.0');
      expect(raw).not.toContain('SEE LICENSE IN LICENSE');
      expect(raw).not.toContain('Apache');
    });
  }
});
