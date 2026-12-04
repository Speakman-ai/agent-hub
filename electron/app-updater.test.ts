import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  CHECK_INTERVAL_MS,
  CHECK_JITTER_MS,
  FIRST_CHECK_DELAY_MS,
  REPROMPT_AFTER_MS,
  UPDATE_DISABLE_ENV,
  createAppUpdater,
  createUpdateSettings,
  feedUrlFromAppUpdateYml,
  resolvePackagedFeedUrl,
  firstCheckDelayMs,
  isNewerVersion,
  macAppBundlePath,
  nextCheckDelayMs,
  parseCodesignDetails,
  publishersFromAppUpdateYml,
  readPackagedPublishers,
  resolveLinuxPackage,
  resolveUpdateSkip,
  updateSkipMessage,
  shouldPrompt,
  updateNoteLine,
  type LastPrompt,
  type UpdateSettings,
  type UpdateSkipInputs,
  type UpdateState,
  type UpdaterLike,
} from './app-updater.js';
import { UNCONFIGURED_FEED_URL, UPDATE_FEED_PLATFORMS, updateFeedUrl } from './update-feed.mjs';

// ── Fakes ───────────────────────────────────────────────────────────────────

class FakeUpdater implements UpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowDowngrade = true;
  isUpdateSupported: UpdaterLike['isUpdateSupported'] = () => true;
  feed: unknown = null;
  listeners = new Map<string, ((...a: unknown[]) => void)[]>();
  /** What the next checkForUpdates does: emit events, then resolve or throw. */
  nextCheck: (u: FakeUpdater) => Promise<unknown> = async (u) => {
    u.emit('update-not-available', { version: '1.0.0' });
    return { isUpdateAvailable: false };
  };
  checks = 0;
  installs = 0;

  setFeedURL(options: unknown) {
    this.feed = options;
  }
  async checkForUpdates() {
    this.checks++;
    this.emit('checking-for-update');
    return this.nextCheck(this);
  }
  quitAndInstall() {
    this.installs++;
  }
  on(event: string, listener: (...args: never[]) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener as (...a: unknown[]) => void);
    this.listeners.set(event, list);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }
  /** A newer version found and downloaded, as electron-updater reports it. */
  offers(version: string, releaseNotes?: unknown) {
    this.nextCheck = async (u) => {
      if (!(await u.isUpdateSupported({ version }))) {
        u.emit('update-not-available', { version });
        return { isUpdateAvailable: false };
      }
      u.emit('update-available', { version });
      u.emit('download-progress', { percent: 50 });
      u.emit('update-downloaded', { version, releaseNotes });
      return { isUpdateAvailable: true, downloadPromise: Promise.resolve([]) };
    };
  }
}

function memorySettings(initial: { automatic?: boolean; lastPrompt?: LastPrompt | null } = {}) {
  let automatic = initial.automatic ?? true;
  let lastPrompt = initial.lastPrompt ?? null;
  const s: UpdateSettings = {
    automatic: () => automatic,
    setAutomatic: (on) => {
      automatic = on;
    },
    lastPrompt: () => lastPrompt,
    setLastPrompt: (p) => {
      lastPrompt = p;
    },
  };
  return s;
}

function setup(
  opts: {
    skip?: Awaited<ReturnType<Parameters<typeof createAppUpdater>[0]['skip']>>;
    settings?: UpdateSettings;
    choice?: 'restart' | 'later';
    version?: string;
    native?: Parameters<typeof createAppUpdater>[0]['native'];
  } = {},
) {
  const updater = new FakeUpdater();
  let clock = 1_000_000;
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const log: string[] = [];
  const prompts: { version: string; note: string | null }[] = [];
  const states: UpdateState[] = [];
  const restart = vi.fn(async () => {});
  const settings = opts.settings ?? memorySettings();
  const loadUpdater = vi.fn(async () => updater);
  const app = createAppUpdater({
    native: opts.native,
    currentVersion: opts.version ?? '1.0.0',
    feedUrl: 'https://feed.test/desktop/stable',
    skip: async () => opts.skip ?? null,
    loadUpdater,
    settings,
    prompt: async (info) => {
      prompts.push(info);
      return opts.choice ?? 'later';
    },
    restart,
    onState: (s) => states.push(s),
    log: (l) => log.push(l),
    now: () => clock,
    random: () => 0.5,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const pending = () => timers.filter((t) => !t.cleared);
  async function fire() {
    const t = pending().at(-1)!;
    t.cleared = true;
    t.fn();
    await vi.waitFor(() => expect(pending().length).toBeGreaterThan(0));
  }
  return {
    app,
    updater,
    log,
    prompts,
    states,
    restart,
    settings,
    loadUpdater,
    timers,
    pending,
    fire,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

// ── Skip rules ──────────────────────────────────────────────────────────────

describe('resolveUpdateSkip', () => {
  const base: UpdateSkipInputs = {
    isPackaged: true,
    platform: 'darwin',
    env: {},
    feedPlatforms: ['darwin'],
    macSignature: async () => 'developer-id',
    inApplicationsFolder: () => true,
  };

  it('allows a packaged, Developer ID signed app in Applications', async () => {
    expect(await resolveUpdateSkip(base)).toBeNull();
  });

  it('skips development and unpackaged runs', async () => {
    expect(await resolveUpdateSkip({ ...base, isPackaged: false })).toBe('development');
  });

  it('skips when turned off by the environment for a managed install', async () => {
    expect(await resolveUpdateSkip({ ...base, env: { [UPDATE_DISABLE_ENV]: '1' } })).toBe(
      'disabled-by-env',
    );
    expect(await resolveUpdateSkip({ ...base, env: { [UPDATE_DISABLE_ENV]: 'true' } })).toBe(
      'disabled-by-env',
    );
    expect(await resolveUpdateSkip({ ...base, env: { [UPDATE_DISABLE_ENV]: '0' } })).toBeNull();
  });

  it('skips platforms without a feed', async () => {
    expect(await resolveUpdateSkip({ ...base, platform: 'freebsd' })).toBe('no-feed');
    expect(await resolveUpdateSkip({ ...base, platform: 'win32', feedPlatforms: ['darwin'] })).toBe(
      'no-feed',
    );
  });

  it('skips a build that has no packaged feed URL', async () => {
    expect(await resolveUpdateSkip({ ...base, feedUrl: null })).toBe('no-feed-url');
    expect(
      await resolveUpdateSkip({ ...base, feedUrl: 'https://b.test/desktop/stable' }),
    ).toBeNull();
  });

  it('publishes a feed for macOS, Windows and Linux', () => {
    expect([...UPDATE_FEED_PLATFORMS].sort()).toEqual(['darwin', 'linux', 'win32']);
  });

  describe('Windows', () => {
    const win: UpdateSkipInputs = {
      isPackaged: true,
      platform: 'win32',
      env: {},
      feedPlatforms: UPDATE_FEED_PLATFORMS,
    };

    it('updates a signed build, whose app-update.yml names its publisher', async () => {
      expect(await resolveUpdateSkip({ ...win, windowsPublishers: () => ['Agent Hub Inc'] })).toBe(
        null,
      );
    });

    it('skips an unsigned build: nothing would check the downloaded installer', async () => {
      expect(await resolveUpdateSkip({ ...win, windowsPublishers: () => [] })).toBe(
        'windows-unsigned',
      );
      expect(await resolveUpdateSkip(win)).toBe('windows-unsigned');
      expect(updateSkipMessage('windows-unsigned')).toMatch(/installer/);
    });

    it('never asks for a macOS signature', async () => {
      const macSignature = vi.fn(async () => 'developer-id' as const);
      await resolveUpdateSkip({ ...win, macSignature, windowsPublishers: () => ['A'] });
      expect(macSignature).not.toHaveBeenCalled();
    });
  });

  describe('Linux', () => {
    const linux: UpdateSkipInputs = {
      isPackaged: true,
      platform: 'linux',
      env: {},
      feedPlatforms: UPDATE_FEED_PLATFORMS,
    };

    it('updates the AppImage', async () => {
      expect(await resolveUpdateSkip({ ...linux, linuxPackage: () => 'appimage' })).toBeNull();
    });

    it('leaves a deb install to the package manager and says how to update', async () => {
      expect(await resolveUpdateSkip({ ...linux, linuxPackage: () => 'deb' })).toBe(
        'linux-package',
      );
      expect(updateSkipMessage('linux-package')).toMatch(/sudo apt install/);
    });

    it('skips an unpacked or unknown install', async () => {
      expect(await resolveUpdateSkip({ ...linux, linuxPackage: () => 'other' })).toBe(
        'not-appimage',
      );
      expect(await resolveUpdateSkip(linux)).toBe('not-appimage');
    });
  });

  it('skips ad hoc, unsigned and otherwise signed builds by checking the signature', async () => {
    expect(await resolveUpdateSkip({ ...base, macSignature: async () => 'adhoc' })).toBe('adhoc');
    expect(await resolveUpdateSkip({ ...base, macSignature: async () => 'unsigned' })).toBe(
      'unsigned',
    );
    expect(await resolveUpdateSkip({ ...base, macSignature: async () => 'other' })).toBe(
      'not-developer-id',
    );
  });

  it('skips an app outside Applications (read-only volume or translocated)', async () => {
    expect(await resolveUpdateSkip({ ...base, inApplicationsFolder: () => false })).toBe(
      'not-in-applications',
    );
  });

  it('does not run the signature check for a development run', async () => {
    const macSignature = vi.fn(async () => 'developer-id' as const);
    await resolveUpdateSkip({ ...base, isPackaged: false, macSignature });
    expect(macSignature).not.toHaveBeenCalled();
  });
});

describe('resolveLinuxPackage', () => {
  it('is the AppImage when electron-updater can see the AppImage path', () => {
    expect(resolveLinuxPackage({ APPIMAGE: '/home/a/Agent Hub.AppImage' }, () => 'deb')).toBe(
      'appimage',
    );
  });

  it('reads the package type electron-builder wrote', () => {
    expect(resolveLinuxPackage({}, () => 'deb\n')).toBe('deb');
    expect(resolveLinuxPackage({}, () => 'rpm')).toBe('rpm');
    expect(resolveLinuxPackage({}, () => 'snap')).toBe('other');
  });

  it('is other when there is no package-type file', () => {
    expect(
      resolveLinuxPackage({}, () => {
        throw new Error('ENOENT');
      }),
    ).toBe('other');
  });
});

describe('Windows publisher names', () => {
  it('reads a single publisher, a list and an inline list', () => {
    expect(publishersFromAppUpdateYml('provider: generic\npublisherName: Agent Hub Inc\n')).toEqual(
      ['Agent Hub Inc'],
    );
    expect(
      publishersFromAppUpdateYml(
        "provider: generic\npublisherName:\n  - 'Agent Hub Inc'\n  - Agent Hub LLC\nupdaterCacheDirName: x\n",
      ),
    ).toEqual(['Agent Hub Inc', 'Agent Hub LLC']);
    expect(publishersFromAppUpdateYml('publisherName: [A, "B"]')).toEqual(['A', 'B']);
  });

  it('is empty for an unsigned build', () => {
    expect(
      publishersFromAppUpdateYml('provider: generic\nurl: https://x/desktop/stable\n'),
    ).toEqual([]);
    expect(
      readPackagedPublishers('/res', () => {
        throw new Error('ENOENT');
      }),
    ).toEqual([]);
  });
});

describe('packaged feed URL', () => {
  const yml = [
    'provider: generic',
    'url: https://fork-releases.s3.eu-west-1.amazonaws.com/desktop/stable',
    'updaterCacheDirName: agent-hub-updater',
    '',
  ].join('\n');

  it('uses the bucket the release was built for, whatever the launch environment says', () => {
    expect(resolvePackagedFeedUrl('/res', UNCONFIGURED_FEED_URL, () => yml)).toBe(
      'https://fork-releases.s3.eu-west-1.amazonaws.com/desktop/stable',
    );
  });

  it('has no feed without a usable app-update.yml', () => {
    expect(
      resolvePackagedFeedUrl('/res', UNCONFIGURED_FEED_URL, () => {
        throw new Error('ENOENT');
      }),
    ).toBeNull();
    expect(
      resolvePackagedFeedUrl('/res', UNCONFIGURED_FEED_URL, () => 'provider: github\nowner: x\n'),
    ).toBeNull();
    expect(feedUrlFromAppUpdateYml('provider: github\nowner: x\n')).toBeNull();
    expect(feedUrlFromAppUpdateYml('provider: generic\nurl: http://insecure/feed\n')).toBeNull();
    expect(
      feedUrlFromAppUpdateYml("provider: generic\nurl: 'https://b.test/desktop/stable/'\n"),
    ).toBe('https://b.test/desktop/stable');
  });

  it('treats the placeholder feed of a non-release build as no feed', () => {
    const placeholder = `provider: generic\nurl: ${UNCONFIGURED_FEED_URL}\n`;
    expect(resolvePackagedFeedUrl('/res', UNCONFIGURED_FEED_URL, () => placeholder)).toBeNull();
  });
});

describe('parseCodesignDetails', () => {
  it('recognizes Developer ID, ad hoc and unsigned apps', () => {
    expect(
      parseCodesignDetails(
        'Executable=/Applications/Agent Hub.app/Contents/MacOS/Agent Hub\nAuthority=Developer ID Application: Example Inc (ABCDE12345)\nAuthority=Developer ID Certification Authority\nTeamIdentifier=ABCDE12345\n',
        true,
      ),
    ).toBe('developer-id');
    expect(parseCodesignDetails('Signature=adhoc\nTeamIdentifier=not set\n', true)).toBe('adhoc');
    expect(
      parseCodesignDetails('/Applications/X.app: code object is not signed at all', false),
    ).toBe('unsigned');
    expect(parseCodesignDetails('Authority=Apple Development: me\nTeamIdentifier=T1\n', true)).toBe(
      'other',
    );
    expect(parseCodesignDetails('something broke', false)).toBe('other');
  });

  it('finds the app bundle of the running executable', () => {
    expect(macAppBundlePath('/Applications/Agent Hub.app/Contents/MacOS/Agent Hub')).toBe(
      '/Applications/Agent Hub.app',
    );
    expect(macAppBundlePath('/usr/local/bin/electron')).toBeNull();
  });
});

// ── Schedule ────────────────────────────────────────────────────────────────

describe('check schedule', () => {
  it('waits for startup to settle, then checks every few hours with jitter', () => {
    expect(firstCheckDelayMs(() => 0)).toBe(FIRST_CHECK_DELAY_MS);
    expect(firstCheckDelayMs(() => 0.999)).toBeLessThan(FIRST_CHECK_DELAY_MS + 60_000);
    expect(nextCheckDelayMs(() => 0)).toBe(CHECK_INTERVAL_MS - CHECK_JITTER_MS);
    expect(nextCheckDelayMs(() => 0.5)).toBe(CHECK_INTERVAL_MS);
    expect(nextCheckDelayMs(() => 1)).toBe(CHECK_INTERVAL_MS + CHECK_JITTER_MS);
    expect(CHECK_INTERVAL_MS).toBe(4 * 60 * 60_000);
  });

  it('checks after launch and keeps rescheduling', async () => {
    const t = setup();
    await t.app.start();
    expect(t.pending()).toHaveLength(1);
    expect(t.pending()[0].ms).toBe(firstCheckDelayMs(() => 0.5));
    expect(t.updater.checks).toBe(0);
    await t.fire();
    expect(t.updater.checks).toBe(1);
    expect(t.pending()).toHaveLength(1);
    expect(t.pending()[0].ms).toBe(CHECK_INTERVAL_MS);
    await t.fire();
    expect(t.updater.checks).toBe(2);
  });

  it('pins the feed and keeps downgrades off', async () => {
    const t = setup();
    await t.app.start();
    expect(t.updater.feed).toEqual({
      provider: 'generic',
      url: 'https://feed.test/desktop/stable',
    });
    expect(t.updater.allowDowngrade).toBe(false);
    expect(t.updater.autoDownload).toBe(true);
    expect(t.updater.autoInstallOnAppQuit).toBe(true);
    expect(updateFeedUrl({ AGENT_HUB_RELEASE_BUCKET: 'releases-test' })).toBe(
      'https://releases-test.s3.us-east-2.amazonaws.com/desktop/stable',
    );
    expect(() => updateFeedUrl({})).toThrow(/AGENT_HUB_RELEASE_BUCKET is not set/);
  });

  it('schedules nothing with automatic updates off, but a manual check still runs', async () => {
    const t = setup({ settings: memorySettings({ automatic: false }) });
    await t.app.start();
    expect(t.pending()).toHaveLength(0);
    const state = await t.app.checkNow();
    expect(state.status).toBe('up-to-date');
    expect(t.pending()).toHaveLength(0);
  });

  it('turning automatic updates off stops the timer; on schedules it again', async () => {
    const t = setup();
    await t.app.start();
    t.app.setAutomatic(false);
    expect(t.pending()).toHaveLength(0);
    t.app.setAutomatic(true);
    await vi.waitFor(() => expect(t.pending()).toHaveLength(1));
  });

  it('a skipped run logs one line, never loads the updater and never schedules', async () => {
    const t = setup({ skip: 'adhoc' });
    await t.app.start();
    expect(t.loadUpdater).not.toHaveBeenCalled();
    expect(t.pending()).toHaveLength(0);
    expect(t.log).toEqual([expect.stringMatching(/^\[updater\] skipped: adhoc\. /)]);
    expect(t.app.state()).toMatchObject({ status: 'disabled', reason: 'adhoc' });
    const manual = await t.app.checkNow();
    expect(manual.status).toBe('disabled');
    expect(t.log).toHaveLength(1);
  });
});

// ── Prompt ──────────────────────────────────────────────────────────────────

describe('prompt decision', () => {
  it('offers a new version, then waits a day after Later before offering it again', () => {
    const now = 10 * REPROMPT_AFTER_MS;
    expect(shouldPrompt({ manual: false, version: '2.0.0', lastPrompt: null, now })).toBe(true);
    const last = { version: '2.0.0', at: now };
    expect(shouldPrompt({ manual: false, version: '2.0.0', lastPrompt: last, now: now + 1 })).toBe(
      false,
    );
    expect(
      shouldPrompt({
        manual: false,
        version: '2.0.0',
        lastPrompt: last,
        now: now + REPROMPT_AFTER_MS,
      }),
    ).toBe(true);
    expect(shouldPrompt({ manual: false, version: '2.0.1', lastPrompt: last, now: now + 1 })).toBe(
      true,
    );
    expect(shouldPrompt({ manual: true, version: '2.0.0', lastPrompt: last, now: now + 1 })).toBe(
      true,
    );
  });

  it('downloads in the background, then prompts with the version and note', async () => {
    const t = setup();
    t.updater.offers('1.1.0', 'Faster startup\nand more');
    await t.app.start();
    await t.fire();
    await vi.waitFor(() => expect(t.prompts).toHaveLength(1));
    expect(t.prompts[0]).toEqual({ version: '1.1.0', note: 'Faster startup' });
    expect(t.states.map((s) => s.status)).toEqual(
      expect.arrayContaining(['checking', 'downloading', 'ready']),
    );
    expect(t.app.state()).toMatchObject({ status: 'ready', version: '1.1.0' });
    expect(t.restart).not.toHaveBeenCalled();
  });

  it('Later does not prompt again on the next background check, a day later it does', async () => {
    const t = setup({ choice: 'later' });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.fire();
    await vi.waitFor(() => expect(t.prompts).toHaveLength(1));
    // electron-updater reports the cached download again on the next check.
    t.updater.emit('update-downloaded', { version: '1.1.0' });
    await Promise.resolve();
    expect(t.prompts).toHaveLength(1);
    t.advance(REPROMPT_AFTER_MS);
    t.updater.emit('update-downloaded', { version: '1.1.0' });
    await vi.waitFor(() => expect(t.prompts).toHaveLength(2));
  });

  it('a scheduled check reminds about a ready update a day after Later', async () => {
    const t = setup({ choice: 'later' });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.fire();
    await vi.waitFor(() => expect(t.prompts).toHaveLength(1));
    // The next background check, the same day: no prompt.
    await t.fire();
    expect(t.prompts).toHaveLength(1);
    // A day later the scheduled check offers it again.
    t.advance(REPROMPT_AFTER_MS);
    await t.fire();
    await vi.waitFor(() => expect(t.prompts).toHaveLength(2));
  });

  it('Restart now runs the guarded restart', async () => {
    const t = setup({ choice: 'restart' });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.fire();
    await vi.waitFor(() => expect(t.restart).toHaveBeenCalledTimes(1));
  });

  it('remembers the prompt across launches', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'app-updates-'));
    const file = path.join(dir, 'app-updates.json');
    const a = createUpdateSettings(file);
    expect(a.automatic()).toBe(true);
    a.setAutomatic(false);
    a.setLastPrompt({ version: '2.0.0', at: 5 });
    const b = createUpdateSettings(file);
    expect(b.automatic()).toBe(false);
    expect(b.lastPrompt()).toEqual({ version: '2.0.0', at: 5 });
    expect(JSON.parse(readFileSync(file, 'utf8')).automatic).toBe(false);
  });

  it('takes one plain line from the release notes', () => {
    expect(updateNoteLine('<p>New editor</p>\nmore')).toBe('New editor');
    expect(updateNoteLine([{ version: '1', note: 'From a list' }])).toBe('From a list');
    expect(updateNoteLine(null)).toBeNull();
    expect(updateNoteLine('x'.repeat(500))!.length).toBe(200);
  });
});

// ── Downgrade ───────────────────────────────────────────────────────────────

describe('downgrade refusal', () => {
  it('compares versions', () => {
    expect(isNewerVersion('2.31.297', '2.31.296')).toBe(true);
    expect(isNewerVersion('2.31.296', '2.31.296')).toBe(false);
    expect(isNewerVersion('2.31.295', '2.31.296')).toBe(false);
    expect(isNewerVersion('2.4.0', '2.31.0')).toBe(false);
    expect(isNewerVersion('3.0.0', '3.0.0-beta.2')).toBe(true);
    expect(isNewerVersion('3.0.0-beta.10', '3.0.0-beta.2')).toBe(true);
    expect(isNewerVersion('garbage', '1.0.0')).toBe(false);
  });

  it('never downloads or offers an older version from the feed', async () => {
    const t = setup({ version: '2.0.0' });
    t.updater.offers('1.9.0');
    await t.app.start();
    const state = await t.app.checkNow();
    expect(state.status).toBe('up-to-date');
    expect(t.prompts).toHaveLength(0);
    expect(t.log.some((l) => /ignoring 1\.9\.0/.test(l))).toBe(true);
  });

  it("keeps electron-updater's own support check (minimum macOS version)", async () => {
    const t = setup();
    const builtIn = vi.fn(async () => false);
    t.updater.isUpdateSupported = builtIn;
    t.updater.offers('1.1.0');
    await t.app.start();
    expect((await t.app.checkNow()).status).toBe('up-to-date');
    expect(builtIn).toHaveBeenCalledWith({ version: '1.1.0' });
    expect(t.prompts).toHaveLength(0);
  });

  it('does not stage a downgrade even if one is reported downloaded', async () => {
    const t = setup({ version: '2.0.0' });
    await t.app.start();
    t.updater.emit('update-downloaded', { version: '1.0.0' });
    expect(t.updater.autoInstallOnAppQuit).toBe(false);
    expect(t.app.staged()).toBe(false);
    expect(t.prompts).toHaveLength(0);
  });
});

// ── Manual check ────────────────────────────────────────────────────────────

describe('on-demand check', () => {
  it('reports up to date', async () => {
    const t = setup();
    await t.app.start();
    expect((await t.app.checkNow()).status).toBe('up-to-date');
  });

  it('reports downloading while the download runs', async () => {
    const t = setup();
    t.updater.nextCheck = async (u) => {
      u.emit('update-available', { version: '1.1.0' });
      return { isUpdateAvailable: true, downloadPromise: new Promise(() => {}) };
    };
    await t.app.start();
    expect(await t.app.checkNow()).toMatchObject({ status: 'downloading', version: '1.1.0' });
  });

  it('reports ready and prompts again even right after Later', async () => {
    const t = setup({
      settings: memorySettings({ lastPrompt: { version: '1.1.0', at: 1_000_000 } }),
    });
    t.updater.offers('1.1.0');
    await t.app.start();
    t.updater.emit('update-downloaded', { version: '1.1.0' });
    expect(t.prompts).toHaveLength(0);
    expect((await t.app.checkNow()).status).toBe('ready');
    await vi.waitFor(() => expect(t.prompts).toHaveLength(1));
  });

  it('reports the error, logged once, with no dialog of its own', async () => {
    const t = setup();
    t.updater.nextCheck = async (u) => {
      const err = new Error('net::ERR_INTERNET_DISCONNECTED\nlong body');
      u.emit('error', err);
      throw err;
    };
    await t.app.start();
    const state = await t.app.checkNow();
    expect(state).toMatchObject({ status: 'error', message: 'net::ERR_INTERNET_DISCONNECTED' });
    expect(t.log.filter((l) => l.includes('failed'))).toHaveLength(1);
    expect(t.prompts).toHaveLength(0);
  });

  it('a background failure is one log line and the schedule continues', async () => {
    const t = setup();
    t.updater.nextCheck = async () => {
      throw new Error('503');
    };
    await t.app.start();
    await t.fire();
    expect(t.log.filter((l) => l.includes('failed'))).toEqual([
      '[updater] update check failed: 503',
    ]);
    expect(t.pending()).toHaveLength(1);
  });
});

describe('macOS staging before restart', () => {
  function nativeFake() {
    const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
    return {
      on(event: string, l: (...args: never[]) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), l as (...a: unknown[]) => void]);
        return this;
      },
      emit(event: string, ...args: unknown[]) {
        for (const l of listeners.get(event) ?? []) l(...args);
      },
    };
  }

  it('waits for Squirrel to stage the download before the restart may stop anything', async () => {
    const native = nativeFake();
    const t = setup({ native });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.app.checkNow();
    expect(t.app.state().status).toBe('ready');
    let done = false;
    const ready = t.app.waitUntilInstallable().then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    native.emit('update-downloaded');
    await ready;
    expect(done).toBe(true);
    // Once staged, later restarts go straight ahead.
    await t.app.waitUntilInstallable();
  });

  it('a native staging error after Restart now rejects, so nothing is stopped', async () => {
    const native = nativeFake();
    const t = setup({ native });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.app.checkNow();
    const ready = t.app.waitUntilInstallable();
    native.emit('error', new Error('Code signature did not match'));
    await expect(ready).rejects.toThrow('Code signature did not match');
    expect(t.updater.installs).toBe(0);
  });

  it('gives up after the staging timeout', async () => {
    const native = nativeFake();
    const t = setup({ native });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.app.checkNow();
    const ready = t.app.waitUntilInstallable();
    t.pending().at(-1)!.fn();
    await expect(ready).rejects.toThrow(/not ready to install in time/);
  });

  it('a newer download needs staging again', async () => {
    const native = nativeFake();
    const t = setup({ native });
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.app.checkNow();
    native.emit('update-downloaded');
    await t.app.waitUntilInstallable();
    t.updater.emit('update-available', { version: '1.2.0' });
    t.updater.emit('update-downloaded', { version: '1.2.0' });
    let done = false;
    void t.app.waitUntilInstallable().then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
  });

  it('without a native updater the download is installable at once', async () => {
    const t = setup();
    t.updater.offers('1.1.0');
    await t.app.start();
    await t.app.checkNow();
    await t.app.waitUntilInstallable();
  });
});
