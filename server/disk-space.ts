/**
 * Free space on the disks the Hub writes to, and how to tell that a write failed
 * because one of them is full.
 */
import { stat, statfs } from 'fs/promises';
import os from 'os';
import { formatBytes } from '../shared/utils/artifactView.js';

export interface DiskSpace {
  /** What this user can use in all, as `df` counts it. */
  totalBytes: number;
  freeBytes: number;
}

/** Space on the disk holding a path, or null when it cannot be read. */
export type ReadDiskSpace = (path: string) => Promise<DiskSpace | null>;

export const readDiskSpace: ReadDiskSpace = async (path) => {
  try {
    const s = await statfs(path);
    const freeBytes = s.bavail * s.bsize;
    const totalBytes = (s.blocks - s.bfree) * s.bsize + freeBytes;
    return totalBytes > 0 ? { totalBytes, freeBytes } : null;
  } catch {
    return null;
  }
};

export interface HubDisk {
  key: 'system' | 'data';
  /** Completes "The Hub's ...". */
  name: string;
  /** A folder on it. */
  path: string;
}

/** Which device a path is on, or null when it cannot be read. */
export type DeviceOf = (path: string) => Promise<number | null>;

const deviceOf: DeviceOf = async (path) => {
  try {
    return (await stat(path)).dev;
  } catch {
    return null;
  }
};

/**
 * The disks to watch: the one with the shared temp folder (on a server the system
 * disk, which Docker fills too) and the one with the Hub's data. Often they are one.
 */
export async function hubDisks(
  dataDir: string,
  tmpDir: string = os.tmpdir(),
  device: DeviceOf = deviceOf,
): Promise<HubDisk[]> {
  const [tmp, data] = await Promise.all([device(tmpDir), device(dataDir)]);
  if (tmp === null || tmp === data) return [{ key: 'data', name: 'disk', path: dataDir }];
  return [
    { key: 'system', name: 'system disk', path: tmpDir },
    { key: 'data', name: 'data disk', path: dataDir },
  ];
}

export const sizeText = (bytes: number): string => formatBytes(Math.max(0, Math.round(bytes)));

const DISK_FULL_TEXT = /\bENOSPC\b|no space left on device|database or disk is full/i;

/** Did this fail because a disk is full? Reads the error code, git's stderr and the message. */
export function isDiskFullError(err: unknown): boolean {
  if (err instanceof HubDiskFullError) return true;
  if (!(err instanceof Error)) return false;
  const { code, stderr } = err as Error & { code?: unknown; stderr?: unknown };
  if (code === 'ENOSPC' || code === 'SQLITE_FULL') return true;
  return DISK_FULL_TEXT.test(`${err.message}\n${typeof stderr === 'string' ? stderr : ''}`);
}

/** A write on the Hub's own disk failed for lack of space. */
export class HubDiskFullError extends Error {
  constructor(what: string, cause: unknown) {
    super(`The Hub's disk is full (no space left on device), so it could not ${what}.`, { cause });
    this.name = 'HubDiskFullError';
  }
}
