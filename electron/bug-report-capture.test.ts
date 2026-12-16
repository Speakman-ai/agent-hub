import { describe, expect, it } from 'vitest';
import { captureBugScreenshot, pasteBitmap, type BitmapImage } from './bug-report-capture.js';

/** A fake image whose pixels are single repeated byte values, 4 bytes each. */
function image(
  width: number,
  height: number,
  fill: number | Buffer,
): BitmapImage & { buf: Buffer } {
  const buf = Buffer.isBuffer(fill) ? fill : Buffer.alloc(width * height * 4, fill);
  return {
    buf,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.from(buf),
    resize: (size) => image(size.width, size.height, buf[0]),
    toDataURL: () =>
      `bitmap:${width}x${height}:${[...buf].filter((_, i) => i % 4 === 0).join(',')}`,
  };
}

describe('pasteBitmap', () => {
  it('copies rows at the offset and clips at the edges', () => {
    const dst = Buffer.alloc(3 * 2 * 4, 0);
    pasteBitmap(
      dst,
      { width: 3, height: 2 },
      Buffer.alloc(2 * 2 * 4, 9),
      { width: 2, height: 2 },
      2,
      1,
    );
    const pixels = [...dst].filter((_, i) => i % 4 === 0);
    expect(pixels).toEqual([0, 0, 0, 0, 0, 9]);
  });
});

describe('captureBugScreenshot', () => {
  it('paints the Code view stills over the page capture', async () => {
    // A 4x2 CSS viewport captured at 2x: the workbench part covers the right half.
    const base = image(8, 4, 1);
    const url = await captureBugScreenshot({
      capturePage: async () => base,
      viewportCssWidth: () => 4,
      stills: async () => [{ x: 2, y: 0, width: 2, height: 2, dataUrl: 'editor' }],
      fromDataURL: () => image(2, 2, 7),
      fromBitmap: (bitmap, size) => image(size.width, size.height, bitmap),
    });
    const row = '1,1,1,1,7,7,7,7';
    expect(url).toBe(`bitmap:8x4:${[row, row, row, row].join(',')}`);
  });

  it('returns the page capture alone when no workbench is shown', async () => {
    const url = await captureBugScreenshot({
      capturePage: async () => image(2, 1, 3),
      viewportCssWidth: () => 2,
      stills: async () => [],
      fromDataURL: () => {
        throw new Error('not called');
      },
      fromBitmap: () => {
        throw new Error('not called');
      },
    });
    expect(url).toBe('bitmap:2x1:3,3');
  });

  it('keeps the page capture when the workbench capture fails', async () => {
    const logs: string[] = [];
    const url = await captureBugScreenshot({
      capturePage: async () => image(2, 1, 3),
      viewportCssWidth: () => 2,
      stills: async () => {
        throw new Error('gone');
      },
      fromDataURL: () => image(1, 1, 5),
      fromBitmap: (bitmap, size) => image(size.width, size.height, bitmap),
      log: (m) => logs.push(m),
    });
    expect(url).toBe('bitmap:2x1:3,3');
    expect(logs[0]).toContain('gone');
  });
});
