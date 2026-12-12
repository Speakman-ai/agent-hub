import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// The hardened runtime drops Apple Events from a signed app that lacks the
// entitlement, and macOS shows no Automation prompt without the usage string,
// so agents' osascript calls to Notes, Calendar and Mail fail silently.
describe('packaged macOS build: Apple Events', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const mac = pkg.build.mac;

  it('declares why it sends Apple Events', () => {
    expect(mac.extendInfo?.NSAppleEventsUsageDescription).toMatch(/Notes.*Calendar.*Mail/);
  });

  it('carries the apple-events automation entitlement in every signing plist', () => {
    for (const key of ['entitlements', 'entitlementsInherit']) {
      const plist = readFileSync(path.join(ROOT, mac[key]), 'utf8');
      expect(plist).toMatch(
        /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/,
      );
    }
  });
});
