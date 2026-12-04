/**
 * release-mac — Build macOS DMGs for both arm64 and x64, upload to S3.
 *
 * Invoked via `npm run release:mac` from the repo root or from the
 * `build-mac` job in `.github/workflows/release-prod.yml`.
 *
 * Requires:
 *   - macOS host (electron-builder needs hdiutil + Apple toolchain for DMGs)
 *   - AWS credentials with write access to the bucket, via either:
 *       • the `default` CLI profile (local dev), OR
 *       • ambient env-var credentials populated by aws-actions/configure-aws-credentials (CI)
 *
 * Uploads to: s3://<bucket>/v<version>/
 *   - Agent Hub-<version>-arm64.dmg
 *   - Agent Hub-<version>.dmg   (Intel x64)
 *
 * Developer ID builds also upload the update zips (with their blockmaps) and,
 * last, the update feed `s3://<bucket>/desktop/stable/latest-mac.yml` that
 * installed apps read. Ad-hoc builds never touch the feed: Squirrel.Mac cannot
 * install an update whose signature does not match the running app.
 *
 * The destination bucket/region are env-configurable so a fork can publish to
 * its own infra without editing this script: set `AGENT_HUB_RELEASE_BUCKET` /
 * `AGENT_HUB_RELEASE_REGION`. They fall back to the reference release bucket.
 */
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'fs';
import { spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  DEFAULT_BUCKET,
  DEFAULT_REGION,
  UPDATE_FEED_PREFIX,
  releaseBucketBaseUrl,
  resolveBucket,
  resolveRegion,
  updateFeedUrl,
} from './update-feed.mjs';

export { DEFAULT_BUCKET, DEFAULT_REGION, UPDATE_FEED_PREFIX, resolveBucket, resolveRegion };

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

export const BUCKET = resolveBucket();
export const REGION = resolveRegion();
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

/**
 * Compute the default electron-builder DMG filenames for a given version.
 * These match electron-builder's default artifact naming when targets are
 * `--mac dmg --arm64 --x64` with no custom `artifactName`.
 */
export function dmgFilenames(productName, version) {
  return {
    arm64: `${productName}-${version}-arm64.dmg`,
    x64: `${productName}-${version}.dmg`,
  };
}

/**
 * electron-builder's default macOS zip names (`${productName}-${version}-${arch}-mac.zip`,
 * arch omitted for the default x64). The updater downloads these, not the DMGs.
 */
export function zipFilenames(productName, version) {
  return {
    arm64: `${productName}-${version}-arm64-mac.zip`,
    x64: `${productName}-${version}-mac.zip`,
  };
}

/** The feed file electron-updater's generic provider reads on macOS. */
export const MAC_FEED_FILE = 'latest-mac.yml';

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

function envSet(env, key) {
  return typeof env[key] === 'string' && env[key].trim() !== '';
}

/**
 * Whether the env carries a complete notarytool credential set. These are the
 * three groups electron-builder's `notarizeIfProvided` recognises.
 */
export function hasNotarizeCredentials(env = process.env) {
  const all = (...keys) => keys.every((k) => envSet(env, k));
  return (
    all('APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER') ||
    all('APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID') ||
    all('APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE')
  );
}

/**
 * Pick how the .app gets signed.
 *
 * - `developer-id`: a certificate is supplied (`CSC_LINK` / `CSC_NAME`), so
 *   electron-builder signs with it under hardened runtime and notarizes.
 * - `adhoc`: no certificate. We still sign with identity `-` because an
 *   unsigned arm64 bundle carries Electron's stale linker signature, which
 *   Apple Silicon rejects as "damaged" with no right-click → Open escape.
 *   Ad-hoc gets users to the ordinary "unidentified developer" prompt.
 *
 * A certificate without notarization credentials throws: a Developer ID
 * build that skips notarization is still blocked by Gatekeeper, so shipping
 * it would only hide a misconfigured secret.
 *
 * @returns {'developer-id' | 'adhoc'}
 */
export function resolveMacSigningMode(env = process.env) {
  if (!envSet(env, 'CSC_LINK') && !envSet(env, 'CSC_NAME')) {
    return 'adhoc';
  }
  if (!hasNotarizeCredentials(env)) {
    throw new Error(
      'CSC_LINK/CSC_NAME is set but notarization credentials are missing. Set ' +
        'APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER (or APPLE_ID + ' +
        'APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID), or unset CSC_LINK to ' +
        'build ad-hoc signed.'
    );
  }
  return 'developer-id';
}

/**
 * Build the electron-builder arg list for our macOS DMG release.
 *
 * `--publish never` is required: when running under CI (e.g. GitHub Actions),
 * electron-builder auto-detects the environment and triggers an *implicit*
 * publish to GitHub Releases, which fails because the `build-mac` job
 * intentionally does not expose `GH_TOKEN` (releases are created upstream by
 * the `release` job using `RELEASE_PAT`, and DMG distribution is handled by
 * the subsequent `aws s3 cp` step in this script — not by electron-builder).
 *
 * Ad-hoc mode turns off hardened runtime (library validation would reject
 * Electron's frameworks under an ad-hoc identity) and notarization (Apple
 * only notarizes Developer ID signatures). Developer ID mode forces code
 * signing so a broken certificate fails the build instead of silently
 * producing an unsigned DMG.
 *
 * Only Developer ID builds produce the update zips: the feed advertises signed,
 * notarized releases only.
 *
 * @param {'developer-id' | 'adhoc'} signingMode
 * @param {string} [feedUrl]
 * @returns {string[]}
 */
export function electronBuilderArgs(signingMode = 'adhoc', feedUrl = updateFeedUrl()) {
  const args = [
    'electron-builder',
    '--mac',
    'dmg',
    ...(signingMode === 'developer-id' ? ['zip'] : []),
    '--arm64',
    '--x64',
    '--publish',
    'never',
    // Written into the app's app-update.yml and used for latest-mac.yml. The
    // app pins the same URL in code; this keeps a fork's bucket consistent.
    `-c.publish.url=${feedUrl}`,
  ];
  if (signingMode === 'developer-id') {
    args.push('-c.forceCodeSigning=true');
  } else {
    args.push('-c.mac.identity=-', '-c.mac.hardenedRuntime=false', '-c.mac.notarize=false');
  }
  return args;
}

/**
 * Turn `CSC_LINK` into .p12 bytes. Accepts a path to an existing file or the
 * base64 blob GitHub secrets carry (optionally prefixed `data:...;base64,`).
 *
 * @returns {Buffer}
 */
export function decodeCscLink(cscLink, exists = existsSync, read = readFileSync) {
  const raw = String(cscLink ?? '').trim();
  if (!raw) {
    throw new Error('CSC_LINK is empty');
  }
  const path = raw.startsWith('file://')
    ? fileURLToPath(raw)
    : raw.replace(/^~(?=\/)/, process.env.HOME || '~');
  if (raw.length < 1024 && exists(path)) {
    return read(path);
  }
  if (/^https?:\/\//.test(raw)) {
    throw new Error(
      'CSC_LINK as an http(s) URL is not supported; pass a base64 .p12 or a file path',
    );
  }
  const b64 = raw.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error('CSC_LINK is neither an existing file nor base64 .p12 data');
  }
  return Buffer.from(b64, 'base64');
}

/**
 * `security` argv lists that build a throwaway signing keychain.
 *
 * electron-builder's own import runs `set-key-partition-list -k <p12 password>`,
 * but `-k` is the *keychain* password. That only works by accident, and with a
 * passwordless .p12 it fails with "SecKeychainUnlock: The user name or
 * passphrase you entered is not correct". We build the keychain ourselves and
 * pass the right password, then hand electron-builder the keychain via
 * `CSC_KEYCHAIN` so its import path never runs.
 *
 * @param {{ keychainPath: string, keychainPassword: string, p12Path: string, p12Password?: string, existingKeychains?: string[] }} opts
 * @returns {string[][]}
 */
export function keychainSetupCommands({
  keychainPath,
  keychainPassword,
  p12Path,
  p12Password,
  existingKeychains = [],
}) {
  return [
    ['create-keychain', '-p', keychainPassword, keychainPath],
    ['set-keychain-settings', '-lut', '21600', keychainPath],
    ['unlock-keychain', '-p', keychainPassword, keychainPath],
    [
      'import',
      p12Path,
      '-k',
      keychainPath,
      '-f',
      'pkcs12',
      '-P',
      p12Password ?? '',
      '-T',
      '/usr/bin/codesign',
      '-T',
      '/usr/bin/productbuild',
    ],
    [
      'set-key-partition-list',
      '-S',
      'apple-tool:,apple:',
      '-s',
      '-k',
      keychainPassword,
      keychainPath,
    ],
    [
      'list-keychains',
      '-d',
      'user',
      '-s',
      keychainPath,
      ...existingKeychains.filter((k) => k !== keychainPath),
    ],
  ];
}

/** Parse `security list-keychains -d user` output into paths. */
export function parseKeychainList(output) {
  return String(output ?? '')
    .split('\n')
    .map((line) => line.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

/**
 * Env for electron-builder once our keychain holds the identity: drop the
 * cert link and its password so electron-builder skips its own import, and
 * point it at the keychain to discover the Developer ID identity in.
 */
export function electronBuilderSigningEnv(env, keychainPath) {
  const next = { ...env, CSC_KEYCHAIN: keychainPath };
  delete next.CSC_LINK;
  delete next.CSC_KEY_PASSWORD;
  return next;
}

/** Run `security`, never echoing argv (it carries passwords). */
function security(args, { capture = false, allowFail = false } = {}) {
  const result = spawnSync('/usr/bin/security', args, {
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.status !== 0 && !allowFail) {
    throw new Error(`security ${args[0]} failed (exit ${result.status ?? 'signal'})`);
  }
  return result.stdout || '';
}

/**
 * Import `CSC_LINK` into a fresh keychain. Returns the electron-builder env
 * and a cleanup that deletes the keychain and restores the search list.
 *
 * Everything after the temp dir exists runs under cleanup: the dir may hold a
 * passwordless signing key, so no failure path may leave it on disk.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ runSecurity?: (args: string[], opts?: { capture?: boolean, allowFail?: boolean }) => string, tmpRoot?: string }} [deps]
 */
export function prepareSigningKeychain(env = process.env, deps = {}) {
  const runSecurity = deps.runSecurity || security;
  const dir = mkdtempSync(join(deps.tmpRoot || tmpdir(), 'agent-hub-signing-'));
  const keychainPath = join(dir, 'signing.keychain-db');
  const p12Path = join(dir, 'cert.p12');
  /** @type {string[] | null} */
  let existingKeychains = null;
  let keychainCreated = false;
  const cleanup = () => {
    try {
      if (existingKeychains) {
        runSecurity(['list-keychains', '-d', 'user', '-s', ...existingKeychains], {
          allowFail: true,
        });
      }
      if (keychainCreated) {
        runSecurity(['delete-keychain', keychainPath], { allowFail: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    writeFileSync(p12Path, decodeCscLink(env.CSC_LINK), { mode: 0o600 });
    existingKeychains = parseKeychainList(
      runSecurity(['list-keychains', '-d', 'user'], { capture: true }),
    );
    console.log('\nImporting signing certificate into a temporary keychain');
    for (const cmd of keychainSetupCommands({
      keychainPath,
      keychainPassword: randomBytes(32).toString('base64'),
      p12Path,
      p12Password: env.CSC_KEY_PASSWORD,
      existingKeychains,
    })) {
      if (cmd[0] === 'create-keychain') keychainCreated = true;
      runSecurity(cmd);
    }
    rmSync(p12Path, { force: true });
  } catch (err) {
    cleanup();
    throw err;
  }
  return { env: electronBuilderSigningEnv(env, keychainPath), cleanup };
}

function requireMac() {
  if (process.platform !== 'darwin') {
    console.error(
      `✗ release:mac must be run on macOS (current platform: ${process.platform})`
    );
    console.error(
      '  electron-builder requires hdiutil + Apple toolchain to produce DMGs.'
    );
    process.exit(1);
  }
}

function run(cmd, args, opts = {}) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    cwd: opts.cwd || ROOT,
    env: opts.env || process.env,
  });
  if (result.status !== 0) {
    // Throw rather than exit so callers' finally blocks (keychain cleanup) run.
    throw new Error(`${cmd} exited with ${result.status ?? 'signal'}`);
  }
}

/**
 * Read `version` from `server/node_modules/@esbuild/<dirName>/package.json`.
 * @returns {string | null} semver string, or null if missing / invalid shape
 */
export function readDarwinEsbuildDirVersion(serverDir, dirName) {
  if (!dirName) {
    return null;
  }
  const pkgPath = resolve(serverDir, 'node_modules/@esbuild', dirName, 'package.json');
  if (!existsSync(pkgPath)) {
    return null;
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`✗ Could not parse ${pkgPath}: ${msg}`);
    process.exit(1);
  }
  const v = raw && typeof raw.version === 'string' ? raw.version : null;
  return v;
}

/**
 * Version of the installed native darwin @esbuild binary under server/node_modules.
 * Used to pin the cross-arch binary to the same release as tsx/esbuild.
 */
export function readNativeDarwinEsbuildVersion(serverDir) {
  const nativeDir =
    process.arch === 'arm64'
      ? 'darwin-arm64'
      : process.arch === 'x64'
        ? 'darwin-x64'
        : null;
  return readDarwinEsbuildDirVersion(serverDir, nativeDir);
}

/**
 * npm package spec for the non-native macOS esbuild binary (for universal DMG packaging).
 */
export function crossDarwinEsbuildPackageSpec(arch = process.arch, nativeVersion) {
  if (!nativeVersion) {
    return null;
  }
  const other =
    arch === 'arm64' ? 'darwin-x64' : arch === 'x64' ? 'darwin-arm64' : null;
  if (!other) {
    return null;
  }
  return `@esbuild/${other}@${nativeVersion}`;
}

function installCrossPlatformEsbuildForServer() {
  const serverDir = resolve(ROOT, 'server');
  const otherDir =
    process.arch === 'arm64' ? 'darwin-x64' : process.arch === 'x64' ? 'darwin-arm64' : null;
  if (!otherDir) {
    console.warn(
      `\nSkipping cross-arch esbuild install: unexpected process.arch=${process.arch}`
    );
    return;
  }
  const v = readNativeDarwinEsbuildVersion(serverDir);
  if (!v) {
    console.error(
      '✗ Could not read native @esbuild/darwin-* version under server/node_modules. Run npm ci (or npm install) in server/ first.'
    );
    process.exit(1);
  }
  const crossV = readDarwinEsbuildDirVersion(serverDir, otherDir);
  if (crossV === v) {
    console.log(
      `\nCross-arch esbuild already satisfies native version (@esbuild/${otherDir}@${crossV}), skipping install.`
    );
    return;
  }
  if (crossV) {
    console.log(
      `\nCross-arch @esbuild/${otherDir}@${crossV} differs from native @${v}; reinstalling to match.`
    );
  }
  const spec = crossDarwinEsbuildPackageSpec(process.arch, v);
  console.log(
    '\nInstalling cross-platform esbuild binary for server (other macOS arch for DMG packaging)...'
  );
  // npm refuses wrong-CPU optional packages without --force; safe here (official scoped binary only).
  run('npm', ['install', '--no-save', '--force', spec], { cwd: serverDir });
}

// ── Update feed publishing ─────────────────────────────────────────────────

/** Most characters of the "what is new" line shown in the app's update prompt. */
export const RELEASE_NOTE_MAX = 200;

/**
 * One short "what is new" line from release notes markdown: the first bullet
 * or sentence, without markdown, links or a trailing commit hash. Null when
 * there is nothing to say.
 *
 * @param {string | null | undefined} markdown
 * @returns {string | null}
 */
export function releaseNoteLine(markdown) {
  for (const raw of String(markdown ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('<!--') || /^[-*_]{3,}$/.test(line)) {
      continue;
    }
    const text = line
      .replace(/^[-*+]\s+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*_]/g, '')
      .replace(/\s*\((?:[0-9a-f]{7,40}|#\d+)\)\s*$/i, '')
      .trim();
    if (!text) continue;
    return text.length > RELEASE_NOTE_MAX ? `${text.slice(0, RELEASE_NOTE_MAX - 3).trimEnd()}...` : text;
  }
  return null;
}

/**
 * Turn the `latest-mac.yml` electron-builder wrote into the published feed.
 *
 * electron-builder names each zip by bare filename, relative to the feed. The
 * zips live under `v<version>/` next to the DMGs instead, so each url becomes
 * `../../v<version>/<name>` (relative to `desktop/stable/`). Keeping the
 * version in the path also lets electron-updater find the previous release's
 * blockmap for a differential download, which it derives by swapping the
 * version in the url.
 *
 * Throws unless the file is for `version` and lists exactly the expected zips
 * with a sha512 each, so a feed never advertises a file that was not built.
 *
 * @param {string} text
 * @param {{ version: string, zips: string[], note?: string | null }} opts
 * @returns {string}
 */
export function rewriteUpdateInfo(text, { version, zips, note }) {
  const info = parseYaml(text);
  if (!info || typeof info !== 'object') throw new Error(`${MAC_FEED_FILE} is empty`);
  if (info.version !== version) {
    throw new Error(`${MAC_FEED_FILE} is for ${info.version}, expected ${version}`);
  }
  // electron-builder also lists the DMGs; the macOS updater only installs
  // zips, and the DMG entries would point at files the feed does not serve.
  const all = Array.isArray(info.files) ? info.files : [];
  const files = all.filter((f) => typeof f?.url === 'string' && f.url.toLowerCase().endsWith('.zip'));
  const names = files.map((f) => f.url);
  const missing = zips.filter((z) => !names.includes(z));
  const extra = names.filter((n) => !zips.includes(n));
  if (missing.length || extra.length) {
    throw new Error(
      `${MAC_FEED_FILE} lists zips ${JSON.stringify(names)}, expected ${JSON.stringify(zips)}`,
    );
  }
  for (const f of files) {
    if (typeof f.sha512 !== 'string' || !f.sha512) {
      throw new Error(`${MAC_FEED_FILE} has no sha512 for ${f.url}`);
    }
  }
  const remote = (name) => `../../v${version}/${encodeURIComponent(name)}`;
  const out = {
    ...info,
    files: files.map((f) => ({ ...f, url: remote(f.url) })),
  };
  // The legacy top-level path/sha512 must name a zip too.
  const legacy = files.find((f) => f.url === info.path) ?? files[0];
  out.path = remote(legacy.url);
  out.sha512 = legacy.sha512;
  if (note) out.releaseNotes = note;
  else delete out.releaseNotes;
  return stringifyYaml(out);
}

/**
 * Every object a release uploads, in upload order. The feed file, when there
 * is one, is last: it is the commit point, so a half-uploaded release is
 * never advertised.
 *
 * @param {{ version: string, signingMode: 'developer-id' | 'adhoc', productName?: string }} opts
 * @returns {{ file: string, key: string, args?: string[], feed?: true }[]}
 */
export function releaseUploadPlan({ version, signingMode, productName = PRODUCT_NAME }) {
  const dmgs = dmgFilenames(productName, version);
  const plan = [dmgs.arm64, dmgs.x64].map((file) => ({ file, key: s3Key(version, file) }));
  if (signingMode !== 'developer-id') return plan;
  const zips = zipFilenames(productName, version);
  for (const zip of [zips.arm64, zips.x64]) {
    plan.push({ file: zip, key: s3Key(version, zip) });
    plan.push({ file: `${zip}.blockmap`, key: s3Key(version, `${zip}.blockmap`) });
  }
  plan.push({
    file: MAC_FEED_FILE,
    key: `${UPDATE_FEED_PREFIX}/${MAC_FEED_FILE}`,
    args: ['--content-type', 'text/yaml', '--cache-control', 'no-cache, max-age=0'],
    feed: true,
  });
  return plan;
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
 *   plan: ReturnType<typeof releaseUploadPlan>,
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
      awsCpArgs(join(deps.releaseDir, item.file), s3Uri(deps.bucket, item.key), deps.profile, item.args),
    );
  }
  for (const item of artifacts) await verify(item);
  for (const item of feed) {
    deps.upload(
      awsCpArgs(join(deps.releaseDir, item.file), s3Uri(deps.bucket, item.key), deps.profile, item.args),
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
async function headPublic(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'manual', cache: 'no-store' });
    const len = res.headers.get('content-length');
    return { status: res.status, size: len === null ? null : Number(len) };
  } catch {
    return { status: 0, size: null };
  }
}

function readNotesFile(env = process.env) {
  const path = typeof env.AGENT_HUB_RELEASE_NOTES_FILE === 'string' ? env.AGENT_HUB_RELEASE_NOTES_FILE.trim() : '';
  if (!path || !existsSync(path)) return null;
  return releaseNoteLine(readFileSync(path, 'utf8'));
}

export async function main() {
  requireMac();
  const signingMode = resolveMacSigningMode();
  const version = readVersion();
  const baseUrl = releaseBucketBaseUrl();
  const profile = resolveAwsProfile();
  const upload = (args) => run('aws', args);

  console.log(
    `Releasing ${PRODUCT_NAME} v${version} → s3://${BUCKET}/v${version}/`
  );
  if (profile) {
    console.log(`  (using AWS profile: ${profile})`);
  } else {
    console.log('  (using ambient AWS env credentials — no --profile flag)');
  }

  if (signingMode === 'developer-id') {
    const dir = mkdtempSync(join(tmpdir(), 'agent-hub-feed-check-'));
    try {
      const probeFile = join(dir, 'publish-check.txt');
      writeFileSync(probeFile, `${version}\n`);
      await preflightUpdateFeed({ bucket: BUCKET, baseUrl, profile, probeFile, upload, head: headPublic });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    console.log(
      '\nAd-hoc signed build: not publishing update metadata. Installed apps only ' +
        'auto-update to Developer ID signed, notarized releases.'
    );
  }

  // 1. Build the React client and the bundled editor extension
  run('npm', ['run', 'build']);
  run('npm', ['run', 'build:vscode-extension']);

  // 2. Ensure both platform esbuild binaries are present in server/node_modules.
  //    The build machine only gets its native @esbuild/darwin-* from npm ci.
  //    The other macOS arch is needed so tsx works inside that arch's DMG.
  installCrossPlatformEsbuildForServer();

  // 3. Build and sign both DMGs (and update zips) in one electron-builder invocation
  console.log(`\nmacOS signing mode: ${signingMode}`);
  const keychain =
    signingMode === 'developer-id' && envSet(process.env, 'CSC_LINK')
      ? prepareSigningKeychain()
      : null;
  try {
    run('npx', electronBuilderArgs(signingMode, updateFeedUrl()), { env: keychain?.env });
  } finally {
    keychain?.cleanup();
  }

  // 4. Rewrite the feed to point at the versioned zips
  const releaseDir = resolve(ROOT, 'release');
  if (signingMode === 'developer-id') {
    const feedPath = join(releaseDir, MAC_FEED_FILE);
    const zips = zipFilenames(PRODUCT_NAME, version);
    writeFileSync(
      feedPath,
      rewriteUpdateInfo(readFileSync(feedPath, 'utf8'), {
        version,
        zips: [zips.arm64, zips.x64],
        note: readNotesFile(),
      }),
    );
  }

  // 5. Upload, verify, then publish the feed last
  await publishRelease({
    plan: releaseUploadPlan({ version, signingMode }),
    releaseDir,
    bucket: BUCKET,
    baseUrl,
    profile,
    upload,
    head: headPublic,
    sizeOf: (p) => statSync(p).size,
  });

  console.log(
    `\n✓ Uploaded v${version} artifacts to s3://${BUCKET}/v${version}/`
  );
}

// Run when invoked directly (not imported in tests)
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
