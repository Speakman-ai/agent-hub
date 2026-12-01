/**
 * Optional setup steps for a project opened from a local folder, run later
 * from project settings instead of up front in the Open Project wizard.
 */

/** Project PATCH that links the GitHub repo `/github/detect-repo` found, or null. */
export function githubPatchFromDetect(detect: any): { githubRepo: string; repoUrl: string } | null {
  const owner = typeof detect?.owner === 'string' ? detect.owner.trim() : '';
  const repo = typeof detect?.repo === 'string' ? detect.repo.trim() : '';
  if (!detect?.hasRemote || !owner || !repo) return null;
  return { githubRepo: `${owner}/${repo}`, repoUrl: `https://github.com/${owner}/${repo}.git` };
}

/**
 * Hub workspace context files the analysis may write. CLAUDE.md is left out
 * on purpose: it lives in the user's folder, which Analyze must not edit.
 */
export const ANALYSIS_CONTEXT_FILES = [
  'AGENTS.md',
  'SOUL.md',
  'USER.md',
  'TOOLS.md',
  'MEMORY.md',
  'IDENTITY.md',
];

/** What applying an analysis result changes on an existing project. */
export function analysisApplyPlan(result: any): {
  commands: Record<string, string> | null;
  contextFiles: Array<{ filename: string; content: string }>;
} {
  const commands: Record<string, string> = {};
  for (const key of ['install', 'build', 'test', 'lint']) {
    const value = result?.commands?.[key];
    if (typeof value === 'string' && value.trim()) commands[key] = value.trim();
  }
  const files =
    result?.contextFiles && typeof result.contextFiles === 'object' ? result.contextFiles : {};
  const contextFiles = ANALYSIS_CONTEXT_FILES.filter(
    (filename) => typeof files[filename] === 'string' && files[filename].trim(),
  ).map((filename) => ({ filename, content: files[filename] as string }));
  return { commands: Object.keys(commands).length ? commands : null, contextFiles };
}
