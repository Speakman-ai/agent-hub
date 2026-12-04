/**
 * When Tab completions stay quiet: files the user ignores, files that look
 * like they hold secrets, very large files, read-only documents, anything
 * that is not a file or an untitled buffer (output, SCM input), and while
 * text is selected.
 */

/** Default for `agentHub.completions.ignore`. */
export const DEFAULT_IGNORE_GLOBS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/*.min.js',
  '**/package-lock.json',
  '**/*.lock',
];

/**
 * Never sent to a model, whatever the ignore list says: env files, keys,
 * certificates and credential stores. Matched against the file name.
 */
const SECRET_NAME_PATTERNS: RegExp[] = [
  /^\.env$/i,
  /^\.env\..+/i,
  /\.env$/i,
  /\.(pem|key|crt|cer|der|p12|pfx|jks|keystore|kdbx|gpg|asc|ppk|tfvars)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|pypirc|netrc|pgpass|git-credentials|htpasswd)$/i,
  /^credentials(\.json)?$/i,
  /^secrets?(\..+)?$/i,
  /^service[-_]account.*\.json$/i,
];

/** Directories whose files are treated as secret wholesale. */
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.docker']);

/** Larger documents are skipped: slow to slice and rarely edited by hand. */
export const MAX_DOCUMENT_CHARS = 1_000_000;

export const COMPLETION_SCHEMES = ['file', 'untitled'] as const;

export function isSecretPath(filePath: string): boolean {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  const name = parts[parts.length - 1] ?? '';
  if (SECRET_NAME_PATTERNS.some((re) => re.test(name))) return true;
  return parts.slice(0, -1).some((dir) => SECRET_DIRS.has(dir.toLowerCase()));
}

function escapeRegex(text: string): string {
  return text.replace(/[.+^$()|[\]\\]/g, '\\$&');
}

/**
 * A glob as VS Code settings write them: `**` spans folders, `*` and `?`
 * stay within one, `{a,b}` is a choice. A glob without a slash matches the
 * file name in any folder, as `files.exclude` does.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim().replace(/\\/g, '/');
  if (!g.includes('/')) g = `**/${g}`;
  let out = '';
  let depth = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        // `**/` matches zero or more folders; a trailing `**` matches the rest.
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      depth++;
      out += '(?:';
    } else if (c === '}' && depth > 0) {
      depth--;
      out += ')';
    } else if (c === ',' && depth > 0) {
      out += '|';
    } else {
      out += escapeRegex(c);
    }
  }
  while (depth-- > 0) out += ')';
  return new RegExp(`^${out}$`, 'i');
}

export function matchesAnyGlob(relativePath: string, globs: readonly string[]): boolean {
  const p = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  return globs.some((glob) => {
    if (!glob.trim()) return false;
    try {
      return globToRegExp(glob).test(p);
    } catch {
      return false;
    }
  });
}

export interface SkipInput {
  scheme: string;
  /** Workspace-relative path, or the absolute path outside the workspace. */
  relativePath: string;
  /**
   * The document's full path (a file's, or the one a named untitled buffer
   * will be saved to). Secret folders above the workspace root count, so a
   * workspace opened on ~/.ssh is still secret.
   */
  fullPath?: string;
  length: number;
  readOnly: boolean;
  selectionEmpty: boolean;
  /** The suggest widget is open (completions must extend its item). */
  suggestWidgetOpen: boolean;
  ignoreGlobs: readonly string[];
}

export type SkipReason =
  | 'scheme'
  | 'secret'
  | 'ignored'
  | 'too-large'
  | 'read-only'
  | 'selection'
  | 'suggest-widget';

export function skipReason(input: SkipInput): SkipReason | null {
  if (!(COMPLETION_SCHEMES as readonly string[]).includes(input.scheme)) return 'scheme';
  // Untitled buffers can carry a path (untitled:/work/.env) before their first save.
  if (isSecretPath(input.relativePath) || (input.fullPath && isSecretPath(input.fullPath))) {
    return 'secret';
  }
  if (matchesAnyGlob(input.relativePath, input.ignoreGlobs)) return 'ignored';
  if (input.length > MAX_DOCUMENT_CHARS) return 'too-large';
  if (input.readOnly) return 'read-only';
  if (!input.selectionEmpty) return 'selection';
  if (input.suggestWidgetOpen) return 'suggest-widget';
  return null;
}
