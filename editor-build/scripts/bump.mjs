// Moving the upstream pin to a newer code-server release, and the weekly check
// that files a kanban card when one exists.
//
// Pure helpers first (version order, `git apply -v` parsing, refreshing hunk
// line numbers, release notes and advisories, the revision rule, the report
// and the card decision), then runBump and runWeeklyCheck, which take every
// side effect (GitHub, git, the source fetch, the Hub) as an argument so the
// tests drive them without a network.
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  EditorBuildError,
  buildVersion,
  parsePin,
  parseUpstreamSeries,
  patchFiles,
  validatePatchDir,
} from './lib.mjs';

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const VERSION_RE = /(\d+)\.(\d+)\.(\d+)/;

/** Label every bump card carries; the weekly check finds its card by it. */
export const BUMP_LABEL = 'editor-build-bump';
export const BUMP_LABELS = `code-mode,editor-build,${BUMP_LABEL}`;

/** The most fuzz the report tries before calling a patch failed (GNU patch's default). */
export const MAX_FUZZ = 2;

export const NO_FLAG_CAVEAT =
  'Absence of a security flag is not proof that a release has no security content: ' +
  'the check only looks for explicit markers (the word "security", CVE and GHSA ids, ' +
  "and code-server's published advisories). VS Code and Node.js fixes arrive through " +
  'the VS Code version a release moves to; read those release notes too.';

function fail(msg) {
  throw new EditorBuildError(msg);
}

/** [major, minor, patch] from "v4.146.0", "4.146.0" or ">= 4.99.4"; null if none. */
export function parseVersion(text) {
  const m = VERSION_RE.exec(String(text ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  const x = typeof a === 'string' ? parseVersion(a) : a;
  const y = typeof b === 'string' ? parseVersion(b) : b;
  if (!x || !y) fail(`Cannot compare versions '${a}' and '${b}'.`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

export function assertReleaseTag(tag) {
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) {
    fail(`'${tag}' is not a release tag like v4.147.0.`);
  }
  return tag;
}

/**
 * Revision for the pin after moving to `newTag`. Artifact names carry both the
 * upstream version and the revision (4.147.0-ah1), so a new upstream version
 * starts again at 1; the same tag only moves forward.
 */
export function nextRevision(pin, newTag) {
  return newTag === pin.tag ? pin.revision + 1 : 1;
}

/**
 * Whether `version` falls in an advisory range such as "<= 4.144.0",
 * "< 4.99.4" or ">= 4.0.0, < 4.99.4". Unparsable ranges return null.
 */
export function versionInRange(version, range) {
  if (typeof range !== 'string' || range.trim() === '') return null;
  const parts = range.split(',').map((p) => p.trim());
  for (const p of parts) {
    const m = /^(<=|>=|<|>|=)?\s*v?(\d+\.\d+\.\d+)$/.exec(p);
    if (!m) return null;
    const c = compareVersions(version, m[2]);
    const op = m[1] ?? '=';
    const ok =
      (op === '<' && c < 0) ||
      (op === '<=' && c <= 0) ||
      (op === '>' && c > 0) ||
      (op === '>=' && c >= 0) ||
      (op === '=' && c === 0);
    if (!ok) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// git apply output and refreshing

/**
 * Parse `git apply --check -v` output into per-file hunk offsets, the fuzz
 * git reported ("Context reduced to (a/b)") and the files that failed.
 * Paths are as git prints them (after -p1, so without code-server/).
 */
export function parseGitApplyOutput(text) {
  const files = [];
  const failed = [];
  let current = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    let m = /^Checking patch (.+)\.\.\.$/.exec(line);
    if (m) {
      current = { file: m[1], hunks: [] };
      files.push(current);
      continue;
    }
    m = /^Hunk #(\d+) succeeded at (\d+)(?: \(offset (-?\d+) lines?\))?\.$/.exec(line);
    if (m && current) {
      current.hunks.push({ hunk: Number(m[1]), at: Number(m[2]), offset: Number(m[3] ?? 0) });
      continue;
    }
    m = /^error: patch failed: (.+):(\d+)$/.exec(line);
    if (m) {
      if (!failed.includes(m[1])) failed.push(m[1]);
      continue;
    }
    m =
      /^error: (.+?): (patch does not apply|No such file or directory|already exists in working directory|does not exist in index|does not match index)$/.exec(
        line,
      );
    if (m && !failed.includes(m[1])) failed.push(m[1]);
  }
  return { files, failed };
}

/** Largest absolute hunk offset in parsed output, and how many hunks moved. */
export function offsetSummary(files) {
  let moved = 0;
  let max = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      if (h.offset !== 0) moved++;
      max = Math.max(max, Math.abs(h.offset));
    }
  }
  return { moved, max };
}

/**
 * Rewrite a patch's hunk headers by the offsets git reported, so it applies
 * at the new line numbers with no offset. Only line numbers change; headers,
 * context and the quilt Index lines are kept byte for byte. Valid only for a
 * patch that applied with offsets and no fuzz.
 */
export function refreshHunkOffsets(patchText, files) {
  const byFile = new Map(files.map((f) => [f.file, new Map(f.hunks.map((h) => [h.hunk, h]))]));
  let hunks = null;
  let n = 0;
  return patchText
    .split('\n')
    .map((line) => {
      const plus = /^\+\+\+ (?:code-server\/)?(\S+)/.exec(line);
      if (plus) {
        hunks = byFile.get(plus[1]) ?? null;
        n = 0;
        return line;
      }
      const m = /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@(.*)$/.exec(line);
      if (!m) return line;
      n++;
      const off = hunks?.get(n)?.offset ?? 0;
      if (off === 0) return line;
      const oldStart = Number(m[1]) + off;
      const newStart = Number(m[3]) + off;
      return `@@ -${oldStart}${m[2] ?? ''} +${newStart}${m[4] ?? ''} @@${m[5]}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// Releases and security

/** VS Code version a code-server release note names ("Code v1.146.0"). */
export function vscodeVersionFromNotes(body) {
  const m = /\bCode v?(\d+\.\d+\.\d+)\b/.exec(String(body ?? ''));
  return m ? m[1] : null;
}

/** Explicit security markers in one release note. */
export function securityMarkers(body) {
  const text = String(body ?? '');
  const cves = [...new Set(text.match(/\bCVE-\d{4}-\d{4,}\b/g) ?? [])];
  const ghsas = [...new Set(text.match(/\bGHSA(?:-[23456789cfghjmpqrvwx]{4}){3}\b/g) ?? [])];
  const mentionsSecurity = /\bsecurity\b/i.test(text) || /\bvulnerab/i.test(text);
  return { mentionsSecurity, cves, ghsas };
}

/**
 * Published, non-prerelease releases newer than `fromVersion` and no newer
 * than `toVersion`, oldest first, with their VS Code version and markers.
 */
export function releasesBetween(releases, fromVersion, toVersion) {
  return releases
    .filter((r) => r && !r.draft && !r.prerelease && TAG_RE.test(r.tag_name ?? ''))
    .filter(
      (r) =>
        compareVersions(r.tag_name, fromVersion) > 0 && compareVersions(r.tag_name, toVersion) <= 0,
    )
    .sort((a, b) => compareVersions(a.tag_name, b.tag_name))
    .map((r) => ({
      tag: r.tag_name,
      url: r.html_url ?? null,
      publishedAt: r.published_at ?? null,
      vscode: vscodeVersionFromNotes(r.body),
      ...securityMarkers(r.body),
    }));
}

/**
 * Advisories that matter for this bump: ones the current pin is affected by
 * (the bump fixes them, or the target is still affected too) and ones that
 * affect the target. Unparsable ranges are kept and marked unknown.
 */
export function relevantAdvisories(advisories, fromVersion, toVersion) {
  const out = [];
  for (const a of advisories ?? []) {
    if (!a || (a.state && a.state !== 'published') || a.withdrawn_at) continue;
    const vulns = (a.vulnerabilities ?? []).filter(
      (v) => !v.package?.name || v.package.name === 'code-server',
    );
    if (vulns.length === 0) continue;
    let current = false;
    let target = false;
    let unknown = false;
    const patched = [];
    for (const v of vulns) {
      const c = versionInRange(fromVersion, v.vulnerable_version_range);
      const t = versionInRange(toVersion, v.vulnerable_version_range);
      if (c === null || t === null) unknown = true;
      if (c) current = true;
      if (t) target = true;
      if (v.patched_versions) patched.push(v.patched_versions);
    }
    if (!current && !target && !unknown) continue;
    out.push({
      ghsa: a.ghsa_id,
      cve: a.cve_id ?? null,
      severity: a.severity ?? null,
      summary: a.summary ?? '',
      url: a.html_url ?? null,
      patched: patched.join(', ') || null,
      affectsCurrent: current,
      affectsTarget: target,
      rangeUnknown: unknown,
    });
  }
  return out;
}

/** True when anything in the range or the advisories is security-relevant. */
export function hasSecurityFlag(range, advisories) {
  return (
    range.some((r) => r.mentionsSecurity || r.cves.length > 0 || r.ghsas.length > 0) ||
    advisories.some((a) => a.affectsCurrent || a.affectsTarget || a.rangeUnknown)
  );
}

// ---------------------------------------------------------------------------
// The report

export function bumpCommand(tag) {
  return `npm run editor-build:bump -- ${tag} --write`;
}

/** Overall outcome: a write needs every patch clean or offset and no removed UI. */
export function reportOk(report) {
  return (
    report.upstreamSeries.ok &&
    report.patches.every((p) => p.status === 'clean' || p.status === 'offset') &&
    report.removed.status === 'ok'
  );
}

function patchLine(p) {
  if (p.status === 'clean') return 'applies cleanly';
  if (p.status === 'offset') {
    const where = p.files
      .filter((f) => f.hunks.some((h) => h.offset !== 0))
      .map(
        (f) =>
          `${f.file}: ${f.hunks.map((h) => `hunk ${h.hunk} ${h.offset > 0 ? '+' : ''}${h.offset}`).join(', ')}`,
      )
      .join('; ');
    return `applies with offset (${where})`;
  }
  if (p.status === 'fuzz') return `applies only with fuzz ${p.fuzz} (${p.failed.join(', ')})`;
  return `FAILS: rejected in ${p.failed.length > 0 ? p.failed.join(', ') : 'unknown file (see git output)'}`;
}

function securityLines(report) {
  const lines = [];
  for (const r of report.releases) {
    const marks = [];
    if (r.mentionsSecurity) marks.push('notes mention security');
    marks.push(...r.cves, ...r.ghsas);
    if (marks.length > 0) lines.push(`${r.tag}: ${marks.join(', ')}`);
  }
  for (const a of report.advisories) {
    const id = [a.ghsa, a.cve].filter(Boolean).join(' / ');
    const state = a.rangeUnknown
      ? 'affected range could not be read'
      : a.affectsTarget
        ? 'STILL AFFECTS the target'
        : 'affects the current pin, fixed by this bump';
    lines.push(
      `${id} (${a.severity ?? 'unknown severity'}): ${a.summary}. ${state}` +
        (a.patched ? `; patched in ${a.patched}` : ''),
    );
  }
  return lines;
}

/** Plain-text report for the terminal. */
export function renderReportText(report) {
  const out = [];
  out.push(
    `code-server ${report.current.tag} -> ${report.target.tag} (${report.target.commit})`,
    `VS Code: ${report.current.vscode ?? '?'} -> ${report.target.vscode ?? '?'}`,
  );
  if (report.sameTag) out.push('The pin is already at this release; the apply check ran anyway.');
  out.push(
    `Releases in range: ${report.releases.map((r) => r.tag).join(', ') || 'none'}`,
    '',
    'Security:',
  );
  const sec = securityLines(report);
  out.push(...(sec.length > 0 ? sec.map((l) => `  ${l}`) : ['  no flags']));
  if (report.advisoryError) out.push(`  advisories could not be read: ${report.advisoryError}`);
  out.push(`  ${NO_FLAG_CAVEAT}`, '');
  out.push(
    report.upstreamSeries.ok
      ? `Upstream series: ${report.upstreamSeries.count} patch(es) applied`
      : `Upstream series: ${report.upstreamSeries.error}`,
    'Our series:',
  );
  for (const p of report.patches) out.push(`  ${p.name}: ${patchLine(p)}`);
  out.push(`Removed-UI check: ${removedLine(report.removed)}`, '');
  out.push(
    `Result: ${reportOk(report) ? 'ready to bump' : 'NOT ready: fix the items above first'}`,
  );
  if (!report.sameTag) out.push(`Bump: ${bumpCommand(report.target.tag)}`);
  return `${out.join('\n')}\n`;
}

function removedLine(r) {
  if (r.status === 'ok') return `ok (${r.scanned} file(s) scanned)`;
  if (r.status === 'skipped') return `skipped: ${r.reason}`;
  return `${r.problems.length} problem(s): ${r.problems.join('; ')}`;
}

const STATUS_MARK = { clean: 'clean', offset: 'offset', fuzz: 'fuzz', fail: '**fails**' };

/** Markdown report, for the card body and the workflow job summary. */
export function renderReportMarkdown(report) {
  const out = [];
  out.push(
    `**Upstream:** ${report.current.tag} → [${report.target.tag}](https://github.com/${report.repository}/releases/tag/${report.target.tag}) (\`${report.target.commit}\`)`,
    `**VS Code:** ${report.current.vscode ?? '?'} → ${report.target.vscode ?? '?'}`,
    `**Releases in range:** ${report.releases.map((r) => r.tag).join(', ') || 'none'}`,
    '',
    '### Security',
    '',
  );
  const sec = securityLines(report);
  out.push(...(sec.length > 0 ? sec.map((l) => `- ${l}`) : ['- No security flags found.']));
  if (report.advisoryError) out.push(`- Advisories could not be read: ${report.advisoryError}`);
  out.push('', `_${NO_FLAG_CAVEAT}_`, '', '### Patch series', '');
  out.push(
    report.upstreamSeries.ok
      ? `Upstream's series: ${report.upstreamSeries.count} patch(es) applied.`
      : `Upstream's series: ${report.upstreamSeries.error}`,
    '',
    '| Patch | Result | Detail |',
    '| --- | --- | --- |',
  );
  for (const p of report.patches) {
    out.push(
      `| \`${p.name}\` | ${STATUS_MARK[p.status]} | ${patchLine(p).replace(/\|/g, '\\|')} |`,
    );
  }
  out.push('', `**Removed-UI check:** ${removedLine(report.removed)}`);
  out.push(
    '',
    `**Result:** ${reportOk(report) ? 'ready to bump.' : 'not ready: fix the failing items first.'}`,
  );
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// The card

export function bumpCardTitle(tag) {
  return `Bump code-server to ${tag}`;
}

export function bumpCardBody(report) {
  const security = hasSecurityFlag(report.releases, report.advisories);
  const lines = [
    `A newer code-server release is out: ${report.target.tag} (our pin is ${report.current.tag}).`,
  ];
  if (security) {
    lines.push(
      '',
      '**Security:** at least one release in this range is flagged as security-relevant (see below). Bump promptly.',
    );
  }
  lines.push(
    '',
    'Run, from the repo root:',
    '',
    '```sh',
    bumpCommand(report.target.tag),
    '```',
    '',
    "It fetches the release, applies upstream's series and ours, refreshes offset patches and moves `editor-build/upstream.json` (revision back to 1). It writes nothing unless every patch applies and the removed-UI check passes. Wiki: `code-server-build-patch-series-and-upstream-bumps`.",
    '',
    'Acceptance criteria:',
    `- \`editor-build/upstream.json\` pins ${report.target.tag} at \`${report.target.commit}\`.`,
    '- Our series applies with zero fuzz (`editor-build/scripts/apply.sh` with quilt, or the Finalize `editor-build` job).',
    '- The removed-UI check passes on the patched source.',
    "- Re-read upstream's `.github/workflows/release.yaml` at the new tag and carry runner or toolchain changes into `.github/workflows/editor-build.yml`.",
    '- After the build publishes: the defaults table in `electron/code-server-defaults.ts` is re-verified against the new VS Code version, and `electron/code-server-release.ts` points at the new build.',
    '',
    '## Apply report',
    '',
    renderReportMarkdown(report).trimEnd(),
    '',
  );
  return lines.join('\n');
}

function cardLabels(card) {
  return String(card.labels ?? '')
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * What the weekly check does on the board. `target` is null when the pin is
 * current. Cards in a column named Done are closed. At most one open bump
 * card: an open one is updated (oldest first if somehow there are several),
 * a closed one with the same title is reopened (the Hub would dedup a create
 * onto it by title), otherwise a card is created.
 */
export function decideBumpCard({ cards, columns, target, title, description }) {
  if (!target) return { action: 'none', reason: 'the pin is at the latest upstream release' };
  const closedColumns = new Set(
    (columns ?? []).filter((c) => /^done$/i.test(String(c.name).trim())).map((c) => c.id),
  );
  const bump = (cards ?? []).filter((c) => cardLabels(c).includes(BUMP_LABEL));
  const open = bump
    .filter((c) => !closedColumns.has(c.column_id))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  if (open.length > 0) {
    const card = open[0];
    if (card.title === title && (card.description ?? '') === description) {
      return { action: 'none', cardId: card.id, reason: 'the open bump card is already current' };
    }
    return {
      action: 'update',
      cardId: card.id,
      reason:
        open.length > 1
          ? `updating the oldest of ${open.length} open bump cards`
          : 'updating the open bump card',
    };
  }
  const norm = (s) => String(s).trim().toLowerCase();
  const sameTitle = (cards ?? []).find((c) => norm(c.title) === norm(title));
  if (sameTitle) {
    return {
      action: 'reopen',
      cardId: sameTitle.id,
      reason: 'a closed card already has this title; reopening it',
    };
  }
  return { action: 'create', reason: 'no open bump card' };
}

// ---------------------------------------------------------------------------
// Side effects

/**
 * Run a command with its stdin closed and a time limit, so a prompt fails
 * instead of waiting. Resolves { code, stdout, stderr }.
 */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        maxBuffer: 64 * 1024 * 1024,
        timeout: opts.timeout ?? 600_000,
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (err && typeof err.code !== 'number' ? err.message : ''),
        });
      },
    );
    child.stdin?.end();
  });
}

/** `git apply` in `cwd`; resolves { code, stdout, stderr }. */
export function gitApply(args, cwd) {
  return run('git', ['apply', ...args], { cwd, timeout: 120_000 });
}

/** Shallow checkout of one code-server commit and its lib/vscode submodule. */
export async function fetchCodeServer({ repository, commit }, dest) {
  const git = async (args, timeout = 900_000) => {
    const r = await run('git', args, { timeout });
    if (r.code !== 0) fail(`git ${args.slice(0, 3).join(' ')} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  mkdirSync(dest, { recursive: true });
  await git(['-C', dest, 'init', '-q']);
  await git(['-C', dest, 'config', 'core.autocrlf', 'false']);
  await git(['-C', dest, 'remote', 'add', 'origin', `https://github.com/${repository}.git`]);
  await git([
    '-C',
    dest,
    '-c',
    'protocol.version=2',
    'fetch',
    '-q',
    '--depth',
    '1',
    'origin',
    commit,
  ]);
  await git([
    '-C',
    dest,
    '-c',
    'advice.detachedHead=false',
    'checkout',
    '-q',
    '--detach',
    'FETCH_HEAD',
  ]);
  await git([
    '-C',
    dest,
    '-c',
    'protocol.version=2',
    'submodule',
    'update',
    '-q',
    '--init',
    '--depth',
    '1',
    'lib/vscode',
  ]);
}

const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2026-03-10';

/**
 * Read-only GitHub REST client for one repository. Endpoints (checked against
 * docs.github.com on 2026-12-04):
 *   GET /repos/{o}/{r}/releases/latest, /releases?per_page=100&page=N
 *   GET /repos/{o}/{r}/git/ref/tags/{tag}, /git/tags/{sha} (annotated tags)
 *   GET /repos/{o}/{r}/security-advisories?state=published
 * All work without a token on a public repository; GH_TOKEN or GITHUB_TOKEN
 * raises the rate limit.
 */
export function githubClient(repository, { fetchImpl = globalThis.fetch, token } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': 'agent-hub-editor-build',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const get = async (path) => {
    const res = await fetchImpl(`${GITHUB_API}/repos/${repository}${path}`, { headers });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      fail(`GitHub GET ${path} returned ${res.status}: ${body.slice(0, 200)}`);
    }
    return res.json();
  };
  return {
    async latestRelease() {
      return get('/releases/latest');
    },
    async listReleases() {
      const all = [];
      for (let page = 1; page <= 10; page++) {
        const batch = await get(`/releases?per_page=100&page=${page}`);
        all.push(...batch);
        if (batch.length < 100) break;
      }
      return all;
    },
    async resolveTag(tag) {
      let ref = await get(`/git/ref/tags/${encodeURIComponent(tag)}`);
      let obj = ref.object;
      for (let i = 0; obj?.type === 'tag' && i < 5; i++) {
        obj = (await get(`/git/tags/${obj.sha}`)).object;
      }
      if (obj?.type !== 'commit' || !/^[0-9a-f]{40}$/.test(obj.sha ?? '')) {
        fail(`Tag ${tag} in ${repository} does not point at a commit.`);
      }
      return obj.sha;
    },
    async advisories() {
      return get('/security-advisories?state=published&per_page=100');
    },
  };
}

// ---------------------------------------------------------------------------
// The bump

function loadPin(dir) {
  return parsePin(readFileSync(join(dir, 'upstream.json'), 'utf8'));
}

function loadSeriesNames(dir) {
  const patchesDir = join(dir, 'patches');
  const files = readdirSync(patchesDir).filter((f) => f !== 'series' && f !== 'README.md');
  const { names, errors } = validatePatchDir(
    readFileSync(join(patchesDir, 'series'), 'utf8'),
    files,
    (n) => readFileSync(join(patchesDir, n), 'utf8'),
  );
  if (errors.length > 0) fail(errors.join('\n'));
  return names;
}

function vscodeVersionInTree(src) {
  try {
    return JSON.parse(readFileSync(join(src, 'lib', 'vscode', 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/** Try one patch: exact (offsets allowed), then with up to MAX_FUZZ fuzz. Applies it if it fits. */
async function tryPatch(name, patchPath, src, applyGit) {
  const exact = await applyGit(['--check', '-v', patchPath], src);
  if (exact.code === 0) {
    const { files } = parseGitApplyOutput(exact.stdout + exact.stderr);
    const applied = await applyGit([patchPath], src);
    if (applied.code !== 0) fail(`git apply ${name} passed --check but failed: ${applied.stderr}`);
    const status = offsetSummary(files).moved > 0 ? 'offset' : 'clean';
    return { name, status, files, failed: [] };
  }
  const { failed } = parseGitApplyOutput(exact.stdout + exact.stderr);
  for (let fuzz = 1; fuzz <= MAX_FUZZ; fuzz++) {
    const ctx = `-C${3 - fuzz}`;
    const loose = await applyGit(['--check', '-v', ctx, patchPath], src);
    if (loose.code === 0) {
      await applyGit([ctx, patchPath], src);
      return { name, status: 'fuzz', fuzz, files: [], failed };
    }
  }
  return { name, status: 'fail', files: [], failed, output: (exact.stderr || exact.stdout).trim() };
}

function snapshot(src, relPaths) {
  return relPaths.map((p) => {
    const abs = join(src, p);
    return { abs, text: existsSync(abs) ? readFileSync(abs) : null };
  });
}

function restore(snap) {
  for (const { abs, text } of snap) {
    if (text === null) rmSync(abs, { force: true });
    else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    }
  }
}

/**
 * Check the series against an upstream release, and with `write` move the pin.
 *
 * io: { dir, github, fetchSource(pin, dest), applyGit(args, cwd), checkRemoved(src),
 *       scratchRoot, log(line) }
 * Resolves { report, written, exitCode }. The scratch tree is removed on every
 * exit path; nothing under `dir` changes unless every check passed.
 */
export async function runBump({ target, write = false }, io) {
  const { dir, github } = io;
  const applyGit = io.applyGit ?? gitApply;
  const fetchSource = io.fetchSource ?? fetchCodeServer;
  const log = io.log ?? (() => {});
  const pin = loadPin(dir);
  const names = loadSeriesNames(dir);

  const latest = target === 'latest' ? (await github.latestRelease()).tag_name : null;
  const tag = assertReleaseTag(latest ?? target);
  const version = parseVersion(tag).join('.');
  if (compareVersions(version, pin.upstreamVersion) < 0) {
    fail(`${tag} is older than the pinned ${pin.tag}; the bump only moves forward.`);
  }
  log(`resolving ${pin.repository} ${tag}`);
  const commit = await github.resolveTag(tag);
  const sameTag = tag === pin.tag;
  if (sameTag && commit !== pin.commit) {
    fail(
      `Tag ${tag} now resolves to ${commit}, not the pinned ${pin.commit}. The tag moved upstream; check before trusting it.`,
    );
  }

  const releasesAll = await github.listReleases();
  const range = releasesBetween(releasesAll, pin.upstreamVersion, version);
  const currentRelease = releasesAll.find((r) => r.tag_name === pin.tag);
  let advisories = [];
  let advisoryError = null;
  try {
    advisories = relevantAdvisories(await github.advisories(), pin.upstreamVersion, version);
  } catch (e) {
    advisoryError = e instanceof Error ? e.message : String(e);
  }

  const report = {
    repository: pin.repository,
    current: {
      tag: pin.tag,
      commit: pin.commit,
      build: buildVersion(pin),
      vscode: vscodeVersionFromNotes(currentRelease?.body),
    },
    target: { tag, commit, vscode: null },
    sameTag,
    releases: range,
    advisories,
    advisoryError,
    upstreamSeries: { ok: false, count: 0, error: 'not run' },
    patches: [],
    removed: { status: 'skipped', reason: 'not run', problems: [] },
  };

  const scratch = mkdtempSync(join(io.scratchRoot ?? tmpdir(), 'editor-build-bump-'));
  let refreshed = new Map();
  try {
    const src = join(scratch, 'code-server');
    log(`fetching ${tag} (${commit}) into a scratch directory`);
    await fetchSource({ repository: pin.repository, tag, commit }, src);
    report.target.vscode = vscodeVersionInTree(src) ?? range.at(-1)?.vscode ?? null;

    const upstreamNames = parseUpstreamSeries(readFileSync(join(src, 'patches', 'series'), 'utf8'));
    for (const n of upstreamNames) {
      const r = await applyGit([join(src, 'patches', n)], src);
      if (r.code !== 0) {
        report.upstreamSeries = {
          ok: false,
          count: upstreamNames.length,
          error: `upstream's own ${n} does not apply at ${tag}: ${r.stderr.trim().split('\n')[0]}`,
        };
        break;
      }
    }
    if (report.upstreamSeries.error === 'not run') {
      report.upstreamSeries = { ok: true, count: upstreamNames.length, error: null };
    }

    if (report.upstreamSeries.ok) {
      const texts = new Map(names.map((n) => [n, readFileSync(join(dir, 'patches', n), 'utf8')]));
      const touched = [...new Set(names.flatMap((n) => patchFiles(texts.get(n))))];
      const snap = snapshot(src, touched);
      for (const n of names) {
        log(`trying ${n}`);
        report.patches.push(await tryPatch(n, join(dir, 'patches', n), src, applyGit));
      }

      if (report.patches.every((p) => p.status === 'clean' || p.status === 'offset')) {
        const check = (io.checkRemoved ?? (() => ({ problems: [], scanned: 0 })))(src);
        report.removed =
          check.problems.length === 0
            ? { status: 'ok', scanned: check.scanned, problems: [] }
            : { status: 'problems', problems: check.problems };
      } else {
        report.removed = {
          status: 'skipped',
          reason: 'not every patch applied',
          problems: [],
        };
      }

      // Refresh offset patches, then prove the stored series now applies
      // with no offset at all on the same tree.
      if (reportOk(report)) {
        for (const p of report.patches) {
          if (p.status === 'offset') {
            refreshed.set(p.name, refreshHunkOffsets(texts.get(p.name), p.files));
          }
        }
        if (refreshed.size > 0) {
          restore(snap);
          const verifyDir = join(scratch, 'refreshed');
          mkdirSync(verifyDir);
          for (const n of names) {
            const path = join(verifyDir, n);
            writeFileSync(path, refreshed.get(n) ?? texts.get(n));
            const r = await tryPatch(n, path, src, applyGit);
            if (r.status !== 'clean') {
              fail(
                `Refreshed ${n} still does not apply exactly (${r.status}); refresh it by hand.`,
              );
            }
          }
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const ok = reportOk(report);
  let written = false;
  if (write) {
    if (!ok) return { report, written, exitCode: 1 };
    if (!sameTag) {
      for (const [n, text] of refreshed) writeFileSync(join(dir, 'patches', n), text);
      const next = {
        repository: pin.repository,
        tag,
        commit,
        revision: nextRevision(pin, tag),
      };
      writeFileSync(join(dir, 'upstream.json'), `${JSON.stringify(next, null, 2)}\n`);
      report.written = { ...next, refreshed: [...refreshed.keys()] };
      written = true;
    }
  }
  return { report, written, exitCode: ok ? 0 : 1 };
}

// ---------------------------------------------------------------------------
// The weekly check

/**
 * Hub board client over fetch with an API key. Uses
 *   GET  /api/projects/{p}/board?limit=all
 *   POST /api/projects/{p}/board/cards
 *   PUT  /api/projects/{p}/board/cards/{id}
 *   POST /api/projects/{p}/board/cards/{id}/move
 *   POST /api/projects/{p}/board/cards/{id}/comments
 */
export function hubBoardClient({ url, apiKey, projectId, fetchImpl = globalThis.fetch }) {
  const base = `${url.replace(/\/+$/, '')}/api/projects/${encodeURIComponent(projectId)}/board`;
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      fail(`Hub ${method} ${path} returned ${res.status}: ${text.slice(0, 200)}`);
    }
    return res.json();
  };
  return {
    board: () => call('GET', '?limit=all'),
    create: (body) => call('POST', '/cards', body),
    update: (id, body) => call('PUT', `/cards/${id}`, body),
    move: (id, columnId) => call('POST', `/cards/${id}/move`, { columnId }),
    comment: (id, content) =>
      call('POST', `/cards/${id}/comments`, { content, author: 'editor-build upstream check' }),
  };
}

/**
 * Weekly: if upstream has a newer release, run the report against it and
 * create, update or reopen the one bump card. io as runBump plus
 * { hub (hubBoardClient or null), summary(markdown), log }.
 * Resolves { action, exitCode, report }.
 */
export async function runWeeklyCheck(io) {
  const log = io.log ?? (() => {});
  const summary = io.summary ?? (() => {});
  const pin = loadPin(io.dir);
  const latest = assertReleaseTag((await io.github.latestRelease()).tag_name);
  const newer = compareVersions(latest, pin.upstreamVersion) > 0;
  let report = null;
  let title = null;
  let description = null;
  if (newer) {
    ({ report } = await runBump({ target: latest, write: false }, io));
    title = bumpCardTitle(latest);
    description = bumpCardBody(report);
    summary(`## code-server upstream check: ${latest} is out\n\n${renderReportMarkdown(report)}`);
  } else {
    summary(`## code-server upstream check\n\nThe pin (${pin.tag}) is the latest release.\n`);
  }

  if (!io.hub) {
    log(
      'editor-build: AGENT_HUB_URL and AGENT_HUB_BUMP_API_KEY are not set, so no card was filed. ' +
        'See the wiki page code-server-build-patch-series-and-upstream-bumps for the setup.',
    );
    summary(
      '\n**No card filed:** the `AGENT_HUB_URL` variable or the `AGENT_HUB_BUMP_API_KEY` secret is missing.\n',
    );
    return { action: 'missing-credentials', exitCode: 1, report };
  }

  const board = await io.hub.board();
  const decision = decideBumpCard({
    cards: board.cards,
    columns: board.columns,
    target: newer ? latest : null,
    title,
    description,
  });
  log(`card: ${decision.action} (${decision.reason})`);
  const security = report ? hasSecurityFlag(report.releases, report.advisories) : false;
  const priority = security ? 'high' : 'medium';
  const todo = (board.columns ?? []).find((c) => /^to ?do$/i.test(String(c.name).trim()));

  if (decision.action === 'create') {
    if (!todo) fail('The board has no To Do column to file the bump card in.');
    const card = await io.hub.create({
      title,
      description,
      priority,
      labels: BUMP_LABELS,
      columnId: todo.id,
      sessionId: null,
    });
    decision.cardId = card.id;
  } else if (decision.action === 'update' || decision.action === 'reopen') {
    await io.hub.update(decision.cardId, { title, description, priority, labels: BUMP_LABELS });
    if (decision.action === 'reopen') {
      if (!todo) fail('The board has no To Do column to reopen the bump card in.');
      await io.hub.move(decision.cardId, todo.id);
    }
    await io.hub.comment(
      decision.cardId,
      `Weekly upstream check: report refreshed for ${latest}${security ? ' (security-relevant)' : ''}.`,
    );
  }
  if (decision.cardId) summary(`\nKanban card: ${decision.action} \`${decision.cardId}\`\n`);
  return { action: decision.action, cardId: decision.cardId ?? null, exitCode: 0, report };
}
