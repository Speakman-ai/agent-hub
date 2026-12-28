/**
 * `agenthub:forward` — a confirm-then-start card for a new session.
 *
 * Hub and Consult chats emit one of these instead of calling
 * the dispatch API themselves. The client renders the summary, a
 * ship-level dropdown, and a Session forward button. Nothing starts until
 * the person presses it.
 *
 * A block is either a fence or an XML tag wrapped around one JSON object:
 *
 * ```agenthub:forward
 * {"projectId":"app","agentId":"ada","name":"Fix login","summary":"…","prompt":"…","mode":"manual"}
 * ```
 *
 * The prompt may contain code fences inside its JSON string. Extraction
 * walks the object with string-aware braces, so those fences are not the
 * closer. A block with no closer is left in the text (a partial stream).
 */

import {
  FINALIZE_AUTOMATION_LABELS,
  SESSION_MODE_LABELS,
  finalizeAutomationLabel,
} from './sessionLabels.js';

export const SESSION_FORWARD_MODES = ['manual', 'review', 'push', 'merge', 'consult'] as const;

export type SessionForwardMode = (typeof SESSION_FORWARD_MODES)[number];

/** Ship levels for a dev project. */
export const SESSION_FORWARD_BUILD_MODES: readonly SessionForwardMode[] = [
  'manual',
  'review',
  'push',
  'merge',
];

/** Workflow projects have no build or ship levels, only a consult chat. */
export const SESSION_FORWARD_WORKFLOW_MODES: readonly SessionForwardMode[] = ['consult'];

export const SESSION_FORWARD_MODE_OPTIONS: ReadonlyArray<{
  value: SessionForwardMode;
  label: string;
  description: string;
}> = [
  {
    value: 'manual',
    label: FINALIZE_AUTOMATION_LABELS.manual,
    description: 'Stay in the loop with the agent and ship it yourself',
  },
  {
    value: 'review',
    label: FINALIZE_AUTOMATION_LABELS.review,
    description: 'Tests and a review run after every turn; you push',
  },
  {
    value: 'push',
    label: FINALIZE_AUTOMATION_LABELS.push,
    description: 'Build, review, test, and push — no auto-merge',
  },
  {
    value: 'merge',
    label: FINALIZE_AUTOMATION_LABELS.merge,
    description: 'Build, review, test, push, and auto-merge when it is available',
  },
  {
    value: 'consult',
    label: SESSION_MODE_LABELS.consult,
    description: 'A chat on that workflow project; nothing is built or shipped',
  },
];

const MAX_PROMPT = 50_000;
const MAX_SUMMARY = 2_000;
const MAX_NAME = 120;
const CARD_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export interface ExtractedForward {
  forwardId: string;
  projectId: string;
  agentId: string;
  name: string;
  summary: string;
  prompt: string;
  mode: SessionForwardMode;
  /**
   * Set when the block named no known mode. `mode` then holds `manual` only as
   * a placeholder; consumers that know the target project resolve the card to
   * its default with {@link forwardSuggestedMode}.
   */
  modeDefaulted?: true;
  /** Kanban card the session works, set by an epic manager's forward cards. */
  cardId?: string;
  /**
   * Why the server would refuse to start this card, set when it was posted.
   * Never read from the block itself. The card renders disabled with it.
   */
  refusedReason?: string;
  /** Read from text still streaming, so the server has not checked it yet. */
  unchecked?: true;
}

export interface ForwardExtractionResult {
  strippedText: string;
  forwards: ExtractedForward[];
}

const OPENER_RE = /(?:```+|~~~+)[^\n]*agenthub:forward(?![\w:-])|<agenthub:forward>/gi;

export function sessionForwardModeLabel(mode: string | null | undefined): string {
  return (
    SESSION_FORWARD_MODE_OPTIONS.find((option) => option.value === mode)?.label ??
    finalizeAutomationLabel(mode)
  );
}

export function isSessionForwardMode(value: unknown): value is SessionForwardMode {
  return typeof value === 'string' && (SESSION_FORWARD_MODES as readonly string[]).includes(value);
}

export function parseSessionForwardMode(value: unknown): SessionForwardMode {
  return isSessionForwardMode(value) ? value : 'manual';
}

/**
 * The mode a new session in this project starts at when nobody picks one:
 * consult for a workflow project, else the project's `defaultSessionMode`
 * (the caller's default automation level, served on the project), else Build.
 */
export function projectDefaultSessionMode(
  project: { mode?: string | null; defaultSessionMode?: unknown } | null | undefined,
): SessionForwardMode {
  if (project?.mode === 'workflow') return 'consult';
  const stored = project?.defaultSessionMode;
  return typeof stored === 'string' &&
    (SESSION_FORWARD_BUILD_MODES as readonly string[]).includes(stored)
    ? (stored as SessionForwardMode)
    : 'manual';
}

/**
 * The mode a forward card suggests: the one its block named, or the target
 * project's default when the block named none or an unknown one.
 */
export function forwardSuggestedMode(
  forward: Pick<ExtractedForward, 'mode' | 'modeDefaulted'>,
  project: { mode?: string | null; defaultSessionMode?: unknown } | null | undefined,
): SessionForwardMode {
  if (!forward.modeDefaulted || !project) return forward.mode;
  return projectDefaultSessionMode(project);
}

/**
 * Modes the card offers for its target. `workflow` is null while the project
 * list has not loaded; then a `consult` suggestion is the only hint we have.
 */
export function sessionForwardModesFor(
  workflow: boolean | null | undefined,
  suggested: SessionForwardMode,
): readonly SessionForwardMode[] {
  const isWorkflow = workflow ?? suggested === 'consult';
  return isWorkflow ? SESSION_FORWARD_WORKFLOW_MODES : SESSION_FORWARD_BUILD_MODES;
}

/** The suggested mode when the target allows it, else the target's first mode. */
export function initialSessionForwardMode(
  allowed: readonly SessionForwardMode[],
  suggested: SessionForwardMode,
): SessionForwardMode {
  return allowed.includes(suggested) ? suggested : (allowed[0] ?? 'manual');
}

/**
 * Where a card remembers the session it started. One card occurrence owns one
 * key: the account and server, the chat and message it was posted in, and its
 * position among same-id cards in that message. Asking for the same work in
 * another message or chat gets a fresh card.
 */
export function sessionForwardStorageKey(scope: {
  owner: string;
  sessionId: string | null | undefined;
  messageId: string | number | null | undefined;
  forwardId: string;
  occurrence: number;
}): string | null {
  if (!scope.sessionId || scope.messageId == null || scope.messageId === '') return null;
  return [
    'agenthub.sessionForward',
    scope.owner,
    scope.sessionId,
    String(scope.messageId),
    scope.forwardId,
    String(scope.occurrence),
  ]
    .map((part) => encodeURIComponent(part))
    .join(':');
}

interface ForwardEventLike {
  type?: string;
  forwardId?: unknown;
}

/**
 * Card bookkeeping for one message's event list.
 *
 * A card streams as `assistant_text` partials, then its final frame is lifted
 * into an explicit `session_forward` event with no final text, so the partials
 * are never superseded. `takenByEvent` reports a text-derived card that a later
 * explicit event will render, so the reducer drops the copy. `occurrence`
 * numbers rendered cards per id so two identical requests stay separate.
 */
export function createSessionForwardTracker(events: Array<ForwardEventLike | null | undefined>) {
  const explicit = new Map<string, number[]>();
  events.forEach((event, index) => {
    if (event?.type !== 'session_forward' || typeof event.forwardId !== 'string') return;
    const list = explicit.get(event.forwardId) ?? [];
    list.push(index);
    explicit.set(event.forwardId, list);
  });
  const seen = new Map<string, number>();
  return {
    takenByEvent(forwardId: string, fromIndex: number): boolean {
      const list = explicit.get(forwardId);
      if (!list) return false;
      const at = list.findIndex((index) => index >= fromIndex);
      if (at < 0) return false;
      list.splice(at, 1);
      return true;
    },
    occurrence(forwardId: string): number {
      const next = seen.get(forwardId) ?? 0;
      seen.set(forwardId, next + 1);
      return next;
    },
  };
}

function forwardIdFor(projectId: string, agentId: string, name: string, prompt: string): string {
  const source = `${projectId}\0${agentId}\0${name}\0${prompt}`;
  let hash = 0;
  for (let i = 0; i < source.length; i++) {
    hash = (Math.imul(31, hash) + source.charCodeAt(i)) | 0;
  }
  return `fwd-${(hash >>> 0).toString(36)}`;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function normalizeForward(value: unknown): ExtractedForward | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  // projectId may be left out: consumers resolve it from the agent, which
  // belongs to exactly one project (see resolveForwardProjectId).
  const projectId = typeof row.projectId === 'string' ? row.projectId.trim() : '';
  const agentId = typeof row.agentId === 'string' ? row.agentId.trim() : '';
  // Epic manager wakes ask for a "brief", and models name the field after it.
  const promptSource =
    typeof row.prompt === 'string' && row.prompt.trim()
      ? row.prompt
      : typeof row.brief === 'string'
        ? row.brief
        : '';
  const prompt = promptSource.trim();
  if (!agentId || !prompt) return null;
  const summarySource = typeof row.summary === 'string' ? row.summary.trim() : '';
  const summary = clip(summarySource || prompt, MAX_SUMMARY);
  const nameSource = typeof row.name === 'string' ? row.name.trim() : '';
  const name = clip(nameSource || summary.split('\n')[0] || 'New session', MAX_NAME);
  const suppliedId = typeof row.id === 'string' ? row.id.trim() : '';
  const forwardId = /^[A-Za-z0-9_-]{1,80}$/.test(suppliedId)
    ? suppliedId
    : forwardIdFor(projectId, agentId, name, prompt);
  const cardId = typeof row.cardId === 'string' ? row.cardId.trim() : '';
  return {
    forwardId,
    projectId,
    agentId,
    name,
    summary,
    prompt: clip(prompt, MAX_PROMPT),
    mode: parseSessionForwardMode(row.mode),
    ...(isSessionForwardMode(row.mode) ? {} : { modeDefaulted: true as const }),
    ...(CARD_ID_RE.test(cardId) ? { cardId } : {}),
  };
}

/**
 * The project a forward starts in: its own `projectId`, else the project of
 * its agent. Empty when neither is known yet (agents still loading).
 */
export function resolveForwardProjectId(
  forward: Pick<ExtractedForward, 'projectId' | 'agentId'>,
  agentProjectId: (agentId: string) => string | null | undefined,
): string {
  return forward.projectId || agentProjectId(forward.agentId) || '';
}

interface ForwardTargetProject {
  id: string;
  remoteLink?: {
    hubUrl?: string | null;
    projectId?: string | null;
    gateway?: boolean | null;
  } | null;
}

interface ForwardTargetAgent {
  id: string;
  projectId?: string | null;
}

const HUB_AGENT_ID_RE = /^hub~[0-9a-f]{12}~(.+)$/;

function gatewayLink(
  project: ForwardTargetProject | null | undefined,
): { hubUrl: string; projectId: string } | null {
  const link = project?.remoteLink;
  if (!link?.gateway || !link.hubUrl || !link.projectId) return null;
  return { hubUrl: link.hubUrl.replace(/\/+$/, '').toLowerCase(), projectId: link.projectId };
}

/**
 * The project and agent a forward starts with, as the server this client
 * talks to names them. A card in a chat served by a Hub through the desktop
 * gateway carries that Hub's ids inside its message text, which the gateway
 * never rewrites: there a Hub project id becomes the local project linking it
 * (the chat's own first, since an archived local copy can share the Hub's id),
 * and a Hub agent id becomes its namespaced row (`hub~<hub key>~<agent>`).
 * Everywhere else this is `resolveForwardProjectId` with the agent unchanged.
 */
export function resolveForwardTarget(
  forward: Pick<ExtractedForward, 'projectId' | 'agentId'>,
  context: {
    chatProjectId?: string | null;
    projects?: ReadonlyArray<ForwardTargetProject> | null;
    agents?: ReadonlyArray<ForwardTargetAgent> | null;
  },
): { projectId: string; agentId: string } {
  const projects = context.projects ?? [];
  const agents = context.agents ?? [];
  const agentProjectId = (agentId: string) => agents.find((a) => a?.id === agentId)?.projectId;
  const chatProject = context.chatProjectId
    ? projects.find((p) => p?.id === context.chatProjectId)
    : undefined;
  const chatLink = gatewayLink(chatProject);
  if (!chatProject || !chatLink) {
    return {
      projectId: resolveForwardProjectId(forward, agentProjectId),
      agentId: forward.agentId,
    };
  }

  // Linked projects on the chat's Hub, the chat's own first.
  const onHub = [
    chatProject,
    ...projects.filter(
      (p) => p !== chatProject && p?.id && gatewayLink(p)?.hubUrl === chatLink.hubUrl,
    ),
  ];
  const namespaced = HUB_AGENT_ID_RE.exec(forward.agentId) ? forward.agentId : null;
  const hubAgentIn = (projectId: string): string | null => {
    if (namespaced) return agentProjectId(namespaced) === projectId ? namespaced : null;
    const row = agents.find(
      (a) => a?.projectId === projectId && HUB_AGENT_ID_RE.exec(a.id)?.[1] === forward.agentId,
    );
    return row?.id ?? null;
  };

  let projectId = '';
  if (forward.projectId) {
    const byLocalId = onHub.find((p) => p.id === forward.projectId);
    const byHubId = onHub.find((p) => gatewayLink(p)?.projectId === forward.projectId);
    // The Hub id wins: a local project with that id is the archived pre-link copy.
    projectId = byHubId?.id ?? byLocalId?.id ?? forward.projectId;
  } else {
    projectId =
      onHub.find((p) => hubAgentIn(p.id))?.id ?? resolveForwardProjectId(forward, agentProjectId);
  }
  const agentId = hubAgentIn(projectId) ?? forward.agentId;
  return { projectId, agentId };
}

/** String-aware `{...}` parse starting at `start`, which must be `{`. */
function parseJsonObject(text: string, start: number): { value: unknown; end: number } | null {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function consumeCloser(text: string, from: number, kind: 'xml' | 'fence'): number | null {
  const rest = text.slice(from);
  const match =
    kind === 'xml' ? /^\s*<\/agenthub:forward>/i.exec(rest) : /^\s*(?:```+|~~~+)/.exec(rest);
  if (!match) return null;
  return from + match[0].length;
}

export function extractForwardBlocks(text: string | null | undefined): ForwardExtractionResult {
  if (typeof text !== 'string' || !text.includes('agenthub:forward')) {
    return { strippedText: text ?? '', forwards: [] };
  }
  const spans: Array<{ start: number; end: number; forward: ExtractedForward }> = [];
  OPENER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OPENER_RE.exec(text)) !== null) {
    const kind = match[0].startsWith('<') ? 'xml' : 'fence';
    const after = match.index + match[0].length;
    const braceAt = text.indexOf('{', after);
    if (braceAt < 0 || !/^[\s]*$/.test(text.slice(after, braceAt))) continue;
    const parsed = parseJsonObject(text, braceAt);
    if (!parsed) continue;
    const closer = consumeCloser(text, parsed.end, kind);
    if (closer == null) continue;
    const forward = normalizeForward(parsed.value);
    if (!forward) continue;
    spans.push({ start: match.index, end: closer, forward });
    OPENER_RE.lastIndex = closer;
  }
  if (spans.length === 0) return { strippedText: text, forwards: [] };
  let stripped = '';
  let cursor = 0;
  const forwards: ExtractedForward[] = [];
  for (const span of spans) {
    stripped += text.slice(cursor, span.start);
    forwards.push(span.forward);
    cursor = span.end;
  }
  stripped += text.slice(cursor);
  return { strippedText: stripped.replace(/\n{3,}/g, '\n\n').trim(), forwards };
}
