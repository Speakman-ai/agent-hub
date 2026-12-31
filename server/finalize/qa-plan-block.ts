/**
 * The drafting agent's answer: one `<agenthub:qa-cases>` block at the end of
 * its reply, holding either the cases or an explicit "nothing to test". The
 * answer comes back as text rather than through the QA API so that nothing
 * exists until the server has checked it, and an organization switch during
 * the draft cannot send cases to another database.
 */
import { closeTagPatternSource } from '../../shared/utils/controlTagPattern.js';
import {
  DEFAULT_QA_SCREEN_SIZE,
  QA_SCREEN_SIZES,
  isQaScreenSize,
  type QaScreenSize,
} from '../../shared/utils/qaScreenSize.js';
import { extractJsonFromTagBody } from '../action-block-parsing.js';

export const QA_CASES_TAG = 'agenthub:qa-cases';

const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 4_000;
const MAX_COVERS_CHARS = 500;
const MAX_FEATURE_ID_CHARS = 100;
const MAX_MISSING_DATA_CHARS = 1_500;

export interface DraftedQaCase {
  title: string;
  steps: string;
  expected: string;
  /** The acceptance criterion or changed behavior the case proves. */
  covers: string;
  screenSize: QaScreenSize;
  /** The feature-map entry the case names. Only acceptance cases are asked for one. */
  featureId?: string;
  /** Records the case needs that neither the seed nor a user can create. */
  missingData?: string;
}

export type QaCasesAnswer =
  | { kind: 'cases'; cases: DraftedQaCase[] }
  | { kind: 'nothing_to_test'; reason: string }
  /** There is a block, but it cannot be used. `problem` is written for the agent. */
  | { kind: 'invalid'; problem: string };

const text = (v: unknown, max: number): string =>
  (Array.isArray(v)
    ? v.filter((x) => typeof x === 'string').join('\n')
    : typeof v === 'string'
      ? v
      : ''
  )
    .trim()
    .slice(0, max);

function parseCase(raw: unknown): DraftedQaCase | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const featureId = text(o.featureId, MAX_FEATURE_ID_CHARS);
  const missingData = text(o.missingData, MAX_MISSING_DATA_CHARS);
  const c = {
    title: text(o.title, MAX_TITLE_CHARS),
    steps: text(o.steps, MAX_TEXT_CHARS),
    expected: text(o.expected, MAX_TEXT_CHARS),
    covers: text(o.covers, MAX_COVERS_CHARS),
    screenSize: (o.screenSize ?? DEFAULT_QA_SCREEN_SIZE) as QaScreenSize,
    ...(featureId ? { featureId } : {}),
    ...(missingData ? { missingData } : {}),
  };
  return c.title && c.steps && c.expected && c.covers ? c : null;
}

/** The last answer block in `reply`, or null when there is none. */
export function parseQaCasesAnswer(reply: string): QaCasesAnswer | null {
  const open = reply.lastIndexOf(`<${QA_CASES_TAG}>`);
  if (open === -1) return null;
  const invalid = (problem: string): QaCasesAnswer => ({ kind: 'invalid', problem });
  const body = reply.slice(open + QA_CASES_TAG.length + 2);
  const close = body.search(new RegExp(closeTagPatternSource(QA_CASES_TAG), 'i'));
  if (close === -1) return invalid(`the block has no closing </${QA_CASES_TAG}> tag`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonFromTagBody(body.slice(0, close)) ?? '');
  } catch {
    return invalid('the block is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalid('the block must hold one JSON object');
  }
  const { cases, nothingToTest } = parsed as { cases?: unknown; nothingToTest?: unknown };
  const reason = text(nothingToTest, MAX_TEXT_CHARS);
  const list = Array.isArray(cases) ? cases : [];
  if (reason && list.length > 0) {
    return invalid('the block has both "cases" and "nothingToTest"; send only one');
  }
  if (reason) return { kind: 'nothing_to_test', reason };
  if (list.length === 0) {
    return invalid('the block has no cases and no "nothingToTest" reason');
  }
  const out: DraftedQaCase[] = [];
  for (const [i, raw] of list.entries()) {
    const c = parseCase(raw);
    if (!c) return invalid(`case ${i + 1} needs a non-empty title, steps, expected and covers`);
    if (!isQaScreenSize(c.screenSize)) {
      return invalid(
        `case ${i + 1} has an unknown screenSize; use ${QA_SCREEN_SIZES.join(', ')}, or leave it out`,
      );
    }
    out.push(c);
  }
  return { kind: 'cases', cases: out };
}
