import { mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { buildExtension, createZip, stampVersion } from './build.mjs';

/** Entries of a zip, read through its central directory. */
function readZip(buf: Buffer): Map<string, Buffer> {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compressed);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    expect(zlib.crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'ah-vsix-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('createZip', () => {
  it('round-trips entries', () => {
    const zip = readZip(
      createZip([
        { name: 'a.txt', data: Buffer.from('hello') },
        { name: 'dir/b.json', data: Buffer.from('{"x":1}') },
      ]),
    );
    expect([...zip.keys()]).toEqual(['a.txt', 'dir/b.json']);
    expect(zip.get('a.txt')!.toString()).toBe('hello');
  });
});

describe('stampVersion', () => {
  it('appends a content hash that changes with the bundle', () => {
    const a = stampVersion('0.1.0', Buffer.from('a'));
    expect(a).toMatch(/^0\.1\.0-h[0-9a-f]{12}$/);
    expect(stampVersion('0.1.0', Buffer.from('b'))).not.toBe(a);
    expect(stampVersion('0.1.0', Buffer.from('a'))).toBe(a);
  });
});

describe('buildExtension', () => {
  it('writes a .vsix code-server can install, and the bundle info main reads', async () => {
    const info = await buildExtension({ outDir: tmp, log: () => {} });
    expect(info.id).toBe('agent-hub.agent-hub');
    expect(JSON.parse(readFileSync(path.join(tmp, 'bundle.json'), 'utf8'))).toEqual(info);

    const vsix = readFileSync(path.join(tmp, info.vsix));
    const zip = readZip(vsix);
    expect([...zip.keys()].sort()).toEqual([
      '[Content_Types].xml',
      'extension.vsixmanifest',
      'extension/dist/extension.js',
      'extension/media/agent-hub.svg',
      'extension/media/walkthrough/changes.md',
      'extension/media/walkthrough/session.md',
      'extension/media/walkthrough/sidebar.md',
      'extension/package.json',
      'extension/themes/agent-hub-dark-color-theme.json',
    ]);
    const manifest = JSON.parse(zip.get('extension/package.json')!.toString());
    expect(manifest.version).toBe(info.version);
    expect(manifest.main).toBe('./dist/extension.js');
    // Every icon file the manifest names ships in the package.
    for (const container of manifest.contributes.viewsContainers.activitybar) {
      expect(zip.has(`extension/${container.icon}`)).toBe(true);
    }
    // Every theme the manifest contributes ships in the package and parses.
    expect(manifest.contributes.themes.length).toBeGreaterThan(0);
    for (const theme of manifest.contributes.themes) {
      const file = zip.get(`extension/${theme.path.replace(/^\.\//, '')}`);
      expect(file).toBeDefined();
      expect(JSON.parse(file!.toString()).colors['editor.background']).toMatch(/^#/);
    }
    // Every walkthrough step's media ships in the package.
    for (const walkthrough of manifest.contributes.walkthroughs) {
      for (const step of walkthrough.steps) {
        expect(zip.has(`extension/${step.media.markdown}`)).toBe(true);
      }
    }
    expect(zip.get('extension.vsixmanifest')!.toString()).toContain(`Version="${info.version}"`);
    const bundle = zip.get('extension/dist/extension.js')!.toString();
    expect(bundle).toContain('require("vscode")');
    expect(bundle).toContain('agentHub.focusChat');

    // Same source, same bytes.
    const again = path.join(tmp, 'again');
    await buildExtension({ outDir: again, log: () => {} });
    expect(readFileSync(path.join(again, info.vsix)).equals(vsix)).toBe(true);
  });
});
