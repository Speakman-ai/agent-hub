/**
 * Model vs installed-CLI version gate.
 *
 * A model can need a newer engine CLI than the one installed on the Hub host.
 * Claude Code then fails every turn with a 400 ("Claude Code 2.1.281 does not
 * support this model; version 2.1.290 or newer is required"), and because the
 * CLI first tries to compact, the text starts with "Prompt is too long" and
 * reads like a context overflow. This module:
 *
 *   - knows minimum CLI versions per model (a static table, plus whatever the
 *     CLI itself reported in an earlier error, learned at runtime);
 *   - checks a model against the installed CLI before the model is saved on a
 *     session and before a turn spawns;
 *   - recognizes the CLI's own version error and rewrites it into one message
 *     naming both versions and the update step.
 */
import config from './config.js';
import { parseCliVersionRequirement, type CliVersionRequirement } from './cli-version-error.js';
import { forgetEngineCliVersion, probeEngineCliVersion } from './engine-cli-version-probe.js';

/** Minimum CLI version a model needs, per engine. */
export const MODEL_MIN_CLI_VERSIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'claude-code': {
    'claude-fable-5-2': '2.1.290',
  },
};

const learnedMinVersions = new Map<string, string>();
const learnedKey = (engine: string, model: string) => `${engine}\u0000${model}`;

const ENGINE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'codex-cli': 'Codex CLI',
  'cursor-agent': 'Cursor Agent',
  'grok-cli': 'Grok CLI',
  'muse-code': 'Muse Code',
  'gemini-cli': 'Gemini CLI',
};

const UPDATE_STEPS: Record<string, string> = {
  'claude-code': 'run `claude update` on the Hub host',
};

export function engineCliLabel(engine: string): string {
  return ENGINE_LABELS[engine] ?? engine;
}

/** Negative when a < b, 0 when equal, positive when a > b. Missing parts count as 0. */
export function compareCliVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Highest known minimum CLI version for this engine/model, or null. */
export function minCliVersionFor(
  engine: string | null | undefined,
  model: string | null | undefined,
): string | null {
  if (!engine || !model) return null;
  const known = MODEL_MIN_CLI_VERSIONS[engine]?.[model] ?? null;
  const learned = learnedMinVersions.get(learnedKey(engine, model)) ?? null;
  if (known && learned) return compareCliVersions(known, learned) >= 0 ? known : learned;
  return known ?? learned;
}

/** Remember a minimum the CLI reported, so the next turn is refused before spawn. */
export function recordLearnedMinCliVersion(engine: string, model: string, version: string): void {
  const key = learnedKey(engine, model);
  const prev = learnedMinVersions.get(key);
  if (!prev || compareCliVersions(version, prev) > 0) learnedMinVersions.set(key, version);
}

export function resetLearnedMinCliVersionsForTests(): void {
  learnedMinVersions.clear();
}

export function buildCliVersionMessage(args: {
  engine: string;
  model: string | null | undefined;
  installedVersion: string;
  requiredVersion: string;
}): string {
  const label = engineCliLabel(args.engine);
  const step = UPDATE_STEPS[args.engine] ?? `update the ${label} CLI on the Hub host`;
  const model = args.model ? `the model ${args.model}` : 'this model';
  return (
    `${label} ${args.installedVersion} can't run ${model}: it needs ${label} ` +
    `${args.requiredVersion} or newer. To fix it, ${step}, or pick another model.`
  );
}

/**
 * Turn the CLI's version error into the Hub's message and learn the minimum.
 * Returns null when `errorText` is not a CLI-version error.
 */
export function explainCliVersionError(args: {
  engine: string;
  model: string | null | undefined;
  bin?: string | null;
  errorText: string | null | undefined;
}): string | null {
  const req = parseCliVersionRequirement(args.errorText);
  if (!req) return null;
  if (args.model) recordLearnedMinCliVersion(args.engine, args.model, req.requiredVersion);
  // The cached version (if any) said this model was fine; read it again next time.
  if (args.bin) forgetEngineCliVersion(args.bin);
  return buildCliVersionMessage({ engine: args.engine, model: args.model, ...req });
}

export function engineBinFor(engine: string): string | null {
  const c = config as unknown as Record<string, unknown>;
  const key: Record<string, string> = {
    'claude-code': 'claudeBin',
    'codex-cli': 'codexBin',
    'cursor-agent': 'cursorBin',
    'grok-cli': 'grokBin',
    'muse-code': 'museBin',
    'gemini-cli': 'geminiBin',
  };
  const v = key[engine] ? c[key[engine]] : null;
  return typeof v === 'string' && v ? v : null;
}

export interface CliVersionRefusal extends CliVersionRequirement {
  message: string;
}

/**
 * Refusal when the installed CLI is older than the model needs; null when the
 * model has no known minimum, the version cannot be read, or it is new enough.
 */
export async function checkModelCliSupport(args: {
  engine: string;
  model: string | null | undefined;
  bin?: string | null;
}): Promise<CliVersionRefusal | null> {
  const requiredVersion = minCliVersionFor(args.engine, args.model);
  if (!requiredVersion) return null;
  const bin = args.bin ?? engineBinFor(args.engine);
  if (!bin) return null;
  let installedVersion: string | null = null;
  try {
    installedVersion = await probeEngineCliVersion(bin);
  } catch {
    installedVersion = null;
  }
  if (!installedVersion || compareCliVersions(installedVersion, requiredVersion) >= 0) return null;
  return {
    installedVersion,
    requiredVersion,
    message: buildCliVersionMessage({
      engine: args.engine,
      model: args.model,
      installedVersion,
      requiredVersion,
    }),
  };
}

export { isCliVersionError, parseCliVersionRequirement } from './cli-version-error.js';
export type { CliVersionRequirement } from './cli-version-error.js';
