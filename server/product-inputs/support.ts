/** What people ask for: tickets by type, and the open feature requests with their votes. */
import { registerProductInput } from '../product-owner-input-registry.js';
import {
  listSupportTicketsForVoting,
  type SupportTicketVotingListRow,
} from '../support-ticket-voting-store.js';
import { oneLineTitle } from './one-line.js';

const REQUESTS_SHOWN = 15;

interface SupportInput {
  /** Open tickets, and those of the last 30 days. */
  byType: Array<{ type: string; severity: string; open: number; recent: number }>;
  requests: SupportTicketVotingListRow[];
}

registerProductInput<SupportInput>({
  key: 'support',
  title: 'Support tickets and votes',
  order: 50,
  read: ({ project, org, now }) => ({
    byType: org.db
      .prepare(
        `SELECT type, severity,
                SUM(status IN ('new','investigating')) AS open,
                SUM(datetime(created_at) >= datetime(?, 'unixepoch', '-30 days')) AS recent
           FROM support_tickets WHERE project_id = ?
          GROUP BY type, severity ORDER BY type, severity`,
      )
      .all(Math.floor(now / 1000), project.id) as SupportInput['byType'],
    requests: listSupportTicketsForVoting(project.id),
  }),
  render: ({ byType, requests }) => {
    const counts = byType
      .filter((t) => t.open > 0 || t.recent > 0)
      .map(
        (t) =>
          `- ${t.type.replace(/_/g, ' ')}, ${t.severity}: ${t.open} open, ${t.recent} arrived in 30 days`,
      );
    // Only the subject, never what the customer wrote or who they are.
    const wanted = requests
      .slice(0, REQUESTS_SHOWN)
      .map(
        ({ ticket, voting }) =>
          `- ${voting.score} votes, ${voting.comment_count} comments: ${oneLineTitle(ticket.subject || 'no subject', 100)} (ticket \`${ticket.id}\`)`,
      );
    return [
      counts.length > 0 ? counts.join('\n') : 'No ticket is open and none arrived in 30 days.',
      ...(wanted.length > 0
        ? [`Open feature requests, most votes first:\n\n${wanted.join('\n')}`]
        : []),
    ].join('\n\n');
  },
});
