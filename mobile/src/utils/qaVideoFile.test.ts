import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QaRunVideo } from '@shared/utils/qaRunVideo';

const h = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  fs: {
    cacheDirectory: 'file:///cache/',
    makeDirectoryAsync: vi.fn(async () => {}),
    readDirectoryAsync: vi.fn(async (_path: string): Promise<string[]> => []),
    deleteAsync: vi.fn(async (_path: string, _opts?: unknown) => {}),
    createDownloadResumable: vi.fn(),
  },
  sharing: { isAvailableAsync: vi.fn(async () => true), shareAsync: vi.fn(async () => {}) },
}));
vi.mock('react-native', () => ({ Platform: h.platform }));
vi.mock('expo-file-system/legacy', () => h.fs);
vi.mock('expo-sharing', () => h.sharing);
vi.mock('./config', () => ({
  getServerBaseUrl: () => 'https://hub.test',
  serverAssetSource: (uri: string) => ({ uri, headers: { Authorization: 'Bearer t' } }),
}));
const { clearQaVideoFiles, shareQaVideoPart } = await import('./qaVideoFile');

const video = (ticket: string, over: Partial<QaRunVideo> = {}) =>
  ({
    runId: 'abcdefgh-1',
    urlsExpireAt: null,
    parts: [0, 1].map((i) => ({ url: `/part/${i}?ticket=${ticket}` })),
    ...over,
  }) as QaRunVideo;
const ROOT = 'file:///cache/qa-videos/';
const FILE = expect.stringMatching(
  /^file:\/\/\/cache\/qa-videos\/\d+\/qa-run-abcdefgh-part-2\.webm$/,
);
/** Folders of the downloads so far. */
const folders = (): string[] =>
  h.fs.createDownloadResumable.mock.calls.map(([, file]) =>
    file.slice(0, file.lastIndexOf('/') + 1),
  );
const deleted = () => h.fs.deleteAsync.mock.calls.map(([path]) => path);
const urls = () => h.fs.createDownloadResumable.mock.calls.map(([url]) => url);
const answers = (...statuses: number[]) =>
  h.fs.createDownloadResumable.mockImplementation(() => ({
    downloadAsync: async () => ({ status: statuses.shift() }),
    cancelAsync: async () => {},
  }));
const share = (from: QaRunVideo, refresh = vi.fn(async () => video('new'))) => ({
  refresh,
  done: shareQaVideoPart(from, 1, { refresh, signal: new AbortController().signal }),
});

beforeEach(() => {
  vi.clearAllMocks();
  h.platform.OS = 'ios';
});
afterEach(() => vi.useRealTimers());

describe('sharing a file of the video', () => {
  it('downloads it with the sign-in of the app, opens the share sheet and deletes the copy', async () => {
    answers(200);
    const { done, refresh } = share(video('old'));
    expect(await done).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(h.fs.createDownloadResumable).toHaveBeenCalledWith(
      'https://hub.test/part/1?ticket=old',
      FILE,
      { headers: { Authorization: 'Bearer t' } },
    );
    expect(h.sharing.shareAsync).toHaveBeenCalledWith(
      FILE,
      expect.objectContaining({ mimeType: 'video/webm' }),
    );
    expect(deleted()).toEqual(folders());
  });

  it('gets a new link once when the old one is refused', async () => {
    answers(401, 200);
    expect(await share(video('old')).done).toBe(true);
    expect(urls()).toEqual([
      'https://hub.test/part/1?ticket=old',
      'https://hub.test/part/1?ticket=new',
    ]);

    vi.clearAllMocks();
    answers(401, 401, 401);
    await expect(share(video('old')).done).rejects.toThrow('401');
    expect(urls()).toHaveLength(2);
    expect(h.sharing.shareAsync).not.toHaveBeenCalled();
    expect(h.fs.deleteAsync).toHaveBeenCalled();
  });

  it('gets a new link first when it knows the old one is too old', async () => {
    answers(200);
    await share(video('old', { urlsExpireAt: Date.now() - 1 })).done;
    expect(urls()).toEqual(['https://hub.test/part/1?ticket=new']);
  });

  it('stops, shares nothing and leaves nothing when the player is closed', async () => {
    const cancelled = vi.fn();
    h.fs.createDownloadResumable.mockImplementation(() => {
      let finish = (_: undefined) => {};
      return {
        downloadAsync: () => new Promise((resolve) => (finish = resolve)),
        cancelAsync: async () => {
          cancelled();
          finish(undefined);
        },
      };
    });
    const controller = new AbortController();
    const done = shareQaVideoPart(video('old'), 0, {
      refresh: vi.fn(),
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(h.fs.createDownloadResumable).toHaveBeenCalled());
    controller.abort();
    expect(await done).toBe(false);
    expect(cancelled).toHaveBeenCalled();
    expect(h.sharing.shareAsync).not.toHaveBeenCalled();
    expect(h.fs.deleteAsync).toHaveBeenCalled();
  });

  it('gives an Android app time to read the copy', async () => {
    vi.useFakeTimers();
    h.platform.OS = 'android';
    answers(200);
    await share(video('old')).done;
    expect(h.fs.deleteAsync).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10 * 60_000);
    expect(deleted()).toEqual(folders());
  });

  it('leaves shared copies alone when the player opens again or shows the other try', async () => {
    vi.useFakeTimers();
    h.platform.OS = 'android';
    answers(200, 200);
    await share(video('old')).done;
    await share(video('old')).done;
    const [first, second] = folders();
    expect(second).not.toBe(first);

    // Each mount of the player clears; the clock alone must not make them old.
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    h.fs.readDirectoryAsync.mockResolvedValue(
      [first!, second!].map((folder) => folder.slice(ROOT.length, -1)),
    );
    await clearQaVideoFiles();
    expect(deleted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(deleted()).toEqual([first, second]);
  });

  it('leaves a running download alone', async () => {
    let finish = (_: { status: number }) => {};
    h.fs.createDownloadResumable.mockImplementation(() => ({
      downloadAsync: () => new Promise((resolve) => (finish = resolve)),
    }));
    const { done } = share(video('old'));
    await vi.waitFor(() => expect(folders()).toHaveLength(1));
    const [folder] = folders();
    h.fs.readDirectoryAsync.mockResolvedValue([folder!.slice(ROOT.length, -1)]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 3_600_000);
    try {
      await clearQaVideoFiles();
      expect(deleted()).toEqual([]);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    finish({ status: 200 });
    expect(await done).toBe(true);
  });

  it('removes only old copies that an app that was closed left behind', async () => {
    const recent = String(Date.now() - 5 * 60_000);
    const old = String(Date.now() - 2 * 3_600_000);
    h.fs.readDirectoryAsync.mockResolvedValue([recent, old, 'unknown']);
    await clearQaVideoFiles();
    expect(deleted()).toEqual([`${ROOT}${old}`, `${ROOT}unknown`]);

    h.fs.readDirectoryAsync.mockRejectedValue(new Error('no such folder'));
    await clearQaVideoFiles();
  });
});
