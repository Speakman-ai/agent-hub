/**
 * Builds the bundled Agent Hub extension into dist/:
 *   agent-hub.vsix  what the Code mode runtime installs into code-server
 *   bundle.json     { id, version, vsix } read by Electron main
 *
 * The packaged version is package.json's version plus a hash of the bundle,
 * so any change to the extension installs over the copy users already have
 * without a manual bump. The zip is written here (stored timestamps fixed)
 * so the same source always yields the same bytes.
 *
 * Run with `npm run build:vscode-extension` from the repo root.
 */
import { build } from 'esbuild';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VSIX_NAME = 'agent-hub.vsix';
export const BUNDLE_INFO_NAME = 'bundle.json';
/** Files under media/ the manifest points at (the view container icon). */
export const MEDIA = ['agent-hub.svg'];

/** Theme files the manifest contributes, relative to the extension root. */
export function themeFiles(pkg) {
  return (pkg.contributes?.themes ?? []).map((theme) => theme.path.replace(/^\.\//, ''));
}

/** Markdown and image files the manifest's walkthrough steps show, relative to the extension root. */
export function walkthroughFiles(pkg) {
  return (pkg.contributes?.walkthroughs ?? []).flatMap((walkthrough) =>
    (walkthrough.steps ?? []).flatMap((step) =>
      [step.media?.markdown, step.media?.image]
        .filter((file) => typeof file === 'string')
        .map((file) => file.replace(/^\.\//, '')),
    ),
  );
}

/** `<version>-h<hash>`; a prerelease tag that never starts with a digit. */
export function stampVersion(version, bundle) {
  const hash = createHash('sha256').update(bundle).digest('hex').slice(0, 12);
  return `${version.split('-')[0]}-h${hash}`;
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function vsixManifest(pkg) {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xmlEscape(pkg.name)}" Version="${xmlEscape(pkg.version)}" Publisher="${xmlEscape(pkg.publisher)}" />
    <DisplayName>${xmlEscape(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xmlEscape(pkg.description)}</Description>
    <Categories>${xmlEscape((pkg.categories ?? []).join(','))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xmlEscape(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${xmlEscape((pkg.extensionKind ?? []).join(','))}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /><Default Extension=".svg" ContentType="image/svg+xml" /></Types>
`;

// 1980-01-01 00:00, the earliest DOS date, so output does not depend on the clock.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

/** A deflated zip of `entries` ({ name, data }), in the given order. */
export function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const body = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Bundle the extension and write the .vsix and bundle.json into `outDir`. */
export async function buildExtension({ outDir = path.join(HERE, 'dist'), log = console.log } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));
  const result = await build({
    entryPoints: [path.join(HERE, 'src', 'extension.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    write: false,
    legalComments: 'none',
    logLevel: 'warning',
    outfile: path.join(outDir, 'extension.js'),
  });
  const bundle = Buffer.from(result.outputFiles[0].contents);
  const media = MEDIA.map((file) => fs.readFileSync(path.join(HERE, 'media', file)));
  const themes = [...themeFiles(pkg), ...walkthroughFiles(pkg)].map((file) => ({
    name: `extension/${file}`,
    data: fs.readFileSync(path.join(HERE, file)),
  }));
  const version = stampVersion(
    pkg.version,
    Buffer.concat([
      bundle,
      Buffer.from(JSON.stringify(pkg)),
      ...media,
      ...themes.map((theme) => theme.data),
    ]),
  );
  const manifest = { ...pkg, version };
  delete manifest.private;
  const vsix = createZip([
    { name: 'extension.vsixmanifest', data: Buffer.from(vsixManifest(manifest)) },
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: 'extension/package.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) },
    { name: 'extension/dist/extension.js', data: bundle },
    ...MEDIA.map((file) => ({
      name: `extension/media/${file}`,
      data: media[MEDIA.indexOf(file)],
    })),
    ...themes,
  ]);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, VSIX_NAME), vsix);
  const info = { id: `${pkg.publisher}.${pkg.name}`.toLowerCase(), version, vsix: VSIX_NAME };
  fs.writeFileSync(path.join(outDir, BUNDLE_INFO_NAME), `${JSON.stringify(info, null, 2)}\n`);
  log(`vscode-extension: built ${info.id} ${version} (${vsix.length} bytes)`);
  return info;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildExtension();
}
