/**
 * Where the test data of a project's QA environment comes from, as far as the
 * Hub knows, and what to tell whoever has to add some. Pure.
 *
 * With a `preview:` stack or a seed command the data comes from files in the
 * repository, so the session agent can add to it. A dev server without a seed
 * command has nowhere to put it, and setting one follows
 * `dev-server-command-policy.ts`: an Admin in project settings, except on a
 * local install, where an agent may use the setup route.
 */
import type { PreviewConfig } from '../deploy/deploy-preview-config.js';

export type QaTestDataSource =
  | { kind: 'preview'; compose: string; steps: ReadonlyArray<{ name: string; run: string }> }
  /** `agentMaySet`: whether an agent may change the seed command itself. */
  | { kind: 'seed_command'; command: string; cwd: string | null; agentMaySet: boolean }
  | { kind: 'no_seed_command'; agentMaySet: boolean };

export function qaTestDataSource(input: {
  /** Null when the environment is not a `preview:` stack. */
  preview: Pick<PreviewConfig, 'compose' | 'steps'> | null;
  /** Raw `prEnv.devServer`. */
  devServer: unknown;
  localInstall: boolean;
}): QaTestDataSource {
  const { preview, localInstall: agentMaySet } = input;
  if (preview) return { kind: 'preview', compose: preview.compose, steps: preview.steps };
  const config = (input.devServer ?? {}) as { seedCommand?: unknown; cwd?: unknown };
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const command = text(config.seedCommand);
  return command
    ? { kind: 'seed_command', command, cwd: text(config.cwd) || null, agentMaySet }
    : { kind: 'no_seed_command', agentMaySet };
}

export function agentCanAddTestData(source: QaTestDataSource): boolean {
  return source.kind !== 'no_seed_command' || source.agentMaySet;
}

/** What a person has to set up before test data can be added, or null. */
export function testDataSetupForPerson(source: QaTestDataSource): string | null {
  return agentCanAddTestData(source)
    ? null
    : 'The agent was not asked to add it: this project\'s dev server has no seed command, and only an Admin can set one. Set "Seed command" in the project\'s dev server settings to a command that loads this data, then run Finalize again.';
}

const RUN_CHARS = 300;
const MAX_STEPS = 12;
/** A command on one quoted line. */
const quoted = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return `> ${line.length > RUN_CHARS ? `${line.slice(0, RUN_CHARS)}…` : line}`;
};

const AFTER_RESTORE =
  'If the data starts from a restored snapshot or dump, do not edit that file. Add the records in a step that runs after the restore, and after the migrations when they run later. If there is no such step yet, add one.';

const setSeedCommand = (projectId: string) =>
  `Read the current settings with \`ah-api.sh GET /api/projects/${projectId}\` (\`prEnv.devServer\`), then send that whole object back with \`seedCommand\` in it: \`ah-api.sh POST /api/projects/${projectId}/dev-server/setup-apply -d '{"devServer":{...}}'\`. Fields you leave out are removed.`;

/** Tells the session agent where to add the data. */
export function describeTestDataSource(source: QaTestDataSource, projectId: string): string[] {
  switch (source.kind) {
    case 'preview': {
      const { steps } = source;
      const more = steps.length - MAX_STEPS;
      return [
        `Where the data comes from: the environment is the \`preview:\` stack of the project, with compose file \`${source.compose}\`.`,
        ...(steps.length > 0
          ? [
              'These steps run in order once the containers are up:',
              ...steps.slice(0, MAX_STEPS).map((s) => quoted(`${s.name}: ${s.run}`)),
              ...(more > 0 ? [`(and ${more} more)`] : []),
              "Data can also be loaded by a service in the compose file or by the app's own entrypoint. Follow the scripts from there to the one that writes records, and extend that one.",
            ]
          : [
              "It has no steps of its own, so look at the services in the compose file and at the app's entrypoint. Follow the scripts from there to the one that writes records, and extend that one.",
            ]),
        'Prefer a script that already runs over a new `preview:` step: the project can keep its `preview:` settings in Agent Hub, and `.agent-hub/deploy.yaml` is not read then.',
        AFTER_RESTORE,
      ];
    }
    case 'seed_command':
      return [
        `Where the data comes from: this seed command, run ${source.cwd ? `in \`${source.cwd}\` ` : ''}on a fresh checkout after the build and before the app starts:`,
        quoted(source.command),
        source.agentMaySet
          ? `Change what it runs rather than the command. If the command itself has to change, commit the script first. ${setSeedCommand(projectId)}`
          : 'Change what it runs. The command itself is a project setting that only an Admin can change; if it has to change, say so and to what, and end your turn.',
        AFTER_RESTORE,
      ];
    case 'no_seed_command':
      return [
        'Where the data comes from: the dev server of this project has no seed command, so nothing is known to load test data. Check first whether its build or start command already does, and extend that.',
        `Otherwise add a script that fills an empty database, using the project's own models or factories, and commit it. It runs on a fresh checkout after the build and before the app starts, so it must start the database it needs and run the migrations. Then set it as the seed command. ${setSeedCommand(projectId)}`,
        AFTER_RESTORE,
      ];
  }
}
