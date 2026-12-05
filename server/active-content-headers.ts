/**
 * Response headers for files that users or agents write and the Hub serves on
 * its own origin. The SPA keeps its login token in localStorage, so a document
 * that runs script on this origin can take over the account.
 */
import path from 'path';
import type { Response } from 'express';

/**
 * Agent-written design HTML: scripts may run (the canvas needs them), but in
 * an opaque origin, so opening the URL directly cannot read Hub storage.
 */
export const DESIGN_FILE_CSP = 'sandbox allow-scripts';

export function setDesignFileHeaders(res: Response): void {
  res.setHeader('Content-Security-Policy', DESIGN_FILE_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

/** Uploads that are safe to render inline: raster images and PDF. */
const INLINE_UPLOAD_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.bmp',
  '.ico',
  '.pdf',
]);

export function isInlineSafeUpload(filePath: string): boolean {
  return INLINE_UPLOAD_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * `/uploads` headers. Everything is `nosniff`. Anything that is not a raster
 * image or PDF (HTML, SVG, XML, text, ...) is a download and, if a browser
 * renders it anyway, runs in a script-free sandbox. `<img>`, `<video>` and
 * `fetch()` ignore Content-Disposition, so embedded uses keep working.
 */
export function setUploadHeaders(res: Response, filePath: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isInlineSafeUpload(filePath)) return;
  res.setHeader('Content-Disposition', 'attachment');
  // Only `sandbox`: a `default-src` would also strip styles from an SVG shown
  // through `<img>`, which needs no protection.
  res.setHeader('Content-Security-Policy', 'sandbox');
}
