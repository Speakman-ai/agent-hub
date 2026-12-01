/**
 * Onboard body for opening a local folder as a project without running the AI
 * analysis step: one dev agent, the folder as cwd, and work-in-place sessions.
 * A fresh desktop install has no AI account yet, so analysis cannot run.
 */
export function buildOpenFolderOnboardBody(args: {
  projectId: string;
  name: string;
  path: string;
  color: string;
  engine?: string | null;
}) {
  const projectId = args.projectId.trim();
  const name = args.name.trim() || projectId;
  return {
    project: {
      id: projectId,
      name,
      cwd: args.path.trim(),
      color: args.color,
      workInPlace: true,
    },
    agents: [
      {
        id: `${projectId}-dev`,
        name: `${name} Dev`,
        engine: args.engine || 'claude-code',
        systemPrompt: `You work on ${name}, a local folder the user opened. Edit files in place.`,
      },
    ],
  };
}
