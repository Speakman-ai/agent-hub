import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// react-native-view-shot's web build loads html2canvas-pro with a dynamic
// import and only declares it as an optional peer. Without it the web bundle
// still builds, but captureScreen (the bug report screenshot) rejects at
// runtime, so the app must install it itself.

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('react-native-view-shot web peer', () => {
  it('installs every optional peer view-shot needs on web', () => {
    const viewShotPkg = createRequire(path.join(mobileRoot, 'package.json')).resolve(
      'react-native-view-shot/package.json',
    );
    const { peerDependencies = {} } = JSON.parse(readFileSync(viewShotPkg, 'utf8'));
    const webPeers = Object.keys(peerDependencies).filter((name) => name.startsWith('html2canvas'));
    expect(webPeers.length).toBeGreaterThan(0);

    const appPkg = JSON.parse(readFileSync(path.join(mobileRoot, 'package.json'), 'utf8'));
    const fromViewShot = createRequire(viewShotPkg);
    for (const name of webPeers) {
      expect(appPkg.dependencies, `${name} missing from mobile dependencies`).toHaveProperty(name);
      expect(() => fromViewShot.resolve(name)).not.toThrow();
    }
  });
});
