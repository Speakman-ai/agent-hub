/**
 * release-listing — add a "Desktop downloads" section to the GitHub release
 * notes, linking each installer the release bucket actually has.
 *
 *   node electron/release-listing.mjs --version 1.2.3 --notes notes.md
 *
 * Rewrites `notes.md` in place. The release workflow runs it after every
 * platform's build job has finished, whatever their results: a platform whose
 * build failed is listed as not published instead of linked. Running it again
 * replaces the section rather than adding a second one.
 */
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { releaseBucketBaseUrl } from './update-feed.mjs';
import { PRODUCT_NAME, headPublic, publicObjectUrl, s3Key } from './release-shared.mjs';
import { dmgFilenames } from './release-mac.mjs';
import { linuxArtifactNames, windowsInstallerName } from './release-desktop.mjs';

export const SECTION_START = '<!-- desktop-downloads:start -->';
export const SECTION_END = '<!-- desktop-downloads:end -->';

/** Every installer a release can have, in the order the notes list them. */
export function expectedInstallers(version, productName = PRODUCT_NAME) {
  const dmgs = dmgFilenames(productName, version);
  const linux = linuxArtifactNames(productName, version);
  return [
    { label: 'macOS, Apple Silicon (.dmg)', file: dmgs.arm64 },
    { label: 'macOS, Intel (.dmg)', file: dmgs.x64 },
    { label: 'Windows x64 installer (.exe)', file: windowsInstallerName(productName, version) },
    { label: 'Linux x64 AppImage', file: linux.appImage },
    { label: 'Linux x64 Debian/Ubuntu package (.deb)', file: linux.deb },
  ];
}

/**
 * The notes section. `present` says which installers answered 200.
 *
 * @param {{ version: string, baseUrl: string, installers: { label: string, file: string }[], present: Set<string> }} opts
 */
export function downloadsSection({ version, baseUrl, installers, present }) {
  const lines = [SECTION_START, '## Desktop downloads', ''];
  for (const item of installers) {
    if (present.has(item.file)) {
      lines.push(`- [${item.label}](${publicObjectUrl(baseUrl, s3Key(version, item.file))})`);
    } else {
      lines.push(`- ${item.label}: not published for this release`);
    }
  }
  lines.push(
    '',
    'The Windows installer may show a SmartScreen warning when it is not code signed: choose More info, then Run anyway. On Ubuntu 24.04 and later, install the .deb, which sets up the sandbox permissions the AppImage cannot.',
    SECTION_END,
  );
  return lines.join('\n');
}

/** Replace the section in `body`, or append it. */
export function mergeReleaseNotes(body, section) {
  const text = String(body ?? '');
  const start = text.indexOf(SECTION_START);
  const end = text.indexOf(SECTION_END);
  if (start >= 0 && end > start) {
    return `${text.slice(0, start)}${section}${text.slice(end + SECTION_END.length)}`;
  }
  return text.trim() ? `${text.trimEnd()}\n\n${section}\n` : `${section}\n`;
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(argv = process.argv.slice(2), head = headPublic) {
  const version = argValue(argv, '--version');
  const notesPath = argValue(argv, '--notes');
  if (!version || !notesPath)
    throw new Error('Usage: release-listing.mjs --version <v> --notes <file>');
  const baseUrl = releaseBucketBaseUrl();
  const installers = expectedInstallers(version);
  const present = new Set();
  for (const item of installers) {
    const res = await head(publicObjectUrl(baseUrl, s3Key(version, item.file)));
    if (res.status === 200) present.add(item.file);
  }
  const section = downloadsSection({ version, baseUrl, installers, present });
  writeFileSync(notesPath, mergeReleaseNotes(readFileSync(notesPath, 'utf8'), section));
  console.log(`Listed ${present.size} of ${installers.length} installers for v${version}`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
