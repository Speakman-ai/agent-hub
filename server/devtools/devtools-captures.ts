/**
 * Where the `devtools` tool's raw traces and heap snapshots go.
 *
 * Electron writes them to files on this computer (the bundled server runs
 * on the same one). Each is uploaded as a session artifact, not opened, and
 * the local file removed:
 * - a session of this local server: stored by this server;
 * - a cloud session run here: uploaded to that session's Hub as the user,
 *   with the key the desktop app holds (remoteHubFetch).
 * A file over the artifact limit, or one that could not be uploaded, stays
 * on disk and the observation names its path.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DevtoolsCaptureFile } from '../../shared/utils/devtoolsTool.js';
import { remoteHubFetch } from '../remote-hubs.js';
import { isLoopbackHost } from '../loopback-host.js';

/** Matches the artifacts upload route's limit. */
export const DEVTOOLS_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024;

export interface DevtoolsArtifactInput {
  filename: string;
  contentType: string;
  body: Buffer;
}

/** Store one artifact for the session; returns its id. */
export type DevtoolsArtifactUpload = (input: DevtoolsArtifactInput) => Promise<{ id: string }>;

type FsLike = Pick<typeof fs.promises, 'stat' | 'readFile' | 'unlink'>;

function mb(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
}

const HOW_TO_OPEN = {
  trace: 'Chrome DevTools > Performance > Load profile',
  heap: 'Chrome DevTools > Memory > Load profile',
} as const;

/**
 * Upload a capture file as a session artifact and remove the local copy.
 * Returns the observation lines that say where it is.
 */
export async function saveDevtoolsCapture(
  file: DevtoolsCaptureFile,
  kind: 'trace' | 'heap',
  upload: DevtoolsArtifactUpload | null,
  fsImpl: FsLike = fs.promises,
): Promise<string[]> {
  const label = kind === 'trace' ? 'Trace file' : 'Heap snapshot file';
  let size: number;
  try {
    size = (await fsImpl.stat(file.path)).size;
  } catch {
    return [`${label}: it was not found on disk, so it was not saved.`];
  }
  const keep = (why: string) => [
    `${label} (${mb(size)}): ${why} It stays on this computer at ${file.path}; open it in ${HOW_TO_OPEN[kind]}.`,
  ];
  if (size > DEVTOOLS_ARTIFACT_MAX_BYTES) {
    return keep(
      `over the ${mb(DEVTOOLS_ARTIFACT_MAX_BYTES)} session artifact limit, so it was not uploaded.`,
    );
  }
  if (!upload) return keep('this session cannot store artifacts here.');
  try {
    const body = await fsImpl.readFile(file.path);
    const saved = await upload({ filename: file.filename, contentType: file.contentType, body });
    await fsImpl.unlink(file.path).catch(() => {});
    return [
      `${label}: saved to the session's Artifacts panel as ${file.filename} (${mb(size)}, artifact ${saved.id}, not opened). The human can open it in ${HOW_TO_OPEN[kind]}.`,
    ];
  } catch (err) {
    return keep(`the upload failed (${(err as Error)?.message ?? err}).`);
  }
}

/** Remove a capture file that must not be kept (its page was refused). */
export async function discardDevtoolsCapture(
  file: DevtoolsCaptureFile | null | undefined,
  fsImpl: Pick<typeof fs.promises, 'unlink'> = fs.promises,
): Promise<void> {
  if (file) await fsImpl.unlink(file.path).catch(() => {});
}

/** Upload to a cloud Hub's session as the user (desktop-run sessions). */
export function hubArtifactUpload(
  hubUrl: string,
  sessionId: string,
  agentId: string | null,
  fetchHub: typeof remoteHubFetch = remoteHubFetch,
): DevtoolsArtifactUpload {
  return async ({ filename, contentType, body }) => {
    const res = await fetchHub(hubUrl, `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`, {
      method: 'POST',
      body: new Uint8Array(body),
      headers: {
        'content-type': contentType,
        'x-filename': encodeURIComponent(filename),
        ...(agentId ? { 'x-agent-id': agentId } : {}),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `the Hub answered HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
      );
    }
    const json = (await res.json().catch(() => ({}))) as { id?: unknown };
    return { id: typeof json.id === 'string' ? json.id : 'unknown' };
  };
}

/**
 * The worktree file a dev server serves at `url`, when the URL is on
 * loopback and the path exists in the worktree as is or under `public/`
 * (how Vite and most dev servers serve source and static files). Bundled
 * output does not map here; that needs source maps.
 */
export function worktreeFileForUrl(
  url: string,
  root: string | null | undefined,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  if (!root) return null;
  let rel: string;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const loopback = isLoopbackHost(host) || host.endsWith('.localhost');
    if (!loopback || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
    rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (!rel || rel.includes('\0')) return null;
  for (const base of ['', 'public']) {
    const candidate = path.resolve(root, base, rel);
    const inside = path.relative(root, candidate);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    try {
      if (exists(candidate)) return inside;
    } catch {
      // unreadable: not a match
    }
  }
  return null;
}

/** Distinct origins a capture file scan keeps; past this it is incomplete. */
export const CAPTURE_SCAN_MAX_ORIGINS = 20_000;
/**
 * Where a URL starts: a web scheme and two slashes, or two slashes alone
 * (protocol-relative, read as https) at the start of a string or value:
 * after the start of the text, whitespace, `=`, a quote, `(`, `,` or `[`.
 * JSON-escaped slashes included.
 */
const URL_START = /(?:(https?|wss?):|(?<=^|[\s="'(,[]))(?:\\?\/){2}/gi;
/** Characters that end a URL in code and prose (quotes, brackets, separators). */
const URL_DELIMITER = /[\s'"`()<>[\]{},;|^]/;
/** Longest authority read; one longer than this is not judged and fails the scan closed. */
const MAX_AUTHORITY_CHARS = 4096;
const JSON_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };

/**
 * The authority (userinfo, host, port) of a URL starting at `from`, with
 * JSON escapes decoded: it ends where the URL parser ends it (`/ ? # \`), at
 * an unescaped quote (the end of a JSON string), or at the end of the text.
 */
function readAuthority(
  text: string,
  from: number,
): { authority: string; end: 'authority' | 'quote' | 'eof' | 'limit' } {
  let out = '';
  let i = from;
  while (i < text.length) {
    if (out.length >= MAX_AUTHORITY_CHARS) return { authority: out, end: 'limit' };
    let ch = text[i];
    if (ch === '"') return { authority: out, end: 'quote' };
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) return { authority: out, end: 'eof' };
      if (next === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (hex.length < 4) return { authority: out, end: 'eof' };
        ch = String.fromCharCode(parseInt(hex, 16));
        i += 6;
      } else {
        ch = JSON_ESCAPES[next] ?? next;
        i += 2;
      }
    } else {
      i += 1;
    }
    if (ch === '/' || ch === '?' || ch === '#' || ch === '\\')
      return { authority: out, end: 'authority' };
    out += ch;
  }
  return { authority: out, end: 'eof' };
}

/**
 * The one reader of URLs in captured text, used for raw capture files and
 * for every string a summary prints, so both judge the same sites. The whole
 * authority is parsed as the URL parser would (userinfo included:
 * `https://localhost@evil.example.com` names evil.example.com), JSON escapes
 * decoded, protocol-relative `//host` read as https. A URL whose authority
 * cannot be parsed or is too long makes the result incomplete, so a caller
 * with a policy fails closed.
 */
function createOriginScanner() {
  const origins = new Set<string>();
  const state = { complete: true };
  const record = (origin: string) => {
    if (origin === 'null' || origins.has(origin)) return;
    if (origins.size >= CAPTURE_SCAN_MAX_ORIGINS) state.complete = false;
    else origins.add(origin);
  };
  const originOf = (scheme: string, authority: string): string | null => {
    try {
      return new URL(`${scheme}://${authority}/`).origin;
    } catch {
      return null;
    }
  };
  /** Scan `text`; returns where the unread tail starts (a URL may continue past the end). */
  const scan = (text: string, final: boolean): number => {
    const boundary = final ? text.length : Math.max(0, text.length - 300);
    for (const m of text.matchAll(URL_START)) {
      if (!final && m.index >= boundary) return m.index;
      const { authority, end } = readAuthority(text, m.index + m[0].length);
      if (end === 'eof' && !final) return m.index;
      if (end === 'limit') {
        state.complete = false;
        continue;
      }
      // `// a comment`: two slashes followed by a space name no host.
      if (!authority || /^\s/.test(authority)) continue;
      const scheme = m[1] ? m[1].toLowerCase() : 'https';
      // Where a host ends depends on how the text is read, so every
      // plausible reading is judged, never just one: the whole authority as
      // the URL parser reads it (`localhost@evil.example.com` names
      // evil.example.com), the part before whitespace (prose), and the part
      // before a code or prose delimiter (`fetch('https://x')`,
      // `(https://x)`), and the host after any userinfo ended at such a
      // delimiter. Each reading that parses is recorded, which can only
      // make a policy stricter; none parsing fails the scan closed.
      const afterUserinfo = authority.slice(authority.lastIndexOf('@') + 1);
      const readings = new Set([
        authority,
        authority.split(/\s/)[0],
        authority.split(URL_DELIMITER)[0],
        // The host the URL parser picks after userinfo, ended the same way.
        afterUserinfo.split(URL_DELIMITER)[0],
      ]);
      let parsed = false;
      for (const reading of readings) {
        if (!reading) continue;
        const origin = originOf(scheme, reading);
        if (origin) {
          record(origin);
          parsed = true;
        }
      }
      if (!parsed) state.complete = false;
    }
    return boundary;
  };
  return { origins, state, scan };
}

/** Every web origin a piece of text names (see createOriginScanner). */
export function originsInText(text: string): { origins: Set<string>; complete: boolean } {
  const scanner = createOriginScanner();
  scanner.scan(text, true);
  return { origins: scanner.origins, complete: scanner.state.complete };
}

/** Every web origin a capture file names, read in chunks (a URL split across two chunks is still found). */
export async function captureFileOrigins(
  filePath: string,
  open: (p: string) => AsyncIterable<string | Buffer> = (p) =>
    fs.createReadStream(p, { encoding: 'utf8', highWaterMark: 1024 * 1024 }),
): Promise<{ origins: Set<string>; complete: boolean }> {
  const scanner = createOriginScanner();
  let carry = '';
  try {
    for await (const chunk of open(filePath)) {
      const text = carry + String(chunk);
      carry = text.slice(scanner.scan(text, false));
    }
    scanner.scan(carry, true);
  } catch {
    scanner.state.complete = false;
  }
  return { origins: scanner.origins, complete: scanner.state.complete };
}
