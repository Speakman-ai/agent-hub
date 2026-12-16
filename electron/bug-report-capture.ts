/**
 * Bug report screenshot of the main window. `webContents.capturePage()` sees
 * only the page itself, so the Code view workbench (editor, debug browser and
 * shell page, each its own native view over the page) came out as an empty
 * rectangle. The workbench's own stills are pasted over the page capture at
 * the rectangles the Code view host reports.
 */

export interface BitmapImage {
  getSize(): { width: number; height: number };
  /** Raw 4-byte-per-pixel data, rows top to bottom. */
  toBitmap(): Buffer;
  resize(size: { width: number; height: number }): BitmapImage;
  toDataURL(): string;
}

export interface StillPart {
  /** Page CSS pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string;
}

export interface BugScreenshotDeps {
  capturePage(): Promise<BitmapImage>;
  /** The page's viewport width in CSS pixels. */
  viewportCssWidth(): number;
  /** Workbench stills; empty when no Code view is on screen. */
  stills(): Promise<StillPart[]>;
  fromDataURL(dataUrl: string): BitmapImage;
  fromBitmap(bitmap: Buffer, size: { width: number; height: number }): BitmapImage;
  log?(message: string): void;
}

/** Copy `src` into `dst` at (left, top), clipped to `dst`. Both are 4 bytes per pixel. */
export function pasteBitmap(
  dst: Buffer,
  dstSize: { width: number; height: number },
  src: Buffer,
  srcSize: { width: number; height: number },
  left: number,
  top: number,
): void {
  const x0 = Math.max(0, left);
  const x1 = Math.min(dstSize.width, left + srcSize.width);
  if (x1 <= x0) return;
  for (let row = 0; row < srcSize.height; row++) {
    const y = top + row;
    if (y < 0 || y >= dstSize.height) continue;
    const srcStart = (row * srcSize.width + (x0 - left)) * 4;
    const srcEnd = srcStart + (x1 - x0) * 4;
    src.copy(dst, (y * dstSize.width + x0) * 4, srcStart, srcEnd);
  }
}

/** PNG data URL of the window with any Code view workbench painted in. */
export async function captureBugScreenshot(deps: BugScreenshotDeps): Promise<string> {
  const base = await deps.capturePage();
  let parts: StillPart[] = [];
  try {
    parts = await deps.stills();
  } catch (err) {
    deps.log?.(`[bug-report] capturing the Code view failed: ${(err as Error)?.message ?? err}`);
  }
  const size = base.getSize();
  const cssWidth = deps.viewportCssWidth();
  if (parts.length === 0 || size.width <= 0 || size.height <= 0 || !(cssWidth > 0)) {
    return base.toDataURL();
  }
  // Page CSS pixels to captured pixels: covers both page zoom and display scale.
  const ratio = size.width / cssWidth;
  const bitmap = Buffer.from(base.toBitmap());
  let painted = false;
  for (const part of parts) {
    const width = Math.round(part.width * ratio);
    const height = Math.round(part.height * ratio);
    if (width <= 0 || height <= 0) continue;
    try {
      let image = deps.fromDataURL(part.dataUrl);
      const own = image.getSize();
      if (own.width <= 0 || own.height <= 0) continue;
      if (own.width !== width || own.height !== height) image = image.resize({ width, height });
      pasteBitmap(
        bitmap,
        size,
        image.toBitmap(),
        image.getSize(),
        Math.round(part.x * ratio),
        Math.round(part.y * ratio),
      );
      painted = true;
    } catch (err) {
      deps.log?.(
        `[bug-report] painting a Code view still failed: ${(err as Error)?.message ?? err}`,
      );
    }
  }
  return painted ? deps.fromBitmap(bitmap, size).toDataURL() : base.toDataURL();
}
