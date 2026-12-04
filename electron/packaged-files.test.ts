import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * The packaged .app boots the embedded server with tsx straight from source,
 * so every directory the server imports from must (a) be shipped by
 * electron-builder's `files` list and (b) be in `asarUnpack` — tsx reads the
 * files from disk and cannot see inside `app.asar`.
 *
 * Regression: the server grew `../shared/utils/*` imports but only
 * `electron/`, `server/`, and `client/dist/` were packaged, so the DMG built
 * green in CI and then crashed at launch with
 * `ERR_MODULE_NOT_FOUND ... app.asar.unpacked/shared/utils/<module>.js`.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = path.join(ROOT, 'server');

interface BuildConfig {
  files: string[];
  asarUnpack: string[];
}

function readBuildConfig(): BuildConfig {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    build?: Partial<BuildConfig>;
  };
  return {
    files: pkg.build?.files ?? [],
    asarUnpack: pkg.build?.asarUnpack ?? [],
  };
}

function walkTsSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'test' || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkTsSources(full, out);
    } else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

// Matches `from '../x'`, `import('../x')`, and `export ... from '../x'`.
const RELATIVE_IMPORT = /(?:from|import)\s*\(?\s*['"]((?:\.\.\/)+[^'"]+)['"]/g;

/** Drop `//` and `/* * ... *\/` comment lines so doc-comment import examples don't count. */
function stripCommentLines(src: string): string {
  return src
    .split('\n')
    .filter((line) => {
      const t = line.trimStart();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .join('\n');
}

/** Top-level repo directories (relative to ROOT) that server source imports from, other than server/. */
export function externalDirsImportedByServer(): Map<string, string[]> {
  const byDir = new Map<string, string[]>();
  for (const file of walkTsSources(SERVER_DIR)) {
    const src = stripCommentLines(readFileSync(file, 'utf8'));
    for (const match of src.matchAll(RELATIVE_IMPORT)) {
      const target = path.resolve(path.dirname(file), match[1]);
      const rel = path.relative(ROOT, target);
      if (rel.startsWith('..')) continue;
      const topDir = rel.split(path.sep)[0];
      if (topDir === 'server') continue;
      const list = byDir.get(topDir) ?? [];
      list.push(path.relative(ROOT, file));
      byDir.set(topDir, list);
    }
  }
  return byDir;
}

/** True when some non-negated pattern in `patterns` covers `dir/`. */
function coversDir(patterns: string[], dir: string): boolean {
  return patterns.some((p) => !p.startsWith('!') && (p === dir || p.startsWith(`${dir}/`)));
}

describe('electron-builder packaging covers every directory the server imports', () => {
  const build = readBuildConfig();
  const external = externalDirsImportedByServer();

  it('server source currently imports from shared/ (sanity check for this guard)', () => {
    expect([...external.keys()]).toContain('shared');
  });

  for (const [dir, importers] of external) {
    it(`ships ${dir}/ in build.files (imported by ${importers.length} server file(s))`, () => {
      expect(
        coversDir(build.files, dir),
        `"${dir}/**/*" is missing from build.files in package.json; first importer: ${importers[0]}`,
      ).toBe(true);
    });

    it(`unpacks ${dir}/ from app.asar so tsx can read it at runtime`, () => {
      expect(
        coversDir(build.asarUnpack, dir),
        `"${dir}/**/*" is missing from build.asarUnpack in package.json; first importer: ${importers[0]}`,
      ).toBe(true);
    });
  }
});

/**
 * better-sqlite3 is native. electron-builder's `@electron/rebuild` only
 * rebuilds the ROOT `node_modules/better-sqlite3` for Electron's Node ABI;
 * `server/node_modules/better-sqlite3` stays compiled for the system Node
 * used by `npm ci`. Because the server resolves its own copy first, shipping
 * it means the packaged app dies at boot with
 * `ERR_DLOPEN_FAILED ... NODE_MODULE_VERSION 127 ... requires 145` the
 * moment Electron's bundled Node diverges from the dev Node. Excluding the
 * server copy lets resolution fall through to the Electron-rebuilt root copy.
 */
describe('electron-builder packaging ships only the Electron-rebuilt better-sqlite3', () => {
  const build = readBuildConfig();
  const rootPkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  const serverPkg = JSON.parse(readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };

  it('excludes server/node_modules/better-sqlite3 from build.files', () => {
    expect(build.files).toContain('!server/node_modules/better-sqlite3/**');
  });

  it('unpacks the root better-sqlite3 (and its loader deps) so the server can dlopen it', () => {
    expect(build.asarUnpack).toContain('node_modules/better-sqlite3/**/*');
    expect(build.asarUnpack).toContain('node_modules/bindings/**/*');
    expect(build.asarUnpack).toContain('node_modules/file-uri-to-path/**/*');
  });

  it('declares better-sqlite3 at the root on the same major as the server', () => {
    const rootSpec = rootPkg.dependencies?.['better-sqlite3'];
    const serverSpec = serverPkg.dependencies?.['better-sqlite3'];
    expect(
      rootSpec,
      'root package.json must depend on better-sqlite3 for @electron/rebuild',
    ).toBeTruthy();
    expect(serverSpec).toBeTruthy();
    const major = (spec: string) => spec.replace(/^[\^~]/, '').split('.')[0];
    expect(major(rootSpec!)).toBe(major(serverSpec!));
  });
});

/**
 * The Code mode runtime installs the Agent Hub editor extension from
 * electron/vscode-extension/dist (see readBundledExtension in
 * code-server-runtime.ts). That dir is gitignored, so every packaging path
 * must build it first or the app ships without it.
 */
describe('electron-builder packaging ships the bundled editor extension', () => {
  const build = readBuildConfig();
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  const DIST = 'electron/vscode-extension/dist';

  it('includes the extension dist in build.files and does not exclude it', () => {
    expect(coversDir(build.files, 'electron')).toBe(true);
    const excluded = build.files.filter(
      (p) => p.startsWith('!') && DIST.startsWith(p.slice(1).replace(/\/?\*\*.*$/, '')),
    );
    expect(excluded).toEqual([]);
  });

  it('builds the extension in every packaging script', () => {
    expect(pkg.scripts['build:vscode-extension']).toBe('node electron/vscode-extension/build.mjs');
    for (const script of ['electron:build', 'electron:pack', 'electron:dev']) {
      expect(pkg.scripts[script], script).toContain('npm run build:vscode-extension');
      if (script !== 'electron:dev') {
        expect(
          pkg.scripts[script].indexOf('build:vscode-extension'),
          `${script} must build the extension before electron-builder`,
        ).toBeLessThan(pkg.scripts[script].indexOf('electron-builder'));
      }
    }
  });

  it('builds the extension in the macOS release script before electron-builder runs', () => {
    const release = readFileSync(path.join(ROOT, 'electron', 'release-mac.mjs'), 'utf8');
    const buildAt = release.indexOf("run('npm', ['run', 'build:vscode-extension'])");
    expect(buildAt).toBeGreaterThan(-1);
    expect(buildAt).toBeLessThan(
      release.indexOf('electronBuilderArgs(signingMode, updateFeedUrl())'),
    );
  });

  it('main.ts loads the extension from the dist dir the build writes', () => {
    const main = readFileSync(path.join(ROOT, 'electron', 'main.ts'), 'utf8');
    expect(main).toContain("path.join(__dirname, 'vscode-extension', 'dist')");
  });

  it('typechecks the extension in npm run typecheck', () => {
    expect(pkg.scripts.typecheck).toContain('npm run typecheck:vscode-extension');
  });
});

describe('electron-builder packaging supports auto-update', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    build?: { publish?: { provider?: string; url?: string }; mac?: { target?: string[] } };
  };

  it('ships electron-updater as a runtime dependency', () => {
    // devDependencies are not packaged; the updater must be a dependency.
    expect(pkg.dependencies?.['electron-updater']).toBeTruthy();
    expect(pkg.devDependencies?.['electron-updater']).toBeUndefined();
  });

  it('publishes a generic feed so app-update.yml is written, with the placeholder URL the release scripts replace', async () => {
    const { UNCONFIGURED_FEED_URL } = await import('./update-feed.mjs');
    expect(pkg.build?.publish?.provider).toBe('generic');
    expect(pkg.build?.publish?.url).toBe(UNCONFIGURED_FEED_URL);
  });

  it('keeps the zip target the macOS updater needs', () => {
    expect(pkg.build?.mac?.target).toContain('zip');
  });

  it('ships the feed module the updater imports', () => {
    expect(readBuildConfig().files).toContain('electron/**/*');
  });
});

interface PlatformTargets {
  target?: (string | { target: string; arch?: string[] })[];
  icon?: string;
  executableName?: string;
  artifactName?: string;
  syncDesktopName?: boolean;
}

describe('electron-builder packaging for Windows and Linux', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    desktopName?: string;
    homepage?: string;
    author?: { email?: string };
    scripts: Record<string, string>;
    build: {
      win: PlatformTargets;
      linux: PlatformTargets;
      nsis: { artifactName?: string; oneClick?: boolean; perMachine?: boolean };
      deb: { depends?: string[]; recommends?: string[] };
      asarUnpack: string[];
      files: string[];
    };
  };
  const targets = (p: PlatformTargets) =>
    (p.target ?? []).map((t) => (typeof t === 'string' ? { target: t, arch: [] } : t));

  it('builds only the x64 NSIS installer on Windows (no portable exe)', () => {
    expect(targets(pkg.build.win)).toEqual([{ target: 'nsis', arch: ['x64'] }]);
    expect(pkg.build.win.icon).toBe('client/public/icon.png');
    // Per-user install: no admin prompt, and electron-updater can replace it.
    expect(pkg.build.nsis.perMachine).toBe(false);
  });

  it('builds the x64 AppImage and deb on Linux', () => {
    expect(targets(pkg.build.linux)).toEqual([
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
    ]);
    expect(pkg.build.linux.icon).toBe('client/public/icon.png');
  });

  it('names the Linux executable the way the smoke test and desktop entry expect', async () => {
    const { packagedExecutable } = await import('./packaged-smoke.mjs');
    expect(pkg.build.linux.executableName).toBe('agent-hub');
    expect(packagedExecutable('/x', 'linux')).toBe(
      path.join('/x', pkg.build.linux.executableName!),
    );
    expect(pkg.desktopName).toBe('agent-hub.desktop');
    expect(pkg.build.linux.syncDesktopName).toBe(true);
  });

  it('has the metadata the deb needs (homepage and maintainer email)', () => {
    expect(pkg.homepage).toMatch(/^https:\/\//);
    expect(pkg.author?.email).toBeTruthy();
  });

  it('makes the deb pull in git and a secret store for saved keys', () => {
    expect(pkg.build.deb.depends).toContain('git');
    expect(pkg.build.deb.depends).toContain('libsecret-1-0');
    expect(pkg.build.deb.recommends).toContain('gnome-keyring');
  });

  it('unpacks the server tree, where node-pty and its spawn-helper or conpty binaries live', () => {
    const serverPkg = JSON.parse(readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(
      serverPkg.dependencies?.['node-pty'] ?? serverPkg.optionalDependencies?.['node-pty'],
    ).toBeTruthy();
    expect(pkg.build.asarUnpack).toContain('server/**/*');
    expect(pkg.build.files).toContain('server/**/*');
  });

  it('offers release scripts for both platforms', () => {
    expect(pkg.scripts['release:windows']).toBe(
      'node electron/release-desktop.mjs --platform windows',
    );
    expect(pkg.scripts['release:linux']).toBe('node electron/release-desktop.mjs --platform linux');
  });

  it('builds the editor extension in the Windows/Linux release script before electron-builder runs', () => {
    const release = readFileSync(path.join(ROOT, 'electron', 'release-desktop.mjs'), 'utf8');
    const buildAt = release.indexOf("run('npm', ['run', 'build:vscode-extension'])");
    expect(buildAt).toBeGreaterThan(-1);
    expect(buildAt).toBeLessThan(release.indexOf("run('npx', platform === 'windows'"));
  });
});
