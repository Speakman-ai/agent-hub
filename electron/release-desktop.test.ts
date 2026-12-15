import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse as parseYaml } from 'yaml';
import {
  LINUX_FEED_FILE,
  WINDOWS_FEED_FILE,
  linuxArtifactNames,
  linuxBuilderArgs,
  linuxUploadPlan,
  parsePlatformArg,
  resolveWindowsSigning,
  rewriteLinuxFeed,
  rewriteWindowsFeed,
  windowsBuilderArgs,
  windowsInstallerName,
  windowsPublishesFeed,
  windowsUploadPlan,
} from './release-desktop.mjs';
import { publishRelease, resolveCommand, runCapturingTail } from './release-shared.mjs';
import { updateFeedUrl } from './update-feed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FEED = 'https://bucket.s3.us-east-2.amazonaws.com/desktop/stable';

const AZURE = {
  AZURE_TENANT_ID: 't',
  AZURE_CLIENT_ID: 'c',
  AZURE_CLIENT_SECRET: 's',
  AGENT_HUB_AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net',
  AGENT_HUB_AZURE_SIGNING_ACCOUNT: 'agent-hub',
  AGENT_HUB_AZURE_SIGNING_PROFILE: 'public-trust',
  AGENT_HUB_AZURE_SIGNING_PUBLISHER: 'Agent Hub Inc',
};

describe('artifact names', () => {
  it('match the artifactName templates in package.json', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      build: { nsis: { artifactName: string }; linux: { artifactName: string } };
    };
    // electron-builder's ${arch}: x64 for NSIS, x86_64 for AppImage, amd64 for deb.
    const expand = (tpl: string, arch: string, ext: string) =>
      tpl
        .replace('${productName}', 'Agent Hub')
        .replace('${version}', '1.2.3')
        .replace('${arch}', arch)
        .replace('${ext}', ext);
    expect(windowsInstallerName('Agent Hub', '1.2.3')).toBe(
      expand(pkg.build.nsis.artifactName, 'x64', 'exe'),
    );
    const linux = linuxArtifactNames('Agent Hub', '1.2.3');
    expect(linux.appImage).toBe(expand(pkg.build.linux.artifactName, 'x86_64', 'AppImage'));
    expect(linux.deb).toBe(expand(pkg.build.linux.artifactName, 'amd64', 'deb'));
  });

  it('start with the product name and version like the DMGs', () => {
    expect(windowsInstallerName('Agent Hub', '1.2.3')).toBe('Agent Hub-1.2.3-x64-setup.exe');
    expect(linuxArtifactNames('Agent Hub', '1.2.3')).toEqual({
      appImage: 'Agent Hub-1.2.3-x86_64.AppImage',
      deb: 'Agent Hub-1.2.3-amd64.deb',
    });
  });
});

describe('Windows signing', () => {
  it('builds unsigned with no secrets', () => {
    expect(resolveWindowsSigning({})).toEqual({ mode: 'unsigned' });
    expect(windowsPublishesFeed({ mode: 'unsigned' })).toBe(false);
  });

  it('signs with a certificate from WIN_CSC_LINK', () => {
    expect(resolveWindowsSigning({ WIN_CSC_LINK: 'base64' })).toEqual({ mode: 'certificate' });
  });

  it('signs with Azure Trusted Signing when every variable is set', () => {
    expect(resolveWindowsSigning(AZURE)).toEqual({
      mode: 'azure',
      azure: {
        endpoint: 'https://eus.codesigning.azure.net',
        account: 'agent-hub',
        profile: 'public-trust',
        publisher: 'Agent Hub Inc',
      },
    });
  });

  it('refuses half an Azure configuration instead of shipping unsigned', () => {
    expect(() => resolveWindowsSigning({ AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c' })).toThrow(
      /missing AZURE_CLIENT_SECRET/,
    );
  });

  it('refuses both kinds at once', () => {
    expect(() => resolveWindowsSigning({ ...AZURE, WIN_CSC_LINK: 'x' })).toThrow(/Pick one/);
  });

  it('ignores the macOS certificate variable', () => {
    expect(resolveWindowsSigning({ CSC_LINK: 'mac.p12' })).toEqual({ mode: 'unsigned' });
  });
});

describe('electron-builder argv', () => {
  it('builds the x64 NSIS installer with the pinned feed and never publishes', () => {
    expect(windowsBuilderArgs({ mode: 'unsigned' }, FEED)).toEqual([
      'electron-builder',
      '--win',
      'nsis',
      '--x64',
      '--publish',
      'never',
      `-c.publish.url=${FEED}`,
    ]);
  });

  it('forces signing for a signed build so a bad certificate fails it', () => {
    expect(windowsBuilderArgs({ mode: 'certificate' }, FEED)).toContain('-c.forceCodeSigning=true');
    const azure = windowsBuilderArgs(resolveWindowsSigning(AZURE), FEED);
    expect(azure).toContain('-c.forceCodeSigning=true');
    expect(azure).toContain('-c.win.azureSignOptions.publisherName=Agent Hub Inc');
    expect(azure).toContain('-c.win.azureSignOptions.certificateProfileName=public-trust');
    expect(azure).toContain('-c.win.azureSignOptions.codeSigningAccountName=agent-hub');
    expect(azure).toContain('-c.win.azureSignOptions.endpoint=https://eus.codesigning.azure.net');
  });

  it('builds the x64 AppImage and deb', () => {
    expect(linuxBuilderArgs(FEED)).toEqual([
      'electron-builder',
      '--linux',
      'AppImage',
      'deb',
      '--x64',
      '--publish',
      'never',
      `-c.publish.url=${FEED}`,
    ]);
  });

  it('defaults to the feed of AGENT_HUB_RELEASE_BUCKET and refuses without it', () => {
    vi.stubEnv('AGENT_HUB_RELEASE_BUCKET', 'releases-test');
    expect(linuxBuilderArgs()).toContain(`-c.publish.url=${updateFeedUrl()}`);
    vi.stubEnv('AGENT_HUB_RELEASE_BUCKET', '');
    expect(() => linuxBuilderArgs()).toThrow(/AGENT_HUB_RELEASE_BUCKET is not set/);
    vi.unstubAllEnvs();
  });
});

describe('upload plans', () => {
  it('signed Windows: installer, blockmap, then latest.yml last', () => {
    const plan = windowsUploadPlan({ version: '1.2.3', signed: true });
    expect(plan.map((p: { key: string }) => p.key)).toEqual([
      'v1.2.3/Agent Hub-1.2.3-x64-setup.exe',
      'v1.2.3/Agent Hub-1.2.3-x64-setup.exe.blockmap',
      'desktop/stable/latest.yml',
    ]);
    expect(plan.at(-1)).toMatchObject({ file: WINDOWS_FEED_FILE, feed: true });
  });

  it('unsigned Windows: the installer only, no update metadata', () => {
    const plan = windowsUploadPlan({ version: '1.2.3', signed: false });
    expect(plan).toEqual([
      { file: 'Agent Hub-1.2.3-x64-setup.exe', key: 'v1.2.3/Agent Hub-1.2.3-x64-setup.exe' },
    ]);
  });

  it('Linux: AppImage and deb, then latest-linux.yml last', () => {
    const plan = linuxUploadPlan({ version: '1.2.3' });
    expect(plan.map((p: { key: string }) => p.key)).toEqual([
      'v1.2.3/Agent Hub-1.2.3-x86_64.AppImage',
      'v1.2.3/Agent Hub-1.2.3-amd64.deb',
      'desktop/stable/latest-linux.yml',
    ]);
    expect(plan.at(-1)).toMatchObject({ file: LINUX_FEED_FILE, feed: true });
    expect(plan.at(-1)?.args).toEqual([
      '--content-type',
      'text/yaml',
      '--cache-control',
      'no-cache, max-age=0',
    ]);
  });

  it('uploads and checks every Linux artifact before writing the feed', async () => {
    const order: string[] = [];
    await publishRelease({
      plan: linuxUploadPlan({ version: '1.2.3' }),
      releaseDir: '/r',
      bucket: 'b',
      baseUrl: 'https://b.example',
      profile: null,
      upload: (args: string[]) => order.push(`put ${args[3]}`),
      head: async (url: string) => {
        order.push(`head ${url}`);
        return { status: 200, size: 10 };
      },
      sizeOf: () => 10,
      exists: () => true,
      log: () => {},
    });
    const feedPut = order.indexOf('put s3://b/desktop/stable/latest-linux.yml');
    expect(feedPut).toBe(order.length - 2);
    expect(order.slice(0, feedPut).filter((l) => l.startsWith('head'))).toHaveLength(2);
  });
});

describe('feed rewrite', () => {
  const windowsFeed = [
    'version: 1.2.3',
    'files:',
    '  - url: Agent Hub-1.2.3-x64-setup.exe',
    '    sha512: abc',
    '    size: 100',
    'path: Agent Hub-1.2.3-x64-setup.exe',
    'sha512: abc',
    "releaseDate: '2026-12-04T00:00:00.000Z'",
  ].join('\n');

  it('points latest.yml at the versioned installer and adds the note', () => {
    const out = parseYaml(rewriteWindowsFeed(windowsFeed, { version: '1.2.3', note: 'Faster' }));
    expect(out.files).toEqual([
      { url: '../../v1.2.3/Agent%20Hub-1.2.3-x64-setup.exe', sha512: 'abc', size: 100 },
    ]);
    expect(out.path).toBe('../../v1.2.3/Agent%20Hub-1.2.3-x64-setup.exe');
    expect(out.releaseNotes).toBe('Faster');
  });

  it('refuses a Windows feed for another version', () => {
    expect(() => rewriteWindowsFeed(windowsFeed, { version: '1.2.4', note: null })).toThrow(
      /latest.yml is for 1.2.3/,
    );
  });

  it('keeps only the AppImage in latest-linux.yml', () => {
    const linuxFeed = [
      'version: 1.2.3',
      'files:',
      '  - url: Agent Hub-1.2.3-x86_64.AppImage',
      '    sha512: aaa',
      '    size: 200',
      '    blockMapSize: 12',
      '  - url: Agent Hub-1.2.3-amd64.deb',
      '    sha512: ddd',
      '    size: 150',
      'path: Agent Hub-1.2.3-x86_64.AppImage',
      'sha512: aaa',
    ].join('\n');
    const out = parseYaml(rewriteLinuxFeed(linuxFeed, { version: '1.2.3', note: null }));
    expect(out.files).toEqual([
      {
        url: '../../v1.2.3/Agent%20Hub-1.2.3-x86_64.AppImage',
        sha512: 'aaa',
        size: 200,
        blockMapSize: 12,
      },
    ]);
    expect(out.releaseNotes).toBeUndefined();
  });

  it('refuses a Linux feed without a checksum', () => {
    const feed = 'version: 1.2.3\nfiles:\n  - url: Agent Hub-1.2.3-x86_64.AppImage\n';
    expect(() => rewriteLinuxFeed(feed, { version: '1.2.3', note: null })).toThrow(/no sha512/);
  });
});

describe('platform selection', () => {
  it('builds each platform only on its own host', () => {
    expect(parsePlatformArg(['--platform', 'windows'], 'win32')).toBe('windows');
    expect(parsePlatformArg(['--platform', 'linux'], 'linux')).toBe('linux');
    expect(() => parsePlatformArg(['--platform', 'windows'], 'linux')).toThrow(/built on win32/);
    expect(() => parsePlatformArg(['--platform', 'mac'], 'darwin')).toThrow(/windows or linux/);
  });

  it('defaults to the host', () => {
    expect(parsePlatformArg([], 'linux')).toBe('linux');
    expect(() => parsePlatformArg([], 'darwin')).toThrow(/windows or linux/);
  });
});

describe('resolveCommand', () => {
  it('runs npm and npx through their JavaScript entry on Windows', () => {
    expect(resolveCommand('npx', ['electron-builder'], 'win32', 'C:\\node\\node.exe')).toEqual({
      file: 'C:\\node\\node.exe',
      args: ['C:\\node\\node_modules\\npm\\bin\\npx-cli.js', 'electron-builder'],
    });
  });

  it('leaves other commands and platforms alone', () => {
    expect(resolveCommand('aws', ['s3'], 'win32', 'C:\\node\\node.exe')).toEqual({
      file: 'aws',
      args: ['s3'],
    });
    expect(resolveCommand('npm', ['ci'], 'linux', '/usr/bin/node')).toEqual({
      file: 'npm',
      args: ['ci'],
    });
  });
});

describe('release-desktop main order', () => {
  it('builds the client and editor extension, packages, smoke tests, then uploads', () => {
    const src = readFileSync(path.join(ROOT, 'electron', 'release-desktop.mjs'), 'utf8');
    const at = (needle: string) => {
      const i = src.indexOf(needle);
      expect(i, needle).toBeGreaterThan(-1);
      return i;
    };
    const order = [
      at("run('npm', ['run', 'build'])"),
      at("run('npm', ['run', 'build:vscode-extension'])"),
      at("run('npx', platform === 'windows'"),
      at("'packaged-smoke.mjs'"),
      at('await publishRelease('),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('runCapturingTail', () => {
  it('streams output and returns the exit status with the output tail', async () => {
    const { EventEmitter } = await import('events');
    const { PassThrough } = await import('stream');
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const spawnFn = vi.fn().mockReturnValue(child);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const pending = runCapturingTail('npx', ['electron-builder'], {}, spawnFn);
    child.stderr.emit('data', Buffer.from('A timestamp was expected but was not found.'));
    child.emit('close', 1);
    await expect(pending).resolves.toEqual({
      status: 1,
      tail: 'A timestamp was expected but was not found.',
    });
    expect(write).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
