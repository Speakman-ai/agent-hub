import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { writeFileSync, mkdtempSync, mkdirSync, readdirSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  readVersion,
  installCrossPlatformKoffiForMac,
  installCrossPlatformSharpForMac,
  stageOnnxRuntimeForMacX64,
  readDarwinEsbuildDirVersion,
  readNativeDarwinEsbuildVersion,
  crossDarwinEsbuildPackageSpec,
  dmgFilenames,
  s3Key,
  s3Uri,
  resolveAwsProfile,
  awsCpArgs,
  electronBuilderArgs,
  hasNotarizeCredentials,
  resolveMacSigningMode,
  decodeCscLink,
  keychainSetupCommands,
  parseKeychainList,
  electronBuilderSigningEnv,
  prepareSigningKeychain,
  resolveBucket,
  resolveRegion,
  DEFAULT_REGION,
  AWS_PROFILE,
  PRODUCT_NAME,
  zipFilenames,
  releaseNoteSummary,
  rewriteUpdateInfo,
  releaseUploadPlan,
  publishRelease,
  preflightUpdateFeed,
  publicObjectUrl,
  FEED_PREFLIGHT_KEY,
  isTransientCodesignFailure,
  runWithTransientRetry,
} from './release-mac.mjs';
import { parse as parseYaml } from 'yaml';
import { updateFeedUrl } from './update-feed.mjs';

const RELEASE_ENV = { AGENT_HUB_RELEASE_BUCKET: 'releases-test' };

// The release scripts read the bucket from the environment, as in CI.
beforeEach(() => {
  vi.stubEnv('AGENT_HUB_RELEASE_BUCKET', RELEASE_ENV.AGENT_HUB_RELEASE_BUCKET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('release-mac helpers', () => {
  describe('constants', () => {
    it('defaults the region to us-east-2', () => {
      expect(DEFAULT_REGION).toBe('us-east-2');
    });

    it('uses the default AWS profile', () => {
      expect(AWS_PROFILE).toBe('default');
    });
  });

  describe('resolveBucket / resolveRegion', () => {
    it('has no default bucket: an unset AGENT_HUB_RELEASE_BUCKET is an error', () => {
      expect(() => resolveBucket({})).toThrow(/AGENT_HUB_RELEASE_BUCKET is not set/);
      expect(resolveRegion({})).toBe(DEFAULT_REGION);
    });

    it('honours AGENT_HUB_RELEASE_BUCKET / AGENT_HUB_RELEASE_REGION so a fork can self-publish', () => {
      expect(resolveBucket({ AGENT_HUB_RELEASE_BUCKET: '  my-fork-releases  ' })).toBe(
        'my-fork-releases',
      );
      expect(resolveRegion({ AGENT_HUB_RELEASE_REGION: 'eu-west-1' })).toBe('eu-west-1');
    });

    it('treats a blank env value as unset', () => {
      expect(() => resolveBucket({ AGENT_HUB_RELEASE_BUCKET: '   ' })).toThrow(
        /AGENT_HUB_RELEASE_BUCKET is not set/,
      );
      expect(resolveRegion({ AGENT_HUB_RELEASE_REGION: '' })).toBe(DEFAULT_REGION);
    });

    it('targets the Agent Hub product name', () => {
      expect(PRODUCT_NAME).toBe('Agent Hub');
    });
  });

  describe('dmgFilenames', () => {
    it('returns default electron-builder DMG names for both arches', () => {
      expect(dmgFilenames('Agent Hub', '1.3.1')).toEqual({
        arm64: 'Agent Hub-1.3.1-arm64.dmg',
        x64: 'Agent Hub-1.3.1.dmg',
      });
    });

    it('works for pre-release versions', () => {
      expect(dmgFilenames('Agent Hub', '2.0.0-beta.1')).toEqual({
        arm64: 'Agent Hub-2.0.0-beta.1-arm64.dmg',
        x64: 'Agent Hub-2.0.0-beta.1.dmg',
      });
    });
  });

  describe('s3Key', () => {
    it('prefixes with v<version>/', () => {
      expect(s3Key('1.3.1', 'Agent Hub-1.3.1.dmg')).toBe('v1.3.1/Agent Hub-1.3.1.dmg');
    });
  });

  describe('s3Uri', () => {
    it('builds an s3:// URI from bucket + key', () => {
      expect(s3Uri('releases-test', 'v1.3.1/foo.dmg')).toBe('s3://releases-test/v1.3.1/foo.dmg');
    });
  });

  describe('crossDarwinEsbuildPackageSpec', () => {
    it('targets darwin-x64 when the host is arm64', () => {
      expect(crossDarwinEsbuildPackageSpec('arm64', '0.27.7')).toBe('@esbuild/darwin-x64@0.27.7');
    });

    it('targets darwin-arm64 when the host is x64', () => {
      expect(crossDarwinEsbuildPackageSpec('x64', '0.27.7')).toBe('@esbuild/darwin-arm64@0.27.7');
    });

    it('returns null without a version', () => {
      expect(crossDarwinEsbuildPackageSpec('arm64', null)).toBeNull();
    });

    it('returns null for unsupported arch', () => {
      expect(crossDarwinEsbuildPackageSpec('riscv64', '0.27.7')).toBeNull();
    });
  });

  describe('readDarwinEsbuildDirVersion', () => {
    it('reads version from a given @esbuild/<dir>/package.json', () => {
      const dir = mkdtempSync(join(tmpdir(), 'release-mac-esbuild-dir-'));
      const pkgDir = join(dir, 'node_modules/@esbuild/darwin-x64');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ version: '1.2.3' }));
      expect(readDarwinEsbuildDirVersion(dir, 'darwin-x64')).toBe('1.2.3');
    });

    it('returns null when the package path is missing', () => {
      const dir = mkdtempSync(join(tmpdir(), 'release-mac-esbuild-missing-'));
      expect(readDarwinEsbuildDirVersion(dir, 'darwin-x64')).toBeNull();
    });
  });

  describe('readNativeDarwinEsbuildVersion', () => {
    it('reads version from the native darwin esbuild folder for this arch', () => {
      const native =
        process.arch === 'arm64' ? 'darwin-arm64' : process.arch === 'x64' ? 'darwin-x64' : null;
      if (!native) {
        return;
      }
      const dir = mkdtempSync(join(tmpdir(), 'release-mac-esbuild-'));
      const pkgDir = join(dir, 'node_modules/@esbuild', native);
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
      expect(readNativeDarwinEsbuildVersion(dir)).toBe('9.8.7');
    });

    it('returns null when the native darwin esbuild package is absent', () => {
      const dir = mkdtempSync(join(tmpdir(), 'release-mac-no-native-esbuild-'));
      expect(readNativeDarwinEsbuildVersion(dir)).toBeNull();
    });
  });

  describe('readVersion', () => {
    it('reads version from a package.json file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'release-mac-'));
      const pkgPath = join(dir, 'package.json');
      writeFileSync(pkgPath, JSON.stringify({ name: 'x', version: '9.9.9' }));
      expect(readVersion(pkgPath)).toBe('9.9.9');
    });

    it('throws when version is missing', () => {
      const dir = mkdtempSync(join(tmpdir(), 'release-mac-'));
      const pkgPath = join(dir, 'package.json');
      writeFileSync(pkgPath, JSON.stringify({ name: 'x' }));
      expect(() => readVersion(pkgPath)).toThrow(/version/);
    });
  });

  describe('resolveAwsProfile', () => {
    it('returns the value of AWS_PROFILE when set', () => {
      expect(resolveAwsProfile({ AWS_PROFILE: 'release-bot' })).toBe('release-bot');
    });

    it('returns null when AWS_PROFILE is explicitly empty', () => {
      expect(resolveAwsProfile({ AWS_PROFILE: '' })).toBeNull();
    });

    it('returns null when ambient creds are present (CI path)', () => {
      expect(
        resolveAwsProfile({
          AWS_ACCESS_KEY_ID: 'ASIA...',
          AWS_SECRET_ACCESS_KEY: 'xxx',
          AWS_SESSION_TOKEN: 'yyy',
        }),
      ).toBeNull();
    });

    it('falls back to "default" for local dev with no AWS env', () => {
      expect(resolveAwsProfile({})).toBe(AWS_PROFILE);
    });

    it('returns null when AWS_PROFILE is empty and ambient creds are present', () => {
      expect(
        resolveAwsProfile({
          AWS_PROFILE: '',
          AWS_ACCESS_KEY_ID: 'ASIA...',
          AWS_SECRET_ACCESS_KEY: 'xxx',
        }),
      ).toBeNull();
    });

    it('prefers explicit AWS_PROFILE over ambient creds', () => {
      // If a human set AWS_PROFILE locally while ambient creds also leaked in,
      // honor the explicit intent.
      expect(
        resolveAwsProfile({
          AWS_PROFILE: 'staging',
          AWS_ACCESS_KEY_ID: 'ASIA...',
        }),
      ).toBe('staging');
    });
  });

  describe('awsCpArgs', () => {
    it('appends --profile when a profile is provided', () => {
      expect(awsCpArgs('a.dmg', 's3://b/c.dmg', 'default')).toEqual([
        's3',
        'cp',
        'a.dmg',
        's3://b/c.dmg',
        '--profile',
        'default',
      ]);
    });

    it('omits --profile when profile is null (CI ambient creds)', () => {
      expect(awsCpArgs('a.dmg', 's3://b/c.dmg', null)).toEqual([
        's3',
        'cp',
        'a.dmg',
        's3://b/c.dmg',
      ]);
    });

    it('omits --profile when profile is an empty string', () => {
      expect(awsCpArgs('a.dmg', 's3://b/c.dmg', '')).toEqual(['s3', 'cp', 'a.dmg', 's3://b/c.dmg']);
    });
  });

  describe('electronBuilderArgs', () => {
    it('targets macOS DMGs for both arm64 and x64', () => {
      const args = electronBuilderArgs();
      expect(args[0]).toBe('electron-builder');
      expect(args).toContain('--mac');
      expect(args).toContain('dmg');
      expect(args).toContain('--arm64');
      expect(args).toContain('--x64');
    });

    it('passes --publish never to suppress implicit GitHub publish under CI', () => {
      // Regression: electron-builder v26 auto-detects CI (e.g. GitHub Actions
      // runs on macos-latest) and triggers an implicit publish that fails when
      // GH_TOKEN is unset — which it intentionally is in the build-mac job.
      // This flag must always be passed so DMG builds don't depend on a token
      // they were never given.
      const args = electronBuilderArgs();
      const publishIdx = args.indexOf('--publish');
      expect(publishIdx).toBeGreaterThanOrEqual(0);
      expect(args[publishIdx + 1]).toBe('never');
    });
    it('ad-hoc signs by default so arm64 DMGs are not reported as "damaged"', () => {
      // Regression: with no identity, electron-builder left Electron's stock
      // linker signature in place. It no longer matched the packed bundle, so
      // Apple Silicon refused to launch the app and showed "damaged".
      const args = electronBuilderArgs();
      expect(args).toContain('-c.mac.identity=-');
      expect(args).toContain('-c.mac.hardenedRuntime=false');
      expect(args).toContain('-c.mac.notarize=false');
      expect(args).not.toContain('-c.forceCodeSigning=true');
    });

    it('builds the update zips only for Developer ID builds', () => {
      expect(electronBuilderArgs('developer-id')).toContain('zip');
      expect(electronBuilderArgs('adhoc')).not.toContain('zip');
    });

    it('points app-update.yml at the pinned feed URL', () => {
      expect(electronBuilderArgs('adhoc', 'https://b.s3.r.amazonaws.com/desktop/stable')).toContain(
        '-c.publish.url=https://b.s3.r.amazonaws.com/desktop/stable',
      );
      expect(electronBuilderArgs('developer-id', updateFeedUrl(RELEASE_ENV))).toContain(
        '-c.publish.url=https://releases-test.s3.us-east-2.amazonaws.com/desktop/stable',
      );
      vi.stubEnv('AGENT_HUB_RELEASE_BUCKET', '');
      expect(() => electronBuilderArgs('developer-id')).toThrow(/AGENT_HUB_RELEASE_BUCKET/);
    });

    it('leaves identity to the certificate and forces signing in developer-id mode', () => {
      const args = electronBuilderArgs('developer-id');
      expect(args).toContain('-c.forceCodeSigning=true');
      expect(args.some((a) => a.startsWith('-c.mac.identity'))).toBe(false);
      expect(args.some((a) => a.startsWith('-c.mac.hardenedRuntime'))).toBe(false);
      expect(args.some((a) => a.startsWith('-c.mac.notarize'))).toBe(false);
    });
  });

  describe('resolveMacSigningMode', () => {
    const apiKey = {
      APPLE_API_KEY: '/tmp/AuthKey.p8',
      APPLE_API_KEY_ID: 'KEYID',
      APPLE_API_ISSUER: 'issuer-uuid',
    };

    it('is adhoc when no certificate is configured', () => {
      expect(resolveMacSigningMode({})).toBe('adhoc');
      expect(resolveMacSigningMode({ CSC_LINK: '  ' })).toBe('adhoc');
    });

    it('is developer-id with a certificate and an App Store Connect API key', () => {
      expect(resolveMacSigningMode({ CSC_LINK: 'base64p12', ...apiKey })).toBe('developer-id');
    });

    it('accepts CSC_NAME and Apple ID notarization credentials', () => {
      expect(
        resolveMacSigningMode({
          CSC_NAME: 'Developer ID Application: Acme (TEAMID)',
          APPLE_ID: 'a@b.c',
          APPLE_APP_SPECIFIC_PASSWORD: 'pw',
          APPLE_TEAM_ID: 'TEAMID',
        }),
      ).toBe('developer-id');
    });

    it('throws when a certificate is set without notarization credentials', () => {
      expect(() => resolveMacSigningMode({ CSC_LINK: 'base64p12' })).toThrow(/notarization/);
      expect(() =>
        resolveMacSigningMode({ CSC_LINK: 'base64p12', APPLE_API_KEY_ID: 'KEYID' }),
      ).toThrow(/notarization/);
    });

    it('hasNotarizeCredentials requires a complete group', () => {
      expect(hasNotarizeCredentials(apiKey)).toBe(true);
      expect(hasNotarizeCredentials({ ...apiKey, APPLE_API_ISSUER: '' })).toBe(false);
      expect(hasNotarizeCredentials({ APPLE_KEYCHAIN: 'k', APPLE_KEYCHAIN_PROFILE: 'p' })).toBe(
        true,
      );
    });
  });

  describe('signing keychain', () => {
    const base = {
      keychainPath: '/tmp/k/signing.keychain-db',
      keychainPassword: 'KEYCHAIN-PW',
      p12Path: '/tmp/k/cert.p12',
      existingKeychains: ['/Users/runner/Library/Keychains/login.keychain-db'],
    };

    it('unlocks the partition list with the keychain password, not the .p12 password', () => {
      // electron-builder passes the .p12 password to `-k`, which fails with a
      // passwordless .p12 ("SecKeychainUnlock: ... passphrase ... not correct").
      const cmds = keychainSetupCommands({ ...base, p12Password: undefined });
      const partition = cmds.find((c) => c[0] === 'set-key-partition-list');
      expect(partition).toBeDefined();
      expect(partition![partition!.indexOf('-k') + 1]).toBe('KEYCHAIN-PW');
      const imp = cmds.find((c) => c[0] === 'import')!;
      expect(imp[imp.indexOf('-P') + 1]).toBe('');
    });

    it('imports with the .p12 password and creates/unlocks before importing', () => {
      const cmds = keychainSetupCommands({ ...base, p12Password: 'p12pw' });
      const order = cmds.map((c) => c[0]);
      expect(order.indexOf('create-keychain')).toBeLessThan(order.indexOf('import'));
      expect(order.indexOf('unlock-keychain')).toBeLessThan(order.indexOf('import'));
      expect(order.indexOf('import')).toBeLessThan(order.indexOf('set-key-partition-list'));
      const imp = cmds.find((c) => c[0] === 'import')!;
      expect(imp[imp.indexOf('-P') + 1]).toBe('p12pw');
    });

    it('prepends the keychain to the user search list without duplicating it', () => {
      const cmds = keychainSetupCommands({
        ...base,
        existingKeychains: [base.keychainPath, ...base.existingKeychains],
      });
      const list = cmds.find((c) => c[0] === 'list-keychains')!;
      expect(list.slice(4)).toEqual([base.keychainPath, ...base.existingKeychains]);
    });

    it('parses security list-keychains output', () => {
      expect(
        parseKeychainList(
          '    "/Users/runner/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain"\n',
        ),
      ).toEqual([
        '/Users/runner/Library/Keychains/login.keychain-db',
        '/Library/Keychains/System.keychain',
      ]);
    });

    it('hands electron-builder the keychain and strips the cert link', () => {
      const env = electronBuilderSigningEnv(
        { CSC_LINK: 'abc', CSC_KEY_PASSWORD: 'pw', APPLE_API_KEY_ID: 'K' },
        '/tmp/k.keychain-db',
      );
      expect(env).toEqual({ APPLE_API_KEY_ID: 'K', CSC_KEYCHAIN: '/tmp/k.keychain-db' });
    });

    it('decodes CSC_LINK from base64, data URLs, or a file path', () => {
      const bytes = Buffer.from([0x30, 0x82, 0x01, 0xff]);
      const b64 = bytes.toString('base64');
      expect(decodeCscLink(`${b64.slice(0, 3)}\n${b64.slice(3)}`, () => false)).toEqual(bytes);
      expect(decodeCscLink(`data:application/x-pkcs12;base64,${b64}`, () => false)).toEqual(bytes);
      const dir = mkdtempSync(join(tmpdir(), 'csc-'));
      const file = join(dir, 'cert.p12');
      writeFileSync(file, bytes);
      expect(decodeCscLink(file)).toEqual(bytes);
    });

    describe('prepareSigningKeychain', () => {
      const env = { CSC_LINK: Buffer.from('fake-p12').toString('base64') };

      it('removes the temp dir (and the .p12) when listing keychains fails', () => {
        const root = mkdtempSync(join(tmpdir(), 'sign-root-'));
        const calls: string[][] = [];
        const runSecurity = (args: string[]) => {
          calls.push(args);
          if (args[0] === 'list-keychains') throw new Error('list-keychains failed');
          return '';
        };
        expect(() => prepareSigningKeychain(env, { runSecurity, tmpRoot: root })).toThrow(
          /list-keychains failed/,
        );
        expect(readdirSync(root)).toEqual([]);
        // Nothing captured, nothing created: no search-list restore, no delete.
        expect(calls).toEqual([['list-keychains', '-d', 'user']]);
      });

      it('removes the temp dir when CSC_LINK cannot be decoded', () => {
        const root = mkdtempSync(join(tmpdir(), 'sign-root-'));
        expect(() =>
          prepareSigningKeychain(
            { CSC_LINK: '/no/such/cert.p12' },
            { runSecurity: () => '', tmpRoot: root },
          ),
        ).toThrow(/neither/);
        expect(readdirSync(root)).toEqual([]);
      });

      it('restores the search list and deletes the keychain when import fails', () => {
        const root = mkdtempSync(join(tmpdir(), 'sign-root-'));
        const calls: string[][] = [];
        const runSecurity = (args: string[], opts?: { capture?: boolean }) => {
          calls.push(args);
          if (opts?.capture) return '    "/Users/me/login.keychain-db"\n';
          if (args[0] === 'import') throw new Error('import failed');
          return '';
        };
        expect(() => prepareSigningKeychain(env, { runSecurity, tmpRoot: root })).toThrow(
          /import failed/,
        );
        expect(readdirSync(root)).toEqual([]);
        expect(calls).toContainEqual([
          'list-keychains',
          '-d',
          'user',
          '-s',
          '/Users/me/login.keychain-db',
        ]);
        expect(calls.some((c) => c[0] === 'delete-keychain')).toBe(true);
      });

      it('drops the .p12 after import but keeps the keychain until cleanup', () => {
        const root = mkdtempSync(join(tmpdir(), 'sign-root-'));
        const runSecurity = () => '';
        const { env: next, cleanup } = prepareSigningKeychain(env, { runSecurity, tmpRoot: root });
        const [dir] = readdirSync(root);
        expect(existsSync(join(root, dir, 'cert.p12'))).toBe(false);
        expect(next.CSC_KEYCHAIN).toBe(join(root, dir, 'signing.keychain-db'));
        cleanup();
        expect(readdirSync(root)).toEqual([]);
      });
    });

    it('rejects empty, URL, and non-base64 CSC_LINK values', () => {
      expect(() => decodeCscLink('  ')).toThrow(/empty/);
      expect(() => decodeCscLink('https://example.com/cert.p12', () => false)).toThrow(/URL/);
      expect(() => decodeCscLink('/no/such/cert.p12', () => false)).toThrow(/neither/);
    });
  });

  describe('round-trip — filename → upload destination', () => {
    it('produces a full s3:// URI for the arm64 DMG at v1.3.1', () => {
      const { arm64 } = dmgFilenames(PRODUCT_NAME, '1.3.1');
      expect(s3Uri('releases-test', s3Key('1.3.1', arm64))).toBe(
        's3://releases-test/v1.3.1/Agent Hub-1.3.1-arm64.dmg',
      );
    });

    it('produces a full s3:// URI for the x64 DMG at v1.3.1', () => {
      const { x64 } = dmgFilenames(PRODUCT_NAME, '1.3.1');
      expect(s3Uri('releases-test', s3Key('1.3.1', x64))).toBe(
        's3://releases-test/v1.3.1/Agent Hub-1.3.1.dmg',
      );
    });
  });
});

describe('update feed publishing', () => {
  const version = '2.31.297';
  const zips = zipFilenames('Agent Hub', version);
  const feedYaml = [
    `version: ${version}`,
    'files:',
    `  - url: ${zips.x64}`,
    '    sha512: x64sha',
    '    size: 10',
    `  - url: ${zips.arm64}`,
    '    sha512: armsha',
    '    size: 11',
    `path: ${zips.x64}`,
    'sha512: x64sha',
    "releaseDate: '2026-12-04T00:00:00.000Z'",
    '',
  ].join('\n');

  it('names the zips the way electron-builder does', () => {
    expect(zipFilenames('Agent Hub', '1.2.3')).toEqual({
      arm64: 'Agent Hub-1.2.3-arm64-mac.zip',
      x64: 'Agent Hub-1.2.3-mac.zip',
    });
  });

  it('points the feed at the versioned zips and adds the note', () => {
    const out = parseYaml(
      rewriteUpdateInfo(feedYaml, {
        version,
        zips: [zips.arm64, zips.x64],
        note: 'Faster startup',
      }),
    );
    expect(out.files.map((f: { url: string }) => f.url)).toEqual([
      `../../v${version}/Agent%20Hub-${version}-mac.zip`,
      `../../v${version}/Agent%20Hub-${version}-arm64-mac.zip`,
    ]);
    expect(out.path).toBe(`../../v${version}/Agent%20Hub-${version}-mac.zip`);
    expect(out.releaseNotes).toBe('Faster startup');
    // Resolved from the feed base, the url lands next to the DMGs.
    const base = new URL(`${updateFeedUrl(RELEASE_ENV)}/`);
    expect(new URL(out.files[1].url, base).pathname).toBe(
      `/v${version}/Agent%20Hub-${version}-arm64-mac.zip`,
    );
  });

  it('keeps only the zips when electron-builder also lists both DMGs', () => {
    const withDmgs = [
      `version: ${version}`,
      'files:',
      `  - url: ${zips.x64}`,
      '    sha512: x64sha',
      `  - url: ${zips.arm64}`,
      '    sha512: armsha',
      `  - url: Agent Hub-${version}.dmg`,
      '    sha512: x64dmg',
      `  - url: Agent Hub-${version}-arm64.dmg`,
      '    sha512: armdmg',
      `path: Agent Hub-${version}.dmg`,
      'sha512: x64dmg',
      '',
    ].join('\n');
    const out = parseYaml(rewriteUpdateInfo(withDmgs, { version, zips: [zips.arm64, zips.x64] }));
    expect(out.files.map((f: { url: string }) => f.url)).toEqual([
      `../../v${version}/Agent%20Hub-${version}-mac.zip`,
      `../../v${version}/Agent%20Hub-${version}-arm64-mac.zip`,
    ]);
    expect(out.path).toBe(`../../v${version}/Agent%20Hub-${version}-mac.zip`);
    expect(out.sha512).toBe('x64sha');
    expect(() =>
      rewriteUpdateInfo(withDmgs.replace(`url: ${zips.arm64}`, 'url: other.dmg'), {
        version,
        zips: [zips.arm64, zips.x64],
      }),
    ).toThrow(/expected/);
  });

  it('refuses a feed for another version or with missing zips or checksums', () => {
    expect(() => rewriteUpdateInfo(feedYaml, { version: '9.9.9', zips: [zips.x64] })).toThrow(
      /expected 9\.9\.9/,
    );
    expect(() =>
      rewriteUpdateInfo(feedYaml, { version, zips: [zips.arm64, zips.x64, 'other.zip'] }),
    ).toThrow(/expected/);
    expect(() =>
      rewriteUpdateInfo(feedYaml.replace('sha512: armsha', 'sha512: ""'), {
        version,
        zips: [zips.arm64, zips.x64],
      }),
    ).toThrow(/sha512/);
  });

  it('takes the first bullets of the release notes as the prompt lines', () => {
    expect(
      releaseNoteSummary(
        '## v2.31.297\n\n- Add **auto-update** to the [desktop app](https://x) (abc1234)\n- Other',
      ),
    ).toBe('Add auto-update to the desktop app\nOther');
    expect(releaseNoteSummary('## Only a heading\n')).toBeNull();
    expect(releaseNoteSummary(`- ${'a'.repeat(400)}`)!.length).toBeLessThanOrEqual(200);
    expect(releaseNoteSummary('- a\n- b\n- c\n- d')).toBe('a\nb\nc');
  });

  it('lists the merged changes, not the release commit', () => {
    const notes = [
      '## v2.31.326',
      '',
      '### Chores',
      '',
      '- chore(release): v2.31.326 (`462408238`)',
      '',
      '### Other',
      '',
      '- Bring Full Hub Server Agent to parity with Channels assistant (#2037) (`833391e14`)',
      '- Retry macOS release build on Apple timestamp service errors (#2036) (`7449205ff`)',
      '',
      '**Full Changelog**: https://github.com/o/r/compare/v2.31.325...v2.31.326',
    ].join('\n');
    expect(releaseNoteSummary(notes)).toBe(
      'Bring Full Hub Server Agent to parity with Channels assistant\n' +
        'Retry macOS release build on Apple timestamp service errors',
    );
    expect(releaseNoteSummary('### Features\n\n- feat(chat): Faster replies (abc1234)')).toBe(
      'Faster replies',
    );
    expect(
      releaseNoteSummary('## v1\n\n_No user-visible changes since the previous release._'),
    ).toBeNull();
  });

  it('plans the feed file last, and only for Developer ID builds', () => {
    const plan = releaseUploadPlan({ version, signingMode: 'developer-id' });
    expect(plan.map((p) => p.key)).toEqual([
      `v${version}/Agent Hub-${version}-arm64.dmg`,
      `v${version}/Agent Hub-${version}.dmg`,
      `v${version}/${zips.arm64}`,
      `v${version}/${zips.arm64}.blockmap`,
      `v${version}/${zips.x64}`,
      `v${version}/${zips.x64}.blockmap`,
      'desktop/stable/latest-mac.yml',
    ]);
    expect(plan.at(-1)!.feed).toBe(true);
    expect(plan.at(-1)!.args).toContain('no-cache, max-age=0');

    const adhoc = releaseUploadPlan({ version, signingMode: 'adhoc' });
    expect(adhoc.map((p) => p.file)).toEqual([
      `Agent Hub-${version}-arm64.dmg`,
      `Agent Hub-${version}.dmg`,
    ]);
    expect(adhoc.some((p) => p.feed || p.key.startsWith('desktop/'))).toBe(false);
  });

  function fakeDeps(headStatus: (url: string) => number = () => 200) {
    const events: string[] = [];
    return {
      events,
      deps: {
        releaseDir: '/rel',
        bucket: 'bkt',
        baseUrl: 'https://bkt.s3.us-east-2.amazonaws.com',
        profile: null,
        exists: () => true,
        sizeOf: () => 5,
        log: () => {},
        upload: (args: string[]) => {
          events.push(`put ${args[3]}`);
        },
        head: async (url: string) => {
          events.push(`head ${url}`);
          return { status: headStatus(url), size: 5 };
        },
      },
    };
  }

  it('uploads and verifies every artifact before writing the feed', async () => {
    const { events, deps } = fakeDeps();
    await publishRelease({
      ...deps,
      plan: releaseUploadPlan({ version, signingMode: 'developer-id' }),
    });
    const feedPut = events.indexOf('put s3://bkt/desktop/stable/latest-mac.yml');
    expect(feedPut).toBe(events.length - 2);
    const artifactHeads = events.filter((e) => e.startsWith('head') && e.includes(`/v${version}/`));
    expect(artifactHeads).toHaveLength(6);
    expect(events.slice(0, feedPut).filter((e) => e.startsWith('head'))).toHaveLength(6);
    expect(events.at(-1)).toBe(
      `head ${publicObjectUrl(deps.baseUrl, 'desktop/stable/latest-mac.yml')}`,
    );
  });

  it('never writes the feed when an artifact is not publicly readable', async () => {
    const { events, deps } = fakeDeps((url) => (url.endsWith('.blockmap') ? 403 : 200));
    await expect(
      publishRelease({
        ...deps,
        plan: releaseUploadPlan({ version, signingMode: 'developer-id' }),
      }),
    ).rejects.toThrow(/403/);
    expect(events.some((e) => e.includes('latest-mac.yml'))).toBe(false);
  });

  it('refuses to start when an artifact is missing', async () => {
    const { events, deps } = fakeDeps();
    await expect(
      publishRelease({
        ...deps,
        exists: (p: string) => !p.endsWith('.blockmap'),
        plan: releaseUploadPlan({ version, signingMode: 'developer-id' }),
      }),
    ).rejects.toThrow(/missing/);
    expect(events).toEqual([]);
  });

  it('ad-hoc releases upload the DMGs and no metadata', async () => {
    const { events, deps } = fakeDeps();
    await publishRelease({ ...deps, plan: releaseUploadPlan({ version, signingMode: 'adhoc' }) });
    expect(events.filter((e) => e.startsWith('put'))).toEqual([
      `put s3://bkt/v${version}/Agent Hub-${version}-arm64.dmg`,
      `put s3://bkt/v${version}/Agent Hub-${version}.dmg`,
    ]);
  });

  it('preflight names the missing permission or bucket policy', async () => {
    const { deps } = fakeDeps();
    await expect(
      preflightUpdateFeed({
        ...deps,
        probeFile: '/tmp/x',
        upload: () => {
          throw new Error('aws exited with 1');
        },
      }),
    ).rejects.toThrow(/s3:PutObject on arn:aws:s3:::bkt\/desktop\/stable\/\*/);
    await expect(
      preflightUpdateFeed({
        ...deps,
        probeFile: '/tmp/x',
        head: async () => ({ status: 403, size: null }),
      }),
    ).rejects.toThrow(/public s3:GetObject/);
    const ok = fakeDeps();
    await preflightUpdateFeed({ ...ok.deps, probeFile: '/tmp/x' });
    expect(ok.events[0]).toBe(`put s3://bkt/${FEED_PREFLIGHT_KEY}`);
  });
});

describe('Koffi binaries for both macOS installers', () => {
  it.each(['arm64', 'x64'] as const)('installs the matching other CPU binary from %s', (arch) => {
    const root = mkdtempSync(join(tmpdir(), 'koffi-package-'));
    try {
      const moduleDir = join(root, 'node_modules/koffi');
      mkdirSync(moduleDir, { recursive: true });
      writeFileSync(join(moduleDir, 'package.json'), JSON.stringify({ version: '3.4.0' }));
      const other = arch === 'arm64' ? 'x64' : 'arm64';
      const install = vi.fn((spec: string) => {
        expect(spec).toBe(`@koromix/koffi-darwin-${other}@3.4.0`);
        const dir = join(root, `node_modules/@koromix/koffi-darwin-${other}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '3.4.0' }));
      });
      expect(() => installCrossPlatformKoffiForMac(root, arch, vi.fn())).toThrow('cannot package');
      installCrossPlatformKoffiForMac(root, arch, install);
      installCrossPlatformKoffiForMac(root, arch, install);
      expect(install).toHaveBeenCalledOnce();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Sharp binaries for both macOS installers', () => {
  it.each(['arm64', 'x64'] as const)('installs the other CPU sharp and libvips from %s', (arch) => {
    const server = mkdtempSync(join(tmpdir(), 'sharp-package-'));
    try {
      const other = arch === 'arm64' ? 'x64' : 'arm64';
      mkdirSync(join(server, 'node_modules/sharp'), { recursive: true });
      writeFileSync(
        join(server, 'node_modules/sharp/package.json'),
        JSON.stringify({
          optionalDependencies: {
            [`@img/sharp-darwin-${other}`]: '0.35.6',
            [`@img/sharp-libvips-darwin-${other}`]: '1.3.5',
          },
        }),
      );
      const install = vi.fn((specs: string[]) => {
        expect(specs).toEqual([
          `@img/sharp-darwin-${other}@0.35.6`,
          `@img/sharp-libvips-darwin-${other}@1.3.5`,
        ]);
        for (const spec of specs) {
          const at = spec.lastIndexOf('@');
          const dir = join(server, 'node_modules', spec.slice(0, at));
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: spec.slice(at + 1) }));
        }
      });
      expect(() => installCrossPlatformSharpForMac(server, arch, vi.fn())).toThrow(
        'cannot load sharp',
      );
      installCrossPlatformSharpForMac(server, arch, install);
      installCrossPlatformSharpForMac(server, arch, install);
      expect(install).toHaveBeenCalledOnce();
    } finally {
      rmSync(server, { recursive: true, force: true });
    }
  });
});

describe('onnxruntime for the macOS x64 installer', () => {
  it('stages onnxruntime-node 1.22.0 once and verifies its darwin/x64 binary', () => {
    const stage = mkdtempSync(join(tmpdir(), 'ort-stage-'));
    try {
      const install = vi.fn((dir: string, spec: string) => {
        expect(spec).toBe('onnxruntime-node@1.22.0');
        const pkg = join(dir, 'node_modules/onnxruntime-node');
        mkdirSync(join(pkg, 'bin/napi-v6/darwin/x64'), { recursive: true });
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '1.22.0' }));
        writeFileSync(join(pkg, 'bin/napi-v6/darwin/x64/onnxruntime_binding.node'), 'bin');
      });
      expect(() => stageOnnxRuntimeForMacX64(stage, vi.fn())).toThrow(
        'cannot run local embeddings',
      );
      stageOnnxRuntimeForMacX64(stage, install);
      stageOnnxRuntimeForMacX64(stage, install);
      expect(install).toHaveBeenCalledOnce();
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
});

describe('runWithTransientRetry', () => {
  const TIMESTAMP_TAIL =
    'big5-added.json: replacing existing signature\n' +
    'big5-added.json: A timestamp was expected but was not found.';

  it('recognises the Apple timestamp failure and nothing else', () => {
    expect(isTransientCodesignFailure(TIMESTAMP_TAIL)).toBe(true);
    expect(isTransientCodesignFailure('The timestamp service is not available.')).toBe(true);
    expect(isTransientCodesignFailure('errSecInternalComponent')).toBe(false);
    expect(isTransientCodesignFailure(undefined)).toBe(false);
  });

  it('retries a timestamp failure and succeeds on the next attempt', async () => {
    const attempt = vi
      .fn()
      .mockResolvedValueOnce({ status: 1, tail: TIMESTAMP_TAIL })
      .mockResolvedValueOnce({ status: 0, tail: '' });
    const sleep = vi.fn().mockResolvedValue(undefined);
    await runWithTransientRetry(attempt, { sleep, log: () => {} });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('does not retry an unrelated failure', async () => {
    const attempt = vi.fn().mockResolvedValue({ status: 1, tail: 'notarization failed' });
    const sleep = vi.fn();
    await expect(
      runWithTransientRetry(attempt, { label: 'electron-builder', sleep, log: () => {} }),
    ).rejects.toThrow('electron-builder exited with 1');
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('gives up after maxAttempts timestamp failures', async () => {
    const attempt = vi.fn().mockResolvedValue({ status: 1, tail: TIMESTAMP_TAIL });
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(
      runWithTransientRetry(attempt, { maxAttempts: 3, sleep, log: () => {} }),
    ).rejects.toThrow('exited with 1');
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});
