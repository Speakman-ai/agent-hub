import { describe, expect, it } from 'vitest';
import {
  APPLE_APPS,
  automationDeniedHelp,
  classifyOsascriptError,
  isAppleAppId,
} from './appleAutomation.js';

describe('classifyOsascriptError', () => {
  it('reads -1743 as Automation denied', () => {
    expect(
      classifyOsascriptError(
        '35:61: execution error: Not authorized to send Apple events to Notes. (-1743)',
      ),
    ).toBe('denied');
  });
  it('reads a missing app as not installed', () => {
    expect(classifyOsascriptError("execution error: Can't get application. (-10814)")).toBe(
      'not_installed',
    );
  });
  it('reads -1712 as a timeout and anything else as failed', () => {
    expect(classifyOsascriptError('AppleEvent timed out. (-1712)')).toBe('timeout');
    expect(classifyOsascriptError('boom')).toBe('failed');
  });
});

describe('apple apps', () => {
  it('lists Notes, Calendar and Mail with probes that only count things', () => {
    expect(APPLE_APPS.map((a) => a.id)).toEqual(['notes', 'calendar', 'mail']);
    for (const app of APPLE_APPS) expect(app.probe).toMatch(/^tell application "\w+" to count /);
    expect(isAppleAppId('notes')).toBe(true);
    expect(isAppleAppId('finder')).toBe(false);
  });
  it('points a denial at System Settings Automation', () => {
    expect(automationDeniedHelp('Mail')).toContain(
      'System Settings > Privacy & Security > Automation',
    );
  });
});
