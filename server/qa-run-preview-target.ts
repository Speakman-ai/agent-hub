/**
 * What the `preview` tool drives in a chat session, resolved in one place for
 * drive ops and inspection reads so both are pinned to the same origin:
 *   - normally the session's own dev preview;
 *   - in a QA run whose target is a session preview, that session's preview;
 *   - in a QA run bound to a Finalize QA environment, that environment.
 *
 * An environment is presented to the preview tool as a runtime, so the origin
 * pin is the same code as for a dev preview. Its address comes from the
 * environment service each time. A run bound to an environment never falls back
 * to another target: once the environment is gone every op says so.
 */
import { currentDbHandle, withDbHandle, type DbHandle } from './db.js';
import { finalizeQaEnvironments } from './finalize/qa-environment-setup.js';
import type { QaEnvironmentService } from './finalize/qa-environment.js';
import type { BrowserReActStepOutcome } from './browser-tools.js';
import { upstreamUrl } from './preview/pr-environment-runner-runtime.js';
import {
  resolvePreviewDriveOrigin,
  resolvePreviewReactRuntime,
  runPreviewReActStep,
  type PreviewReActActionInput,
  type PreviewReActDeps,
  type PreviewRuntimeForReact,
} from './preview/preview-react.js';
import type { QaTypedLogin } from './qa-environments.js';
import { noteTypedText } from './qa-run-credentials.js';
import { qaRunPreviewOwnerSessionId } from './qa-run-kickoff.js';
import type { Stmts } from './types.js';

/**
 * The database each environment run was launched in, by run id and session id.
 * The active org can change while a run is going, and its run row, messages
 * and environment stay where they were created. Runs of an earlier process are
 * not listed; boot ends those.
 */
const runDbs = new Map<string, DbHandle>();

export function bindQaEnvironmentRun(runId: string, sessionId: string, handle: DbHandle): void {
  runDbs.set(runId, handle);
  runDbs.set(sessionId, handle);
}

export function unbindQaEnvironmentRun(runId: string, sessionId: string | null): void {
  runDbs.delete(runId);
  if (sessionId) runDbs.delete(sessionId);
}

/** The database of an environment run (by run or session id), else the active one. */
export function qaEnvironmentRunDb(id: string): DbHandle {
  return runDbs.get(id) ?? currentDbHandle();
}

/** Whether this process launched the run and has not seen it end. */
export function isQaEnvironmentRunBound(runId: string): boolean {
  return runDbs.has(runId);
}

type EnvironmentReader = Pick<QaEnvironmentService, 'get' | 'status' | 'upstream' | 'logs'>;

/** Why the environment cannot be tested right now, or null when it is ready. */
export function qaEnvironmentGoneReason(
  service: Pick<QaEnvironmentService, 'get' | 'upstream'>,
  id: string,
  now = Date.now(),
): string | null {
  const env = service.get(id);
  if (!env) return 'The QA environment no longer exists.';
  if (now >= env.deadlineAt) return 'The QA environment is past its deadline.';
  if (service.upstream(id)) return null;
  const detail = env.detail ? ` ${env.detail}` : '';
  switch (env.status) {
    case 'stopped':
      return `The QA environment was stopped.${detail}`;
    case 'lost':
      return `The QA environment was lost.${detail}`;
    case 'failed':
      return `The QA environment failed to start.${detail}`;
    default:
      return 'The QA environment is not ready.';
  }
}

/** A Finalize QA environment in the shape the preview tool reads previews in. */
export function qaEnvironmentPreviewRuntime(
  service: Pick<QaEnvironmentService, 'get' | 'upstream' | 'logs'>,
  id: string,
): PreviewRuntimeForReact {
  const url = () => {
    const upstream = service.upstream(id);
    return upstream ? upstreamUrl(upstream) : '';
  };
  return {
    getActiveBySessionId: () => {
      const env = service.get(id);
      if (!env) return null;
      const readyAt = new Date(env.readyAt ?? env.createdAt).toISOString();
      return {
        id,
        status: env.status,
        url: url(),
        port: service.upstream(id)?.port ?? 0,
        started_at: readyAt,
        last_active_at: readyAt,
        ports: env.ports,
      };
    },
    getLogTail: () => service.logs(id),
    // Environments end at their deadline or with their run, never for being idle.
    touchPreview: () => {},
    serverReachableUrlForPort: url,
  };
}

export type SessionPreviewTarget =
  | {
      kind: 'session';
      runtime: PreviewRuntimeForReact | null;
      /** Session whose preview is driven; another session's in a borrowing QA run. */
      ownerSessionId: string;
      borrowed: boolean;
    }
  | {
      kind: 'environment';
      runtime: PreviewRuntimeForReact;
      /** The environment id. No person views it, so there is no page to follow. */
      ownerSessionId: string;
      /** Ask the runner, then say why the environment is gone (null when it is ready). */
      goneReason: () => Promise<string | null>;
    };

/** The Finalize QA environment `sessionId`'s QA run is bound to, if any. */
export function qaRunEnvironmentId(
  stmts: Pick<Stmts, 'getQaRunBySession'>,
  sessionId: string,
): string | null {
  const own = runDbs.get(sessionId)?.stmts ?? stmts;
  return own.getQaRunBySession.get(sessionId)?.finalize_environment_id ?? null;
}

export function resolveSessionPreviewTarget(args: {
  stmts: Pick<Stmts, 'getQaRunBySession' | 'getQaRunPreviewSessionBySession'>;
  sessionId: string;
  runtimes: ReadonlyArray<PreviewRuntimeForReact | null | undefined>;
  environments?: () => EnvironmentReader;
}): SessionPreviewTarget {
  const environmentId = qaRunEnvironmentId(args.stmts, args.sessionId);
  if (environmentId) {
    const service = withDbHandle(
      qaEnvironmentRunDb(args.sessionId),
      args.environments ?? finalizeQaEnvironments,
    );
    return {
      kind: 'environment',
      runtime: qaEnvironmentPreviewRuntime(service, environmentId),
      ownerSessionId: environmentId,
      goneReason: async () => {
        await service.status(environmentId);
        return qaEnvironmentGoneReason(service, environmentId);
      },
    };
  }
  // A QA run session can drive the preview of the session hosting its target.
  const borrowedFrom = qaRunPreviewOwnerSessionId(args.stmts, args.sessionId);
  const ownerSessionId = borrowedFrom ?? args.sessionId;
  return {
    kind: 'session',
    runtime: resolvePreviewReactRuntime(ownerSessionId, args.runtimes),
    ownerSessionId,
    borrowed: borrowedFrom !== null,
  };
}

export function qaEnvironmentGoneMarkdown(reason: string): string {
  return [
    '## Preview: the environment under test is gone',
    '',
    `${reason} It cannot be started again from here.`,
    '',
    `Record \`blocked\` for every case that has no result yet, with this reason in \`--actual\`: "${reason}". Do not test any other URL: nothing else runs this commit.`,
  ].join('\n');
}

function refusal(markdown: string, hostDetail: string, summary: string): BrowserReActStepOutcome {
  return { markdown, hostExit: 2, hostDetail, ui: { summary, errorLine: summary } };
}

/**
 * Run one `preview` action against an environment. `start` is refused, and an
 * environment that is gone is reported as such, including when it went away
 * under the op. Its saved log stays readable. `typedLogins`: the accounts whose
 * password is in the text to type.
 */
export async function runEnvironmentPreviewStep(
  sessionId: string,
  input: PreviewReActActionInput,
  target: Extract<SessionPreviewTarget, { kind: 'environment' }>,
  {
    typedLogins,
    ...deps
  }: Omit<PreviewReActDeps, 'runtime' | 'startPreview' | 'previewOwnerSessionId'> & {
    typedLogins: readonly QaTypedLogin[];
  },
): Promise<BrowserReActStepOutcome> {
  const op = input.op.trim().toLowerCase();
  const gone = (reason: string) =>
    refusal(qaEnvironmentGoneMarkdown(reason), 'environment_gone', reason);
  const before = await target.goneReason();
  if (before && op !== 'logs') return gone(before);
  if (op === 'start') {
    return refusal(
      '## Preview: start refused\n\nThis QA run is bound to an environment that is already running. Drive it with `navigate`, `screenshot`, `click` and `type`.',
      'start_refused',
      'Preview start refused',
    );
  }
  const result = await runPreviewReActStep(sessionId, input, {
    ...deps,
    // The app is not on this machine, so its pages have no business here.
    launchOpts: {
      ...deps.launchOpts,
      hubGuard: {
        allowedOrigin: () => {
          const pin = resolvePreviewDriveOrigin(target.runtime, target.ownerSessionId);
          return pin.ok ? pin.origin : '';
        },
      },
    },
    runtime: target.runtime,
    previewOwnerSessionId: target.ownerSessionId,
  });
  if (op === 'type' && result.hostExit === 0) {
    withDbHandle(qaEnvironmentRunDb(sessionId), () =>
      noteTypedText(sessionId, input.text ?? '', typedLogins),
    );
  }
  if (before) {
    return { ...result, markdown: `${result.markdown}\n\n${qaEnvironmentGoneMarkdown(before)}` };
  }
  if (result.hostExit === 0) return result;
  const after = await target.goneReason();
  return after ? gone(after) : result;
}

/** Tools that would leave the environment or wait for a person. */
const OTHER_SURFACES: ReadonlySet<string> = new Set(['browser', 'chrome', 'computer', 'devtools']);

/**
 * The host's answer to an action that has no place in an unattended run bound
 * to an environment, or null to run the action normally.
 */
export function qaEnvironmentRunAnswer(
  tool: string,
): { markdown: string; hostExit: number; hostDetail: string } | null {
  if (tool === 'approval') {
    return {
      markdown:
        '## Approval: not needed\n\nThe environment under test is disposable, so go ahead with anything done inside it through the `preview` tool. This covers nothing outside it.',
      hostExit: 0,
      hostDetail: 'disposable_environment',
    };
  }
  if (OTHER_SURFACES.has(tool)) {
    return {
      markdown: `## ${tool}: not available in this run\n\nThis QA run is bound to one environment. Use the \`preview\` tool, which drives it. If a case cannot be tested there, mark it \`blocked\` and say why.`,
      hostExit: 2,
      hostDetail: 'environment_run_surface',
    };
  }
  return null;
}
