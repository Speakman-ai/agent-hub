import { afterEach, describe, expect, it, vi } from 'vitest';
import { tourAutoStartSuppressed } from './suppress';

afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
});

describe('tourAutoStartSuppressed', () => {
  it('is on under Vitest', () => {
    expect(tourAutoStartSuppressed()).toBe(true);
  });

  it('is on in automated browsers and with ?tour=off, off otherwise', () => {
    vi.stubEnv('MODE', 'production');
    expect(tourAutoStartSuppressed()).toBe(false);
    window.history.replaceState(null, '', '/?tour=off');
    expect(tourAutoStartSuppressed()).toBe(true);
    window.history.replaceState(null, '', '/');
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true });
    try {
      expect(tourAutoStartSuppressed()).toBe(true);
    } finally {
      delete (navigator as { webdriver?: boolean }).webdriver;
    }
  });
});
