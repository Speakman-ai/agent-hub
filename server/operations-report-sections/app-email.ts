/** The mail the app sent, how much of it came back, and whether its news is stopped. */
import { registerReportSection } from '../operations-report-registry.js';
import { MAX_BOUNCE_RATE, MAX_COMPLAINT_RATE } from '../mail-relay/mail-rules.js';
import { appMailFigures } from '../preview/production-email.js';
import { countText, reportTime, viewRoute } from '../../shared/utils/operationsReport.js';

registerReportSection({
  key: 'app_email',
  title: 'App email',
  order: 100,
  read({ project, orgId, from, to }) {
    const mail = appMailFigures(project.id, from, to, orgId);
    if (!mail) return null;
    const sent = mail.transactional.sent + mail.announcement.sent;
    const rate = (n: number) => (sent > 0 ? (n / sent) * 100 : 0);
    const stop = mail.stop && {
      why:
        mail.stop.reason === 'complaints'
          ? 'too many people marked the mail as spam'
          : 'too many mails went to addresses that do not exist',
      since: reportTime(new Date(mail.stop.at).toISOString()),
    };
    return {
      facts: [
        `The app sent ${countText(sent, 'mail')}. Bounced: ${mail.bounces}. Marked as spam: ${mail.complaints}.`,
        ...(stop ? [`Announcements of the app are stopped, because ${stop.why}.`] : []),
      ],
      figures: [
        { key: 'sent', label: 'Mails sent', value: sent, unit: 'count' },
        {
          ...{ key: 'bounce_rate', label: 'Bounced', value: rate(mail.bounces), unit: 'percent' },
          note: `${mail.bounces}, the limit is ${MAX_BOUNCE_RATE * 100}%`,
        },
        {
          ...{ key: 'complaint_rate', label: 'Marked as spam' },
          ...{ value: rate(mail.complaints), unit: 'percent' },
          note: `${mail.complaints}, the limit is ${MAX_COMPLAINT_RATE * 100}%`,
        },
        {
          ...{ key: 'refused', label: 'Refused over the daily limit or a rule' },
          ...{ value: mail.transactional.refused, unit: 'count' },
        },
      ],
      waiting: stop
        ? [
            {
              title: 'Allow announcements of the app again',
              detail: `They are stopped since ${stop.since}, because ${stop.why}. Sign-in mail goes on.`,
              route: viewRoute(`project-settings:${project.id}:email`),
            },
          ]
        : [],
    };
  },
});
