/**
 * The screen sizes a QA case can be tested at. `desktop` is the default and
 * means the browser size of the QA agent or its project, so it has no
 * dimensions of its own. The server emulates the others (`server/browser-screen.ts`).
 */

export const QA_SCREEN_SIZES = ['desktop', 'tablet', 'phone'] as const;
export type QaScreenSize = (typeof QA_SCREEN_SIZES)[number];

export const DEFAULT_QA_SCREEN_SIZE: QaScreenSize = 'desktop';

export interface QaScreenDevice {
  /** CSS pixels. */
  width: number;
  height: number;
  deviceScaleFactor: number;
}

/** Touch devices in portrait: an iPad Mini and a current iPhone. */
export const QA_SCREEN_DEVICES: Record<Exclude<QaScreenSize, 'desktop'>, QaScreenDevice> = {
  tablet: { width: 744, height: 1133, deviceScaleFactor: 2 },
  phone: { width: 390, height: 844, deviceScaleFactor: 3 },
};

const NAMES: Record<QaScreenSize, string> = {
  desktop: 'Desktop',
  tablet: 'Tablet, portrait',
  phone: 'Phone, portrait',
};

export function isQaScreenSize(value: unknown): value is QaScreenSize {
  return (QA_SCREEN_SIZES as readonly unknown[]).includes(value);
}

/** The stored or received value; anything unknown is the default. */
export function qaScreenSizeOf(value: unknown): QaScreenSize {
  return isQaScreenSize(value) ? value : DEFAULT_QA_SCREEN_SIZE;
}

/** The emulated device, or null for the browser's own size. */
export function qaScreenDevice(size: QaScreenSize): QaScreenDevice | null {
  return size === 'desktop' ? null : QA_SCREEN_DEVICES[size];
}

/** "Tablet, portrait (744x1133)", or "Desktop". */
export function qaScreenSizeLabel(size: QaScreenSize): string {
  const device = qaScreenDevice(size);
  return device ? `${NAMES[size]} (${device.width}x${device.height})` : NAMES[size];
}

/** The label for a case that is not tested at the default size, else null. */
export function qaCaseScreenLabel(value: unknown): string | null {
  const size = qaScreenSizeOf(value);
  return size === DEFAULT_QA_SCREEN_SIZE ? null : qaScreenSizeLabel(size);
}
