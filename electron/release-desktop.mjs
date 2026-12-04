/**
 * release-desktop — Build the Windows or Linux desktop installers and upload
 * them to the release bucket. macOS has its own script (release-mac.mjs);
 * both share the upload and update-feed logic in release-shared.mjs.
 *
 *   node electron/release-desktop.mjs --platform windows   (on a Windows host)
 *   node electron/release-desktop.mjs --platform linux     (on a Linux host)
 *
 * Between building and uploading it runs packaged-smoke.mjs on the unpacked
 * app (skip with --no-smoke).
 *
 * Uploads to s3://<bucket>/v<version>/:
 *   Windows: Agent Hub-<version>-x64-setup.exe (+ .blockmap when signed)
 *   Linux:   Agent Hub-<version>-x86_64.AppImage, Agent Hub-<version>-amd64.deb
 *
 * Then, last, the update feed under desktop/stable/:
 *   Windows: latest.yml, only for a signed build. electron-updater checks the
 *            new installer's Authenticode signature against the publisher name
 *            in the installed app; an unsigned build has no publisher to check,
 *            so its feed would let any file with the right sha512 install.
 *   Linux:   latest-linux.yml, always. electron-updater checks the AppImage's
 *            sha512 from the feed, which the app reads over HTTPS from a URL
 *            fixed at build time; AppImages carry no signature it can verify.
 *            The deb is not offered through the feed: deb installs update
 *            through the package manager.
 *
 * Only x64 is built. code-server publishes no Windows arm64 build (Windows on
 * Arm runs the x64 app and editor under emulation), and node-pty has no Linux
 * prebuilds, so a Linux arm64 package needs an arm64 runner to compile it.
 *
 * Windows signing, when the secrets are present (otherwise the build is
 * unsigned and SmartScreen warns on first run):
 *   - a certificate: WIN_CSC_LINK (base64 .pfx or a path) and WIN_CSC_KEY_PASSWORD
 *   - or Azure Trusted Signing: AZURE_TENANT_ID, AZURE_CLIENT_ID,
 *     AZURE_CLIENT_SECRET, AGENT_HUB_AZURE_SIGNING_ENDPOINT,
 *     AGENT_HUB_AZURE_SIGNING_ACCOUNT, AGENT_HUB_AZURE_SIGNING_PROFILE and
 *     AGENT_HUB_AZURE_SIGNING_PUBLISHER (the certificate subject's CN)
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { releaseBucketBaseUrl, resolveBucket, updateFeedUrl } from './update-feed.mjs';
import {
  PRODUCT_NAME,
  ROOT,
  artifactPlanItems,
  envSet,
  feedPlanItem,
  headPublic,
  preflightUpdateFeed,
  publishRelease,
  readNotesFile,
  readVersion,
  resolveAwsProfile,
  rewriteFeedInfo,
  run,
} from './release-shared.mjs';

/** Release platform name → Node platform the build must run on. */
export const RELEASE_PLATFORMS = { windows: 'win32', linux: 'linux' };

export const WINDOWS_FEED_FILE = 'latest.yml';
export const LINUX_FEED_FILE = 'latest-linux.yml';

/** Matches `nsis.artifactName` in package.json. */
export function windowsInstallerName(productName, version) {
  return `${productName}-${version}-x64-setup.exe`;
}

/** Matches `linux.artifactName` in package.json (electron-builder's arch names per target). */
export function linuxArtifactNames(productName, version) {
  return {
    appImage: `${productName}-${version}-x86_64.AppImage`,
    deb: `${productName}-${version}-amd64.deb`,
  };
}

const AZURE_ENV = [
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AGENT_HUB_AZURE_SIGNING_ENDPOINT',
  'AGENT_HUB_AZURE_SIGNING_ACCOUNT',
  'AGENT_HUB_AZURE_SIGNING_PROFILE',
  'AGENT_HUB_AZURE_SIGNING_PUBLISHER',
];

/**
 * How the Windows installer gets signed.
 *
 * - `certificate`: WIN_CSC_LINK holds a code signing certificate (.pfx).
 * - `azure`: every Azure Trusted Signing variable is set.
 * - `unsigned`: neither. SmartScreen warns on first run, and no update feed
 *   is published for the build.
 *
 * Half an Azure configuration, or both kinds at once, throws: a release that
 * silently ships unsigned would only hide a misconfigured secret.
 *
 * @returns {{ mode: 'certificate' | 'azure' | 'unsigned', azure?: { endpoint: string, account: string, profile: string, publisher: string } }}
 */
export function resolveWindowsSigning(env = process.env) {
  const cert = envSet(env, 'WIN_CSC_LINK');
  const azureSet = AZURE_ENV.filter((k) => envSet(env, k));
  if (cert && azureSet.length) {
    throw new Error(
      'Both WIN_CSC_LINK and Azure Trusted Signing variables are set. Pick one way to sign the Windows installer.',
    );
  }
  if (cert) return { mode: 'certificate' };
  if (azureSet.length === 0) return { mode: 'unsigned' };
  const missing = AZURE_ENV.filter((k) => !envSet(env, k));
  if (missing.length) {
    throw new Error(
      `Azure Trusted Signing is partly configured; missing ${missing.join(', ')}. ` +
        'Set them all, or unset them to build unsigned.',
    );
  }
  return {
    mode: 'azure',
    azure: {
      endpoint: env.AGENT_HUB_AZURE_SIGNING_ENDPOINT.trim(),
      account: env.AGENT_HUB_AZURE_SIGNING_ACCOUNT.trim(),
      profile: env.AGENT_HUB_AZURE_SIGNING_PROFILE.trim(),
      publisher: env.AGENT_HUB_AZURE_SIGNING_PUBLISHER.trim(),
    },
  };
}

/** Whether a Windows build may publish `latest.yml`. */
export function windowsPublishesFeed(signing) {
  return signing.mode !== 'unsigned';
}

/**
 * electron-builder argv for the Windows installer. `--publish never` for the
 * same reason as on macOS: CI would otherwise try to publish to GitHub.
 *
 * @param {ReturnType<typeof resolveWindowsSigning>} signing
 * @param {string} [feedUrl]
 */
export function windowsBuilderArgs(signing, feedUrl = updateFeedUrl()) {
  const args = [
    'electron-builder',
    '--win',
    'nsis',
    '--x64',
    '--publish',
    'never',
    `-c.publish.url=${feedUrl}`,
  ];
  if (signing.mode === 'azure') {
    const a = signing.azure;
    args.push(
      `-c.win.azureSignOptions.publisherName=${a.publisher}`,
      `-c.win.azureSignOptions.endpoint=${a.endpoint}`,
      `-c.win.azureSignOptions.codeSigningAccountName=${a.account}`,
      `-c.win.azureSignOptions.certificateProfileName=${a.profile}`,
    );
  }
  // A signed release must fail on a broken certificate, not ship unsigned.
  if (signing.mode !== 'unsigned') args.push('-c.forceCodeSigning=true');
  return args;
}

/** electron-builder argv for the Linux AppImage and deb. */
export function linuxBuilderArgs(feedUrl = updateFeedUrl()) {
  return [
    'electron-builder',
    '--linux',
    'AppImage',
    'deb',
    '--x64',
    '--publish',
    'never',
    `-c.publish.url=${feedUrl}`,
  ];
}

/**
 * Upload order for a Windows release, feed last.
 * @param {{ version: string, signed: boolean, productName?: string }} opts
 */
export function windowsUploadPlan({ version, signed, productName = PRODUCT_NAME }) {
  const exe = windowsInstallerName(productName, version);
  if (!signed) return artifactPlanItems(version, [exe]);
  return [...artifactPlanItems(version, [exe, `${exe}.blockmap`]), feedPlanItem(WINDOWS_FEED_FILE)];
}

/**
 * Upload order for a Linux release, feed last.
 * @param {{ version: string, productName?: string }} opts
 */
export function linuxUploadPlan({ version, productName = PRODUCT_NAME }) {
  const { appImage, deb } = linuxArtifactNames(productName, version);
  return [...artifactPlanItems(version, [appImage, deb]), feedPlanItem(LINUX_FEED_FILE)];
}

/** `latest.yml` pointed at the versioned installer. */
export function rewriteWindowsFeed(text, { version, note, productName = PRODUCT_NAME }) {
  return rewriteFeedInfo(text, {
    feedFile: WINDOWS_FEED_FILE,
    version,
    installers: [windowsInstallerName(productName, version)],
    extensions: ['.exe'],
    note,
  });
}

/** `latest-linux.yml` pointed at the versioned AppImage; the deb is left out. */
export function rewriteLinuxFeed(text, { version, note, productName = PRODUCT_NAME }) {
  return rewriteFeedInfo(text, {
    feedFile: LINUX_FEED_FILE,
    version,
    installers: [linuxArtifactNames(productName, version).appImage],
    extensions: ['.appimage'],
    note,
  });
}

/** Parse `--platform windows|linux`; defaults to the host. */
export function parsePlatformArg(argv, hostPlatform = process.platform) {
  const i = argv.indexOf('--platform');
  const raw =
    i >= 0
      ? argv[i + 1]
      : Object.keys(RELEASE_PLATFORMS).find((k) => RELEASE_PLATFORMS[k] === hostPlatform);
  if (!raw || !Object.prototype.hasOwnProperty.call(RELEASE_PLATFORMS, raw)) {
    throw new Error(`--platform must be windows or linux (got ${raw ?? 'nothing'})`);
  }
  if (RELEASE_PLATFORMS[raw] !== hostPlatform) {
    throw new Error(
      `The ${raw} release must be built on ${RELEASE_PLATFORMS[raw]} (this host is ${hostPlatform}).`,
    );
  }
  return raw;
}

async function preflight({ bucket, baseUrl, profile, version, upload }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-feed-check-'));
  try {
    const probeFile = join(dir, 'publish-check.txt');
    writeFileSync(probeFile, `${version}\n`);
    await preflightUpdateFeed({ bucket, baseUrl, profile, probeFile, upload, head: headPublic });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const platform = parsePlatformArg(argv);
  const version = readVersion();
  const bucket = resolveBucket();
  const baseUrl = releaseBucketBaseUrl();
  const profile = resolveAwsProfile();
  const upload = (args) => run('aws', args);
  const signing = platform === 'windows' ? resolveWindowsSigning() : null;
  const publishesFeed = platform === 'linux' || windowsPublishesFeed(signing);

  console.log(
    `Releasing ${PRODUCT_NAME} v${version} for ${platform} → s3://${bucket}/v${version}/`,
  );
  if (signing) console.log(`  Windows signing: ${signing.mode}`);
  if (publishesFeed) {
    await preflight({ bucket, baseUrl, profile, version, upload });
  } else {
    console.log(
      '\nUnsigned Windows build: not publishing update metadata. Installed apps only ' +
        'update to signed releases.',
    );
  }

  run('npm', ['run', 'build']);
  run('npm', ['run', 'build:vscode-extension']);
  run('npx', platform === 'windows' ? windowsBuilderArgs(signing) : linuxBuilderArgs());
  // Launch what was just packaged before anything is uploaded. Linux needs a
  // display, so CI runs this script under xvfb-run.
  if (!argv.includes('--no-smoke')) {
    run(process.execPath, [join(ROOT, 'electron', 'packaged-smoke.mjs')]);
  }

  const releaseDir = resolve(ROOT, 'release');
  const note = readNotesFile();
  if (publishesFeed) {
    const feedFile = platform === 'windows' ? WINDOWS_FEED_FILE : LINUX_FEED_FILE;
    const rewrite = platform === 'windows' ? rewriteWindowsFeed : rewriteLinuxFeed;
    const feedPath = join(releaseDir, feedFile);
    if (!existsSync(feedPath)) throw new Error(`electron-builder did not write ${feedPath}`);
    writeFileSync(feedPath, rewrite(readFileSync(feedPath, 'utf8'), { version, note }));
  }

  await publishRelease({
    plan:
      platform === 'windows'
        ? windowsUploadPlan({ version, signed: publishesFeed })
        : linuxUploadPlan({ version }),
    releaseDir,
    bucket,
    baseUrl,
    profile,
    upload,
    head: headPublic,
    sizeOf: (p) => statSync(p).size,
  });
  console.log(`\n✓ Uploaded ${platform} v${version} artifacts to s3://${bucket}/v${version}/`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
