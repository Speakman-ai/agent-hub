/** Records a change of a project's self-running option for its evidence log. */
import { describeAlwaysAsk, getAlwaysAskKind } from './always-ask-kinds.js';
import { recordEvidence } from './security-evidence-store.js';
import { getUserById } from './users-store.js';
import type { ProjectAutonomy } from '../shared/utils/projectAutonomy.js';
import {
  OUTREACH_KIND_LABELS,
  OUTREACH_SENDABLE,
  outreachSettings,
} from '../shared/utils/outreach.js';
import { PRODUCT_OWNER_LIMITS, PRODUCT_OWNER_SETTING_KEYS } from '../shared/utils/productOwner.js';

const usd = (cap: number | null | undefined): string => (cap == null ? 'none' : `$${cap}`);
const levelName = (level: string): string =>
  level === 'supervised' ? 'Supervised' : 'Self-running';
const nameOf = (userId: string | null): string =>
  (userId && getUserById(userId)?.username) || 'nobody';

export function autonomyChanges(before: ProjectAutonomy, after: ProjectAutonomy): string[] {
  const changes: string[] = [];
  const change = (what: string, from: string, to: string): void => {
    if (from !== to) changes.push(`${what}: ${from} to ${to}`);
  };
  if (before.enabled !== after.enabled) changes.push(`Turned ${after.enabled ? 'on' : 'off'}`);
  if (before.paused !== after.paused) changes.push(after.paused ? 'Paused' : 'Resumed');
  change('Level', levelName(before.level), levelName(after.level));
  change('Runs as', nameOf(before.ownerUserId), nameOf(after.ownerUserId));
  const caps = [
    ['Daily model spend cap', before.modelSpend?.dailyUsd, after.modelSpend?.dailyUsd],
    ['Monthly model spend cap', before.modelSpend?.monthlyUsd, after.modelSpend?.monthlyUsd],
    ['Monthly total cap', before.totalSpend?.monthlyUsd, after.totalSpend?.monthlyUsd],
  ] as const;
  for (const [what, from, to] of caps) change(what, usd(from), usd(to));
  const asks = (autonomy: ProjectAutonomy) =>
    new Set([
      ...(autonomy.alwaysAsk ?? []),
      // A kind that came with a later version is asked about without being in the list.
      ...describeAlwaysAsk(autonomy).flatMap((k) => (k.asks ? [k.kind] : [])),
    ]);
  const [asked, asksNow] = [asks(before), asks(after)];
  const label = (kind: string) => getAlwaysAskKind(kind)?.label ?? kind;
  for (const kind of asksNow) if (!asked.has(kind)) changes.push(`Always asks: ${label(kind)}`);
  for (const kind of asked) if (!asksNow.has(kind)) changes.push(`No longer asks: ${label(kind)}`);
  for (const key of PRODUCT_OWNER_SETTING_KEYS) {
    const { label: what, default: fallback } = PRODUCT_OWNER_LIMITS[key];
    const value = (autonomy: ProjectAutonomy) => String(autonomy.productOwner?.[key] ?? fallback);
    change(what, value(before), value(after));
  }
  const [was, is] = [outreachSettings(before.outreach), outreachSettings(after.outreach)];
  for (const kind of OUTREACH_SENDABLE) {
    const what = `${OUTREACH_KIND_LABELS[kind]}s a day without asking`;
    change(what, String(was.dailyLimits[kind]), String(is.dailyLimits[kind]));
  }
  change('Outreach runs every (days)', String(was.everyDays), String(is.everyDays));
  if (was.senderName !== is.senderName || was.senderAddress !== is.senderAddress) {
    changes.push('Sender of outreach messages changed');
  }
  return changes;
}

/** `by` is null for a change Agent Hub made. Never throws: the change itself is stored. */
export function recordAutonomyChange(
  projectId: string,
  before: ProjectAutonomy | undefined,
  after: ProjectAutonomy,
  by: string | null,
  now = Date.now(),
): void {
  try {
    const changes = before ? autonomyChanges(before, after) : [];
    if (changes.length === 0) return;
    recordEvidence(projectId, {
      ...{ kind: 'autonomy', at: now, sourceKey: `autonomy:${now}:${changes.join('|')}` },
      data: { changes, by },
    });
  } catch (err) {
    console.error(`[autonomy] ${projectId}: the change was not added to the evidence log:`, err);
  }
}
