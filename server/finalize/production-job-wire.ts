/**
 * What the Hub and the runner agents say to each other about production apps.
 *
 *   - `production_build`: a CI runner builds the images of one commit and uploads
 *     them as one archive. Nothing is built on a production host.
 *   - `production_app`: the production host an app was placed on starts it.
 *   - Every few seconds a production host reports what runs on it, and is told what
 *     should not.
 *
 * Shared by the Hub and the agent bundle: no Hub imports.
 */
import type { ProductionAppPlan, ProductionAppTarget } from '../preview/production-app-plan.js';

export interface ProductionBuildSpec {
  instanceId: string;
  /** Repo-relative. */
  composeFile: string;
  target: ProductionAppTarget;
  /** Presigned, for one upload of the archive. */
  uploadUrl: string;
}

export interface ProductionStartSpec {
  instanceId: string;
  plan: ProductionAppPlan;
  /** Presigned download of the archive. */
  archiveUrl: string;
  /** Its port on the machine, for the edge. */
  edgePort?: number;
  /**
   * An address of the app, of the environment's `health` block. The host asks the app for
   * it directly, as the edge would pass such a request on.
   */
  checkUrl?: string;
}

export type ProductionJobResult =
  | { status: 'built'; plan: ProductionAppPlan }
  | { status: 'started' }
  /**
   * `appFault`: trying again gives the same answer. `migration`: how that of the plan
   * went, when it was reached. `uncleared`: its containers could not be removed, so some
   * may still run.
   */
  | {
      status: 'failed';
      detail: string;
      appFault: boolean;
      migration?: 'done' | 'failed';
      uncleared?: true;
    };

/**
 * An app on a production host.
 *
 *   - `starting`: not answered yet, or a container is being restarted.
 *   - `running`: every container is up and the health path answers.
 *   - `unhealthy`: up, but the health path has not answered for a while. It can recover.
 *   - `crashed`: a container kept ending. It is not started again.
 */
export const APP_STATUSES = ['starting', 'running', 'unhealthy', 'crashed'] as const;
export type ProductionAppStatus = (typeof APP_STATUSES)[number];

export interface ProductionAppReport {
  instanceId: string;
  status: ProductionAppStatus;
  detail: string | null;
  /** Where the app answers, on the host's own container network. */
  address: { host: string; port: number } | null;
  /** Where the edge reaches it, on the host's address in the VPC. */
  edge?: { host: string; port: number } | null;
  /** Recent ones: a container that ran for a while counts from 0 again. */
  restarts: number;
  /**
   * All restarts of the app's containers since this time, when the agent began to count.
   * Never smaller than before for the same `since`.
   */
  restarted?: { since: number; total: number };
  /** Still `running`, but the health path did not answer this time. */
  silent?: true;
  /** The answer to `checkUrl` while the app is `running`. Any status counts as an answer. */
  check?: { status: number | null; error: string | null };
  /** The end of the containers' output, sent when the app is not well. */
  logs?: string;
}

/** What all containers of an app use together. */
export interface ProductionAppUsage {
  instanceId: string;
  /** Cores. */
  cpus: number;
  memoryMib: number;
  /** What its containers wrote, without their images. Null when it was not measured now. */
  diskMib: number | null;
}

export interface ProductionOutputLine {
  /** When it was printed, as Docker says it: `2026-12-30T14:05:09.123456789Z`. */
  at: string;
  stream: 'stdout' | 'stderr';
  text: string;
}

/**
 * New output of one container. The Hub answers with the time of the last line it has,
 * and the host goes on from there. An agent that was started again asks for it first,
 * with no lines.
 */
export interface ProductionOutputBatch {
  instanceId: string;
  service: string;
  lines: ProductionOutputLine[];
  /** There was more before these lines than one batch holds. */
  cut: boolean;
}

/** Lines of one container in one batch, and their characters. */
export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_CHARS = 512 * 1024;
/** Docker stores longer lines in pieces of this many bytes, each with a time of its own. */
export const DOCKER_PIECE_BYTES = 16 * 1024;

/**
 * A line as it is, or a note in its place when it is longer than one piece. Never a part
 * of it: half a secret is not recognized as one, so nothing may be cut before secrets
 * are masked.
 */
export const wholeLineOrNote = (text: string): string =>
  Buffer.byteLength(text) > DOCKER_PIECE_BYTES ? '(A line longer than 16 KB was left out.)' : text;
export const OUTPUT_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z$/;

/** Kept logs of one app, on the wire and in the database. */
export const MAX_APP_LOG_CHARS = 64 * 1024;

/** The end of an output, from the beginning of a line, for the same reason. */
export function lastWholeLines(text: string, maxChars = MAX_APP_LOG_CHARS): string {
  if (text.length <= maxChars) return text;
  const end = text.slice(-maxChars);
  // The cut may have been right at the end of a line.
  if (text[text.length - maxChars - 1] === '\n') return end;
  const next = end.indexOf('\n');
  return next < 0 ? '' : end.slice(next + 1);
}

/** The name the image of a service has in the archive and on the host. */
export function productionImageTag(instanceId: string, serviceIndex: number): string {
  return `agent-hub-app/${instanceId.toLowerCase()}:${serviceIndex}`;
}

/** S3 takes no more in one upload. */
export const MAX_ARCHIVE_BYTES = 5 * 1024 ** 3;
