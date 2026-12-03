import { describe, expect, it, vi } from 'vitest';
import {
  createExtensionInstaller,
  lookupOpenVsx,
  openVsxExtensionUrl,
  resolveOpenVsx,
  type ExecFileLike,
} from './code-server-extensions.js';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Open VSX lookup', () => {
  it('builds the namespace/name API URL', () => {
    expect(openVsxExtensionUrl('esbenp.prettier-vscode')).toBe(
      'https://open-vsx.org/api/esbenp/prettier-vscode',
    );
    expect(openVsxExtensionUrl('nodot')).toBeNull();
    expect(openVsxExtensionUrl('.x')).toBeNull();
  });

  it('reports found, not found and network errors separately', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/prettier-vscode'))
        return json(200, { version: '12.4.0', downloadable: true });
      if (u.endsWith('/vscode-pylance')) return json(404, { error: 'Extension not found' });
      if (u.endsWith('/broken')) return json(500, {});
      throw new Error('getaddrinfo ENOTFOUND open-vsx.org');
    }) as unknown as typeof fetch;
    const results = await resolveOpenVsx(
      ['esbenp.prettier-vscode', 'ms-python.vscode-pylance', 'x.broken', 'y.offline', 'nodot'],
      { fetch: fetchMock, concurrency: 2 },
    );
    expect(results.get('esbenp.prettier-vscode')).toEqual({ status: 'found', version: '12.4.0' });
    expect(results.get('ms-python.vscode-pylance')).toEqual({ status: 'not-found' });
    expect(results.get('x.broken')).toEqual({ status: 'error', error: 'HTTP 500' });
    expect(results.get('y.offline')).toEqual({
      status: 'error',
      error: 'getaddrinfo ENOTFOUND open-vsx.org',
    });
    expect(results.get('nodot')).toEqual({ status: 'not-found' });
  });

  it('treats a listing that cannot be downloaded as not available', async () => {
    const fetchMock = vi.fn(async () => json(200, { version: '1', downloadable: false }));
    expect(await lookupOpenVsx('a.b', fetchMock as unknown as typeof fetch)).toEqual({
      status: 'not-found',
    });
  });
});

describe('extension install through the code-server CLI', () => {
  const install = { version: '4', installDir: '/cs/4', nodePath: '/cs/4/lib/node' };
  const profile = {
    userDataDir: '/ud/code-server/user-data',
    extensionsDir: '/ud/code-server/extensions',
    dataDir: '/ud/code-server/data',
    configPath: '/ud/code-server/config.yaml',
    preloadPath: '/ud/code-server/agent-hub-preload.cjs',
  };

  it('runs the bundled Node with a scrubbed env and reports failures per id', async () => {
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const exec: ExecFileLike = (file, args, options, cb) => {
      calls.push({ file, args, env: options.env });
      const id = args[args.indexOf('--install-extension') + 1];
      if (id === 'bad.one') cb(new Error('Command failed'), '', "Extension 'bad.one' not found.");
      else if (id === 'quiet.fail') cb(null, 'Failed Installing Extensions: quiet.fail', '');
      else cb(null, `Extension '${id}' was successfully installed.`, '');
      return undefined;
    };
    const installExtension = createExtensionInstaller({
      ensureCodeServer: async () => install,
      prepareProfile: async () => profile,
      platform: 'linux',
      env: { VSCODE_IPC_HOOK_CLI: '/tmp/vscode.sock', HOME: '/home/ana', PORT: '1' },
      execFile: exec,
    });
    await expect(installExtension('good.one')).resolves.toBeUndefined();
    await expect(installExtension('bad.one')).rejects.toThrow("Extension 'bad.one' not found.");
    await expect(installExtension('quiet.fail')).rejects.toThrow(/Failed Installing/);
    expect(calls[0].file).toBe('/cs/4/lib/node');
    // Our profile dirs and config, never the user's editor or code-server config.
    expect(calls[0].args).toEqual([
      '/cs/4',
      '--config',
      '/ud/code-server/config.yaml',
      '--extensions-dir',
      '/ud/code-server/extensions',
      '--user-data-dir',
      '/ud/code-server/user-data',
      '--install-extension',
      'good.one',
      '--force',
    ]);
    expect(calls[0].env.VSCODE_IPC_HOOK_CLI).toBeUndefined();
    expect(calls[0].env.PORT).toBeUndefined();
    expect(calls[0].env.XDG_DATA_HOME).toBe('/ud/code-server/data');
    expect(calls[0].env.HOME).toBe('/home/ana');
  });
});
