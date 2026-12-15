/**
 * release-mac — Build macOS DMGs for both arm64 and x64, upload to S3.
 *
 * Invoked via `npm run release:mac` from the repo root or from the
 * `build-mac` job in `.github/workflows/release-all.yml`.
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
 * its own infra without editing this script: set `AGENT_HUB_RELEASE_BUCKET`
 * (required, no default) and `AGENT_HUB_RELEASE_REGION` (defaults to us-east-2).
 */
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'fs';
import { spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import { DARWIN_X64_ONNXRUNTIME_STAGE, DARWIN_X64_ONNXRUNTIME_VERSION } from './after-pack.mjs';
import {
  DEFAULT_REGION,
  UPDATE_FEED_PREFIX,
  releaseBucketBaseUrl,
  resolveBucket,
  resolveRegion,
  updateFeedUrl,
} from './update-feed.mjs';
import {
  AWS_PROFILE,
  FEED_PREFLIGHT_KEY,
  PRODUCT_NAME,
  RELEASE_NOTE_MAX,
  ROOT,
  artifactPlanItems,
  awsCpArgs,
  envSet,
  feedPlanItem,
  headPublic,
  preflightUpdateFeed,
  publicObjectUrl,
  publishRelease,
  readNotesFile,
  readVersion,
  releaseNoteSummary,
  resolveAwsProfile,
  rewriteFeedInfo,
  run,
  runCapturingTail,
  s3Key,
  s3Uri,
} from './release-shared.mjs';

export { DEFAULT_REGION, UPDATE_FEED_PREFIX, resolveBucket, resolveRegion };
export {
  AWS_PROFILE,
  FEED_PREFLIGHT_KEY,
  PRODUCT_NAME,
  RELEASE_NOTE_MAX,
  awsCpArgs,
  preflightUpdateFeed,
  publicObjectUrl,
  publishRelease,
  readVersion,
  releaseNoteSummary,
  resolveAwsProfile,
  s3Key,
  s3Uri,
};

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
        'build ad-hoc signed.',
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
    console.error(`✗ release:mac must be run on macOS (current platform: ${process.platform})`);
    console.error('  electron-builder requires hdiutil + Apple toolchain to produce DMGs.');
    process.exit(1);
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
    process.arch === 'arm64' ? 'darwin-arm64' : process.arch === 'x64' ? 'darwin-x64' : null;
  return readDarwinEsbuildDirVersion(serverDir, nativeDir);
}

/**
 * npm package spec for the non-native macOS esbuild binary (for universal DMG packaging).
 */
export function crossDarwinEsbuildPackageSpec(arch = process.arch, nativeVersion) {
  if (!nativeVersion) {
    return null;
  }
  const other = arch === 'arm64' ? 'darwin-x64' : arch === 'x64' ? 'darwin-arm64' : null;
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
    console.warn(`\nSkipping cross-arch esbuild install: unexpected process.arch=${process.arch}`);
    return;
  }
  const v = readNativeDarwinEsbuildVersion(serverDir);
  if (!v) {
    console.error(
      '✗ Could not read native @esbuild/darwin-* version under server/node_modules. Run npm ci (or npm install) in server/ first.',
    );
    process.exit(1);
  }
  const crossV = readDarwinEsbuildDirVersion(serverDir, otherDir);
  if (crossV === v) {
    console.log(
      `\nCross-arch esbuild already satisfies native version (@esbuild/${otherDir}@${crossV}), skipping install.`,
    );
    return;
  }
  if (crossV) {
    console.log(
      `\nCross-arch @esbuild/${otherDir}@${crossV} differs from native @${v}; reinstalling to match.`,
    );
  }
  const spec = crossDarwinEsbuildPackageSpec(process.arch, v);
  console.log(
    '\nInstalling cross-platform esbuild binary for server (other macOS arch for DMG packaging)...',
  );
  // npm refuses wrong-CPU optional packages without --force; safe here (official scoped binary only).
  run('npm', ['install', '--no-save', '--force', spec], { cwd: serverDir });
}

/** npm normally installs only the host CPU; both DMGs need their own Koffi binary. */
export function installCrossPlatformKoffiForMac(
  root = ROOT,
  arch = process.arch,
  install = (spec) =>
    run('npm', ['install', '--no-save', '--package-lock=false', '--force', spec], { cwd: root }),
) {
  const other = arch === 'arm64' ? 'x64' : arch === 'x64' ? 'arm64' : null;
  if (!other) throw new Error(`Unsupported macOS build architecture: ${arch}`);
  const version = JSON.parse(
    readFileSync(join(root, 'node_modules/koffi/package.json'), 'utf8'),
  ).version;
  const name = `@koromix/koffi-darwin-${other}`;
  const target = join(root, 'node_modules', name, 'package.json');
  if (existsSync(target) && JSON.parse(readFileSync(target, 'utf8')).version === version) return;
  install(`${name}@${version}`);
  if (!existsSync(target) || JSON.parse(readFileSync(target, 'utf8')).version !== version) {
    throw new Error(`Missing ${name}@${version}; cannot package atomic file rename.`);
  }
}

/**
 * Stage onnxruntime-node@1.22.0, the last release with macOS x64 binaries, for
 * the x64 package (afterPack swaps it in; see after-pack.mjs). Installed with
 * --ignore-scripts: the binaries ship in the npm package.
 */
export function stageOnnxRuntimeForMacX64(
  stage = DARWIN_X64_ONNXRUNTIME_STAGE,
  install = (dir, spec) =>
    run('npm', [
      'install',
      '--no-save',
      '--package-lock=false',
      '--ignore-scripts',
      '--force',
      '--prefix',
      dir,
      spec,
    ]),
) {
  const pkg = join(stage, 'node_modules/onnxruntime-node/package.json');
  const binding = join(
    stage,
    'node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/onnxruntime_binding.node',
  );
  const version = () => (existsSync(pkg) ? JSON.parse(readFileSync(pkg, 'utf8')).version : null);
  if (version() === DARWIN_X64_ONNXRUNTIME_VERSION && existsSync(binding)) return;
  install(stage, `onnxruntime-node@${DARWIN_X64_ONNXRUNTIME_VERSION}`);
  if (version() !== DARWIN_X64_ONNXRUNTIME_VERSION || !existsSync(binding)) {
    throw new Error(
      `Missing onnxruntime-node@${DARWIN_X64_ONNXRUNTIME_VERSION} darwin/x64 binary in ${stage}; the x64 DMG cannot run local embeddings.`,
    );
  }
}

/**
 * Sharp (loaded by the local embedding model's Transformers.js) needs its
 * native package and libvips for each DMG's CPU; npm installs only the host's.
 * Versions come from sharp's own optionalDependencies so they always match.
 */
export function installCrossPlatformSharpForMac(
  serverDir = resolve(ROOT, 'server'),
  arch = process.arch,
  install = (specs) =>
    run('npm', ['install', '--no-save', '--package-lock=false', '--force', ...specs], {
      cwd: serverDir,
    }),
) {
  const other = arch === 'arm64' ? 'x64' : arch === 'x64' ? 'arm64' : null;
  if (!other) throw new Error(`Unsupported macOS build architecture: ${arch}`);
  const sharpPkg = join(serverDir, 'node_modules/sharp/package.json');
  if (!existsSync(sharpPkg)) return;
  const optional = JSON.parse(readFileSync(sharpPkg, 'utf8')).optionalDependencies ?? {};
  const names = [`@img/sharp-darwin-${other}`, `@img/sharp-libvips-darwin-${other}`];
  const installedVersion = (name) => {
    const p = join(serverDir, 'node_modules', name, 'package.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')).version : null;
  };
  const missing = names.filter((n) => optional[n] && installedVersion(n) !== optional[n]);
  if (missing.length === 0) return;
  install(missing.map((n) => `${n}@${optional[n]}`));
  for (const n of missing) {
    if (installedVersion(n) !== optional[n]) {
      throw new Error(`Missing ${n}@${optional[n]}; the ${other} DMG cannot load sharp.`);
    }
  }
}

/**
 * Turn the `latest-mac.yml` electron-builder wrote into the published feed:
 * only the zips (Squirrel.Mac installs those, never the DMGs), pointed at the
 * versioned prefix. See rewriteFeedInfo.
 *
 * @param {string} text
 * @param {{ version: string, zips: string[], note?: string | null }} opts
 * @returns {string}
 */
export function rewriteUpdateInfo(text, { version, zips, note }) {
  return rewriteFeedInfo(text, {
    feedFile: MAC_FEED_FILE,
    version,
    installers: zips,
    extensions: ['.zip'],
    note,
  });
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
  const plan = artifactPlanItems(version, [dmgs.arm64, dmgs.x64]);
  if (signingMode !== 'developer-id') return plan;
  const zips = zipFilenames(productName, version);
  for (const zip of [zips.arm64, zips.x64]) {
    plan.push(...artifactPlanItems(version, [zip, `${zip}.blockmap`]));
  }
  plan.push(feedPlanItem(MAC_FEED_FILE));
  return plan;
}

/**
 * codesign and notarytool failures that come from Apple's timestamp service
 * being unreachable, not from our build. A retry usually succeeds.
 */
const TRANSIENT_CODESIGN_PATTERNS = [
  /A timestamp was expected but was not found/i,
  /The timestamp service is not available/i,
];

/** @param {string | null | undefined} output */
export function isTransientCodesignFailure(output) {
  return TRANSIENT_CODESIGN_PATTERNS.some((re) => re.test(String(output ?? '')));
}

export const SIGNING_MAX_ATTEMPTS = 3;
export const SIGNING_RETRY_DELAY_MS = 60_000;

/**
 * Run `attempt` until it exits 0. Retries only when the failure output matches
 * a transient Apple timestamp error; any other failure throws at once.
 *
 * @param {() => Promise<{ status: number | null, tail: string }>} attempt
 */
export async function runWithTransientRetry(
  attempt,
  {
    label = 'command',
    maxAttempts = SIGNING_MAX_ATTEMPTS,
    delayMs = SIGNING_RETRY_DELAY_MS,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    log = console.log,
  } = {},
) {
  for (let n = 1; ; n++) {
    const { status, tail } = await attempt();
    if (status === 0) return;
    if (n < maxAttempts && isTransientCodesignFailure(tail)) {
      log(
        `\n${label} failed on an Apple timestamp service error ` +
          `(attempt ${n}/${maxAttempts}); retrying in ${Math.round(delayMs / 1000)}s.`,
      );
      await sleep(delayMs);
      continue;
    }
    throw new Error(`${label} exited with ${status ?? 'signal'}`);
  }
}

export async function main() {
  requireMac();
  const signingMode = resolveMacSigningMode();
  const version = readVersion();
  const bucket = resolveBucket();
  const baseUrl = releaseBucketBaseUrl();
  const profile = resolveAwsProfile();
  const upload = (args) => run('aws', args);

  console.log(`Releasing ${PRODUCT_NAME} v${version} → s3://${bucket}/v${version}/`);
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
      await preflightUpdateFeed({
        bucket,
        baseUrl,
        profile,
        probeFile,
        upload,
        head: headPublic,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    console.log(
      '\nAd-hoc signed build: not publishing update metadata. Installed apps only ' +
        'auto-update to Developer ID signed, notarized releases.',
    );
  }

  // 1. Build the React client and the bundled editor extension
  run('npm', ['run', 'build']);
  run('npm', ['run', 'build:vscode-extension']);

  // 2. Ensure both platform esbuild binaries are present in server/node_modules.
  //    The build machine only gets its native @esbuild/darwin-* from npm ci.
  //    The other macOS arch is needed so tsx works inside that arch's DMG.
  installCrossPlatformEsbuildForServer();
  installCrossPlatformKoffiForMac();
  installCrossPlatformSharpForMac();
  stageOnnxRuntimeForMacX64();

  // 3. Build and sign both DMGs (and update zips) in one electron-builder invocation
  console.log(`\nmacOS signing mode: ${signingMode}`);
  const keychain =
    signingMode === 'developer-id' && envSet(process.env, 'CSC_LINK')
      ? prepareSigningKeychain()
      : null;
  try {
    const builderArgs = electronBuilderArgs(signingMode, updateFeedUrl());
    await runWithTransientRetry(
      () => runCapturingTail('npx', builderArgs, { env: keychain?.env }),
      {
        label: 'electron-builder',
      },
    );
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
    bucket,
    baseUrl,
    profile,
    upload,
    head: headPublic,
    sizeOf: (p) => statSync(p).size,
  });

  console.log(`\n✓ Uploaded v${version} artifacts to s3://${bucket}/v${version}/`);
}

// Run when invoked directly (not imported in tests)
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
