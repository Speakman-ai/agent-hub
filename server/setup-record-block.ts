/**
 * The `<agenthub:setup-record>` block an unattended setup session ends with. The
 * Hub stores what it says as given and guesses nothing from the text around it.
 */
import { z } from 'zod';
import { closeTagPatternSource } from '../shared/utils/controlTagPattern.js';
import {
  SETUP_AGENT_STOP_REASONS,
  SETUP_KINDS,
  type SetupAgentStopReason,
  type SetupKind,
} from '../shared/utils/setupRecord.js';
import {
  detectTagBlockInLastFence,
  extractJsonFromTagBody,
  stripFencedCodeBlockBodies,
} from './action-block-parsing.js';

const TAG = 'agenthub:setup-record';
const LINE = 500;
const PARAGRAPH = 2000;

/** Text that is cut rather than refused: a long sentence must not fail a run that worked. */
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.slice(0, max));

const Decision = z.object({
  question: text(LINE),
  decision: text(PARAGRAPH),
  why: text(PARAGRAPH),
  evidence: z.array(text(LINE)).min(1).max(20),
  alternative: text(LINE)
    .nullish()
    .transform((s) => s ?? null),
});
const Verification = z.object({ what: text(LINE), how: text(LINE), result: text(PARAGRAPH) });
const Undecided = z.object({ question: text(LINE), missing: text(LINE) });

const common = {
  kind: z.enum(SETUP_KINDS),
  undecided: z.array(Undecided).max(50).default([]),
};
const AGENT_REASONS = Object.keys(SETUP_AGENT_STOP_REASONS) as [
  SetupAgentStopReason,
  ...SetupAgentStopReason[],
];

export const SetupRecordBlockSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('complete'),
    ...common,
    decisions: z.array(Decision).min(1).max(50),
    verified: z.array(Verification).min(1).max(50),
  }),
  z.object({
    outcome: z.literal('stopped'),
    ...common,
    reason: z.enum(AGENT_REASONS),
    detail: text(PARAGRAPH),
    decisions: z.array(Decision).max(50).default([]),
    verified: z.array(Verification).max(50).default([]),
  }),
]);

export type SetupRecordBlock = z.infer<typeof SetupRecordBlockSchema>;

/** The body of the last block in the text that is not a quoted example, or null. */
export function findSetupRecordBlock(message: string): string | null {
  const pattern = `<${TAG}>([\\s\\S]*?)${closeTagPatternSource(TAG)}`;
  const naked = [...stripFencedCodeBlockBodies(message).matchAll(new RegExp(pattern, 'gi'))];
  if (naked.length > 0) return naked[naked.length - 1]![1]!;
  const fenced = detectTagBlockInLastFence(message, TAG);
  return fenced ? (new RegExp(pattern, 'i').exec(fenced)?.[1] ?? null) : null;
}

export function parseSetupRecordBlock(
  body: string,
  kind: SetupKind,
): { ok: true; record: SetupRecordBlock } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(extractJsonFromTagBody(body) ?? body);
  } catch {
    return { ok: false, error: 'The block is not valid JSON.' };
  }
  const parsed = SetupRecordBlockSchema.safeParse(raw);
  if (!parsed.success) {
    const error = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'block'}: ${i.message}`)
      .join('; ');
    return { ok: false, error };
  }
  if (parsed.data.kind !== kind) {
    return { ok: false, error: `kind: is ${parsed.data.kind}, but this run sets up ${kind}` };
  }
  return { ok: true, record: parsed.data };
}

const HOST_REQUESTS: Record<string, (action: HostAction) => string | undefined> = {
  approval: (a) => a.op,
  browser: (a) => (a.op === 'request_login' ? a.op : undefined),
  chrome: (a) => (a.chrome?.op === 'connect' ? 'connect' : undefined),
};

interface HostAction {
  tool: string;
  op?: string | undefined;
  target?: string | undefined;
  reason?: string | undefined;
  details?: string | undefined;
  chrome?: { op: string } | undefined;
}

/** Host actions that would hold the turn until a person answers, described for the record. */
export function hostRequestsToPerson(actions: readonly HostAction[]): string[] {
  return actions.flatMap((action) => {
    const op = HOST_REQUESTS[action.tool]?.(action);
    if (!op) return [];
    const about = [action.target, action.details, action.reason].filter(Boolean).join(': ');
    return [`${action.tool} ${op}${about ? ` (${about})` : ''}`];
  });
}

/** Cards in a reply that wait for a person, other than ask pickers, described for the record. */
export function cardsWaitingForPerson(message: string, kinds: Iterable<string>): string[] {
  const cards = [...kinds].filter((kind) => kind !== 'ask').map((kind) => `A ${kind} card.`);
  if (/(?:^|\n)\s*(?:```|~~~|<)agenthub:poller\b/.test(message)) cards.push('A poller card.');
  return cards;
}
