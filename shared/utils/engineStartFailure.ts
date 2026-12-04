/**
 * Why an engine CLI could not start on a machine, and the one short message a
 * person sees about it. The machine that hit the failure keeps the raw output
 * in its own log; only the class, the engine and a reference id travel to the
 * Hub. Shared by the desktop runner, the Hub and the clients.
 */

export const ENGINE_START_FAILURE_KINDS = [
  'not_installed',
  'broken_install',
  'not_signed_in',
  'failed_to_start',
] as const;
export type EngineStartFailureKind = (typeof ENGINE_START_FAILURE_KINDS)[number];

/** Engines a review can run with on a person's machine, in the order a picker lists them. */
export const MACHINE_REVIEW_ENGINES = [
  'claude-code',
  'codex-cli',
  'cursor-agent',
  'grok-cli',
] as const;
export type MachineReviewEngine = (typeof MACHINE_REVIEW_ENGINES)[number];

export function isMachineReviewEngine(engine: unknown): engine is MachineReviewEngine {
  return (
    typeof engine === 'string' && (MACHINE_REVIEW_ENGINES as readonly string[]).includes(engine)
  );
}

const ENGINE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'codex-cli': 'Codex',
  'cursor-agent': 'Cursor',
  'gemini-cli': 'Gemini',
  'grok-cli': 'Grok',
  'muse-code': 'Muse Code',
};

export function engineLabel(engine: string): string {
  return ENGINE_LABELS[engine] ?? engine;
}

/** What the runner reports about an engine that could not start. */
export interface EngineStartFailure {
  engine: string;
  kind: EngineStartFailureKind;
  /** Reference to the full detail in the machine's desktop app log. */
  ref?: string | null;
  /** Engines that passed the start check on the machine, when it ran one. */
  usableEngines?: string[];
}

export function isEngineStartFailureKind(v: unknown): v is EngineStartFailureKind {
  return typeof v === 'string' && (ENGINE_START_FAILURE_KINDS as readonly string[]).includes(v);
}

/**
 * The one message for an engine that could not start. `purpose` says what was
 * trying to run: a review offers another engine, a session turn points at the
 * session's engine setting.
 */
export function engineStartFailureMessage(args: {
  engine: string;
  kind: EngineStartFailureKind;
  /** The machine's name, or null for "this computer". */
  machine: string | null;
  /** `finalize`: a Finalize review, where the fix is the machine's review engine setting. */
  purpose: 'review' | 'finalize' | 'turn';
  ref?: string | null;
}): string {
  const name = engineLabel(args.engine);
  const where = args.machine ? `on ${args.machine}` : 'on this computer';
  const there = args.machine ? 'on that computer' : 'on this computer';
  const other =
    args.purpose === 'review'
      ? 'or review with another engine'
      : args.purpose === 'finalize'
        ? 'or run Finalize again with another review engine'
        : 'or switch this session to another engine';
  let text: string;
  switch (args.kind) {
    case 'not_installed':
      text = `${name} is not installed ${where}. Install the ${name} CLI ${there}, ${other}.`;
      break;
    case 'broken_install':
      text = `${name} could not start ${where}. Its install looks incomplete. Reinstall the ${name} CLI ${there}, ${other}.`;
      break;
    case 'not_signed_in':
      text = `${name} is not signed in ${where}. Sign in to the ${name} CLI ${there}, ${other}.`;
      break;
    default:
      text = `${name} could not start ${where}. Check the ${name} CLI ${there}, ${other}.`;
  }
  return args.ref ? `${text} Details are in the desktop app log (ref ${args.ref}).` : text;
}

const NOT_SIGNED_IN = [
  /not (logged|signed) in/i,
  /not authenticated/i,
  /login required/i,
  /please (run )?\S*\s*login/i,
  /"loggedIn"\s*:\s*false/i,
  /invalid (x-)?api.?key/i,
  /\b401\b|unauthorized/i,
];

/**
 * A launcher that started but could not load or start the real program: an
 * npm launcher whose native binary or module is missing, or a half-upgraded
 * install.
 */
const BROKEN_INSTALL = [
  /\bspawn\s+\S+\s+(ENOENT|EACCES)\b/,
  /\bENOENT\b/,
  /\bEACCES\b/,
  /cannot find module/i,
  /MODULE_NOT_FOUND/,
  /missing optional dependency/i,
  /no such file or directory/i,
  /bad CPU type|exec format error/i,
  /dyld(\[\d+\])?:/i,
  /image not found|library not loaded/i,
];

/**
 * Classify a failed engine start from its error code and output. `ownSpawn`
 * is true when the error came from spawning the engine's own path, so an
 * ENOENT there means the CLI itself is absent. Null: not a start failure.
 */
export function classifyEngineStartFailure(input: {
  code?: string | null;
  text?: string | null;
  ownSpawn?: boolean;
  timedOut?: boolean;
}): EngineStartFailureKind | null {
  const text = input.text ?? '';
  if (input.ownSpawn && (input.code === 'ENOENT' || input.code === 'ENOTDIR'))
    return 'not_installed';
  if (input.ownSpawn && input.code === 'EACCES') return 'broken_install';
  if (BROKEN_INSTALL.some((re) => re.test(text))) return 'broken_install';
  if (NOT_SIGNED_IN.some((re) => re.test(text))) return 'not_signed_in';
  if (input.timedOut) return 'failed_to_start';
  return null;
}

// Windows paths, and POSIX paths of two or more segments at a word start.
const WINDOWS_PATH = /[A-Za-z]:\\[^\s'"`,;)]+/g;
const POSIX_PATH = /(^|[\s'"`=(:])\/(?:[^\s'"`,;)/]+\/)+[^\s'"`,;)]*/g;

/**
 * Strip what must not leave the machine from a failure text: stack frames,
 * inspected error fields (errno, spawnargs, env), absolute paths, and
 * everything after the first line. Short and plain is the goal; the full text
 * belongs in the machine's log.
 */
export function sanitizeFailureText(raw: string | null | undefined, max = 300): string {
  if (!raw) return '';
  let line =
    String(raw)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !/^at\s/.test(l) && !/^[{}[\]]/.test(l)) ?? '';
  // An inspected error object: keep the message before its fields.
  line = line.replace(/\s*\{\s*(errno|code|syscall|path|spawnargs)\b.*$/i, '');
  line = line.replace(/\s+at\s+\S+\s*\(.*$/, '');
  line = line.replace(/\b(spawnargs|PATH|env)\s*[:=].*$/i, '');
  line = line.replace(WINDOWS_PATH, 'a local file');
  line = line.replace(POSIX_PATH, '$1a local file');
  line = line.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Metadata kind of the Finalize note that offers Review with another engine. */
export const FINALIZE_REVIEW_ENGINE_KIND = 'finalize_review_engine';

/** What a Finalize note carries when its machine review could not start the engine. */
export interface FinalizeReviewEngineChoice {
  projectId: string;
  sessionId: string;
  cardId: string | null;
  machine: string;
  /** The engine that could not start. */
  engine: string;
  /** Engines that passed the start check on the machine; may be empty. */
  engineChoices: string[];
}

/** The engine choice a Finalize note carries, or null for any other message. */
export function parseFinalizeReviewEngineChoice(raw: unknown): FinalizeReviewEngineChoice | null {
  let meta: unknown = raw;
  if (typeof raw === 'string') {
    try {
      meta = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!meta || typeof meta !== 'object') return null;
  const c = (meta as Record<string, unknown>).reviewEngine;
  if ((meta as Record<string, unknown>).kind !== FINALIZE_REVIEW_ENGINE_KIND) return null;
  if (!c || typeof c !== 'object') return null;
  const r = c as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const projectId = str(r.projectId);
  const sessionId = str(r.sessionId);
  const machine = str(r.machine);
  const engine = str(r.engine);
  if (!projectId || !sessionId || !machine || !engine || !Array.isArray(r.engineChoices)) {
    return null;
  }
  return {
    projectId,
    sessionId,
    cardId: str(r.cardId),
    machine,
    engine,
    engineChoices: r.engineChoices.filter((e): e is string => isMachineReviewEngine(e)),
  };
}

/**
 * What to say when no review engine passed the start check on the machine:
 * there is nothing to pick, so name what to install or sign in to.
 */
export function noUsableReviewEngineText(machine: string, rerun = 'run Finalize again'): string {
  const names = MACHINE_REVIEW_ENGINES.map(engineLabel);
  const list = `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `No other review engine can start on ${machine} either. Install or sign in to ${list} there, then ${rerun}.`;
}
