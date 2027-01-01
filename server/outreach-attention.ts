/**
 * Which outreach drafts need a person, and how many. The page, the count in the navigation
 * and the operations report all ask here.
 */
import { openDrafts } from './outreach-drafts-store.js';
import type { OutreachDraftRow } from './outreach-schema.js';
import { goesOutUnasked } from './outreach-send.js';
import type { Project } from './types.js';
import type { OutreachAttention, OutreachCounts } from '../shared/utils/outreach.js';

/**
 * What a person has to do with it, or null.
 *
 * A draft the Hub would not send as it is counts too, whatever the reason: a person can edit
 * it, fix the settings, send it themselves or, for somebody who may not be written to, only
 * decline it. It stays open until they do. One whose approval lapsed is `drafted` again and
 * so counts once. What the agent handed in and the Hub refused never became a draft.
 */
export function attentionOf(
  project: Project,
  row: OutreachDraftRow,
  now: number,
): OutreachAttention | null {
  if (row.state === 'unconfirmed') return 'check';
  return row.state === 'drafted' && !goesOutUnasked(project, row, now) ? 'answer' : null;
}

/**
 * `drafted` is the plain count of that state. The others are what has to be done, with
 * `mayDecide` only by this person. Left out: by whoever can.
 */
export function outreachCounts(
  project: Project,
  now: number,
  mayDecide: (row: OutreachDraftRow) => boolean = () => true,
): OutreachCounts {
  const open = openDrafts(project.id);
  const todo = open.filter(mayDecide).map((row) => attentionOf(project, row, now));
  const toAnswer = todo.filter((a) => a === 'answer').length;
  const toCheck = todo.filter((a) => a === 'check').length;
  return {
    drafted: open.filter((row) => row.state === 'drafted').length,
    ...{ toAnswer, toCheck, needsAttention: toAnswer + toCheck },
  };
}
