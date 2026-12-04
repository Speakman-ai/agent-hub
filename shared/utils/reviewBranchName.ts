/**
 * Branch names a person may ask an on-demand review to compare against.
 * Kept import-free so the desktop runner protocol and Electron can use it.
 */

/** Longest branch name a review may be asked to compare against. */
export const REVIEW_BRANCH_NAME_MAX = 200;

/**
 * Why `name` cannot be a branch to review against, or null when it can. The
 * rules are git's `check-ref-format` for a branch, plus no leading dash so
 * the name can never read as an option.
 */
export function reviewBranchNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !name) return 'Enter a branch name.';
  if (name.length > REVIEW_BRANCH_NAME_MAX) return 'That branch name is too long.';
  const bad = `"${name}" is not a valid branch name.`;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f)
      return 'A branch name cannot contain spaces or control characters.';
  }
  if (/[~^:?*[\\]/.test(name)) return bad;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return bad;
  if (name.endsWith('.') || name.includes('..') || name.includes('//')) return bad;
  if (name.includes('@{') || name === '@' || name === 'HEAD') return bad;
  for (const part of name.split('/')) {
    if (part.startsWith('.') || part.endsWith('.lock')) return bad;
  }
  return null;
}

export function isReviewBranchName(name: unknown): name is string {
  return reviewBranchNameProblem(name) === null;
}
