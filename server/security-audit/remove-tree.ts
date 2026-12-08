/**
 * Removes a scan's private dir. A killed scanner, a terminated worker or a
 * filesystem call already queued in libuv can still add files while `rm`
 * walks the tree, which shows up as ENOTEMPTY/EBUSY; retry those, and never
 * let cleanup turn a typed scan result into a thrown error.
 */

import { rm } from 'fs/promises';

export async function removeTree(dir: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      return true;
    } catch (err) {
      if (attempt === 2) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[security-audit] could not remove ${dir}: ${msg}`);
      }
    }
  }
  return false;
}
