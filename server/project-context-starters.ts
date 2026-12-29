/**
 * Starter context files written into a project's data dir the first time it
 * has agents (`ensureContextFiles` in project-model.ts). Users edit them
 * afterwards; existing files are never overwritten.
 */

/** Keeps the app testable as it grows. For projects that may have neither file yet. */
export const TESTABLE_FEATURE_RULE =
  'With each user-facing feature, add the seed data needed to test it, and an entry in the feature map (`.agent-hub/features.yaml`) that says how to reach it. Create the seed script or the feature map when the project has none yet.';

/** How the seeded QA agent fits next to the dev agents, for AGENTS.md / SOUL.md. */
function qaAgentSection(projectName: string): string {
  return `## QA agent

${projectName} QA (role \`qa\`) is seeded with the project. When Finalize QA is on, it tests each change before it is pushed: it drafts cases from the card and the diff, runs them in a disposable copy of the app at that commit, and records a screenshot and a verdict per case. The **QA** page shows what it tested.

- It is read-only on code: no worktree, no commits, no Finalize.
- A failing case goes back to the session that made the change, as a fix turn.
- It works on its own. Nobody chats with it, and autonomous dispatch and background agents never pick it.

## Testable features

${TESTABLE_FEATURE_RULE}
`;
}

export function buildStarterContextFiles(projectName: string): Record<string, string> {
  return {
    'AGENTS.md': `# AGENTS.md - ${projectName}\n\nThis folder is home. Treat it that way.\n\n## Session Startup\n\n1. Read \`SOUL.md\` — this is who you are\n2. Read \`USER.md\` — this is who you're helping\n3. Read \`memory/YYYY-MM-DD.md\` (today + yesterday) for recent context\n4. If in a main session: Also read \`MEMORY.md\`\n\n${qaAgentSection(projectName)}`,
    'SOUL.md': `# SOUL.md - ${projectName}\n\n## Identity\n\nDescribe what this project is, its architecture, and its principles here.\n\n## Quality\n\nWhen Finalize QA is on, the project's QA agent tests each change in a running copy of the app before it is pushed, and what fails goes back to the session that made the change.\n`,
    'USER.md': `# USER.md\n\n- **Name**: (your name)\n- **Timezone**: (your timezone)\n- **GitHub**: (your handle)\n\nAdd preferences and context about yourself here.\n`,
    'TOOLS.md': `# TOOLS.md - ${projectName}\n\nDocument project-specific tools, CLI commands, deployment steps, and integrations here.\n`,
    'MEMORY.md': `# MEMORY.md - ${projectName}\n\nLong-term memory for key decisions, preferences, and known issues.\n`,
  };
}
