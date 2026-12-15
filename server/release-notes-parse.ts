export type ParsedLogLine = {
  subject: string;
  hash: string;
  category: string;
};

const CATEGORIES = [
  { key: 'feat', title: 'Features' },
  { key: 'fix', title: 'Bug Fixes' },
  { key: 'perf', title: 'Performance' },
  { key: 'refactor', title: 'Refactors' },
  { key: 'docs', title: 'Documentation' },
  { key: 'test', title: 'Tests' },
  { key: 'build', title: 'Build' },
  { key: 'ci', title: 'CI' },
  { key: 'chore', title: 'Chores' },
] as const;

const CATEGORY_KEYS = new Set(CATEGORIES.map((c) => c.key));

/**
 * Where unprefixed commits render. Merged PR titles mostly carry no
 * conventional prefix, so they are the bulk of what users get and belong next
 * to features and fixes, not after the chores.
 */
const OTHER_AFTER = 'perf';

/** The version-bump commit the release workflow makes before it writes the notes. */
export function isReleaseCommit(subject: string): boolean {
  return /^chore\(release\)!?:/i.test(subject.trim());
}

/** Parse `git log --pretty='- %s (%h)'` lines into structured commits. */
export function parseLogLine(line: string): ParsedLogLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^-\s+(.+?)\s+\(([0-9a-f]{6,40})\)\s*$/i);
  if (!m) return null;
  const subject = m[1];
  const hash = m[2];
  const cc = subject.match(/^([a-z]+)(\([^)]+\))?(!)?:\s*(.+)$/);
  let category = 'other';
  if (cc && CATEGORY_KEYS.has(cc[1].toLowerCase() as (typeof CATEGORIES)[number]['key'])) {
    category = cc[1].toLowerCase();
  }
  return { subject, hash, category };
}

export function groupCommits(commits: ParsedLogLine[]): Map<string, ParsedLogLine[]> {
  const groups = new Map<string, ParsedLogLine[]>();
  for (const c of commits) {
    if (!groups.has(c.category)) groups.set(c.category, []);
    groups.get(c.category)!.push(c);
  }
  return groups;
}

export function renderReleaseNotes(opts: {
  version: string;
  previous: string | null;
  commits: ParsedLogLine[];
  repo?: string | null;
}): string {
  const { version, previous, repo } = opts;
  const commits = opts.commits.filter((c) => !isReleaseCommit(c.subject));
  const lines: string[] = [];
  lines.push(`## ${version}`);
  lines.push('');
  if (commits.length === 0) {
    lines.push('_No user-visible changes since the previous release._');
    lines.push('');
  } else {
    const grouped = groupCommits(commits);
    const section = (title: string, items: ParsedLogLine[] | undefined) => {
      if (!items || items.length === 0) return;
      lines.push(`### ${title}`);
      lines.push('');
      for (const c of items) {
        lines.push(`- ${c.subject} (\`${c.hash}\`)`);
      }
      lines.push('');
    };
    for (const { key, title } of CATEGORIES) {
      section(title, grouped.get(key));
      if (key === OTHER_AFTER) section('Other', grouped.get('other'));
    }
  }
  if (previous && repo) {
    lines.push(`**Full Changelog**: https://github.com/${repo}/compare/${previous}...${version}`);
    lines.push('');
  } else if (previous) {
    lines.push(`**Previous release**: ${previous}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i += 1;
      }
    }
  }
  return out;
}
