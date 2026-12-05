/**
 * The `devtools` tool's recorded flow ops (shared/utils/devtoolsFlows.ts):
 * list, show, edit, run and export the flows a person recorded in the Code
 * mode debug browser. Flows are JSON files in the session folder under
 * `.agent-hub/flows/`, so they travel with the repository.
 *
 * A run is a sequence of the tool's own control ops, each through
 * `runDevtoolsControlStep`: the site policy, approvals, dialogs and the
 * person's turn-taking apply to every step exactly as when the agent sends
 * the ops one by one. A refused or denied step ends the run.
 *
 * Placeholder values (secrets) never appear in a flow file, in this module's
 * output or in the audit log: they come from a credential request the person
 * filled in (sessions of this server), or the person types them into the
 * Browser view when the run asks. Electron main holds them for the run and
 * types them in place of a token, into a field it first marks secret (drawn
 * masked, read back only as a length); ending the run drops them. Once typed,
 * the page holds the value like anything typed into it, so ops that read page
 * state (evaluate, accessibility) can read it there: the agent is told not to.
 */
import { nameDict, ownValue } from '../../shared/utils/nameDict.js';
import { randomUUID } from 'crypto';
import { constants as fsConstants, promises as fsp } from 'fs';
import path from 'path';
import {
  FLOWS_DIR,
  FLOW_SCHEMA_VERSION,
  applyFlowEdit,
  describeFlowSelector,
  describeFlowStep,
  exportFlowAsPlaywright,
  flowExportLanguage,
  flowOrigin,
  flowPlaceholderBindings,
  flowPlaceholders,
  flowRouteMatches,
  describeFlowSecretSource,
  flowSecretToken,
  flowStepControlRaw,
  flowSelectorTarget,
  flowSlug,
  parseFlowFile,
  placeholderEnvVar,
  rebaseFlowUrl,
  serializeFlow,
  type DevtoolsFlowAction,
  type FlowFile,
  type FlowPromptState,
  type FlowSecretSource,
  type FlowSiteBinding,
  type FlowStep,
  type FlowTarget,
} from '../../shared/utils/devtoolsFlows.js';
import { parseDevtoolsAction, type DevtoolsAction } from '../../shared/utils/devtoolsTool.js';
import type {
  FlowSecretErrorCode,
  FlowSecretSourceRequest,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  authorizeWithGate,
  classifyDevtoolsOrigin,
  isLoopbackPageUrl,
} from './devtools-site-policy.js';
import type { DevtoolsControlAction } from '../../shared/utils/devtoolsControl.js';
import { runDevtoolsControlStep } from './devtools-control-react.js';
import {
  DEVTOOLS_NOT_HERE_MARKDOWN,
  finish,
  runDevtoolsReActStep,
  type DevtoolsStepDeps,
  type DevtoolsStepOutcome,
} from './devtools-react.js';

/** How long a run waits for the person to type placeholder values. */
export const FLOW_PROMPT_TIMEOUT_MS = 5 * 60_000;
const FLOW_PROMPT_POLL_MS = 1000;
/** A fallback selector gets less time than the primary one. */
const FALLBACK_TIMEOUT_MS = 3000;
/** Time for the page to reach an expected URL after a step. */
const EXPECT_URL_TIMEOUT_MS = 10_000;
const ROUTE_POLL_MS = 200;
/** How long a step that opens a tab may take to open it. */
const POPUP_TIMEOUT_MS = 10_000;
/** Lines of console, errors and network shown with a failure. */
const FAILURE_RECORDS = 15;

/** Values from a stored source, or why there are none. Errors never hold a value. */
export type FlowValuesResult =
  | { ok: true; values: Record<string, string> }
  | {
      ok: false;
      /** `unsupported`: the session's Hub is too old; `unreachable`: it did not answer. */
      code: FlowSecretErrorCode | 'unsupported' | 'unreachable';
      error: string;
    };

/** A desktop-run session's Hub, asked for flow values over the runner socket. */
export interface HubFlowSecretClient {
  /** The Hub said on the session's latest turn that it answers flow secret requests. */
  supported(sessionId: string): boolean;
  request(sessionId: string, source: FlowSecretSourceRequest): Promise<FlowValuesResult>;
}

/** Ask a desktop-run session's Hub; an absent or too old Hub answers `unsupported`. */
export function hubFlowValues(
  hub: HubFlowSecretClient | null | undefined,
  sessionId: string,
  source: FlowSecretSourceRequest,
): Promise<FlowValuesResult> {
  if (!hub || !hub.supported(sessionId)) {
    return Promise.resolve({
      ok: false,
      code: 'unsupported',
      error: "the session's Hub does not hand flow values to this computer",
    });
  }
  return hub.request(sessionId, source);
}

export interface FlowStepDeps extends DevtoolsStepDeps {
  /** The session folder on this machine; flows live in it. */
  worktree?: string | null;
  /**
   * Values the person submitted for the session's agenthub:credential-request
   * with this requestId, by field key: read here for this server's sessions,
   * asked of the Hub for desktop-run ones.
   */
  credentialValues?: (requestId: string) => FlowValuesResult | Promise<FlowValuesResult>;
  /**
   * The session owner's stored skill credentials, keyed `<skill>/<key>`. Each
   * key must be declared by its skill; a missing one is an error naming it.
   */
  skillCredentialValues?: (
    refs: Array<{ skill: string; key: string }>,
  ) => FlowValuesResult | Promise<FlowValuesResult>;
  isCancelled?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Overrides of FLOW_PROMPT_TIMEOUT_MS. */
  promptTimeoutMs?: number;
}

// ------------------------------------------------------------- storage

export interface StoredFlow {
  slug: string;
  file: string;
  flow: FlowFile | null;
  errors?: string[];
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * A file path inside the session folder for writing: relative paths start at
 * the folder, absolute ones must already be in it, and the nearest existing
 * parent (and the file, when it exists) must stay inside after realpath, so
 * `..` and symlinks cannot lead out. The same rule the editor bridge uses.
 */
export async function resolveWritablePath(
  worktree: string,
  requested: string,
): Promise<
  { ok: true; path: string; relative: string; exists: boolean } | { ok: false; error: string }
> {
  let root: string;
  try {
    root = await fsp.realpath(worktree);
  } catch {
    return { ok: false, error: 'The session folder is not on this machine.' };
  }
  const candidate = path.isAbsolute(requested)
    ? path.normalize(requested)
    : path.resolve(root, requested);
  const lexicalRoot = path.resolve(worktree);
  if (!isInside(root, candidate) && !isInside(lexicalRoot, candidate)) {
    return { ok: false, error: `${requested} is outside the session folder.` };
  }
  const rebased = isInside(root, candidate)
    ? candidate
    : path.join(root, path.relative(lexicalRoot, candidate));
  // The file itself must not be a link, dangling or not: writing through one
  // lands wherever it points. (writeInside also refuses to follow one.)
  const own = await fsp.lstat(rebased).catch(() => null);
  if (own?.isSymbolicLink()) {
    return { ok: false, error: `${requested} is a symbolic link; it is not written through.` };
  }
  let existing = rebased;
  let exists = false;
  try {
    const real = await fsp.realpath(rebased);
    if (!isInside(root, real))
      return { ok: false, error: `${requested} leads outside the session folder.` };
    exists = true;
  } catch {
    // Not there yet: check the nearest parent that is.
    for (;;) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
      try {
        const real = await fsp.realpath(existing);
        if (!isInside(root, real)) {
          return { ok: false, error: `${requested} leads outside the session folder.` };
        }
        break;
      } catch {
        // keep walking up
      }
    }
  }
  return { ok: true, path: rebased, relative: path.relative(root, rebased), exists };
}

/**
 * Every write of this module: a file checked by resolveWritablePath, opened
 * without following a symbolic link at its name (O_NOFOLLOW), so a link put
 * there after the check still cannot redirect the write. Creates the file
 * only when it is new unless `overwrite`.
 */
export async function writeInside(file: string, text: string, overwrite: boolean): Promise<void> {
  const { O_WRONLY, O_CREAT, O_TRUNC, O_EXCL } = fsConstants;
  const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
  const handle = await fsp.open(
    file,
    O_WRONLY | O_CREAT | O_NOFOLLOW | (overwrite ? O_TRUNC : O_EXCL),
    0o644,
  );
  try {
    await handle.writeFile(text, 'utf8');
  } finally {
    await handle.close();
  }
}

function flowsDir(worktree: string): string {
  return path.join(worktree, FLOWS_DIR);
}

/** Every flow file in the session folder, valid or not. */
export async function listStoredFlows(worktree: string): Promise<StoredFlow[]> {
  let names: string[];
  try {
    names = await fsp.readdir(flowsDir(worktree));
  } catch {
    return [];
  }
  const out: StoredFlow[] = [];
  for (const n of names.sort()) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(flowsDir(worktree), n);
    const where = await resolveWritablePath(worktree, file);
    if (!where.ok) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(await fsp.readFile(where.path, 'utf8'));
    } catch (err) {
      out.push({
        slug: n.slice(0, -5),
        file,
        flow: null,
        errors: [`not valid JSON: ${(err as Error).message}`],
      });
      continue;
    }
    const parsed = parseFlowFile(raw);
    out.push(
      parsed.ok
        ? { slug: n.slice(0, -5), file, flow: parsed.flow }
        : { slug: n.slice(0, -5), file, flow: null, errors: parsed.errors },
    );
  }
  return out;
}

/** A flow by its name or file name, case-insensitive. */
export async function findStoredFlow(worktree: string, name: string): Promise<StoredFlow | null> {
  const all = await listStoredFlows(worktree);
  const want = name.trim().toLowerCase();
  const slug = flowSlug(name);
  return (
    all.find((f) => f.flow?.name.toLowerCase() === want) ??
    all.find((f) => f.slug === want.replace(/\.json$/, '')) ??
    all.find((f) => f.slug === slug) ??
    null
  );
}

/** Write a flow file atomically under its slug. */
export async function writeStoredFlow(
  worktree: string,
  flow: FlowFile,
  slug = flowSlug(flow.name),
): Promise<{ ok: true; file: string } | { ok: false; error: string }> {
  const where = await resolveWritablePath(worktree, path.join(FLOWS_DIR, `${slug}.json`));
  if (!where.ok) return where;
  await fsp.mkdir(path.dirname(where.path), { recursive: true });
  // Created now: check the folder did not resolve outside (a symlinked .agent-hub).
  const again = await resolveWritablePath(worktree, where.path);
  if (!again.ok) return again;
  const tmp = `${where.path}.${process.pid}.${Date.now()}.tmp`;
  await writeInside(tmp, serializeFlow({ ...flow, schemaVersion: FLOW_SCHEMA_VERSION }), false);
  // rename replaces the name itself, never a link's target.
  await fsp.rename(tmp, where.path);
  return { ok: true, file: where.relative };
}

// ------------------------------------------------------------- formatting

function heading(op: string, what = ''): string {
  return `## Devtools: ${op}${what ? ` ${what}` : ''}`;
}

function outcome(markdown: string, hostExit: number, hostDetail: string): DevtoolsStepOutcome {
  return { markdown: finish(markdown), hostExit, hostDetail };
}

function failure(op: string, text: string, detail: string): DevtoolsStepOutcome {
  return outcome([`${heading(op, 'failed')}`, '', text].join('\n'), 1, detail);
}

function showFlow(stored: StoredFlow, flow: FlowFile): string[] {
  const lines = [
    heading('flow_show', JSON.stringify(flow.name)),
    '',
    `File: ${FLOWS_DIR}/${stored.slug}.json (schema ${flow.schemaVersion}${flow.recordedAt ? `, recorded ${flow.recordedAt}` : ''})`,
  ];
  if (flow.description) lines.push(`Description: ${flow.description}`);
  const ph = flowPlaceholders(flow.steps);
  if (ph.length) {
    lines.push(
      `Placeholders (asked for at run time, never stored): ${ph.map((p) => `{${p.name}} for ${p.label}`).join(', ')}`,
    );
  }
  if (flow.sources && Object.keys(flow.sources).length) {
    lines.push(
      `Value sources: ${Object.entries(flow.sources)
        .map(([n, src]) => `{${n}} from ${describeFlowSecretSource(src)}`)
        .join(', ')}`,
    );
  }
  lines.push('', 'Steps:');
  flow.steps.forEach((s, i) => {
    lines.push(`${i + 1}. ${describeFlowStep(s)}`);
    if ('target' in s && s.target) {
      lines.push(`   selectors: ${s.target.selectors.map(describeFlowSelector).join(' | ')}`);
    }
  });
  lines.push(
    '',
    'Run with {"op":"flow_run","name":"…"} ("from":3 starts at step 3, "baseUrl":"http://localhost:5173" runs against another origin). Edit with {"op":"flow_edit",…} or the JSON file itself.',
  );
  return lines;
}

// ------------------------------------------------------------- run

type StepKind =
  | 'not_found'
  | 'timeout'
  | 'navigation'
  | 'refused'
  | 'failed'
  | 'cancelled'
  | 'dialog';

interface StepRecord {
  index: number;
  ok: boolean;
  ms: number;
  note?: string;
}

function bodyOf(markdown: string): string {
  return markdown
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('## ') && !l.startsWith('Surface:'))
    .join(' ')
    .trim();
}

const NOT_FOUND_CODES = new Set(['no_match', 'timeout']);

type StoredValues =
  | {
      ok: true;
      values: Record<string, string>;
      bindings: Record<string, FlowSiteBinding[]>;
      notes: string[];
    }
  | { ok: false; out: DevtoolsStepOutcome };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Values for the run's placeholders from stored sources: per placeholder,
 * the run's `sources`, else the flow file's, else (with "credentials") the
 * request field of the same name. A stored value is only handed over for a
 * placeholder whose every fill step carries a site the app sealed when the
 * person recorded it: Electron types it only on a page at that site. Others
 * are left for the person, with a note saying why. Typing a stored value on
 * a site off loopback needs the site to be allowed or the person's approval.
 *
 * Nothing here returns or prints a value: errors name requests and keys.
 */
async function resolveStoredValues(
  sessionId: string,
  flow: FlowFile,
  action: Extract<DevtoolsFlowAction, { op: 'flow_run' }>,
  steps: readonly FlowStep[],
  origin: string | null,
  deps: FlowStepDeps,
): Promise<StoredValues> {
  const op = 'flow_run';
  const needed = flowPlaceholders(steps);
  const explicit = nameDict<FlowSecretSource>([
    ...Object.entries(flow.sources ?? {}),
    ...Object.entries(action.sources ?? {}),
  ]);
  const known = new Set(needed.map((p) => p.name));
  const plan = new Map<string, { src: FlowSecretSource; implicit: boolean }>();
  for (const p of needed) {
    const src = ownValue(explicit, p.name);
    if (src) plan.set(p.name, { src, implicit: false });
    else if (action.credentials) plan.set(p.name, { src: { field: p.name }, implicit: true });
  }
  const strays = Object.keys(action.sources ?? {}).filter((n) => !known.has(n));
  if (strays.length) {
    return {
      ok: false,
      out: failure(
        op,
        `"sources" names ${strays.map((n) => `{${n}}`).join(', ')}, which the steps being run do not ask for. The flow asks for ${needed.map((p) => `{${p.name}}`).join(', ') || 'nothing'}.`,
        'bad_request',
      ),
    };
  }
  const empty = { ok: true as const, values: {}, bindings: {}, notes: [] as string[] };
  if (!plan.size) return empty;
  const notes: string[] = [];
  const { bindings, unbound } = flowPlaceholderBindings(steps, origin, action.baseUrl, (o) =>
    isLoopbackPageUrl(o),
  );
  const unboundSet = new Set(unbound);
  for (const name of [...plan.keys()]) {
    if (!unboundSet.has(name) && ownValue(bindings, name)?.length) continue;
    const { src, implicit } = plan.get(name)!;
    plan.delete(name);
    if (!implicit) {
      notes.push(
        `{${name}} was not taken from ${describeFlowSecretSource(src)}: a stored value is only typed on the site the person recorded the field on, and this flow has no such site for it (a step added or edited later, or a flow recorded before sites were kept). The person typed it instead; record the flow again to use the stored value.`,
      );
    }
  }
  if (!plan.size) {
    if (action.credentials && !notes.length) {
      notes.push(
        `No placeholder took a value from credential request ${JSON.stringify(action.credentials)}: the flow has no recorded site for them, so the person typed them.`,
      );
    }
    return { ...empty, notes };
  }

  // Fetch: one request read, one skill read.
  const fieldNames = [...plan.values()].filter((e) => 'field' in e.src);
  const refs = [...plan.values()]
    .map((e) => e.src)
    .filter((src): src is { skill: string; key: string } => 'skill' in src);
  const unavailable = (r: Extract<FlowValuesResult, { ok: false }>, what: string) => {
    if (r.code === 'unsupported' || r.code === 'unreachable') {
      notes.push(
        `${what} could not be read (${r.error}), so the person was asked instead.${r.code === 'unsupported' ? ' The Hub needs updating to hand flow values to this computer.' : ''}`,
      );
      return null;
    }
    return failure(op, `${what}: ${r.error}`, `credentials_${r.code}`);
  };
  let requestValues: Record<string, string> | null = null;
  if (fieldNames.length) {
    if (!action.credentials) {
      const names = [...plan.entries()].filter(([, e]) => 'field' in e.src).map(([n]) => `{${n}}`);
      return {
        ok: false,
        out: failure(
          op,
          `${names.join(', ')} take a credential request field, so the run needs "credentials":"<requestId>" of the agenthub:credential-request the person filled in.`,
          'bad_request',
        ),
      };
    }
    const r = deps.credentialValues
      ? await deps.credentialValues(action.credentials)
      : ({
          ok: false,
          code: 'unsupported',
          error: 'this session has no credential requests here',
        } as const);
    if (r.ok) requestValues = r.values;
    else {
      const out = unavailable(r, `Credential request ${JSON.stringify(action.credentials)}`);
      if (out) return { ok: false, out };
    }
  }
  let skillValues: Record<string, string> | null = null;
  if (refs.length) {
    const r = deps.skillCredentialValues
      ? await deps.skillCredentialValues(refs)
      : ({
          ok: false,
          code: 'unsupported',
          error: 'skill credentials are not available to this session',
        } as const);
    if (r.ok) skillValues = r.values;
    else {
      const out = unavailable(r, 'The skill credentials');
      if (out) return { ok: false, out };
    }
  }

  const values = nameDict<string>();
  const byNorm = new Map(Object.entries(requestValues ?? {}).map(([k, v]) => [norm(k), v]));
  for (const [name, { src, implicit }] of plan) {
    let v: string | undefined;
    if ('field' in src) {
      if (!requestValues) continue;
      v = implicit ? byNorm.get(norm(src.field)) : ownValue(requestValues, src.field);
      if (v === undefined && !implicit) {
        return {
          ok: false,
          out: failure(
            op,
            `Credential request ${JSON.stringify(action.credentials)} has no field "${src.field}" for {${name}}. Its fields: ${Object.keys(requestValues).join(', ') || 'none'}.`,
            'credentials_missing',
          ),
        };
      }
    } else {
      if (!skillValues) continue;
      v = ownValue(skillValues, `${src.skill}/${src.key}`);
      if (v === undefined) {
        return {
          ok: false,
          out: failure(
            op,
            `No value came back for skill credential ${src.skill}/${src.key}.`,
            'credentials_not_stored',
          ),
        };
      }
    }
    if (typeof v === 'string' && v) values[name] = v;
  }

  // The person's yes (or an allowed site) for each stored value and site off loopback.
  const asked = new Set<string>();
  for (const name of Object.keys(values)) {
    const src = plan.get(name)!.src;
    for (const b of ownValue(bindings, name) ?? []) {
      const key = `${describeFlowSecretSource(src)}\n${b.site}\n${b.use ?? 'fill'}`;
      if (asked.has(key) || classifyDevtoolsOrigin(b.site) === 'loopback') continue;
      asked.add(key);
      const what = `${describeFlowSecretSource(src)} as {${name}}`;
      const check = {
        kind: 'secret' as const,
        action: 'devtools_flow_secret',
        url: `${b.site}/`,
        description:
          b.use === 'prompt'
            ? `Flow "${flow.name}" gives ${what} in answer to a prompt from ${b.site}`
            : `Flow "${flow.name}" types ${what} into a field on ${b.site}`,
      };
      const verdict = deps.sitePolicy
        ? await deps.sitePolicy.authorize(check)
        : await authorizeWithGate(undefined, check);
      if (!verdict.proceed) {
        return {
          ok: false,
          out: {
            markdown: verdict.markdown,
            hostExit: 1,
            hostDetail: verdict.hostDetail,
            ...(verdict.halt ? { haltRemaining: verdict.halt } : {}),
          },
        };
      }
    }
  }
  const held = nameDict<FlowSiteBinding[]>();
  for (const name of Object.keys(values)) held[name] = ownValue(bindings, name) ?? [];
  return { ok: true, values, bindings: held, notes };
}

/**
 * Run a flow as one unit: whatever happens inside, Electron is told the run
 * ended (dropping any placeholder values it holds), and an unexpected error
 * is reported as a failed run, never thrown past the tool.
 */
export async function runFlow(
  sessionId: string,
  flow: FlowFile,
  action: Extract<DevtoolsFlowAction, { op: 'flow_run' }>,
  deps: FlowStepDeps,
): Promise<DevtoolsStepOutcome> {
  const runId = randomUUID();
  try {
    return await runFlowOnce(sessionId, flow, action, deps, runId);
  } catch (err) {
    return failure(
      'flow_run',
      `The run stopped unexpectedly: ${(err as Error)?.message ?? err}`,
      'failed',
    );
  } finally {
    await deps.context?.drive(sessionId, { op: 'flow_end', runId }).catch(() => null);
  }
}

async function runFlowOnce(
  sessionId: string,
  flow: FlowFile,
  action: Extract<DevtoolsFlowAction, { op: 'flow_run' }>,
  deps: FlowStepDeps,
  runId: string,
): Promise<DevtoolsStepOutcome> {
  const op = 'flow_run';
  const ctx = deps.context;
  if (!ctx) return outcome(DEVTOOLS_NOT_HERE_MARKDOWN, 2, 'devtools_not_here');
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const from = action.from ?? 1;
  if (from > flow.steps.length) {
    return failure(
      op,
      `The flow has ${flow.steps.length} step(s); there is no step ${from}.`,
      'bad_request',
    );
  }
  const steps = flow.steps.slice(from - 1);
  const origin = flowOrigin(flow);
  const started = now();
  const records: StepRecord[] = [];
  let tab: number | undefined = action.tab;

  /** One control op on the run's tab. An op the control parser refuses is a failed step, never a throw. */
  const control = async (raw: Record<string, unknown>): Promise<DevtoolsStepOutcome> => {
    const parsed = parseDevtoolsAction(tab !== undefined ? { ...raw, tab } : raw);
    if (!parsed.ok) {
      return {
        markdown: `## Devtools: ${String(raw.op)} failed\n\n${parsed.detail}`,
        hostExit: 1,
        hostDetail: 'bad_request',
      };
    }
    const out = await runDevtoolsControlStep(
      sessionId,
      parsed.action as DevtoolsControlAction,
      deps,
    );
    // An action that stopped at a confirm or prompt did not complete: the step fails
    // (every step's op passes here, targetless ones too). A step recorded with the
    // person's answer passes it as the op's dialog policy, so the dialog never stays open.
    if (out.hostExit === 0 && out.dialogOpen) {
      return {
        ...out,
        hostExit: 1,
        hostDetail: 'dialog',
        markdown: `${out.markdown}\n\nThe step did not complete: a dialog is still open. Record the flow again answering it, or add "dialog":"accept" or "dismiss" to the step with flow_edit.`,
      };
    }
    return out;
  };

  // ---- the run's tab, fixed now: every step, wait and failure read acts on it,
  // whatever tab the person makes active meanwhile. Only a step that opens a
  // tab moves the run to that tab.
  if (tab === undefined) {
    const listed = await ctx.drive(sessionId, { op: 'tabs' });
    const active =
      listed.ok && listed.data.op === 'tabs' ? listed.data.tabs.find((t) => t.active) : null;
    if (!active) {
      return failure(
        op,
        'The Browser view has no open tab to run the flow in. Open one with {"op":"new_tab"}, or ask the person to.',
        'no_tab',
      );
    }
    tab = active.id;
  }

  // ---- placeholder values: stored sources first (a credential request, the
  // owner's skill credentials), then the person in the Browser view.
  const needed = flowPlaceholders(steps);
  const notes: string[] = [];
  if (needed.length) {
    const stored = await resolveStoredValues(sessionId, flow, action, steps, origin, deps);
    if (!stored.ok) return stored.out;
    notes.push(...stored.notes);
    let held = new Set<string>();
    if (Object.keys(stored.values).length) {
      const r = await ctx.drive(sessionId, {
        op: 'flow_secrets',
        runId,
        values: stored.values,
        bindings: stored.bindings,
      });
      if (!r.ok) return failure(op, `The desktop app did not take the values: ${r.error}`, r.code);
      const data = r.data.op === 'flow_internal' ? r.data : null;
      if (data?.refused?.length) {
        return failure(
          op,
          `Flow ${JSON.stringify(flow.name)} did not start: ${data.refused.map((x) => `{${x.name}}: ${x.reason}`).join(' ')} Record the flow again on this computer, or run it without a stored source for that placeholder and the person types the value.`,
          'site_mismatch',
        );
      }
      held = new Set(data?.held ?? Object.keys(stored.values));
    }
    const missing = needed.filter((p) => !held.has(p.name));
    if (missing.length) {
      const asked = await ctx.drive(sessionId, {
        op: 'flow_prompt',
        runId,
        flow: flow.name,
        placeholders: missing,
      });
      if (!asked.ok) {
        return failure(
          op,
          `Could not ask the person for ${missing.map((p) => `{${p.name}}`).join(', ')}: ${asked.error}`,
          asked.code,
        );
      }
      const deadline = now() + (deps.promptTimeoutMs ?? FLOW_PROMPT_TIMEOUT_MS);
      let state: FlowPromptState = 'waiting';
      while (state === 'waiting') {
        if (deps.isCancelled?.() || now() > deadline) break;
        await sleep(FLOW_PROMPT_POLL_MS);
        const r = await ctx.drive(sessionId, { op: 'flow_prompt_status', runId });
        state = r.ok && r.data.op === 'flow_internal' ? (r.data.state ?? 'none') : 'none';
      }
      if (state !== 'ready') {
        const why =
          state === 'cancelled'
            ? 'the person cancelled the prompt'
            : state === 'waiting'
              ? 'nobody answered the prompt in the Browser view in time'
              : 'the prompt closed (the window or tab went away)';
        return failure(
          op,
          `Flow ${JSON.stringify(flow.name)} did not start: ${why}. It needs ${missing.map((p) => `{${p.name}} (${p.label})`).join(', ')}.`,
          'no_values',
        );
      }
    }
  }

  // ---- every value the steps need is held before the first step runs, so a
  // run never stops halfway for a value it does not have.
  if (needed.length) {
    const r = await ctx.drive(sessionId, { op: 'flow_prompt_status', runId });
    const held = new Set(r.ok && r.data.op === 'flow_internal' ? (r.data.held ?? []) : []);
    const lacking = needed.filter((p) => !held.has(p.name));
    if (lacking.length) {
      return failure(
        op,
        `Flow ${JSON.stringify(flow.name)} did not start: no value is held for ${lacking.map((p) => `{${p.name}}`).join(', ')}.`,
        'no_values',
      );
    }
  }

  // ---- where the run starts in the capture buffers, for the failure report.
  const since: { console?: number; errors?: number; network?: number } = {};
  for (const k of ['console', 'errors', 'network'] as const) {
    const r = await ctx.drive(sessionId, {
      op: k,
      limit: 1,
      ...(tab !== undefined ? { tab } : {}),
    } as DevtoolsAction);
    if (r.ok && 'lastId' in r.data && typeof r.data.lastId === 'number') since[k] = r.data.lastId;
  }

  const fail = async (
    stepNo: number,
    step: FlowStep,
    kind: StepKind,
    detail: string,
    halt?: string,
  ): Promise<DevtoolsStepOutcome> => {
    const lines = [
      heading(op, `${JSON.stringify(flow.name)} failed at step ${stepNo}`),
      '',
      `Step ${stepNo}: ${describeFlowStep(step)}`,
      `Why: ${kind.replace('_', ' ')}. ${detail}`,
      '',
      'Steps:',
      ...records.map(
        (r) => `${r.index}. ${r.ok ? 'ok' : 'FAILED'} ${r.ms} ms${r.note ? ` · ${r.note}` : ''}`,
      ),
    ];
    if (halt) {
      lines.push(
        '',
        `The site policy stopped the run (${halt}); nothing more was read from the page.`,
      );
      return {
        markdown: finish(lines.join('\n')),
        hostExit: 1,
        hostDetail: kind,
        haltRemaining: halt,
      };
    }
    // What the page looked like and did: each read goes through the site policy.
    const read = async (title: string, a: Record<string, unknown>) => {
      const parsed = parseDevtoolsAction(tab !== undefined ? { ...a, tab } : a);
      if (!parsed.ok) return;
      const r = await runDevtoolsReActStep(sessionId, parsed.action, deps);
      lines.push(
        '',
        `### ${title}`,
        ...r.markdown.split('\n').filter((l) => !l.startsWith('## ') && !l.startsWith('Surface:')),
      );
    };
    await read('Screenshot at the failure', { op: 'screenshot', mode: 'viewport' });
    await read('Console errors since the run started', {
      op: 'console',
      level: ['error', 'warning'],
      limit: FAILURE_RECORDS,
      ...(since.console !== undefined
        ? { since: since.console }
        : { since: new Date(started).toISOString() }),
    });
    await read('Uncaught errors since the run started', {
      op: 'errors',
      limit: FAILURE_RECORDS,
      ...(since.errors !== undefined
        ? { since: since.errors }
        : { since: new Date(started).toISOString() }),
    });
    await read('Failed requests since the run started', {
      op: 'network',
      status: 'error',
      limit: FAILURE_RECORDS,
      ...(since.network !== undefined
        ? { since: since.network }
        : { since: new Date(started).toISOString() }),
    });
    return { markdown: finish(lines.join('\n')), hostExit: 1, hostDetail: kind };
  };

  /** Act on a target, trying its fallbacks when the primary selector finds nothing. */
  const onTarget = async (
    target: FlowTarget,
    make: (t: string) => Record<string, unknown>,
  ): Promise<
    { ok: true; used: number } | { ok: false; out: DevtoolsStepOutcome; tried: string[] }
  > => {
    const tried: string[] = [];
    let last: DevtoolsStepOutcome | null = null;
    for (const [i, sel] of target.selectors.entries()) {
      const raw = make(flowSelectorTarget(sel));
      const out = await control(i === 0 ? raw : { ...raw, timeoutMs: FALLBACK_TIMEOUT_MS });
      tried.push(describeFlowSelector(sel));
      if (out.hostExit === 0) return { ok: true, used: i };
      last = out;
      if (out.haltRemaining || !NOT_FOUND_CODES.has(out.hostDetail)) break;
    }
    return { ok: false, out: last!, tried };
  };

  /**
   * Wait for the tab to be at a recorded route: path, query and fragment
   * compared whole (flowRouteMatches), the same rule the recorder and the
   * export use. A bare substring check would pass `/` on every page.
   */
  const reachRoute = async (route: string): Promise<boolean> => {
    for (let i = 0; i < EXPECT_URL_TIMEOUT_MS / ROUTE_POLL_MS; i++) {
      if (deps.isCancelled?.()) return false;
      const r = await ctx.drive(sessionId, { op: 'tabs' });
      const tabs = r.ok && r.data.op === 'tabs' ? r.data.tabs : [];
      const t = tab !== undefined ? tabs.find((x) => x.id === tab) : tabs.find((x) => x.active);
      if (t && flowRouteMatches(route, t.url)) return true;
      await sleep(ROUTE_POLL_MS);
    }
    return false;
  };

  for (const [offset, step] of steps.entries()) {
    const stepNo = from + offset;
    if (deps.isCancelled?.()) return fail(stepNo, step, 'cancelled', 'The turn was stopped.');
    const t0 = now();
    const done = (note?: string) =>
      records.push({ index: stepNo, ok: true, ms: now() - t0, ...(note ? { note } : {}) });
    const failed = (r: { out: DevtoolsStepOutcome; tried?: string[] }) => {
      records.push({ index: stepNo, ok: false, ms: now() - t0 });
      const notFound = NOT_FOUND_CODES.has(r.out.hostDetail);
      const kind: StepKind = r.out.haltRemaining
        ? 'refused'
        : notFound
          ? r.out.hostDetail === 'timeout'
            ? 'timeout'
            : 'not_found'
          : r.out.hostDetail === 'dialog'
            ? 'dialog'
            : 'failed';
      const triedText = r.tried && r.tried.length > 1 ? ` Tried: ${r.tried.join('; ')}.` : '';
      return fail(stepNo, step, kind, `${bodyOf(r.out.markdown)}${triedText}`, r.out.haltRemaining);
    };
    let usedFallback = 0;
    // A click or Enter that opens a tab: later steps run on the new tab.
    const opensTab = (step.action === 'click' || step.action === 'press') && !!step.popup;
    let before: number[] = [];
    if (opensTab) {
      const r = await ctx.drive(sessionId, { op: 'tabs' });
      before = r.ok && r.data.op === 'tabs' ? r.data.tabs.map((x) => x.id) : [];
    }
    // One translation from step to control op, shared with the flow validator.
    // A prompt answer asked for at run time travels as a run token too.
    const dialogToken =
      'dialogPlaceholder' in step && step.dialogPlaceholder
        ? { dialogText: flowSecretToken(runId, step.dialogPlaceholder) }
        : {};
    const text =
      step.action === 'fill' && step.placeholder
        ? flowSecretToken(runId, step.placeholder)
        : undefined;
    if (step.action === 'wait' && step.url && !(await reachRoute(step.url))) {
      return fail(stepNo, step, 'navigation', `The page did not reach ${step.url}.`);
    }
    if (!('target' in step) || !step.target) {
      const raw = flowStepControlRaw(step, '', {
        ...dialogToken,
        ...(step.action === 'navigate'
          ? { url: rebaseFlowUrl(step.url, origin, action.baseUrl) }
          : {}),
      });
      if (raw) {
        const out = await control(raw);
        if (out.hostExit !== 0) return failed({ out });
      }
    } else {
      const make = (target: string) =>
        flowStepControlRaw(step, target, {
          ...(text ? { text } : {}),
          ...dialogToken,
        })!;
      const r = await onTarget(step.target!, make);
      if (!r.ok) return failed(r);
      usedFallback = r.used;
    }
    if (opensTab) {
      // A page can open its popup after async work, well after the click returns.
      let opened: number[] = [];
      for (let i = 0; i < POPUP_TIMEOUT_MS / ROUTE_POLL_MS && !opened.length; i++) {
        if (deps.isCancelled?.()) return fail(stepNo, step, 'cancelled', 'The turn was stopped.');
        if (i > 0) await sleep(ROUTE_POLL_MS);
        const after = await ctx.drive(sessionId, { op: 'tabs' });
        opened =
          after.ok && after.data.op === 'tabs'
            ? after.data.tabs
                // A new tab the run's own tab opened (Chromium names the opener):
                // never the person's New tab or another page's popup.
                .filter((x) => !before.includes(x.id) && x.openerId === tab)
                .map((x) => x.id)
            : [];
      }
      if (!opened.length) {
        return fail(
          stepNo,
          step,
          'navigation',
          `The step was expected to open a new tab from tab ${tab}, and none opened within ${POPUP_TIMEOUT_MS / 1000} s.`,
        );
      }
      tab = Math.max(...opened);
      // The popup can close before the switch: that fails the step like any refused op.
      const switched = await control({ op: 'switch_tab', tab });
      if (switched.hostExit !== 0) return failed({ out: switched });
    }
    if ('expectUrl' in step && step.expectUrl && !(await reachRoute(step.expectUrl))) {
      records.push({ index: stepNo, ok: false, ms: now() - t0 });
      return fail(
        stepNo,
        step,
        'navigation',
        `The page did not reach ${step.expectUrl} after the step (path, query and fragment must all match).`,
      );
    }
    done(usedFallback ? `fallback selector ${usedFallback + 1}` : undefined);
  }
  const secs = ((now() - started) / 1000).toFixed(1);
  const fallbacks = records.filter((r) => r.note).map((r) => r.index);
  return outcome(
    [
      `Flow ${JSON.stringify(flow.name)} passed: ${records.length} step(s) in ${secs} s${from > 1 ? ` (from step ${from})` : ''}${fallbacks.length ? `; steps ${fallbacks.join(', ')} used a fallback selector, so the primary one may be stale` : ''}.`,
      ...notes,
    ].join('\n'),
    0,
    'flow_run',
  );
}

// ------------------------------------------------------------- export

/** Where an export goes when no path is given: the repo's own test folder when it has one. */
export async function defaultExportPath(worktree: string, slug: string): Promise<string> {
  for (const dir of ['e2e/tests', 'tests/e2e', 'e2e', 'tests']) {
    try {
      if ((await fsp.stat(path.join(worktree, dir))).isDirectory()) return `${dir}/${slug}.spec.ts`;
    } catch {
      // next
    }
  }
  return `e2e/${slug}.spec.ts`;
}

/**
 * The module an exported test imports `test` and `expect` from: the folder's
 * own fixtures file when one sits next to or above it and exports both (as
 * this repo's e2e/fixtures.ts does), else @playwright/test.
 */
export async function exportImportFrom(worktree: string, file: string): Promise<string> {
  let dir = path.dirname(file);
  const root = path.resolve(worktree);
  for (let i = 0; i < 2 && isInside(root, dir); i++) {
    const fixtures = path.join(dir, 'fixtures.ts');
    try {
      const text = await fsp.readFile(fixtures, 'utf8');
      if (/export\s+(const\s+test\b|\{[^}]*\btest\b)/.test(text) && /\bexpect\b/.test(text)) {
        let rel = path
          .relative(path.dirname(file), fixtures)
          .replace(/\\/g, '/')
          .replace(/\.ts$/, '.js');
        if (!rel.startsWith('.')) rel = `./${rel}`;
        return rel;
      }
    } catch {
      // none here
    }
    dir = path.dirname(dir);
  }
  return '@playwright/test';
}

// ------------------------------------------------------------- entry

export async function runDevtoolsFlowStep(
  sessionId: string,
  action: DevtoolsFlowAction,
  deps: FlowStepDeps,
): Promise<DevtoolsStepOutcome> {
  const op = action.op;
  const worktree = deps.worktree;
  if (!worktree) {
    return outcome(
      [
        heading(op, 'unavailable'),
        '',
        'This session has no folder on this computer, so it has no recorded flows.',
      ].join('\n'),
      2,
      'no_worktree',
    );
  }
  if (op === 'flow_list') {
    const all = await listStoredFlows(worktree);
    if (!all.length) {
      return outcome(
        [
          heading(op),
          '',
          `No recorded flows in ${FLOWS_DIR}/. The person records one with the Record button in the Browser view.`,
        ].join('\n'),
        0,
        op,
      );
    }
    const lines = [heading(op), '', `${all.length} flow(s) in ${FLOWS_DIR}/:`];
    for (const f of all) {
      if (!f.flow) {
        lines.push(`- ${f.slug}.json: INVALID (${(f.errors ?? []).slice(0, 3).join('; ')})`);
        continue;
      }
      const ph = flowPlaceholders(f.flow.steps);
      lines.push(
        `- ${JSON.stringify(f.flow.name)} (${f.slug}.json): ${f.flow.steps.length} step(s)${ph.length ? `, asks for ${ph.map((p) => `{${p.name}}`).join(', ')}` : ''}${f.flow.description ? ` · ${f.flow.description}` : ''}`,
      );
    }
    return outcome(lines.join('\n'), 0, op);
  }
  const stored = await findStoredFlow(worktree, action.name);
  if (!stored) {
    return failure(
      op,
      `No flow named ${JSON.stringify(action.name)}. List them with {"op":"flow_list"}.`,
      'no_flow',
    );
  }
  if (!stored.flow) {
    return failure(
      op,
      `${FLOWS_DIR}/${stored.slug}.json is not a valid flow:\n${(stored.errors ?? []).map((e) => `- ${e}`).join('\n')}\nFix the file or rewrite its steps with {"op":"flow_edit","name":"${stored.slug}","steps":[…]}.`,
      'invalid_flow',
    );
  }
  const flow = stored.flow;
  switch (action.op) {
    case 'flow_show':
      return outcome(showFlow(stored, flow).join('\n'), 0, op);
    case 'flow_run':
      return runFlow(sessionId, flow, action, deps);
    case 'flow_edit': {
      const edited = applyFlowEdit(flow, action);
      if (!edited.ok) {
        return failure(
          op,
          `Nothing was saved:\n${edited.errors.map((e) => `- ${e}`).join('\n')}`,
          'bad_request',
        );
      }
      const slug = action.rename ? flowSlug(action.rename) : stored.slug;
      if (action.rename && slug !== stored.slug) {
        const clash = await findStoredFlow(worktree, action.rename);
        if (clash && clash.slug !== stored.slug) {
          return failure(
            op,
            `A flow named ${JSON.stringify(action.rename)} already exists.`,
            'exists',
          );
        }
      }
      const w = await writeStoredFlow(worktree, edited.flow, slug);
      if (!w.ok) return failure(op, w.error, 'failed');
      if (slug !== stored.slug) await fsp.rm(stored.file, { force: true });
      return outcome(
        showFlow({ ...stored, slug }, edited.flow)
          .join('\n')
          .replace(heading('flow_show'), heading(op)),
        0,
        op,
      );
    }
    case 'flow_export': {
      const requested = action.path ?? (await defaultExportPath(worktree, stored.slug));
      const where = await resolveWritablePath(worktree, requested);
      if (!where.ok) return failure(op, where.error, 'refused');
      if (where.exists && !action.overwrite) {
        return failure(
          op,
          `${where.relative} already exists and was left as it is. Pass "overwrite":true to replace it, or another "path".`,
          'exists',
        );
      }
      const language = flowExportLanguage(where.path);
      // A TypeScript fixtures file cannot be imported from plain JavaScript.
      const text = exportFlowAsPlaywright(flow, {
        language,
        filesBase:
          path
            .relative(path.dirname(where.path), await fsp.realpath(worktree))
            .split(path.sep)
            .join('/') || '.',
        importFrom:
          language === 'ts' ? await exportImportFrom(worktree, where.path) : '@playwright/test',
      });
      await fsp.mkdir(path.dirname(where.path), { recursive: true });
      const again = await resolveWritablePath(worktree, where.path);
      if (!again.ok) return failure(op, again.error, 'refused');
      try {
        await writeInside(where.path, text, action.overwrite);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return failure(
          op,
          code === 'EEXIST'
            ? `${where.relative} already exists.`
            : code === 'ELOOP'
              ? `${where.relative} is a symbolic link; it is not written through.`
              : `Writing failed: ${(err as Error).message}`,
          code === 'EEXIST' ? 'exists' : code === 'ELOOP' ? 'refused' : 'failed',
        );
      }
      const ph = flowPlaceholders(flow.steps);
      return outcome(
        [
          heading(op, JSON.stringify(flow.name)),
          '',
          `Wrote ${where.relative} (${flow.steps.length} step(s)).${ph.length ? ` It reads ${ph.map((p) => placeholderEnvVar(p.name)).join(', ')} from the environment.` : ''} FLOW_BASE_URL runs it against another origin.`,
        ].join('\n'),
        0,
        op,
      );
    }
  }
  return failure(op, 'Unknown flow op.', 'bad_request');
}
