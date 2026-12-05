/**
 * Recording browser flows in the Code mode debug browser, and the values a
 * flow run types for its placeholders.
 *
 * Recording is the person's: the Record button in the Browser view starts
 * it on the active tab, and nothing the agent sends can. A script injected
 * into an isolated world of the page (Page.addScriptToEvaluateOnNewDocument,
 * so it survives navigations, plus Page.createIsolatedWorld for the page
 * already open) reports trusted clicks, typing, selections, checkbox changes,
 * file choices and Enter or Escape through a Runtime binding only that world
 * can call. Main turns them into steps (devtoolsFlows.ts) and adds the tab's
 * main-frame navigations and popups. Events that arrive while an agent op
 * holds the tab are not the person's and are dropped.
 *
 * A value typed into a secret-looking field never leaves the page: the page
 * script sends null for it, and main drops any value it judges secret before
 * it reaches a step. Saved flows go to `.agent-hub/flows/` in the session
 * folder.
 *
 * Run secrets: when the agent runs a flow, the local server hands main the
 * placeholder values (from a credential request or a skill credential) or
 * asks the person for them here; main holds them for that run only and types
 * them where the server sends a run token instead of text. Ending the run,
 * closing the window or the run's age limit drops them.
 *
 * Sites: each fill keeps the origin of the page it was typed on (from
 * Chromium, never the page), and a secret fill is sealed to it with the app's
 * key (flow-site-seal.ts). A recorded prompt answer keeps the origin of the
 * document that opened the prompt (an iframe's own, not the top page's) and is
 * sealed to it as a prompt answer. A stored value is held only with its sealed
 * sites, per use, and released only for a field, or a prompt, at one of them.
 */
import { nameDict, ownValue } from '../shared/utils/nameDict.js';
import { promises as fsp } from 'fs';
import { holdDomain } from '../shared/utils/devtoolsControl.js';
import path from 'path';
import {
  FLOWS_DIR,
  FLOW_MAX_PLACEHOLDERS,
  parseFlowFile,
  FLOW_MAX_STEPS,
  FLOW_NAME_MAX,
  FLOW_SCHEMA_VERSION,
  createFlowStepBuilder,
  describeFlowStep,
  flowSlug,
  serializeFlow,
  type FlowElementInfo,
  type FlowPlaceholder,
  type FlowPromptState,
  type FlowRecordEvent,
  type FlowFile,
  type FlowSealUse,
  type FlowSiteBinding,
  type FlowStep,
  isFlowSiteOrigin,
} from '../shared/utils/devtoolsFlows.js';
import type { FlowSiteSealer } from './flow-site-seal.js';
import {
  FLOW_RECORDER_BINDING,
  FLOW_RECORDER_SCRIPT,
} from '../shared/utils/devtoolsFlowRecorderScript.js';

export { FLOW_RECORDER_BINDING, FLOW_RECORDER_SCRIPT };

export const FLOW_RECORDER_WORLD = 'agent-hub-flow-recorder';
/** Largest event the page may send. */
export const FLOW_EVENT_MAX_BYTES = 64 * 1024;
/** A popup opened this soon after a recorded click belongs to it. */
export const FLOW_POPUP_WINDOW_MS = 3000;
/** A file input's change this soon after the app's chooser set its files is that choice. */
export const FLOW_FILE_CHOICE_WINDOW_MS = 5000;
/** How long a note under the toolbar stays. */
export const FLOW_MESSAGE_MS = 8000;
/** Values held for a run are dropped after this, even if the run never ends. */
export const FLOW_RUN_SECRETS_TTL_MS = 30 * 60_000;

// ------------------------------------------------------------- page events

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown, max = 2000): string | undefined {
  return typeof v === 'string' && v.length <= max ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/** An element description from the page, keeping only known fields of the right type. */
export function parseFlowElementInfo(v: unknown, depth = 0): FlowElementInfo | null {
  if (!isObj(v)) return null;
  const tag = str(v.tag, 40);
  if (!tag || !/^[a-z][a-z0-9-]*$/.test(tag)) return null;
  const out: FlowElementInfo = { tag };
  for (const k of [
    'type',
    'role',
    'name',
    'label',
    'placeholder',
    'id',
    'nameAttr',
    'text',
    'cssPath',
    'autocomplete',
  ] as const) {
    const s = str(v[k], k === 'cssPath' ? 1000 : 300);
    if (s !== undefined) out[k] = s;
  }
  for (const k of [
    'roleCount',
    'labelCount',
    'placeholderCount',
    'idCount',
    'nameCount',
    'textCount',
  ] as const) {
    const n = num(v[k]);
    if (n !== undefined) out[k] = n;
  }
  if (Array.isArray(v.testIds)) {
    const ids = v.testIds
      .filter(isObj)
      .map((t) => ({
        attr: str(t.attr, 40) ?? '',
        value: str(t.value, 300) ?? '',
        count: num(t.count) ?? 0,
      }))
      .filter((t) => /^data-[a-z0-9_-]+$/i.test(t.attr) && t.value);
    if (ids.length) out.testIds = ids.slice(0, 5);
  }
  if (v.secret === true) out.secret = true;
  if (v.editable === true) out.editable = true;
  if (typeof v.checked === 'boolean') out.checked = v.checked;
  if (depth === 0 && v.control !== undefined) {
    const c = parseFlowElementInfo(v.control, 1);
    if (c) out.control = c;
  }
  return out;
}

/** A binding payload from the page as a record event, or null when malformed. */
export function parseFlowPageEvent(payload: unknown, ts: number): FlowRecordEvent | null {
  if (typeof payload !== 'string' || payload.length > FLOW_EVENT_MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isObj(raw)) return null;
  const el = parseFlowElementInfo(raw.el);
  switch (raw.type) {
    case 'click':
      return el
        ? { type: 'click', el, ts, ...(raw.keyboard === true ? { keyboard: true } : {}) }
        : null;
    case 'input':
      if (!el) return null;
      return { type: 'input', el, value: el.secret ? null : (str(raw.value, 10_000) ?? null), ts };
    case 'select':
      if (!el || !Array.isArray(raw.values)) return null;
      {
        // Kept whole (bounded only against abuse): the step check refuses what replay cannot do.
        const values = raw.values.filter((x): x is string => typeof x === 'string').slice(0, 1000);
        const labels = Array.isArray(raw.labels)
          ? raw.labels.filter((x): x is string => typeof x === 'string').slice(0, 1000)
          : null;
        return {
          type: 'select',
          el,
          values,
          ...(labels && labels.length === values.length ? { labels } : {}),
          ts,
        };
      }
    case 'check':
      return el && typeof raw.checked === 'boolean'
        ? { type: 'check', el, checked: raw.checked, ts }
        : null;
    case 'file':
      if (!el || !Array.isArray(raw.files)) return null;
      return {
        type: 'file',
        el,
        files: raw.files
          .filter((x): x is string => typeof x === 'string' && x.length <= 255)
          .slice(0, 1000),
        ts,
      };
    case 'key':
      return raw.key === 'Enter' || raw.key === 'Escape'
        ? { type: 'key', key: raw.key, el, ts }
        : null;
    case 'secret':
      return el ? { type: 'secret', el, ts } : null;
    default:
      return null;
  }
}

// ------------------------------------------------------------- shell commands

/** What the window's page asks of flow recording and the run prompt. */
export type FlowCommand =
  | { op: 'flowRecord' }
  | { op: 'flowSave'; name: string }
  | { op: 'flowDiscard' }
  | { op: 'flowDeleteStep'; index: number }
  | { op: 'flowPlaceholder'; index: number }
  | { op: 'flowPromptAnswer'; values: Record<string, string> }
  | { op: 'flowPromptCancel' };

export function parseFlowCommand(raw: unknown): FlowCommand | null {
  if (!isObj(raw)) return null;
  switch (raw.op) {
    case 'flowRecord':
    case 'flowDiscard':
    case 'flowPromptCancel':
      return { op: raw.op };
    case 'flowSave': {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      return name && name.length <= FLOW_NAME_MAX ? { op: 'flowSave', name } : null;
    }
    case 'flowDeleteStep':
    case 'flowPlaceholder':
      return Number.isInteger(raw.index) &&
        (raw.index as number) >= 0 &&
        (raw.index as number) < FLOW_MAX_STEPS
        ? { op: raw.op, index: raw.index as number }
        : null;
    case 'flowPromptAnswer': {
      if (!isObj(raw.values)) return null;
      const values = nameDict<string>();
      for (const [k, v] of Object.entries(raw.values).slice(0, FLOW_MAX_PLACEHOLDERS)) {
        if (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === 'string' && v.length <= 10_000)
          values[k] = v;
      }
      return { op: 'flowPromptAnswer', values };
    }
    default:
      return null;
  }
}

// ------------------------------------------------------------- saving

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Save a flow under `.agent-hub/flows/` in the session folder, never over an
 * existing file (a second "Login" is saved as login-2.json). The folder must
 * stay inside the session folder after realpath.
 */
export async function saveFlowFile(
  folder: string,
  flow: FlowFile,
  fs: Pick<typeof fsp, 'realpath' | 'mkdir' | 'writeFile'> = fsp,
): Promise<{ ok: true; relative: string } | { ok: false; error: string }> {
  // A recording is saved only as a flow the loader accepts, so it can always be run, edited and exported.
  const parsed = parseFlowFile(JSON.parse(serializeFlow(flow)));
  if (!parsed.ok) {
    return {
      ok: false,
      error: `The flow is not valid, so it was not saved: ${parsed.errors.join('; ')}`,
    };
  }
  let root: string;
  try {
    root = await fs.realpath(folder);
  } catch {
    return { ok: false, error: 'The session folder is not on this computer.' };
  }
  const dir = path.join(root, FLOWS_DIR);
  await fs.mkdir(dir, { recursive: true });
  const realDir = await fs.realpath(dir);
  if (!isInside(root, realDir)) {
    return { ok: false, error: `${FLOWS_DIR} leads outside the session folder.` };
  }
  const slug = flowSlug(flow.name);
  const text = serializeFlow(parsed.flow);
  for (let i = 1; i < 100; i++) {
    const file = path.join(realDir, `${i === 1 ? slug : `${slug}-${i}`}.json`);
    try {
      await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' });
      return { ok: true, relative: path.relative(root, file) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { ok: false, error: `Saving failed: ${(err as Error).message}` };
      }
    }
  }
  return { ok: false, error: 'Too many flows with that name.' };
}

// ------------------------------------------------------------- recorder

export interface FlowRecorderCapture {
  command(tabId: number, method: string, params?: object): Promise<any>;
  watchProtocol(
    tabId: number,
    watcher: (method: string, params: any, sessionId: string | undefined) => void,
  ): () => void;
  /** `since` marks the attachment: a new one means the page session (and all set up on it) is new. */
  attachState(tabId: number): { state: string; since?: number } | null;
}

export interface FlowRecorderDeps {
  capture: FlowRecorderCapture;
  /** The session folder; flows are saved in it. */
  folder(): string | null;
  /** Whether an agent op holds the tab now: its input is not the person's. */
  agentHolds(tabId: number): boolean;
  onChange(): void;
  /**
   * The person's file choice for a file input while recording, shown by the
   * app instead of the page's own chooser so the flow can keep each file's
   * path in the session folder. Absolute paths, or null when cancelled.
   * Without it, file choices are not recorded.
   */
  chooseFiles?(opts: { multiple: boolean; defaultPath: string | null }): Promise<string[] | null>;
  /** realpath, for checking chosen files are in the session folder. */
  realpath?: (p: string) => Promise<string>;
  now?: () => number;
  save?: typeof saveFlowFile;
  log?: (message: string) => void;
  /** Seals secret fills to their site when saved, and checks seals when a run holds values. */
  sealer?: FlowSiteSealer;
}

/** An http(s) page's origin, or null. */
function webOrigin(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * The origin of the document that opened a JavaScript dialog, from Chromium's
 * event: the top page's origin when its main frame opened it, otherwise the
 * opening frame's URL (a cross-origin iframe can open a prompt, and its answer
 * belongs to that iframe's site, not the page around it). Null when the frame
 * has no http(s) URL of its own (about:blank, srcdoc): such a prompt is
 * answered only by the person.
 */
export function dialogOpenerOrigin(
  params: { frameId?: unknown; url?: unknown } | null | undefined,
  mainFrameId: string | null,
  pageOrigin: string | null,
): string | null {
  if (typeof params?.frameId === 'string' && params.frameId === mainFrameId) return pageOrigin;
  return webOrigin(params?.url);
}

/**
 * Each secret fill and each recorded prompt answer with a site gets the app's
 * seal over (placeholder, site, use); others lose any seal.
 */
export function sealFlowSteps(steps: FlowStep[], sealer: FlowSiteSealer | undefined): FlowStep[] {
  return steps.map((step) => {
    let s = step as FlowStep & {
      siteSeal?: string;
      dialogPlaceholder?: string;
      dialogSite?: string;
      dialogSiteSeal?: string;
    };
    if (s.action === 'fill') {
      const { siteSeal: _old, ...rest } = s;
      s =
        sealer && rest.placeholder && rest.site
          ? { ...rest, siteSeal: sealer.seal(rest.placeholder, rest.site) }
          : rest;
    }
    if ('dialogSite' in s || 'dialogSiteSeal' in s) {
      const { dialogSiteSeal: _old, ...rest } = s;
      s =
        sealer && rest.dialogPlaceholder && rest.dialogSite
          ? {
              ...rest,
              dialogSiteSeal: sealer.seal(rest.dialogPlaceholder, rest.dialogSite, 'prompt'),
            }
          : rest;
    }
    return s as FlowStep;
  });
}

export interface FlowStepView {
  text: string;
  /** A fill whose value the person can turn into a placeholder. */
  canPlaceholder: boolean;
}

export interface FlowRecorderView {
  state: 'idle' | 'recording' | 'naming';
  tabId: number | null;
  steps: FlowStepView[];
  message: string | null;
  /** A flow run waiting for the person to type placeholder values. */
  prompt: { runId: string; flow: string; fields: Array<{ name: string; label: string }> } | null;
}

export function createFlowRecorder(deps: FlowRecorderDeps) {
  const now = deps.now ?? Date.now;
  const save = deps.save ?? saveFlowFile;
  const log = deps.log ?? (() => {});
  let state: FlowRecorderView['state'] = 'idle';
  let tabId: number | null = null;
  let builder = createFlowStepBuilder();
  /** The recording a save is writing, so a second Save of it waits its turn. */
  let saving: ReturnType<typeof createFlowStepBuilder> | null = null;
  let message: string | null = null;
  let messageTimer: ReturnType<typeof setTimeout> | null = null;
  /** A note under the toolbar; it goes by itself once nothing is being recorded or named. */
  function say(text: string) {
    message = text;
    if (messageTimer) clearTimeout(messageTimer);
    messageTimer = setTimeout(() => {
      messageTimer = null;
      if (message === text) {
        message = null;
        deps.onChange();
      }
    }, FLOW_MESSAGE_MS);
    messageTimer.unref?.();
  }
  let startedAt = '';
  let lastClickAt = 0;
  let unwatch: (() => void) | null = null;
  let scriptId: string | null = null;
  let mainFrameId: string | null = null;
  let typedNavigationAt = -Infinity;
  /**
   * Whether a navigation now is the one the person started from the toolbar
   * (address bar, back, forward, reload). One rule for full-page and
   * in-page (hash, history API) navigations alike.
   */
  const typedNow = (ts: number) => {
    // Used by one navigation: a redirect right after it is the page's, not the person's.
    const typed = ts - typedNavigationAt < 1500;
    if (typed) typedNavigationAt = -Infinity;
    return typed;
  };
  let chosenFiles: { ts: number; relative: string[] | null } | null = null;
  /** The JavaScript dialog open in the recorded tab, if any. */
  let openDialog: { type: string; message: string; origin: string | null } | null = null;
  const secrets = createFlowRunSecrets({
    now,
    onChange: () => deps.onChange(),
    ...(deps.sealer ? { sealer: deps.sealer } : {}),
  });
  /** The recorded tab's main document origin, from Chromium: the site fills are typed on. */
  let pageOrigin: string | null = null;

  function add(ev: FlowRecordEvent) {
    if (ev.type === 'file') {
      // Only files chosen through the app's chooser have a known path in the session folder.
      const chosen =
        chosenFiles && ev.ts - chosenFiles.ts <= FLOW_FILE_CHOICE_WINDOW_MS ? chosenFiles : null;
      chosenFiles = null;
      if (!chosen || !chosen.relative) {
        say(
          chosen
            ? 'The upload was not recorded: choose files inside the session folder so the flow can find them again.'
            : 'The upload was not recorded: choose the file with the file button, not by dragging it in.',
        );
        deps.onChange();
        return;
      }
      ev = { ...ev, files: chosen.relative };
    }
    builder.add(ev);
    if (ev.type === 'click') lastClickAt = ev.ts;
    const problem = builder.problem();
    if (builder.full() && state === 'recording') {
      say(`Recording stopped: a flow holds at most ${FLOW_MAX_STEPS} steps.`);
      void stop();
    } else if (problem) say(problem);
    deps.onChange();
  }

  /** The person opened a file input's chooser: the app asks, sets the files, and keeps their paths. */
  /**
   * Whether work started for the recording of tab `id` may still act: the same
   * recording (its builder), still recording that tab, still installed on its
   * current connection, and not held by an agent op. Every asynchronous
   * completion checks this before touching the page or the recording.
   */
  function stillFor(id: number, recording: ReturnType<typeof createFlowStepBuilder>): boolean {
    return (
      builder === recording &&
      state === 'recording' &&
      tabId === id &&
      installed === id &&
      !deps.agentHolds(id)
    );
  }

  async function chooseFor(id: number, params: { backendNodeId?: number; mode?: string }) {
    if (!deps.chooseFiles || typeof params?.backendNodeId !== 'number') return;
    const recording = builder;
    // A choice that never reached its input is not carried over to this one.
    chosenFiles = null;
    const folder = deps.folder();
    const picked = await deps.chooseFiles({
      multiple: params.mode === 'selectMultiple',
      defaultPath: folder,
    });
    if (!picked || !picked.length) return;
    const realpath = deps.realpath ?? fsp.realpath;
    let relative: string[] | null = null;
    if (folder) {
      try {
        const root = await realpath(folder);
        const rel: string[] = [];
        for (const f of picked) {
          const real = await realpath(f);
          if (!isInside(root, real)) throw new Error('outside');
          rel.push(path.relative(root, real).split(path.sep).join('/'));
        }
        relative = rel;
      } catch {
        relative = null;
      }
    }
    // The person may have stopped, discarded or moved on while choosing: a
    // stale choice is dropped, never set on a page no longer recorded.
    if (!stillFor(id, recording)) return;
    // Stored before the files are set: Chromium fires the input's change event
    // (and so the page's file event) while DOM.setFileInputFiles is still running.
    const choice = { ts: now(), relative };
    chosenFiles = choice;
    try {
      await deps.capture.command(id, 'DOM.setFileInputFiles', {
        files: picked,
        backendNodeId: params.backendNodeId,
      });
    } catch (err) {
      // The files were not set: this choice must not label a later change.
      if (chosenFiles === choice) chosenFiles = null;
      throw err;
    }
  }

  /**
   * Setup and teardown run one at a time, in the order asked: a stop while a
   * start is still installing runs its teardown after that install finishes,
   * so a slow install can never leave its watcher behind (and record every
   * event twice after a restart).
   */
  let lifecycle: Promise<unknown> = Promise.resolve();
  function serial(fn: () => Promise<void>): Promise<void> {
    const run = lifecycle.then(fn, fn);
    lifecycle = run.catch(() => null);
    return run;
  }
  /** The tab the recorder script and watcher are installed on now. */
  let installed: number | null = null;
  /** The attachment the installation was made on. */
  let installedOn: number | undefined;

  /**
   * Make what is installed match what should be recorded: the recorded tab
   * while recording, nothing otherwise. Every change of state (start, stop,
   * discard, following a popup, a closed tab, closing the window) only sets
   * the state and calls this. Runs are serialized, and the wanted tab is
   * read again after every await, so a setup that a Stop or Discard
   * overtook is torn down instead of left running.
   */
  function reconcile(): Promise<void> {
    return serial(async () => {
      for (let guard = 0; guard < 10; guard++) {
        const want = state === 'recording' ? tabId : null;
        if (installed === want) return;
        if (installed !== null) {
          const was = installed;
          installed = null;
          await uninstallNow(was).catch(() => null);
          continue;
        }
        if (want === null) return;
        // A new tab's capture attaches as it is created; give it a moment.
        for (let i = 0; i < 20 && deps.capture.attachState(want)?.state !== 'recording'; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if ((state === 'recording' ? tabId : null) !== want) break;
        }
        if ((state === 'recording' ? tabId : null) !== want) continue;
        if (deps.capture.attachState(want)?.state !== 'recording') {
          // Nothing can be set up while the tab's DevTools connection is off;
          // connectionChanged runs this again when it is back.
          say("Recording waits: turn the tab's Rec back on to keep recording.");
          deps.onChange();
          return;
        }
        installed = want;
        installedOn = deps.capture.attachState(want)?.since;
        try {
          await installNow(want);
        } catch (err) {
          log(`[flows] recording tab ${want} failed: ${(err as Error)?.message ?? err}`);
          installed = null;
          await uninstallNow(want).catch(() => null);
          if (state === 'recording' && tabId === want) {
            state = builder.steps().length ? 'naming' : 'idle';
            say('This tab could not be recorded. Reload it and try again.');
            deps.onChange();
          }
          return;
        }
      }
    });
  }

  async function installNow(id: number) {
    const c = deps.capture;
    // Navigation events need the Page domain on; the recorder does not enable
    // it, and the inspector turns it off after its reads unless it is held.
    holdDomain(c, id, 'Page', true);
    await c.command(id, 'Page.enable');
    await c.command(id, 'Runtime.addBinding', {
      name: FLOW_RECORDER_BINDING,
      executionContextName: FLOW_RECORDER_WORLD,
    });
    const added = await c.command(id, 'Page.addScriptToEvaluateOnNewDocument', {
      source: FLOW_RECORDER_SCRIPT,
      worldName: FLOW_RECORDER_WORLD,
    });
    scriptId = typeof added?.identifier === 'string' ? added.identifier : null;
    const tree = await c.command(id, 'Page.getFrameTree');
    mainFrameId = tree?.frameTree?.frame?.id ?? null;
    const top = tree?.frameTree?.frame;
    if (top?.url !== undefined) {
      pageOrigin =
        (isFlowSiteOrigin(top.securityOrigin) ? top.securityOrigin : null) ?? webOrigin(top.url);
    }
    if (mainFrameId) {
      const world = await c.command(id, 'Page.createIsolatedWorld', {
        frameId: mainFrameId,
        worldName: FLOW_RECORDER_WORLD,
      });
      await c.command(id, 'Runtime.evaluate', {
        expression: FLOW_RECORDER_SCRIPT,
        contextId: world.executionContextId,
      });
    }
    if (deps.chooseFiles)
      await c.command(id, 'Page.setInterceptFileChooserDialog', { enabled: true });
    unwatch = c.watchProtocol(id, (method, params, sessionId) => {
      if (sessionId || state !== 'recording' || tabId !== id) return;
      const mainNavigation =
        method === 'Page.frameNavigated' && params?.frame && !params.frame.parentId;
      // Bookkeeping first: the main frame's id is needed whoever navigated.
      if (mainNavigation) {
        mainFrameId = params.frame.id ?? mainFrameId;
        // Whoever navigated, later typing happens on this page's site, so the
        // origin is kept even while an agent op holds the tab.
        pageOrigin =
          (isFlowSiteOrigin(params.frame.securityOrigin) ? params.frame.securityOrigin : null) ??
          webOrigin(params.frame.url);
      }
      // One boundary for everything recorded: while an agent op holds the tab,
      // nothing that happens in it (input, file choices, navigations) is the person's.
      if (deps.agentHolds(id)) return;
      if (method === 'Runtime.bindingCalled' && params?.name === FLOW_RECORDER_BINDING) {
        const ev = parseFlowPageEvent(params.payload, now());
        if (ev?.type === 'input') add(pageOrigin ? { ...ev, origin: pageOrigin } : ev);
        else if (ev) add(ev);
        return;
      }
      if (mainNavigation) {
        const ts = now();
        add({
          type: 'navigate',
          url: String(params.frame.url ?? ''),
          typed: typedNow(ts),
          ts,
        });
        return;
      }
      // A confirm or prompt the person answered belongs to the action that opened it.
      if (method === 'Page.javascriptDialogOpening') {
        openDialog =
          typeof params?.type === 'string'
            ? {
                type: params.type,
                message: typeof params.message === 'string' ? params.message : '',
                origin: dialogOpenerOrigin(params, mainFrameId, pageOrigin),
              }
            : null;
        return;
      }
      if (method === 'Page.javascriptDialogClosed') {
        const opened = openDialog;
        openDialog = null;
        if (
          (opened?.type === 'confirm' || opened?.type === 'prompt') &&
          typeof params?.result === 'boolean'
        ) {
          // A prompt's answer (params.userInput) is never read: it can be a
          // secret, so the step asks for it when the flow runs.
          add({
            type: 'dialog',
            accepted: params.result,
            ...(opened.type === 'prompt' && params.result
              ? { prompt: opened.message.slice(0, 80) }
              : {}),
            ...(opened.origin ? { origin: opened.origin } : {}),
            ts: now(),
          });
        }
        return;
      }
      if (method === 'Page.fileChooserOpened') {
        void chooseFor(id, params).catch((err) =>
          log(`[flows] file choice failed: ${(err as Error)?.message ?? err}`),
        );
        return;
      }
      if (method === 'Page.navigatedWithinDocument' && params?.frameId === mainFrameId) {
        const ts = now();
        add({ type: 'navigate', url: String(params.url ?? ''), typed: typedNow(ts), ts });
      }
    });
  }

  async function uninstallNow(id: number) {
    unwatch?.();
    unwatch = null;
    const c = deps.capture;
    if (c.attachState(id)?.state !== 'recording') return;
    if (scriptId) {
      await c
        .command(id, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId })
        .catch(() => null);
    }
    await c.command(id, 'Runtime.removeBinding', { name: FLOW_RECORDER_BINDING }).catch(() => null);
    if (deps.chooseFiles) {
      await c
        .command(id, 'Page.setInterceptFileChooserDialog', { enabled: false })
        .catch(() => null);
    }
    scriptId = null;
  }

  async function start(id: number, url: string): Promise<void> {
    if (state === 'recording') return;
    if (deps.capture.attachState(id)?.state !== 'recording') {
      say("Turn the tab's Rec back on (the recording dot) to record a flow.");
      deps.onChange();
      return;
    }
    builder = createFlowStepBuilder();
    state = 'recording';
    tabId = id;
    pageOrigin = webOrigin(url);
    message = null;
    startedAt = new Date(now()).toISOString();
    // The page the person starts on is the flow's first step.
    if (/^https?:/i.test(url)) builder.add({ type: 'navigate', url, typed: true, ts: now() });
    deps.onChange();
    await reconcile();
  }

  async function stop(): Promise<void> {
    if (state !== 'recording' || tabId === null) return;
    state = builder.steps().length ? 'naming' : 'idle';
    if (state === 'idle') say('Nothing was recorded.');
    deps.onChange();
    await reconcile();
  }

  return {
    /** The Record button: start on the active tab, or stop. */
    async toggle(activeTab: { id: number; url: string } | null): Promise<void> {
      if (state === 'recording') return stop();
      if (state === 'naming') return;
      if (!activeTab) {
        say('Open a page to record a flow.');
        deps.onChange();
        return;
      }
      return start(activeTab.id, activeTab.url);
    },
    async save(name: string): Promise<void> {
      if (state !== 'naming') return;
      // The builder is the recording's identity: a new recording or a discard replaces it.
      const recording = builder;
      if (saving === recording) return;
      const folder = deps.folder();
      if (!folder) {
        say('This session has no folder on this computer, so the flow cannot be saved.');
        deps.onChange();
        return;
      }
      const flow: FlowFile = {
        schemaVersion: FLOW_SCHEMA_VERSION,
        name,
        recordedAt: startedAt,
        steps: sealFlowSteps(recording.steps(), deps.sealer),
      };
      saving = recording;
      let r: Awaited<ReturnType<typeof save>>;
      try {
        r = await save(folder, flow);
      } finally {
        if (saving === recording) saving = null;
      }
      if (builder !== recording) {
        // Discarded or replaced while saving: the file stays, the current recording is left alone.
        // (state is read again: it changed while saving)
        if (r.ok && (state as FlowRecorderView['state']) === 'idle') say(`Saved ${r.relative}.`);
        deps.onChange();
        return;
      }
      if (r.ok) {
        state = 'idle';
        tabId = null;
        builder = createFlowStepBuilder();
        say(`Saved ${r.relative}. The agent can run it with flow_run.`);
      } else say(r.error);
      deps.onChange();
    },

    discard() {
      state = 'idle';
      tabId = null;
      builder = createFlowStepBuilder();
      message = null;
      deps.onChange();
      void reconcile();
    },
    deleteStep(index: number) {
      if (builder.remove(index)) deps.onChange();
    },
    toPlaceholder(index: number) {
      if (builder.toPlaceholder(index)) deps.onChange();
    },
    /** The person typed in the address bar or used back, forward or reload. */
    noteTypedNavigation() {
      typedNavigationAt = now();
    },
    /** A tab opened; a popup right after a recorded click is followed. */
    /**
     * A tab opened. Followed only when the recorded tab's own page opened it
     * (Chromium names the opener) right after the person's click there; the
     * person's New tab and other tabs' popups are not part of this flow.
     */
    async tabCreated(id: number, openerId: number | null) {
      if (state !== 'recording' || tabId === null || openerId !== tabId) return;
      if (now() - lastClickAt > FLOW_POPUP_WINDOW_MS) return;
      // A tab the agent's op opened is not the person's popup.
      if (deps.agentHolds(tabId)) return;
      add({ type: 'popup', ts: now() });
      // Recording moves to the popup; reconcile moves what is installed.
      tabId = id;
      deps.onChange();
      await reconcile();
    },
    /**
     * The tab's DevTools connection changed (paused, detached, attached
     * again). A connection that went away took the recorder's binding,
     * page script and world with it, so they are forgotten here (the
     * watcher too, so it is never doubled) and reconcile sets them up again
     * once the tab records.
     */
    connectionChanged(id: number): Promise<void> {
      if (installed !== id && !(state === 'recording' && tabId === id)) return Promise.resolve();
      return serial(async () => {
        if (installed !== id) return;
        const now = deps.capture.attachState(id);
        // Same live attachment: what was set up on it is still there.
        if (now?.state === 'recording' && now.since === installedOn) return;
        unwatch?.();
        unwatch = null;
        scriptId = null;
        installed = null;
      }).then(() => reconcile());
    },
    tabClosed(id: number) {
      if (tabId === id && state === 'recording') {
        state = builder.steps().length ? 'naming' : 'idle';
        void reconcile();
        say('The recorded tab closed, so recording stopped.');
        deps.onChange();
      }
    },
    isRecording: () => state === 'recording',
    view(): FlowRecorderView {
      return {
        state,
        tabId,
        steps: builder.steps().map((s) => ({
          text: describeFlowStep(s),
          canPlaceholder: s.action === 'fill' && s.value !== undefined,
        })),
        message,
        prompt: secrets.promptView(),
      };
    },
    secrets,
    dispose() {
      state = 'idle';
      void reconcile();
      if (messageTimer) clearTimeout(messageTimer);
      secrets.dispose();
    },
  };
}

export type FlowRecorder = ReturnType<typeof createFlowRecorder>;

// ------------------------------------------------------------- run secrets

function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      /^127(\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

interface RunEntry {
  values: Map<string, string>;
  /** Sites a held value may be used on, per use; a name absent here is the person's own value. */
  sites: Map<string, Record<FlowSealUse, Set<string>>>;
  createdAt: number;
  prompt: { flow: string; fields: FlowPlaceholder[]; state: FlowPromptState } | null;
}

/**
 * Placeholder values for flow runs, held in main per run id and never sent
 * back to the server: the server sends a run token as the text of a `type`
 * op, and `resolveText` swaps the value in just before the op runs.
 */
export function createFlowRunSecrets(
  deps: { now?: () => number; onChange?: () => void; sealer?: FlowSiteSealer } = {},
) {
  const now = deps.now ?? Date.now;
  const runs = new Map<string, RunEntry>();
  const expire = () => {
    for (const [id, r] of runs) if (now() - r.createdAt > FLOW_RUN_SECRETS_TTL_MS) runs.delete(id);
  };
  const entry = (runId: string): RunEntry => {
    expire();
    let r = runs.get(runId);
    if (!r) {
      r = { values: new Map(), sites: new Map(), createdAt: now(), prompt: null };
      runs.set(runId, r);
    }
    return r;
  };
  return {
    /**
     * Hold values for a run. With `bindings` (stored values), each value is
     * held only with the sites whose seal checks out, and is typed only on a
     * page at one of them; a value with no good site is refused, with why.
     */
    deposit(
      runId: string,
      values: Record<string, string>,
      bindings?: Record<string, FlowSiteBinding[]>,
    ): { held: string[]; refused: Array<{ name: string; reason: string }> } {
      const r = entry(runId);
      const refused: Array<{ name: string; reason: string }> = [];
      for (const [k, v] of Object.entries(values)) {
        if (!bindings) {
          r.values.set(k, v);
          r.sites.delete(k);
          continue;
        }
        const own = ownValue(bindings, k);
        const list = Array.isArray(own) ? own : [];
        const sites: Record<FlowSealUse, Set<string>> = { fill: new Set(), prompt: new Set() };
        const bad: string[] = [];
        for (const b of list) {
          if (!isFlowSiteOrigin(b?.site) || typeof b.seal !== 'string') continue;
          const use: FlowSealUse = b.use === 'prompt' ? 'prompt' : 'fill';
          if (!deps.sealer || !deps.sealer.verify(k, b.site, b.seal, use)) {
            bad.push(b.site);
            continue;
          }
          sites[use].add(b.site);
          // A loopback origin the run moved the flow to stands in for the sealed one.
          if (typeof b.rebasedTo === 'string' && isLoopbackOrigin(b.rebasedTo)) {
            sites[use].add(b.rebasedTo);
          }
        }
        if (bad.length || !(sites.fill.size || sites.prompt.size)) {
          refused.push({
            name: k,
            reason: bad.length
              ? `the site this flow types it on (${bad.join(', ')}) was not sealed by this app when the person recorded it: the flow was edited to point there, or recorded on another computer. The stored value is not sent there.`
              : 'the flow has no recorded site for it, so the stored value is not sent.',
          });
          continue;
        }
        r.values.set(k, v);
        r.sites.set(k, sites);
      }
      return { held: [...r.values.keys()], refused };
    },
    /** Ask the person for values in the Browser view; one prompt at a time. */
    ask(runId: string, flow: string, fields: FlowPlaceholder[]): FlowPromptState {
      expire();
      for (const [id, r] of runs) {
        if (id !== runId && r.prompt?.state === 'waiting') r.prompt.state = 'cancelled';
      }
      entry(runId).prompt = { flow, fields, state: 'waiting' };
      deps.onChange?.();
      return 'waiting';
    },
    promptState(runId: string): FlowPromptState {
      expire();
      return runs.get(runId)?.prompt?.state ?? 'none';
    },
    /** The person's answer to the open prompt. */
    answer(values: Record<string, string> | null): void {
      for (const r of runs.values()) {
        if (r.prompt?.state !== 'waiting') continue;
        if (!values) r.prompt.state = 'cancelled';
        else {
          for (const f of r.prompt.fields) {
            const v = ownValue(values, f.name);
            if (typeof v === 'string' && v) {
              r.values.set(f.name, v);
              r.sites.delete(f.name);
            }
          }
          r.prompt.state = r.prompt.fields.every((f) => r.values.has(f.name)) ? 'ready' : 'waiting';
        }
      }
      deps.onChange?.();
    },
    promptView(): FlowRecorderView['prompt'] {
      for (const [runId, r] of runs) {
        if (r.prompt?.state === 'waiting') {
          return {
            runId,
            flow: r.prompt.flow,
            fields: r.prompt.fields.map((f) => ({ name: f.name, label: f.label })),
          };
        }
      }
      return null;
    },
    /**
     * The value a run token stands for, to type on a page at `origin` (or, for
     * a prompt, to answer a prompt the document at `origin` opened): a stored
     * value only on one of the sites sealed for that use. `refused` says why not.
     */
    value(
      runId: string,
      name: string,
      origin: string | null | undefined,
      use: FlowSealUse = 'fill',
    ): { value: string } | { value?: undefined; refused?: string } {
      expire();
      const r = runs.get(runId);
      const v = r?.values.get(name);
      if (v === undefined) return {};
      const sites = r!.sites.get(name)?.[use];
      if (sites && !(origin && sites.has(origin))) {
        const where = sites.size ? [...sites].join(' or ') : null;
        return {
          refused:
            use === 'prompt'
              ? where
                ? `The stored value for {${name}} only answers a prompt opened by a page at ${where}, where the person answered it when recording; this prompt was opened by ${origin ?? 'a page with no site'}, so it is not sent. Answer the prompt in the Browser view, or record the flow again.`
                : `The stored value for {${name}} was not recorded as a prompt's answer, so it is not sent to this prompt. Answer the prompt in the Browser view, or record the flow again.`
              : where
                ? `The stored value for {${name}} is only typed on ${where}, where the person recorded the field; this page is ${origin ?? 'not on a site'}.`
                : `The stored value for {${name}} was not recorded for a field, so it is not typed here.`,
        };
      }
      return { value: v };
    },
    /** Whether the run holds a value for `name` at all. */
    holds(runId: string, name: string): boolean {
      expire();
      return runs.get(runId)?.values.has(name) ?? false;
    },
    end(runId: string): void {
      const had = runs.get(runId)?.prompt?.state === 'waiting';
      runs.delete(runId);
      if (had) deps.onChange?.();
    },
    held(runId: string): string[] {
      return [...(runs.get(runId)?.values.keys() ?? [])];
    },
    dispose() {
      runs.clear();
    },
  };
}

export type FlowRunSecrets = ReturnType<typeof createFlowRunSecrets>;
