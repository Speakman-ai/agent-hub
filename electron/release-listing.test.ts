import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  SECTION_END,
  SECTION_START,
  downloadsSection,
  expectedInstallers,
  main,
  mergeReleaseNotes,
} from './release-listing.mjs';
import { releaseBucketBaseUrl } from './update-feed.mjs';

describe('release listing', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('expects every platform installer, named like the build scripts name them', () => {
    expect(expectedInstallers('1.2.3').map((i) => i.file)).toEqual([
      'Agent Hub-1.2.3-arm64.dmg',
      'Agent Hub-1.2.3.dmg',
      'Agent Hub-1.2.3-x64-setup.exe',
      'Agent Hub-1.2.3-x86_64.AppImage',
      'Agent Hub-1.2.3-amd64.deb',
    ]);
  });

  it('links published installers and marks the rest not published', () => {
    const installers = expectedInstallers('1.2.3');
    const section = downloadsSection({
      version: '1.2.3',
      baseUrl: 'https://b.example',
      installers,
      present: new Set(['Agent Hub-1.2.3-x64-setup.exe']),
    });
    expect(section).toContain(
      '- [Windows x64 installer (.exe)](https://b.example/v1.2.3/Agent%20Hub-1.2.3-x64-setup.exe)',
    );
    expect(section).toContain('- Linux x64 AppImage: not published for this release');
    expect(section.startsWith(SECTION_START)).toBe(true);
    expect(section.endsWith(SECTION_END)).toBe(true);
  });

  it('appends the section once and replaces it on a rerun', () => {
    const first = mergeReleaseNotes('## Changes\n- a', `${SECTION_START}\nold\n${SECTION_END}`);
    expect(first).toBe(`## Changes\n- a\n\n${SECTION_START}\nold\n${SECTION_END}\n`);
    const second = mergeReleaseNotes(first, `${SECTION_START}\nnew\n${SECTION_END}`);
    expect(second).toBe(`## Changes\n- a\n\n${SECTION_START}\nnew\n${SECTION_END}\n`);
  });

  it('checks each installer over public HTTPS and rewrites the notes file', async () => {
    vi.stubEnv('AGENT_HUB_RELEASE_BUCKET', 'releases-test');
    const dir = mkdtempSync(path.join(tmpdir(), 'listing-'));
    const notes = path.join(dir, 'notes.md');
    writeFileSync(notes, '- fix things (abc1234)\n');
    const asked: string[] = [];
    await main(['--version', '1.2.3', '--notes', notes], async (url) => {
      asked.push(url);
      return { status: url.endsWith('.deb') ? 200 : 403, size: null };
    });
    expect(asked).toHaveLength(5);
    expect(releaseBucketBaseUrl()).toBe('https://releases-test.s3.us-east-2.amazonaws.com');
    expect(asked.every((u) => u.startsWith(`${releaseBucketBaseUrl()}/v1.2.3/`))).toBe(true);
    const out = readFileSync(notes, 'utf8');
    expect(out.startsWith('- fix things (abc1234)\n\n')).toBe(true);
    expect(out).toContain('Agent%20Hub-1.2.3-amd64.deb)');
    expect(out).toContain('macOS, Intel (.dmg): not published');
  });

  it('refuses to run without AGENT_HUB_RELEASE_BUCKET', async () => {
    vi.stubEnv('AGENT_HUB_RELEASE_BUCKET', '');
    const dir = mkdtempSync(path.join(tmpdir(), 'listing-'));
    const notes = path.join(dir, 'notes.md');
    writeFileSync(notes, '');
    await expect(
      main(['--version', '1.2.3', '--notes', notes], async () => ({ status: 200, size: null })),
    ).rejects.toThrow(/AGENT_HUB_RELEASE_BUCKET is not set/);
  });
});
