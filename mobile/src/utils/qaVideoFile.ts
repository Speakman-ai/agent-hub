/**
 * Hands a file of a QA run's video to the system's share sheet, from where it
 * can be saved or opened in another app. The copy it makes is temporary.
 */
import { Platform } from 'react-native';
import {
  qaRunVideoFileName,
  qaRunVideoUrlsExpired,
  type QaRunVideo,
} from '@shared/utils/qaRunVideo';
import { getServerBaseUrl, serverAssetSource } from './config';

const FOLDER = 'qa-videos/';
/** On Android the app that was picked may still be reading the file when the sheet closes. */
const ANDROID_KEEP_MS = 10 * 60_000;
/** A copy this old that nothing here uses was left by an app that was closed. */
const LEFTOVER_MS = 60 * 60_000;
/** Copies being downloaded, shared or kept, by the name of their own folder: when they began. */
const inUse = new Set<string>();

export const qaVideoPartUrl = (path: string): string => `${getServerBaseUrl()}${path}`;

const loadFileSystem = () => import('expo-file-system/legacy');

/** Removes copies that were left when the app was closed, and no others. */
export async function clearQaVideoFiles(): Promise<void> {
  const fs = await loadFileSystem();
  const root = `${fs.cacheDirectory}${FOLDER}`;
  const names = await fs.readDirectoryAsync(root).catch(() => []);
  const old = names.filter(
    (name) => !inUse.has(name) && !(Date.now() - Number(name) < LEFTOVER_MS),
  );
  await Promise.all(
    old.map((name) => fs.deleteAsync(`${root}${name}`, { idempotent: true }).catch(() => {})),
  );
}

export async function shareQaVideoPart(
  video: QaRunVideo,
  part: number,
  opts: {
    /** Reads the video again, for new links. */
    refresh: () => Promise<QaRunVideo>;
    /** Stops the download; the result is then false. */
    signal: AbortSignal;
  },
): Promise<boolean> {
  const { refresh, signal } = opts;
  const fs = await loadFileSystem();
  const sharing = await import('expo-sharing');
  if (!(await sharing.isAvailableAsync())) {
    throw new Error('Sharing is not available on this device.');
  }
  // A folder of its own, so that sharing a file again leaves the earlier copy alone.
  let began = Date.now();
  while (inUse.has(String(began))) began++;
  const name = String(began);
  const folder = `${fs.cacheDirectory}${FOLDER}${name}/`;
  const file = `${folder}${qaRunVideoFileName(video, part)}`;
  const remove = async () => {
    await fs.deleteAsync(folder, { idempotent: true }).catch(() => {});
    inUse.delete(name);
  };

  const download = async (from: QaRunVideo): Promise<number> => {
    const at = from.parts[part];
    if (!at) throw new Error('The video is no longer there.');
    const { uri, headers = {} } = serverAssetSource(qaVideoPartUrl(at.url));
    const task = fs.createDownloadResumable(uri, file, { headers });
    const stop = () => void task.cancelAsync().catch(() => {});
    signal.addEventListener('abort', stop);
    try {
      if (signal.aborted) return 0;
      return (await task.downloadAsync())?.status ?? 0;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  };

  let shared = false;
  inUse.add(name);
  try {
    await fs.makeDirectoryAsync(folder, { intermediates: true });
    const expired = qaRunVideoUrlsExpired(video);
    let status = await download(expired ? await refresh() : video);
    if (!expired && !signal.aborted && [401, 403, 404, 410].includes(status)) {
      status = await download(await refresh());
    }
    if (signal.aborted) return false;
    if (status < 200 || status > 299) throw new Error(`The download failed (${status}).`);
    await sharing.shareAsync(file, {
      mimeType: 'video/webm',
      UTI: 'org.webmproject.webm',
      dialogTitle: qaRunVideoFileName(video, part),
    });
    shared = true;
    return true;
  } finally {
    if (shared && Platform.OS === 'android') setTimeout(() => void remove(), ANDROID_KEEP_MS);
    else await remove();
  }
}
