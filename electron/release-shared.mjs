/**
 * Pieces every desktop release script shares: the version, S3 keys and
 * upload commands, the release note line, the update feed rewrite and the
 * publish order that writes the feed last.
 *
 * Platform scripts (release-mac.mjs, release-desktop.mjs) decide what to
 * build and sign; this module decides how a built release reaches the bucket.
 */
import { readFileSync, existsSync } from 'fs';
import { spawn, spawnSync } from 'child_process';
import { resolve, dirname, join, win32 } from 'path';
import { fileURLToPath } from 'url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { UPDATE_FEED_PREFIX } from './update-feed.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(__dirname, '..');

export const AWS_PROFILE = 'default';
export const PRODUCT_NAME = 'Agent Hub';

/**
 * Read the version string from a package.json file.
 * @param {string} pkgPath absolute path to a package.json
 * @returns {string} version
 */
export function readVersion(pkgPath = resolve(ROOT, 'package.json')) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (!pkg.version) {
    throw new Error(`package.json at ${pkgPath} is missing "version"`);
  }
  return pkg.version;
}

/** Build the S3 object key for a release artifact. */
export function s3Key(version, filename) {
  return `v${version}/${filename}`;
}

/** Build a full s3:// URI. */
export function s3Uri(bucket, key) {
  return `s3://${bucket}/${key}`;
}

/**
 * Decide which AWS CLI profile (if any) to pass to `aws s3 cp`.
 *
 * Priority:
 *   1. If `AWS_PROFILE` is set in env, use that value (including if empty —
 *      an explicit empty string means "no profile flag").
 *   2. Else if ambient static creds are present (`AWS_ACCESS_KEY_ID`), CI is
 *      using OIDC-assumed credentials. Return `null` so no `--profile` flag
 *      is passed, letting the CLI pick up env credentials.
 *   3. Else fall back to the local-dev default (`'default'`).
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null} profile name, or null to omit --profile
 */
export function resolveAwsProfile(env = process.env) {
  if (typeof env.AWS_PROFILE === 'string') {
    return env.AWS_PROFILE === '' ? null : env.AWS_PROFILE;
  }
  if (env.AWS_ACCESS_KEY_ID) {
    return null;
  }
  return AWS_PROFILE;
}

/**
 * Build the `aws s3 cp` arg list, optionally appending `--profile <profile>`.
 * @param {string} src
 * @param {string} dst
 * @param {string | null} profile
 * @returns {string[]}
 */
export function awsCpArgs(src, dst, profile, extra = []) {
  const args = ['s3', 'cp', src, dst, ...extra];
  if (profile) {
    args.push('--profile', profile);
  }
  return args;
}

export function envSet(env, key) {
  return typeof env[key] === 'string' && env[key].trim() !== '';
}

/**
 * The program and argv to spawn for `cmd`. On Windows npm and npx are `.cmd`
 * shims, which Node refuses to spawn without a shell, and a shell would split
 * the paths with spaces our artifact names carry. Run their JavaScript entry
 * with the current Node instead.
 *
 * @returns {{ file: string, args: string[] }}
 */
export function resolveCommand(
  cmd,
  args,
  platform = process.platform,
  execPath = process.execPath,
) {
  if (platform === 'win32' && (cmd === 'npm' || cmd === 'npx')) {
    const cli = win32.join(win32.dirname(execPath), 'node_modules', 'npm', 'bin', `${cmd}-cli.js`);
    return { file: execPath, args: [cli, ...args] };
  }
  return { file: cmd, args };
}

export function run(cmd, args, opts = {}) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const resolved = resolveCommand(cmd, args);
  const result = spawnSync(resolved.file, resolved.args, {
    stdio: 'inherit',
    cwd: opts.cwd || ROOT,
    env: opts.env || process.env,
  });
  if (result.status !== 0) {
    // Throw rather than exit so callers' finally blocks (keychain cleanup) run.
    throw new Error(`${cmd} exited with ${result.status ?? 'signal'}`);
  }
}

/** Bytes of combined output `runCapturingTail` keeps for the caller to inspect. */
export const CAPTURED_TAIL_BYTES = 64 * 1024;

/**
 * Like `run`, but also returns the last `CAPTURED_TAIL_BYTES` of stdout and
 * stderr so a caller can tell why it failed. Output still streams live, since
 * a release build runs for many minutes. Never throws on a non-zero exit.
 *
 * @returns {Promise<{ status: number | null, tail: string }>}
 */
export function runCapturingTail(cmd, args, opts = {}, spawnFn = spawn) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const resolved = resolveCommand(cmd, args);
  return new Promise((resolvePromise, reject) => {
    const child = spawnFn(resolved.file, resolved.args, {
      stdio: ['inherit', 'pipe', 'pipe'],
      cwd: opts.cwd || ROOT,
      env: opts.env || process.env,
    });
    let tail = '';
    const keep = (sink) => (chunk) => {
      sink.write(chunk);
      tail = (tail + chunk.toString()).slice(-CAPTURED_TAIL_BYTES);
    };
    child.stdout.on('data', keep(process.stdout));
    child.stderr.on('data', keep(process.stderr));
    child.on('error', reject);
    child.on('close', (status) => resolvePromise({ status, tail }));
  });
}

// ── Update feed publishing ─────────────────────────────────────────────────

/** Most characters of one "what is new" line shown in the app's update prompt. */
export const RELEASE_NOTE_MAX = 200;

/** Most changes listed in the app's update prompt. */
export const RELEASE_NOTE_ITEMS = 3;

/** Release-notes sections that are housekeeping, not news for the person updating. */
const QUIET_SECTIONS = /^(chores|documentation|tests|build|ci|refactors)$/i;

/**
 * The "what is new" lines for the app's update prompt: the first few changes
 * in the release notes, one per line, without markdown, links, a conventional
 * commit prefix or a trailing commit hash. The release's own version-bump
 * commit and housekeeping sections are skipped. Null when there is nothing to
 * say.
 *
 * @param {string | null | undefined} markdown
 * @returns {string | null}
 */
export function releaseNoteSummary(markdown) {
  const items = [];
  let quiet = false;
  for (const raw of String(markdown ?? '').split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^#{1,6}\s*(.*)$/);
    if (heading) {
      quiet = QUIET_SECTIONS.test(heading[1].trim());
      continue;
    }
    if (quiet || !line || line.startsWith('<!--') || /^[-*_]{3,}$/.test(line)) continue;
    // The compare link and the "nothing changed" placeholder are not changes.
    if (/^\*\*[^*]+\*\*:/.test(line) || /^_.*_$/.test(line)) continue;
    const text = line
      .replace(/^[-*+]\s+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*_]/g, '')
      .replace(/\s*\((?:[0-9a-f]{7,40}|#\d+)\)\s*$/i, '')
      .replace(/\s*\(#\d+\)\s*$/, '')
      .trim();
    if (!text || /^chore\(release\)!?:/i.test(text)) continue;
    const plain = text.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '');
    if (!plain) continue;
    items.push(
      plain.length > RELEASE_NOTE_MAX
        ? `${plain.slice(0, RELEASE_NOTE_MAX - 3).trimEnd()}...`
        : plain,
    );
    if (items.length >= RELEASE_NOTE_ITEMS) break;
  }
  return items.length ? items.join('\n') : null;
}
/**
 * Turn the feed file electron-builder wrote (`latest-mac.yml`, `latest.yml`,
 * `latest-linux.yml`) into the published feed.
 *
 * electron-builder names each installer by bare filename, relative to the
 * feed. The installers live under `v<version>/` instead, so each url becomes
 * `../../v<version>/<name>` (relative to `desktop/stable/`). Keeping the
 * version in the path also lets electron-updater find the previous release's
 * blockmap for a differential download, which it derives by swapping the
 * version in the url.
 *
 * Only entries whose name ends in one of `extensions` are kept (the macOS feed
 * also lists DMGs the updater never installs). Throws unless the file is for
 * `version` and lists exactly `installers` with a sha512 each, so a feed never
 * advertises a file that was not built.
 *
 * @param {string} text
 * @param {{ feedFile: string, version: string, installers: string[], extensions: string[], note?: string | null }} opts
 * @returns {string}
 */
export function rewriteFeedInfo(text, { feedFile, version, installers, extensions, note }) {
  const info = parseYaml(text);
  if (!info || typeof info !== 'object') throw new Error(`${feedFile} is empty`);
  if (info.version !== version) {
    throw new Error(`${feedFile} is for ${info.version}, expected ${version}`);
  }
  const all = Array.isArray(info.files) ? info.files : [];
  const files = all.filter(
    (f) =>
      typeof f?.url === 'string' &&
      extensions.some((ext) => f.url.toLowerCase().endsWith(ext.toLowerCase())),
  );
  const names = files.map((f) => f.url);
  const missing = installers.filter((z) => !names.includes(z));
  const extra = names.filter((n) => !installers.includes(n));
  if (missing.length || extra.length) {
    throw new Error(
      `${feedFile} lists ${JSON.stringify(names)}, expected ${JSON.stringify(installers)}`,
    );
  }
  for (const f of files) {
    if (typeof f.sha512 !== 'string' || !f.sha512) {
      throw new Error(`${feedFile} has no sha512 for ${f.url}`);
    }
  }
  const remote = (name) => `../../v${version}/${encodeURIComponent(name)}`;
  const out = {
    ...info,
    files: files.map((f) => ({ ...f, url: remote(f.url) })),
  };
  // The legacy top-level path/sha512 must name an installer too.
  const legacy = files.find((f) => f.url === info.path) ?? files[0];
  out.path = remote(legacy.url);
  out.sha512 = legacy.sha512;
  if (note) out.releaseNotes = note;
  else delete out.releaseNotes;
  return stringifyYaml(out);
}

/** Upload plan entries for release artifacts under `v<version>/`. */
export function artifactPlanItems(version, files) {
  return files.map((file) => ({ file, key: s3Key(version, file) }));
}

/** Upload plan entry for a feed file. Uncached so installed apps see a release at once. */
export function feedPlanItem(feedFile) {
  return {
    file: feedFile,
    key: `${UPDATE_FEED_PREFIX}/${feedFile}`,
    args: ['--content-type', 'text/yaml', '--cache-control', 'no-cache, max-age=0'],
    feed: true,
  };
}

/** Public https URL of an object key. */
export function publicObjectUrl(baseUrl, key) {
  return `${baseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Upload a release in plan order. Each artifact is checked over public HTTPS
 * (status 200 and the local byte size) before the feed is written, which is
 * what installed apps will fetch; the feed is checked the same way after.
 *
 * @param {{
 *   plan: { file: string, key: string, args?: string[], feed?: true }[],
 *   releaseDir: string,
 *   bucket: string,
 *   baseUrl: string,
 *   profile: string | null,
 *   upload: (args: string[]) => void,
 *   head: (url: string) => Promise<{ status: number, size: number | null }>,
 *   sizeOf: (path: string) => number,
 *   exists?: (path: string) => boolean,
 *   log?: (line: string) => void,
 * }} deps
 */
export async function publishRelease(deps) {
  const log = deps.log ?? console.log;
  const exists = deps.exists ?? existsSync;
  for (const item of deps.plan) {
    const src = join(deps.releaseDir, item.file);
    if (!exists(src)) throw new Error(`Release artifact missing: ${src}`);
  }
  const verify = async (item) => {
    const url = publicObjectUrl(deps.baseUrl, item.key);
    const expected = deps.sizeOf(join(deps.releaseDir, item.file));
    const res = await deps.head(url);
    if (res.status !== 200) {
      throw new Error(
        `Uploaded ${item.key} but ${url} answered ${res.status}. The update feed needs ` +
          'release objects to be publicly readable.',
      );
    }
    if (res.size !== null && res.size !== expected) {
      throw new Error(`${url} is ${res.size} bytes, expected ${expected}`);
    }
  };
  const artifacts = deps.plan.filter((i) => !i.feed);
  const feed = deps.plan.filter((i) => i.feed);
  for (const item of artifacts) {
    deps.upload(
      awsCpArgs(
        join(deps.releaseDir, item.file),
        s3Uri(deps.bucket, item.key),
        deps.profile,
        item.args,
      ),
    );
  }
  for (const item of artifacts) await verify(item);
  for (const item of feed) {
    deps.upload(
      awsCpArgs(
        join(deps.releaseDir, item.file),
        s3Uri(deps.bucket, item.key),
        deps.profile,
        item.args,
      ),
    );
    await verify(item);
    log(`Update feed now offers this release: ${publicObjectUrl(deps.baseUrl, item.key)}`);
  }
}

/** Key the preflight writes to prove the role can publish the feed. */
export const FEED_PREFLIGHT_KEY = `${UPDATE_FEED_PREFIX}/.publish-check`;

/**
 * Before a long build, prove the feed can be published: the deploy role can
 * write under the feed prefix and the object is publicly readable. Fails with
 * what to fix instead of after twenty minutes of building.
 *
 * @param {{
 *   bucket: string,
 *   baseUrl: string,
 *   profile: string | null,
 *   probeFile: string,
 *   upload: (args: string[]) => void,
 *   head: (url: string) => Promise<{ status: number, size: number | null }>,
 * }} deps
 */
export async function preflightUpdateFeed(deps) {
  try {
    deps.upload(awsCpArgs(deps.probeFile, s3Uri(deps.bucket, FEED_PREFLIGHT_KEY), deps.profile));
  } catch (err) {
    throw new Error(
      `Cannot write s3://${deps.bucket}/${UPDATE_FEED_PREFIX}/. The release role needs ` +
        `s3:PutObject on arn:aws:s3:::${deps.bucket}/${UPDATE_FEED_PREFIX}/*. ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const url = publicObjectUrl(deps.baseUrl, FEED_PREFLIGHT_KEY);
  const res = await deps.head(url);
  if (res.status !== 200) {
    throw new Error(
      `${url} answered ${res.status}. Installed apps read the update feed without ` +
        `credentials, so the bucket policy must allow public s3:GetObject on ` +
        `arn:aws:s3:::${deps.bucket}/${UPDATE_FEED_PREFIX}/*.`,
    );
  }
}

/** HEAD a public URL; status 0 when unreachable. */
export async function headPublic(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'manual', cache: 'no-store' });
    const len = res.headers.get('content-length');
    return { status: res.status, size: len === null ? null : Number(len) };
  } catch {
    return { status: 0, size: null };
  }
}

/** The update prompt's note from `AGENT_HUB_RELEASE_NOTES_FILE`, or null. */
export function readNotesFile(env = process.env) {
  const path =
    typeof env.AGENT_HUB_RELEASE_NOTES_FILE === 'string'
      ? env.AGENT_HUB_RELEASE_NOTES_FILE.trim()
      : '';
  if (!path || !existsSync(path)) return null;
  return releaseNoteSummary(readFileSync(path, 'utf8'));
}
