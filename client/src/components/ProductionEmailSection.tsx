import { productionEmailSourceFrom, useProductionEmail } from '@shared/hooks/useProductionEmail';
import {
  ANNOUNCEMENT_STATE_VIEW,
  EMAIL_COPY,
  EMAIL_STATE_VIEW,
  PRODUCTION_EMAIL_POLL_MS,
  announcementCount,
  emailFacts,
  mailKindLabel,
  messageLabel,
  type AnnouncementWire,
  type ProductionEmailResponse,
} from '@shared/utils/productionEmail';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = productionEmailSourceFrom(api);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const TONE = {
  ok: 'bg-emerald-900/60 text-emerald-300',
  busy: 'bg-amber-900/60 text-amber-300',
  error: 'bg-red-900/60 text-red-300',
};
const HEADING = 'text-sm font-medium text-gray-200';
const time = (at: number) => new Date(at).toLocaleString();

function Badge({ view, id }: { view: { label: string; tone: keyof typeof TONE }; id?: string }) {
  return (
    <span className={`rounded px-1.5 py-0.5 text-xs ${TONE[view.tone]}`} data-testid={id}>
      {view.label}
    </span>
  );
}

function SenderDomain({ domain: d }: { domain: NonNullable<ProductionEmailResponse['domain']> }) {
  return (
    <div className="space-y-2" data-testid="email-domain">
      <h3 className={HEADING}>
        {EMAIL_COPY.domain}: {d.hostname}
      </h3>
      <p className="text-xs text-gray-400">
        {d.ready ? `${EMAIL_COPY.domainReady} ${d.hostname}.` : EMAIL_COPY.domainWaiting}
      </p>
      {d.detail && <p className="break-words text-xs text-amber-400">{d.detail}</p>}
      {d.records.map((r) => (
        <div key={`${r.type} ${r.name} ${r.value}`} className="text-xs text-gray-400">
          <p>
            {r.purpose}{' '}
            <span className={r.ok ? 'text-emerald-400' : 'text-amber-400'}>
              {r.ok ? EMAIL_COPY.recordOk : EMAIL_COPY.recordMissing}
            </span>
          </p>
          <p className="break-all font-mono text-gray-100">
            {r.type} {r.name} {r.value}
          </p>
          {!r.ok && r.detail && <p className="text-amber-400">{r.detail}</p>}
        </div>
      ))}
    </div>
  );
}

function Announcement({
  announcement: a,
  locked,
  onAnswer,
}: {
  announcement: AnnouncementWire;
  locked: boolean;
  onAnswer: (allow: boolean) => void;
}) {
  return (
    <li className="space-y-1 py-3 text-xs text-gray-400" data-testid={`announcement-${a.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-gray-200">{a.subject}</span>
        <Badge view={ANNOUNCEMENT_STATE_VIEW[a.state]} />
      </div>
      <p>
        {announcementCount(a)} {`Asked for by ${a.askedBy}, ${time(a.createdAt)}.`}
      </p>
      {a.text && <p className="whitespace-pre-wrap break-words text-gray-200">{a.text}</p>}
      {a.detail && <p className="break-words text-amber-400">{a.detail}</p>}
      {a.state === 'waiting' && (
        <div className="flex gap-2 pt-1">
          <button
            type="button"
            className={`${BUTTON} bg-blue-600 hover:bg-blue-500`}
            disabled={locked}
            onClick={() => onAnswer(true)}
            data-testid={`announcement-allow-${a.id}`}
          >
            {EMAIL_COPY.allow}
          </button>
          <button
            type="button"
            className={`${BUTTON} bg-gray-700 hover:bg-gray-600`}
            disabled={locked}
            onClick={() => onAnswer(false)}
            data-testid={`announcement-deny-${a.id}`}
          >
            {EMAIL_COPY.deny}
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * What the production app mails, its announcements that wait for a person, and the mail
 * of test environments. Renders nothing for a project created without the self-running
 * option.
 */
export default function ProductionEmailSection({
  project,
  revision,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const s = useProductionEmail(source, project, revision);
  useVisibleIntervalRefresh(s.reload, PRODUCTION_EMAIL_POLL_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { data } = s;
  if (!data) {
    return s.failed ? (
      <p className="text-xs text-red-400" role="alert">
        {EMAIL_COPY.loadFailed}{' '}
        <button type="button" className="underline" onClick={() => void s.reload()}>
          {EMAIL_COPY.retry}
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">{EMAIL_COPY.loading}</p>
    );
  }
  return (
    <div className="space-y-5" data-testid="production-email">
      <div className="space-y-2">
        <Badge view={EMAIL_STATE_VIEW[data.state]} id="email-state" />
        {data.detail && (
          <p className="break-words text-xs text-gray-400" data-testid="email-detail">
            {data.detail}
          </p>
        )}
        {emailFacts(data).map((f) => (
          <p key={f.id} className="text-xs text-gray-400" data-testid={`email-fact-${f.id}`}>
            {f.label}: <span className={f.bad ? 'text-red-400' : 'text-gray-100'}>{f.text}</span>
          </p>
        ))}
        {data.stop && (
          <button
            type="button"
            className={`${BUTTON} bg-blue-600 hover:bg-blue-500`}
            disabled={s.locked}
            onClick={() => void s.resume()}
            data-testid="email-resume"
          >
            {EMAIL_COPY.resume}
          </button>
        )}
        {s.problem && (
          <p className="text-xs text-red-400" role="alert" data-testid="email-failed">
            {EMAIL_COPY.failed} {s.problem}
          </p>
        )}
      </div>
      {data.domain && <SenderDomain domain={data.domain} />}
      {data.today && (
        <div className="space-y-1">
          <h3 className={HEADING}>{EMAIL_COPY.announcements}</h3>
          {!data.canManage && (
            <p className="text-xs text-amber-400" data-testid="email-read-only">
              {EMAIL_COPY.readOnly}
            </p>
          )}
          {data.announcements.length ? (
            <ul className="divide-y divide-gray-800">
              {data.announcements.map((a) => (
                <Announcement
                  key={a.id}
                  announcement={a}
                  locked={s.locked}
                  onAnswer={(allow) => void s.answer(a.id, allow)}
                />
              ))}
            </ul>
          ) : (
            <p className="text-xs text-gray-500">{EMAIL_COPY.noAnnouncements}</p>
          )}
        </div>
      )}
      {data.today && (
        <div className="space-y-1">
          <h3 className={HEADING}>{EMAIL_COPY.messages}</h3>
          {!data.messages.length && (
            <p className="text-xs text-gray-500">{EMAIL_COPY.noMessages}</p>
          )}
          {data.messages.map((m) => (
            <p
              key={m.id}
              className="break-words text-xs text-gray-400"
              data-testid={`email-message-${m.id}`}
            >
              {time(m.createdAt)} {mailKindLabel(m.kind)}{' '}
              <span className="text-gray-100">{m.recipient}</span> {messageLabel(m.state)}
              {m.detail && ` (${m.detail})`}
            </p>
          ))}
        </div>
      )}
      <div className="space-y-1">
        <h3 className={HEADING}>{EMAIL_COPY.testMail}</h3>
        <p className="text-xs text-gray-500">{EMAIL_COPY.testMailHint}</p>
        {!data.testMail.length && <p className="text-xs text-gray-500">{EMAIL_COPY.noTestMail}</p>}
        {data.testMail.map((m) => (
          <details key={m.id} className="text-xs text-gray-400" data-testid={`test-mail-${m.id}`}>
            <summary className="cursor-pointer break-words">
              {m.environment}: <span className="text-gray-100">{m.subject}</span> {m.recipient}{' '}
              {time(m.createdAt)}
            </summary>
            <p className="whitespace-pre-wrap break-words py-1 text-gray-200">{m.text}</p>
          </details>
        ))}
      </div>
    </div>
  );
}
